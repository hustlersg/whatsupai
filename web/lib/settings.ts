import { getAllSettings, setSettings } from "./crm-db";
import { resolveLlmTarget } from "./llm";
import { backendBaseUrl, isBackendConfigured } from "./wa-daemon";

/**
 * Instance settings (PLAN.md § Storage Architecture — `crm.db` settings
 * table). Backing store:
 *
 * - live mode: the `settings` key/value table in crm.db (the LLM router reads
 *   `draft_provider`/`draft_model`/`memory_*` from the very same keys via
 *   `getAllSettings`, so a save applies to the next message with no restart);
 * - `TRIAGE_MOCK=true`: an in-memory `globalThis` store — mock mode never
 *   creates or touches crm.db on disk.
 *
 * All values are stored as strings and coerced at the read boundary; booleans
 * default true (`"false"` is the only false spelling) so a missing key never
 * silently disables images/voice. The exceptions are `autocomplete_enabled`
 * and `shadow_decision_enabled` — explicit opt-ins that default FALSE
 * (`"true"` is the only true spelling): inline ghost text must never start
 * sending typed drafts to a provider, and the Gemini Decisions API must never
 * see customer chats, without the operator asking for it.
 */

export interface InstanceSettings {
  memory_provider: string; // "" = auto-detect, or LlmProvider
  memory_model: string; // "" = provider default
  memory_max_tokens: number; // integer 256..65536, default 2048
  draft_provider: string;
  draft_model: string;
  draft_max_tokens: number; // integer 256..65536, default 2048
  asr_provider: string;
  asr_model: string;
  autocomplete_enabled: boolean; // default FALSE (explicit opt-in — sends typed text upstream)
  autocomplete_provider: string; // "" = auto-detect (gemini when configured, else mock)
  autocomplete_model: string; // "" = provider default (gemini-3.5-flash-lite)
  shadow_decision_enabled: boolean; // default FALSE (explicit opt-in — sends inbound chats to the Gemini Decisions API)
  instance_context: string; // optional per-number instructions/context (blank = generic)
  triage_debounce_seconds: number; // integer 0..300, default 0 (instant)
  ai_history_limit: number; // integer 5..200, default 30 (messages read per AI run)
  draft_emojis_enabled: boolean; // default true (ON for Warm draft option)
  retention_days: number; // integer >= 0, default 7 (0 = off/manual)
  images_enabled: boolean; // default true
  voice_enabled: boolean; // default true
  video_ignored: true; // fixed true per PLAN.md — video bytes are never read
}

export const DEFAULT_OUTPUT_TOKENS = 2048;
export const MIN_OUTPUT_TOKENS = 256;
export const MAX_OUTPUT_TOKENS = 65536;
export const MAX_DEBOUNCE_SECONDS = 300;
export const DEFAULT_AI_HISTORY_LIMIT = 30;
export const MIN_AI_HISTORY_LIMIT = 5;
export const MAX_AI_HISTORY_LIMIT = 200;

export const DEFAULT_INSTANCE_SETTINGS: InstanceSettings = {
  memory_provider: "",
  memory_model: "",
  memory_max_tokens: DEFAULT_OUTPUT_TOKENS,
  draft_provider: "",
  draft_model: "",
  draft_max_tokens: DEFAULT_OUTPUT_TOKENS,
  asr_provider: "",
  asr_model: "",
  autocomplete_enabled: false,
  autocomplete_provider: "",
  autocomplete_model: "",
  shadow_decision_enabled: false,
  instance_context: "",
  triage_debounce_seconds: 0,
  ai_history_limit: DEFAULT_AI_HISTORY_LIMIT,
  draft_emojis_enabled: true,
  retention_days: 7,
  images_enabled: true,
  voice_enabled: true,
  video_ignored: true,
};

const SETTINGS_KEYS = [
  "memory_provider",
  "memory_model",
  "memory_max_tokens",
  "draft_provider",
  "draft_model",
  "draft_max_tokens",
  "asr_provider",
  "asr_model",
  "autocomplete_enabled",
  "autocomplete_provider",
  "autocomplete_model",
  "shadow_decision_enabled",
  "instance_context",
  "triage_debounce_seconds",
  "ai_history_limit",
  "draft_emojis_enabled",
  "retention_days",
  "images_enabled",
  "voice_enabled",
  "video_ignored",
] as const;

/** Retention is clamped to 0..3650 days so a bad write can't disable pruning forever. */
const MAX_RETENTION_DAYS = 3650;

// ---- Mock-mode in-memory store (never touches disk) ----

const MOCK_SETTINGS_STORE_KEY = Symbol.for("whatsupai.instanceSettingsStore");

function mockSettingsStore(): Record<string, string> {
  const globalRef = globalThis as unknown as Record<symbol, Record<string, string> | undefined>;
  let store = globalRef[MOCK_SETTINGS_STORE_KEY];
  if (!store) {
    store = {};
    globalRef[MOCK_SETTINGS_STORE_KEY] = store;
  }
  return store;
}

function isMockMode(): boolean {
  return process.env.TRIAGE_MOCK === "true";
}

function rawSettings(): Record<string, string> {
  if (isMockMode()) return { ...mockSettingsStore() };
  try {
    return getAllSettings();
  } catch {
    // crm.db unavailable (read-only fs) — env-only behavior.
    return {};
  }
}

// ---- Coercion ----

function parseRetention(value: string | undefined): number {
  if (value === undefined || value.trim() === "") {
    return DEFAULT_INSTANCE_SETTINGS.retention_days;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed >= 0 && parsed <= MAX_RETENTION_DAYS
    ? parsed
    : DEFAULT_INSTANCE_SETTINGS.retention_days;
}

function parseMaxTokens(value: string | undefined): number {
  if (value === undefined || value.trim() === "") {
    return DEFAULT_OUTPUT_TOKENS;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed >= MIN_OUTPUT_TOKENS && parsed <= MAX_OUTPUT_TOKENS
    ? parsed
    : DEFAULT_OUTPUT_TOKENS;
}

function parseDebounceSeconds(value: string | undefined): number {
  if (value === undefined || value.trim() === "") {
    return DEFAULT_INSTANCE_SETTINGS.triage_debounce_seconds;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed >= 0 && parsed <= MAX_DEBOUNCE_SECONDS
    ? parsed
    : DEFAULT_INSTANCE_SETTINGS.triage_debounce_seconds;
}

function parseAiHistoryLimit(value: string | undefined): number {
  if (value === undefined || value.trim() === "") {
    return DEFAULT_AI_HISTORY_LIMIT;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed >= MIN_AI_HISTORY_LIMIT && parsed <= MAX_AI_HISTORY_LIMIT
    ? parsed
    : DEFAULT_AI_HISTORY_LIMIT;
}

function coerceSettings(raw: Record<string, string>): InstanceSettings {
  return {
    memory_provider: raw.memory_provider ?? DEFAULT_INSTANCE_SETTINGS.memory_provider,
    memory_model: raw.memory_model ?? DEFAULT_INSTANCE_SETTINGS.memory_model,
    memory_max_tokens: parseMaxTokens(raw.memory_max_tokens),
    draft_provider: raw.draft_provider ?? DEFAULT_INSTANCE_SETTINGS.draft_provider,
    draft_model: raw.draft_model ?? DEFAULT_INSTANCE_SETTINGS.draft_model,
    draft_max_tokens: parseMaxTokens(raw.draft_max_tokens),
    asr_provider: raw.asr_provider ?? DEFAULT_INSTANCE_SETTINGS.asr_provider,
    asr_model: raw.asr_model ?? DEFAULT_INSTANCE_SETTINGS.asr_model,
    // Explicit opt-in: "true" is the ONLY true spelling — anything missing or
    // unexpected keeps inline autocomplete OFF (it sends typed text upstream).
    autocomplete_enabled: raw.autocomplete_enabled === "true",
    autocomplete_provider: raw.autocomplete_provider ?? DEFAULT_INSTANCE_SETTINGS.autocomplete_provider,
    autocomplete_model: raw.autocomplete_model ?? DEFAULT_INSTANCE_SETTINGS.autocomplete_model,
    // Same explicit-opt-in contract: shadow mode sends inbound chats to the
    // Gemini Decisions API, so it stays OFF unless the operator asked for it.
    shadow_decision_enabled: raw.shadow_decision_enabled === "true",
    instance_context: raw.instance_context ?? DEFAULT_INSTANCE_SETTINGS.instance_context,
    triage_debounce_seconds: parseDebounceSeconds(raw.triage_debounce_seconds),
    ai_history_limit: parseAiHistoryLimit(raw.ai_history_limit),
    draft_emojis_enabled: raw.draft_emojis_enabled !== "false",
    retention_days: parseRetention(raw.retention_days),
    images_enabled: raw.images_enabled !== "false",
    voice_enabled: raw.voice_enabled !== "false",
    video_ignored: true,
  };
}

/** Read the full effective settings (defaults merged with persisted values). */
export function readInstanceSettings(): InstanceSettings {
  return coerceSettings(rawSettings());
}

/** Read the configured output token cap for Stage 1 ("memory") or Stage 2 ("draft"). */
export function readRoleMaxTokens(role: "memory" | "draft"): number {
  try {
    const settings = readInstanceSettings();
    return role === "memory" ? settings.memory_max_tokens : settings.draft_max_tokens;
  } catch {
    return DEFAULT_OUTPUT_TOKENS;
  }
}

/** Read the per-chat inbound triage debounce delay in seconds (0 = instant). */
export function readTriageDebounceSeconds(): number {
  try {
    return readInstanceSettings().triage_debounce_seconds;
  } catch {
    return 0;
  }
}

/** Read how many recent messages Stage 1 & Stage 2 fetch per chat (5..200, default 30). */
export function readAiHistoryLimit(): number {
  try {
    return readInstanceSettings().ai_history_limit;
  } catch {
    return DEFAULT_AI_HISTORY_LIMIT;
  }
}

/** Read whether Stage 2 draft replies should include emojis (default true for Warm). */
export function readDraftEmojisEnabled(): boolean {
  try {
    return readInstanceSettings().draft_emojis_enabled;
  } catch {
    return true;
  }
}

/**
 * Merge a validated patch into the persisted settings and return the full
 * effective result. `video_ignored` is always forced true — video bytes are
 * skipped per PLAN.md and the field is not operator-writable.
 */
export function writeInstanceSettings(patch: Partial<InstanceSettings>): InstanceSettings {
  const next: InstanceSettings = {
    ...readInstanceSettings(),
    ...patch,
    video_ignored: true,
  };
  const values: Record<string, string> = {};
  for (const key of SETTINGS_KEYS) {
    const value = next[key];
    values[key] = typeof value === "number" || typeof value === "boolean" ? String(value) : value;
  }
  if (isMockMode()) {
    Object.assign(mockSettingsStore(), values);
  } else {
    setSettings(values);
  }
  return next;
}

// ---- Resolved-target preview (never throws on GET /api/settings) ----

export interface ResolvedTargetPreview {
  provider: string;
  model: string;
  /** Present when resolution failed (e.g. provider selected but key missing). */
  error?: string;
}

/**
 * Resolve the effective LLM target for a role exactly as the triage worker
 * would — but instead of throwing when the selected provider lacks
 * credentials, return what was requested plus the reason, so the Settings
 * UI can show the misconfiguration instead of a 500.
 */
export function resolveTargetPreview(
  role: "memory" | "draft" | "autocomplete",
): ResolvedTargetPreview {
  try {
    const target = resolveLlmTarget(role);
    return { provider: target.provider, model: target.model };
  } catch (error) {
    const upper = role.toUpperCase();
    const raw = rawSettings();
    return {
      provider:
        (raw[`${role}_provider`] || process.env[`${upper}_PROVIDER`] || "").trim() || "auto-detect",
      model:
        (raw[`${role}_model`] || process.env[`${upper}_MODEL`] || "").trim() || "(provider default)",
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

// ---- Daemon retention pruning ----

export interface PruneOutcome {
  ok: boolean;
  deleted?: number;
  mediaDeleted?: number;
  retentionDays?: number | null;
  error?: string;
}

/**
 * Forward a retention prune to the WhatsApp daemon's
 * `/api/maintenance/prune`. `0` forwards as `"off"` (manual mode). Mock mode
 * short-circuits with a fake success (no daemon, no network); a missing or
 * unreachable daemon returns `ok: false` with a sanitized error for the
 * caller to surface as `pruneError`.
 */
export async function pruneDaemonRaw(
  retentionDays?: number,
  opts?: { persist?: boolean },
): Promise<PruneOutcome> {
  if (isMockMode()) {
    const days = retentionDays ?? readInstanceSettings().retention_days;
    return { ok: true, deleted: 0, mediaDeleted: 0, retentionDays: days === 0 ? null : days };
  }
  if (!isBackendConfigured()) {
    return { ok: false, error: "WhatsApp daemon is not configured (set WA_BACKEND_URL)" };
  }
  const days = retentionDays ?? readInstanceSettings().retention_days;
  try {
    const res = await fetch(`${backendBaseUrl()}/api/maintenance/prune`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        retentionDays: days === 0 ? "off" : days,
        persist: Boolean(opts?.persist),
      }),
      cache: "no-store",
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      const body = (await res.text().catch(() => "")).slice(0, 300);
      return { ok: false, error: `daemon prune failed (HTTP ${res.status}): ${body}` };
    }
    const data = (await res.json()) as {
      ok?: boolean;
      deleted?: number;
      mediaDeleted?: number;
      retentionDays?: number | null;
    };
    return {
      ok: true,
      deleted: typeof data.deleted === "number" ? data.deleted : 0,
      mediaDeleted: typeof data.mediaDeleted === "number" ? data.mediaDeleted : 0,
      retentionDays: data.retentionDays ?? null,
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
