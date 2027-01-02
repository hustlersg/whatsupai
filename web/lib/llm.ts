import { z } from "zod";
import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { getAllSettings } from "./crm-db";
import { sanitizeError } from "./secrets";

/**
 * Multi-provider LLM adapter (PLAN.md § Background Worker, Two-Stage LLM
 * Router & Model Discovery). One Zod schema in, provider-native structured
 * output out — every provider path ends in `schema.parse(...)` so callers
 * only ever see schema-valid values.
 *
 * Provider resolution precedence (per role):
 *   crm.db settings (`draft_provider`/`draft_model`, `memory_provider`/…)
 *   → env (`DRAFT_PROVIDER`/`DRAFT_MODEL`, `MEMORY_*`)
 *   → auto-detect first configured provider
 *   → "mock" (deterministic heuristics, zero spend).
 *
 * The `autocomplete` role (inline ghost text, PLAN.md § Opt-In Inline
 * Ghost-Text Autocomplete) resolves the same way but only accepts
 * `gemini`/`mock`; with no explicit provider it prefers `gemini` when
 * `GEMINI_API_KEY` is set, else `mock`.
 *
 * A provider explicitly selected in settings/env WITHOUT its credentials is
 * an error (`generateStructured` throws) — the worker then falls back to
 * heuristics and logs it, instead of silently pretending to call a provider.
 * Settings are re-read on every message, so switching providers/models from
 * the Settings UI takes effect immediately, no restart.
 */

export const LLM_PROVIDERS = ["anthropic", "openai", "gemini", "openrouter", "ollama", "mock"] as const;

export type LlmProvider = (typeof LLM_PROVIDERS)[number];
export type RealLlmProvider = Exclude<LlmProvider, "mock">;

export const DEFAULT_MODELS: Record<RealLlmProvider, string> = {
  anthropic: "claude-opus-5-5",
  openai: "gpt-4o-mini",
  gemini: "gemini-3.5-flash-lite",
  openrouter: "openai/gpt-4o-mini",
  ollama: "llama3.2",
};

/** The env var that carries each provider's credentials (for error hints). */
export const PROVIDER_ENV_KEYS: Record<RealLlmProvider, string> = {
  anthropic: "ANTHROPIC_API_KEY",
  openai: "OPENAI_API_KEY",
  gemini: "GEMINI_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
  ollama: "OLLAMA_BASE_URL",
};

export function isLlmProvider(value: string): value is LlmProvider {
  return (LLM_PROVIDERS as readonly string[]).includes(value);
}

export function isProviderConfigured(provider: LlmProvider): boolean {
  switch (provider) {
    case "anthropic":
      return Boolean(process.env.ANTHROPIC_API_KEY?.trim());
    case "openai":
      return Boolean(process.env.OPENAI_API_KEY?.trim());
    case "gemini":
      return Boolean(process.env.GEMINI_API_KEY?.trim());
    case "openrouter":
      return Boolean(process.env.OPENROUTER_API_KEY?.trim());
    case "ollama":
      return Boolean(process.env.OLLAMA_BASE_URL?.trim());
    case "mock":
      return true;
  }
}

/** Configured real providers in canonical order (auto-detect picks the first). */
export function listConfiguredProviders(): RealLlmProvider[] {
  const all: RealLlmProvider[] = ["anthropic", "openai", "gemini", "openrouter", "ollama"];
  return all.filter((p) => isProviderConfigured(p));
}

// ---- Provider target resolution ----

export type LlmRole = "draft" | "memory" | "autocomplete";

/** Providers a role may be explicitly pinned to ("auto-detect" = ""). */
const ROLE_ALLOWED_PROVIDERS: Record<LlmRole, readonly LlmProvider[] | null> = {
  draft: null,
  memory: null,
  // v1 autocomplete: fast plain-text completions on Gemini (Flash-Lite) or the
  // deterministic mock — structured/chat providers add latency without benefit.
  autocomplete: ["gemini", "mock"],
};

function readSettingsSafe(): Record<string, string> {
  try {
    return getAllSettings();
  } catch {
    // crm.db unavailable (e.g. read-only fs) — fall back to env-only routing.
    return {};
  }
}

/**
 * Resolve the provider + model for a role, reading crm.db settings fresh on
 * every call (settings UI changes apply to the very next message). Throws a
 * clear error only when a provider was EXPLICITLY selected (settings or env)
 * but its credentials are missing — never on auto-detection.
 */
export function resolveLlmTarget(role: LlmRole): { provider: LlmProvider; model: string } {
  if (process.env.TRIAGE_MOCK === "true") return { provider: "mock", model: "mock" };

  const upper = role.toUpperCase();
  const settings = readSettingsSafe();
  const settingProvider = (settings[`${role}_provider`] ?? "").trim();
  const settingModel = (settings[`${role}_model`] ?? "").trim();
  const envProvider = (process.env[`${upper}_PROVIDER`] ?? "").trim();
  const envModel = (process.env[`${upper}_MODEL`] ?? "").trim();

  const allowed = ROLE_ALLOWED_PROVIDERS[role];
  const explicitProvider = settingProvider || envProvider;
  let provider: LlmProvider;
  if (explicitProvider) {
    if (!isLlmProvider(explicitProvider)) {
      throw new Error(`Unknown LLM provider "${explicitProvider}" configured for role "${role}"`);
    }
    if (allowed && !(allowed as readonly string[]).includes(explicitProvider)) {
      throw new Error(
        `LLM provider "${explicitProvider}" is not supported for role "${role}" ` +
          `(allowed: ${allowed.join(", ")})`,
      );
    }
    if (explicitProvider !== "mock" && !isProviderConfigured(explicitProvider)) {
      throw new Error(
        `LLM provider "${explicitProvider}" selected for ${role} but its credentials are missing ` +
          `(set ${PROVIDER_ENV_KEYS[explicitProvider]})`,
      );
    }
    provider = explicitProvider;
  } else if (role === "autocomplete") {
    // Autocomplete auto-detect: prefer Gemini (Flash-Lite) when its key exists,
    // otherwise fall back to the deterministic mock. Never auto-picks
    // anthropic/openai — plain-text completions only make sense on Gemini v1.
    provider = isProviderConfigured("gemini") ? "gemini" : "mock";
  } else {
    provider = listConfiguredProviders()[0] ?? "mock";
  }

  if (provider === "mock") return { provider: "mock", model: "mock" };

  // Model precedence: settings → env → TRIAGE_MODEL (draft/anthropic legacy) → default.
  let model = settingModel || envModel;
  if (!model && role === "draft" && provider === "anthropic") {
    model = (process.env.TRIAGE_MODEL ?? "").trim();
  }
  if (!model) model = DEFAULT_MODELS[provider];

  return { provider, model };
}

// ---- Schema dialect transformers ----

type JsonSchemaNode = Record<string, unknown>;

const PRIMITIVE_TYPES = new Set(["string", "number", "integer", "boolean"]);

function cloneNode(node: unknown): unknown {
  return JSON.parse(JSON.stringify(node));
}

/** Remove top-level JSON-Schema meta keys a dialect doesn't accept. */
function stripKeys(node: JsonSchemaNode, keys: string[]): JsonSchemaNode {
  for (const key of keys) delete node[key];
  return node;
}

/**
 * Inline `$defs`/`$ref` so dialects without reference support (Gemini, Ollama)
 * never see them. `reused: "inline"` already avoids refs for reused schemas;
 * this is the defensive path for recursive zod schemas. Non-recursive schemas
 * terminate; a cycle returns the ref target once (guarded by `expanding`).
 */
function inlineRefs(node: unknown, defs: Record<string, unknown> | undefined, expanding: unknown[]): unknown {
  if (Array.isArray(node)) return node.map((n) => inlineRefs(n, defs, expanding));
  if (!node || typeof node !== "object") return node;
  const obj = node as JsonSchemaNode;
  if (typeof obj.$ref === "string" && defs) {
    const name = obj.$ref.split("/").pop() ?? "";
    const target = defs[name];
    if (target && typeof target === "object" && !expanding.includes(target)) {
      expanding.push(target);
      const resolved = inlineRefs(target, defs, expanding);
      expanding.pop();
      return resolved;
    }
  }
  const out: JsonSchemaNode = {};
  for (const [key, value] of Object.entries(obj)) {
    out[key] = inlineRefs(value, defs, expanding);
  }
  return out;
}

/** Shared zod → plain JSON-Schema conversion (draft 2020-12, no refs, no $schema). */
function toJSONSchemaPlain(zodSchema: z.ZodType<unknown>): JsonSchemaNode {
  const raw = cloneNode(z.toJSONSchema(zodSchema, { reused: "inline" })) as JsonSchemaNode;
  const defs = (raw.$defs ?? raw.definitions) as Record<string, unknown> | undefined;
  const inlined = inlineRefs(stripKeys(raw, ["$schema"]), defs, []) as JsonSchemaNode;
  return stripKeys(inlined, ["$defs", "definitions"]);
}

/**
 * OpenAI strict mode: every property MUST be in `required`, and optional
 * fields become nullable instead. Primitive-typed props turn into
 * `type: [t, "null"]`; enum/object/array props wrap in `anyOf: [T, null]`.
 */
export function toOpenAIStrictSchema(zodSchema: z.ZodType<unknown>): JsonSchemaNode {
  const strictify = (node: unknown): JsonSchemaNode => {
    if (Array.isArray(node)) {
      return node.map(strictify) as unknown as JsonSchemaNode;
    }
    if (!node || typeof node !== "object") return node as JsonSchemaNode;
    const obj = node as JsonSchemaNode;
    for (const key of ["anyOf", "oneOf", "allOf", "prefixItems"] as const) {
      if (Array.isArray(obj[key])) obj[key] = (obj[key] as unknown[]).map(strictify);
    }
    if (obj.type === "array" && obj.items) obj.items = strictify(obj.items);
    if (obj.type === "object" && obj.properties && typeof obj.properties === "object") {
      const originallyRequired = new Set(
        Array.isArray(obj.required) ? (obj.required as string[]) : [],
      );
      const properties: Record<string, JsonSchemaNode> = {};
      for (const [key, prop] of Object.entries(obj.properties as Record<string, unknown>)) {
        const strictProp = strictify(prop);
        properties[key] = originallyRequired.has(key) ? strictProp : nullableStrict(strictProp);
      }
      obj.properties = properties;
      obj.required = Object.keys(properties);
      obj.additionalProperties = false;
    }
    return obj;
  };
  return strictify(toJSONSchemaPlain(zodSchema));
}

function nullableStrict(prop: JsonSchemaNode): JsonSchemaNode {
  // Primitive leaf types use the type-array form; enums/objects/arrays/anyOf
  // need the anyOf wrapper (OpenAI strict mode rejects `[t,"null"]` there).
  if (
    typeof prop.type === "string" &&
    PRIMITIVE_TYPES.has(prop.type) &&
    !("enum" in prop) &&
    !("anyOf" in prop)
  ) {
    return { ...prop, type: [prop.type, "null"] };
  }
  return { anyOf: [prop, { type: "null" }] };
}

/**
 * OpenAI strict mode returns explicit `null` for omitted optional fields.
 * Zod `.optional()` accepts missing keys, NOT null — walk parsed JSON and
 * drop null-valued object properties (recursing through arrays) so the
 * schema parses. Null array items are kept (nullable element schemas accept
 * them; non-nullable ones failed strict-mode generation anyway).
 */
export function stripNullsForZod(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripNullsForZod);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (val === null) continue; // omit — lets .optional() fields parse
      out[key] = stripNullsForZod(val);
    }
    return out;
  }
  return value;
}

/**
 * Gemini `responseSchema` (OpenAPI 3.0 subset): no `$schema`, no
 * `additionalProperties`/`propertyNames`, no `$ref` (inlined above),
 * `const` → `enum`, and `type: [t, "null"]` / `anyOf: [T, null]` collapse to
 * `{ ...T, nullable: true }`. `required` keeps only originally-required keys
 * (zod already emits exactly those).
 */
export function toGeminiSchema(zodSchema: z.ZodType<unknown>): JsonSchemaNode {
  const walk = (node: unknown): JsonSchemaNode => {
    if (Array.isArray(node)) return node.map(walk) as unknown as JsonSchemaNode;
    if (!node || typeof node !== "object") return node as JsonSchemaNode;
    let obj = node as JsonSchemaNode;

    // Nullable unions first: anyOf [T, {type:"null"}] → {...T, nullable:true}
    const anyOfList: unknown = obj.anyOf;
    if (Array.isArray(anyOfList) && anyOfList.length === 2) {
      const [a, b] = anyOfList;
      const isNullBranch = (n: unknown): boolean =>
        Boolean(n) && typeof n === "object" &&
        (n as JsonSchemaNode).type === "null" &&
        Object.keys(n as JsonSchemaNode).length === 1;
      const valueBranch = isNullBranch(a) ? b : isNullBranch(b) ? a : null;
      if (valueBranch && typeof valueBranch === "object" && (isNullBranch(a) || isNullBranch(b))) {
        const merged: JsonSchemaNode = { ...(walk(valueBranch) as JsonSchemaNode), nullable: true };
        obj = merged;
      } else {
        obj.anyOf = anyOfList.map(walk);
      }
    } else if (Array.isArray(anyOfList)) {
      obj.anyOf = anyOfList.map(walk);
    }

    stripKeys(obj, ["$schema", "additionalProperties", "propertyNames"]);

    if (Array.isArray(obj.oneOf)) obj.oneOf = (obj.oneOf as unknown[]).map(walk);
    if (Array.isArray(obj.allOf)) obj.allOf = (obj.allOf as unknown[]).map(walk);
    if (obj.type === "array" && obj.items) obj.items = walk(obj.items);

    if (obj.type === "object" && obj.properties && typeof obj.properties === "object") {
      const properties: Record<string, JsonSchemaNode> = {};
      for (const [key, prop] of Object.entries(obj.properties as Record<string, unknown>)) {
        properties[key] = walk(prop);
      }
      obj.properties = properties;
      if (Array.isArray(obj.required)) {
        // required keys must all exist in properties (zod guarantees this).
        obj.required = (obj.required as string[]).filter((k) => k in properties);
      }
    }

    if (Array.isArray(obj.type)) {
      // type: [t, "null"] → type: t, nullable: true
      const types = obj.type as string[];
      const nullable = types.includes("null");
      const realType = types.find((t) => t !== "null");
      obj.type = realType ?? "null";
      if (nullable) obj.nullable = true;
    }

    // `const` is not in Gemini's subset → single-value enum.
    if ("const" in obj && !Array.isArray(obj.enum)) {
      obj.enum = [obj.const];
      delete obj.const;
    }
    return obj;
  };
  return walk(toJSONSchemaPlain(zodSchema));
}

/** Ollama structured-output `format`: plain JSON schema, no `$schema`, refs inlined. */
export function toOllamaSchema(zodSchema: z.ZodType<unknown>): JsonSchemaNode {
  return toJSONSchemaPlain(zodSchema);
}

// ---- Structured generation ----

export interface ImageAttachment {
  mimeType: string;
  base64: string;
}

export interface GenerateStructuredOptions<T> {
  provider: RealLlmProvider;
  model: string;
  schema: z.ZodType<T>;
  schemaName: string;
  systemPrompt: string;
  userPrompt: string;
  maxTokens?: number;
  /**
   * OpenRouter only: set false for models whose router doesn't support
   * OpenAI-style `response_format.json_schema` — falls back to
   * `json_object` + schema-in-prompt.
   */
  supportsStructuredOutputs?: boolean;
  /** Optional Base64 image attachments (caller gates on model vision support). */
  images?: ImageAttachment[];
}

const REQUEST_TIMEOUT_MS = 45_000;
const GEMINI_RETRY_DELAY_MS = 1_500;

/** Extract a JSON value from a possibly-fence-wrapped / prose-wrapped string. */
export function parseJsonLoose(text: string): unknown {
  let candidate = text.trim();
  const fence = candidate.match(/^```(?:json)?\s*\n?([\s\S]*?)\n?```$/);
  if (fence) candidate = fence[1].trim();
  try {
    return JSON.parse(candidate);
  } catch {
    // Model added prose around the JSON — slice the outermost object.
    const first = candidate.indexOf("{");
    const last = candidate.lastIndexOf("}");
    if (first >= 0 && last > first) {
      return JSON.parse(candidate.slice(first, last + 1));
    }
    throw new Error(`provider returned invalid JSON: ${text.slice(0, 200)}`);
  }
}

async function assertOk(res: Response, provider: string): Promise<void> {
  if (res.ok) return;
  const body = await res.text().catch(() => "");
  const safeBody = sanitizeError(body || "(no body)");
  throw new Error(`${provider} request failed (HTTP ${res.status}): ${safeBody}`);
}

function toKeyValueArray(value: unknown): { key: string; value: string }[] | unknown {
  if (Array.isArray(value)) {
    return value
      .filter((item) => item && typeof item === "object")
      .map((item) => {
        const rec = item as Record<string, unknown>;
        return {
          key: String(rec.key ?? rec.name ?? "").trim(),
          value: rec.value === undefined || rec.value === null ? "" : String(rec.value),
        };
      })
      .filter((item) => item.key.length > 0);
  }
  if (value && typeof value === "object") {
    return Object.entries(value as Record<string, unknown>)
      .filter(([k, v]) => k.trim().length > 0 && v !== null && v !== undefined && String(v).trim() !== "")
      .map(([key, val]) => ({ key: key.trim(), value: String(val) }));
  }
  return value;
}

/**
 * Normalize minor shape drift from non-strict models (e.g. Gemma returning
 * `facts: { k: v }` instead of `[{ key, value }]`) before strict Zod parsing.
 */
export function normalizeLooseStructuredOutput(value: unknown, schemaName: string): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const obj = { ...(value as Record<string, unknown>) };

  if (schemaName === "chat_memory_update") {
    if ("facts" in obj) obj.facts = toKeyValueArray(obj.facts);
    else obj.facts = [];
    if (obj.tone === undefined || obj.tone === null || String(obj.tone).trim() === "") {
      obj.tone = "-";
    }
    return obj;
  }

  if (schemaName === "triage_result") {
    if ("extracted_details" in obj) obj.extracted_details = toKeyValueArray(obj.extracted_details);
    else if ("extracted_entities" in obj) obj.extracted_details = toKeyValueArray(obj.extracted_entities);
    else obj.extracted_details = [];

    if (obj.urgency !== undefined) {
      const n = Math.round(Number(obj.urgency));
      if (Number.isFinite(n)) obj.urgency = Math.min(5, Math.max(1, n));
    }
    if (Array.isArray(obj.draft_replies)) {
      const normalizedReplies = obj.draft_replies
        .map((item, idx) => {
          if (typeof item === "string") {
            return { label: idx === 0 ? "Direct" : idx === 1 ? "Warm" : "Defer", text: item };
          }
          if (item && typeof item === "object") {
            const rec = item as Record<string, unknown>;
            return {
              label: String(rec.label ?? (idx === 0 ? "Direct" : idx === 1 ? "Warm" : "Defer")),
              text: String(rec.text ?? rec.reply ?? ""),
            };
          }
          return null;
        })
        .filter((x): x is { label: string; text: string } => x !== null)
        .slice(0, 3);
      if (normalizedReplies.length === 1) {
        normalizedReplies.push({
          label: "Alternative",
          text: normalizedReplies[0].text,
        });
      }
      obj.draft_replies = normalizedReplies;
    }
    if (
      (obj.draft_reply === undefined || obj.draft_reply === null) &&
      Array.isArray(obj.draft_replies) &&
      obj.draft_replies.length > 0
    ) {
      obj.draft_reply = String((obj.draft_replies[0] as { text?: unknown }).text ?? "");
    }
    return obj;
  }

  return obj;
}

function parseMessageJson(
  raw: unknown,
  schema: z.ZodType<unknown>,
  provider: string,
  schemaName: string,
): unknown {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new Error(`${provider} returned no message content`);
  }
  return schema.parse(normalizeLooseStructuredOutput(stripNullsForZod(parseJsonLoose(raw)), schemaName));
}

type AnthropicImageMediaType = "image/jpeg" | "image/png" | "image/gif" | "image/webp";

function toAnthropicMediaType(mime: string): AnthropicImageMediaType {
  const clean = mime.split(";", 1)[0].trim().toLowerCase();
  if (clean === "image/png" || clean === "image/gif" || clean === "image/webp") return clean;
  return "image/jpeg";
}

function openAiUserContent(userPrompt: string, images?: ImageAttachment[]): unknown {
  if (!images?.length) return userPrompt;
  return [
    { type: "text", text: userPrompt },
    ...images.map((img) => ({
      type: "image_url",
      image_url: { url: `data:${img.mimeType};base64,${img.base64}` },
    })),
  ];
}

async function callAnthropic<T>(opts: GenerateStructuredOptions<T>): Promise<T> {
  // The SDK client honors ANTHROPIC_API_KEY and ANTHROPIC_BASE_URL.
  const client = new Anthropic();
  const userContent = opts.images?.length
    ? [
        ...opts.images.map((img) => ({
          type: "image" as const,
          source: {
            type: "base64" as const,
            media_type: toAnthropicMediaType(img.mimeType),
            data: img.base64,
          },
        })),
        { type: "text" as const, text: opts.userPrompt },
      ]
    : opts.userPrompt;
  const response = await client.beta.messages.parse({
    model: opts.model,
    max_tokens: opts.maxTokens ?? 4096,
    system: opts.systemPrompt,
    messages: [{ role: "user", content: userContent }],
    output_format: betaZodOutputFormat(opts.schema),
  });
  if (response.stop_reason === "refusal") {
    throw new Error("Anthropic refused the triage request (stop_reason=refusal)");
  }
  if (!response.parsed_output) {
    throw new Error("Anthropic returned no parsed_output");
  }
  return opts.schema.parse(response.parsed_output);
}

interface ChatCompletionResponse {
  choices?: { message?: { content?: string | null } }[];
}

async function callOpenAI<T>(opts: GenerateStructuredOptions<T>): Promise<T> {
  const baseUrl = (process.env.OPENAI_BASE_URL || "https://api.openai.com/v1").replace(/\/+$/, "");
  const useStrict = opts.supportsStructuredOutputs !== false;
  const schemaHint = useStrict
    ? ""
    : `\n\nRespond with ONLY a JSON object (no markdown fences) matching this JSON schema:\n` +
      JSON.stringify(toOpenAIStrictSchema(opts.schema));
  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
    },
    body: JSON.stringify({
      model: opts.model,
      ...(opts.maxTokens ? { max_completion_tokens: opts.maxTokens } : {}),
      messages: [
        { role: "system", content: opts.systemPrompt + schemaHint },
        { role: "user", content: openAiUserContent(opts.userPrompt, opts.images) },
      ],
      response_format: useStrict
        ? {
            type: "json_schema",
            json_schema: {
              name: opts.schemaName,
              strict: true,
              schema: toOpenAIStrictSchema(opts.schema),
            },
          }
        : { type: "json_object" },
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  await assertOk(res, "OpenAI");
  const body = (await res.json()) as ChatCompletionResponse;
  return opts.schema.parse(
    parseMessageJson(body.choices?.[0]?.message?.content, opts.schema, "OpenAI", opts.schemaName),
  ) as T;
}

interface GeminiResponse {
  candidates?: { content?: { parts?: { text?: string }[] } }[];
}

async function callGemini<T>(opts: GenerateStructuredOptions<T>): Promise<T> {
  const baseUrl = (
    process.env.GEMINI_BASE_URL || "https://generativelanguage.googleapis.com/v1beta"
  ).replace(/\/+$/, "");
  const url =
    `${baseUrl}/models/${encodeURIComponent(opts.model)}:generateContent?key=${process.env.GEMINI_API_KEY}`;
  const useStructured = opts.supportsStructuredOutputs !== false;
  const isGemma4 = /^gemma-4/i.test(opts.model);
  const promptText = useStructured
    ? opts.userPrompt
    : `${opts.systemPrompt}\n\nRespond with ONLY a JSON object (no markdown fences) matching this JSON schema:\n` +
      `${JSON.stringify(toGeminiSchema(opts.schema))}\n\n${opts.userPrompt}`;
  const parts: Record<string, unknown>[] = [{ text: promptText }];
  for (const img of opts.images ?? []) {
    parts.push({ inlineData: { mimeType: img.mimeType, data: img.base64 } });
  }

  const buildPayload = (includeThinkingMinimal: boolean): Record<string, unknown> => {
    const payload: Record<string, unknown> = {
      contents: [{ role: "user", parts }],
    };
    const genConfig: Record<string, unknown> = {
      maxOutputTokens: opts.maxTokens ?? 2048,
    };
    if (useStructured) {
      payload.systemInstruction = { parts: [{ text: opts.systemPrompt }] };
      genConfig.responseMimeType = "application/json";
      genConfig.responseSchema = toGeminiSchema(opts.schema);
    }
    // Gemma 4 defaults to high thinking on the Gemini API, which can exceed
    // interactive timeouts on JSON extraction; "MINIMAL" (the official
    // ThinkingConfig enum value) disables thinking.
    if (includeThinkingMinimal && isGemma4) {
      genConfig.thinkingConfig = { thinkingLevel: "MINIMAL" };
    }
    payload.generationConfig = genConfig;
    return payload;
  };

  const sendOnce = async (includeThinkingMinimal: boolean): Promise<Response> =>
    fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(buildPayload(includeThinkingMinimal)),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

  let res = await sendOnce(true);
  if (res.status === 400 && isGemma4) {
    const bodyText = await res.clone().text().catch(() => "");
    if (/thinking/i.test(bodyText)) {
      res = await sendOnce(false);
    }
  }
  if (res.status === 503 || res.status === 429) {
    await new Promise((r) => setTimeout(r, GEMINI_RETRY_DELAY_MS));
    res = await sendOnce(true);
  }
  await assertOk(res, "Gemini");
  const body = (await res.json()) as GeminiResponse;
  const respParts = body.candidates?.[0]?.content?.parts ?? [];
  const text = respParts.map((p) => p.text ?? "").join("");
  if (!text.trim()) throw new Error("Gemini returned no candidate text");
  return opts.schema.parse(
    normalizeLooseStructuredOutput(stripNullsForZod(parseJsonLoose(text)), opts.schemaName),
  ) as T;
}

async function callOpenRouter<T>(opts: GenerateStructuredOptions<T>): Promise<T> {
  const baseUrl = (process.env.OPENROUTER_BASE_URL || "https://openrouter.ai/api/v1").replace(/\/+$/, "");
  const userContent = openAiUserContent(opts.userPrompt, opts.images);
  const structured = async (): Promise<T> => {
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${process.env.OPENROUTER_API_KEY}`,
      },
      body: JSON.stringify({
        model: opts.model,
        ...(opts.maxTokens ? { max_tokens: opts.maxTokens } : {}),
        messages: [
          { role: "system", content: opts.systemPrompt },
          { role: "user", content: userContent },
        ],
        response_format: {
          type: "json_schema",
          json_schema: {
            name: opts.schemaName,
            strict: true,
            schema: toOpenAIStrictSchema(opts.schema),
          },
        },
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    await assertOk(res, "OpenRouter");
    const body = (await res.json()) as ChatCompletionResponse;
    return opts.schema.parse(
      parseMessageJson(body.choices?.[0]?.message?.content, opts.schema, "OpenRouter", opts.schemaName),
    ) as T;
  };

  // Capability-gated: structured outputs first, json_object + schema-in-prompt
  // fallback when the caller disabled it or the router rejects response_format.
  if (opts.supportsStructuredOutputs !== false) {
    try {
      return await structured();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const rejectedResponseFormat =
        message.includes("HTTP 400") ||
        /response_format|json_schema|not supported/i.test(message);
      if (!rejectedResponseFormat) throw error;
      console.error(
        "[llm] OpenRouter rejected json_schema response_format; retrying with json_object:",
        message.slice(0, 300),
      );
    }
  }

  const schemaHint =
    `\n\nRespond with ONLY a JSON object (no markdown fences) matching this JSON schema:\n` +
    JSON.stringify(toOpenAIStrictSchema(opts.schema));
  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${process.env.OPENROUTER_API_KEY}`,
    },
    body: JSON.stringify({
      model: opts.model,
      ...(opts.maxTokens ? { max_tokens: opts.maxTokens } : {}),
      messages: [
        { role: "system", content: opts.systemPrompt + schemaHint },
        { role: "user", content: userContent },
      ],
      response_format: { type: "json_object" },
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  await assertOk(res, "OpenRouter");
  const body = (await res.json()) as ChatCompletionResponse;
  return opts.schema.parse(
    parseMessageJson(body.choices?.[0]?.message?.content, opts.schema, "OpenRouter", opts.schemaName),
  ) as T;
}

interface OllamaResponse {
  message?: { content?: string | null };
}

async function callOllama<T>(opts: GenerateStructuredOptions<T>): Promise<T> {
  const baseUrl = (process.env.OLLAMA_BASE_URL || "http://127.0.0.1:11434").replace(/\/+$/, "");
  const userMessage: Record<string, unknown> = { role: "user", content: opts.userPrompt };
  if (opts.images?.length) {
    userMessage.images = opts.images.map((img) => img.base64);
  }
  const res = await fetch(`${baseUrl}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: opts.model,
      stream: false,
      format: toOllamaSchema(opts.schema),
      ...(opts.maxTokens ? { options: { num_predict: opts.maxTokens } } : {}),
      messages: [
        { role: "system", content: opts.systemPrompt },
        userMessage,
      ],
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  await assertOk(res, "Ollama");
  const body = (await res.json()) as OllamaResponse;
  return opts.schema.parse(
    parseMessageJson(body.message?.content, opts.schema, "Ollama", opts.schemaName),
  ) as T;
}

/**
 * Run ONE structured generation on the given provider. Validates the result
 * with `schema.parse` before returning, so callers only ever see schema-valid
 * values; throws descriptive errors on non-2xx / invalid output.
 */
export async function generateStructured<T>(opts: GenerateStructuredOptions<T>): Promise<T> {
  if (!isProviderConfigured(opts.provider)) {
    throw new Error(
      `LLM provider "${opts.provider}" is not configured (missing ${PROVIDER_ENV_KEYS[opts.provider]})`,
    );
  }
  try {
    switch (opts.provider) {
      case "anthropic":
        return await callAnthropic(opts);
      case "openai":
        return await callOpenAI(opts);
      case "gemini":
        return await callGemini(opts);
      case "openrouter":
        return await callOpenRouter(opts);
      case "ollama":
        return await callOllama(opts);
    }
  } catch (error) {
    throw new Error(sanitizeError(error));
  }
  throw new Error(`Unsupported LLM provider: ${opts.provider as string}`);
}

// ---- Inline ghost-text autocomplete (PLAN.md § Opt-In Inline Ghost-Text Autocomplete) ----

/**
 * Dedicated plain-text completion path for inline ghost text. Unlike
 * `generateStructured` this is latency-first: tiny `maxOutputTokens`, a 4s
 * timeout, ZERO retries (a stale 429/503 surfaces instantly instead of
 * blocking the typing pause), and the Gemini API key travels in the
 * `x-goog-api-key` header so it can never leak through a `?key=` URL.
 */

const AUTOCOMPLETE_TIMEOUT_MS = 4_000;
const AUTOCOMPLETE_MAX_TOKENS = 48;
/** Coincidental prefix/suggestion overlaps shorter than this are kept. */
const MIN_OVERLAP_CHARS = 4;

export interface AutocompleteSuffixOptions {
  prefix: string;
  field: "draft" | "followup" | "composer";
  threadContext: string;
  memorySummary?: string;
  quotedText?: string;
  customInstructions?: string;
  includeEmojis?: boolean;
  /** Caller (browser) abort — combined with the internal 4s timeout. */
  signal?: AbortSignal;
}

export interface AutocompleteSuffixResult {
  suggestion: string;
  provider: string;
  model: string;
}

function buildAutocompletePrompt(opts: AutocompleteSuffixOptions): {
  systemText: string;
  userText: string;
} {
  const systemText =
    "You are an inline autocomplete engine for a WhatsApp reply dashboard. " +
    "Predict ONLY the short continuation that completes the operator's in-progress message. " +
    "Reply with the continuation text alone: no quotes, no markdown, no explanations, no labels. " +
    "Never repeat any part of the draft prefix and never start an unrelated new message. " +
    "At most 1-2 short sentences. Match the language, tone, and formality of the prefix and chat.";
  const fieldGuidance =
    opts.field === "draft"
      ? 'Field: "draft" — a reply being written to the customer right now. Continue toward a helpful answer or a clear next step.'
      : opts.field === "followup"
        ? 'Field: "followup" — a polite follow-up for a message that went unanswered. Continue toward a gentle reminder or an easy next step.'
        : 'Field: "composer" — a manual WhatsApp message being typed to this chat right now. Continue toward a natural reply or clear next step.';

  const sections: string[] = [fieldGuidance];
  if (opts.threadContext.trim()) sections.push(`RECENT CHAT:\n${opts.threadContext.trim()}`);
  if (opts.memorySummary?.trim()) {
    sections.push(`CHAT MEMORY (background context):\n${opts.memorySummary.trim()}`);
  }
  if (opts.quotedText?.trim()) {
    sections.push(`QUOTED TEXT THE REPLY ANSWERS:\n${opts.quotedText.trim()}`);
  }
  if (opts.customInstructions?.trim()) {
    sections.push(`CUSTOM INSTRUCTIONS (follow closely):\n${opts.customInstructions.trim()}`);
  }
  sections.push(`EMOJIS: ${opts.includeEmojis ? "at most one, only if natural" : "none"}`);
  sections.push(
    "DRAFT IN PROGRESS — continue EXACTLY from its final character (do not repeat any of it):\n" +
      `<<<DRAFT\n${opts.prefix}\nDRAFT>>>`,
  );
  return { systemText, userText: sections.join("\n\n") };
}

/** Pairs of quote marks models wrap suggestions in (straight + curly). */
const QUOTE_PAIRS: Record<string, string> = {
  '"': '"',
  "'": "'",
  "“": "”", // “ ”
  "‘": "’", // ‘ ’
};

/** Drop markdown fences and wrapping quote pairs models sometimes add. */
function unwrapSuggestion(text: string): string {
  let s = text.trim();
  const fence = s.match(/^```[a-z]*\n?([\s\S]*?)\n?```$/i);
  if (fence) s = fence[1].trim();
  if (s.length >= 2 && QUOTE_PAIRS[s[0]] === s[s.length - 1]) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

/**
 * Remove an echoed leading overlap with the prefix tail (models sometimes
 * repeat the last few words). Only overlaps of >= 4 chars are stripped so
 * coincidental short matches never mangle genuine continuations.
 */
function stripLeadingOverlap(suggestion: string, prefix: string): string {
  const max = Math.min(prefix.length, suggestion.length);
  for (let len = max; len >= MIN_OVERLAP_CHARS; len--) {
    if (prefix.endsWith(suggestion.slice(0, len))) return suggestion.slice(len);
  }
  return suggestion;
}

/**
 * Shape the continuation the way ghost text will join it onto the prefix:
 * trailing whitespace and leading newlines never render meaningfully, and a
 * leading word/emoji character needs exactly ONE separating space — but only
 * when the prefix doesn't already end with whitespace (never double-separate).
 * Punctuation joins directly (no space before a comma or period).
 */
function joinPrefixAware(suggestion: string, prefix: string): string {
  if (!suggestion) return "";
  let s = suggestion.replace(/\s+$/, "").replace(/^[\r\n]+/, "");
  if (/\s$/.test(prefix)) return s.replace(/^[ \t]+/, "");
  return /^[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(s) ? ` ${s}` : s;
}

/** Deterministic zero-spend continuation used in mock mode and tests. */
function mockAutocompleteSuffix(opts: AutocompleteSuffixOptions): string {
  const trimmedPrefix = opts.prefix.replace(/[ \t]+$/, "");
  if (!trimmedPrefix.trim()) return "";
  const lastLine = trimmedPrefix.split("\n").pop() ?? "";
  const endsSentence = /[.!?,…:]$/.test(lastLine.trim());
  const mentionsPrice = /price|quote|cost|\$|\bzar\b|\baud\b/i.test(
    `${lastLine} ${opts.quotedText ?? ""} ${opts.threadContext}`,
  );
  const mentionsWait = /waiting|follow|chase|nudge|unanswered|remind/i.test(
    `${lastLine} ${opts.threadContext}`,
  );

  let suffix: string;
  if (opts.field === "followup") {
    suffix = endsSentence
      ? "I wanted to gently check in — is there anything still holding this up?"
      : " just checking in to see if you had a chance to look at it yet.";
  } else if (mentionsPrice) {
    suffix = endsSentence
      ? "The quote stays valid for a week — happy to lock it in whenever you're ready."
      : " and I can hold that price for you until the end of the week.";
  } else if (mentionsWait) {
    suffix = endsSentence
      ? "Thanks for your patience — I'll confirm the details shortly."
      : " and I'll confirm the details with you shortly.";
  } else {
    suffix = endsSentence
      ? "Let me know if that works and I'll get it sorted right away."
      : " so just say the word and I'll get it sorted.";
  }
  if (opts.includeEmojis && endsSentence && !/\p{Extended_Pictographic}/u.test(suffix)) {
    suffix = `${suffix} \u{1F44D}`;
  }
  return suffix;
}

async function callGeminiAutocomplete(
  opts: AutocompleteSuffixOptions,
  model: string,
): Promise<string> {
  const baseUrl = (
    process.env.GEMINI_BASE_URL || "https://generativelanguage.googleapis.com/v1beta"
  ).replace(/\/+$/, "");
  const url = `${baseUrl}/models/${encodeURIComponent(model)}:generateContent`;
  // Gemini 3+ / Gemma 4 default to slow high-effort thinking; "MINIMAL" keeps
  // flash-lite snappy. Legacy gemini-2.* / alias slugs reject the field.
  const useThinking = /^(?:gemini-(?:[3-9]|\d{2,})|gemma-4)/i.test(model);
  const { systemText, userText } = buildAutocompletePrompt(opts);

  const buildPayload = (thinking: boolean): Record<string, unknown> => ({
    contents: [{ role: "user", parts: [{ text: userText }] }],
    systemInstruction: { parts: [{ text: systemText }] },
    generationConfig: {
      maxOutputTokens: AUTOCOMPLETE_MAX_TOKENS,
      ...(thinking ? { thinkingConfig: { thinkingLevel: "MINIMAL" } } : {}),
    },
  });

  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      // Header instead of ?key= — the key can never surface in an echoed URL.
      "x-goog-api-key": process.env.GEMINI_API_KEY ?? "",
    },
    body: JSON.stringify(buildPayload(useThinking)),
    signal: AbortSignal.any([
      AbortSignal.timeout(AUTOCOMPLETE_TIMEOUT_MS),
      ...(opts.signal ? [opts.signal] : []),
    ]),
  });
  // Zero retries by design — autocomplete is interactive; 400/429/503 must
  // fail fast within the single 4s deadline.
  await assertOk(res, "Gemini");
  const body = (await res.json()) as GeminiResponse;
  const parts = body.candidates?.[0]?.content?.parts ?? [];
  const raw = parts.map((p) => p.text ?? "").join("");
  if (!raw.trim()) throw new Error("Gemini returned no candidate text");
  return joinPrefixAware(stripLeadingOverlap(unwrapSuggestion(raw), opts.prefix), opts.prefix);
}

/**
 * Generate the inline ghost-text continuation for a draft/follow-up field.
 * Resolves the `autocomplete` role target itself (`gemini` auto-detected from
 * `GEMINI_API_KEY`, or `mock`); throws sanitized errors on upstream failure.
 */
export async function generateAutocompleteSuffix(
  opts: AutocompleteSuffixOptions,
): Promise<AutocompleteSuffixResult> {
  const target = resolveLlmTarget("autocomplete");
  if (target.provider === "mock") {
    return {
      suggestion: joinPrefixAware(mockAutocompleteSuffix(opts), opts.prefix),
      provider: "mock",
      model: "mock",
    };
  }
  try {
    const suggestion = await callGeminiAutocomplete(opts, target.model);
    return { suggestion, provider: "gemini", model: target.model };
  } catch (error) {
    throw new Error(sanitizeError(error));
  }
}
