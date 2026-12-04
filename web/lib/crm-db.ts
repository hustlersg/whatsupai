import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import {
  type BoardColumnId,
  type BoardStateSnapshot,
  conversationColumn,
  projectBoardColumns,
} from "@/lib/board-projection";
import type { ShadowDecisionSummary } from "@/lib/dashboard";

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

/**
 * Persisted manual Kanban board state for one conversation (K2a). `moved_at`
 * is the timestamp of the last manual move / state-advancing event; inbound
 * triage rows or outbound messages strictly AFTER it win back the conversation
 * (replay-safe moves). `board_version` increments on EVERY transition and
 * compare-and-set fences optimistic UI moves (POST /api/board/move).
 */
export interface BoardStateRow {
  conversation_id: string;
  manual_column: BoardColumnId;
  moved_at: string;
  board_version: number;
  manual_triage_id: string | null;
  auto_draft_from_version: number | null;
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
  // K1 replay safety: `outbox.triage_id` is defense-in-depth against duplicate
  // sends. Pre-existing DBs migrate idempotently (pragma check → alter).
  const outboxCols = opened.prepare("pragma table_info(outbox)").all() as { name: string }[];
  if (!outboxCols.some((c) => c.name === "triage_id")) {
    opened.exec("alter table outbox add column triage_id text");
  }
  opened.exec("create index if not exists idx_outbox_triage_id on outbox (triage_id)");
  // K2d Undo-vs-auto-draft race safety: tracks the base board_version an
  // auto-draft advanced from so Undo arriving after commit (before response)
  // still succeeds while unrelated moves still 409.
  const boardCols = opened
    .prepare("pragma table_info(conversation_board_state)")
    .all() as { name: string }[];
  if (!boardCols.some((c) => c.name === "auto_draft_from_version")) {
    opened.exec("alter table conversation_board_state add column auto_draft_from_version integer");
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
  sent_at text,
  triage_id text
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

create table if not exists conversation_board_state (
  conversation_id text primary key references conversations(id) on delete cascade,
  manual_column text not null check (manual_column in ('action','pending','handled','dismissed')),
  moved_at text not null,
  board_version integer not null default 1,
  manual_triage_id text,
  auto_draft_from_version integer,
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

-- K3 shadow-mode spam/decision receipts: one per (message, criteria, model).
-- Advisory ONLY — never read by column placement, never hides a card.
create table if not exists triage_shadow_decisions (
  id text primary key,
  message_id text not null,
  conversation_id text not null references conversations(id) on delete cascade,
  criteria_version text not null,
  model text not null,
  source text not null,
  is_spam_prob real,
  needs_attention_prob real,
  disposition text,
  disposition_confidence real,
  stage2_category text,
  stage2_urgency integer,
  disagrees_with_stage2 integer not null default 0,
  error_code text,
  raw_json text not null default '{}',
  created_at text not null,
  unique(message_id, criteria_version, model)
);

create index if not exists idx_triage_status_urgency
  on triage_records (status, urgency_score desc);
create index if not exists idx_triage_conversation
  on triage_records (conversation_id);
create index if not exists idx_conversations_status_recent
  on conversations (status, last_message_at desc);
create index if not exists idx_outbox_status
  on outbox (status);
create index if not exists idx_shadow_decisions_conversation
  on triage_shadow_decisions (conversation_id, created_at desc);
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

interface BoardStateSqlRow {
  conversation_id: string;
  manual_column: string;
  moved_at: string;
  board_version: number;
  manual_triage_id: string | null;
  auto_draft_from_version?: number | null;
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

function toBoardState(row: BoardStateSqlRow): BoardStateRow {
  return {
    conversation_id: row.conversation_id,
    manual_column: row.manual_column as BoardColumnId,
    moved_at: row.moved_at,
    board_version: row.board_version,
    manual_triage_id: row.manual_triage_id,
    auto_draft_from_version: row.auto_draft_from_version ?? null,
    updated_at: row.updated_at,
  };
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
 * Board-eligible conversations for `projectBoardColumns`: includes every
 * conversation with an active/handled status, a manual board state, or a
 * pending/dismissed triage record so newer `unprocessed` chats can never crowd
 * active drafts or moved cards off the board.
 */
export function listBoardConversations(): ConversationRow[] {
  const rows = crmDb()
    .prepare(
      `select * from conversations
       where status in ('action_needed', 'waiting_on_client', 'closed')
          or id in (select conversation_id from conversation_board_state)
          or id in (
            select conversation_id from triage_records
            where status in ('pending_approval', 'dismissed')
          )
       order by last_message_at desc`,
    )
    .all() as (Omit<ConversationRow, "status"> & { status: string })[];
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

/**
 * Board feed for the single-column projection (K1): the LATEST triage record
 * per conversation (any status) plus every active `pending_approval` row, so
 * the dashboard never truncates dismissed history nor duplicates a
 * conversation that owns several dismissed records.
 */
export function listLatestTriagePerConversation(): TriageRow[] {
  const rows = crmDb()
    .prepare(
      `select * from triage_records
       where status = 'pending_approval'
          or id in (
            select id from (
              select id,
                     row_number() over (
                       partition by conversation_id
                       order by created_at desc, id desc
                     ) as rn
              from triage_records
            ) ranked
            where ranked.rn = 1
          )
       order by created_at desc`,
    )
    .all() as TriageSqlRow[];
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
 *
 * Board-aware (K2a): when a manual board state exists and the inbound message
 * is NOT newer than `moved_at` (a stale catch-up triage), the row is recorded
 * as historical `superseded` and neither the conversation status nor the
 * manual board state is touched — a manual move to handled/dismissed is never
 * undone by an older message. A genuinely NEWER message wins the conversation
 * back into Action Needed and advances the board state.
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

    const boardRow = database
      .prepare("select * from conversation_board_state where conversation_id = ?")
      .get(input.conversation_id) as BoardStateSqlRow | undefined;
    const staleCatchUp = Boolean(boardRow && input.created_at <= boardRow.moved_at);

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

    if (staleCatchUp) {
      // Manual board move wins over this older message: insert the catch-up
      // triage as historical `superseded` without superseding newer drafts,
      // flipping the conversation status, or rewinding the board state.
      database
        .prepare(
          `insert into triage_records
             (id, message_id, conversation_id, category, urgency_score,
              extracted_entities_json, summary, recommended_action, draft_reply,
              draft_options_json, raw_message, status, created_at)
           values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'superseded', ?)`,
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
      return true;
    }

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

    // Always advance conversation_board_state (even on the first inbound
    // triage) so board_version increments monotonically and stale clients at
    // version 0 cannot bypass CAS.
    upsertBoardStateRow(database, input.conversation_id, "action", input.created_at, input.id);

    return true;
  });
  return tx();
}

/**
 * Persist a regenerated triage result (triggered manually from the drawer after
 * updating instance context, memory notes, or API keys). Replay-safe (K1):
 * a row that already left `pending_approval` (approved / dismissed /
 * superseded) is a historical decision and is NEVER mutated back —
 * regeneration reuses the conversation's existing `pending_approval` working
 * row in place, or inserts a fresh synthetic reopen row
 * (`id = "<conversation_id>|reopen|<uuid>"`, `created_at = now`) so reopened
 * drafts sort to the top and survive outbound-message sweeps.
 *
 * Board-aware (K2a/K2d): `expectedBoardVersion` compare-and-set fences the
 * write against concurrent board moves — a mismatch returns `null` WITHOUT
 * touching anything (the caller drops the stale generation, so Undo wins over
 * in-flight LLM work). On success the board state advances to
 * `manual_column = 'action'` with `board_version + 1`.
 */
export function upsertRegeneratedTriageAtomic(
  input: InsertTriageInput & { targetTriageId?: string; expectedBoardVersion?: number },
): TriageRow | null {
  const now = new Date().toISOString();
  const database = crmDb();
  const tx = database.transaction((): TriageRow | null => {
    const boardRow = database
      .prepare("select * from conversation_board_state where conversation_id = ?")
      .get(input.conversation_id) as BoardStateSqlRow | undefined;
    if (
      input.expectedBoardVersion !== undefined &&
      (boardRow?.board_version ?? 0) !== input.expectedBoardVersion
    ) {
      // Board moved concurrently (e.g. Undo) — drop the stale generation.
      return null;
    }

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
      .prepare("select id, status from triage_records where message_id = ?")
      .get(input.message_id) as { id: string; status: string } | undefined;
    const existingByTarget = input.targetTriageId
      ? (database
          .prepare("select id, status from triage_records where id = ? and conversation_id = ?")
          .get(input.targetTriageId, input.conversation_id) as {
          id: string;
          status: string;
        } | undefined)
      : undefined;

    /** Rewrite the triage content of one row WITHOUT touching its status. */
    const updateContent = (id: string): void => {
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
               raw_message = ?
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
          id,
        );
    };

    const matched = existingByMsg ?? existingByTarget;
    let activeId: string;

    if (matched && matched.status === "pending_approval") {
      // Normal regenerate: update the working row in place; older pending
      // drafts for this chat lose their slot.
      database
        .prepare(
          `update triage_records set status = 'superseded'
           where conversation_id = ? and status = 'pending_approval' and id != ?`,
        )
        .run(input.conversation_id, matched.id);
      updateContent(matched.id);
      activeId = matched.id;
    } else if (matched) {
      // Historical decision (approved / dismissed / superseded) — leave it
      // untouched. Reuse an existing pending working row for the chat when
      // one exists, otherwise insert a fresh synthetic reopen row.
      const reopenable = database
        .prepare(
          `select id from triage_records
           where conversation_id = ? and status = 'pending_approval'
           order by created_at desc, id desc limit 1`,
        )
        .get(input.conversation_id) as { id: string } | undefined;
      if (reopenable) {
        database
          .prepare(
            `update triage_records set status = 'superseded'
             where conversation_id = ? and status = 'pending_approval' and id != ?`,
          )
          .run(input.conversation_id, reopenable.id);
        updateContent(reopenable.id);
        activeId = reopenable.id;
      } else {
        const reopenUuid = randomUUID();
        activeId = `${input.conversation_id}|reopen|${reopenUuid}`;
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
            `reopen:${input.message_id}:${reopenUuid}`,
            input.conversation_id,
            input.category,
            input.urgency_score,
            JSON.stringify(input.extracted_entities ?? {}),
            input.summary,
            input.recommended_action ?? null,
            input.draft_reply ?? null,
            JSON.stringify(input.draft_options ?? []),
            input.raw_message ?? null,
            now,
          );
      }
    } else {
      // Nothing matched (never-triaged message): historical fresh-insert path.
      database
        .prepare(
          `update triage_records set status = 'superseded'
           where conversation_id = ? and status = 'pending_approval'`,
        )
        .run(input.conversation_id);
      activeId = input.id;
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

    upsertBoardStateRow(
      database,
      input.conversation_id,
      "action",
      now,
      activeId,
      input.expectedBoardVersion ?? null,
    );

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
 *
 * Board-aware (K2a): when a manual board state exists, an outbound message
 * at or BEFORE `moved_at` is a replayed/backfilled send and touches NOTHING —
 * board sweeps can never undo a manual move or reopen. A genuinely newer
 * outbound message wins the conversation into Pending on Recipient and
 * advances the board state (`manual_column = 'pending'`, `moved_at`,
 * `board_version + 1`).
 */
export function reconcileOutboundMessage(
  conversationId: string,
  messageIso: string,
): boolean {
  const now = new Date().toISOString();
  const database = crmDb();
  const tx = database.transaction((): boolean => {
    const boardRow = database
      .prepare("select * from conversation_board_state where conversation_id = ?")
      .get(conversationId) as BoardStateSqlRow | undefined;

    if (boardRow) {
      if (messageIso <= boardRow.moved_at) {
        // Replayed sweep of an outbound message the manual move already
        // accounted for — do NOT supersede drafts or revert the status.
        return false;
      }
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
      if (!conv) return superseded;
      // A strictly newer outbound message (messageIso > moved_at) overrides
      // any prior manual move — including Handled — into Pending on Recipient.
      database
        .prepare(
          `update conversations
           set status = 'waiting_on_client', last_message_at = max(last_message_at, ?)
           where id = ?`,
        )
        .run(messageIso, conversationId);
      upsertBoardStateRow(database, conversationId, "pending", messageIso, null);
      return true;
    }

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
    if (
      !superseded &&
      conv.status !== "unprocessed" &&
      conv.status !== "action_needed" &&
      conv.status !== "waiting_on_client"
    ) {
      return false;
    }

    database
      .prepare(
        `update conversations
         set status = 'waiting_on_client', last_message_at = max(last_message_at, ?)
         where id = ?`,
      )
      .run(messageIso, conversationId);
    upsertBoardStateRow(database, conversationId, "pending", messageIso, null);
    return true;
  });
  return tx();
}

// ---- Conversation board state (K2a manual Kanban moves) ----

export function getBoardState(conversationId: string): BoardStateRow | null {
  const row = crmDb()
    .prepare("select * from conversation_board_state where conversation_id = ?")
    .get(conversationId) as BoardStateSqlRow | undefined;
  return row ? toBoardState(row) : null;
}

export function listBoardStates(): BoardStateRow[] {
  const rows = crmDb()
    .prepare("select * from conversation_board_state")
    .all() as BoardStateSqlRow[];
  return rows.map(toBoardState);
}

/** Every triage record (any status) for one conversation, newest first. */
export function listTriageRecordsForConversation(conversationId: string): TriageRow[] {
  const rows = crmDb()
    .prepare(
      `select * from triage_records
       where conversation_id = ?
       order by created_at desc, id desc`,
    )
    .all(conversationId) as TriageSqlRow[];
  return rows.map(toTriage);
}

/**
 * Tx-scoped board-state upsert. `board_version` advances monotonically:
 * 1 on first insert, existing + 1 on conflict (compare-and-set base for
 * POST /api/board/move and the optimistic UI).
 */
function upsertBoardStateRow(
  database: Database.Database,
  conversationId: string,
  manualColumn: BoardColumnId,
  movedAt: string,
  manualTriageId?: string | null,
  autoDraftFromVersion?: number | null,
): void {
  database
    .prepare(
      `insert into conversation_board_state
         (conversation_id, manual_column, moved_at, board_version, manual_triage_id, auto_draft_from_version, updated_at)
       values (?, ?, ?, 1, ?, ?, ?)
       on conflict(conversation_id) do update set
         manual_column = excluded.manual_column,
         moved_at = excluded.moved_at,
         board_version = conversation_board_state.board_version + 1,
         manual_triage_id = excluded.manual_triage_id,
         auto_draft_from_version = excluded.auto_draft_from_version,
         updated_at = excluded.updated_at`,
    )
    .run(
      conversationId,
      manualColumn,
      movedAt,
      manualTriageId ?? null,
      autoDraftFromVersion ?? null,
      movedAt,
    );
}

/** Shape of one conversation row passed to the board projection. */
interface MoveProjectionConversation {
  id: string;
  status: string;
  last_message_at: string;
  contact: null;
  memory: null;
  boardState: BoardStateSnapshot | null;
}

/** The column currently holding a conversation's card, or null when unplaced. */
function columnOfCard(
  projection: ReturnType<typeof projectBoardColumns>,
  conversationId: string,
): BoardColumnId | null {
  return conversationColumn(projection, conversationId);
}

export interface MoveConversationOptions {
  /** Compare-and-set fence: 409 when the board moved since the caller saw it. */
  expectedVersion?: number;
  /** Undo source row (dismissed/superseded only — never `approved`) to restore. */
  restoreTriageId?: string;
  /** True ONLY for explicit Undo moves (allows matching auto_draft_from_version). */
  isUndo?: boolean;
}

export interface MoveConversationResult {
  ok: boolean;
  status: number;
  code?: string;
  message?: string;
  conversationId?: string;
  targetColumn?: BoardColumnId;
  /** Column the conversation's card occupied BEFORE the move (Undo target). */
  previousColumn?: BoardColumnId | null;
  /** Active `pending_approval` triage id before the move (Undo reference). */
  previousTriageId?: string | null;
  /** board_version AFTER the move — the next caller's expectedVersion. */
  boardVersion?: number;
  /** True when Action Needed has no active draft and the UI must regenerate. */
  needsDraft?: boolean;
  currentVersion?: number;
}

/**
 * Move one conversation to a Kanban column (K2a). NEVER sends a WhatsApp
 * message — this is a pure workflow-state transition persisted in one
 * transaction:
 * 1. resolve the conversation (or an orphan triage record → ensure rows);
 * 2. project the CURRENT card placement (previousColumn / previousTriageId);
 * 3. compare-and-set on `board_version` (409 version_conflict on a race);
 * 4. apply the column transition (supersede/dismiss drafts, flip status);
 * 5. upsert `conversation_board_state` with `board_version + 1`.
 */
export function moveConversation(
  conversationId: string,
  targetColumn: BoardColumnId,
  opts?: MoveConversationOptions,
): MoveConversationResult {
  const now = new Date().toISOString();
  const database = crmDb();
  const tx = database.transaction((): MoveConversationResult => {
    const existing = database
      .prepare("select * from conversations where id = ?")
      .get(conversationId) as ConversationRow | undefined;
    if (!existing) {
      const orphan = database
        .prepare(
          "select id from triage_records where conversation_id = ? limit 1",
        )
        .get(conversationId) as { id: string } | undefined;
      if (!orphan) {
        return { ok: false, status: 404, code: "not_found", message: "Conversation not found" };
      }
      // Orphan triage history: materialize fallback contact + conversation rows
      // so board state has an FK parent (never clobbers persisted names).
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
    }

    const boardRow = database
      .prepare("select * from conversation_board_state where conversation_id = ?")
      .get(conversationId) as BoardStateSqlRow | undefined;
    const boardState: BoardStateSnapshot | null = boardRow
      ? {
          manual_column: boardRow.manual_column as BoardColumnId,
          moved_at: boardRow.moved_at,
          board_version: boardRow.board_version,
        }
      : null;
    const currentVersion = boardState?.board_version ?? 0;
    const matchesAutoDraftBase =
      opts?.isUndo === true &&
      boardRow?.auto_draft_from_version !== null &&
      boardRow?.auto_draft_from_version !== undefined &&
      opts?.expectedVersion === boardRow.auto_draft_from_version;
    if (
      opts?.expectedVersion !== undefined &&
      currentVersion !== opts.expectedVersion &&
      !matchesAutoDraftBase
    ) {
      return {
        ok: false,
        status: 409,
        code: "version_conflict",
        currentVersion,
        message: "Board state changed concurrently — refresh and retry",
      };
    }

    // Project the CURRENT placement BEFORE any mutation (Undo target).
    const convNow = database
      .prepare("select * from conversations where id = ?")
      .get(conversationId) as ConversationRow;
    const triageRows = database
      .prepare(
        `select * from triage_records
         where conversation_id = ?
         order by created_at desc, id desc`,
      )
      .all(conversationId) as TriageSqlRow[];
    const triageRecords = triageRows.map(toTriage);
    const previousTriageId =
      triageRecords.find((r) => r.status === "pending_approval")?.id ?? null;
    const projectionConversation: MoveProjectionConversation = {
      id: convNow.id,
      status: convNow.status,
      last_message_at: convNow.last_message_at,
      contact: null,
      memory: null,
      boardState,
    };
    const previousColumn = columnOfCard(
      projectBoardColumns({
        conversations: [projectionConversation],
        triageRecords,
      }),
      conversationId,
    );

    let activePendingId: string | null = previousTriageId;
    let needsDraft = false;

    if (targetColumn === "pending") {
      database
        .prepare(
          `update triage_records set status = 'superseded'
           where conversation_id = ? and status = 'pending_approval'`,
        )
        .run(conversationId);
      database
        .prepare("update conversations set status = 'waiting_on_client' where id = ?")
        .run(conversationId);
      activePendingId = null;
    } else if (targetColumn === "handled") {
      database
        .prepare("update conversations set status = 'closed' where id = ?")
        .run(conversationId);
      database
        .prepare(
          `update triage_records set status = 'dismissed'
           where conversation_id = ? and status = 'pending_approval'`,
        )
        .run(conversationId);
      activePendingId = null;
    } else if (targetColumn === "dismissed") {
      database
        .prepare(
          `update triage_records set status = 'dismissed'
           where conversation_id = ? and status = 'pending_approval'`,
        )
        .run(conversationId);
      if (convNow.status === "action_needed" || convNow.status === "closed") {
        // Keep the conversation out of the handled column; the manual
        // 'dismissed' board state governs placement from here on.
        database
          .prepare("update conversations set status = 'unprocessed' where id = ?")
          .run(conversationId);
      }
      activePendingId = null;
    } else {
      // "action": reopen into Action Needed.
      database
        .prepare("update conversations set status = 'action_needed' where id = ?")
        .run(conversationId);
      if (!activePendingId && opts?.restoreTriageId) {
        const src = database
          .prepare("select * from triage_records where id = ? and conversation_id = ?")
          .get(opts.restoreTriageId, conversationId) as TriageSqlRow | undefined;
        const alreadySentOrInFlight = Boolean(
          database
            .prepare(
              "select 1 from outbox where triage_id = ? and status in ('sent', 'pending') limit 1",
            )
            .get(opts.restoreTriageId),
        );
        // NEVER resurrect an `approved` row OR any draft whose reply already
        // went out (or is mid-send) in outbox — only unsent dismissed/superseded
        // drafts restore, and only when no active draft already occupies the slot.
        if (
          src &&
          !alreadySentOrInFlight &&
          (src.status === "dismissed" || src.status === "superseded")
        ) {
          const reopenUuid = randomUUID();
          const reopenId = `${conversationId}|reopen|${reopenUuid}`;
          database
            .prepare(
              `insert into triage_records
                 (id, message_id, conversation_id, category, urgency_score,
                  extracted_entities_json, summary, recommended_action, draft_reply,
                  draft_options_json, raw_message, status, created_at)
               values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_approval', ?)`,
            )
            .run(
              reopenId,
              `reopen:${src.message_id}:${reopenUuid}`,
              conversationId,
              src.category,
              src.urgency_score,
              src.extracted_entities_json,
              src.summary,
              src.recommended_action,
              src.draft_reply,
              src.draft_options_json,
              src.raw_message,
              now,
            );
          activePendingId = reopenId;
        } else {
          needsDraft = true;
        }
      } else if (!activePendingId) {
        // No active draft and nothing to restore — the UI must regenerate
        // (board_version-fenced, K2d). Never fabricate a fake draft here.
        needsDraft = true;
      }
    }

    upsertBoardStateRow(database, conversationId, targetColumn, now, activePendingId);

    return {
      ok: true,
      status: 200,
      conversationId,
      targetColumn,
      previousColumn,
      previousTriageId,
      boardVersion: currentVersion + 1,
      needsDraft,
    };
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
    // The WhatsApp send already succeeded before this transaction — always
    // record the outbox row as sent so replay/Undo guards see it even if a
    // concurrent move won the triage_records CAS.
    database
      .prepare("update outbox set status = 'sent', sent_at = ? where id = ?")
      .run(now, outboxId);
    const result = database
      .prepare(
        "update triage_records set status = 'approved' where id = ? and status = 'pending_approval'",
      )
      .run(triageId);
    if (result.changes !== 1) {
      // CAS lost — another path already consumed the record; leave its
      // conversation/board state to the winner while keeping outbox = 'sent'.
      return "conflict";
    }
    setConversationStatus(conversationId, "waiting_on_client", { contactId: conversationId, lastMessageAt: now });
    // K2a: an approval is a board transition too — Pending on Recipient.
    upsertBoardStateRow(database, conversationId, "pending", now, triageId);
    return "approved";
  });
  return tx();
}

/**
 * Dismiss with the same compare-and-set guard. Returns true when this call
 * flipped the record; false when it was already processed (→ 409 upstream).
 * K2a: a won dismissal also advances the board state (`dismissed`,
 * `board_version + 1`) in the same transaction.
 */
export function dismissTriageAtomic(triageId: string): boolean {
  const now = new Date().toISOString();
  const database = crmDb();
  const tx = database.transaction((): boolean => {
    const result = database
      .prepare(
        "update triage_records set status = 'dismissed' where id = ? and status = 'pending_approval'",
      )
      .run(triageId);
    if (result.changes !== 1) return false;
    const record = database
      .prepare("select conversation_id from triage_records where id = ?")
      .get(triageId) as { conversation_id: string } | undefined;
    if (record) {
      upsertBoardStateRow(database, record.conversation_id, "dismissed", now, triageId);
    }
    return true;
  });
  return tx();
}

/**
 * Mark Handled: conversation → closed and every still-pending draft for it →
 * dismissed (leaves Action Needed; the conversation moves to Scheduled/Handled).
 * Creates the conversation row when it was never persisted. K2a: the board
 * state advances to `handled` in the same transaction.
 */
export function handleConversationClosed(
  conversationId: string,
  opts?: { contactId?: string },
): void {
  const now = new Date().toISOString();
  const database = crmDb();
  const tx = database.transaction(() => {
    setConversationStatus(conversationId, "closed", { contactId: opts?.contactId ?? conversationId });
    database
      .prepare(
        `update triage_records set status = 'dismissed'
         where conversation_id = ? and status = 'pending_approval'`,
      )
      .run(conversationId);
    upsertBoardStateRow(database, conversationId, "handled", now, null);
  });
  tx();
}

// ---- Outbox ----

export interface InsertOutboxInput {
  conversation_id: string;
  to_phone: string;
  message_text: string;
  /** K1 replay guard: the triage record this send belongs to (null for human sends). */
  triage_id?: string | null;
}

/**
 * True when an outbox row for this triage record has already been SENT —
 * checked BEFORE queueing/sending a second time (replay-safe approve, K1).
 */
export function hasSentOutboxForTriage(triageId: string): boolean {
  return Boolean(
    crmDb()
      .prepare("select 1 from outbox where triage_id = ? and status = 'sent' limit 1")
      .get(triageId),
  );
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
        `insert into outbox (id, conversation_id, to_phone, message_text, status, created_at, triage_id)
         values (?, ?, ?, ?, 'pending', ?, ?)`,
      )
      .run(id, input.conversation_id, input.to_phone, input.message_text, now, input.triage_id ?? null);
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

// ---- Shadow-mode spam/decision receipts (K3 — advisory, never actioned) ----

/** One persisted shadow decision (crm.db triage_shadow_decisions row). */
export interface ShadowDecisionRow {
  id: string;
  message_id: string;
  conversation_id: string;
  criteria_version: string;
  model: string;
  source: string;
  is_spam_prob: number | null;
  needs_attention_prob: number | null;
  disposition: string | null;
  disposition_confidence: number | null;
  stage2_category: string | null;
  stage2_urgency: number | null;
  disagrees_with_stage2: number;
  error_code: string | null;
  raw_json: string;
  created_at: string;
}

type ShadowDecisionSqlRow = ShadowDecisionRow;

export interface InsertShadowDecisionInput {
  message_id: string;
  conversation_id: string;
  criteria_version: string;
  model: string;
  source: string;
  is_spam_prob?: number | null;
  needs_attention_prob?: number | null;
  disposition?: string | null;
  disposition_confidence?: number | null;
  stage2_category?: string | null;
  stage2_urgency?: number | null;
  disagrees_with_stage2?: number | null;
  error_code?: string | null;
  raw_json?: string | null;
  created_at: string;
}

/** True when a shadow decision for (message, criteria, model) already exists. */
export function hasShadowDecision(
  messageId: string,
  criteriaVersion: string,
  model: string,
): boolean {
  return Boolean(
    crmDb()
      .prepare(
        `select 1 from triage_shadow_decisions
         where message_id = ? and criteria_version = ? and model = ? limit 1`,
      )
      .get(messageId, criteriaVersion, model),
  );
}

/**
 * Idempotent shadow-decision insert (`insert or ignore` on the
 * UNIQUE(message_id, criteria_version, model) receipt key). Returns true when
 * THIS call inserted the row; a concurrent/duplicate receipt is a no-op —
 * shadow decisions are advisory and must never fail the caller.
 */
export function recordShadowDecisionAtomic(input: InsertShadowDecisionInput): boolean {
  const id = randomUUID();
  const result = crmDb()
    .prepare(
      `insert or ignore into triage_shadow_decisions
         (id, message_id, conversation_id, criteria_version, model, source,
          is_spam_prob, needs_attention_prob, disposition, disposition_confidence,
          stage2_category, stage2_urgency, disagrees_with_stage2, error_code,
          raw_json, created_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      input.message_id,
      input.conversation_id,
      input.criteria_version,
      input.model,
      input.source,
      input.is_spam_prob ?? null,
      input.needs_attention_prob ?? null,
      input.disposition ?? null,
      input.disposition_confidence ?? null,
      input.stage2_category ?? null,
      input.stage2_urgency ?? null,
      input.disagrees_with_stage2 ? 1 : 0,
      input.error_code ?? null,
      input.raw_json ?? "{}",
      input.created_at,
    );
  return result.changes === 1;
}

function toShadowSummary(row: ShadowDecisionSqlRow): ShadowDecisionSummary {
  return {
    model: row.model,
    source: row.source,
    isSpamProb: row.is_spam_prob ?? null,
    needsAttentionProb: row.needs_attention_prob ?? null,
    disposition: row.disposition ?? null,
    disagreesWithStage2: row.disagrees_with_stage2 === 1,
    errorCode: row.error_code ?? null,
  };
}

/**
 * Latest shadow decision per conversation_id (K3 projection input), keyed by
 * conversation. For each conversation the LATEST message's decisions win; when
 * both the synchronous Stage 2 mirror (`stage2-shadow`) and the opt-in
 * `gemini-decision-1` classifier recorded a receipt for that same message,
 * the Gemini row is preferred (richer calibrated probabilities).
 */
export function listLatestShadowDecisions(): Map<string, ShadowDecisionSummary> {
  // Order by the inbound message's own timestamp (`triage_records.created_at`)
  // and insertion order (`triage_records.rowid`) first so a delayed Gemini
  // verdict for an older message can never displace a newer message's receipt
  // even when both share the same second; fall back to receipt `created_at`
  // when no matching triage row exists. Within the latest message, prefer
  // `gemini-decision-1` over the synchronous `stage2-shadow` placeholder.
  const rows = crmDb()
    .prepare(
      `select s.*
       from triage_shadow_decisions s
       left join (
         select conversation_id, message_id, max(created_at) as msg_created_at, max(rowid) as msg_rowid
         from triage_records
         group by conversation_id, message_id
       ) t
         on t.conversation_id = s.conversation_id
        and t.message_id = s.message_id
       order by coalesce(t.msg_created_at, s.created_at) desc,
                coalesce(t.msg_rowid, 0) desc,
                s.created_at desc,
                s.id desc`,
    )
    .all() as ShadowDecisionSqlRow[];
  const byConversation = new Map<string, ShadowDecisionSummary>();
  const latestMessageByConv = new Map<string, string>();
  for (const row of rows) {
    const latestMessageId = latestMessageByConv.get(row.conversation_id);
    if (latestMessageId === undefined) {
      latestMessageByConv.set(row.conversation_id, row.message_id);
      byConversation.set(row.conversation_id, toShadowSummary(row));
      continue;
    }
    if (row.message_id !== latestMessageId) continue; // older message — never wins
    const current = byConversation.get(row.conversation_id);
    const currentUsable = Boolean(
      current && (current.errorCode == null || current.isSpamProb !== null),
    );
    const rowUsable = row.error_code == null || row.is_spam_prob !== null;
    if (currentUsable && current?.model === "gemini-decision-1") continue; // already preferred
    if (rowUsable && (!currentUsable || row.model === "gemini-decision-1")) {
      byConversation.set(row.conversation_id, toShadowSummary(row));
    }
  }
  return byConversation;
}
