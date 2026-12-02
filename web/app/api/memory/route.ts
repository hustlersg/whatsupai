import { NextResponse } from "next/server";
import { z } from "zod";
import { verifySameOrigin } from "@/lib/csrf";
import { mockChatMemory, mockUpdateChatMemory } from "@/lib/mock";
import {
  isBackendConfigured,
  localChatMemory,
  localUpdateChatMemory,
} from "@/lib/local-backend";
import {
  isServiceRoleConfigured,
  MISSING_ENV_MESSAGE,
  type ChatMemorySummary,
} from "@/lib/dashboard";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Per-chat mini-memory API backing the review drawer's "Per-Chat Mini-Memory"
 * section (PLAN.md § Dashboard UX). GET returns the chat's Stage 1 memory;
 * PUT/POST persists a human edit (`updateChatMemoryNotes` /
 * `mockUpdateChatMemory` — both preserve `last_message_ts` so a manual edit
 * never skips future inbound messages nor re-processes old ones).
 *
 * Modes: TRIAGE_MOCK=true → RAM store; WA_BACKEND_URL (local backend) →
 * crm.db chat_memory; Supabase mode → chat_memory has no cloud table yet, so
 * GET answers `{memory: null}` and writes answer 503.
 */

// ---- Zod validation (PUT/POST body) ----

const memoryPatchSchema = z
  .object({
    conversationId: z.string().min(1).max(400),
    summary: z.string().max(4000),
    facts: z.record(z.string().max(200), z.string().max(2000)),
    open_commitments: z.string().max(4000),
    tone: z.string().max(200),
    customInstructions: z.string().max(4000),
  })
  .strict()
  .partial({
    summary: true,
    facts: true,
    open_commitments: true,
    tone: true,
    customInstructions: true,
  })
  .refine(
    (value) =>
      value.summary !== undefined ||
      value.facts !== undefined ||
      value.open_commitments !== undefined ||
      value.tone !== undefined ||
      value.customInstructions !== undefined,
    {
      message:
        "at least one of summary, facts, open_commitments, tone or customInstructions is required",
    },
  );

type MemoryPatch = z.infer<typeof memoryPatchSchema>;

function badRequest(message: string): NextResponse {
  return NextResponse.json({ error: "bad_request", message }, { status: 400 });
}

export async function GET(request: Request): Promise<NextResponse> {
  const conversationId = new URL(request.url).searchParams.get("conversation_id");
  if (!conversationId) {
    return badRequest("conversation_id is required");
  }

  if (process.env.TRIAGE_MOCK === "true") {
    return NextResponse.json({ memory: mockChatMemory(conversationId) });
  }
  if (isBackendConfigured()) {
    try {
      return NextResponse.json({ memory: localChatMemory(conversationId) });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown database error";
      console.error("[memory] read failed:", message);
      return NextResponse.json({ error: "db_error", message }, { status: 500 });
    }
  }
  if (!isServiceRoleConfigured()) {
    return NextResponse.json(
      { error: "not_configured", message: MISSING_ENV_MESSAGE },
      { status: 503 },
    );
  }
  // Supabase mode: chat_memory is crm.db-only for now.
  return NextResponse.json({ memory: null as ChatMemorySummary | null });
}

async function saveMemory(request: Request): Promise<NextResponse> {
  const csrfError = verifySameOrigin(request);
  if (csrfError) return csrfError;

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return badRequest("Invalid JSON body");
  }
  const parsed = memoryPatchSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
      .join("; ");
    return badRequest(issues);
  }
  const patch = parsed.data as MemoryPatch;
  const { conversationId, customInstructions, ...fields } = patch;

  if (process.env.TRIAGE_MOCK === "true") {
    const memory = mockUpdateChatMemory(conversationId, {
      ...fields,
      ...(customInstructions !== undefined ? { customInstructions } : {}),
    });
    return NextResponse.json({ ok: true, memory });
  }
  if (isBackendConfigured()) {
    try {
      const memory = localUpdateChatMemory(conversationId, {
        ...fields,
        ...(customInstructions !== undefined ? { custom_instructions: customInstructions } : {}),
      });
      return NextResponse.json({ ok: true, memory });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown database error";
      console.error("[memory] write failed:", message);
      return NextResponse.json({ error: "db_error", message }, { status: 500 });
    }
  }
  if (!isServiceRoleConfigured()) {
    return NextResponse.json(
      { error: "not_configured", message: MISSING_ENV_MESSAGE },
      { status: 503 },
    );
  }
  return NextResponse.json(
    {
      error: "not_supported",
      message: "chat_memory requires the local WhatsApp backend (WA_BACKEND_URL) or TRIAGE_MOCK mode",
    },
    { status: 503 },
  );
}

export async function PUT(request: Request): Promise<NextResponse> {
  return saveMemory(request);
}

export async function POST(request: Request): Promise<NextResponse> {
  return saveMemory(request);
}
