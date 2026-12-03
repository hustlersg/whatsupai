import { z } from "zod";
import {
  getChatMemory,
  upsertChatMemory,
  type ChatMemoryRow,
} from "@/lib/crm-db";
import { generateStructured, resolveLlmTarget, type LlmProvider } from "@/lib/llm";
import { getModelCapabilities } from "@/lib/model-discovery";
import { sanitizeError } from "@/lib/secrets";
import { readAiHistoryLimit, readInstanceSettings, readRoleMaxTokens } from "@/lib/settings";
import { loadVisionAttachments } from "@/lib/vision";
import type { WaMessage } from "@/lib/wa-daemon";

/**
 * Stage 1 — per-chat rolling mini-memory (PLAN.md § Background Worker,
 * Two-Stage LLM Router & Model Discovery). Reads `[existing chat_memory] +
 * [new messages since last update]`, updates `chat_memory` in crm.db, and
 * feeds `formatMemoryForPrompt(memory)` into Stage 2's triage prompt.
 *
 * Domain-agnostic by design: extracts concrete facts, dates, amounts,
 * commitments, and tone from whatever topic the conversation covers, honoring
 * optional per-instance operator instructions (`instance_context`).
 */

export const MemoryFactSchema = z.object({
  key: z.string(),
  value: z.string(),
});

export const ChatMemoryUpdateSchema = z.object({
  summary: z.string(),
  facts: z.array(MemoryFactSchema),
  tone: z.string(),
});

export type ChatMemoryUpdate = z.infer<typeof ChatMemoryUpdateSchema>;

const MEMORY_SYSTEM_PROMPT =
  `You maintain a rolling per-chat mini-memory for a WhatsApp conversation. ` +
  `You are given the chat's CURRENT memory (if any), optional operator ` +
  `instructions/context for this WhatsApp number, and the conversation messages.\n\n` +
  `Return ONE JSON object with:\n` +
  `- summary: 2-3 concise sentences forming an "Overall Summary / Open Actions" ` +
  `brief covering: (1) who this contact is and what the conversation is about, ` +
  `(2) where things currently stand including any open commitments or items either ` +
  `side still owes or promised, and (3) the recommended next action (merge prior ` +
  `context with the new messages).\n` +
  `- facts: an array of {key, value} pairs — concrete specifics mentioned in the ` +
  `chat (names, dates, deadlines, amounts/prices, items/topics, reference numbers, ` +
  `locations, preferences, or anything requested in the operator instructions). ` +
  `Keep at most 10 pairs; reuse existing keys when a value changes. Omit empty or ` +
  `irrelevant facts.\n` +
  `- tone: one short label for the contact's tone (direct/warm/formal/casual/` +
  `urgent/spammy). "-" when unclear.\n\n` +
  `Never invent facts that are not supported by the messages.`;

// ---- Prompt formatting (Stage 2 input) ----

/**
 * Render the memory as a compact prompt block. Returns "" when the memory is
 * null or entirely empty so Stage 2 omits the section cleanly.
 */
export function formatMemoryForPrompt(memory: ChatMemoryRow | null): string {
  if (!memory) return "";
  const lines: string[] = [];
  const summary = memory.summary.trim();
  if (summary) lines.push(`Overall Summary / Open Actions: ${summary}`);
  const factEntries = Object.entries(memory.facts ?? {}).filter(
    ([key, value]) => key.trim() && String(value).trim(),
  );
  if (factEntries.length > 0) {
    lines.push(`Facts: ${factEntries.map(([key, value]) => `${key}: ${String(value).trim()}`).join("; ")}`);
  }
  const commitments = memory.open_commitments.trim();
  if (commitments && commitments !== "-") lines.push(`Open commitments: ${commitments}`);
  const tone = memory.tone.trim();
  if (tone) lines.push(`Tone: ${tone}`);
  return lines.join("\n");
}

// ---- Deterministic heuristic fallback (mock provider + LLM failures) ----

/** Facts strictly carried over from the existing row (values stringified). */
function existingFacts(existing: ChatMemoryRow | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existing) return out;
  for (const [key, value] of Object.entries(existing.facts ?? {})) {
    const text = String(value).trim();
    if (key.trim() && text) out[key] = text;
  }
  return out;
}

const AMOUNT_RE = /(?:[$€£¥]\s?[\d][\d,.]*\s*[kKmM]?|\b(?:SGD|USD|EUR|MYR)\s?[\d][\d,.]*\s*[kKmM]?)/i;
const DATE_TIME_RE =
  /\b(?:\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*(?:\s+\d{2,4})?|today|tonight|tomorrow|next\s+(?:week|month)|monday|tuesday|wednesday|thursday|friday|saturday|sunday|\d{1,2}(?::\d{2})?\s*(?:am|pm))\b/i;
const REF_RE = /\b(?:ref|order|invoice|quote|ticket|id)\s*[:#-]?\s*([A-Z0-9-]{3,20})/i;
const URGENT_RE = /\b(urgent|asap|immediately|right away|deadline)\b/i;
const SPAM_RE = /\b(loan|prize|winner|crypto|promotion|subscribe|click here|free money)\b/i;

function firstMatch(texts: string[], re: RegExp): string | null {
  for (const text of texts) {
    const match = text.match(re);
    if (match) {
      const captured = (match[1] ?? match[0] ?? "").trim();
      if (captured) return captured;
    }
  }
  return null;
}

/**
 * Domain-agnostic deterministic merger used by the mock provider AND as the
 * fallback when a real LLM call fails: preserves existing facts/commitments/tone,
 * extracts generic cues (name, amounts, dates, references), and refreshes the
 * summary. Never throws, never calls the network.
 */
export function mockMemoryUpdate(
  existing: ChatMemoryRow | null,
  newMessages: WaMessage[],
): { summary: string; facts: Record<string, string>; open_commitments: string; tone: string } {
  const facts = existingFacts(existing);
  const texts = newMessages
    .map((m) => (m.text ?? "").trim())
    .filter((text) => text.length > 0);

  const name = newMessages
    .map((m) => (m.push_name ?? "").trim())
    .find((candidate) => candidate.length > 0);
  if (name && !facts.name) facts.name = name;

  const amount = firstMatch(texts, AMOUNT_RE);
  if (amount) facts.amount = amount;
  const dateOrTime = firstMatch(texts, DATE_TIME_RE);
  if (dateOrTime) facts.date_or_time = dateOrTime;
  const ref = firstMatch(texts, REF_RE);
  if (ref) facts.reference = ref;

  const cueParts: string[] = [];
  if (facts.amount) cueParts.push(`amount ${facts.amount}`);
  if (facts.date_or_time) cueParts.push(`timing ${facts.date_or_time}`);
  if (facts.reference) cueParts.push(`ref ${facts.reference}`);

  const latest = texts[texts.length - 1] ?? "";
  const contact = name ?? facts.name ?? "";
  let summary: string;
  if (cueParts.length > 0) {
    summary =
      `${contact ? `${contact}: ` : ""}${cueParts.join("; ")}` +
      (latest ? ` — latest: "${latest.slice(0, 80)}${latest.length > 80 ? "…" : ""}"` : "");
  } else if (latest) {
    summary =
      `${contact ? `${contact}: ` : ""}latest message: "${latest.slice(0, 100)}${latest.length > 100 ? "…" : ""}"` +
      ` (${newMessages.length} message${newMessages.length === 1 ? "" : "s"})`;
  } else {
    summary = existing?.summary ?? "";
  }

  const spammy = texts.some((text) => SPAM_RE.test(text));
  let tone: string;
  if (spammy) tone = "spammy";
  else if (texts.some((text) => URGENT_RE.test(text))) tone = "urgent";
  else tone = existing?.tone?.trim() || "neutral";

  return {
    summary: summary.trim(),
    facts,
    open_commitments: "",
    tone,
  };
}

// ---- Stage 1 entry point ----

/** Earliest-first ordering for prompt assembly and watermark math. */
function byTimestampAsc(a: WaMessage, b: WaMessage): number {
  return a.timestamp - b.timestamp;
}

/** `[{key, value}]` → trimmed `Record<string, string>` (empty keys dropped). */
function factsRecord(pairs: { key: string; value: string }[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pair of pairs) {
    const key = pair.key.trim();
    const value = typeof pair.value === "string" ? pair.value.trim() : String(pair.value);
    if (!key || !value) continue;
    out[key] = value;
  }
  return out;
}

function serializeExistingMemory(existing: ChatMemoryRow | null): string {
  if (!existing) return "(none — first memory for this chat)";
  const block = formatMemoryForPrompt(existing);
  return block || "(empty — memory row exists but has no notes yet)";
}

function formatQuotedPrefix(m: WaMessage): string {
  const qText = m.quoted?.text?.trim();
  if (!qText) return "";
  const snippet = qText.length > 140 ? `${qText.slice(0, 140)}…` : qText;
  return `[replying to: "${snippet}"] `;
}

function serializeMessages(messages: WaMessage[]): string {
  return messages
    .slice()
    .sort(byTimestampAsc)
    .map(
      (m) =>
        `[${new Date(m.timestamp * 1000).toISOString()}] ` +
        `${m.from_me === 1 ? "outbound (me)" : "inbound"}: ${formatQuotedPrefix(m)}${m.text ?? ""}`,
    )
    .join("\n");
}

/** Resolve the memory-stage capabilities flag without ever throwing. */
function structuredOutputsFor(provider: LlmProvider, model: string): boolean | undefined {
  if (provider === "mock") return undefined;
  try {
    return getModelCapabilities(provider, model)?.structured_outputs;
  } catch {
    return undefined;
  }
}

function readInstanceContextSafe(): string {
  try {
    return readInstanceSettings().instance_context.trim();
  } catch {
    return "";
  }
}

function hasMemoryContent(m: WaMessage | undefined): boolean {
  if (!m) return false;
  if (m.media?.kind === "image" || m.media?.kind === "audio") return true;
  const text = (m.text ?? "").trim();
  if (!text) return false;
  if (m.media?.kind === "video" && text === "[video]") return false;
  return true;
}

export interface UpdateMemoryOptions {
  /** Force a fresh LLM pass over recent messages even if watermark matches. */
  force?: boolean;
  /** Optional per-instance default instructions/context override. */
  instanceContext?: string;
  /** Optional per-chat custom instructions override. */
  chatInstructions?: string;
  /** Optional callback invoked with a sanitized reason when LLM falls back to heuristics. */
  onFallback?: (reason: string) => void;
}

export async function updateChatMemoryStage1(
  chatJid: string,
  messages: WaMessage[],
  targetMsg?: WaMessage,
  opts?: UpdateMemoryOptions,
): Promise<ChatMemoryRow | null> {
  if (process.env.TRIAGE_MOCK === "true") return null; // mock mode never opens crm.db

  const existing = getChatMemory(chatJid);
  const watermark = existing?.last_message_ts ?? 0;

  let newMessages: WaMessage[];
  if (opts?.force) {
    newMessages = messages.filter(hasMemoryContent).slice(-readAiHistoryLimit());
    if (newMessages.length === 0 && hasMemoryContent(targetMsg)) {
      newMessages = [targetMsg as WaMessage];
    }
    if (newMessages.length === 0) return existing;
  } else {
    newMessages = messages.filter((m) => hasMemoryContent(m) && m.timestamp > watermark);
    if (newMessages.length === 0) {
      const targetUsable =
        hasMemoryContent(targetMsg) &&
        (!existing || (targetMsg?.timestamp ?? 0) >= watermark);
      if (targetUsable) {
        newMessages = [targetMsg as WaMessage];
      } else if (existing) {
        return existing; // nothing new — no LLM call
      } else {
        return null; // no memory yet AND nothing new
      }
    }
  }

  const instanceContext =
    opts?.instanceContext !== undefined ? opts.instanceContext.trim() : readInstanceContextSafe();
  const chatInstructions =
    opts?.chatInstructions !== undefined
      ? opts.chatInstructions.trim()
      : (existing?.custom_instructions ?? "").trim();

  let update: { summary: string; facts: Record<string, string>; open_commitments: string; tone: string };
  const target = resolveLlmTarget("memory");
  if (target.provider === "mock") {
    update = mockMemoryUpdate(existing, newMessages);
  } else {
    const contextParts: string[] = [];
    if (instanceContext) {
      contextParts.push(`Default instructions for this WhatsApp number (all chats):\n${instanceContext}`);
    }
    if (chatInstructions) {
      contextParts.push(
        `Custom instructions for THIS specific chat (override defaults if they conflict):\n${chatInstructions}`,
      );
    }
    const contextSection = contextParts.length > 0 ? `${contextParts.join("\n\n")}\n\n` : "";
    const userPrompt =
      `${contextSection}` +
      `Current chat memory:\n${serializeExistingMemory(existing)}\n\n` +
      `${opts?.force ? "Recent messages" : "New messages"} (earliest first):\n${serializeMessages(newMessages)}`;
    try {
      const images = await loadVisionAttachments(
        chatJid,
        newMessages,
        targetMsg,
        target.provider,
        target.model,
      );
      const parsed = await generateStructured({
        provider: target.provider,
        model: target.model,
        schema: ChatMemoryUpdateSchema,
        schemaName: "chat_memory_update",
        systemPrompt: MEMORY_SYSTEM_PROMPT,
        userPrompt,
        maxTokens: readRoleMaxTokens("memory"),
        supportsStructuredOutputs: structuredOutputsFor(target.provider, target.model),
        images,
      });
      update = {
        summary: parsed.summary.trim(),
        facts: factsRecord(parsed.facts),
        open_commitments: "",
        tone: parsed.tone.trim(),
      };
    } catch (error) {
      const reason = sanitizeError(error);
      console.error(
        "[memory] Stage 1 LLM update failed; falling back to heuristics:",
        reason,
      );
      opts?.onFallback?.(`Stage 1 (${target.provider}/${target.model}): ${reason}`);
      update = mockMemoryUpdate(existing, newMessages);
    }
  }

  const lastMessageTs = Math.max(
    watermark,
    ...newMessages.map((m) => m.timestamp),
  );
  return upsertChatMemory({
    conversation_id: chatJid,
    summary: update.summary,
    facts: update.facts,
    open_commitments: update.open_commitments,
    tone: update.tone,
    last_message_ts: lastMessageTs,
  });
}
