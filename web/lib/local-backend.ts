import {
  type ChatSummary,
  type DashboardCard,
  type DashboardContact,
  type DashboardPayload,
  type ThreadMessage,
} from "@/lib/dashboard";
import {
  callClaudeTriage,
  isMockMode,
  mockTriageResult,
  type TriageResult,
} from "@/lib/triage";

/**
 * Local WhatsApp backend mode: `WA_BACKEND_URL` points at the linked-device
 * daemon (backend/whatsapp, default http://localhost:3001). The web app talks
 * only to the daemon's REST/SSE API — never to its SQLite files — keeping the
 * daemon process boundary intact without Supabase in between.
 *
 * The Supabase schema has no equivalent here, so triage records and
 * conversation statuses live in process memory (module-level Maps survive
 * across requests in a single Next.js server; lost on restart, where they
 * regenerate from each chat's latest unanswered inbound message).
 */

export interface WaChat {
  jid: string;
  name: string | null;
  last_message_text: string | null;
  last_message_ts: number | null;
  updated_at: number | null;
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
  raw: string | null;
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

export class BackendSendError extends Error {}

/** Send through the daemon; throws BackendSendError with the daemon's message on failure. */
export async function sendText(chatJid: string, text: string): Promise<void> {
  const res = await fetch(
    `${backendBaseUrl()}/api/chats/${encodeURIComponent(chatJid)}/send`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text }),
      cache: "no-store",
    },
  );
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new BackendSendError(body.error ?? `send failed (${res.status})`);
  }
}

// ---- In-memory triage + conversation state ----

type LocalTriageStatus = "pending_approval" | "approved" | "dismissed" | "superseded";

interface LocalTriageRecord {
  id: string; // `${chatJid}|${messageId}` — idempotent per message
  conversation_id: string; // chat JID
  status: LocalTriageStatus;
  category: string;
  urgency_score: number;
  extracted_entities: Record<string, unknown> | null;
  summary: string;
  recommended_action: string;
  draft_reply: string;
  created_at: string;
  message: string;
}

interface LocalConversation {
  id: string; // chat JID
  status: "waiting_on_client" | "closed";
  last_message_at: string;
}

const triageRecords = new Map<string, LocalTriageRecord>();
const conversations = new Map<string, LocalConversation>();

// JIDs that are not 1:1 human chats never appear on the board — the CRM
// triages direct contacts. Contacts arrive either as classic phone JIDs
// (@s.whatsapp.net) or the newer LID format (@lid); groups (@g.us),
// broadcasts, newsletters and the WhatsApp system chat (0@…) are excluded.
const NON_DIRECT_SUFFIXES = ["@g.us", "@broadcast", "@newsletter"];

function isDirectChat(jid: string): boolean {
  if (jid === "0@s.whatsapp.net") return false;
  return !NON_DIRECT_SUFFIXES.some((suffix) => jid.endsWith(suffix));
}

// LID JIDs are internal identities with no phone number — surface null rather
// than a misleading +<digits>.
function phoneFromJid(jid: string): string | null {
  if (jid.endsWith("@lid")) return null;
  return `+${jid.split("@", 1)[0]}`;
}

function chatKind(jid: string): ChatSummary["kind"] {
  if (jid.endsWith("@g.us")) return "group";
  if (jid.endsWith("@broadcast") || jid.endsWith("@newsletter")) return "broadcast";
  if (isDirectChat(jid)) return "direct";
  return "other";
}

function chatSummary(chat: WaChat): ChatSummary {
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

/** Board size cap: triage only this many most-recent chats per load. */
const MAX_TRIAGED_CHATS = 30;

function contactFromChat(chat: WaChat): DashboardContact {
  const ts = chat.updated_at ?? chat.last_message_ts ?? 0;
  return {
    id: chat.jid,
    display_name: chat.name || chat.jid,
    phone: phoneFromJid(chat.jid),
    sender_role: null,
    first_ref_tag: null,
    persona: null,
    created_at: new Date(ts * 1000).toISOString(),
  };
}

async function classify(history: WaMessage[], latest: WaMessage): Promise<TriageResult> {
  if (isMockMode()) return mockTriageResult(latest.text ?? "");
  const contextText = history
    .map((m) => `${m.from_me === 1 ? "outbound" : "inbound"}: ${m.text ?? ""}`)
    .join("\n");
  try {
    return await callClaudeTriage(contextText, latest.text ?? "");
  } catch (error) {
    console.error(
      "[local] Claude triage failed; falling back to heuristics:",
      error instanceof Error ? error.message : error,
    );
    return mockTriageResult(latest.text ?? "");
  }
}

function triageCard(
  record: LocalTriageRecord,
  contact: DashboardContact | undefined,
  status: string,
): DashboardCard {
  const entities = record.extracted_entities;
  const refTag =
    entities && typeof entities === "object" && "ref_tag" in entities
      ? String((entities as Record<string, unknown>).ref_tag ?? "") || null
      : null;
  return {
    kind: "triage",
    triageId: record.id,
    conversationId: record.conversation_id,
    status,
    displayName: contact?.display_name ?? null,
    phone: contact?.phone ?? null,
    senderRole: contact?.sender_role ?? null,
    refTag,
    category: record.category,
    urgencyScore: record.urgency_score,
    entities,
    summary: record.summary,
    recommendedAction: record.recommended_action,
    draftReply: record.draft_reply,
    rawMessage: record.message,
    createdAt: record.created_at,
  };
}

function conversationCard(
  conv: LocalConversation,
  contact: DashboardContact | undefined,
  status: string,
): DashboardCard {
  return {
    kind: "conversation",
    conversationId: conv.id,
    status,
    displayName: contact?.display_name ?? null,
    phone: contact?.phone ?? null,
    senderRole: contact?.sender_role ?? null,
    refTag: null,
    createdAt: conv.last_message_at,
  };
}

export async function localDashboardPayload(): Promise<DashboardPayload> {
  const allChats = await fetchChats();
  const directChats = allChats.filter((c) => isDirectChat(c.jid));
  const contacts = directChats.map(contactFromChat);
  const byId = new Map(contacts.map((c) => [c.id, c]));

  for (const chat of directChats.slice(0, MAX_TRIAGED_CHATS)) {
    const messages = await fetchMessages(chat.jid, 10);
    const latest = messages[messages.length - 1];
    // Ball is in the agent's court only when the newest message is an
    // unanswered inbound text; anything else needs no new card.
    if (!latest || latest.from_me === 1 || !latest.text?.trim()) continue;

    const recordId = `${chat.jid}|${latest.id}`;
    if (triageRecords.has(recordId)) continue;

    // An older pending card for this chat is stale — the client moved on.
    for (const existing of triageRecords.values()) {
      if (existing.conversation_id === chat.jid && existing.status === "pending_approval") {
        existing.status = "superseded";
      }
    }

    const result = await classify(messages, latest);
    triageRecords.set(recordId, {
      id: recordId,
      conversation_id: chat.jid,
      status: "pending_approval",
      category: result.category,
      urgency_score: result.urgency,
      extracted_entities: result.extracted_entities,
      summary: result.summary,
      recommended_action: result.recommended_action,
      draft_reply: result.draft_reply,
      created_at: new Date(latest.timestamp * 1000).toISOString(),
      message: latest.text,
    });
  }

  const records = [...triageRecords.values()];
  const pendingByConv = new Set(
    records.filter((r) => r.status === "pending_approval").map((r) => r.conversation_id),
  );

  const actionNeeded = records
    .filter((r) => r.status === "pending_approval")
    .map((r) => triageCard(r, byId.get(r.conversation_id), "pending_approval"))
    .sort(
      (a, b) => (b.urgencyScore ?? 0) - (a.urgencyScore ?? 0) || b.createdAt.localeCompare(a.createdAt),
    );
  const dismissed = records
    .filter((r) => r.status === "dismissed")
    .map((r) => triageCard(r, byId.get(r.conversation_id), "dismissed"));
  const waitingOnClient = [...conversations.values()]
    .filter((c) => c.status === "waiting_on_client" && !pendingByConv.has(c.id))
    .map((c) => conversationCard(c, byId.get(c.id), "waiting_on_client"));
  const handled = [...conversations.values()]
    .filter((c) => c.status === "closed")
    .map((c) => conversationCard(c, byId.get(c.id), "closed"));

  return {
    actionNeeded,
    waitingOnClient,
    handled,
    dismissed,
    contacts,
    chats: allChats.map(chatSummary),
  };
}

export async function localThreadMessages(chatJid: string): Promise<ThreadMessage[] | null> {
  const chats = await fetchChats();
  if (!chats.some((c) => c.jid === chatJid)) return null;
  const messages = await fetchMessages(chatJid, 100);
  return messages.map((m) => ({
    direction: m.from_me === 1 ? "outbound" : "inbound",
    content: m.text ?? "(media message — text not available)",
    created_at: new Date(m.timestamp * 1000).toISOString(),
  }));
}

export interface LocalActionResult {
  ok: boolean;
  status: number;
  message?: string;
}

export async function localTriageAction(
  action: "approve" | "dismiss",
  triageId: string,
  draftText?: string,
): Promise<LocalActionResult> {
  const record = triageRecords.get(triageId);
  if (!record) return { ok: false, status: 404, message: "Triage record not found" };

  if (action === "dismiss") {
    record.status = "dismissed";
    notifyLocal();
    return { ok: true, status: 200 };
  }

  // Approve sends through the daemon FIRST — mirrors the outbox-first rule:
  // never mark approved unless the message actually went out.
  try {
    await sendText(record.conversation_id, draftText ?? record.draft_reply);
  } catch (error) {
    return {
      ok: false,
      status: 503,
      message: error instanceof Error ? error.message : "Send via WhatsApp backend failed",
    };
  }
  record.status = "approved";
  const conv = conversations.get(record.conversation_id) ?? {
    id: record.conversation_id,
    status: "waiting_on_client" as const,
    last_message_at: "",
  };
  conv.status = "waiting_on_client";
  conv.last_message_at = new Date().toISOString();
  conversations.set(conv.id, conv);
  notifyLocal();
  return { ok: true, status: 200 };
}

// ---- In-process SSE emitter shared by triage-action and /api/realtime ----

type Listener = (event: string, data: unknown) => void;
const listeners = new Set<Listener>();

export function addLocalListener(fn: Listener): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function notifyLocal(): void {
  for (const fn of listeners) {
    try {
      fn("triage", { eventType: "UPDATE", at: Date.now() });
    } catch {
      listeners.delete(fn);
    }
  }
}
