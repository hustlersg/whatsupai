"use client";

import { useState } from "react";
import type { ChatSummary, ThreadMessage } from "@/lib/dashboard";

/**
 * Read-only viewer for every chat the WhatsApp backend has in its store —
 * including groups and broadcasts that never appear on the triage board.
 * Rows expand inline to the message history via /api/dashboard/thread.
 */

interface Props {
  chats: ChatSummary[];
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

export default function AllChats({ chats }: Props) {
  const [query, setQuery] = useState("");
  const [openJid, setOpenJid] = useState<string | null>(null);
  const [thread, setThread] = useState<ThreadMessage[]>([]);
  const [threadLoading, setThreadLoading] = useState(false);
  const [threadError, setThreadError] = useState<string | null>(null);

  const q = query.trim().toLowerCase();
  const filtered = q
    ? chats.filter((c) =>
        [c.name, c.jid, c.phone, c.lastMessageText]
          .filter(Boolean)
          .some((v) => String(v).toLowerCase().includes(q)),
      )
    : chats;

  const toggle = (jid: string) => {
    if (openJid === jid) {
      setOpenJid(null);
      setThread([]);
      setThreadError(null);
      return;
    }
    setOpenJid(jid);
    setThread([]);
    setThreadError(null);
    setThreadLoading(true);
    fetch(`/api/dashboard/thread?conversation_id=${encodeURIComponent(jid)}`)
      .then(async (res) => {
        if (!res.ok) throw new Error(`Thread fetch failed (${res.status})`);
        const body = (await res.json()) as { messages: ThreadMessage[] };
        setThread(body.messages);
      })
      .catch((e) => setThreadError(e instanceof Error ? e.message : "Thread load failed"))
      .finally(() => setThreadLoading(false));
  };

  return (
    <section className="flex-1 overflow-y-auto p-4 sm:p-6">
      <div className="max-w-3xl mx-auto space-y-3">
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search by name, phone, or message…"
          className="w-full bg-white border border-slate-300 rounded-xl px-4 py-2.5 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-emerald-500 shadow-sm"
        />

        {filtered.length === 0 && (
          <p className="text-xs text-slate-500 text-center py-10">
            {chats.length === 0 ? "No chats available from the backend." : "No chats match your search."}
          </p>
        )}

        <ul className="space-y-2">
          {filtered.map((chat) => {
            const open = openJid === chat.jid;
            const kindLabel = KIND_LABELS[chat.kind];
            return (
              <li
                key={chat.jid}
                className="bg-white border border-slate-200 rounded-xl shadow-sm overflow-hidden"
              >
                <button
                  onClick={() => toggle(chat.jid)}
                  className={`w-full text-left px-4 py-3 flex items-start gap-3 transition hover:bg-slate-50 ${
                    open ? "bg-emerald-50/50" : ""
                  }`}
                >
                  <div className="w-9 h-9 rounded-full bg-slate-200 text-slate-600 flex items-center justify-center font-bold text-sm flex-shrink-0">
                    {(chat.name ?? chat.jid).trim().charAt(0).toUpperCase()}
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="font-semibold text-sm text-slate-900 truncate">
                        {chat.name ?? chat.jid}
                      </span>
                      {kindLabel && (
                        <span className="text-[10px] font-semibold bg-indigo-50 text-indigo-700 border border-indigo-200 px-1.5 py-0.5 rounded-full flex-shrink-0">
                          {kindLabel}
                        </span>
                      )}
                    </div>
                    {chat.phone && (
                      <p className="text-[11px] text-slate-400 font-mono">{chat.phone}</p>
                    )}
                    <p className="text-xs text-slate-500 truncate mt-0.5">
                      {chat.lastMessageText ?? <span className="italic text-slate-400">no messages recorded</span>}
                    </p>
                  </div>
                  <span className="text-[11px] text-slate-400 flex-shrink-0 mt-1">
                    {timeAgo(chat.lastMessageAt)}
                  </span>
                </button>

                {open && (
                  <div className="border-t border-slate-100 bg-slate-50 px-4 py-3 space-y-1.5">
                    {threadLoading && <p className="text-xs text-slate-500">Loading thread…</p>}
                    {threadError && (
                      <p className="text-xs text-rose-600 bg-rose-50 border border-rose-200 rounded-lg px-2 py-1.5">
                        {threadError}
                      </p>
                    )}
                    {!threadLoading && !threadError && thread.length === 0 && (
                      <p className="text-xs text-slate-500 italic">No messages recorded.</p>
                    )}
                    {thread.map((m, i) => (
                      <div
                        key={i}
                        className={`max-w-[85%] p-2 rounded-lg text-xs leading-relaxed border ${
                          m.direction === "inbound"
                            ? "bg-white border-emerald-100 text-slate-800"
                            : "bg-emerald-600 border-emerald-600 text-white ml-auto"
                        }`}
                      >
                        <p className="whitespace-pre-wrap">{m.content}</p>
                        <p
                          className={`text-[10px] mt-1 ${
                            m.direction === "inbound" ? "text-slate-400" : "text-emerald-100"
                          }`}
                        >
                          {m.direction === "inbound" ? "In" : "Out"} •{" "}
                          {new Date(m.created_at).toLocaleString()}
                        </p>
                      </div>
                    ))}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      </div>
    </section>
  );
}
