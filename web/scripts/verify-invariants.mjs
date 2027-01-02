#!/usr/bin/env node
/**
 * Committed regression suite for WhatsUpAI core invariants (Stage B C2.3).
 * Run from repo root: `node web/scripts/verify-invariants.mjs`
 *
 * Part 1 (always runs, zero network ports): daemon store retention/media/video-skip,
 * Linux shared.env hygiene, Caddyfile fail-closed auth + daemon port isolation.
 * Part 2 (runs when loopback port binding is permitted and standalone build exists):
 * 2-instance isolation with shared.env + instance.env, 409 double-approve guard,
 * Mark Handled, chat_memory watermark + human edit, Gemini secret redaction,
 * CSRF cross-origin 403 rejection, and TRIAGE_MOCK diskless mode.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(__dirname, "..");
const ROOT_DIR = path.resolve(WEB_DIR, "..");
const STANDALONE_SERVER = path.join(WEB_DIR, ".next/standalone/server.js");

const { createStore, detectMediaInfo, extractQuoted, extractText } = await import(
  path.join(ROOT_DIR, "backend/whatsapp/store.js")
);
const { generateWAMessage } = await import(
  path.join(ROOT_DIR, "backend/whatsapp/node_modules/baileys/lib/index.js")
);

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "whatsupai-invariants-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(desc, fn, timeoutMs = 20000) {
  const start = Date.now();
  let lastErr = null;
  while (Date.now() - start < timeoutMs) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      lastErr = e;
    }
    await sleep(200);
  }
  throw new Error(`waitFor(${desc}) timed out${lastErr ? `: ${lastErr.message}` : ""}`);
}

async function jsonFetch(url, opts) {
  const res = await fetch(url, opts);
  const text = await res.text();
  let body = text;
  try { body = JSON.parse(text); } catch {}
  return { status: res.status, headers: res.headers, body };
}

async function canBindLoopback() {
  return new Promise((resolve) => {
    const s = http.createServer();
    s.once("error", () => resolve(false));
    s.listen(0, "127.0.0.1", () => s.close(() => resolve(true)));
  });
}

/**
 * Import the pure TS projection module directly (K1 Part 1 seam). Node ≥ 22.18
 * / ≥ 23.6 strips types by default; older nodes re-exec the suite ONCE with
 * `--experimental-strip-types`.
 */
async function importBoardProjection() {
  const projectionPath = path.join(WEB_DIR, "lib", "board-projection.ts");
  try {
    return await import(projectionPath);
  } catch (err) {
    if (err?.code === "ERR_UNKNOWN_FILE_EXTENSION" && !process.env.WHATSUPAI_TS_REEXEC) {
      const rerun = spawnSync(
        process.execPath,
        [...process.execArgv, "--experimental-strip-types", path.join(__dirname, "verify-invariants.mjs")],
        { stdio: "inherit", env: { ...process.env, WHATSUPAI_TS_REEXEC: "1" } },
      );
      process.exit(rerun.status ?? 1);
    }
    throw err;
  }
}

async function runPart1() {
  // 1. Daemon store: media, video skip, 7-day retention, path traversal, backupTo
  const storeDir = path.join(TMP, "store");
  fs.mkdirSync(storeDir, { recursive: true });
  const store = createStore(path.join(storeDir, "whatsapp.db"), {
    mediaDir: path.join(storeDir, "media"),
  });
  assert.equal(extractText({ videoMessage: { mimetype: "video/mp4" } }), "[video]");
  assert.equal(extractText({ imageMessage: { mimetype: "image/png" } }), "[image]");
  assert.equal(extractText({ audioMessage: { mimetype: "audio/ogg", ptt: true } }), "[voice note]");
  // Message-type extraction: template/sticker/document/location/interactive types and
  // Baileys wrappers must yield readable text instead of NULL.
  assert.equal(
    extractText({ templateMessage: { hydratedTemplate: { hydratedContentText: "Follow up today" } } }),
    "Follow up today",
  );
  assert.equal(
    extractText({
      templateMessage: { interactiveMessageTemplate: { header: { title: "Heads up" }, body: { text: "Interactive prompt" } } },
    }),
    "Heads up\nInteractive prompt",
  );
  assert.equal(extractText({ stickerMessage: { mimetype: "image/webp" } }), "[sticker]");
  assert.equal(extractText({ documentMessage: { fileName: "quote.pdf" } }), "[document: quote.pdf]");
  assert.equal(extractText({ documentMessage: { fileName: "quote.pdf", caption: "See attached" } }), "See attached");
  assert.equal(extractText({ locationMessage: { name: "Marina Bay" } }), "[location] Marina Bay");
  assert.equal(
    extractText({ contactsArrayMessage: { contacts: [{ displayName: "A" }, { displayName: "B" }] } }),
    "[contacts: A, B]",
  );
  assert.equal(extractText({ pollCreationMessageV3: { name: "Lunch?" } }), "[poll] Lunch?");
  assert.equal(extractText({ albumMessage: { expectedImageCount: 2, expectedVideoCount: 1 } }), "[album: 2 photos, 1 video]");
  assert.equal(
    extractText({ associatedChildMessage: { message: { imageMessage: { mimetype: "image/jpeg" } } } }),
    "[image]",
  );
  assert.equal(extractText({ editedMessage: { message: { conversation: "Edited reply" } } }), "Edited reply");
  assert.deepEqual(
    detectMediaInfo({ associatedChildMessage: { message: { imageMessage: { mimetype: "image/jpeg" } } } }),
    { kind: "image", mime: "image/jpeg" },
  );
  assert.deepEqual(detectMediaInfo({ videoMessage: { mimetype: "video/mp4" } }), {
    kind: "video",
    mime: "video/mp4",
  });

  const now = Math.floor(Date.now() / 1000);
  const oldTs = now - 10 * 86400;
  const chat = "6590001111@s.whatsapp.net";
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  store.saveMessage({
    key: { remoteJid: chat, id: "old-img", fromMe: false },
    pushName: "Tester",
    messageTimestamp: oldTs,
    message: { imageMessage: { mimetype: "image/png", caption: "Keep caption" } },
  });
  store.saveMediaFile({
    chat_jid: chat,
    message_id: "old-img",
    from_me: 0,
    kind: "image",
    mime: "image/png",
    buffer: png,
    created_at: oldTs,
  });
  assert.equal(store.resolveMediaFilePath("../../etc/passwd"), null);
  const pruned = store.pruneRaw(7);
  assert.equal(pruned.deleted, 1);
  assert.equal(pruned.mediaDeleted, 1);
  const msgs = store.getMessages(chat, { limit: 10 });
  assert.equal(msgs[0].text, "Keep caption");
  assert.equal(msgs[0].media.available, false);
  assert.equal(msgs[0].received_at_ms, null, "historical message leaves received_at_ms null");

  // Sub-second received_at_ms invariants: live same-second messages record ms,
  // backfill/old messages stay null, and re-saves preserve original ms.
  const liveTs = Math.floor(Date.now() / 1000);
  store.saveMessage({
    key: { remoteJid: chat, id: "live-ms-1", fromMe: false },
    pushName: "Tester",
    messageTimestamp: liveTs,
    message: { conversation: "Live same-second message" },
  });
  const liveSaved = store.getMessage(chat, "live-ms-1", 0);
  assert.ok(
    typeof liveSaved.received_at_ms === "number" &&
      liveSaved.received_at_ms >= liveTs * 1000 &&
      liveSaved.received_at_ms < (liveTs + 1) * 1000,
    "live same-second message records sub-second received_at_ms",
  );
  const firstMs = liveSaved.received_at_ms;
  await sleep(15);
  store.saveMessage({
    key: { remoteJid: chat, id: "live-ms-1", fromMe: false },
    pushName: "Tester",
    messageTimestamp: liveTs,
    message: { conversation: "Live same-second message" },
  });
  assert.equal(
    store.getMessage(chat, "live-ms-1", 0).received_at_ms,
    firstMs,
    "re-saving an existing message preserves its original received_at_ms",
  );
  store.saveMessage(
    {
      key: { remoteJid: chat, id: "backfill-ms-1", fromMe: false },
      pushName: "Tester",
      messageTimestamp: liveTs,
      message: { conversation: "Backfilled same-second message" },
    },
    { isBackfill: true },
  );
  assert.equal(
    store.getMessage(chat, "backfill-ms-1", 0).received_at_ms,
    null,
    "backfilled message leaves received_at_ms null",
  );

  const backupPath = path.join(TMP, "backup.db");
  await store.backupTo(backupPath);
  assert.ok(fs.existsSync(backupPath));

  // 1b. Quote-reply store invariants: pruned fallback, non-quotable reaction,
  // emitOwnEvents double-write safety, group participant, cross-chat remoteJid,
  // and real Baileys generateWAMessage round-trip.
  store.setOwnJids(["6590000000:1@s.whatsapp.net", "123456789@lid"]);
  const prunedLookup = store.getQuotedMessage(chat, "old-img", false);
  assert.ok(prunedLookup.waMessage, "pruned raw message still builds fallback WAMessage");
  assert.equal(prunedLookup.waMessage.message.conversation, "Keep caption");

  store.saveMessage({
    key: { remoteJid: chat, id: "react-1", fromMe: false },
    pushName: "Tester",
    messageTimestamp: now,
    message: { reactionMessage: { key: { remoteJid: chat, id: "old-img", fromMe: false }, text: "👍" } },
  });
  assert.equal(store.getMessage(chat, "react-1", 0).quotable, false);
  assert.equal(store.getQuotedMessage(chat, "react-1", false).error, "not_quotable");
  assert.equal(store.getQuotedMessage(chat, "missing-id", false).error, "not_found");

  const groupJid = "120363000000000000@g.us";
  store.saveMessage({
    key: { remoteJid: groupJid, id: "grp-1", fromMe: false, participant: "6598887777@s.whatsapp.net" },
    pushName: "Group Member",
    messageTimestamp: now,
    message: { conversation: "Can we meet at 3pm?" },
  });
  const grpLookup = store.getQuotedMessage(groupJid, "grp-1", false);
  assert.equal(grpLookup.waMessage.key.participant, "6598887777@s.whatsapp.net");
  const generatedReply = await generateWAMessage(
    groupJid,
    { text: "Yes, 3pm works!" },
    { userJid: "6590000000@s.whatsapp.net", quoted: grpLookup.waMessage, messageId: "grp-out-1" },
  );
  assert.equal(generatedReply.message.extendedTextMessage.contextInfo.stanzaId, "grp-1");
  assert.equal(generatedReply.message.extendedTextMessage.contextInfo.participant, "6598887777@s.whatsapp.net");
  assert.ok(extractQuoted(generatedReply.message), "extractQuoted parses generated Baileys contextInfo");

  // Simulate sendText saveMessageFromRecord followed by Baileys emitOwnEvents saveMessage
  store.saveMessageFromRecord({
    chat_jid: groupJid,
    id: "grp-out-1",
    from_me: 1,
    sender_jid: "6590000000@s.whatsapp.net",
    push_name: null,
    text: "Yes, 3pm works!",
    status: 1,
    timestamp: now + 1,
    raw: JSON.stringify(generatedReply.message),
  });
  store.saveMessage({
    key: { remoteJid: groupJid, id: "grp-out-1", fromMe: true },
    messageTimestamp: now + 1,
    message: generatedReply.message,
  });
  const grpMsgs = store.getMessages(groupJid, { limit: 10 });
  const outMsg = grpMsgs.find((m) => m.id === "grp-out-1");
  assert.equal(outMsg.quoted?.id, "grp-1");
  assert.equal(outMsg.quoted?.fromMe, false);
  assert.equal(outMsg.quoted?.sender, "Group Member");
  assert.equal(outMsg.quoted?.text, "Can we meet at 3pm?");

  // Cross-chat quote (e.g. status@broadcast) preserves remoteJid without guessing sender
  store.saveMessage({
    key: { remoteJid: chat, id: "status-reply-1", fromMe: false },
    pushName: "Tester",
    messageTimestamp: now + 2,
    message: {
      extendedTextMessage: {
        text: "Nice photo!",
        contextInfo: {
          stanzaId: "status-1",
          remoteJid: "status@broadcast",
          participant: "6590001111@s.whatsapp.net",
          quotedMessage: { conversation: "Weekend trip" },
        },
      },
    },
  });
  const statusReply = store.getMessage(chat, "status-reply-1", 0);
  assert.equal(statusReply.quoted?.remoteJid, "status@broadcast");
  assert.equal(statusReply.quoted?.sender, undefined);

  // Same-ID collision (from_me=0 vs from_me=1) disambiguates via participant and stays unresolved when ambiguous
  store.saveMessage({
    key: { remoteJid: chat, id: "dup-id", fromMe: false },
    pushName: "Client Dup",
    messageTimestamp: now + 3,
    message: { conversation: "Client message with dup id" },
  });
  store.saveMessage({
    key: { remoteJid: chat, id: "dup-id", fromMe: true },
    messageTimestamp: now + 4,
    message: { conversation: "My message with dup id" },
  });
  store.saveMessage({
    key: { remoteJid: chat, id: "dup-reply-own", fromMe: false },
    pushName: "Client Dup",
    messageTimestamp: now + 5,
    message: {
      extendedTextMessage: {
        text: "Quoting your dup-id",
        contextInfo: {
          stanzaId: "dup-id",
          participant: "6590000000:1@s.whatsapp.net",
          quotedMessage: { conversation: "My message with dup id" },
        },
      },
    },
  });
  store.saveMessage({
    key: { remoteJid: chat, id: "dup-reply-ambig", fromMe: false },
    pushName: "Client Dup",
    messageTimestamp: now + 6,
    message: {
      extendedTextMessage: {
        text: "Quoting ambiguous dup-id",
        contextInfo: {
          stanzaId: "dup-id",
          quotedMessage: { conversation: "Ambiguous dup id" },
        },
      },
    },
  });
  const dupOwn = store.getMessage(chat, "dup-reply-own", 0);
  assert.equal(dupOwn.quoted?.fromMe, true);
  assert.equal(dupOwn.quoted?.sender, "You");
  const dupAmbig = store.getMessage(chat, "dup-reply-ambig", 0);
  assert.equal(dupAmbig.quoted?.fromMe, undefined);
  assert.equal(dupAmbig.quoted?.ambiguous, true);
  assert.equal(dupAmbig.quoted?.sender, undefined);
  assert.equal(store.getQuotedMessage(chat, "dup-id").error, "ambiguous");

  store.db.close();

  // Legacy pruned reaction upgrade test: pre-upgrade DB without quotable/quoted_json columns
  const legacyDbPath = path.join(TMP, "legacy-whatsapp.db");
  const { default: BetterSqlite3 } = await import(
    path.join(ROOT_DIR, "backend/whatsapp/node_modules/better-sqlite3/lib/index.js")
  );
  const legacyRawDb = new BetterSqlite3(legacyDbPath);
  legacyRawDb.exec(`
    CREATE TABLE chats (jid TEXT PRIMARY KEY, name TEXT, last_message_text TEXT, last_message_ts INTEGER, updated_at INTEGER);
    CREATE TABLE messages (chat_jid TEXT NOT NULL, id TEXT NOT NULL, from_me INTEGER NOT NULL, sender_jid TEXT, push_name TEXT, text TEXT, status INTEGER DEFAULT 0, timestamp INTEGER NOT NULL, raw TEXT, PRIMARY KEY (chat_jid, id, from_me));
    CREATE TABLE message_raw (chat_jid TEXT NOT NULL, id TEXT NOT NULL, from_me INTEGER NOT NULL, raw TEXT NOT NULL, timestamp INTEGER NOT NULL, PRIMARY KEY (chat_jid, id, from_me));
    CREATE TABLE media (chat_jid TEXT NOT NULL, message_id TEXT NOT NULL, from_me INTEGER NOT NULL DEFAULT 0, kind TEXT NOT NULL, mime TEXT, size_bytes INTEGER, sha256 TEXT, rel_path TEXT, created_at INTEGER NOT NULL, PRIMARY KEY (chat_jid, message_id, from_me));
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `);
  legacyRawDb
    .prepare("INSERT INTO messages (chat_jid, id, from_me, sender_jid, push_name, text, status, timestamp, raw) VALUES (?, ?, 0, ?, 'Tester', ?, 0, ?, NULL)")
    .run(chat, "legacy-react", chat, "reacted 👍", oldTs);
  legacyRawDb
    .prepare("INSERT INTO messages (chat_jid, id, from_me, sender_jid, push_name, text, status, timestamp, raw) VALUES (?, ?, 0, ?, 'Tester', ?, 0, ?, NULL)")
    .run(chat, "legacy-keycap", chat, "reacted 1️⃣", oldTs + 1);
  legacyRawDb
    .prepare("INSERT INTO messages (chat_jid, id, from_me, sender_jid, push_name, text, status, timestamp, raw) VALUES (?, ?, 0, ?, 'Tester', ?, 0, ?, NULL)")
    .run(chat, "legacy-text", chat, "reacted well to the offer", oldTs + 2);
  legacyRawDb
    .prepare("INSERT INTO messages (chat_jid, id, from_me, sender_jid, push_name, text, status, timestamp, raw) VALUES (?, ?, 0, ?, 'Tester', ?, 0, ?, NULL)")
    .run(chat, "legacy-cjk", chat, "reacted 好", oldTs + 3);
  legacyRawDb.close();

  const upgradedStore = createStore(legacyDbPath, { mediaDir: path.join(TMP, "legacy-media") });
  assert.equal(upgradedStore.getMessage(chat, "legacy-react", 0).quotable, false);
  assert.equal(upgradedStore.getQuotedMessage(chat, "legacy-react", false).error, "not_quotable");
  assert.equal(upgradedStore.getMessage(chat, "legacy-keycap", 0).quotable, false);
  assert.equal(upgradedStore.getQuotedMessage(chat, "legacy-keycap", false).error, "not_quotable");
  assert.equal(upgradedStore.getMessage(chat, "legacy-text", 0).quotable, true);
  assert.ok(upgradedStore.getQuotedMessage(chat, "legacy-text", false).waMessage);
  assert.equal(upgradedStore.getMessage(chat, "legacy-cjk", 0).quotable, true);
  assert.ok(upgradedStore.getQuotedMessage(chat, "legacy-cjk", false).waMessage);
  upgradedStore.db.close();

  // Text-extraction backfill: rows saved with NULL text before extractText covered
  // template/sticker/etc. are recovered from still-retained message_raw protos;
  // chats whose preview was empty pick up the recovered text.
  const textBackfillPath = path.join(TMP, "text-backfill-whatsapp.db");
  const tbDb = new BetterSqlite3(textBackfillPath);
  tbDb.exec(`
    CREATE TABLE chats (jid TEXT PRIMARY KEY, name TEXT, last_message_text TEXT, last_message_ts INTEGER, updated_at INTEGER);
    CREATE TABLE messages (chat_jid TEXT NOT NULL, id TEXT NOT NULL, from_me INTEGER NOT NULL, sender_jid TEXT, push_name TEXT, text TEXT, status INTEGER DEFAULT 0, timestamp INTEGER NOT NULL, raw TEXT, PRIMARY KEY (chat_jid, id, from_me));
    CREATE TABLE message_raw (chat_jid TEXT NOT NULL, id TEXT NOT NULL, from_me INTEGER NOT NULL, raw TEXT NOT NULL, timestamp INTEGER NOT NULL, PRIMARY KEY (chat_jid, id, from_me));
    CREATE TABLE media (chat_jid TEXT NOT NULL, message_id TEXT NOT NULL, from_me INTEGER NOT NULL DEFAULT 0, kind TEXT NOT NULL, mime TEXT, size_bytes INTEGER, sha256 TEXT, rel_path TEXT, created_at INTEGER NOT NULL, PRIMARY KEY (chat_jid, message_id, from_me));
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `);
  const tplRaw = JSON.stringify({
    templateMessage: { hydratedTemplate: { hydratedContentText: "Please confirm by 5pm" } },
    messageContextInfo: {},
  });
  tbDb
    .prepare("INSERT INTO messages (chat_jid, id, from_me, sender_jid, push_name, text, status, timestamp, raw) VALUES (?, ?, 0, ?, NULL, NULL, 0, ?, NULL)")
    .run(chat, "backfill-template", chat, liveTs);
  tbDb
    .prepare("INSERT INTO message_raw (chat_jid, id, from_me, raw, timestamp) VALUES (?, ?, 0, ?, ?)")
    .run(chat, "backfill-template", tplRaw, liveTs);
  tbDb
    .prepare("INSERT INTO chats (jid, name, last_message_text, last_message_ts, updated_at) VALUES (?, NULL, NULL, ?, ?)")
    .run(chat, liveTs, liveTs);
  tbDb.close();

  const backfilledStore = createStore(textBackfillPath, {
    mediaDir: path.join(TMP, "text-backfill-media"),
  });
  assert.equal(
    backfilledStore.getMessage(chat, "backfill-template", 0).text,
    "Please confirm by 5pm",
  );
  assert.equal(
    backfilledStore.listChats().find((c) => c.jid === chat)?.last_message_text,
    "Please confirm by 5pm",
  );
  backfilledStore.db.close();

  console.log("PASS [Part 1.1]: daemon store retention, video skip, traversal guard, backupTo, quote-reply store invariants");

  // 2. Linux shared.env.example hygiene (S1.1 / S1.5)
  const sharedExample = fs.readFileSync(path.join(ROOT_DIR, "deploy/linux/shared.env.example"), "utf8");
  for (const forbidden of ["DATA_DIR=", "INSTANCE_ENV=", "SHARED_ENV=", "HOST=", "PORT=", "GH_TOKEN="]) {
    assert.ok(!sharedExample.includes(forbidden), `shared.env.example must not define ${forbidden}`);
  }
  console.log("PASS [Part 1.2]: deploy/linux/shared.env.example excludes per-instance & repo keys");

  // 3. Caddyfile fail-closed auth + inline comment stripping + daemon port isolation (S1.2 / C2.5)
  const caddyDir = path.join(TMP, "caddy-test");
  fs.mkdirSync(caddyDir, { recursive: true });
  const instancesJson = path.join(caddyDir, "instances.json");
  fs.writeFileSync(
    instancesJson,
    JSON.stringify({
      instances: [
        { slug: "line1", label: "Line 1", waPort: 3101, webPort: 3001, caddyPort: 8001 },
        { slug: "line2", label: "Line 2", waPort: 3102, webPort: 3002, caddyPort: 8002 },
      ],
    }),
  );
  const renderScript = path.join(ROOT_DIR, "deploy/linux/caddy/render-caddyfile.mjs");
  const noAuth = spawnSync(
    process.execPath,
    [renderScript, "--instances", instancesJson, "--portal-dir", path.join(caddyDir, "portal"), "--caddyfile", path.join(caddyDir, "Caddyfile"), "--tls", "internal"],
    { env: { PATH: process.env.PATH, WHATSUPAI_BASE_DIR: caddyDir }, encoding: "utf8" },
  );
  assert.notEqual(noAuth.status, 0, "render-caddyfile must fail closed without auth when TLS is enabled");

  fs.writeFileSync(
    path.join(caddyDir, "caddy.env"),
    "CADDY_TLS=internal # inline comment\nCADDY_HOST=box.local # comment\nCADDY_AUTH_USER=team\nCADDY_AUTH_HASH='$2a$14$hash'\n",
  );
  execFileSync(
    process.execPath,
    [renderScript, "--instances", instancesJson, "--portal-dir", path.join(caddyDir, "portal"), "--caddyfile", path.join(caddyDir, "Caddyfile")],
    { env: { PATH: process.env.PATH, WHATSUPAI_BASE_DIR: caddyDir } },
  );
  const caddyText = fs.readFileSync(path.join(caddyDir, "Caddyfile"), "utf8");
  assert.ok(caddyText.includes("https://box.local:8000"), "inline comment stripped from CADDY_HOST");
  assert.ok(caddyText.includes("basic_auth"), "basic_auth emitted");
  assert.ok(caddyText.includes("flush_interval -1"), "SSE flush_interval -1 emitted");
  assert.ok(!caddyText.includes("3101") && !caddyText.includes("3102"), "daemon ports never exposed");

  // 4. Port collision guards in add-instance.sh & render-caddyfile.mjs (CQ-2)
  const addInstScript = path.join(ROOT_DIR, "deploy/linux/scripts/add-instance.sh");
  const beforeInstances = fs.readFileSync(instancesJson, "utf8");
  const dupPort = spawnSync(
    "bash",
    [addInstScript, "line3", "Line 3", "3103", "3003", "8001"],
    { env: { PATH: process.env.PATH, WHATSUPAI_BASE_DIR: caddyDir }, encoding: "utf8" },
  );
  assert.notEqual(dupPort.status, 0, "add-instance.sh must reject cross-instance caddyPort collision");
  const portalPort = spawnSync(
    "bash",
    [addInstScript, "line3", "Line 3", "3103", "3003", "8000"],
    { env: { PATH: process.env.PATH, WHATSUPAI_BASE_DIR: caddyDir }, encoding: "utf8" },
  );
  assert.notEqual(portalPort.status, 0, "add-instance.sh must reject portal port 8000 collision");
  assert.equal(fs.readFileSync(instancesJson, "utf8"), beforeInstances, "instances.json untouched on collision");

  const dupInstancesJson = path.join(caddyDir, "dup-instances.json");
  fs.writeFileSync(
    dupInstancesJson,
    JSON.stringify({
      instances: [
        { slug: "line1", label: "Line 1", waPort: 3101, webPort: 3001, caddyPort: 8000 },
      ],
    }),
  );
  const dupRender = spawnSync(
    process.execPath,
    [renderScript, "--instances", dupInstancesJson, "--portal-dir", path.join(caddyDir, "portal"), "--caddyfile", path.join(caddyDir, "Caddyfile.dup")],
    { env: { PATH: process.env.PATH, WHATSUPAI_BASE_DIR: caddyDir }, encoding: "utf8" },
  );
  assert.notEqual(dupRender.status, 0, "render-caddyfile must reject caddyPort colliding with portal port");

  // 5. backup.sh enforces umask 077 (CQ-6)
  const backupScript = fs.readFileSync(path.join(ROOT_DIR, "deploy/linux/scripts/backup.sh"), "utf8");
  assert.ok(/\bumask\s+077\b/.test(backupScript), "backup.sh must set umask 077");
  console.log("PASS [Part 1.3]: Caddyfile fail-closed auth, port collision guards, backup umask 077");

  // 6. projectBoardColumns pure projection invariants (K1) — imported directly
  // from web/lib/board-projection.ts with zero runtime @/ imports.
  const projectionSource = fs.readFileSync(path.join(WEB_DIR, "lib", "board-projection.ts"), "utf8");
  for (const line of projectionSource.split("\n")) {
    if (line.includes(`from "@/`) && !line.trim().startsWith("import type")) {
      assert.fail(`board-projection.ts must keep runtime imports free of @/ aliases: ${line.trim()}`);
    }
  }
  const { projectBoardColumns } = await importBoardProjection();

  const mkBoardConv = (id, status, last = "2026-01-01T00:00:00.000Z") => ({
    id,
    status,
    last_message_at: last,
    contact: { display_name: id, phone: "+6590000000", sender_role: "customer" },
    memory: null,
  });
  const mkBoardTri = (id, conversationId, status, urgency = 3, created = "2026-01-01T00:00:00.000Z") => ({
    id,
    conversation_id: conversationId,
    status,
    category: "question_inquiry",
    urgency_score: urgency,
    extracted_entities: null,
    summary: `summary ${id}`,
    recommended_action: "act",
    draft_reply: `draft ${id}`,
    draft_options: [{ label: "Direct", text: `draft ${id}` }],
    raw_message: `msg ${id}`,
    created_at: created,
  });
  const allColumns = (p) => [...p.actionNeeded, ...p.waitingOnClient, ...p.handled, ...p.dismissed];

  // 6a. Single column, single card per conversation; column-consistent kind/status.
  const single = projectBoardColumns({
    conversations: [mkBoardConv("c1", "action_needed")],
    triageRecords: [mkBoardTri("t1", "c1", "pending_approval", 5)],
  });
  assert.equal(allColumns(single).length, 1, "conversation renders exactly one card");
  assert.equal(single.actionNeeded.length, 1);
  assert.equal(single.actionNeeded[0].kind, "triage");
  assert.equal(single.actionNeeded[0].status, "pending_approval");
  assert.equal(single.actionNeeded[0].triageId, "t1");

  // 6b. Active pending draft wins over waiting_on_client (replayed draft is
  // actionable again from Action Needed only).
  const pendingWins = projectBoardColumns({
    conversations: [mkBoardConv("c1", "waiting_on_client")],
    triageRecords: [mkBoardTri("t1", "c1", "pending_approval", 5)],
  });
  assert.equal(pendingWins.actionNeeded.length, 1);
  assert.equal(pendingWins.waitingOnClient.length, 0);

  // 6c. Mark Handled non-leakage: closed conversation lands in handled ONLY,
  // even though its pending drafts were flipped to dismissed.
  const handledOnly = projectBoardColumns({
    conversations: [mkBoardConv("c1", "closed")],
    triageRecords: [
      mkBoardTri("t1", "c1", "dismissed", 3, "2026-01-01T00:00:02.000Z"),
      mkBoardTri("t2", "c1", "approved", 3, "2026-01-01T00:00:01.000Z"),
    ],
  });
  assert.equal(handledOnly.handled.length, 1);
  assert.equal(handledOnly.handled[0].kind, "conversation");
  assert.equal(handledOnly.handled[0].status, "closed");
  assert.equal(handledOnly.dismissed.length, 0, "Mark Handled never leaks into dismissed");
  assert.equal(handledOnly.actionNeeded.length, 0, "closed never shows Approve & Send");

  // 6d. Duplicate dismissed records for one conversation deduplicate to the latest.
  const deduped = projectBoardColumns({
    conversations: [mkBoardConv("c1", "action_needed")],
    triageRecords: [
      mkBoardTri("t1", "c1", "dismissed", 1, "2026-01-01T00:00:01.000Z"),
      mkBoardTri("t2", "c1", "dismissed", 1, "2026-01-01T00:00:02.000Z"),
    ],
  });
  assert.equal(deduped.dismissed.length, 1, "one card per conversation in dismissed");
  assert.equal(deduped.dismissed[0].triageId, "t2", "keeps the latest dismissed record");
  assert.equal(deduped.dismissed[0].kind, "triage");
  assert.equal(deduped.dismissed[0].status, "dismissed");

  // 6e. Orphan dismissed records (no conversation row) surface once, deduped
  // by conversation id (mock fixture t-randall / conv-spam-old).
  const orphans = projectBoardColumns({
    conversations: [],
    triageRecords: [
      mkBoardTri("t1", "c-orphan", "dismissed", 1, "2026-01-01T00:00:01.000Z"),
      mkBoardTri("t2", "c-orphan", "dismissed", 1, "2026-01-01T00:00:02.000Z"),
    ],
  });
  assert.equal(orphans.dismissed.length, 1);
  assert.equal(orphans.dismissed[0].triageId, "t2");

  // 6f. A conversation never occupies two columns (older dismissed + newer pending).
  const bothKinds = projectBoardColumns({
    conversations: [mkBoardConv("c1", "action_needed")],
    triageRecords: [
      mkBoardTri("t1", "c1", "dismissed", 1, "2026-01-01T00:00:01.000Z"),
      mkBoardTri("t2", "c1", "pending_approval", 5, "2026-01-01T00:00:02.000Z"),
    ],
  });
  assert.equal(allColumns(bothKinds).filter((c) => c.conversationId === "c1").length, 1);
  assert.equal(bothKinds.actionNeeded.length, 1);
  assert.equal(bothKinds.dismissed.length, 0);

  // 6g. Latest record not dismissed (e.g. newer approved) → no dismissed card.
  const approvedLatest = projectBoardColumns({
    conversations: [mkBoardConv("c1", "action_needed")],
    triageRecords: [
      mkBoardTri("t1", "c1", "dismissed", 1, "2026-01-01T00:00:01.000Z"),
      mkBoardTri("t2", "c1", "approved", 3, "2026-01-01T00:00:02.000Z"),
    ],
  });
  assert.equal(allColumns(approvedLatest).length, 0);

  // 6h. Action Needed sorts urgency desc, then newest first.
  const sorted = projectBoardColumns({
    conversations: [
      mkBoardConv("a", "action_needed"),
      mkBoardConv("b", "action_needed"),
      mkBoardConv("c", "action_needed"),
    ],
    triageRecords: [
      mkBoardTri("t-a", "a", "pending_approval", 3, "2026-01-01T00:00:01.000Z"),
      mkBoardTri("t-b", "b", "pending_approval", 5, "2026-01-01T00:00:01.000Z"),
      mkBoardTri("t-c", "c", "pending_approval", 3, "2026-01-01T00:00:00.000Z"),
    ],
  });
  assert.deepEqual(sorted.actionNeeded.map((c) => c.triageId), ["t-b", "t-a", "t-c"]);

  // 6i. waiting_on_client / closed cards are conversation-kind (never actionable).
  const convCols = projectBoardColumns({
    conversations: [mkBoardConv("c1", "waiting_on_client"), mkBoardConv("c2", "closed")],
    triageRecords: [],
  });
  assert.equal(convCols.waitingOnClient[0].kind, "conversation");
  assert.equal(convCols.waitingOnClient[0].status, "waiting_on_client");
  assert.equal(convCols.handled[0].kind, "conversation");
  assert.equal(convCols.handled[0].status, "closed");

  // 6j–6q. moved_at precedence (K2a): manual board state governs unless a
  // newer inbound triage row arrived strictly after the manual move.
  const mkBoardState = (manualColumn, movedAt, version = 2) => ({
    manual_column: manualColumn,
    moved_at: movedAt,
    board_version: version,
  });

  // 6j. Manual move to pending wins over an OLDER pending draft (created_at
  // <= moved_at): Pending on Recipient, non-actionable, board state stamped.
  const movedPending = projectBoardColumns({
    conversations: [
      {
        ...mkBoardConv("c1", "waiting_on_client"),
        boardState: mkBoardState("pending", "2026-01-01T00:10:00.000Z"),
      },
    ],
    triageRecords: [mkBoardTri("t1", "c1", "pending_approval", 5, "2026-01-01T00:05:00.000Z")],
  });
  assert.equal(movedPending.waitingOnClient.length, 1, "manual pending move keeps the conversation pending");
  assert.equal(movedPending.actionNeeded.length, 0, "older pending draft does not reopen after manual move");
  assert.equal(movedPending.waitingOnClient[0].kind, "conversation");
  assert.equal(movedPending.waitingOnClient[0].status, "waiting_on_client");
  assert.equal(movedPending.waitingOnClient[0].boardVersion, 2);
  assert.equal(movedPending.waitingOnClient[0].manualColumn, "pending");

  // 6k. A NEWER inbound draft (created_at > moved_at) wins back into Action
  // Needed, keeping boardVersion stamped for CAS while clearing manualColumn.
  const newerInboundWins = projectBoardColumns({
    conversations: [
      {
        ...mkBoardConv("c1", "unprocessed"),
        boardState: mkBoardState("handled", "2026-01-01T00:10:00.000Z"),
      },
    ],
    triageRecords: [mkBoardTri("t1", "c1", "pending_approval", 5, "2026-01-01T00:20:00.000Z")],
  });
  assert.equal(newerInboundWins.actionNeeded.length, 1, "newer inbound re-opens a manually handled conversation");
  assert.equal(newerInboundWins.handled.length, 0);
  assert.equal(newerInboundWins.actionNeeded[0].kind, "triage");
  assert.equal(newerInboundWins.actionNeeded[0].status, "pending_approval");
  assert.equal(newerInboundWins.actionNeeded[0].boardVersion, 2);
  assert.equal(newerInboundWins.actionNeeded[0].manualColumn, null);

  // 6l. Boundary: created_at exactly equal to moved_at does NOT win (strict >).
  const boundary = projectBoardColumns({
    conversations: [
      {
        ...mkBoardConv("c1", "waiting_on_client"),
        boardState: mkBoardState("pending", "2026-01-01T00:10:00.000Z"),
      },
    ],
    triageRecords: [mkBoardTri("t1", "c1", "pending_approval", 5, "2026-01-01T00:10:00.000Z")],
  });
  assert.equal(boundary.waitingOnClient.length, 1, "created_at == moved_at stays governed by the manual move");
  assert.equal(boundary.actionNeeded.length, 0);

  // 6m. Manual "action" without an active draft renders a NON-actionable
  // conversation card (never Approve & Send without an active draft).
  const movedActionNoDraft = projectBoardColumns({
    conversations: [
      {
        ...mkBoardConv("c1", "action_needed"),
        boardState: mkBoardState("action", "2026-01-01T00:10:00.000Z"),
      },
    ],
    triageRecords: [],
  });
  assert.equal(movedActionNoDraft.actionNeeded.length, 1);
  assert.equal(movedActionNoDraft.actionNeeded[0].kind, "conversation", "no active draft → conversation card");
  assert.equal(movedActionNoDraft.actionNeeded[0].status, "action_needed");
  assert.equal(movedActionNoDraft.actionNeeded[0].boardVersion, 2);
  assert.equal(movedActionNoDraft.actionNeeded[0].manualColumn, "action");

  // 6m2. Manual "action" with an active draft renders the pending triage card.
  const movedActionWithDraft = projectBoardColumns({
    conversations: [
      {
        ...mkBoardConv("c1", "action_needed"),
        boardState: mkBoardState("action", "2026-01-01T00:10:00.000Z"),
      },
    ],
    triageRecords: [mkBoardTri("t1", "c1", "pending_approval", 4, "2026-01-01T00:05:00.000Z")],
  });
  assert.equal(movedActionWithDraft.actionNeeded.length, 1);
  assert.equal(movedActionWithDraft.actionNeeded[0].kind, "triage");
  assert.equal(movedActionWithDraft.actionNeeded[0].status, "pending_approval");
  assert.equal(movedActionWithDraft.actionNeeded[0].triageId, "t1");
  assert.equal(movedActionWithDraft.actionNeeded[0].manualColumn, "action");

  // 6n. Manual "handled" renders the closed conversation card in handled.
  const movedHandled = projectBoardColumns({
    conversations: [
      {
        ...mkBoardConv("c1", "closed"),
        boardState: mkBoardState("handled", "2026-01-01T00:10:00.000Z"),
      },
    ],
    triageRecords: [mkBoardTri("t1", "c1", "dismissed", 3, "2026-01-01T00:05:00.000Z")],
  });
  assert.equal(movedHandled.handled.length, 1);
  assert.equal(movedHandled.handled[0].kind, "conversation");
  assert.equal(movedHandled.handled[0].status, "closed");
  assert.equal(movedHandled.handled[0].boardVersion, 2);
  assert.equal(movedHandled.handled[0].manualColumn, "handled");
  assert.equal(movedHandled.dismissed.length, 0, "manual handled never leaks into dismissed");

  // 6o. Manual "dismissed" forces status "dismissed" even when the latest
  // record is a historical `approved` row (never Approve & Send here).
  const movedDismissedApproved = projectBoardColumns({
    conversations: [
      {
        ...mkBoardConv("c1", "unprocessed"),
        boardState: mkBoardState("dismissed", "2026-01-01T00:10:00.000Z"),
      },
    ],
    triageRecords: [mkBoardTri("t1", "c1", "approved", 3, "2026-01-01T00:05:00.000Z")],
  });
  assert.equal(movedDismissedApproved.dismissed.length, 1);
  assert.equal(movedDismissedApproved.dismissed[0].kind, "triage");
  assert.equal(movedDismissedApproved.dismissed[0].status, "dismissed", "historical approved row is forced to dismissed");
  assert.equal(movedDismissedApproved.dismissed[0].boardVersion, 2);
  assert.equal(movedDismissedApproved.dismissed[0].manualColumn, "dismissed");
  assert.equal(movedDismissedApproved.actionNeeded.length, 0);

  // 6p. Manual "dismissed" without any triage record → conversation card.
  const movedDismissedNoTriage = projectBoardColumns({
    conversations: [
      {
        ...mkBoardConv("c1", "unprocessed"),
        boardState: mkBoardState("dismissed", "2026-01-01T00:10:00.000Z"),
      },
    ],
    triageRecords: [],
  });
  assert.equal(movedDismissedNoTriage.dismissed.length, 1);
  assert.equal(movedDismissedNoTriage.dismissed[0].kind, "conversation");
  assert.equal(movedDismissedNoTriage.dismissed[0].status, "dismissed");

  // 6q. Without board state, K1 rules apply and cards carry boardVersion 0.
  const noBoardState = projectBoardColumns({
    conversations: [mkBoardConv("c1", "waiting_on_client")],
    triageRecords: [],
  });
  assert.equal(noBoardState.waitingOnClient[0].boardVersion, 0, "no board state → boardVersion 0");
  assert.equal(noBoardState.waitingOnClient[0].manualColumn, null, "no board state → manualColumn null");

  // 6q2. Orphan dismissed records (no conversation row) stay at boardVersion 0.
  const orphanVersion = projectBoardColumns({
    conversations: [],
    triageRecords: [mkBoardTri("t1", "c-orphan", "dismissed", 1, "2026-01-01T00:00:01.000Z")],
  });
  assert.equal(orphanVersion.dismissed.length, 1);
  assert.equal(orphanVersion.dismissed[0].boardVersion, 0);

  console.log("PASS [Part 1.4]: projectBoardColumns single-column/single-card invariants + moved_at precedence (K1/K2a)");

  // 7. Secret redaction trims whitespace-padded env & extra secrets.
  const { sanitizeError } = await import(path.join(WEB_DIR, "lib", "secrets.ts"));
  const prevGeminiKey = process.env.GEMINI_API_KEY;
  try {
    process.env.GEMINI_API_KEY = "  AIzaSyPADDED-ENV-KEY-12345\n";
    const redactedEnv = sanitizeError("upstream echoed AIzaSyPADDED-ENV-KEY-12345 in body");
    assert.ok(!redactedEnv.includes("AIzaSyPADDED-ENV-KEY-12345"), "trimmed env secret is redacted");
    const redactedExtra = sanitizeError("echo AIzaSyPADDED-EXTRA-67890", ["  AIzaSyPADDED-EXTRA-67890  "]);
    assert.ok(!redactedExtra.includes("AIzaSyPADDED-EXTRA-67890"), "trimmed extra secret is redacted");
  } finally {
    if (prevGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevGeminiKey;
  }
  console.log("PASS [Part 1.5]: sanitizeError trims whitespace-padded env and extra secrets");
}

async function runPart2() {
  if (!fs.existsSync(STANDALONE_SERVER)) {
    console.log("SKIP [Part 2]: web/.next/standalone/server.js not built yet");
    return;
  }
  if (!(await canBindLoopback())) {
    console.log("SKIP [Part 2]: loopback port binding disabled in sandbox");
    return;
  }

  const { startServer } = await import(path.join(ROOT_DIR, "backend/whatsapp/server.js"));
  const { default: BetterSqlite3 } = await import(
    path.join(ROOT_DIR, "backend/whatsapp/node_modules/better-sqlite3/lib/index.js")
  );
  const sharedEnv = path.join(TMP, "shared.env");
  fs.writeFileSync(
    sharedEnv,
    "GEMINI_API_KEY=AIzaSySECRET-KEY-99999999\nDRAFT_PROVIDER=gemini\nDRAFT_MODEL=gemini-2.5-flash\nMEMORY_PROVIDER=mock\n",
  );

  // Mock Gemini:
  // - GET /v1beta/models (paginated) verifies nextPageToken + non-chat filtering
  // - generateContent returns 400 echoing ?key=... to verify C2.1 secret redaction
  // - POST /v1beta/decisions (K3 shadow mode) records x-goog-api-key header +
  //   call count + last body; TRIGGER_SAFETY_BLOCK / TRIGGER_429 fixtures
  //   exercise the zero-retry resilience paths
  // - gemini-3.5-flash-lite:generateContent (K4a autocomplete) records header,
  //   maxOutputTokens and thinkingLevel, and returns a fixed continuation
  const seenMaxOutputTokens = {};
  const seenPrompts = {};
  const seenCallCounts = {};
  const decisionState = { calls: 0, apiKey: null, url: "", lastBody: null };
  const flashLiteSeen = { calls: 0, apiKey: null, maxOutputTokens: null, thinkingLevel: null, keyQuery: false };
  const gemini = http.createServer(async (req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    let reqBody = "";
    let parsedBody = null;
    if (req.method === "POST") {
      for await (const chunk of req) reqBody += chunk;
      try {
        parsedBody = JSON.parse(reqBody || "{}");
        const parsed = parsedBody;
        const modelMatch = u.pathname.match(/\/models\/([^:]+):generateContent/);
        if (modelMatch) {
          seenCallCounts[modelMatch[1]] = (seenCallCounts[modelMatch[1]] ?? 0) + 1;
          if (parsed?.generationConfig?.maxOutputTokens !== undefined) {
            seenMaxOutputTokens[modelMatch[1]] = parsed.generationConfig.maxOutputTokens;
          }
          const promptText = parsed?.contents?.[0]?.parts?.[0]?.text;
          if (typeof promptText === "string") {
            seenPrompts[modelMatch[1]] = promptText;
          }
        }
      } catch {}
    }
    if (req.method === "GET" && u.pathname === "/v1beta/models") {
      const pageToken = u.searchParams.get("pageToken");
      res.writeHead(200, { "content-type": "application/json" });
      if (!pageToken) {
        res.end(
          JSON.stringify({
            models: [
              { name: "models/gemini-3.5-flash-lite", displayName: "Gemini 3.5 Flash-Lite", supportedGenerationMethods: ["generateContent"] },
              { name: "models/gemini-2.5-flash-native-audio-preview", displayName: "Native Audio", supportedGenerationMethods: ["generateContent"] },
              { name: "models/gemini-live-2.5-flash", displayName: "Live Flash", supportedGenerationMethods: ["generateContent"] },
              { name: "models/gemini-2.5-flash-image", displayName: "Nano Banana", supportedGenerationMethods: ["generateContent"] },
              { name: "models/gemini-embedding-001", displayName: "Embedding", supportedGenerationMethods: ["embedContent"] },
            ],
            nextPageToken: "page-2",
          }),
        );
        return;
      }
      res.end(
        JSON.stringify({
          models: [
            { name: "models/gemini-3.8-flash", displayName: "Gemini 3.8 Flash", supportedGenerationMethods: ["generateContent"] },
            { name: "models/gemini-3.1-flash-tts-preview", displayName: "TTS", supportedGenerationMethods: ["generateContent"] },
            { name: "models/lyria-3.5", displayName: "Lyria 3.5", supportedGenerationMethods: ["generateContent"] },
            { name: "models/antigravity-preview-09-2026", displayName: "Antigravity", supportedGenerationMethods: ["generateContent"] },
          ],
        }),
      );
      return;
    }
    if (req.method === "POST" && u.pathname === "/v1beta/decisions") {
      // K3 shadow mode: the key travels ONLY in the x-goog-api-key header —
      // assert no ?key= query param ever reaches the wire.
      decisionState.calls += 1;
      decisionState.apiKey = req.headers["x-goog-api-key"] ?? null;
      decisionState.url = req.url ?? "";
      decisionState.lastBody = parsedBody;
      const input = typeof parsedBody?.input === "string" ? parsedBody.input : "";
      if (input.includes("TRIGGER_SAFETY_BLOCK")) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "safety", message: "Blocked by safety" } }));
        return;
      }
      if (input.includes("TRIGGER_SECRET_ECHO")) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { status: "INVALID_ARGUMENT", echo: "AIzaSySECRET-KEY-99999999" } }));
        return;
      }
      if (input.includes("TRIGGER_429")) {
        res.writeHead(429, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Rate limited" } }));
        return;
      }
      if (input.includes("TRIGGER_NULL_200")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end("null");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          answers: {
            is_spam: { type: "noul", noul: 0.93, confidence: 0.93 },
            needs_attention: { type: "noul", noul: 0.08, confidence: 0.92 },
            disposition: {
              type: "choice",
              choice: "spam_noise",
              probabilities: { spam_noise: 0.93, action_needed: 0.04, ack_no_reply: 0.02, other: 0.01 },
              confidence: 0.93,
            },
          },
          usage: { total_input_tokens: 42, total_output_tokens: 0, total_tokens: 42 },
        }),
      );
      return;
    }
    if (req.method === "POST" && u.pathname.includes("gemini-3.5-flash-lite:generateContent")) {
      // K4a autocomplete: latency-first plain-text adapter contract.
      flashLiteSeen.calls += 1;
      flashLiteSeen.apiKey = req.headers["x-goog-api-key"] ?? null;
      flashLiteSeen.keyQuery = u.searchParams.has("key");
      flashLiteSeen.maxOutputTokens = parsedBody?.generationConfig?.maxOutputTokens ?? null;
      flashLiteSeen.thinkingLevel = parsedBody?.generationConfig?.thinkingConfig?.thinkingLevel ?? null;
      const userText = parsedBody?.contents?.[0]?.parts?.[0]?.text ?? "";
      if (userText.includes("TRIGGER_THINKING_400")) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "thinkingConfig is not supported" } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: "and I can confirm the slot tomorrow." }] } }],
        }),
      );
      return;
    }
    if (req.method === "POST" && u.pathname.includes("gemma-4-26b-a4b-it:generateContent")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      summary: "Buyer One asked about viewing tomorrow. Next action: confirm viewing slot.",
                      facts: { name: "Buyer One", offer: "$20k" },
                      tone: "direct",
                    }),
                  },
                ],
              },
            },
          ],
        }),
      );
      return;
    }
    if (req.method === "POST" && u.pathname.includes("gemma-4-31b-it:generateContent")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      category: "scheduling_followup",
                      urgency: "4",
                      extracted_details: { offer: "$20k" },
                      summary: "Asking to view tomorrow.",
                      recommended_action: "Confirm viewing slot.",
                      draft_replies: [
                        { label: "Direct", text: "Sure, tomorrow works!" },
                        { label: "Warm", text: "Happy to arrange tomorrow!" },
                      ],
                    }),
                  },
                ],
              },
            },
          ],
        }),
      );
      return;
    }
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: `Bad request at ${req.url}` } }));
  });
  await new Promise((r) => gemini.listen(0, "127.0.0.1", r));
  const geminiPort = gemini.address().port;

  const startPair = async (slug, waPort, webPort) => {
    const dataDir = path.join(TMP, "instances", slug);
    fs.mkdirSync(path.join(dataDir, "auth"), { recursive: true });
    // Legacy crm.db WITHOUT the outbox.triage_id column (K1): the web process
    // must migrate it idempotently on first open.
    const legacyCrm = new BetterSqlite3(path.join(dataDir, "crm.db"));
    legacyCrm.exec(`
      CREATE TABLE outbox (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        to_phone TEXT NOT NULL,
        message_text TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','failed')),
        error_log TEXT,
        created_at TEXT NOT NULL,
        sent_at TEXT
      );
    `);
    legacyCrm.close();
    const instEnv = path.join(dataDir, "instance.env");
    fs.writeFileSync(
      instEnv,
      `INSTANCE_SLUG=${slug}\nINSTANCE_NAME=${slug}\nDATA_DIR=${dataDir}\nHOST=127.0.0.1\nWA_PORT=${waPort}\nWEB_PORT=${webPort}\nWA_BACKEND_URL=http://127.0.0.1:${waPort}\nGEMINI_BASE_URL=http://127.0.0.1:${geminiPort}/v1beta\n`,
    );
    const store = createStore(path.join(dataDir, "whatsapp.db"), { mediaDir: path.join(dataDir, "media") });
    const events = new EventEmitter();
    const sends = [];
    let omitSavedMessage = false;
    const daemon = startServer({
      port: waPort,
      store,
      events,
      sendText: async (jid, text, opts) => {
        sends.push({ jid, text, opts });
        const id = `out-${sends.length}`;
        if (opts?.quoted && !omitSavedMessage) {
          const fullMsg = await generateWAMessage(
            jid,
            { text },
            {
              userJid: "6590000000@s.whatsapp.net",
              quoted: opts.quoted,
              messageId: id,
            },
          );
          store.saveMessageFromRecord({
            chat_jid: jid,
            id,
            from_me: 1,
            sender_jid: "6590000000@s.whatsapp.net",
            push_name: null,
            text,
            status: 1,
            timestamp: Math.floor(Date.now() / 1000),
            raw: JSON.stringify(fullMsg.message),
          });
          return { key: { id }, savedMessage: store.getMessage(jid, id, 1) };
        }
        return { key: { id } };
      },
      getStatus: () => ({ status: "connected", user: "6590000000@s.whatsapp.net", ...store.stats() }),
    });
    await new Promise((r) => daemon.once("listening", r));
    const web = spawn(process.execPath, [STANDALONE_SERVER], {
      cwd: path.dirname(STANDALONE_SERVER),
      env: {
        PATH: process.env.PATH,
        HOSTNAME: "127.0.0.1",
        PORT: String(webPort),
        DATA_DIR: dataDir,
        SHARED_ENV: sharedEnv,
        INSTANCE_ENV: instEnv,
        NEXT_TELEMETRY_DISABLED: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    web.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    await waitFor(`${slug} ready`, async () => {
      const r = await jsonFetch(`http://127.0.0.1:${webPort}/api/health`);
      return r.status === 200 && r.body.worker?.streamOpen === true;
    });
    return {
      slug,
      dataDir,
      store,
      events,
      sends,
      daemon,
      web,
      setOmitSavedMessage: (v) => { omitSavedMessage = v; },
      getStderr: () => stderr,
    };
  };

  const p1 = await startPair("line1", 4711, 4701);
  const p2 = await startPair("line2", 4712, 4702);

  try {
    // 1. Inbound message on line1 -> triaged (Gemini 400 falls back to heuristics, key redacted in logs)
    const ts = Math.floor(Date.now() / 1000);
    const chat1 = "6591234567@s.whatsapp.net";
    p1.store.saveMessage({
      key: { remoteJid: chat1, id: "m1", fromMe: false },
      pushName: "Buyer One",
      messageTimestamp: ts,
      message: { conversation: "Can I view Marina One 2BR tomorrow?" },
    });
    const rec = p1.store.getMessage(chat1, "m1", 0);
    p1.store.saveChatFromMessage(rec);
    p1.events.emit("broadcast", { type: "message.new", message: rec, source: "notify" });

    await waitFor("line1 card", async () => {
      const b = await jsonFetch("http://127.0.0.1:4701/api/dashboard");
      return b.body.actionNeeded?.length === 1;
    });
    const b1 = await jsonFetch("http://127.0.0.1:4701/api/dashboard");
    const b2 = await jsonFetch("http://127.0.0.1:4702/api/dashboard");
    assert.equal(b1.body.actionNeeded.length, 1);
    assert.equal(b2.body.actionNeeded.length, 0, "zero cross-talk between line1 and line2");
    assert.ok(!p1.getStderr().includes("AIzaSySECRET-KEY-99999999"), "Gemini API key redacted from server logs");
    console.log("PASS [Part 2.1]: 2-instance isolation + Gemini key redaction in logs");

    // 2. Double-approve 409 guard + zero duplicate sends
    const triageId = b1.body.actionNeeded[0].triageId;
    const [a1, a2] = await Promise.all([
      jsonFetch("http://127.0.0.1:4701/api/triage-action", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "approve", triageId, draftText: "Confirmed!" }),
      }),
      jsonFetch("http://127.0.0.1:4701/api/triage-action", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "approve", triageId, draftText: "Confirmed!" }),
      }),
    ]);
    const statuses = [a1.status, a2.status].sort();
    assert.deepEqual(statuses, [200, 409], "concurrent double-approve returns one 200 and one 409");
    assert.equal(p1.sends.length, 1, "exactly one WhatsApp send");
    console.log("PASS [Part 2.2]: atomic 409 double-approve guard");

    // 3. CSRF cross-origin rejection (C2.2 + CQ-4 X-Forwarded-Host spoof)
    const csrf = await jsonFetch("http://127.0.0.1:4701/api/settings", {
      method: "PUT",
      headers: { "content-type": "text/plain", origin: "https://evil.example" },
      body: JSON.stringify({ retention_days: 1 }),
    });
    assert.equal(csrf.status, 403, "cross-origin state change rejected with 403");
    const csrfSpoof = await jsonFetch("http://127.0.0.1:4701/api/settings", {
      method: "PUT",
      headers: {
        "content-type": "text/plain",
        origin: "https://evil.example",
        "x-forwarded-host": "evil.example",
      },
      body: JSON.stringify({ retention_days: 1 }),
    });
    assert.equal(csrfSpoof.status, 403, "spoofed X-Forwarded-Host must not bypass CSRF guard");
    console.log("PASS [Part 2.3]: CSRF cross-origin + X-Forwarded-Host spoof guard returns 403");

    // 4. Per-chat fault isolation in dashboard sweep (CQ-1)
    const badChat = "6599999999@s.whatsapp.net";
    p1.store.saveMessage({
      key: { remoteJid: badChat, id: "m-bad", fromMe: false },
      pushName: "Broken Chat",
      messageTimestamp: ts + 1,
      message: { conversation: "Hello" },
    });
    p1.store.saveChatFromMessage(p1.store.getMessage(badChat, "m-bad", 0));
    const origGetMessages = p1.store.getMessages.bind(p1.store);
    p1.store.getMessages = (jid, opts) => {
      if (jid === badChat) throw new Error("simulated sqlite error");
      return origGetMessages(jid, opts);
    };
    const isolated = await jsonFetch("http://127.0.0.1:4701/api/dashboard");
    assert.equal(isolated.status, 200, "one failing chat must not 502 the entire dashboard");
    assert.ok(
      isolated.body.contacts?.some((c) => c.id === chat1),
      "healthy chat remains visible when another chat fails",
    );
    console.log("PASS [Part 2.4]: dashboard sweep isolates per-chat failures");

    // 5. Domain-agnostic regenerate + instanceContext persistence + shared.env hot-reload
    const regen = await jsonFetch("http://127.0.0.1:4701/api/triage/regenerate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        conversationId: chat1,
        triageId,
        instanceContext: "Car export desk — extract offer and handover date",
      }),
    });
    assert.equal(regen.status, 200, "POST /api/triage/regenerate succeeds");
    assert.equal(regen.body.ok, true);
    assert.equal(regen.body.instanceContext, "Car export desk — extract offer and handover date");
    assert.ok(regen.body.card?.draftOptions?.length >= 2, "regenerated card includes 2-3 draft options");
    assert.ok(
      typeof regen.body.warning === "string" && regen.body.warning.includes("Stage 2"),
      "regenerate surfaces sanitized fallback warning when LLM fails",
    );
    const threadAfter = await jsonFetch(
      `http://127.0.0.1:4701/api/dashboard/thread?conversation_id=${encodeURIComponent(chat1)}`,
    );
    assert.equal(threadAfter.status, 200);
    assert.equal(
      threadAfter.body.instanceContext,
      "Car export desk — extract offer and handover date",
      "thread endpoint returns persisted instanceContext",
    );

    // Hot-reload shared.env: add OPENAI_API_KEY after boot and verify GET /api/settings sees it
    fs.appendFileSync(sharedEnv, "OPENAI_API_KEY=sk-hotreload-test-12345678\n");
    const settingsAfter = await jsonFetch("http://127.0.0.1:4701/api/settings");
    assert.equal(settingsAfter.status, 200);
    assert.equal(settingsAfter.body.providers?.openai?.configured, true, "shared.env hot-reload detected");
    console.log("PASS [Part 2.5]: regenerate + instanceContext + shared.env hot-reload");

    // 6. Gemini model discovery pagination + non-chat filtering
    const refreshRes = await jsonFetch("http://127.0.0.1:4701/api/models/refresh", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(refreshRes.status, 200, "POST /api/models/refresh succeeds");
    const geminiIds = (refreshRes.body.models ?? [])
      .filter((m) => m.provider === "gemini")
      .map((m) => m.id);
    assert.ok(geminiIds.includes("gemini-3.5-flash-lite"), "page 1 chat model included");
    assert.ok(geminiIds.includes("gemini-3.8-flash"), "page 2 chat model included via nextPageToken");
    for (const excluded of [
      "gemini-2.5-flash-native-audio-preview",
      "gemini-live-2.5-flash",
      "gemini-2.5-flash-image",
      "gemini-3.1-flash-tts-preview",
      "lyria-3.5",
      "antigravity-preview-09-2026",
      "gemini-embedding-001",
    ]) {
      assert.ok(!geminiIds.includes(excluded), `non-chat model ${excluded} filtered out`);
    }
    console.log("PASS [Part 2.6]: Gemini model discovery pagination + non-chat filtering");

    // 7. Non-strict Gemma object-shaped facts/extracted_details normalization
    const gemmaSettings = await jsonFetch("http://127.0.0.1:4701/api/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        memory_provider: "gemini",
        memory_model: "gemma-4-26b-a4b-it",
        draft_provider: "gemini",
        draft_model: "gemma-4-31b-it",
      }),
    });
    assert.equal(gemmaSettings.status, 200);
    const regenGemma = await jsonFetch("http://127.0.0.1:4701/api/triage/regenerate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ conversationId: chat1, triageId }),
    });
    assert.equal(regenGemma.status, 200);
    assert.equal(regenGemma.body.warning, undefined, "object-shaped Gemma JSON parses with zero fallback");
    assert.equal(regenGemma.body.memory?.facts?.offer, "$20k");
    assert.equal(regenGemma.body.card?.entities?.offer, "$20k");
    assert.equal(regenGemma.body.card?.urgencyScore, 4);
    console.log("PASS [Part 2.7]: Gemma object-shaped facts/extracted_details normalization");

    // 8. Configurable Stage 1 / Stage 2 maxOutputTokens persisted & forwarded
    const tokenSettings = await jsonFetch("http://127.0.0.1:4701/api/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        memory_max_tokens: 4096,
        draft_max_tokens: 8192,
      }),
    });
    assert.equal(tokenSettings.status, 200);
    assert.equal(tokenSettings.body.settings?.memory_max_tokens, 4096);
    assert.equal(tokenSettings.body.settings?.draft_max_tokens, 8192);
    const regenTokens = await jsonFetch("http://127.0.0.1:4701/api/triage/regenerate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ conversationId: chat1, triageId }),
    });
    assert.equal(regenTokens.status, 200);
    assert.equal(seenMaxOutputTokens["gemma-4-26b-a4b-it"], 4096, "Stage 1 forwards memory_max_tokens");
    assert.equal(seenMaxOutputTokens["gemma-4-31b-it"], 8192, "Stage 2 forwards draft_max_tokens");
    console.log("PASS [Part 2.8]: Configurable Stage 1/2 maxOutputTokens persisted & forwarded");

    // 10. Per-chat custom instructions layer on top of global Settings default without overwriting it
    const regenChatInstr = await jsonFetch("http://127.0.0.1:4701/api/triage/regenerate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        conversationId: chat1,
        triageId,
        chatInstructions: "VIP buyer — prioritize same-day pickup",
      }),
    });
    assert.equal(regenChatInstr.status, 200);
    assert.equal(regenChatInstr.body.chatInstructions, "VIP buyer — prioritize same-day pickup");
    assert.equal(
      regenChatInstr.body.instanceContext,
      "Car export desk — extract offer and handover date",
      "per-chat custom instructions must not overwrite global instanceContext",
    );
    assert.equal(
      regenChatInstr.body.memory?.customInstructions,
      "VIP buyer — prioritize same-day pickup",
    );
    assert.ok(
      seenPrompts["gemma-4-26b-a4b-it"]?.includes("Car export desk — extract offer and handover date") &&
        seenPrompts["gemma-4-26b-a4b-it"]?.includes("VIP buyer — prioritize same-day pickup"),
      "Stage 1 receives both global default and per-chat custom instructions",
    );
    assert.ok(
      seenPrompts["gemma-4-31b-it"]?.includes("Car export desk — extract offer and handover date") &&
        seenPrompts["gemma-4-31b-it"]?.includes("VIP buyer — prioritize same-day pickup"),
      "Stage 2 receives both global default and per-chat custom instructions",
    );
    const settingsCheck = await jsonFetch("http://127.0.0.1:4701/api/settings");
    assert.equal(
      settingsCheck.body.settings?.instance_context,
      "Car export desk — extract offer and handover date",
      "Settings global default remains intact after per-chat customization",
    );
    const threadCheck = await jsonFetch(
      `http://127.0.0.1:4701/api/dashboard/thread?conversation_id=${encodeURIComponent(chat1)}`,
    );
    assert.equal(
      threadCheck.body.memory?.customInstructions,
      "VIP buyer — prioritize same-day pickup",
      "thread endpoint returns persisted per-chat customInstructions",
    );
    console.log("PASS [Part 2.10]: Per-chat custom instructions layer cleanly over global Settings default");

    // 11. Stage 2-only Refresh Drafts skips Stage 1 and preserves manual memory notes
    const manualMem = await jsonFetch("http://127.0.0.1:4701/api/memory", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        conversationId: chat1,
        summary: "Manual operator note — keep intact",
      }),
    });
    assert.equal(manualMem.status, 200);
    const stage1CallsBefore = seenCallCounts["gemma-4-26b-a4b-it"] ?? 0;
    const stage2CallsBefore = seenCallCounts["gemma-4-31b-it"] ?? 0;
    const regenDraftsOnly = await jsonFetch("http://127.0.0.1:4701/api/triage/regenerate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        conversationId: chat1,
        triageId,
        stage2Only: true,
      }),
    });
    assert.equal(regenDraftsOnly.status, 200);
    assert.equal(
      seenCallCounts["gemma-4-26b-a4b-it"] ?? 0,
      stage1CallsBefore,
      "stage2Only must skip Stage 1 LLM call",
    );
    assert.equal(
      seenCallCounts["gemma-4-31b-it"] ?? 0,
      stage2CallsBefore + 1,
      "stage2Only must run Stage 2 LLM call",
    );
    assert.equal(
      regenDraftsOnly.body.memory?.summary,
      "Manual operator note — keep intact",
      "stage2Only preserves manual memory notes",
    );
    assert.ok(
      seenPrompts["gemma-4-31b-it"]?.includes("Overall Summary / Open Actions: Manual operator note — keep intact"),
      "stage2Only feeds consolidated Overall Summary / Open Actions into Stage 2 prompt",
    );
    console.log("PASS [Part 2.11]: Stage 2-only Refresh Drafts skips Stage 1 and preserves memory notes");

    // 12. ai_history_limit setting persistence + Stage 1-only Refresh Context & Memory
    const histSet = await jsonFetch("http://127.0.0.1:4701/api/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ai_history_limit: 50 }),
    });
    assert.equal(histSet.status, 200);
    assert.equal(histSet.body.settings?.ai_history_limit, 50);
    const histReset = await jsonFetch("http://127.0.0.1:4701/api/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ai_history_limit: 30 }),
    });
    assert.equal(histReset.status, 200);
    assert.equal(histReset.body.settings?.ai_history_limit, 30);

    const s1Before = seenCallCounts["gemma-4-26b-a4b-it"] ?? 0;
    const s2Before = seenCallCounts["gemma-4-31b-it"] ?? 0;
    const regenStage1Only = await jsonFetch("http://127.0.0.1:4701/api/triage/regenerate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        conversationId: chat1,
        triageId,
        mode: "stage1",
      }),
    });
    assert.equal(regenStage1Only.status, 200);
    assert.equal(
      seenCallCounts["gemma-4-26b-a4b-it"] ?? 0,
      s1Before + 1,
      "mode=stage1 must run Stage 1 LLM call",
    );
    assert.equal(
      seenCallCounts["gemma-4-31b-it"] ?? 0,
      s2Before,
      "mode=stage1 must skip Stage 2 LLM call",
    );
    assert.equal(
      regenStage1Only.body.memory?.facts?.offer,
      "$20k",
      "mode=stage1 updates Stage 1 memory",
    );
    console.log("PASS [Part 2.12]: ai_history_limit setting + Stage 1-only Refresh Context & Memory");

    // 13. draft_emojis_enabled default ON for Warm + toggle + standalone PUT /api/memory customInstructions
    const emojiDefaultSettings = await jsonFetch("http://127.0.0.1:4701/api/settings");
    assert.equal(emojiDefaultSettings.status, 200);
    assert.equal(
      emojiDefaultSettings.body.settings?.draft_emojis_enabled,
      true,
      "draft_emojis_enabled defaults to true",
    );
    const threadEmojiDefault = await jsonFetch(
      `http://127.0.0.1:4701/api/dashboard/thread?conversation_id=${encodeURIComponent(chat1)}`,
    );
    assert.equal(threadEmojiDefault.status, 200);
    assert.equal(threadEmojiDefault.body.draftEmojisEnabled, true);

    const regenEmojiOn = await jsonFetch("http://127.0.0.1:4701/api/triage/regenerate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        conversationId: chat1,
        triageId,
        mode: "stage2",
      }),
    });
    assert.equal(regenEmojiOn.status, 200);
    assert.equal(regenEmojiOn.body.draftEmojisEnabled, true);
    assert.ok(
      seenPrompts["gemma-4-31b-it"]?.includes('in the "Warm" draft option'),
      "Stage 2 prompt instructs emojis for Warm option when draft_emojis_enabled=true",
    );

    const regenEmojiOff = await jsonFetch("http://127.0.0.1:4701/api/triage/regenerate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        conversationId: chat1,
        triageId,
        mode: "stage2",
        includeEmojis: false,
      }),
    });
    assert.equal(regenEmojiOff.status, 200);
    assert.equal(regenEmojiOff.body.draftEmojisEnabled, false);
    assert.ok(
      seenPrompts["gemma-4-31b-it"]?.includes("Do NOT include any emojis or emoticons"),
      "Stage 2 prompt forbids emojis when includeEmojis=false",
    );

    const saveInstrOnly = await jsonFetch("http://127.0.0.1:4701/api/memory", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        conversationId: chat1,
        customInstructions: "Politely check if the $20k quote is still valid",
      }),
    });
    assert.equal(saveInstrOnly.status, 200);
    assert.equal(
      saveInstrOnly.body.memory?.customInstructions,
      "Politely check if the $20k quote is still valid",
    );
    assert.equal(
      saveInstrOnly.body.memory?.facts?.offer,
      "$20k",
      "saving customInstructions alone preserves existing Stage 1 facts",
    );
    const stage1PreservesInstr = await jsonFetch("http://127.0.0.1:4701/api/triage/regenerate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        conversationId: chat1,
        triageId,
        mode: "stage1",
      }),
    });
    assert.equal(stage1PreservesInstr.status, 200);
    assert.equal(
      stage1PreservesInstr.body.memory?.customInstructions,
      "Politely check if the $20k quote is still valid",
      "Stage 1 refresh never overwrites customInstructions",
    );
    const emojiRestore = await jsonFetch("http://127.0.0.1:4701/api/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ draft_emojis_enabled: true }),
    });
    assert.equal(emojiRestore.status, 200);
    assert.equal(emojiRestore.body.settings?.draft_emojis_enabled, true);
    console.log("PASS [Part 2.13]: draft_emojis_enabled (default ON for Warm) + standalone customInstructions persistence");

    // 9. Per-chat triage debounce setting + POST /api/chats/send CSRF & reconcile
    const debounceSet = await jsonFetch("http://127.0.0.1:4701/api/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ triage_debounce_seconds: 15 }),
    });
    assert.equal(debounceSet.status, 200);
    assert.equal(debounceSet.body.settings?.triage_debounce_seconds, 15);
    const debounceReset = await jsonFetch("http://127.0.0.1:4701/api/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ triage_debounce_seconds: 0 }),
    });
    assert.equal(debounceReset.status, 200);
    assert.equal(debounceReset.body.settings?.triage_debounce_seconds, 0);

    const sendCsrf = await jsonFetch("http://127.0.0.1:4701/api/chats/send", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://evil.example" },
      body: JSON.stringify({ conversationId: chat1, text: "Blocked" }),
    });
    assert.equal(sendCsrf.status, 403, "POST /api/chats/send rejects cross-origin CSRF");

    const directSend = await jsonFetch("http://127.0.0.1:4701/api/chats/send", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ conversationId: chat1, text: "Quick follow-up from All Chats" }),
    });
    assert.equal(directSend.status, 200, "POST /api/chats/send succeeds");
    assert.equal(directSend.body.ok, true);
    assert.equal(directSend.body.message?.content, "Quick follow-up from All Chats");
    const boardAfterSend = await jsonFetch("http://127.0.0.1:4701/api/dashboard");
    assert.equal(boardAfterSend.status, 200);
    assert.ok(
      !boardAfterSend.body.actionNeeded.some((c) => c.conversationId === chat1),
      "manual send supersedes pending triage card",
    );
    assert.ok(
      boardAfterSend.body.waitingOnClient.some((c) => c.conversationId === chat1),
      "manual send moves conversation to waiting_on_client",
    );
    console.log("PASS [Part 2.9]: triage_debounce_seconds + POST /api/chats/send CSRF & reconcile");

    // 14. End-to-end WhatsApp quote-reply across /api/chats/send, /api/triage-action, and /api/dashboard/thread
    const threadBeforeQuote = await jsonFetch(
      `http://127.0.0.1:4701/api/dashboard/thread?conversation_id=${encodeURIComponent(chat1)}`,
    );
    assert.equal(threadBeforeQuote.status, 200);
    const m1Thread = threadBeforeQuote.body.messages?.find((m) => m.id === "m1");
    assert.ok(m1Thread, "thread exposes message id");
    assert.equal(m1Thread.fromMe, false);
    assert.equal(m1Thread.quotable, true);

    const missingQuoteSend = await jsonFetch("http://127.0.0.1:4701/api/chats/send", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        conversationId: chat1,
        text: "Should fail 404",
        quoted: { id: "does-not-exist", fromMe: false },
      }),
    });
    assert.equal(missingQuoteSend.status, 404, "missing quoted message returns 404");

    p1.store.saveMessage({
      key: { remoteJid: chat1, id: "m-react", fromMe: false },
      pushName: "Buyer One",
      messageTimestamp: ts + 5,
      message: { reactionMessage: { key: { remoteJid: chat1, id: "m1", fromMe: false }, text: "👍" } },
    });
    const reactQuoteSend = await jsonFetch("http://127.0.0.1:4701/api/chats/send", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        conversationId: chat1,
        text: "Should fail 400",
        quoted: { id: "m-react", fromMe: false },
      }),
    });
    assert.equal(reactQuoteSend.status, 400, "non-quotable reaction message returns 400");

    const quotedFollowUp = await jsonFetch("http://127.0.0.1:4701/api/chats/send", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        conversationId: chat1,
        text: "Yes, 2pm tomorrow works for Marina One!",
        quoted: { id: "m1", fromMe: false },
      }),
    });
    assert.equal(quotedFollowUp.status, 200, "quoted POST /api/chats/send succeeds");
    assert.equal(quotedFollowUp.body.message?.quoted?.id, "m1");
    assert.equal(quotedFollowUp.body.message?.quoted?.fromMe, false);
    assert.equal(quotedFollowUp.body.message?.quoted?.text, "Can I view Marina One 2BR tomorrow?");
    assert.equal(p1.sends[p1.sends.length - 1]?.opts?.quoted?.key?.id, "m1");

    // Trigger a fresh inbound message on chat1 and approve with quoted reply
    const tsQuote = Math.floor(Date.now() / 1000) + 10;
    p1.store.saveMessage({
      key: { remoteJid: chat1, id: "m-quote-target", fromMe: false },
      pushName: "Buyer One",
      messageTimestamp: tsQuote,
      message: { conversation: "Also is parking included?" },
    });
    const recQuote = p1.store.getMessage(chat1, "m-quote-target", 0);
    p1.store.saveChatFromMessage(recQuote);
    p1.events.emit("broadcast", { type: "message.new", message: recQuote, source: "notify" });

    const pendingQuoteCard = await waitFor("new pending card for quote approve", async () => {
      const b = await jsonFetch("http://127.0.0.1:4701/api/dashboard");
      return b.body.actionNeeded?.find((c) => c.conversationId === chat1 && c.rawMessage === "Also is parking included?");
    });

    const badDismissQuote = await jsonFetch("http://127.0.0.1:4701/api/triage-action", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        action: "dismiss",
        triageId: pendingQuoteCard.triageId,
        quoted: { id: "m-quote-target", fromMe: false },
      }),
    });
    assert.equal(badDismissQuote.status, 400, "quoted on dismiss returns 400");

    const approveQuoted = await jsonFetch("http://127.0.0.1:4701/api/triage-action", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        action: "approve",
        triageId: pendingQuoteCard.triageId,
        draftText: "Yes, one covered lot is included.",
        quoted: { id: "m-quote-target", fromMe: false },
      }),
    });
    assert.equal(approveQuoted.status, 200, "quoted approve succeeds");
    assert.equal(approveQuoted.body.sentMessage?.quoted?.id, "m-quote-target");
    assert.equal(approveQuoted.body.sentMessage?.quoted?.text, "Also is parking included?");
    assert.equal(p1.sends[p1.sends.length - 1]?.opts?.quoted?.key?.id, "m-quote-target");

    const threadAfterQuote = await jsonFetch(
      `http://127.0.0.1:4701/api/dashboard/thread?conversation_id=${encodeURIComponent(chat1)}`,
    );
    assert.equal(threadAfterQuote.status, 200);
    assert.ok(
      threadAfterQuote.body.messages?.some(
        (m) => m.content === "Yes, one covered lot is included." && m.quoted?.id === "m-quote-target",
      ),
      "thread persists quoted preview on approved outbound message",
    );

    const daemonStatus = await jsonFetch("http://127.0.0.1:4711/api/status");
    assert.equal(daemonStatus.status, 200);
    assert.equal(daemonStatus.body.capabilities?.quoteReply, true, "daemon advertises quoteReply capability");

    const newsletterJid = "120363000000000001@newsletter";
    p1.store.saveMessage({
      key: { remoteJid: newsletterJid, id: "nl-1", fromMe: false },
      pushName: "Channel",
      messageTimestamp: tsQuote + 1,
      message: { conversation: "Newsletter post" },
    });
    const newsletterQuote = await jsonFetch("http://127.0.0.1:4711/api/chats/" + encodeURIComponent(newsletterJid) + "/send", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "Reply", quoted: { id: "nl-1", fromMe: false } }),
    });
    assert.equal(newsletterQuote.status, 400, "daemon rejects quoted send to @newsletter");

    const broadcastJid = "status@broadcast";
    p1.store.saveMessage({
      key: { remoteJid: broadcastJid, id: "bc-1", fromMe: false },
      pushName: "Status",
      messageTimestamp: tsQuote + 2,
      message: { conversation: "Broadcast post" },
    });
    const broadcastQuote = await jsonFetch("http://127.0.0.1:4711/api/chats/" + encodeURIComponent(broadcastJid) + "/send", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "Reply", quoted: { id: "bc-1", fromMe: false } }),
    });
    assert.equal(broadcastQuote.status, 400, "daemon rejects quoted send to @broadcast");

    // ID-only collision send rejects with 400 instead of guessing newest row
    p1.store.saveMessage({
      key: { remoteJid: chat1, id: "dup-http-id", fromMe: false },
      pushName: "Buyer One",
      messageTimestamp: tsQuote + 3,
      message: { conversation: "Inbound dup" },
    });
    p1.store.saveMessage({
      key: { remoteJid: chat1, id: "dup-http-id", fromMe: true },
      messageTimestamp: tsQuote + 4,
      message: { conversation: "Outbound dup" },
    });
    const ambigSend = await jsonFetch("http://127.0.0.1:4701/api/chats/send", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        conversationId: chat1,
        text: "Ambiguous quote",
        quoted: { id: "dup-http-id" },
      }),
    });
    assert.equal(ambigSend.status, 400, "ID-only quoted send on collision returns 400");

    // Absent-message preview fallback: when daemon omits saved message, web never fabricates quoted preview
    p2.store.saveMessage({
      key: { remoteJid: chat1, id: "p2-m1", fromMe: false },
      pushName: "Line2 Contact",
      messageTimestamp: tsQuote + 5,
      message: { conversation: "Line2 question" },
    });
    p2.setOmitSavedMessage(true);
    const noSavedMsgSend = await jsonFetch("http://127.0.0.1:4702/api/chats/send", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        conversationId: chat1,
        text: "Reply without savedMessage",
        quoted: { id: "p2-m1", fromMe: false },
      }),
    });
    assert.equal(noSavedMsgSend.status, 200);
    assert.equal(noSavedMsgSend.body.message?.quoted, null, "web never fabricates quoted preview when daemon omits message");
    p2.setOmitSavedMessage(false);

    // Fail-closed capability check: older daemon without capabilities.quoteReply rejects quoted send before /send
    let legacyDaemonSendCalls = 0;
    const legacyDaemon = http.createServer((req, res) => {
      if (req.url === "/api/status") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: "connected", user: "6590000000@s.whatsapp.net" }));
        return;
      }
      if (req.url === "/api/chats") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end("[]");
        return;
      }
      if (req.url === "/api/events") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end();
        return;
      }
      if (req.url?.endsWith("/send")) {
        legacyDaemonSendCalls += 1;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, id: "legacy-out" }));
    });
    await new Promise((r) => legacyDaemon.listen(0, "127.0.0.1", r));
    const legacyDaemonPort = legacyDaemon.address().port;
    const legacyWebDir = path.join(TMP, "instances", "legacy-cap");
    fs.mkdirSync(legacyWebDir, { recursive: true });
    const legacyInstEnv = path.join(legacyWebDir, "instance.env");
    fs.writeFileSync(
      legacyInstEnv,
      `INSTANCE_SLUG=legacy-cap\nDATA_DIR=${legacyWebDir}\nHOST=127.0.0.1\nWA_PORT=${legacyDaemonPort}\nWEB_PORT=4703\nWA_BACKEND_URL=http://127.0.0.1:${legacyDaemonPort}\n`,
    );
    const legacyWeb = spawn(process.execPath, [STANDALONE_SERVER], {
      cwd: path.dirname(STANDALONE_SERVER),
      env: {
        PATH: process.env.PATH,
        HOSTNAME: "127.0.0.1",
        PORT: "4703",
        DATA_DIR: legacyWebDir,
        SHARED_ENV: sharedEnv,
        INSTANCE_ENV: legacyInstEnv,
        NEXT_TELEMETRY_DISABLED: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    try {
      await waitFor("legacy-cap ready", async () => {
        const r = await jsonFetch("http://127.0.0.1:4703/api/health");
        return r.status === 200;
      });
      const capFail = await jsonFetch("http://127.0.0.1:4703/api/chats/send", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          conversationId: chat1,
          text: "Should fail closed",
          quoted: { id: "m1", fromMe: false },
        }),
      });
      assert.equal(capFail.status, 400, "quoted send fails closed when daemon lacks quoteReply capability");
      assert.equal(legacyDaemonSendCalls, 0, "daemon /send must not be called when capability check fails");
    } finally {
      if (legacyWeb.exitCode === null) legacyWeb.kill("SIGTERM");
      legacyDaemon.closeAllConnections?.();
      await new Promise((r) => legacyDaemon.close(r));
      await sleep(200);
      if (legacyWeb.exitCode === null) legacyWeb.kill("SIGKILL");
    }

    console.log("PASS [Part 2.14]: end-to-end WhatsApp quote-reply across send, approve, validation, and thread");

    // 15. K1 replay safety: approve → Refresh Drafts (reopen) → approve the
    // ORIGINAL triage id again → 409 with zero double-send; the original row
    // stays approved; outbox records triage_id; the reopen card is actionable.
    const tsReplay = tsQuote + 10;
    p1.store.saveMessage({
      key: { remoteJid: chat1, id: "m-replay", fromMe: false },
      pushName: "Buyer One",
      messageTimestamp: tsReplay,
      message: { conversation: "Is the $20k quote still valid for replay?" },
    });
    const recReplay = p1.store.getMessage(chat1, "m-replay", 0);
    p1.store.saveChatFromMessage(recReplay);
    p1.events.emit("broadcast", { type: "message.new", message: recReplay, source: "notify" });

    const replayCard = await waitFor("replay pending card", async () => {
      const b = await jsonFetch("http://127.0.0.1:4701/api/dashboard");
      return b.body.actionNeeded?.find(
        (c) => c.conversationId === chat1 && c.rawMessage === "Is the $20k quote still valid for replay?",
      );
    });
    const replayTriageId = replayCard.triageId;
    const approveReplay = await jsonFetch("http://127.0.0.1:4701/api/triage-action", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "approve", triageId: replayTriageId, draftText: "Approved exactly once" }),
    });
    assert.equal(approveReplay.status, 200, "first approve succeeds");

    const refreshDrafts = await jsonFetch("http://127.0.0.1:4701/api/triage/regenerate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ conversationId: chat1, triageId: replayTriageId, stage2Only: true }),
    });
    assert.equal(refreshDrafts.status, 200, "Refresh Drafts succeeds");

    const boardAfterReopen = await jsonFetch("http://127.0.0.1:4701/api/dashboard");
    const chat1ActionCards = boardAfterReopen.body.actionNeeded.filter((c) => c.conversationId === chat1);
    assert.equal(chat1ActionCards.length, 1, "exactly one Action Needed card after reopen");
    const reopenCard = chat1ActionCards[0];
    assert.notEqual(reopenCard.triageId, replayTriageId, "reopen card is a NEW working row");
    assert.equal(reopenCard.status, "pending_approval");
    assert.notEqual(reopenCard.createdAt, replayCard.createdAt, "reopen row gets a fresh created_at");

    const sendsBeforeReplayApprove = p1.sends.length;
    const replayedApprove = await jsonFetch("http://127.0.0.1:4701/api/triage-action", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "approve", triageId: replayTriageId, draftText: "Should replay to 409" }),
    });
    assert.equal(replayedApprove.status, 409, "re-approving the original id after reopen returns 409");
    assert.equal(p1.sends.length, sendsBeforeReplayApprove, "zero double-send on replayed approve");

    const crm = new BetterSqlite3(path.join(p1.dataDir, "crm.db"));
    const origRow = crm.prepare("select status from triage_records where id = ?").get(replayTriageId);
    assert.equal(origRow?.status, "approved", "original row stays approved after regenerate reopen");
    const outboxCols = crm.prepare("pragma table_info(outbox)").all().map((c) => c.name);
    assert.ok(outboxCols.includes("triage_id"), "outbox.triage_id migration applied to legacy crm.db");
    assert.equal(
      crm.prepare("select count(*) as n from outbox where triage_id = ? and status = 'sent'").get(replayTriageId).n,
      1,
      "exactly one sent outbox row recorded for the approved triage id",
    );
    crm.close();

    const approveReopen = await jsonFetch("http://127.0.0.1:4701/api/triage-action", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "approve", triageId: reopenCard.triageId, draftText: "Approved after reopen" }),
    });
    assert.equal(approveReopen.status, 200, "approving the reopen row succeeds");
    assert.equal(p1.sends.length, sendsBeforeReplayApprove + 1, "reopen approve sends exactly once");
    console.log("PASS [Part 2.15]: replay-safe regenerate reopen (409, immutable approved row, outbox triage_id)");

    // 16. K1 Mark Handled: closed conversation → handled column, NEVER dismissed.
    const tsHandle = tsReplay + 5;
    p1.store.saveMessage({
      key: { remoteJid: chat1, id: "m-handle", fromMe: false },
      pushName: "Buyer One",
      messageTimestamp: tsHandle,
      message: { conversation: "One last question before we wrap up" },
    });
    const recHandle = p1.store.getMessage(chat1, "m-handle", 0);
    p1.store.saveChatFromMessage(recHandle);
    p1.events.emit("broadcast", { type: "message.new", message: recHandle, source: "notify" });

    const handleCard = await waitFor("handle pending card", async () => {
      const b = await jsonFetch("http://127.0.0.1:4701/api/dashboard");
      return b.body.actionNeeded?.find(
        (c) => c.conversationId === chat1 && c.rawMessage === "One last question before we wrap up",
      );
    });
    const handleRes = await jsonFetch("http://127.0.0.1:4701/api/triage-action", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "handle", conversationId: chat1, triageId: handleCard.triageId }),
    });
    assert.equal(handleRes.status, 200, "Mark Handled succeeds");
    const boardAfterHandle = await jsonFetch("http://127.0.0.1:4701/api/dashboard");
    assert.ok(
      boardAfterHandle.body.handled.some(
        (c) => c.conversationId === chat1 && c.kind === "conversation" && c.status === "closed",
      ),
      "handled column contains the closed conversation",
    );
    assert.equal(
      boardAfterHandle.body.handled.filter((c) => c.conversationId === chat1).length,
      1,
      "exactly one handled card for the conversation",
    );
    assert.ok(
      !boardAfterHandle.body.dismissed.some((c) => c.conversationId === chat1),
      "Mark Handled never leaks the conversation into dismissed",
    );
    assert.ok(
      !boardAfterHandle.body.actionNeeded.some((c) => c.conversationId === chat1),
      "no pending card remains after Mark Handled",
    );
    console.log("PASS [Part 2.16]: Mark Handled closes into handled without dismissed leakage");

    // 17. K2a/K2d: board moves are pure workflow transitions (never send),
    // sweeps never undo a manual move, 409 version fencing, and the
    // board_version-fenced reopen generation (Undo wins over stale drafts).
    // Use a fresh direct chat so synthetic future timestamps from Parts 2.14–2.16
    // on chat1 never outrank wall-clock moved_at timestamps.
    const chatMove = "6599990001@s.whatsapp.net";
    const tsMove = Math.floor(Date.now() / 1000);
    const moveText = "Board move fence test — is the 2pm viewing slot still open?";
    p1.store.saveMessage({
      key: { remoteJid: chatMove, id: "m-move", fromMe: false },
      pushName: "Move Probe",
      messageTimestamp: tsMove,
      message: { conversation: moveText },
    });
    const recMove = p1.store.getMessage(chatMove, "m-move", 0);
    p1.store.saveChatFromMessage(recMove);
    p1.events.emit("broadcast", { type: "message.new", message: recMove, source: "notify" });

    const moveCard = await waitFor("board-move pending card", async () => {
      const b = await jsonFetch("http://127.0.0.1:4701/api/dashboard");
      return b.body.actionNeeded?.find(
        (c) => c.conversationId === chatMove && c.rawMessage === moveText,
      );
    });
    assert.equal(moveCard.status, "pending_approval");
    assert.ok(
      Number.isInteger(moveCard.boardVersion) && moveCard.boardVersion >= 1,
      "initial inbound triage advances boardVersion from 0",
    );

    // Outbound sweep probe BEFORE the first move: it must be the thread's
    // newest message yet strictly older than every moved_at we are about to
    // stamp, so the board-aware sweep treats it as a replayed backfill.
    const tsOut = Math.floor(Date.now() / 1000);
    p1.store.saveMessage({
      key: { remoteJid: chatMove, id: "m-out", fromMe: true },
      messageTimestamp: tsOut,
      message: { conversation: "Outbound sweep probe (already accounted for)" },
    });
    await sleep(50);

    const sendsBeforeMoves = p1.sends.length;
    const moveUrl = "http://127.0.0.1:4701/api/board/move";
    const moveBody = (targetColumn, expectedVersion, extra = {}) => ({
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        conversationId: chatMove,
        targetColumn,
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
        ...extra,
      }),
    });

    // Stale client holding version 0 cannot bypass CAS after inbound triage.
    const staleZeroMove = await jsonFetch(moveUrl, moveBody("dismissed", 0));
    assert.equal(staleZeroMove.status, 409, "stale expectedVersion=0 returns 409 after inbound triage");
    assert.equal(staleZeroMove.body.error, "version_conflict");

    const moveRes1 = await jsonFetch(moveUrl, moveBody("dismissed"));
    assert.equal(moveRes1.status, 200, "move action -> dismissed succeeds");
    assert.equal(moveRes1.body.ok, true);
    assert.equal(moveRes1.body.previousColumn, "action", "Undo source column reported");
    assert.equal(moveRes1.body.targetColumn, "dismissed");
    assert.equal(moveRes1.body.needsDraft, false, "non-action moves never need a draft");
    const v1 = moveRes1.body.boardVersion;
    assert.ok(Number.isInteger(v1) && v1 >= 1, "boardVersion advances on the first move");

    // The dashboard sweep (syncAndSweepDirectChats) now sees an OUTBOUND
    // latest message at/before moved_at — the moved card must stay put.
    const boardAfterDismiss = await jsonFetch("http://127.0.0.1:4701/api/dashboard");
    assert.equal(boardAfterDismiss.status, 200);
    assert.ok(
      boardAfterDismiss.body.dismissed.some((c) => c.conversationId === chatMove),
      "moved card stays in Dismissed / Spam after the outbound sweep",
    );
    assert.ok(
      !boardAfterDismiss.body.waitingOnClient.some((c) => c.conversationId === chatMove),
      "the sweep must not undo the manual move into Pending on Recipient",
    );

    const moveRes2 = await jsonFetch(moveUrl, moveBody("pending"));
    assert.equal(moveRes2.status, 200, "move dismissed -> pending succeeds");
    assert.equal(moveRes2.body.previousColumn, "dismissed");
    assert.equal(moveRes2.body.boardVersion, v1 + 1, "board_version advances monotonically");
    assert.equal(moveRes2.body.needsDraft, false);

    const moveRes3 = await jsonFetch(moveUrl, moveBody("handled"));
    assert.equal(moveRes3.status, 200, "move pending -> handled succeeds");
    assert.equal(moveRes3.body.previousColumn, "pending");
    assert.equal(moveRes3.body.boardVersion, v1 + 2);
    assert.equal(moveRes3.body.needsDraft, false);

    const moveRes4 = await jsonFetch(moveUrl, moveBody("action"));
    assert.equal(moveRes4.status, 200, "move handled -> action (reopen) succeeds");
    assert.equal(moveRes4.body.previousColumn, "handled");
    assert.equal(moveRes4.body.boardVersion, v1 + 3);
    assert.equal(
      moveRes4.body.needsDraft,
      true,
      "reopening without an active draft requires board-fenced regeneration",
    );
    assert.equal(
      p1.sends.length,
      sendsBeforeMoves,
      "board moves NEVER send a WhatsApp message",
    );

    // 409 version_conflict on a stale expectedVersion (optimistic CAS).
    const currentVersion = moveRes4.body.boardVersion;
    const staleMove = await jsonFetch(moveUrl, moveBody("pending", currentVersion - 1));
    assert.equal(staleMove.status, 409, "stale expectedVersion returns 409");
    assert.equal(staleMove.body.error, "version_conflict");
    assert.equal(staleMove.body.currentVersion, currentVersion, "409 carries the fresh version");

    // K2d fence: regenerate with a STALE expectedBoardVersion drops the
    // generation (boardVersionConflict + card null) without overwriting the
    // board state.
    const staleRegen = await jsonFetch("http://127.0.0.1:4701/api/triage/regenerate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ conversationId: chatMove, expectedBoardVersion: currentVersion - 1 }),
    });
    assert.equal(staleRegen.status, 200, "stale-fenced regenerate answers 200 with a conflict payload");
    assert.equal(staleRegen.body.boardVersionConflict, true, "boardVersionConflict surfaced");
    assert.equal(staleRegen.body.card, null, "no stale card is returned");
    assert.ok(
      typeof staleRegen.body.warning === "string" && staleRegen.body.warning.includes("Board state changed"),
      "conflict warning explains the dropped generation",
    );
    const fenceDb = new BetterSqlite3(path.join(p1.dataDir, "crm.db"));
    const fenceRow = fenceDb
      .prepare("select manual_column, board_version from conversation_board_state where conversation_id = ?")
      .get(chatMove);
    fenceDb.close();
    assert.equal(fenceRow?.manual_column, "action", "board state untouched by the stale generation");
    assert.equal(fenceRow?.board_version, currentVersion, "board_version untouched by the stale generation");

    // Matching expectedBoardVersion succeeds: fresh reopen card with the
    // post-write board version.
    const okRegen = await jsonFetch("http://127.0.0.1:4701/api/triage/regenerate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ conversationId: chatMove, expectedBoardVersion: currentVersion }),
    });
    assert.equal(okRegen.status, 200, "matching-fence regenerate succeeds");
    assert.equal(okRegen.body.boardVersionConflict, undefined, "no conflict on the matching fence");
    assert.ok(okRegen.body.card, "regenerated reopen card returned");
    assert.equal(okRegen.body.card.status, "pending_approval");
    assert.equal(
      okRegen.body.card.boardVersion,
      currentVersion + 1,
      "card carries the post-write board_version",
    );
    const boardAfterRegen = await jsonFetch("http://127.0.0.1:4701/api/dashboard");
    assert.ok(
      boardAfterRegen.body.actionNeeded.some(
        (c) => c.conversationId === chatMove && c.status === "pending_approval",
      ),
      "reopened card is actionable after the fenced regenerate",
    );

    const moveCsrf = await jsonFetch(moveUrl, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://evil.example" },
      body: JSON.stringify({ conversationId: chatMove, targetColumn: "pending" }),
    });
    assert.equal(moveCsrf.status, 403, "POST /api/board/move rejects cross-origin CSRF");

    // K2d Undo-after-auto-draft-commit race: move handled -> action (vReopen),
    // commit auto-draft (vReopen + 1), then Undo with pre-draft expectedVersion
    // (vReopen) — must succeed while unrelated stale versions still 409.
    const toHandled = await jsonFetch(moveUrl, moveBody("handled"));
    assert.equal(toHandled.status, 200);
    const toReopen = await jsonFetch(moveUrl, moveBody("action"));
    assert.equal(toReopen.status, 200);
    assert.equal(toReopen.body.needsDraft, true);
    const vReopen = toReopen.body.boardVersion;
    const autoDraftCommit = await jsonFetch("http://127.0.0.1:4701/api/triage/regenerate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ conversationId: chatMove, expectedBoardVersion: vReopen }),
    });
    assert.equal(autoDraftCommit.status, 200);
    assert.equal(autoDraftCommit.body.card?.boardVersion, vReopen + 1);
    // Non-undo move with pre-draft expectedVersion must still 409 (only explicit Undo matches auto_draft_from_version).
    const nonUndoStale = await jsonFetch(moveUrl, moveBody("dismissed", vReopen));
    assert.equal(nonUndoStale.status, 409, "non-undo move with pre-draft expectedVersion returns 409");
    const delayedUndo = await jsonFetch(moveUrl, moveBody("handled", vReopen, { isUndo: true }));
    assert.equal(delayedUndo.status, 200, "Undo with pre-draft expectedVersion succeeds after auto-draft commit");
    assert.equal(delayedUndo.body.boardVersion, vReopen + 2);
    const unrelatedStale = await jsonFetch(moveUrl, moveBody("pending", vReopen, { isUndo: true }));
    assert.equal(unrelatedStale.status, 409, "unrelated stale expectedVersion still returns 409");

    // Same-second sub-second ordering: move to Handled, then receive a live
    // inbound message in the SAME integer second -> must reopen into Action Needed.
    while (Date.now() % 1000 > 350) await sleep(25);
    const sameSecHandled1 = await jsonFetch(moveUrl, moveBody("handled"));
    assert.equal(sameSecHandled1.status, 200);
    await sleep(25);
    const sameSecInTs = Math.floor(Date.now() / 1000);
    const sameSecInText = "Same-second inbound message after manual Handled";
    p1.store.saveMessage({
      key: { remoteJid: chatMove, id: "m-same-sec-in", fromMe: false },
      pushName: "Move Probe",
      messageTimestamp: sameSecInTs,
      message: { conversation: sameSecInText },
    });
    const recSameSecIn = p1.store.getMessage(chatMove, "m-same-sec-in", 0);
    p1.store.saveChatFromMessage(recSameSecIn);
    p1.events.emit("broadcast", { type: "message.new", message: recSameSecIn, source: "notify" });
    const reopenedSameSec = await waitFor("same-second inbound reopens manual Handled", async () => {
      const b = await jsonFetch("http://127.0.0.1:4701/api/dashboard");
      return b.body.actionNeeded?.find(
        (c) => c.conversationId === chatMove && c.rawMessage === sameSecInText,
      );
    });
    assert.ok(reopenedSameSec, "same-second inbound message reopens manual Handled");

    // Same-second outbound message overrides manual Handled into Pending on Recipient.
    while (Date.now() % 1000 > 350) await sleep(25);
    const sameSecHandled2 = await jsonFetch(moveUrl, moveBody("handled"));
    assert.equal(sameSecHandled2.status, 200);
    await sleep(25);
    const sameSecOutTs = Math.floor(Date.now() / 1000);
    p1.store.saveMessage({
      key: { remoteJid: chatMove, id: "m-same-sec-out", fromMe: true },
      messageTimestamp: sameSecOutTs,
      message: { conversation: "Same-second outbound reply after manual Handled" },
    });
    const recSameSecOut = p1.store.getMessage(chatMove, "m-same-sec-out", 1);
    p1.events.emit("broadcast", { type: "message.new", message: recSameSecOut, source: "notify" });
    const movedToPendingByOut = await waitFor("same-second outbound overrides manual Handled", async () => {
      const b = await jsonFetch("http://127.0.0.1:4701/api/dashboard");
      return b.body.waitingOnClient?.find((c) => c.conversationId === chatMove);
    });
    assert.ok(movedToPendingByOut, "same-second outbound message advances manual Handled to Pending");

    // Concurrent move + approve double-send guard: Undo cannot restore a draft
    // whose outbox row is already marked sent.
    const raceDb = new BetterSqlite3(path.join(p1.dataDir, "crm.db"));
    const raceTriageId = `${chatMove}|race-sent`;
    const raceNow = new Date().toISOString();
    raceDb
      .prepare(
        `insert into triage_records
           (id, message_id, conversation_id, category, urgency_score, extracted_entities_json,
            summary, recommended_action, draft_reply, draft_options_json, raw_message, status, created_at)
         values (?, ?, ?, 'question_inquiry', 3, '{}', 'Race test', 'Reply', 'Already sent text', '[]', 'Race msg', 'dismissed', ?)`,
      )
      .run(raceTriageId, `msg:${raceTriageId}`, chatMove, raceNow);
    raceDb
      .prepare(
        `insert into outbox (id, conversation_id, to_phone, message_text, status, created_at, sent_at, triage_id)
         values (?, ?, ?, 'Already sent text', 'sent', ?, ?, ?)`,
      )
      .run(`out-${raceTriageId}`, chatMove, chatMove, raceNow, raceNow, raceTriageId);
    raceDb.close();
    const undoSentDraft = await jsonFetch(moveUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ conversationId: chatMove, targetColumn: "action", restoreTriageId: raceTriageId }),
    });
    assert.equal(undoSentDraft.status, 200);
    assert.equal(undoSentDraft.body.needsDraft, true, "Undo refuses to restore an already-sent draft");
    assert.notEqual(undoSentDraft.body.card?.draftReply, "Already sent text", "sent draft text is never resurrected");
    console.log("PASS [Part 2.17]: board moves never send, sweeps respect moved_at, 409 CAS, K2d regenerate fence, Undo race & sent-draft guard");

    // 18. K3 shadow mode: stage2-shadow receipts always record; the opt-in
    // Gemini Decisions pass is header-authed, zero-retry, and never auto-hides
    // or fails inbound triage.
    const shadowSettingsBefore = await jsonFetch("http://127.0.0.1:4701/api/settings");
    assert.equal(shadowSettingsBefore.status, 200);
    assert.equal(
      shadowSettingsBefore.body.settings?.shadow_decision_enabled,
      false,
      "shadow_decision_enabled defaults to false",
    );

    const chatShadow = "6599990002@s.whatsapp.net";
    let lastShadowTs = Math.floor(Date.now() / 1000);
    const nextShadowTs = () => {
      lastShadowTs = Math.max(Math.floor(Date.now() / 1000), lastShadowTs + 1);
      return lastShadowTs;
    };
    const sendInbound = (id, text, ts) => {
      p1.store.saveMessage({
        key: { remoteJid: chatShadow, id, fromMe: false },
        pushName: "Shadow Probe",
        messageTimestamp: ts,
        message: { conversation: text },
      });
      const rec = p1.store.getMessage(chatShadow, id, 0);
      p1.store.saveChatFromMessage(rec);
      p1.events.emit("broadcast", { type: "message.new", message: rec, source: "notify" });
    };
    const shadowRow = (messageId, model) => {
      const db = new BetterSqlite3(path.join(p1.dataDir, "crm.db"));
      try {
        return db
          .prepare(
            "select * from triage_shadow_decisions where conversation_id = ? and message_id = ? and model = ?",
          )
          .get(chatShadow, messageId, model);
      } finally {
        db.close();
      }
    };

    // Shadow OFF: inbound triage still mirrors Stage 2 into the receipts, and
    // the Decisions API is NEVER called.
    const shadow1Text = "Shadow baseline message — nothing opt-in yet";
    sendInbound("m-shadow1", shadow1Text, nextShadowTs());
    const shadow1Card = await waitFor("shadow-off pending card", async () => {
      const b = await jsonFetch("http://127.0.0.1:4701/api/dashboard");
      return b.body.actionNeeded?.find(
        (c) => c.conversationId === chatShadow && c.rawMessage === shadow1Text,
      );
    });
    assert.ok(shadow1Card, "inbound triage succeeds with shadow mode off");
    assert.ok(shadowRow("m-shadow1", "stage2-shadow"), "stage2-shadow receipt recorded");
    assert.equal(decisionState.calls, 0, "ZERO /v1beta/decisions calls while opt-in is off");

    // Shadow ON: the next inbound message fires exactly one Decisions call.
    const shadowEnable = await jsonFetch("http://127.0.0.1:4701/api/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ shadow_decision_enabled: true }),
    });
    assert.equal(shadowEnable.status, 200);
    assert.equal(shadowEnable.body.settings?.shadow_decision_enabled, true);

    const shadow2Text = "Will the price include the insurance fee for shadow mode?";
    sendInbound("m-shadow2", shadow2Text, nextShadowTs());
    const shadow2Card = await waitFor("shadow-on pending card", async () => {
      const b = await jsonFetch("http://127.0.0.1:4701/api/dashboard");
      return b.body.actionNeeded?.find(
        (c) => c.conversationId === chatShadow && c.rawMessage === shadow2Text,
      );
    });
    assert.ok(shadow2Card, "inbound triage succeeds with shadow mode on");
    const geminiReceipt = await waitFor("gemini-decision-1 receipt", () => shadowRow("m-shadow2", "gemini-decision-1"));
    assert.equal(decisionState.calls, 1, "exactly one Decisions call for the opted-in message");
    assert.equal(decisionState.apiKey, "AIzaSySECRET-KEY-99999999", "key travels in the header");
    assert.ok(!decisionState.url.includes("key="), "no ?key= query param ever reaches the wire");
    assert.equal(geminiReceipt.is_spam_prob, 0.93, "calibrated noul P(spam) recorded");
    assert.equal(geminiReceipt.disagrees_with_stage2, 1, "Gemini disagreement flagged vs Stage 2");
    // Fresh dashboard read AFTER the receipt: the badge summary reflects the
    // gemini-decision-1 row, and the card is STILL actionable (never auto-hidden).
    const boardAfterShadow = await jsonFetch("http://127.0.0.1:4701/api/dashboard");
    const shadow2CardBadged = boardAfterShadow.body.actionNeeded?.find(
      (c) => c.conversationId === chatShadow && c.rawMessage === shadow2Text,
    );
    assert.ok(shadow2CardBadged, "card still lands in Action Needed (never auto-hidden)");
    assert.ok(shadow2CardBadged.shadowDecision, "card carries the shadow badge summary");
    assert.equal(shadow2CardBadged.shadowDecision.model, "gemini-decision-1");
    assert.equal(shadow2CardBadged.shadowDecision.isSpamProb, 0.93);
    assert.equal(shadow2CardBadged.shadowDecision.disagreesWithStage2, true);

    // Safety block: terminal 400, zero retries, triage still succeeds.
    const safetyText = "TRIGGER_SAFETY_BLOCK please classify me";
    sendInbound("m-shadow3", safetyText, nextShadowTs());
    const safetyCard = await waitFor("safety-block pending card", async () => {
      const b = await jsonFetch("http://127.0.0.1:4701/api/dashboard");
      return b.body.actionNeeded?.find(
        (c) => c.conversationId === chatShadow && c.rawMessage === safetyText,
      );
    });
    assert.ok(safetyCard, "inbound triage still succeeds through a safety block");
    const safetyReceipt = await waitFor("safety error receipt", () => shadowRow("m-shadow3", "gemini-decision-1"));
    assert.equal(safetyReceipt.error_code, "safety");
    const boardAfterSafety = await jsonFetch("http://127.0.0.1:4701/api/dashboard");
    const safetyCardAfter = boardAfterSafety.body.actionNeeded?.find(
      (c) => c.conversationId === chatShadow && c.rawMessage === safetyText,
    );
    assert.equal(
      safetyCardAfter?.shadowDecision?.model,
      "stage2-shadow",
      "failed gemini-decision-1 receipt falls back to usable stage2-shadow mirror",
    );
    assert.equal(decisionState.calls, 2, "safety block is terminal — no retry");
    await sleep(400);
    assert.equal(decisionState.calls, 2, "still zero retries after the safety block settles");

    // 429 rate limit: fail fast, zero retries, triage still succeeds.
    const rateText = "TRIGGER_429 please classify me too";
    sendInbound("m-shadow4", rateText, nextShadowTs());
    const rateCard = await waitFor("rate-limit pending card", async () => {
      const b = await jsonFetch("http://127.0.0.1:4701/api/dashboard");
      return b.body.actionNeeded?.find(
        (c) => c.conversationId === chatShadow && c.rawMessage === rateText,
      );
    });
    assert.ok(rateCard, "inbound triage still succeeds through a 429");
    const rateReceipt = await waitFor("429 error receipt", () => shadowRow("m-shadow4", "gemini-decision-1"));
    assert.equal(rateReceipt.error_code, "http_429");
    assert.equal(decisionState.calls, 3, "429 is terminal — no retry");
    await sleep(400);
    assert.equal(decisionState.calls, 3, "still zero retries after the 429 settles");

    // JSON error without error.message echoing a secret must still be redacted.
    const secretEchoText = "TRIGGER_SECRET_ECHO please redact me";
    sendInbound("m-shadow5", secretEchoText, nextShadowTs());
    await waitFor("secret-echo pending card", async () => {
      const b = await jsonFetch("http://127.0.0.1:4701/api/dashboard");
      return b.body.actionNeeded?.find(
        (c) => c.conversationId === chatShadow && c.rawMessage === secretEchoText,
      );
    });
    const secretReceipt = await waitFor("secret-echo error receipt", () => shadowRow("m-shadow5", "gemini-decision-1"));
    assert.equal(secretReceipt.error_code, "http_400");
    assert.ok(
      !String(secretReceipt.raw_json).includes("AIzaSySECRET-KEY-99999999"),
      "shadow error receipt never persists an unredacted credential",
    );

    // HTTP 200 returning JSON `null` records malformed_response without throwing.
    const null200Text = "TRIGGER_NULL_200 please handle non-object JSON";
    sendInbound("m-shadow6", null200Text, nextShadowTs());
    await waitFor("null-200 pending card", async () => {
      const b = await jsonFetch("http://127.0.0.1:4701/api/dashboard");
      return b.body.actionNeeded?.find(
        (c) => c.conversationId === chatShadow && c.rawMessage === null200Text,
      );
    });
    const null200Receipt = await waitFor("null-200 error receipt", () => shadowRow("m-shadow6", "gemini-decision-1"));
    assert.equal(null200Receipt.error_code, "malformed_response", "HTTP 200 JSON null records malformed_response");

    // Delayed older shadow verdict cannot displace the newer message's receipt,
    // including when two messages share the exact same created_at timestamp.
    const delayDb = new BetterSqlite3(path.join(p1.dataDir, "crm.db"));
    const sameSecIso = new Date(Date.now() + 30_000).toISOString();
    delayDb
      .prepare(
        `insert into triage_records
           (id, message_id, conversation_id, category, urgency_score, extracted_entities_json,
            summary, recommended_action, draft_reply, draft_options_json, raw_message, status, created_at)
         values (?, 'm-tie-1', ?, 'question_inquiry', 3, '{}', 'Tie 1', 'Reply', 'Draft 1', '[]', 'Tie 1', 'superseded', ?)`,
      )
      .run(`${chatShadow}|m-tie-1`, chatShadow, sameSecIso);
    delayDb
      .prepare(
        `insert into triage_records
           (id, message_id, conversation_id, category, urgency_score, extracted_entities_json,
            summary, recommended_action, draft_reply, draft_options_json, raw_message, status, created_at)
         values (?, 'm-tie-2', ?, 'question_inquiry', 3, '{}', 'Tie 2', 'Reply', 'Draft 2', '[]', 'Tie 2', 'pending_approval', ?)`,
      )
      .run(`${chatShadow}|m-tie-2`, chatShadow, sameSecIso);
    delayDb
      .prepare(
        `insert into triage_shadow_decisions
           (id, message_id, conversation_id, criteria_version, model, source,
            is_spam_prob, needs_attention_prob, disposition, disposition_confidence,
            stage2_category, stage2_urgency, disagrees_with_stage2, error_code, raw_json, created_at)
         values ('tie-2-stage2', 'm-tie-2', ?, 'v1', 'stage2-shadow', 'stage2',
                 0, 1, 'action_needed', null, 'question_inquiry', 3, 0, null, '{}', ?)`,
      )
      .run(chatShadow, sameSecIso);
    delayDb
      .prepare(
        `insert into triage_shadow_decisions
           (id, message_id, conversation_id, criteria_version, model, source,
            is_spam_prob, needs_attention_prob, disposition, disposition_confidence,
            stage2_category, stage2_urgency, disagrees_with_stage2, error_code, raw_json, created_at)
         values ('delayed-tie-1', 'm-tie-1', ?, 'v1', 'gemini-decision-1', 'gemini',
                 0.99, 0.01, 'spam_noise', 0.99, 'question_inquiry', 3, 1, null, '{}', ?)`,
      )
      .run(chatShadow, new Date(Date.now() + 60_000).toISOString());
    delayDb.close();
    const boardAfterDelayedShadow = await jsonFetch("http://127.0.0.1:4701/api/dashboard");
    const latestShadowCard = boardAfterDelayedShadow.body.actionNeeded?.find(
      (c) => c.conversationId === chatShadow,
    );
    assert.notEqual(
      latestShadowCard?.shadowDecision?.isSpamProb,
      0.99,
      "delayed older shadow verdict never displaces the latest inbound message even on same-second ties",
    );
    console.log("PASS [Part 2.18]: shadow decisions opt-in gate, header auth, idempotent receipts, zero-retry & redaction resilience");

    // 19. K4a: opt-in inline ghost-text autocomplete — disabled by default,
    // soft-gated, latency-first Gemini Flash-Lite adapter contract.
    const acSettingsBefore = await jsonFetch("http://127.0.0.1:4701/api/settings");
    assert.equal(acSettingsBefore.status, 200);
    assert.equal(
      acSettingsBefore.body.settings?.autocomplete_enabled,
      false,
      "autocomplete_enabled defaults to false",
    );
    const acThreadBefore = await jsonFetch(
      `http://127.0.0.1:4701/api/dashboard/thread?conversation_id=${encodeURIComponent(chat1)}`,
    );
    assert.equal(acThreadBefore.status, 200);
    assert.equal(acThreadBefore.body.autocompleteEnabled, false, "thread exposes the opt-in gate");

    const acDisabled = await jsonFetch("http://127.0.0.1:4701/api/triage/autocomplete", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ conversationId: chat1, field: "draft", prefix: "Great, see you then" }),
    });
    assert.equal(acDisabled.status, 200, "disabled autocomplete answers softly");
    assert.deepEqual(
      acDisabled.body,
      { ok: true, enabled: false, suggestion: "" },
      "disabled gate returns the exact soft payload",
    );
    assert.equal(flashLiteSeen.calls, 0, "ZERO Gemini calls while autocomplete is disabled");

    const acEnable = await jsonFetch("http://127.0.0.1:4701/api/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ autocomplete_enabled: true }),
    });
    assert.equal(acEnable.status, 200);
    assert.equal(acEnable.body.settings?.autocomplete_enabled, true);
    const acThreadAfter = await jsonFetch(
      `http://127.0.0.1:4701/api/dashboard/thread?conversation_id=${encodeURIComponent(chat1)}`,
    );
    assert.equal(acThreadAfter.body.autocompleteEnabled, true, "thread exposes the enabled gate");

    const acEnabled = await jsonFetch("http://127.0.0.1:4701/api/triage/autocomplete", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ conversationId: chat1, field: "draft", prefix: "Great, see you then" }),
    });
    assert.equal(acEnabled.status, 200, "enabled autocomplete succeeds");
    assert.equal(acEnabled.body.ok, true);
    assert.equal(acEnabled.body.enabled, true);
    assert.equal(acEnabled.body.provider, "gemini");
    assert.equal(acEnabled.body.model, "gemini-3.5-flash-lite");
    assert.equal(
      acEnabled.body.suggestion,
      " and I can confirm the slot tomorrow.",
      "ghost text joins the prefix with exactly one leading space",
    );
    assert.equal(flashLiteSeen.calls, 1, "exactly one Flash-Lite call when enabled");
    assert.equal(flashLiteSeen.apiKey, "AIzaSySECRET-KEY-99999999", "autocomplete key travels in the header");
    assert.equal(flashLiteSeen.keyQuery, false, "no ?key= query param for autocomplete");
    assert.equal(flashLiteSeen.maxOutputTokens, 48, "autocomplete forwards maxOutputTokens=48");
    assert.equal(flashLiteSeen.thinkingLevel, "MINIMAL", "Flash-Lite uses uppercase MINIMAL thinking");

    // K4d: the All Chats manual composer uses the same stateless endpoint with field="composer".
    const acComposer = await jsonFetch("http://127.0.0.1:4701/api/triage/autocomplete", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        conversationId: chat1,
        field: "composer",
        prefix: "Thanks, I'll check and",
        quotedText: "Can I view it tomorrow?",
      }),
    });
    assert.equal(acComposer.status, 200, "composer-field autocomplete succeeds");
    assert.equal(acComposer.body.ok, true);
    assert.equal(acComposer.body.enabled, true);
    assert.ok(
      typeof acComposer.body.suggestion === "string" && acComposer.body.suggestion.length > 0,
      "composer-field autocomplete returns a suggestion",
    );
    assert.equal(flashLiteSeen.calls, 2, "composer field reaches the same single-request adapter");
    const acBadField = await jsonFetch("http://127.0.0.1:4701/api/triage/autocomplete", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ conversationId: chat1, field: "unknown", prefix: "Hi" }),
    });
    assert.equal(acBadField.status, 400, "unknown autocomplete field rejected with 400");

    const acCsrf = await jsonFetch("http://127.0.0.1:4701/api/triage/autocomplete", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://evil.example" },
      body: JSON.stringify({ conversationId: chat1, field: "draft", prefix: "Hi" }),
    });
    assert.equal(acCsrf.status, 403, "POST /api/triage/autocomplete rejects cross-origin CSRF");
    const acInvalid = await jsonFetch("http://127.0.0.1:4701/api/triage/autocomplete", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ conversationId: chat1, field: "draft" }),
    });
    assert.equal(acInvalid.status, 400, "missing prefix rejected with 400");

    // Zero retries on HTTP 400 mentioning thinkingConfig (single 4s deadline).
    const callsBefore400 = flashLiteSeen.calls;
    const acThinking400 = await jsonFetch("http://127.0.0.1:4701/api/triage/autocomplete", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ conversationId: chat1, field: "draft", prefix: "TRIGGER_THINKING_400 test" }),
    });
    assert.equal(acThinking400.status, 200);
    assert.equal(acThinking400.body.ok, false);
    assert.equal(acThinking400.body.suggestion, "");
    assert.equal(flashLiteSeen.calls, callsBefore400 + 1, "autocomplete makes strictly ONE attempt (zero retries)");
    console.log("PASS [Part 2.19]: opt-in ghost-text autocomplete gate, Flash-Lite contract, zero retries, CSRF + validation");

    // 20. Active drafts and moved cards are never crowded out by 300+ newer
    // unprocessed conversations.
    const crowdDb = new BetterSqlite3(path.join(p1.dataDir, "crm.db"));
    const futureBase = Date.now() + 120_000;
    const insertContact = crowdDb.prepare(
      `insert or ignore into contacts (id, phone, display_name, sender_role, first_ref_tag, persona_json, created_at)
       values (?, null, ?, 'unknown', null, '{}', ?)`,
    );
    const insertConv = crowdDb.prepare(
      `insert or ignore into conversations (id, contact_id, status, last_message_at, created_at)
       values (?, ?, 'unprocessed', ?, ?)`,
    );
    crowdDb.transaction(() => {
      for (let i = 0; i < 305; i++) {
        const jid = `658888${String(i).padStart(4, "0")}@s.whatsapp.net`;
        const tsIso = new Date(futureBase + i * 1000).toISOString();
        insertContact.run(jid, jid, tsIso);
        insertConv.run(jid, jid, tsIso, tsIso);
      }
    })();
    crowdDb.close();
    const boardAfterCrowd = await jsonFetch("http://127.0.0.1:4701/api/dashboard");
    assert.equal(boardAfterCrowd.status, 200);
    assert.ok(
      boardAfterCrowd.body.actionNeeded?.some((c) => c.conversationId === chatShadow),
      "active Action Needed card survives 305 newer unprocessed conversations",
    );
    console.log("PASS [Part 2.20]: 305 newer unprocessed chats never crowd out active drafts");

    // 21. Mock-mode board state machine, K2d Undo race, approved-row restore
    // guard, outbound reconcile, and autocomplete parity (TRIAGE_MOCK=true).
    const mockDataDir = path.join(TMP, "instances", "mock-probe");
    fs.mkdirSync(mockDataDir, { recursive: true });
    const mockWeb = spawn(process.execPath, [STANDALONE_SERVER], {
      cwd: path.dirname(STANDALONE_SERVER),
      env: {
        PATH: process.env.PATH,
        HOSTNAME: "127.0.0.1",
        PORT: "4704",
        DATA_DIR: mockDataDir,
        TRIAGE_MOCK: "true",
        NEXT_TELEMETRY_DISABLED: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    try {
      await waitFor("mock-probe ready", async () => {
        const r = await jsonFetch("http://127.0.0.1:4704/api/health");
        return r.status === 200 && r.body.mode?.mock === true;
      });
      const mockBoard0 = await jsonFetch("http://127.0.0.1:4704/api/dashboard");
      assert.equal(mockBoard0.status, 200);
      assert.notEqual(mockBoard0.body.boardMovesSupported, false);
      assert.ok(
        mockBoard0.body.actionNeeded?.some((c) => c.conversationId === "conv-spam" && c.shadowDecision?.model === "gemini-decision-1"),
        "mock board surfaces shadow decision on conv-spam",
      );

      // Reopen conv-sarah (handled -> action), auto-draft with expectedBoardVersion,
      // verify non-undo stale 409 vs isUndo=true 200.
      const mockReopen = await jsonFetch("http://127.0.0.1:4704/api/board/move", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ conversationId: "conv-sarah", targetColumn: "action", expectedVersion: 0 }),
      });
      assert.equal(mockReopen.status, 200);
      assert.equal(mockReopen.body.needsDraft, true);
      assert.equal(mockReopen.body.boardVersion, 1);

      const mockDraft = await jsonFetch("http://127.0.0.1:4704/api/triage/regenerate", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ conversationId: "conv-sarah", mode: "stage2", expectedBoardVersion: 1 }),
      });
      assert.equal(mockDraft.status, 200);
      assert.equal(mockDraft.body.card?.boardVersion, 2);

      const mockNonUndoStale = await jsonFetch("http://127.0.0.1:4704/api/board/move", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ conversationId: "conv-sarah", targetColumn: "dismissed", expectedVersion: 1 }),
      });
      assert.equal(mockNonUndoStale.status, 409, "mock non-undo move with pre-draft version returns 409");

      const mockUndo = await jsonFetch("http://127.0.0.1:4704/api/board/move", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ conversationId: "conv-sarah", targetColumn: "handled", expectedVersion: 1, isUndo: true }),
      });
      assert.equal(mockUndo.status, 200, "mock Undo with pre-draft version succeeds");
      assert.equal(mockUndo.body.boardVersion, 3);

      // Approve t-candy, then verify restoreTriageId refuses to resurrect approved row.
      const mockApprove = await jsonFetch("http://127.0.0.1:4704/api/triage-action", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "approve", triageId: "t-candy", draftText: "Mock approved once" }),
      });
      assert.equal(mockApprove.status, 200);
      const mockRestoreApproved = await jsonFetch("http://127.0.0.1:4704/api/board/move", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ conversationId: "conv-candy", targetColumn: "action", restoreTriageId: "t-candy" }),
      });
      assert.equal(mockRestoreApproved.status, 200);
      assert.equal(mockRestoreApproved.body.needsDraft, true, "mock move refuses to resurrect approved triage row");

      // Mock autocomplete opt-in gate + deterministic suggestion.
      const mockAcOff = await jsonFetch("http://127.0.0.1:4704/api/triage/autocomplete", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ conversationId: "conv-candy", field: "draft", prefix: "Thanks for checking" }),
      });
      assert.deepEqual(mockAcOff.body, { ok: true, enabled: false, suggestion: "" });
      await jsonFetch("http://127.0.0.1:4704/api/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ autocomplete_enabled: true }),
      });
      const mockAcOn = await jsonFetch("http://127.0.0.1:4704/api/triage/autocomplete", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ conversationId: "conv-candy", field: "draft", prefix: "Thanks for checking" }),
      });
      assert.equal(mockAcOn.status, 200);
      assert.equal(mockAcOn.body.ok, true);
      assert.equal(mockAcOn.body.enabled, true);
      assert.equal(mockAcOn.body.provider, "mock");
      assert.ok(typeof mockAcOn.body.suggestion === "string" && mockAcOn.body.suggestion.length > 0);
      const mockAcComposer = await jsonFetch("http://127.0.0.1:4704/api/triage/autocomplete", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ conversationId: "conv-candy", field: "composer", prefix: "Just following up on" }),
      });
      assert.equal(mockAcComposer.status, 200);
      assert.equal(mockAcComposer.body.ok, true);
      assert.equal(mockAcComposer.body.enabled, true);
      assert.ok(typeof mockAcComposer.body.suggestion === "string" && mockAcComposer.body.suggestion.length > 0);
      console.log("PASS [Part 2.21]: mock-mode board moves, 409 CAS, K2d Undo race, approved-row guard, and autocomplete parity");
    } finally {
      if (mockWeb.exitCode === null) mockWeb.kill("SIGTERM");
      await sleep(200);
      if (mockWeb.exitCode === null) mockWeb.kill("SIGKILL");
    }
  } finally {
    for (const p of [p1, p2]) {
      if (p.web.exitCode === null) p.web.kill("SIGTERM");
      p.daemon.closeAllConnections?.();
      await new Promise((r) => p.daemon.close(r));
      p.store.db.close();
    }
    await sleep(300);
    for (const p of [p1, p2]) {
      if (p.web.exitCode === null) p.web.kill("SIGKILL");
    }
    gemini.closeAllConnections?.();
    await new Promise((r) => gemini.close(r));
  }
}

try {
  await runPart1();
  await runPart2();
  console.log("\nALL INVARIANT CHECKS PASSED");
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}
