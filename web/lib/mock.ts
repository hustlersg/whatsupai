import type { ChatMemorySummary, ChatSummary, DashboardCard, DashboardContact, DashboardPayload, DraftOption, ThreadMessage } from "@/lib/dashboard";
import type { TriageResult } from "@/lib/triage";
import { mockMemoryUpdate } from "@/lib/memory";
import type { WaMessage } from "@/lib/wa-daemon";

/**
 * Demo/mock backend: `TRIAGE_MOCK=true` (and Supabase absent) swaps the
 * Supabase-backed dashboard routes for this in-process fixture store, so the
 * full approve/dismiss loop can be demoed with zero external services.
 * Note: `next start` is single-process, so a module-level Map is durable
 * enough for a demo. Not for production use — writes are lost on restart.
 * Memory lives in the same RAM store — mock mode never touches crm.db.
 */

interface MockConversation {
  id: string;
  status: string;
  last_message_at: string;
  created_at: string;
  contact: DashboardContact;
}

interface MockTriageRecord {
  id: string;
  conversation_id: string;
  status: string;
  category: string;
  urgency_score: number;
  extracted_entities: Record<string, unknown> | null;
  summary: string;
  recommended_action: string;
  draft_reply: string;
  draft_options: DraftOption[];
  created_at: string;
  message: string;
}

const now = Date.now();
const iso = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();

export function makeContacts(): DashboardContact[] {
  return [
    {
      id: "c-dave",
      display_name: "Dave Lim",
      phone: "+6591234567",
      sender_role: "buyer",
      first_ref_tag: "M1-001",
      persona: { interest: "2BR near Marina Bay", tone: "direct", language: "English" },
      created_at: iso(600),
    },
    {
      id: "c-sarah",
      display_name: "Sarah Koh",
      phone: "+6597654321",
      sender_role: "co_broke_agent",
      first_ref_tag: "DUO-204",
      persona: { interest: "co-broke on Duo Residences", tone: "professional", language: "English" },
      created_at: iso(540),
    },
    {
      id: "c-marcus",
      display_name: "Marcus Chen",
      phone: "+6595550123",
      sender_role: "buyer",
      first_ref_tag: "MID-0812",
      persona: { interest: "Midtown Modern pricing", tone: "curious", language: "English" },
      created_at: iso(480),
    },
    {
      id: "c-raymond",
      display_name: "Raymond Tan",
      phone: "+6592223344",
      sender_role: "buyer",
      first_ref_tag: "AMB-1102",
      persona: { interest: "renovation timing at Amber Park", tone: "practical", language: "English" },
      created_at: iso(420),
    },
    {
      id: "c-fifo",
      display_name: "FIFO Blaster",
      phone: "+6590000000",
      sender_role: null,
      first_ref_tag: null,
      persona: { interest: "loan promotion broadcast", tone: "spammy", language: "English" },
      created_at: iso(460),
    },
  ];
}

const opts = (...pairs: [label: string, text: string][]): DraftOption[] =>
  pairs.map(([label, text]) => ({ label, text }));

function triageRecord(
  id: string,
  conversationId: string,
  status: string,
  category: string,
  urgency: number,
  summary: string,
  action: string,
  draft: string,
  refTag: string | null,
  minutesAgo: number,
  message = summary,
  options?: DraftOption[],
): MockTriageRecord {
  const draftOptions: DraftOption[] =
    options && options.length > 0 ? options : opts(["Direct", draft]);
  return {
    id,
    conversation_id: conversationId,
    status,
    category,
    urgency_score: urgency,
    extracted_entities: refTag ? { ref_tag: refTag, mock: true } : { mock: true },
    summary,
    recommended_action: action,
    draft_reply: draft,
    draft_options: draftOptions,
    created_at: iso(minutesAgo),
    message,
  };
}

const SPAM_DECLINE = "Thanks for your message, but this number is not taking loan promotions. Please remove me from your list — appreciate it!";

function makeTriage(): MockTriageRecord[] {
  return [
    triageRecord(
      "t-dave",
      "conv-dave",
      "pending_approval",
      "schedule_viewing",
      5,
      "Wants to view Marina One 2BR this Sat 3pm.",
      "Confirm Saturday 3pm slot for Marina One Residences.",
      "Hi Dave, Saturday 3pm works for the Marina One viewing — I'll meet you at the lobby. Could you reply to confirm so I can hold the slot?",
      "M1-001",
      8,
      "Hi, can I view the Marina One 2BR this Saturday around 3pm?",
      opts(
        ["Direct", "Hi Dave, Saturday 3pm works for the Marina One viewing — I'll meet you at the lobby. Could you reply to confirm so I can hold the slot?"],
        ["Warm", "Hi Dave! Great to hear from you — Saturday 3pm is looking good for Marina One. I'll reserve both the 2BR and 3BR stacks so you can compare. See you at the lobby!"],
        ["Defer", "Hi Dave, thanks for reaching out! Let me double-check the Saturday 3pm slot with the owner and confirm with you by tomorrow morning."],
      ),
    ),
    triageRecord(
      "t-marcus",
      "conv-marcus",
      "pending_approval",
      "listing_inquiry",
      4,
      "Asking about availability and PSF at Midtown Modern.",
      "Share availability factsheet for Midtown Modern.",
      "Hi Marcus, thanks for reaching out! Midtown Modern 3BR is available — I'll send over the latest factsheet with pricing shortly.",
      "MID-0812",
      25,
      "Hello, is the Midtown Modern 3BR still available? What's the PSF like now?",
      opts(
        ["Direct", "Hi Marcus, thanks for reaching out! Midtown Modern 3BR is available — I'll send over the latest factsheet with pricing shortly."],
        ["Warm", "Hi Marcus! Yes, the Midtown Modern 3BR is still available. I'll send the latest factsheet with PSF and pricing — and let me know if you'd like to arrange a viewing too."],
        ["Defer", "Hi Marcus, thanks for your interest! Pricing was just reviewed this week — I'll send you the updated factsheet with the current PSF by end of day."],
      ),
    ),
    triageRecord(
      "t-spam",
      "conv-spam",
      "pending_approval",
      "spam_admin",
      3,
      "Bulk loan-promotion broadcast; no property intent.",
      "Dismiss — no genuine listing intent.",
      "Thanks for your message, but this number is not taking loan promotions. Please remove me from your list — appreciate it!",
      null,
      40,
      "Congratulations! You qualify for our lowest-rate home loan. Reply YES to proceed.",
      opts(
        ["Polite Decline", SPAM_DECLINE],
        ["No Reply (Dismiss)", ""],
      ),
    ),
    triageRecord(
      "t-raymond",
      "conv-raymond",
      "pending_approval",
      "request_document",
      3,
      "Requests floor plan and renovation status at Amber Park.",
      "Send Amber Park floor plan and reno completion date.",
      "Hi Raymond, I'll send the Amber Park floor plan over — renovation is due to complete end of next month. Anything else I can help with?",
      "AMB-1102",
      55,
      "Could you send me the Amber Park floor plan? Also when does the renovation finish?",
      opts(
        ["Direct", "Hi Raymond, I'll send the Amber Park floor plan over — renovation is due to complete end of next month. Anything else I can help with?"],
        ["Warm", "Hi Raymond! Of course — sending the Amber Park floor plan now. Renovation wraps up end of next month, so it's a great time to plan a viewing around then."],
        ["Defer", "Hi Raymond, sure thing — I want to confirm the latest floor plan version with the developer first. I'll send it over with the renovation timeline by today."],
      ),
    ),
    triageRecord(
      "t-randall",
      "conv-spam-old",
      "dismissed",
      "spam_admin",
      1,
      "Group-chat forwarded promo flyer; admin noise.",
      "Dismiss — no genuine listing intent.",
      SPAM_DECLINE,
      null,
      90,
      "Forwarded: LAST CHANCE to book your dream home!!!",
      opts(
        ["Polite Decline", SPAM_DECLINE],
        ["No Reply (Dismiss)", ""],
      ),
    ),
  ];
}

function makeConversations(): MockConversation[] {
  const contacts = makeContacts();
  const byId = (id: string) => contacts.find((c) => c.id === id)!;
  return [
    { id: "conv-dave", status: "action_needed", last_message_at: iso(8), created_at: iso(600), contact: byId("c-dave") },
    { id: "conv-marcus", status: "action_needed", last_message_at: iso(25), created_at: iso(480), contact: byId("c-marcus") },
    { id: "conv-spam", status: "action_needed", last_message_at: iso(40), created_at: iso(460), contact: byId("c-fifo") },
    { id: "conv-raymond", status: "waiting_on_client", last_message_at: iso(50), created_at: iso(420), contact: byId("c-raymond") },
    { id: "conv-sarah", status: "closed", last_message_at: iso(30), created_at: iso(540), contact: byId("c-sarah") },
  ];
}

function makeThreads(): Record<string, ThreadMessage[]> {
  return {
    "conv-dave": [
      { direction: "inbound", content: "Hi, can I view the Marina One 2BR this Saturday around 3pm?", created_at: iso(10) },
      { direction: "outbound", content: "Hi Dave! Thanks for reaching out — great to hear you're interested in Marina One.", created_at: iso(9) },
      { direction: "inbound", content: "Yes, Saturday works. Would it be possible to see both the 2BR and the 3BR stacks?", created_at: iso(8) },
    ],
    "conv-raymond": [
      { direction: "inbound", content: "Could you send me the Amber Park floor plan?", created_at: iso(60) },
      { direction: "outbound", content: "Hi Raymond, sending the floor plan over now — one moment please.", created_at: iso(55) },
      { direction: "outbound", content: "Apologies for the delay — I'll confirm the renovation completion date with the developer and revert today.", created_at: iso(50) },
    ],
  };
}

function makeMemories(): Record<string, ChatMemorySummary> {
  const memory = (
    conversationId: string,
    summary: string,
    facts: Record<string, string>,
    open_commitments: string,
    tone: string,
    minutesAgo: number,
  ): ChatMemorySummary => ({
    conversationId,
    summary,
    facts,
    open_commitments,
    tone,
    last_message_ts: Math.floor((now - minutesAgo * 60_000) / 1000),
    updated_at: iso(minutesAgo),
  });
  return {
    "conv-dave": memory(
      "conv-dave",
      "Dave Lim: interested in Marina One Residences; wants 2BR (also open to 3BR); asked to view Saturday 3pm.",
      { name: "Dave Lim", property: "Marina One Residences", bedrooms: "2BR", viewing_time: "saturday 3pm" },
      "confirm Sat 3pm viewing slot",
      "direct",
      8,
    ),
    "conv-marcus": memory(
      "conv-marcus",
      "Marcus Chen: asking availability and PSF at Midtown Modern 3BR.",
      { name: "Marcus Chen", property: "Midtown Modern", bedrooms: "3BR" },
      "-",
      "curious",
      25,
    ),
    "conv-raymond": memory(
      "conv-raymond",
      "Raymond Tan: waiting on Amber Park floor plan and renovation completion date.",
      { name: "Raymond Tan", property: "Amber Park" },
      "send floor plan; confirm renovation end date",
      "practical",
      50,
    ),
    "conv-spam": memory(
      "conv-spam",
      "FIFO Blaster: bulk loan-promotion broadcast; no property intent.",
      { name: "FIFO Blaster" },
      "-",
      "spammy",
      40,
    ),
  };
}

export interface MockState {
  contacts: DashboardContact[];
  conversations: MockConversation[];
  triage: MockTriageRecord[];
  threads: Record<string, ThreadMessage[]>;
  memories: Record<string, ChatMemorySummary>;
  seq: number;
}

let state: MockState | null = null;

export function mockState(): MockState {
  if (!state) {
    state = {
      contacts: makeContacts(),
      conversations: makeConversations(),
      triage: makeTriage(),
      threads: makeThreads(),
      memories: makeMemories(),
      seq: 0,
    };
  }
  return state;
}

function cardFromTriage(row: MockTriageRecord, status: string): DashboardCard {
  const s = mockState();
  const conversation = s.conversations.find((c) => c.id === row.conversation_id);
  const contact = conversation?.contact ?? null;
  const entities = row.extracted_entities;
  const refTag =
    entities && typeof entities === "object" && "ref_tag" in entities
      ? String(entities.ref_tag ?? "") || null
      : null;
  return {
    kind: "triage",
    triageId: row.id,
    conversationId: row.conversation_id,
    status,
    displayName: contact?.display_name ?? null,
    phone: contact?.phone ?? null,
    senderRole: contact?.sender_role ?? null,
    refTag,
    category: row.category,
    urgencyScore: row.urgency_score,
    entities,
    summary: row.summary,
    recommendedAction: row.recommended_action,
    draftReply: row.draft_reply,
    draftOptions: row.draft_options?.length ? row.draft_options : null,
    rawMessage: row.message,
    createdAt: row.created_at,
    memory: s.memories[row.conversation_id] ?? null,
  };
}

function mockChats(): ChatSummary[] {
  const s = mockState();
  return s.conversations
    .map((conv) => {
      const thread = s.threads[conv.id];
      const lastFromThread = thread?.[thread.length - 1]?.content ?? null;
      const triage = s.triage.find((r) => r.conversation_id === conv.id);
      return {
        jid: conv.id,
        name: conv.contact.display_name,
        phone: conv.contact.phone,
        lastMessageText: lastFromThread ?? triage?.message ?? null,
        lastMessageAt: conv.last_message_at,
        kind: "direct" as const,
      };
    })
    .sort((a, b) => (b.lastMessageAt ?? "").localeCompare(a.lastMessageAt ?? ""));
}

export function mockDashboardPayload(): DashboardPayload {
  const s = mockState();
  const actionNeeded = s.triage
    .filter((r) => r.status === "pending_approval")
    .map((r) => cardFromTriage(r, "pending_approval"))
    .sort((a, b) => (b.urgencyScore ?? 0) - (a.urgencyScore ?? 0) || b.createdAt.localeCompare(a.createdAt));
  const dismissed = s.triage
    .filter((r) => r.status === "dismissed")
    .map((r) => cardFromTriage(r, "dismissed"));
  const waitingOnClient = s.conversations
    .filter((r) => r.status === "waiting_on_client")
    .map((r): DashboardCard => ({
      kind: "conversation",
      conversationId: r.id,
      status: "waiting_on_client",
      displayName: r.contact.display_name,
      phone: r.contact.phone,
      senderRole: r.contact.sender_role,
      refTag: null,
      createdAt: r.last_message_at,
      memory: s.memories[r.id] ?? null,
    }));
  const handled = s.conversations
    .filter((r) => r.status === "closed")
    .map((r): DashboardCard => ({
      kind: "conversation",
      conversationId: r.id,
      status: "closed",
      displayName: r.contact.display_name,
      phone: r.contact.phone,
      senderRole: r.contact.sender_role,
      refTag: null,
      createdAt: r.last_message_at,
      memory: s.memories[r.id] ?? null,
    }));
  return { actionNeeded, waitingOnClient, handled, dismissed, contacts: s.contacts, chats: mockChats() };
}

export function mockThreadMessages(conversationId: string): ThreadMessage[] | null {
  const s = mockState();
  if (s.threads[conversationId]) return s.threads[conversationId];
  const conv = s.conversations.find((c) => c.id === conversationId);
  if (!conv) return null;
  // Triage-created conversations have the raw inbound message at minimum.
  const triage = s.triage.find((r) => r.conversation_id === conversationId);
  if (!triage) return null;
  return [{ direction: "inbound", content: triage.message, created_at: triage.created_at }];
}

// ---- Per-chat mini-memory (RAM-only — mock mode never touches crm.db) ----

/** Memory notes for one conversation; null when the chat has none yet. */
export function mockChatMemory(conversationId: string): ChatMemorySummary | null {
  return mockState().memories[conversationId] ?? null;
}

export interface MockChatMemoryPatch {
  summary?: string;
  facts?: Record<string, string>;
  open_commitments?: string;
  tone?: string;
}

/** Human drawer edit in RAM: merges provided fields, `last_message_ts` preserved. */
export function mockUpdateChatMemory(
  conversationId: string,
  patch: MockChatMemoryPatch,
): ChatMemorySummary {
  const s = mockState();
  const existing = s.memories[conversationId];
  const updated: ChatMemorySummary = {
    conversationId,
    summary: patch.summary ?? existing?.summary ?? "",
    facts: patch.facts ?? existing?.facts ?? {},
    open_commitments: patch.open_commitments ?? existing?.open_commitments ?? "",
    tone: patch.tone ?? existing?.tone ?? "",
    last_message_ts: existing?.last_message_ts ?? 0,
    updated_at: new Date().toISOString(),
  };
  s.memories[conversationId] = updated;
  notifyListeners();
  return updated;
}

/** Mirrors the real approve/dismiss flow, then notifies SSE listeners. */
export function mockTriageAction(
  action: "approve" | "dismiss",
  triageId: string,
  draftText?: string,
): { ok: true } | { ok: false; status: 404 | 400 | 500; message: string } {
  const s = mockState();
  const record = s.triage.find((r) => r.id === triageId);
  if (!record) return { ok: false, status: 404, message: "Triage record not found" };
  const conversation = s.conversations.find((c) => c.id === record.conversation_id);
  if (!conversation || !conversation.contact?.phone) {
    return { ok: false, status: 500, message: "Cannot resolve recipient phone for this conversation" };
  }
  if (action === "dismiss") {
    record.status = "dismissed";
    notifyListeners();
    return { ok: true };
  }
  void draftText;
  record.status = "approved";
  conversation.status = "waiting_on_client";
  conversation.last_message_at = new Date().toISOString();
  notifyListeners();
  return { ok: true };
}

// ---- In-process SSE emitter shared by triage-action and /api/realtime ----

type Listener = (event: string, data: unknown) => void;
const listeners = new Set<Listener>();

export function addMockListener(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function notifyListeners(): void {
  for (const fn of listeners) {
    try {
      fn("triage", { eventType: "UPDATE", at: Date.now() });
    } catch {
      listeners.delete(fn);
    }
  }
}

/**
 * Mock-mode equivalent of the real runTriage Supabase writes: appends the
 * triaged message into the fixture store (new conversation + triage record),
 * bumps the conversation to action_needed, updates the per-chat mini-memory
 * (mockMemoryUpdate — the same heuristic Stage 1 falls back to), and fires
 * the SSE listeners so the dashboard refreshes. Mirrors /api/dashboard's read
 * model.
 */
export function addMockTriagedMessage(
  messageId: string,
  conversationId: string,
  content: string,
  result: TriageResult,
): void {
  const s = mockState();
  const nowIso = new Date().toISOString();
  const nowTs = Math.floor(Date.now() / 1000);
  let conversation = s.conversations.find((c) => c.id === conversationId);
  if (!conversation) {
    conversation = {
      id: conversationId,
      status: "action_needed",
      last_message_at: nowIso,
      created_at: nowIso,
      contact: {
        id: `mock-contact-${conversationId}`,
        display_name: `Unknown (${content.slice(0, 24)}…)`,
        phone: "+6590000000",
        sender_role: "unknown",
        first_ref_tag: null,
        persona: { mock: true },
        created_at: nowIso,
      },
    };
    s.conversations.push(conversation);
    s.threads[conversationId] = [{ direction: "inbound", content, created_at: nowIso }];
  } else {
    conversation.status = "action_needed";
    conversation.last_message_at = nowIso;
    s.threads[conversationId] = [
      ...(s.threads[conversationId] ?? []),
      { direction: "inbound", content, created_at: nowIso },
    ];
  }

  // Stage 1 equivalent: merge the new inbound into the chat's mini-memory.
  const existingMemory = s.memories[conversationId] ?? null;
  const existingRow = existingMemory
    ? {
        conversation_id: existingMemory.conversationId,
        summary: existingMemory.summary,
        facts: existingMemory.facts,
        open_commitments: existingMemory.open_commitments,
        tone: existingMemory.tone,
        last_message_ts: existingMemory.last_message_ts,
        updated_at: existingMemory.updated_at,
      }
    : null;
  const newMessages: WaMessage[] = [
    {
      chat_jid: conversationId,
      id: messageId,
      from_me: 0,
      sender_jid: null,
      push_name: null,
      text: content,
      status: 0,
      timestamp: nowTs,
      raw: null,
    },
  ];
  const update = mockMemoryUpdate(existingRow, newMessages);
  s.memories[conversationId] = {
    conversationId,
    summary: update.summary,
    facts: update.facts,
    open_commitments: update.open_commitments,
    tone: update.tone,
    last_message_ts: Math.max(existingRow?.last_message_ts ?? 0, nowTs),
    updated_at: nowIso,
  };

  s.triage.push({
    id: messageId,
    conversation_id: conversationId,
    status: "pending_approval",
    category: result.category,
    urgency_score: result.urgency,
    extracted_entities: { ...result.extracted_entities, mock: true },
    summary: result.summary,
    recommended_action: result.recommended_action,
    draft_reply: result.draft_reply,
    draft_options: result.draft_replies ?? [],
    created_at: nowIso,
    message: content,
  });
  notifyListeners();
}