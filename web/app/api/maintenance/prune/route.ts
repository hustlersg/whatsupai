import { NextResponse } from "next/server";
import { verifySameOrigin } from "@/lib/csrf";
import { pruneDaemonRaw, readInstanceSettings } from "@/lib/settings";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Manual retention prune — proxies to the WhatsApp daemon's
 * `/api/maintenance/prune` (never touching daemon-owned sqlite files from the
 * web process). `retentionDays` may be an integer >= 0 or "off"; when absent
 * the persisted `retention_days` setting applies. 503 when the daemon is not
 * configured or unreachable; a canned success in TRIAGE_MOCK mode.
 */
interface PruneBody {
  retentionDays?: number | string | null;
}

const MAX_RETENTION_DAYS = 3650;

export async function POST(request: Request): Promise<NextResponse> {
  const csrfError = verifySameOrigin(request);
  if (csrfError) return csrfError;

  let body: PruneBody = {};
  try {
    body = (await request.json()) as PruneBody;
  } catch {
    body = {};
  }

  let days: number;
  const given = body.retentionDays;
  if (typeof given === "number" && Number.isInteger(given) && given >= 0) {
    days = Math.min(given, MAX_RETENTION_DAYS);
  } else if (given === "off") {
    days = 0;
  } else if (given === undefined || given === null || given === "") {
    days = readInstanceSettings().retention_days;
  } else {
    return NextResponse.json(
      { ok: false, error: "retentionDays must be an integer >= 0 or \"off\"" },
      { status: 400 },
    );
  }

  if (process.env.TRIAGE_MOCK === "true") {
    return NextResponse.json({
      ok: true,
      deleted: 0,
      mediaDeleted: 0,
      retentionDays: days === 0 ? null : days,
    });
  }

  const outcome = await pruneDaemonRaw(days);
  if (!outcome.ok) {
    return NextResponse.json(
      { ok: false, error: outcome.error ?? "daemon prune failed" },
      { status: 503 },
    );
  }
  return NextResponse.json({
    ok: true,
    deleted: outcome.deleted ?? 0,
    mediaDeleted: outcome.mediaDeleted ?? 0,
    retentionDays: outcome.retentionDays ?? null,
  });
}
