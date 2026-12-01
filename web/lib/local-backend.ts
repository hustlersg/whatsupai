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
import {
  type ConversationRow,
  type TriageRow,
  approveTriageAtomic,
  dismissTriageAtomic,
  getContact,
  getTriageRecord,
  handleConversationClosed,
  hasTriageRecord,
  insertOutbox,
  insertTriageRecord,
  listContacts,
  listConversationsByStatus,
  listTriageByStatus,
  markOutboxFailed,
  supersedePendingForConversation,
  upsertContact,
  upsertConversation,
} from "@/lib/crm-db";

/**
 * Local WhatsApp backend mode: `WA_BACKEND_URL` points at the linked-device
 * daemon (backend/whatsapp, default http://localhost:3001). The web app talks
 * only to the daemon's REST/SSE API — never to its SQLite files — keeping the
 * daemon process boundary intact without Supabase in between.
 *
 * CRM state (contacts, conversations, triage records, outbox) persists in the
 * web instance's own crm.db (web/lib/crm-db.ts) — dismiss/handle decisions
 * survive restarts, and a message whose triage record already exists is never
 * re-triaged.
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
  record: TriageRow,
  contact: { display_name: string | null; phone: string | null; sender_role: string } | undefined,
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
    rawMessage: record.raw_message,
    createdAt: record.created_at,
  };
}

function conversationCard(
  conv: ConversationRow,
  contact: { display_name: string | null; phone: string | null; sender_role: string } | undefined,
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

  // Persist contacts + conversations so their lifecycle (waiting_on_client,
  // closed, FK targets for triage/outbox rows) lives in crm.db, not RAM.
  for (const chat of directChats) {
    const activityTs = chat.last_message_ts ?? chat.updated_at ?? 0;
    const contactCreatedAt = activityTs > 0 ? new Date(activityTs * 1000).toISOString() : new Date().toISOString();
    upsertContact({
      id: chat.jid,
      phone: phoneFromJid(chat.jid),
      display_name: chat.name || chat.jid,
      created_at: contactCreatedAt,
    });
    upsertConversation({
      id: chat.jid,
      contact_id: chat.jid,
      last_message_at: contactCreatedAt,
      created_at: contactCreatedAt,
    });
  }

  for (const chat of directChats.slice(0, MAX_TRIAGED_CHATS)) {
    const messages = await fetchMessages(chat.jid, 10);
    const latest = messages[messages.length - 1];
    // Ball is in the agent's court only when the newest message is an
    // unanswered inbound text; anything else needs no new card.
    if (!latest || latest.from_me === 1 || !latest.text?.trim()) continue;

    const recordId = `${chat.jid}|${latest.id}`;
    // Persisted guard: a message already triaged (pending, approved,
    // dismissed, superseded) is never re-triaged — dismissal sticks forever.
    if (hasTriageRecord(recordId)) continue;

    // An older pending card for this chat is stale — the client moved on.
    supersedePendingForConversation(chat.jid);

    const result = await classify(messages, latest);
    insertTriageRecord({
      id: recordId,
      message_id: latest.id,
      conversation_id: chat.jid,
      category: result.category,
      urgency_score: result.urgency,
      extracted_entities: result.extracted_entities,
      summary: result.summary,
      recommended_action: result.recommended_action,
      draft_reply: result.draft_reply,
      raw_message: latest.text,
      created_at: new Date(latest.timestamp * 1000).toISOString(),
    });
  }

  const pendingRecords = listTriageByStatus(["pending_approval"]);
  const pendingByConv = new Set(pendingRecords.map((r) => r.conversation_id));
  const contactsById = new Map(listContacts().map((c) => [c.id, c]));
  const contactOf = (conversationId: string) => contactsById.get(conversationId);

  const actionNeeded = pendingRecords
    .map((r) => triageCard(r, contactOf(r.conversation_id), "pending_approval"))
    .sort(
      (a, b) => (b.urgencyScore ?? 0) - (a.urgencyScore ?? 0) || b.createdAt.localeCompare(a.createdAt),
    );
  const dismissed = listTriageByStatus(["dismissed"]).map((r) =>
    triageCard(r, contactOf(r.conversation_id), "dismissed"),
  );
  const waitingOnClient = listConversationsByStatus(["waiting_on_client"])
    .filter((c) => !pendingByConv.has(c.id))
    .map((c) => conversationCard(c, contactOf(c.id), "waiting_on_client"));
  const handled = listConversationsByStatus(["closed"]).map((c) =>
    conversationCard(c, contactOf(c.id), "closed"),
  );

  return {
    actionNeeded,
    waitingOnClient,
    handled,
    dismissed,
    contacts: directChats.map(contactFromChat),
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
  /** Machine-readable error kind (already_processed, send_failed, …). */
  code?: string;
}

export interface LocalActionInput {
  triageId?: string;
  conversationId?: string;
  draftText?: string;
}

/** Double-click guard: at most one in-flight approve per record per process. */
const inFlightApprovals = new Set<string>();

export async function localTriageAction(
  action: "approve" | "dismiss" | "handle",
  input: LocalActionInput,
): Promise<LocalActionResult> {
  const { triageId, draftText } = input;
  let conversationId = input.conversationId ?? null;

  if (action === "handle") {
    if (!conversationId && triageId) {
      const record = getTriageRecord(triageId);
      if (!record) return { ok: false, status: 404, message: "Triage record not found" };
      conversationId = record.conversation_id;
    }
    if (!conversationId) {
      return {
        ok: false,
        status: 400,
        code: "bad_request",
        message: "handle requires conversationId (or triageId)",
      };
    }
    handleConversationClosed(conversationId, { contactId: conversationId });
    notifyLocal();
    return { ok: true, status: 200 };
  }

  if (!triageId) {
    return { ok: false, status: 400, code: "bad_request", message: `${action} requires triageId` };
  }
  const record = getTriageRecord(triageId);
  if (!record) return { ok: false, status: 404, message: "Triage record not found" };
  conversationId = record.conversation_id;

  // Idempotency guard BEFORE any write or send: a record that already left
  // pending_approval (approved / dismissed / superseded) must never act again.
  if (record.status !== "pending_approval") {
    return {
      ok: false,
      status: 409,
      code: "already_processed",
      message: `Triage record already processed (${record.status})`,
    };
  }

  if (action === "dismiss") {
    // Compare-and-set: only flips when still pending_approval → 409 otherwise.
    if (!dismissTriageAtomic(triageId)) {
      return {
        ok: false,
        status: 409,
        code: "already_processed",
        message: "Triage record already processed",
      };
    }
    notifyLocal();
    return { ok: true, status: 200 };
  }

  // Approve. Outbox row FIRST (outbox-first rule: nothing is sent before the
  // audit row exists), then the daemon send, then one SQLite transaction that
  // flips the record compare-and-set style, marks the outbox sent, and moves
  // the chat to waiting_on_client. A failed send leaves the record
  // pending_approval so the user can simply retry.
  if (inFlightApprovals.has(triageId)) {
    return {
      ok: false,
      status: 409,
      code: "already_in_flight",
      message: "Approval already in progress — wait for the current request to finish",
    };
  }
  inFlightApprovals.add(triageId);
  try {
    const text = draftText ?? record.draft_reply ?? "";
    const toPhone = getContact(conversationId)?.phone ?? conversationId;
    let outboxId: string;
    try {
      outboxId = insertOutbox({
        conversation_id: conversationId,
        to_phone: toPhone,
        message_text: text,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to queue outbox row";
      console.error("[local] outbox insert failed:", message);
      return { ok: false, status: 500, code: "db_error", message };
    }

    try {
      await sendText(conversationId, text);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Send via WhatsApp backend failed";
      try {
        markOutboxFailed(outboxId, message);
      } catch (dbError) {
        console.error("[local] failed to record outbox error:", dbError);
      }
      // triage_records.status stays pending_approval — retryable.
      return { ok: false, status: 503, code: "send_failed", message };
    }

    const outcome = approveTriageAtomic(triageId, outboxId, conversationId);
    notifyLocal();
    if (outcome === "conflict") {
      // The reply itself went out exactly once (this click's send); the
      // compare-and-set lost, so another path already consumed the record.
      return {
        ok: false,
        status: 409,
        code: "already_processed",
        message: "Triage record already processed",
      };
    }
    return { ok: true, status: 200 };
  } finally {
    inFlightApprovals.delete(triageId);
  }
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
