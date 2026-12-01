"use client";

import { useEffect, useState } from "react";
import type { ChatMemorySummary, DashboardCard, ThreadMessage } from "@/lib/dashboard";

interface Props {
  card: DashboardCard;
  thread: ThreadMessage[];
  threadLoading: boolean;
  memory: ChatMemorySummary | null;
  /** Called after a successful PUT /api/memory with the persisted memory. */
  onMemorySaved: (memory: ChatMemorySummary) => void | Promise<void>;
  error: string | null;
  onClose: () => void;
  onApprove: (draftText: string) => void | Promise<void>;
  onDismiss: () => void | Promise<void>;
  onHandle: () => void | Promise<void>;
}

/** Footer pill labels for cards whose actions are no longer available. */
const STATUS_PILLS: Record<string, { label: string; className: string }> = {
  approved: { label: "Approved — sent via WhatsApp", className: "bg-emerald-100 text-emerald-800" },
  dismissed: { label: "Dismissed", className: "bg-slate-200 text-slate-600" },
  superseded: { label: "Superseded by a newer message", className: "bg-slate-200 text-slate-600" },
  closed: { label: "Handled", className: "bg-emerald-100 text-emerald-800" },
};

function entityPills(entities: Record<string, unknown> | null | undefined) {
  if (!entities || typeof entities !== "object") return null;
  const entries = Object.entries(entities).filter(
    ([, v]) => v !== null && v !== undefined && v !== "",
  );
  if (entries.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-1.5 mt-1">
      {entries.map(([key, value]) => (
        <span
          key={key}
          className="bg-white border border-slate-200 text-slate-800 px-2 py-0.5 rounded-md font-medium"
        >
          {key}: {String(value)}
        </span>
      ))}
    </div>
  );
}

export default function ReviewDrawer({
  card,
  thread,
  threadLoading,
  memory,
  onMemorySaved,
  error,
  onClose,
  onApprove,
  onDismiss,
  onHandle,
}: Props) {
  const [draft, setDraft] = useState(card.draftReply ?? card.draftOptions?.[0]?.text ?? "");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setDraft(card.draftReply ?? card.draftOptions?.[0]?.text ?? "");
    setBusy(false);
  }, [card]);

  // Await the callback so `busy` only clears when the action truly finished
  // (success or failure) — a send failure keeps the drawer open with the
  // buttons re-enabled and the error shown.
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

  // Re-sync the edit form whenever the memory snapshot changes (drawer open,
  // thread fetch, or a successful save).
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

  // A different card always clears the saved flash and edit mode.
  useEffect(() => {
    setMemorySavedFlash(false);
    setMemoryEditing(false);
  }, [card]);

  const memoryFactEntries = Object.entries(memory?.facts ?? {}).filter(
    ([key, value]) => key.trim() && String(value).trim(),
  );
  const memoryEmpty =
    !memory ||
    (!memory.summary.trim() &&
      memoryFactEntries.length === 0 &&
      !memory.open_commitments.trim() &&
      !memory.tone.trim());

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

  const saveMemory = async (): Promise<void> => {
    if (memoryBusy) return;
    setMemoryBusy(true);
    setMemoryError(null);
    try {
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
      setMemoryEditing(false);
      setMemorySavedFlash(true);
      window.setTimeout(() => setMemorySavedFlash(false), 2500);
      await onMemorySaved(body.memory);
    } catch (e) {
      setMemoryError(e instanceof Error ? e.message : "Memory save failed");
    } finally {
      setMemoryBusy(false);
    }
  };

  return (
    <>
      <div
        onClick={onClose}
        className="fixed inset-0 bg-slate-900/40 backdrop-blur-sm z-40 transition-opacity"
      />
      <aside className="fixed right-0 top-0 bottom-0 w-full sm:w-[580px] bg-white shadow-2xl z-50 flex flex-col border-l border-slate-200">
        {/* Header */}
        <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between bg-slate-50 flex-shrink-0">
          <div>
            <div className="flex items-center gap-2">
              <h3 className="font-bold text-base text-slate-900">{card.displayName ?? "Unknown"}</h3>
              {card.senderRole && (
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
          <button
            onClick={onClose}
            className="p-2 hover:bg-slate-200 rounded-lg text-slate-500 transition"
            aria-label="Close"
          >
            ✕
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-6 space-y-6 text-sm">
          {error && (
            <div className="bg-rose-50 border border-rose-200 text-rose-700 text-xs rounded-xl p-3">
              {error}
            </div>
          )}

          {/* Chat history */}
          <section>
            <span className="text-xs font-bold uppercase tracking-wider text-slate-500 flex items-center gap-1.5 mb-2">
              WhatsApp Message History
            </span>
            <div className="bg-emerald-50/70 border border-emerald-200 rounded-xl p-3.5 space-y-2">
              {threadLoading ? (
                <p className="text-xs text-slate-500">Loading thread…</p>
              ) : thread.length === 0 ? (
                <p className="text-xs text-slate-500 italic">No messages recorded.</p>
              ) : (
                thread.map((m, i) => (
                  <div
                    key={i}
                    className={`max-w-[85%] p-2.5 rounded-lg text-xs leading-relaxed border ${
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
                        className={`text-[11px] italic mb-1 ${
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
                        className={`text-[11px] italic mb-1 ${
                          m.direction === "inbound" ? "text-slate-400" : "text-emerald-100"
                        }`}
                      >
                        {m.media.available ? "[voice preview disabled]" : "[voice note expired by retention]"}
                      </p>
                    )}
                    <p className="whitespace-pre-wrap">{m.content}</p>
                    <p
                      className={`text-[10px] mt-1 ${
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

          {/* Per-chat mini-memory (Stage 1) */}
          <section>
            <div className="flex items-center justify-between mb-2">
              <div className="flex items-center gap-2">
                <span className="text-xs font-bold uppercase tracking-wider text-slate-500 flex items-center gap-1.5">
                  Per-Chat Mini-Memory
                </span>
                {memorySavedFlash && (
                  <span className="text-[11px] font-bold text-emerald-700">Saved.</span>
                )}
              </div>
              <button
                type="button"
                onClick={() => (memoryEditing ? cancelMemoryEdit() : setMemoryEditing(true))}
                className="text-[11px] font-semibold px-2 py-1 rounded-lg border border-slate-300 bg-white text-slate-600 hover:border-indigo-400 hover:text-indigo-700 transition"
              >
                {memoryEditing ? "Cancel Edit" : "Edit Notes"}
              </button>
            </div>
            <div className="bg-indigo-50/60 border border-indigo-200 rounded-xl p-4 space-y-2.5 text-xs">
              {memoryEditing ? (
                <div className="space-y-3">
                  <div>
                    <label htmlFor="memory-summary" className="text-slate-400 text-[11px] block font-semibold">
                      Summary
                    </label>
                    <textarea
                      id="memory-summary"
                      rows={2}
                      value={memSummary}
                      onChange={(e) => setMemSummary(e.target.value)}
                      className="mt-1 w-full bg-white border border-slate-300 rounded-lg p-2 text-xs text-slate-800 focus:outline-none focus:ring-2 focus:ring-indigo-400"
                    />
                  </div>
                  <div>
                    <label htmlFor="memory-tone" className="text-slate-400 text-[11px] block font-semibold">
                      Tone
                    </label>
                    <input
                      id="memory-tone"
                      value={memTone}
                      onChange={(e) => setMemTone(e.target.value)}
                      placeholder="direct / warm / urgent…"
                      className="mt-1 w-full bg-white border border-slate-300 rounded-lg p-2 text-xs text-slate-800 focus:outline-none focus:ring-2 focus:ring-indigo-400"
                    />
                  </div>
                  <div>
                    <label htmlFor="memory-commitments" className="text-slate-400 text-[11px] block font-semibold">
                      Open Commitments
                    </label>
                    <textarea
                      id="memory-commitments"
                      rows={2}
                      value={memCommitments}
                      onChange={(e) => setMemCommitments(e.target.value)}
                      placeholder="e.g. send floor plan; confirm Sat 3pm viewing"
                      className="mt-1 w-full bg-white border border-slate-300 rounded-lg p-2 text-xs text-slate-800 focus:outline-none focus:ring-2 focus:ring-indigo-400"
                    />
                  </div>
                  <div>
                    <span className="text-slate-400 text-[11px] block font-semibold">Facts (key: value)</span>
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
                            placeholder="key"
                            className="w-1/3 bg-white border border-slate-300 rounded-lg p-1.5 text-[11px] text-slate-800 focus:outline-none focus:ring-2 focus:ring-indigo-400"
                          />
                          <input
                            value={row.value}
                            onChange={(e) =>
                              setMemFacts((rows) =>
                                rows.map((r, j) => (j === i ? { ...r, value: e.target.value } : r)),
                              )
                            }
                            placeholder="value"
                            className="flex-1 bg-white border border-slate-300 rounded-lg p-1.5 text-[11px] text-slate-800 focus:outline-none focus:ring-2 focus:ring-indigo-400"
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
                        className="text-[11px] font-semibold text-indigo-700 hover:text-indigo-900"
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
                      className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-[11px] font-bold transition disabled:opacity-50"
                    >
                      {memoryBusy ? "Saving…" : "Save Memory"}
                    </button>
                    <button
                      type="button"
                      disabled={memoryBusy}
                      onClick={cancelMemoryEdit}
                      className="px-3 py-1.5 border border-slate-300 hover:bg-slate-100 text-slate-600 rounded-lg text-[11px] font-semibold transition disabled:opacity-50"
                    >
                      Discard
                    </button>
                  </div>
                </div>
              ) : memoryEmpty ? (
                <p className="text-slate-500 italic">No memory notes yet.</p>
              ) : (
                <div className="space-y-2">
                  {memory?.summary?.trim() && (
                    <div>
                      <span className="text-slate-400 text-[11px] block">Summary:</span>
                      <p className="font-medium text-slate-800 mt-0.5">{memory.summary}</p>
                    </div>
                  )}
                  {memoryFactEntries.length > 0 && (
                    <div>
                      <span className="text-slate-400 text-[11px] block">Facts:</span>
                      <div className="flex flex-wrap gap-1.5 mt-1">
                        {memoryFactEntries.map(([key, value]) => (
                          <span
                            key={key}
                            className="bg-white border border-indigo-200 text-slate-800 px-2 py-0.5 rounded-md font-medium"
                          >
                            {key}: {String(value)}
                          </span>
                        ))}
                      </div>
                    </div>
                  )}
                  {memory?.open_commitments?.trim() && (
                    <div>
                      <span className="text-slate-400 text-[11px] block">Open commitments:</span>
                      <p className="font-medium text-slate-800 mt-0.5">{memory.open_commitments}</p>
                    </div>
                  )}
                  {memory?.tone?.trim() && (
                    <div>
                      <span className="text-slate-400 text-[11px] block">Tone:</span>
                      <span className="inline-block bg-white border border-indigo-200 text-slate-800 px-2 py-0.5 rounded-md font-medium mt-0.5">
                        {memory.tone}
                      </span>
                    </div>
                  )}
                </div>
              )}
            </div>
          </section>

          {/* Structured triage */}
          <section>
            <span className="text-xs font-bold uppercase tracking-wider text-slate-500 flex items-center gap-1.5 mb-2">
              Structured AI Triage Extraction
            </span>
            <div className="bg-slate-50 rounded-xl p-4 border border-slate-200 space-y-3 text-xs">
              <div>
                <span className="text-slate-400 text-[11px] block">
                  Extracted Entities {card.category ? `(category: ${card.category})` : ""}:
                </span>
                {entityPills(card.entities) ?? (
                  <p className="text-slate-500 italic mt-1">None extracted.</p>
                )}
              </div>
              {card.summary && (
                <div>
                  <span className="text-slate-400 text-[11px] block">Summary:</span>
                  <p className="font-medium text-slate-800 mt-0.5">{card.summary}</p>
                </div>
              )}
              {card.recommendedAction && (
                <div>
                  <span className="text-slate-400 text-[11px] block">Recommended Action:</span>
                  <p className="font-semibold text-slate-800 mt-0.5">{card.recommendedAction}</p>
                </div>
              )}
            </div>
          </section>

          {/* Draft */}
          <section className="space-y-2">
            <label
              htmlFor="drawer-draft"
              className="text-xs font-bold uppercase tracking-wider text-slate-700 flex items-center gap-1.5"
            >
              Suggested WhatsApp Draft Reply (editable)
            </label>
            {draftOptions.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {draftOptions.map((opt, i) => {
                  const selected = draft === opt.text;
                  return (
                    <button
                      key={`${opt.label}-${i}`}
                      type="button"
                      title={opt.text || "(no reply — dismiss)"}
                      onClick={() => setDraft(opt.text)}
                      className={`flex items-center gap-1.5 max-w-full px-2.5 py-1 rounded-full border text-xs font-semibold transition ${
                        selected
                          ? "bg-emerald-600 border-emerald-600 text-white shadow-sm"
                          : "bg-white border-slate-300 text-slate-700 hover:border-emerald-400 hover:text-emerald-700"
                      }`}
                    >
                      <span>{opt.label}</span>
                      <span
                        className={`max-w-[200px] truncate font-normal ${
                          selected ? "text-emerald-100" : "text-slate-400"
                        }`}
                      >
                        {opt.text ? opt.text.slice(0, 60) : "(no reply)"}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
            <textarea
              id="drawer-draft"
              rows={4}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              className="w-full bg-white border border-slate-300 rounded-xl p-3 text-xs text-slate-800 focus:outline-none focus:ring-2 focus:ring-emerald-500 font-medium leading-relaxed shadow-sm"
            />
          </section>
        </div>

        {/* Footer */}
        <div className="p-4 bg-slate-50 border-t border-slate-200 flex items-center justify-between flex-shrink-0">
          <button
            onClick={onClose}
            className="px-4 py-2 border border-slate-300 hover:bg-slate-200 rounded-xl text-slate-700 text-xs font-semibold transition"
          >
            Cancel
          </button>
          <div className="flex items-center gap-2">
            {!hasActions && statusPill && (
              <span
                className={`text-xs font-bold px-3 py-1.5 rounded-full ${statusPill.className}`}
              >
                {statusPill.label}
              </span>
            )}
            {canApproveOrDismiss && (
              <>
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
              </>
            )}
            {canHandle && (
              <button
                disabled={busy}
                onClick={() => run(onHandle)}
                className="px-4 py-2.5 border border-slate-400 hover:bg-slate-200 text-slate-800 rounded-xl text-xs font-bold transition disabled:opacity-50"
              >
                Mark Handled
              </button>
            )}
          </div>
        </div>
      </aside>
    </>
  );
}