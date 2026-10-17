import { NextResponse } from "next/server";
import { supabaseServiceClient } from "@/lib/supabase";
import { mockTriageAction } from "@/lib/mock";
import { isBackendConfigured, localTriageAction } from "@/lib/local-backend";
import { isServiceRoleConfigured, MISSING_ENV_MESSAGE } from "@/lib/dashboard";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Human-in-the-loop actions from the dashboard drawer.
 * approve: outbox insert (FIRST — failure aborts) → triage approved →
 * conversation waiting_on_client. Never mark approved if the outbox
 * insert fails, so nothing is half-sent.
 */

interface ApproveBody {
  action: "approve" | "dismiss";
  triageId?: string;
  draftText?: string;
}

export async function POST(request: Request): Promise<NextResponse> {
  if (process.env.TRIAGE_MOCK === "true") {
    let mockBody: ApproveBody;
    try {
      mockBody = (await request.json()) as ApproveBody;
    } catch {
      return NextResponse.json(
        { error: "bad_request", message: "Invalid JSON body" },
        { status: 400 },
      );
    }
    if (!mockBody.triageId || (mockBody.action !== "approve" && mockBody.action !== "dismiss")) {
      return NextResponse.json(
        { error: "bad_request", message: "action must be approve|dismiss and triageId required" },
        { status: 400 },
      );
    }
    if (mockBody.action === "approve" && mockBody.draftText !== undefined && typeof mockBody.draftText !== "string") {
      return NextResponse.json(
        { error: "bad_request", message: "draftText must be a string" },
        { status: 400 },
      );
    }
    const result = mockTriageAction(mockBody.action, mockBody.triageId, mockBody.draftText);
    if (result.ok) return NextResponse.json({ ok: true, action: mockBody.action });
    return NextResponse.json({ error: "db_error", message: result.message }, { status: result.status });
  }

  if (isBackendConfigured()) {
    let localBody: ApproveBody;
    try {
      localBody = (await request.json()) as ApproveBody;
    } catch {
      return NextResponse.json(
        { error: "bad_request", message: "Invalid JSON body" },
        { status: 400 },
      );
    }
    if (!localBody.triageId || (localBody.action !== "approve" && localBody.action !== "dismiss")) {
      return NextResponse.json(
        { error: "bad_request", message: "action must be approve|dismiss and triageId required" },
        { status: 400 },
      );
    }
    if (localBody.action === "approve" && localBody.draftText !== undefined && typeof localBody.draftText !== "string") {
      return NextResponse.json(
        { error: "bad_request", message: "draftText must be a string" },
        { status: 400 },
      );
    }
    const result = await localTriageAction(localBody.action, localBody.triageId, localBody.draftText);
    if (result.ok) return NextResponse.json({ ok: true, action: localBody.action });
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

  let body: ApproveBody;
  try {
    body = (await request.json()) as ApproveBody;
  } catch {
    return NextResponse.json(
      { error: "bad_request", message: "Invalid JSON body" },
      { status: 400 },
    );
  }

  if (!body.triageId || (body.action !== "approve" && body.action !== "dismiss")) {
    return NextResponse.json(
      { error: "bad_request", message: "action must be approve|dismiss and triageId required" },
      { status: 400 },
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

  // approve
  if (body.draftText !== undefined && typeof body.draftText !== "string") {
    return NextResponse.json(
      { error: "bad_request", message: "draftText must be a string" },
      { status: 400 },
    );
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