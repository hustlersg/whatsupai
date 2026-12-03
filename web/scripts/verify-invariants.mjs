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
  const sharedEnv = path.join(TMP, "shared.env");
  fs.writeFileSync(
    sharedEnv,
    "GEMINI_API_KEY=AIzaSySECRET-KEY-99999999\nDRAFT_PROVIDER=gemini\nDRAFT_MODEL=gemini-2.5-flash\nMEMORY_PROVIDER=mock\n",
  );

  // Mock Gemini:
  // - GET /v1beta/models (paginated) verifies nextPageToken + non-chat filtering
  // - generateContent returns 400 echoing ?key=... to verify C2.1 secret redaction
  const seenMaxOutputTokens = {};
  const seenPrompts = {};
  const seenCallCounts = {};
  const gemini = http.createServer(async (req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    let reqBody = "";
    if (req.method === "POST") {
      for await (const chunk of req) reqBody += chunk;
      try {
        const parsed = JSON.parse(reqBody || "{}");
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
