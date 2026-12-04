"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type {
  ChatMemorySummary,
  DashboardCard,
  QuotedMessageRef,
  ThreadMessage,
} from "@/lib/dashboard";
import GhostAutocompleteTextarea from "@/components/GhostAutocompleteTextarea";
import {
  canJumpToQuotedInThread,
  msgDomKey,
  QuotedPreviewBubble,
  QuotingBanner,
  scrollToQuotedMessage,
  type QuotedTarget,
} from "@/components/QuotedMessageBlocks";

interface Props {
  card: DashboardCard;
  thread: ThreadMessage[];
  threadLoading: boolean;
  memory: ChatMemorySummary | null;
  instanceContext: string;
  draftEmojisEnabled: boolean;
  /** Opt-in inline ghost-text autocomplete (K4b); off until /api/dashboard/thread says true. */
  autocompleteEnabled?: boolean;
  onDraftEmojisChanged: (enabled: boolean) => void;
  /** Called after a successful PUT /api/memory with the persisted memory. */
  onMemorySaved: (memory: ChatMemorySummary) => void | Promise<void>;
  /** Called after POST /api/triage/regenerate updates memory, card, and context. */
  onRegenerated: (
    card: DashboardCard | null,
    memory: ChatMemorySummary | null,
    instanceContext: string,
    draftEmojisEnabled?: boolean,
  ) => void | Promise<void>;
  error: string | null;
  justSent?: boolean;
  onClose: () => void;
  onApprove: (draftText: string, quoted?: QuotedMessageRef) => Promise<boolean | void> | void;
  onSendFollowUp: (text: string, quoted?: QuotedMessageRef) => Promise<boolean>;
  onDismiss: () => void | Promise<boolean | void>;
  onHandle: () => void | Promise<boolean | void>;
}

type DrawerDensity = "comfortable" | "compact";

const FONT_SIZE_KEY = "whatsupai.drawer.fontSize";
const DENSITY_KEY = "whatsupai.drawer.density";
const MIN_FONT_SIZE = 11;
const MAX_FONT_SIZE = 20;
const DEFAULT_FONT_SIZE = 13;

/** Footer pill labels for cards whose actions are no longer available. */
const STATUS_PILLS: Record<string, { label: string; className: string }> = {
  approved: { label: "Approved — sent via WhatsApp", className: "bg-emerald-100 text-emerald-800" },
  dismissed: { label: "Dismissed", className: "bg-slate-200 text-slate-600" },
  superseded: { label: "Superseded by a newer message", className: "bg-slate-200 text-slate-600" },
  closed: { label: "Handled", className: "bg-emerald-100 text-emerald-800" },
};

function mergeContextFacts(
  memoryFacts: Record<string, unknown> | null | undefined,
  entities: Record<string, unknown> | null | undefined,
): [string, string][] {
  const out: [string, string][] = [];
  const seen = new Set<string>();
  const add = (source: Record<string, unknown> | null | undefined) => {
    if (!source || typeof source !== "object") return;
    for (const [rawKey, rawVal] of Object.entries(source)) {
      if (rawVal === null || rawVal === undefined) continue;
      const key = rawKey.trim();
      const val = String(rawVal).trim();
      if (!key || !val) continue;
      const sig = `${key.toLowerCase()}=${val.toLowerCase()}`;
      if (seen.has(sig)) continue;
      seen.add(sig);
      out.push([key, val]);
    }
  };
  add(memoryFacts);
  add(entities);
  return out;
}

export default function ReviewDrawer({
  card,
  thread,
  threadLoading,
  memory,
  instanceContext,
  draftEmojisEnabled,
  autocompleteEnabled = false,
  onDraftEmojisChanged,
  onMemorySaved,
  onRegenerated,
  error,
  justSent = false,
  onClose,
  onApprove,
  onSendFollowUp,
  onDismiss,
  onHandle,
}: Props) {
  const [draft, setDraft] = useState(card.draftReply ?? card.draftOptions?.[0]?.text ?? "");
  const [followUp, setFollowUp] = useState("");
  const [followUpFlash, setFollowUpFlash] = useState(false);
  const [quotedTarget, setQuotedTarget] = useState<QuotedTarget | null>(null);
  const [highlightedMsgKey, setHighlightedMsgKey] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // ---- Overlay typography & density ----
  const [fontSize, setFontSize] = useState<number>(DEFAULT_FONT_SIZE);
  const [density, setDensity] = useState<DrawerDensity>("comfortable");
  const threadScrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    try {
      const savedSize = Number.parseInt(window.localStorage.getItem(FONT_SIZE_KEY) ?? "", 10);
      if (Number.isInteger(savedSize) && savedSize >= MIN_FONT_SIZE && savedSize <= MAX_FONT_SIZE) {
        setFontSize(savedSize);
      }
      const savedDensity = window.localStorage.getItem(DENSITY_KEY);
      if (savedDensity === "comfortable" || savedDensity === "compact") {
        setDensity(savedDensity);
      }
    } catch {
      // Ignore storage errors in restricted contexts.
    }
  }, []);

  useEffect(() => {
    if (!threadLoading && threadScrollRef.current) {
      threadScrollRef.current.scrollTop = threadScrollRef.current.scrollHeight;
    }
  }, [card.conversationId, threadLoading, thread.length]);

  const scrollToLatest = () => {
    if (threadScrollRef.current) {
      threadScrollRef.current.scrollTo({
        top: threadScrollRef.current.scrollHeight,
        behavior: "smooth",
      });
    }
  };

  const updateFontSize = (delta: number) => {
    setFontSize((prev) => {
      const next = Math.min(MAX_FONT_SIZE, Math.max(MIN_FONT_SIZE, prev + delta));
      try {
        window.localStorage.setItem(FONT_SIZE_KEY, String(next));
      } catch {}
      return next;
    });
  };

  const updateDensity = (next: DrawerDensity) => {
    setDensity(next);
    try {
      window.localStorage.setItem(DENSITY_KEY, next);
    } catch {}
  };

  useEffect(() => {
    setDraft(card.draftReply ?? card.draftOptions?.[0]?.text ?? "");
    setBusy(false);
  }, [card]);

  const convIdRef = useRef(card.conversationId);

  useEffect(() => {
    convIdRef.current = card.conversationId;
    setFollowUp("");
    setFollowUpFlash(false);
    setQuotedTarget(null);
    setHighlightedMsgKey(null);
  }, [card.conversationId]);

  const contactLabel = card.displayName ?? card.phone ?? "Contact";

  const toggleQuoteTarget = (m: ThreadMessage) => {
    if (!m.id || m.quotable === false) return;
    const fromMe = Boolean(m.fromMe ?? m.direction === "outbound");
    setQuotedTarget((prev) => {
      if (prev && prev.id === m.id && prev.fromMe === fromMe) return null;
      return {
        id: m.id!,
        fromMe,
        senderName: fromMe ? "You" : (m.senderName || contactLabel),
        text: m.content,
      };
    });
  };

  const sendFollowUpNow = async () => {
    const trimmed = followUp.trim();
    if (!trimmed || busy) return;
    const targetConvId = card.conversationId;
    setBusy(true);
    try {
      const quotedRef = quotedTarget
        ? { id: quotedTarget.id, fromMe: quotedTarget.fromMe }
        : undefined;
      const ok = await onSendFollowUp(trimmed, quotedRef);
      if (ok && convIdRef.current === targetConvId) {
        setFollowUp("");
        setQuotedTarget(null);
        setFollowUpFlash(true);
        window.setTimeout(() => setFollowUpFlash(false), 2500);
      }
    } finally {
      if (convIdRef.current === targetConvId) {
        setBusy(false);
      }
    }
  };

  const approveNow = async () => {
    if (busy) return;
    const targetConvId = card.conversationId;
    setBusy(true);
    try {
      const quotedRef = quotedTarget
        ? { id: quotedTarget.id, fromMe: quotedTarget.fromMe }
        : undefined;
      const ok = await onApprove(draft, quotedRef);
      if (ok !== false && convIdRef.current === targetConvId) {
        setQuotedTarget(null);
      }
    } finally {
      if (convIdRef.current === targetConvId) {
        setBusy(false);
      }
    }
  };

  const run = async (fn: () => void | Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    try {
      await fn();
    } finally {
      setBusy(false);
    }
  };

  const canApproveOrDismiss = card.kind === "triage" && card.status === "pending_approval";
  const canHandle =
    card.status === "pending_approval" ||
    card.status === "waiting_on_client" ||
    card.status === "action_needed";
  const hasActions = canApproveOrDismiss || canHandle;
  const statusPill = !hasActions ? STATUS_PILLS[card.status] : null;
  const draftOptions = (card.draftOptions ?? []).filter(
    (opt) => typeof opt?.label === "string" && typeof opt?.text === "string",
  );

  // Bounded conversation context for the inline ghost-text autocomplete (K4b).
  const recentMessagesForAutocomplete = useMemo(
    () =>
      thread.slice(-12).map((m) => ({
        direction: m.direction === "outbound" ? ("outbound" as const) : ("inbound" as const),
        content: m.content.slice(0, 400),
      })),
    [thread],
  );

  // ---- Per-chat custom instructions + Refresh Context & Memory / Refresh Drafts ----
  const [chatInstructionsDraft, setChatInstructionsDraft] = useState(
    memory?.customInstructions ?? "",
  );
  const prevConvIdRef = useRef(card.conversationId);
  const lastSyncedInstructionsRef = useRef(memory?.customInstructions ?? "");
  const [instructionsSaving, setInstructionsSaving] = useState(false);
  const [instructionsError, setInstructionsError] = useState<string | null>(null);
  const [instructionsSavedFlash, setInstructionsSavedFlash] = useState(false);
  const [includeEmojis, setIncludeEmojis] = useState(draftEmojisEnabled);
  const [emojiSaving, setEmojiSaving] = useState(false);
  const [regenBusy, setRegenBusy] = useState(false);
  const [draftsBusy, setDraftsBusy] = useState(false);
  const [regenError, setRegenError] = useState<string | null>(null);
  const [draftsError, setDraftsError] = useState<string | null>(null);
  const [regenFlash, setRegenFlash] = useState(false);
  const [draftsFlash, setDraftsFlash] = useState(false);

  useEffect(() => {
    setIncludeEmojis(draftEmojisEnabled);
  }, [draftEmojisEnabled]);

  useEffect(() => {
    const serverInstructions = memory?.customInstructions ?? "";
    const prevSynced = lastSyncedInstructionsRef.current;
    lastSyncedInstructionsRef.current = serverInstructions;
    if (prevConvIdRef.current !== card.conversationId) {
      prevConvIdRef.current = card.conversationId;
      setChatInstructionsDraft(serverInstructions);
      setInstructionsError(null);
      setInstructionsSavedFlash(false);
      return;
    }
    setChatInstructionsDraft((prev) => (prev === prevSynced ? serverInstructions : prev));
  }, [card.conversationId, memory?.customInstructions]);

  useEffect(() => {
    setRegenError(null);
    setDraftsError(null);
    setRegenFlash(false);
    setDraftsFlash(false);
  }, [card.conversationId]);

  const instructionsDirty = chatInstructionsDraft !== (memory?.customInstructions ?? "");

  const saveChatInstructions = async (): Promise<void> => {
    if (instructionsSaving || regenBusy || draftsBusy) return;
    setInstructionsSaving(true);
    setInstructionsError(null);
    setInstructionsSavedFlash(false);
    try {
      const res = await fetch("/api/memory", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          conversationId: card.conversationId,
          customInstructions: chatInstructionsDraft,
        }),
      });
      const body = (await res.json().catch(() => ({}))) as {
        memory?: ChatMemorySummary;
        message?: string;
      };
      if (!res.ok || !body.memory) {
        throw new Error(body.message ?? `Save instructions failed (${res.status})`);
      }
      lastSyncedInstructionsRef.current = body.memory.customInstructions ?? chatInstructionsDraft;
      setInstructionsSavedFlash(true);
      window.setTimeout(() => setInstructionsSavedFlash(false), 2500);
      await onMemorySaved(body.memory);
    } catch (e) {
      setInstructionsError(e instanceof Error ? e.message : "Save instructions failed");
    } finally {
      setInstructionsSaving(false);
    }
  };

  const toggleIncludeEmojis = async (next: boolean): Promise<void> => {
    if (emojiSaving) return;
    const prev = includeEmojis;
    setIncludeEmojis(next);
    onDraftEmojisChanged(next);
    setEmojiSaving(true);
    setDraftsError(null);
    try {
      const res = await fetch("/api/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ draft_emojis_enabled: next }),
      });
      const body = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        settings?: { draft_emojis_enabled?: boolean };
        message?: string;
      };
      if (!res.ok || !body.ok) {
        throw new Error(body.message ?? `Emoji setting save failed (${res.status})`);
      }
      const persisted =
        typeof body.settings?.draft_emojis_enabled === "boolean"
          ? body.settings.draft_emojis_enabled
          : next;
      setIncludeEmojis(persisted);
      onDraftEmojisChanged(persisted);
    } catch (e) {
      setIncludeEmojis(prev);
      onDraftEmojisChanged(prev);
      setDraftsError(e instanceof Error ? e.message : "Emoji setting save failed");
    } finally {
      setEmojiSaving(false);
    }
  };

  // ---- Per-chat mini-memory (Stage 1) view + edit ----
  const [memoryEditing, setMemoryEditing] = useState(false);
  const [memoryBusy, setMemoryBusy] = useState(false);
  const [memoryError, setMemoryError] = useState<string | null>(null);
  const [memorySavedFlash, setMemorySavedFlash] = useState(false);
  const [memSummary, setMemSummary] = useState("");
  const [memFacts, setMemFacts] = useState<{ key: string; value: string }[]>([]);

  const dash = (value: string | undefined): string =>
    value && value.trim() && value.trim() !== "-" ? value.trim() : "";

  useEffect(() => {
    setMemSummary(memory?.summary ?? "");
    setMemFacts(
      Object.entries(memory?.facts ?? {}).map(([key, value]) => ({ key, value: String(value) })),
    );
    setMemoryEditing(false);
    setMemoryError(null);
  }, [memory]);

  useEffect(() => {
    setMemorySavedFlash(false);
    setMemoryEditing(false);
  }, [card]);

  const mergedFacts = mergeContextFacts(memory?.facts, card.entities);
  const memorySummaryText = memory?.summary?.trim() ?? "";
  const triageSummaryText = card.summary?.trim() ?? "";
  const openCommitmentsText = dash(memory?.open_commitments);
  const recommendedActionText = card.recommendedAction?.trim() ?? "";
  const overallSummaryText = (() => {
    if (memorySummaryText) {
      if (
        openCommitmentsText &&
        !memorySummaryText.toLowerCase().includes(openCommitmentsText.toLowerCase())
      ) {
        return `${memorySummaryText} Open commitments: ${openCommitmentsText}.`;
      }
      return memorySummaryText;
    }
    if (triageSummaryText && recommendedActionText) {
      return `${triageSummaryText} Next action: ${recommendedActionText}`;
    }
    return triageSummaryText || recommendedActionText || openCommitmentsText;
  })();
  const toneText = dash(memory?.tone);
  const contextEmpty =
    !overallSummaryText &&
    !toneText &&
    !card.category &&
    mergedFacts.length === 0;

  const cancelMemoryEdit = () => {
    setMemoryEditing(false);
    setMemoryError(null);
    setMemSummary(memory?.summary ?? "");
    setMemFacts(
      Object.entries(memory?.facts ?? {}).map(([key, value]) => ({ key, value: String(value) })),
    );
  };

  const persistMemoryEdits = async (): Promise<ChatMemorySummary | null> => {
    const facts: Record<string, string> = {};
    for (const row of memFacts) {
      const key = row.key.trim();
      if (!key) continue;
      facts[key] = row.value.trim();
    }
    const res = await fetch("/api/memory", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        conversationId: card.conversationId,
        summary: memSummary,
        facts,
        open_commitments: "",
      }),
    });
    const body = (await res.json().catch(() => ({}))) as {
      memory?: ChatMemorySummary;
      message?: string;
    };
    if (!res.ok || !body.memory) {
      throw new Error(body.message ?? `Memory save failed (${res.status})`);
    }
    return body.memory;
  };

  const saveMemory = async (): Promise<void> => {
    if (memoryBusy) return;
    setMemoryBusy(true);
    setMemoryError(null);
    try {
      const saved = await persistMemoryEdits();
      if (!saved) return;
      setMemoryEditing(false);
      setMemorySavedFlash(true);
      window.setTimeout(() => setMemorySavedFlash(false), 2500);
      await onMemorySaved(saved);
    } catch (e) {
      setMemoryError(e instanceof Error ? e.message : "Memory save failed");
    } finally {
      setMemoryBusy(false);
    }
  };

  const refreshAi = async (mode: "stage1" | "stage2"): Promise<void> => {
    if (regenBusy || draftsBusy) return;
    const isStage2 = mode === "stage2";
    if (isStage2) {
      setDraftsBusy(true);
      setDraftsError(null);
      setDraftsFlash(false);
    } else {
      setRegenBusy(true);
      setRegenError(null);
      setRegenFlash(false);
    }
    try {
      if (memoryEditing) {
        const saved = await persistMemoryEdits();
        if (saved) {
          setMemoryEditing(false);
          await onMemorySaved(saved);
        }
      }
      const res = await fetch("/api/triage/regenerate", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          conversationId: card.conversationId,
          triageId: card.triageId,
          chatInstructions: chatInstructionsDraft,
          includeEmojis,
          mode,
          ...(mode !== "stage1" ? { expectedBoardVersion: card.boardVersion ?? 0 } : {}),
        }),
      });
      const body = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        card?: DashboardCard | null;
        memory?: ChatMemorySummary | null;
        instanceContext?: string;
        chatInstructions?: string;
        draftEmojisEnabled?: boolean;
        boardVersionConflict?: boolean;
        warning?: string;
        message?: string;
      };
      if (!res.ok || !body.ok) {
        throw new Error(
          body.message ??
            `${isStage2 ? "Refresh Drafts" : "Refresh Context & Memory"} failed (${res.status})`,
        );
      }
      lastSyncedInstructionsRef.current =
        typeof body.chatInstructions === "string" ? body.chatInstructions : chatInstructionsDraft;
      if (body.boardVersionConflict) {
        const msg =
          body.warning ?? "Board state changed during draft generation — refresh and retry";
        if (isStage2) setDraftsError(msg);
        else setRegenError(msg);
        await onRegenerated(
          null,
          body.memory ?? null,
          typeof body.instanceContext === "string" ? body.instanceContext : instanceContext,
          typeof body.draftEmojisEnabled === "boolean" ? body.draftEmojisEnabled : includeEmojis,
        );
        return;
      }
      if (body.warning) {
        const msg = `AI model fell back to mock/heuristics — ${body.warning}. Try switching to a faster model (e.g. gemini-3.5-flash-lite or gemini-3.8-flash) in Settings.`;
        if (isStage2) setDraftsError(msg);
        else setRegenError(msg);
      } else if (isStage2) {
        setDraftsFlash(true);
        window.setTimeout(() => setDraftsFlash(false), 2500);
      } else {
        setRegenFlash(true);
        window.setTimeout(() => setRegenFlash(false), 2500);
      }
      await onRegenerated(
        body.card ?? null,
        body.memory ?? null,
        typeof body.instanceContext === "string" ? body.instanceContext : instanceContext,
        typeof body.draftEmojisEnabled === "boolean" ? body.draftEmojisEnabled : includeEmojis,
      );
    } catch (e) {
      const msg =
        e instanceof Error
          ? e.message
          : isStage2
            ? "Refresh Drafts failed"
            : "Refresh Context & Memory failed";
      if (isStage2) setDraftsError(msg);
      else setRegenError(msg);
    } finally {
      if (isStage2) setDraftsBusy(false);
      else setRegenBusy(false);
    }
  };

  const compact = density === "compact";
  const paneSpacing = compact ? "p-3.5 space-y-3" : "p-5 space-y-4";
  const cardPad = compact ? "p-2.5 space-y-1.5" : "p-4 space-y-2.5";
  const threadPad = compact ? "p-2.5 space-y-1.5" : "p-3.5 space-y-2.5";
  const bubblePad = compact ? "p-2 leading-snug" : "p-2.5 leading-relaxed";
  const labelSize = `${Math.max(10, fontSize - 1)}px`;
  const metaSize = `${Math.max(10, fontSize - 2)}px`;
  const bodyTextStyle = { fontSize: `${fontSize}px` };
  const isMockCard = Boolean(
    card.entities && typeof card.entities === "object" && card.entities.mock === true,
  );

  return (
    <>
      <div
        onClick={onClose}
        className="fixed inset-0 bg-slate-900/50 backdrop-blur-sm z-40 transition-opacity"
      />
      <aside
        role="dialog"
        aria-modal="true"
        aria-label={`Reply panel for ${card.displayName ?? "Unknown"}`}
        className="fixed inset-2 sm:inset-4 lg:inset-6 bg-white rounded-2xl shadow-2xl z-50 flex flex-col border border-slate-200 overflow-hidden"
      >
        {/* Header + Typography / Density Toolbar */}
        <div className="px-5 py-3 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3 bg-slate-50 flex-shrink-0">
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h3 className="font-bold text-base text-slate-900 truncate">
                {card.displayName ?? "Unknown"}
              </h3>
              {card.senderRole && card.senderRole !== "unknown" && (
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

          <div className="flex items-center gap-2 flex-shrink-0">
            {/* Font size adjuster */}
            <div
              className="inline-flex items-center rounded-lg border border-slate-300 bg-white overflow-hidden text-xs"
              title="Adjust panel text size"
            >
              <button
                type="button"
                onClick={() => updateFontSize(-1)}
                disabled={fontSize <= MIN_FONT_SIZE}
                aria-label="Decrease font size"
                className="px-2 py-1 font-bold text-slate-600 hover:bg-slate-100 disabled:opacity-40 transition"
              >
                −
              </button>
              <span className="px-2 py-1 font-mono text-[11px] text-slate-700 border-x border-slate-200 min-w-[42px] text-center">
                {fontSize}px
              </span>
              <button
                type="button"
                onClick={() => updateFontSize(1)}
                disabled={fontSize >= MAX_FONT_SIZE}
                aria-label="Increase font size"
                className="px-2 py-1 font-bold text-slate-600 hover:bg-slate-100 disabled:opacity-40 transition"
              >
                +
              </button>
            </div>

            {/* Density toggle */}
            <div
              className="inline-flex items-center rounded-lg border border-slate-300 bg-white p-0.5 text-[11px] font-semibold"
              role="group"
              aria-label="Panel density"
            >
              <button
                type="button"
                onClick={() => updateDensity("comfortable")}
                className={`px-2.5 py-1 rounded-md transition ${
                  density === "comfortable"
                    ? "bg-emerald-600 text-white shadow-sm"
                    : "text-slate-600 hover:text-slate-900"
                }`}
              >
                Comfortable
              </button>
              <button
                type="button"
                onClick={() => updateDensity("compact")}
                className={`px-2.5 py-1 rounded-md transition ${
                  density === "compact"
                    ? "bg-emerald-600 text-white shadow-sm"
                    : "text-slate-600 hover:text-slate-900"
                }`}
              >
                Compact
              </button>
            </div>

            <button
              onClick={onClose}
              className="p-2 hover:bg-slate-200 rounded-lg text-slate-500 transition"
              aria-label="Close"
            >
              ✕
            </button>
          </div>
        </div>

        {/* Split-Pane Body: Context-Left (~40%), Chat & Reply-Right (~60%) */}
        <div
          className="flex-1 min-h-0 grid grid-cols-1 md:grid-cols-[2fr_3fr] overflow-y-auto md:overflow-hidden"
          style={bodyTextStyle}
        >
          {/* LEFT PANE (~40%): AI Context & Memory (top) + Custom Instructions (bottom) */}
          <div
            className={`min-h-0 md:overflow-y-auto border-b md:border-b-0 md:border-r border-slate-200 bg-slate-50/50 ${paneSpacing}`}
          >
            {/* LEFT TOP: Unified AI Context & Memory (Stage 1 memory + Stage 2 triage) */}
            <section>
              <div className="flex flex-wrap items-center justify-between gap-2 mb-1.5">
                <div className="flex items-center gap-2 min-w-0">
                  <span
                    style={{ fontSize: labelSize }}
                    className="font-bold uppercase tracking-wider text-slate-500 flex items-center gap-1.5"
                  >
                    AI Context &amp; Memory
                  </span>
                  {memorySavedFlash && (
                    <span style={{ fontSize: metaSize }} className="font-bold text-emerald-700">
                      Saved.
                    </span>
                  )}
                  {regenFlash && (
                    <span style={{ fontSize: metaSize }} className="font-bold text-emerald-700">
                      Memory refreshed.
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-1.5 flex-shrink-0">
                  <button
                    type="button"
                    disabled={regenBusy || draftsBusy}
                    onClick={() => void refreshAi("stage1")}
                    title="Re-run Stage 1 only to re-extract Overall Summary / Open Actions, Tone, and Key Facts from the chat (overwrites manual edits). Save Memory keeps your manual fixes."
                    className="px-2.5 py-1 rounded-lg border border-indigo-300 bg-white hover:bg-indigo-50 hover:border-indigo-500 disabled:opacity-50 text-indigo-700 font-bold transition whitespace-nowrap"
                    style={{ fontSize: metaSize }}
                  >
                    {regenBusy ? "Refreshing…" : "Refresh Context & Memory"}
                  </button>
                  <button
                    type="button"
                    onClick={() => (memoryEditing ? cancelMemoryEdit() : setMemoryEditing(true))}
                    style={{ fontSize: metaSize }}
                    className="font-semibold px-2 py-1 rounded-lg border border-slate-300 bg-white text-slate-600 hover:border-indigo-400 hover:text-indigo-700 transition whitespace-nowrap"
                  >
                    {memoryEditing ? "Cancel Edit" : "Edit Notes"}
                  </button>
                </div>
              </div>
              <div className={`bg-indigo-50/50 border border-indigo-200 rounded-xl ${cardPad}`}>
                <p style={{ fontSize: metaSize }} className="text-slate-500 leading-snug">
                  Auto-updated on new inbound messages.{" "}
                  <strong className="text-slate-600">Save Memory</strong> keeps your manual fixes;{" "}
                  <strong className="text-slate-600">Refresh Context &amp; Memory</strong>{" "}
                  re-extracts from chat and overwrites them.
                </p>
                {regenError && (
                  <div className="bg-rose-50 border border-rose-200 text-rose-700 rounded-lg p-2">
                    {regenError}
                  </div>
                )}
                {memoryEditing ? (
                  <div className={compact ? "space-y-2" : "space-y-3"}>
                    <div>
                      <label
                        htmlFor="memory-summary"
                        style={{ fontSize: metaSize }}
                        className="text-slate-500 block font-semibold"
                      >
                        Overall Summary / Open Actions
                      </label>
                      <textarea
                        id="memory-summary"
                        rows={3}
                        value={memSummary}
                        onChange={(e) => setMemSummary(e.target.value)}
                        style={bodyTextStyle}
                        className="mt-1 w-full bg-white border border-slate-300 rounded-lg p-2 text-slate-800 focus:outline-none focus:ring-2 focus:ring-indigo-400"
                      />
                    </div>
                    <div>
                      <span
                        style={{ fontSize: metaSize }}
                        className="text-slate-500 block font-semibold"
                      >
                        Key Facts (key: value)
                      </span>
                      <div className="mt-1 space-y-1.5">
                        {memFacts.map((row, i) => (
                          <div key={i} className="flex items-center gap-1.5">
                            <input
                              value={row.key}
                              onChange={(e) =>
                                setMemFacts((rows) =>
                                  rows.map((r, j) => (j === i ? { ...r, key: e.target.value } : r)),
                                )
                              }
                              style={bodyTextStyle}
                              placeholder="key"
                              className="w-1/3 bg-white border border-slate-300 rounded-lg p-1.5 text-slate-800 focus:outline-none focus:ring-2 focus:ring-indigo-400"
                            />
                            <input
                              value={row.value}
                              onChange={(e) =>
                                setMemFacts((rows) =>
                                  rows.map((r, j) => (j === i ? { ...r, value: e.target.value } : r)),
                                )
                              }
                              style={bodyTextStyle}
                              placeholder="value"
                              className="flex-1 bg-white border border-slate-300 rounded-lg p-1.5 text-slate-800 focus:outline-none focus:ring-2 focus:ring-indigo-400"
                            />
                            <button
                              type="button"
                              onClick={() => setMemFacts((rows) => rows.filter((_, j) => j !== i))}
                              className="p-1.5 text-slate-400 hover:text-rose-600 hover:bg-rose-50 rounded-lg transition"
                              aria-label="Remove fact"
                            >
                              ✕
                            </button>
                          </div>
                        ))}
                        <button
                          type="button"
                          onClick={() => setMemFacts((rows) => [...rows, { key: "", value: "" }])}
                          style={{ fontSize: metaSize }}
                          className="font-semibold text-indigo-700 hover:text-indigo-900"
                        >
                          + Add Fact
                        </button>
                      </div>
                    </div>
                    {memoryError && (
                      <div className="bg-rose-50 border border-rose-200 text-rose-700 rounded-lg p-2">
                        {memoryError}
                      </div>
                    )}
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        disabled={memoryBusy}
                        onClick={() => void saveMemory()}
                        style={{ fontSize: metaSize }}
                        className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg font-bold transition disabled:opacity-50"
                      >
                        {memoryBusy ? "Saving…" : "Save Memory"}
                      </button>
                      <button
                        type="button"
                        disabled={memoryBusy}
                        onClick={cancelMemoryEdit}
                        style={{ fontSize: metaSize }}
                        className="px-3 py-1.5 border border-slate-300 hover:bg-slate-100 text-slate-600 rounded-lg font-semibold transition disabled:opacity-50"
                      >
                        Discard
                      </button>
                    </div>
                  </div>
                ) : contextEmpty ? (
                  <p className="text-slate-500 italic">No AI context or memory notes yet.</p>
                ) : (
                  <div className={compact ? "space-y-1.5" : "space-y-2.5"}>
                    {isMockCard && (
                      <div
                        style={{ fontSize: metaSize }}
                        className="bg-amber-50 border border-amber-200 text-amber-800 rounded-lg px-2.5 py-1.5"
                      >
                        Generated with <code className="font-mono">[MOCK]</code> fallback — Mock
                        Mode is on, no API key is loaded, or the model errored/timed out. Check
                        Settings or <code className="font-mono">logs/web.log</code>, then click{" "}
                        <strong>Refresh Context &amp; Memory</strong> or{" "}
                        <strong>Refresh Drafts</strong>.
                      </div>
                    )}
                    {(card.category || toneText) && (
                      <div className="flex flex-wrap items-center gap-1.5">
                        {card.category && (
                          <span
                            style={{ fontSize: Math.max(10, fontSize - 1) }}
                            className="bg-white border border-slate-200 text-slate-700 px-2 py-0.5 rounded-md font-semibold"
                          >
                            Category: {card.category}
                          </span>
                        )}
                        {toneText && (
                          <span
                            style={{ fontSize: Math.max(10, fontSize - 1) }}
                            className="bg-white border border-indigo-200 text-indigo-800 px-2 py-0.5 rounded-md font-semibold"
                          >
                            Tone: {toneText}
                          </span>
                        )}
                      </div>
                    )}
                    {overallSummaryText && (
                      <div>
                        <span style={{ fontSize: metaSize }} className="text-slate-400 block">
                          Overall Summary / Open Actions:
                        </span>
                        <p className="font-medium text-slate-800 mt-0.5">{overallSummaryText}</p>
                      </div>
                    )}
                    {mergedFacts.length > 0 && (
                      <div>
                        <span style={{ fontSize: metaSize }} className="text-slate-400 block">
                          Key Facts &amp; Details:
                        </span>
                        <div className="flex flex-wrap gap-1.5 mt-1">
                          {mergedFacts.map(([key, value]) => (
                            <span
                              key={`${key}-${value}`}
                              style={{ fontSize: Math.max(10, fontSize - 1) }}
                              className="bg-white border border-indigo-200 text-slate-800 px-2 py-0.5 rounded-md font-medium"
                            >
                              {key}: {value}
                            </span>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </section>

            {/* LEFT BOTTOM: Per-Chat Custom Instructions (Reply Steering) */}
            <section>
              <div className="flex flex-wrap items-center justify-between gap-2 mb-1.5">
                <div className="flex items-center gap-2 min-w-0">
                  <label
                    htmlFor="drawer-chat-instructions"
                    style={{ fontSize: labelSize }}
                    className="font-bold uppercase tracking-wider text-slate-500"
                  >
                    Custom Instructions (This Chat)
                  </label>
                  {instructionsSavedFlash && (
                    <span style={{ fontSize: metaSize }} className="font-bold text-emerald-700">
                      Saved.
                    </span>
                  )}
                  {!instructionsSavedFlash && instructionsDirty && (
                    <span
                      style={{ fontSize: metaSize }}
                      className="font-semibold text-amber-700 bg-amber-50 border border-amber-200 px-1.5 py-0.5 rounded"
                    >
                      Unsaved
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  disabled={!instructionsDirty || instructionsSaving || regenBusy || draftsBusy}
                  onClick={() => void saveChatInstructions()}
                  title="Save custom instructions for this chat without running AI"
                  style={{ fontSize: metaSize }}
                  className="px-2.5 py-1 rounded-lg border border-slate-300 bg-white hover:border-emerald-400 hover:text-emerald-700 disabled:opacity-40 text-slate-700 font-semibold transition whitespace-nowrap flex-shrink-0"
                >
                  {instructionsSaving ? "Saving…" : "Save"}
                </button>
              </div>
              <div className={`bg-white border border-slate-200 rounded-xl ${cardPad}`}>
                <p style={{ fontSize: metaSize }} className="text-slate-500 leading-snug">
                  <strong className="text-slate-600">Global default (Settings):</strong>{" "}
                  {instanceContext.trim() ? (
                    <span className="text-slate-700">{instanceContext.trim()}</span>
                  ) : (
                    <span className="italic text-slate-400">None (generic replies)</span>
                  )}
                </p>
                <textarea
                  id="drawer-chat-instructions"
                  rows={compact ? 2 : 3}
                  value={chatInstructionsDraft}
                  onChange={(e) => setChatInstructionsDraft(e.target.value)}
                  style={bodyTextStyle}
                  placeholder="Optional reply intent or rules for this chat only (e.g. 'Politely check if the $20k quote is still valid')."
                  className={`w-full bg-white border border-slate-300 rounded-lg text-slate-800 focus:outline-none focus:ring-2 focus:ring-emerald-500 ${
                    compact ? "p-2 leading-snug" : "p-2.5 leading-relaxed"
                  }`}
                />
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p style={{ fontSize: metaSize }} className="text-slate-400 leading-snug">
                    Steers how <strong>Refresh Drafts</strong> writes your 3 reply options. Never
                    overwritten by Stage 1.
                  </p>
                  {!canApproveOrDismiss && (
                    <div className="flex items-center gap-2 flex-shrink-0">
                      <label
                        className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-lg border border-slate-200 bg-slate-50 hover:border-emerald-300 cursor-pointer select-none"
                        title="Default ON for the Warm draft option; uncheck to leave emojis/emoticons out of all drafts"
                      >
                        <input
                          type="checkbox"
                          checked={includeEmojis}
                          disabled={emojiSaving || regenBusy || draftsBusy}
                          onChange={(e) => void toggleIncludeEmojis(e.target.checked)}
                          className="w-3.5 h-3.5 accent-emerald-600 rounded"
                        />
                        <span
                          style={{ fontSize: metaSize }}
                          className="font-semibold text-slate-700 whitespace-nowrap"
                        >
                          Include emojis
                        </span>
                      </label>
                      <button
                        type="button"
                        disabled={regenBusy || draftsBusy || instructionsSaving}
                        onClick={() => void refreshAi("stage2")}
                        title="Re-run Stage 2 only using AI Context & Memory + Custom Instructions to regenerate the 3 draft options (does not overwrite AI Context & Memory)"
                        className="px-3 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-700 disabled:bg-emerald-300 text-white font-bold shadow-sm transition whitespace-nowrap"
                        style={{ fontSize: labelSize }}
                      >
                        {draftsBusy ? "Refreshing…" : "Refresh Drafts"}
                      </button>
                    </div>
                  )}
                </div>
                {(instructionsError || draftsError) && (
                  <div className="bg-rose-50 border border-rose-200 text-rose-700 rounded-lg p-2">
                    {instructionsError ?? draftsError}
                  </div>
                )}
              </div>
            </section>
          </div>

          {/* RIGHT PANE (~60%): Scrollable WhatsApp Message History + Draft Options + Editable Reply + Send */}
          <div className="min-h-0 flex flex-col md:overflow-hidden bg-white">
            {/* Top: Independent Scrollable WhatsApp Message History */}
            <section
              className={`flex-1 min-h-[120px] md:min-h-[48px] flex flex-col md:overflow-hidden ${
                compact ? "p-3.5 pb-2.5" : "p-5 pb-3"
              }`}
            >
              <div className="flex items-center justify-between gap-2 mb-1.5 flex-shrink-0">
                <div className="flex items-center gap-2">
                  <span
                    style={{ fontSize: labelSize }}
                    className="font-bold uppercase tracking-wider text-slate-500"
                  >
                    WhatsApp Message History
                  </span>
                  {!threadLoading && (
                    <span
                      style={{ fontSize: metaSize }}
                      className="bg-slate-100 text-slate-600 border border-slate-200 px-2 py-0.5 rounded-full font-medium"
                    >
                      {thread.length} {thread.length === 1 ? "message" : "messages"}
                    </span>
                  )}
                </div>
                {thread.length > 3 && (
                  <button
                    type="button"
                    onClick={scrollToLatest}
                    style={{ fontSize: metaSize }}
                    className="text-emerald-700 hover:text-emerald-900 font-semibold px-2 py-0.5 rounded-md hover:bg-emerald-50 transition"
                  >
                    ↓ Latest
                  </button>
                )}
              </div>
              <div
                ref={threadScrollRef}
                className={`flex-1 min-h-0 max-h-[45vh] md:max-h-none overflow-y-auto bg-emerald-50/70 border border-emerald-200 rounded-xl ${threadPad}`}
              >
                {threadLoading ? (
                  <p className="text-slate-500">Loading thread…</p>
                ) : thread.length === 0 ? (
                  <p className="text-slate-500 italic">No messages recorded.</p>
                ) : (
                  thread.map((m, i) => {
                    const isOutbound = m.direction === "outbound";
                    const msgFromMe = Boolean(m.fromMe ?? isOutbound);
                    const canQuote = Boolean(m.id && m.quotable !== false);
                    const isSelectedQuote = Boolean(
                      quotedTarget && m.id && quotedTarget.id === m.id && quotedTarget.fromMe === msgFromMe,
                    );
                    const isHighlighted = Boolean(
                      highlightedMsgKey && m.id && highlightedMsgKey === msgDomKey(m.id, msgFromMe),
                    );
                    const canJumpToQuoted = canJumpToQuotedInThread(thread, m.quoted);
                    return (
                      <div
                        key={m.id ? `${m.id}-${msgFromMe ? "1" : "0"}` : i}
                        data-msg-id={m.id ?? undefined}
                        data-msg-from-me={msgFromMe ? "1" : "0"}
                        className={`max-w-[85%] rounded-lg border transition ${bubblePad} ${
                          !isOutbound
                            ? "bg-white border-emerald-100 text-slate-800"
                            : "bg-emerald-600 border-emerald-600 text-white ml-auto"
                        } ${
                          isSelectedQuote
                            ? "ring-2 ring-emerald-500 ring-offset-1"
                            : isHighlighted
                              ? "ring-2 ring-amber-400 ring-offset-1"
                              : ""
                        }`}
                      >
                        {m.quoted && (
                          <QuotedPreviewBubble
                            quoted={m.quoted}
                            isOutboundBubble={isOutbound}
                            contactName={contactLabel}
                            metaSize={Math.max(10, fontSize - 2)}
                            subSize={Math.max(10, fontSize - 1)}
                            canJump={canJumpToQuoted}
                            onJump={() =>
                              scrollToQuotedMessage(
                                threadScrollRef.current,
                                m.quoted!.id,
                                m.quoted!.fromMe,
                                setHighlightedMsgKey,
                              )
                            }
                          />
                        )}
                        {m.media?.kind === "image" && m.media.previewUrl && (
                          <a
                            href={m.media.previewUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="block mb-1.5"
                          >
                            <img
                              src={m.media.previewUrl}
                              alt="WhatsApp image attachment"
                              className="max-h-56 w-auto rounded-md border border-slate-200/70 object-contain bg-slate-50"
                            />
                          </a>
                        )}
                        {m.media?.kind === "image" && !m.media.previewUrl && (
                          <p
                            style={{ fontSize: metaSize }}
                            className={`italic mb-1 ${
                              !isOutbound ? "text-slate-400" : "text-emerald-100"
                            }`}
                          >
                            {m.media.available ? "[image preview disabled]" : "[image expired by retention]"}
                          </p>
                        )}
                        {m.media?.kind === "audio" && m.media.previewUrl && (
                          <audio
                            controls
                            preload="none"
                            src={m.media.previewUrl}
                            className="w-full max-w-[260px] mb-1.5"
                          />
                        )}
                        {m.media?.kind === "audio" && !m.media.previewUrl && (
                          <p
                            style={{ fontSize: metaSize }}
                            className={`italic mb-1 ${
                              !isOutbound ? "text-slate-400" : "text-emerald-100"
                            }`}
                          >
                            {m.media.available ? "[voice preview disabled]" : "[voice note expired by retention]"}
                          </p>
                        )}
                        <p className="whitespace-pre-wrap">{m.content}</p>
                        <div className="mt-1 flex items-center justify-between gap-3">
                          <p
                            style={{ fontSize: metaSize }}
                            className={!isOutbound ? "text-slate-400" : "text-emerald-100"}
                          >
                            {!isOutbound ? "In" : "Out"} •{" "}
                            {new Date(m.created_at).toLocaleString()}
                          </p>
                          {canQuote && (
                            <button
                              type="button"
                              onClick={() => toggleQuoteTarget(m)}
                              aria-pressed={isSelectedQuote}
                              title={
                                isSelectedQuote
                                  ? "Cancel quoting this message"
                                  : "Quote this message in your WhatsApp reply"
                              }
                              style={{ fontSize: metaSize }}
                              className={`px-1.5 py-0.5 rounded font-semibold transition flex-shrink-0 ${
                                isSelectedQuote
                                  ? isOutbound
                                    ? "bg-white text-emerald-700"
                                    : "bg-emerald-600 text-white"
                                  : isOutbound
                                    ? "text-emerald-100 hover:bg-emerald-700/70 hover:text-white"
                                    : "text-slate-400 hover:bg-emerald-50 hover:text-emerald-700"
                              }`}
                            >
                              {isSelectedQuote ? "✓ Quoting" : "↩ Quote"}
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </section>

            {/* Bottom: Suggested Draft Replies + Editable Draft Box + Pinned Send Actions */}
            <div
              className={`flex-shrink min-h-0 border-t border-slate-200 bg-slate-50/70 md:max-h-[70%] flex flex-col ${
                compact ? "p-3.5 gap-2" : "p-4 pt-3 gap-2.5"
              }`}
            >
              {error && (
                <div className="flex-shrink-0 bg-rose-50 border border-rose-200 text-rose-700 rounded-xl p-2.5">
                  {error}
                </div>
              )}

              {canApproveOrDismiss ? (
                <>
                  <section
                    className={`flex-1 min-h-0 overflow-y-auto pr-0.5 ${
                      compact ? "space-y-1.5" : "space-y-2"
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <label
                          htmlFor="drawer-draft"
                          style={{ fontSize: labelSize }}
                          className="font-bold uppercase tracking-wider text-slate-700"
                        >
                          Suggested WhatsApp Draft Reply (editable)
                        </label>
                        {draftsFlash && (
                          <span style={{ fontSize: metaSize }} className="font-bold text-emerald-700">
                            Drafts refreshed.
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-2 flex-shrink-0">
                        <label
                          className="inline-flex items-center gap-1.5 px-2 py-1 rounded-lg border border-slate-200 bg-white hover:border-emerald-300 cursor-pointer select-none"
                          title="Default ON for the Warm draft option; uncheck to leave emojis/emoticons out of all drafts"
                        >
                          <input
                            type="checkbox"
                            checked={includeEmojis}
                            disabled={emojiSaving || regenBusy || draftsBusy}
                            onChange={(e) => void toggleIncludeEmojis(e.target.checked)}
                            className="w-3.5 h-3.5 accent-emerald-600 rounded"
                          />
                          <span
                            style={{ fontSize: metaSize }}
                            className="font-semibold text-slate-700 whitespace-nowrap"
                          >
                            Include emojis
                          </span>
                        </label>
                        <button
                          type="button"
                          disabled={regenBusy || draftsBusy || instructionsSaving}
                          onClick={() => void refreshAi("stage2")}
                          title="Re-run Stage 2 only using AI Context & Memory + Custom Instructions to regenerate the 3 draft options (does not overwrite AI Context & Memory)"
                          style={{ fontSize: `${Math.max(12, fontSize)}px` }}
                          className="px-3.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 disabled:bg-emerald-300 text-white font-bold shadow-sm transition whitespace-nowrap"
                        >
                          {draftsBusy ? "Refreshing…" : "Refresh Drafts"}
                        </button>
                      </div>
                    </div>
                    {draftsError && (
                      <div
                        style={{ fontSize: metaSize }}
                        className="bg-rose-50 border border-rose-200 text-rose-700 rounded-lg p-2"
                      >
                        {draftsError}
                      </div>
                    )}
                    {draftOptions.length > 0 && (
                      <div className="flex flex-col gap-1.5">
                        {draftOptions.map((opt, i) => {
                          const selected = draft === opt.text;
                          return (
                            <button
                              key={`${opt.label}-${i}`}
                              type="button"
                              title={opt.text || "(no reply — dismiss)"}
                              onClick={() => setDraft(opt.text)}
                              style={{ fontSize: Math.max(11, fontSize - 1) }}
                              className={`w-full text-left flex items-start gap-2.5 px-3 py-1.5 rounded-xl border font-semibold transition ${
                                selected
                                  ? "bg-emerald-600 border-emerald-600 text-white shadow-sm"
                                  : "bg-white border-slate-300 text-slate-700 hover:border-emerald-400 hover:text-emerald-700"
                              }`}
                            >
                              <span
                                className={`flex-shrink-0 px-2 py-0.5 rounded-md text-[11px] font-bold ${
                                  selected
                                    ? "bg-emerald-700/70 text-white"
                                    : "bg-slate-100 text-slate-700"
                                }`}
                              >
                                {opt.label}
                              </span>
                              <span
                                className={`flex-1 min-w-0 whitespace-normal break-words leading-snug font-normal ${
                                  selected ? "text-emerald-50" : "text-slate-600"
                                }`}
                              >
                                {opt.text || "(no reply — dismiss)"}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    )}
                    <QuotingBanner
                      target={quotedTarget}
                      onClear={() => setQuotedTarget(null)}
                      metaSize={Math.max(10, fontSize - 2)}
                      subSize={Math.max(11, fontSize - 1)}
                    />
                    <GhostAutocompleteTextarea
                      id="drawer-draft"
                      field="draft"
                      enabled={Boolean(autocompleteEnabled)}
                      conversationId={card.conversationId}
                      triageId={card.triageId}
                      rows={compact ? 2 : 3}
                      value={draft}
                      onChange={(e) => setDraft(e.target.value)}
                      style={bodyTextStyle}
                      className={`w-full border border-slate-300 rounded-xl text-slate-800 focus:outline-none focus:ring-2 focus:ring-emerald-500 font-medium shadow-sm ${
                        compact ? "p-2 leading-snug" : "p-2.5 leading-relaxed"
                      }`}
                      recentMessages={recentMessagesForAutocomplete}
                      memorySummary={overallSummaryText.slice(0, 1000)}
                      quotedKey={
                        quotedTarget ? `${quotedTarget.id}:${quotedTarget.fromMe ? 1 : 0}` : undefined
                      }
                      quotedText={quotedTarget?.text?.slice(0, 500)}
                      customInstructions={chatInstructionsDraft.slice(0, 2000)}
                      includeEmojis={includeEmojis}
                    />
                  </section>

                  {/* Action Buttons pinned below Editable Draft Box */}
                  <div className="sticky bottom-0 z-10 bg-slate-50/95 backdrop-blur-xs md:static md:bg-transparent flex-shrink-0 pt-2 border-t border-slate-200/70 flex flex-wrap items-center justify-between gap-2">
                    <button
                      onClick={onClose}
                      className="px-4 py-2 border border-slate-300 bg-white hover:bg-slate-100 rounded-xl text-slate-700 text-xs font-semibold transition"
                    >
                      Cancel
                    </button>
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        disabled={busy}
                        onClick={() => run(onDismiss)}
                        className="px-3 py-2 text-rose-600 hover:bg-rose-50 rounded-xl text-xs font-semibold transition disabled:opacity-50"
                      >
                        Dismiss
                      </button>
                      <button
                        disabled={busy}
                        onClick={() => void approveNow()}
                        className="px-5 py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-bold shadow-md hover:shadow-lg transition disabled:opacity-50"
                      >
                        {busy ? "Working…" : "Approve & Send to WhatsApp"}
                      </button>
                      {canHandle && (
                        <button
                          disabled={busy}
                          onClick={() => run(onHandle)}
                          className="px-4 py-2.5 border border-slate-400 bg-white hover:bg-slate-100 text-slate-800 rounded-xl text-xs font-bold transition disabled:opacity-50"
                        >
                          Mark Handled
                        </button>
                      )}
                    </div>
                  </div>
                </>
              ) : (
                <>
                  <div className="flex-1 min-h-0 overflow-y-auto pr-0.5 space-y-2">
                    {justSent && (
                      <div
                        style={{ fontSize: metaSize }}
                        className="bg-emerald-50 border border-emerald-200 text-emerald-800 rounded-xl px-3 py-2 font-medium"
                      >
                        Sent to WhatsApp — card moved to <strong>Pending on Recipient</strong>. Type a quick follow-up below or click <strong>Done</strong>.
                      </div>
                    )}
                    <section className={compact ? "space-y-1.5" : "space-y-2"}>
                      <div className="flex items-center justify-between gap-2">
                        <label
                          htmlFor="drawer-followup"
                          style={{ fontSize: labelSize }}
                          className="font-bold uppercase tracking-wider text-slate-700"
                        >
                          Send Follow-up Message
                        </label>
                        {followUpFlash && (
                          <span style={{ fontSize: metaSize }} className="font-bold text-emerald-700">
                            Follow-up sent.
                          </span>
                        )}
                      </div>
                      <QuotingBanner
                        target={quotedTarget}
                        onClear={() => setQuotedTarget(null)}
                        metaSize={Math.max(10, fontSize - 2)}
                        subSize={Math.max(11, fontSize - 1)}
                      />
                      <GhostAutocompleteTextarea
                        id="drawer-followup"
                        field="followup"
                        enabled={Boolean(autocompleteEnabled)}
                        conversationId={card.conversationId}
                        triageId={card.triageId}
                        rows={compact ? 2 : 3}
                        value={followUp}
                        onChange={(e) => setFollowUp(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                            e.preventDefault();
                            void sendFollowUpNow();
                          }
                        }}
                        style={bodyTextStyle}
                        placeholder="Type a follow-up WhatsApp message… (Enter to send, Shift+Enter for newline)"
                        className={`w-full border border-slate-300 rounded-xl text-slate-800 focus:outline-none focus:ring-2 focus:ring-emerald-500 font-medium shadow-sm ${
                          compact ? "p-2 leading-snug" : "p-2.5 leading-relaxed"
                        }`}
                        recentMessages={recentMessagesForAutocomplete}
                        memorySummary={overallSummaryText.slice(0, 1000)}
                        quotedKey={
                          quotedTarget ? `${quotedTarget.id}:${quotedTarget.fromMe ? 1 : 0}` : undefined
                        }
                        quotedText={quotedTarget?.text?.slice(0, 500)}
                        customInstructions={chatInstructionsDraft.slice(0, 2000)}
                        includeEmojis={includeEmojis}
                      />
                    </section>
                  </div>
                  <div className="sticky bottom-0 z-10 bg-slate-50/95 backdrop-blur-xs md:static md:bg-transparent flex-shrink-0 pt-2 border-t border-slate-200/70 flex flex-wrap items-center justify-between gap-2">
                    <button
                      onClick={onClose}
                      className="px-4 py-2 border border-slate-300 bg-white hover:bg-slate-100 rounded-xl text-slate-700 text-xs font-semibold transition"
                    >
                      Done
                    </button>
                    <div className="flex flex-wrap items-center gap-2">
                      {!hasActions && statusPill && (
                        <span
                          className={`text-xs font-bold px-3 py-1.5 rounded-full ${statusPill.className}`}
                        >
                          {statusPill.label}
                        </span>
                      )}
                      {canHandle && (
                        <button
                          disabled={busy}
                          onClick={() => run(onHandle)}
                          className="px-4 py-2.5 border border-slate-400 bg-white hover:bg-slate-100 text-slate-800 rounded-xl text-xs font-bold transition disabled:opacity-50"
                        >
                          Mark Handled
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={busy || !followUp.trim()}
                        onClick={() => void sendFollowUpNow()}
                        className="px-5 py-2.5 bg-emerald-600 hover:bg-emerald-700 disabled:bg-emerald-300 text-white rounded-xl text-xs font-bold shadow-md transition"
                      >
                        {busy ? "Sending…" : "Send Follow-up"}
                      </button>
                    </div>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      </aside>
    </>
  );
}
