import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import Database from 'better-sqlite3'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

const MAX_MEDIA_BYTES = 25 * 1024 * 1024

const MIME_TO_EXT = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'audio/ogg': 'ogg',
  'audio/opus': 'opus',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/mp4': 'm4a',
  'audio/aac': 'aac',
  'audio/wav': 'wav',
  'audio/webm': 'webm',
}

/** Unwrap Baileys ephemeral / viewOnce / documentWithCaption wrappers. */
export function unwrapMessageContent(message) {
  let cur = message
  for (let i = 0; i < 4 && cur && typeof cur === 'object'; i++) {
    if (cur.ephemeralMessage?.message) {
      cur = cur.ephemeralMessage.message
    } else if (cur.viewOnceMessage?.message) {
      cur = cur.viewOnceMessage.message
    } else if (cur.viewOnceMessageV2?.message) {
      cur = cur.viewOnceMessageV2.message
    } else if (cur.viewOnceMessageV2Extension?.message) {
      cur = cur.viewOnceMessageV2Extension.message
    } else if (cur.documentWithCaptionMessage?.message) {
      cur = cur.documentWithCaptionMessage.message
    } else {
      break
    }
  }
  return cur
}

/** Detect image, audio, or video media in a WAMessageContent proto (null for text/other). */
export function detectMediaInfo(message) {
  const inner = unwrapMessageContent(message)
  if (!inner || typeof inner !== 'object') return null
  if (inner.imageMessage) {
    return {
      kind: 'image',
      mime: inner.imageMessage.mimetype || 'image/jpeg',
    }
  }
  if (inner.audioMessage) {
    return {
      kind: 'audio',
      mime: inner.audioMessage.mimetype || 'audio/ogg; codecs=opus',
      ptt: Boolean(inner.audioMessage.ptt),
    }
  }
  if (inner.videoMessage || inner.ptvMessage) {
    const vid = inner.videoMessage || inner.ptvMessage
    return {
      kind: 'video',
      mime: vid.mimetype || 'video/mp4',
    }
  }
  return null
}

// Extract displayable text from a WAMessageContent proto
export function extractText(message) {
  const inner = unwrapMessageContent(message)
  if (!inner) return null
  if (inner.videoMessage || inner.ptvMessage) {
    const caption = (inner.videoMessage || inner.ptvMessage)?.caption?.trim()
    return caption ? `[video] ${caption}` : '[video]'
  }
  if (inner.imageMessage) {
    const caption = inner.imageMessage.caption?.trim()
    return caption || '[image]'
  }
  if (inner.audioMessage) {
    return inner.audioMessage.ptt ? '[voice note]' : '[audio]'
  }
  return (
    inner.conversation ||
    inner.extendedTextMessage?.text ||
    inner.documentMessage?.caption ||
    inner.liveLocationMessage?.caption ||
    inner.contactMessage?.displayName ||
    (inner.reactionMessage ? `reacted ${inner.reactionMessage.text}` : null) ||
    null
  )
}

// Resolve the raw-proto & media retention setting. Accepts an explicit override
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

function sanitizeSegment(raw) {
  const cleaned = String(raw ?? '').replace(/[^A-Za-z0-9._@-]/g, '_')
  if (!cleaned || cleaned === '.' || cleaned === '..') return '_'
  return cleaned.slice(0, 160)
}

function extForMime(mime) {
  const base = String(mime ?? '').split(';', 1)[0].trim().toLowerCase()
  return MIME_TO_EXT[base] || 'bin'
}

export function createStore(dbPath = path.join(__dirname, 'whatsapp.db'), options = {}) {
  const db = new Database(dbPath)
  const mediaDir = path.resolve(options.mediaDir || path.join(path.dirname(dbPath), 'media'))
  fs.mkdirSync(mediaDir, { recursive: true })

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
    CREATE TABLE IF NOT EXISTS media (
      chat_jid TEXT NOT NULL,
      message_id TEXT NOT NULL,
      from_me INTEGER NOT NULL DEFAULT 0,
      kind TEXT NOT NULL,
      mime TEXT,
      size_bytes INTEGER,
      sha256 TEXT,
      rel_path TEXT,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (chat_jid, message_id, from_me)
    );
    CREATE INDEX IF NOT EXISTS idx_media_created_at ON media (created_at);
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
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
    upsertMedia: db.prepare(`
      INSERT OR REPLACE INTO media (chat_jid, message_id, from_me, kind, mime, size_bytes, sha256, rel_path, created_at)
      VALUES (@chat_jid, @message_id, @from_me, @kind, @mime, @size_bytes, @sha256, @rel_path, @created_at)
    `),
    getMedia: db.prepare('SELECT * FROM media WHERE chat_jid = ? AND message_id = ? AND from_me = ?'),
    getMediaAnyFromMe: db.prepare('SELECT * FROM media WHERE chat_jid = ? AND message_id = ? LIMIT 1'),
    expiredMedia: db.prepare('SELECT chat_jid, message_id, from_me, rel_path FROM media WHERE created_at < ? AND rel_path IS NOT NULL'),
    clearMediaPath: db.prepare('UPDATE media SET rel_path = NULL WHERE chat_jid = ? AND message_id = ? AND from_me = ?'),
    countAvailableMedia: db.prepare('SELECT COUNT(*) AS n FROM media WHERE rel_path IS NOT NULL'),
    getMeta: db.prepare('SELECT value FROM meta WHERE key = ?'),
    setMeta: db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)'),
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
    latestMessages: db.prepare(`
      SELECT m.*, md.kind AS media_kind, md.mime AS media_mime, md.size_bytes AS media_size_bytes, md.rel_path AS media_rel_path
      FROM messages m
      LEFT JOIN media md ON md.chat_jid = m.chat_jid AND md.message_id = m.id AND md.from_me = m.from_me
      WHERE m.chat_jid = ?
      ORDER BY m.timestamp DESC, m.rowid DESC
      LIMIT ?
    `),
    messagesAfter: db.prepare(`
      SELECT m.*, md.kind AS media_kind, md.mime AS media_mime, md.size_bytes AS media_size_bytes, md.rel_path AS media_rel_path
      FROM messages m
      LEFT JOIN media md ON md.chat_jid = m.chat_jid AND md.message_id = m.id AND md.from_me = m.from_me
      WHERE m.chat_jid = ? AND m.timestamp > ?
      ORDER BY m.timestamp ASC, m.rowid ASC
      LIMIT 500
    `),
    getMessage: db.prepare(`
      SELECT m.*, md.kind AS media_kind, md.mime AS media_mime, md.size_bytes AS media_size_bytes, md.rel_path AS media_rel_path
      FROM messages m
      LEFT JOIN media md ON md.chat_jid = m.chat_jid AND md.message_id = m.id AND md.from_me = m.from_me
      WHERE m.chat_jid = ? AND m.id = ? AND m.from_me = ?
    `),
    countMessages: db.prepare('SELECT COUNT(*) AS n FROM messages'),
    countRaw: db.prepare('SELECT COUNT(*) AS n FROM message_raw'),
  }

  function resolveMediaFilePath(relPath) {
    if (!relPath || typeof relPath !== 'string') return null
    const resolved = path.resolve(mediaDir, relPath)
    if (!resolved.startsWith(mediaDir + path.sep)) return null
    return resolved
  }

  function formatMessageRow(row) {
    if (!row) return row
    const { media_kind, media_mime, media_size_bytes, media_rel_path, ...rest } = row
    if (!media_kind) return rest
    const absPath = resolveMediaFilePath(media_rel_path)
    const available = Boolean(absPath && fs.existsSync(absPath))
    return {
      ...rest,
      media: {
        kind: media_kind,
        mime: media_mime ?? null,
        size_bytes: media_size_bytes ?? null,
        available,
      },
    }
  }

  function effectiveRetention(explicitValue) {
    if (explicitValue !== undefined && explicitValue !== null && explicitValue !== '') {
      return resolveRetention(explicitValue)
    }
    const persisted = stmts.getMeta.get('retention_days')?.value
    if (persisted !== undefined) {
      return resolveRetention(persisted)
    }
    return resolveRetention(undefined)
  }

  const store = {
    db,
    mediaDir,
    resolveMediaFilePath,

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
      const existed = !!stmts.getMessage.get(rec.chat_jid, rec.id, rec.from_me)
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

    saveMediaFile({ chat_jid, message_id, from_me = 0, kind = 'image', mime = 'image/jpeg', buffer, created_at }) {
      if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
        throw new Error('media buffer is empty')
      }
      if (buffer.length > MAX_MEDIA_BYTES) {
        throw new Error(`media exceeds ${MAX_MEDIA_BYTES} byte limit (${buffer.length} bytes)`)
      }
      const safeChat = sanitizeSegment(chat_jid)
      const safeId = sanitizeSegment(message_id)
      const ext = extForMime(mime)
      const relPath = path.join(safeChat, `${safeId}.${ext}`)
      const absPath = resolveMediaFilePath(relPath)
      if (!absPath) throw new Error('invalid media path')

      fs.mkdirSync(path.dirname(absPath), { recursive: true })
      fs.writeFileSync(absPath, buffer)
      const sha256 = crypto.createHash('sha256').update(buffer).digest('hex')
      const ts = Number(created_at) || Math.floor(Date.now() / 1000)

      stmts.upsertMedia.run({
        chat_jid,
        message_id,
        from_me: from_me ? 1 : 0,
        kind,
        mime,
        size_bytes: buffer.length,
        sha256,
        rel_path: relPath,
        created_at: ts,
      })
      return stmts.getMedia.get(chat_jid, message_id, from_me ? 1 : 0)
    },

    saveSkippedMedia({ chat_jid, message_id, from_me = 0, kind = 'video', mime = null, created_at }) {
      const ts = Number(created_at) || Math.floor(Date.now() / 1000)
      stmts.upsertMedia.run({
        chat_jid,
        message_id,
        from_me: from_me ? 1 : 0,
        kind,
        mime,
        size_bytes: 0,
        sha256: null,
        rel_path: null,
        created_at: ts,
      })
    },

    getMediaRecord(chatJid, messageId, fromMe) {
      if (fromMe === 0 || fromMe === 1 || fromMe === '0' || fromMe === '1') {
        return stmts.getMedia.get(chatJid, messageId, Number(fromMe)) ?? null
      }
      return stmts.getMediaAnyFromMe.get(chatJid, messageId) ?? null
    },

    getMessage(chatJid, id, fromMe) {
      return formatMessageRow(stmts.getMessage.get(chatJid, id, fromMe ? 1 : 0))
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
        return stmts.messagesAfter.all(chatJid, after).map(formatMessageRow)
      }
      const rows = stmts.latestMessages.all(chatJid, limit)
      return rows.reverse().map(formatMessageRow)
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

    // Delete message_raw protobufs and downloaded media files older than the
    // retention window, then checkpoint/truncate the WAL and optimize.
    // Pass an explicit integer (days) or 'off'; with no argument the persisted
    // meta setting or RAW_RETENTION_DAYS env setting applies.
    pruneRaw(retentionDays, { persist = false } = {}) {
      const resolved = effectiveRetention(retentionDays)
      if (persist && retentionDays !== undefined && retentionDays !== null && retentionDays !== '') {
        stmts.setMeta.run('retention_days', resolved.enabled ? String(resolved.days) : 'off')
      }
      const { enabled, days } = resolved
      let deleted = 0
      let mediaDeleted = 0
      if (enabled) {
        const cutoff = Math.floor(Date.now() / 1000) - days * 86400
        deleted = stmts.pruneRawByTs.run(cutoff).changes
        const expired = stmts.expiredMedia.all(cutoff)
        for (const row of expired) {
          const absPath = resolveMediaFilePath(row.rel_path)
          if (absPath) {
            try {
              fs.rmSync(absPath, { force: true })
              const parent = path.dirname(absPath)
              if (parent !== mediaDir && fs.existsSync(parent) && fs.readdirSync(parent).length === 0) {
                fs.rmdirSync(parent)
              }
            } catch {
              // Best-effort unlink; still clear rel_path so DB stays consistent.
            }
          }
          stmts.clearMediaPath.run(row.chat_jid, row.message_id, row.from_me)
          mediaDeleted += 1
        }
      }
      db.pragma('wal_checkpoint(TRUNCATE)')
      db.pragma('optimize')
      return { deleted, mediaDeleted, retentionDays: enabled ? days : null }
    },

    // Effective retention value for /api/status (days, or null = off).
    rawRetentionDays() {
      return effectiveRetention(undefined).days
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
        media: stmts.countAvailableMedia.get().n,
      }
    },
  }

  return store
}
