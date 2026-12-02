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
  instance_context: string;
  triage_debounce_seconds: number;
  retention_days: number;
  images_enabled: boolean;
  voice_enabled: boolean;
  video_ignored: boolean;
}

const TOKEN_PRESETS = [2048, 4096, 8192] as const;
const DEBOUNCE_PRESETS = [0, 10, 20, 30, 60] as const;
const MIN_OUTPUT_TOKENS = 256;
const MAX_OUTPUT_TOKENS = 65536;
const MAX_DEBOUNCE_SECONDS = 300;

function clampOutputTokens(value: number): number {
  if (!Number.isFinite(value)) return 2048;
  return Math.min(MAX_OUTPUT_TOKENS, Math.max(MIN_OUTPUT_TOKENS, Math.round(value)));
}

function clampDebounceSeconds(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(MAX_DEBOUNCE_SECONDS, Math.max(0, Math.round(value)));
}

interface SettingsResponse {
  settings: InstanceSettingsShape;
  resolved: { memory: ResolvedTarget; draft: ResolvedTarget; asr?: ResolvedTarget };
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
          Manual model slug (always available — works without discovery)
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
              ? "Custom slug — capability flags unknown (adapter defaults apply)"
              : "No model selected — provider default applies"}
          </span>
        )}
      </div>
      {/^gemma-/i.test(model.trim()) && (
        <p className="mt-1.5 text-[11px] text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-1.5">
          Note: Gemma models do not enforce strict JSON schemas, and{" "}
          <code className="font-mono">gemma-4-31b-it</code> can be slow or rate-limited on
          Google&apos;s free tier. For fastest, most reliable triage, use{" "}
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

export default function SettingsPanel() {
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
          instance_context: form.instance_context,
          triage_debounce_seconds: clampDebounceSeconds(form.triage_debounce_seconds ?? 0),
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

  return (
    <main className="flex-1 overflow-y-auto p-4 sm:p-6">
      <div className="max-w-4xl mx-auto space-y-4">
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
            Mock Mode is active (<code className="font-mono">TRIAGE_MOCK=true</code>) — AI triage
            and drafts are forced to <code className="font-mono">mock / mock</code> and settings
            stay in memory only. Uncheck <strong>Mock Mode</strong> in the WhatsUpAI Launcher (or
            unset <code className="font-mono">TRIAGE_MOCK</code>) and restart Preview to run real AI
            models and persist settings.
          </div>
        )}
        {!data.mode.mock && !anyRealKeyConfigured && (
          <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-800">
            No LLM API keys are loaded yet — AI triage falls back to{" "}
            <code className="font-mono">[MOCK]</code> heuristics. Add a key in{" "}
            <code className="font-mono">shared.env</code> (via <strong>Edit shared.env</strong> in
            the launcher) and click <strong>Refresh Models</strong>.
          </div>
        )}

        {/* PROVIDER STATUS & MODEL DISCOVERY */}
        <section className="bg-white border border-slate-200 rounded-2xl p-5 shadow-sm">
          <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
            <div>
              <h2 className="font-bold text-slate-900">Provider status &amp; model discovery</h2>
              <p className="text-xs text-slate-500">
                Server-side queries only — API keys never reach the browser.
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
              Click <strong>Refresh Models</strong> to fetch live model lists and capability flags.
            </p>
          ) : (
            <p className="text-[11px] text-slate-400 mt-2.5">
              Lists chat/multimodal models exposed by each provider&apos;s catalog API (without
              probing per-model free-tier quota). Specialized non-chat endpoints such as Gemini
              Decisions API (<code className="font-mono">gemini-decision-1</code>) are excluded.
            </p>
          )}
        </section>

        {/* PER-INSTANCE CONTEXT / INSTRUCTIONS */}
        <section className="bg-white border border-slate-200 rounded-2xl p-5 shadow-sm">
          <h2 className="font-bold text-slate-900 mb-1">Instance context &amp; instructions</h2>
          <p className="text-xs text-slate-500 mb-3">
            Optional instructions for this WhatsApp number (blank = completely generic, context-driven
            replies). You can also edit this directly inside any chat&apos;s review drawer and click{" "}
            <strong>Refresh AI</strong>.
          </p>
          <textarea
            rows={3}
            value={form.instance_context}
            onChange={(e) => setForm({ ...form, instance_context: e.target.value })}
            placeholder="Optional: describe your role, tone, or specific facts to extract (e.g. 'Car export desk — extract vehicle, offer amount, handover date; keep replies concise')."
            className="w-full bg-white border border-slate-300 rounded-xl p-3 text-xs text-slate-800 focus:outline-none focus:ring-2 focus:ring-emerald-500 leading-relaxed"
          />
        </section>

        {/* BACKGROUND TRIAGE COOLDOWN (DEBOUNCE) */}
        <section className="bg-white border border-slate-200 rounded-2xl p-5 shadow-sm">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0 flex-1">
              <h2 className="font-bold text-slate-900 mb-1">Background triage cooldown (per-chat debounce)</h2>
              <p className="text-xs text-slate-500">
                Waits this many seconds after the last incoming message in a chat before running Stage 1 + Stage 2,
                batching rapid multi-message bursts into one AI call. Strictly per-chat — other conversations are unaffected.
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
        </section>

        {/* ROLE MODELS */}
        <section className="space-y-3">
          <RoleSection
            title="Stage 1 — Memory model"
            subtitle="Summarizes each chat into the rolling mini-memory (MEMORY_PROVIDER / MEMORY_MODEL)."
            provider={form.memory_provider}
            model={form.memory_model}
            maxTokens={form.memory_max_tokens ?? 2048}
            maxTokensHint="2048 is plenty for fast extraction; raise to 4096–8192 if using a thinking model."
            resolvedProvider={data.resolved.memory.provider === "mock" ? "mock" : data.resolved.memory.provider}
            resolved={data.resolved.memory}
            catalog={catalog}
            onProviderChange={(value) => setForm({ ...form, memory_provider: value })}
            onModelChange={(value) => setForm({ ...form, memory_model: value })}
            onMaxTokensChange={(value) => setForm({ ...form, memory_max_tokens: value })}
          />
          <RoleSection
            title="Stage 2 — Draft model"
            subtitle="Produces the triage verdict and 2–3 reply options (DRAFT_PROVIDER / DRAFT_MODEL)."
            provider={form.draft_provider}
            model={form.draft_model}
            maxTokens={form.draft_max_tokens ?? 2048}
            maxTokensHint="Caps combined thinking + JSON output. Use 2048 for Flash-Lite/Gemma, or 4096–8192 for thinking models (e.g. gemini-3.8-flash)."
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
                  Transcribes WhatsApp voice notes before Stage 1/2 (ASR_PROVIDER / ASR_MODEL).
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
        </section>

        {/* STORAGE & MEDIA RETENTION */}
        <section className="bg-white border border-slate-200 rounded-2xl p-5 shadow-sm">
          <h2 className="font-bold text-slate-900 mb-1">Storage &amp; media retention</h2>
          <p className="text-xs text-slate-500 mb-4">
            Applies to the WhatsApp daemon&apos;s <code className="font-mono">message_raw</code> table and
            downloaded media. Text history and per-chat memory are always kept.
          </p>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="flex items-end gap-2">
              <label className="flex-1">
                <span className="text-[11px] font-semibold text-slate-600 uppercase tracking-wide">
                  Raw retention (days) — 0 = manual/off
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
                <span className="text-slate-700">Images enabled (vision-gated previews)</span>
              </label>
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={form.voice_enabled}
                  onChange={(e) => setForm({ ...form, voice_enabled: e.target.checked })}
                  className="w-4 h-4 accent-emerald-600"
                />
                <span className="text-slate-700">Voice notes enabled (ASR transcription)</span>
              </label>
              <div className="flex items-center gap-2 text-slate-400" title="Video bytes are never downloaded">
                <input type="checkbox" checked disabled readOnly className="w-4 h-4 accent-slate-300" />
                <span>Video bytes skipped (captions/placeholders only)</span>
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
