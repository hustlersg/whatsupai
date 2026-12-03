import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";

/**
 * crm.db — the web instance's own SQLite store (web-owned; the daemon keeps
 * its whatsapp.db). Table names/columns mirror the Supabase schema
 * (supabase/migrations/20261018120000_001_initial_schema.sql) so an optional
 * future cloud-sync can map rows 1:1. JSON columns are stored as TEXT and
 * parsed at the repository boundary.
 *
 * The DB is opened lazily (first repository call) so `next build` never
 * touches the filesystem. better-sqlite3 is in Next.js 15's default
 * serverExternalPackages, so it is loaded natively, not bundled.
 */

export type ConversationStatus =
  | "unprocessed"
  | "action_needed"
  | "waiting_on_client"
  | "closed";

export type TriageStatus = "pending_approval" | "approved" | "dismissed" | "superseded";

export interface ContactRow {
  id: string;
  phone: string | null;
  display_name: string | null;
  sender_role: string;
  first_ref_tag: string | null;
  persona: Record<string, unknown>;
  created_at: string;
}

export interface ConversationRow {
  id: string;
  contact_id: string;
  status: ConversationStatus;
  last_message_at: string;
  created_at: string;
}

export interface TriageRow {
  id: string;
  message_id: string;
  conversation_id: string;
  category: string;
  urgency_score: number;
  extracted_entities: Record<string, unknown>;
  summary: string;
  recommended_action: string | null;
  draft_reply: string | null;
  draft_options: unknown[];
  raw_message: string | null;
  status: TriageStatus;
  created_at: string;
}

export interface OutboxRow {
  id: string;
  conversation_id: string;
  to_phone: string;
  message_text: string;
  status: "pending" | "sent" | "failed";
  error_log: string | null;
  created_at: string;
  sent_at: string | null;
}

/** One per-chat rolling mini-memory row (Stage 1 output; PLAN.md § chat_memory). */
export interface ChatMemoryRow {
  conversation_id: string;
  summary: string;
  facts: Record<string, string>;
  open_commitments: string;
  tone: string;
  custom_instructions: string;
  last_message_ts: number;
  updated_at: string;
}

function resolveDbPath(): string {
  if (process.env.CRM_DB_PATH) return process.env.CRM_DB_PATH;
  if (process.env.DATA_DIR) return path.join(process.env.DATA_DIR, "crm.db");
  return path.join(process.cwd(), ".data", "crm.db");
}

let db: Database.Database | null = null;

export function crmDb(): Database.Database {
  if (db) return db;
  const file = resolveDbPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const opened = new Database(file);
  opened.pragma("journal_mode = WAL");
  opened.pragma("busy_timeout = 5000");
  opened.pragma("wal_autocheckpoint = 1000");
  opened.pragma("journal_size_limit = 67108864");
  opened.pragma("foreign_keys = ON");
  opened.exec(SCHEMA);
  const memCols = opened.prepare("pragma table_info(chat_memory)").all() as { name: string }[];
  if (!memCols.some((c) => c.name === "custom_instructions")) {
    opened.exec("alter table chat_memory add column custom_instructions text not null default ''");
  }
  db = opened;
  return db;
}

const SCHEMA = `
create table if not exists contacts (
  id text primary key,
  phone text,
  display_name text,
  sender_role text not null default 'unknown',
  first_ref_tag text,
  persona_json text not null default '{}',
  created_at text not null
);

create table if not exists conversations (
  id text primary key,
  contact_id text not null references contacts(id) on delete cascade,
  status text not null default 'unprocessed'
    check (status in ('unprocessed','action_needed','waiting_on_client','closed')),
  last_message_at text not null,
  created_at text not null
);

create table if not exists triage_records (
  id text primary key,
  message_id text not null unique,
  conversation_id text not null references conversations(id) on delete cascade,
  category text not null,
  urgency_score integer not null check (urgency_score between 1 and 5),
  extracted_entities_json text not null default '{}',
  summary text not null,
  recommended_action text,
  draft_reply text,
  draft_options_json text not null default '[]',
  raw_message text,
  status text not null default 'pending_approval'
    check (status in ('pending_approval','approved','dismissed','superseded')),
  created_at text not null
);

create table if not exists outbox (
  id text primary key,
  conversation_id text not null references conversations(id) on delete cascade,
  to_phone text not null,
  message_text text not null,
  status text not null default 'pending' check (status in ('pending','sent','failed')),
  error_log text,
  created_at text not null,
  sent_at text
);

create table if not exists chat_memory (
  conversation_id text primary key references conversations(id) on delete cascade,
  summary text not null default '',
  facts_json text not null default '{}',
  open_commitments text not null default '',
  tone text not null default '',
  custom_instructions text not null default '',
  last_message_ts integer not null default 0,
  updated_at text not null
);

create table if not exists settings (
  key text primary key,
  value text not null,
  updated_at text not null
);

create table if not exists voice_transcripts (
  conversation_id text not null,
  message_id text not null,
  from_me integer not null default 0,
  transcript text not null,
  provider text not null,
  model text not null,
  created_at text not null,
  primary key (conversation_id, message_id, from_me)
);

create index if not exists idx_triage_status_urgency
  on triage_records (status, urgency_score desc);
create index if not exists idx_triage_conversation
  on triage_records (conversation_id);
create index if not exists idx_conversations_status_recent
  on conversations (status, last_message_at desc);
create index if not exists idx_outbox_status
  on outbox (status);
`;

// ---- Row mappers (JSON TEXT columns parsed here, once) ----

function parseJson(text: string | null | undefined): Record<string, unknown> {
  if (!text) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function parseJsonArray(text: string | null | undefined): unknown[] {
  if (!text) return [];
  try {
    const parsed: unknown = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

interface ContactSqlRow {
  id: string;
  phone: string | null;
  display_name: string | null;
  sender_role: string;
  first_ref_tag: string | null;
  persona_json: string;
  created_at: string;
}

interface TriageSqlRow {
  id: string;
  message_id: string;
  conversation_id: string;
  category: string;
  urgency_score: number;
  extracted_entities_json: string;
  summary: string;
  recommended_action: string | null;
  draft_reply: string | null;
  draft_options_json: string;
  raw_message: string | null;
  status: string;
  created_at: string;
}

interface ChatMemorySqlRow {
  conversation_id: string;
  summary: string;
  facts_json: string;
  open_commitments: string;
  tone: string;
  custom_instructions?: string;
  last_message_ts: number;
  updated_at: string;
}

function toContact(row: ContactSqlRow): ContactRow {
  return {
    id: row.id,
    phone: row.phone,
    display_name: row.display_name,
    sender_role: row.sender_role,
    first_ref_tag: row.first_ref_tag,
    persona: parseJson(row.persona_json),
    created_at: row.created_at,
  };
}

function toTriage(row: TriageSqlRow): TriageRow {
  return {
    id: row.id,
    message_id: row.message_id,
    conversation_id: row.conversation_id,
    category: row.category,
    urgency_score: row.urgency_score,
    extracted_entities: parseJson(row.extracted_entities_json),
    summary: row.summary,
    recommended_action: row.recommended_action,
    draft_reply: row.draft_reply,
    draft_options: parseJsonArray(row.draft_options_json),
    raw_message: row.raw_message,
    status: row.status as TriageStatus,
    created_at: row.created_at,
  };
}

/** Tolerant facts reader: coerces any parsed JSON object to a string record. */
function toFacts(parsed: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(parsed)
      .filter(([key]) => key.trim().length > 0)
      .map(([key, value]) => [key, value === null || value === undefined ? "" : String(value)]),
  );
}

// ---- Contacts & conversations ----

export interface UpsertContactInput {
  id: string;
  phone?: string | null;
  display_name?: string | null;
  sender_role?: string;
  first_ref_tag?: string | null;
  created_at: string;
}

/**
 * Insert-or-refresh a contact. On conflict only phone/first_ref_tag move and
 * `display_name` is filled in when missing (coalesce) — a null/undefined
 * display_name never clobbers an existing name (the triage worker persists a
 * push_name first; later callers without a name must keep it).
 */

export function upsertContact(input: UpsertContactInput): void {
  crmDb()
    .prepare(
      `insert into contacts (id, phone, display_name, sender_role, first_ref_tag, persona_json, created_at)
       values (@id, @phone, @display_name, @sender_role, @first_ref_tag, '{}', @created_at)
       on conflict(id) do update set
         phone = coalesce(excluded.phone, contacts.phone),
         display_name = coalesce(excluded.display_name, contacts.display_name),
         first_ref_tag = coalesce(excluded.first_ref_tag, contacts.first_ref_tag)`,
    )
    .run({
      id: input.id,
      phone: input.phone ?? null,
      display_name: input.display_name ?? null,
      sender_role: input.sender_role ?? "unknown",
      first_ref_tag: input.first_ref_tag ?? null,
      created_at: input.created_at,
    });
}

export function getContact(id: string): ContactRow | null {
  const row = crmDb().prepare("select * from contacts where id = ?").get(id) as
    | ContactSqlRow
    | undefined;
  return row ? toContact(row) : null;
}

export function listContacts(limit = 500): ContactRow[] {
  const rows = crmDb()
    .prepare("select * from contacts order by created_at desc limit ?")
    .all(limit) as ContactSqlRow[];
  return rows.map(toContact);
}

export interface UpsertConversationInput {
  id: string;
  contact_id: string;
  status?: ConversationStatus;
  last_message_at: string;
  created_at: string;
}

/**
 * Insert-or-refresh a conversation. On conflict only last_message_at moves
 * (forward only — the daemon's clock can be behind a just-approved card),
 * never the status: waiting_on_client / closed are durable decisions.
 */
export function upsertConversation(input: UpsertConversationInput): void {
  crmDb()
    .prepare(
      `insert into conversations (id, contact_id, status, last_message_at, created_at)
       values (@id, @contact_id, @status, @last_message_at, @created_at)
       on conflict(id) do update set
         last_message_at = case
           when excluded.last_message_at > conversations.last_message_at
           then excluded.last_message_at
           else conversations.last_message_at
         end`,
    )
    .run({
      id: input.id,
      contact_id: input.contact_id,
      status: input.status ?? "unprocessed",
      last_message_at: input.last_message_at,
      created_at: input.created_at,
    });
}

export function getConversation(id: string): ConversationRow | null {
  const row = crmDb().prepare("select * from conversations where id = ?").get(id) as
    | (Omit<ConversationRow, "status"> & { status: string })
    | undefined;
  return row ? (row as ConversationRow) : null;
}

export function listConversationsByStatus(statuses: string[], limit = 300): ConversationRow[] {
  const rows = crmDb()
    .prepare(
      `select * from conversations
       where status in (${statuses.map(() => "?").join(",")})
       order by last_message_at desc limit ?`,
    )
    .all(...statuses, limit) as (Omit<ConversationRow, "status"> & { status: string })[];
  return rows as ConversationRow[];
}

/**
 * Ensure the conversation row exists (self-referencing fallback contact when
 * no contact row was persisted yet), then set its status. Used by transitions
 * (approve → waiting_on_client, handle → closed) that must not fail when the
 * dashboard has not persisted the chat yet.
 */
export function setConversationStatus(
  id: string,
  status: ConversationStatus,
  opts?: { contactId?: string; lastMessageAt?: string },
): void {
  const now = new Date().toISOString();
  const contactId = opts?.contactId ?? id;
  const lastMessageAt = opts?.lastMessageAt ?? now;
  const database = crmDb();
  const tx = database.transaction(() => {
    // Fallback contact/conversation rows only — never clobber persisted names.
    database
      .prepare(
        `insert or ignore into contacts (id, phone, display_name, sender_role, first_ref_tag, persona_json, created_at)
         values (?, null, ?, 'unknown', null, '{}', ?)`,
      )
      .run(contactId, contactId, now);
    database
      .prepare(
        `insert into conversations (id, contact_id, status, last_message_at, created_at)
         values (?, ?, 'unprocessed', ?, ?)
         on conflict(id) do nothing`,
      )
      .run(id, contactId, lastMessageAt, now);
    database
      .prepare(
        "update conversations set status = ?, last_message_at = max(last_message_at, ?) where id = ?",
      )
      .run(status, lastMessageAt, id);
  });
  tx();
}

// ---- Triage records ----

export interface InsertTriageInput {
  id: string;
  message_id: string;
  conversation_id: string;
  category: string;
  urgency_score: number;
  extracted_entities?: Record<string, unknown>;
  summary: string;
  recommended_action?: string | null;
  draft_reply?: string | null;
  draft_options?: unknown[];
  raw_message?: string | null;
  created_at: string;
}

/** Idempotent insert (PK = id); returns false when the id already exists. */
export function insertTriageRecord(input: InsertTriageInput): boolean {
  const result = crmDb()
    .prepare(
      `insert or ignore into triage_records
         (id, message_id, conversation_id, category, urgency_score,
          extracted_entities_json, summary, recommended_action, draft_reply,
          draft_options_json, raw_message, status, created_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_approval', ?)`,
    )
    .run(
      input.id,
      input.message_id,
      input.conversation_id,
      input.category,
      input.urgency_score,
      JSON.stringify(input.extracted_entities ?? {}),
      input.summary,
      input.recommended_action ?? null,
      input.draft_reply ?? null,
      JSON.stringify(input.draft_options ?? []),
      input.raw_message ?? null,
      input.created_at,
    );
  return result.changes === 1;
}

export function hasTriageRecord(id: string): boolean {
  return Boolean(crmDb().prepare("select 1 from triage_records where id = ?").get(id));
}

export function getTriageRecord(id: string): TriageRow | null {
  const row = crmDb().prepare("select * from triage_records where id = ?").get(id) as
    | TriageSqlRow
    | undefined;
  return row ? toTriage(row) : null;
}

export function listTriageByStatus(statuses: string[], limit = 300): TriageRow[] {
  const rows = crmDb()
    .prepare(
      `select * from triage_records
       where status in (${statuses.map(() => "?").join(",")})
       order by created_at desc limit ?`,
    )
    .all(...statuses, limit) as TriageSqlRow[];
  return rows.map(toTriage);
}

/** A newer inbound message arrived — older pending drafts for this chat lose their slot. */
export function supersedePendingForConversation(conversationId: string): void {
  crmDb()
    .prepare(
      `update triage_records set status = 'superseded'
       where conversation_id = ? and status = 'pending_approval'`,
    )
    .run(conversationId);
}

/**
 * Persist a triaged inbound message in ONE transaction:
 * 1. duplicate guard on `id` OR `message_id` → returns false, touches nothing
 *    (the caller's single-flight lock plus this guard make LLM work idempotent);
 * 2. fallback contact + conversation rows when missing (self-referencing ids,
 *    never clobbering an existing contact name);
 * 3. supersede older pending drafts for the chat (the client moved on);
 * 4. insert the new record as `pending_approval`;
 * 5. conversation → `action_needed`, `last_message_at` moves forward only.
 * Returns true when the record was inserted by this call.
 */
export function recordInboundTriageAtomic(input: InsertTriageInput): boolean {
  const now = new Date().toISOString();
  const database = crmDb();
  const tx = database.transaction((): boolean => {
    const dupe = database
      .prepare("select 1 from triage_records where id = ? or message_id = ?")
      .get(input.id, input.message_id);
    if (dupe) return false;

    database
      .prepare(
        `insert or ignore into contacts
           (id, phone, display_name, sender_role, first_ref_tag, persona_json, created_at)
         values (?, null, ?, 'unknown', null, '{}', ?)`,
      )
      .run(input.conversation_id, input.conversation_id, now);
    database
      .prepare(
        `insert or ignore into conversations
           (id, contact_id, status, last_message_at, created_at)
         values (?, ?, 'unprocessed', ?, ?)`,
      )
      .run(input.conversation_id, input.conversation_id, input.created_at, now);

    supersedePendingForConversation(input.conversation_id);

    database
      .prepare(
        `insert into triage_records
           (id, message_id, conversation_id, category, urgency_score,
            extracted_entities_json, summary, recommended_action, draft_reply,
            draft_options_json, raw_message, status, created_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_approval', ?)`,
      )
      .run(
        input.id,
        input.message_id,
        input.conversation_id,
        input.category,
        input.urgency_score,
        JSON.stringify(input.extracted_entities ?? {}),
        input.summary,
        input.recommended_action ?? null,
        input.draft_reply ?? null,
        JSON.stringify(input.draft_options ?? []),
        input.raw_message ?? null,
        input.created_at,
      );

    database
      .prepare(
        `update conversations
         set status = 'action_needed', last_message_at = max(last_message_at, ?)
         where id = ?`,
      )
      .run(input.created_at, input.conversation_id);

    return true;
  });
  return tx();
}

/**
 * Persist a regenerated triage result (triggered manually from the drawer after
 * updating instance context, memory notes, or API keys). Updates an existing
 * row for `targetTriageId` or `message_id` in place (respecting the UNIQUE
 * `message_id` constraint) or inserts a fresh `pending_approval` row, and
 * returns the persisted `TriageRow`.
 */
export function upsertRegeneratedTriageAtomic(
  input: InsertTriageInput & { targetTriageId?: string },
): TriageRow {
  const now = new Date().toISOString();
  const database = crmDb();
  const tx = database.transaction((): TriageRow => {
    database
      .prepare(
        `insert or ignore into contacts
           (id, phone, display_name, sender_role, first_ref_tag, persona_json, created_at)
         values (?, null, ?, 'unknown', null, '{}', ?)`,
      )
      .run(input.conversation_id, input.conversation_id, now);
    database
      .prepare(
        `insert or ignore into conversations
           (id, contact_id, status, last_message_at, created_at)
         values (?, ?, 'unprocessed', ?, ?)`,
      )
      .run(input.conversation_id, input.conversation_id, input.created_at, now);

    const existingByMsg = database
      .prepare("select id from triage_records where message_id = ?")
      .get(input.message_id) as { id: string } | undefined;
    const existingByTarget = input.targetTriageId
      ? (database
          .prepare("select id from triage_records where id = ? and conversation_id = ?")
          .get(input.targetTriageId, input.conversation_id) as { id: string } | undefined)
      : undefined;

    const activeId = existingByMsg?.id ?? existingByTarget?.id ?? input.id;

    database
      .prepare(
        `update triage_records set status = 'superseded'
         where conversation_id = ? and status = 'pending_approval' and id != ?`,
      )
      .run(input.conversation_id, activeId);

    if (existingByMsg || existingByTarget) {
      database
        .prepare(
          `update triage_records
           set category = ?,
               urgency_score = ?,
               extracted_entities_json = ?,
               summary = ?,
               recommended_action = ?,
               draft_reply = ?,
               draft_options_json = ?,
               raw_message = ?,
               status = 'pending_approval'
           where id = ?`,
        )
        .run(
          input.category,
          input.urgency_score,
          JSON.stringify(input.extracted_entities ?? {}),
          input.summary,
          input.recommended_action ?? null,
          input.draft_reply ?? null,
          JSON.stringify(input.draft_options ?? []),
          input.raw_message ?? null,
          activeId,
        );
    } else {
      database
        .prepare(
          `insert into triage_records
             (id, message_id, conversation_id, category, urgency_score,
              extracted_entities_json, summary, recommended_action, draft_reply,
              draft_options_json, raw_message, status, created_at)
           values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_approval', ?)`,
        )
        .run(
          activeId,
          input.message_id,
          input.conversation_id,
          input.category,
          input.urgency_score,
          JSON.stringify(input.extracted_entities ?? {}),
          input.summary,
          input.recommended_action ?? null,
          input.draft_reply ?? null,
          JSON.stringify(input.draft_options ?? []),
          input.raw_message ?? null,
          input.created_at,
        );
    }

    database
      .prepare(
        `update conversations
         set status = 'action_needed', last_message_at = max(last_message_at, ?)
         where id = ?`,
      )
      .run(input.created_at, input.conversation_id);

    return getTriageRecord(activeId)!;
  });
  return tx();
}

/**
 * Reconcile an outbound (agent-sent) WhatsApp message: any pending draft for
 * this chat whose slot the reply consumed becomes `superseded`, and the
 * conversation moves to `waiting_on_client` (never clobbering `closed`).
 * `created_at <= messageIso` keeps a draft drafted AFTER the send from being
 * wrongly superseded. Returns true when any triage record or conversation
 * status changed.
 */
export function reconcileOutboundMessage(
  conversationId: string,
  messageIso: string,
): boolean {
  const database = crmDb();
  const tx = database.transaction((): boolean => {
    const supersedeResult = database
      .prepare(
        `update triage_records set status = 'superseded'
         where conversation_id = ? and status = 'pending_approval' and created_at <= ?`,
      )
      .run(conversationId, messageIso);
    const superseded = supersedeResult.changes > 0;

    const conv = database
      .prepare("select status from conversations where id = ?")
      .get(conversationId) as { status: string } | undefined;
    if (!conv || conv.status === "closed") return superseded;
    if (!superseded && conv.status !== "unprocessed" && conv.status !== "action_needed") {
      return false;
    }

    database
      .prepare(
        `update conversations
         set status = 'waiting_on_client', last_message_at = max(last_message_at, ?)
         where id = ?`,
      )
      .run(messageIso, conversationId);
    return true;
  });
  return tx();
}

// ---- Atomic transitions (compare-and-set guards) ----

/**
 * Approve with a compare-and-set guard. Runs in one transaction:
 * 1. `update triage_records set status='approved' where id=? and status='pending_approval'`
 *    — changes===1 means we won the race; 0 means another path already
 *    processed the record (approved/dismissed/superseded).
 * 2. outbox row → sent (the send itself already succeeded).
 * 3. conversation → waiting_on_client.
 * Returns "approved" or "conflict"; the caller answers 200 or 409.
 */
export function approveTriageAtomic(
  triageId: string,
  outboxId: string,
  conversationId: string,
): "approved" | "conflict" {
  const now = new Date().toISOString();
  const database = crmDb();
  const tx = database.transaction((): "approved" | "conflict" => {
    const result = database
      .prepare(
        "update triage_records set status = 'approved' where id = ? and status = 'pending_approval'",
      )
      .run(triageId);
    database
      .prepare("update outbox set status = 'sent', sent_at = ? where id = ?")
      .run(now, outboxId);
    setConversationStatus(conversationId, "waiting_on_client", { contactId: conversationId, lastMessageAt: now });
    return result.changes === 1 ? "approved" : "conflict";
  });
  return tx();
}

/**
 * Dismiss with the same compare-and-set guard. Returns true when this call
 * flipped the record; false when it was already processed (→ 409 upstream).
 */
export function dismissTriageAtomic(triageId: string): boolean {
  const result = crmDb()
    .prepare(
      "update triage_records set status = 'dismissed' where id = ? and status = 'pending_approval'",
    )
    .run(triageId);
  return result.changes === 1;
}

/**
 * Mark Handled: conversation → closed and every still-pending draft for it →
 * dismissed (leaves Action Needed; the conversation moves to Scheduled/Handled).
 * Creates the conversation row when it was never persisted.
 */
export function handleConversationClosed(
  conversationId: string,
  opts?: { contactId?: string },
): void {
  setConversationStatus(conversationId, "closed", { contactId: opts?.contactId ?? conversationId });
  crmDb()
    .prepare(
      `update triage_records set status = 'dismissed'
       where conversation_id = ? and status = 'pending_approval'`,
    )
    .run(conversationId);
}

// ---- Outbox ----

export interface InsertOutboxInput {
  conversation_id: string;
  to_phone: string;
  message_text: string;
}

/** Queue the reply BEFORE sending (outbox-first rule). Returns the row id. */
export function insertOutbox(input: InsertOutboxInput): string {
  const id = randomUUID();
  const now = new Date().toISOString();
  const database = crmDb();
  const tx = database.transaction(() => {
    // Ensure FK parent rows exist for group/broadcast/unswept All Chats sends
    // without clobbering existing contact names or conversation statuses.
    database
      .prepare(
        `insert or ignore into contacts (id, phone, display_name, sender_role, first_ref_tag, persona_json, created_at)
         values (?, null, ?, 'unknown', null, '{}', ?)`,
      )
      .run(input.conversation_id, input.conversation_id, now);
    database
      .prepare(
        `insert or ignore into conversations (id, contact_id, status, last_message_at, created_at)
         values (?, ?, 'unprocessed', ?, ?)`,
      )
      .run(input.conversation_id, input.conversation_id, now, now);
    database
      .prepare(
        `insert into outbox (id, conversation_id, to_phone, message_text, status, created_at)
         values (?, ?, ?, ?, 'pending', ?)`,
      )
      .run(id, input.conversation_id, input.to_phone, input.message_text, now);
  });
  tx();
  return id;
}

export function markOutboxSent(id: string): void {
  crmDb()
    .prepare("update outbox set status = 'sent', sent_at = ? where id = ?")
    .run(new Date().toISOString(), id);
}

export function markOutboxFailed(id: string, errorLog: string): void {
  crmDb()
    .prepare("update outbox set status = 'failed', error_log = ? where id = ?")
    .run(errorLog.slice(0, 2000), id);
}

export function getOutboxRow(id: string): OutboxRow | null {
  return (crmDb().prepare("select * from outbox where id = ?").get(id) as OutboxRow | undefined) ?? null;
}

// ---- Chat memory (Stage 1 per-chat rolling mini-memory) ----

function toChatMemory(row: ChatMemorySqlRow): ChatMemoryRow {
  return {
    conversation_id: row.conversation_id,
    summary: row.summary,
    facts: toFacts(parseJson(row.facts_json)),
    open_commitments: row.open_commitments,
    tone: row.tone,
    custom_instructions: row.custom_instructions ?? "",
    last_message_ts: row.last_message_ts,
    updated_at: row.updated_at,
  };
}

export function getChatMemory(conversationId: string): ChatMemoryRow | null {
  const row = crmDb()
    .prepare("select * from chat_memory where conversation_id = ?")
    .get(conversationId) as ChatMemorySqlRow | undefined;
  return row ? toChatMemory(row) : null;
}

export function listChatMemories(): ChatMemoryRow[] {
  const rows = crmDb()
    .prepare("select * from chat_memory order by updated_at desc")
    .all() as ChatMemorySqlRow[];
  return rows.map(toChatMemory);
}

export interface UpsertChatMemoryInput {
  conversation_id: string;
  summary: string;
  facts: Record<string, string>;
  open_commitments: string;
  tone: string;
  last_message_ts: number;
}

/**
 * Persist a Stage 1 memory update. In one transaction:
 * 1. fallback contact + conversation rows when missing (insert or ignore —
 *    never clobbers an existing contact name or conversation status);
 * 2. upsert the memory row, moving `last_message_ts` FORWARD ONLY
 *    (`max(existing, excluded)`) — a clock-skewed message can never rewind
 *    the incremental-memory watermark and re-process old messages.
 */
export function upsertChatMemory(input: UpsertChatMemoryInput): ChatMemoryRow {
  const now = new Date().toISOString();
  const database = crmDb();
  const tx = database.transaction(() => {
    database
      .prepare(
        `insert or ignore into contacts
           (id, phone, display_name, sender_role, first_ref_tag, persona_json, created_at)
         values (?, null, ?, 'unknown', null, '{}', ?)`,
      )
      .run(input.conversation_id, input.conversation_id, now);
    database
      .prepare(
        `insert or ignore into conversations
           (id, contact_id, status, last_message_at, created_at)
         values (?, ?, 'unprocessed', ?, ?)`,
      )
      .run(input.conversation_id, input.conversation_id, now, now);
    database
      .prepare(
        `insert into chat_memory
           (conversation_id, summary, facts_json, open_commitments, tone, last_message_ts, updated_at)
         values (?, ?, ?, ?, ?, ?, ?)
         on conflict(conversation_id) do update set
           summary = excluded.summary,
           facts_json = excluded.facts_json,
           open_commitments = excluded.open_commitments,
           tone = excluded.tone,
           last_message_ts = max(chat_memory.last_message_ts, excluded.last_message_ts),
           updated_at = excluded.updated_at`,
      )
      .run(
        input.conversation_id,
        input.summary,
        JSON.stringify(input.facts ?? {}),
        input.open_commitments,
        input.tone,
        input.last_message_ts,
        now,
      );
  });
  tx();
  const row = getChatMemory(input.conversation_id);
  if (!row) throw new Error(`chat_memory upsert failed for ${input.conversation_id}`);
  return row;
}

/**
 * Human drawer edit (manual memory notes). Merges ONLY the provided fields
 * over the existing row and creates the row (with fallback contact +
 * conversation, `last_message_ts` = 0) when missing. `last_message_ts` is
 * deliberately NEVER moved here — a human edit must not skip future inbound
 * messages (watermark jumped ahead) nor re-process old ones (rewound).
 */
export function updateChatMemoryNotes(
  conversationId: string,
  patch: {
    summary?: string;
    facts?: Record<string, string>;
    open_commitments?: string;
    tone?: string;
    custom_instructions?: string;
  },
): ChatMemoryRow {
  const now = new Date().toISOString();
  const database = crmDb();
  const tx = database.transaction((): ChatMemoryRow => {
    database
      .prepare(
        `insert or ignore into contacts
           (id, phone, display_name, sender_role, first_ref_tag, persona_json, created_at)
         values (?, null, ?, 'unknown', null, '{}', ?)`,
      )
      .run(conversationId, conversationId, now);
    database
      .prepare(
        `insert or ignore into conversations
           (id, contact_id, status, last_message_at, created_at)
         values (?, ?, 'unprocessed', ?, ?)`,
      )
      .run(conversationId, conversationId, now, now);
    const existing = getChatMemory(conversationId);
    const summary = patch.summary ?? existing?.summary ?? "";
    const facts = patch.facts ?? existing?.facts ?? {};
    const openCommitments = patch.open_commitments ?? existing?.open_commitments ?? "";
    const tone = patch.tone ?? existing?.tone ?? "";
    const customInstructions = patch.custom_instructions ?? existing?.custom_instructions ?? "";
    database
      .prepare(
        `insert into chat_memory
           (conversation_id, summary, facts_json, open_commitments, tone, custom_instructions, last_message_ts, updated_at)
         values (?, ?, ?, ?, ?, ?, ?, ?)
         on conflict(conversation_id) do update set
           summary = excluded.summary,
           facts_json = excluded.facts_json,
           open_commitments = excluded.open_commitments,
           tone = excluded.tone,
           custom_instructions = excluded.custom_instructions,
           updated_at = excluded.updated_at`,
      )
      .run(
        conversationId,
        summary,
        JSON.stringify(facts),
        openCommitments,
        tone,
        customInstructions,
        existing?.last_message_ts ?? 0,
        now,
      );
    const row = getChatMemory(conversationId);
    if (!row) throw new Error(`chat_memory update failed for ${conversationId}`);
    return row;
  });
  return tx();
}

// ---- Settings (key/value store backing the multi-instance LLM router) ----

/** Read one setting; null when absent. Never throws on missing key. */
export function getSetting(key: string): string | null {
  const row = crmDb()
    .prepare("select value from settings where key = ?")
    .get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

/** Upsert one setting (insert or update, refreshing updated_at). */
export function setSetting(key: string, value: string): void {
  crmDb()
    .prepare(
      `insert into settings (key, value, updated_at) values (?, ?, ?)
       on conflict(key) do update set value = excluded.value, updated_at = excluded.updated_at`,
    )
    .run(key, value, new Date().toISOString());
}

export function deleteSetting(key: string): void {
  crmDb().prepare("delete from settings where key = ?").run(key);
}

/** All settings as a plain record (empty object when the table is empty). */
export function getAllSettings(): Record<string, string> {
  const rows = crmDb()
    .prepare("select key, value from settings")
    .all() as { key: string; value: string }[];
  return Object.fromEntries(rows.map((r) => [r.key, r.value]));
}

/** Upsert many settings in one transaction (atomic batch). */
export function setSettings(entries: Record<string, string>): void {
  if (Object.keys(entries).length === 0) return;
  const database = crmDb();
  database.transaction(() => {
    for (const [key, value] of Object.entries(entries)) setSetting(key, value);
  })();
}

// ---- Voice note ASR transcripts (persisted beyond 7-day audio retention) ----

export interface VoiceTranscriptRow {
  conversation_id: string;
  message_id: string;
  from_me: number;
  transcript: string;
  provider: string;
  model: string;
  created_at: string;
}

export function getVoiceTranscript(
  conversationId: string,
  messageId: string,
  fromMe: number,
): VoiceTranscriptRow | null {
  const row = crmDb()
    .prepare(
      "select * from voice_transcripts where conversation_id = ? and message_id = ? and from_me = ?",
    )
    .get(conversationId, messageId, fromMe ? 1 : 0) as VoiceTranscriptRow | undefined;
  return row ?? null;
}

export function listVoiceTranscripts(conversationId: string): VoiceTranscriptRow[] {
  return crmDb()
    .prepare("select * from voice_transcripts where conversation_id = ?")
    .all(conversationId) as VoiceTranscriptRow[];
}

export function upsertVoiceTranscript(input: {
  conversation_id: string;
  message_id: string;
  from_me: number;
  transcript: string;
  provider: string;
  model: string;
}): VoiceTranscriptRow {
  const now = new Date().toISOString();
  const fromMe = input.from_me ? 1 : 0;
  crmDb()
    .prepare(
      `insert into voice_transcripts
         (conversation_id, message_id, from_me, transcript, provider, model, created_at)
       values (?, ?, ?, ?, ?, ?, ?)
       on conflict(conversation_id, message_id, from_me) do update set
         transcript = excluded.transcript,
         provider = excluded.provider,
         model = excluded.model,
         created_at = excluded.created_at`,
    )
    .run(
      input.conversation_id,
      input.message_id,
      fromMe,
      input.transcript,
      input.provider,
      input.model,
      now,
    );
  return getVoiceTranscript(input.conversation_id, input.message_id, fromMe)!;
}
