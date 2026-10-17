# whatsupai

WhatsApp AI backend — connects to WhatsApp as a **linked device** (Baileys),
persists every message to a local SQLite store, and serves a live web UI plus a
REST/SSE API. Built to be the messaging foundation that AI features plug into.

## Current status

- [x] WhatsApp linked-device client (Baileys v7, QR or pairing-code linking)
- [x] SQLite message store (chats, messages, delivery status, dedupe)
- [x] Web UI: chat list, live incoming messages, sending, read receipts
- [x] REST + SSE API for other services to consume
- [ ] AI / agent layer on top of the message store
- [ ] Media handling (images, voice, documents)
- [ ] Multi-account support

## Repo layout

```
backend/whatsapp/     WhatsApp service (Node 20+, ESM)
├── index.js          Baileys socket: linking, sync, live events, wiring
├── store.js          SQLite store (better-sqlite3) + text extraction
├── server.js         HTTP server: REST, SSE stream, static UI
├── public/           Single-file web UI (vanilla JS, no build step)
├── auth/             Linked-device session (gitignored — never commit)
└── whatsapp.db       Message store (gitignored — never commit)
.env                  Local secrets (gitignored)
.env.example          Template documenting every variable (keep in sync)
```

## Quick start

Requires Node >= 20.

```bash
cp .env.example .env        # fill in what you need
cd backend/whatsapp
npm install
npm start                   # serves UI + API on http://localhost:3001
```

Link a device by scanning the QR shown in the web UI
(WhatsApp → Settings → Linked devices → Link a device). The QR refreshes
automatically as it expires. Prefer a pairing code? Set `WA_PHONE_NUMBER`
in `.env` and enter the printed 8-character code via
*Link with phone number instead*.

## How the message flow works

1. **Sync:** when a device links, the phone pushes recent history
   (`messaging-history.set`) — bulk-inserted into SQLite.
2. **Live:** every `messages.upsert` (live, offline catch-up, history backfill)
   is upserted by `(chat, id, from_me)` so replays dedupe; `messages.update`
   tracks sent → delivered → read.
3. **Outgoing:** sends via the API are stored at send time (Baileys does not
   reliably echo your own messages back).
4. **UI:** the page loads from the store and subscribes to SSE (`/api/events`);
   new messages and status ticks appear without refresh.
5. **Retries:** Baileys's `getMessage` hook is backed by the store so the phone
   can request resends (e.g. media captions) reliably.

## Environment variables

| Variable | Purpose |
| --- | --- |
| `GH_TOKEN` | GitHub token for repo tooling (hustlersg) |
| `WA_PHONE_NUMBER` | Optional — pairing code instead of QR scan |
| `PORT` | UI + API port (default `3001`) |
| `LOG_LEVEL` | Baileys logger level (default `silent`) |

## API

| Endpoint | Description |
| --- | --- |
| `GET /api/status` | Connection state + store counts |
| `GET /api/chats` | Chat list, most recent first |
| `GET /api/chats/:jid/messages?limit=&after=` | Messages for a chat |
| `POST /api/chats/:jid/send` | Send `{ "text": "..." }` |
| `GET /api/events` | SSE: `connection`, `sync`, `chat.updated`, `message.new`, `message.status` |

## For contributing agents

- **Git identity:** this repo is configured project-locally to commit and push
  as `hustlersg` (see `.git/config`; the credential store is scoped to this
  repo). Do not override with global credentials.
- **Workflow:** branch per feature (`zm/<feature>` convention), push the branch,
  open a PR into `main`. Do not push directly to `main`.
- **Secrets:** never commit `.env`, `auth/`, `whatsapp.db`, tokens, or key
  files — `.gitignore` guards them; keep `.env.example` updated when adding
  variables.
- **Before pushing:** `node --check` every touched JS file, restart the service
  and hit `GET /api/status` as a smoke test.
- **Style:** ESM JavaScript, no framework, minimal dependencies, single-file
  vanilla UI. Match the existing shape before introducing structure.

## Security notes

Baileys is an unofficial, reverse-engineered WhatsApp Web protocol. Automating
a personal account violates WhatsApp's ToS and carries a real ban risk — use a
dedicated number for this project.
