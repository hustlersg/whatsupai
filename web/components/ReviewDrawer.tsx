"use client";

import { useEffect, useRef, useState } from "react";
import type { ChatMemorySummary, DashboardCard, ThreadMessage } from "@/lib/dashboard";

interface Props {
  card: DashboardCard;
  thread: ThreadMessage[];
  threadLoading: boolean;
  memory: ChatMemorySummary | null;
  instanceContext: string;
  /** Called after a successful PUT /api/memory with the persisted memory. */
  onMemorySaved: (memory: ChatMemorySummary) => void | Promise<void>;
  /** Called after POST /api/triage/regenerate updates memory, card, and context. */
  onRegenerated: (
    card: DashboardCard | null,
    memory: ChatMemorySummary | null,
    instanceContext: string,
  ) => void | Promise<void>;
  error: string | null;
  justSent?: boolean;
  onClose: () => void;
  onApprove: (draftText: string) => void | Promise<void>;
  onSendFollowUp: (text: string) => Promise<boolean>;
  onDismiss: () => void | Promise<void>;
  onHandle: () => void | Promise<void>;
}

type DrawerDensity = "comfortable" | "compact";

const FONT_SIZE_KEY = "whatsupai.drawer.fontSize";
const DENSITY_KEY = "whatsupai.drawer.density";
const MIN_FONT_SIZE = 11;
const MAX_FONT_SIZE = 20;
const DEFAULT_FONT_SIZE = 13;

/** Footer pill labels for cards whose actions are no longer available. */
const STATUS_PILLS: Record<string, { label: string; className: string }> = {
  approved: { label: "Approved — sent via WhatsApp", className: "bg-emerald-100 text-emerald-800" },
  dismissed: { label: "Dismissed", className: "bg-slate-200 text-slate-600" },
  superseded: { label: "Superseded by a newer message", className: "bg-slate-200 text-slate-600" },
  closed: { label: "Handled", className: "bg-emerald-100 text-emerald-800" },
};

function mergeContextFacts(
  memoryFacts: Record<string, unknown> | null | undefined,
  entities: Record<string, unknown> | null | undefined,
): [string, string][] {
  const out: [string, string][] = [];
  const seen = new Set<string>();
  const add = (source: Record<string, unknown> | null | undefined) => {
    if (!source || typeof source !== "object") return;
    for (const [rawKey, rawVal] of Object.entries(source)) {
      if (rawVal === null || rawVal === undefined) continue;
      const key = rawKey.trim();
      const val = String(rawVal).trim();
      if (!key || !val) continue;
      const sig = `${key.toLowerCase()}=${val.toLowerCase()}`;
      if (seen.has(sig)) continue;
      seen.add(sig);
      out.push([key, val]);
    }
  };
  add(memoryFacts);
  add(entities);
  return out;
}

export default function ReviewDrawer({
  card,
  thread,
  threadLoading,
  memory,
  instanceContext,
  onMemorySaved,
  onRegenerated,
  error,
  justSent = false,
  onClose,
  onApprove,
  onSendFollowUp,
  onDismiss,
  onHandle,
}: Props) {
  const [draft, setDraft] = useState(card.draftReply ?? card.draftOptions?.[0]?.text ?? "");
  const [followUp, setFollowUp] = useState("");
  const [followUpFlash, setFollowUpFlash] = useState(false);
  const [busy, setBusy] = useState(false);

  // ---- Overlay typography & density ----
  const [fontSize, setFontSize] = useState<number>(DEFAULT_FONT_SIZE);
  const [density, setDensity] = useState<DrawerDensity>("comfortable");
  const threadScrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    try {
      const savedSize = Number.parseInt(window.localStorage.getItem(FONT_SIZE_KEY) ?? "", 10);
      if (Number.isInteger(savedSize) && savedSize >= MIN_FONT_SIZE && savedSize <= MAX_FONT_SIZE) {
        setFontSize(savedSize);
      }
      const savedDensity = window.localStorage.getItem(DENSITY_KEY);
      if (savedDensity === "comfortable" || savedDensity === "compact") {
        setDensity(savedDensity);
      }
    } catch {
      // Ignore storage errors in restricted contexts.
    }
  }, []);

  useEffect(() => {
    if (!threadLoading && threadScrollRef.current) {
      threadScrollRef.current.scrollTop = threadScrollRef.current.scrollHeight;
    }
  }, [card.conversationId, threadLoading, thread.length]);

  const scrollToLatest = () => {
    if (threadScrollRef.current) {
      threadScrollRef.current.scrollTo({
        top: threadScrollRef.current.scrollHeight,
        behavior: "smooth",
      });
    }
  };

  const updateFontSize = (delta: number) => {
    setFontSize((prev) => {
      const next = Math.min(MAX_FONT_SIZE, Math.max(MIN_FONT_SIZE, prev + delta));
      try {
        window.localStorage.setItem(FONT_SIZE_KEY, String(next));
      } catch {}
      return next;
    });
  };

  const updateDensity = (next: DrawerDensity) => {
    setDensity(next);
    try {
      window.localStorage.setItem(DENSITY_KEY, next);
    } catch {}
  };

  useEffect(() => {
    setDraft(card.draftReply ?? card.draftOptions?.[0]?.text ?? "");
    setBusy(false);
  }, [card]);

  useEffect(() => {
    setFollowUp("");
    setFollowUpFlash(false);
  }, [card.conversationId]);

  const sendFollowUpNow = async () => {
    const trimmed = followUp.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    try {
      const ok = await onSendFollowUp(trimmed);
      if (ok) {
        setFollowUp("");
        setFollowUpFlash(true);
        window.setTimeout(() => setFollowUpFlash(false), 2500);
      }
    } finally {
      setBusy(false);
    }
  };

  const run = async (fn: () => void | Promise<void>) => {
    if (busy) return;
    setBusy(true);
    try {
      await fn();
    } finally {
      setBusy(false);
    }
  };

  const canApproveOrDismiss = card.kind === "triage" && card.status === "pending_approval";
  const canHandle = card.status === "pending_approval" || card.status === "waiting_on_client";
  const hasActions = canApproveOrDismiss || canHandle;
  const statusPill = !hasActions ? STATUS_PILLS[card.status] : null;
  const draftOptions = (card.draftOptions ?? []).filter(
    (opt) => typeof opt?.label === "string" && typeof opt?.text === "string",
  );

  // ---- Per-chat custom instructions + Refresh All AI / Refresh Drafts ----
  const [chatInstructionsDraft, setChatInstructionsDraft] = useState(
    memory?.customInstructions ?? "",
  );
  const [regenBusy, setRegenBusy] = useState(false);
  const [draftsBusy, setDraftsBusy] = useState(false);
  const [regenError, setRegenError] = useState<string | null>(null);
  const [draftsError, setDraftsError] = useState<string | null>(null);
  const [regenFlash, setRegenFlash] = useState(false);
  const [draftsFlash, setDraftsFlash] = useState(false);

  useEffect(() => {
    setChatInstructionsDraft(memory?.customInstructions ?? "");
  }, [card.conversationId, memory?.customInstructions]);

  useEffect(() => {
    setRegenError(null);
    setDraftsError(null);
    setRegenFlash(false);
    setDraftsFlash(false);
  }, [card.conversationId]);

  // ---- Per-chat mini-memory (Stage 1) view + edit ----
  const [memoryEditing, setMemoryEditing] = useState(false);
  const [memoryBusy, setMemoryBusy] = useState(false);
  const [memoryError, setMemoryError] = useState<string | null>(null);
  const [memorySavedFlash, setMemorySavedFlash] = useState(false);
  const [memSummary, setMemSummary] = useState("");
  const [memCommitments, setMemCommitments] = useState("");
  const [memTone, setMemTone] = useState("");
  const [memFacts, setMemFacts] = useState<{ key: string; value: string }[]>([]);

  const dash = (value: string | undefined): string =>
    value && value.trim() && value.trim() !== "-" ? value.trim() : "";

  useEffect(() => {
    setMemSummary(memory?.summary ?? "");
    setMemCommitments(dash(memory?.open_commitments));
    setMemTone(dash(memory?.tone));
    setMemFacts(
      Object.entries(memory?.facts ?? {}).map(([key, value]) => ({ key, value: String(value) })),
    );
    setMemoryEditing(false);
    setMemoryError(null);
  }, [memory]);

  useEffect(() => {
    setMemorySavedFlash(false);
    setMemoryEditing(false);
  }, [card]);

  const mergedFacts = mergeContextFacts(memory?.facts, card.entities);
  const memorySummaryText = memory?.summary?.trim() ?? "";
  const triageSummaryText = card.summary?.trim() ?? "";
  const primarySummary = memorySummaryText || triageSummaryText;
  const showLatestSummary =
    Boolean(memorySummaryText && triageSummaryText) &&
    memorySummaryText.toLowerCase() !== triageSummaryText.toLowerCase();
  const openCommitmentsText = dash(memory?.open_commitments);
  const toneText = dash(memory?.tone);
  const contextEmpty =
    !primarySummary &&
    !card.recommendedAction?.trim() &&
    !openCommitmentsText &&
    !toneText &&
    !card.category &&
    mergedFacts.length === 0;

  const cancelMemoryEdit = () => {
    setMemoryEditing(false);
    setMemoryError(null);
    setMemSummary(memory?.summary ?? "");
    setMemCommitments(dash(memory?.open_commitments));
    setMemTone(dash(memory?.tone));
    setMemFacts(
      Object.entries(memory?.facts ?? {}).map(([key, value]) => ({ key, value: String(value) })),
    );
  };

  const persistMemoryEdits = async (): Promise<ChatMemorySummary | null> => {
    const facts: Record<string, string> = {};
    for (const row of memFacts) {
      const key = row.key.trim();
      if (!key) continue;
      facts[key] = row.value.trim();
    }
    const res = await fetch("/api/memory", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        conversationId: card.conversationId,
        summary: memSummary,
        facts,
        open_commitments: memCommitments,
        tone: memTone,
      }),
    });
    const body = (await res.json().catch(() => ({}))) as {
      memory?: ChatMemorySummary;
      message?: string;
    };
    if (!res.ok || !body.memory) {
      throw new Error(body.message ?? `Memory save failed (${res.status})`);
    }
    return body.memory;
  };

  const saveMemory = async (): Promise<void> => {
    if (memoryBusy) return;
    setMemoryBusy(true);
    setMemoryError(null);
    try {
      const saved = await persistMemoryEdits();
      if (!saved) return;
      setMemoryEditing(false);
      setMemorySavedFlash(true);
      window.setTimeout(() => setMemorySavedFlash(false), 2500);
      await onMemorySaved(saved);
    } catch (e) {
      setMemoryError(e instanceof Error ? e.message : "Memory save failed");
    } finally {
      setMemoryBusy(false);
    }
  };

  const refreshAi = async (mode: "stage1" | "stage2"): Promise<void> => {
    if (regenBusy || draftsBusy) return;
    const isStage2 = mode === "stage2";
    if (isStage2) {
      setDraftsBusy(true);
      setDraftsError(null);
      setDraftsFlash(false);
    } else {
      setRegenBusy(true);
      setRegenError(null);
      setRegenFlash(false);
    }
    try {
      if (memoryEditing) {
        const saved = await persistMemoryEdits();
        if (saved) {
          setMemoryEditing(false);
          await onMemorySaved(saved);
        }
      }
      const res = await fetch("/api/triage/regenerate", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          conversationId: card.conversationId,
          triageId: card.triageId,
          chatInstructions: chatInstructionsDraft,
          mode,
        }),
      });
      const body = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        card?: DashboardCard | null;
        memory?: ChatMemorySummary | null;
        instanceContext?: string;
        chatInstructions?: string;
        warning?: string;
        message?: string;
      };
      if (!res.ok || !body.ok) {
        throw new Error(
          body.message ??
            `${isStage2 ? "Refresh Drafts" : "Refresh Context & Memory"} failed (${res.status})`,
        );
      }
      if (body.warning) {
        const msg = `AI model fell back to mock/heuristics — ${body.warning}. Try switching to a faster model (e.g. gemini-3.5-flash-lite or gemini-3.8-flash) in Settings.`;
        if (isStage2) setDraftsError(msg);
        else setRegenError(msg);
      } else if (isStage2) {
        setDraftsFlash(true);
        window.setTimeout(() => setDraftsFlash(false), 2500);
      } else {
        setRegenFlash(true);
        window.setTimeout(() => setRegenFlash(false), 2500);
      }
      await onRegenerated(
        body.card ?? null,
        body.memory ?? null,
        typeof body.instanceContext === "string" ? body.instanceContext : instanceContext,
      );
    } catch (e) {
      const msg =
        e instanceof Error
          ? e.message
          : isStage2
            ? "Refresh Drafts failed"
            : "Refresh Context & Memory failed";
      if (isStage2) setDraftsError(msg);
      else setRegenError(msg);
    } finally {
      if (isStage2) setDraftsBusy(false);
      else setRegenBusy(false);
    }
  };

  const compact = density === "compact";
  const paneSpacing = compact ? "p-3.5 space-y-3" : "p-5 space-y-4";
  const cardPad = compact ? "p-2.5 space-y-1.5" : "p-4 space-y-2.5";
  const threadPad = compact ? "p-2.5 space-y-1.5" : "p-3.5 space-y-2.5";
  const bubblePad = compact ? "p-2 leading-snug" : "p-2.5 leading-relaxed";
  const labelSize = `${Math.max(10, fontSize - 1)}px`;
  const metaSize = `${Math.max(10, fontSize - 2)}px`;
  const bodyTextStyle = { fontSize: `${fontSize}px` };
  const isMockCard = Boolean(
    card.entities && typeof card.entities === "object" && card.entities.mock === true,
  );

  return (
    <>
      <div
        onClick={onClose}
        className="fixed inset-0 bg-slate-900/50 backdrop-blur-sm z-40 transition-opacity"
      />
      <aside
        role="dialog"
        aria-modal="true"
        aria-label={`Reply panel for ${card.displayName ?? "Unknown"}`}
        className="fixed inset-2 sm:inset-4 lg:inset-6 bg-white rounded-2xl shadow-2xl z-50 flex flex-col border border-slate-200 overflow-hidden"
      >
        {/* Header + Typography / Density Toolbar */}
        <div className="px-5 py-3 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3 bg-slate-50 flex-shrink-0">
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h3 className="font-bold text-base text-slate-900 truncate">
                {card.displayName ?? "Unknown"}
              </h3>
              {card.senderRole && card.senderRole !== "unknown" && (
                <span className="bg-blue-50 text-blue-700 text-xs font-semibold px-2.5 py-0.5 rounded-full border border-blue-200">
                  {card.senderRole}
                </span>
              )}
              {card.urgencyScore ? (
                <span className="bg-rose-100 text-rose-800 text-xs font-bold px-2 py-0.5 rounded">
                  P{card.urgencyScore}
                </span>
              ) : null}
            </div>
            <p className="text-xs text-slate-500 font-mono mt-0.5">
              {card.phone ?? "—"}
              {card.refTag ? ` • Ref: #${card.refTag.replace(/^#/, "")}` : ""}
            </p>
          </div>

          <div className="flex items-center gap-2 flex-shrink-0">
            {/* Font size adjuster */}
            <div
              className="inline-flex items-center rounded-lg border border-slate-300 bg-white overflow-hidden text-xs"
              title="Adjust panel text size"
            >
              <button
                type="button"
                onClick={() => updateFontSize(-1)}
                disabled={fontSize <= MIN_FONT_SIZE}
                aria-label="Decrease font size"
                className="px-2 py-1 font-bold text-slate-600 hover:bg-slate-100 disabled:opacity-40 transition"
              >
                −
              </button>
              <span className="px-2 py-1 font-mono text-[11px] text-slate-700 border-x border-slate-200 min-w-[42px] text-center">
                {fontSize}px
              </span>
              <button
                type="button"
                onClick={() => updateFontSize(1)}
                disabled={fontSize >= MAX_FONT_SIZE}
                aria-label="Increase font size"
                className="px-2 py-1 font-bold text-slate-600 hover:bg-slate-100 disabled:opacity-40 transition"
              >
                +
              </button>
            </div>

            {/* Density toggle */}
            <div
              className="inline-flex items-center rounded-lg border border-slate-300 bg-white p-0.5 text-[11px] font-semibold"
              role="group"
              aria-label="Panel density"
            >
              <button
                type="button"
                onClick={() => updateDensity("comfortable")}
                className={`px-2.5 py-1 rounded-md transition ${
                  density === "comfortable"
                    ? "bg-emerald-600 text-white shadow-sm"
                    : "text-slate-600 hover:text-slate-900"
                }`}
              >
                Comfortable
              </button>
              <button
                type="button"
                onClick={() => updateDensity("compact")}
                className={`px-2.5 py-1 rounded-md transition ${
                  density === "compact"
                    ? "bg-emerald-600 text-white shadow-sm"
                    : "text-slate-600 hover:text-slate-900"
                }`}
              >
                Compact
              </button>
            </div>

            <button
              onClick={onClose}
              className="p-2 hover:bg-slate-200 rounded-lg text-slate-500 transition"
              aria-label="Close"
            >
              ✕
            </button>
          </div>
        </div>

        {/* Split-Pane Body: Context-Left (~40%), Chat & Reply-Right (~60%) */}
        <div
          className="flex-1 min-h-0 grid grid-cols-1 md:grid-cols-[2fr_3fr] overflow-y-auto md:overflow-hidden"
          style={bodyTextStyle}
        >
          {/* LEFT PANE (~40%): Instance Context & Instructions + AI Context & Memory */}
          <div
            className={`min-h-0 md:overflow-y-auto border-b md:border-b-0 md:border-r border-slate-200 bg-slate-50/50 ${paneSpacing}`}
          >
            {/* Per-Chat Custom Instructions + Refresh AI */}
            <section>
              <div className="flex items-center justify-between gap-2 mb-1.5">
                <div className="flex items-center gap-2">
                  <label
                    htmlFor="drawer-chat-instructions"
                    style={{ fontSize: labelSize }}
                    className="font-bold uppercase tracking-wider text-slate-500"
                  >
                    Custom Instructions (This Chat)
                  </label>
                  {regenFlash && (
                    <span style={{ fontSize: metaSize }} className="font-bold text-emerald-700">
                      Memory refreshed.
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  disabled={regenBusy || draftsBusy}
                  onClick={() => void refreshAi("stage1")}
                  title="Re-run Stage 1 only to refresh AI Context & Memory using the latest messages and instructions"
                  className="px-3 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-700 disabled:bg-emerald-300 text-white font-bold shadow-sm transition whitespace-nowrap flex-shrink-0"
                  style={{ fontSize: labelSize }}
                >
                  {regenBusy ? "Refreshing…" : "Refresh Context & Memory"}
                </button>
              </div>
              <div className={`bg-white border border-slate-200 rounded-xl ${cardPad}`}>
                <p style={{ fontSize: metaSize }} className="text-slate-500 leading-snug">
                  <strong className="text-slate-600">Global default (Settings):</strong>{" "}
                  {instanceContext.trim() ? (
                    <span className="text-slate-700">{instanceContext.trim()}</span>
                  ) : (
                    <span className="italic text-slate-400">None (generic replies)</span>
                  )}
                </p>
                <textarea
                  id="drawer-chat-instructions"
                  rows={compact ? 2 : 3}
                  value={chatInstructionsDraft}
                  onChange={(e) => setChatInstructionsDraft(e.target.value)}
                  style={bodyTextStyle}
                  placeholder="Optional instructions for this chat only (layered on top of Settings default). Leave blank to use only the global default."
                  className={`w-full bg-white border border-slate-300 rounded-lg text-slate-800 focus:outline-none focus:ring-2 focus:ring-emerald-500 ${
                    compact ? "p-2 leading-snug" : "p-2.5 leading-relaxed"
                  }`}
                />
                {regenError && (
                  <div className="bg-rose-50 border border-rose-200 text-rose-700 rounded-lg p-2">
                    {regenError}
                  </div>
                )}
              </div>
            </section>

            {/* Unified AI Context & Memory (Stage 1 memory + Stage 2 triage) */}
            <section>
              <div className="flex items-center justify-between mb-1.5">
                <div className="flex items-center gap-2">
                  <span
                    style={{ fontSize: labelSize }}
                    className="font-bold uppercase tracking-wider text-slate-500 flex items-center gap-1.5"
                  >
                    AI Context &amp; Memory
                  </span>
                  {memorySavedFlash && (
                    <span style={{ fontSize: metaSize }} className="font-bold text-emerald-700">
                      Saved.
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => (memoryEditing ? cancelMemoryEdit() : setMemoryEditing(true))}
                  style={{ fontSize: metaSize }}
                  className="font-semibold px-2 py-1 rounded-lg border border-slate-300 bg-white text-slate-600 hover:border-indigo-400 hover:text-indigo-700 transition whitespace-nowrap flex-shrink-0"
                >
                  {memoryEditing ? "Cancel Edit" : "Edit Notes"}
                </button>
              </div>
              <div className={`bg-indigo-50/50 border border-indigo-200 rounded-xl ${cardPad}`}>
                {memoryEditing ? (
                  <div className={compact ? "space-y-2" : "space-y-3"}>
                    <div>
                      <label
                        htmlFor="memory-summary"
                        style={{ fontSize: metaSize }}
                        className="text-slate-400 block font-semibold"
                      >
                        Summary
                      </label>
                      <textarea
                        id="memory-summary"
                        rows={2}
                        value={memSummary}
                        onChange={(e) => setMemSummary(e.target.value)}
                        style={bodyTextStyle}
                        className="mt-1 w-full bg-white border border-slate-300 rounded-lg p-2 text-slate-800 focus:outline-none focus:ring-2 focus:ring-indigo-400"
                      />
                    </div>
                    <div>
                      <label
                        htmlFor="memory-tone"
                        style={{ fontSize: metaSize }}
                        className="text-slate-400 block font-semibold"
                      >
                        Tone
                      </label>
                      <input
                        id="memory-tone"
                        value={memTone}
                        onChange={(e) => setMemTone(e.target.value)}
                        style={bodyTextStyle}
                        placeholder="direct / warm / urgent…"
                        className="mt-1 w-full bg-white border border-slate-300 rounded-lg p-2 text-slate-800 focus:outline-none focus:ring-2 focus:ring-indigo-400"
                      />
                    </div>
                    <div>
                      <label
                        htmlFor="memory-commitments"
                        style={{ fontSize: metaSize }}
                        className="text-slate-400 block font-semibold"
                      >
                        Open Commitments
                      </label>
                      <textarea
                        id="memory-commitments"
                        rows={2}
                        value={memCommitments}
                        onChange={(e) => setMemCommitments(e.target.value)}
                        style={bodyTextStyle}
                        placeholder="e.g. send updated quote by Friday; confirm handover date"
                        className="mt-1 w-full bg-white border border-slate-300 rounded-lg p-2 text-slate-800 focus:outline-none focus:ring-2 focus:ring-indigo-400"
                      />
                    </div>
                    <div>
                      <span
                        style={{ fontSize: metaSize }}
                        className="text-slate-400 block font-semibold"
                      >
                        Facts (key: value)
                      </span>
                      <div className="mt-1 space-y-1.5">
                        {memFacts.map((row, i) => (
                          <div key={i} className="flex items-center gap-1.5">
                            <input
                              value={row.key}
                              onChange={(e) =>
                                setMemFacts((rows) =>
                                  rows.map((r, j) => (j === i ? { ...r, key: e.target.value } : r)),
                                )
                              }
                              style={bodyTextStyle}
                              placeholder="key"
                              className="w-1/3 bg-white border border-slate-300 rounded-lg p-1.5 text-slate-800 focus:outline-none focus:ring-2 focus:ring-indigo-400"
                            />
                            <input
                              value={row.value}
                              onChange={(e) =>
                                setMemFacts((rows) =>
                                  rows.map((r, j) => (j === i ? { ...r, value: e.target.value } : r)),
                                )
                              }
                              style={bodyTextStyle}
                              placeholder="value"
                              className="flex-1 bg-white border border-slate-300 rounded-lg p-1.5 text-slate-800 focus:outline-none focus:ring-2 focus:ring-indigo-400"
                            />
                            <button
                              type="button"
                              onClick={() => setMemFacts((rows) => rows.filter((_, j) => j !== i))}
                              className="p-1.5 text-slate-400 hover:text-rose-600 hover:bg-rose-50 rounded-lg transition"
                              aria-label="Remove fact"
                            >
                              ✕
                            </button>
                          </div>
                        ))}
                        <button
                          type="button"
                          onClick={() => setMemFacts((rows) => [...rows, { key: "", value: "" }])}
                          style={{ fontSize: metaSize }}
                          className="font-semibold text-indigo-700 hover:text-indigo-900"
                        >
                          + Add Fact
                        </button>
                      </div>
                    </div>
                    {memoryError && (
                      <div className="bg-rose-50 border border-rose-200 text-rose-700 rounded-lg p-2">
                        {memoryError}
                      </div>
                    )}
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        disabled={memoryBusy}
                        onClick={() => void saveMemory()}
                        style={{ fontSize: metaSize }}
                        className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg font-bold transition disabled:opacity-50"
                      >
                        {memoryBusy ? "Saving…" : "Save Memory"}
                      </button>
                      <button
                        type="button"
                        disabled={memoryBusy}
                        onClick={cancelMemoryEdit}
                        style={{ fontSize: metaSize }}
                        className="px-3 py-1.5 border border-slate-300 hover:bg-slate-100 text-slate-600 rounded-lg font-semibold transition disabled:opacity-50"
                      >
                        Discard
                      </button>
                    </div>
                  </div>
                ) : contextEmpty ? (
                  <p className="text-slate-500 italic">No AI context or memory notes yet.</p>
                ) : (
                  <div className={compact ? "space-y-1.5" : "space-y-2.5"}>
                    {isMockCard && (
                      <div
                        style={{ fontSize: metaSize }}
                        className="bg-amber-50 border border-amber-200 text-amber-800 rounded-lg px-2.5 py-1.5"
                      >
                        Generated with <code className="font-mono">[MOCK]</code> fallback — Mock
                        Mode is on, no API key is loaded, or the model errored/timed out. Check
                        Settings or <code className="font-mono">logs/web.log</code>, then click{" "}
                        <strong>Refresh Context &amp; Memory</strong> or{" "}
                        <strong>Refresh Drafts</strong>.
                      </div>
                    )}
                    {(card.category || toneText) && (
                      <div className="flex flex-wrap items-center gap-1.5">
                        {card.category && (
                          <span
                            style={{ fontSize: Math.max(10, fontSize - 1) }}
                            className="bg-white border border-slate-200 text-slate-700 px-2 py-0.5 rounded-md font-semibold"
                          >
                            Category: {card.category}
                          </span>
                        )}
                        {toneText && (
                          <span
                            style={{ fontSize: Math.max(10, fontSize - 1) }}
                            className="bg-white border border-indigo-200 text-indigo-800 px-2 py-0.5 rounded-md font-semibold"
                          >
                            Tone: {toneText}
                          </span>
                        )}
                      </div>
                    )}
                    {primarySummary && (
                      <div>
                        <span style={{ fontSize: metaSize }} className="text-slate-400 block">
                          Summary:
                        </span>
                        <p className="font-medium text-slate-800 mt-0.5">{primarySummary}</p>
                        {showLatestSummary && (
                          <p style={{ fontSize: metaSize }} className="text-slate-600 mt-1">
                            <strong className="text-slate-500">Latest message:</strong>{" "}
                            {triageSummaryText}
                          </p>
                        )}
                      </div>
                    )}
                    {mergedFacts.length > 0 && (
                      <div>
                        <span style={{ fontSize: metaSize }} className="text-slate-400 block">
                          Key Facts &amp; Details:
                        </span>
                        <div className="flex flex-wrap gap-1.5 mt-1">
                          {mergedFacts.map(([key, value]) => (
                            <span
                              key={`${key}-${value}`}
                              style={{ fontSize: Math.max(10, fontSize - 1) }}
                              className="bg-white border border-indigo-200 text-slate-800 px-2 py-0.5 rounded-md font-medium"
                            >
                              {key}: {value}
                            </span>
                          ))}
                        </div>
                      </div>
                    )}
                    {(card.recommendedAction?.trim() || openCommitmentsText) && (
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1 border-t border-indigo-200/60">
                        {card.recommendedAction?.trim() && (
                          <div>
                            <span style={{ fontSize: metaSize }} className="text-slate-400 block">
                              Recommended Action:
                            </span>
                            <p className="font-semibold text-slate-800 mt-0.5">
                              {card.recommendedAction}
                            </p>
                          </div>
                        )}
                        {openCommitmentsText && (
                          <div>
                            <span style={{ fontSize: metaSize }} className="text-slate-400 block">
                              Open Commitments:
                            </span>
                            <p className="font-medium text-slate-800 mt-0.5">
                              {openCommitmentsText}
                            </p>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </section>
          </div>

          {/* RIGHT PANE (~60%): Scrollable WhatsApp Message History + Draft Options + Editable Reply + Send */}
          <div className="min-h-0 flex flex-col md:overflow-hidden bg-white">
            {/* Top: Independent Scrollable WhatsApp Message History */}
            <section
              className={`flex-1 min-h-[220px] flex flex-col md:overflow-hidden ${
                compact ? "p-3.5 pb-2.5" : "p-5 pb-3"
              }`}
            >
              <div className="flex items-center justify-between gap-2 mb-1.5 flex-shrink-0">
                <div className="flex items-center gap-2">
                  <span
                    style={{ fontSize: labelSize }}
                    className="font-bold uppercase tracking-wider text-slate-500"
                  >
                    WhatsApp Message History
                  </span>
                  {!threadLoading && (
                    <span
                      style={{ fontSize: metaSize }}
                      className="bg-slate-100 text-slate-600 border border-slate-200 px-2 py-0.5 rounded-full font-medium"
                    >
                      {thread.length} {thread.length === 1 ? "message" : "messages"}
                    </span>
                  )}
                </div>
                {thread.length > 3 && (
                  <button
                    type="button"
                    onClick={scrollToLatest}
                    style={{ fontSize: metaSize }}
                    className="text-emerald-700 hover:text-emerald-900 font-semibold px-2 py-0.5 rounded-md hover:bg-emerald-50 transition"
                  >
                    ↓ Latest
                  </button>
                )}
              </div>
              <div
                ref={threadScrollRef}
                className={`flex-1 min-h-0 max-h-[45vh] md:max-h-none overflow-y-auto bg-emerald-50/70 border border-emerald-200 rounded-xl ${threadPad}`}
              >
                {threadLoading ? (
                  <p className="text-slate-500">Loading thread…</p>
                ) : thread.length === 0 ? (
                  <p className="text-slate-500 italic">No messages recorded.</p>
                ) : (
                  thread.map((m, i) => (
                    <div
                      key={i}
                      className={`max-w-[85%] rounded-lg border ${bubblePad} ${
                        m.direction === "inbound"
                          ? "bg-white border-emerald-100 text-slate-800"
                          : "bg-emerald-600 border-emerald-600 text-white ml-auto"
                      }`}
                    >
                      {m.media?.kind === "image" && m.media.previewUrl && (
                        <a
                          href={m.media.previewUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="block mb-1.5"
                        >
                          <img
                            src={m.media.previewUrl}
                            alt="WhatsApp image attachment"
                            className="max-h-56 w-auto rounded-md border border-slate-200/70 object-contain bg-slate-50"
                          />
                        </a>
                      )}
                      {m.media?.kind === "image" && !m.media.previewUrl && (
                        <p
                          style={{ fontSize: metaSize }}
                          className={`italic mb-1 ${
                            m.direction === "inbound" ? "text-slate-400" : "text-emerald-100"
                          }`}
                        >
                          {m.media.available ? "[image preview disabled]" : "[image expired by retention]"}
                        </p>
                      )}
                      {m.media?.kind === "audio" && m.media.previewUrl && (
                        <audio
                          controls
                          preload="none"
                          src={m.media.previewUrl}
                          className="w-full max-w-[260px] mb-1.5"
                        />
                      )}
                      {m.media?.kind === "audio" && !m.media.previewUrl && (
                        <p
                          style={{ fontSize: metaSize }}
                          className={`italic mb-1 ${
                            m.direction === "inbound" ? "text-slate-400" : "text-emerald-100"
                          }`}
                        >
                          {m.media.available ? "[voice preview disabled]" : "[voice note expired by retention]"}
                        </p>
                      )}
                      <p className="whitespace-pre-wrap">{m.content}</p>
                      <p
                        style={{ fontSize: metaSize }}
                        className={`mt-1 ${
                          m.direction === "inbound" ? "text-slate-400" : "text-emerald-100"
                        }`}
                      >
                        {m.direction === "inbound" ? "In" : "Out"} •{" "}
                        {new Date(m.created_at).toLocaleString()}
                      </p>
                    </div>
                  ))
                )}
              </div>
            </section>

            {/* Bottom: Suggested Draft Replies + Editable Draft Box + Send Actions */}
            <div
              className={`flex-shrink-0 border-t border-slate-200 bg-slate-50/70 md:max-h-[52%] md:overflow-y-auto ${
                compact ? "p-3.5 space-y-2" : "p-4 pt-3 space-y-2.5"
              }`}
            >
              {error && (
                <div className="bg-rose-50 border border-rose-200 text-rose-700 rounded-xl p-2.5">
                  {error}
                </div>
              )}

              {canApproveOrDismiss ? (
                <>
                  <section className={compact ? "space-y-1.5" : "space-y-2"}>
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <label
                          htmlFor="drawer-draft"
                          style={{ fontSize: labelSize }}
                          className="font-bold uppercase tracking-wider text-slate-700"
                        >
                          Suggested WhatsApp Draft Reply (editable)
                        </label>
                        {draftsFlash && (
                          <span style={{ fontSize: metaSize }} className="font-bold text-emerald-700">
                            Drafts refreshed.
                          </span>
                        )}
                      </div>
                      <button
                        type="button"
                        disabled={regenBusy || draftsBusy}
                        onClick={() => void refreshAi("stage2")}
                        title="Re-run Stage 2 only using current memory & instructions — keeps your memory notes intact"
                        style={{ fontSize: metaSize }}
                        className="px-2.5 py-1 rounded-lg border border-emerald-300 bg-white hover:bg-emerald-50 hover:border-emerald-500 disabled:opacity-50 text-emerald-700 font-bold transition whitespace-nowrap flex-shrink-0"
                      >
                        {draftsBusy ? "Refreshing…" : "Refresh Drafts"}
                      </button>
                    </div>
                    {draftsError && (
                      <div
                        style={{ fontSize: metaSize }}
                        className="bg-rose-50 border border-rose-200 text-rose-700 rounded-lg p-2"
                      >
                        {draftsError}
                      </div>
                    )}
                    {draftOptions.length > 0 && (
                      <div className="flex flex-col gap-1.5">
                        {draftOptions.map((opt, i) => {
                          const selected = draft === opt.text;
                          return (
                            <button
                              key={`${opt.label}-${i}`}
                              type="button"
                              title={opt.text || "(no reply — dismiss)"}
                              onClick={() => setDraft(opt.text)}
                              style={{ fontSize: Math.max(11, fontSize - 1) }}
                              className={`w-full text-left flex items-start gap-2.5 px-3 py-1.5 rounded-xl border font-semibold transition ${
                                selected
                                  ? "bg-emerald-600 border-emerald-600 text-white shadow-sm"
                                  : "bg-white border-slate-300 text-slate-700 hover:border-emerald-400 hover:text-emerald-700"
                              }`}
                            >
                              <span
                                className={`flex-shrink-0 px-2 py-0.5 rounded-md text-[11px] font-bold ${
                                  selected
                                    ? "bg-emerald-700/70 text-white"
                                    : "bg-slate-100 text-slate-700"
                                }`}
                              >
                                {opt.label}
                              </span>
                              <span
                                className={`flex-1 min-w-0 whitespace-normal break-words leading-snug font-normal ${
                                  selected ? "text-emerald-50" : "text-slate-600"
                                }`}
                              >
                                {opt.text || "(no reply — dismiss)"}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    )}
                    <textarea
                      id="drawer-draft"
                      rows={compact ? 2 : 3}
                      value={draft}
                      onChange={(e) => setDraft(e.target.value)}
                      style={bodyTextStyle}
                      className={`w-full bg-white border border-slate-300 rounded-xl text-slate-800 focus:outline-none focus:ring-2 focus:ring-emerald-500 font-medium shadow-sm ${
                        compact ? "p-2 leading-snug" : "p-2.5 leading-relaxed"
                      }`}
                    />
                  </section>

                  {/* Action Buttons directly under Editable Draft Box */}
                  <div className="pt-1 flex flex-wrap items-center justify-between gap-2">
                    <button
                      onClick={onClose}
                      className="px-4 py-2 border border-slate-300 bg-white hover:bg-slate-100 rounded-xl text-slate-700 text-xs font-semibold transition"
                    >
                      Cancel
                    </button>
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        disabled={busy}
                        onClick={() => run(onDismiss)}
                        className="px-3 py-2 text-rose-600 hover:bg-rose-50 rounded-xl text-xs font-semibold transition disabled:opacity-50"
                      >
                        Dismiss
                      </button>
                      <button
                        disabled={busy}
                        onClick={() => run(() => onApprove(draft))}
                        className="px-5 py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-bold shadow-md hover:shadow-lg transition disabled:opacity-50"
                      >
                        {busy ? "Working…" : "Approve & Send to WhatsApp"}
                      </button>
                      {canHandle && (
                        <button
                          disabled={busy}
                          onClick={() => run(onHandle)}
                          className="px-4 py-2.5 border border-slate-400 bg-white hover:bg-slate-100 text-slate-800 rounded-xl text-xs font-bold transition disabled:opacity-50"
                        >
                          Mark Handled
                        </button>
                      )}
                    </div>
                  </div>
                </>
              ) : (
                <>
                  {justSent && (
                    <div
                      style={{ fontSize: metaSize }}
                      className="bg-emerald-50 border border-emerald-200 text-emerald-800 rounded-xl px-3 py-2 font-medium"
                    >
                      Sent to WhatsApp — card moved to <strong>Pending on Recipient</strong>. Type a quick follow-up below or click <strong>Done</strong>.
                    </div>
                  )}
                  <section className={compact ? "space-y-1.5" : "space-y-2"}>
                    <div className="flex items-center justify-between gap-2">
                      <label
                        htmlFor="drawer-followup"
                        style={{ fontSize: labelSize }}
                        className="font-bold uppercase tracking-wider text-slate-700"
                      >
                        Send Follow-up Message
                      </label>
                      {followUpFlash && (
                        <span style={{ fontSize: metaSize }} className="font-bold text-emerald-700">
                          Follow-up sent.
                        </span>
                      )}
                    </div>
                    <textarea
                      id="drawer-followup"
                      rows={compact ? 2 : 3}
                      value={followUp}
                      onChange={(e) => setFollowUp(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !e.shiftKey) {
                          e.preventDefault();
                          void sendFollowUpNow();
                        }
                      }}
                      style={bodyTextStyle}
                      placeholder="Type a follow-up WhatsApp message… (Enter to send, Shift+Enter for newline)"
                      className={`w-full bg-white border border-slate-300 rounded-xl text-slate-800 focus:outline-none focus:ring-2 focus:ring-emerald-500 font-medium shadow-sm ${
                        compact ? "p-2 leading-snug" : "p-2.5 leading-relaxed"
                      }`}
                    />
                  </section>
                  <div className="pt-1 flex flex-wrap items-center justify-between gap-2">
                    <button
                      onClick={onClose}
                      className="px-4 py-2 border border-slate-300 bg-white hover:bg-slate-100 rounded-xl text-slate-700 text-xs font-semibold transition"
                    >
                      Done
                    </button>
                    <div className="flex flex-wrap items-center gap-2">
                      {!hasActions && statusPill && (
                        <span
                          className={`text-xs font-bold px-3 py-1.5 rounded-full ${statusPill.className}`}
                        >
                          {statusPill.label}
                        </span>
                      )}
                      {canHandle && (
                        <button
                          disabled={busy}
                          onClick={() => run(onHandle)}
                          className="px-4 py-2.5 border border-slate-400 bg-white hover:bg-slate-100 text-slate-800 rounded-xl text-xs font-bold transition disabled:opacity-50"
                        >
                          Mark Handled
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={busy || !followUp.trim()}
                        onClick={() => void sendFollowUpNow()}
                        className="px-5 py-2.5 bg-emerald-600 hover:bg-emerald-700 disabled:bg-emerald-300 text-white rounded-xl text-xs font-bold shadow-md transition"
                      >
                        {busy ? "Sending…" : "Send Follow-up"}
                      </button>
                    </div>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      </aside>
    </>
  );
}
