import fs from "node:fs";

/**
 * Zero-dependency `.env` loader for standalone Next.js runs (macOS `.app`
 * preview or CLI). Matches `backend/whatsapp/index.js` precedence:
 *   real process.env > INSTANCE_ENV > SHARED_ENV
 *
 * `override: false` semantics: an already-set `process.env[key]` is never
 * overwritten, so loading `INSTANCE_ENV` first and `SHARED_ENV` second lets
 * per-instance overrides win over shared secrets while `systemd`
 * `EnvironmentFile` values always win over both.
 */
function parseEnvLine(rawLine: string): [string, string] | null {
  const trimmed = rawLine.trim();
  if (!trimmed || trimmed.startsWith("#")) return null;
  const withoutExport = trimmed.startsWith("export ") ? trimmed.slice(7).trim() : trimmed;
  const eq = withoutExport.indexOf("=");
  if (eq <= 0) return null;
  const key = withoutExport.slice(0, eq).trim();
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) return null;

  let value = withoutExport.slice(eq + 1).trim();
  if (
    (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
    (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
  ) {
    const quote = value[0];
    value = value.slice(1, -1);
    if (quote === '"') {
      value = value
        .replace(/\\n/g, "\n")
        .replace(/\\r/g, "\r")
        .replace(/\\t/g, "\t")
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, "\\");
    }
  } else {
    const commentIdx = value.indexOf(" #");
    if (commentIdx >= 0) value = value.slice(0, commentIdx).trim();
  }
  return [key, value];
}

function loadOneEnvFile(filePath: string | undefined): void {
  const target = filePath?.trim();
  if (!target || !fs.existsSync(target)) return;
  let content: string;
  try {
    content = fs.readFileSync(target, "utf8");
  } catch {
    return;
  }
  for (const line of content.split(/\r?\n/)) {
    const parsed = parseEnvLine(line);
    if (!parsed) continue;
    const [key, value] = parsed;
    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

export function loadInstanceAndSharedEnv(): void {
  loadOneEnvFile(process.env.INSTANCE_ENV);
  loadOneEnvFile(process.env.SHARED_ENV);
}
