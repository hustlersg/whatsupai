import { z } from "zod";
import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";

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
  // Warm and non-binding — must never claim a viewing is confirmed.
  draft_reply: z.string(),
});

export type TriageResult = z.infer<typeof TriageSchema>;

export const TRIAGE_MODEL_DEFAULT = "claude-opus-5-5";

export function triageModel(): string {
  return process.env.TRIAGE_MODEL || TRIAGE_MODEL_DEFAULT;
}

/**
 * Mock mode: `TRIAGE_MOCK=true` OR no `ANTHROPIC_API_KEY` configured.
 * Keeps the whole pipeline demoable at zero spend.
 */
export function isMockMode(): boolean {
  if (process.env.TRIAGE_MOCK === "true") return true;
  return !process.env.ANTHROPIC_API_KEY;
}

/**
 * Deterministic keyword heuristics over the six categories.
 * Flagged as mock via `extracted_entities.mock: true` — the marker is
 * not part of TriageSchema's typed fields, so it rides through JSONB.
 */
export function mockTriageResult(messageText: string): TriageResult {
  const text = messageText.toLowerCase();
  let category: (typeof TRIAGE_CATEGORIES)[number] = "listing_inquiry";
  let urgency = 3;
  let summary: string;
  let recommendedAction: string;
  let draftReply: string;

  if (/\b(view|viewing|tour|visit|see the|come by|tomorrow|today|tonight|time slot)\b/.test(text)) {
    category = "schedule_viewing";
    urgency = 4;
    summary = "Mock triage: prospect wants to schedule a viewing time.";
    recommendedAction = "Offer concrete viewing slots and confirm availability.";
    draftReply =
      "Hi! Thanks for reaching out — I'd love to arrange a viewing for you. Could you share which day and time work best, and I'll check availability and get back to you shortly?";
  } else if (/[¥$€£]|\b(price|pricing|cheaper|discount|offer|negotiate|budget)\b/.test(text)) {
    category = "price_negotiation";
    urgency = 4;
    summary = "Mock triage: prospect is negotiating on price.";
    recommendedAction = "Discuss pricing strategy with the seller before responding.";
    draftReply =
      "Thanks so much for your message! Pricing on this one is certainly worth a conversation — let me discuss with the owner and come back to you with the best I can offer. Appreciate your patience!";
  } else if (/\b(commission|co-?broke|agent|realtor|broker|cobroke)\b/.test(text)) {
    category = "co_broke_agent";
    urgency = 2;
    summary = "Mock triage: message appears to be from a co-broke agent.";
    recommendedAction = "Verify the sender's agency and co-broke terms.";
    draftReply =
      "Hello! Always happy to work with fellow agents. Could you share your agency details and the listing you're interested in, and I'll get back to you on co-broke terms?";
  } else if (/\b(document|contract|agreement|letter|loi|otp|option to purchase)\b/.test(text)) {
    category = "request_document";
    urgency = 3;
    summary = "Mock triage: prospect is asking about paperwork.";
    recommendedAction = "Prepare the requested document for agent review.";
    draftReply =
      "Great question about the paperwork! I can certainly help with that — let me prepare the relevant document and send it over once I've confirmed the details with you.";
  } else if (
    /\b(loan|mortgage|bank|interest rate|pre-?approval|verify|otp scam|urgent winner|you have won|crypto)\b/.test(text) ||
    /\b(click here|free money|prize)\b/.test(text)
  ) {
    category = "spam_admin";
    urgency = 1;
    summary = "Mock triage: message looks like spam or administrative noise.";
    recommendedAction = "Dismiss — no response needed.";
    draftReply = "";
  } else {
    category = "listing_inquiry";
    urgency = 3;
    summary = "Mock triage: general inquiry about the listing.";
    recommendedAction = "Reply with listing details and availability.";
    draftReply =
      "Hi there! Thanks for your interest in the listing — I'd be happy to share more details. Could you let me know what's most important to you, and I'll send over everything relevant?";
  }

  return {
    category,
    urgency,
    extracted_entities: { mock: true } as TriageResult["extracted_entities"],
    summary: `[MOCK] ${summary}`,
    recommended_action: recommendedAction,
    draft_reply: draftReply,
  };
}

/**
 * Real Claude classification with structured output. Shared by the Supabase
 * webhook route and the local-backend pipeline. Throws on any API failure —
 * callers decide whether to retry, skip, or degrade to heuristics.
 */
export async function callClaudeTriage(
  contextText: string,
  latestContent: string,
): Promise<TriageResult> {
  const client = new Anthropic();
  const response = await client.beta.messages.parse({
    model: triageModel(),
    max_tokens: 8192,
    messages: [
      {
        role: "user",
        content:
          `You are a real-estate triage assistant for a WhatsApp inquiry pipeline. ` +
          `Classify the LATEST inbound message given the conversation history.\n\n` +
          `Conversation history (earliest first):\n${contextText}\n\n` +
          `Latest inbound message to triage:\n${latestContent}\n\n` +
          `Rules: urgency is 1 (noise) to 5 (hot lead, act now). The draft_reply must be ` +
          `warm and non-binding — never claim a viewing is confirmed; always propose checking availability.`,
      },
    ],
    output_format: betaZodOutputFormat(TriageSchema),
  });

  if (!response.parsed_output) {
    throw new Error("Claude returned no parsed_output");
  }
  // Double-guard: validate against the Zod schema before persisting.
  return TriageSchema.parse(response.parsed_output);
}