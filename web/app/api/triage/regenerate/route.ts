import { NextResponse } from "next/server";
import { z } from "zod";
import { verifySameOrigin } from "@/lib/csrf";
import { isBackendConfigured, localRegenerateConversation } from "@/lib/local-backend";
import { mockRegenerateConversation } from "@/lib/mock";
import { sanitizeError } from "@/lib/secrets";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const regenerateSchema = z.object({
  conversationId: z.string().min(1).max(200),
  triageId: z.string().min(1).max(200).optional(),
  instanceContext: z.string().max(4000).optional(),
  chatInstructions: z.string().max(4000).optional(),
});

/**
 * Regenerate Stage 1 mini-memory and Stage 2 triage/drafts for one chat
 * (triggered from the ReviewDrawer Refresh AI button after updating
 * per-chat custom instructions, memory notes, or API keys).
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

  const parsed = regenerateSchema.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "bad_request", message: "conversationId is required" },
      { status: 400 },
    );
  }

  const { conversationId, triageId, instanceContext, chatInstructions } = parsed.data;

  if (process.env.TRIAGE_MOCK === "true") {
    const result = mockRegenerateConversation(conversationId, instanceContext, chatInstructions);
    if (!result) {
      return NextResponse.json(
        { error: "not_found", message: "Unknown conversation" },
        { status: 404 },
      );
    }
    return NextResponse.json({ ok: true, ...result });
  }

  if (!isBackendConfigured()) {
    return NextResponse.json(
      { error: "not_supported", message: "Regenerate requires local WhatsApp backend or mock mode" },
      { status: 501 },
    );
  }

  try {
    const result = await localRegenerateConversation(conversationId, {
      triageId,
      instanceContext,
      chatInstructions,
    });
    return NextResponse.json({ ok: true, ...result });
  } catch (error) {
    return NextResponse.json(
      { error: "regenerate_failed", message: sanitizeError(error) },
      { status: 500 },
    );
  }
}
