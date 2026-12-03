"use client";

import { ROLE_LABELS, URGENCY_LABELS, type DashboardCard } from "@/lib/dashboard";

interface Props {
  card: DashboardCard;
  timeAgo: (iso: string) => string;
  fontSize?: number;
  busy?: boolean;
  onOpen: (card: DashboardCard) => void;
  onQuickApprove?: (card: DashboardCard, draftText: string) => void;
  onQuickDismiss?: (card: DashboardCard) => void;
}

function urgencyBadge(score: number | null | undefined, metaSize: number) {
  if (!score) return null;
  const cls =
    score >= 5
      ? "bg-rose-50 text-rose-700 border-rose-200"
      : score === 4
        ? "bg-amber-50 text-amber-700 border-amber-200"
        : "bg-slate-100 text-slate-600 border-slate-200";
  return (
    <span
      style={{ fontSize: `${metaSize}px` }}
      className={`font-bold px-2 py-0.5 rounded-lg border flex-shrink-0 ${cls}`}
    >
      {URGENCY_LABELS[score] ?? `P${score}`}
    </span>
  );
}

function roleBadge(role: string | null, metaSize: number) {
  if (!role || role === "unknown") return null;
  return (
    <span
      style={{ fontSize: `${metaSize}px` }}
      className="bg-blue-50 text-blue-700 font-semibold px-2 py-0.5 rounded-full border border-blue-200"
    >
      {ROLE_LABELS[role] ?? role}
    </span>
  );
}

export default function Card({
  card,
  timeAgo,
  fontSize = 13,
  busy = false,
  onOpen,
  onQuickApprove,
  onQuickDismiss,
}: Props) {
  const titleSize = fontSize + 1;
  const subSize = Math.max(10, fontSize - 1);
  const metaSize = Math.max(10, fontSize - 2);
  const isTriage = card.kind === "triage";
  const isAction = isTriage && card.status === "pending_approval";
  const isDismissed = isTriage && card.status === "dismissed";
  const isWaiting = card.kind === "conversation" && card.status === "waiting_on_client";
  const isHandled = card.kind === "conversation" && card.status === "closed";

  const primaryOption = card.draftOptions?.[0];
  const proposedReply = (card.draftReply ?? primaryOption?.text ?? "").trim();
  const proposedLabel = primaryOption?.label || "Suggested";
  const memorySummary = card.memory?.summary?.trim() || "";
  const triageSummary = card.summary?.trim() || "";
  const contextSummary =
    memorySummary && memorySummary !== triageSummary ? memorySummary : triageSummary;
  const latestInbound = card.rawMessage?.trim() || "";

  return (
    <div
      onClick={() => onOpen(card)}
      style={{ fontSize: `${fontSize}px` }}
      className={`bg-white rounded-xl p-4 border shadow-sm hover:shadow-md transition-all cursor-pointer hover:border-emerald-500 ${
        isDismissed
          ? "bg-white/70 border-slate-200"
          : isHandled
            ? "bg-white/80 border-slate-200 opacity-85"
            : isAction
              ? "border-2 border-rose-200"
              : "border-slate-200"
      }`}
    >
      <div className="flex items-start justify-between mb-2 gap-2">
        <div>
          <div className="flex items-center gap-2 flex-wrap">
            <span style={{ fontSize: `${titleSize}px` }} className="font-bold text-slate-900">
              {card.displayName ?? "Unknown"}
            </span>
            {roleBadge(card.senderRole, metaSize)}
          </div>
          {card.phone && (
            <p style={{ fontSize: `${subSize}px` }} className="text-slate-500 font-mono mt-0.5">
              {card.phone}
            </p>
          )}
        </div>
        {urgencyBadge(card.urgencyScore, metaSize)}
      </div>

      <div className="mb-2.5 flex items-center gap-1.5 flex-wrap">
        {card.refTag && (
          <span
            style={{ fontSize: `${metaSize}px` }}
            className="inline-flex items-center gap-1 bg-slate-100 text-slate-700 px-2 py-0.5 rounded font-mono border border-slate-200"
          >
            Ref: #{card.refTag.replace(/^#/, "")}
          </span>
        )}
        <span style={{ fontSize: `${metaSize}px` }} className="text-slate-400">
          {timeAgo(card.createdAt)}
        </span>
      </div>

      {(contextSummary || latestInbound) && (
        <div className="bg-slate-50 rounded-lg p-2.5 text-slate-700 border border-slate-100 mb-2.5 space-y-1.5">
          {contextSummary && (
            <p className="font-medium text-slate-800 line-clamp-3 leading-snug">
              <strong className="text-slate-700">Context:</strong> {contextSummary}
            </p>
          )}
          {latestInbound && latestInbound !== contextSummary && (
            <p
              style={{ fontSize: `${subSize}px` }}
              className="text-slate-600 line-clamp-2 border-t border-slate-200/70 pt-1"
            >
              <strong className="text-slate-500">Latest msg:</strong> &ldquo;{latestInbound}&rdquo;
            </p>
          )}
        </div>
      )}

      {isAction && (
        <div className="bg-emerald-50/70 rounded-lg p-2.5 text-slate-800 border border-emerald-200/80 mb-3">
          <p
            style={{ fontSize: `${metaSize}px` }}
            className="font-bold uppercase tracking-wider text-emerald-800 mb-1"
          >
            Proposed Reply ({proposedLabel})
          </p>
          {proposedReply ? (
            <p className="whitespace-pre-wrap text-slate-800 leading-relaxed line-clamp-5">
              {proposedReply}
            </p>
          ) : (
            <p className="italic text-slate-500">(No reply — dismiss)</p>
          )}
        </div>
      )}

      {isWaiting && (
        <div
          style={{ fontSize: `${subSize}px` }}
          className="flex items-center justify-between text-emerald-700 font-medium bg-emerald-50 px-2 py-1.5 rounded-md border border-emerald-100"
        >
          <span>Sent to WhatsApp</span>
          <span className="text-slate-400">{timeAgo(card.createdAt)}</span>
        </div>
      )}
      {isHandled && (
        <div style={{ fontSize: `${subSize}px` }} className="text-slate-500">
          <span className="bg-emerald-100 text-emerald-800 font-semibold px-2 py-0.5 rounded-full">
            Handled
          </span>
        </div>
      )}
      {isDismissed && card.summary && (
        <p style={{ fontSize: `${subSize}px` }} className="text-slate-500 italic line-clamp-2">
          {card.summary}
        </p>
      )}

      {isAction && (
        <div
          style={{ fontSize: `${subSize}px` }}
          className="flex items-center justify-between gap-2 pt-2 border-t border-slate-100"
        >
          <span style={{ fontSize: `${metaSize}px` }} className="text-slate-400 truncate">
            {card.category ?? "—"}
          </span>
          <div className="flex items-center gap-1.5 flex-shrink-0">
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onOpen(card);
              }}
              className="border border-slate-300 hover:bg-slate-100 text-slate-700 font-semibold px-2.5 py-1.5 rounded-lg transition"
            >
              Review
            </button>
            {proposedReply ? (
              <button
                type="button"
                disabled={busy}
                onClick={(e) => {
                  e.stopPropagation();
                  if (onQuickApprove) onQuickApprove(card, proposedReply);
                  else onOpen(card);
                }}
                className="bg-emerald-600 hover:bg-emerald-700 disabled:bg-emerald-300 text-white font-semibold px-3 py-1.5 rounded-lg shadow-sm transition"
              >
                {busy ? "Sending…" : "Approve & Send"}
              </button>
            ) : (
              <button
                type="button"
                disabled={busy}
                onClick={(e) => {
                  e.stopPropagation();
                  if (onQuickDismiss) onQuickDismiss(card);
                  else onOpen(card);
                }}
                className="bg-slate-700 hover:bg-slate-800 disabled:bg-slate-300 text-white font-semibold px-3 py-1.5 rounded-lg shadow-sm transition"
              >
                {busy ? "Working…" : "Dismiss"}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
