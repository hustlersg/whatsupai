"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  URGENCY_LABELS,
  type BoardColumnId,
  type ChatMemorySummary,
  type DashboardCard,
  type QuotedMessageRef,
  type ThreadMessage,
} from "@/lib/dashboard";
import ReviewDrawer from "@/components/ReviewDrawer";
import Card, { BOARD_COLUMN_LABELS } from "@/components/Card";
import { mergeThreadMessage } from "@/components/QuotedMessageBlocks";

interface Props {
  actionNeeded: DashboardCard[];
  waitingOnClient: DashboardCard[];
  handled: DashboardCard[];
  dismissed: DashboardCard[];
  canMove?: boolean;
  onChanged: () => void;
  resetWidthsTick?: number;
  onCustomWidthsChange?: (hasCustom: boolean) => void;
  fontSize?: number;
}

const ACTION_URGENCY_ORDER = (a: DashboardCard, b: DashboardCard) =>
  (b.urgencyScore ?? 0) - (a.urgencyScore ?? 0) || b.createdAt.localeCompare(a.createdAt);

const URGENCY_LEVELS = [5, 4, 3, 2, 1] as const;
const URGENCY_FILTER_KEY = "whatsupai.kanban.urgencyFilter";

type ColumnId = BoardColumnId;
type BoardColumns = Record<ColumnId, DashboardCard[]>;
const COL_WIDTHS_KEY = "whatsupai.kanban.colWidths";
const DEFAULT_COL_WIDTH = 384;
const MIN_COL_WIDTH = 260;
const MAX_COL_WIDTH = 720;
const UNDO_TOAST_MS = 8000;

/**
 * Column-consistent optimistic card projection (K2b): a moved card is shown
 * in its target column immediately, re-stamped with the column's `kind` +
 * `status` so the one-click Approve & Send affordance can never flash
 * outside Action Needed. Mirrors what projectBoardColumns re-projects, so
 * the optimistic card converges with the server's acked card.
 */
function projectCardForColumn(card: DashboardCard, target: ColumnId): DashboardCard {
  const conversationBase: DashboardCard = {
    ...card,
    kind: "conversation",
    triageId: undefined,
    refTag: null, // required string | null — stripped like projectBoardColumns' conversation cards
    category: undefined,
    urgencyScore: undefined,
    entities: undefined,
    summary: undefined,
    recommendedAction: undefined,
    draftReply: undefined,
    draftOptions: undefined,
    rawMessage: undefined,
  };
  switch (target) {
    case "action":
      // Only a triage card with an active pending_approval draft keeps the
      // Approve & Send affordance; everything else reopens draftless.
      return card.kind === "triage" && card.status === "pending_approval"
        ? card
        : { ...conversationBase, status: "action_needed", manualColumn: target };
    case "pending":
      return { ...conversationBase, status: "waiting_on_client", manualColumn: target };
    case "handled":
      return { ...conversationBase, status: "closed", manualColumn: target };
    case "dismissed":
      // Triage history stays a non-actionable triage card (status "dismissed")
      // exactly like projectBoardColumns' dismissed branch.
      return card.kind === "triage"
        ? { ...card, status: "dismissed", manualColumn: target }
        : { ...conversationBase, status: "dismissed", manualColumn: target };
  }
}

/** One in-flight/acked optimistic move, keyed by conversationId. */
interface OptimisticMove {
  /** Column-consistent card shown in the target column until props catch up. */
  card: DashboardCard;
  targetColumn: ColumnId;
  /** boardVersion acked by the server; absent while the POST is in flight. */
  ackedVersion?: number;
}

/** Payload for the Undo toast of the last successful move. */
interface UndoMoveState {
  card: DashboardCard;
  /** Column to move BACK to (the server's previousColumn). */
  moveTo: ColumnId;
  /** Post-move board_version used as the Undo move's compare-and-set. */
  expectedVersion: number;
  restoreTriageId?: string;
  label: string;
}

/** POST /api/board/move response (K2a contract; ok=false shape on errors). */
interface BoardMoveResponse {
  ok?: boolean;
  error?: string;
  message?: string;
  conversationId?: string;
  targetColumn?: ColumnId;
  previousColumn?: ColumnId | null;
  previousTriageId?: string | null;
  boardVersion?: number;
  needsDraft?: boolean;
  card?: DashboardCard | null;
}

/**
 * POST /api/triage/regenerate response subset used by the K2d reopen flow.
 * `boardVersionConflict` marks a server-side board_version fence rejection —
 * the stale draft is dropped and a resync is triggered instead.
 */
interface RegenerateDraftResponse {
  ok?: boolean;
  message?: string;
  warning?: string;
  card?: DashboardCard | null;
  boardVersionConflict?: boolean;
}

const COLUMN_IDS: ColumnId[] = ["action", "pending", "handled", "dismissed"];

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
  onMove?: (card: DashboardCard, targetColumn: ColumnId) => void;
  /** K2c: conversationId of the card currently dragged, for per-card feedback. */
  draggingConvId?: string | null;
  /** K2d: conversations with an in-flight auto-draft generation. */
  generatingConvIds?: Set<string>;
  onCardDragStart?: (
    card: DashboardCard,
    sourceColumn: ColumnId,
    e: React.DragEvent<HTMLDivElement>,
  ) => void;
  onCardDragEnd?: () => void;
  /** K2c: this column is a valid, hovered drop target. */
  isDragOver?: boolean;
  onColumnDragOver?: (e: React.DragEvent<HTMLDivElement>) => void;
  onColumnDragLeave?: (e: React.DragEvent<HTMLDivElement>) => void;
  onColumnDrop?: (e: React.DragEvent<HTMLDivElement>) => void;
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
  onMove,
  draggingConvId = null,
  generatingConvIds,
  onCardDragStart,
  onCardDragEnd,
  isDragOver = false,
  onColumnDragOver,
  onColumnDragLeave,
  onColumnDrop,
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

  // K2c: only one background utility may be present at a time (highlight vs
  // tone) — stacked bg-* classes resolve by stylesheet order, not intent.
  const bgCls = isDragOver
    ? "bg-emerald-50/40"
    : tone === "muted"
      ? "bg-slate-200/50"
      : "bg-slate-200/70";
  return (
    <div
      style={{ "--col-width": `${width}px` } as React.CSSProperties}
      onDragOver={onColumnDragOver}
      onDragLeave={onColumnDragLeave}
      onDrop={onColumnDrop}
      className={`w-80 sm:w-[var(--col-width)] flex-shrink-0 flex flex-col rounded-2xl border p-3 max-h-full relative ${bgCls} ${
        tone === "muted"
          ? "border-slate-300/60 opacity-75 hover:opacity-100 transition"
          : "border-slate-300/80"
      } ${isDragOver ? "ring-2 ring-emerald-500" : ""}`}
    >
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={`Resize ${title} column width`}
        title="Drag left or right to resize column width (double-click to reset)"
        draggable={false}
        onMouseDown={(e) => {
          // Resizing a column must never start an HTML5 card drag.
          e.stopPropagation();
          startResize(e);
        }}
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
              busy={
                // K2b moves key busy by conversationId (the optimistic card
                // drops triageId); triage actions keep the cardKey convention.
                busyCardId === (card.triageId ?? card.conversationId) ||
                busyCardId === card.conversationId
              }
              columnId={id}
              onOpen={onOpen}
              onQuickApprove={onQuickApprove}
              onQuickDismiss={onQuickDismiss}
              onMove={onMove}
              isDragging={draggingConvId === card.conversationId}
              generatingDraft={generatingConvIds?.has(card.conversationId) ?? false}
              onDragStartCard={onCardDragStart}
              onDragEndCard={onCardDragEnd}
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
  canMove = true,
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
  const [autocompleteEnabled, setAutocompleteEnabled] = useState(false);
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
  // K2b optimistic moves: thin overrides applied on top of the projected
  // props so a move renders instantly and rolls back cleanly on error / 409
  // version_conflict. Props stay the source of truth — overrides are pruned
  // as soon as a prop refresh confirms the acked board_version.
  const [optimisticMoves, setOptimisticMoves] = useState<Map<string, OptimisticMove>>(
    () => new Map(),
  );
  const [undoToast, setUndoToast] = useState<UndoMoveState | null>(null);
  // K2c native drag-and-drop: the card being dragged, the hovered drop target,
  // and a just-dragged suppression flag — cleared on a macrotask AFTER dragend
  // so the synthetic click a drag release can produce never opens the drawer.
  const [draggingCard, setDraggingCard] = useState<{
    card: DashboardCard;
    sourceColumn: ColumnId;
  } | null>(null);
  const [dragOverColumn, setDragOverColumn] = useState<ColumnId | null>(null);
  const justDraggedRef = useRef(false);
  // K2d: latest known conversation_board_state.board_version per conversation,
  // updated on every moveCard start/ack and prop refresh. Auto-draft responses
  // are fenced against this map — a stale response (e.g. after Undo) is dropped.
  const latestBoardVersionRef = useRef<Map<string, number>>(new Map());
  const [generatingConvIds, setGeneratingConvIds] = useState<Set<string>>(() => new Set());
  // Overlapping generations per conversation (e.g. reopen → Undo → reopen
  // again) — the UI flag clears only when the LAST generation settles.
  const generatingCountsRef = useRef<Map<string, number>>(new Map());

  // Drop optimistic overrides once a prop refresh carries a card whose
  // board_version is at least the acked version (server truth wins — whether
  // it kept our move or a newer event superseded it).
  useEffect(() => {
    setOptimisticMoves((prev) => {
      if (prev.size === 0) return prev;
      const all = [...actionNeeded, ...waitingOnClient, ...handled, ...dismissed];
      let changed = false;
      const next = new Map(prev);
      for (const [conversationId, mv] of prev) {
        if (mv.ackedVersion === undefined) continue; // still in flight
        const propCard = all.find((c) => c.conversationId === conversationId);
        if (propCard && (propCard.boardVersion ?? 0) >= (mv.ackedVersion ?? 0)) {
          next.delete(conversationId);
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [actionNeeded, waitingOnClient, handled, dismissed]);

  // K2d: mirror server-truth board_versions into the fencing map. board_version
  // only ever grows, so a stale prop refresh can never lower the fence and
  // resurrect a draft response that a newer move already invalidated.
  useEffect(() => {
    for (const c of [...actionNeeded, ...waitingOnClient, ...handled, ...dismissed]) {
      if (typeof c.boardVersion !== "number") continue;
      const existing = latestBoardVersionRef.current.get(c.conversationId);
      if (existing === undefined || existing < c.boardVersion) {
        latestBoardVersionRef.current.set(c.conversationId, c.boardVersion);
      }
    }
  }, [actionNeeded, waitingOnClient, handled, dismissed]);

  // Undo toast auto-dismisses after UNDO_TOAST_MS; replacing the toast
  // re-arms the timer via the effect re-run.
  useEffect(() => {
    if (!undoToast) return;
    const timer = setTimeout(() => setUndoToast(null), UNDO_TOAST_MS);
    return () => clearTimeout(timer);
  }, [undoToast]);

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
          autocompleteEnabled?: boolean;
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
          if (typeof body.autocompleteEnabled === "boolean") {
            setAutocompleteEnabled(body.autocompleteEnabled);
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

  // K2c: a drag release can synthesize a click on the card; `justDraggedRef`
  // (set on dragstart, cleared on a macrotask after dragend) swallows exactly
  // that one accidental click so it never opens the drawer.
  const openDrawerGuarded = useCallback(
    (card: DashboardCard) => {
      if (justDraggedRef.current) return;
      openDrawer(card);
    },
    [openDrawer],
  );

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

  // Render columns = projected props + optimistic move overrides. A card with
  // a pending override is lifted out of every prop column (including the
  // filtered Action list) and shown at the top of its target column.
  const displayColumns = useMemo<BoardColumns>(() => {
    const lists: BoardColumns = {
      action: filteredActionNeeded,
      pending: waitingOnClient,
      handled,
      dismissed,
    };
    if (optimisticMoves.size === 0) return lists;
    const moved = new Set(optimisticMoves.keys());
    const result: BoardColumns = {
      action: lists.action.filter((c) => !moved.has(c.conversationId)),
      pending: lists.pending.filter((c) => !moved.has(c.conversationId)),
      handled: lists.handled.filter((c) => !moved.has(c.conversationId)),
      dismissed: lists.dismissed.filter((c) => !moved.has(c.conversationId)),
    };
    for (const mv of optimisticMoves.values()) {
      result[mv.targetColumn].unshift(mv.card);
    }
    return result;
  }, [filteredActionNeeded, waitingOnClient, handled, dismissed, optimisticMoves]);

  // Latest render columns for moveCard's source-column lookup (no stale
  // closures; freshest value available to async callbacks).
  const displayColumnsRef = useRef<BoardColumns>(displayColumns);
  displayColumnsRef.current = displayColumns;

  const findCardColumn = useCallback((conversationId: string): ColumnId | null => {
    const cols = displayColumnsRef.current;
    if (cols.action.some((c) => c.conversationId === conversationId)) return "action";
    if (cols.pending.some((c) => c.conversationId === conversationId)) return "pending";
    if (cols.handled.some((c) => c.conversationId === conversationId)) return "handled";
    if (cols.dismissed.some((c) => c.conversationId === conversationId)) return "dismissed";
    return null;
  }, []);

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
              expectedBoardVersion: card.boardVersion ?? 0,
            }),
          });
          const body = (await res.json().catch(() => ({}))) as {
            ok?: boolean;
            boardVersionConflict?: boolean;
            warning?: string;
            message?: string;
          };
          if (!res.ok || !body.ok) {
            warnings.push(`${card.displayName ?? card.conversationId}: ${body.message ?? `HTTP ${res.status}`}`);
          } else if (body.boardVersionConflict) {
            warnings.push(
              `${card.displayName ?? card.conversationId}: ${body.warning ?? "Board state changed concurrently"}`,
            );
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

  /**
   * K2d: board_version-fenced auto-draft generation for a conversation
   * reopened into Action Needed (`body.needsDraft`). The response is applied
   * ONLY while the board is still at `expectedBoardVersion` — if a further
   * move (e.g. the user clicking Undo) bumped the version meanwhile, the
   * stale draft is dropped silently without touching optimistic state or the
   * open drawer.
   */
  const triggerReopenDraft = useCallback(
    async (conversationId: string, expectedBoardVersion: number): Promise<void> => {
      const counts = generatingCountsRef.current;
      counts.set(conversationId, (counts.get(conversationId) ?? 0) + 1);
      setGeneratingConvIds(new Set(counts.keys()));
      try {
        const res = await fetch("/api/triage/regenerate", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ conversationId, mode: "stage2", expectedBoardVersion }),
        });
        const body = (await res.json().catch(() => ({}))) as RegenerateDraftResponse;
        // Fence first: the board moved meanwhile (Undo / another move) — drop
        // the stale response silently, never overwrite optimistic state.
        if (latestBoardVersionRef.current.get(conversationId) !== expectedBoardVersion) {
          return;
        }
        if (body.boardVersionConflict) {
          // The server fenced the generation; resync to server truth quietly.
          onChanged();
          return;
        }
        if (!res.ok) {
          setActionError(
            body.warning ?? body.message ?? `Draft generation failed (${res.status})`,
          );
          onChanged();
          return;
        }
        if (!body.card) {
          if (body.warning) setActionError(body.warning);
          onChanged();
          return;
        }
        const draftedCard = body.card;
        const ackedVersion = draftedCard.boardVersion ?? expectedBoardVersion + 1;
        latestBoardVersionRef.current.set(conversationId, ackedVersion);
        setOptimisticMoves((prev) => {
          const next = new Map(prev);
          next.set(conversationId, {
            card: draftedCard,
            targetColumn: prev.get(conversationId)?.targetColumn ?? "action",
            ackedVersion,
          });
          return next;
        });
        // Keep an active Undo toast for this reopen aligned with the new
        // board_version so clicking Undo AFTER auto-draft finishes doesn't 409.
        setUndoToast((prev) =>
          prev &&
          prev.card.conversationId === conversationId &&
          prev.expectedVersion === expectedBoardVersion
            ? { ...prev, card: draftedCard, expectedVersion: ackedVersion }
            : prev,
        );
        if (activeConvRef.current === conversationId) {
          setActive((prev) =>
            prev && prev.conversationId === conversationId ? draftedCard : prev,
          );
        }
        if (body.warning) setActionError(body.warning);
        onChanged();
      } catch {
        // Network failure: the card keeps its reopened (draftless) state.
        if (latestBoardVersionRef.current.get(conversationId) === expectedBoardVersion) {
          setActionError("Auto-draft generation failed");
        }
      } finally {
        const remaining = (counts.get(conversationId) ?? 1) - 1;
        if (remaining <= 0) counts.delete(conversationId);
        else counts.set(conversationId, remaining);
        setGeneratingConvIds(new Set(counts.keys()));
      }
    },
    [onChanged],
  );

  /**
   * Reversible board move (K2b): optimistic UI first, then
   * `POST /api/board/move` with `board_version` compare-and-set. This is a
   * pure workflow move — it NEVER calls /api/triage-action and NEVER sends a
   * WhatsApp message. On 200 the acked `body.card` (authoritative
   * boardVersion/status/kind) replaces the optimistic card and an Undo toast
   * is armed with the server's previousColumn / previousTriageId; on 409 or
   * any failure the optimistic move rolls back and onChanged() resyncs.
   */
  const moveCard = useCallback(
    async (
      card: DashboardCard,
      targetColumn: ColumnId,
      opts?: { expectedVersion?: number; restoreTriageId?: string; isUndo?: boolean },
    ): Promise<boolean> => {
      const conversationId = card.conversationId;
      // Busy is keyed by conversationId so it also matches the optimistic
      // card (which drops triageId) and disables its Move trigger in flight.
      const sourceColumn = findCardColumn(conversationId);
      const optimisticCard = projectCardForColumn(card, targetColumn);
      const applyOptimistic = (mv: OptimisticMove) => {
        setOptimisticMoves((prev) => new Map(prev).set(conversationId, mv));
        if (activeConvRef.current === conversationId) {
          // Keep an open drawer consistent with the moved card.
          setActive((prev) =>
            prev && prev.conversationId === conversationId ? mv.card : prev,
          );
        }
      };
      const rollback = () => {
        setOptimisticMoves((prev) => {
          if (!prev.has(conversationId)) return prev;
          const next = new Map(prev);
          next.delete(conversationId);
          return next;
        });
        if (activeConvRef.current === conversationId) {
          setActive((prev) =>
            prev && prev.conversationId === conversationId ? card : prev,
          );
        }
      };

      setActionError(null);
      setBusyCardId(conversationId);
      // K2d: the board is about to move — invalidate any in-flight auto-draft
      // generation so its response can no longer match the fence.
      latestBoardVersionRef.current.delete(conversationId);
      applyOptimistic({ card: optimisticCard, targetColumn });
      try {
        const res = await fetch("/api/board/move", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            conversationId,
            targetColumn,
            expectedVersion: opts?.expectedVersion ?? card.boardVersion ?? 0,
            ...(opts?.restoreTriageId ? { restoreTriageId: opts.restoreTriageId } : {}),
            ...(opts?.isUndo ? { isUndo: true } : {}),
          }),
        });
        const body = (await res.json().catch(() => ({}))) as BoardMoveResponse;
        if (!res.ok) {
          rollback();
          setActionError(body.message ?? "Move failed");
          onChanged();
          return false;
        }
        const ackedCard = body.card ?? optimisticCard;
        applyOptimistic({
          card: ackedCard,
          targetColumn,
          ackedVersion: body.boardVersion ?? 0,
        });
        const moveTo = body.previousColumn ?? sourceColumn;
        if (moveTo) {
          setUndoToast({
            card: ackedCard,
            moveTo,
            expectedVersion: body.boardVersion ?? 0,
            restoreTriageId: body.previousTriageId ?? undefined,
            label: `Moved ${card.displayName ?? conversationId} to ${BOARD_COLUMN_LABELS[targetColumn]}`,
          });
        }
        latestBoardVersionRef.current.set(conversationId, body.boardVersion ?? 0);
        // K2d hook: `body.needsDraft` marks a conversation reopened into
        // Action Needed without an active draft — trigger the
        // board_version-fenced POST /api/triage/regenerate right here.
        if (
          targetColumn === "action" &&
          body.needsDraft === true &&
          typeof body.boardVersion === "number"
        ) {
          void triggerReopenDraft(conversationId, body.boardVersion);
        }
        onChanged();
        return true;
      } catch (e) {
        rollback();
        setActionError(e instanceof Error ? e.message : "Move failed");
        onChanged();
        return false;
      } finally {
        setBusyCardId(null);
      }
    },
    [findCardColumn, onChanged, triggerReopenDraft],
  );

  const handleMoveCard = useCallback(
    (card: DashboardCard, targetColumn: ColumnId) => {
      void moveCard(card, targetColumn);
    },
    [moveCard],
  );

  const handleUndoMove = useCallback(() => {
    const undo = undoToast;
    if (!undo) return;
    setUndoToast(null);
    void moveCard(undo.card, undo.moveTo, {
      expectedVersion: undo.expectedVersion,
      restoreTriageId: undo.restoreTriageId,
      isUndo: true,
    });
  }, [undoToast, moveCard]);

  // K2c native HTML5 drag-and-drop handlers. The card contributes only the
  // payload wiring (dataTransfer text/plain = conversationId, move effect);
  // the columns own dragover/dragleave/drop and highlight valid targets.
  const handleCardDragStart = useCallback(
    (card: DashboardCard, sourceColumn: ColumnId, e: React.DragEvent<HTMLDivElement>) => {
      justDraggedRef.current = true;
      e.dataTransfer.setData("text/plain", card.conversationId);
      e.dataTransfer.effectAllowed = "move";
      setDraggingCard({ card, sourceColumn });
    },
    [],
  );

  const handleCardDragEnd = useCallback(() => {
    setDraggingCard(null);
    setDragOverColumn(null);
    // Clear the click-suppression flag only after the post-drag click (if the
    // browser synthesized one) has had its chance to fire.
    setTimeout(() => {
      justDraggedRef.current = false;
    }, 0);
  }, []);

  const handleColumnDragOver = useCallback(
    (id: ColumnId, e: React.DragEvent<HTMLDivElement>) => {
      if (!draggingCard || draggingCard.sourceColumn === id) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      setDragOverColumn(id);
    },
    [draggingCard],
  );

  const handleColumnDragLeave = useCallback((id: ColumnId, e: React.DragEvent<HTMLDivElement>) => {
    // Child elements fire dragleave too — clear only when truly leaving the
    // column container.
    if (e.currentTarget.contains(e.relatedTarget as Node)) return;
    setDragOverColumn((prev) => (prev === id ? null : prev));
  }, []);

  const handleColumnDrop = useCallback(
    (id: ColumnId, e: React.DragEvent<HTMLDivElement>) => {
      e.preventDefault();
      setDragOverColumn(null);
      let dragged = draggingCard;
      let source: ColumnId | null = dragged?.sourceColumn ?? null;
      let card: DashboardCard | null = dragged?.card ?? null;
      if (!card) {
        // Fallback for drags whose React state was lost (e.g. a re-render
        // mid-drag): resolve the card from the dataTransfer payload.
        const conversationId = e.dataTransfer.getData("text/plain");
        if (conversationId) {
          const cols = displayColumnsRef.current;
          for (const col of COLUMN_IDS) {
            const found = cols[col].find((c) => c.conversationId === conversationId);
            if (found) {
              card = found;
              source = col;
              break;
            }
          }
        }
      }
      setDraggingCard(null);
      if (card && source && source !== id) void moveCard(card, id);
    },
    [draggingCard, moveCard],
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
            : String(displayColumns.action.length)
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
        cards={displayColumns.action}
        tone="normal"
        width={colWidths.action}
        fontSize={fontSize}
        busyCardId={busyCardId}
        onResizeWidth={handleResizeWidth}
        onOpen={openDrawerGuarded}
        onQuickApprove={handleQuickApprove}
        onQuickDismiss={handleQuickDismiss}
        onMove={canMove ? handleMoveCard : undefined}
        draggingConvId={draggingCard?.card.conversationId ?? null}
        generatingConvIds={generatingConvIds}
        onCardDragStart={canMove ? handleCardDragStart : undefined}
        onCardDragEnd={canMove ? handleCardDragEnd : undefined}
        isDragOver={dragOverColumn === "action" && draggingCard?.sourceColumn !== "action"}
        onColumnDragOver={(e) => handleColumnDragOver("action", e)}
        onColumnDragLeave={(e) => handleColumnDragLeave("action", e)}
        onColumnDrop={(e) => handleColumnDrop("action", e)}
      />
      <Column
        id="pending"
        title="Pending on Recipient"
        dotClass="bg-amber-400"
        badge="slate"
        suffix="WhatsApp Sent"
        cards={displayColumns.pending}
        tone="normal"
        width={colWidths.pending}
        fontSize={fontSize}
        busyCardId={busyCardId}
        onResizeWidth={handleResizeWidth}
        onOpen={openDrawerGuarded}
        onQuickApprove={handleQuickApprove}
        onQuickDismiss={handleQuickDismiss}
        onMove={canMove ? handleMoveCard : undefined}
        draggingConvId={draggingCard?.card.conversationId ?? null}
        generatingConvIds={generatingConvIds}
        onCardDragStart={canMove ? handleCardDragStart : undefined}
        onCardDragEnd={canMove ? handleCardDragEnd : undefined}
        isDragOver={dragOverColumn === "pending" && draggingCard?.sourceColumn !== "pending"}
        onColumnDragOver={(e) => handleColumnDragOver("pending", e)}
        onColumnDragLeave={(e) => handleColumnDragLeave("pending", e)}
        onColumnDrop={(e) => handleColumnDrop("pending", e)}
      />
      <Column
        id="handled"
        title="Scheduled / Handled"
        dotClass="bg-slate-400"
        badge="slate"
        suffix="Resolved"
        cards={displayColumns.handled}
        tone="normal"
        width={colWidths.handled}
        fontSize={fontSize}
        busyCardId={busyCardId}
        onResizeWidth={handleResizeWidth}
        onOpen={openDrawerGuarded}
        onQuickApprove={handleQuickApprove}
        onQuickDismiss={handleQuickDismiss}
        onMove={canMove ? handleMoveCard : undefined}
        draggingConvId={draggingCard?.card.conversationId ?? null}
        generatingConvIds={generatingConvIds}
        onCardDragStart={canMove ? handleCardDragStart : undefined}
        onCardDragEnd={canMove ? handleCardDragEnd : undefined}
        isDragOver={dragOverColumn === "handled" && draggingCard?.sourceColumn !== "handled"}
        onColumnDragOver={(e) => handleColumnDragOver("handled", e)}
        onColumnDragLeave={(e) => handleColumnDragLeave("handled", e)}
        onColumnDrop={(e) => handleColumnDrop("handled", e)}
      />
      <Column
        id="dismissed"
        title="Dismissed / Spam"
        dotClass="bg-slate-400"
        badge="slate"
        cards={displayColumns.dismissed}
        tone="muted"
        width={colWidths.dismissed}
        fontSize={fontSize}
        busyCardId={busyCardId}
        onResizeWidth={handleResizeWidth}
        onOpen={openDrawerGuarded}
        onQuickApprove={handleQuickApprove}
        onQuickDismiss={handleQuickDismiss}
        onMove={canMove ? handleMoveCard : undefined}
        draggingConvId={draggingCard?.card.conversationId ?? null}
        generatingConvIds={generatingConvIds}
        onCardDragStart={canMove ? handleCardDragStart : undefined}
        onCardDragEnd={canMove ? handleCardDragEnd : undefined}
        isDragOver={dragOverColumn === "dismissed" && draggingCard?.sourceColumn !== "dismissed"}
        onColumnDragOver={(e) => handleColumnDragOver("dismissed", e)}
        onColumnDragLeave={(e) => handleColumnDragLeave("dismissed", e)}
        onColumnDrop={(e) => handleColumnDrop("dismissed", e)}
      />
      </div>

      {undoToast && (
        <div
          role="status"
          aria-live="polite"
          className="fixed bottom-5 left-1/2 -translate-x-1/2 z-40 flex items-center gap-3 bg-slate-900 text-white rounded-xl shadow-xl px-4 py-2.5 max-w-[92vw]"
        >
          <span style={{ fontSize: "12px" }} className="font-medium truncate">
            {undoToast.label}
          </span>
          <button
            type="button"
            onClick={handleUndoMove}
            className="font-bold text-emerald-300 hover:text-emerald-200 underline underline-offset-2 flex-shrink-0"
          >
            Undo
          </button>
          <button
            type="button"
            aria-label="Dismiss move notification"
            onClick={() => setUndoToast(null)}
            className="font-bold text-slate-400 hover:text-white px-1 flex-shrink-0"
          >
            ✕
          </button>
        </div>
      )}

      {active && (
        <ReviewDrawer
          card={active}
          thread={thread}
          threadLoading={threadLoading}
          memory={memory}
          instanceContext={instanceContext}
          draftEmojisEnabled={draftEmojisEnabled}
          autocompleteEnabled={autocompleteEnabled}
          onDraftEmojisChanged={setDraftEmojisEnabled}
          onMemorySaved={(updated) => {
            setMemory(updated);
            onChanged();
          }}
          onRegenerated={(updatedCard, updatedMemory, updatedContext, updatedEmojis) => {
            if (updatedCard) {
              if (typeof updatedCard.boardVersion === "number") {
                latestBoardVersionRef.current.set(
                  updatedCard.conversationId,
                  updatedCard.boardVersion,
                );
              }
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