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

export function createStore(dbPath = path.join(__dirname, 'whatsapp.db')) {
  const db = new Database(dbPath)
  db.pragma('journal_mode = WAL')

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
  `)

  const stmts = {
    insertMessage: db.prepare(`
      INSERT OR REPLACE INTO messages (chat_jid, id, from_me, sender_jid, push_name, text, status, timestamp, raw)
      VALUES (@chat_jid, @id, @from_me, @sender_jid, @push_name, @text, @status, @timestamp, @raw)
    `),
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
  }

  const store = {
    db,

    // Store one WAMessage. Returns 'new' | 'replaced' | 'skipped'.
    saveMessage(m) {
      if (!m?.key?.remoteJid || !m?.message) return 'skipped'
      if (m.message.protocolMessage || m.message.senderKeyDistributionMessage) return 'skipped'
      const rec = {
        chat_jid: m.key.remoteJid,
        id: m.key.id,
        from_me: m.key.fromMe ? 1 : 0,
        sender_jid: m.key.participant || m.key.remoteJid,
        push_name: m.pushName || null,
        text: extractText(m.message),
        status: m.status ?? 0,
        timestamp: Number(m.messageTimestamp),
        raw: JSON.stringify(m.message),
      }
      const existed = !!store.getMessage(rec.chat_jid, rec.id, rec.from_me)
      stmts.insertMessage.run(rec)
      return existed ? 'replaced' : 'new'
    },

    // Insert an already-built record (used for outgoing messages we send ourselves)
    saveMessageFromRecord(rec) {
      stmts.insertMessage.run(rec)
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

    // For Baileys's getMessage retry hook: returns the stored proto content
    getMessageContent(chatJid, id, fromMe) {
      const row = stmts.getMessage.get(chatJid, id, fromMe ? 1 : 0)
      return row?.raw ? JSON.parse(row.raw) : { conversation: '' }
    },

    stats() {
      return { chats: store.listChats().length, messages: stmts.countMessages.get().n }
    },
  }

  return store
}
