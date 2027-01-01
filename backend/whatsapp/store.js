import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { areJidsSameUser, getContentType, normalizeMessageContent, proto } from 'baileys'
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

/** Unwrap Baileys ephemeral / viewOnce / documentWithCaption / edited / HD-child wrappers. */
export function unwrapMessageContent(message) {
  return normalizeMessageContent(message)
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

function cleanText(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function documentLabel(doc) {
  if (!doc || typeof doc !== 'object') return '[document]'
  const caption = cleanText(doc.caption)
  if (caption) return caption
  const name = cleanText(doc.fileName) || cleanText(doc.title)
  return name ? `[document: ${name}]` : '[document]'
}

function joinLines(...values) {
  return values.map(cleanText).filter(Boolean).join('\n') || null
}

/** Human-readable body for business template messages (hydrated + interactive variants). */
function templateLabel(tm) {
  if (!tm || typeof tm !== 'object') return '[template message]'
  const variant = tm.hydratedTemplate
    ? {
        title: tm.hydratedTemplate.hydratedTitleText,
        body: tm.hydratedTemplate.hydratedContentText,
        media: tm.hydratedTemplate,
      }
    : tm.hydratedFourRowTemplate
      ? {
          title: tm.hydratedFourRowTemplate.title,
          body: tm.hydratedFourRowTemplate.contentText,
          media: tm.hydratedFourRowTemplate,
        }
      : tm.fourRowTemplate
        ? {
            title: tm.fourRowTemplate.title,
            body: tm.fourRowTemplate.contentText,
            media: tm.fourRowTemplate,
          }
        : tm.interactiveMessageTemplate
          ? {
              title: tm.interactiveMessageTemplate.header?.title,
              body: tm.interactiveMessageTemplate.body?.text,
              media: null,
            }
          : null
  if (!variant) return '[template message]'
  const text = joinLines(variant.title, variant.body)
  if (text) return text
  if (variant.media?.imageMessage) return '[image]'
  if (variant.media?.videoMessage) return '[video]'
  if (variant.media?.documentMessage) return documentLabel(variant.media.documentMessage)
  return '[template message]'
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
  if (inner.conversation || inner.extendedTextMessage?.text) {
    return inner.conversation || inner.extendedTextMessage.text
  }
  if (inner.documentMessage) return documentLabel(inner.documentMessage)
  if (inner.stickerMessage) {
    const label = cleanText(inner.stickerMessage.accessibilityLabel)
    return label ? `[sticker] ${label}` : '[sticker]'
  }
  if (inner.templateMessage) return templateLabel(inner.templateMessage)
  if (inner.buttonsMessage) {
    return (
      joinLines(
        inner.buttonsMessage.headerText || inner.buttonsMessage.header?.title,
        inner.buttonsMessage.contentText,
        inner.buttonsMessage.footerText,
      ) || '[buttons message]'
    )
  }
  if (inner.listMessage) {
    return (
      joinLines(inner.listMessage.title, inner.listMessage.description) || '[list message]'
    )
  }
  if (inner.interactiveMessage) {
    return (
      joinLines(
        inner.interactiveMessage.header?.title,
        inner.interactiveMessage.body?.text,
        inner.interactiveMessage.footer?.text,
      ) || '[interactive message]'
    )
  }
  if (inner.buttonsResponseMessage) {
    return (
      cleanText(inner.buttonsResponseMessage.selectedDisplayText) ||
      cleanText(inner.buttonsResponseMessage.selectedButtonId) ||
      '[button reply]'
    )
  }
  if (inner.templateButtonReplyMessage) {
    return (
      cleanText(inner.templateButtonReplyMessage.selectedDisplayText) ||
      cleanText(inner.templateButtonReplyMessage.selectedId) ||
      '[button reply]'
    )
  }
  if (inner.listResponseMessage) {
    return (
      cleanText(inner.listResponseMessage.title) ||
      cleanText(inner.listResponseMessage.singleSelectReply?.selectedRowId) ||
      '[list reply]'
    )
  }
  if (inner.interactiveResponseMessage) {
    return (
      cleanText(inner.interactiveResponseMessage.body?.text) ||
      cleanText(inner.interactiveResponseMessage.nativeFlowResponseMessage?.paramsJson) ||
      '[interactive reply]'
    )
  }
  if (inner.locationMessage) {
    const place =
      cleanText(inner.locationMessage.name) || cleanText(inner.locationMessage.address)
    return place ? `[location] ${place}` : '[location]'
  }
  if (inner.liveLocationMessage) {
    return cleanText(inner.liveLocationMessage.caption) || '[live location]'
  }
  if (inner.contactMessage) {
    return cleanText(inner.contactMessage.displayName) || '[contact]'
  }
  if (inner.contactsArrayMessage) {
    const names = (inner.contactsArrayMessage.contacts || [])
      .map((c) => cleanText(c?.displayName))
      .filter(Boolean)
    return names.length ? `[contacts: ${names.join(', ')}]` : '[contacts]'
  }
  if (inner.pollCreationMessage || inner.pollCreationMessageV2 || inner.pollCreationMessageV3) {
    const poll =
      inner.pollCreationMessage || inner.pollCreationMessageV2 || inner.pollCreationMessageV3
    const name = cleanText(poll.name)
    return name ? `[poll] ${name}` : '[poll]'
  }
  if (inner.eventMessage) {
    return joinLines(inner.eventMessage.name, inner.eventMessage.description) || '[event]'
  }
  if (inner.productMessage) {
    const product = inner.productMessage.product
    const title = cleanText(product?.title) || cleanText(product?.description)
    return title ? `[product] ${title}` : '[product]'
  }
  if (inner.orderMessage) {
    return (
      cleanText(inner.orderMessage.orderTitle) ||
      cleanText(inner.orderMessage.message) ||
      '[order]'
    )
  }
  if (inner.albumMessage) {
    const images = Number(inner.albumMessage.expectedImageCount) || 0
    const videos = Number(inner.albumMessage.expectedVideoCount) || 0
    const parts = []
    if (images > 0) parts.push(`${images} ${images === 1 ? 'photo' : 'photos'}`)
    if (videos > 0) parts.push(`${videos} ${videos === 1 ? 'video' : 'videos'}`)
    return parts.length > 0 ? `[album: ${parts.join(', ')}]` : '[album]'
  }
  if (inner.reactionMessage) {
    const reaction = cleanText(inner.reactionMessage.text)
    return reaction ? `reacted ${reaction}` : 'removed a reaction'
  }
  return null
}

const NON_QUOTABLE_TYPES = new Set([
  'reactionMessage',
  'encReactionMessage',
  'pollUpdateMessage',
  'protocolMessage',
  'senderKeyDistributionMessage',
  'keepInChatMessage',
])

function extractQuotedFallbackText(quotedMessage) {
  const text = extractText(quotedMessage)
  if (text) return text
  const inner = normalizeMessageContent(quotedMessage)
  const msgType = getContentType(inner)
  if (!msgType || !inner?.[msgType]) return ''
  if (msgType === 'stickerMessage') return '[sticker]'
  if (msgType === 'documentMessage') {
    const name = inner.documentMessage?.fileName?.trim()
    return name ? `[document: ${name}]` : '[document]'
  }
  if (msgType === 'locationMessage') {
    return inner.locationMessage?.name?.trim() || '[location]'
  }
  if (msgType === 'contactsArrayMessage') return '[contacts]'
  if (
    msgType === 'pollCreationMessage' ||
    msgType === 'pollCreationMessageV2' ||
    msgType === 'pollCreationMessageV3'
  ) {
    return inner[msgType]?.name?.trim() || '[poll]'
  }
  return '[message]'
}

/**
 * Extract raw quote metadata carried on a WAMessageContent proto.
 * Stores only facts present on the message itself (stanzaId, participant,
 * remoteJid, quoted text); `fromMe` and sender display names are resolved on read.
 */
export function extractQuoted(message) {
  if (!message || typeof message !== 'object') return null
  const inner = normalizeMessageContent(message)
  const msgType = getContentType(inner)
  if (!msgType || !inner?.[msgType]) return null
  const ctx = inner[msgType]?.contextInfo
  if (!ctx || typeof ctx.stanzaId !== 'string' || !ctx.stanzaId.trim()) return null
  const text = ctx.quotedMessage ? extractQuotedFallbackText(ctx.quotedMessage) : ''
  return {
    id: ctx.stanzaId.trim(),
    participant: typeof ctx.participant === 'string' && ctx.participant ? ctx.participant : null,
    remoteJid: typeof ctx.remoteJid === 'string' && ctx.remoteJid ? ctx.remoteJid : null,
    text,
  }
}

export function isQuotableMessage(message, rowText = null) {
  if (message && typeof message === 'object') {
    const inner = normalizeMessageContent(message)
    const msgType = getContentType(inner)
    if (msgType) {
      return !NON_QUOTABLE_TYPES.has(msgType)
    }
  }
  return Boolean(typeof rowText === 'string' && rowText.trim())
}

const EMOJI_REACTION_RE = new RegExp(
  '^reacted (?:\\s*|(?:(?:\\p{Extended_Pictographic}|\\p{Regional_Indicator}|[0-9#*]\\uFE0F?\\u20E3)(?:\\uFE0F|\\uFE0E|\\p{Emoji_Modifier}|\\u200D(?:\\p{Extended_Pictographic}|[0-9#*]\\uFE0F?\\u20E3))*)+)$',
  'u',
)

function isLikelyLegacyReactionText(text) {
  if (typeof text !== 'string') return false
  return EMOJI_REACTION_RE.test(text)
}

function safeParseJson(raw) {
  if (!raw || typeof raw !== 'string') return null
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

function hasUsableProtoContent(message) {
  if (!message || typeof message !== 'object') return false
  const inner = normalizeMessageContent(message)
  const msgType = getContentType(inner)
  if (!msgType || !inner?.[msgType]) return false
  if (msgType === 'conversation' && !String(inner.conversation ?? '').trim()) return false
  if (msgType === 'extendedTextMessage' && !String(inner.extendedTextMessage?.text ?? '').trim()) {
    return false
  }
  return true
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
      received_at_ms INTEGER,
      raw TEXT,
      quoted_json TEXT,
      quotable INTEGER NOT NULL DEFAULT 1,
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

  const msgCols = db.prepare('PRAGMA table_info(messages)').all().map((c) => c.name)
  if (!msgCols.includes('quoted_json')) {
    db.exec('ALTER TABLE messages ADD COLUMN quoted_json TEXT')
  }
  if (!msgCols.includes('quotable')) {
    db.exec('ALTER TABLE messages ADD COLUMN quotable INTEGER NOT NULL DEFAULT 1')
  }
  if (!msgCols.includes('received_at_ms')) {
    db.exec('ALTER TABLE messages ADD COLUMN received_at_ms INTEGER')
  }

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
      INSERT OR REPLACE INTO messages (chat_jid, id, from_me, sender_jid, push_name, text, status, timestamp, received_at_ms, raw, quoted_json, quotable)
      VALUES (@chat_jid, @id, @from_me, @sender_jid, @push_name, @text, @status, @timestamp, @received_at_ms, @raw, @quoted_json, @quotable)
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
      ORDER BY m.timestamp DESC, COALESCE(m.received_at_ms, 0) DESC, m.rowid DESC
      LIMIT ?
    `),
    messagesAfter: db.prepare(`
      SELECT m.*, md.kind AS media_kind, md.mime AS media_mime, md.size_bytes AS media_size_bytes, md.rel_path AS media_rel_path
      FROM messages m
      LEFT JOIN media md ON md.chat_jid = m.chat_jid AND md.message_id = m.id AND md.from_me = m.from_me
      WHERE m.chat_jid = ? AND m.timestamp > ?
      ORDER BY m.timestamp ASC, COALESCE(m.received_at_ms, 0) ASC, m.rowid ASC
      LIMIT 500
    `),
    getMessage: db.prepare(`
      SELECT m.*, md.kind AS media_kind, md.mime AS media_mime, md.size_bytes AS media_size_bytes, md.rel_path AS media_rel_path
      FROM messages m
      LEFT JOIN media md ON md.chat_jid = m.chat_jid AND md.message_id = m.id AND md.from_me = m.from_me
      WHERE m.chat_jid = ? AND m.id = ? AND m.from_me = ?
    `),
    findMessagesById: db.prepare(`
      SELECT m.*, md.kind AS media_kind, md.mime AS media_mime, md.size_bytes AS media_size_bytes, md.rel_path AS media_rel_path
      FROM messages m
      LEFT JOIN media md ON md.chat_jid = m.chat_jid AND md.message_id = m.id AND md.from_me = m.from_me
      WHERE m.chat_jid = ? AND m.id = ?
      ORDER BY m.timestamp DESC, COALESCE(m.received_at_ms, 0) DESC, m.rowid DESC
    `),
    countMessages: db.prepare('SELECT COUNT(*) AS n FROM messages'),
    countRaw: db.prepare('SELECT COUNT(*) AS n FROM message_raw'),
  }

  // One-time backfill of quoted_json and quotable from retained message_raw rows.
  if (!stmts.getMeta.get('quoted_backfilled_v1')) {
    const updateQuotedStmt = db.prepare(
      'UPDATE messages SET quoted_json = ? WHERE chat_jid = ? AND id = ? AND from_me = ?',
    )
    const updateQuotableStmt = db.prepare(
      'UPDATE messages SET quotable = ? WHERE chat_jid = ? AND id = ? AND from_me = ?',
    )
    const quotedCandidates = db
      .prepare("SELECT chat_jid, id, from_me, raw FROM message_raw WHERE raw LIKE '%stanzaId%'")
      .all()
    const nonQuotableCandidates = db
      .prepare(
        "SELECT chat_jid, id, from_me, raw FROM message_raw WHERE raw LIKE '%reactionMessage%' OR raw LIKE '%pollUpdateMessage%'",
      )
      .all()
    const backfillTx = db.transaction(() => {
      for (const row of quotedCandidates) {
        const parsed = safeParseJson(row.raw)
        const q = parsed ? extractQuoted(parsed) : null
        if (q) {
          updateQuotedStmt.run(JSON.stringify(q), row.chat_jid, row.id, row.from_me)
        }
      }
      for (const row of nonQuotableCandidates) {
        const parsed = safeParseJson(row.raw)
        if (parsed && !isQuotableMessage(parsed, null)) {
          updateQuotableStmt.run(0, row.chat_jid, row.id, row.from_me)
        }
      }
      stmts.setMeta.run('quoted_backfilled_v1', '1')
    })
    backfillTx()
  }

  // One-time conservative cleanup for legacy reactions whose raw proto was pruned before upgrade.
  if (!stmts.getMeta.get('legacy_reactions_v2')) {
    const legacyCandidates = db
      .prepare(
        `SELECT m.chat_jid, m.id, m.from_me, m.text, m.quotable
         FROM messages m
         LEFT JOIN message_raw mr ON mr.chat_jid = m.chat_jid AND mr.id = m.id AND mr.from_me = m.from_me
         WHERE mr.raw IS NULL AND m.text LIKE 'reacted %'`,
      )
      .all()
    const setQuotable = db.prepare(
      'UPDATE messages SET quotable = ? WHERE chat_jid = ? AND id = ? AND from_me = ?',
    )
    const legacyTx = db.transaction(() => {
      for (const row of legacyCandidates) {
        const expected = isLikelyLegacyReactionText(row.text) ? 0 : 1
        if (row.quotable !== expected) {
          setQuotable.run(expected, row.chat_jid, row.id, row.from_me)
        }
      }
      stmts.setMeta.run('legacy_reactions_v2', '1')
    })
    legacyTx()
  }

  // One-time backfill of messages.text for rows saved before extractText covered
  // template / sticker / document / location / interactive messages. Only rows
  // whose raw proto is still retained (within the message_raw retention window)
  // can be recovered.
  if (!stmts.getMeta.get('text_backfilled_v1')) {
    const candidates = db
      .prepare(
        `SELECT m.chat_jid, m.id, m.from_me, m.timestamp, mr.raw
         FROM messages m
         JOIN message_raw mr ON mr.chat_jid = m.chat_jid AND mr.id = m.id AND mr.from_me = m.from_me
         WHERE m.text IS NULL OR trim(m.text) = ''`,
      )
      .all()
    const updateText = db.prepare(
      'UPDATE messages SET text = ?, quotable = ? WHERE chat_jid = ? AND id = ? AND from_me = ?',
    )
    const updateChatPreview = db.prepare(
      `UPDATE chats SET last_message_text = ?
       WHERE jid = ? AND last_message_ts = ?
         AND (last_message_text IS NULL OR trim(last_message_text) = '')`,
    )
    const textBackfillTx = db.transaction(() => {
      for (const row of candidates) {
        const parsed = safeParseJson(row.raw)
        const text = parsed ? extractText(parsed) : null
        if (!text) continue
        const quotable = isQuotableMessage(parsed, text) ? 1 : 0
        updateText.run(text, quotable, row.chat_jid, row.id, row.from_me)
        updateChatPreview.run(text, row.chat_jid, row.timestamp)
      }
      stmts.setMeta.run('text_backfilled_v1', '1')
    })
    textBackfillTx()
  }

  let ownJids = []
  try {
    const savedOwn = stmts.getMeta.get('own_jids')?.value
    if (savedOwn) {
      const parsed = JSON.parse(savedOwn)
      if (Array.isArray(parsed)) {
        ownJids = parsed.filter((v) => typeof v === 'string' && v.trim())
      }
    }
  } catch {
    ownJids = []
  }

  function isOwnParticipant(participant) {
    if (!participant || typeof participant !== 'string' || ownJids.length === 0) return undefined
    for (const own of ownJids) {
      try {
        if (areJidsSameUser(participant, own)) return true
      } catch {
        const pUser = participant.split(':', 1)[0].split('@', 1)[0]
        const oUser = own.split(':', 1)[0].split('@', 1)[0]
        if (pUser && oUser && pUser === oUser) return true
      }
    }
    return false
  }

  function resolveMediaFilePath(relPath) {
    if (!relPath || typeof relPath !== 'string') return null
    const resolved = path.resolve(mediaDir, relPath)
    if (!resolved.startsWith(mediaDir + path.sep)) return null
    return resolved
  }

  function buildQuotedLookup(chatJid, rows) {
    const ids = new Set()
    for (const row of rows) {
      const q = safeParseJson(row.quoted_json)
      if (q?.id && (!q.remoteJid || q.remoteJid === chatJid)) {
        ids.add(q.id)
      }
    }
    const map = new Map()
    if (ids.size === 0) return map
    const idList = Array.from(ids)
    const placeholders = idList.map(() => '?').join(',')
    const targets = db
      .prepare(
        `SELECT id, from_me, push_name, text FROM messages WHERE chat_jid = ? AND id IN (${placeholders})`,
      )
      .all(chatJid, ...idList)
    for (const t of targets) {
      const list = map.get(t.id)
      if (list) list.push(t)
      else map.set(t.id, [t])
    }
    return map
  }

  function resolveQuotedForRow(row, targetLookup) {
    const q = safeParseJson(row.quoted_json)
    if (!q || typeof q.id !== 'string' || !q.id) return null
    const isCrossChat = Boolean(q.remoteJid && q.remoteJid !== row.chat_jid)
    if (isCrossChat) {
      return {
        id: q.id,
        remoteJid: q.remoteJid,
        text: q.text || '[message]',
      }
    }
    const candidates = targetLookup
      ? (targetLookup.get(q.id) ?? [])
      : db
          .prepare('SELECT id, from_me, push_name, text FROM messages WHERE chat_jid = ? AND id = ?')
          .all(row.chat_jid, q.id)
    let target = null
    let ambiguous = false
    if (candidates.length === 1) {
      target = candidates[0]
    } else if (candidates.length > 1) {
      const ownGuess = q.participant ? isOwnParticipant(q.participant) : undefined
      if (ownGuess !== undefined) {
        const matched = candidates.filter((c) => Boolean(c.from_me) === ownGuess)
        if (matched.length === 1) target = matched[0]
        else ambiguous = true
      } else {
        ambiguous = true
      }
    }
    if (target) {
      const fromMe = Boolean(target.from_me)
      const sender = fromMe ? 'You' : (target.push_name || null)
      return {
        id: q.id,
        fromMe,
        ...(sender ? { sender } : {}),
        text: q.text || target.text || '[message]',
      }
    }
    if (ambiguous) {
      return {
        id: q.id,
        ambiguous: true,
        text: q.text || '[message]',
      }
    }
    const fromMe = q.participant ? isOwnParticipant(q.participant) : undefined
    const sender = fromMe === true ? 'You' : null
    return {
      id: q.id,
      ...(fromMe !== undefined ? { fromMe } : {}),
      ...(sender ? { sender } : {}),
      text: q.text || '[message]',
    }
  }

  function formatMessageRow(row, targetLookup = null) {
    if (!row) return row
    const {
      media_kind,
      media_mime,
      media_size_bytes,
      media_rel_path,
      quoted_json: _quotedJson,
      quotable: rawQuotable,
      ...rest
    } = row
    const quoted = resolveQuotedForRow(row, targetLookup)
    const quotable = rawQuotable !== 0
    const base = {
      ...rest,
      quotable,
      ...(quoted ? { quoted } : {}),
    }
    if (!media_kind) return base
    const absPath = resolveMediaFilePath(media_rel_path)
    const available = Boolean(absPath && fs.existsSync(absPath))
    return {
      ...base,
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

    setOwnJids(jids) {
      const cleaned = Array.from(
        new Set((Array.isArray(jids) ? jids : []).filter((v) => typeof v === 'string' && v.trim())),
      )
      if (cleaned.length === 0) return
      ownJids = cleaned
      stmts.setMeta.run('own_jids', JSON.stringify(cleaned))
    },

    // Store one WAMessage. Returns 'new' | 'replaced' | 'skipped'.
    saveMessage(m, opts = {}) {
      if (!m?.key?.remoteJid || !m?.message) return 'skipped'
      if (m.message.protocolMessage || m.message.senderKeyDistributionMessage) return 'skipped'
      const raw = JSON.stringify(m.message)
      const text = extractText(m.message)
      const quoted = extractQuoted(m.message)
      const quotable = isQuotableMessage(m.message, text) ? 1 : 0
      const ts = Number(m.messageTimestamp)
      const nowMs = Date.now()
      const nowSec = Math.floor(nowMs / 1000)
      const fromMe = m.key.fromMe ? 1 : 0
      const existed = stmts.getMessage.get(m.key.remoteJid, m.key.id, fromMe)
      const receivedAtMs =
        opts?.receivedAtMs != null
          ? Number(opts.receivedAtMs)
          : existed
            ? (existed.received_at_ms ?? null)
            : !opts?.isBackfill && Number.isFinite(ts) && ts > 0 && ts === nowSec
              ? nowMs
              : null
      // messages.raw stays null: the protobuf JSON lives in message_raw so it
      // can be pruned by retention without touching retained chat history.
      const rec = {
        chat_jid: m.key.remoteJid,
        id: m.key.id,
        from_me: fromMe,
        sender_jid: m.key.participant || m.key.remoteJid,
        push_name: m.pushName || null,
        text,
        status: m.status ?? 0,
        timestamp: ts,
        received_at_ms: receivedAtMs,
        raw: null,
        quoted_json: quoted ? JSON.stringify(quoted) : null,
        quotable,
      }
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
      const parsedRaw = safeParseJson(raw)
      const quoted = parsedRaw ? extractQuoted(parsedRaw) : null
      const quoted_json = quoted ? JSON.stringify(quoted) : (rec.quoted_json ?? null)
      const quotable = parsedRaw
        ? (isQuotableMessage(parsedRaw, rec.text) ? 1 : 0)
        : (rec.quotable ?? 1)
      const existed = stmts.getMessage.get(rec.chat_jid, rec.id, rec.from_me)
      const ts = Number(rec.timestamp)
      const nowMs = Date.now()
      const nowSec = Math.floor(nowMs / 1000)
      const received_at_ms =
        rec.received_at_ms != null
          ? Number(rec.received_at_ms)
          : existed
            ? (existed.received_at_ms ?? null)
            : Number.isFinite(ts) && ts > 0 && ts === nowSec
              ? nowMs
              : null
      stmts.insertMessage.run({
        ...rec,
        received_at_ms,
        raw: null,
        quoted_json,
        quotable,
      })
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
      const rows = after
        ? stmts.messagesAfter.all(chatJid, after)
        : stmts.latestMessages.all(chatJid, limit).reverse()
      const lookup = buildQuotedLookup(chatJid, rows)
      return rows.map((row) => formatMessageRow(row, lookup))
    },

    // Build a Baileys WAMessage suitable for `{ quoted }` in sock.sendMessage.
    // Prefers retained message_raw (converted via proto.Message.fromObject) and
    // falls back to `{ conversation: text }` when raw was pruned after retention.
    getQuotedMessage(chatJid, id, fromMe) {
      let row = null
      if (typeof fromMe === 'boolean') {
        row = stmts.getMessage.get(chatJid, id, fromMe ? 1 : 0)
      } else {
        const matches = stmts.findMessagesById.all(chatJid, id)
        if (matches.length > 1) return { error: 'ambiguous' }
        row = matches[0] ?? null
      }
      if (!row) return { error: 'not_found' }
      if (row.quotable === 0) return { error: 'not_quotable' }

      const raw = stmts.getRaw.get(row.chat_jid, row.id, row.from_me)?.raw ?? row.raw ?? null
      const parsed = safeParseJson(raw)
      if (parsed && !isQuotableMessage(parsed, row.text)) {
        return { error: 'not_quotable' }
      }
      if (!parsed && isLikelyLegacyReactionText(row.text)) {
        return { error: 'not_quotable' }
      }

      let protoMessage = null
      if (parsed && hasUsableProtoContent(parsed)) {
        try {
          protoMessage = proto.Message.fromObject(parsed)
        } catch {
          protoMessage = parsed
        }
      }
      if (!protoMessage || !hasUsableProtoContent(protoMessage)) {
        const fallbackText =
          (typeof row.text === 'string' && row.text.trim()) ||
          (row.media_kind ? `[${row.media_kind}]` : '[message]')
        protoMessage = { conversation: fallbackText }
      }

      return {
        waMessage: {
          key: {
            remoteJid: row.chat_jid,
            fromMe: Boolean(row.from_me),
            id: row.id,
            ...(row.sender_jid && row.sender_jid !== row.chat_jid
              ? { participant: row.sender_jid }
              : {}),
          },
          message: protoMessage,
        },
      }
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
