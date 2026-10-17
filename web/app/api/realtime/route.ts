import { supabaseServiceClient } from "@/lib/supabase";
import { addMockListener } from "@/lib/mock";
import { addLocalListener, backendBaseUrl, isBackendConfigured } from "@/lib/local-backend";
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
    let cleanup: (() => void) | undefined;
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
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

        // Local actions (approve/dismiss) nudge every open dashboard instantly.
        const offLocal = addLocalListener(send);

        let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
        try {
          const upstream = await fetch(`${backendBaseUrl()}/api/events`, {
            headers: { accept: "text/event-stream" },
            cache: "no-store",
          });
          if (upstream.body) {
            reader = upstream.body.getReader();
            send("ready", { at: Date.now() });
            const decoder = new TextDecoder();
            let buffer = "";
            const pump = async () => {
              try {
                for (;;) {
                  const { done, value } = await reader!.read();
                  if (done) break;
                  buffer += decoder.decode(value, { stream: true });
                  const lines = buffer.split("\n");
                  buffer = lines.pop() ?? "";
                  for (const line of lines) {
                    const trimmed = line.trim();
                    if (!trimmed.startsWith("data:")) continue;
                    let payload: { type?: string } | null = null;
                    try {
                      payload = JSON.parse(trimmed.slice(5).trim()) as { type?: string };
                    } catch {
                      continue;
                    }
                    // Map daemon events onto the event names the dashboard
                    // already listens for; all of them trigger a refresh.
                    if (
                      payload?.type === "message.new" ||
                      payload?.type === "chat.updated" ||
                      payload?.type === "sync"
                    ) {
                      send("conversation", { eventType: payload.type, at: Date.now() });
                    } else if (payload?.type === "message.status") {
                      send("outbox", { eventType: payload.type, at: Date.now() });
                    }
                  }
                }
              } catch {
                // upstream dropped — heartbeat + local events keep the stream
                // useful; the browser's EventSource reconnects if it closes.
              }
            };
            void pump();
          } else {
            send("ready", { at: Date.now() });
          }
        } catch {
          // Daemon unreachable — still serve local events so the UI stays live.
          send("ready", { at: Date.now() });
        }

        cleanup = () => {
          if (closed) return;
          closed = true;
          clearInterval(heartbeat);
          offLocal();
          void reader?.cancel().catch(() => {});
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