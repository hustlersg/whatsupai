"use client";

import type { QuotedMessagePreview, ThreadMessage } from "@/lib/dashboard";

export interface QuotedTarget {
  id: string;
  fromMe: boolean;
  senderName: string;
  text: string;
}

export function msgDomKey(id: string, fromMe?: boolean): string {
  return `${id}|${fromMe ? "1" : "0"}`;
}

export function mergeThreadMessage(prev: ThreadMessage[], next: ThreadMessage): ThreadMessage[] {
  if (!next.id) return [...prev, next];
  const nextFromMe = Boolean(next.fromMe ?? next.direction === "outbound");
  const idx = prev.findIndex(
    (m) => m.id === next.id && Boolean(m.fromMe ?? m.direction === "outbound") === nextFromMe,
  );
  if (idx === -1) return [...prev, next];
  const copy = prev.slice();
  copy[idx] = next;
  return copy;
}

export function canJumpToQuotedInThread(
  thread: ThreadMessage[],
  quoted: QuotedMessagePreview | null | undefined,
): boolean {
  if (!quoted || quoted.remoteJid || quoted.ambiguous || quoted.fromMe === undefined) {
    return false;
  }
  return thread.some(
    (t) =>
      t.id === quoted.id &&
      Boolean(t.fromMe ?? t.direction === "outbound") === quoted.fromMe,
  );
}

export function scrollToQuotedMessage(
  container: HTMLElement | null,
  quotedId: string,
  quotedFromMe: boolean | undefined,
  onHighlight: (key: string | null) => void,
): void {
  if (!container || !quotedId || quotedFromMe === undefined) return;
  const nodes = container.querySelectorAll<HTMLElement>("[data-msg-id]");
  let target: HTMLElement | null = null;
  for (const el of nodes) {
    if (el.dataset.msgId !== quotedId) continue;
    if (el.dataset.msgFromMe === (quotedFromMe ? "1" : "0")) {
      target = el;
      break;
    }
  }
  if (!target) return;
  target.scrollIntoView({ behavior: "smooth", block: "center" });
  const key = msgDomKey(quotedId, target.dataset.msgFromMe === "1");
  onHighlight(key);
  window.setTimeout(() => {
    onHighlight(null);
  }, 1600);
}

export function QuotedPreviewBubble({
  quoted,
  isOutboundBubble,
  contactName,
  metaSize,
  subSize,
  canJump,
  onJump,
}: {
  quoted: QuotedMessagePreview;
  isOutboundBubble: boolean;
  contactName: string;
  metaSize: number;
  subSize: number;
  canJump: boolean;
  onJump?: () => void;
}) {
  const senderLabel =
    quoted.remoteJid || quoted.ambiguous || quoted.fromMe === undefined
      ? "Quoted message"
      : quoted.fromMe
        ? "You"
        : (quoted.senderName || contactName || "Contact");

  const boxClass = isOutboundBubble
    ? "bg-emerald-700/60 border-emerald-200 text-emerald-50 hover:bg-emerald-700/80"
    : "bg-slate-100 border-emerald-500 text-slate-700 hover:bg-slate-200/70";

  const senderClass = isOutboundBubble ? "text-emerald-100" : "text-emerald-700";

  const content = (
    <>
      <p style={{ fontSize: `${metaSize}px` }} className={`font-bold truncate ${senderClass}`}>
        {senderLabel}
      </p>
      <p style={{ fontSize: `${subSize}px` }} className="line-clamp-2 break-words opacity-90">
        {quoted.text}
      </p>
    </>
  );

  if (canJump && onJump) {
    return (
      <button
        type="button"
        onClick={onJump}
        title="Jump to quoted message"
        className={`w-full text-left border-l-4 rounded-md px-2.5 py-1.5 mb-1.5 transition cursor-pointer ${boxClass}`}
      >
        {content}
      </button>
    );
  }

  return (
    <div className={`border-l-4 rounded-md px-2.5 py-1.5 mb-1.5 ${boxClass}`}>
      {content}
    </div>
  );
}

export function QuotingBanner({
  target,
  onClear,
  metaSize,
  subSize,
}: {
  target: QuotedTarget | null;
  onClear: () => void;
  metaSize: number;
  subSize: number;
}) {
  if (!target) return null;
  return (
    <div
      role="status"
      aria-label={`Quoting ${target.fromMe ? "You" : target.senderName}`}
      className="border-l-4 border-emerald-500 bg-emerald-50/90 border border-emerald-200 rounded-lg px-3 py-1.5 flex items-start justify-between gap-2"
    >
      <div className="min-w-0 flex-1">
        <p style={{ fontSize: `${metaSize}px` }} className="font-bold text-emerald-800 truncate">
          Quoting {target.fromMe ? "You" : target.senderName}
        </p>
        <p style={{ fontSize: `${subSize}px` }} className="text-slate-700 line-clamp-2 break-words">
          {target.text}
        </p>
      </div>
      <button
        type="button"
        onClick={onClear}
        aria-label="Cancel quote"
        title="Cancel quote"
        className="p-1 text-slate-400 hover:text-slate-700 hover:bg-emerald-100 rounded transition flex-shrink-0"
      >
        ✕
      </button>
    </div>
  );
}
