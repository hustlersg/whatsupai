import { z } from "zod";
import {
  getChatMemory,
  upsertChatMemory,
  type ChatMemoryRow,
} from "@/lib/crm-db";
import { generateStructured, resolveLlmTarget, type LlmProvider } from "@/lib/llm";
import { getModelCapabilities } from "@/lib/model-discovery";
import { sanitizeError } from "@/lib/secrets";
import { loadVisionAttachments } from "@/lib/vision";
import type { WaMessage } from "@/lib/wa-daemon";

/**
 * Stage 1 — per-chat rolling mini-memory (PLAN.md § Background Worker,
 * Two-Stage LLM Router & Model Discovery). Reads `[existing chat_memory] +
 * [new messages since last update]`, updates `chat_memory` in crm.db, and
 * feeds `formatMemoryForPrompt(memory)` into Stage 2's triage prompt.
 *
 * The LLM schema models `facts` as an ARRAY of `{key, value}` pairs — NOT
 * `z.record(...)`: OpenAI strict mode and Gemini's `responseSchema` reject
 * dynamic-key record schemas. The pairs are converted to a plain
 * `Record<string, string>` at the persistence boundary.
 *
 * Provider resolution uses `resolveLlmTarget("memory")` (settings re-read on
 * every call, so a Settings model switch applies to the very next message);
 * the mock provider and any LLM failure degrade to deterministic heuristics
 * so Stage 2 still receives updated memory.
 */

export const MemoryFactSchema = z.object({
  key: z.string(),
  value: z.string(),
});

export const ChatMemoryUpdateSchema = z.object({
  summary: z.string(),
  facts: z.array(MemoryFactSchema),
  open_commitments: z.string(),
  tone: z.string(),
});

export type ChatMemoryUpdate = z.infer<typeof ChatMemoryUpdateSchema>;

const MEMORY_SYSTEM_PROMPT =
  `You maintain a rolling per-chat mini-memory for a real-estate WhatsApp ` +
  `assistant. You are given the chat's CURRENT memory (if any) and the NEW ` +
  `inbound/outbound messages since the last update.\n\n` +
  `Return ONE JSON object with:\n` +
  `- summary: 1-2 concise sentences describing who this contact is and where ` +
  `the conversation stands (merge prior context with the new messages).\n` +
  `- facts: an array of {key, value} pairs — the durable specifics (budget, ` +
  `preferred unit/bedrooms, property names, viewing time, agency/co-broke ` +
  `status, contact name). Keep at most 8 pairs; reuse the existing keys when ` +
  `a value changes. Use empty strings sparingly — omit irrelevant facts.\n` +
  `- open_commitments: short free-text list of things anyone still owes ` +
  `(e.g. "send floor plan", "confirm Sat 3pm viewing"). "-" when none.\n` +
  `- tone: one short label for the contact's tone (direct/warm/formal/` +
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
  if (summary) lines.push(`Summary: ${summary}`);
  const factEntries = Object.entries(memory.facts ?? {}).filter(
    ([key, value]) => key.trim() && String(value).trim(),
  );
  if (factEntries.length > 0) {
    lines.push(`Facts: ${factEntries.map(([key, value]) => `${key}: ${String(value).trim()}`).join("; ")}`);
  }
  const commitments = memory.open_commitments.trim();
  if (commitments) lines.push(`Open commitments: ${commitments}`);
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

const BUDGET_RE = /(?:budget|up to|around|below|under|max|above)\s*([$€£¥]?\s*[\d][\d,.]*\s*[kKmM]?)/;
const CURRENCY_RE = /([$€£¥])\s?([\d][\d,]*(?:\.\d+)?)\s*([kKmM]?)/;
const VIEWING_RE = /\b(view|viewing|tour|visit|come by|see the)\b/i;
const TIME_RE =
  /\b(today|tonight|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday|weekend|weekday|lunch|afternoon|evening|morning)\b(?:\s+(?:at|around|~)?\s*[\d]{1,2}(?::[\d]{2})?\s*(?:am|pm)?)?|\b[\d]{1,2}(?::[\d]{2})?\s*(?:am|pm)\b/i;
const UNIT_RE = /\bunit\s*#?([\d]+[\w-]*)/i;
const BEDROOMS_RE = /\b(\d)\s?(?:br|bedroom|bedrooms)\b/i;
const PROPERTY_RE =
  /\b([A-Z][A-Za-z]+(?:\s+[A-Z][A-Za-z]+)*\s+(?:Residences|Park|Towers|Heights|Bay|Modern|Cove|Ville|Court|Gardens|Green|Walk|One|Homes))\b/;
const COBROKE_RE = /\b(co-?broke|cobroke|commission|realtor|broker)\b/i;
const AGENT_RE = /\b(?:agent|from)\s+([A-Z][\w&.-]+(?:\s+[A-Z][\w&.-]+)?)/;
const URGENT_RE = /\b(urgent|asap|immediately|right away)\b/i;
const SPAM_RE = /\b(loan|prize|winner|crypto|promotion|subscribe|click here)\b/i;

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
 * Deterministic merger used by the mock provider AND as the fallback when a
 * real LLM call fails: preserves existing facts/commitments/tone, extracts
 * simple real-estate cues from the new messages, and refreshes the summary.
 * Never throws, never calls the network.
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

  const budget = firstMatch(texts, BUDGET_RE) ?? firstMatch(texts, CURRENCY_RE);
  if (budget) facts.budget = budget;
  const bedrooms = firstMatch(texts, BEDROOMS_RE);
  if (bedrooms) facts.bedrooms = `${bedrooms}BR`;
  const unit = firstMatch(texts, UNIT_RE);
  if (unit) facts.unit = unit;
  const property = firstMatch(texts, PROPERTY_RE);
  if (property && !facts.property) facts.property = property;
  const viewingTime = texts.some((text) => VIEWING_RE.test(text))
    ? firstMatch(texts, TIME_RE)
    : null;
  if (viewingTime) facts.viewing_time = viewingTime;
  if (texts.some((text) => COBROKE_RE.test(text))) facts.co_broke = "mentioned";
  const agency = firstMatch(texts, AGENT_RE);
  if (agency && texts.some((text) => COBROKE_RE.test(text) || /\bagent\b/i.test(text))) {
    facts.agency = agency;
  }

  const wantsViewing = texts.some((text) => VIEWING_RE.test(text));
  const cueParts: string[] = [];
  if (facts.property) cueParts.push(`interested in ${facts.property}`);
  if (facts.bedrooms) cueParts.push(`wants ${facts.bedrooms}`);
  if (facts.budget) cueParts.push(`budget ${facts.budget}`);
  if (facts.viewing_time) cueParts.push(`viewing around ${facts.viewing_time}`);
  else if (wantsViewing) cueParts.push("asked to view the property");
  if (facts.co_broke) cueParts.push("co-broke agent inquiry");
  if (facts.unit) cueParts.push(`unit ${facts.unit}`);

  const latest = texts[texts.length - 1] ?? "";
  const contact = name ?? facts.name ?? "";
  let summary: string;
  if (cueParts.length > 0) {
    summary =
      `${contact ? `${contact}: ` : ""}${cueParts.join("; ")}` +
      (latest ? ` — latest: "${latest.slice(0, 80)}${latest.length > 80 ? "…" : ""}"` : "");
  } else if (latest) {
    summary =
      `${contact ? `${contact}: ` : ""}latest inbound: "${latest.slice(0, 100)}${latest.length > 100 ? "…" : ""}"` +
      ` (${newMessages.length} new message${newMessages.length === 1 ? "" : "s"})`;
  } else {
    summary = existing?.summary ?? "";
  }

  const spammy = texts.some((text) => SPAM_RE.test(text));
  let tone: string;
  if (spammy && !wantsViewing) tone = "spammy";
  else if (texts.some((text) => URGENT_RE.test(text))) tone = "urgent";
  else tone = existing?.tone?.trim() || "neutral";

  const commitments = existing?.open_commitments?.trim() ?? "";
  const openCommitments = commitments && commitments !== "-" ? commitments : "-";

  return {
    summary: summary.trim(),
    facts,
    open_commitments: openCommitments,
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

function serializeMessages(messages: WaMessage[]): string {
  return messages
    .slice()
    .sort(byTimestampAsc)
    .map(
      (m) =>
        `[${new Date(m.timestamp * 1000).toISOString()}] ` +
        `${m.from_me === 1 ? "outbound (me)" : "inbound"}: ${m.text ?? ""}`,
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

/**
 * Stage 1: update this chat's `chat_memory` from `[existing memory] + [new
 * messages since last_message_ts]` and persist the result. Returns the fresh
 * (or untouched) memory row, or null when the chat has no memory and nothing
 * new to record.
 *
 * Incremental watermark: only messages with text and
 * `timestamp > existing.last_message_ts` are new. Same-second edge case: when
 * nothing is strictly newer, `targetMsg` is still included when it is at or
 * after the watermark and has text — a same-timestamp follow-up must not be
 * silently dropped. When there is nothing new at all and a memory already
 * exists, the existing row is returned WITHOUT any LLM call.
 */
function hasMemoryContent(m: WaMessage | undefined): boolean {
  if (!m) return false;
  if (m.media?.kind === "image" || m.media?.kind === "audio") return true;
  const text = (m.text ?? "").trim();
  if (!text) return false;
  if (m.media?.kind === "video" && text === "[video]") return false;
  return true;
}

export async function updateChatMemoryStage1(
  chatJid: string,
  messages: WaMessage[],
  targetMsg?: WaMessage,
): Promise<ChatMemoryRow | null> {
  if (process.env.TRIAGE_MOCK === "true") return null; // mock mode never opens crm.db

  const existing = getChatMemory(chatJid);
  const watermark = existing?.last_message_ts ?? 0;

  let newMessages = messages.filter((m) => hasMemoryContent(m) && m.timestamp > watermark);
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

  let update: { summary: string; facts: Record<string, string>; open_commitments: string; tone: string };
  const target = resolveLlmTarget("memory");
  if (target.provider === "mock") {
    update = mockMemoryUpdate(existing, newMessages);
  } else {
    const userPrompt =
      `Current chat memory:\n${serializeExistingMemory(existing)}\n\n` +
      `New messages (earliest first):\n${serializeMessages(newMessages)}`;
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
        maxTokens: 2048,
        supportsStructuredOutputs: structuredOutputsFor(target.provider, target.model),
        images,
      });
      update = {
        summary: parsed.summary.trim(),
        facts: factsRecord(parsed.facts),
        open_commitments: parsed.open_commitments.trim(),
        tone: parsed.tone.trim(),
      };
    } catch (error) {
      console.error(
        "[memory] Stage 1 LLM update failed; falling back to heuristics:",
        sanitizeError(error),
      );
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
