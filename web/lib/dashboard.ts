import { createClient, type SupabaseClient } from "@supabase/supabase-js";

/**
 * Shared types + helpers for Module 4 (public card + dashboard).
 * Browser NEVER imports the service-role client — it talks only to
 * same-origin API routes. This module is server-safe helpers only.
 */

export function isSupabaseConfigured(): boolean {
  return Boolean(
    process.env.NEXT_PUBLIC_SUPABASE_URL && process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
  );
}

export function isServiceRoleConfigured(): boolean {
  return Boolean(
    process.env.NEXT_PUBLIC_SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY,
  );
}

/** Anon client (public RLS reads only — profiles). Server components only. */
export function supabaseAnonClient(): SupabaseClient {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !anonKey) {
    throw new Error("Missing NEXT_PUBLIC_SUPABASE_URL / NEXT_PUBLIC_SUPABASE_ANON_KEY");
  }
  return createClient(url, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

export const MISSING_ENV_MESSAGE =
  "Supabase is not configured. Copy web/.env.example to web/.env.local and set " +
  "NEXT_PUBLIC_SUPABASE_URL, NEXT_PUBLIC_SUPABASE_ANON_KEY and SUPABASE_SERVICE_ROLE_KEY.";

/**
 * Kanban board column ids (K2a). Shared by the single-column projection
 * (board-projection.ts), `conversation_board_state.manual_column`, and
 * `POST /api/board/move` so the UI, projection, and persistence layer all
 * speak the same four-column vocabulary.
 */
export type BoardColumnId = "action" | "pending" | "handled" | "dismissed";

export interface ListingChip {
  ref_tag?: string;
  title?: string;
  [key: string]: unknown;
}

export interface ProfileRow {
  slug: string;
  full_name: string;
  cea_license: string | null;
  agency: string | null;
  whatsapp_phone: string;
  listings_json: ListingChip[] | null;
}

export interface DashboardContact {
  id: string;
  display_name: string | null;
  phone: string | null;
  sender_role: string | null;
  first_ref_tag: string | null;
  persona: Record<string, unknown> | null;
  created_at: string;
}

/** One labeled reply choice rendered as a clickable pill in the drawer. */
export interface DraftOption {
  label: string;
  text: string;
}

/** Browser-safe projection of a chat's Stage 1 mini-memory (crm.db chat_memory). */
export interface ChatMemorySummary {
  conversationId: string;
  summary: string;
  facts: Record<string, string>;
  open_commitments: string;
  tone: string;
  customInstructions?: string;
  last_message_ts: number;
  updated_at: string;
}

/**
 * Browser-safe shadow-mode decision summary (K3): the latest
 * `triage_shadow_decisions` row for a conversation, projected onto its card.
 * Probabilities come from the calibrated `noul` outputs (P(spam)/P(attention),
 * 0..1); `errorCode` is set when the classifier failed (safety block, rate
 * limit, timeout, …) and no probabilities were recorded. Shadow mode NEVER
 * hides or moves cards — the UI renders this as a subtle badge only.
 */
export interface ShadowDecisionSummary {
  model: string;
  source: string;
  isSpamProb: number | null;
  needsAttentionProb: number | null;
  disposition: string | null;
  disagreesWithStage2: boolean;
  errorCode?: string | null;
}

export interface DashboardCard {
  kind: "triage" | "conversation";
  // triage card fields
  triageId?: string;
  conversationId: string;
  status: string;
  displayName: string | null;
  phone: string | null;
  senderRole: string | null;
  refTag: string | null;
  category?: string | null;
  urgencyScore?: number | null;
  entities?: Record<string, unknown> | null;
  summary?: string | null;
  recommendedAction?: string | null;
  draftReply?: string | null;
  /** 2–3 labeled reply choices (null/absent → single draft_reply fallback). */
  draftOptions?: DraftOption[] | null;
  rawMessage?: string | null;
  createdAt: string;
  /** Stage 1 per-chat mini-memory (mock + local-backend modes; null in Supabase mode). */
  memory?: ChatMemorySummary | null;
  /**
   * `conversation_board_state.board_version` snapshot this card was projected
   * from (K2a). 0 when the conversation has no manual board state yet — the
   * optimistic-UI move/undo flow compare-and-sets against this number.
   */
  boardVersion?: number;
  /**
   * Manual column override (`conversation_board_state.manual_column`) that
   * placed this card, or null when K1 priority rules alone decided the column.
   */
  manualColumn?: BoardColumnId | null;
  /**
   * Shadow-mode spam/decision summary for the conversation's latest message
   * (K3), or null when no shadow decision exists. Advisory only — never
   * affects column placement or card actions.
   */
  shadowDecision?: ShadowDecisionSummary | null;
}

export interface DashboardPayload {
  actionNeeded: DashboardCard[];
  waitingOnClient: DashboardCard[];
  handled: DashboardCard[];
  dismissed: DashboardCard[];
  contacts: DashboardContact[];
  /** All-chats viewer; populated by mock and local-backend modes only. */
  chats?: ChatSummary[];
  /** False in legacy Supabase mode where POST /api/board/move is unsupported. */
  boardMovesSupported?: boolean;
}

export interface ChatSummary {
  jid: string;
  name: string | null;
  phone: string | null;
  lastMessageText: string | null;
  lastMessageAt: string | null;
  kind: "direct" | "group" | "broadcast" | "other";
}

export interface ThreadMedia {
  kind: string;
  mime: string | null;
  available: boolean;
  previewUrl: string | null;
}

export interface QuotedMessagePreview {
  id: string;
  fromMe?: boolean;
  ambiguous?: boolean;
  senderName?: string | null;
  remoteJid?: string | null;
  text: string;
}

export interface QuotedMessageRef {
  id: string;
  fromMe?: boolean;
}

export interface ThreadMessage {
  id?: string;
  fromMe?: boolean;
  quotable?: boolean;
  direction: string;
  content: string;
  created_at: string;
  senderName?: string | null;
  media?: ThreadMedia | null;
  quoted?: QuotedMessagePreview | null;
}

export const URGENCY_LABELS: Record<number, string> = {
  5: "P5 Critical",
  4: "P4 Urgent",
  3: "P3 Normal",
  2: "P2 Low",
  1: "P1 Noise",
};

export const ROLE_LABELS: Record<string, string> = {
  customer: "Customer",
  partner: "Partner",
  vendor: "Vendor",
  colleague: "Colleague",
  contact: "Contact",
  buyer: "Buyer",
  seller: "Seller",
  tenant: "Tenant",
  landlord: "Landlord",
  co_broke_agent: "Co-Broke Agent",
  unknown: "Unknown",
};

/** wa.me deep link; phone stripped to digits, text URL-encoded. */
export function waMeLink(phone: string, text: string): string {
  const digits = phone.replace(/[^0-9]/g, "");
  return `https://wa.me/${digits}?text=${encodeURIComponent(text)}`;
}

export function defaultCardText(name: string): string {
  const first = name.split(" ")[0] || "there";
  return `Hi ${first}, I'd like to get in touch with you.`;
}

export function listingText(listing: ListingChip): string {
  const ref = listing.ref_tag ? `Ref: #${listing.ref_tag.replace(/^#/, "")}` : "";
  const title = typeof listing.title === "string" ? listing.title : "";
  return [title, ref].filter(Boolean).join(" — ") || "your listing";
}