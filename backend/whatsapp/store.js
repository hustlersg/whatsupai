import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import Database from 'better-sqlite3'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

// Extract displayable text from a WAMessageContent proto
export function extractText(message) {
  if (!message) return null
  return (
    message.conversation ||
    message.extendedTextMessage?.text ||
    message.imageMessage?.caption ||
    message.videoMessage?.caption ||
    message.documentMessage?.caption ||
    message.documentWithCaptionMessage?.message?.documentMessage?.caption ||
    message.liveLocationMessage?.caption ||
    message.contactMessage?.displayName ||
    (message.reactionMessage ? `reacted ${message.reactionMessage.text}` : null) ||
    null
  )
}

// Resolve the raw-proto retention setting. Accepts an explicit override
// (integer >= 0, or 'off') or falls back to the RAW_RETENTION_DAYS env var
// (default 7). '0', 'off', 'manual', and values <= 0 disable auto-pruning.
// Returns { enabled: true, days: <int> } or { enabled: false, days: null }.
export function resolveRetention(value) {
  let v = value
  if (v === undefined || v === null || v === '') v = process.env.RAW_RETENTION_DAYS
  if (v === undefined || v === null || v === '') return { enabled: true, days: 7 }
  if (typeof v === 'number') {
    return Number.isInteger(v) && v > 0 ? { enabled: true, days: v } : { enabled: false, days: null }
  }
  const s = String(v).trim().toLowerCase()
  if (s === 'off' || s === 'manual') return { enabled: false, days: null }
  const n = Number(s)
  return Number.isInteger(n) && n > 0 ? { enabled: true, days: n } : { enabled: false, days: null }
}

export function createStore(dbPath = path.join(__dirname, 'whatsapp.db')) {
  const db = new Database(dbPath)

  // WAL hygiene for a long-lived daemon: readers never block the writer,
  // lock contention backs off instead of throwing, and the -wal file is
  // auto-checkpointed and size-capped.
  db.pragma('journal_mode = WAL')
  db.pragma('busy_timeout = 5000')
  db.pragma('wal_autocheckpoint = 1000')
  db.pragma('journal_size_limit = 67108864')

  db.exec(`
    CREATE TABLE IF NOT EXISTS chats (
      jid TEXT PRIMARY KEY,
      name TEXT,
      last_message_text TEXT,
      last_message_ts INTEGER,
      updated_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS messages (
      chat_jid TEXT NOT NULL,
      id TEXT NOT NULL,
      from_me INTEGER NOT NULL,
      sender_jid TEXT,
      push_name TEXT,
      text TEXT,
      status INTEGER DEFAULT 0,
      timestamp INTEGER NOT NULL,
      raw TEXT,
      PRIMARY KEY (chat_jid, id, from_me)
    );
    CREATE INDEX IF NOT EXISTS idx_messages_chat_ts ON messages (chat_jid, timestamp);
    CREATE TABLE IF NOT EXISTS message_raw (
      chat_jid TEXT NOT NULL,
      id TEXT NOT NULL,
      from_me INTEGER NOT NULL,
      raw TEXT NOT NULL,
      timestamp INTEGER NOT NULL,
      PRIMARY KEY (chat_jid, id, from_me)
    );
    CREATE INDEX IF NOT EXISTS idx_message_raw_ts ON message_raw (timestamp);
  `)

  // One-time migration for legacy DBs: the protobuf JSON used to live inline
  // in messages.raw — copy it into the prunable message_raw side table.
  const legacyRawCount = db.prepare('SELECT COUNT(*) AS n FROM messages WHERE raw IS NOT NULL').get().n
  if (legacyRawCount > 0) {
    db.exec(`
      INSERT OR IGNORE INTO message_raw (chat_jid, id, from_me, raw, timestamp)
      SELECT chat_jid, id, from_me, raw, timestamp FROM messages WHERE raw IS NOT NULL;
      UPDATE messages SET raw = NULL WHERE raw IS NOT NULL;
    `)
    console.log(`Migrated ${legacyRawCount} legacy message rows: protobuf raw moved from messages to message_raw`)
  }

  const stmts = {
    insertMessage: db.prepare(`
      INSERT OR REPLACE INTO messages (chat_jid, id, from_me, sender_jid, push_name, text, status, timestamp, raw)
      VALUES (@chat_jid, @id, @from_me, @sender_jid, @push_name, @text, @status, @timestamp, @raw)
    `),
    upsertRaw: db.prepare(`
      INSERT OR REPLACE INTO message_raw (chat_jid, id, from_me, raw, timestamp)
      VALUES (@chat_jid, @id, @from_me, @raw, @timestamp)
    `),
    getRaw: db.prepare('SELECT raw FROM message_raw WHERE chat_jid = ? AND id = ? AND from_me = ?'),
    pruneRawByTs: db.prepare('DELETE FROM message_raw WHERE timestamp < ?'),
    upsertChat: db.prepare(`
      INSERT INTO chats (jid, name, last_message_text, last_message_ts, updated_at)
      VALUES (@jid, @name, @text, @ts, @ts)
      ON CONFLICT(jid) DO UPDATE SET
        name = COALESCE(excluded.name, chats.name),
        last_message_text = CASE
          WHEN excluded.last_message_ts >= COALESCE(chats.last_message_ts, 0)
          THEN COALESCE(excluded.last_message_text, chats.last_message_text)
          ELSE chats.last_message_text END,
        last_message_ts = MAX(chats.last_message_ts, excluded.last_message_ts),
        updated_at = MAX(chats.updated_at, excluded.updated_at)
    `),
    setChatName: db.prepare('UPDATE chats SET name = COALESCE(?, name) WHERE jid = ?'),
    setStatus: db.prepare('UPDATE messages SET status = ? WHERE chat_jid = ? AND id = ? AND from_me = ?'),
    listChats: db.prepare('SELECT * FROM chats ORDER BY COALESCE(updated_at, last_message_ts, 0) DESC'),
    latestMessages: db.prepare(
      'SELECT * FROM messages WHERE chat_jid = ? ORDER BY timestamp DESC, rowid DESC LIMIT ?'
    ),
    messagesAfter: db.prepare(
      'SELECT * FROM messages WHERE chat_jid = ? AND timestamp > ? ORDER BY timestamp ASC, rowid ASC LIMIT 500'
    ),
    getMessage: db.prepare('SELECT * FROM messages WHERE chat_jid = ? AND id = ? AND from_me = ?'),
    countMessages: db.prepare('SELECT COUNT(*) AS n FROM messages'),
    countRaw: db.prepare('SELECT COUNT(*) AS n FROM message_raw'),
  }

  const store = {
    db,

    // Store one WAMessage. Returns 'new' | 'replaced' | 'skipped'.
    saveMessage(m) {
      if (!m?.key?.remoteJid || !m?.message) return 'skipped'
      if (m.message.protocolMessage || m.message.senderKeyDistributionMessage) return 'skipped'
      const raw = JSON.stringify(m.message)
      // messages.raw stays null: the protobuf JSON lives in message_raw so it
      // can be pruned by retention without touching retained chat history.
      const rec = {
        chat_jid: m.key.remoteJid,
        id: m.key.id,
        from_me: m.key.fromMe ? 1 : 0,
        sender_jid: m.key.participant || m.key.remoteJid,
        push_name: m.pushName || null,
        text: extractText(m.message),
        status: m.status ?? 0,
        timestamp: Number(m.messageTimestamp),
        raw: null,
      }
      const existed = !!store.getMessage(rec.chat_jid, rec.id, rec.from_me)
      stmts.insertMessage.run(rec)
      stmts.upsertRaw.run({
        chat_jid: rec.chat_jid,
        id: rec.id,
        from_me: rec.from_me,
        raw,
        timestamp: rec.timestamp,
      })
      return existed ? 'replaced' : 'new'
    },

    // Insert an already-built record (used for outgoing messages we send ourselves)
    saveMessageFromRecord(rec) {
      const raw = rec.raw ?? null
      stmts.insertMessage.run({ ...rec, raw: null })
      if (raw != null) {
        stmts.upsertRaw.run({
          chat_jid: rec.chat_jid,
          id: rec.id,
          from_me: rec.from_me,
          raw,
          timestamp: rec.timestamp,
        })
      }
    },

    getMessage(chatJid, id, fromMe) {
      return stmts.getMessage.get(chatJid, id, fromMe ? 1 : 0)
    },

    setChatName(name, jid) {
      stmts.setChatName.run(name, jid)
    },

    saveChatFromMessage(rec) {
      stmts.upsertChat.run({
        jid: rec.chat_jid,
        name: null,
        text: rec.text,
        ts: rec.timestamp,
      })
      if (rec.push_name && !rec.from_me) {
        stmts.setChatName.run(rec.push_name, rec.chat_jid)
      }
    },

    upsertChatRow(chat) {
      stmts.upsertChat.run({
        jid: chat.jid,
        name: chat.name || null,
        text: chat.last_message_text || null,
        ts: chat.last_message_ts || chat.updated_at || 0,
      })
    },

    setStatus(chatJid, id, fromMe, status) {
      stmts.setStatus.run(status, chatJid, id, fromMe ? 1 : 0)
    },

    listChats() {
      return stmts.listChats.all()
    },

    getMessages(chatJid, { after, limit = 50 } = {}) {
      if (after) {
        return stmts.messagesAfter.all(chatJid, after)
      }
      const rows = stmts.latestMessages.all(chatJid, limit)
      return rows.reverse()
    },

    // For Baileys's getMessage retry hook: returns the stored proto content,
    // preferring the prunable message_raw side table over legacy messages.raw.
    getMessageContent(chatJid, id, fromMe) {
      const normalized = fromMe ? 1 : 0
      let raw = stmts.getRaw.get(chatJid, id, normalized)?.raw ?? null
      if (raw == null) raw = stmts.getMessage.get(chatJid, id, normalized)?.raw ?? null
      if (!raw) return { conversation: '' }
      try {
        return JSON.parse(raw)
      } catch {
        return { conversation: '' }
      }
    },

    // Delete message_raw protobufs older than the retention window, then
    // checkpoint/truncate the WAL and optimize. Pass an explicit integer (days)
    // or 'off'; with no argument the RAW_RETENTION_DAYS env setting applies.
    // Returns { deleted, retentionDays } (retentionDays is null when pruning
    // is disabled).
    pruneRaw(retentionDays) {
      const { enabled, days } = resolveRetention(retentionDays)
      let deleted = 0
      if (enabled) {
        const cutoff = Math.floor(Date.now() / 1000) - days * 86400
        deleted = stmts.pruneRawByTs.run(cutoff).changes
      }
      db.pragma('wal_checkpoint(TRUNCATE)')
      db.pragma('optimize')
      return { deleted, retentionDays: enabled ? days : null }
    },

    // Effective RAW_RETENTION_DAYS value for /api/status (days, or null = off).
    rawRetentionDays() {
      return resolveRetention(undefined).days
    },

    // Safe live backup: checkpoint + truncate the WAL, then stream a
    // consistent snapshot to destPath without blocking the daemon.
    async backupTo(destPath) {
      if (fs.existsSync(destPath)) fs.rmSync(destPath)
      db.pragma('wal_checkpoint(TRUNCATE)')
      await db.backup(destPath)
      return destPath
    },

    stats() {
      return {
        chats: store.listChats().length,
        messages: stmts.countMessages.get().n,
        raw: stmts.countRaw.get().n,
      }
    },
  }

  return store
}
