import { getSetting, setSetting } from "./crm-db";
import { isProviderConfigured, type RealLlmProvider } from "./llm";

/**
 * Live model discovery (PLAN.md § Background Worker, Two-Stage LLM Router &
 * Model Discovery). `refreshModels()` queries every provider's model list
 * server-side with the instance's own credentials and produces a catalog of
 * slugs + capability flags (`structured_outputs`, `vision`, `audio`,
 * `context_length`) that the Settings UI and the LLM router consume.
 *
 * Hard secrecy rule: API keys NEVER leave the server. Every per-provider
 * failure is captured as a `ProviderStatusEntry` whose `error` string passes
 * through `sanitizeError` — credential values are replaced and `?key=…`
 * query parameters (Google echoes them back in error bodies) are stripped —
 * so the JSON payload is always safe for the browser.
 *
 * The catalog persists in crm.db settings under `discovered_models_json`;
 * `TRIAGE_MOCK=true` never touches the DB (mock mode must stay diskless).
 */

export interface DiscoveredModel {
  id: string;
  provider: RealLlmProvider;
  displayName: string;
  structured_outputs: boolean;
  vision: boolean;
  audio: boolean;
  context_length: number | null;
}

export type ProviderDiscoveryStatus = "configured" | "missing-key" | "error";

export interface ProviderStatusEntry {
  provider: RealLlmProvider;
  status: ProviderDiscoveryStatus;
  modelCount: number;
  error?: string;
}

export interface ModelDiscoveryResult {
  refreshedAt: string;
  providers: Record<RealLlmProvider, ProviderStatusEntry>;
  models: DiscoveredModel[];
}

/** crm.db settings key holding the serialized catalog. */
export const DISCOVERED_MODELS_SETTING_KEY = "discovered_models_json";

const REAL_PROVIDERS: RealLlmProvider[] = ["anthropic", "openai", "gemini", "openrouter", "ollama"];
const DISCOVERY_TIMEOUT_MS = 15_000;
const OLLAMA_SHOW_TIMEOUT_MS = 3_000;
const OLLAMA_SHOW_CONCURRENCY = 5;
const OLLAMA_SHOW_LIMIT = 20;
const MAX_MODELS_PER_PROVIDER = 300;

// ---- Secret sanitization (never leak keys into errors or payloads) ----

/** Collect every credential value that must never appear in a response. */
function configuredSecrets(): string[] {
  return [
    process.env.ANTHROPIC_API_KEY,
    process.env.OPENAI_API_KEY,
    process.env.GEMINI_API_KEY,
    process.env.OPENROUTER_API_KEY,
  ].filter((value): value is string => Boolean(value && value.trim().length >= 8));
}

/**
 * Make a provider error string safe for the browser: replace every
 * configured credential value with `[redacted]` and strip `key=<value>`
 * query parameters (Google/Gemini echoes the request URL — secret included —
 * inside its error bodies). Bounded so a huge HTML error page stays small.
 */
export function sanitizeError(error: unknown, secrets: string[]): string {
  let message = error instanceof Error ? error.message : String(error);
  for (const secret of secrets) {
    message = message.split(secret).join("[redacted]");
  }
  message = message.replace(/key=[^&\s"'<>]+/g, "key=[redacted]");
  return message.slice(0, 500);
}

// ---- Shared fetch helpers ----

async function errorBody(res: Response): Promise<string> {
  try {
    return (await res.text()).slice(0, 300);
  } catch {
    return "";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

// ---- Anthropic ----

interface AnthropicModelsResponse {
  data?: {
    id?: string;
    display_name?: string;
    max_input_tokens?: number;
    capabilities?: {
      structured_outputs?: { supported?: boolean };
      image_input?: { supported?: boolean };
    };
  }[];
}

async function discoverAnthropic(models: DiscoveredModel[]): Promise<void> {
  const baseUrl = (process.env.ANTHROPIC_BASE_URL || "https://api.anthropic.com").replace(/\/+$/, "");
  const res = await fetch(`${baseUrl}/v1/models?limit=100`, {
    headers: {
      "x-api-key": process.env.ANTHROPIC_API_KEY ?? "",
      "anthropic-version": "2023-06-01",
    },
    signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`Anthropic models request failed (HTTP ${res.status}): ${await errorBody(res)}`);
  }
  const body = (await res.json()) as AnthropicModelsResponse;
  for (const model of body.data ?? []) {
    if (!model.id || models.length >= MAX_MODELS_PER_PROVIDER) break;
    models.push({
      id: model.id,
      provider: "anthropic",
      displayName: model.display_name || model.id,
      structured_outputs: model.capabilities?.structured_outputs?.supported ?? true,
      vision: model.capabilities?.image_input?.supported ?? true,
      audio: false,
      context_length: asNumber(model.max_input_tokens),
    });
  }
}

// ---- OpenAI (heuristic capability inference — /v1/models carries no flags) ----

/** Chat/reasoning/audio model families only — embeddings, image and TTS excluded. */
const OPENAI_MODEL_FILTER = /^(gpt-|o1|o3|o4|chatgpt-|whisper-)|-transcribe$/;

function isOpenAiAudio(id: string): boolean {
  return /whisper|transcribe|tts/.test(id);
}

function openAiStructuredOutputs(id: string): boolean {
  if (isOpenAiAudio(id)) return false;
  if (/^gpt-3\.5/.test(id)) return false;
  if (/^gpt-4(-\d{4})?$/.test(id)) return false; // original GPT-4: no json_schema
  return true; // gpt-4o+, gpt-4.1+, o-series, chatgpt-*
}

function openAiVision(id: string): boolean {
  return !isOpenAiAudio(id) && /^(gpt-4o|gpt-4\.1|gpt-4\.5|chatgpt-|o1|o3|o4)/.test(id);
}

function openAiContextLength(id: string): number | null {
  if (/^o[134]/.test(id)) return 200_000;
  if (/^(gpt-4o|gpt-4\.1|gpt-4\.5|gpt-4-turbo|chatgpt-)/.test(id)) return 128_000;
  if (/^gpt-3\.5/.test(id)) return 16_385;
  if (/^gpt-4(-\d{4})?$/.test(id)) return 8_192;
  return null;
}

interface OpenAiModelsResponse {
  data?: { id?: string }[];
}

async function discoverOpenAi(models: DiscoveredModel[]): Promise<void> {
  const baseUrl = (process.env.OPENAI_BASE_URL || "https://api.openai.com/v1").replace(/\/+$/, "");
  const res = await fetch(`${baseUrl}/models`, {
    headers: { authorization: `Bearer ${process.env.OPENAI_API_KEY ?? ""}` },
    signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`OpenAI models request failed (HTTP ${res.status}): ${await errorBody(res)}`);
  }
  const body = (await res.json()) as OpenAiModelsResponse;
  const ids = (body.data ?? [])
    .map((m) => m.id ?? "")
    .filter((id) => id && OPENAI_MODEL_FILTER.test(id))
    .sort((a, b) => a.localeCompare(b));
  for (const id of ids) {
    if (models.length >= MAX_MODELS_PER_PROVIDER) break;
    models.push({
      id,
      provider: "openai",
      displayName: id,
      structured_outputs: openAiStructuredOutputs(id),
      vision: openAiVision(id),
      audio: isOpenAiAudio(id),
      context_length: openAiContextLength(id),
    });
  }
}

// ---- Gemini ----

interface GeminiModelsResponse {
  models?: {
    name?: string;
    displayName?: string;
    inputTokenLimit?: number;
    supportedGenerationMethods?: string[];
  }[];
}

async function discoverGemini(models: DiscoveredModel[]): Promise<void> {
  const baseUrl = (
    process.env.GEMINI_BASE_URL || "https://generativelanguage.googleapis.com/v1beta"
  ).replace(/\/+$/, "");
  const url = `${baseUrl}/models?key=${encodeURIComponent(process.env.GEMINI_API_KEY ?? "")}&pageSize=100`;
  const res = await fetch(url, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
  });
  if (!res.ok) {
    // The body may echo the full request URL (key included) — callers run it
    // through sanitizeError before it ever reaches a response payload.
    throw new Error(`Gemini models request failed (HTTP ${res.status}): ${await errorBody(res)}`);
  }
  const body = (await res.json()) as GeminiModelsResponse;
  for (const model of body.models ?? []) {
    if (models.length >= MAX_MODELS_PER_PROVIDER) break;
    if (!(model.supportedGenerationMethods ?? []).includes("generateContent")) continue;
    const id = (model.name ?? "").replace(/^models\//, "");
    if (!id) continue;
    models.push({
      id,
      provider: "gemini",
      displayName: model.displayName || id,
      structured_outputs: true,
      vision: true,
      audio: true,
      context_length: asNumber(model.inputTokenLimit),
    });
  }
}

// ---- OpenRouter ----

interface OpenRouterModel {
  id?: string;
  name?: string;
  context_length?: number;
  supported_parameters?: string[];
  architecture?: { input_modalities?: string[] };
}

async function discoverOpenRouter(models: DiscoveredModel[]): Promise<void> {
  const baseUrl = (process.env.OPENROUTER_BASE_URL || "https://openrouter.ai/api/v1").replace(/\/+$/, "");
  const res = await fetch(`${baseUrl}/models`, {
    headers: { authorization: `Bearer ${process.env.OPENROUTER_API_KEY ?? ""}` },
    signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`OpenRouter models request failed (HTTP ${res.status}): ${await errorBody(res)}`);
  }
  const body = (await res.json()) as { data?: OpenRouterModel[] };
  const entries = (body.data ?? [])
    .filter((m) => typeof m.id === "string" && m.id)
    .sort((a, b) => (a.id ?? "").localeCompare(b.id ?? ""));
  for (const model of entries) {
    if (models.length >= MAX_MODELS_PER_PROVIDER) break;
    const params = asStringArray(model.supported_parameters);
    const modalities = asStringArray(model.architecture?.input_modalities);
    models.push({
      id: model.id as string,
      provider: "openrouter",
      displayName: model.name || (model.id as string),
      structured_outputs: params.includes("structured_outputs") || params.includes("response_format"),
      vision: modalities.includes("image"),
      audio: modalities.includes("audio"),
      context_length: asNumber(model.context_length),
    });
  }
}

// ---- Ollama ----

interface OllamaTagsResponse {
  models?: { name?: string }[];
}

interface OllamaShowResponse {
  capabilities?: string[];
  model_info?: Record<string, unknown>;
}

/** Name-based vision heuristic for models whose /api/show is unavailable. */
const OLLAMA_VISION_NAME_HINT = /vision|llava|moondream|minicpm-?v|-vl|granite.*vision|qwen.*vl/;

function ollamaContextLength(modelInfo: Record<string, unknown>): number | null {
  for (const [key, value] of Object.entries(modelInfo)) {
    if (key.endsWith(".context_length")) {
      const parsed = asNumber(value);
      if (parsed !== null) return parsed;
    }
  }
  return null;
}

/** One /api/show probe; falls back to name heuristics on any failure. */
async function ollamaShowModel(baseUrl: string, id: string): Promise<DiscoveredModel> {
  const fallback: DiscoveredModel = {
    id,
    provider: "ollama",
    displayName: id,
    structured_outputs: true,
    vision: OLLAMA_VISION_NAME_HINT.test(id),
    audio: false,
    context_length: null,
  };
  try {
    const res = await fetch(`${baseUrl}/api/show`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: id }),
      signal: AbortSignal.timeout(OLLAMA_SHOW_TIMEOUT_MS),
    });
    if (!res.ok) return fallback;
    const body = (await res.json()) as OllamaShowResponse;
    const capabilities = asStringArray(body.capabilities);
    return {
      id,
      provider: "ollama",
      displayName: id,
      structured_outputs: true,
      vision: capabilities.includes("vision") || OLLAMA_VISION_NAME_HINT.test(id),
      audio: false,
      context_length: isRecord(body.model_info) ? ollamaContextLength(body.model_info) : null,
    };
  } catch {
    return fallback;
  }
}

/** Map over items with bounded parallelism, preserving order. */
async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  task: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let index = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      const current = index;
      index += 1;
      results[current] = await task(items[current] as T);
    }
  });
  await Promise.all(workers);
  return results;
}

async function discoverOllama(models: DiscoveredModel[]): Promise<void> {
  const baseUrl = (process.env.OLLAMA_BASE_URL || "http://127.0.0.1:11434").replace(/\/+$/, "");
  const res = await fetch(`${baseUrl}/api/tags`, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`Ollama models request failed (HTTP ${res.status}): ${await errorBody(res)}`);
  }
  const body = (await res.json()) as OllamaTagsResponse;
  const names = (body.models ?? [])
    .map((m) => m.name ?? "")
    .filter((name) => name)
    .slice(0, OLLAMA_SHOW_LIMIT);
  const probed = await mapWithConcurrency(names, OLLAMA_SHOW_CONCURRENCY, (name) =>
    ollamaShowModel(baseUrl, name),
  );
  models.push(...probed);
}

// ---- Orchestration ----

async function discoverProviderModels(
  provider: RealLlmProvider,
  models: DiscoveredModel[],
): Promise<void> {
  switch (provider) {
    case "anthropic":
      return discoverAnthropic(models);
    case "openai":
      return discoverOpenAi(models);
    case "gemini":
      return discoverGemini(models);
    case "openrouter":
      return discoverOpenRouter(models);
    case "ollama":
      return discoverOllama(models);
  }
}

/**
 * Query all five real providers in parallel and return the full catalog.
 * Per-provider failures are captured (never thrown) with sanitized messages;
 * unconfigured providers are reported as `missing-key` without any network
 * call. The result is persisted into crm.db unless `TRIAGE_MOCK=true`.
 */
export async function refreshModels(): Promise<ModelDiscoveryResult> {
  const secrets = configuredSecrets();

  const results = await Promise.all(
    REAL_PROVIDERS.map(async (provider) => {
      if (!isProviderConfigured(provider)) {
        return {
          entry: { provider, status: "missing-key", modelCount: 0 } as ProviderStatusEntry,
          models: [] as DiscoveredModel[],
        };
      }
      const models: DiscoveredModel[] = [];
      try {
        await discoverProviderModels(provider, models);
        return {
          entry: { provider, status: "configured", modelCount: models.length } as ProviderStatusEntry,
          models,
        };
      } catch (error) {
        return {
          entry: {
            provider,
            status: "error",
            modelCount: 0,
            error: sanitizeError(error, secrets),
          } as ProviderStatusEntry,
          models: [] as DiscoveredModel[],
        };
      }
    }),
  );

  const result: ModelDiscoveryResult = {
    refreshedAt: new Date().toISOString(),
    providers: Object.fromEntries(results.map((r) => [r.entry.provider, r.entry])) as Record<
      RealLlmProvider,
      ProviderStatusEntry
    >,
    models: results.flatMap((r) => r.models),
  };

  if (process.env.TRIAGE_MOCK !== "true") {
    try {
      setSetting(DISCOVERED_MODELS_SETTING_KEY, JSON.stringify(result));
    } catch (error) {
      console.error(
        "[model-discovery] catalog persistence failed:",
        error instanceof Error ? error.message : error,
      );
    }
  }
  return result;
}

function isDiscoveredModel(value: unknown): value is DiscoveredModel {
  if (!isRecord(value)) return false;
  return (
    typeof value.id === "string" &&
    typeof value.provider === "string" &&
    (REAL_PROVIDERS as string[]).includes(value.provider)
  );
}

/**
 * Read the last persisted catalog. Returns null when absent, corrupt, or in
 * mock mode (mock never opens crm.db). Never throws.
 */
export function getCachedModelCatalog(): ModelDiscoveryResult | null {
  if (process.env.TRIAGE_MOCK === "true") return null;
  try {
    const raw = getSetting(DISCOVERED_MODELS_SETTING_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<ModelDiscoveryResult> | null;
    if (!parsed || !Array.isArray(parsed.models)) return null;
    return {
      refreshedAt: typeof parsed.refreshedAt === "string" ? parsed.refreshedAt : "",
      providers: (parsed.providers ?? {}) as Record<RealLlmProvider, ProviderStatusEntry>,
      models: parsed.models.filter(isDiscoveredModel),
    };
  } catch {
    return null;
  }
}

/**
 * Capability flags for one model slug, matched against the cached catalog
 * (exact, then Ollama-style `:latest` on either side). Null when the catalog
 * is absent or the slug is unknown — callers then use adapter defaults.
 */
export function getModelCapabilities(
  provider: RealLlmProvider,
  modelId: string,
): DiscoveredModel | null {
  if (process.env.TRIAGE_MOCK === "true") return null;
  const catalog = getCachedModelCatalog();
  if (!catalog) return null;
  const target = modelId.trim().toLowerCase();
  if (!target) return null;
  const forProvider = (m: DiscoveredModel): boolean => m.provider === provider;
  const idOf = (m: DiscoveredModel): string => m.id.trim().toLowerCase();
  return (
    catalog.models.find((m) => forProvider(m) && idOf(m) === target) ??
    catalog.models.find((m) => forProvider(m) && `${idOf(m)}:latest` === target) ??
    catalog.models.find((m) => forProvider(m) && idOf(m) === `${target}:latest`) ??
    null
  );
}
