"use client";

import { useEffect, useState } from "react";
import type { DashboardCard, ThreadMessage } from "@/lib/dashboard";

interface Props {
  card: DashboardCard;
  thread: ThreadMessage[];
  threadLoading: boolean;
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