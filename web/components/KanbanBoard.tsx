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
  resetWidthsTick?: number;
  onCustomWidthsChange?: (hasCustom: boolean) => void;
}

const ACTION_URGENCY_ORDER = (a: DashboardCard, b: DashboardCard) =>
  (b.urgencyScore ?? 0) - (a.urgencyScore ?? 0) || b.createdAt.localeCompare(a.createdAt);

type ColumnId = "action" | "pending" | "handled" | "dismissed";
const COL_WIDTHS_KEY = "whatsupai.kanban.colWidths";
const DEFAULT_COL_WIDTH = 384;
const MIN_COL_WIDTH = 260;
const MAX_COL_WIDTH = 720;

function clampColWidth(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_COL_WIDTH;
  return Math.round(Math.min(MAX_COL_WIDTH, Math.max(MIN_COL_WIDTH, value)));
}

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
  id: ColumnId;
  title: string;
  dotClass: string;
  badge: "rose" | "slate";
  suffix?: string;
  headerAction?: React.ReactNode;
  cards: DashboardCard[];
  tone: "normal" | "muted";
  width: number;
  busyCardId: string | null;
  onResizeWidth: (id: ColumnId, width: number, persist: boolean) => void;
  onOpen: (card: DashboardCard) => void;
  onQuickApprove: (card: DashboardCard, draftText: string) => void;
  onQuickDismiss: (card: DashboardCard) => void;
}

function Column({
  id,
  title,
  dotClass,
  badge,
  suffix,
  headerAction,
  cards,
  tone,
  width,
  busyCardId,
  onResizeWidth,
  onOpen,
  onQuickApprove,
  onQuickDismiss,
}: ColumnProps) {
  const [resizing, setResizing] = useState(false);

  const startResize = (e: React.MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    setResizing(true);
    const startX = e.clientX;
    const startWidth = width;
    const prevSelect = document.body.style.userSelect;
    document.body.style.userSelect = "none";
    let latestWidth = startWidth;

    const onMove = (ev: MouseEvent) => {
      latestWidth = clampColWidth(startWidth + (ev.clientX - startX));
      onResizeWidth(id, latestWidth, false);
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      document.body.style.userSelect = prevSelect;
      setResizing(false);
      onResizeWidth(id, latestWidth, true);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  return (
    <div
      style={{ "--col-width": `${width}px` } as React.CSSProperties}
      className={`w-80 sm:w-[var(--col-width)] flex-shrink-0 flex flex-col rounded-2xl border p-3 max-h-full relative ${
        tone === "muted"
          ? "bg-slate-200/50 border-slate-300/60 opacity-75 hover:opacity-100 transition"
          : "bg-slate-200/70 border-slate-300/80"
      }`}
    >
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={`Resize ${title} column width`}
        title="Drag left or right to resize column width (double-click to reset)"
        onMouseDown={startResize}
        onDoubleClick={() => onResizeWidth(id, DEFAULT_COL_WIDTH, true)}
        className={`hidden sm:block absolute right-0 top-3 bottom-3 w-2 -mr-1 cursor-ew-resize z-10 rounded-full transition-colors ${
          resizing ? "bg-emerald-500/60" : "hover:bg-emerald-400/50"
        }`}
      />
      <div className="flex items-center justify-between px-2 py-2 mb-2 gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <span className={`w-2.5 h-2.5 rounded-full flex-shrink-0 ${dotClass}`} />
          <h2 className="font-bold text-sm text-slate-800 truncate">{title}</h2>
          <span
            className={`font-bold px-2 py-0.5 rounded-full text-xs flex-shrink-0 ${
              badge === "rose" ? "bg-rose-100 text-rose-700" : "bg-slate-200 text-slate-700"
            }`}
          >
            {cards.length}
          </span>
        </div>
        {(suffix || headerAction) && (
          <div className="flex items-center gap-1.5 flex-shrink-0">
            {suffix && <span className="text-[11px] text-slate-500 font-medium">{suffix}</span>}
            {headerAction}
          </div>
        )}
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
  resetWidthsTick = 0,
  onCustomWidthsChange,
}: Props) {
  const [active, setActive] = useState<DashboardCard | null>(null);
  const activeConvRef = useRef<string | null>(null);
  const [thread, setThread] = useState<ThreadMessage[]>([]);
  const [threadLoading, setThreadLoading] = useState(false);
  const [memory, setMemory] = useState<ChatMemorySummary | null>(null);
  const [instanceContext, setInstanceContext] = useState("");
  const [actionError, setActionError] = useState<string | null>(null);
  const [justSent, setJustSent] = useState(false);
  const [busyCardId, setBusyCardId] = useState<string | null>(null);
  const [bulkProgress, setBulkProgress] = useState<{ done: number; total: number } | null>(null);
  const [bulkWarning, setBulkWarning] = useState<string | null>(null);
  const bulkCancelRef = useRef(false);
  const [colWidths, setColWidths] = useState<Record<ColumnId, number>>({
    action: DEFAULT_COL_WIDTH,
    pending: DEFAULT_COL_WIDTH,
    handled: DEFAULT_COL_WIDTH,
    dismissed: DEFAULT_COL_WIDTH,
  });

  useEffect(() => {
    try {
      const raw = window.localStorage.getItem(COL_WIDTHS_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as Partial<Record<ColumnId, unknown>>;
      setColWidths((prev) => ({
        action: typeof parsed.action === "number" ? clampColWidth(parsed.action) : prev.action,
        pending: typeof parsed.pending === "number" ? clampColWidth(parsed.pending) : prev.pending,
        handled: typeof parsed.handled === "number" ? clampColWidth(parsed.handled) : prev.handled,
        dismissed: typeof parsed.dismissed === "number" ? clampColWidth(parsed.dismissed) : prev.dismissed,
      }));
    } catch {
      // Ignore storage errors in restricted contexts.
    }
  }, []);

  const handleResizeWidth = useCallback((id: ColumnId, width: number, persist: boolean) => {
    const clamped = clampColWidth(width);
    setColWidths((prev) => {
      const next = { ...prev, [id]: clamped };
      if (persist) {
        try {
          window.localStorage.setItem(COL_WIDTHS_KEY, JSON.stringify(next));
        } catch {}
      }
      return next;
    });
  }, []);

  useEffect(() => {
    if (resetWidthsTick <= 0) return;
    setColWidths({
      action: DEFAULT_COL_WIDTH,
      pending: DEFAULT_COL_WIDTH,
      handled: DEFAULT_COL_WIDTH,
      dismissed: DEFAULT_COL_WIDTH,
    });
    try {
      window.localStorage.removeItem(COL_WIDTHS_KEY);
    } catch {}
  }, [resetWidthsTick]);

  const hasCustomWidths = Object.values(colWidths).some((w) => w !== DEFAULT_COL_WIDTH);

  useEffect(() => {
    onCustomWidthsChange?.(hasCustomWidths);
  }, [hasCustomWidths, onCustomWidthsChange]);

  const openDrawer = useCallback((card: DashboardCard) => {
    setActive(card);
    activeConvRef.current = card.conversationId;
    setActionError(null);
    setJustSent(false);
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
      if (e.key === "Escape") {
        activeConvRef.current = null;
        setActive(null);
        setJustSent(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const closeDrawer = () => {
    activeConvRef.current = null;
    setActive(null);
    setJustSent(false);
  };

  const doAction = useCallback(
    async (
      card: DashboardCard,
      action: "approve" | "dismiss" | "handle",
      draftText?: string,
      opts?: { keepOpen?: boolean },
    ): Promise<void> => {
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
        if (action === "approve" && opts?.keepOpen) {
          const sentText = (draftText ?? card.draftReply ?? "").trim();
          if (sentText) {
            setThread((prev) => [
              ...prev,
              {
                direction: "outbound",
                content: sentText,
                created_at: new Date().toISOString(),
                senderName: null,
                media: null,
              },
            ]);
          }
          setActive((prev) =>
            prev && prev.conversationId === card.conversationId
              ? { ...prev, kind: "conversation", status: "waiting_on_client" }
              : prev,
          );
          setJustSent(true);
          onChanged();
          return;
        }
        activeConvRef.current = null;
        setActive(null);
        setJustSent(false);
        onChanged();
      } catch (e) {
        setActionError(e instanceof Error ? e.message : "Action failed");
      } finally {
        setBusyCardId(null);
      }
    },
    [onChanged],
  );

  const sendFollowUp = useCallback(
    async (conversationId: string, text: string): Promise<boolean> => {
      setActionError(null);
      try {
        const res = await fetch("/api/chats/send", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ conversationId, text }),
        });
        const body = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          message?: ThreadMessage | string;
        };
        if (!res.ok || !body.ok) {
          throw new Error(
            typeof body.message === "string" ? body.message : `Send failed (${res.status})`,
          );
        }
        const appended: ThreadMessage =
          body.message && typeof body.message === "object"
            ? body.message
            : {
                direction: "outbound",
                content: text,
                created_at: new Date().toISOString(),
                senderName: null,
                media: null,
              };
        setThread((prev) => [...prev, appended]);
        onChanged();
        return true;
      } catch (e) {
        setActionError(e instanceof Error ? e.message : "Follow-up send failed");
        return false;
      }
    },
    [onChanged],
  );

  const refreshAllPendingAi = useCallback(async () => {
    if (bulkProgress) {
      bulkCancelRef.current = true;
      return;
    }
    const targets = [...actionNeeded].sort(ACTION_URGENCY_ORDER);
    if (targets.length === 0) return;
    bulkCancelRef.current = false;
    setBulkWarning(null);
    setBulkProgress({ done: 0, total: targets.length });
    const warnings: string[] = [];
    try {
      for (let i = 0; i < targets.length; i++) {
        if (bulkCancelRef.current) break;
        const card = targets[i];
        try {
          const res = await fetch("/api/triage/regenerate", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              conversationId: card.conversationId,
              triageId: card.triageId,
            }),
          });
          const body = (await res.json().catch(() => ({}))) as {
            ok?: boolean;
            warning?: string;
            message?: string;
          };
          if (!res.ok || !body.ok) {
            warnings.push(`${card.displayName ?? card.conversationId}: ${body.message ?? `HTTP ${res.status}`}`);
          } else if (body.warning) {
            warnings.push(`${card.displayName ?? card.conversationId}: ${body.warning}`);
          }
        } catch (e) {
          warnings.push(
            `${card.displayName ?? card.conversationId}: ${e instanceof Error ? e.message : "failed"}`,
          );
        }
        setBulkProgress({ done: i + 1, total: targets.length });
        onChanged();
      }
      if (warnings.length > 0) {
        setBulkWarning(
          `Some cards fell back or failed during Refresh AI (${warnings.length}/${targets.length}): ${warnings[0]}`,
        );
      }
    } finally {
      setBulkProgress(null);
      bulkCancelRef.current = false;
    }
  }, [actionNeeded, bulkProgress, onChanged]);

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
      {bulkWarning && (
        <div className="bg-amber-50 border border-amber-200 text-amber-800 text-xs rounded-xl px-4 py-2.5 flex items-center justify-between">
          <span>{bulkWarning}</span>
          <button
            type="button"
            onClick={() => setBulkWarning(null)}
            className="font-bold px-2 hover:text-amber-950"
          >
            ✕
          </button>
        </div>
      )}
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
        id="action"
        title="Action Needed (AI Draft Ready)"
        dotClass="bg-rose-500 animate-pulse"
        badge="rose"
        suffix="Urgency Order"
        headerAction={
          actionNeeded.length > 0 ? (
            <button
              type="button"
              onClick={() => void refreshAllPendingAi()}
              title="Re-run Stage 1 + Stage 2 AI sequentially across all Action Needed cards to refresh urgency order and drafts"
              className={`px-2 py-0.5 rounded-md text-[10px] font-bold border transition ${
                bulkProgress
                  ? "bg-amber-50 border-amber-300 text-amber-800 hover:bg-amber-100"
                  : "bg-white border-slate-300 text-slate-700 hover:border-emerald-500 hover:text-emerald-700"
              }`}
            >
              {bulkProgress ? `Refreshing ${bulkProgress.done}/${bulkProgress.total} · Stop` : "Refresh AI"}
            </button>
          ) : null
        }
        cards={[...actionNeeded].sort(ACTION_URGENCY_ORDER)}
        tone="normal"
        width={colWidths.action}
        busyCardId={busyCardId}
        onResizeWidth={handleResizeWidth}
        onOpen={openDrawer}
        onQuickApprove={handleQuickApprove}
        onQuickDismiss={handleQuickDismiss}
      />
      <Column
        id="pending"
        title="Pending on Recipient"
        dotClass="bg-amber-400"
        badge="slate"
        suffix="WhatsApp Sent"
        cards={waitingOnClient}
        tone="normal"
        width={colWidths.pending}
        busyCardId={busyCardId}
        onResizeWidth={handleResizeWidth}
        onOpen={openDrawer}
        onQuickApprove={handleQuickApprove}
        onQuickDismiss={handleQuickDismiss}
      />
      <Column
        id="handled"
        title="Scheduled / Handled"
        dotClass="bg-slate-400"
        badge="slate"
        suffix="Resolved"
        cards={handled}
        tone="normal"
        width={colWidths.handled}
        busyCardId={busyCardId}
        onResizeWidth={handleResizeWidth}
        onOpen={openDrawer}
        onQuickApprove={handleQuickApprove}
        onQuickDismiss={handleQuickDismiss}
      />
      <Column
        id="dismissed"
        title="Spam / Auto-Dismissed"
        dotClass="bg-slate-400"
        badge="slate"
        cards={dismissed}
        tone="muted"
        width={colWidths.dismissed}
        busyCardId={busyCardId}
        onResizeWidth={handleResizeWidth}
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
          justSent={justSent}
          onClose={closeDrawer}
          onApprove={(draftText) => doAction(active, "approve", draftText, { keepOpen: true })}
          onSendFollowUp={(text) => sendFollowUp(active.conversationId, text)}
          onDismiss={() => doAction(active, "dismiss")}
          onHandle={() => doAction(active, "handle")}
        />
      )}
    </section>
  );
}