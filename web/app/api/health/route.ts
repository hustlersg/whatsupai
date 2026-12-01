import { NextResponse } from "next/server";
import { getTriageWorkerStatus } from "@/lib/triage-worker";
import { isBackendConfigured } from "@/lib/wa-daemon";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Lightweight readiness probe for the macOS `.app` launcher, Linux `systemd`
 * health checks, and Caddy upstreams. Never leaks secrets or triggers a full
 * board fetch.
 */
export async function GET(): Promise<NextResponse> {
  return NextResponse.json({
    ok: true,
    mode: {
      mock: process.env.TRIAGE_MOCK === "true",
      daemonConfigured: isBackendConfigured(),
    },
    instance: {
      slug: process.env.INSTANCE_SLUG?.trim() || null,
      name: process.env.INSTANCE_NAME?.trim() || null,
    },
    worker: getTriageWorkerStatus(),
  });
}
