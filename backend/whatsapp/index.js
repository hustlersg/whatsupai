import fs from 'node:fs'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { fileURLToPath } from 'node:url'

import dotenv from 'dotenv'
import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  useMultiFileAuthState,
} from 'baileys'
import pino from 'pino'
import QRCode from 'qrcode'

import { createStore } from './store.js'
import { startServer } from './server.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

// Reuse the repo-root .env so secrets live in one place
dotenv.config({ path: path.join(__dirname, '../../.env') })

const AUTH_DIR = path.join(__dirname, 'auth')
const PORT = Number(process.env.PORT || 3001)
const PHONE_NUMBER = process.env.WA_PHONE_NUMBER // e.g. 6591234567 — pairing code instead of QR

const logger = pino({ level: process.env.LOG_LEVEL || 'silent' })
const store = createStore()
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
    ...store.stats(),
  }
}

async function sendText(jid, text) {
  const result = await sock.sendMessage(jid, { text })
  const rec = {
    chat_jid: jid,
    id: result.key.id,
    from_me: 1,
    sender_jid: sock.user?.id || jid,
    push_name: null,
    text,
    status: 1,
    timestamp: Number(result.messageTimestamp) || Math.floor(Date.now() / 1000),
    raw: JSON.stringify(result.message),
  }
  store.saveMessageFromRecord(rec)
  broadcast({ type: 'message.new', message: rec })
  broadcast({ type: 'chat.updated', chats: store.listChats() })
  return result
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
      if (store.saveMessage(m) === 'new') saved++
    }
    console.log(`History sync: ${chats?.length || 0} chats, ${messages?.length || 0} messages (${saved} new stored)`)
    broadcast({ type: 'sync', chats: store.listChats(), saved })
  })

  sock.ev.on('messages.upsert', ({ messages, type }) => {
    for (const m of messages) {
      const outcome = store.saveMessage(m)
      if (outcome === 'skipped') continue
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

if (!fs.existsSync(AUTH_DIR)) {
  fs.mkdirSync(AUTH_DIR, { recursive: true })
}

startServer({ port: PORT, store, events, sendText, getStatus })
start().catch((err) => {
  console.error('Fatal:', err)
  process.exit(1)
})
