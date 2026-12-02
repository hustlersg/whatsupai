import { after } from "next/server";
import { NextResponse } from "next/server";
import { timingSafeEqual } from "crypto";
import { sanitizeError } from "@/lib/secrets";
import { supabaseServiceClient } from "@/lib/supabase";
import {
  callTriageLLM,
  mockTriageResult,
  type TriageCategory,
  type TriageResult,
} from "@/lib/triage";

/** Map domain-agnostic categories to the legacy Supabase Postgres enum. */
function toSupabaseCategory(category: TriageCategory): string {
  switch (category) {
    case "scheduling_followup":
      return "schedule_viewing";
    case "document_request":
      return "request_document";
    case "pricing_quote":
      return "price_negotiation";
    case "spam_noise":
      return "spam_admin";
    case "question_inquiry":
    case "action_required":
    default:
      return "listing_inquiry";
  }
}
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

  // Mock mode already returned above, so this path always calls the
  // configured LLM provider (multi-provider router; re-reads settings).
  let result: TriageResult;
  try {
    result = await callTriageLLM(contextText, content);
  } catch (error) {
    // Log sanitized error and leave untriaged for webhook retry — write nothing partial.
    console.error("[triage] triage failed:", sanitizeError(error));
    return;
  }

  const { error: insertError } = await supabase.from("triage_records").insert({
    message_id: messageId,
    conversation_id: conversationId,
    category: toSupabaseCategory(result.category),
    urgency_score: result.urgency,
    extracted_entities: result.extracted_entities,
    summary: result.summary,
    recommended_action: result.recommended_action,
    // Supabase schema keeps only the primary option (no draft_options_json).
    draft_reply: result.draft_reply || result.draft_replies[0]?.text || "",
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
  after(() =>
    runTriage(normalized).catch((e) =>
      console.error("[triage] background error:", sanitizeError(e)),
    ),
  );

  return NextResponse.json({ received: true });
}