"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ChatSummary, ThreadMessage } from "@/lib/dashboard";
import GhostAutocompleteTextarea from "@/components/GhostAutocompleteTextarea";
import {
  canJumpToQuotedInThread,
  mergeThreadMessage,
  msgDomKey,
  QuotedPreviewBubble,
  QuotingBanner,
  scrollToQuotedMessage,
  type QuotedTarget,
} from "@/components/QuotedMessageBlocks";

/**
 * Live two-pane WhatsApp Web-style chat viewer & manual composer for every
 * chat in the WhatsApp daemon store (direct, groups, broadcasts). Subscribes
 * to live SSE updates via `realtimeTick` and sends human-typed messages via
 * POST /api/chats/send (strictly human-initiated, zero LLM calls).
 */

interface Props {
  chats: ChatSummary[];
  realtimeTick?: number;
  onSent?: () => void;
  fontSize?: number;
}

function timeAgo(iso: string | null): string {
  if (!iso) return "—";
  const mins = Math.floor((Date.now() - new Date(iso).getTime()) / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  if (mins < 1440) return `${Math.floor(mins / 60)}h ago`;
  return `${Math.floor(mins / 1440)}d ago`;
}

const KIND_LABELS: Record<ChatSummary["kind"], string | null> = {
  direct: null,
  group: "Group",
  broadcast: "Broadcast",
  other: "Other",
};

export default function AllChats({ chats, realtimeTick = 0, onSent, fontSize = 13 }: Props) {
  const subSize = Math.max(10, fontSize - 1);
  const metaSize = Math.max(10, fontSize - 2);
  const [query, setQuery] = useState("");
  const [selectedJid, setSelectedJid] = useState<string | null>(null);
  const selectedJidRef = useRef<string | null>(null);
  const chatGenRef = useRef(0);
  const loadSeqRef = useRef(0);
  const draftsByJidRef = useRef<Record<string, string>>({});
  const quotesByJidRef = useRef<Record<string, QuotedTarget | null>>({});
  const sendingByJidRef = useRef<Record<string, boolean>>({});
  const confirmedSentByJidRef = useRef<Record<string, ThreadMessage[]>>({});
  const [thread, setThread] = useState<ThreadMessage[]>([]);
  const [threadLoading, setThreadLoading] = useState(false);
  const [threadError, setThreadError] = useState<string | null>(null);
  const [composerText, setComposerText] = useState("");
  const [autocompleteEnabled, setAutocompleteEnabled] = useState(false);
  const [draftEmojisEnabled, setDraftEmojisEnabled] = useState(true);
  const [quotedTarget, setQuotedTarget] = useState<QuotedTarget | null>(null);
  const [highlightedMsgKey, setHighlightedMsgKey] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const shouldScrollBottomRef = useRef(false);

  const q = query.trim().toLowerCase();
  const filtered = q
    ? chats.filter((c) =>
        [c.name, c.jid, c.phone, c.lastMessageText]
          .filter(Boolean)
          .some((v) => String(v).toLowerCase().includes(q)),
      )
    : chats;

  const selectedChat = chats.find((c) => c.jid === selectedJid) ?? null;

  // Bounded conversation context for the inline ghost-text autocomplete (K4d).
  const recentMessagesForAutocomplete = useMemo(
    () =>
      thread.slice(-12).map((m) => ({
        direction: m.direction === "outbound" ? ("outbound" as const) : ("inbound" as const),
        content: m.content.slice(0, 400),
      })),
    [thread],
  );

  const mergeConfirmedSent = useCallback((jid: string, serverMessages: ThreadMessage[]) => {
    const confirmed = confirmedSentByJidRef.current[jid];
    if (!confirmed || confirmed.length === 0) return serverMessages;
    let merged = serverMessages;
    const remaining: ThreadMessage[] = [];
    for (const sent of confirmed) {
      const alreadyInServer = sent.id
        ? serverMessages.some(
            (m) =>
              m.id === sent.id &&
              Boolean(m.fromMe ?? m.direction === "outbound") ===
                Boolean(sent.fromMe ?? sent.direction === "outbound"),
          )
        : serverMessages.some(
            (m) =>
              m.direction === "outbound" &&
              m.content === sent.content &&
              Math.abs(Date.parse(m.created_at) - Date.parse(sent.created_at)) < 15_000,
          );
      if (!alreadyInServer) {
        merged = mergeThreadMessage(merged, sent);
        remaining.push(sent);
      }
    }
    if (remaining.length === 0) {
      delete confirmedSentByJidRef.current[jid];
    } else {
      confirmedSentByJidRef.current[jid] = remaining;
    }
    return merged;
  }, []);

  const loadThread = useCallback(
    async (jid: string, silent: boolean) => {
      const loadGen = chatGenRef.current;
      const mySeq = ++loadSeqRef.current;
      if (!silent) {
        setThreadLoading(true);
        setThreadError(null);
      }
      try {
        const res = await fetch(`/api/dashboard/thread?conversation_id=${encodeURIComponent(jid)}`, {
          cache: "no-store",
        });
        if (!res.ok) throw new Error(`Thread fetch failed (${res.status})`);
        const body = (await res.json()) as {
          messages: ThreadMessage[];
          autocompleteEnabled?: boolean;
          draftEmojisEnabled?: boolean;
        };
        if (
          selectedJidRef.current !== jid ||
          chatGenRef.current !== loadGen ||
          loadSeqRef.current !== mySeq
        ) {
          return;
        }
        const box = scrollRef.current;
        const nearBottom =
          !box || box.scrollHeight - box.scrollTop - box.clientHeight < 120;
        if (!silent || nearBottom) {
          shouldScrollBottomRef.current = true;
        }
        setThread(mergeConfirmedSent(jid, body.messages));
        if (typeof body.autocompleteEnabled === "boolean") {
          setAutocompleteEnabled(body.autocompleteEnabled);
        }
        if (typeof body.draftEmojisEnabled === "boolean") {
          setDraftEmojisEnabled(body.draftEmojisEnabled);
        }
        setThreadError(null);
      } catch (e) {
        if (
          !silent &&
          selectedJidRef.current === jid &&
          chatGenRef.current === loadGen &&
          loadSeqRef.current === mySeq
        ) {
          setThreadError(e instanceof Error ? e.message : "Thread load failed");
        }
      } finally {
        if (!silent && selectedJidRef.current === jid && chatGenRef.current === loadGen) {
          setThreadLoading(false);
        }
      }
    },
    [mergeConfirmedSent],
  );

  const selectChat = (jid: string) => {
    chatGenRef.current += 1;
    loadSeqRef.current += 1;
    selectedJidRef.current = jid;
    setSelectedJid(jid);
    setThread([]);
    setThreadError(null);
    setSendError(null);
    setSending(Boolean(sendingByJidRef.current[jid]));
    setComposerText(draftsByJidRef.current[jid] ?? "");
    setQuotedTarget(quotesByJidRef.current[jid] ?? null);
    setHighlightedMsgKey(null);
    shouldScrollBottomRef.current = true;
    void loadThread(jid, false);
  };

  const contactLabel = selectedChat?.name ?? selectedChat?.phone ?? selectedJid ?? "Contact";

  const updateQuotedTarget = (next: QuotedTarget | null) => {
    setQuotedTarget(next);
    if (selectedJidRef.current) {
      quotesByJidRef.current[selectedJidRef.current] = next;
    }
  };

  const toggleQuoteTarget = (m: ThreadMessage) => {
    if (!m.id || m.quotable === false) return;
    const fromMe = Boolean(m.fromMe ?? m.direction === "outbound");
    const next =
      quotedTarget && quotedTarget.id === m.id && quotedTarget.fromMe === fromMe
        ? null
        : {
            id: m.id,
            fromMe,
            senderName: fromMe ? "You" : (m.senderName || contactLabel),
            text: m.content,
          };
    updateQuotedTarget(next);
  };

  useEffect(() => {
    if (realtimeTick <= 0 || !selectedJidRef.current) return;
    void loadThread(selectedJidRef.current, true);
  }, [realtimeTick, loadThread]);

  useEffect(() => {
    if (shouldScrollBottomRef.current && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
      shouldScrollBottomRef.current = false;
    }
  }, [thread, threadLoading]);

  const scrollToLatest = () => {
    if (scrollRef.current) {
      scrollRef.current.scrollTo({
        top: scrollRef.current.scrollHeight,
        behavior: "smooth",
      });
    }
  };

  const sendMessage = async () => {
    const jid = selectedJidRef.current;
    const sendGen = chatGenRef.current;
    const trimmed = composerText.trim();
    if (!jid || !trimmed || sendingByJidRef.current[jid]) return;
    sendingByJidRef.current[jid] = true;
    setSending(true);
    setSendError(null);
    const quotedRef = quotedTarget
      ? { id: quotedTarget.id, fromMe: quotedTarget.fromMe }
      : undefined;
    try {
      const res = await fetch("/api/chats/send", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          conversationId: jid,
          text: trimmed,
          ...(quotedRef ? { quoted: quotedRef } : {}),
        }),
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
              fromMe: true,
              quotable: true,
              direction: "outbound",
              content: trimmed,
              created_at: new Date().toISOString(),
              senderName: null,
              media: null,
              quoted: null,
            };
      loadSeqRef.current += 1;
      confirmedSentByJidRef.current[jid] = mergeThreadMessage(
        confirmedSentByJidRef.current[jid] ?? [],
        appended,
      );
      draftsByJidRef.current[jid] = "";
      quotesByJidRef.current[jid] = null;
      if (selectedJidRef.current === jid && chatGenRef.current === sendGen) {
        shouldScrollBottomRef.current = true;
        setThread((prev) => mergeThreadMessage(prev, appended));
        setComposerText("");
        setQuotedTarget(null);
      }
      onSent?.();
    } catch (e) {
      if (selectedJidRef.current === jid && chatGenRef.current === sendGen) {
        setSendError(e instanceof Error ? e.message : "Send failed");
      }
    } finally {
      delete sendingByJidRef.current[jid];
      if (selectedJidRef.current === jid) {
        setSending(false);
      }
    }
  };

  return (
    <section className="flex-1 min-h-0 p-3 sm:p-5 overflow-hidden flex flex-col">
      <div className="flex-1 min-h-0 bg-white border border-slate-200 rounded-2xl shadow-sm overflow-hidden grid grid-cols-1 md:grid-cols-[320px_1fr]">
        {/* LEFT SIDEBAR: Search + Chat List */}
        <aside
          className={`min-h-0 flex flex-col border-b md:border-b-0 md:border-r border-slate-200 bg-slate-50/50 ${
            selectedJid ? "hidden md:flex" : "flex"
          }`}
        >
          <div className="p-3 border-b border-slate-200 bg-white flex-shrink-0">
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search by name, phone, or message…"
              className="w-full bg-slate-50 border border-slate-300 rounded-xl px-3 py-2 text-xs text-slate-800 focus:outline-none focus:ring-2 focus:ring-emerald-500"
            />
          </div>
          <div className="flex-1 min-h-0 overflow-y-auto divide-y divide-slate-100">
            {filtered.length === 0 ? (
              <p className="text-xs text-slate-500 text-center py-10 px-4">
                {chats.length === 0
                  ? "No chats available from the backend."
                  : "No chats match your search."}
              </p>
            ) : (
              filtered.map((chat) => {
                const active = selectedJid === chat.jid;
                const kindLabel = KIND_LABELS[chat.kind];
                return (
                  <button
                    key={chat.jid}
                    type="button"
                    onClick={() => selectChat(chat.jid)}
                    className={`w-full text-left px-3.5 py-3 flex items-start gap-3 transition ${
                      active ? "bg-emerald-50 border-l-4 border-l-emerald-600" : "hover:bg-white"
                    }`}
                  >
                    <div className="w-9 h-9 rounded-full bg-slate-200 text-slate-600 flex items-center justify-center font-bold text-sm flex-shrink-0">
                      {(chat.name ?? chat.jid).trim().charAt(0).toUpperCase()}
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span
                            style={{ fontSize: `${fontSize}px` }}
                            className="font-semibold text-slate-900 truncate"
                          >
                            {chat.name ?? chat.jid}
                          </span>
                          {kindLabel && (
                            <span
                              style={{ fontSize: `${metaSize}px` }}
                              className="font-semibold bg-indigo-50 text-indigo-700 border border-indigo-200 px-1.5 py-0.5 rounded-full flex-shrink-0"
                            >
                              {kindLabel}
                            </span>
                          )}
                        </div>
                        <span
                          style={{ fontSize: `${metaSize}px` }}
                          className="text-slate-400 flex-shrink-0"
                        >
                          {timeAgo(chat.lastMessageAt)}
                        </span>
                      </div>
                      {chat.phone && (
                        <p
                          style={{ fontSize: `${metaSize}px` }}
                          className="text-slate-400 font-mono truncate"
                        >
                          {chat.phone}
                        </p>
                      )}
                      <p
                        style={{ fontSize: `${subSize}px` }}
                        className="text-slate-500 truncate mt-0.5"
                      >
                        {chat.lastMessageText ?? (
                          <span className="italic text-slate-400">no messages recorded</span>
                        )}
                      </p>
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </aside>

        {/* RIGHT PANE: Live Scrollable Thread + Manual Composer */}
        <div
          className={`min-h-0 flex flex-col bg-white ${
            selectedJid ? "flex" : "hidden md:flex"
          }`}
        >
          {!selectedJid ? (
            <div className="flex-1 flex flex-col items-center justify-center text-center p-6 text-slate-400">
              <p className="text-sm font-semibold text-slate-600">
                Select a chat — new messages appear here live.
              </p>
              <p className="text-xs mt-1 max-w-md">
                Browse direct chats, groups, and broadcasts, scroll through message history, and send
                manual WhatsApp messages directly without triggering AI.
              </p>
            </div>
          ) : (
            <>
              {/* Chat Header */}
              <div className="px-4 py-3 border-b border-slate-200 bg-slate-50 flex items-center justify-between gap-3 flex-shrink-0">
                <div className="flex items-center gap-2.5 min-w-0">
                  <button
                    type="button"
                    onClick={() => {
                      chatGenRef.current += 1;
                      selectedJidRef.current = null;
                      setSelectedJid(null);
                      setSending(false);
                      setQuotedTarget(null);
                    }}
                    className="md:hidden px-2 py-1 rounded-lg border border-slate-300 bg-white text-xs font-semibold text-slate-700"
                  >
                    ← Chats
                  </button>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <h3 className="font-bold text-sm text-slate-900 truncate">
                        {selectedChat?.name ?? selectedJid}
                      </h3>
                      {selectedChat && KIND_LABELS[selectedChat.kind] && (
                        <span className="text-[10px] font-semibold bg-indigo-50 text-indigo-700 border border-indigo-200 px-1.5 py-0.5 rounded-full flex-shrink-0">
                          {KIND_LABELS[selectedChat.kind]}
                        </span>
                      )}
                    </div>
                    <p className="text-[11px] text-slate-500 font-mono truncate">
                      {selectedChat?.phone ?? selectedJid}
                    </p>
                  </div>
                </div>
                <div className="flex items-center gap-2 flex-shrink-0">
                  {!threadLoading && (
                    <span className="text-[11px] bg-white border border-slate-200 text-slate-600 px-2 py-0.5 rounded-full font-medium">
                      {thread.length} {thread.length === 1 ? "message" : "messages"}
                    </span>
                  )}
                  {thread.length > 3 && (
                    <button
                      type="button"
                      onClick={scrollToLatest}
                      className="text-xs text-emerald-700 hover:text-emerald-900 font-semibold px-2 py-1 rounded-lg hover:bg-emerald-50 transition"
                    >
                      ↓ Latest
                    </button>
                  )}
                </div>
              </div>

              {/* Scrollable Message History */}
              <div
                ref={scrollRef}
                className="flex-1 min-h-0 overflow-y-auto bg-emerald-50/60 p-4 space-y-2"
              >
                {threadLoading && <p className="text-xs text-slate-500">Loading thread…</p>}
                {threadError && (
                  <p className="text-xs text-rose-600 bg-rose-50 border border-rose-200 rounded-lg px-3 py-2">
                    {threadError}
                  </p>
                )}
                {!threadLoading && !threadError && thread.length === 0 && (
                  <p className="text-xs text-slate-500 italic">No messages recorded.</p>
                )}
                {thread.map((m, i) => {
                  const isOutbound = m.direction === "outbound";
                  const msgFromMe = Boolean(m.fromMe ?? isOutbound);
                  const chatSupportsQuote = Boolean(
                    selectedChat
                      ? selectedChat.kind !== "broadcast"
                      : selectedJid &&
                          !selectedJid.endsWith("@newsletter") &&
                          !selectedJid.endsWith("@broadcast"),
                  );
                  const canQuote = chatSupportsQuote && Boolean(m.id && m.quotable !== false);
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
                      style={{ fontSize: `${fontSize}px` }}
                      className={`max-w-[80%] p-2.5 rounded-xl leading-relaxed border shadow-xs transition ${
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
                          metaSize={metaSize}
                          subSize={subSize}
                          canJump={canJumpToQuoted}
                          onJump={() =>
                            scrollToQuotedMessage(
                              scrollRef.current,
                              m.quoted!.id,
                              m.quoted!.fromMe,
                              setHighlightedMsgKey,
                            )
                          }
                        />
                      )}
                      {!isOutbound &&
                        selectedChat?.kind === "group" &&
                        m.senderName && (
                          <p
                            style={{ fontSize: `${metaSize}px` }}
                            className="font-bold text-emerald-700 mb-0.5"
                          >
                            {m.senderName}
                          </p>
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
                          style={{ fontSize: `${metaSize}px` }}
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
                          style={{ fontSize: `${metaSize}px` }}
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
                          style={{ fontSize: `${metaSize}px` }}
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
                            style={{ fontSize: `${metaSize}px` }}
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
                })}
              </div>

              {/* Manual Composer */}
              <div className="p-3 border-t border-slate-200 bg-slate-50 flex-shrink-0 space-y-2">
                {sendError && (
                  <div className="bg-rose-50 border border-rose-200 text-rose-700 text-xs rounded-lg px-3 py-1.5">
                    {sendError}
                  </div>
                )}
                <QuotingBanner
                  target={quotedTarget}
                  onClear={() => updateQuotedTarget(null)}
                  metaSize={metaSize}
                  subSize={subSize}
                />
                <div className="flex items-end gap-2">
                  <div className="flex-1 min-w-0">
                    <GhostAutocompleteTextarea
                      id="allchats-composer"
                      field="composer"
                      enabled={autocompleteEnabled}
                      conversationId={selectedJid ?? ""}
                      triageId={null}
                      rows={2}
                      value={composerText}
                      onChange={(e) => {
                        const val = e.target.value;
                        setComposerText(val);
                        if (selectedJidRef.current) {
                          draftsByJidRef.current[selectedJidRef.current] = val;
                        }
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                          e.preventDefault();
                          void sendMessage();
                        }
                      }}
                      style={{ fontSize: `${fontSize}px` }}
                      placeholder="Type a WhatsApp message… (Enter to send, Shift+Enter for newline)"
                      className="w-full border border-slate-300 rounded-xl px-3 py-2 text-slate-800 focus:outline-none focus:ring-2 focus:ring-emerald-500 resize-none"
                      recentMessages={recentMessagesForAutocomplete}
                      quotedKey={
                        quotedTarget ? `${quotedTarget.id}:${quotedTarget.fromMe ? 1 : 0}` : undefined
                      }
                      quotedText={quotedTarget?.text?.slice(0, 500)}
                      includeEmojis={draftEmojisEnabled}
                    />
                  </div>
                  <button
                    type="button"
                    disabled={sending || !composerText.trim()}
                    onClick={() => void sendMessage()}
                    className="px-4 py-2.5 bg-emerald-600 hover:bg-emerald-700 disabled:bg-emerald-300 text-white rounded-xl text-xs font-bold shadow-sm transition flex-shrink-0"
                  >
                    {sending ? "Sending…" : "Send"}
                  </button>
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </section>
  );
}
