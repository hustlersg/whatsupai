"use client";

import { useEffect, useRef, useState } from "react";

/**
 * Mirror-synced ghost-text autocomplete textarea (PLAN.md § Opt-In Inline
 * Ghost-Text Autocomplete, ticket K4b).
 *
 * Renders the caller's `<textarea>` unchanged (border, focus ring, padding,
 * font metrics all stay on the textarea) with an absolutely-positioned mirror
 * underneath that repeats the current value in transparent text followed by
 * the ghost suggestion in muted gray — so the suggestion appears inline at the
 * caret.
 *
 * Contract highlights:
 * - Fires only after the USER edits the text (`userEditedRef`): opening a card
 *   with a pre-filled AI draft or clicking a draft option pill never triggers
 *   a request.
 * - `POST /api/triage/autocomplete` is stateless and fired with a 500ms
 *   debounce; every keystroke / caret move away from end / blur / unmount
 *   aborts the pending timer and any in-flight request (single
 *   AbortController).
 * - Responses are applied only when the request fingerprint still matches,
 *   the caret is still at the end, and the component is mounted.
 * - `Tab` accepts the ghost text; with no ghost visible `Tab` is forwarded
 *   untouched so normal focus navigation works. `Shift+Tab` is never
 *   intercepted. `Escape` is never intercepted — it keeps closing the review
 *   drawer via the board's window listener.
 * - The ghost is also accepted by tapping/clicking the "Tab · Tap to accept"
 *   chip in the bottom-right corner (K4c). The chip cancels mousedown and
 *   pointerdown so focus never leaves the textarea — a blur between
 *   pointerdown and click would clear the ghost and make the tap a no-op.
 * - Layout/IME polish (K4c): the textarea is `block` (no inline-block
 *   baseline gap), background/border/shadow painting is forced transparent
 *   on the mirror side and background on the textarea side via inline
 *   styles, and committing an IME composition re-schedules autocomplete so
 *   candidates picked after the 500ms debounce window still get a hint.
 * - Caller note: pass a `className` WITHOUT an opaque background utility —
 *   the textarea's background is forced transparent so the mirror shows
 *   through; the wrapper supplies the white background.
 */

export interface AutocompleteRecentMessage {
  direction: "inbound" | "outbound";
  content: string;
}

interface Props {
  id?: string;
  field: "draft" | "followup" | "composer";
  enabled: boolean;
  conversationId: string;
  triageId?: string | null;
  rows?: number;
  value: string;
  style?: React.CSSProperties;
  className?: string;
  placeholder?: string;
  recentMessages?: AutocompleteRecentMessage[];
  memorySummary?: string;
  quotedKey?: string;
  quotedText?: string;
  customInstructions?: string;
  includeEmojis?: boolean;
  onChange?: (e: React.ChangeEvent<HTMLTextAreaElement>) => void;
  onKeyDown?: (e: React.KeyboardEvent<HTMLTextAreaElement>) => void;
  onSelect?: (e: React.SyntheticEvent<HTMLTextAreaElement>) => void;
  onBlur?: (e: React.FocusEvent<HTMLTextAreaElement>) => void;
  onScroll?: (e: React.UIEvent<HTMLTextAreaElement>) => void;
  onCompositionStart?: (e: React.CompositionEvent<HTMLTextAreaElement>) => void;
  onCompositionEnd?: (e: React.CompositionEvent<HTMLTextAreaElement>) => void;
}

const DEBOUNCE_MS = 500;
const EXPIRY_MS = 15_000;
const MIN_PREFIX_CHARS = 3;
const MAX_PREFIX_CHARS = 2000; // matches the endpoint's zod max for `prefix`

function buildFingerprint(inputs: {
  conversationId: string;
  triageId?: string | null;
  field: string;
  value: string;
  quotedKey?: string;
  quotedText?: string;
  customInstructions?: string;
  includeEmojis?: boolean;
}): string {
  return JSON.stringify([
    inputs.conversationId,
    inputs.triageId ?? null,
    inputs.field,
    inputs.value,
    inputs.quotedKey ?? null,
    inputs.quotedText ?? null,
    inputs.customInstructions ?? null,
    typeof inputs.includeEmojis === "boolean" ? inputs.includeEmojis : null,
  ]);
}

export default function GhostAutocompleteTextarea({
  id,
  field,
  enabled,
  conversationId,
  triageId,
  rows,
  value,
  style,
  className,
  placeholder,
  recentMessages,
  memorySummary,
  quotedKey,
  quotedText,
  customInstructions,
  includeEmojis,
  onChange,
  onKeyDown,
  onSelect,
  onBlur,
  onScroll,
  onCompositionStart,
  onCompositionEnd,
}: Props) {
  const [ghostText, setGhostText] = useState("");
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const mirrorRef = useRef<HTMLDivElement | null>(null);

  const timerRef = useRef<number | null>(null);
  const expiryTimerRef = useRef<number | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const activeFingerprintRef = useRef<string | null>(null);
  const ghostFingerprintRef = useRef<string | null>(null);
  const userEditedRef = useRef(false);
  const isComposingRef = useRef(false);
  const mountedRef = useRef(false);
  // The value the last onChange (user keystroke or Tab-accept) produced; used
  // to distinguish user edits from external value swaps (draft option pill,
  // Refresh Drafts, card switch).
  const onChangeSeenRef = useRef(value);
  // Latest request-relevant props, read at fire time to avoid stale closures.
  const requestCtxRef = useRef({
    conversationId,
    triageId,
    field,
    quotedKey,
    quotedText,
    customInstructions,
    includeEmojis,
    recentMessages,
    memorySummary,
    enabled,
  });
  requestCtxRef.current = {
    conversationId,
    triageId,
    field,
    quotedKey,
    quotedText,
    customInstructions,
    includeEmojis,
    recentMessages,
    memorySummary,
    enabled,
  };

  const currentLiveFingerprint = (currentValue: string): string => {
    const ctx = requestCtxRef.current;
    return buildFingerprint({
      conversationId: ctx.conversationId,
      triageId: ctx.triageId,
      field: ctx.field,
      value: currentValue,
      quotedKey: ctx.quotedKey,
      quotedText: ctx.quotedText,
      customInstructions: ctx.customInstructions,
      includeEmojis: ctx.includeEmojis,
    });
  };

  const caretAtEnd = (): boolean => {
    const ta = textareaRef.current;
    if (!ta) return false;
    return ta.selectionStart === ta.value.length && ta.selectionEnd === ta.value.length;
  };

  /** Clear timers + abort in-flight + drop the ghost. Keeps userEditedRef. */
  const cancelPending = () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (expiryTimerRef.current !== null) {
      window.clearTimeout(expiryTimerRef.current);
      expiryTimerRef.current = null;
    }
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
    activeFingerprintRef.current = null;
    ghostFingerprintRef.current = null;
    setGhostText("");
  };

  /** cancelPending plus the userEdited reset required by the contract. */
  const resetForExternalChange = () => {
    userEditedRef.current = false;
    cancelPending();
  };

  const syncMirrorScroll = () => {
    const mirror = mirrorRef.current;
    const ta = textareaRef.current;
    if (mirror && ta) mirror.scrollTop = ta.scrollTop;
  };

  const fire = async (): Promise<void> => {
    const ctx = requestCtxRef.current;
    if (!mountedRef.current || !ctx.enabled) return;
    if (isComposingRef.current || !userEditedRef.current) return;
    const ta = textareaRef.current;
    if (!ta) return;
    const currentValue = ta.value;
    if (currentValue.trim().length < MIN_PREFIX_CHARS) return;
    if (ta.selectionStart !== currentValue.length || ta.selectionEnd !== currentValue.length) {
      return;
    }

    // Any previous in-flight request is superseded by this one.
    if (abortRef.current) abortRef.current.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const fingerprint = buildFingerprint({
      conversationId: ctx.conversationId,
      triageId: ctx.triageId,
      field: ctx.field,
      value: currentValue,
      quotedKey: ctx.quotedKey,
      quotedText: ctx.quotedText,
      customInstructions: ctx.customInstructions,
      includeEmojis: ctx.includeEmojis,
    });
    activeFingerprintRef.current = fingerprint;

    try {
      const res = await fetch("/api/triage/autocomplete", {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          conversationId: ctx.conversationId,
          field: ctx.field,
          prefix: currentValue.slice(-MAX_PREFIX_CHARS),
          ...(ctx.quotedText ? { quotedText: ctx.quotedText } : {}),
          ...(ctx.customInstructions ? { customInstructions: ctx.customInstructions } : {}),
          ...(typeof ctx.includeEmojis === "boolean" ? { includeEmojis: ctx.includeEmojis } : {}),
          ...(ctx.recentMessages && ctx.recentMessages.length > 0
            ? { recentMessages: ctx.recentMessages }
            : {}),
          ...(ctx.memorySummary ? { memorySummary: ctx.memorySummary } : {}),
        }),
      });
      const body = (await res.json().catch(() => null)) as
        | { ok?: boolean; enabled?: boolean; suggestion?: unknown }
        | null;
      if (!mountedRef.current) return;
      if (abortRef.current !== controller) return; // superseded by a newer keystroke
      if (activeFingerprintRef.current !== fingerprint) return;
      const liveTa = textareaRef.current;
      if (!liveTa || currentLiveFingerprint(liveTa.value) !== fingerprint) return;
      if (!caretAtEnd()) return;
      if (!body || !body.ok || !body.enabled) return;
      if (typeof body.suggestion !== "string" || body.suggestion.length === 0) return;
      ghostFingerprintRef.current = fingerprint;
      setGhostText(body.suggestion);
      if (expiryTimerRef.current !== null) window.clearTimeout(expiryTimerRef.current);
      expiryTimerRef.current = window.setTimeout(() => {
        expiryTimerRef.current = null;
        ghostFingerprintRef.current = null;
        setGhostText("");
      }, EXPIRY_MS);
    } catch {
      // Caller abort / network error / timeout — stay silent, ghost stays off.
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
    }
  };

  const scheduleAutocomplete = () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    abortRef.current?.abort();
    abortRef.current = null;
    activeFingerprintRef.current = null;
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      void fire();
    }, DEBOUNCE_MS);
  };

  /**
   * Shared accept path for the `Tab` keydown and the tap-to-accept chip
   * (K4c): appends the ghost to the live value, marks the result as seen by
   * onChange, tears down timers + in-flight work so acceptance never
   * chain-fires a new request, notifies the caller, then restores focus and
   * caret at the end on the next frame.
   */
  const acceptGhost = () => {
    if (!ghostText) return;
    const ta = textareaRef.current;
    const currentValue = ta ? ta.value : value;
    if (!caretAtEnd() || ghostFingerprintRef.current !== currentLiveFingerprint(currentValue)) {
      cancelPending();
      return;
    }
    const next = currentValue + ghostText;
    onChangeSeenRef.current = next;
    userEditedRef.current = false; // accepting must not chain-fire
    ghostFingerprintRef.current = null;
    setGhostText("");
    if (expiryTimerRef.current !== null) {
      window.clearTimeout(expiryTimerRef.current);
      expiryTimerRef.current = null;
    }
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
    activeFingerprintRef.current = null;
    onChange?.({ target: { value: next } } as React.ChangeEvent<HTMLTextAreaElement>);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus({ preventScroll: true });
      const end = el.value.length;
      el.setSelectionRange(end, end);
    });
  };

  // ---- Lifecycle: mount flag + unmount cancellation ----
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      if (expiryTimerRef.current !== null) window.clearTimeout(expiryTimerRef.current);
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, []);

  // ---- Contract resets ----
  // New conversation / triage row: forget the user-edit flag and drop ghost.
  useEffect(() => {
    resetForExternalChange();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversationId, triageId]);
  // Feature switched off: drop ghost + pending work immediately.
  useEffect(() => {
    if (!enabled) cancelPending();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled]);
  // Quote target, custom instructions, or emoji preference changed: invalidate
  // any pending request or visible ghost so stale context can never be accepted.
  useEffect(() => {
    cancelPending();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [quotedKey, quotedText, customInstructions, includeEmojis]);
  // Externally-driven value change (draft option pill, Refresh Drafts, card
  // switch): never treat it as a user edit — clear ghost without firing.
  useEffect(() => {
    if (value === onChangeSeenRef.current) return;
    onChangeSeenRef.current = value;
    resetForExternalChange();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);
  // Keep the mirror's scroll window glued to the textarea's.
  useEffect(() => {
    syncMirrorScroll();
  }, [value, ghostText]);

  // ---- Handlers (internal logic first, then forward to the caller) ----
  const handleOnChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    onChangeSeenRef.current = e.target.value;
    userEditedRef.current = true;
    cancelPending(); // every keystroke aborts pending timer + in-flight fetch
    onChange?.(e);
    // Scheduled even during IME composition: fire() re-checks !isComposing, so
    // a committed composition followed by a 500ms pause still gets a hint.
    scheduleAutocomplete();
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    const ta = textareaRef.current;
    const currentValue = ta ? ta.value : value;
    if (
      e.key === "Tab" &&
      !e.shiftKey &&
      !e.ctrlKey &&
      !e.altKey &&
      !e.metaKey &&
      !isComposingRef.current &&
      ghostText.length > 0 &&
      ta !== null &&
      ta.selectionStart === currentValue.length &&
      ta.selectionEnd === currentValue.length
    ) {
      if (ghostFingerprintRef.current !== currentLiveFingerprint(currentValue)) {
        cancelPending();
        onKeyDown?.(e);
        return;
      }
      e.preventDefault();
      acceptGhost();
      return;
    }
    // Empty-ghost Tab, Shift+Tab, Escape, everything else: forwarded as-is.
    onKeyDown?.(e);
  };

  const handleSelect = (e: React.SyntheticEvent<HTMLTextAreaElement>) => {
    onSelect?.(e);
    if (!caretAtEnd()) cancelPending(); // caret moved away from the end
  };

  const handleBlur = (e: React.FocusEvent<HTMLTextAreaElement>) => {
    cancelPending();
    onBlur?.(e);
  };

  const handleScroll = (e: React.UIEvent<HTMLTextAreaElement>) => {
    syncMirrorScroll();
    onScroll?.(e);
  };

  const handleCompositionStart = (e: React.CompositionEvent<HTMLTextAreaElement>) => {
    isComposingRef.current = true;
    onCompositionStart?.(e);
  };

  const handleCompositionEnd = (e: React.CompositionEvent<HTMLTextAreaElement>) => {
    isComposingRef.current = false;
    // IME users can spend longer than the 500ms debounce picking a candidate;
    // the debounce timer scheduled mid-composition has already fired and been
    // dropped by fire()'s isComposing guard, so commit must schedule fresh.
    if (userEditedRef.current) scheduleAutocomplete();
    onCompositionEnd?.(e);
  };

  return (
    <div className="relative w-full bg-white rounded-xl">
      <div
        ref={mirrorRef}
        aria-hidden="true"
        className={`${className ?? ""} absolute inset-0 pointer-events-none overflow-hidden whitespace-pre-wrap break-words`}
        // The mirror never paints its own surface: background, border and
        // box-shadow are forced off inline (inline beats any Tailwind class)
        // so it cannot duplicate the textarea's border/focus ring, and the
        // border width itself is kept via classes so text stays aligned.
        style={{ ...style, backgroundColor: "transparent", borderColor: "transparent", boxShadow: "none" }}
      >
        <span className="text-transparent">{value}</span>
        {ghostText ? (
          <span data-testid="ghost-suggestion" className="text-slate-400/85">
            {ghostText}
          </span>
        ) : null}
      </div>
      <textarea
        ref={textareaRef}
        id={id}
        rows={rows}
        value={value}
        // `block` removes the inline-block baseline gap below the textarea so
        // the wrapper's height matches exactly and inset-0 covers it; the
        // background is forced transparent inline so no opaque utility class
        // (regardless of order) can hide the mirror underneath.
        style={{ ...style, backgroundColor: "transparent" }}
        placeholder={placeholder}
        className={`${className ?? ""} relative z-10 bg-transparent block`}
        onChange={handleOnChange}
        onKeyDown={handleKeyDown}
        onSelect={handleSelect}
        onBlur={handleBlur}
        onScroll={handleScroll}
        onCompositionStart={handleCompositionStart}
        onCompositionEnd={handleCompositionEnd}
      />
      {ghostText && (
        <button
          type="button"
          data-testid="ghost-accept-chip"
          tabIndex={-1}
          aria-label="Accept autocomplete suggestion"
          // preventDefault on mousedown AND pointerdown keeps focus on the
          // textarea: a focus transfer here would blur it, and blur clears
          // the ghost before click ever fires — turning the chip into a
          // no-op on touch and mouse alike. tabIndex={-1} keeps Tab /
          // Shift+Tab focus navigation off the chip itself.
          onMouseDown={(e) => e.preventDefault()}
          onPointerDown={(e) => e.preventDefault()}
          onClick={(e) => {
            e.preventDefault();
            acceptGhost();
          }}
          className="absolute right-2 bottom-1 z-20 cursor-pointer select-none rounded-full border border-slate-200 bg-white px-1.5 py-0.5 text-[10px] font-semibold leading-4 text-slate-500 shadow-sm transition-colors hover:bg-slate-100 hover:text-slate-700 active:bg-slate-200"
        >
          Tab · Tap to accept
        </button>
      )}
    </div>
  );
}
