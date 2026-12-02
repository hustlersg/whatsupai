"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { ChatMemorySummary, DashboardCard, ThreadMessage } from "@/lib/dashboard";
import ReviewDrawer from "@/components/ReviewDrawer";
import Card from "@/components/Card";

interface Props {
  actionNeeded: DashboardCard[];
  waitingOnClient: DashboardCard[];
  handled: DashboardCard[];
  dismissed: DashboardCard[];
  onChanged: () => void;
}

const ACTION_URGENCY_ORDER = (a: DashboardCard, b: DashboardCard) =>
  (b.urgencyScore ?? 0) - (a.urgencyScore ?? 0) || b.createdAt.localeCompare(a.createdAt);

function timeAgo(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

interface ColumnProps {
  title: string;
  dotClass: string;
  badge: "rose" | "slate";
  suffix?: string;
  cards: DashboardCard[];
  tone: "normal" | "muted";
  busyCardId: string | null;
  onOpen: (card: DashboardCard) => void;
  onQuickApprove: (card: DashboardCard, draftText: string) => void;
  onQuickDismiss: (card: DashboardCard) => void;
}

function Column({
  title,
  dotClass,
  badge,
  suffix,
  cards,
  tone,
  busyCardId,
  onOpen,
  onQuickApprove,
  onQuickDismiss,
}: ColumnProps) {
  return (
    <div
      className={`w-80 sm:w-96 flex-shrink-0 flex flex-col rounded-2xl border p-3 max-h-full ${
        tone === "muted"
          ? "bg-slate-200/50 border-slate-300/60 opacity-75 hover:opacity-100 transition"
          : "bg-slate-200/70 border-slate-300/80"
      }`}
    >
      <div className="flex items-center justify-between px-2 py-2 mb-2">
        <div className="flex items-center gap-2">
          <span className={`w-2.5 h-2.5 rounded-full ${dotClass}`} />
          <h2 className="font-bold text-sm text-slate-800">{title}</h2>
          <span
            className={`font-bold px-2 py-0.5 rounded-full text-xs ${
              badge === "rose" ? "bg-rose-100 text-rose-700" : "bg-slate-200 text-slate-700"
            }`}
          >
            {cards.length}
          </span>
        </div>
        {suffix && <span className="text-[11px] text-slate-500 font-medium">{suffix}</span>}
      </div>
      <div className="flex-1 overflow-y-auto space-y-3 pr-1">
        {cards.length === 0 && (
          <p className="text-xs text-slate-500 px-2 py-4 text-center">No cards</p>
        )}
        {cards.map((card) => {
          const cardKey = `${card.kind}-${card.triageId ?? card.conversationId}`;
          return (
            <Card
              key={cardKey}
              card={card}
              timeAgo={timeAgo}
              busy={busyCardId === (card.triageId ?? card.conversationId)}
              onOpen={onOpen}
              onQuickApprove={onQuickApprove}
              onQuickDismiss={onQuickDismiss}
            />
          );
        })}
      </div>
    </div>
  );
}

export default function KanbanBoard({
  actionNeeded,
  waitingOnClient,
  handled,
  dismissed,
  onChanged,
}: Props) {
  const [active, setActive] = useState<DashboardCard | null>(null);
  const activeConvRef = useRef<string | null>(null);
  const [thread, setThread] = useState<ThreadMessage[]>([]);
  const [threadLoading, setThreadLoading] = useState(false);
  const [memory, setMemory] = useState<ChatMemorySummary | null>(null);
  const [instanceContext, setInstanceContext] = useState("");
  const [actionError, setActionError] = useState<string | null>(null);
  const [busyCardId, setBusyCardId] = useState<string | null>(null);

  const openDrawer = useCallback((card: DashboardCard) => {
    setActive(card);
    activeConvRef.current = card.conversationId;
    setActionError(null);
    setThread([]);
    setThreadLoading(true);
    setMemory(card.memory ?? null);
    fetch(`/api/dashboard/thread?conversation_id=${encodeURIComponent(card.conversationId)}`)
      .then(async (res) => {
        if (!res.ok) throw new Error(`Thread fetch failed (${res.status})`);
        const body = (await res.json()) as {
          messages: ThreadMessage[];
          memory?: ChatMemorySummary | null;
          instanceContext?: string;
        };
        // Stale guard: a late response for card A must not overwrite card B.
        if (activeConvRef.current === card.conversationId) {
          setThread(body.messages);
          setMemory(body.memory ?? card.memory ?? null);
          if (typeof body.instanceContext === "string") {
            setInstanceContext(body.instanceContext);
          }
        }
      })
      .catch((e) => setActionError(e instanceof Error ? e.message : "Thread load failed"))
      .finally(() => setThreadLoading(false));
  }, []);

  // Esc closes the drawer.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { activeConvRef.current = null; setActive(null); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const closeDrawer = () => {
    activeConvRef.current = null;
    setActive(null);
  };

  const doAction = useCallback(
    async (card: DashboardCard, action: "approve" | "dismiss" | "handle", draftText?: string): Promise<void> => {
      setActionError(null);
      const cardKey = card.triageId ?? card.conversationId;
      setBusyCardId(cardKey);
      try {
        const res = await fetch("/api/triage-action", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(
            action === "handle"
              ? { action, conversationId: card.conversationId, triageId: card.triageId }
              : { action, triageId: card.triageId, draftText },
          ),
        });
        const body = (await res.json()) as { message?: string };
        if (!res.ok) throw new Error(body.message ?? `Action failed (${res.status})`);
        activeConvRef.current = null;
        setActive(null);
        onChanged();
      } catch (e) {
        setActionError(e instanceof Error ? e.message : "Action failed");
      } finally {
        setBusyCardId(null);
      }
    },
    [onChanged],
  );

  const handleQuickApprove = useCallback(
    (c: DashboardCard, draftText: string) => {
      void doAction(c, "approve", draftText);
    },
    [doAction],
  );

  const handleQuickDismiss = useCallback(
    (c: DashboardCard) => {
      void doAction(c, "dismiss");
    },
    [doAction],
  );

  return (
    <section className="flex-1 overflow-x-auto p-4 sm:p-6 flex flex-col gap-3">
      {actionError && !active && (
        <div className="bg-rose-50 border border-rose-200 text-rose-700 text-xs rounded-xl px-4 py-2.5 flex items-center justify-between">
          <span>{actionError}</span>
          <button
            type="button"
            onClick={() => setActionError(null)}
            className="font-bold px-2 hover:text-rose-900"
          >
            ✕
          </button>
        </div>
      )}
      <div className="flex-1 min-h-0 flex gap-4 sm:gap-6">
      <Column
        title="Action Needed (AI Draft Ready)"
        dotClass="bg-rose-500 animate-pulse"
        badge="rose"
        suffix="Urgency Order"
        cards={[...actionNeeded].sort(ACTION_URGENCY_ORDER)}
        tone="normal"
        busyCardId={busyCardId}
        onOpen={openDrawer}
        onQuickApprove={handleQuickApprove}
        onQuickDismiss={handleQuickDismiss}
      />
      <Column
        title="Waiting on Client"
        dotClass="bg-amber-400"
        badge="slate"
        suffix="WhatsApp Sent"
        cards={waitingOnClient}
        tone="normal"
        busyCardId={busyCardId}
        onOpen={openDrawer}
        onQuickApprove={handleQuickApprove}
        onQuickDismiss={handleQuickDismiss}
      />
      <Column
        title="Scheduled / Handled"
        dotClass="bg-slate-400"
        badge="slate"
        suffix="Resolved"
        cards={handled}
        tone="normal"
        busyCardId={busyCardId}
        onOpen={openDrawer}
        onQuickApprove={handleQuickApprove}
        onQuickDismiss={handleQuickDismiss}
      />
      <Column
        title="Spam / Auto-Dismissed"
        dotClass="bg-slate-400"
        badge="slate"
        cards={dismissed}
        tone="muted"
        busyCardId={busyCardId}
        onOpen={openDrawer}
        onQuickApprove={handleQuickApprove}
        onQuickDismiss={handleQuickDismiss}
      />
      </div>

      {active && (
        <ReviewDrawer
          card={active}
          thread={thread}
          threadLoading={threadLoading}
          memory={memory}
          instanceContext={instanceContext}
          onMemorySaved={(updated) => {
            setMemory(updated);
            onChanged();
          }}
          onRegenerated={(updatedCard, updatedMemory, updatedContext) => {
            setActive(updatedCard);
            setMemory(updatedMemory);
            setInstanceContext(updatedContext);
            onChanged();
          }}
          error={actionError}
          onClose={closeDrawer}
          onApprove={(draftText) => doAction(active, "approve", draftText)}
          onDismiss={() => doAction(active, "dismiss")}
          onHandle={() => doAction(active, "handle")}
        />
      )}
    </section>
  );
}