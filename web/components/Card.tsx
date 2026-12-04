"use client";

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ROLE_LABELS,
  URGENCY_LABELS,
  type BoardColumnId,
  type DashboardCard,
  type ShadowDecisionSummary,
} from "@/lib/dashboard";

/**
 * Human labels for the four board columns — shared by the card `Move ▾`
 * menu (K2b) and the board's Undo toast so both always agree.
 */
export const BOARD_COLUMN_LABELS: Record<BoardColumnId, string> = {
  action: "Action Needed",
  pending: "Pending on Recipient",
  handled: "Scheduled / Handled",
  dismissed: "Dismissed / Spam",
};

const MOVE_TARGETS = Object.entries(BOARD_COLUMN_LABELS) as [BoardColumnId, string][];

interface Props {
  card: DashboardCard;
  timeAgo: (iso: string) => string;
  fontSize?: number;
  busy?: boolean;
  /** Column this card is rendered in (K2b); enables the compact Move menu. */
  columnId?: BoardColumnId;
  onOpen: (card: DashboardCard) => void;
  onQuickApprove?: (card: DashboardCard, draftText: string) => void;
  onQuickDismiss?: (card: DashboardCard) => void;
  /** Move this card to another column via POST /api/board/move (K2b). */
  onMove?: (card: DashboardCard, targetColumn: BoardColumnId) => void;
  /** K2c: this exact card is the one currently being dragged (visual feedback). */
  isDragging?: boolean;
  /** K2d: a board_version-fenced auto-draft generation is running for this conversation. */
  generatingDraft?: boolean;
  /**
   * K2c: native HTML5 drag started on this card. The board records the drag
   * payload (dataTransfer text/plain = conversationId, effectAllowed = move).
   */
  onDragStartCard?: (
    card: DashboardCard,
    sourceColumn: BoardColumnId,
    e: React.DragEvent<HTMLDivElement>,
  ) => void;
  /** K2c: drag ended (drop, cancel, or no-op) — the board clears drag state. */
  onDragEndCard?: () => void;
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

/**
 * Subtle shadow-mode badge (K3): surfaces ONLY when the shadow classifier adds
 * signal the Stage 2 triage does not already show. Shadow mode is advisory —
 * it never hides, moves, or suppresses a card. A failed classifier run
 * (`errorCode` set) carries no signal unless probabilities were still recorded.
 */
function shadowBadgeInfo(
  sd: ShadowDecisionSummary | null | undefined,
): { label: string; cls: string } | null {
  if (!sd) return null;
  if (sd.errorCode != null && sd.isSpamProb === null) return null;
  if (sd.disagreesWithStage2 && sd.isSpamProb !== null && sd.isSpamProb <= 0.2) {
    return {
      label: "Shadow disagrees: Not spam",
      cls: "bg-indigo-50 text-indigo-700 border-indigo-200",
    };
  }
  if ((sd.isSpamProb !== null && sd.isSpamProb >= 0.5) || sd.disposition === "spam_noise") {
    return {
      label: `Shadow: Spam ${Math.round((sd.isSpamProb ?? 0.9) * 100)}%`,
      cls: "bg-amber-50/80 text-amber-700 border-amber-200/70",
    };
  }
  if (sd.disposition === "ack_no_reply") {
    return {
      label: "Shadow: Ack / No reply",
      cls: "bg-slate-100 text-slate-600 border-slate-200",
    };
  }
  return null;
}

const MENU_WIDTH = 184;
const MENU_ITEM_HEIGHT = 34;

/**
 * Compact `Move ▾` trigger + portal popover (K2b) — the keyboard- and
 * touch-accessible alternative to drag-and-drop (WCAG 2.2 SC 2.5.7). Lists
 * ONLY the three columns other than `columnId`. Clicks never fall through to
 * the card (which would open the drawer), Escape closes only the menu, and
 * the first outside click is swallowed so it can't also open the drawer.
 */
function MoveMenu({
  card,
  columnId,
  busy,
  onMove,
  metaSize,
  onOpenChange,
}: {
  card: DashboardCard;
  columnId: BoardColumnId;
  busy: boolean;
  onMove: (card: DashboardCard, targetColumn: BoardColumnId) => void;
  metaSize: number;
  /** K2c: lets the card disable HTML5 dragging while the menu is open. */
  onOpenChange?: (open: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const [menuPos, setMenuPos] = useState<{ top: number; left: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const targets = MOVE_TARGETS.filter(([id]) => id !== columnId);
  const menuHeight = targets.length * MENU_ITEM_HEIGHT + 14;
  const setOpenAndNotify = (next: boolean) => {
    setOpen(next);
    onOpenChange?.(next);
  };

  const openMenu = () => {
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) return;
    // Flip above the trigger when there is no room below (fixed positioning
    // escapes the column's overflow-y clipping).
    const flipUp = window.innerHeight - rect.bottom < menuHeight + 8;
    const top = flipUp ? Math.max(8, rect.top - menuHeight - 6) : rect.bottom + 6;
    const left = Math.min(
      Math.max(8, rect.right - MENU_WIDTH),
      Math.max(8, window.innerWidth - MENU_WIDTH - 8),
    );
    setMenuPos({ top, left });
    setOpenAndNotify(true);
  };

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // Capture phase + stopPropagation: this Escape closes ONLY the menu —
      // it must not also close an unrelated drawer or popover underneath.
      e.stopPropagation();
      setOpenAndNotify(false);
      triggerRef.current?.focus();
    };
    const onClick = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        // Swallow the first outside click so it never falls through to the
        // card underneath (which would open the drawer as a side effect).
        e.stopPropagation();
        e.preventDefault();
        setOpenAndNotify(false);
      }
    };
    const close = () => setOpenAndNotify(false);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("click", onClick, true);
    // Fixed positioning goes stale on any scroll/resize — close instead.
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("click", onClick, true);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
    };
  }, [open]);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        disabled={busy}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label="Move card to another column"
        title="Move to another column (keyboard/touch-friendly alternative to drag-and-drop)"
        style={{ fontSize: `${Math.max(10, metaSize)}px` }}
        onClick={(e) => {
          e.stopPropagation(); // never open the drawer
          if (open) setOpenAndNotify(false);
          else openMenu();
        }}
        className="flex-shrink-0 font-semibold text-slate-500 hover:text-slate-800 disabled:text-slate-300 border border-slate-200 hover:border-slate-300 disabled:border-slate-100 bg-white rounded-lg px-2 py-1 transition"
      >
        Move ▾
      </button>
      {open &&
        menuPos &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            aria-label="Move card to column"
            onClick={(e) => e.stopPropagation()}
            style={{
              position: "fixed",
              top: menuPos.top,
              left: menuPos.left,
              width: MENU_WIDTH,
              fontSize: `${Math.max(10, metaSize)}px`,
            }}
            className="bg-white border border-slate-200 rounded-xl shadow-xl p-1.5 z-50 space-y-0.5"
          >
            {targets.map(([id, label], idx) => (
              <button
                key={id}
                type="button"
                role="menuitem"
                autoFocus={idx === 0}
                onClick={(e) => {
                  e.stopPropagation(); // portal events bubble through the React tree — never open the drawer
                  setOpenAndNotify(false);
                  onMove(card, id);
                }}
                className="w-full text-left px-2.5 py-1.5 rounded-lg text-slate-700 hover:bg-slate-100 font-medium transition"
              >
                {label}
              </button>
            ))}
          </div>,
          document.body,
        )}
    </>
  );
}

export default function Card({
  card,
  timeAgo,
  fontSize = 13,
  busy = false,
  columnId,
  onOpen,
  onQuickApprove,
  onQuickDismiss,
  onMove,
  isDragging = false,
  generatingDraft = false,
  onDragStartCard,
  onDragEndCard,
}: Props) {
  const titleSize = fontSize + 1;
  const subSize = Math.max(10, fontSize - 1);
  const metaSize = Math.max(10, fontSize - 2);
  const isTriage = card.kind === "triage";
  const isAction = isTriage && card.status === "pending_approval";
  // Dismissed by status alone: conversation-kind cards moved to
  // Dismissed / Spam (no triage history) get the same styling as triage ones.
  const isDismissed = card.status === "dismissed";
  const isWaiting = card.kind === "conversation" && card.status === "waiting_on_client";
  const isHandled = card.kind === "conversation" && card.status === "closed";
  // Reopened-without-draft (K2b): a conversation reopened into Action Needed
  // with no active pending_approval draft. NEVER Approve & Send here.
  const isReopenedWithoutDraft = columnId === "action" && !isAction;
  const showMoveMenu = Boolean(onMove && columnId);
  // K2c: while the Move ▾ popover is open the card must not be a drag source —
  // the two gestures would fight over the same press.
  const [moveMenuOpen, setMoveMenuOpen] = useState(false);
  const draggable = Boolean(onMove && columnId) && !busy && !moveMenuOpen;
  const shadowBadge = shadowBadgeInfo(card.shadowDecision);

  const primaryOption = card.draftOptions?.[0];
  const proposedReply = (card.draftReply ?? primaryOption?.text ?? "").trim();
  const proposedLabel = primaryOption?.label || "Suggested";
  const memorySummary = card.memory?.summary?.trim() || "";
  const triageSummary = card.summary?.trim() || "";
  const contextSummary =
    memorySummary && memorySummary !== triageSummary ? memorySummary : triageSummary;
  const latestInbound = card.rawMessage?.trim() || "";

  // K2c: subtle "this card is being dragged" feedback. The opacity utility is
  // picked once so two conflicting Tailwind opacity classes never coexist.
  const opacityCls = isDragging ? "opacity-50" : isHandled ? "opacity-85" : "";
  return (
    <div
      onClick={() => onOpen(card)}
      draggable={draggable}
      onDragStart={(e) => {
        // Belt and suspenders: a drag start also closes the Move menu so the
        // popover and the drag gesture can never fight over the same press.
        setMoveMenuOpen(false);
        if (columnId && onDragStartCard) onDragStartCard(card, columnId, e);
      }}
      onDragEnd={() => {
        onDragEndCard?.();
      }}
      style={{ fontSize: `${fontSize}px` }}
      className={`bg-white rounded-xl p-4 border shadow-sm hover:shadow-md transition-all cursor-pointer hover:border-emerald-500 ${
        isDragging ? "ring-2 ring-emerald-400" : ""
      } ${opacityCls} ${
        isDismissed
          ? "bg-white/70 border-slate-200"
          : isHandled
            ? "bg-white/80 border-slate-200"
            : isAction
              ? "border-2 border-rose-200"
              : isReopenedWithoutDraft
                ? "border-2 border-amber-200"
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
        {shadowBadge && (
          <span
            data-testid="shadow-badge"
            title="Shadow classifier signal only — card is not auto-hidden"
            style={{ fontSize: `${metaSize}px` }}
            className={`inline-flex items-center font-medium px-2 py-0.5 rounded-full border flex-shrink-0 ${shadowBadge.cls}`}
          >
            {shadowBadge.label}
          </span>
        )}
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

      {isReopenedWithoutDraft && (
        <div className="bg-amber-50/70 rounded-lg p-2.5 border border-amber-200/80 mb-3">
          <p
            style={{ fontSize: `${metaSize}px` }}
            className="font-bold uppercase tracking-wider text-amber-800 mb-1"
          >
            Reopened
          </p>
          {generatingDraft ? (
            <p
              data-testid="generating-draft"
              style={{ fontSize: `${subSize}px` }}
              className="text-amber-800 leading-snug font-medium flex items-center gap-1.5 animate-pulse"
            >
              <span
                aria-hidden="true"
                className="inline-block w-3 h-3 rounded-full border-2 border-amber-300 border-t-amber-600 animate-spin flex-shrink-0"
              />
              Generating draft&hellip;
            </p>
          ) : (
            <p style={{ fontSize: `${subSize}px` }} className="text-slate-600 leading-snug">
              Reopened — click Review to generate or edit a draft.
            </p>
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

      {(isAction || isReopenedWithoutDraft || showMoveMenu) && (
        <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-100">
          {isAction ? (
            <>
              <span style={{ fontSize: `${metaSize}px` }} className="text-slate-400 truncate">
                {card.category ?? "—"}
              </span>
              <div className="flex flex-wrap items-center justify-end gap-1.5 ml-auto min-w-0">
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
                {onMove && columnId && (
                  <MoveMenu
                    card={card}
                    columnId={columnId}
                    busy={busy}
                    onMove={onMove}
                    metaSize={metaSize}
                    onOpenChange={setMoveMenuOpen}
                  />
                )}
              </div>
            </>
          ) : isReopenedWithoutDraft ? (
            <div className="flex flex-wrap items-center justify-end gap-1.5 w-full">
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
              {onMove && columnId && (
                <MoveMenu
                  card={card}
                  columnId={columnId}
                  busy={busy}
                  onMove={onMove}
                  metaSize={metaSize}
                  onOpenChange={setMoveMenuOpen}
                />
              )}
            </div>
          ) : (
            <div className="flex flex-wrap items-center justify-end gap-1.5 w-full">
              {onMove && columnId && (
                <MoveMenu
                  card={card}
                  columnId={columnId}
                  busy={busy}
                  onMove={onMove}
                  metaSize={metaSize}
                  onOpenChange={setMoveMenuOpen}
                />
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
