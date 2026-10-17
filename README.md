# whatsupai

A WhatsApp AI system with two halves:

1. **The ingestion backend** (`backend/whatsapp/`) — connects to WhatsApp as a **linked device** (Baileys), persists every message to a local SQLite store, and serves a live web UI plus a REST/SSE API. The messaging foundation that AI features plug into.
2. **The triage CRM** (`web/` + `supabase/`) — a lightweight, software-first "Tap-to-Chat" customer triage system for high-touch individual sellers (real estate agents). Digital business cards (NFC/QR → `wa.me` deep link with a contextual referral token) feed an AI triage pipeline that classifies, scores, summarises and drafts replies — and a **human agent always reviews and clicks "Approve & Send"** from the web dashboard. The AI never auto-replies.

**Hard constraints (by design):** strictly human-in-the-loop · $0/month infrastructure (Vercel Hobby, Supabase Free, GitHub Actions, an existing 24/7 home Ubuntu server) · no Meta WhatsApp Cloud API · no paid bridges · no Docker.

## Repo layout

```
backend/whatsapp/     WhatsApp service (Node 20+, ESM)
├── index.js          Baileys socket: linking, sync, live events, wiring
├── store.js          SQLite store (better-sqlite3) + text extraction
├── server.js         HTTP server: REST, SSE stream, static UI
├── public/           Single-file web UI (vanilla JS, no build step)
├── auth/             Linked-device session (gitignored — never commit)
└── whatsapp.db       Message store (gitignored — never commit)
web/                  Next.js 15 triage app (digital card + dashboard)
supabase/migrations/  Six-table Postgres schema + pg_net triage webhook
PLAN.md               Durable plan for the triage CRM (architecture, scope)
docs/                 Design documents and visual prototypes
.env                  Local secrets (gitignored)
.env.example          Template documenting every variable (keep in sync)
```

## Architecture & decoupling rule

The two halves stay decoupled on purpose: the daemon must stay free of UI/business logic/LLM keys, and the web app never imports from the daemon. They talk **only through the Supabase tables** — messages in (`messages`), commands out (`outbox`).

---

## Part 1 — Triage CRM (web + database)

| Piece | Where | What it does |
|---|---|---|
| **Module 1 — Database schema + webhook** | `supabase/migrations/`, `supabase/README.md` | Six-table Postgres schema (`profiles`, `contacts`, `conversations`, `messages`, `triage_records`, `outbox`) with enums, idempotency uniques (`wa_message_id`, `triage_records.message_id`), hot-path indexes, RLS policies, and an AFTER-INSERT (inbound-only) trigger that `pg_net`-POSTs to `/api/triage` with an `x-webhook-secret` header. Config via database GUCs — no hardcoded URLs/secrets. |
| **Module 3 — Triage API** | `web/app/api/triage/`, `web/lib/triage.ts` | Next.js 15 route: timing-safe secret check → 401; valid → 200 **immediately**, real work deferred to `after()`. Calls Claude (official `@anthropic-ai/sdk`, Zod-validated structured output) to classify intent (6 categories), urgency 1–5, entities, summary, recommended action and a warm non-binding draft reply; writes `triage_records`, sets conversation to `action_needed`. Idempotent per message. **Mock mode** with no API key → zero-spend demo. |
| **Module 4 — Frontend** | `web/app/c/[slug]/`, `web/app/dashboard/`, `web/components/` | Mobile-first digital business card at `/c/[slug]` (listing chips, `wa.me` deep links with `Ref:` token) and the agent dashboard: 4-column Kanban (Action Needed → Waiting on Client → Scheduled/Handled → Spam/Dismissed), slide-over review drawer (chat history, triage breakdown, editable draft, **Approve & Send** / **Dismiss**), and a read-only Contact Directory. |
| **Dashboard data path** | `web/app/api/dashboard/`, `web/app/api/triage-action/`, `web/app/api/realtime/` | Service-role server APIs + SSE relay of Supabase Realtime events — the browser never holds privileged keys. Approve = `outbox` insert **first**, then status transitions (never marks approved if the outbox write fails). |
| **Demo mode** | `web/lib/mock.ts` + `TRIAGE_MOCK=true` | In-memory fixtures for all four Kanban columns, threads, approve/dismiss transitions and live SSE events — the full UI flow runs with **zero external services**. Unconfigured-but-not-mock still returns structured 503s. |
| **Spec + visual prototype** | `PLAN.md`, `docs/dashboard-preview.html` | The durable plan (architecture, schema, testing seams, scope) and the approved interactive UI prototype. |

### Run the triage app locally

```bash
cd web && npm install
TRIAGE_MOCK=true npm run dev        # full demo, zero credentials needed
```

**Local backend mode (no Supabase):** with the WhatsApp daemon running
(`cd backend/whatsapp && npm start`), point the dashboard at it:

```bash
echo 'WA_BACKEND_URL=http://localhost:3001' > web/.env.local
npm run dev
```

The board then triages each direct chat's latest unanswered inbound message
(heuristics without `ANTHROPIC_API_KEY`, Claude with it) and **Approve & Send**
delivers the reply through the daemon. Triage/conversation state lives in the
Next.js process memory — it regenerates from the store on restart.

Copy `web/.env.example` → `web/.env.local` for the real Supabase/Claude wiring. Applying the schema to a real project: see `supabase/README.md`.

### Not built yet

- **Targeted Broadcast / batch messaging** — deferred; anti-ban throttling (human-paced 1 msg / 8–15s with jitter) must run inside the persistent daemon process, not serverless.
- Dashboard login/auth hardening, GitHub Actions workflows — out of scope for the MVP slice (see `PLAN.md` § Out of Scope).

---

## Part 2 — WhatsApp linked-device backend

### Current status

- [x] WhatsApp linked-device client (Baileys v7, QR or pairing-code linking)
- [x] SQLite message store (chats, messages, delivery status, dedupe)
- [x] Web UI: chat list, live incoming messages, sending, read receipts
- [x] REST + SSE API for other services to consume
- [ ] Wiring the store's outbound edge into the triage CRM's `outbox`
- [ ] Media handling (images, voice, documents)
- [ ] Multi-account support

### Quick start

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

### How the message flow works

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

### Environment variables

| Variable | Purpose |
| --- | --- |
| `GH_TOKEN` | GitHub token for repo tooling (hustlersg) |
| `WA_PHONE_NUMBER` | Optional — pairing code instead of QR scan |
| `PORT` | UI + API port (default `3001`) |
| `LOG_LEVEL` | Baileys logger level (default `silent`) |

### API

| Endpoint | Description |
| --- | --- |
| `GET /api/status` | Connection state + store counts |
| `GET /api/chats` | Chat list, most recent first |
| `GET /api/chats/:jid/messages?limit=&after=` | Messages for a chat |
| `POST /api/chats/:jid/send` | Send `{ "text": "..." }` |
| `GET /api/events` | SSE: `connection`, `sync`, `chat.updated`, `message.new`, `message.status` |

---

## For contributing agents

- **Git identity:** this repo is configured project-locally to commit and push
  as `hustlersg` (see `.git/config`; the credential store is scoped to this
  repo). Do not override with global credentials.
- **Workflow:** branch per feature (`zm/<feature>` or `gel/<feature>`
  convention), push the branch, open a PR into `main`. Do not push directly to `main`.
- **Secrets:** never commit `.env`, `auth/`, `whatsapp.db`, tokens, or key
  files — `.gitignore` guards them; keep `.env.example` updated when adding
  variables.
- **Before pushing:** `node --check` every touched JS file; for `web/`, `npm run build` must pass. Restart the backend service and hit `GET /api/status` as a smoke test.
- **Style:** ESM JavaScript, no framework, minimal dependencies, single-file
  vanilla UI (backend); Next.js 15 + TypeScript (web). Match the existing shape before introducing structure.

## Security notes

Baileys is an unofficial, reverse-engineered WhatsApp Web protocol. Automating
a personal account violates WhatsApp's ToS and carries a real ban risk — use a
dedicated number for this project.
