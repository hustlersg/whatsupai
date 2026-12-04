import {
  type DashboardCard,
  type DashboardContact,
  type DashboardPayload,
  type QuotedMessageRef,
  type ThreadMessage,
  type ChatMemorySummary,
} from "@/lib/dashboard";
import {
  type ChatMemoryRow,
  approveTriageAtomic,
  dismissTriageAtomic,
  getBoardState,
  getChatMemory,
  getContact,
  getConversation,
  getTriageRecord,
  handleConversationClosed,
  hasSentOutboxForTriage,
  insertOutbox,
  listBoardStates,
  listBoardConversations,
  listChatMemories,
  listContacts,
  listLatestShadowDecisions,
  listLatestTriagePerConversation,
  listTriageRecordsForConversation,
  listVoiceTranscripts,
  markOutboxFailed,
  markOutboxSent,
  moveConversation,
  reconcileOutboundMessage,
  updateChatMemoryNotes,
} from "@/lib/crm-db";
import {
  buildTriageCard,
  projectBoardColumns,
  type BoardColumnId,
  type BoardContact,
} from "@/lib/board-projection";
import type { ShadowDecisionSummary } from "@/lib/dashboard";
import { notifyLocal, notifyLocalEvent } from "@/lib/local-events";
import { readInstanceSettings } from "@/lib/settings";
import {
  type RegenerateMode,
  ensureTriageWorkerStarted,
  regenerateConversationTriage,
  syncAndSweepDirectChats,
} from "@/lib/triage-worker";
import {
  type WaChat,
  type WaMessage,
  BackendSendError,
  chatSummary,
  fetchChats,
  fetchMessages,
  isDirectChat,
  isoFromMessage,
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
  isoFromMessage,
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

/** Browser-safe projection of a crm.db chat_memory row. */
function toChatMemorySummary(row: ChatMemoryRow): ChatMemorySummary {
  return {
    conversationId: row.conversation_id,
    summary: row.summary,
    facts: row.facts,
    open_commitments: row.open_commitments,
    tone: row.tone,
    customInstructions: row.custom_instructions ?? "",
    last_message_ts: row.last_message_ts,
    updated_at: row.updated_at,
  };
}

/**
 * K3 shadow mode: stamp each projected card with its conversation's latest
 * shadow decision (null when none). Advisory only — column placement is
 * untouched; the UI renders the summary as a subtle badge.
 */
function attachShadowDecisions(
  cards: DashboardCard[],
  byConversation: Map<string, ShadowDecisionSummary>,
): DashboardCard[] {
  return cards.map((card) => ({
    ...card,
    shadowDecision: byConversation.get(card.conversationId) ?? null,
  }));
}

export async function localDashboardPayload(): Promise<DashboardPayload> {
  const allChats = await fetchChats();
  const directChats = allChats.filter((c) => isDirectChat(c.jid));

  // Zero-browser triage runs in the SSE worker; a dashboard load guarantees
  // forward progress through the SAME single-flight lock, so N concurrent
  // browsers + an SSE event all coalesce into one LLM call per message.
  ensureTriageWorkerStarted();

  // Persist contacts + conversations and sweep the most recent chats with
  // bounded concurrency and per-chat fault isolation (one failing chat never
  // 502s the entire board).
  await syncAndSweepDirectChats(directChats, {
    concurrency: 5,
    logPrefix: "[dashboard] sweep",
  });

  const contactsById = new Map(listContacts().map((c) => [c.id, c]));
  const contactOf = (conversationId: string): BoardContact | null => {
    const contact = contactsById.get(conversationId);
    return contact
      ? { display_name: contact.display_name, phone: contact.phone, sender_role: contact.sender_role }
      : null;
  };
  const memoryByConv = new Map(listChatMemories().map((m) => [m.conversation_id, toChatMemorySummary(m)]));
  const memoryOf = (conversationId: string): ChatMemorySummary | null =>
    memoryByConv.get(conversationId) ?? null;

  // K2a: manual board states (`moved_at` precedence + optimistic CAS version)
  // feed the same projection so moved cards stay put until a newer message.
  const boardStateByConv = new Map(
    listBoardStates().map((b) => [
      b.conversation_id,
      { manual_column: b.manual_column, moved_at: b.moved_at, board_version: b.board_version },
    ]),
  );

  // Single-column-per-conversation projection (K1): every conversation lands
  // in at most one column with a column-consistent kind/status.
  const projection = projectBoardColumns({
    conversations: listBoardConversations().map((c) => ({
      id: c.id,
      status: c.status,
      last_message_at: c.last_message_at,
      contact: contactOf(c.id),
      memory: memoryOf(c.id),
      boardState: boardStateByConv.get(c.id) ?? null,
    })),
    triageRecords: listLatestTriagePerConversation(),
    contactFor: contactOf,
    memoryFor: memoryOf,
  });

  // K3 shadow decisions: latest receipt per conversation, attached to every
  // projected card (null when the conversation has none).
  const shadowByConversation = listLatestShadowDecisions();

  return {
    actionNeeded: attachShadowDecisions(projection.actionNeeded, shadowByConversation),
    waitingOnClient: attachShadowDecisions(projection.waitingOnClient, shadowByConversation),
    handled: attachShadowDecisions(projection.handled, shadowByConversation),
    dismissed: attachShadowDecisions(projection.dismissed, shadowByConversation),
    contacts: directChats.map(contactFromChat),
    chats: allChats.map(chatSummary),
  };
}

function waMessageToThreadMessage(
  chatJid: string,
  m: WaMessage,
  opts: {
    imagesEnabled: boolean;
    voiceEnabled: boolean;
    transcriptsByKey?: Map<string, string>;
  },
): ThreadMessage {
  const media = m.media
    ? {
        kind: m.media.kind,
        mime: m.media.mime,
        available: m.media.available,
        previewUrl:
          ((opts.imagesEnabled && m.media.kind === "image") ||
            (opts.voiceEnabled && m.media.kind === "audio")) &&
          m.media.available
            ? `/api/media?chat_jid=${encodeURIComponent(chatJid)}&message_id=${encodeURIComponent(m.id)}&from_me=${m.from_me}`
            : null,
      }
    : null;
  const transcript = opts.transcriptsByKey?.get(`${m.id}|${m.from_me}`);
  const content = transcript
    ? `[voice note transcript]: ${transcript}`
    : (m.text ?? "(media message — text not available)");
  return {
    id: m.id,
    fromMe: m.from_me === 1,
    quotable: m.quotable !== false,
    direction: m.from_me === 1 ? "outbound" : "inbound",
    content,
    created_at: isoFromMessage(m),
    senderName: m.from_me === 0 ? (m.push_name ?? null) : null,
    media,
    quoted: m.quoted
      ? {
          id: m.quoted.id,
          ...(m.quoted.fromMe !== undefined ? { fromMe: m.quoted.fromMe } : {}),
          ...(m.quoted.ambiguous ? { ambiguous: true } : {}),
          senderName: m.quoted.sender ?? null,
          ...(m.quoted.remoteJid ? { remoteJid: m.quoted.remoteJid } : {}),
          text: m.quoted.text,
        }
      : null,
  };
}

export async function localThreadMessages(chatJid: string): Promise<ThreadMessage[] | null> {
  const chats = await fetchChats();
  if (!chats.some((c) => c.jid === chatJid)) return null;
  const messages = await fetchMessages(chatJid, 200);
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
  return messages.map((m) =>
    waMessageToThreadMessage(chatJid, m, { imagesEnabled, voiceEnabled, transcriptsByKey }),
  );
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
  custom_instructions?: string;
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

export async function localRegenerateConversation(
  conversationId: string,
  opts?: {
    triageId?: string;
    instanceContext?: string;
    chatInstructions?: string;
    includeEmojis?: boolean;
    stage2Only?: boolean;
    mode?: RegenerateMode;
    /** K2d: board_version fence — drop the stale generation when the board moved. */
    expectedBoardVersion?: number;
  },
): Promise<{
  card: DashboardCard | null;
  memory: ChatMemorySummary | null;
  instanceContext: string;
  chatInstructions: string;
  draftEmojisEnabled: boolean;
  /** K2d: true when the board_version fence lost — no draft was written. */
  boardVersionConflict?: boolean;
  warning?: string;
}> {
  const { row, memory, instanceContext, chatInstructions, draftEmojisEnabled, warning } =
    await regenerateConversationTriage(conversationId, opts);
  const contact = getContact(conversationId) ?? undefined;
  const memorySummary = memory ? toChatMemorySummary(memory) : null;
  if (!row) {
    // K2d: the board_version fence lost (a concurrent board move/Undo) — the
    // caller drops the stale generation instead of overwriting the board.
    return {
      card: null,
      memory: memorySummary,
      instanceContext,
      chatInstructions,
      draftEmojisEnabled,
      ...(opts?.expectedBoardVersion !== undefined ? { boardVersionConflict: true } : {}),
      ...(warning ? { warning } : {}),
    };
  }
  // K2a/K2d: stamp the card with the board snapshot it was generated against
  // (0/null when the conversation has no manual board state) so the UI's next
  // move/regenerate fences against the version this draft actually observed.
  const boardState = getBoardState(conversationId);
  const card = buildTriageCard(
    row,
    contact,
    row.status,
    memorySummary,
    boardState?.board_version ?? 0,
    boardState?.manual_column ?? null,
  );
  return {
    // K3: the regenerated card carries the conversation's latest shadow decision.
    card: { ...card, shadowDecision: listLatestShadowDecisions().get(conversationId) ?? null },
    memory: memorySummary,
    instanceContext,
    chatInstructions,
    draftEmojisEnabled,
    ...(warning ? { warning } : {}),
  };
}

export interface LocalActionResult {
  ok: boolean;
  status: number;
  message?: string;
  /** Machine-readable error kind (already_processed, send_failed, …). */
  code?: string;
  sentMessage?: ThreadMessage;
}

export interface LocalActionInput {
  triageId?: string;
  conversationId?: string;
  draftText?: string;
  quoted?: QuotedMessageRef;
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
  if (hasSentOutboxForTriage(triageId)) {
    // K1 replay guard: this record's reply already went out through the
    // outbox — never queue or send it a second time.
    return {
      ok: false,
      status: 409,
      code: "already_processed",
      message: "This draft was already approved and sent",
    };
  }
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
        triage_id: triageId,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to queue outbox row";
      console.error("[local] outbox insert failed:", message);
      return { ok: false, status: 500, code: "db_error", message };
    }

    let sendResult: { id?: string; message?: WaMessage | null };
    try {
      sendResult = await sendText(
        conversationId,
        text,
        input.quoted ? { quoted: input.quoted } : undefined,
      );
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Send via WhatsApp backend failed";
      try {
        markOutboxFailed(outboxId, message);
      } catch (dbError) {
        console.error("[local] failed to record outbox error:", dbError);
      }
      // triage_records.status stays pending_approval — retryable.
      if (error instanceof BackendSendError && (error.status === 400 || error.status === 404)) {
        return {
          ok: false,
          status: error.status,
          code: error.status === 404 ? "quoted_not_found" : "bad_request",
          message,
        };
      }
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
    const sentMessage: ThreadMessage = sendResult.message
      ? waMessageToThreadMessage(conversationId, sendResult.message, {
          imagesEnabled: false,
          voiceEnabled: false,
        })
      : {
          ...(sendResult.id ? { id: sendResult.id, fromMe: true, quotable: true } : {}),
          direction: "outbound",
          content: text,
          created_at: new Date().toISOString(),
          senderName: null,
          media: null,
          quoted: null,
        };
    return { ok: true, status: 200, sentMessage };
  } finally {
    inFlightApprovals.delete(triageId);
  }
}

export interface LocalMoveResult {
  ok: boolean;
  status: number;
  code?: string;
  message?: string;
  conversationId?: string;
  targetColumn?: BoardColumnId;
  previousColumn?: BoardColumnId | null;
  previousTriageId?: string | null;
  boardVersion?: number;
  needsDraft?: boolean;
  currentVersion?: number;
  /** Re-projected card after the move (null on failure / when unplaced). */
  card?: DashboardCard | null;
}

/**
 * Move one conversation to a Kanban column (K2a) — `POST /api/board/move`
 * backend. A pure workflow-state transition (NEVER sends a WhatsApp message):
 * `moveConversation` persists the compare-and-set board state, the moved
 * conversation is re-projected into its fresh card, and SSE listeners are
 * nudged so every open dashboard re-reads the board.
 */
export async function localMoveConversation(
  conversationId: string,
  targetColumn: BoardColumnId,
  opts?: { expectedVersion?: number; restoreTriageId?: string; isUndo?: boolean },
): Promise<LocalMoveResult> {
  const convRecords = listTriageRecordsForConversation(conversationId);
  if (
    (opts?.restoreTriageId && inFlightApprovals.has(opts.restoreTriageId)) ||
    convRecords.some((r) => inFlightApprovals.has(r.id))
  ) {
    return {
      ok: false,
      status: 409,
      code: "approval_in_flight",
      message: "Approval send in progress — wait for it to finish before moving",
    };
  }
  const result = moveConversation(conversationId, targetColumn, opts);
  if (!result.ok) return result;

  const contact = getContact(conversationId);
  const memoryRow = getChatMemory(conversationId);
  const conv = getConversation(conversationId);
  const boardState = getBoardState(conversationId);
  const projection = projectBoardColumns({
    conversations: [
      {
        id: conversationId,
        status: conv?.status ?? "unprocessed",
        last_message_at: conv?.last_message_at ?? new Date().toISOString(),
        contact: contact
          ? {
              display_name: contact.display_name,
              phone: contact.phone,
              sender_role: contact.sender_role,
            }
          : null,
        memory: memoryRow ? toChatMemorySummary(memoryRow) : null,
        boardState: boardState
          ? {
              manual_column: boardState.manual_column,
              moved_at: boardState.moved_at,
              board_version: boardState.board_version,
            }
          : null,
      },
    ],
    triageRecords: listTriageRecordsForConversation(conversationId),
  });
  const card =
    [...projection.actionNeeded, ...projection.waitingOnClient, ...projection.handled, ...projection.dismissed].find(
      (c) => c.conversationId === conversationId,
    ) ?? null;

  // K3: the re-projected card carries the conversation's latest shadow decision.
  const shadowDecision =
    card ? (listLatestShadowDecisions().get(conversationId) ?? null) : null;

  notifyLocalEvent("triage", {
    eventType: "UPDATE",
    conversationId,
    targetColumn,
    boardVersion: result.boardVersion,
    at: Date.now(),
  });

  return { ...result, card: card ? { ...card, shadowDecision } : card };
}

export interface LocalSendChatResult {
  ok: boolean;
  status: number;
  message?: ThreadMessage;
  error?: string;
}

/**
 * Send a human-typed message directly to any WhatsApp chat (direct or group)
 * from All Chats or as a follow-up inside the Reply Overlay. Follows the
 * outbox-first rule, reconciles any pending triage card for direct chats, and
 * emits SSE updates without invoking any LLM.
 */
export async function localSendChatMessage(
  conversationId: string,
  text: string,
  opts?: { quoted?: QuotedMessageRef },
): Promise<LocalSendChatResult> {
  const trimmed = text.trim();
  if (!trimmed) {
    return { ok: false, status: 400, error: "Message text is required" };
  }
  const toPhone = getContact(conversationId)?.phone ?? phoneFromJid(conversationId) ?? conversationId;
  let outboxId: string;
  try {
    outboxId = insertOutbox({
      conversation_id: conversationId,
      to_phone: toPhone,
      message_text: trimmed,
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : "Failed to queue outbox row";
    return { ok: false, status: 500, error: msg };
  }

  let sendResult: { id?: string; message?: WaMessage | null };
  try {
    sendResult = await sendText(
      conversationId,
      trimmed,
      opts?.quoted ? { quoted: opts.quoted } : undefined,
    );
  } catch (error) {
    const msg = error instanceof Error ? error.message : "Send via WhatsApp backend failed";
    try {
      markOutboxFailed(outboxId, msg);
    } catch {}
    if (error instanceof BackendSendError && (error.status === 400 || error.status === 404)) {
      return { ok: false, status: error.status, error: msg };
    }
    return { ok: false, status: 503, error: msg };
  }

  const nowIso = sendResult.message
    ? isoFromMessage(sendResult.message, { live: true })
    : new Date().toISOString();
  try {
    markOutboxSent(outboxId);
  } catch {}
  try {
    const changed = reconcileOutboundMessage(conversationId, nowIso);
    if (changed) notifyLocal();
  } catch {}
  notifyLocalEvent("conversation", {
    eventType: "message.new",
    conversationId,
    at: Date.now(),
  });
  notifyLocalEvent("outbox", {
    eventType: "sent",
    conversationId,
    at: Date.now(),
  });

  const message: ThreadMessage = sendResult.message
    ? waMessageToThreadMessage(conversationId, sendResult.message, {
        imagesEnabled: false,
        voiceEnabled: false,
      })
    : {
        ...(sendResult.id ? { id: sendResult.id, fromMe: true, quotable: true } : {}),
        direction: "outbound",
        content: trimmed,
        created_at: nowIso,
        senderName: null,
        media: null,
        quoted: null,
      };

  return {
    ok: true,
    status: 200,
    message,
  };
}
