import { NextResponse } from "next/server";

/**
 * Lightweight CSRF guard for state-changing API routes (Stage B C2.2).
 * Rejects cross-origin browser requests (`Sec-Fetch-Site: cross-site` or an
 * `Origin` header whose host differs from `Host` / `X-Forwarded-Host`), while
 * allowing same-origin browser requests and non-browser CLI/webhook callers
 * that omit `Origin`.
 */
export function verifySameOrigin(request: Request): NextResponse | null {
  const fetchSite = request.headers.get("sec-fetch-site")?.trim().toLowerCase();
  if (fetchSite === "cross-site") {
    return NextResponse.json(
      { error: "forbidden", message: "Cross-site request rejected" },
      { status: 403 },
    );
  }

  const origin = request.headers.get("origin")?.trim();
  if (!origin) return null;

  let originHost: string;
  try {
    originHost = new URL(origin).host.toLowerCase();
  } catch {
    return NextResponse.json(
      { error: "forbidden", message: "Invalid Origin header" },
      { status: 403 },
    );
  }

  const trustProxy =
    process.env.TRUST_PROXY === "1" || process.env.TRUST_PROXY?.toLowerCase() === "true";
  const forwardedHost = request.headers.get("x-forwarded-host")?.split(",")[0]?.trim().toLowerCase();
  const host = request.headers.get("host")?.trim().toLowerCase();
  const expectedHost = trustProxy ? (forwardedHost || host) : host;

  if (!expectedHost || originHost !== expectedHost) {
    return NextResponse.json(
      { error: "forbidden", message: "Cross-origin request rejected" },
      { status: 403 },
    );
  }
  return null;
}
