import type { BoardColumnId, ChatMemorySummary, DashboardCard } from "@/lib/dashboard";

/**
 * Single-column-per-conversation Kanban projection (K1).
 *
 * A shared PURE function that assigns each conversation to AT MOST ONE board
 * column and AT MOST ONE card per column, for both the local SQLite backend
 * (web/lib/local-backend.ts) and mock mode (web/lib/mock.ts). Cards carry a
 * column-consistent `kind` + `status` so `Card.tsx` can never render the
 * one-click Approve & Send button outside the Action Needed column, and
 * `Mark Handled` (conversation → closed) can never leak cards into
 * Dismissed / Spam.
 *
 * This module MUST stay free of runtime `@/` imports — type imports only —
 * so Node's type stripping can load it directly in
 * `web/scripts/verify-invariants.mjs` (Part 1) without a bundler.
 */

export type { BoardColumnId };

/**
 * Persisted manual board state for one conversation (`conversation_board_state`
 * row, K2a). `moved_at` is the timestamp of the last manual move; a newer
 * inbound triage row or outbound message strictly AFTER it supersedes the
 * manual decision (replay-safe moves).
 */
export interface BoardStateSnapshot {
  manual_column: BoardColumnId;
  moved_at: string;
  board_version: number;
}

/** Minimal contact shape both backends can project (DashboardContact-compatible). */
export interface BoardContact {
  display_name: string | null;
  phone: string | null;
  sender_role: string | null;
}

/** Minimal triage-record shape both backends can project (TriageRow-compatible). */
export interface BoardTriageRecord {
  id: string;
  conversation_id: string;
  status: string;
  category: string;
  urgency_score: number;
  extracted_entities: Record<string, unknown> | null;
  summary: string;
  recommended_action: string | null;
  draft_reply: string | null;
  draft_options: unknown[];
  raw_message: string | null;
  created_at: string;
}

/** Minimal conversation shape both backends can project (ConversationRow-compatible). */
export interface BoardConversation {
  id: string;
  status: string;
  last_message_at: string;
  contact: BoardContact | null;
  memory: ChatMemorySummary | null;
  /** Manual board state (K2a); null/absent → K1 priority rules decide. */
  boardState?: BoardStateSnapshot | null;
}

export interface BoardProjectionInput {
  conversations: BoardConversation[];
  triageRecords: BoardTriageRecord[];
  /** Orphan lookups for triage records whose conversation row is missing. */
  contactFor?: (conversationId: string) => BoardContact | null;
  memoryFor?: (conversationId: string) => ChatMemorySummary | null;
}

export interface BoardProjection {
  actionNeeded: DashboardCard[];
  waitingOnClient: DashboardCard[];
  handled: DashboardCard[];
  dismissed: DashboardCard[];
}

/** Guard for persisted JSON draft options — tolerate drift, keep valid pairs. */
function isDraftOption(value: unknown): value is { label: string; text: string } {
  return (
    Boolean(value) &&
    typeof value === "object" &&
    typeof (value as Record<string, unknown>).label === "string" &&
    typeof (value as Record<string, unknown>).text === "string"
  );
}

/** Normalize draft options into card pills; fall back to draft_reply. */
function normalizeDraftOptions(
  rawOptions: unknown[],
  draftReply: string | null,
): { label: string; text: string }[] | null {
  const valid = Array.isArray(rawOptions) ? rawOptions.filter(isDraftOption) : [];
  if (valid.length > 0) return valid;
  return draftReply ? [{ label: "Suggested", text: draftReply }] : null;
}

/**
 * Build one triage DashboardCard. `status` is supplied by the projection so a
 * card's rendered status always matches its column (never
 * "Approve & Send" outside Action Needed). `boardVersion` / `manualColumn`
 * carry the `conversation_board_state` snapshot the card was projected from
 * (0 / null when the conversation has no manual board state).
 */
export function buildTriageCard(
  record: BoardTriageRecord,
  contact: BoardContact | null | undefined,
  status: string,
  memory: ChatMemorySummary | null,
  boardVersion = 0,
  manualColumn: BoardColumnId | null = null,
): DashboardCard {
  const entities = record.extracted_entities;
  const refTag =
    entities && "ref_tag" in entities ? String(entities.ref_tag ?? "") || null : null;
  return {
    kind: "triage",
    triageId: record.id,
    conversationId: record.conversation_id,
    status,
    displayName: contact?.display_name ?? null,
    phone: contact?.phone ?? null,
    senderRole: contact?.sender_role ?? null,
    refTag,
    category: record.category,
    urgencyScore: record.urgency_score,
    entities,
    summary: record.summary,
    recommendedAction: record.recommended_action,
    draftReply: record.draft_reply,
    draftOptions: normalizeDraftOptions(record.draft_options, record.draft_reply),
    rawMessage: record.raw_message,
    createdAt: record.created_at,
    memory,
    boardVersion,
    manualColumn,
  };
}

/** Build one conversation-kind DashboardCard (Pending on Recipient / Handled). */
export function buildConversationCard(
  conv: Pick<BoardConversation, "id" | "last_message_at" | "contact" | "memory">,
  status: string,
  boardVersion = 0,
  manualColumn: BoardColumnId | null = null,
): DashboardCard {
  return {
    kind: "conversation",
    conversationId: conv.id,
    status,
    displayName: conv.contact?.display_name ?? null,
    phone: conv.contact?.phone ?? null,
    senderRole: conv.contact?.sender_role ?? null,
    refTag: null,
    createdAt: conv.last_message_at,
    memory: conv.memory,
    boardVersion,
    manualColumn,
  };
}

/** Newest record first; id breaks created_at ties deterministically. */
function byNewestFirst(a: BoardTriageRecord, b: BoardTriageRecord): number {
  return b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id);
}

/**
 * The column currently holding a conversation's card, or null when the
 * conversation is unplaced. Shared by `moveConversation` (crm-db) and mock
 * moves so the Undo `previousColumn` never drifts from the projection.
 */
export function conversationColumn(
  projection: BoardProjection,
  conversationId: string,
): BoardColumnId | null {
  if (projection.actionNeeded.some((c) => c.conversationId === conversationId)) return "action";
  if (projection.waitingOnClient.some((c) => c.conversationId === conversationId)) return "pending";
  if (projection.handled.some((c) => c.conversationId === conversationId)) return "handled";
  if (projection.dismissed.some((c) => c.conversationId === conversationId)) return "dismissed";
  return null;
}

/**
 * Project conversations + triage records into the four board columns.
 *
 * Assignment priority per conversation (exactly one outcome):
 * 1. Manual board state (`conv.boardState`, K2a) governs UNLESS a newer
 *    inbound triage row arrived strictly after the manual move
 *    (`latestPending.created_at > boardState.moved_at`) — that newer message
 *    re-opens the conversation into Action Needed while keeping the manual
 *    column stamped on the card for Undo. The manual column decides:
 *    - "action": pending draft → triage card ("pending_approval"); otherwise
 *      a non-actionable conversation card (NEVER Approve & Send without an
 *      active draft);
 *    - "pending" → Pending on Recipient; "handled" → Scheduled / Handled;
 *    - "dismissed" → latest triage record forced to status "dismissed"
 *      (historical `approved` rows never render Approve & Send) or a plain
 *      conversation card when no triage history exists.
 * 2. Without board state, K1 priority rules apply:
 *    - active `pending_approval` triage record AND status !== "closed" →
 *      Action Needed (kind "triage", status "pending_approval");
 *    - status "waiting_on_client" → Pending on Recipient (kind "conversation");
 *    - status "closed" → Scheduled / Handled (kind "conversation") — NEVER
 *      also in Dismissed (Mark Handled non-leakage);
 *    - latest triage record is `dismissed` → Dismissed / Spam (kind "triage").
 *
 * Dismissed triage records for conversations without a conversation row
 * (orphans) still surface, deduplicated by conversation_id (latest only).
 */
export function projectBoardColumns(input: BoardProjectionInput): BoardProjection {
  const latestByConv = new Map<
    string,
    { latest: BoardTriageRecord | null; latestPending: BoardTriageRecord | null }
  >();
  const grouped = new Map<string, BoardTriageRecord[]>();
  for (const record of input.triageRecords) {
    const list = grouped.get(record.conversation_id);
    if (list) list.push(record);
    else grouped.set(record.conversation_id, [record]);
  }
  for (const [conversationId, records] of grouped) {
    const sorted = [...records].sort(byNewestFirst);
    latestByConv.set(conversationId, {
      latest: sorted[0] ?? null,
      latestPending: sorted.find((r) => r.status === "pending_approval") ?? null,
    });
  }

  const actionNeeded: DashboardCard[] = [];
  const waitingOnClient: DashboardCard[] = [];
  const handled: DashboardCard[] = [];
  const dismissed: DashboardCard[] = [];
  const placed = new Set<string>();

  for (const conv of input.conversations) {
    if (placed.has(conv.id)) continue; // defensive: duplicate conversation rows
    placed.add(conv.id);
    const triage = latestByConv.get(conv.id);
    const boardVersion = conv.boardState?.board_version ?? 0;

    if (conv.boardState) {
      const manualColumn = conv.boardState.manual_column;
      if (triage?.latestPending && triage.latestPending.created_at > conv.boardState.moved_at) {
        // A newer inbound message (or reopen) arrived strictly after the
        // manual move — it wins the conversation back into Action Needed.
        actionNeeded.push(
          buildTriageCard(
            triage.latestPending,
            conv.contact,
            "pending_approval",
            conv.memory,
            boardVersion,
            null,
          ),
        );
        continue;
      }
      switch (manualColumn) {
        case "action": {
          if (triage?.latestPending) {
            actionNeeded.push(
              buildTriageCard(
                triage.latestPending,
                conv.contact,
                "pending_approval",
                conv.memory,
                boardVersion,
                "action",
              ),
            );
          } else {
            // Never render Approve & Send without an active draft.
            actionNeeded.push(
              buildConversationCard(conv, "action_needed", boardVersion, "action"),
            );
          }
          continue;
        }
        case "pending": {
          waitingOnClient.push(
            buildConversationCard(conv, "waiting_on_client", boardVersion, "pending"),
          );
          continue;
        }
        case "handled": {
          handled.push(buildConversationCard(conv, "closed", boardVersion, "handled"));
          continue;
        }
        case "dismissed": {
          if (triage?.latest) {
            // Force status "dismissed" so a historical `approved` (or any
            // other) latest record can never render Approve & Send here.
            dismissed.push(
              buildTriageCard(
                triage.latest,
                conv.contact,
                "dismissed",
                conv.memory,
                boardVersion,
                "dismissed",
              ),
            );
          } else {
            dismissed.push(
              buildConversationCard(conv, "dismissed", boardVersion, "dismissed"),
            );
          }
          continue;
        }
      }
    }

    if (triage?.latestPending && conv.status !== "closed") {
      actionNeeded.push(
        buildTriageCard(triage.latestPending, conv.contact, "pending_approval", conv.memory),
      );
      continue;
    }
    if (conv.status === "waiting_on_client") {
      waitingOnClient.push(buildConversationCard(conv, "waiting_on_client"));
      continue;
    }
    if (conv.status === "closed") {
      handled.push(buildConversationCard(conv, "closed"));
      continue;
    }
    if (triage?.latest?.status === "dismissed") {
      dismissed.push(buildTriageCard(triage.latest, conv.contact, "dismissed", conv.memory));
    }
    // unprocessed / action_needed with no active draft → no card
  }

  // Orphan dismissed records (no conversation row): dedupe by conversation_id,
  // keeping the latest record per conversation.
  for (const [conversationId, triage] of latestByConv) {
    if (placed.has(conversationId)) continue;
    if (triage.latest?.status !== "dismissed") continue;
    placed.add(conversationId);
    dismissed.push(
      buildTriageCard(
        triage.latest,
        input.contactFor?.(conversationId) ?? null,
        "dismissed",
        input.memoryFor?.(conversationId) ?? null,
      ),
    );
  }

  const byRecency = (a: DashboardCard, b: DashboardCard): number =>
    b.createdAt.localeCompare(a.createdAt);
  actionNeeded.sort(
    (a, b) => (b.urgencyScore ?? 0) - (a.urgencyScore ?? 0) || byRecency(a, b),
  );
  waitingOnClient.sort(byRecency);
  handled.sort(byRecency);
  dismissed.sort(byRecency);

  return { actionNeeded, waitingOnClient, handled, dismissed };
}
