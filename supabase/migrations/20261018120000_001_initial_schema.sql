-- Tap-to-Chat WhatsApp Triage CRM — Module 1: initial schema + triage webhook
-- Target: Supabase (PostgreSQL 15+)
-- Conventions: enums implemented as native Postgres ENUM types (typed, self-documenting);
--              see supabase/README.md for RLS model and webhook secret configuration.

-- ---------------------------------------------------------------------------
-- Extensions
-- ---------------------------------------------------------------------------
-- pg_net: async HTTP from SQL. net.http_post queues the request and returns
-- immediately (bigint request id); failures do NOT abort the calling
-- transaction — errors land in net.http_response_queue / net._http_response.
create extension if not exists pg_net;

-- ---------------------------------------------------------------------------
-- Enums (native ENUM types)
-- ---------------------------------------------------------------------------
create type sender_role_enum as enum ('buyer','seller','tenant','landlord','co_broke_agent','unknown');
create type conversation_status_enum as enum ('unprocessed','action_needed','waiting_on_client','closed');
create type message_direction_enum as enum ('inbound','outbound');
create type triage_category_enum as enum ('schedule_viewing','request_document','co_broke_agent','price_negotiation','listing_inquiry','spam_admin');
create type triage_status_enum as enum ('pending_approval','approved','dismissed');
create type outbox_status_enum as enum ('pending','sent','failed');

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------
create table profiles (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique,                       -- public card lookup (/c/[slug])
  full_name text not null,
  cea_license text,
  agency text,
  whatsapp_phone text,
  listings_json jsonb not null default '[]'::jsonb
);

create table contacts (
  id uuid primary key default gen_random_uuid(),
  phone text not null unique,                      -- WhatsApp E.164 number
  display_name text,
  sender_role sender_role_enum not null default 'unknown',
  first_ref_tag text,                              -- which NFC card / listing referred them
  persona jsonb not null default '{}'::jsonb,      -- accumulated long-term client profiling
  created_at timestamptz not null default now()
);

create table conversations (
  id uuid primary key default gen_random_uuid(),
  contact_id uuid not null references contacts(id) on delete cascade,
  status conversation_status_enum not null default 'unprocessed',
  last_message_at timestamptz not null default now()
);

create table messages (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references conversations(id) on delete cascade,
  phone text not null,                             -- denormalised sender/recipient phone
  direction message_direction_enum not null,
  content text not null,
  wa_message_id text unique,                       -- idempotency: one row per WhatsApp message
  created_at timestamptz not null default now()
);

create table triage_records (
  id uuid primary key default gen_random_uuid(),
  message_id uuid not null unique references messages(id) on delete cascade,  -- one triage per message
  conversation_id uuid not null references conversations(id) on delete cascade,
  category triage_category_enum not null,
  urgency_score integer not null check (urgency_score between 1 and 5),
  extracted_entities jsonb not null default '{}'::jsonb,
  summary text not null,
  recommended_action text,
  draft_reply text,
  status triage_status_enum not null default 'pending_approval',
  created_at timestamptz not null default now()
);

create table outbox (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references conversations(id) on delete cascade,
  to_phone text not null,
  message_text text not null,
  status outbox_status_enum not null default 'pending',
  error_log text,
  created_at timestamptz not null default now(),
  sent_at timestamptz
);

-- ---------------------------------------------------------------------------
-- Indexes (hot paths)
-- ---------------------------------------------------------------------------
-- conversation lookup by contact
create index conversations_contact_id_idx on conversations (contact_id);
-- messages by conversation, newest first (chat transcript rendering)
create index messages_conversation_created_idx on messages (conversation_id, created_at desc);
-- triage work queue: by status, then urgency
create index triage_records_status_urgency_idx on triage_records (status, urgency_score desc);
-- triage lookup by conversation
create index triage_records_conversation_idx on triage_records (conversation_id);
-- outbox dispatch polling
create index outbox_status_idx on outbox (status);
-- recent-contact ordering
create index contacts_created_at_idx on contacts (created_at desc);
-- idempotency lookups by wa_message_id are covered by the UNIQUE index above.

-- ---------------------------------------------------------------------------
-- RLS
-- ---------------------------------------------------------------------------
alter table profiles enable row level security;
alter table contacts enable row level security;
alter table conversations enable row level security;
alter table messages enable row level security;
alter table triage_records enable row level security;
alter table outbox enable row level security;

-- Public (anon) may read profiles — needed by the /c/[slug] NFC card.
create policy "public read profiles" on profiles
  for select using (true);

-- Single-agent MVP: the authenticated agent has full access to agent tables.
create policy "authenticated full profiles" on profiles
  for all to authenticated using (true) with check (true);
create policy "authenticated full contacts" on contacts
  for all to authenticated using (true) with check (true);
create policy "authenticated full conversations" on conversations
  for all to authenticated using (true) with check (true);
create policy "authenticated full messages" on messages
  for all to authenticated using (true) with check (true);
create policy "authenticated full triage_records" on triage_records
  for all to authenticated using (true) with check (true);
create policy "authenticated full outbox" on outbox
  for all to authenticated using (true) with check (true);

-- anon gets NO access to contacts/conversations/messages/triage_records/outbox.
-- service_role bypasses RLS by Supabase default (BYPASSRLS / service role policies).

-- ---------------------------------------------------------------------------
-- Triage webhook: AFTER INSERT on messages WHERE direction = 'inbound'
-- ---------------------------------------------------------------------------
-- Configuration (environment-specific, never hardcoded):
--   alter database postgres set app.triage_webhook_url = 'https://<project>.vercel.app/api/triage';
--   alter database postgres set app.triage_webhook_secret = '<secret>';
-- (see supabase/README.md; database-level GUCs persist across restarts)
create or replace function notify_triage_webhook()
returns trigger
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_url  text := current_setting('app.triage_webhook_url', true);
  v_sec  text := current_setting('app.triage_webhook_secret', true);
begin
  if v_url is null or v_url = '' then
    -- Not configured: do nothing rather than fail the insert.
    return new;
  end if;

  perform net.http_post(
    url     := v_url,
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-webhook-secret', coalesce(v_sec, '')
    ),
    body    := jsonb_build_object(
      'message_id',       new.id,
      'wa_message_id',    new.wa_message_id,
      'conversation_id',  new.conversation_id,
      'phone',            new.phone,
      'content',          new.content,
      'created_at',       new.created_at
    )
  );

  return new;
exception
  when others then
    -- pg_net is async and net.http_post itself queues the request, so this is
    -- already unlikely to fire; belt-and-braces: never break the message insert.
    return new;
end;
$$;

create trigger messages_inbound_triage_webhook
  after insert on messages
  for each row
  when (new.direction = 'inbound')
  execute function notify_triage_webhook();