/**
 * In-process SSE event emitter shared by every Next.js server chunk
 * (triage worker, dashboard route, triage-action route, /api/realtime).
 *
 * The listener Set lives on `globalThis` under a registered Symbol so that
 * `instrumentation.ts` and each compiled route chunk share the exact same
 * emitter instance — module-level Sets would be duplicated per bundle chunk
 * and events fired by the worker would never reach the SSE relay.
 */

type LocalEventListener = (event: string, data: unknown) => void;

const LISTENERS_KEY = Symbol.for("whatsupai.localListeners");

type ListenerRegistry = { listeners: Set<LocalEventListener> };

function registry(): ListenerRegistry {
  const g = globalThis as unknown as Record<symbol, unknown>;
  let reg = g[LISTENERS_KEY] as ListenerRegistry | undefined;
  if (!reg) {
    reg = { listeners: new Set<LocalEventListener>() };
    g[LISTENERS_KEY] = reg;
  }
  return reg;
}

export type { LocalEventListener };

/** Subscribe to local events; returns an unsubscribe function. */
export function addLocalListener(fn: LocalEventListener): () => void {
  const { listeners } = registry();
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/** Fan an event out to every subscriber; a throwing listener is dropped. */
export function notifyLocalEvent(
  event: "triage" | "conversation" | "outbox",
  data: unknown,
): void {
  const { listeners } = registry();
  for (const fn of listeners) {
    try {
      fn(event, data);
    } catch {
      listeners.delete(fn);
    }
  }
}

/** Board-refresh nudge used after local actions (approve / dismiss / handle). */
export function notifyLocal(): void {
  notifyLocalEvent("triage", { eventType: "UPDATE", at: Date.now() });
}
