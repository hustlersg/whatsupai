import { NextResponse } from "next/server";
import { supabaseServiceClient } from "@/lib/supabase";
import { mockState, mockTriageAction, notifyListeners } from "@/lib/mock";
import { isBackendConfigured, localTriageAction } from "@/lib/local-backend";
import { verifySameOrigin } from "@/lib/csrf";
import { isServiceRoleConfigured, MISSING_ENV_MESSAGE, type QuotedMessageRef } from "@/lib/dashboard";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Human-in-the-loop actions from the dashboard drawer.
 * approve: outbox insert → daemon send → triage approved (compare-and-set) →
 * conversation waiting_on_client. Re-approval guard: a triage that is not
 * `pending_approval` is rejected with 409 BEFORE any write, so a
 * double-approve can never double-send; an in-flight guard closes the
 * concurrent double-click window in-process.
 * dismiss: compare-and-set to `dismissed` (409 when already processed).
 * handle: Mark Handled — conversation → `closed`, still-pending drafts for
 * that chat → dismissed. Needs conversationId (or a triageId to resolve it).
 */

interface ActionBody {
  action: "approve" | "dismiss" | "handle";
  triageId?: string;
  conversationId?: string;
  draftText?: string;
  quoted?: QuotedMessageRef;
}

type ValidActionBody = ActionBody & { action: "approve" | "dismiss" | "handle" };

function badRequest(message: string): { error: NextResponse } {
  return {
    error: NextResponse.json({ error: "bad_request", message }, { status: 400 }),
  };
}

async function parseBody(request: Request): Promise<{ body: ValidActionBody } | { error: NextResponse }> {
  let body: ActionBody;
  try {
    body = (await request.json()) as ActionBody;
  } catch {
    return badRequest("Invalid JSON body");
  }
  if (body.action !== "approve" && body.action !== "dismiss" && body.action !== "handle") {
    return badRequest("action must be approve|dismiss|handle");
  }
  if (body.action !== "handle" && !body.triageId) {
    return badRequest(`triageId is required for ${body.action}`);
  }
  if (body.action === "handle" && !body.conversationId && !body.triageId) {
    return badRequest("handle requires conversationId (or triageId)");
  }
  if (body.triageId !== undefined && typeof body.triageId !== "string") {
    return badRequest("triageId must be a string");
  }
  if (body.conversationId !== undefined && typeof body.conversationId !== "string") {
    return badRequest("conversationId must be a string");
  }
  if (body.draftText !== undefined && typeof body.draftText !== "string") {
    return badRequest("draftText must be a string");
  }
  let normalizedQuoted: QuotedMessageRef | undefined;
  if (body.quoted !== undefined && body.quoted !== null) {
    if (body.action !== "approve") {
      return badRequest("quoted is only supported for approve");
    }
    const q = body.quoted as unknown as Record<string, unknown>;
    if (
      typeof q !== "object" ||
      Array.isArray(q) ||
      typeof q.id !== "string" ||
      !q.id.trim() ||
      q.id.trim().length > 200 ||
      (q.fromMe !== undefined && typeof q.fromMe !== "boolean")
    ) {
      return badRequest("quoted must be { id: string, fromMe?: boolean }");
    }
    normalizedQuoted = {
      id: q.id.trim(),
      ...(q.fromMe !== undefined ? { fromMe: q.fromMe } : {}),
    };
  }
  return { body: { ...body, quoted: normalizedQuoted } as ValidActionBody };
}

export async function POST(request: Request): Promise<NextResponse> {
  const csrfError = verifySameOrigin(request);
  if (csrfError) return csrfError;

  const parsed = await parseBody(request);
  if ("error" in parsed) return parsed.error;
  const body = parsed.body;

  if (process.env.TRIAGE_MOCK === "true") {
    // Mock-mode "handle": mark the conversation closed and retire its drafts.
    if (body.action === "handle") {
      const s = mockState();
      const conversation = body.conversationId
        ? s.conversations.find((c) => c.id === body.conversationId)
        : s.conversations.find((c) => c.id === s.triage.find((t) => t.id === body.triageId)?.conversation_id);
      if (!conversation) {
        return NextResponse.json(
          { error: "not_found", message: "Conversation not found" },
          { status: 404 },
        );
      }
      conversation.status = "closed";
      conversation.last_message_at = new Date().toISOString();
      for (const t of s.triage) {
        if (t.conversation_id === conversation.id && t.status === "pending_approval") {
          t.status = "dismissed";
        }
      }
      notifyListeners();
      return NextResponse.json({ ok: true, action: "handle" });
    }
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
    const result = mockTriageAction(body.action, body.triageId!, body.draftText, body.quoted);
    if (result.ok) {
      return NextResponse.json({
        ok: true,
        action: body.action,
        ...(result.sentMessage ? { sentMessage: result.sentMessage } : {}),
      });
    }
    return NextResponse.json(
      {
        error: result.status === 404 ? "not_found" : result.status === 400 ? "bad_request" : "db_error",
        message: result.message,
      },
      { status: result.status },
    );
  }

  if (isBackendConfigured()) {
    const result = await localTriageAction(body.action, {
      triageId: body.triageId,
      conversationId: body.conversationId,
      draftText: body.draftText,
      quoted: body.quoted,
    });
    if (result.ok) {
      return NextResponse.json({
        ok: true,
        action: body.action,
        ...(result.sentMessage ? { sentMessage: result.sentMessage } : {}),
      });
    }
    return NextResponse.json(
      {
        error: result.code ?? (result.status === 404 ? "not_found" : "action_failed"),
        message: result.message,
      },
      { status: result.status },
    );
  }

  if (body.action === "handle") {
    return badRequest("handle requires the local WhatsApp backend (WA_BACKEND_URL) or TRIAGE_MOCK mode")
      .error;
  }
  if (body.quoted) {
    return badRequest("Quote-reply requires the local WhatsApp backend (WA_BACKEND_URL) or TRIAGE_MOCK mode")
      .error;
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
    .eq("id", body.triageId!)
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
    const { data: dismissedRows, error } = await supabase
      .from("triage_records")
      .update({ status: "dismissed" })
      .eq("id", body.triageId!)
      .eq("status", "pending_approval")
      .select("id");
    if (error) {
      return NextResponse.json({ error: "db_error", message: error.message }, { status: 500 });
    }
    if (!dismissedRows || dismissedRows.length === 0) {
      return NextResponse.json(
        { error: "already_processed", message: "Triage record already processed" },
        { status: 409 },
      );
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

  // 1. Atomic compare-and-set FIRST so concurrent double-clicks cannot both
  // insert into outbox and double-send.
  const { data: claimedRows, error: approveError } = await supabase
    .from("triage_records")
    .update({ status: "approved" })
    .eq("id", body.triageId!)
    .eq("status", "pending_approval")
    .select("id");
  if (approveError) {
    return NextResponse.json({ error: "db_error", message: approveError.message }, { status: 500 });
  }
  if (!claimedRows || claimedRows.length === 0) {
    return NextResponse.json(
      { error: "already_processed", message: "Triage record already processed" },
      { status: 409 },
    );
  }

  // 2. Outbox insert — if this fails, roll back the claim so the user can retry.
  const { error: outboxError } = await supabase.from("outbox").insert({
    conversation_id: triage.conversation_id,
    to_phone: contact.phone,
    message_text: body.draftText ?? triage.draft_reply,
    status: "pending",
  });
  if (outboxError) {
    console.error("[triage-action] outbox insert failed:", outboxError.message);
    await supabase
      .from("triage_records")
      .update({ status: "pending_approval" })
      .eq("id", body.triageId!)
      .eq("status", "approved");
    return NextResponse.json({ error: "db_error", message: outboxError.message }, { status: 500 });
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
