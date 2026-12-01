/**
 * Next.js instrumentation hook (stable in Next 15): runs once per server
 * process start (dev, `next start`, standalone). Boots the SSE background
 * triage worker so inbound messages are triaged even with zero browsers open.
 *
 * ZERO top-level side effects: nothing here may open crm.db, touch the
 * network, or start the worker at module import time — `next build` imports
 * this file too (NEXT_PHASE=phase-production-build guards that below).
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  if (process.env.NEXT_PHASE === "phase-production-build") return;

  const { loadInstanceAndSharedEnv } = await import("@/lib/env-loader");
  loadInstanceAndSharedEnv();

  if (process.env.TRIAGE_MOCK === "true") return;
  if (!process.env.WA_BACKEND_URL?.trim()) return;

  const { startTriageWorker } = await import("@/lib/triage-worker");
  startTriageWorker();
}
