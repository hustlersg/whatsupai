# PLAN.md — WhatsUpAI Multi-Instance WhatsApp AI Triage & Reply System

## Problem / Objective

Managing multiple WhatsApp numbers for a small team creates slow, manual reading and reply bottlenecks. WhatsUpAI connects 2–5 separate WhatsApp numbers on an always-on Linux host (Ubuntu/Debian x64, Node 22+, `systemd`), maintains a rolling per-chat mini-memory, classifies inbound messages, and proposes **2–3 clickable, editable reply options** in a web dashboard—while a human always reviews and clicks **Approve & Send**.

Hard constraints: **strictly human-in-the-loop** (the AI never auto-replies); **$0/month infrastructure** (self-hosted Linux + Caddy + SQLite, optional local Ollama, optional future Supabase Free/Vercel Hobby); **no Meta WhatsApp Cloud API**, **no paid bridges** (Twilio/Whapi), **no Docker**, **no Meta developer app**.

---

## Approach & Implementation Decisions

### Deployment Topology (Shared Code, Split Per-Number State)

One read-only copy of the application code serves 2–5 isolated WhatsApp instances. Each WhatsApp number runs its own daemon + Next.js server pair backed by its own `DATA_DIR`:

- **Common Layer (Linux host):**
  - **Caddy reverse proxy** (`$0`, TLS + shared per-URL team login, SSE-safe with zero buffering): exposes a portal page (`:8000`) and one dedicated port per WhatsApp number (`:8001`, `:8002`, …) on a single hostname. Separate origins per port keep root-relative client fetches (`/api/*`, `/api/realtime`) isolated with zero `basePath` rewrites.
  - **Shared secrets (`shared.env`):** holds multi-provider API keys (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, `OLLAMA_BASE_URL`) and default model settings. Loaded into the process environment by `systemd` `EnvironmentFile` before each instance's `.env` (instance overrides win; no `.env` files are baked into the Next.js standalone directory).
  - **Optional local LLM (`Ollama`):** runs on `127.0.0.1:11434` for zero-cost local summarization or drafting.
- **Per-Number Instance (`DATA_DIR` = `/opt/whatsupai/instances/<slug>/`):**
  - **Baileys Daemon (`backend/whatsapp/`):** Node 22+ ESM + `@whiskeysockets/baileys` + `better-sqlite3`. Binds strictly to `127.0.0.1:<WA_PORT>` (never proxied through Caddy; initial QR linking uses `WA_PHONE_NUMBER` pairing codes or an SSH tunnel). Strict decoupling rule: zero UI business logic, zero LLM keys. Owns `auth/`, `whatsapp.db`, and `media/`.
  - **Next.js Web Instance (`web/` with `output: "standalone"`):** Binds `127.0.0.1:<WEB_PORT>` behind Caddy. Owns `crm.db`, the SSE-triggered background triage/memory worker, the multi-provider LLM router, and the `/dashboard` UI.
- **Dual-Mode macOS `.app` Launcher:**
  - **Stage 1 (Local Preview):** Starts local Node processes on `localhost` with preview data stored strictly in `~/Library/Application Support/WhatsUpAI/instances/<slug>/` (never inside `.app/Contents/`, which breaks macOS signing and read-only bundles).
  - **Stage 2 (Thin Client for Linux):** Switches target config to the Linux Caddy portal/URLs with zero local database or daemon running on macOS.
  - **Built-in Self-Updater (`U1`–`U3`):** Zero-dependency Swift updater checking GitHub Releases (`GET /repos/hustlersg/whatsupai/releases` with bounded `Link` pagination and SemVer 2.0.0 precedence), supporting a persisted `includePrereleases` toggle (defaulting ON for `-rc` builds, OFF for stable builds), running passive launch checks strictly after local engine startup completes, verifying both `.sha256` and an Ed25519-signed release manifest (`CryptoKit` public key embedded in the launcher, private key in GitHub Actions Secret `WHATSUPAI_UPDATE_SIGNING_KEY`, failing closed to **Open Release Page** when unsigned), and performing a same-volume recoverable `.app` swap (with narrow `osascript` admin elevation only for `/Applications` `mv` when needed, never relaunching as root).

### Storage Architecture & Housekeeping (Two SQLite DBs per Instance)

Keeping `whatsapp.db` (daemon-owned) separate from `crm.db` (web-owned) preserves the daemon/web boundary while eliminating volatile in-memory `Map`s:

1. **`whatsapp.db` (Daemon-owned):**
   - `chats` and `messages`: text content and metadata retained indefinitely.
   - `message_raw`: side table holding Baileys protobuf JSON (including `jpegThumbnail` bytes) for the `getMessage` resend retry hook, pruned automatically after the configurable retention window (default **7 days**).
   - `media`: metadata index (`message_id`, `chat_jid`, `mime`, `size_bytes`, `sha256`, `rel_path`, `created_at`) pointing to files on disk under `<DATA_DIR>/media/<chat_jid>/<message_id>.<ext>` (never stored as SQLite BLOBs).
   - WAL hygiene: `journal_mode = WAL`, `wal_autocheckpoint`, `journal_size_limit`, `busy_timeout`, scheduled `wal_checkpoint(TRUNCATE)`, and `VACUUM INTO` for safe live backups.
2. **`crm.db` (Web-owned, mirroring Supabase schema for optional future cloud sync):**
   - `contacts`, `conversations`, `triage_records`, `outbox`: aligned 1:1 with the six-table Postgres schema (`supabase/migrations/20261018120000_001_initial_schema.sql`). `triage_records` retains `draft_reply` (primary option) alongside `draft_options_json` (array of 2–3 labeled reply choices).
   - `chat_memory`: per-chat rolling mini-memory (`conversation_id` PK, `summary`, `facts_json`, `open_commitments`, `tone`, `last_message_ts`, `updated_at`).
   - `settings`: persisted instance configuration (`memory_provider`, `memory_model`, `draft_provider`, `draft_model`, `asr_provider`, `asr_model`, `retention_days` default `7`, `images_enabled`, `voice_enabled`, `video_ignored` fixed `true`).

### Background Worker, Two-Stage LLM Router & Model Discovery

- **SSE-Triggered Background Worker (Next.js-owned):** Subscribes to the daemon's `/api/events` SSE stream (plus a startup catch-up scan of unanswered direct chats) with a per-message single-flight lock. Inbound messages are processed even when zero browsers are open, and concurrent team browsers never trigger duplicate LLM calls.
- **Stage 1 — Per-Chat Mini-Memory (`MEMORY_PROVIDER` + `MEMORY_MODEL`):** Reads `[existing chat_memory] + [new messages since last update]` and updates `chat_memory` in `crm.db`.
- **Stage 2 — Triage & 2–3 Reply Options (`DRAFT_PROVIDER` + `DRAFT_MODEL`):** Reads `[chat_memory] + [recent messages]` and outputs Zod-validated `TriageSchema` (`category`, `urgency`, `extracted_entities`, `summary`, `recommended_action`, and `draft_replies`: 2–3 labeled options such as Direct / Warm / Defer).
- **Provider & Schema-Dialect Adapter:** Supports Anthropic (`beta.messages.parse` pinned for SDK `0.71.2`), OpenAI (strict mode transforming optional fields to nullable required fields), Gemini (JSON-Schema subset), OpenRouter (capability-gated), and Ollama (`format` schema), plus deterministic heuristic fallback (`TRIAGE_MOCK=true` or unconfigured keys).
- **Live Model Discovery (`POST /api/models/refresh`):** Queries configured providers server-side using keys from `shared.env` (never exposing keys to the browser), returning model slugs, capability flags (`structured_outputs`, `vision`, `audio`, `context_length`), and per-provider status (`configured` / `missing-key` / `error`), plus manual slug entry fallback.

### Dashboard UX & Media Phasing

- **Review Drawer & Approve Safety:** Displays chat history, editable per-chat mini-memory notes, structured triage extraction, and **2–3 clickable reply option pills** that populate the editable draft textarea before **Approve & Send to WhatsApp**. Approval executes an atomic SQLite compare-and-set (`WHERE id = ? AND status = 'pending_approval'`) returning `409` on double-click or superseded cards, resets the drawer `busy` flag on send failure, and supports **Mark Handled** (`closed`).
- **Single-Column Kanban Projection, Replay-Safe Moves & Reopen (`K1`–`K2d`):**
  - **One card per conversation:** A shared pure projection (`projectBoardColumns`) assigns each conversation to at most one column (`Action Needed`, `Pending on Recipient`, `Scheduled / Handled`, `Dismissed / Spam`) and at most one card per column across local SQLite and mock modes, emitting column-consistent `kind` and `status` so moved cards never expose one-click **Approve & Send** outside `Action Needed`. `Mark Handled` closes the conversation without leaking cards into `Dismissed / Spam`.
  - **Replay-safe regeneration & reopen:** `upsertRegeneratedTriageAtomic` and `mockRegenerateConversation` never mutate an `approved` triage row back to `pending_approval`. `outbox` carries an additive nullable `triage_id` column as defense-in-depth against duplicate sends. Reopening a conversation into `Action Needed` creates a fresh synthetic working row (`created_at = now()`) while keeping historical `approved` rows immutable.
  - **Reversible workflow moves (`POST /api/board/move`):** Backed by `conversation_board_state` (`conversation_id` PK, `manual_column`, `moved_at`, `board_version`, `manual_triage_id`, `updated_at`) with compare-and-set on `board_version`. Manual moves win unless a newer inbound triage row (`created_at > moved_at`), newer outbound message (`messageIso > moved_at`), or explicit user-triggered regeneration arrives; `reconcileOutboundMessage` skips older outbound messages so board sweeps never undo a manual reopen. Moving never sends a WhatsApp message; moving into `Action Needed` without an active draft triggers AI draft generation fenced by `board_version` so **Undo** cancels/ignores stale generation. Desktop cards support native HTML5 drag-and-drop (zero new npm dependencies) alongside a compact `Move to…` menu for keyboard/touch accessibility (WCAG 2.2 SC 2.5.7) and an Undo toast.
- **Shadow-Mode Spam & Decision Routing (`K3`):**
  - Additive `triage_shadow_decisions` table (`UNIQUE(message_id, criteria_version, model)`) records Stage 2 `spam_noise` + P1 signals and, when explicitly opted in via `shadow_decision_enabled`, calls Gemini Decisions API (`POST /v1beta/decisions`, model `gemini-decision-1`, `x-goog-api-key` header redacted in `secrets.ts`) outside the per-conversation triage queue after inbound persistence.
  - Shadow mode logs calibrated probabilities (`noul` spam/attention + `choice` disposition) and renders a subtle shadow badge without auto-hiding cards or failing inbound triage on API errors, rate limits, or safety blocks. Includes a free-tier Gemini data-use notice.
- **Opt-In Inline Ghost-Text Autocomplete (`K4a`–`K4c`):**
  - Dedicated `autocomplete` role in `settings` (`autocomplete_enabled` default `false` with free-tier Gemini data-use notice, `autocomplete_provider` defaulting to `gemini` when `GEMINI_API_KEY` is configured, `autocomplete_model` defaulting to `gemini-3.5-flash-lite`) exposed in Settings alongside Stage 1 and Stage 2.
  - Stateless `POST /api/triage/autocomplete` endpoint outside the conversation queue using a dedicated plain-text Gemini/mock adapter (`4s` timeout, zero retries, caller `AbortSignal`, `maxOutputTokens: 48`, uppercase `thinkingLevel: "MINIMAL"` on Gemini 3+ models, bounded input context).
  - Mirror-synced ghost-text overlay on every message composer — `#drawer-draft` (pending cards), `#drawer-followup` (non-pending cards), and the All Chats manual composer (`#allchats-composer`, field `composer`) — with `500ms` debounce, single in-flight `AbortController`, request fingerprinting (`conversationId`, `triageId`, field, text, quote target, custom instructions, emoji flag), `Tab` + mobile tap-to-accept chip, `Shift+Tab` focus navigation, inactivity expiry, and `Escape` preserved to close the drawer.
- **Media & Voice Phasing:**
  1. **Text Core first:** Text messages, per-chat mini-memory, 2–3 reply options, and 7-day `message_raw` retention.
  2. **Images next:** Daemon downloads images via `downloadMediaMessage` to `<DATA_DIR>/media/` (7-day default retention); Next.js serves previews safely; Node converts images to Base64 natively and attaches image content blocks to Stage 1/2 only when the selected model supports `vision`.
  3. **Voice ASR after Linux deploy:** Transcribe `.ogg`/Opus voice notes via configured cloud API (OpenAI Whisper or Gemini audio) from Node first, with optional local Linux `faster-whisper` later; feed transcripts into the text pipeline.
  4. **Video:** Ignored (caption and `[video]` placeholder only).

### Research Rationale & Deferred Evaluation

- **Classification is not workflow:** Topic/category, P1–P5 urgency, and board placement are independent. Recognizing `spam_noise` or P1 does not authorize hiding a conversation. An acknowledgment such as "ok" or "thanks" may relate to an unresolved request or active commitment; no-reply-needed is not equivalent to spam.
- **One authoritative classifier:** Stage 2 retains ownership of topic, urgency, and drafts; Decisions probabilities and suggested disposition remain advisory. Decisions questions are independent, so any future routing policy must reconcile conflicts and allow abstention. Manual moves correct workflow only: they do not retrain the model, erase history, block contacts, or create calendar events.
- **Safety before automatic routing:** A future pre-triage gate or automatic dismissal requires separately approved policy and labeled evaluation. False spam positives are more costly than leaving junk visible; probability/confidence alone is not an accuracy guarantee. Preserve outstanding unanswered requests and useful memory, and never hide a conversation because of a malformed, conflicting, safety-blocked, timed-out, or rate-limited result.
- **Privacy, quotas, and cost:** Gemini unpaid-service terms can permit product-improvement use and human review; minimize context and use a suitable paid project for sensitive customer chats. Provider quotas can be shared across WhatsApp instances in the same project, and aborting a request does not guarantee billing stops. Historical price and quota estimates are not deployment guarantees; verify current provider terms before production rollout.

Research references: [Decisions API](https://ai.google.dev/gemini-api/docs/decisions-api), [Gemini terms](https://ai.google.dev/gemini-api/docs/terms), [rate limits](https://ai.google.dev/gemini-api/docs/rate-limits), and [WCAG non-drag alternatives](https://www.w3.org/WAI/WCAG22/Understanding/dragging-movements.html). The approved native drag-and-drop + Move menu design, both-composer autocomplete scope, and Escape-to-close behavior supersede the earlier feasibility proposals.

### Deferred / Low-Priority Cloud Hybrid (Preserved from MVP)

- Public NFC/QR digital card (`/c/[slug]`) and live Supabase Postgres + `pg_net` webhook (`supabase/migrations/20261018120000_001_initial_schema.sql`) remain intact in the repo for optional future cloud sync (`crm.db` mirrors those table names 1:1).

---

## Testing Decisions

Seam preference: highest, fewest across the codebase, verified by live demonstration plus automated checks:

1. **Syntax & Type-Contract Seam:** `node --check` on all daemon JS files and `cd web && npm run build` (spanning Next.js standalone output, SQLite repositories, Zod schemas, provider adapters, and React UI).
2. **Multi-Instance Isolation Probe:** Run two daemon + Next.js pairs concurrently with distinct `DATA_DIR`s and loopback ports; verify zero cross-talk (message ingested by Instance A appears only on Instance A's board) and verify daemon ports bind `127.0.0.1` only.
3. **Persistence, Concurrency & Safety Probes:** Verify dismissed/handled cards survive Next.js restart; verify double-approve and superseded-card approve return `409` with zero duplicate sends; verify background SSE worker triages with zero browsers open and deduplicates concurrent requests.
4. **Provider & Discovery Contract:** Verify `POST /api/models/refresh` returns live slugs + capability flags without leaking API keys to the browser, and verify `TriageSchema` validates across multiple providers plus heuristic fallback.
5. **Live Demonstrations (Primary Acceptance Evidence):**
   - **Stage 1 Checkpoint:** Dual-mode macOS `.app` preview running locally with screenshots and zero console errors.
   - **Stage 2 Checkpoint:** Linux multi-instance deployment over SSH behind Caddy with shared team login, live SSE updates, and macOS `.app` switched to thin-client mode.
6. **Self-Updater Seam (`U1`–`U3`):**
   - Pure SemVer + channel + pagination + Ed25519 manifest verification unit checks via `--test-updater-u1`.
   - Generation-scoped startup ordering probe proving the passive launch check fires strictly after `/api/health` returns `200` (and is suppressed on failed/stopped auto-start), plus `verifyLayoutGeometry()` and PNG snapshots at `740×600` via `--test-updater-u2 --render-preview`.
   - Real mounted `.dmg` swap + negative rejection (tampered `.sha256`, wrong tag/signer, read-only/translocated path) + rollback + elevated-command quoting/execution probes against a disposable `.app` target via `--test-updater-u3`.
7. **Kanban Projection, Moves, Shadow Decisions & Autocomplete Seams (`K1`–`K4c`):**
   - Pure `projectBoardColumns` unit checks (zero runtime `@/` imports so Node runs directly in `verify-invariants.mjs` Part 1) verifying single-column/single-card invariants, `Mark Handled` non-leakage, `moved_at` precedence, and column-consistent card status.
   - Replay-safety and CAS move probes (`approve → Refresh Drafts / Reopen → approve` returning `409` with 1 outbox row; `POST /api/board/move` across all 4 columns surviving sweeps/SSE; `board_version` fencing against Undo races).
   - Shadow-decision idempotency and error-isolation probes (`UNIQUE(message_id, criteria_version, model)`, 400/429/offline resilience) plus stateless autocomplete endpoint abort/mock/fingerprint checks and live browser verification across desktop, mobile, `#drawer-draft`, `#drawer-followup`, and `#allchats-composer` with zero console errors.
   - Live Gemini classification accuracy and pause-to-suggestion latency remain unmeasured; deterministic mock demos and synthetic provider fixtures do not establish production accuracy or the `<= 1.5s` p95 latency target. Before automatic routing, evaluate labeled business inquiries (including loan/bank language), acknowledgments, active commitments, old/new inbound messages, mixed-language and media-only messages, and classifier-manipulation attempts; report spam precision and coverage with sample counts. Real-provider evaluation needs separate approval for its data and spend.

---

## User Stories / Scope

- As an **operator**, I run 2–5 separate WhatsApp numbers on one Linux host from a single shared codebase, each isolated in its own `DATA_DIR` and accessible via its own Caddy-protected URL.
- As a **teammate**, I open a clean portal or macOS `.app` launcher, log in once per line, see all chats and urgency-sorted triage cards, inspect the chat's rolling mini-memory, click one of **2–3 AI reply options**, lightly edit if needed, and click **Approve & Send**.
- As an **operator**, I put my provider API keys in one `shared.env`, click **Refresh Models** in Settings to detect available slugs and capabilities, and assign separate models for context summarization (`MEMORY_*`) and reply drafting (`DRAFT_*`).
- As an **operator**, I configure storage retention (default 7 days) in Settings so `whatsapp.db` and `<DATA_DIR>/media/` stay compact while text history and `chat_memory` persist.
- As an **operator**, I preview the full workflow locally via the dual-mode macOS `.app` before deploying to Linux over SSH.

**In scope (Tickets T1a → T5b):**
- **T1a:** Daemon `DATA_DIR`/`HOST`/`PORT`/`INSTANCE_ENV` isolation, `message_raw` 7-day retention + WAL hygiene, Node `>=22` floor.
- **T1b:** `crm.db` persistence mirroring `PLAN.md` schema, atomic `409` approve guard, `Mark Handled`, drawer `busy` reset.
- **T1c:** Next.js SSE-triggered background triage worker with startup catch-up and single-flight lock.
- **T2a:** Multi-provider LLM adapter (Anthropic, OpenAI, Gemini, OpenRouter, Ollama) + schema dialects + 2–3 reply options (`draft_options_json`).
- **T2b:** Live model discovery (`POST /api/models/refresh`) with capability flags + Settings UI (models, manual slug fallback, retention days).
- **T3:** Stage 1 per-chat mini-memory pipeline (`chat_memory`) + Stage 2 memory-aware 2–3 reply options + drawer memory view/edit.
- **T4:** Next.js `output: "standalone"` + dual-mode macOS `.app` preview launcher (**Stage 1 preview checkpoint**).
- **T5a:** Image download (`downloadMediaMessage`), 7-day disk retention, safe preview route, Node Base64 vision gated by model capability (video skipped).
- **T6:** Linux portable bundle, `systemd` template (`whatsupai@.service`), Caddyfile (`:8000` portal + `:8001+` shared login), SSH deployment (**Stage 2 Linux checkpoint**).
- **T5b:** Voice note ASR transcription (cloud API first, optional local Linux `faster-whisper`).
- **U1:** Version stamping (`WhatsUpAIReleaseTag` + `WhatsUpAIGitHubRepo` in `Info.plist`), backward-compatible `includePrereleases` config, SemVer + paginated GitHub Releases client, and Ed25519 manifest signing/verification.
- **U2:** Compact Update Bar UI, generation-scoped post-engine passive check ordering, `verifyLayoutGeometry()` + snapshot failure checks.
- **U3:** Preflight guards (read-only `.dmg` / App Translocation / symlink refusal), `.dmg` mount/verify, `stopLocalPreview()`, same-volume recoverable swap + narrow `osascript` admin fallback + normal-user relaunch & rollback.
- **K1:** Single-column board projection (`projectBoardColumns`), rename 4th column to **Dismissed / Spam**, fix `Mark Handled` leakage, and enforce replay-safe regeneration/approval (`outbox.triage_id` + immutable `approved` rows).
- **K2a–K2d:** `conversation_board_state` (`moved_at`, `board_version`), `POST /api/board/move`, board-aware `reconcileOutboundMessage`, `Move to…` menu + Undo toast, native HTML5 drag-and-drop, and `board_version`-fenced reopen + auto-draft generation.
- **K3:** Shadow-mode spam/decision classifier (`triage_shadow_decisions`, opt-in `gemini-decision-1` adapter, shadow badge).
- **K4a–K4c:** Opt-in inline ghost-text autocomplete (`autocomplete_*` settings, Gemini Flash-Lite plain-text adapter, `POST /api/triage/autocomplete`, mirror overlay on `#drawer-draft` and `#drawer-followup`, `Tab` + tap-to-accept chip).
- **K4d:** Broaden autocomplete to every message composer, including the All Chats manual composer (`#allchats-composer`, `field: "composer"`) for direct chats, groups, and broadcasts.

---

## Out of Scope

- Public `/c/[slug]` NFC card deployment and live Supabase Postgres sync worker (schema alignment preserved for future sync; drag-and-drop moves and autocomplete target local SQLite + mock modes).
- Automatic hiding/dismissal or pre-triage generation skipping based on classifier results (deferred until separately approved labeled false-positive evaluation and outstanding-request safeguards justify enabling auto-routing).
- Non-Gemini autocomplete providers in v1 (Gemini + Mock first; other providers can be added later), arbitrary mid-text completions, and per-instance provider request budgets.
- Targeted Broadcast / batch messaging (deferred until multi-instance core is proven on Linux).
- Per-user individual Next.js login accounts and per-person approval audit logs (shared Caddy login covers team access for now).
- Video file downloading or video LLM processing (captions/placeholders only).
- Docker, Meta WhatsApp Cloud API / Business Manager verification, and paid bridges.
