"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  URGENCY_LABELS,
  type ChatMemorySummary,
  type DashboardCard,
  type QuotedMessageRef,
  type ThreadMessage,
} from "@/lib/dashboard";
import ReviewDrawer from "@/components/ReviewDrawer";
import Card from "@/components/Card";
import { mergeThreadMessage } from "@/components/QuotedMessageBlocks";

interface Props {
  actionNeeded: DashboardCard[];
  waitingOnClient: DashboardCard[];
  handled: DashboardCard[];
  dismissed: DashboardCard[];
  onChanged: () => void;
  resetWidthsTick?: number;
  onCustomWidthsChange?: (hasCustom: boolean) => void;
  fontSize?: number;
}

const ACTION_URGENCY_ORDER = (a: DashboardCard, b: DashboardCard) =>
  (b.urgencyScore ?? 0) - (a.urgencyScore ?? 0) || b.createdAt.localeCompare(a.createdAt);

const URGENCY_LEVELS = [5, 4, 3, 2, 1] as const;
const URGENCY_FILTER_KEY = "whatsupai.kanban.urgencyFilter";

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
  badgeText?: string;
  suffix?: string;
  headerAction?: React.ReactNode;
  emptyState?: React.ReactNode;
  cards: DashboardCard[];
  tone: "normal" | "muted";
  width: number;
  fontSize: number;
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
  badgeText,
  suffix,
  headerAction,
  emptyState,
  cards,
  tone,
  width,
  fontSize,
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
          <h2
            style={{ fontSize: `${fontSize + 1}px` }}
            className="font-bold text-slate-800 truncate"
          >
            {title}
          </h2>
          <span
            style={{ fontSize: `${Math.max(10, fontSize - 1)}px` }}
            className={`font-bold px-2 py-0.5 rounded-full flex-shrink-0 ${
              badge === "rose" ? "bg-rose-100 text-rose-700" : "bg-slate-200 text-slate-700"
            }`}
          >
            {badgeText ?? cards.length}
          </span>
        </div>
        {(suffix || headerAction) && (
          <div className="flex items-center gap-1.5 flex-shrink-0">
            {suffix && (
              <span
                style={{ fontSize: `${Math.max(10, fontSize - 2)}px` }}
                className="text-slate-500 font-medium"
              >
                {suffix}
              </span>
            )}
            {headerAction}
          </div>
        )}
      </div>
      <div className="flex-1 overflow-y-auto space-y-3 pr-1">
        {cards.length === 0 &&
          (emptyState ?? (
            <p style={{ fontSize: `${fontSize}px` }} className="text-slate-500 px-2 py-4 text-center">
              No cards
            </p>
          ))}
        {cards.map((card) => {
          const cardKey = `${card.kind}-${card.triageId ?? card.conversationId}`;
          return (
            <Card
              key={cardKey}
              card={card}
              timeAgo={timeAgo}
              fontSize={fontSize}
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
  fontSize = 13,
}: Props) {
  const [active, setActive] = useState<DashboardCard | null>(null);
  const activeConvRef = useRef<string | null>(null);
  const drawerGenRef = useRef(0);
  const [thread, setThread] = useState<ThreadMessage[]>([]);
  const [threadLoading, setThreadLoading] = useState(false);
  const [memory, setMemory] = useState<ChatMemorySummary | null>(null);
  const [instanceContext, setInstanceContext] = useState("");
  const [draftEmojisEnabled, setDraftEmojisEnabled] = useState(true);
  const [actionError, setActionError] = useState<string | null>(null);
  const [justSent, setJustSent] = useState(false);
  const [busyCardId, setBusyCardId] = useState<string | null>(null);
  const [bulkProgress, setBulkProgress] = useState<{ done: number; total: number } | null>(null);
  const [bulkWarning, setBulkWarning] = useState<string | null>(null);
  const bulkCancelRef = useRef(false);
  const [selectedUrgencies, setSelectedUrgencies] = useState<number[]>([]);
  const [filterOpen, setFilterOpen] = useState(false);
  const filterRef = useRef<HTMLDivElement | null>(null);
  const [colWidths, setColWidths] = useState<Record<ColumnId, number>>({
    action: DEFAULT_COL_WIDTH,
    pending: DEFAULT_COL_WIDTH,
    handled: DEFAULT_COL_WIDTH,
    dismissed: DEFAULT_COL_WIDTH,
  });

  useEffect(() => {
    try {
      const rawFilter = window.localStorage.getItem(URGENCY_FILTER_KEY);
      if (rawFilter) {
        const parsed = JSON.parse(rawFilter) as unknown;
        if (Array.isArray(parsed)) {
          const valid = parsed.filter(
            (n): n is number => typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= 5,
          );
          setSelectedUrgencies(Array.from(new Set(valid)).sort((a, b) => a - b));
        }
      }
    } catch {}
  }, []);

  useEffect(() => {
    if (!filterOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      if (filterRef.current && !filterRef.current.contains(e.target as Node)) {
        setFilterOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setFilterOpen(false);
    };
    window.addEventListener("mousedown", onMouseDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [filterOpen]);

  const updateUrgencyFilter = useCallback((next: number[]) => {
    const normalized = Array.from(new Set(next)).sort((a, b) => a - b);
    setSelectedUrgencies(normalized);
    try {
      if (normalized.length === 0) window.localStorage.removeItem(URGENCY_FILTER_KEY);
      else window.localStorage.setItem(URGENCY_FILTER_KEY, JSON.stringify(normalized));
    } catch {}
  }, []);

  const toggleUrgencyLevel = useCallback(
    (level: number) => {
      updateUrgencyFilter(
        selectedUrgencies.includes(level)
          ? selectedUrgencies.filter((n) => n !== level)
          : [...selectedUrgencies, level],
      );
    },
    [selectedUrgencies, updateUrgencyFilter],
  );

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
    drawerGenRef.current += 1;
    const openGen = drawerGenRef.current;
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
          draftEmojisEnabled?: boolean;
        };
        // Stale guard: a late response for card A must not overwrite card B.
        if (activeConvRef.current === card.conversationId && drawerGenRef.current === openGen) {
          setThread(body.messages);
          setMemory(body.memory ?? card.memory ?? null);
          if (typeof body.instanceContext === "string") {
            setInstanceContext(body.instanceContext);
          }
          if (typeof body.draftEmojisEnabled === "boolean") {
            setDraftEmojisEnabled(body.draftEmojisEnabled);
          }
        }
      })
      .catch((e) => {
        if (activeConvRef.current === card.conversationId && drawerGenRef.current === openGen) {
          setActionError(e instanceof Error ? e.message : "Thread load failed");
        }
      })
      .finally(() => {
        if (activeConvRef.current === card.conversationId && drawerGenRef.current === openGen) {
          setThreadLoading(false);
        }
      });
  }, []);

  // Esc closes the drawer.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        drawerGenRef.current += 1;
        activeConvRef.current = null;
        setActive(null);
        setJustSent(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const closeDrawer = () => {
    drawerGenRef.current += 1;
    activeConvRef.current = null;
    setActive(null);
    setJustSent(false);
  };

  const doAction = useCallback(
    async (
      card: DashboardCard,
      action: "approve" | "dismiss" | "handle",
      draftText?: string,
      opts?: { keepOpen?: boolean; quoted?: QuotedMessageRef },
    ): Promise<boolean> => {
      setActionError(null);
      const cardKey = card.triageId ?? card.conversationId;
      const targetConvId = card.conversationId;
      const targetGen = drawerGenRef.current;
      const wasDrawerAction = Boolean(opts?.keepOpen);
      setBusyCardId(cardKey);
      try {
        const res = await fetch("/api/triage-action", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(
            action === "handle"
              ? { action, conversationId: card.conversationId, triageId: card.triageId }
              : {
                  action,
                  triageId: card.triageId,
                  draftText,
                  ...(action === "approve" && opts?.quoted ? { quoted: opts.quoted } : {}),
                },
          ),
        });
        const body = (await res.json()) as { message?: string; sentMessage?: ThreadMessage };
        if (!res.ok) throw new Error(body.message ?? `Action failed (${res.status})`);
        const sameDrawer =
          activeConvRef.current === targetConvId && drawerGenRef.current === targetGen;
        if (action === "approve" && opts?.keepOpen) {
          if (sameDrawer) {
            const sentText = (draftText ?? card.draftReply ?? "").trim();
            if (body.sentMessage) {
              setThread((prev) => mergeThreadMessage(prev, body.sentMessage!));
            } else if (sentText) {
              setThread((prev) =>
                mergeThreadMessage(prev, {
                  fromMe: true,
                  quotable: true,
                  direction: "outbound",
                  content: sentText,
                  created_at: new Date().toISOString(),
                  senderName: null,
                  media: null,
                  quoted: null,
                }),
              );
            }
            setActive((prev) =>
              prev && prev.conversationId === targetConvId
                ? { ...prev, kind: "conversation", status: "waiting_on_client" }
                : prev,
            );
            setJustSent(true);
          }
          onChanged();
          return true;
        }
        if (sameDrawer) {
          drawerGenRef.current += 1;
          activeConvRef.current = null;
          setActive(null);
          setJustSent(false);
        }
        onChanged();
        return true;
      } catch (e) {
        const sameDrawer =
          activeConvRef.current === targetConvId && drawerGenRef.current === targetGen;
        if (!wasDrawerAction || sameDrawer) {
          setActionError(e instanceof Error ? e.message : "Action failed");
        }
        return false;
      } finally {
        setBusyCardId(null);
      }
    },
    [onChanged],
  );

  const sendFollowUp = useCallback(
    async (conversationId: string, text: string, quoted?: QuotedMessageRef): Promise<boolean> => {
      const targetGen = drawerGenRef.current;
      setActionError(null);
      try {
        const res = await fetch("/api/chats/send", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ conversationId, text, ...(quoted ? { quoted } : {}) }),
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
        if (activeConvRef.current === conversationId && drawerGenRef.current === targetGen) {
          const appended: ThreadMessage =
            body.message && typeof body.message === "object"
              ? body.message
              : {
                  fromMe: true,
                  quotable: true,
                  direction: "outbound",
                  content: text,
                  created_at: new Date().toISOString(),
                  senderName: null,
                  media: null,
                  quoted: null,
                };
          setThread((prev) => mergeThreadMessage(prev, appended));
        }
        onChanged();
        return true;
      } catch (e) {
        if (activeConvRef.current === conversationId && drawerGenRef.current === targetGen) {
          setActionError(e instanceof Error ? e.message : "Follow-up send failed");
        }
        return false;
      }
    },
    [onChanged],
  );

  const sortedActionNeeded = [...actionNeeded].sort(ACTION_URGENCY_ORDER);
  const filteredActionNeeded =
    selectedUrgencies.length > 0
      ? sortedActionNeeded.filter((c) => selectedUrgencies.includes(c.urgencyScore ?? 0))
      : sortedActionNeeded;
  const activeFilterLabel =
    selectedUrgencies.length > 0 ? selectedUrgencies.map((n) => `P${n}`).join(", ") : null;

  const refreshAllPendingAi = useCallback(async () => {
    if (bulkProgress) {
      bulkCancelRef.current = true;
      return;
    }
    const targets = filteredActionNeeded;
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
          `Some cards fell back or failed during Re-run AI (${warnings.length}/${targets.length}): ${warnings[0]}`,
        );
      }
    } finally {
      setBulkProgress(null);
      bulkCancelRef.current = false;
    }
  }, [filteredActionNeeded, bulkProgress, onChanged]);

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
        badgeText={
          activeFilterLabel
            ? `${filteredActionNeeded.length}/${actionNeeded.length}`
            : String(actionNeeded.length)
        }
        headerAction={
          <div className="flex items-center gap-1.5">
            <div ref={filterRef} className="relative">
              <button
                type="button"
                aria-expanded={filterOpen}
                aria-label="Filter Action Needed by urgency level"
                onClick={() => setFilterOpen((open) => !open)}
                title="Filter by urgency level (P1–P5, multi-select)"
                className={`px-2 py-0.5 rounded-md text-[10px] font-bold border transition flex items-center gap-1 ${
                  activeFilterLabel
                    ? "bg-emerald-50 border-emerald-400 text-emerald-800 hover:bg-emerald-100"
                    : "bg-white border-slate-300 text-slate-600 hover:border-slate-400 hover:text-slate-900"
                }`}
              >
                <span>{activeFilterLabel ?? "Filter"}</span>
                <span className="text-[9px] opacity-75">▾</span>
              </button>
              {filterOpen && (
                <div className="absolute right-0 top-full mt-1.5 w-56 bg-white border border-slate-200 rounded-xl shadow-xl p-2.5 z-30">
                  <div className="flex items-center justify-between pb-1.5 mb-1.5 border-b border-slate-100">
                    <span className="text-[11px] font-bold text-slate-700">
                      Urgency Filter (P1–P5)
                    </span>
                    {selectedUrgencies.length > 0 && (
                      <button
                        type="button"
                        onClick={() => updateUrgencyFilter([])}
                        className="text-[10px] font-semibold text-emerald-700 hover:text-emerald-900"
                      >
                        Clear
                      </button>
                    )}
                  </div>
                  <div className="space-y-1">
                    {URGENCY_LEVELS.map((level) => {
                      const checked = selectedUrgencies.includes(level);
                      const count = actionNeeded.filter((c) => c.urgencyScore === level).length;
                      return (
                        <label
                          key={level}
                          className="flex items-center justify-between gap-2 px-1.5 py-1 rounded-lg hover:bg-slate-50 cursor-pointer text-xs"
                        >
                          <span className="flex items-center gap-2">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => toggleUrgencyLevel(level)}
                              className="w-3.5 h-3.5 accent-emerald-600 rounded"
                            />
                            <span
                              className={`font-semibold ${
                                level >= 5
                                  ? "text-rose-700"
                                  : level === 4
                                    ? "text-amber-700"
                                    : "text-slate-700"
                              }`}
                            >
                              {URGENCY_LABELS[level] ?? `P${level}`}
                            </span>
                          </span>
                          <span className="text-[10px] font-mono text-slate-400">{count}</span>
                        </label>
                      );
                    })}
                  </div>
                  <p className="text-[10px] text-slate-400 mt-2 pt-1.5 border-t border-slate-100">
                    Sorted P5 → P1. Uncheck all to show every card.
                  </p>
                </div>
              )}
            </div>
            {filteredActionNeeded.length > 0 && (
              <button
                type="button"
                onClick={() => void refreshAllPendingAi()}
                title="Re-run Stage 1 + Stage 2 AI sequentially across visible Action Needed cards"
                className={`px-2 py-0.5 rounded-md text-[10px] font-bold border transition whitespace-nowrap ${
                  bulkProgress
                    ? "bg-amber-50 border-amber-300 text-amber-800 hover:bg-amber-100"
                    : "bg-white border-slate-300 text-slate-700 hover:border-emerald-500 hover:text-emerald-700"
                }`}
              >
                {bulkProgress ? `Re-running ${bulkProgress.done}/${bulkProgress.total} · Stop` : "Re-run AI"}
              </button>
            )}
          </div>
        }
        emptyState={
          activeFilterLabel && actionNeeded.length > 0 ? (
            <div className="text-center py-6 px-3 space-y-2">
              <p className="text-xs text-slate-500">No cards match {activeFilterLabel}.</p>
              <button
                type="button"
                onClick={() => updateUrgencyFilter([])}
                className="text-xs font-semibold text-emerald-700 hover:text-emerald-900 underline"
              >
                Clear filter
              </button>
            </div>
          ) : undefined
        }
        cards={filteredActionNeeded}
        tone="normal"
        width={colWidths.action}
        fontSize={fontSize}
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
        fontSize={fontSize}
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
        fontSize={fontSize}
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
        fontSize={fontSize}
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
          draftEmojisEnabled={draftEmojisEnabled}
          onDraftEmojisChanged={setDraftEmojisEnabled}
          onMemorySaved={(updated) => {
            setMemory(updated);
            onChanged();
          }}
          onRegenerated={(updatedCard, updatedMemory, updatedContext, updatedEmojis) => {
            if (updatedCard) {
              setActive(updatedCard);
              setJustSent(false);
            }
            setMemory(updatedMemory);
            setInstanceContext(updatedContext);
            if (typeof updatedEmojis === "boolean") {
              setDraftEmojisEnabled(updatedEmojis);
            }
            onChanged();
          }}
          error={actionError}
          justSent={justSent}
          onClose={closeDrawer}
          onApprove={(draftText, quoted) =>
            doAction(active, "approve", draftText, { keepOpen: true, quoted })
          }
          onSendFollowUp={(text, quoted) => sendFollowUp(active.conversationId, text, quoted)}
          onDismiss={() => doAction(active, "dismiss")}
          onHandle={() => doAction(active, "handle")}
        />
      )}
    </section>
  );
}