# Supabase — Tap-to-Chat CRM (Module 1)

## Apply the migration

Via Supabase Dashboard → SQL Editor: paste `migrations/20261018120000_001_initial_schema.sql` and run it on a fresh project.
Or with the Supabase CLI (linked project):

```bash
supabase link --project-ref <ref>
supabase db push
```

## Schema

Six tables: `profiles`, `contacts`, `conversations`, `messages`, `triage_records`, `outbox`. Enum-like columns use native Postgres ENUM types (`sender_role_enum`, `conversation_status_enum`, `message_direction_enum`, `triage_category_enum`, `triage_status_enum`, `outbox_status_enum`) — chosen over CHECK constraints for self-documentation; values per PLAN.md §Database schema (Module 1).

Idempotency / uniqueness: `messages.wa_message_id` UNIQUE, `triage_records.message_id` UNIQUE, `profiles.slug` UNIQUE, `contacts.phone` UNIQUE.

## RLS model

- RLS enabled on all six tables.
- **anon (public):** SELECT on `profiles` only — required by the `/c/[slug]` NFC card.
- **authenticated:** full access to all six tables (single-agent MVP; the one agent).
- **service_role** (daemon / API server / edge functions with the service key): bypasses RLS by Supabase default.

## Triage webhook configuration

An AFTER INSERT trigger on `messages` (`WHEN new.direction = 'inbound'`) calls `net.http_post` (pg_net) to the Vercel triage endpoint with header `x-webhook-secret`. URL and secret are read from database-level GUCs, so no SQL edits per environment. Set them once after applying the migration (Dashboard → SQL Editor), replacing placeholders:

```sql
alter database postgres set app.triage_webhook_url = 'https://YOUR-VERCEL-APP.vercel.app/api/triage';
alter database postgres set app.triage_webhook_secret = 'YOUR_WEBHOOK_SECRET';
```

Notes:
- `alter database ... set` persists across restarts; new connections pick it up.
- If the URL GUC is unset, the trigger is a no-op (inserts still succeed).
- The secret is sent as the `x-webhook-secret` header; the Vercel endpoint must compare it to its own env var.

## pg_net failure semantics

`net.http_post` queues the request asynchronously and returns immediately; the HTTP call happens after commit outside the transaction. Consequently, a webhook/network failure **cannot roll back or fail the message insert** — the trigger additionally swallows any unexpected exception (`EXCEPTION WHEN others` returns `new`). Delivery status is visible in `net._http_response`. There is no built-in retry; the triage endpoint should treat `wa_message_id` idempotently and the webhook can be replayed by re-posting.