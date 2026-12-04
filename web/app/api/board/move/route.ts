import { NextResponse } from "next/server";
import { z } from "zod";
import { verifySameOrigin } from "@/lib/csrf";
import { mockMoveConversation } from "@/lib/mock";
import { isBackendConfigured, localMoveConversation } from "@/lib/local-backend";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const moveSchema = z.object({
  conversationId: z.string().min(1).max(200),
  targetColumn: z.enum(["action", "pending", "handled", "dismissed"]),
  expectedVersion: z.number().int().min(0).optional(),
  restoreTriageId: z.string().min(1).max(200).optional(),
  isUndo: z.boolean().optional(),
});

/**
 * Reversible Kanban workflow moves (K2a). A pure workflow-state transition:
 * this route NEVER sends a WhatsApp message. The persisted
 * `conversation_board_state` row (manual_column / moved_at / board_version)
 * keeps manual moves sticky until a newer inbound triage row or outbound
 * message strictly after `moved_at` wins the conversation back, and
 * `board_version` compare-and-sets optimistic UI moves (409 version_conflict)
 * so Undo races with in-flight moves resolve deterministically.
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

  const parsed = moveSchema.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json(
      {
        error: "bad_request",
        message: "conversationId and targetColumn (action|pending|handled|dismissed) are required",
      },
      { status: 400 },
    );
  }
  const { conversationId, targetColumn, expectedVersion, restoreTriageId, isUndo } = parsed.data;

  if (process.env.TRIAGE_MOCK === "true") {
    return respond(mockMoveConversation(conversationId, targetColumn, {
      expectedVersion,
      restoreTriageId,
      isUndo,
    }));
  }

  if (isBackendConfigured()) {
    const result = await localMoveConversation(conversationId, targetColumn, {
      expectedVersion,
      restoreTriageId,
      isUndo,
    });
    return respond(result);
  }

  return NextResponse.json(
    {
      error: "not_supported",
      message:
        "Board moves require the local WhatsApp backend (WA_BACKEND_URL) or TRIAGE_MOCK mode",
    },
    { status: 400 },
  );
}

type MoveResult = Awaited<ReturnType<typeof localMoveConversation>>;

function respond(result: MoveResult): NextResponse {
  if (result.ok) {
    return NextResponse.json({ ...result });
  }
  return NextResponse.json(
    {
      error: result.code ?? (result.status === 404 ? "not_found" : "move_failed"),
      message: result.message,
      ...(result.currentVersion !== undefined ? { currentVersion: result.currentVersion } : {}),
    },
    { status: result.status },
  );
}
