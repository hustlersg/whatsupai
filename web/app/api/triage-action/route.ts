import { NextResponse } from "next/server";
import { supabaseServiceClient } from "@/lib/supabase";
import { mockState, mockTriageAction } from "@/lib/mock";
import { isBackendConfigured, localTriageAction } from "@/lib/local-backend";
import { isServiceRoleConfigured, MISSING_ENV_MESSAGE } from "@/lib/dashboard";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Human-in-the-loop actions from the dashboard drawer.
 * approve: outbox insert → triage approved → conversation waiting_on_client.
 * Only step 1 (outbox insert) is failure-safe: if it fails nothing is sent.
 * Steps 2–3 are NOT transactional — a failure there leaves the outbox row
 * already queued without the triage marked approved. A single Postgres RPC
 * wrapping all three writes is the follow-up that removes this gap.
 * Re-approval guard: a triage that is not `pending_approval` is rejected
 * with 409 BEFORE any write, so a double-approve can never double-send.
 */

interface ApproveBody {
  action: "approve" | "dismiss";
  triageId?: string;
  draftText?: string;
}

type ValidApproveBody = ApproveBody & { triageId: string; action: "approve" | "dismiss" };

async function parseBody(request: Request): Promise<{ body: ValidApproveBody } | { error: NextResponse }> {
  let body: ApproveBody;
  try {
    body = (await request.json()) as ApproveBody;
  } catch {
    return { error: NextResponse.json(
      { error: "bad_request", message: "Invalid JSON body" },
      { status: 400 },
    ) };
  }
  if (!body.triageId || (body.action !== "approve" && body.action !== "dismiss")) {
    return { error: NextResponse.json(
      { error: "bad_request", message: "action must be approve|dismiss and triageId required" },
      { status: 400 },
    ) };
  }
  if (body.action === "approve" && body.draftText !== undefined && typeof body.draftText !== "string") {
    return { error: NextResponse.json(
      { error: "bad_request", message: "draftText must be a string" },
      { status: 400 },
    ) };
  }
  return { body: body as ValidApproveBody };
}

export async function POST(request: Request): Promise<NextResponse> {
  const parsed = await parseBody(request);
  if ("error" in parsed) return parsed.error;
  const body = parsed.body;

  if (process.env.TRIAGE_MOCK === "true") {
    const record = mockState().triage.find((r) => r.id === body.triageId);
    if (!record) {
      return NextResponse.json(
        { error: "not_found", message: "Triage record not found" },
        { status: 404 },
      );
    }
    if (record.status !== "pending_approval") {
      return NextResponse.json(
        { error: "already_processed", status: record.status },
        { status: 409 },
      );
    }
    const result = mockTriageAction(body.action, body.triageId, body.draftText);
    if (result.ok) return NextResponse.json({ ok: true, action: body.action });
    return NextResponse.json({ error: "db_error", message: result.message }, { status: result.status });
  }

  if (isBackendConfigured()) {
    // Body already parsed and validated by parseBody() above.
    const result = await localTriageAction(body.action, body.triageId, body.draftText);
    if (result.ok) return NextResponse.json({ ok: true, action: body.action });
    return NextResponse.json(
      { error: result.status === 404 ? "not_found" : "action_failed", message: result.message },
      { status: result.status },
    );
  }

  if (!isServiceRoleConfigured()) {
    return NextResponse.json(
      { error: "not_configured", message: MISSING_ENV_MESSAGE },
      { status: 503 },
    );
  }

  const supabase = supabaseServiceClient();

  const { data: triage, error: loadError } = await supabase
    .from("triage_records")
    .select("id, conversation_id, status, draft_reply")
    .eq("id", body.triageId)
    .maybeSingle();
  if (loadError) {
    return NextResponse.json({ error: "db_error", message: loadError.message }, { status: 500 });
  }
  if (!triage) {
    return NextResponse.json({ error: "not_found", message: "Triage record not found" }, { status: 404 });
  }
  if (triage.status !== "pending_approval") {
    return NextResponse.json(
      { error: "already_processed", status: triage.status },
      { status: 409 },
    );
  }

  if (body.action === "dismiss") {
    const { error } = await supabase
      .from("triage_records")
      .update({ status: "dismissed" })
      .eq("id", body.triageId);
    if (error) {
      return NextResponse.json({ error: "db_error", message: error.message }, { status: 500 });
    }
    return NextResponse.json({ ok: true, action: "dismiss" });
  }

  const { data: conversation, error: convError } = await supabase
    .from("conversations")
    .select("id, contact:contacts(phone)")
    .eq("id", triage.conversation_id)
    .maybeSingle();
  if (convError) {
    return NextResponse.json({ error: "db_error", message: convError.message }, { status: 500 });
  }
  const contact = (conversation?.contact ?? null) as { phone?: string } | null;
  if (!conversation || !contact?.phone) {
    return NextResponse.json(
      { error: "db_error", message: "Cannot resolve recipient phone for this conversation" },
      { status: 500 },
    );
  }

  // 1. Outbox insert FIRST — if this fails, state stays untouched.
  const { error: outboxError } = await supabase.from("outbox").insert({
    conversation_id: triage.conversation_id,
    to_phone: contact.phone,
    message_text: body.draftText ?? triage.draft_reply,
    status: "pending",
  });
  if (outboxError) {
    console.error("[triage-action] outbox insert failed:", outboxError.message);
    return NextResponse.json({ error: "db_error", message: outboxError.message }, { status: 500 });
  }

  // 2. Mark triage approved.
  const { error: approveError } = await supabase
    .from("triage_records")
    .update({ status: "approved" })
    .eq("id", body.triageId);
  if (approveError) {
    console.error("[triage-action] approve update failed (outbox row already inserted):", approveError.message);
    return NextResponse.json({ error: "db_error", message: approveError.message }, { status: 500 });
  }

  // 3. Move the conversation to waiting_on_client.
  const { error: statusError } = await supabase
    .from("conversations")
    .update({ status: "waiting_on_client" })
    .eq("id", triage.conversation_id);
  if (statusError) {
    console.error("[triage-action] conversation status update failed:", statusError.message);
    return NextResponse.json({ error: "db_error", message: statusError.message }, { status: 500 });
  }

  return NextResponse.json({ ok: true, action: "approve" });
}