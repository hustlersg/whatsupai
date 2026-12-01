import { supabaseServiceClient } from "@/lib/supabase";
import { addMockListener } from "@/lib/mock";
import { addLocalListener, isBackendConfigured } from "@/lib/local-backend";
import { ensureTriageWorkerStarted } from "@/lib/triage-worker";
import { isServiceRoleConfigured } from "@/lib/dashboard";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * SSE relay: server subscribes to Supabase Realtime postgres_changes with the
 * service role and forwards change events to the browser as text/event-stream.
 * The browser never sees the service-role key. Client EventSource
 * auto-reconnects when Vercel recycles the function.
 */

export async function GET(request: Request): Promise<Response> {
  if (process.env.TRIAGE_MOCK === "true") {
    let cleanup: (() => void) | undefined;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder();
        let closed = false;
        const send = (event: string, data: unknown) => {
          if (closed) return;
          try {
            controller.enqueue(
              encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
            );
          } catch {
            closed = true;
          }
        };
        const heartbeat = setInterval(() => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(": ping\n\n"));
          } catch {
            closed = true;
          }
        }, 25000);
        send("ready", { at: Date.now() });
        const off = addMockListener(send);
        cleanup = () => {
          if (closed) return;
          closed = true;
          clearInterval(heartbeat);
          off();
          try {
            controller.close();
          } catch {
            /* already closed */
          }
        };
      },
      cancel() {
        cleanup?.();
      },
    });
    request.signal.addEventListener("abort", () => cleanup?.());
    return new Response(stream, {
      headers: {
        "content-type": "text/event-stream",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
      },
    });
  }

  if (isBackendConfigured()) {
    // The background triage worker owns the ONE /api/events connection to the
    // daemon; browsers subscribe to in-process local events through here, so
    // N open dashboards never multiply daemon SSE connections or triage work.
    ensureTriageWorkerStarted();

    let cleanup: (() => void) | undefined;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder();
        let closed = false;
        const send = (event: string, data: unknown) => {
          if (closed) return;
          try {
            controller.enqueue(
              encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
            );
          } catch {
            closed = true;
          }
        };
        const heartbeat = setInterval(() => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(": ping\n\n"));
          } catch {
            closed = true;
          }
        }, 25000);

        // Worker triage events + local actions (approve/dismiss/handle) nudge
        // every open dashboard instantly.
        const offLocal = addLocalListener(send);

        send("ready", { at: Date.now() });

        cleanup = () => {
          if (closed) return;
          closed = true;
          clearInterval(heartbeat);
          offLocal();
          try {
            controller.close();
          } catch {
            /* already closed */
          }
        };
      },
      cancel() {
        cleanup?.();
      },
    });
    request.signal.addEventListener("abort", () => cleanup?.());
    return new Response(stream, {
      headers: {
        "content-type": "text/event-stream",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
      },
    });
  }

  if (!isServiceRoleConfigured()) {
    return new Response(
      JSON.stringify({ error: "not_configured", message: "Supabase service role not configured" }),
      { status: 503, headers: { "content-type": "application/json" } },
    );
  }

  let cleanup: (() => void) | undefined;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      let closed = false;
      const send = (event: string, data: unknown) => {
        if (closed) return;
        try {
          controller.enqueue(
            encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
          );
        } catch {
          closed = true;
        }
      };
      const heartbeat = setInterval(() => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(": ping\n\n"));
        } catch {
          closed = true;
        }
      }, 25000);

      const supabase = supabaseServiceClient();
      const channel = supabase
        .channel("dashboard-relay")
        .on(
          "postgres_changes",
          { event: "*", schema: "public", table: "triage_records" },
          (payload) => send("triage", { eventType: payload.eventType, at: Date.now() }),
        )
        .on(
          "postgres_changes",
          { event: "*", schema: "public", table: "conversations" },
          (payload) => send("conversation", { eventType: payload.eventType, at: Date.now() }),
        )
        .on(
          "postgres_changes",
          { event: "*", schema: "public", table: "outbox" },
          (payload) => send("outbox", { eventType: payload.eventType, at: Date.now() }),
        )
        .subscribe((status) => {
          if (status === "SUBSCRIBED") send("ready", { at: Date.now() });
        });

      cleanup = () => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        supabase.removeChannel(channel);
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      };
    },
    cancel() {
      cleanup?.();
    },
  });

  // Abort when the client disconnects.
  request.signal.addEventListener("abort", () => cleanup?.());

  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
    },
  });
}