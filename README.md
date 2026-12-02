# whatsupai

A self-hosted, multi-instance **WhatsApp AI triage & reply system** built around a single rule: **the AI never auto-replies**. Inbound messages are summarized, scored, and drafted in the background, while a human always reviews and clicks **Approve & Send** from the dashboard.

**Hard constraints (by design):** strictly human-in-the-loop · **$0/month infrastructure** (self-hosted Linux + Caddy + SQLite, optional local Ollama, optional Supabase Free/Vercel Hobby) · no Meta WhatsApp Cloud API · no paid bridges · no Docker.

---

## Dashboard Walkthrough

![WhatsUpAI Messaging Dashboard Walkthrough](docs/dashboard-walkthrough.gif)

1. **Triage Kanban Board:** Urgency-sorted cards (`P5` → `P1`) across **Action Needed**, **Pending on Recipient**, **Scheduled / Handled**, and **Spam / Dismissed**, showing condensed discussion context, latest inbound message, and proposed reply previews.
2. **Split-Pane Reply Overlay:** Context-Left (`Custom Instructions (This Chat)`, Stage 1 **Refresh Context & Memory**, unified editable `AI Context & Memory`) paired with Chat-Right (scrollable `WhatsApp Message History`, Stage 2 **Refresh Drafts**, stacked 2–3 reply options such as `Direct` / `Warm` / `Defer`, editable draft box, and post-send **Send Follow-up Message**).
3. **All Chats & Contact Directory:** Live two-pane WhatsApp Web-style viewer and manual composer (strictly human-initiated, zero LLM calls) plus a searchable Contact Directory.
4. **3-Section Settings:** **1. Models & Providers** (live server-side model discovery, Stage 1/2 token limits, Voice ASR), **2. AI Behavior & Context** (global instructions, per-chat cooldown, AI history window), and **3. Housekeeping & Media** (configurable retention, manual `Prune Now`, image/voice toggles).

---

## Architecture & Key Features

### Multi-Instance Topology (Shared Code, Split Per-Number State)

One read-only copy of the codebase serves **2–5 isolated WhatsApp numbers**, each backed by its own `DATA_DIR`:

- **WhatsApp Daemon (`backend/whatsapp/`, Node >= 22 ESM + Baileys + SQLite):** Binds strictly to `127.0.0.1:<WA_PORT>` (never exposed publicly; links via QR or `WA_PHONE_NUMBER` pairing code). Stays free of UI logic and LLM keys. Owns `auth/`, `media/`, and `whatsapp.db` (`chats`, `messages`, `media` index, and `message_raw` protobuf side table with configurable **7-day retention** + WAL hygiene).
- **Next.js 15 Web Instance (`web/`, `output: "standalone"`):** Binds `127.0.0.1:<WEB_PORT>` behind Caddy (or runs locally via the macOS launcher). Owns `crm.db` (`contacts`, `conversations`, `triage_records` with `draft_options_json`, `outbox`, `chat_memory`, and `settings` — mirroring the optional Supabase Postgres schema 1:1).
- **SSE Background Worker & Two-Stage LLM Router:** Subscribes to the daemon's `/api/events` SSE stream (plus startup catch-up and per-chat single-flight lock + configurable debounce cooldown) so inbound messages are triaged even with zero browsers open:
  - **Stage 1 (`MEMORY_PROVIDER` / `MEMORY_MODEL`):** Maintains rolling per-chat mini-memory (`chat_memory`: summary, key facts, open commitments, tone).
  - **Stage 2 (`DRAFT_PROVIDER` / `DRAFT_MODEL`):** Scores urgency (`P1`–`P5`), extracts structured details, and generates **2–3 clickable reply options**.
  - **Providers & Discovery:** Supports **Anthropic, OpenAI, Gemini, OpenRouter, and local Ollama** (plus deterministic mock/heuristic fallback). `POST /api/models/refresh` queries configured providers server-side without exposing API keys to the browser.
- **Media & Voice Phasing:** Downloads images (`downloadMediaMessage`) to `<DATA_DIR>/media/` with safe preview serving and vision-gated Base64 attachment; transcribes voice notes via OpenAI Whisper, Gemini Audio, or local Linux `faster-whisper`; skips video bytes (captions/placeholders only).

### Dashboard & Operator Controls

- **Kanban Controls:** Mouse-resizable column widths (persisted in `localStorage`, resettable from the top bar), multi-select `P1`–`P5` urgency filter, sequential cancellable **Re-run AI**, and atomic `409` compare-and-set approve safety (prevents double-sends on double-click or superseded cards).
- **Reply Overlay Controls:** Layered global (`Settings`) + per-chat custom instructions, independent Stage 1 (**Refresh Context & Memory**) vs. Stage 2 (**Refresh Drafts**) regeneration, `1px`-step font-size adjuster (`11px`–`20px`), `Comfortable` / `Compact` density toggle, and **Mark Handled**.
- **Hot-Reloaded Secrets:** Editing `shared.env` takes effect on the next model refresh or AI run without restarting the server.

---

## Releases, Desktop App & Linux Deployment (`v0.2.0-rc.1`)

Automated builds run via [`.github/workflows/release.yml`](.github/workflows/release.yml) and publish verified artifacts with `.sha256` checksums:

- **macOS Desktop App (`WhatsUpAI-macOS.dmg`):** Universal (`arm64` + `x86_64`) Swift launcher supporting two modes:
  - **Stage 1 — Local Preview:** Runs the local daemon + Next.js standalone server (or zero-credential Mock Mode) with all mutable state stored strictly in `~/Library/Application Support/WhatsUpAI/` (never inside `.app/Contents/`). Requires **Node.js >= 22**.
  - **Stage 2 — Linux Thin Client:** Points the launcher at your remote Linux Caddy portal/URLs with zero local processes or databases running on macOS.
  - **First-Launch Note (Ad-hoc Signed):** `WhatsUpAI.app` is ad-hoc signed (not Apple Developer notarized). After dragging `WhatsUpAI.app` to `/Applications`, right-click the app and choose **Open** (or run `xattr -cr /Applications/WhatsUpAI.app`) on first launch.
- **Linux Multi-Instance Bundle (`whatsupai-linux-bundle.tar.gz`):** Portable Next.js standalone + Baileys daemon + `systemd` templates (`whatsupai-daemon@.service`, `whatsupai-web@.service`) + Caddy reverse proxy (`:8000` portal + `:8001+` per-line dashboards with `tls internal` and shared `basic_auth`) + SSH deploy/backup scripts (`deploy.sh`, `add-instance.sh`, `backup.sh`).

---

## Quick Start

### 1. Zero-Credential Dashboard Demo (Mock Mode)

```bash
cd web && npm install
TRIAGE_MOCK=true npm run dev
```

Open `http://localhost:3000/dashboard` to explore the full Kanban board, Reply Overlay, All Chats, Contact Directory, and Settings with zero external services.

### 2. Local WhatsApp Daemon + Dashboard

Requires **Node >= 22**.

```bash
cp .env.example .env          # add ANTHROPIC_API_KEY / OPENAI_API_KEY / GEMINI_API_KEY / etc.
cd backend/whatsapp && npm install && npm start   # http://127.0.0.1:3001 (scan QR or set WA_PHONE_NUMBER)
```

In a second terminal:

```bash
cd web && npm install
WA_BACKEND_URL=http://127.0.0.1:3001 npm run dev  # http://localhost:3000/dashboard
```

### 3. Build macOS `.app` + `.dmg` Locally

```bash
bash macos/build-app.sh       # outputs dist/WhatsUpAI.app and dist/WhatsUpAI-macOS.dmg
```

### 4. Deploy Multi-Instance Bundle to Linux over SSH

See [`deploy/linux/README.md`](deploy/linux/README.md) for full host setup, `shared.env`, and `add-instance.sh` usage:

```bash
SSH_TARGET=ubuntu@your-host \
CADDY_TLS=internal \
CADDY_AUTH_USER=team \
CADDY_AUTH_HASH='$2a$14$...' \
  ./deploy/linux/scripts/deploy.sh
```

---

## Repo Layout

```text
backend/whatsapp/     Baileys WhatsApp daemon (Node >= 22 ESM, SQLite whatsapp.db, REST + SSE)
web/                  Next.js 15 standalone app (crm.db, SSE worker, LLM router, dashboard UI)
macos/                Universal Swift launcher (WhatsUpAILauncher.swift) + .app/.dmg build script
deploy/linux/         Portable Linux bundle builder, systemd units, Caddy portal, SSH deploy scripts
supabase/migrations/  Six-table Postgres schema + pg_net webhook (optional future cloud sync)
docs/                 Dashboard walkthrough GIF (dashboard-walkthrough.gif) & UI prototype
.github/workflows/    CI release pipeline building macOS .dmg, Linux .tar.gz, and .sha256 checksums
PLAN.md               Durable architecture, schema, testing seams, and scope blueprint
.env.example          Root environment template (keep in sync; never commit *.env or shared.env)
```

---

## Contributing & Verification

- **Branching:** Branch per feature (`gel/<feature>` or `zm/<feature>`), push to your feature branch, and open a PR into `main`. Never push directly to `main`.
- **Secrets & Runtime Hygiene:** Never commit `.env`, `*.env`, `shared.env`, `instance.env`, `launcher.json`, `auth/`, `*.db*`, `media/`, or `.claude/` — `.gitignore` guards them.
- **Checks before pushing:**
  - `node --check backend/whatsapp/*.js`
  - `cd web && npx tsc --noEmit && npm run build`
  - `node web/scripts/verify-invariants.mjs`

## Security Notes

Baileys is an unofficial, reverse-engineered WhatsApp Web protocol. Automating a personal account violates WhatsApp's ToS and carries a ban risk — always use a dedicated number for this project.
