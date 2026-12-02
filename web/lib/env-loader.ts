import fs from "node:fs";

/**
 * Zero-dependency `.env` loader for standalone Next.js runs (macOS `.app`
 * preview or CLI). Matches `backend/whatsapp/index.js` precedence:
 *   real process.env > INSTANCE_ENV > SHARED_ENV
 *
 * Tracks keys present in `process.env` at boot (`bootEnvKeys`) so `systemd`
 * `EnvironmentFile` and explicit shell overrides are never clobbered, while
 * `reloadInstanceAndSharedEnv()` can hot-reload edits made to `shared.env` or
 * `instance.env` (e.g. adding an API key in the macOS `.app` preview).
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

function readEnvFile(filePath: string | undefined): Record<string, string> {
  const target = filePath?.trim();
  if (!target || !fs.existsSync(target)) return {};
  let content: string;
  try {
    content = fs.readFileSync(target, "utf8");
  } catch {
    return {};
  }
  const out: Record<string, string> = {};
  for (const line of content.split(/\r?\n/)) {
    const parsed = parseEnvLine(line);
    if (!parsed) continue;
    out[parsed[0]] = parsed[1];
  }
  return out;
}

interface EnvLoaderState {
  initialized: boolean;
  bootEnvKeys: Set<string>;
  fileManagedKeys: Set<string>;
}

const ENV_LOADER_KEY = Symbol.for("whatsupai.envLoaderState");

function loaderState(): EnvLoaderState {
  const g = globalThis as unknown as Record<symbol, EnvLoaderState | undefined>;
  let state = g[ENV_LOADER_KEY];
  if (!state) {
    state = {
      initialized: false,
      bootEnvKeys: new Set<string>(),
      fileManagedKeys: new Set<string>(),
    };
    g[ENV_LOADER_KEY] = state;
  }
  return state;
}

function applyEnvFiles(allowReload: boolean): void {
  const state = loaderState();
  if (!state.initialized) {
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined && v.trim() !== "") {
        state.bootEnvKeys.add(k);
      }
    }
    state.initialized = true;
  } else if (!allowReload) {
    return;
  }

  // SHARED_ENV first, then INSTANCE_ENV overrides it; bootEnvKeys always win.
  const merged: Record<string, string> = {
    ...readEnvFile(process.env.SHARED_ENV),
    ...readEnvFile(process.env.INSTANCE_ENV),
  };

  for (const key of state.fileManagedKeys) {
    if (!state.bootEnvKeys.has(key) && !(key in merged)) {
      delete process.env[key];
    }
  }
  state.fileManagedKeys.clear();

  for (const [key, value] of Object.entries(merged)) {
    if (state.bootEnvKeys.has(key)) continue;
    process.env[key] = value;
    state.fileManagedKeys.add(key);
  }
}

export function loadInstanceAndSharedEnv(): void {
  applyEnvFiles(false);
}

export function reloadInstanceAndSharedEnv(): void {
  applyEnvFiles(true);
}
