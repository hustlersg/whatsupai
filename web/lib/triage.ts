import { z } from "zod";
import {
  DEFAULT_MODELS,
  generateStructured,
  type ImageAttachment,
  resolveLlmTarget,
  type LlmProvider,
} from "@/lib/llm";
import { getModelCapabilities } from "@/lib/model-discovery";
import { readDraftEmojisEnabled, readInstanceSettings, readRoleMaxTokens } from "@/lib/settings";

/**
 * Domain-agnostic Stage 2 triage structured-output schema.
 * Works across any WhatsApp number or industry without assuming a fixed persona.
 */
export const TRIAGE_CATEGORIES = [
  "question_inquiry",
  "scheduling_followup",
  "pricing_quote",
  "document_request",
  "action_required",
  "spam_noise",
] as const;

export type TriageCategory = (typeof TRIAGE_CATEGORIES)[number];

/** One labeled reply choice — persisted as a row of `draft_options_json`. */
export const DraftOptionSchema = z.object({
  label: z.string(),
  text: z.string(),
});
export type DraftOption = z.infer<typeof DraftOptionSchema>;

export const ExtractedDetailSchema = z.object({
  key: z.string(),
  value: z.string(),
});

export const TriageSchema = z.object({
  category: z.enum(TRIAGE_CATEGORIES),
  urgency: z.number().int().min(1).max(5),
  extracted_details: z.array(ExtractedDetailSchema),
  summary: z.string(),
  recommended_action: z.string(),
  // 2–3 distinct labeled reply options (Direct / Warm / Defer style).
  draft_replies: z.array(DraftOptionSchema).min(2).max(3),
  // Primary recommended option (kept for `triage_records.draft_reply`).
  draft_reply: z.string(),
});

export type TriageResult = z.infer<typeof TriageSchema> & {
  extracted_entities: Record<string, unknown>;
};

export const TRIAGE_MODEL_DEFAULT = "claude-opus-5-5";

/** Legacy Anthropic-only model override; superseded by `resolveLlmTarget`. */
export function triageModel(): string {
  return process.env.TRIAGE_MODEL || TRIAGE_MODEL_DEFAULT;
}

/**
 * Mock mode: `TRIAGE_MOCK=true` OR zero configured LLM providers.
 * Keeps the whole pipeline demoable at zero spend.
 */
export function isMockMode(): boolean {
  if (process.env.TRIAGE_MOCK === "true") return true;
  return listConfiguredProvidersSafe().length === 0;
}

/** Env-only check that never opens crm.db (safe for cold paths). */
function listConfiguredProvidersSafe(): string[] {
  return [
    process.env.ANTHROPIC_API_KEY?.trim() ? "anthropic" : null,
    process.env.OPENAI_API_KEY?.trim() ? "openai" : null,
    process.env.GEMINI_API_KEY?.trim() ? "gemini" : null,
    process.env.OPENROUTER_API_KEY?.trim() ? "openrouter" : null,
    process.env.OLLAMA_BASE_URL?.trim() ? "ollama" : null,
  ].filter((p): p is string => p !== null);
}

function labeledOption(label: string, text: string): DraftOption {
  return { label, text };
}

export function detailsToRecord(
  details: { key: string; value: string }[] | undefined,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const item of details ?? []) {
    const key = item.key.trim();
    const value = item.value.trim();
    if (!key || !value) continue;
    out[key] = value;
  }
  return out;
}

function readDraftEmojisEnabledSafe(): boolean {
  try {
    return readDraftEmojisEnabled();
  } catch {
    return true;
  }
}

/**
 * Domain-agnostic deterministic keyword heuristics over the six universal
 * categories, producing 2–3 labeled reply options (Direct / Warm / Defer;
 * Polite Decline + No Reply for spam). Flagged via `extracted_entities.mock: true`.
 */
export function mockTriageResult(
  messageText: string,
  opts?: { includeEmojis?: boolean },
): TriageResult {
  const includeEmojis =
    opts?.includeEmojis !== undefined ? opts.includeEmojis : readDraftEmojisEnabledSafe();
  const warmEmoji = includeEmojis ? " 😊" : "";
  const text = messageText.toLowerCase();
  let category: TriageCategory = "question_inquiry";
  let urgency = 3;
  let summary: string;
  let recommendedAction: string;
  let options: DraftOption[];

  if (/\b(schedule|appointment|meeting|call|meet|tomorrow|today|tonight|time slot|handover|date)\b/.test(text)) {
    category = "scheduling_followup";
    urgency = 4;
    summary = "Mock triage: contact is asking about timing, scheduling, or a follow-up date.";
    recommendedAction = "Confirm availability or propose concrete dates/times.";
    options = [
      labeledOption(
        "Direct",
        "Hi! Thanks for following up — could you let me know which date and time work best on your side so I can confirm?",
      ),
      labeledOption(
        "Warm",
        `Hi! Great to hear from you — happy to coordinate the timing. Share a couple of slots that suit you and we'll lock it in!${warmEmoji}`,
      ),
      labeledOption(
        "Defer",
        "Hi! Thanks for checking in — I'm confirming the schedule on my end and will get back to you with an update shortly.",
      ),
    ];
  } else if (/[¥$€£]|\b(price|pricing|quote|cheaper|discount|offer|negotiate|budget|cost|fee)\b/.test(text)) {
    category = "pricing_quote";
    urgency = 4;
    summary = "Mock triage: contact is discussing pricing, a quote, or an offer.";
    recommendedAction = "Review the numbers and reply with a clear quote or next step.";
    options = [
      labeledOption(
        "Direct",
        "Thanks for your message! Let me review the figures and get back to you shortly with a clear update.",
      ),
      labeledOption(
        "Warm",
        `Hi! Appreciate you sharing those details — let me check what we can do on the pricing and follow up with you soon.${warmEmoji}`,
      ),
      labeledOption(
        "Defer",
        "Thanks for reaching out! I'm reviewing the latest numbers now and will come back to you with a concrete update shortly.",
      ),
    ];
  } else if (/\b(document|contract|agreement|invoice|receipt|pdf|form|paperwork|file|send me)\b/.test(text)) {
    category = "document_request";
    urgency = 3;
    summary = "Mock triage: contact is requesting a document, file, or confirmation.";
    recommendedAction = "Prepare and send the requested document or details.";
    options = [
      labeledOption(
        "Direct",
        "Thanks for reaching out — I'll prepare the requested details and send them over shortly.",
      ),
      labeledOption(
        "Warm",
        `Hi! Of course — I'm pulling that together for you now and will send it over as soon as it's ready.${warmEmoji}`,
      ),
      labeledOption(
        "Defer",
        "Hi! Thanks for asking — let me double-check the latest version on my side and send it over later today.",
      ),
    ];
  } else if (
    /\b(loan|mortgage|bank|interest rate|pre-?approval|verify|otp scam|urgent winner|you have won|crypto)\b/.test(text) ||
    /\b(click here|free money|prize)\b/.test(text)
  ) {
    category = "spam_noise";
    urgency = 1;
    summary = "Mock triage: message looks like spam or promotional noise.";
    recommendedAction = "Dismiss — no response needed.";
    options = [
      labeledOption(
        "Polite Decline",
        "Thanks for your message, but we're not interested at this time. Please remove this number from your list.",
      ),
      labeledOption("No Reply (Dismiss)", ""),
    ];
  } else if (/\b(waiting|update|status|still|urgent|asap|confirm|check)\b/.test(text)) {
    category = "action_required";
    urgency = 4;
    summary = "Mock triage: contact is waiting on an update or confirmation.";
    recommendedAction = "Reply with the current status or next step.";
    options = [
      labeledOption(
        "Direct",
        "Hi! Thanks for checking in — I'm looking into this now and will share an update with you shortly.",
      ),
      labeledOption(
        "Warm",
        `Hi! Apologies for the wait — thanks for following up. Let me check on the latest status and get right back to you!${warmEmoji}`,
      ),
      labeledOption(
        "Defer",
        "Hi! Thanks for your patience — I'm confirming the details on my end and will update you later today.",
      ),
    ];
  } else {
    category = "question_inquiry";
    urgency = 3;
    summary = "Mock triage: general inbound message or inquiry.";
    recommendedAction = "Reply directly to the contact's message.";
    options = [
      labeledOption(
        "Direct",
        "Hi! Thanks for your message — happy to help. Could you share a bit more detail on what you need so I can assist?",
      ),
      labeledOption(
        "Warm",
        `Hi! Great to hear from you — let me know how I can help and I'll get right on it!${warmEmoji}`,
      ),
      labeledOption(
        "Defer",
        "Hi! Thanks for reaching out — I'll review your message and get back to you shortly.",
      ),
    ];
  }

  return {
    category,
    urgency,
    extracted_details: [{ key: "mock", value: "true" }],
    extracted_entities: { mock: true },
    summary: `[MOCK] ${summary}`,
    recommended_action: recommendedAction,
    draft_replies: options,
    draft_reply: options[0]?.text ?? "",
  };
}

const TRIAGE_SYSTEM_PROMPT =
  `You are a WhatsApp conversation triage and reply assistant. ` +
  `Classify the LATEST inbound message given the conversation history, per-chat ` +
  `mini-memory, and any optional operator instructions/context for this number.\n\n` +
  `Rules:\n` +
  `- urgency is 1 (noise/spam) to 5 (urgent, act now).\n` +
  `- extracted_details: array of {key, value} pairs capturing concrete specifics ` +
  `from the chat (topic/item, amount/price, date/deadline, reference, location, etc.).\n` +
  `- Ground every summary, recommended_action, and reply draft strictly in the ` +
  `actual conversation topic and facts — never assume a specific industry or persona ` +
  `unless specified in the operator instructions.\n` +
  `- You MUST produce 2 to 3 DISTINCT labeled reply options in draft_replies — use ` +
  `the labels "Direct" (concise, answers directly), "Warm" (friendly, builds rapport), ` +
  `and "Defer" (buys time, promises a follow-up) where appropriate. For spam or noise ` +
  `use "Polite Decline" plus "No Reply (Dismiss)" with an empty text instead.\n` +
  `- Follow any Draft emoji rule in the prompt strictly.\n` +
  `- Set draft_reply to the text of the primary recommended option. Keep drafts ` +
  `natural, helpful, and non-binding unless the operator instructions state otherwise.`;

export interface CallTriageOptions {
  provider?: LlmProvider;
  model?: string;
  /** Optional output token cap override (defaults to Settings `draft_max_tokens`). */
  maxTokens?: number;
  /** Optional per-chat memory notes, prepended to the prompt (Stage 1 output). */
  memoryContext?: string;
  /** Optional per-instance default operator instructions/context. */
  instanceContext?: string;
  /** Optional per-chat custom instructions layered on top of instanceContext. */
  chatInstructions?: string;
  /** Whether Stage 2 drafts should include emojis (default true for Warm). */
  includeEmojis?: boolean;
  /** Optional Base64 image attachments (caller gates on model vision support). */
  images?: ImageAttachment[];
}

function readInstanceContextSafe(): string {
  try {
    return readInstanceSettings().instance_context.trim();
  } catch {
    return "";
  }
}

/**
 * Provider-agnostic triage: resolves the current draft target from crm.db
 * settings/env (re-read every call — Settings changes apply immediately),
 * runs structured generation, and normalizes `draft_reply` to the primary
 * option's text. Mock provider returns deterministic heuristics.
 */
export async function callTriageLLM(
  contextText: string,
  latestContent: string,
  opts?: CallTriageOptions,
): Promise<TriageResult> {
  const includeEmojis =
    opts?.includeEmojis !== undefined ? opts.includeEmojis : readDraftEmojisEnabledSafe();
  let target: { provider: LlmProvider; model: string };
  if (opts?.provider) {
    const explicitModel =
      opts.model?.trim() ||
      (opts.provider === "anthropic" ? (process.env.TRIAGE_MODEL ?? "").trim() : "") ||
      (opts.provider === "mock" ? "mock" : DEFAULT_MODELS[opts.provider]);
    target = { provider: opts.provider, model: explicitModel };
  } else {
    target = resolveLlmTarget("draft");
  }
  if (target.provider === "mock") return mockTriageResult(latestContent, { includeEmojis });

  let supportsStructuredOutputs: boolean | undefined;
  try {
    supportsStructuredOutputs = getModelCapabilities(target.provider, target.model)?.structured_outputs;
  } catch {
    supportsStructuredOutputs = undefined;
  }

  const instanceContext =
    opts?.instanceContext !== undefined ? opts.instanceContext.trim() : readInstanceContextSafe();
  const chatInstructions = opts?.chatInstructions?.trim() ?? "";
  const operatorParts: string[] = [];
  if (instanceContext) {
    operatorParts.push(`Default instructions for this WhatsApp number (all chats):\n${instanceContext}`);
  }
  if (chatInstructions) {
    operatorParts.push(
      `Custom instructions for THIS specific chat (override defaults if they conflict):\n${chatInstructions}`,
    );
  }
  operatorParts.push(
    includeEmojis
      ? `Draft emoji rule: Include 1–2 natural, friendly WhatsApp emojis/emoticons in the "Warm" draft option (keep "Direct", "Defer", and "Polite Decline" clean without emojis unless custom instructions explicitly ask for them).`
      : `Draft emoji rule: Do NOT include any emojis or emoticons in ANY draft reply option (plain text only).`,
  );
  const operatorSection = operatorParts.length > 0 ? `${operatorParts.join("\n\n")}\n\n` : "";
  const memorySection = opts?.memoryContext?.trim()
    ? `\n\nPer-chat memory notes (Stage 1):\n${opts.memoryContext.trim()}\n`
    : "";
  const userPrompt =
    `${operatorSection}` +
    `Conversation history (earliest first):\n${contextText}\n\n` +
    `Latest inbound message to triage:\n${latestContent}${memorySection}`;

  const result = await generateStructured({
    provider: target.provider,
    model: target.model,
    schema: TriageSchema,
    schemaName: "triage_result",
    systemPrompt: TRIAGE_SYSTEM_PROMPT,
    userPrompt,
    maxTokens: opts?.maxTokens ?? readRoleMaxTokens("draft"),
    supportsStructuredOutputs,
    images: opts?.images,
  });

  return {
    ...result,
    extracted_entities: detailsToRecord(result.extracted_details),
    draft_reply: result.draft_reply || result.draft_replies[0]?.text || "",
  };
}

/**
 * Back-compat alias: the Supabase webhook route (and any older callers).
 */
export async function callClaudeTriage(
  contextText: string,
  latestContent: string,
): Promise<TriageResult> {
  return callTriageLLM(contextText, latestContent);
}
