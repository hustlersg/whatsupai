"use client";

import { useCallback, useEffect, useState } from "react";
import type {
  DashboardCard,
  DashboardContact,
  DashboardPayload,
  ThreadMessage,
} from "@/lib/dashboard";
import KanbanBoard from "@/components/KanbanBoard";
import ContactDirectory from "@/components/ContactDirectory";
import AllChats from "@/components/AllChats";
import SettingsPanel from "@/components/SettingsPanel";

type Tab = "kanban" | "chats" | "contacts" | "settings";

const DASHBOARD_FONT_SIZE_KEY = "whatsupai.dashboard.fontSize";
const MIN_FONT_SIZE = 11;
const MAX_FONT_SIZE = 20;
const DEFAULT_FONT_SIZE = 13;

export default function DashboardPage() {
  const [payload, setPayload] = useState<DashboardPayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>("kanban");
  const [live, setLive] = useState<"connecting" | "live" | "offline">("connecting");
  const [lastUpdatedAt, setLastUpdatedAt] = useState<Date | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [realtimeTick, setRealtimeTick] = useState(0);
  const [hasCustomColWidths, setHasCustomColWidths] = useState(false);
  const [resetColWidthsTick, setResetColWidthsTick] = useState(0);
  const [fontSize, setFontSize] = useState<number>(DEFAULT_FONT_SIZE);
  const [instanceLabel, setInstanceLabel] = useState<string | null>(null);
  const [workerHealth, setWorkerHealth] = useState<{
    mock: boolean;
    daemonConfigured: boolean;
    streamOpen: boolean;
  } | null>(null);
  const refresh = useCallback(async () => {
    setRefreshing(true);
    try {
      const res = await fetch("/api/dashboard", { cache: "no-store" });
      if (res.status === 503) {
        const body = (await res.json()) as { message?: string };
        setError(body.message ?? "Supabase is not configured.");
        setPayload(null);
        return;
      }
      if (!res.ok) throw new Error(`Board fetch failed (${res.status})`);
      setPayload((await res.json()) as DashboardPayload);
      setLastUpdatedAt(new Date());
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load board");
    } finally {
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  useEffect(() => {
    try {
      const savedSize = Number.parseInt(
        window.localStorage.getItem(DASHBOARD_FONT_SIZE_KEY) ?? "",
        10,
      );
      if (Number.isInteger(savedSize) && savedSize >= MIN_FONT_SIZE && savedSize <= MAX_FONT_SIZE) {
        setFontSize(savedSize);
      }
    } catch {
      // Ignore storage errors in restricted contexts.
    }
  }, []);

  const updateFontSize = useCallback((delta: number) => {
    setFontSize((prev) => {
      const next = Math.min(MAX_FONT_SIZE, Math.max(MIN_FONT_SIZE, prev + delta));
      try {
        window.localStorage.setItem(DASHBOARD_FONT_SIZE_KEY, String(next));
      } catch {}
      return next;
    });
  }, []);

  useEffect(() => {
    let cancelled = false;
    const pollHealth = () => {
      fetch("/api/health", { cache: "no-store" })
        .then((res) => (res.ok ? res.json() : null))
        .then(
          (
            body: {
              instance?: { name?: string | null; slug?: string | null };
              mode?: { mock?: boolean; daemonConfigured?: boolean };
              worker?: { streamOpen?: boolean };
            } | null,
          ) => {
            if (cancelled || !body) return;
            const label = body.instance?.name || body.instance?.slug || null;
            if (label) setInstanceLabel(label);
            setWorkerHealth({
              mock: Boolean(body.mode?.mock),
              daemonConfigured: Boolean(body.mode?.daemonConfigured),
              streamOpen: Boolean(body.worker?.streamOpen),
            });
          },
        )
        .catch(() => {});
    };
    pollHealth();
    const timer = setInterval(pollHealth, 15000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, []);

  // Live updates via SSE relay; EventSource auto-reconnects on drop.
  useEffect(() => {
    const es = new EventSource("/api/realtime");
    es.addEventListener("ready", () => setLive("live"));
    const onChange = () => {
      setLive("live");
      setRealtimeTick((n) => n + 1);
      refresh();
    };
    es.addEventListener("triage", onChange);
    es.addEventListener("conversation", onChange);
    es.addEventListener("outbox", onChange);
    es.onerror = () => setLive("connecting");
    return () => es.close();
  }, [refresh]);

  const actionNeeded = payload?.actionNeeded ?? [];
  const waiting = payload?.waitingOnClient ?? [];
  const handled = payload?.handled ?? [];
  const dismissed = payload?.dismissed ?? [];

  return (
    <div className="h-screen flex flex-col overflow-hidden bg-slate-100 text-slate-900 antialiased">
      {/* TOP HEADER */}
      <header className="bg-white border-b border-slate-200 px-4 sm:px-6 py-3 flex items-center justify-between flex-shrink-0 z-20">
        <div className="flex items-center space-x-3">
          <div className="w-9 h-9 rounded-xl bg-gradient-to-tr from-emerald-600 to-teal-400 flex items-center justify-center text-white shadow-sm font-bold text-lg">
            W
          </div>
          <div>
            <span className="font-bold text-base tracking-tight text-slate-900 flex items-center gap-1.5">
              WhatsUpAI
              <span className="text-[10px] bg-emerald-100 text-emerald-800 font-semibold px-2 py-0.5 rounded-full uppercase tracking-wider">
                {instanceLabel ?? "MVP"}
              </span>
            </span>
            <p className="text-xs text-slate-500 font-medium hidden sm:block">
              Multi-Instance WhatsApp AI Triage &amp; Reply Dashboard
            </p>
          </div>
        </div>

        <div className="flex items-center space-x-3 text-xs">
          <div
            className={`flex items-center gap-1.5 border px-2.5 py-1 rounded-full font-medium shadow-sm ${
              live === "live"
                ? "bg-emerald-50 text-emerald-700 border-emerald-200"
                : "bg-slate-100 text-slate-600 border-slate-200"
            }`}
          >
            <span className="relative flex h-2 w-2">
              {live === "live" && (
                <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75" />
              )}
              <span
                className={`relative inline-flex rounded-full h-2 w-2 ${
                  live === "live" ? "bg-emerald-500" : "bg-slate-400"
                }`}
              />
            </span>
            <span>
              Realtime:{" "}
              <strong>{live === "live" ? "Live Bus" : live === "connecting" ? "Connecting…" : "Offline"}</strong>
            </span>
          </div>
          {workerHealth && (
            <div
              className={`hidden md:flex items-center gap-1.5 border px-2.5 py-1 rounded-full font-medium shadow-sm ${
                workerHealth.mock
                  ? "bg-amber-50 text-amber-800 border-amber-200"
                  : workerHealth.streamOpen
                    ? "bg-emerald-50 text-emerald-700 border-emerald-200"
                    : "bg-slate-100 text-slate-600 border-slate-200"
              }`}
              title={
                workerHealth.mock
                  ? "Mock Mode active (WhatsApp daemon skipped)"
                  : workerHealth.streamOpen
                    ? "SSE webhook stream connected to WhatsApp daemon"
                    : "Waiting for WhatsApp daemon SSE stream"
              }
            >
              <span
                className={`inline-flex rounded-full h-2 w-2 ${
                  workerHealth.mock
                    ? "bg-amber-500"
                    : workerHealth.streamOpen
                      ? "bg-emerald-500"
                      : "bg-slate-400"
                }`}
              />
              <span>
                {workerHealth.mock
                  ? "Mock Mode"
                  : workerHealth.streamOpen
                    ? "WA Stream: Active"
                    : workerHealth.daemonConfigured
                      ? "WA Stream: Connecting…"
                      : "WA Stream: Off"}
              </span>
            </div>
          )}
          <div className="bg-indigo-50 text-indigo-700 border border-indigo-200 px-2.5 py-1 rounded-full font-semibold hidden sm:inline-block">
            $0/mo Infra
          </div>
        </div>
      </header>

      {/* NAV TABS */}
      <div className="bg-white border-b border-slate-200 px-4 sm:px-6 flex items-center justify-between flex-shrink-0 text-xs">
        <div className="flex items-center space-x-1">
          <button
            onClick={() => setTab("kanban")}
            className={`px-4 py-3 font-bold border-b-2 flex items-center gap-2 transition ${
              tab === "kanban"
                ? "border-emerald-600 text-emerald-600"
                : "border-transparent text-slate-500 hover:text-slate-800"
            }`}
          >
            Triage Kanban Board
            <span className="bg-rose-100 text-rose-700 font-bold px-1.5 py-0.5 rounded-full text-[10px]">
              {actionNeeded.length}
            </span>
          </button>
          <button
            onClick={() => setTab("chats")}
            className={`px-4 py-3 font-semibold border-b-2 flex items-center gap-2 transition ${
              tab === "chats"
                ? "border-emerald-600 text-emerald-600"
                : "border-transparent text-slate-500 hover:text-slate-800"
            }`}
          >
            All Chats
            <span className="bg-slate-100 text-slate-600 font-medium px-1.5 py-0.5 rounded-full text-[10px]">
              {payload?.chats?.length ?? 0}
            </span>
          </button>
          <button
            onClick={() => setTab("contacts")}
            className={`px-4 py-3 font-semibold border-b-2 flex items-center gap-2 transition ${
              tab === "contacts"
                ? "border-emerald-600 text-emerald-600"
                : "border-transparent text-slate-500 hover:text-slate-800"
            }`}
          >
            Contact Directory
            <span className="bg-slate-100 text-slate-600 font-medium px-1.5 py-0.5 rounded-full text-[10px]">
              {payload?.contacts.length ?? 0}
            </span>
          </button>
          <button
            onClick={() => setTab("settings")}
            className={`px-4 py-3 font-semibold border-b-2 flex items-center gap-2 transition ${
              tab === "settings"
                ? "border-emerald-600 text-emerald-600"
                : "border-transparent text-slate-500 hover:text-slate-800"
            }`}
          >
            Settings
          </button>
        </div>
        <div className="hidden sm:flex items-center space-x-2 text-slate-500 py-2 flex-shrink-0">
          {tab === "kanban" && hasCustomColWidths && (
            <button
              type="button"
              onClick={() => setResetColWidthsTick((n) => n + 1)}
              className="text-[11px] font-semibold text-slate-600 hover:text-slate-900 bg-slate-100 hover:bg-slate-200 border border-slate-300 rounded-lg px-2.5 py-1 transition whitespace-nowrap flex-shrink-0"
            >
              Reset column widths
            </button>
          )}
          <div
            className="inline-flex items-center rounded-lg border border-slate-300 bg-white overflow-hidden text-xs flex-shrink-0"
            title="Adjust dashboard text size"
          >
            <button
              type="button"
              onClick={() => updateFontSize(-1)}
              disabled={fontSize <= MIN_FONT_SIZE}
              aria-label="Decrease dashboard font size"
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
              aria-label="Increase dashboard font size"
              className="px-2 py-1 font-bold text-slate-600 hover:bg-slate-100 disabled:opacity-40 transition"
            >
              +
            </button>
          </div>
          <span className="whitespace-nowrap">
            Auto-refresh: <strong className="text-emerald-600">Active</strong>
            {lastUpdatedAt && (
              <span className="text-slate-400 ml-1.5">
                · Updated{" "}
                {lastUpdatedAt.toLocaleTimeString([], {
                  hour: "2-digit",
                  minute: "2-digit",
                  second: "2-digit",
                })}
              </span>
            )}
          </span>
          <button
            type="button"
            onClick={refresh}
            disabled={refreshing}
            aria-label="Refresh board now"
            className="p-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-100 hover:border-slate-300 text-slate-700 shadow-xs transition disabled:opacity-50"
            title="Sync board from database now (does not re-run AI)"
          >
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth={2.2}
              strokeLinecap="round"
              strokeLinejoin="round"
              className={`w-4 h-4 ${refreshing ? "animate-spin" : ""}`}
              aria-hidden="true"
            >
              <path d="M21 12a9 9 0 1 1-2.64-6.36" />
              <polyline points="21 3 21 9 15 9" />
            </svg>
          </button>
        </div>
      </div>

      {/* CONTENT — Settings renders even when the board itself is unconfigured:
          it is where operators fix provider/model/retention configuration. */}
      {tab === "settings" ? (
        <SettingsPanel fontSize={fontSize} />
      ) : error ? (
        <main className="flex-1 overflow-y-auto p-6">
          <div className="max-w-2xl mx-auto bg-white border border-amber-200 rounded-2xl p-6 shadow-sm">
            <h2 className="font-bold text-slate-900 mb-2">Dashboard not configured</h2>
            <p className="text-sm text-slate-600 leading-relaxed">{error}</p>
            <p className="text-xs text-slate-400 mt-3">
              See <code className="font-mono">web/.env.example</code> for the required variables.
            </p>
          </div>
        </main>
      ) : !payload ? (
        <main className="flex-1 flex items-center justify-center text-sm text-slate-500">
          Loading board…
        </main>
      ) : tab === "kanban" ? (
        <KanbanBoard
          actionNeeded={actionNeeded}
          waitingOnClient={waiting}
          handled={handled}
          dismissed={dismissed}
          canMove={payload.boardMovesSupported !== false}
          onChanged={refresh}
          resetWidthsTick={resetColWidthsTick}
          onCustomWidthsChange={setHasCustomColWidths}
          fontSize={fontSize}
        />
      ) : tab === "chats" ? (
        <AllChats
          chats={payload.chats ?? []}
          realtimeTick={realtimeTick}
          onSent={refresh}
          fontSize={fontSize}
        />
      ) : (
        <ContactDirectory contacts={payload.contacts} fontSize={fontSize} />
      )}
    </div>
  );
}