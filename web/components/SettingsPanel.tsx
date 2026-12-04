"use client";

import { useCallback, useEffect, useState } from "react";

/**
 * Settings panel (PLAN.md § Background Worker — Model Discovery, § Storage
 * Architecture). Types are declared locally on purpose: the server settings
 * modules import crm.db (better-sqlite3), which must never enter the client
 * bundle. The wire contract is exactly what /api/settings and
 * /api/models/refresh return — credential-free by construction.
 */

interface DiscoveredModel {
  id: string;
  provider: string;
  displayName: string;
  structured_outputs: boolean;
  vision: boolean;
  audio: boolean;
  context_length: number | null;
}

interface ProviderStatusEntry {
  provider: string;
  status: "configured" | "missing-key" | "error";
  modelCount: number;
  error?: string;
}

interface ModelCatalog {
  refreshedAt: string;
  providers: Record<string, ProviderStatusEntry>;
  models: DiscoveredModel[];
}

interface ResolvedTarget {
  provider: string;
  model: string;
  error?: string;
}

interface InstanceSettingsShape {
  memory_provider: string;
  memory_model: string;
  memory_max_tokens: number;
  draft_provider: string;
  draft_model: string;
  draft_max_tokens: number;
  asr_provider: string;
  asr_model: string;
  autocomplete_enabled: boolean;
  autocomplete_provider: string;
  autocomplete_model: string;
  shadow_decision_enabled: boolean;
  instance_context: string;
  triage_debounce_seconds: number;
  ai_history_limit: number;
  draft_emojis_enabled: boolean;
  retention_days: number;
  images_enabled: boolean;
  voice_enabled: boolean;
  video_ignored: boolean;
}

const TOKEN_PRESETS = [2048, 4096, 8192] as const;
const DEBOUNCE_PRESETS = [0, 10, 20, 30, 60] as const;
const HISTORY_PRESETS = [10, 20, 30, 50, 100] as const;
const MIN_OUTPUT_TOKENS = 256;
const MAX_OUTPUT_TOKENS = 65536;
const MAX_DEBOUNCE_SECONDS = 300;
const MIN_AI_HISTORY_LIMIT = 5;
const MAX_AI_HISTORY_LIMIT = 200;

function clampOutputTokens(value: number): number {
  if (!Number.isFinite(value)) return 2048;
  return Math.min(MAX_OUTPUT_TOKENS, Math.max(MIN_OUTPUT_TOKENS, Math.round(value)));
}

function clampDebounceSeconds(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(MAX_DEBOUNCE_SECONDS, Math.max(0, Math.round(value)));
}

function clampHistoryLimit(value: number): number {
  if (!Number.isFinite(value)) return 30;
  return Math.min(MAX_AI_HISTORY_LIMIT, Math.max(MIN_AI_HISTORY_LIMIT, Math.round(value)));
}

interface SettingsResponse {
  settings: InstanceSettingsShape;
  resolved: {
    memory: ResolvedTarget;
    draft: ResolvedTarget;
    autocomplete: ResolvedTarget;
    asr?: ResolvedTarget;
  };
  providers: Record<string, { configured: boolean; defaultModel: string }>;
  catalog: ModelCatalog | null;
  mode: { mock: boolean; daemonConfigured: boolean };
}

const ASR_PROVIDER_OPTIONS: { value: string; label: string }[] = [
  { value: "", label: "Auto-detect (OpenAI → Gemini → Local)" },
  { value: "openai", label: "OpenAI Whisper" },
  { value: "gemini", label: "Gemini Audio" },
  { value: "local", label: "Local faster-whisper (Linux)" },
  { value: "mock", label: "Disabled / Mock" },
];

const AUTOCOMPLETE_PROVIDER_OPTIONS: { value: string; label: string }[] = [
  { value: "", label: "Auto-detect (Gemini if configured)" },
  { value: "gemini", label: "Gemini" },
  { value: "mock", label: "Mock" },
];

interface Banner {
  kind: "ok" | "err";
  text: string;
}

const PROVIDER_OPTIONS: { value: string; label: string }[] = [
  { value: "", label: "Auto-detect" },
  { value: "anthropic", label: "Anthropic" },
  { value: "openai", label: "OpenAI" },
  { value: "gemini", label: "Gemini" },
  { value: "openrouter", label: "OpenRouter" },
  { value: "ollama", label: "Ollama" },
  { value: "mock", label: "Mock (heuristic)" },
];

const STATUS_PILL: Record<ProviderStatusEntry["status"], string> = {
  configured: "bg-emerald-50 text-emerald-700 border-emerald-200",
  "missing-key": "bg-slate-100 text-slate-500 border-slate-200",
  error: "bg-rose-50 text-rose-700 border-rose-200",
};

const STATUS_LABEL: Record<ProviderStatusEntry["status"], string> = {
  configured: "Configured",
  "missing-key": "Missing Key",
  error: "Error",
};

function formatContextLength(length: number | null): string {
  if (!length) return "ctx ?";
  return length >= 1000 ? `ctx ${(length / 1000).toFixed(0)}k` : `ctx ${length}`;
}

function formatRefreshedAt(iso: string): string {
  if (!iso) return "";
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return iso;
  }
}

interface RoleSectionProps {
  title: string;
  subtitle: string;
  provider: string;
  model: string;
  maxTokens: number;
  maxTokensHint: string;
  resolvedProvider: string;
  resolved: ResolvedTarget;
  catalog: ModelCatalog | null;
  onProviderChange: (value: string) => void;
  onModelChange: (value: string) => void;
  onMaxTokensChange: (value: number) => void;
}

function RoleSection({
  title,
  subtitle,
  provider,
  model,
  maxTokens,
  maxTokensHint,
  resolvedProvider,
  resolved,
  catalog,
  onProviderChange,
  onModelChange,
  onMaxTokensChange,
}: RoleSectionProps) {
  const effectiveProvider = provider || resolvedProvider || "";
  const discovered = catalog
    ? catalog.models.filter((m) => m.provider === effectiveProvider)
    : [];
  const selected = discovered.find((m) => m.id === model) ?? null;
  const modelInList = !model || discovered.some((m) => m.id === model);

  return (
    <div className="border border-slate-200 rounded-xl p-4 bg-slate-50/50">
      <div className="flex items-baseline justify-between gap-2 mb-3">
        <div>
          <h3 className="font-bold text-sm text-slate-900">{title}</h3>
          <p className="text-[11px] text-slate-500">{subtitle}</p>
        </div>
        <div className="text-right">
          <p className="text-[10px] uppercase tracking-wide text-slate-400 font-semibold">Resolved now</p>
          <p className="text-xs font-mono text-slate-700">
            {resolved.error ? (
              <span className="text-rose-600 font-semibold">{resolved.provider} — error</span>
            ) : (
              `${resolved.provider} / ${resolved.model}`
            )}
          </p>
        </div>
      </div>
      {resolved.error && (
        <p className="text-[11px] text-rose-600 bg-rose-50 border border-rose-200 rounded-lg px-2 py-1.5 mb-3">
          {resolved.error}
        </p>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <label className="block">
          <span className="text-[11px] font-semibold text-slate-600 uppercase tracking-wide">Provider</span>
          <select
            value={provider}
            onChange={(e) => onProviderChange(e.target.value)}
            className="mt-1 w-full bg-white border border-slate-300 rounded-lg px-2.5 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-emerald-500"
          >
            {PROVIDER_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </label>

        <label className="block">
          <span className="text-[11px] font-semibold text-slate-600 uppercase tracking-wide">
            Discovered model{effectiveProvider ? ` (${effectiveProvider})` : ""}
          </span>
          <select
            value={modelInList ? model : ""}
            onChange={(e) => onModelChange(e.target.value)}
            disabled={discovered.length === 0}
            className="mt-1 w-full bg-white border border-slate-300 rounded-lg px-2.5 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-emerald-500 disabled:bg-slate-100 disabled:text-slate-400"
          >
            {!modelInList && <option value="">{model} (manual — pick or keep)</option>}
            <option value="">{model ? `${model} (keep current)` : "Provider default"}</option>
            {discovered.map((m) => (
              <option key={m.id} value={m.id}>
                {m.id === m.displayName ? m.id : `${m.displayName} — ${m.id}`}
              </option>
            ))}
          </select>
        </label>
      </div>

      <label className="block mt-3">
        <span className="text-[11px] font-semibold text-slate-600 uppercase tracking-wide">
          Manual model slug (works without discovery)
        </span>
        <input
          type="text"
          value={model}
          onChange={(e) => onModelChange(e.target.value)}
          placeholder="e.g. anthropic/claude-sonnet-4.5 or llama3.2:latest"
          className="mt-1 w-full bg-white border border-slate-300 rounded-lg px-2.5 py-2 text-sm font-mono text-slate-800 focus:outline-none focus:ring-2 focus:ring-emerald-500"
        />
      </label>

      <div className="mt-2 min-h-[22px] flex flex-wrap items-center gap-1.5">
        {selected ? (
          <>
            {selected.structured_outputs && (
              <span className="text-[10px] font-semibold bg-indigo-50 text-indigo-700 border border-indigo-200 px-1.5 py-0.5 rounded-full">
                JSON
              </span>
            )}
            {selected.vision && (
              <span className="text-[10px] font-semibold bg-teal-50 text-teal-700 border border-teal-200 px-1.5 py-0.5 rounded-full">
                Vision
              </span>
            )}
            {selected.audio && (
              <span className="text-[10px] font-semibold bg-amber-50 text-amber-700 border border-amber-200 px-1.5 py-0.5 rounded-full">
                Audio
              </span>
            )}
            <span className="text-[10px] font-medium bg-slate-100 text-slate-600 border border-slate-200 px-1.5 py-0.5 rounded-full">
              {formatContextLength(selected.context_length)}
            </span>
          </>
        ) : (
          <span className="text-[11px] text-slate-400 italic">
            {model
              ? "Custom slug — using default capabilities"
              : "Using provider default model"}
          </span>
        )}
      </div>
      {/^gemma-/i.test(model.trim()) && (
        <p className="mt-1.5 text-[11px] text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-1.5">
          Gemma models don&apos;t enforce strict JSON and can be slow or rate-limited on
          Google&apos;s free tier. For fast, reliable triage, use{" "}
          <code className="font-mono">gemini-3.5-flash-lite</code> or{" "}
          <code className="font-mono">gemini-3.8-flash</code>.
        </p>
      )}

      <div className="mt-3 pt-3 border-t border-slate-200/80 flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <span className="text-[11px] font-semibold text-slate-600 uppercase tracking-wide block">
            Max output tokens
          </span>
          <p className="text-[11px] text-slate-500">{maxTokensHint}</p>
        </div>
        <div className="flex items-center gap-1.5 flex-shrink-0">
          {TOKEN_PRESETS.map((preset) => (
            <button
              key={preset}
              type="button"
              onClick={() => onMaxTokensChange(preset)}
              className={`px-2.5 py-1 rounded-lg text-xs font-mono font-semibold border transition ${
                maxTokens === preset
                  ? "bg-emerald-600 border-emerald-600 text-white shadow-sm"
                  : "bg-white border-slate-300 text-slate-700 hover:border-emerald-400"
              }`}
            >
              {preset}
            </button>
          ))}
          <input
            type="number"
            min={MIN_OUTPUT_TOKENS}
            max={MAX_OUTPUT_TOKENS}
            step={256}
            aria-label={`${title} max output tokens`}
            value={maxTokens}
            onChange={(e) => {
              const parsed = Number.parseInt(e.target.value, 10);
              if (Number.isInteger(parsed)) onMaxTokensChange(parsed);
            }}
            onBlur={() => onMaxTokensChange(clampOutputTokens(maxTokens))}
            className="w-24 bg-white border border-slate-300 rounded-lg px-2 py-1 text-xs font-mono text-slate-800 focus:outline-none focus:ring-2 focus:ring-emerald-500"
          />
        </div>
      </div>
    </div>
  );
}

export default function SettingsPanel({ fontSize = 13 }: { fontSize?: number }) {
  const [data, setData] = useState<SettingsResponse | null>(null);
  const [form, setForm] = useState<InstanceSettingsShape | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [banner, setBanner] = useState<Banner | null>(null);
  const [saving, setSaving] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [pruning, setPruning] = useState(false);

  const load = useCallback(async (): Promise<SettingsResponse | null> => {
    try {
      const res = await fetch("/api/settings", { cache: "no-store" });
      if (!res.ok) throw new Error(`Settings load failed (${res.status})`);
      const body = (await res.json()) as SettingsResponse;
      setData(body);
      setForm(body.settings);
      setLoadError(null);
      return body;
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : "Failed to load settings");
      return null;
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const refreshModels = useCallback(async () => {
    setRefreshing(true);
    setBanner(null);
    try {
      const res = await fetch("/api/models/refresh", { method: "POST" });
      if (!res.ok) throw new Error(`Model refresh failed (${res.status})`);
      const catalog = (await res.json()) as ModelCatalog;
      const configured = Object.values(catalog.providers).filter((p) => p.status === "configured").length;
      setData((prev) => (prev ? { ...prev, catalog } : prev));
      setBanner({
        kind: "ok",
        text: `Model discovery complete — ${configured}/5 providers responded, ${catalog.models.length} models listed.`,
      });
      await load();
    } catch (e) {
      setBanner({ kind: "err", text: e instanceof Error ? e.message : "Model refresh failed" });
    } finally {
      setRefreshing(false);
    }
  }, [load]);

  const save = useCallback(async () => {
    if (!form) return;
    setSaving(true);
    setBanner(null);
    try {
      const res = await fetch("/api/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          memory_provider: form.memory_provider,
          memory_model: form.memory_model,
          memory_max_tokens: clampOutputTokens(form.memory_max_tokens),
          draft_provider: form.draft_provider,
          draft_model: form.draft_model,
          draft_max_tokens: clampOutputTokens(form.draft_max_tokens),
          asr_provider: form.asr_provider,
          asr_model: form.asr_model,
          autocomplete_enabled: form.autocomplete_enabled ?? false,
          autocomplete_provider: form.autocomplete_provider ?? "",
          autocomplete_model: form.autocomplete_model ?? "",
          shadow_decision_enabled: form.shadow_decision_enabled ?? false,
          instance_context: form.instance_context,
          triage_debounce_seconds: clampDebounceSeconds(form.triage_debounce_seconds ?? 0),
          ai_history_limit: clampHistoryLimit(form.ai_history_limit ?? 30),
          retention_days: form.retention_days,
          images_enabled: form.images_enabled,
          voice_enabled: form.voice_enabled,
          video_ignored: true,
        }),
      });
      const body = (await res.json()) as {
        ok?: boolean;
        message?: string;
        settings?: InstanceSettingsShape;
        prune?: { ok: boolean; deleted?: number };
        pruneError?: string;
      };
      if (!res.ok || !body.ok) {
        throw new Error(body.message || `Settings save failed (${res.status})`);
      }
      let text = "Settings saved — resolved targets updated immediately.";
      if (body.pruneError) text += ` Note: retention prune could not run (${body.pruneError})`;
      else if (body.prune?.ok && typeof body.prune.deleted === "number") {
        text += ` Retention prune ran (${body.prune.deleted} raw rows removed).`;
      }
      setBanner({ kind: "ok", text });
      await load();
    } catch (e) {
      setBanner({ kind: "err", text: e instanceof Error ? e.message : "Settings save failed" });
    } finally {
      setSaving(false);
    }
  }, [form, load]);

  const pruneNow = useCallback(async () => {
    if (!form) return;
    setPruning(true);
    setBanner(null);
    try {
      const res = await fetch("/api/maintenance/prune", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ retentionDays: form.retention_days }),
      });
      const body = (await res.json()) as { ok?: boolean; deleted?: number; retentionDays?: number | null; error?: string };
      if (!res.ok || !body.ok) throw new Error(body.error || `Prune failed (${res.status})`);
      setBanner({
        kind: "ok",
        text:
          body.retentionDays === null
            ? "Prune ran in manual/off mode (0 raw rows removed)."
            : `Prune ran — ${body.deleted ?? 0} raw rows removed (${body.retentionDays}d retention).`,
      });
    } catch (e) {
      setBanner({ kind: "err", text: e instanceof Error ? e.message : "Prune failed" });
    } finally {
      setPruning(false);
    }
  }, [form]);

  if (loadError) {
    return (
      <main className="flex-1 overflow-y-auto p-6">
        <div className="max-w-2xl mx-auto bg-white border border-rose-200 rounded-2xl p-6 shadow-sm">
          <h2 className="font-bold text-slate-900 mb-2">Settings unavailable</h2>
          <p className="text-sm text-slate-600">{loadError}</p>
        </div>
      </main>
    );
  }

  if (!data || !form) {
    return (
      <main className="flex-1 flex items-center justify-center text-sm text-slate-500">
        Loading settings…
      </main>
    );
  }

  const catalog = data.catalog;
  const catalogEntries = catalog
    ? (Object.values(catalog.providers) as ProviderStatusEntry[]).sort((a, b) =>
        a.provider.localeCompare(b.provider),
      )
    : [];
  const realProviderKeys = Object.entries(data.providers)
    .filter(([name]) => name !== "mock")
    .sort(([a], [b]) => a.localeCompare(b));
  const anyRealKeyConfigured = realProviderKeys.some(([, info]) => info.configured);
  const autocompleteEffectiveProvider =
    form.autocomplete_provider || data.resolved.autocomplete?.provider || "";
  const autocompleteDiscovered = catalog
    ? catalog.models.filter((m) => m.provider === autocompleteEffectiveProvider)
    : [];
  const autocompleteModelInList =
    !(form.autocomplete_model ?? "") ||
    autocompleteDiscovered.some((m) => m.id === form.autocomplete_model);

  return (
    <main className="flex-1 overflow-y-auto p-4 sm:p-6">
      <div
        className="max-w-4xl mx-auto space-y-4"
        style={fontSize !== 13 ? { zoom: fontSize / 13 } : undefined}
      >
        {banner && (
          <div
            className={`rounded-xl border px-4 py-3 text-sm ${
              banner.kind === "ok"
                ? "bg-emerald-50 border-emerald-200 text-emerald-800"
                : "bg-rose-50 border-rose-200 text-rose-700"
            }`}
          >
            {banner.text}
          </div>
        )}
        {data.mode.mock && (
          <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-800">
            Mock Mode is active (<code className="font-mono">TRIAGE_MOCK=true</code>) — AI uses{" "}
            <code className="font-mono">mock / mock</code> and settings stay in memory only.
            Uncheck <strong>Mock Mode</strong> in the Launcher and restart Preview to use real AI
            models.
          </div>
        )}
        {!data.mode.mock && !anyRealKeyConfigured && (
          <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-800">
            No API keys loaded — AI falls back to <code className="font-mono">[MOCK]</code>{" "}
            replies. Add a key via <strong>Edit shared.env</strong> in the Launcher, then click{" "}
            <strong>Refresh Models</strong>.
          </div>
        )}

        {/* GROUP 1: MODELS & PROVIDERS */}
        <section className="bg-white border border-slate-200 rounded-2xl p-5 shadow-sm space-y-5">
          <div className="border-b border-slate-100 pb-3">
            <h2 className="font-bold text-base text-slate-900">1. Models &amp; Providers</h2>
            <p className="text-xs text-slate-500">
              API key status, model discovery, and Stage 1 / Stage 2 / Voice ASR models.
            </p>
          </div>

          {/* Provider status & model discovery */}
          <div>
            <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
              <div>
                <h3 className="font-bold text-sm text-slate-900">Provider status &amp; model discovery</h3>
                <p className="text-xs text-slate-500">
                  Checked on the server — API keys never leave your machine.
                  {catalog && ` Last refreshed: ${formatRefreshedAt(catalog.refreshedAt)}`}
                </p>
              </div>
              <button
                onClick={refreshModels}
                disabled={refreshing}
                className="bg-emerald-600 hover:bg-emerald-700 disabled:bg-emerald-300 text-white text-xs font-bold px-4 py-2 rounded-xl shadow-sm transition"
              >
                {refreshing ? "Refreshing…" : "Refresh Models"}
              </button>
            </div>

            <div className="flex flex-wrap gap-2">
              {catalogEntries.length === 0 &&
                realProviderKeys.map(([provider, info]) => (
                  <div
                    key={provider}
                    className={`border rounded-full px-3 py-1.5 text-xs font-semibold flex items-center gap-2 ${
                      info.configured ? STATUS_PILL.configured : STATUS_PILL["missing-key"]
                    }`}
                  >
                    <span className="capitalize">{provider}</span>
                    <span className="font-medium opacity-80">
                      {info.configured ? "Key loaded" : "Missing Key"}
                    </span>
                  </div>
                ))}
              {catalogEntries.map((entry) => (
                <div
                  key={entry.provider}
                  title={entry.error ?? `${entry.modelCount} models discovered`}
                  className={`border rounded-full px-3 py-1.5 text-xs font-semibold flex items-center gap-2 ${STATUS_PILL[entry.status]}`}
                >
                  <span className="capitalize">{entry.provider}</span>
                  <span className="font-medium opacity-80">
                    {STATUS_LABEL[entry.status]}
                    {entry.status === "configured" ? ` · ${entry.modelCount}` : ""}
                  </span>
                  {entry.error && <span className="opacity-75 truncate max-w-[220px]">{entry.error}</span>}
                </div>
              ))}
            </div>
            {catalogEntries.length === 0 ? (
              <p className="text-xs text-slate-500 italic mt-2.5">
                Click <strong>Refresh Models</strong> to load available models and capabilities.
              </p>
            ) : (
              <p className="text-[11px] text-slate-400 mt-2.5">
                Shows chat and multimodal models from each provider&apos;s catalog (non-chat
                endpoints like <code className="font-mono">gemini-decision-1</code> are excluded).
              </p>
            )}
          </div>

          {/* Stage 1, Stage 2, Voice Note ASR */}
          <div className="space-y-3 pt-2 border-t border-slate-100">
            <RoleSection
              title="Stage 1 — Memory model"
              subtitle="Maintains each chat's rolling summary, key facts, and tone (MEMORY_PROVIDER / MEMORY_MODEL)."
              provider={form.memory_provider}
              model={form.memory_model}
              maxTokens={form.memory_max_tokens ?? 2048}
              maxTokensHint="2048 fits fast models; use 4096–8192 for thinking models."
              resolvedProvider={data.resolved.memory.provider === "mock" ? "mock" : data.resolved.memory.provider}
              resolved={data.resolved.memory}
              catalog={catalog}
              onProviderChange={(value) => setForm({ ...form, memory_provider: value })}
              onModelChange={(value) => setForm({ ...form, memory_model: value })}
              onMaxTokensChange={(value) => setForm({ ...form, memory_max_tokens: value })}
            />
            <RoleSection
              title="Stage 2 — Draft model"
              subtitle="Scores urgency, picks the action, and writes 2–3 reply drafts (DRAFT_PROVIDER / DRAFT_MODEL)."
              provider={form.draft_provider}
              model={form.draft_model}
              maxTokens={form.draft_max_tokens ?? 2048}
              maxTokensHint="Caps thinking + JSON output. Use 2048 for Flash-Lite, or 4096–8192 for thinking models (e.g. gemini-3.8-flash)."
              resolvedProvider={data.resolved.draft.provider === "mock" ? "mock" : data.resolved.draft.provider}
              resolved={data.resolved.draft}
              catalog={catalog}
              onProviderChange={(value) => setForm({ ...form, draft_provider: value })}
              onModelChange={(value) => setForm({ ...form, draft_model: value })}
              onMaxTokensChange={(value) => setForm({ ...form, draft_max_tokens: value })}
            />
            <div className="border border-slate-200 rounded-xl p-4 bg-slate-50/50">
              <div className="flex items-baseline justify-between gap-2 mb-3">
                <div>
                  <h3 className="font-bold text-sm text-slate-900">Voice Note ASR</h3>
                  <p className="text-[11px] text-slate-500">
                    Transcribes voice notes into text before AI triage (ASR_PROVIDER / ASR_MODEL).
                  </p>
                </div>
                {data.resolved.asr && (
                  <div className="text-right">
                    <p className="text-[10px] uppercase tracking-wide text-slate-400 font-semibold">Resolved now</p>
                    <p className="text-xs font-mono text-slate-700">
                      {data.resolved.asr.error ? (
                        <span className="text-rose-600 font-semibold">{data.resolved.asr.provider} — error</span>
                      ) : (
                        `${data.resolved.asr.provider} / ${data.resolved.asr.model}`
                      )}
                    </p>
                  </div>
                )}
              </div>
              {data.resolved.asr?.error && (
                <p className="text-[11px] text-rose-600 bg-rose-50 border border-rose-200 rounded-lg px-2 py-1.5 mb-3">
                  {data.resolved.asr.error}
                </p>
              )}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <label className="block">
                  <span className="text-[11px] font-semibold text-slate-600 uppercase tracking-wide">ASR Provider</span>
                  <select
                    value={form.asr_provider}
                    onChange={(e) => setForm({ ...form, asr_provider: e.target.value })}
                    className="mt-1 w-full bg-white border border-slate-300 rounded-lg px-2.5 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-emerald-500"
                  >
                    {ASR_PROVIDER_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="block">
                  <span className="text-[11px] font-semibold text-slate-600 uppercase tracking-wide">ASR Model</span>
                  <input
                    type="text"
                    value={form.asr_model}
                    onChange={(e) => setForm({ ...form, asr_model: e.target.value })}
                    placeholder="whisper-1 / gemini-3.5-flash-lite / base"
                    className="mt-1 w-full bg-white border border-slate-300 rounded-lg px-2.5 py-2 text-sm font-mono text-slate-800 focus:outline-none focus:ring-2 focus:ring-emerald-500"
                  />
                </label>
              </div>
            </div>

            {/* Inline ghost-text autocomplete (explicit opt-in, default OFF) */}
            <div className="border border-slate-200 rounded-xl p-4 bg-slate-50/50">
              <div className="flex items-baseline justify-between gap-2 mb-3">
                <div>
                  <h3 className="font-bold text-sm text-slate-900">Inline Autocomplete (Draft &amp; Follow-up)</h3>
                  <p className="text-[11px] text-slate-500">
                    Ghost-text continuation while typing in the Reply Overlay (AUTOCOMPLETE_PROVIDER / AUTOCOMPLETE_MODEL).
                  </p>
                </div>
                <div className="text-right">
                  <p className="text-[10px] uppercase tracking-wide text-slate-400 font-semibold">Resolved now</p>
                  <p className="text-xs font-mono text-slate-700">
                    {data.resolved.autocomplete.error ? (
                      <span className="text-rose-600 font-semibold">{data.resolved.autocomplete.provider} — error</span>
                    ) : (
                      `${data.resolved.autocomplete.provider} / ${data.resolved.autocomplete.model}`
                    )}
                  </p>
                </div>
              </div>
              {data.resolved.autocomplete.error && (
                <p className="text-[11px] text-rose-600 bg-rose-50 border border-rose-200 rounded-lg px-2 py-1.5 mb-3">
                  {data.resolved.autocomplete.error}
                </p>
              )}

              <label className="flex items-start gap-2 mb-2.5 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={form.autocomplete_enabled ?? false}
                  onChange={(e) => setForm({ ...form, autocomplete_enabled: e.target.checked })}
                  className="mt-0.5 w-4 h-4 accent-emerald-600"
                />
                <span className="text-sm font-semibold text-slate-700">
                  Enable inline ghost-text autocomplete (<code className="font-mono">Tab</code> to accept)
                </span>
              </label>
              <p className="text-[11px] text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-1.5 mb-3">
                Sends the typed draft prefix, recent chat context, and custom instructions on typing pauses.
                Google&apos;s free Gemini tier may use submitted prompts for product improvement and human
                review — use a paid Gemini project for sensitive customer chats.
              </p>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <label className="block">
                  <span className="text-[11px] font-semibold text-slate-600 uppercase tracking-wide">Provider</span>
                  <select
                    value={form.autocomplete_provider ?? ""}
                    onChange={(e) => setForm({ ...form, autocomplete_provider: e.target.value })}
                    className="mt-1 w-full bg-white border border-slate-300 rounded-lg px-2.5 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-emerald-500"
                  >
                    {AUTOCOMPLETE_PROVIDER_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="block">
                  <span className="text-[11px] font-semibold text-slate-600 uppercase tracking-wide">
                    Discovered model
                    {autocompleteEffectiveProvider ? ` (${autocompleteEffectiveProvider})` : ""}
                  </span>
                  <select
                    value={autocompleteModelInList ? (form.autocomplete_model ?? "") : ""}
                    onChange={(e) => setForm({ ...form, autocomplete_model: e.target.value })}
                    disabled={autocompleteDiscovered.length === 0}
                    className="mt-1 w-full bg-white border border-slate-300 rounded-lg px-2.5 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-emerald-500 disabled:bg-slate-100 disabled:text-slate-400"
                  >
                    {!autocompleteModelInList && (
                      <option value="">{form.autocomplete_model} (manual — pick or keep)</option>
                    )}
                    <option value="">
                      {form.autocomplete_model ? `${form.autocomplete_model} (keep current)` : "Provider default"}
                    </option>
                    {autocompleteDiscovered.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.id === m.displayName ? m.id : `${m.displayName} — ${m.id}`}
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              <label className="block mt-3">
                <span className="text-[11px] font-semibold text-slate-600 uppercase tracking-wide">
                  Manual model slug (works without discovery)
                </span>
                <input
                  type="text"
                  value={form.autocomplete_model ?? ""}
                  onChange={(e) => setForm({ ...form, autocomplete_model: e.target.value })}
                  placeholder="e.g. gemini-3.5-flash-lite"
                  className="mt-1 w-full bg-white border border-slate-300 rounded-lg px-2.5 py-2 text-sm font-mono text-slate-800 focus:outline-none focus:ring-2 focus:ring-emerald-500"
                />
              </label>
              <p className="mt-2 text-[11px] text-slate-400">
                Leave the slug blank for the provider default (
                <code className="font-mono">gemini-3.5-flash-lite</code>). With no Gemini key configured,
                autocomplete falls back to deterministic mock suggestions.
              </p>
            </div>
          </div>
        </section>

        {/* GROUP 2: AI BEHAVIOR & CONTEXT */}
        <section className="bg-white border border-slate-200 rounded-2xl p-5 shadow-sm space-y-5">
          <div className="border-b border-slate-100 pb-3">
            <h2 className="font-bold text-base text-slate-900">2. AI Behavior &amp; Context</h2>
            <p className="text-xs text-slate-500">
              Default instructions, per-chat cooldown, and how many recent messages the AI reads.
            </p>
          </div>

          {/* Instance context & instructions */}
          <div>
            <h3 className="font-bold text-sm text-slate-900 mb-1">Instance context &amp; instructions</h3>
            <p className="text-xs text-slate-500 mb-2.5">
              Default instructions applied to all conversations on this WhatsApp number (leave blank
              for generic replies). You can add per-chat custom instructions inside any chat&apos;s
              Reply Overlay.
            </p>
            <textarea
              rows={3}
              value={form.instance_context}
              onChange={(e) => setForm({ ...form, instance_context: e.target.value })}
              placeholder="Optional: your role, reply tone, or key facts to extract across all chats (e.g. 'Sales desk — extract item, price, and timeline; keep replies concise')."
              className="w-full bg-white border border-slate-300 rounded-xl p-3 text-xs text-slate-800 focus:outline-none focus:ring-2 focus:ring-emerald-500 leading-relaxed"
            />
          </div>

          {/* Shadow-mode spam & attention classifier (explicit opt-in, default OFF) */}
          <div className="pt-4 border-t border-slate-100">
            <label className="flex items-start gap-2 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={form.shadow_decision_enabled ?? false}
                onChange={(e) => setForm({ ...form, shadow_decision_enabled: e.target.checked })}
                className="mt-0.5 w-4 h-4 accent-emerald-600"
              />
              <span className="text-sm font-semibold text-slate-700">
                Enable shadow-mode spam &amp; attention classifier (
                <code className="font-mono">gemini-decision-1</code>)
              </span>
            </label>
            <p className="text-[11px] text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-1.5 mt-2">
              Evaluates inbound messages in shadow mode (zero output tokens, never auto-hides
              cards). Google&apos;s free Gemini tier may use submitted prompts for product
              improvement and human review — use a paid Gemini project for sensitive customer
              chats.
            </p>
          </div>

          {/* Background triage cooldown (per-chat debounce) */}
          <div className="pt-4 border-t border-slate-100 flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0 flex-1">
              <h3 className="font-bold text-sm text-slate-900 mb-1">
                Background triage cooldown (per-chat debounce)
              </h3>
              <p className="text-xs text-slate-500">
                Waits this long after a contact&apos;s last message before running AI, batching
                rapid bursts into one call. Applies per chat only.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-1.5 flex-shrink-0">
              {DEBOUNCE_PRESETS.map((sec) => {
                const active = (form.triage_debounce_seconds ?? 0) === sec;
                return (
                  <button
                    key={sec}
                    type="button"
                    onClick={() => setForm({ ...form, triage_debounce_seconds: sec })}
                    className={`px-2.5 py-1 rounded-lg text-xs font-mono font-semibold border transition ${
                      active
                        ? "bg-emerald-600 border-emerald-600 text-white shadow-sm"
                        : "bg-white border-slate-300 text-slate-700 hover:border-emerald-400"
                    }`}
                  >
                    {sec === 0 ? "0s (Instant)" : `${sec}s`}
                  </button>
                );
              })}
              <input
                type="number"
                min={0}
                max={MAX_DEBOUNCE_SECONDS}
                step={5}
                aria-label="Background triage cooldown seconds"
                value={form.triage_debounce_seconds ?? 0}
                onChange={(e) => {
                  const parsed = Number.parseInt(e.target.value, 10);
                  if (Number.isInteger(parsed)) {
                    setForm({ ...form, triage_debounce_seconds: parsed });
                  }
                }}
                onBlur={() =>
                  setForm({
                    ...form,
                    triage_debounce_seconds: clampDebounceSeconds(form.triage_debounce_seconds ?? 0),
                  })
                }
                className="w-20 bg-white border border-slate-300 rounded-lg px-2 py-1 text-xs font-mono text-slate-800 focus:outline-none focus:ring-2 focus:ring-emerald-500"
              />
            </div>
          </div>

          {/* AI message history window */}
          <div className="pt-4 border-t border-slate-100 flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0 flex-1">
              <h3 className="font-bold text-sm text-slate-900 mb-1">
                AI message history window (latest messages)
              </h3>
              <p className="text-xs text-slate-500">
                How many recent messages Stage 1 and Stage 2 read per chat (5–200). Higher values
                give deeper context; lower values save tokens.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-1.5 flex-shrink-0">
              {HISTORY_PRESETS.map((count) => {
                const active = (form.ai_history_limit ?? 30) === count;
                return (
                  <button
                    key={count}
                    type="button"
                    onClick={() => setForm({ ...form, ai_history_limit: count })}
                    className={`px-2.5 py-1 rounded-lg text-xs font-mono font-semibold border transition ${
                      active
                        ? "bg-emerald-600 border-emerald-600 text-white shadow-sm"
                        : "bg-white border-slate-300 text-slate-700 hover:border-emerald-400"
                    }`}
                  >
                    {count}
                  </button>
                );
              })}
              <input
                type="number"
                min={MIN_AI_HISTORY_LIMIT}
                max={MAX_AI_HISTORY_LIMIT}
                step={5}
                aria-label="AI message history window"
                value={form.ai_history_limit ?? 30}
                onChange={(e) => {
                  const parsed = Number.parseInt(e.target.value, 10);
                  if (Number.isInteger(parsed)) {
                    setForm({ ...form, ai_history_limit: parsed });
                  }
                }}
                onBlur={() =>
                  setForm({
                    ...form,
                    ai_history_limit: clampHistoryLimit(form.ai_history_limit ?? 30),
                  })
                }
                className="w-20 bg-white border border-slate-300 rounded-lg px-2 py-1 text-xs font-mono text-slate-800 focus:outline-none focus:ring-2 focus:ring-emerald-500"
              />
            </div>
          </div>

          {/* Draft reply emojis / emoticons */}
          <div className="pt-4 border-t border-slate-100 flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0 flex-1">
              <h3 className="font-bold text-sm text-slate-900 mb-1">
                Draft reply emojis / emoticons
              </h3>
              <p className="text-xs text-slate-500">
                When enabled (default), Stage 2 includes 1–2 natural WhatsApp emojis in the{" "}
                <strong>Warm</strong> draft option while keeping <strong>Direct</strong> and{" "}
                <strong>Defer</strong> clean. Uncheck for plain text across all drafts.
              </p>
            </div>
            <label className="flex items-center gap-2 text-xs font-semibold text-slate-700 cursor-pointer select-none flex-shrink-0">
              <input
                type="checkbox"
                checked={form.draft_emojis_enabled ?? true}
                onChange={(e) => setForm({ ...form, draft_emojis_enabled: e.target.checked })}
                className="w-4 h-4 accent-emerald-600 rounded"
              />
              <span>Include emojis (Warm)</span>
            </label>
          </div>
        </section>

        {/* GROUP 3: HOUSEKEEPING & MEDIA */}
        <section className="bg-white border border-slate-200 rounded-2xl p-5 shadow-sm space-y-4">
          <div className="border-b border-slate-100 pb-3">
            <h2 className="font-bold text-base text-slate-900">3. Housekeeping &amp; Media</h2>
            <p className="text-xs text-slate-500">
              Prunes old raw payloads and downloaded media. Chat text and AI memory are always kept.
            </p>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="flex items-end gap-2">
              <label className="flex-1">
                <span className="text-[11px] font-semibold text-slate-600 uppercase tracking-wide">
                  Raw retention (days, 0 = manual)
                </span>
                <input
                  type="number"
                  min={0}
                  max={3650}
                  value={form.retention_days}
                  onChange={(e) => {
                    const parsed = Number.parseInt(e.target.value, 10);
                    setForm({ ...form, retention_days: Number.isInteger(parsed) && parsed >= 0 ? parsed : 0 });
                  }}
                  className="mt-1 w-full bg-white border border-slate-300 rounded-lg px-2.5 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-emerald-500"
                />
              </label>
              <button
                onClick={pruneNow}
                disabled={pruning}
                className="bg-slate-700 hover:bg-slate-800 disabled:bg-slate-300 text-white text-xs font-bold px-3 py-2 rounded-lg shadow-sm transition"
              >
                {pruning ? "Pruning…" : "Prune Now"}
              </button>
            </div>

            <div className="space-y-2 text-sm">
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={form.images_enabled}
                  onChange={(e) => setForm({ ...form, images_enabled: e.target.checked })}
                  className="w-4 h-4 accent-emerald-600"
                />
                <span className="text-slate-700">Images enabled (previews + vision AI)</span>
              </label>
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={form.voice_enabled}
                  onChange={(e) => setForm({ ...form, voice_enabled: e.target.checked })}
                  className="w-4 h-4 accent-emerald-600"
                />
                <span className="text-slate-700">Voice notes enabled (auto-transcribe)</span>
              </label>
              <div className="flex items-center gap-2 text-slate-400" title="Video bytes are never downloaded">
                <input type="checkbox" checked disabled readOnly className="w-4 h-4 accent-slate-300" />
                <span>Videos skipped (captions only, never downloaded)</span>
              </div>
            </div>
          </div>
        </section>

        {/* SAVE */}
        <div className="flex justify-end pb-6">
          <button
            onClick={save}
            disabled={saving}
            className="bg-emerald-600 hover:bg-emerald-700 disabled:bg-emerald-300 text-white text-sm font-bold px-6 py-2.5 rounded-xl shadow-sm transition"
          >
            {saving ? "Saving…" : "Save Settings"}
          </button>
        </div>
      </div>
    </main>
  );
}
