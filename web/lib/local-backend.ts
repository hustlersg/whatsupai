import {
  type DashboardCard,
  type DashboardContact,
  type DashboardPayload,
  type DraftOption,
  type ThreadMessage,
  type ChatMemorySummary,
} from "@/lib/dashboard";
import {
  type ChatMemoryRow,
  type ConversationRow,
  type TriageRow,
  approveTriageAtomic,
  dismissTriageAtomic,
  getChatMemory,
  getContact,
  getTriageRecord,
  handleConversationClosed,
  insertOutbox,
  listChatMemories,
  listContacts,
  listConversationsByStatus,
  listTriageByStatus,
  listVoiceTranscripts,
  markOutboxFailed,
  reconcileOutboundMessage,
  updateChatMemoryNotes,
  upsertContact,
  upsertConversation,
} from "@/lib/crm-db";
import { notifyLocal, notifyLocalEvent } from "@/lib/local-events";
import { readInstanceSettings } from "@/lib/settings";
import {
  ensureTriageWorkerStarted,
  isTriageableInbound,
  triageInboundMessage,
} from "@/lib/triage-worker";
import {
  type WaChat,
  type WaMessage,
  chatSummary,
  fetchChats,
  fetchMessages,
  isDirectChat,
  isoFromTs,
  phoneFromJid,
  sendText,
} from "@/lib/wa-daemon";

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
 *
 * Triage execution itself lives in the background worker
 * (web/lib/triage-worker.ts) with its single-flight lock + per-conversation
 * queue; dashboard loads feed the latest messages through the same lock so
 * concurrent browsers never duplicate LLM calls.
 */

// ---- Daemon client & JID helpers (hosted in web/lib/wa-daemon.ts) ----
export {
  type WaChat,
  type WaMessage,
  BackendSendError,
  backendBaseUrl,
  chatKind,
  chatSummary,
  fetchChats,
  fetchMessages,
  isBackendConfigured,
  isDirectChat,
  isoFromTs,
  phoneFromJid,
  sendText,
} from "@/lib/wa-daemon";

// ---- In-process SSE emitter (hosted in web/lib/local-events.ts) ----
export {
  addLocalListener,
  notifyLocal,
  notifyLocalEvent,
} from "@/lib/local-events";
export type { LocalEventListener } from "@/lib/local-events";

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

/** Guard for persisted JSON options — tolerate drift, keep only valid pairs. */
function isDraftOption(value: unknown): value is DraftOption {
  return (
    Boolean(value) &&
    typeof value === "object" &&
    typeof (value as Record<string, unknown>).label === "string" &&
    typeof (value as Record<string, unknown>).text === "string"
  );
}

/** Normalize `draft_options_json` into card pills; fall back to draft_reply. */
function draftOptionsFromRecord(record: TriageRow): DraftOption[] | null {
  const valid = Array.isArray(record.draft_options)
    ? record.draft_options.filter(isDraftOption)
    : [];
  if (valid.length > 0) return valid;
  return record.draft_reply ? [{ label: "Suggested", text: record.draft_reply }] : null;
}

/** Browser-safe projection of a crm.db chat_memory row. */
function toChatMemorySummary(row: ChatMemoryRow): ChatMemorySummary {
  return {
    conversationId: row.conversation_id,
    summary: row.summary,
    facts: row.facts,
    open_commitments: row.open_commitments,
    tone: row.tone,
    last_message_ts: row.last_message_ts,
    updated_at: row.updated_at,
  };
}

function triageCard(
  record: TriageRow,
  contact: { display_name: string | null; phone: string | null; sender_role: string } | undefined,
  status: string,
  memory: ChatMemorySummary | null,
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
    draftOptions: draftOptionsFromRecord(record),
    rawMessage: record.raw_message,
    createdAt: record.created_at,
    memory,
  };
}

function conversationCard(
  conv: ConversationRow,
  contact: { display_name: string | null; phone: string | null; sender_role: string } | undefined,
  status: string,
  memory: ChatMemorySummary | null,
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
    memory,
  };
}

export async function localDashboardPayload(): Promise<DashboardPayload> {
  const allChats = await fetchChats();
  const directChats = allChats.filter((c) => isDirectChat(c.jid));

  // Zero-browser triage runs in the SSE worker; a dashboard load guarantees
  // forward progress through the SAME single-flight lock, so N concurrent
  // browsers + an SSE event all coalesce into one LLM call per message.
  ensureTriageWorkerStarted();

  // Persist contacts + conversations so their lifecycle (waiting_on_client,
  // closed, FK targets for triage/outbox rows) lives in crm.db, not RAM.
  // display_name only fills a missing name — a persisted push_name survives.
  for (const chat of directChats) {
    const createdAt = isoFromTs(chat.last_message_ts ?? chat.updated_at);
    upsertContact({
      id: chat.jid,
      phone: phoneFromJid(chat.jid),
      display_name: chat.name || null,
      created_at: createdAt,
    });
    upsertConversation({
      id: chat.jid,
      contact_id: chat.jid,
      last_message_at: createdAt,
      created_at: createdAt,
    });
  }

  const slice = directChats.slice(0, MAX_TRIAGED_CHATS);
  const SWEEP_CONCURRENCY = 5;
  let sweepIdx = 0;
  await Promise.all(
    Array.from({ length: Math.min(SWEEP_CONCURRENCY, slice.length) }, async () => {
      while (sweepIdx < slice.length) {
        const chat = slice[sweepIdx];
        sweepIdx += 1;
        const messages = await fetchMessages(chat.jid, 10);
        const latest = messages[messages.length - 1];
        // Ball is in the agent's court only when the newest message is an
        // unanswered inbound message; anything else needs no new card.
        if (!latest) continue;
        if (latest.from_me === 1) {
          // An outbound message the worker missed (web process was down) —
          // reconcile so a pending card the reply already answered is superseded.
          const changed = reconcileOutboundMessage(chat.jid, isoFromTs(latest.timestamp));
          if (changed) {
            notifyLocalEvent("triage", {
              eventType: "UPDATE",
              conversationId: chat.jid,
              at: Date.now(),
            });
          }
        } else if (isTriageableInbound(latest)) {
          // Persisted guard lives inside the worker: already-triaged messages are
          // never re-classified (dismissal sticks forever).
          await triageInboundMessage(chat.jid, latest, messages);
        }
      }
    }),
  );

  const pendingRecords = listTriageByStatus(["pending_approval"]);
  const pendingByConv = new Set(pendingRecords.map((r) => r.conversation_id));
  const contactsById = new Map(listContacts().map((c) => [c.id, c]));
  const contactOf = (conversationId: string) => contactsById.get(conversationId);
  const memoryByConv = new Map(listChatMemories().map((m) => [m.conversation_id, toChatMemorySummary(m)]));
  const memoryOf = (conversationId: string): ChatMemorySummary | null =>
    memoryByConv.get(conversationId) ?? null;

  const actionNeeded = pendingRecords
    .map((r) => triageCard(r, contactOf(r.conversation_id), "pending_approval", memoryOf(r.conversation_id)))
    .sort(
      (a, b) => (b.urgencyScore ?? 0) - (a.urgencyScore ?? 0) || b.createdAt.localeCompare(a.createdAt),
    );
  const dismissed = listTriageByStatus(["dismissed"]).map((r) =>
    triageCard(r, contactOf(r.conversation_id), "dismissed", memoryOf(r.conversation_id)),
  );
  const waitingOnClient = listConversationsByStatus(["waiting_on_client"])
    .filter((c) => !pendingByConv.has(c.id))
    .map((c) => conversationCard(c, contactOf(c.id), "waiting_on_client", memoryOf(c.id)));
  const handled = listConversationsByStatus(["closed"])
    .filter((c) => !pendingByConv.has(c.id))
    .map((c) => conversationCard(c, contactOf(c.id), "closed", memoryOf(c.id)));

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
  let imagesEnabled = true;
  let voiceEnabled = true;
  try {
    const settings = readInstanceSettings();
    imagesEnabled = settings.images_enabled;
    voiceEnabled = settings.voice_enabled;
  } catch {
    imagesEnabled = true;
    voiceEnabled = true;
  }
  const transcriptsByKey = new Map<string, string>();
  try {
    for (const row of listVoiceTranscripts(chatJid)) {
      transcriptsByKey.set(`${row.message_id}|${row.from_me}`, row.transcript);
    }
  } catch {
    // Ignore if crm.db unavailable.
  }
  return messages.map((m) => {
    const media = m.media
      ? {
          kind: m.media.kind,
          mime: m.media.mime,
          available: m.media.available,
          previewUrl:
            ((imagesEnabled && m.media.kind === "image") ||
              (voiceEnabled && m.media.kind === "audio")) &&
            m.media.available
              ? `/api/media?chat_jid=${encodeURIComponent(chatJid)}&message_id=${encodeURIComponent(m.id)}&from_me=${m.from_me}`
              : null,
        }
      : null;
    const transcript = transcriptsByKey.get(`${m.id}|${m.from_me}`);
    const content = transcript
      ? `[voice note transcript]: ${transcript}`
      : (m.text ?? "(media message — text not available)");
    return {
      direction: m.from_me === 1 ? "outbound" : "inbound",
      content,
      created_at: new Date(m.timestamp * 1000).toISOString(),
      media,
    };
  });
}

/** Stage 1 mini-memory for one conversation; null when the chat has none yet. */
export function localChatMemory(conversationId: string): ChatMemorySummary | null {
  const row = getChatMemory(conversationId);
  return row ? toChatMemorySummary(row) : null;
}

export interface ChatMemoryPatch {
  summary?: string;
  facts?: Record<string, string>;
  open_commitments?: string;
  tone?: string;
}

/**
 * Persist a human memory edit from the review drawer (`last_message_ts` is
 * deliberately preserved — see updateChatMemoryNotes) and nudge SSE listeners
 * so open dashboards re-read the board.
 */
export function localUpdateChatMemory(
  conversationId: string,
  patch: ChatMemoryPatch,
): ChatMemorySummary {
  const row = updateChatMemoryNotes(conversationId, patch);
  notifyLocal();
  return toChatMemorySummary(row);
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
