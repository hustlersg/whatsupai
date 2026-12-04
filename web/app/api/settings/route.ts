import { NextResponse } from "next/server";
import { z } from "zod";
import { ASR_PROVIDERS, isAsrProvider, resolveAsrTarget } from "@/lib/asr";
import { verifySameOrigin } from "@/lib/csrf";
import { reloadInstanceAndSharedEnv } from "@/lib/env-loader";
import { DEFAULT_MODELS, isLlmProvider, isProviderConfigured, LLM_PROVIDERS } from "@/lib/llm";
import { getCachedModelCatalog } from "@/lib/model-discovery";
import {
  MAX_AI_HISTORY_LIMIT,
  MAX_DEBOUNCE_SECONDS,
  MAX_OUTPUT_TOKENS,
  MIN_AI_HISTORY_LIMIT,
  MIN_OUTPUT_TOKENS,
  pruneDaemonRaw,
  readInstanceSettings,
  resolveTargetPreview,
  writeInstanceSettings,
  type PruneOutcome,
  type ResolvedTargetPreview,
} from "@/lib/settings";
import { isBackendConfigured } from "@/lib/wa-daemon";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Instance settings API backing the dashboard Settings panel. The response is
 * built from provider CONFIGURATION facts (`isProviderConfigured`,
 * `DEFAULT_MODELS`) and the discovered-model catalog — never from
 * credentials, so `GET`/`PUT` leak zero API keys by construction.
 */

// ---- Zod validation (PUT/POST body) ----

const providerOrAuto = z
  .string()
  .refine((value) => value === "" || isLlmProvider(value), {
    message: `provider must be "" (auto-detect) or one of: ${LLM_PROVIDERS.join(", ")}`,
  });

const asrProviderOrAuto = z
  .string()
  .refine((value) => value === "" || isAsrProvider(value), {
    message: `asr_provider must be "" (auto-detect) or one of: ${ASR_PROVIDERS.join(", ")}`,
  });

const autocompleteProviderOrAuto = z.string().refine(
  (value) => value === "" || value === "gemini" || value === "mock",
  {
    message: 'autocomplete_provider must be "" (auto-detect), "gemini", or "mock"',
  },
);

const settingsPatchSchema = z
  .object({
    memory_provider: providerOrAuto,
    memory_model: z.string().max(200),
    memory_max_tokens: z.number().int().min(MIN_OUTPUT_TOKENS).max(MAX_OUTPUT_TOKENS),
    draft_provider: providerOrAuto,
    draft_model: z.string().max(200),
    draft_max_tokens: z.number().int().min(MIN_OUTPUT_TOKENS).max(MAX_OUTPUT_TOKENS),
    asr_provider: asrProviderOrAuto,
    asr_model: z.string().max(200),
    autocomplete_enabled: z.boolean(),
    autocomplete_provider: autocompleteProviderOrAuto,
    autocomplete_model: z.string().max(200),
    shadow_decision_enabled: z.boolean().optional(),
    instance_context: z.string().max(4000),
    triage_debounce_seconds: z.number().int().min(0).max(MAX_DEBOUNCE_SECONDS),
    ai_history_limit: z.number().int().min(MIN_AI_HISTORY_LIMIT).max(MAX_AI_HISTORY_LIMIT),
    draft_emojis_enabled: z.boolean(),
    retention_days: z.number().int().min(0).max(3650),
    images_enabled: z.boolean(),
    voice_enabled: z.boolean(),
    // Accepted for payload compatibility but ALWAYS persisted as true —
    // video bytes are skipped per PLAN.md (captions/placeholders only).
    video_ignored: z.boolean(),
  })
  .strict()
  .partial();

type SettingsPatch = z.infer<typeof settingsPatchSchema>;

interface SaveResponse {
  ok: true;
  settings: ReturnType<typeof readInstanceSettings>;
  resolved: {
    memory: ResolvedTargetPreview;
    draft: ResolvedTargetPreview;
    autocomplete: ResolvedTargetPreview;
    asr: ResolvedTargetPreview;
  };
  prune?: PruneOutcome;
  pruneError?: string;
}

function resolveAsrPreview(): ResolvedTargetPreview {
  try {
    const target = resolveAsrTarget();
    return { provider: target.provider, model: target.model };
  } catch (error) {
    const s = readInstanceSettings();
    return {
      provider: s.asr_provider || process.env.ASR_PROVIDER || "auto-detect",
      model: s.asr_model || process.env.ASR_MODEL || "(provider default)",
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function badRequest(message: string): NextResponse {
  return NextResponse.json({ error: "bad_request", message }, { status: 400 });
}

export async function GET(): Promise<NextResponse> {
  reloadInstanceAndSharedEnv();
  const settings = readInstanceSettings();
  const providers = Object.fromEntries(
    LLM_PROVIDERS.map((provider) => [
      provider,
      {
        configured: isProviderConfigured(provider),
        defaultModel: provider === "mock" ? "mock" : DEFAULT_MODELS[provider],
      },
    ]),
  );
  return NextResponse.json({
    settings,
    resolved: {
      memory: resolveTargetPreview("memory"),
      draft: resolveTargetPreview("draft"),
      autocomplete: resolveTargetPreview("autocomplete"),
      asr: resolveAsrPreview(),
    },
    providers,
    catalog: getCachedModelCatalog(),
    mode: {
      mock: process.env.TRIAGE_MOCK === "true",
      daemonConfigured: isBackendConfigured(),
    },
    instance: {
      slug: process.env.INSTANCE_SLUG?.trim() || null,
      name: process.env.INSTANCE_NAME?.trim() || null,
    },
  });
}

async function saveSettings(request: Request): Promise<NextResponse> {
  const csrfError = verifySameOrigin(request);
  if (csrfError) return csrfError;
  reloadInstanceAndSharedEnv();

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return badRequest("Invalid JSON body");
  }
  const parsed = settingsPatchSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
      .join("; ");
    return badRequest(issues);
  }
  const patch = parsed.data as SettingsPatch;
  // video_ignored is accepted in the payload for compatibility but never
  // written from client input — writeInstanceSettings forces it to true.
  const { video_ignored: _ignored, ...persistedPatch } = patch;
  const saved = writeInstanceSettings(persistedPatch);

  // Retention changes are applied to the daemon immediately (best effort) —
  // a failed prune still saves the setting and is reported via pruneError.
  let prune: PruneOutcome | undefined;
  let pruneError: string | undefined;
  if (patch.retention_days !== undefined) {
    const outcome = await pruneDaemonRaw(saved.retention_days, { persist: true });
    if (outcome.ok) prune = outcome;
    else pruneError = outcome.error;
  }

  const body: SaveResponse = {
    ok: true,
    settings: saved,
    resolved: {
      memory: resolveTargetPreview("memory"),
      draft: resolveTargetPreview("draft"),
      autocomplete: resolveTargetPreview("autocomplete"),
      asr: resolveAsrPreview(),
    },
  };
  if (prune !== undefined) body.prune = prune;
  if (pruneError !== undefined) body.pruneError = pruneError;
  return NextResponse.json(body);
}

export async function PUT(request: Request): Promise<NextResponse> {
  return saveSettings(request);
}

export async function POST(request: Request): Promise<NextResponse> {
  return saveSettings(request);
}
