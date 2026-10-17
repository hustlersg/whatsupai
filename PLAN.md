# PLAN.md — Tap-to-Chat WhatsApp Triage CRM (MVP)

## Problem / Objective

High-touch individual sellers (real estate agents) lose deals to slow, manual WhatsApp handling. We are building a lightweight, software-first "Tap-to-Chat" customer triage system: digital business cards (NFC/QR → `wa.me` deep link with a contextual referral token) feed an AI triage pipeline that classifies, scores, summarizes, and drafts replies — while a human agent always reviews and clicks "Approve & Send" from a web dashboard.

Hard constraints: **strictly human-in-the-loop** (the AI never auto-replies); **$0/month infrastructure** (Vercel Hobby, Supabase Free, GitHub Actions, an existing 24/7 home Ubuntu server); **no Meta WhatsApp Cloud API**, **no paid bridges** (Twilio/Whapi), **no Docker**, **no Meta developer app**.

## Approach & Implementation Decisions

### Decoupled tiers
- **Tier 1 — Home Ubuntu daemon (Module 2, KIV):** Node.js + `@whiskeysockets/baileys` (Multi-Device QR link) under native `systemd` (`whatsapp-sync.service`). Strict scope: zero business logic, zero UI, zero LLM keys. Inbound: normalize `messages.upsert` → insert into `messages`. Outbound: subscribe to Supabase Realtime `INSERT` on `outbox` → send over the active socket → set `status='sent'`. Auth state persisted locally in `./auth_session` (gitignored). **Implementation exists on branch `zm/backend-whatsapp`; we keep this spec for later reconciliation and do not rebuild it in this worktree.**
- **Tier 2 — Supabase (Module 1):** PostgreSQL + RLS + Supabase Realtime. A `pg_net` HTTP POST database webhook fires on `INSERT` to `messages` (inbound only) and calls the Vercel `/api/triage` endpoint with an `x-webhook-secret` header. Supabase may be provisioned directly or via Vercel Marketplace's native Supabase integration — same engine.
- **Tier 3 — Vercel Hobby / Next.js 15 (Modules 3 & 4):** App Router, TypeScript, Tailwind, shadcn/ui-style components. Public route `/c/[slug]`; triage endpoint `/api/triage`; admin `/dashboard`.
- **Tier 4 — CI/CD (later):** Vercel deploy on push to main; Supabase CLI migrations in GitHub Actions; daemon sync workflow on `/daemon/**` changes.

### Monorepo layout
`/web` (Next.js app) · `/supabase` (CLI migrations) · `/daemon` (future home for Module 2 reconciliation) · `/docs` (approved UI prototype: `dashboard-preview.html`).

### Database schema (Module 1)
Six tables; enums as CHECK constraints or native enum types:
- `profiles`: `id`, `slug` (unique — public card lookup), `full_name`, `cea_license`, `agency`, `whatsapp_phone`, `listings_json` (JSONB).
- `contacts`: `id`, `phone` (unique), `display_name`, `sender_role` (`buyer` | `seller` | `tenant` | `landlord` | `co_broke_agent` | `unknown`), `first_ref_tag`, `created_at`, plus an accumulated `persona` JSONB for long-term client profiling.
- `conversations`: `id`, `contact_id` (FK), `status` (`unprocessed` | `action_needed` | `waiting_on_client` | `closed`), `last_message_at`.
- `messages`: `id`, `conversation_id` (FK), `phone`, `direction` (`inbound` | `outbound`), `content`, `wa_message_id` (**unique — idempotency**), `created_at`.
- `triage_records`: `id`, `message_id` (FK, **unique — one triage per message**), `conversation_id` (FK), `category` (`schedule_viewing` | `request_document` | `co_broke_agent` | `price_negotiation` | `listing_inquiry` | `spam_admin`), `urgency_score` (1–5), `extracted_entities` (JSONB), `summary`, `recommended_action`, `draft_reply`, `status` (`pending_approval` | `approved` | `dismissed`), `created_at`.
- `outbox`: `id`, `conversation_id` (FK), `to_phone`, `message_text`, `status` (`pending` | `sent` | `failed`), `error_log`, `created_at`, `sent_at`.

RLS: public read of `profiles` by slug (the NFC card); agent-facing tables readable/writable by authenticated role; service role (daemon + API server) bypasses RLS. Webhook trigger: AFTER INSERT on `messages` WHERE `direction='inbound'` → `pg_net.http_post` to `/api/triage` with `x-webhook-secret`.

### Triage flow (Module 3)
`POST /api/triage` (Vercel, Next.js 15): (1) timing-safe validate `x-webhook-secret` → 401 otherwise; (2) parse webhook payload; (3) return **200 immediately**, defer work to `after()`; (4) background: load message/conversation/contact via Supabase service role → skip if a `triage_records` row already exists for this message (idempotent) → call Claude (`claude-opus-5-5`, official `@anthropic-ai/sdk`, structured output validated against the Zod schema) → upsert `triage_records` → set `conversations.status='action_needed'` → Realtime pushes the card to the dashboard. **Mock mode:** with `TRIAGE_MOCK=true` or no `ANTHROPIC_API_KEY`, return a deterministic, clearly-flagged mock result so the pipeline is demoable with zero spend. Draft replies are warm and non-binding; nothing is ever sent without human approval.

### Dashboard (Module 4) — visual spec: `docs/dashboard-preview.html`
- `/dashboard` Kanban columns: **Action Needed** (AI draft ready, sorted by urgency desc) → **Waiting on Client** (outbox dispatched) → **Scheduled / Handled** → **Spam / Auto-Dismissed**.
- Slide-over review drawer: accumulated contact persona (top layer) · raw inbound WhatsApp evidence (bottom layer) · structured triage breakdown (category, urgency, entities, recommended action) · editable draft textarea · **Approve & Send** (inserts `outbox` row) · **Dismiss** (marks triage dismissed).
- **Contact Directory tab** (read-only): every contact with role, first referral tag, accumulated persona, last-active, view-thread shortcut.
- `/c/[slug]`: mobile-first profile card from `profiles`; listing context chips; CTAs build `https://wa.me/<phone>?text=<prefilled including Ref: #token>` URLs.

## Testing Decisions

Seam preference: highest, fewest across the codebase (greenfield — no prior test infra exists; the spec §2–§5 is the prior art):
1. **`cd web && npm run build`** — the single type-contract seam spanning route handler, Zod schema, and UI. A schema/DB drift breaks the build, not production.
2. **curl against the dev server for `/api/triage`** — two observable contracts: 401 on bad/missing secret; 200-immediate on valid payload (background work observable in server logs / resulting rows). Mock mode makes this testable without LLM spend.
3. **SQL review + syntax parsing of migrations** (no Docker allowed, so no local Postgres spin-up; applied for real via Supabase CLI when credentials exist).
4. **Live demo with seeded data** (Stage A acceptance): dashboard against a real or seeded Supabase project — cards appear, drawer shows evidence, Approve & Send inserts an `outbox` row observable in the table browser.

A good test here pins the contracts between tiers (secret header, webhook payload shape, Zod ↔ DB columns, outbox state machine) rather than implementation details.

## User Stories / Scope

- As a **prospect**, I tap an NFC card / scan a QR so that I land in WhatsApp with a message pre-populated including `Ref: #Listing-…` and never have to explain context.
- As a **prospect**, I receive only replies a human agent approved.
- As an **agent**, I see inbound conversations as urgency-sorted Kanban cards with AI classification, entities, summary, and a suggested draft in seconds.
- As an **agent**, I open a card to see the full chat history and accumulated contact persona, edit the draft, then Approve & Send — one click into the outbox.
- As an **agent**, I browse a Contact Directory of everyone who ever tapped or messaged, with their role and accumulated profile.
- As an **agent**, I share one stable URL (`/c/[slug]`) per listing context; changing listings_json changes the chips without redeploying card art.

**In scope now:** Module 1 (schema + webhook), Module 3 (triage route + Zod + web scaffold), Module 4 (card + dashboard + contact directory).

## Out of Scope

- Module 2 daemon implementation in this worktree (KIV on `zm/backend-whatsapp` — spec retained for reconciliation).
- Targeted Broadcast / batch messaging (needs daemon-side human-paced throttling; deferred with Module 2).
- Docker, Meta WhatsApp Cloud API / Business Manager verification, paid bridges.
- Dashboard login/auth hardening (MVP is a single-agent personal tool; keys stay server-side, RLS guards data).
- GitHub Actions workflows (Tier 4) — wired after the app is demonstrated.
- Real-WhatsApp end-to-end verification (impossible without the daemon; staged demo substitutes).