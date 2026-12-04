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
  includeEmojis: z.boolean().optional(),
  stage2Only: z.boolean().optional(),
  mode: z.enum(["both", "stage1", "stage2"]).optional(),
  // K2d: board_version fence observed by the caller — a concurrent board move
  // (e.g. Undo) drops the stale generation instead of overwriting the board.
  expectedBoardVersion: z.number().int().min(0).optional(),
});

/**
 * Regenerate Stage 1 mini-memory, Stage 2 triage/drafts, or both for one chat.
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

  const {
    conversationId,
    triageId,
    instanceContext,
    chatInstructions,
    includeEmojis,
    stage2Only,
    mode,
    expectedBoardVersion,
  } = parsed.data;

  if (process.env.TRIAGE_MOCK === "true") {
    const result = mockRegenerateConversation(
      conversationId,
      instanceContext,
      chatInstructions,
      stage2Only,
      mode,
      includeEmojis,
      expectedBoardVersion,
    );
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
      includeEmojis,
      stage2Only,
      mode,
      expectedBoardVersion,
    });
    return NextResponse.json({ ok: true, ...result });
  } catch (error) {
    return NextResponse.json(
      { error: "regenerate_failed", message: sanitizeError(error) },
      { status: 500 },
    );
  }
}
