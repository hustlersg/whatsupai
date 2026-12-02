import { NextResponse } from "next/server";
import { verifySameOrigin } from "@/lib/csrf";
import { reloadInstanceAndSharedEnv } from "@/lib/env-loader";
import { refreshModels } from "@/lib/model-discovery";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Live model discovery (PLAN.md § Background Worker, Two-Stage LLM Router &
 * Model Discovery). Queries every configured provider server-side with the
 * instance's own credentials — the browser never sees an API key: per-provider
 * failures come back as sanitized `ProviderStatusEntry` strings (credential
 * values redacted, `?key=…` stripped). In mock mode the catalog is computed
 * but NOT persisted, so `TRIAGE_MOCK=true` never creates crm.db.
 */
export async function POST(request: Request): Promise<NextResponse> {
  const csrfError = verifySameOrigin(request);
  if (csrfError) return csrfError;
  reloadInstanceAndSharedEnv();

  try {
    const result = await refreshModels();
    return NextResponse.json(result);
  } catch {
    // refreshModels captures per-provider errors itself; reaching here would
    // be a bug, and this response deliberately carries no provider error text
    // (which could contain echo credentials) — just a stable error code.
    return NextResponse.json({ error: "model_refresh_failed" }, { status: 500 });
  }
}
