import { NextResponse } from "next/server";
import { z } from "zod";
import { verifySameOrigin } from "@/lib/csrf";
import { isBackendConfigured, localSendChatMessage } from "@/lib/local-backend";
import { mockSendChatMessage } from "@/lib/mock";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const sendSchema = z.object({
  conversationId: z.string().trim().min(1).max(200),
  text: z.string().trim().min(1).max(4000),
  quoted: z
    .object({
      id: z.string().trim().min(1).max(200),
      fromMe: z.boolean().optional(),
    })
    .optional(),
});

/**
 * Direct human-typed WhatsApp send endpoint used by the All Chats live view
 * and follow-up messages inside the Reply Overlay. Strictly human-initiated
 * (never called by AI) and protected by same-origin CSRF verification.
 */
export async function POST(request: Request): Promise<NextResponse> {
  const csrfError = verifySameOrigin(request);
  if (csrfError) return csrfError;

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return NextResponse.json({ error: "bad_request", message: "Invalid JSON body" }, { status: 400 });
  }

  const parsed = sendSchema.safeParse(raw);
  if (!parsed.success) {
    const message = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
      .join("; ");
    return NextResponse.json({ error: "bad_request", message }, { status: 400 });
  }

  const { conversationId, text, quoted } = parsed.data;

  if (process.env.TRIAGE_MOCK === "true") {
    const res = mockSendChatMessage(conversationId, text, quoted);
    if (!res.ok) {
      return NextResponse.json({ error: "send_failed", message: res.message }, { status: res.status });
    }
    return NextResponse.json({ ok: true, message: res.message });
  }

  if (isBackendConfigured()) {
    const res = await localSendChatMessage(conversationId, text, quoted ? { quoted } : undefined);
    if (!res.ok) {
      return NextResponse.json(
        { error: "send_failed", message: res.error ?? "Send failed" },
        { status: res.status },
      );
    }
    return NextResponse.json({ ok: true, message: res.message });
  }

  return NextResponse.json(
    { error: "not_configured", message: "Direct chat send requires the local WhatsApp daemon" },
    { status: 503 },
  );
}
