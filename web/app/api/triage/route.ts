import { after } from "next/server";
import { NextResponse } from "next/server";
import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { timingSafeEqual } from "crypto";
import { supabaseServiceClient } from "@/lib/supabase";
import {
  TriageSchema,
  triageModel,
  mockTriageResult,
  type TriageResult,
} from "@/lib/triage";
import { addMockTriagedMessage } from "@/lib/mock";

/**
 * Supabase pg_net database webhook (AFTER INSERT on messages, inbound only).
 * Contract: `x-webhook-secret` header; JSON body carrying the new row.
 *
 * Flow: timing-safe secret check → 401 on mismatch; parse body; ack 200
 * immediately (pg_net needs a fast response); defer the real work to after().
 * On any background failure we log and leave the message untriaged so the
 * webhook can be retried — never write a partial triage record.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function secretMatches(header: string | null): boolean {
  const expected = process.env.TRIAGE_WEBHOOK_SECRET;
  if (!expected || !header) return false;
  const a = Buffer.from(header);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

interface WebhookPayload {
  record?: {
    id?: string;
    conversation_id?: string;
    content?: string;
    [key: string]: unknown;
  };
  message_id?: string;
  wa_message_id?: string;
  conversation_id?: string;
  phone?: string;
  content?: string;
  created_at?: string;
  [key: string]: unknown;
}

interface NormalizedPayload {
  messageId: string;
  conversationId: string;
  content: string;
}

/**
 * Accepts BOTH webhook shapes: the Supabase built-in envelope
 * (`{record: {id, conversation_id, content}}`) and the flat pg_net trigger
 * body from the Module 1 migration (`{message_id, conversation_id, ...}`).
 * The `record` envelope wins when present. Normalized ONCE at POST entry.
 */
function normalizePayload(payload: WebhookPayload): NormalizedPayload | null {
  const messageId = payload.record?.id ?? payload.message_id;
  const conversationId = payload.record?.conversation_id ?? payload.conversation_id;
  const content = payload.record?.content ?? payload.content ?? "";
  if (!messageId || !conversationId) return null;
  return { messageId, conversationId, content };
}

async function runTriage(normalized: NormalizedPayload): Promise<void> {
  const { messageId, conversationId, content } = normalized;

  // Mock mode runs the whole pipeline in-process — no Supabase env required.
  if (process.env.TRIAGE_MOCK === "true") {
    const result = mockTriageResult(content);
    addMockTriagedMessage(messageId, conversationId, content, result);
    console.log(
      `[triage] (mock) triaged message ${messageId} (category=${result.category}, urgency=${result.urgency})`,
    );
    return;
  }

  const supabase = supabaseServiceClient();

  // Idempotency: one triage per message (triage_records.message_id is unique).
  const { data: existing } = await supabase
    .from("triage_records")
    .select("id")
    .eq("message_id", messageId)
    .maybeSingle();
  if (existing) {
    console.log(`[triage] message ${messageId} already triaged; skipping`);
    return;
  }

  // Load conversation context (recent inbound/outbound history for the LLM).
  const { data: history } = await supabase
    .from("messages")
    .select("direction, content, created_at")
    .eq("conversation_id", conversationId)
    .order("created_at", { ascending: true })
    .limit(20);

  const contextText =
    history?.map((m) => `${m.direction}: ${m.content}`).join("\n") || content;

  let result: TriageResult;
  try {
    result = await callClaude(contextText, content);
  } catch (error) {
    // Typed SDK errors most-specific-first, then degrade gracefully:
    // log and leave untriaged for webhook retry — write nothing partial.
    if (error instanceof Anthropic.RateLimitError) {
      console.error("[triage] Claude rate-limited:", error.message);
    } else if (error instanceof Anthropic.AuthenticationError) {
      console.error("[triage] Claude auth failed (check ANTHROPIC_API_KEY):", error.message);
    } else if (error instanceof Anthropic.APIError) {
      console.error(`[triage] Claude API error ${error.status}:`, error.message);
    } else {
      console.error("[triage] triage failed:", error);
    }
    return;
  }

  const { error: insertError } = await supabase.from("triage_records").insert({
    message_id: messageId,
    conversation_id: conversationId,
    category: result.category,
    urgency_score: result.urgency,
    extracted_entities: result.extracted_entities,
    summary: result.summary,
    recommended_action: result.recommended_action,
    draft_reply: result.draft_reply,
    status: "pending_approval",
  });
  if (insertError) {
    console.error("[triage] failed to insert triage_records:", insertError.message);
    return;
  }

  const { error: convError } = await supabase
    .from("conversations")
    .update({ status: "action_needed" })
    .eq("id", conversationId);
  if (convError) {
    console.error("[triage] failed to update conversation status:", convError.message);
  }

  console.log(
    `[triage] triaged message ${messageId} (category=${result.category}, urgency=${result.urgency})`,
  );
}

async function callClaude(contextText: string, latestContent: string): Promise<TriageResult> {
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

export async function POST(request: Request): Promise<NextResponse> {
  if (!secretMatches(request.headers.get("x-webhook-secret"))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let payload: WebhookPayload;
  try {
    payload = (await request.json()) as WebhookPayload;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  // Normalize ONCE at entry: both the Supabase `record` envelope and the flat
  // pg_net trigger body collapse to {messageId, conversationId, content}.
  const normalized = normalizePayload(payload);
  if (!normalized) {
    return NextResponse.json(
      { error: "Invalid payload: missing message id or conversation_id" },
      { status: 400 },
    );
  }

  // Ack immediately; pg_net times out on slow webhooks. Real work runs after
  // the response is flushed.
  after(() => runTriage(normalized).catch((e) => console.error("[triage] background error:", e)));

  return NextResponse.json({ received: true });
}