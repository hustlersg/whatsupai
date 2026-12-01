#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

/**
 * Render `/etc/caddy/Caddyfile` and the `:8000` portal `index.html` from
 * `instances.json`.
 *
 * Usage:
 *   node render-caddyfile.mjs \
 *     --instances /opt/whatsupai/instances.json \
 *     --portal-dir /opt/whatsupai/current/portal \
 *     --caddyfile /etc/caddy/Caddyfile \
 *     --tls internal|tailscale|off \
 *     --host whatsupai.tailnet.ts.net \
 *     --portal-port 8000 \
 *     --auth-user team \
 *     --auth-hash '$2a$14$...'
 */
function loadCaddyEnv(envPath) {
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

function parseArgs(argv) {
  const baseDir = process.env.WHATSUPAI_BASE_DIR || '/opt/whatsupai'
  const saved = loadCaddyEnv(path.join(baseDir, 'caddy.env'))
  const out = {
    instances: path.join(baseDir, 'instances.json'),
    portalDir: path.join(baseDir, 'current/portal'),
    portalRoot: '',
    caddyfile: '/etc/caddy/Caddyfile',
    tls: process.env.CADDY_TLS || saved.CADDY_TLS || 'internal',
    host: process.env.CADDY_HOST || saved.CADDY_HOST || '',
    portalPort: Number(process.env.CADDY_PORTAL_PORT || saved.CADDY_PORTAL_PORT || 8000),
    authUser: process.env.CADDY_AUTH_USER || saved.CADDY_AUTH_USER || '',
    authHash: process.env.CADDY_AUTH_HASH || saved.CADDY_AUTH_HASH || '',
    allowNoAuth: process.env.ALLOW_NO_AUTH === '1',
  }
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i]
    const v = argv[i + 1]
    if (k === '--instances' && v) { out.instances = v; i++ }
    else if (k === '--portal-dir' && v) { out.portalDir = v; i++ }
    else if (k === '--portal-root' && v) { out.portalRoot = v; i++ }
    else if (k === '--caddyfile' && v) { out.caddyfile = v; i++ }
    else if (k === '--tls' && v) { out.tls = v; i++ }
    else if (k === '--host' && v !== undefined) { out.host = v; i++ }
    else if (k === '--portal-port' && v) { out.portalPort = Number(v); i++ }
    else if (k === '--auth-user' && v !== undefined) { out.authUser = v; i++ }
    else if (k === '--auth-hash' && v !== undefined) { out.authHash = v; i++ }
    else if (k === '--allow-no-auth') { out.allowNoAuth = true }
  }
  return out
}

function escHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]))
}

function siteAddress(host, port, tlsMode) {
  if (tlsMode === 'off') {
    return host ? `http://${host}:${port}` : `http://:${port}`
  }
  return host ? `https://${host}:${port}` : `:${port}`
}

function tlsDirective(tlsMode) {
  if (tlsMode === 'internal') return '  tls internal\n'
  // 'tailscale' uses Caddy's automatic Tailscale cert integration when host is *.ts.net,
  // or explicit cert paths if provided; 'off' serves plain HTTP (e.g. behind Tailscale Serve).
  return ''
}

function authBlock(user, hash) {
  if (!user || !hash) return ''
  return `  basic_auth {\n    ${user} ${hash}\n  }\n`
}

const opts = parseArgs(process.argv.slice(2))
if (opts.tls !== 'off' && (!opts.authUser || !opts.authHash) && !opts.allowNoAuth) {
  console.error(
    'ERROR: CADDY_AUTH_USER and CADDY_AUTH_HASH are required when TLS is enabled ' +
    '(generate hash with `caddy hash-password`, or pass --allow-no-auth / ALLOW_NO_AUTH=1 for local testing).',
  )
  process.exit(1)
}
if (opts.tls === 'internal' && !opts.host) {
  console.warn(
    'WARNING: CADDY_HOST is empty with tls internal — browsers will show a hostname mismatch warning unless CADDY_HOST is set and Caddy internal root CA is trusted.',
  )
}
const raw = fs.existsSync(opts.instances)
  ? JSON.parse(fs.readFileSync(opts.instances, 'utf8'))
  : { instances: [] }
const instances = Array.isArray(raw.instances) ? raw.instances : []
const portalRoot = opts.portalRoot || opts.portalDir

const seenCaddyPorts = new Set([opts.portalPort])
for (const inst of instances) {
  const cp = Number(inst.caddyPort)
  if (seenCaddyPorts.has(cp)) {
    console.error(`ERROR: duplicate Caddy port ${cp} (collides with portal :${opts.portalPort} or another instance)`)
    process.exit(1)
  }
  seenCaddyPorts.add(cp)
}

// 1. Render portal HTML
const templatePath = path.join(__dirname, 'portal-template.html')
const template = fs.readFileSync(templatePath, 'utf8')
const cardsHtml = instances.length === 0
  ? '<div class="empty">No WhatsApp instances configured yet. Run <code>add-instance.sh</code> on the host.</div>'
  : instances.map((inst) => `
      <a class="card" href=":${Number(inst.caddyPort)}/dashboard" data-port="${Number(inst.caddyPort)}">
        <div class="title">
          <span>${escHtml(inst.label || inst.slug)}</span>
          <span class="pill">:${Number(inst.caddyPort)}</span>
        </div>
        <div class="meta">slug: ${escHtml(inst.slug)} · web 127.0.0.1:${Number(inst.webPort)}</div>
        <div class="cta">Open Triage Dashboard →</div>
      </a>`).join('\n')

fs.mkdirSync(opts.portalDir, { recursive: true })
fs.writeFileSync(
  path.join(opts.portalDir, 'index.html'),
  template.replace('<!--INSTANCE_CARDS-->', cardsHtml),
)

// 2. Render Caddyfile (portal :8000 + one origin per instance :8001+; daemon ports NEVER exposed)
const blocks = []
blocks.push(`# Generated by WhatsUpAI render-caddyfile.mjs — do not edit by hand.
# Daemon ports (127.0.0.1:310N) are intentionally NOT proxied here.

${siteAddress(opts.host, opts.portalPort, opts.tls)} {
${tlsDirective(opts.tls)}${authBlock(opts.authUser, opts.authHash)}  root * ${portalRoot}
  file_server
}
`)

for (const inst of instances) {
  const caddyPort = Number(inst.caddyPort)
  const webPort = Number(inst.webPort)
  blocks.push(`${siteAddress(opts.host, caddyPort, opts.tls)} {
${tlsDirective(opts.tls)}${authBlock(opts.authUser, opts.authHash)}  reverse_proxy 127.0.0.1:${webPort} {
    flush_interval -1
  }
}
`)
}

fs.mkdirSync(path.dirname(opts.caddyfile), { recursive: true })
fs.writeFileSync(opts.caddyfile, blocks.join('\n'))
console.log(`Rendered ${opts.caddyfile} (${instances.length} instance(s)) and ${path.join(opts.portalDir, 'index.html')}`)
