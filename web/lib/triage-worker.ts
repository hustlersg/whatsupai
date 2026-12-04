import http from "node:http";
import {
  type ChatMemoryRow,
  type InsertTriageInput,
  type InsertShadowDecisionInput,
  type TriageRow,
  getChatMemory,
  getTriageRecord,
  hasShadowDecision,
  hasTriageRecord,
  recordInboundTriageAtomic,
  recordShadowDecisionAtomic,
  reconcileOutboundMessage,
  updateChatMemoryNotes,
  upsertContact,
  upsertConversation,
  upsertRegeneratedTriageAtomic,
} from "@/lib/crm-db";
import {
  DECISION_MODEL,
  SHADOW_CRITERIA_VERSION,
  classifyShadowDecision,
} from "@/lib/decision-classifier";
import { reloadInstanceAndSharedEnv } from "@/lib/env-loader";
import { callTriageLLM, isMockMode, mockTriageResult, type TriageResult } from "@/lib/triage";
import { resolveLlmTarget } from "@/lib/llm";
import { enrichMessagesWithTranscripts } from "@/lib/asr";
import { formatMemoryForPrompt, updateChatMemoryStage1 } from "@/lib/memory";
import { sanitizeError } from "@/lib/secrets";
import {
  readAiHistoryLimit,
  readDraftEmojisEnabled,
  readInstanceSettings,
  readTriageDebounceSeconds,
  writeInstanceSettings,
} from "@/lib/settings";
import { loadVisionAttachments } from "@/lib/vision";
import { notifyLocal, notifyLocalEvent } from "@/lib/local-events";
import {
  type WaChat,
  type WaMessage,
  backendBaseUrl,
  fetchChats,
  fetchMessages,
  isBackendConfigured,
  isDirectChat,
  isoFromMessage,
  isoFromTs,
  phoneFromJid,
} from "@/lib/wa-daemon";

/**
 * Background triage worker — the Next.js-owned consumer of the daemon's
 * `/api/events` SSE stream (PLAN.md § Background Worker). It triages inbound
 * WhatsApp messages even when zero browsers are open, with:
 *
 * - a **single-flight lock** (`inFlightByRecordId`) so concurrent triggers
 *   (SSE event + N dashboard GETs) coalesce into one LLM call per message;
 * - **per-conversation serialization** (`queueByConversation`) so two rapid
 *   messages in the same chat never race `supersedePendingForConversation`;
 * - a **startup catch-up scan** (`catchUpUntriagedChats`) for messages that
 *   arrived while the web process was down;
 * - a **persistent SSE loop** with exponential-backoff reconnects.
 *
 * All mutable state hangs off `globalThis` under a registered Symbol so HMR
 * rebuilds and separate server chunks share one worker, one lock, one queue.
 */

// ---- Board size cap (shared with dashboard sweep) ----
export const MAX_TRIAGED_CHATS = 30;
const CATCH_UP_CONCURRENCY = 3;
const BACKOFF_STEPS_MS = [500, 1000, 2000, 5000, 15000] as const;
const MAX_BACKOFF_MS = 15000;

interface WorkerLoopState {
  running: boolean;
  abort: AbortController | null;
  streamOpen: boolean;
  reconnects: number;
  lastEventAt: number | null;
  lastError: string | null;
  /** Events received during the CURRENT stream session (backoff reset flag). */
  sessionHadEvents: boolean;
}

interface CatchUpState {
  running: Promise<void> | null;
  rerunRequested: boolean;
  lastRunAt: number | null;
}

interface TriageWorkerState {
  inFlightByRecordId: Map<string, Promise<boolean>>;
  queueByConversation: Map<string, Promise<void>>;
  debounceTimers: Map<string, ReturnType<typeof setTimeout>>;
  catchUp: CatchUpState;
  loop: WorkerLoopState;
  signalsInstalled: boolean;
}

const WORKER_KEY = Symbol.for("whatsupai.triageWorker");

function workerState(): TriageWorkerState {
  const g = globalThis as unknown as Record<symbol, unknown>;
  let state = g[WORKER_KEY] as TriageWorkerState | undefined;
  if (!state) {
    state = {
      inFlightByRecordId: new Map<string, Promise<boolean>>(),
      queueByConversation: new Map<string, Promise<void>>(),
      debounceTimers: new Map<string, ReturnType<typeof setTimeout>>(),
      catchUp: { running: null, rerunRequested: false, lastRunAt: null },
      loop: {
        running: false,
        abort: null,
        streamOpen: false,
        reconnects: 0,
        lastEventAt: null,
        lastError: null,
        sessionHadEvents: false,
      },
      signalsInstalled: false,
    };
    g[WORKER_KEY] = state;
  } else if (!state.debounceTimers) {
    state.debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  }
  return state;
}

export interface TriageWorkerStatus {
  running: boolean;
  streamOpen: boolean;
  reconnects: number;
  lastEventAt: number | null;
  lastError: string | null;
  inFlight: number;
  catchUpRunning: boolean;
  lastCatchUpAt: number | null;
}

export function getTriageWorkerStatus(): TriageWorkerStatus {
  const { loop, catchUp, inFlightByRecordId } = workerState();
  return {
    running: loop.running,
    streamOpen: loop.streamOpen,
    reconnects: loop.reconnects,
    lastEventAt: loop.lastEventAt,
    lastError: loop.lastError,
    inFlight: inFlightByRecordId.size,
    catchUpRunning: catchUp.running !== null,
    lastCatchUpAt: catchUp.lastRunAt,
  };
}

// ---- LLM classification (mock-aware, heuristic fallback) ----

/**
 * Whether an inbound message should enter the Stage 1/Stage 2 triage pipeline.
 * Captionless videos (`[video]`) are ignored per PLAN.md; images (even without
 * captions) and text/captioned messages are triaged.
 */
export function isTriageableInbound(message: WaMessage | undefined): boolean {
  if (!message || message.from_me === 1) return false;
  if (message.media?.kind === "image" || message.media?.kind === "audio") return true;
  const text = (message.text ?? "").trim();
  if (!text) return false;
  if (message.media?.kind === "video" && text === "[video]") return false;
  return true;
}

/**
 * Stage 2: triage the target message with the chat's Stage 1 memory notes
 * prepended (`memoryContext`) and optional Base64 vision attachments (only
 * when `images_enabled` and the selected draft model supports `vision`).
 * Mock mode and LLM failures fall back to deterministic heuristics so a card
 * always lands.
 */
function formatMessageLineText(m: WaMessage): string {
  const qText = m.quoted?.text?.trim();
  const body = m.text ?? "";
  if (!qText) return body;
  const snippet = qText.length > 140 ? `${qText.slice(0, 140)}…` : qText;
  return `[replying to: "${snippet}"] ${body}`;
}

async function classifyMessage(
  chatJid: string,
  history: WaMessage[],
  targetMsg: WaMessage,
  memoryContext?: string,
  instanceContext?: string,
  onFallback?: (reason: string) => void,
  chatInstructions?: string,
  includeEmojis?: boolean,
): Promise<TriageResult> {
  const effectiveIncludeEmojis =
    includeEmojis !== undefined ? includeEmojis : readDraftEmojisEnabled();
  const targetText = formatMessageLineText(targetMsg);
  if (isMockMode()) {
    return mockTriageResult(targetText, { includeEmojis: effectiveIncludeEmojis });
  }
  const contextText = history
    .map((m) => `${m.from_me === 1 ? "outbound" : "inbound"}: ${formatMessageLineText(m)}`)
    .join("\n");
  let targetLabel = "draft";
  try {
    const target = resolveLlmTarget("draft");
    targetLabel = `${target.provider}/${target.model}`;
    if (target.provider === "mock") {
      return mockTriageResult(targetText, { includeEmojis: effectiveIncludeEmojis });
    }
    const images = await loadVisionAttachments(
      chatJid,
      history,
      targetMsg,
      target.provider,
      target.model,
    );
    return await callTriageLLM(contextText, targetText, {
      provider: target.provider,
      model: target.model,
      memoryContext,
      instanceContext,
      chatInstructions,
      includeEmojis: effectiveIncludeEmojis,
      images,
    });
  } catch (error) {
    const reason = sanitizeError(error);
    console.error(
      "[triage-worker] LLM triage failed; falling back to heuristics:",
      reason,
    );
    onFallback?.(`Stage 2 (${targetLabel}): ${reason}`);
    return mockTriageResult(targetText, { includeEmojis: effectiveIncludeEmojis });
  }
}

// ---- Triage pipeline (runs inside the conversation slot) ----

/**
 * The actual triage work for ONE target message. Must only be called while
 * holding the conversation's queue slot (or from `triageInboundMessage`'s
 * queued task). Never throws — a failure leaves no record and returns false.
 */
async function triagePipeline(
  chatJid: string,
  targetMsg: WaMessage,
  targetRecordId: string,
  history: WaMessage[],
): Promise<boolean> {
  try {
    if (hasTriageRecord(targetRecordId)) return false;

    const createdAt = isoFromMessage(targetMsg);
    // FK targets first — the worker may see a message before any browser
    // synced the chat. push_name from the client fills the display name
    // (coalesce in crm-db keeps an already-persisted name intact).
    upsertContact({
      id: chatJid,
      phone: phoneFromJid(chatJid),
      display_name: targetMsg.from_me === 0 ? (targetMsg.push_name || null) : null,
      created_at: createdAt,
    });
    upsertConversation({
      id: chatJid,
      contact_id: chatJid,
      last_message_at: createdAt,
      created_at: createdAt,
    });

    // Stage 1 context: when only the fallback single-message history is
    // available, top it up with the daemon's latest messages so the memory
    // update sees real context. Never blocks triage on a fetch failure.
    let stageHistory = history;
    if (stageHistory.length <= 1) {
      try {
        const fetched = await fetchMessages(chatJid, readAiHistoryLimit());
        if (fetched.length > stageHistory.length) stageHistory = fetched;
      } catch (error) {
        console.error(
          "[triage-worker] Stage 1 history top-up failed:",
          error instanceof Error ? error.message : error,
        );
      }
    }

    // Voice ASR (T5b): transcribe any available voice notes before Stage 1/2
    // so both mini-memory and reply drafts operate on the spoken words.
    const enriched = await enrichMessagesWithTranscripts(chatJid, stageHistory, targetMsg);
    stageHistory = enriched.messages;
    const effectiveTarget = enriched.targetMsg;

    // Stage 1 — per-chat mini-memory update (heuristic fallback inside).
    const memory = await updateChatMemoryStage1(chatJid, stageHistory, effectiveTarget);

    // Stage 2 — memory-aware triage with 2–3 labeled reply options.
    const result = await classifyMessage(
      chatJid,
      stageHistory,
      effectiveTarget,
      formatMemoryForPrompt(memory),
      undefined,
      undefined,
      memory?.custom_instructions,
    );

    const input: InsertTriageInput = {
      id: targetRecordId,
      message_id: effectiveTarget.id,
      conversation_id: chatJid,
      category: result.category,
      urgency_score: result.urgency,
      extracted_entities: result.extracted_entities,
      summary: result.summary,
      recommended_action: result.recommended_action,
      draft_reply: result.draft_reply || result.draft_replies[0]?.text || "",
      draft_options: result.draft_replies,
      raw_message: targetMsg.text,
      created_at: createdAt,
    };
    const inserted = recordInboundTriageAtomic(input);
    if (inserted) {
      notifyLocalEvent("triage", {
        eventType: "INSERT",
        conversationId: chatJid,
        triageId: targetRecordId,
        at: Date.now(),
      });
      // K3 shadow mode: mirror the Stage 2 classification as a synchronous
      // shadow receipt, then — when explicitly opted in — fire the Gemini
      // Decisions API OUTSIDE the conversation queue (never awaited, never
      // blocks triage, never mutates triage_records / board state).
      recordStage2ShadowDecision(chatJid, effectiveTarget.id, result);
      maybeQueueShadowDecision(chatJid, effectiveTarget, result);
    }
    return inserted;
  } catch (error) {
    console.error(
      "[triage-worker] triage failed (no record persisted):",
      error instanceof Error ? error.message : error,
    );
    return false;
  }
}

// ---- Shadow-mode decisions (K3 — advisory receipts, never actioned) ----

/**
 * Mirror the Stage 2 classification itself into `triage_shadow_decisions`
 * (model `stage2-shadow`). Synchronous + idempotent so the shadow badge always
 * has at least the Stage 2 signal for the latest message, and
 * `listLatestShadowDecisions` can compare the Gemini call against it.
 * A failure here must never fail the triage that just persisted.
 */
function recordStage2ShadowDecision(
  chatJid: string,
  messageId: string,
  result: TriageResult,
): void {
  const isSpam = result.category === "spam_noise";
  const receipt: InsertShadowDecisionInput = {
    message_id: messageId,
    conversation_id: chatJid,
    criteria_version: SHADOW_CRITERIA_VERSION,
    model: "stage2-shadow",
    source: "stage2",
    is_spam_prob: isSpam ? 1 : 0,
    needs_attention_prob: isSpam ? 0 : 1,
    disposition: isSpam ? "spam_noise" : "action_needed",
    stage2_category: result.category,
    stage2_urgency: result.urgency,
    disagrees_with_stage2: 0,
    created_at: new Date().toISOString(),
  };
  try {
    recordShadowDecisionAtomic(receipt);
  } catch (error) {
    console.error(
      "[triage-worker] stage2 shadow receipt failed:",
      sanitizeError(error),
    );
  }
}

/**
 * Opt-in Gemini Decisions API shadow pass for one freshly-triaged message.
 * Gate order: settings opt-in → configured `GEMINI_API_KEY` → not mock mode →
 * idempotent receipt guard. ALL of this runs OUTSIDE `enqueueOnConversation`
 * (the caller fire-and-forgets) so a slow/hanging classifier never blocks
 * inbound triage or the conversation queue. The async part NEVER hides,
 * dismisses, or mutates `triage_records` / `conversations` /
 * `conversation_board_state` — it only appends an advisory receipt and nudges
 * open dashboards.
 */
async function runShadowDecisionAsync(
  chatJid: string,
  targetMsg: WaMessage,
  result: TriageResult,
): Promise<void> {
  try {
    const messageId = targetMsg.id;
    if (hasShadowDecision(messageId, SHADOW_CRITERIA_VERSION, DECISION_MODEL)) return;

    const outcome = await classifyShadowDecision({
      messageId,
      conversationId: chatJid,
      text: formatMessageLineText(targetMsg),
      stage2Category: result.category,
      stage2Urgency: result.urgency,
    });

    recordShadowDecisionAtomic({
      message_id: messageId,
      conversation_id: chatJid,
      criteria_version: SHADOW_CRITERIA_VERSION,
      model: DECISION_MODEL,
      source: "gemini",
      is_spam_prob: outcome.isSpamProb,
      needs_attention_prob: outcome.needsAttentionProb,
      disposition: outcome.disposition,
      disposition_confidence: outcome.dispositionConfidence,
      stage2_category: result.category,
      stage2_urgency: result.urgency,
      disagrees_with_stage2: outcome.disagreesWithStage2 ? 1 : 0,
      error_code: outcome.errorCode,
      raw_json: JSON.stringify(outcome.raw ?? {}),
      created_at: new Date().toISOString(),
    });
    // Refresh open dashboards so the shadow badge appears without a reload.
    notifyLocal();
  } catch (error) {
    // Shadow mode is advisory by contract — a receipt write or FK hiccup
    // (e.g. conversation cascaded away mid-flight) must never surface.
    console.error(
      "[triage-worker] shadow decision failed:",
      sanitizeError(error),
    );
  }
}

/**
 * Fire-and-forget shadow decision for a JUST-inserted triage record. Reads the
 * opt-in gates synchronously (so the setting applies to THIS message), then
 * drops the async work on the floor — the returned promise is deliberately
 * not awaited by the pipeline.
 */
function maybeQueueShadowDecision(
  chatJid: string,
  targetMsg: WaMessage,
  result: TriageResult,
): void {
  try {
    let enabled: boolean;
    try {
      enabled = readInstanceSettings().shadow_decision_enabled;
    } catch {
      return; // settings unavailable — shadow mode stays OFF
    }
    if (!enabled) return;
    if (!process.env.GEMINI_API_KEY?.trim()) return;
    if (isMockMode()) return;
    void runShadowDecisionAsync(chatJid, targetMsg, result);
  } catch (error) {
    console.error(
      "[triage-worker] shadow decision gate failed:",
      sanitizeError(error),
    );
  }
}

/**
 * Queued task body for one message. Resolves the CURRENT triage target
 * first: if our message has since been answered or superseded by a newer
 * inbound text, triage that one instead (inline — we already hold the
 * conversation slot, so recursing through the queue would deadlock it).
 */
async function runTriageTask(
  chatJid: string,
  message: WaMessage,
  recordId: string,
  prefetchedHistory: WaMessage[] | undefined,
): Promise<boolean> {
  try {
    if (hasTriageRecord(recordId)) return false;

    let history = prefetchedHistory ?? [];
    if (history.length === 0) {
      try {
        history = await fetchMessages(chatJid, readAiHistoryLimit());
      } catch (error) {
        console.error(
          "[triage-worker] history fetch failed:",
          error instanceof Error ? error.message : error,
        );
        history = [];
      }
    }
    if (history.length === 0) history = [message];

    const idx = history.findIndex((m) => m.id === message.id);
    if (idx >= 0 && idx < history.length - 1) {
      // Our message is stale — something newer exists in this chat.
      const latest = history[history.length - 1];
      if (latest.from_me === 1) return false; // agent already replied
      if (isTriageableInbound(latest)) {
        const latestRecordId = `${chatJid}|${latest.id}`;
        if (hasTriageRecord(latestRecordId)) return false;
        return await triagePipeline(chatJid, latest, latestRecordId, history);
      }
      return false;
    }

    return await triagePipeline(chatJid, message, recordId, history);
  } finally {
    workerState().inFlightByRecordId.delete(recordId);
  }
}

/** Serialize tasks per conversation; the tail self-cleans once it settles. */
function enqueueOnConversation<T>(chatJid: string, task: () => Promise<T>): Promise<T> {
  const state = workerState();
  const prev = state.queueByConversation.get(chatJid);
  const run: Promise<T> = prev ? prev.then(task, task) : task();
  const tail: Promise<void> = run.then(
    () => undefined,
    () => undefined,
  );
  state.queueByConversation.set(chatJid, tail);
  void tail.then(() => {
    if (state.queueByConversation.get(chatJid) === tail) {
      state.queueByConversation.delete(chatJid);
    }
  });
  return run;
}

/**
 * Triage one inbound message. Concurrent callers for the SAME message share
 * one in-flight promise (single-flight — zero duplicate LLM calls); callers
 * for DIFFERENT messages of the same chat are serialized so supersede/insert
 * ordering matches message ordering. Returns true when this call resulted in
 * a freshly inserted triage record.
 */
export function triageInboundMessage(
  chatJid: string,
  message: WaMessage,
  prefetchedHistory?: WaMessage[],
): Promise<boolean> {
  if (!isDirectChat(chatJid)) return Promise.resolve(false);
  if (!isTriageableInbound(message)) return Promise.resolve(false);

  const recordId = `${chatJid}|${message.id}`;
  const state = workerState();

  const inFlight = state.inFlightByRecordId.get(recordId);
  if (inFlight) return inFlight;
  if (hasTriageRecord(recordId)) return Promise.resolve(false);

  const work = enqueueOnConversation(chatJid, () =>
    runTriageTask(chatJid, message, recordId, prefetchedHistory),
  );
  // Register BEFORE any await so a concurrent trigger coalesces onto this
  // exact promise instead of starting a second LLM call.
  state.inFlightByRecordId.set(recordId, work);
  return work;
}

// ---- Startup catch-up scan ----

/**
 * Upsert contacts/conversations for direct chats and sweep the most recent
 * `MAX_TRIAGED_CHATS` with bounded concurrency and per-chat fault isolation.
 * Shared by both the background catch-up scan and `localDashboardPayload`.
 */
export async function syncAndSweepDirectChats(
  directChats: WaChat[],
  opts?: { concurrency?: number; logPrefix?: string },
): Promise<void> {
  const concurrency = Math.max(1, opts?.concurrency ?? CATCH_UP_CONCURRENCY);
  const logPrefix = opts?.logPrefix ?? "[triage-worker] catch-up";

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
  let index = 0;
  const workers = Array.from(
    { length: Math.min(concurrency, slice.length) },
    async () => {
      while (index < slice.length) {
        const chat = slice[index];
        index += 1;
        try {
          const messages = await fetchMessages(chat.jid, readAiHistoryLimit());
          const latest = messages[messages.length - 1];
          if (!latest) continue;
          if (latest.from_me === 1) {
            const changed = reconcileOutboundMessage(
              chat.jid,
              isoFromMessage(latest),
            );
            if (changed) {
              notifyLocalEvent("triage", {
                eventType: "UPDATE",
                conversationId: chat.jid,
                at: Date.now(),
              });
            }
          } else if (isTriageableInbound(latest)) {
            await triageInboundMessage(chat.jid, latest, messages);
          }
        } catch (error) {
          console.error(
            `${logPrefix} failed for ${chat.jid}:`,
            sanitizeError(error),
          );
        }
      }
    },
  );
  await Promise.all(workers);
}

async function runCatchUpScan(): Promise<void> {
  if (!isBackendConfigured()) return;
  let chats: WaChat[];
  try {
    chats = await fetchChats();
  } catch (error) {
    console.error(
      "[triage-worker] catch-up: chats fetch failed:",
      sanitizeError(error),
    );
    return;
  }

  const directChats = chats.filter((c) => isDirectChat(c.jid));
  await syncAndSweepDirectChats(directChats, {
    concurrency: CATCH_UP_CONCURRENCY,
    logPrefix: "[triage-worker] catch-up",
  });
}

/**
 * Coalesced catch-up: only one scan runs at a time; requests arriving during
 * a scan mark a rerun and ONE follow-up pass executes afterwards.
 */
export function catchUpUntriagedChats(): Promise<void> {
  const state = workerState();
  if (state.catchUp.running) {
    state.catchUp.rerunRequested = true;
    return state.catchUp.running;
  }
  const pass = (async () => {
    try {
      await runCatchUpScan();
      state.catchUp.lastRunAt = Date.now();
    } finally {
      state.catchUp.running = null;
      if (state.catchUp.rerunRequested) {
        state.catchUp.rerunRequested = false;
        await catchUpUntriagedChats();
      }
    }
  })();
  state.catchUp.running = pass;
  return pass;
}

// ---- Persistent SSE loop ----

function sleep(ms: number, signal: AbortSignal | null): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    // Keep Node's event loop free to exit while a backoff sleeps.
    (timer as unknown as { unref?: () => void }).unref?.();
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}

function clearDebounceTimer(chatJid: string): void {
  const timers = workerState().debounceTimers;
  const existing = timers.get(chatJid);
  if (existing) {
    clearTimeout(existing);
    timers.delete(chatJid);
  }
}

function scheduleDebouncedTriage(chatJid: string, fallbackMsg: WaMessage, delaySeconds: number): void {
  clearDebounceTimer(chatJid);
  const timer = setTimeout(() => {
    workerState().debounceTimers.delete(chatJid);
    void (async () => {
      let messages: WaMessage[] = [];
      try {
        messages = await fetchMessages(chatJid, readAiHistoryLimit());
      } catch {
        messages = [fallbackMsg];
      }
      const latest = messages[messages.length - 1] ?? fallbackMsg;
      if (latest.from_me === 1 || !isTriageableInbound(latest)) return;
      await triageInboundMessage(chatJid, latest, messages);
    })();
  }, delaySeconds * 1000);
  (timer as unknown as { unref?: () => void }).unref?.();
  workerState().debounceTimers.set(chatJid, timer);
}

/** Handle one parsed daemon event. Returns false when the payload is unknown. */
async function handleDaemonEvent(payload: {
  type?: string;
  source?: string;
  message?: WaMessage;
}): Promise<void> {
  const state = workerState();
  state.loop.lastEventAt = Date.now();
  state.loop.sessionHadEvents = true;

  switch (payload.type) {
    case "hello":
      // The daemon greets every new SSE subscriber — a fresh catch-up makes
      // the worker self-heal after any daemon restart or missed window.
      void catchUpUntriagedChats();
      return;
    case "sync":
      void catchUpUntriagedChats();
      notifyLocalEvent("conversation", { eventType: "sync", at: Date.now() });
      return;
    case "chat.updated":
      notifyLocalEvent("conversation", { eventType: "chat.updated", at: Date.now() });
      return;
    case "message.status":
      notifyLocalEvent("outbox", { eventType: "message.status", at: Date.now() });
      return;
    case "message.new": {
      const msg = payload.message;
      if (!msg) return;
      notifyLocalEvent("conversation", { eventType: "message.new", at: Date.now() });
      if (!isDirectChat(msg.chat_jid)) return;

      const nowMs = Date.now();
      const liveMsg: WaMessage =
        payload.source !== "append" &&
        !(typeof msg.received_at_ms === "number" && msg.received_at_ms > 0) &&
        msg.timestamp === Math.floor(nowMs / 1000)
          ? { ...msg, received_at_ms: nowMs }
          : msg;
      const createdAt = isoFromMessage(liveMsg);
      upsertContact({
        id: liveMsg.chat_jid,
        phone: phoneFromJid(liveMsg.chat_jid),
        display_name: liveMsg.from_me === 0 ? (liveMsg.push_name || null) : null,
        created_at: createdAt,
      });
      upsertConversation({
        id: liveMsg.chat_jid,
        contact_id: liveMsg.chat_jid,
        last_message_at: createdAt,
        created_at: createdAt,
      });

      if (liveMsg.from_me === 1) {
        // `append` = history backfill of old outbound messages — never a
        // signal that a current draft lost its slot.
        if (payload.source !== "append") {
          clearDebounceTimer(liveMsg.chat_jid);
          const changed = reconcileOutboundMessage(liveMsg.chat_jid, createdAt);
          if (changed) {
            notifyLocalEvent("triage", {
              eventType: "UPDATE",
              conversationId: liveMsg.chat_jid,
              at: Date.now(),
            });
          }
        }
        return;
      }

      if (!isTriageableInbound(liveMsg)) return;
      if (payload.source === "append") {
        // Backfilled inbound: only triage when it is still the chat's
        // unanswered latest message (an agent reply may already follow it).
        let messages: WaMessage[] = [];
        try {
          messages = await fetchMessages(liveMsg.chat_jid, readAiHistoryLimit());
        } catch {
          return;
        }
        const latest = messages[messages.length - 1];
        if (isTriageableInbound(latest)) {
          void triageInboundMessage(liveMsg.chat_jid, latest, messages);
        }
        return;
      }
      const debounceSec = readTriageDebounceSeconds();
      if (debounceSec > 0) {
        scheduleDebouncedTriage(liveMsg.chat_jid, liveMsg, debounceSec);
      } else {
        void triageInboundMessage(liveMsg.chat_jid, liveMsg);
      }
      return;
    }
    default:
      return;
  }
}

/** Parsed daemon SSE payload shape (`data: <JSON>` lines). */
interface DaemonEvent {
  type?: string;
  source?: string;
  message?: WaMessage;
}

/**
 * Read one SSE session to completion. Throws on connect failure/stream error.
 *
 * Uses `node:http` instead of `fetch` ON PURPOSE: Next.js patches the global
 * fetch for its caching/instrumentation layer, and inside the server runtime
 * that patch terminates long-lived SSE response bodies almost immediately
 * (observed as undici's `TypeError: terminated` right after the daemon's
 * hello event). A raw http request bypasses the patch and keeps the stream
 * open for the worker's lifetime.
 *
 * Events are handled strictly in order: each parsed payload is appended to a
 * promise chain, so a slow handler (LLM call) back-pressures the queue exactly
 * like the previous read-loop did.
 */
function readEventStream(signal: AbortSignal | null): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const url = new URL(`${backendBaseUrl()}/api/events`);
    let settled = false;
    let request: http.ClientRequest;
    const cleanupAbort = (): void => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = (): void => {
      cleanupAbort();
      request?.destroy();
      workerState().loop.streamOpen = false;
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    request = http.request(
      {
        hostname: url.hostname,
        port: url.port || (url.protocol === "https:" ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method: "GET",
        headers: { accept: "text/event-stream" },
      },
      (res) => {
        if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
          cleanupAbort();
          res.resume();
          reject(new Error(`events stream unavailable (HTTP ${res.statusCode ?? "none"})`));
          return;
        }
        workerState().loop.streamOpen = true;

        const decoder = new TextDecoder();
        let buffer = "";
        let chain: Promise<void> = Promise.resolve();
        const feed = (chunk: Buffer | string): void => {
          buffer += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed.startsWith("data:")) continue;
            let payload: DaemonEvent | null = null;
            try {
              payload = JSON.parse(trimmed.slice(5).trim()) as DaemonEvent;
            } catch {
              continue;
            }
            if (!payload?.type) continue;
            chain = chain.then(
              () => handleDaemonEvent(payload as DaemonEvent),
              () => undefined,
            );
          }
        };

        res.on("data", feed);
        res.on("error", (error) => {
          cleanupAbort();
          workerState().loop.streamOpen = false;
          reject(error);
        });
        res.on("end", () => {
          cleanupAbort();
          workerState().loop.streamOpen = false;
          // Resolve only after every queued handler has settled, so a burst
          // of events that arrived just before the close is fully processed.
          chain.then(
            () => resolve(),
            () => resolve(),
          );
        });
      },
    );
    request.on("error", (error) => {
      cleanupAbort();
      workerState().loop.streamOpen = false;
      reject(error);
    });
    request.end();
  });
}

async function runWorkerLoop(state: TriageWorkerState): Promise<void> {
  let backoffIndex = 0;
  while (state.loop.running && !state.loop.abort?.signal.aborted) {
    const signal = state.loop.abort?.signal ?? null;
    state.loop.sessionHadEvents = false;
    let lastError: string | null = null;
    try {
      await readEventStream(signal);
      lastError = "eof";
    } catch (error) {
      if (signal?.aborted) break;
      lastError = error instanceof Error ? error.message : String(error);
      state.loop.lastError = lastError;
    }
    if (!state.loop.running || signal?.aborted) break;

    state.loop.reconnects += 1;
    const delay = BACKOFF_STEPS_MS[Math.min(backoffIndex, BACKOFF_STEPS_MS.length - 1)];
    backoffIndex = Math.min(backoffIndex + 1, BACKOFF_STEPS_MS.length - 1);
    console.error(
      `[triage-worker] SSE stream ended (${lastError}); reconnecting in ${delay}ms (attempt ${state.loop.reconnects})`,
    );
    await sleep(delay, signal);
    // A session that actually delivered events resets the backoff schedule.
    if (state.loop.sessionHadEvents) backoffIndex = 0;
  }
}

function installSignalCleanup(state: TriageWorkerState): void {
  if (state.signalsInstalled) return;
  state.signalsInstalled = true;
  // Next.js installs its own graceful-shutdown signal handlers; when one
  // existed BEFORE ours, that handler already terminates the process —
  // re-raising would double-signal it. Only re-raise when we were the sole
  // handler (otherwise our handler would swallow the default fatal exit).
  const hadSigterm = process.listenerCount("SIGTERM") > 0;
  const hadSigint = process.listenerCount("SIGINT") > 0;
  const handler = (signal: NodeJS.Signals) => {
    stopTriageWorker();
    const preexisting = signal === "SIGTERM" ? hadSigterm : signal === "SIGINT" ? hadSigint : false;
    if (!preexisting) {
      // We replaced the default fatal behavior — re-raise so the process
      // still exits with the expected semantics.
      process.kill(process.pid, signal);
    }
  };
  process.once("SIGTERM", handler);
  process.once("SIGINT", handler);
}

/**
 * Start the SSE worker (idempotent). No-op in mock mode or without a
 * configured daemon. Kicks off an initial catch-up pass immediately; the
 * daemon's `hello` event re-triggers it once the stream is actually live.
 */
export function startTriageWorker(): void {
  if (process.env.TRIAGE_MOCK === "true") return;
  if (!isBackendConfigured()) return;

  const state = workerState();
  if (state.loop.running) return;
  state.loop.running = true;
  state.loop.abort = new AbortController();
  installSignalCleanup(state);
  void runWorkerLoop(state);
  void catchUpUntriagedChats();
}

/** Same as `startTriageWorker`, for route handlers (idempotent, cheap). */
export function ensureTriageWorkerStarted(): void {
  startTriageWorker();
}

export function stopTriageWorker(): void {
  const state = workerState();
  state.loop.running = false;
  state.loop.abort?.abort();
  state.loop.abort = null;
  state.loop.streamOpen = false;
  for (const timer of state.debounceTimers.values()) {
    clearTimeout(timer);
  }
  state.debounceTimers.clear();
}

export type RegenerateMode = "both" | "stage1" | "stage2";

export interface RegenerateTriageResult {
  row: TriageRow | null;
  memory: ChatMemoryRow | null;
  instanceContext: string;
  chatInstructions: string;
  draftEmojisEnabled: boolean;
  warning?: string;
}

/**
 * Manually regenerate Stage 1 mini-memory, Stage 2 triage/drafts, or both for
 * one conversation. Serialized through the conversation's queue slot so it
 * never races background SSE triage.
 *
 * K2d: `expectedBoardVersion` compare-and-set fences the regenerated draft
 * against concurrent board moves — when the board moved since the caller
 * observed it, the stale generation is dropped (`row: null` + `warning`) so
 * Undo wins over in-flight LLM work.
 */
export async function regenerateConversationTriage(
  chatJid: string,
  opts?: {
    triageId?: string;
    instanceContext?: string;
    chatInstructions?: string;
    includeEmojis?: boolean;
    stage2Only?: boolean;
    mode?: RegenerateMode;
    expectedBoardVersion?: number;
  },
): Promise<RegenerateTriageResult> {
  reloadInstanceAndSharedEnv();
  if (opts?.instanceContext !== undefined) {
    writeInstanceSettings({ instance_context: opts.instanceContext });
  }
  if (opts?.includeEmojis !== undefined) {
    writeInstanceSettings({ draft_emojis_enabled: opts.includeEmojis });
  }
  if (opts?.chatInstructions !== undefined) {
    updateChatMemoryNotes(chatJid, { custom_instructions: opts.chatInstructions });
  }
  const currentSettings = readInstanceSettings();
  const effectiveContext =
    opts?.instanceContext !== undefined
      ? opts.instanceContext.trim()
      : currentSettings.instance_context.trim();
  const effectiveIncludeEmojis =
    opts?.includeEmojis !== undefined
      ? opts.includeEmojis
      : currentSettings.draft_emojis_enabled;
  const effectiveChatInstructions =
    opts?.chatInstructions !== undefined
      ? opts.chatInstructions.trim()
      : (getChatMemory(chatJid)?.custom_instructions ?? "").trim();
  const mode: RegenerateMode = opts?.mode ?? (opts?.stage2Only ? "stage2" : "both");

  return enqueueOnConversation(chatJid, async () => {
    const rawHistory = await fetchMessages(chatJid, readAiHistoryLimit());
    if (rawHistory.length === 0) {
      throw new Error("No messages found for this conversation");
    }
    const latestInbound = [...rawHistory].reverse().find((m) => m.from_me === 0);
    const targetMsg = latestInbound ?? rawHistory[rawHistory.length - 1];
    const createdAt = isoFromMessage(targetMsg);

    upsertContact({
      id: chatJid,
      phone: phoneFromJid(chatJid),
      display_name: targetMsg.from_me === 0 ? (targetMsg.push_name || null) : null,
      created_at: createdAt,
    });
    upsertConversation({
      id: chatJid,
      contact_id: chatJid,
      last_message_at: createdAt,
      created_at: createdAt,
    });

    const enriched = await enrichMessagesWithTranscripts(chatJid, rawHistory, targetMsg);
    const stageHistory = enriched.messages;
    const effectiveTarget = enriched.targetMsg;

    const warnings: string[] = [];
    const memory =
      mode === "stage2"
        ? getChatMemory(chatJid)
        : await updateChatMemoryStage1(chatJid, stageHistory, effectiveTarget, {
            force: true,
            instanceContext: effectiveContext,
            chatInstructions: effectiveChatInstructions,
            onFallback: (reason) => warnings.push(reason),
          });

    const existingRecord = opts?.triageId ? getTriageRecord(opts.triageId) : null;
    if (mode === "stage1") {
      notifyLocal();
      return {
        row: existingRecord,
        memory,
        instanceContext: effectiveContext,
        chatInstructions: effectiveChatInstructions,
        draftEmojisEnabled: effectiveIncludeEmojis,
        ...(warnings.length > 0 ? { warning: warnings.join(" | ") } : {}),
      };
    }

    let stage2Failed = false;
    const result = await classifyMessage(
      chatJid,
      stageHistory,
      effectiveTarget,
      formatMemoryForPrompt(memory),
      effectiveContext,
      (reason) => {
        stage2Failed = true;
        warnings.push(reason);
      },
      effectiveChatInstructions,
      effectiveIncludeEmojis,
    );

    const existingWasReal =
      Boolean(existingRecord) &&
      existingRecord?.extracted_entities?.mock !== true;

    const row =
      stage2Failed && existingWasReal && existingRecord
        ? existingRecord
        : upsertRegeneratedTriageAtomic({
            id: opts?.triageId || `${chatJid}|${effectiveTarget.id}`,
            targetTriageId: opts?.triageId,
            message_id: effectiveTarget.id,
            conversation_id: chatJid,
            category: result.category,
            urgency_score: result.urgency,
            extracted_entities: result.extracted_entities,
            summary: result.summary,
            recommended_action: result.recommended_action,
            draft_reply: result.draft_reply || result.draft_replies[0]?.text || "",
            draft_options: result.draft_replies,
            raw_message: targetMsg.text,
            // Reopened/refreshed drafts are NEW working items: stamp them with
            // now (never the stale inbound timestamp) so they sort to the top
            // of Action Needed and survive reconcileOutboundMessage sweeps
            // (a draft created_at <= the last outbound message would be
            // instantly superseded).
            created_at: new Date().toISOString(),
            // K2d fencing: drop the generation when the board moved meanwhile.
            expectedBoardVersion: opts?.expectedBoardVersion,
          });

    if (!row) {
      // upsertRegeneratedTriageAtomic returned null: the board_version fence
      // lost (a concurrent board move/Undo). Surface it instead of a phantom
      // card — the caller drops the stale generation.
      warnings.push("Board state changed during draft generation — refresh and retry");
    }

    notifyLocal();
    return {
      row,
      memory,
      instanceContext: effectiveContext,
      chatInstructions: effectiveChatInstructions,
      draftEmojisEnabled: effectiveIncludeEmojis,
      ...(warnings.length > 0 ? { warning: warnings.join(" | ") } : {}),
    };
  });
}
