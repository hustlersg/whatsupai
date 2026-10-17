import { NextResponse } from "next/server";
import { supabaseServiceClient } from "@/lib/supabase";
import { mockThreadMessages } from "@/lib/mock";
import { isBackendConfigured, localThreadMessages } from "@/lib/local-backend";
import {
  isServiceRoleConfigured,
  MISSING_ENV_MESSAGE,
  type ThreadMessage,
} from "@/lib/dashboard";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Message history for the review drawer. */
export async function GET(request: Request): Promise<NextResponse> {
  const conversationId = new URL(request.url).searchParams.get("conversation_id");
  if (!conversationId) {
    return NextResponse.json(
      { error: "bad_request", message: "conversation_id is required" },
      { status: 400 },
    );
  }

  if (process.env.TRIAGE_MOCK === "true") {
    const messages = mockThreadMessages(conversationId);
    if (!messages) {
      return NextResponse.json(
        { error: "not_found", message: "Unknown conversation" },
        { status: 404 },
      );
    }
    return NextResponse.json({ messages });
  }
  if (isBackendConfigured()) {
    try {
      const messages = await localThreadMessages(conversationId);
      if (!messages) {
        return NextResponse.json(
          { error: "not_found", message: "Unknown conversation" },
          { status: 404 },
        );
      }
      return NextResponse.json({ messages });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown backend error";
      console.error("[thread] WhatsApp backend fetch failed:", message);
      return NextResponse.json({ error: "backend_error", message }, { status: 502 });
    }
  }
  if (!isServiceRoleConfigured()) {
    return NextResponse.json(
      { error: "not_configured", message: MISSING_ENV_MESSAGE },
      { status: 503 },
    );
  }

  const supabase = supabaseServiceClient();
  const { data, error } = await supabase
    .from("messages")
    .select("direction, content, created_at")
    .eq("conversation_id", conversationId)
    .order("created_at", { ascending: true })
    .limit(100);

  if (error) {
    console.error("[thread] fetch failed:", error.message);
    return NextResponse.json({ error: "db_error", message: error.message }, { status: 500 });
  }

  return NextResponse.json({ messages: (data ?? []) as ThreadMessage[] });
}