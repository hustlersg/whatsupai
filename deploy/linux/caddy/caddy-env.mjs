import fs from 'node:fs'
import path from 'node:path'

export function loadCaddyEnv(envPath) {
  if (!envPath || !fs.existsSync(envPath)) return {}
  const out = {}
  for (const raw of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const k = line.slice(0, eq).trim()
    let v = line.slice(eq + 1).trim()
    if ((v.startsWith("'") && v.endsWith("'")) || (v.startsWith('"') && v.endsWith('"'))) {
      v = v.slice(1, -1)
    } else {
      const commentIdx = v.indexOf(' #')
      if (commentIdx >= 0) v = v.slice(0, commentIdx).trim()
    }
    if (/[\r\n]/.test(v)) {
      throw new Error(`Invalid newline in ${envPath} for key ${k}`)
    }
    out[k] = v
  }
  return out
}

export function resolvePortalPort(baseDir = process.env.WHATSUPAI_BASE_DIR || '/opt/whatsupai') {
  const saved = loadCaddyEnv(path.join(baseDir, 'caddy.env'))
  const port = Number(process.env.CADDY_PORTAL_PORT || saved.CADDY_PORTAL_PORT || 8000)
  return Number.isFinite(port) && port > 0 ? port : 8000
}
