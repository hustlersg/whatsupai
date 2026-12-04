import type { ChatSummary, QuotedMessageRef } from "@/lib/dashboard";

/**
 * HTTP client for the WhatsApp daemon (backend/whatsapp) — a pure leaf module:
 * types only from `@/lib/dashboard`, no DB, no LLM, no event emitter. The web
 * app talks only to the daemon's REST/SSE API — never to its SQLite files —
 * keeping the daemon process boundary intact.
 */

export interface WaChat {
  jid: string;
  name: string | null;
  last_message_text: string | null;
  last_message_ts: number | null;
  updated_at: number | null;
}

export interface WaMediaInfo {
  kind: string;
  mime: string | null;
  size_bytes: number | null;
  available: boolean;
}

export interface WaQuotedInfo {
  id: string;
  fromMe?: boolean;
  ambiguous?: boolean;
  sender?: string | null;
  remoteJid?: string | null;
  text: string;
}

export interface WaMessage {
  chat_jid: string;
  id: string;
  from_me: 0 | 1;
  sender_jid: string | null;
  push_name: string | null;
  text: string | null;
  status: number;
  timestamp: number;
  received_at_ms?: number | null;
  raw: string | null;
  quotable?: boolean;
  quoted?: WaQuotedInfo | null;
  media?: WaMediaInfo | null;
}

export function backendBaseUrl(): string {
  return (process.env.WA_BACKEND_URL ?? "").replace(/\/+$/, "");
}

export function isBackendConfigured(): boolean {
  return backendBaseUrl().length > 0;
}

async function backendFetch(path: string): Promise<Response> {
  const res = await fetch(`${backendBaseUrl()}${path}`, { cache: "no-store" });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`WhatsApp backend ${res.status} for ${path}: ${body.slice(0, 200)}`);
  }
  return res;
}

export async function fetchChats(): Promise<WaChat[]> {
  const res = await backendFetch("/api/chats");
  return (await res.json()) as WaChat[];
}

export async function fetchMessages(chatJid: string, limit = 50): Promise<WaMessage[]> {
  const res = await backendFetch(
    `/api/chats/${encodeURIComponent(chatJid)}/messages?limit=${limit}`,
  );
  return (await res.json()) as WaMessage[];
}

const MAX_MEDIA_FETCH_BYTES = 10 * 1024 * 1024;

/**
 * Fetch downloaded media bytes from the daemon's `/api/media/:chatJid/:messageId`
 * endpoint. Returns null when missing, expired by retention, or oversized.
 */
export async function fetchMediaBytes(
  chatJid: string,
  messageId: string,
  fromMe?: number,
): Promise<{ buffer: Buffer; mime: string } | null> {
  if (!isBackendConfigured()) return null;
  const qs = fromMe === 0 || fromMe === 1 ? `?from_me=${fromMe}` : "";
  const url = `${backendBaseUrl()}/api/media/${encodeURIComponent(chatJid)}/${encodeURIComponent(messageId)}${qs}`;
  try {
    const res = await fetch(url, {
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return null;
    const lenHeader = Number(res.headers.get("content-length") ?? "0");
    if (lenHeader > MAX_MEDIA_FETCH_BYTES) return null;
    const arrayBuf = await res.arrayBuffer();
    if (arrayBuf.byteLength === 0 || arrayBuf.byteLength > MAX_MEDIA_FETCH_BYTES) return null;
    const mime = (res.headers.get("content-type") || "image/jpeg").split(";", 1)[0].trim().toLowerCase();
    return { buffer: Buffer.from(arrayBuf), mime };
  } catch {
    return null;
  }
}

export class BackendSendError extends Error {
  status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.status = status;
  }
}

async function assertQuoteReplySupported(): Promise<void> {
  let res: Response;
  try {
    res = await fetch(`${backendBaseUrl()}/api/status`, {
      cache: "no-store",
      signal: AbortSignal.timeout(5_000),
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : "WhatsApp daemon unreachable";
    throw new BackendSendError(`Cannot verify daemon quote-reply capability: ${msg}`, 503);
  }
  if (!res.ok) {
    throw new BackendSendError(`WhatsApp daemon status check failed (${res.status})`, 503);
  }
  const status = (await res.json().catch(() => ({}))) as {
    capabilities?: { quoteReply?: boolean };
  };
  if (status?.capabilities?.quoteReply !== true) {
    throw new BackendSendError(
      "WhatsApp daemon does not support quote-reply yet — restart or upgrade the daemon",
      400,
    );
  }
}

/** Send through the daemon; throws BackendSendError with the daemon's message on failure. */
export async function sendText(
  chatJid: string,
  text: string,
  opts?: { quoted?: QuotedMessageRef },
): Promise<{ id?: string; message?: WaMessage | null }> {
  const payload: { text: string; quoted?: QuotedMessageRef } = { text };
  if (opts?.quoted) {
    await assertQuoteReplySupported();
    payload.quoted = opts.quoted;
  }
  const res = await fetch(
    `${backendBaseUrl()}/api/chats/${encodeURIComponent(chatJid)}/send`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      cache: "no-store",
    },
  );
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new BackendSendError(body.error ?? `send failed (${res.status})`, res.status);
  }
  const body = (await res.json().catch(() => ({}))) as {
    id?: string;
    message?: WaMessage | null;
  };
  return { id: body.id, message: body.message ?? null };
}

// JIDs that are not 1:1 human chats never appear on the board — the CRM
// triages direct contacts. Contacts arrive either as classic phone JIDs
// (@s.whatsapp.net) or the newer LID format (@lid); groups (@g.us),
// broadcasts, newsletters and the WhatsApp system chat (0@…) are excluded.
const NON_DIRECT_SUFFIXES = ["@g.us", "@broadcast", "@newsletter"];

export function isDirectChat(jid: string): boolean {
  if (jid === "0@s.whatsapp.net") return false;
  return !NON_DIRECT_SUFFIXES.some((suffix) => jid.endsWith(suffix));
}

// LID JIDs are internal identities with no phone number — surface null rather
// than a misleading +<digits>.
export function phoneFromJid(jid: string): string | null {
  if (jid.endsWith("@lid")) return null;
  return `+${jid.split("@", 1)[0]}`;
}

export function chatKind(jid: string): ChatSummary["kind"] {
  if (jid.endsWith("@g.us")) return "group";
  if (jid.endsWith("@broadcast") || jid.endsWith("@newsletter")) return "broadcast";
  if (isDirectChat(jid)) return "direct";
  return "other";
}

export function chatSummary(chat: WaChat): ChatSummary {
  const ts = chat.last_message_ts ?? chat.updated_at ?? null;
  return {
    jid: chat.jid,
    name: chat.name || null,
    phone: phoneFromJid(chat.jid),
    lastMessageText: chat.last_message_text?.trim() || null,
    lastMessageAt: ts ? new Date(ts * 1000).toISOString() : null,
    kind: chatKind(chat.jid),
  };
}

/** Daemon unix-second timestamps → ISO string; "now" when missing/zero. */
export function isoFromTs(ts: number | null | undefined): string {
  return ts && ts > 0 ? new Date(ts * 1000).toISOString() : new Date().toISOString();
}

/**
 * Daemon message timestamp → ISO string with sub-second precision when
 * `received_at_ms` is present (or for live same-second SSE events from an
 * older daemon without `received_at_ms`). Falls back to `timestamp * 1000`
 * for historical/backfilled/future synthetic timestamps.
 */
export function isoFromMessage(
  msg: Pick<WaMessage, "timestamp" | "received_at_ms"> | null | undefined,
  opts?: { live?: boolean },
): string {
  if (!msg) return new Date().toISOString();
  const ts = Number(msg.timestamp);
  const tsMs = Number.isFinite(ts) && ts > 0 ? ts * 1000 : 0;
  const recMs =
    typeof msg.received_at_ms === "number" &&
    Number.isFinite(msg.received_at_ms) &&
    msg.received_at_ms > 0
      ? msg.received_at_ms
      : 0;
  if (recMs > 0) {
    return new Date(Math.max(tsMs, recMs)).toISOString();
  }
  if (opts?.live && tsMs > 0) {
    const nowMs = Date.now();
    if (ts === Math.floor(nowMs / 1000)) {
      return new Date(Math.max(tsMs, nowMs)).toISOString();
    }
  }
  return isoFromTs(msg.timestamp);
}
