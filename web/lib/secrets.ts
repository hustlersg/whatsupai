/**
 * Shared secret redaction helper (PLAN.md § Live Model Discovery, Stage B C2.1).
 * Ensures API keys, bearer tokens, and `?key=...` query parameters (which
 * Google/Gemini echoes inside error bodies) never reach browser responses OR
 * server logs / systemd journals.
 */

function configuredSecrets(): string[] {
  return [
    process.env.ANTHROPIC_API_KEY,
    process.env.OPENAI_API_KEY,
    process.env.GEMINI_API_KEY,
    process.env.OPENROUTER_API_KEY,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
    process.env.TRIAGE_WEBHOOK_SECRET,
  ]
    .map((value) => value?.trim() ?? "")
    .filter((value) => value.length >= 8);
}

export function sanitizeError(error: unknown, extraSecrets: string[] = []): string {
  let message = error instanceof Error ? error.message : String(error);
  const secrets = [
    ...configuredSecrets(),
    ...extraSecrets.map((s) => (typeof s === "string" ? s.trim() : "")),
  ].filter((s) => s.length >= 8);
  for (const secret of secrets) {
    message = message.split(secret).join("[redacted]");
  }
  message = message.replace(/([?&]key=)[^&\s"'<>]+/gi, "$1[redacted]");
  message = message.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[redacted]");
  // Gemini Decisions API (K3): the key travels in the x-goog-api-key header,
  // which some clients/proxies echo in error dumps — redact every spelling.
  message = message.replace(/(x-goog-api-key["':=\s]+)[^\s"',}]+/gi, "$1[redacted]");
  return message.slice(0, 500);
}
