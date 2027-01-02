import { NextResponse } from "next/server";
import { z } from "zod";
import { verifySameOrigin } from "@/lib/csrf";
import { generateAutocompleteSuffix } from "@/lib/llm";
import { sanitizeError } from "@/lib/secrets";
import { readInstanceSettings } from "@/lib/settings";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Stateless inline ghost-text autocomplete (PLAN.md § Opt-In Inline Ghost-Text
 * Autocomplete, ticket K4a). Completely OUTSIDE `enqueueOnConversation` —
 * typing-pause completions never queue behind or disturb background triage.
 *
 * Contract:
 * - Opt-in gate first: `autocomplete_enabled=false` returns
 *   `{ ok: true, enabled: false, suggestion: "" }` with zero LLM calls.
 * - `request.signal` is forwarded to the adapter, so a newer keystroke
 *   cancels the in-flight upstream request.
 * - Upstream timeout/abort/429/5xx return HTTP 200 with
 *   `{ ok: false, suggestion: "", error }` — the browser console stays clean
 *   of failed network errors during normal typing; only invalid input (400)
 *   and CSRF rejections (403) use error statuses.
 */

const recentMessageSchema = z.object({
  direction: z.enum(["inbound", "outbound"]),
  content: z.string().max(400),
});

const autocompleteSchema = z
  .object({
    conversationId: z.string().min(1).max(200),
    field: z.enum(["draft", "followup", "composer"]),
    prefix: z.string().min(1).max(2000),
    quotedText: z.string().max(500).optional(),
    customInstructions: z.string().max(2000).optional(),
    includeEmojis: z.boolean().optional(),
    recentMessages: z.array(recentMessageSchema).max(12).optional(),
    memorySummary: z.string().max(1000).optional(),
  })
  .strict();

function badRequest(message: string): NextResponse {
  return NextResponse.json({ error: "bad_request", message }, { status: 400 });
}

export async function POST(request: Request): Promise<NextResponse> {
  const csrfError = verifySameOrigin(request);
  if (csrfError) return csrfError;

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return badRequest("Invalid JSON body");
  }

  const parsed = autocompleteSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
      .join("; ");
    return badRequest(issues);
  }
  const body = parsed.data;

  // Opt-in gate — a disabled feature answers softly and never touches an LLM.
  let enabled: boolean;
  try {
    enabled = readInstanceSettings().autocomplete_enabled;
  } catch {
    enabled = false;
  }
  if (!enabled) {
    return NextResponse.json({ ok: true, enabled: false, suggestion: "" });
  }

  const threadContext = (body.recentMessages ?? [])
    .map((m) => `${m.direction === "inbound" ? "Them" : "You"}: ${m.content}`)
    .join("\n");

  try {
    const result = await generateAutocompleteSuffix({
      prefix: body.prefix,
      field: body.field,
      threadContext,
      memorySummary: body.memorySummary,
      quotedText: body.quotedText,
      customInstructions: body.customInstructions,
      includeEmojis: body.includeEmojis,
      signal: request.signal,
    });
    return NextResponse.json({
      ok: true,
      enabled: true,
      suggestion: result.suggestion,
      provider: result.provider,
      model: result.model,
    });
  } catch (error) {
    // Timeout / caller abort / 429 / 5xx — clean soft failure, no leaked keys.
    return NextResponse.json({
      ok: false,
      enabled: true,
      suggestion: "",
      error: sanitizeError(error),
    });
  }
}
