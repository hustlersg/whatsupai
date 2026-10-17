# WhatsUpAI — Tap-to-Chat WhatsApp Triage CRM (MVP)

> **Branch `gel/feat1` — build in progress.** This README describes what has been built and pushed on *this* branch so collaborators on other branches know what they are merging with.

A lightweight, software-first "Tap-to-Chat" customer triage system for high-touch individual sellers (real estate agents). Digital business cards (NFC/QR → `wa.me` deep link with a contextual referral token) feed an AI triage pipeline that classifies, scores, summarises and drafts replies — and a **human agent always reviews and clicks "Approve & Send"** from the web dashboard. The AI never auto-replies.

**Hard constraints (by design):** strictly human-in-the-loop · $0/month infrastructure (Vercel Hobby, Supabase Free, GitHub Actions, an existing 24/7 home Ubuntu server) · no Meta WhatsApp Cloud API · no paid bridges · no Docker.

---

## What is built and pushed on this branch

| Piece | Where | What it does |
|---|---|---|
| **Module 1 — Database schema + webhook** | `supabase/migrations/`, `supabase/README.md` | Six-table Postgres schema (`profiles`, `contacts`, `conversations`, `messages`, `triage_records`, `outbox`) with enums, idempotency uniques (`wa_message_id`, `triage_records.message_id`), hot-path indexes, RLS policies, and an AFTER-INSERT (inbound-only) trigger that `pg_net`-POSTs to `/api/triage` with an `x-webhook-secret` header. Config via database GUCs — no hardcoded URLs/secrets. |
| **Module 3 — Triage API** | `web/app/api/triage/`, `web/lib/triage.ts` | Next.js 15 route: timing-safe secret check → 401; valid → 200 **immediately**, real work deferred to `after()`. Calls Claude (`claude-opus-5-5`, official `@anthropic-ai/sdk`, Zod-validated structured output) to classify intent (6 categories), urgency 1–5, entities, summary, recommended action and a warm non-binding draft reply; writes `triage_records`, sets conversation to `action_needed`. Idempotent per message. **Mock mode** with no API key → zero-spend demo. |
| **Module 4 — Frontend** | `web/app/c/[slug]/`, `web/app/dashboard/`, `web/components/` | Mobile-first digital business card at `/c/[slug]` (listing chips, `wa.me` deep links with `Ref:` token) and the agent dashboard: 4-column Kanban (Action Needed → Waiting on Client → Scheduled/Handled → Spam/Dismissed), slide-over review drawer (chat history, triage breakdown, editable draft, **Approve & Send** / **Dismiss**), and a read-only Contact Directory. |
| **Dashboard data path** | `web/app/api/dashboard/`, `web/app/api/triage-action/`, `web/app/api/realtime/` | Service-role server APIs + SSE relay of Supabase Realtime events — the browser never holds privileged keys. Approve = `outbox` insert **first**, then status transitions (never marks approved if the outbox write fails). |
| **Demo mode** | `web/lib/mock.ts` + `TRIAGE_MOCK=true` | In-memory fixtures for all four Kanban columns, threads, approve/dismiss transitions and live SSE events — the full UI flow runs with **zero external services**. Unconfigured-but-not-mock still returns structured 503s. |
| **Spec + visual prototype** | `PLAN.md`, `docs/dashboard-preview.html` | The durable plan (architecture, schema, testing seams, scope) and the approved interactive UI prototype. |

### Run it locally

```bash
cd web && npm install
TRIAGE_MOCK=true npm run dev        # full demo, zero credentials needed
```

Copy `web/.env.example` → `web/.env.local` for the real Supabase/Claude wiring. Applying the schema to a real project: see `supabase/README.md`.

---

## What is NOT on this branch

- **Module 2 — the Baileys WhatsApp daemon** (`systemd` service for the home Ubuntu server) lives on branch **`zm/backend-whatsapp`** by decision — it is *KIV* (kept for reconciliation against our Module 2 spec in `PLAN.md`, not discarded).
- **Targeted Broadcast / batch messaging** — deferred to the daemon work (anti-ban throttling must run in the persistent daemon process, not serverless).
- Dashboard login/auth hardening, GitHub Actions workflows — out of scope for this MVP slice (see `PLAN.md` § Out of Scope).

## Merge notes for collaborators

- Expected conflicts when merging with `zm/backend-whatsapp`: only **`.gitignore`** (add/add — union both) and **`README.md`** (content). `web/` and `supabase/` vs the daemon directory are disjoint — no code conflicts.
- Decoupling rule: the daemon (`/daemon` home, on the other branch) must stay free of UI/business logic/LLM keys; this branch owns `/web` + `/supabase`. Neither side should import from the other — they talk only through the Supabase tables (`messages` in, `outbox` out).