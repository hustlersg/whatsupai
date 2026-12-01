import { z } from "zod";
import {
  DEFAULT_MODELS,
  generateStructured,
  type ImageAttachment,
  resolveLlmTarget,
  type LlmProvider,
} from "@/lib/llm";
import { getModelCapabilities } from "@/lib/model-discovery";

/**
 * Triage structured-output schema. Enum values mirror the
 * `triage_records` CHECK constraints from Module 1's migration —
 * drift here breaks the write, so keep them in sync.
 */
export const TRIAGE_CATEGORIES = [
  "schedule_viewing",
  "request_document",
  "co_broke_agent",
  "price_negotiation",
  "listing_inquiry",
  "spam_admin",
] as const;

/** One labeled reply choice — persisted as a row of `draft_options_json`. */
export const DraftOptionSchema = z.object({
  label: z.string(),
  text: z.string(),
});
export type DraftOption = z.infer<typeof DraftOptionSchema>;

export const TriageSchema = z.object({
  category: z.enum(TRIAGE_CATEGORIES),
  urgency: z.number().int().min(1).max(5),
  extracted_entities: z.object({
    property_name: z.string().optional(),
    budget: z.string().optional(),
    agency: z.string().optional(),
    unit: z.string().optional(),
    viewing_time: z.string().optional(),
    ref_tag: z.string().optional(),
  }),
  summary: z.string(),
  recommended_action: z.string(),
  // 2–3 distinct labeled reply options (Direct / Warm / Defer style).
  draft_replies: z.array(DraftOptionSchema).min(2).max(3),
  // Primary recommended option (kept for `triage_records.draft_reply`).
  draft_reply: z.string(),
});

export type TriageResult = z.infer<typeof TriageSchema>;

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

/**
 * Deterministic keyword heuristics over the six categories, producing 2–3
 * labeled reply options (Direct / Warm / Defer; Polite Decline + No Reply for
 * spam). Flagged as mock via `extracted_entities.mock: true` — the marker is
 * not part of TriageSchema's typed fields, so it rides through JSONB.
 */
export function mockTriageResult(messageText: string): TriageResult {
  const text = messageText.toLowerCase();
  let category: (typeof TRIAGE_CATEGORIES)[number] = "listing_inquiry";
  let urgency = 3;
  let summary: string;
  let recommendedAction: string;
  let options: DraftOption[];

  if (/\b(view|viewing|tour|visit|see the|come by|tomorrow|today|tonight|time slot)\b/.test(text)) {
    category = "schedule_viewing";
    urgency = 4;
    summary = "Mock triage: prospect wants to schedule a viewing time.";
    recommendedAction = "Offer concrete viewing slots and confirm availability.";
    options = [
      labeledOption(
        "Direct",
        "Hi! Thanks for reaching out — I'd love to arrange a viewing for you. Could you share which day and time work best, and I'll check availability and get back to you shortly?",
      ),
      labeledOption(
        "Warm",
        "Hi! Great to hear from you — I'd be happy to set up a viewing. Let me know a couple of timings that suit you and I'll make it happen. Looking forward to it!",
      ),
      labeledOption(
        "Defer",
        "Hi! Thanks for your interest. I'm checking the viewing calendar with the owner and will come back to you with available slots by tomorrow.",
      ),
    ];
  } else if (/[¥$€£]|\b(price|pricing|cheaper|discount|offer|negotiate|budget)\b/.test(text)) {
    category = "price_negotiation";
    urgency = 4;
    summary = "Mock triage: prospect is negotiating on price.";
    recommendedAction = "Discuss pricing strategy with the seller before responding.";
    options = [
      labeledOption(
        "Direct",
        "Thanks so much for your message! Pricing on this one is certainly worth a conversation — let me discuss with the owner and come back to you with the best I can offer. Appreciate your patience!",
      ),
      labeledOption(
        "Warm",
        "Hi! Really appreciate you sharing your budget. Let me speak with the seller and explore what's possible — I'll revert with good news as soon as I can.",
      ),
      labeledOption(
        "Defer",
        "Thanks for reaching out! Pricing discussions for this unit are ongoing this week — may I get back to you in a day or two with a concrete answer?",
      ),
    ];
  } else if (/\b(commission|co-?broke|agent|realtor|broker|cobroke)\b/.test(text)) {
    category = "co_broke_agent";
    urgency = 2;
    summary = "Mock triage: message appears to be from a co-broke agent.";
    recommendedAction = "Verify the sender's agency and co-broke terms.";
    options = [
      labeledOption(
        "Direct",
        "Hello! Always happy to work with fellow agents. Could you share your agency details and the listing you're interested in, and I'll get back to you on co-broke terms?",
      ),
      labeledOption(
        "Warm",
        "Hi! Great to connect with a fellow agent. Send over your agency details and the listing reference, and I'll respond with the co-broke terms right away.",
      ),
      labeledOption(
        "Defer",
        "Hi! Thanks for reaching out about co-broking — I'm with clients at the moment and will review the details and revert within the day.",
      ),
    ];
  } else if (/\b(document|contract|agreement|letter|loi|otp|option to purchase)\b/.test(text)) {
    category = "request_document";
    urgency = 3;
    summary = "Mock triage: prospect is asking about paperwork.";
    recommendedAction = "Prepare the requested document for agent review.";
    options = [
      labeledOption(
        "Direct",
        "Great question about the paperwork! I can certainly help with that — let me prepare the relevant document and send it over once I've confirmed the details with you.",
      ),
      labeledOption(
        "Warm",
        "Hi! Of course — the documents are ready on my side. I'll send the relevant paperwork over shortly, along with a quick summary of what to look out for.",
      ),
      labeledOption(
        "Defer",
        "Hi! Thanks for asking — I want to double-check the latest version of that document with our team first. I'll send it over by end of day.",
      ),
    ];
  } else if (
    /\b(loan|mortgage|bank|interest rate|pre-?approval|verify|otp scam|urgent winner|you have won|crypto)\b/.test(text) ||
    /\b(click here|free money|prize)\b/.test(text)
  ) {
    category = "spam_admin";
    urgency = 1;
    summary = "Mock triage: message looks like spam or administrative noise.";
    recommendedAction = "Dismiss — no response needed.";
    options = [
      labeledOption(
        "Polite Decline",
        "Thanks for your message, but this number is not taking loan promotions. Please remove me from your list — appreciate it!",
      ),
      labeledOption("No Reply (Dismiss)", ""),
    ];
  } else {
    category = "listing_inquiry";
    urgency = 3;
    summary = "Mock triage: general inquiry about the listing.";
    recommendedAction = "Reply with listing details and availability.";
    options = [
      labeledOption(
        "Direct",
        "Hi there! Thanks for your interest in the listing — I'd be happy to share more details. Could you let me know what's most important to you, and I'll send over everything relevant?",
      ),
      labeledOption(
        "Warm",
        "Hi! So glad you're interested — this is a lovely one. Let me send you the full details and some photos. What matters most to you in your next home?",
      ),
      labeledOption(
        "Defer",
        "Hi! Thanks for your interest — the full listing pack is being updated right now. I'll send you the latest details later today.",
      ),
    ];
  }

  return {
    category,
    urgency,
    extracted_entities: { mock: true } as TriageResult["extracted_entities"],
    summary: `[MOCK] ${summary}`,
    recommended_action: recommendedAction,
    draft_replies: options,
    draft_reply: options[0]?.text ?? "",
  };
}

const TRIAGE_SYSTEM_PROMPT =
  `You are a real-estate triage assistant for a WhatsApp inquiry pipeline. ` +
  `Classify the LATEST inbound message given the conversation history.\n\n` +
  `Rules: urgency is 1 (noise) to 5 (hot lead, act now).\n` +
  `You MUST produce 2 to 3 DISTINCT labeled reply options in draft_replies — use the ` +
  `labels "Direct" (concise, answers the asker directly), "Warm" (friendlier, builds ` +
  `rapport), and "Defer" (buys time, promises a follow-up) where appropriate. For spam ` +
  `or administrative noise use "Polite Decline" plus "No Reply (Dismiss)" with an empty ` +
  `text instead.\n` +
  `Set draft_reply to the text of the primary recommended option. Reply drafts must be ` +
  `warm and non-binding — never claim a viewing is confirmed; always propose checking ` +
  `availability.`;

export interface CallTriageOptions {
  provider?: LlmProvider;
  model?: string;
  /** Optional per-chat memory notes, prepended to the prompt (Stage 1 output). */
  memoryContext?: string;
  /** Optional Base64 image attachments (caller gates on model vision support). */
  images?: ImageAttachment[];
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
  if (target.provider === "mock") return mockTriageResult(latestContent);

  // Capability flags from the discovered-model catalog (Settings → Refresh
  // Models). A missing catalog or unknown slug degrades to adapter defaults —
  // a catalog miss must never fail a triage.
  let supportsStructuredOutputs: boolean | undefined;
  try {
    supportsStructuredOutputs = getModelCapabilities(target.provider, target.model)?.structured_outputs;
  } catch {
    supportsStructuredOutputs = undefined;
  }

  const memorySection = opts?.memoryContext?.trim()
    ? `\n\nPer-chat memory notes (Stage 1):\n${opts.memoryContext.trim()}\n`
    : "";
  const userPrompt =
    `Conversation history (earliest first):\n${contextText}\n\n` +
    `Latest inbound message to triage:\n${latestContent}${memorySection}`;

  const result = await generateStructured({
    provider: target.provider,
    model: target.model,
    schema: TriageSchema,
    schemaName: "triage_result",
    systemPrompt: TRIAGE_SYSTEM_PROMPT,
    userPrompt,
    maxTokens: 8192,
    supportsStructuredOutputs,
    images: opts?.images,
  });

  return {
    ...result,
    draft_reply: result.draft_reply || result.draft_replies[0]?.text || "",
  };
}

/**
 * Back-compat alias: the Supabase webhook route (and any older callers).
 * Delegates to the multi-provider adapter; resolves the anthropic target
 * unless the draft role is configured/env-overridden otherwise.
 */
export async function callClaudeTriage(
  contextText: string,
  latestContent: string,
): Promise<TriageResult> {
  return callTriageLLM(contextText, latestContent);
}
