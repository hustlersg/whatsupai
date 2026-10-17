"use client";

import type { DashboardCard } from "@/lib/dashboard";

const URGENCY_LABELS: Record<number, string> = {
  5: "P5 Critical",
  4: "P4 Urgent",
  3: "P3 Normal",
  2: "P2 Low",
  1: "P1 Noise",
};

const ROLE_LABELS: Record<string, string> = {
  buyer: "Buyer",
  seller: "Seller",
  tenant: "Tenant",
  landlord: "Landlord",
  co_broke_agent: "Co-Broke Agent",
  unknown: "Unknown",
};

interface Props {
  card: DashboardCard;
  timeAgo: (iso: string) => string;
  onOpen: (card: DashboardCard) => void;
}

function urgencyBadge(score: number | null | undefined) {
  if (!score) return null;
  const cls =
    score >= 5
      ? "bg-rose-50 text-rose-700 border-rose-200"
      : score === 4
        ? "bg-amber-50 text-amber-700 border-amber-200"
        : "bg-slate-100 text-slate-600 border-slate-200";
  return (
    <span className={`text-[11px] font-bold px-2 py-0.5 rounded-lg border flex-shrink-0 ${cls}`}>
      {URGENCY_LABELS[score] ?? `P${score}`}
    </span>
  );
}

function roleBadge(role: string | null) {
  if (!role) return null;
  return (
    <span className="bg-blue-50 text-blue-700 text-[10px] font-semibold px-2 py-0.5 rounded-full border border-blue-200">
      {ROLE_LABELS[role] ?? role}
    </span>
  );
}

export default function Card({ card, timeAgo, onOpen }: Props) {
  const isTriage = card.kind === "triage";
  const isAction = isTriage && card.status === "pending_approval";
  const isDismissed = isTriage && card.status === "dismissed";
  const isWaiting = card.kind === "conversation" && card.status === "waiting_on_client";
  const isHandled = card.kind === "conversation" && card.status === "closed";

  return (
    <div
      onClick={() => onOpen(card)}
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
          <div className="flex items-center gap-2">
            <span className="font-bold text-slate-900 text-sm">{card.displayName ?? "Unknown"}</span>
            {roleBadge(card.senderRole)}
          </div>
          {card.phone && (
            <p className="text-xs text-slate-500 font-mono mt-0.5">{card.phone}</p>
          )}
        </div>
        {urgencyBadge(card.urgencyScore)}
      </div>

      {card.refTag && (
        <div className="mb-2.5 flex items-center gap-1.5">
          <span className="inline-flex items-center gap-1 text-[11px] bg-slate-100 text-slate-700 px-2 py-0.5 rounded font-mono border border-slate-200">
            Ref: #{card.refTag.replace(/^#/, "")}
          </span>
          <span className="text-[10px] text-slate-400">{timeAgo(card.createdAt)}</span>
        </div>
      )}

      {card.summary && (
        <div className="bg-slate-50 rounded-lg p-2.5 text-xs text-slate-700 border border-slate-100 mb-3">
          <p className="font-medium text-slate-800 line-clamp-2">
            <strong className="text-emerald-700">AI Summary:</strong> {card.summary}
          </p>
        </div>
      )}

      {isWaiting && (
        <div className="flex items-center justify-between text-[11px] text-emerald-700 font-medium bg-emerald-50 px-2 py-1.5 rounded-md border border-emerald-100">
          <span>Sent to WhatsApp</span>
          <span className="text-slate-400">{timeAgo(card.createdAt)}</span>
        </div>
      )}
      {isHandled && (
        <div className="text-[11px] text-slate-500">
          <span className="bg-emerald-100 text-emerald-800 font-semibold px-2 py-0.5 rounded-full">
            Handled
          </span>
        </div>
      )}
      {isDismissed && card.summary && (
        <p className="text-slate-500 italic text-[11px] line-clamp-2">{card.summary}</p>
      )}

      {isAction && (
        <div className="flex items-center justify-between pt-2 border-t border-slate-100 text-xs">
          <span className="text-slate-400 text-[11px]">{card.category ?? "—"}</span>
          <button
            onClick={(e) => {
              e.stopPropagation();
              onOpen(card);
            }}
            className="bg-emerald-600 hover:bg-emerald-700 text-white font-semibold px-3 py-1.5 rounded-lg shadow-sm transition"
          >
            Approve &amp; Send
          </button>
        </div>
      )}
    </div>
  );
}