import fs from 'node:fs'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { fileURLToPath } from 'node:url'

import dotenv from 'dotenv'
import makeWASocket, {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  useMultiFileAuthState,
} from 'baileys'
import pino from 'pino'
import QRCode from 'qrcode'

import { createStore, detectMediaInfo } from './store.js'
import { startServer } from './server.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

// Env precedence (override: false — dotenv never clobbers an already-set
// process.env value, e.g. a systemd EnvironmentFile):
//   real process.env > INSTANCE_ENV > SHARED_ENV > repo-root .env
// INSTANCE_ENV (per-number settings) is loaded first so it wins over
// SHARED_ENV (shared API keys/model defaults) loaded second.
if (process.env.INSTANCE_ENV) dotenv.config({ path: process.env.INSTANCE_ENV, override: false })
if (process.env.SHARED_ENV) dotenv.config({ path: process.env.SHARED_ENV, override: false })
if (!process.env.INSTANCE_ENV && !process.env.SHARED_ENV) {
  dotenv.config({ path: path.join(__dirname, '../../.env'), override: false })
}

// Per-instance state root (auth/, whatsapp.db, media/). Unset keeps the
// single-instance in-place layout for backward compatibility.
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : __dirname
const AUTH_DIR = path.join(DATA_DIR, 'auth')
const MEDIA_DIR = path.join(DATA_DIR, 'media')
const DB_PATH = path.join(DATA_DIR, 'whatsapp.db')
fs.mkdirSync(DATA_DIR, { recursive: true })
fs.mkdirSync(AUTH_DIR, { recursive: true })
fs.mkdirSync(MEDIA_DIR, { recursive: true })

const PORT = Number(process.env.PORT || 3001)
const PHONE_NUMBER = process.env.WA_PHONE_NUMBER // e.g. 6591234567 — pairing code instead of QR

const logger = pino({ level: process.env.LOG_LEVEL || 'silent' })
const store = createStore(DB_PATH, { mediaDir: MEDIA_DIR })
const events = new EventEmitter()
const broadcast = (data) => events.emit('broadcast', data)

let sock = null
let connectionState = 'starting'
let currentQrDataUrl = null

function getStatus() {
  return {
    status: connectionState,
    user: sock?.user?.id || null,
    qr: connectionState === 'waiting_for_link' ? currentQrDataUrl : null,
    dataDir: DATA_DIR,
    rawRetentionDays: store.rawRetentionDays(),
    ...store.stats(),
  }
}

async function sendText(jid, text, opts = {}) {
  const sendOpts = opts?.quoted ? { quoted: opts.quoted } : undefined
  const result = await sock.sendMessage(jid, { text }, sendOpts)
  const nowMs = Date.now()
  const ts = Number(result.messageTimestamp) || Math.floor(nowMs / 1000)
  const rec = {
    chat_jid: jid,
    id: result.key.id,
    from_me: 1,
    sender_jid: sock.user?.id || jid,
    push_name: null,
    text,
    status: 1,
    timestamp: ts,
    received_at_ms: ts <= Math.floor(nowMs / 1000) ? Math.max(ts * 1000, nowMs) : ts * 1000,
    raw: JSON.stringify(result.message),
  }
  store.saveMessageFromRecord(rec)
  const saved = store.getMessage(jid, rec.id, 1) ?? rec
  broadcast({ type: 'message.new', message: saved })
  broadcast({ type: 'chat.updated', chats: store.listChats() })
  return { ...result, savedMessage: saved }
}

async function start() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR)
  const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: undefined }))

  sock = makeWASocket({
    version,
    logger,
    browser: Browsers.ubuntu('Chrome'),
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, logger),
    },
    // Lets Baileys fulfil resend requests from the phone using our store
    getMessage: (key) => store.getMessageContent(key.remoteJid, key.id, key.fromMe),
  })

  let pairingRequested = false

  sock.ev.on('creds.update', saveCreds)

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update

    if (qr) {
      connectionState = 'waiting_for_link'
      currentQrDataUrl = await QRCode.toDataURL(qr, { margin: 1, width: 360 })
      broadcast({ type: 'connection', status: connectionState, qr: currentQrDataUrl })
      if (PHONE_NUMBER && !pairingRequested) {
        pairingRequested = true
        // Small delay lets the socket finish negotiation before requesting the code
        setTimeout(async () => {
          try {
            const code = await sock.requestPairingCode(PHONE_NUMBER)
            console.log(`\nPairing code for ${PHONE_NUMBER}: ${code}`)
            console.log('Enter it on your phone: WhatsApp > Settings > Linked devices > Link a device > Link with phone number instead\n')
          } catch (err) {
            console.error('Pairing code request failed:', err.message)
          }
        }, 3000)
      }
    }

    if (connection === 'connecting') {
      connectionState = 'connecting'
      broadcast({ type: 'connection', status: connectionState })
    }

    if (connection === 'open') {
      connectionState = 'connected'
      store.setOwnJids([sock.user?.id, sock.user?.lid])
      console.log(`Connected as linked device: ${sock.user?.id}`)
      broadcast({ type: 'connection', status: connectionState, user: sock.user?.id })
    }

    if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode
      if (statusCode === DisconnectReason.loggedOut) {
        connectionState = 'logged_out'
        broadcast({ type: 'connection', status: connectionState })
        console.log('Device logged out. Delete the auth/ folder to link again.')
        return
      }
      const reason = Object.keys(DisconnectReason).find((k) => DisconnectReason[k] === statusCode) ?? `code ${statusCode}`
      connectionState = 'reconnecting'
      broadcast({ type: 'connection', status: connectionState })
      console.log(`Connection closed (${reason}). Reconnecting...`)
      setTimeout(start, 3000)
    }
  })

  // Initial sync: the phone pushes recent chats/contacts/messages when a device links
  sock.ev.on('messaging-history.set', ({ chats, contacts, messages }) => {
    let saved = 0
    for (const c of chats || []) {
      if (c.id) {
        store.upsertChatRow({
          jid: c.id,
          name: c.name || c.displayName,
          last_message_ts: c.conversationTimestamp ? Number(c.conversationTimestamp) : undefined,
        })
      }
    }
    for (const ct of contacts || []) {
      if (ct.id && (ct.name || ct.notify)) store.setChatName(ct.name || ct.notify, ct.id)
    }
    for (const m of messages || []) {
      if (store.saveMessage(m, { isBackfill: true }) === 'new') saved++
    }
    console.log(`History sync: ${chats?.length || 0} chats, ${messages?.length || 0} messages (${saved} new stored)`)
    broadcast({ type: 'sync', chats: store.listChats(), saved })
  })

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    for (const m of messages) {
      const nowMs = Date.now()
      const ts = Number(m.messageTimestamp)
      const nowSec = Math.floor(nowMs / 1000)
      const isBackfill = type === 'append'
      const receivedAtMs =
        !isBackfill &&
        Number.isFinite(ts) &&
        ts > 0 &&
        (ts === nowSec || (ts === nowSec - 1 && nowMs - ts * 1000 <= 2000))
          ? nowMs
          : undefined
      const outcome = store.saveMessage(m, { isBackfill, receivedAtMs })
      if (outcome === 'skipped') continue

      const mediaInfo = detectMediaInfo(m.message)
      if (mediaInfo?.kind === 'video') {
        // Video bytes are never downloaded per PLAN.md (caption/placeholder only).
        store.saveSkippedMedia({
          chat_jid: m.key.remoteJid,
          message_id: m.key.id,
          from_me: m.key.fromMe ? 1 : 0,
          kind: 'video',
          mime: mediaInfo.mime,
          created_at: Number(m.messageTimestamp),
        })
      } else if (
        (mediaInfo?.kind === 'image' && process.env.IMAGES_ENABLED !== 'false') ||
        (mediaInfo?.kind === 'audio' && process.env.VOICE_ENABLED !== 'false')
      ) {
        try {
          const buffer = await downloadMediaMessage(
            m,
            'buffer',
            {},
            { logger, reuploadRequest: sock.updateMediaMessage },
          )
          if (Buffer.isBuffer(buffer) && buffer.length > 0) {
            store.saveMediaFile({
              chat_jid: m.key.remoteJid,
              message_id: m.key.id,
              from_me: m.key.fromMe ? 1 : 0,
              kind: mediaInfo.kind,
              mime: mediaInfo.mime,
              buffer,
              created_at: Number(m.messageTimestamp),
            })
          }
        } catch (err) {
          console.error(`${mediaInfo.kind} download failed for ${m.key.remoteJid}/${m.key.id}:`, err.message)
        }
      }

      const rec = store.getMessage(m.key.remoteJid, m.key.id, m.key.fromMe ? 1 : 0)
      store.saveChatFromMessage(rec)
      // notify = live or offline-delivered new messages; append = history backfill
      broadcast({ type: 'message.new', message: rec, source: type })
    }
    broadcast({ type: 'chat.updated', chats: store.listChats() })
  })

  sock.ev.on('messages.update', (updates) => {
    for (const u of updates) {
      if (u.update?.status != null && u.key?.remoteJid) {
        store.setStatus(u.key.remoteJid, u.key.id, u.key.fromMe, u.update.status)
        broadcast({
          type: 'message.status',
          chat_jid: u.key.remoteJid,
          id: u.key.id,
          from_me: u.key.fromMe ? 1 : 0,
          status: u.update.status,
        })
      }
    }
  })
}

startServer({ port: PORT, store, events, sendText, getStatus })

// Raw-proto retention: prune once at startup (if enabled), then every 6 hours.
// .unref() so the timer never blocks a clean exit.
const PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000
try {
  const r = store.pruneRaw()
  if (r.deleted > 0) console.log(`Raw retention prune: removed ${r.deleted} rows (retention ${r.retentionDays}d)`)
} catch (err) {
  console.error('Startup prune failed:', err.message)
}
const pruneTimer = setInterval(() => {
  try {
    store.pruneRaw()
  } catch (err) {
    console.error('Prune failed:', err.message)
  }
}, PRUNE_INTERVAL_MS)
pruneTimer.unref()

start().catch((err) => {
  console.error('Fatal:', err)
  process.exit(1)
})
