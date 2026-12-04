# whatsupai

Self-hosted, multi-instance **WhatsApp AI triage & reply system**. Inbound messages are summarized, scored, and drafted in the background; **a human always reviews and clicks Approve & Send** (the AI never auto-replies).

**Constraints:** strictly human-in-the-loop · **$0/mo infra** (Linux + Caddy + SQLite, optional Ollama / Supabase Free) · no Meta Cloud API · no paid bridges · no Docker.

---

## Dashboard Walkthrough

![WhatsUpAI Messaging Dashboard Walkthrough](docs/dashboard-walkthrough.gif)

- **Triage Kanban Board:** Urgency-sorted cards (`P5` → `P1`) across **Action Needed**, **Pending on Recipient**, **Scheduled / Handled**, and **Dismissed / Spam** with context and proposed reply previews.
- **Split-Pane Reply Overlay:** Context-Left (per-chat instructions, Stage 1 **Refresh Context & Memory**, editable `AI Context & Memory`) + Chat-Right (scrollable history, Stage 2 **Refresh Drafts**, 2–3 reply options, editable draft, post-send follow-up).
- **All Chats & Contacts:** Live two-pane WhatsApp viewer and manual composer (zero LLM calls) plus Contact Directory.
- **Settings (3 sections):** **1. Models & Providers** (live discovery, Stage 1/2 token limits, Voice ASR), **2. AI Behavior & Context** (global instructions, cooldown, history window), **3. Housekeeping & Media** (retention, `Prune Now`, image/voice toggles).

---

## Architecture & Key Features

```text
  Team Browser / macOS .app (Stage 2 Thin Client)
        │
        │  HTTPS (tls internal + shared basic_auth, zero SSE buffering)
        ▼
┌────────────────────────────────────────────────────────────────────────────────────────┐
│ Caddy Reverse Proxy (Linux Host — single hostname, separate origin port per line)      │
│   https://<CADDY_HOST>:8000  ──▶  Portal index.html (links to :8001, :8002, ...)       │
│   https://<CADDY_HOST>:8001  ──▶  127.0.0.1:3001  (Line 1 Dashboard + /api/realtime)   │
│   https://<CADDY_HOST>:8002  ──▶  127.0.0.1:3002  (Line 2 Dashboard + /api/realtime)   │
└───────────────────────────────┬──────────────────────────────┬─────────────────────────┘
                                │                              │
  Shared Code & Secrets         ▼                              ▼
  /opt/whatsupai/current/   ┌──────────────────────────┐   ┌──────────────────────────┐
  /opt/whatsupai/shared.env │ Instance 1 (line1)       │   │ Instance 2 (line2)       │
  (LLM keys, defaults)      │ DATA_DIR=.../line1/      │   │ DATA_DIR=.../line2/      │
        │                   │                          │   │                          │
        ├──────────────────▶│ Next.js Web (:3001)      │   │ Next.js Web (:3002)      │
        │                   │  • crm.db + chat_memory  │   │  • crm.db + chat_memory  │
        │  Stage 1 Memory   │  • SSE Background Worker │   │  • SSE Background Worker │
        │  Stage 2 Drafts   │  • Multi-Provider Router │   │  • Multi-Provider Router │
        │  & Voice ASR      └──▲─────────────────┬─────┘   └──▲─────────────────┬─────┘
        │                      │ GET /api/events │            │ GET /api/events │
        ▼                      │ (SSE) + media   │ POST send  │ (SSE) + media   │ POST send
  Cloud LLMs / Whisper         │                 ▼            │                 ▼
  or local Ollama (:11434)  ┌──────────────────────────┐   ┌──────────────────────────┐
                            │ Baileys Daemon (:3101)   │   │ Baileys Daemon (:3102)   │
                            │ 127.0.0.1 loopback only  │   │ 127.0.0.1 loopback only  │
                            │  • auth/ + media/ (7d)   │   │  • auth/ + media/ (7d)   │
                            │  • whatsapp.db           │   │  • whatsapp.db           │
                            └────────────▲─────────────┘   └────────────▲─────────────┘
                                         │ WhatsApp Web                 │ WhatsApp Web
                                   (QR via SSH tunnel             (QR via SSH tunnel
                                    or WA_PHONE_NUMBER)            or WA_PHONE_NUMBER)

  macOS .app (Stage 1 Local Preview): runs the same Web (:3001) + Daemon (:3101) pair
  locally on 127.0.0.1 with state in ~/Library/Application Support/WhatsUpAI/instances/.
```

- **Per-Number Isolation:** One read-only codebase serves 2–5 WhatsApp numbers, each with its own `DATA_DIR` (`auth/`, `whatsapp.db`, `media/`, `crm.db`).
- **Dual SQLite Stores:** `whatsapp.db` keeps chat text indefinitely and prunes `message_raw` + downloaded media after 7 days (configurable); `crm.db` stores triage cards, `chat_memory`, `outbox`, and `settings` (mirroring the optional Supabase schema 1:1).
- **SSE Worker & Two-Stage LLM Router:** Subscribes to `/api/events` with single-flight locking and per-chat cooldown so messages triage with zero browsers open. Stage 1 updates `chat_memory`; Stage 2 scores `P1`–`P5` and drafts 2–3 options across **Anthropic, OpenAI, Gemini, OpenRouter, or Ollama** (plus mock fallback).
- **Media & Safety:** Vision-gated image attachments, voice ASR (OpenAI Whisper, Gemini Audio, or local `faster-whisper`), video bytes skipped, atomic `409` approve guard, resizable Kanban columns, `P1`–`P5` filter, sequential **Re-run AI**, and hot-reloaded `shared.env`.

---

## Releases & Packaging

Download the current build from the [GitHub Releases page](https://github.com/hustlersg/whatsupai/releases). Newest builds are published as **pre-releases**, so keep **Include pre-releases** checked in the launcher’s update bar.

| Platform | Download | Verify |
|---|---|---|
| macOS | [WhatsUpAI-macOS.dmg](https://github.com/hustlersg/whatsupai/releases/download/v0.2.0-rc.4/WhatsUpAI-macOS.dmg) | [SHA-256](https://github.com/hustlersg/whatsupai/releases/download/v0.2.0-rc.4/WhatsUpAI-macOS.dmg.sha256) · [manifest](https://github.com/hustlersg/whatsupai/releases/download/v0.2.0-rc.4/WhatsUpAI-macOS.dmg.manifest.json) · [signature](https://github.com/hustlersg/whatsupai/releases/download/v0.2.0-rc.4/WhatsUpAI-macOS.dmg.manifest.json.sig) |
| Linux | [whatsupai-linux-bundle.tar.gz](https://github.com/hustlersg/whatsupai/releases/download/v0.2.0-rc.4/whatsupai-linux-bundle.tar.gz) | [SHA-256](https://github.com/hustlersg/whatsupai/releases/download/v0.2.0-rc.4/whatsupai-linux-bundle.tar.gz.sha256) |

Built via [`.github/workflows/release.yml`](.github/workflows/release.yml) with `.sha256` checksums:

- **macOS (`WhatsUpAI-macOS.dmg`):** Universal (`arm64` + `x86_64`) launcher with **Stage 1 Local Preview** (state in `~/Library/Application Support/WhatsUpAI/`, requires **Node >= 22**), **Stage 2 Linux Thin Client**, and a built-in **Check for Updates** updater (verifies `.sha256` + Ed25519-signed `WhatsUpAI-macOS.dmg.manifest.json` using GitHub Actions secret `WHATSUPAI_UPDATE_SIGNING_KEY`). Ad-hoc signed: on first launch after dragging to `/Applications`, right-click → **Open** (or run `xattr -cr /Applications/WhatsUpAI.app`).
- **Linux (`whatsupai-linux-bundle.tar.gz`):** Next.js standalone + Baileys daemon + `systemd` units + Caddy portal (`:8000` / `:8001+`, `tls internal`, `basic_auth`) + SSH deploy/backup scripts.

---

## Quick Start

![WhatsUpAI launcher — Stage 1 Local Preview running in Mock Mode with Open Dashboard enabled](docs/launcher-quick-start.png)

1. **Install the macOS app:** download `WhatsUpAI-macOS.dmg` from [Releases](https://github.com/hustlersg/whatsupai/releases), drag `WhatsUpAI.app` to `/Applications`, then right-click → **Open** (the app is ad-hoc signed). Local Preview requires **Node.js >= 22**.
2. **Try the demo:** launch the app, keep **Mock Mode** checked (no credentials, no WhatsApp connection), click **Start Preview**, then **Open Dashboard**.
3. **Connect a real number:** uncheck **Mock Mode**, click **Start Preview**, then **Open WhatsApp (:3101)** and scan the QR code (or set `WA_PHONE_NUMBER` in `shared.env`). Approve & Send stays human-controlled.
4. **Deploy to Linux:** see [deploy/linux/README.md](deploy/linux/README.md), then use the launcher’s **Stage 2: Linux Thin Client** tab to open the deployed portal.

---

## Repo Layout & Verification

```text
backend/whatsapp/     Baileys daemon (Node >= 22 ESM, whatsapp.db, REST + SSE)
web/                  Next.js 15 standalone app (crm.db, SSE worker, LLM router, UI)
macos/                Universal Swift launcher + .app/.dmg build script
deploy/linux/         Linux bundle builder, systemd units, Caddy portal, SSH scripts
supabase/migrations/  Six-table Postgres schema + pg_net webhook (optional cloud sync)
docs/                 Dashboard walkthrough GIF & UI prototype
.github/workflows/    CI release pipeline (.dmg, .tar.gz, .sha256)
PLAN.md               Architecture, schema, testing seams, and scope blueprint
```

- **Branching & Secrets:** Branch per feature (`gel/<feature>` / `zm/<feature>`), PR into `main`. Never commit `*.env`, `shared.env`, `instance.env`, `launcher.json`, `auth/`, `*.db*`, `media/`, or `.claude/`.
- **Checks & local builds:** `node --check backend/whatsapp/*.js` · `cd web && npx tsc --noEmit && npm run build` · `node web/scripts/verify-invariants.mjs` · `bash macos/build-app.sh` · `bash deploy/linux/build-bundle.sh`.
- **Security:** Baileys is an unofficial WhatsApp Web client — always use a dedicated number.
