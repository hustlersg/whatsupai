import type {
  BoardColumnId,
  ChatMemorySummary,
  ChatSummary,
  DashboardCard,
  DashboardContact,
  DashboardPayload,
  DraftOption,
  QuotedMessagePreview,
  QuotedMessageRef,
  ShadowDecisionSummary,
  ThreadMessage,
} from "@/lib/dashboard";
import {
  buildTriageCard,
  conversationColumn,
  projectBoardColumns,
  type BoardStateSnapshot,
  type BoardTriageRecord,
} from "@/lib/board-projection";
import { mockTriageResult, type TriageResult } from "@/lib/triage";
import { mockMemoryUpdate } from "@/lib/memory";
import { readInstanceSettings, writeInstanceSettings } from "@/lib/settings";
import type { WaMessage } from "@/lib/wa-daemon";

/**
 * Demo/mock backend: `TRIAGE_MOCK=true` (and Supabase absent) swaps the
 * Supabase-backed dashboard routes for this in-process fixture store, so the
 * full approve/dismiss/regenerate loop can be demoed with zero external services.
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
      id: "c-candy",
      display_name: "First Motoring - Candy",
      phone: "+6591234567",
      sender_role: "partner",
      first_ref_tag: "EXP-204",
      persona: { topic: "car export quote & Dec 14 handover", tone: "direct", language: "English" },
      created_at: iso(600),
    },
    {
      id: "c-sarah",
      display_name: "Sarah Koh",
      phone: "+6597654321",
      sender_role: "vendor",
      first_ref_tag: "INV-881",
      persona: { topic: "monthly supplier billing", tone: "professional", language: "English" },
      created_at: iso(540),
    },
    {
      id: "c-marcus",
      display_name: "Marcus Chen",
      phone: "+6595550123",
      sender_role: "customer",
      first_ref_tag: "ORD-0812",
      persona: { topic: "bulk order pricing & delivery", tone: "curious", language: "English" },
      created_at: iso(480),
    },
    {
      id: "c-raymond",
      display_name: "Raymond Tan",
      phone: "+6592223344",
      sender_role: "customer",
      first_ref_tag: "DOC-1102",
      persona: { topic: "signed agreement & timeline", tone: "practical", language: "English" },
      created_at: iso(420),
    },
    {
      id: "c-fifo",
      display_name: "Promo Blaster",
      phone: "+6590000000",
      sender_role: null,
      first_ref_tag: null,
      persona: { topic: "unsolicited loan promotion", tone: "spammy", language: "English" },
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
  extraEntities?: Record<string, unknown>,
): MockTriageRecord {
  const draftOptions: DraftOption[] =
    options && options.length > 0 ? options : opts(["Direct", draft]);
  return {
    id,
    conversation_id: conversationId,
    status,
    category,
    urgency_score: urgency,
    extracted_entities: {
      ...(extraEntities ?? {}),
      ...(refTag ? { ref_tag: refTag } : {}),
      mock: true,
    },
    summary,
    recommended_action: action,
    draft_reply: draft,
    draft_options: draftOptions,
    created_at: iso(minutesAgo),
    message,
  };
}

const SPAM_DECLINE =
  "Thanks for your message, but we're not interested at this time. Please remove this number from your list.";

function makeTriage(): MockTriageRecord[] {
  return [
    triageRecord(
      "t-candy",
      "conv-candy",
      "pending_approval",
      "pricing_quote",
      5,
      "Following up on the $20k car export quote ahead of the Dec 14 handover.",
      "Confirm whether the $20k quote still holds or share an updated figure closer to Dec 14.",
      "Hi Candy, thanks for checking in! Since handover is closer to Dec 14, let's re-confirm the final export quote nearer to the date — I'll keep you posted.",
      "EXP-204",
      8,
      "Hi, still waiting ur update ya",
      opts(
        ["Direct", "Hi Candy, thanks for checking in! Since handover is closer to Dec 14, let's re-confirm the final export quote nearer to the date — I'll keep you posted."],
        ["Warm", "Hi Candy! Thanks for following up — I'm still planning for a Dec 14 handover, so let's touch base closer to then for the updated quote. Appreciate your patience! 😊"],
        ["Defer", "Hi Candy, thanks for the reminder! Let me check my schedule for the Dec 14 handover and get back to you with an update later today."],
      ),
      { offer: "$20k", handover_date: "14 Dec 2026", purpose: "export" },
    ),
    triageRecord(
      "t-marcus",
      "conv-marcus",
      "pending_approval",
      "question_inquiry",
      4,
      "Asking about stock availability and bulk pricing for order ORD-0812.",
      "Share current availability and unit pricing.",
      "Hi Marcus, thanks for reaching out! Yes, stock is available — I'll send over the updated pricing breakdown shortly.",
      "ORD-0812",
      25,
      "Hello, is the batch still available? What's the unit pricing like for 50 units?",
      opts(
        ["Direct", "Hi Marcus, thanks for reaching out! Yes, stock is available — I'll send over the updated pricing breakdown shortly."],
        ["Warm", "Hi Marcus! Great to hear from you — yes, we have stock ready for 50 units. Let me send over the pricing sheet and delivery lead time. 😊"],
        ["Defer", "Hi Marcus, thanks for checking! Our team is finalizing this week's pricing sheet — I'll send the updated quote by end of day."],
      ),
      { quantity: "50 units" },
    ),
    triageRecord(
      "t-spam",
      "conv-spam",
      "pending_approval",
      "spam_noise",
      1,
      "Unsolicited loan-promotion broadcast.",
      "Dismiss — no response needed.",
      SPAM_DECLINE,
      null,
      40,
      "Congratulations! You qualify for our lowest-rate business loan. Reply YES to proceed.",
      opts(
        ["Polite Decline", SPAM_DECLINE],
        ["No Reply (Dismiss)", ""],
      ),
    ),
    triageRecord(
      "t-raymond",
      "conv-raymond",
      "pending_approval",
      "document_request",
      3,
      "Requests the signed PDF agreement and delivery timeline.",
      "Send the signed PDF and confirm the delivery date.",
      "Hi Raymond, I'll send the signed PDF over shortly — delivery is scheduled for end of next week.",
      "DOC-1102",
      55,
      "Could you send me the signed agreement PDF? Also when is delivery scheduled?",
      opts(
        ["Direct", "Hi Raymond, I'll send the signed PDF over shortly — delivery is scheduled for end of next week."],
        ["Warm", "Hi Raymond! Of course — sending the signed agreement PDF now. Delivery is lined up for end of next week, let me know if you need anything else! 😊"],
        ["Defer", "Hi Raymond, sure thing — I'm double-checking the final countersigned copy with our team and will send it over today."],
      ),
    ),
    triageRecord(
      "t-randall",
      "conv-spam-old",
      "dismissed",
      "spam_noise",
      1,
      "Forwarded promotional flyer; noise.",
      "Dismiss — no response needed.",
      SPAM_DECLINE,
      null,
      90,
      "Forwarded: LAST CHANCE for 50% off crypto signals!!!",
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
    { id: "conv-candy", status: "action_needed", last_message_at: iso(8), created_at: iso(600), contact: byId("c-candy") },
    { id: "conv-marcus", status: "action_needed", last_message_at: iso(25), created_at: iso(480), contact: byId("c-marcus") },
    { id: "conv-spam", status: "action_needed", last_message_at: iso(40), created_at: iso(460), contact: byId("c-fifo") },
    { id: "conv-raymond", status: "waiting_on_client", last_message_at: iso(50), created_at: iso(420), contact: byId("c-raymond") },
    { id: "conv-sarah", status: "closed", last_message_at: iso(30), created_at: iso(540), contact: byId("c-sarah") },
  ];
}

function makeThreads(): Record<string, ThreadMessage[]> {
  return {
    "conv-candy": [
      {
        id: "mock-candy-1",
        fromMe: false,
        quotable: true,
        direction: "inbound",
        content: "Hi, just checked — we'd like to offer around $20k for export, valid for one week.",
        created_at: iso(120),
      },
      {
        id: "mock-candy-2",
        fromMe: true,
        quotable: true,
        direction: "outbound",
        content: "Thanks for the update. My handover date will only be closer to Dec 14, so we'll quote again nearer to date?",
        created_at: iso(90),
      },
      {
        id: "mock-candy-3",
        fromMe: false,
        quotable: true,
        direction: "inbound",
        content: "yes",
        created_at: iso(85),
        quoted: {
          id: "mock-candy-2",
          fromMe: true,
          senderName: "You",
          text: "Thanks for the update. My handover date will only be closer to Dec 14, so we'll quote again nearer to date?",
        },
      },
      {
        id: "mock-candy-4",
        fromMe: false,
        quotable: true,
        direction: "inbound",
        content: "Hello, are u still need quote regarding ur car?",
        created_at: iso(30),
      },
      {
        id: "mock-candy-5",
        fromMe: false,
        quotable: true,
        direction: "inbound",
        content: "Hi, still waiting ur update ya",
        created_at: iso(8),
      },
    ],
    "conv-raymond": [
      {
        id: "mock-raymond-1",
        fromMe: false,
        quotable: true,
        direction: "inbound",
        content: "Could you send me the signed agreement PDF?",
        created_at: iso(60),
      },
      {
        id: "mock-raymond-2",
        fromMe: true,
        quotable: true,
        direction: "outbound",
        content: "Hi Raymond, sending the PDF over now — one moment please.",
        created_at: iso(55),
        quoted: {
          id: "mock-raymond-1",
          fromMe: false,
          senderName: "Raymond Tan",
          text: "Could you send me the signed agreement PDF?",
        },
      },
      {
        id: "mock-raymond-3",
        fromMe: true,
        quotable: true,
        direction: "outbound",
        content: "Apologies for the delay — I'll confirm the delivery date with logistics and revert today.",
        created_at: iso(50),
      },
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
    "conv-candy": memory(
      "conv-candy",
      "First Motoring - Candy offered ~$20k for car export with handover planned around 14 Dec 2026 and is following up for an update. Next action: confirm whether the $20k quote still holds or re-quote closer to Dec 14.",
      { name: "First Motoring - Candy", offer: "$20k", purpose: "export", handover_date: "14 Dec 2026" },
      "",
      "direct",
      8,
    ),
    "conv-marcus": memory(
      "conv-marcus",
      "Marcus Chen is asking about stock availability and unit pricing for 50 units (ORD-0812). Next action: share current availability and unit pricing breakdown.",
      { name: "Marcus Chen", reference: "ORD-0812", quantity: "50 units" },
      "",
      "curious",
      25,
    ),
    "conv-raymond": memory(
      "conv-raymond",
      "Raymond Tan is waiting on the signed agreement PDF and delivery date confirmation (DOC-1102). Next action: send the signed PDF and confirm the delivery date.",
      { name: "Raymond Tan", reference: "DOC-1102" },
      "",
      "practical",
      50,
    ),
    "conv-spam": memory(
      "conv-spam",
      "Promo Blaster sent an unsolicited loan-promotion broadcast. Next action: dismiss — no response needed.",
      { name: "Promo Blaster" },
      "",
      "spammy",
      40,
    ),
  };
}

export interface MockBoardState extends BoardStateSnapshot {
  auto_draft_from_version?: number | null;
}

export interface MockState {
  contacts: DashboardContact[];
  conversations: MockConversation[];
  triage: MockTriageRecord[];
  threads: Record<string, ThreadMessage[]>;
  memories: Record<string, ChatMemorySummary>;
  /** K2a manual board state per conversation (moved_at / board_version). */
  boardStates: Record<string, MockBoardState>;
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
      boardStates: {},
      seq: 0,
    };
  }
  return state;
}

/** Advance (or create) one conversation's board state; returns the snapshot. */
function advanceBoardState(
  s: MockState,
  conversationId: string,
  manualColumn: BoardColumnId,
  movedAt: string,
  autoDraftFromVersion?: number | null,
): MockBoardState {
  const next: MockBoardState = {
    manual_column: manualColumn,
    moved_at: movedAt,
    board_version: (s.boardStates[conversationId]?.board_version ?? 0) + 1,
    auto_draft_from_version: autoDraftFromVersion ?? null,
  };
  s.boardStates[conversationId] = next;
  return next;
}

/** Project a mock triage record into the shared board-projection shape (K1). */
function toBoardRecord(row: MockTriageRecord): BoardTriageRecord {
  return {
    id: row.id,
    conversation_id: row.conversation_id,
    status: row.status,
    category: row.category,
    urgency_score: row.urgency_score,
    extracted_entities: row.extracted_entities,
    summary: row.summary,
    recommended_action: row.recommended_action,
    draft_reply: row.draft_reply,
    draft_options: row.draft_options,
    raw_message: row.message,
    created_at: row.created_at,
  };
}

/**
 * K3 shadow mode (deterministic mock): the Gemini Decisions API runs against
 * the two spam fixtures so the shadow badge is visible and testable in Mock
 * Mode without any network. Both agree with Stage 2's `spam_noise` call —
 * disagreement styling comes from real rows only.
 */
const MOCK_SHADOW_DECISIONS: Record<string, ShadowDecisionSummary> = {
  "conv-spam": {
    model: "gemini-decision-1",
    source: "gemini",
    isSpamProb: 0.96,
    needsAttentionProb: 0.04,
    disposition: "spam_noise",
    disagreesWithStage2: false,
    errorCode: null,
  },
  "conv-spam-old": {
    model: "gemini-decision-1",
    source: "gemini",
    isSpamProb: 0.98,
    needsAttentionProb: 0.02,
    disposition: "spam_noise",
    disagreesWithStage2: false,
    errorCode: null,
  },
};

function attachMockShadowDecisions(
  cards: DashboardCard[],
): DashboardCard[] {
  return cards.map((card) => ({
    ...card,
    shadowDecision: MOCK_SHADOW_DECISIONS[card.conversationId] ?? null,
  }));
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
  // K2a: conversations moved while they had no conversation row yet (orphan
  // triage history) still surface — synthesize their board-state-governed row.
  const conversationIds = new Set(s.conversations.map((c) => c.id));
  const movedOrphans = Object.entries(s.boardStates)
    .filter(([id]) => !conversationIds.has(id))
    .map(([id, boardState]) => {
      const latest = [...s.triage]
        .filter((r) => r.conversation_id === id)
        .sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
      const contact =
        s.contacts.find((c) => c.id === id) ?? {
          id,
          display_name: id,
          phone: null,
          sender_role: null,
          first_ref_tag: null,
          persona: {},
          created_at: latest?.created_at ?? boardState.moved_at,
        };
      return {
        id,
        status: "unprocessed" as const,
        last_message_at: latest?.created_at ?? boardState.moved_at,
        created_at: latest?.created_at ?? boardState.moved_at,
        contact,
      };
    });

  // Single-column-per-conversation projection shared with the local backend
  // (K1/K2a): every conversation lands in at most one column, never duplicated.
  const projection = projectBoardColumns({
    conversations: [...s.conversations, ...movedOrphans].map((conv) => ({
      id: conv.id,
      status: conv.status,
      last_message_at: conv.last_message_at,
      contact: conv.contact,
      memory: s.memories[conv.id] ?? null,
      boardState: s.boardStates[conv.id] ?? null,
    })),
    triageRecords: s.triage.map(toBoardRecord),
    contactFor: (conversationId) =>
      s.conversations.find((c) => c.id === conversationId)?.contact ?? null,
    memoryFor: (conversationId) => s.memories[conversationId] ?? null,
  });
  return {
    actionNeeded: attachMockShadowDecisions(projection.actionNeeded),
    waitingOnClient: attachMockShadowDecisions(projection.waitingOnClient),
    handled: attachMockShadowDecisions(projection.handled),
    dismissed: attachMockShadowDecisions(projection.dismissed),
    contacts: s.contacts,
    chats: mockChats(),
  };
}

export function mockThreadMessages(conversationId: string): ThreadMessage[] | null {
  const s = mockState();
  if (s.threads[conversationId]) return s.threads[conversationId];
  const conv = s.conversations.find((c) => c.id === conversationId);
  if (!conv) return null;
  const triage = s.triage.find((r) => r.conversation_id === conversationId);
  if (!triage) return null;
  const seeded: ThreadMessage[] = [
    {
      id: `mock-${conversationId}-1`,
      fromMe: false,
      quotable: true,
      direction: "inbound",
      content: triage.message,
      created_at: triage.created_at,
    },
  ];
  s.threads[conversationId] = seeded;
  return seeded;
}

// ---- Per-chat mini-memory (RAM-only — mock mode never touches crm.db) ----

export function mockChatMemory(conversationId: string): ChatMemorySummary | null {
  return mockState().memories[conversationId] ?? null;
}

export interface MockChatMemoryPatch {
  summary?: string;
  facts?: Record<string, string>;
  open_commitments?: string;
  tone?: string;
  customInstructions?: string;
}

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
    customInstructions: patch.customInstructions ?? existing?.customInstructions ?? "",
    last_message_ts: existing?.last_message_ts ?? 0,
    updated_at: new Date().toISOString(),
  };
  s.memories[conversationId] = updated;
  notifyListeners();
  return updated;
}

export function mockRegenerateConversation(
  conversationId: string,
  instanceContext?: string,
  chatInstructions?: string,
  stage2Only?: boolean,
  mode?: "both" | "stage1" | "stage2",
  includeEmojis?: boolean,
  expectedBoardVersion?: number,
): {
  card: DashboardCard | null;
  memory: ChatMemorySummary | null;
  instanceContext: string;
  chatInstructions: string;
  draftEmojisEnabled: boolean;
  /** K2d: true when the board_version fence lost — no draft was written. */
  boardVersionConflict?: boolean;
  warning?: string;
} | null {
  const s = mockState();
  const conv = s.conversations.find((c) => c.id === conversationId);
  if (!conv) return null;

  const effectiveMode = mode ?? (stage2Only ? "stage2" : "both");

  if (instanceContext !== undefined) {
    writeInstanceSettings({ instance_context: instanceContext });
  }
  if (includeEmojis !== undefined) {
    writeInstanceSettings({ draft_emojis_enabled: includeEmojis });
  }
  const currentSettings = readInstanceSettings();
  const effectiveContext =
    instanceContext !== undefined
      ? instanceContext.trim()
      : currentSettings.instance_context.trim();
  const effectiveIncludeEmojis =
    includeEmojis !== undefined ? includeEmojis : currentSettings.draft_emojis_enabled;

  const thread = mockThreadMessages(conversationId) ?? [];
  const waMessages: WaMessage[] = thread.map((m, idx) => ({
    chat_jid: conversationId,
    id: m.id ?? `mock-msg-${idx}`,
    from_me: m.direction === "outbound" ? 1 : 0,
    sender_jid: null,
    push_name: m.direction === "inbound" ? conv.contact.display_name : null,
    text: m.content,
    status: 0,
    timestamp: Math.floor(new Date(m.created_at).getTime() / 1000),
    raw: null,
    quoted: m.quoted
      ? {
          id: m.quoted.id,
          fromMe: m.quoted.fromMe,
          sender: m.quoted.senderName ?? null,
          text: m.quoted.text,
        }
      : null,
  }));

  const existingMem = s.memories[conversationId] ?? null;
  const effectiveChatInstructions =
    chatInstructions !== undefined
      ? chatInstructions.trim()
      : (existingMem?.customInstructions ?? "").trim();
  const nowIso = new Date().toISOString();
  const combinedNote = effectiveChatInstructions || effectiveContext;
  let updatedMem: ChatMemorySummary | null = existingMem;
  if (effectiveMode === "stage2") {
    if (existingMem) {
      updatedMem = {
        ...existingMem,
        customInstructions: effectiveChatInstructions,
        updated_at: chatInstructions !== undefined ? nowIso : existingMem.updated_at,
      };
      s.memories[conversationId] = updatedMem;
    } else if (effectiveChatInstructions) {
      updatedMem = {
        conversationId,
        summary: "",
        facts: {},
        open_commitments: "",
        tone: "",
        customInstructions: effectiveChatInstructions,
        last_message_ts: 0,
        updated_at: nowIso,
      };
      s.memories[conversationId] = updatedMem;
    }
  } else {
    const existingRow = existingMem
      ? {
          conversation_id: existingMem.conversationId,
          summary: existingMem.summary,
          facts: existingMem.facts,
          open_commitments: existingMem.open_commitments,
          tone: existingMem.tone,
          custom_instructions: existingMem.customInstructions ?? "",
          last_message_ts: existingMem.last_message_ts,
          updated_at: existingMem.updated_at,
        }
      : null;
    const memUpdate = mockMemoryUpdate(existingRow, waMessages);
    updatedMem = {
      conversationId,
      summary: memUpdate.summary,
      facts: {
        ...memUpdate.facts,
        ...(effectiveContext ? { default_context: effectiveContext.slice(0, 80) } : {}),
        ...(effectiveChatInstructions ? { chat_instructions: effectiveChatInstructions.slice(0, 80) } : {}),
      },
      open_commitments: memUpdate.open_commitments,
      tone: memUpdate.tone,
      customInstructions: effectiveChatInstructions,
      last_message_ts: Math.max(existingMem?.last_message_ts ?? 0, ...waMessages.map((m) => m.timestamp)),
      updated_at: nowIso,
    };
    s.memories[conversationId] = updatedMem;
  }

  let record = s.triage.find((r) => r.conversation_id === conversationId && r.status === "pending_approval")
    ?? s.triage.find((r) => r.conversation_id === conversationId);

  if (effectiveMode === "stage1") {
    notifyListeners();
    const stage1Card = record
      ? buildTriageCard(
          toBoardRecord(record),
          conv.contact,
          record.status,
          updatedMem,
          s.boardStates[conversationId]?.board_version ?? 0,
          s.boardStates[conversationId]?.manual_column ?? null,
        )
      : null;
    return {
      // K3: the card carries the conversation's latest shadow decision.
      card: stage1Card
        ? { ...stage1Card, shadowDecision: MOCK_SHADOW_DECISIONS[conversationId] ?? null }
        : null,
      memory: updatedMem,
      instanceContext: effectiveContext,
      chatInstructions: effectiveChatInstructions,
      draftEmojisEnabled: effectiveIncludeEmojis,
    };
  }

  const latestInbound = [...thread].reverse().find((m) => m.direction === "inbound");
  const latestText = latestInbound?.content ?? thread[thread.length - 1]?.content ?? "";
  const triage = mockTriageResult(latestText, { includeEmojis: effectiveIncludeEmojis });

  // K2d board_version fence: drop the stale generation when the board moved
  // since the caller observed it (Undo wins over in-flight draft generation).
  const existingBoardVersion = s.boardStates[conversationId]?.board_version ?? 0;
  if (
    expectedBoardVersion !== undefined &&
    existingBoardVersion !== expectedBoardVersion
  ) {
    notifyListeners();
    return {
      card: null,
      memory: updatedMem,
      instanceContext: effectiveContext,
      chatInstructions: effectiveChatInstructions,
      draftEmojisEnabled: effectiveIncludeEmojis,
      boardVersionConflict: true,
      warning: "Board state changed during draft generation — refresh and retry",
    };
  }

  // Replay-safe reopen (K1): a historical approved / dismissed / superseded
  // record is NEVER mutated back to pending_approval. Refresh the
  // conversation's existing pending working record in place; otherwise
  // create a fresh reopen record (id "t-reopen-*", created_at = now).
  const contextEntities = combinedNote ? { context: combinedNote.slice(0, 60) } : {};
  const summary = combinedNote
    ? `${triage.summary} (Context: ${combinedNote.slice(0, 60)})`
    : triage.summary;
  let working = s.triage.find(
    (r) => r.conversation_id === conversationId && r.status === "pending_approval",
  );
  if (working) {
    working.category = triage.category;
    working.urgency_score = triage.urgency;
    working.extracted_entities = { ...triage.extracted_entities, ...contextEntities, mock: true };
    working.summary = summary;
    working.recommended_action = triage.recommended_action;
    working.draft_reply = triage.draft_reply;
    working.draft_options = triage.draft_replies;
  } else {
    s.seq += 1;
    working = {
      id: `t-reopen-${s.seq}`,
      conversation_id: conversationId,
      status: "pending_approval",
      category: triage.category,
      urgency_score: triage.urgency,
      extracted_entities: { ...triage.extracted_entities, ...contextEntities, mock: true },
      summary,
      recommended_action: triage.recommended_action,
      draft_reply: triage.draft_reply,
      draft_options: triage.draft_replies,
      created_at: nowIso,
      message: latestText,
    };
    s.triage.push(working);
  }
  conv.status = "action_needed";
  advanceBoardState(s, conversationId, "action", nowIso, expectedBoardVersion ?? null);
  notifyListeners();
  // K2a/K2d: stamp the regenerated card with the board snapshot it was
  // generated against (post-reopen "action" state) so the UI's next move /
  // regenerate fences against the version this draft actually observed.
  const regeneratedCard = buildTriageCard(
    toBoardRecord(working),
    conv.contact,
    "pending_approval",
    updatedMem,
    s.boardStates[conversationId]?.board_version ?? 0,
    s.boardStates[conversationId]?.manual_column ?? null,
  );
  return {
    // K3: the card carries the conversation's latest shadow decision.
    card: { ...regeneratedCard, shadowDecision: MOCK_SHADOW_DECISIONS[conversationId] ?? null },
    memory: updatedMem,
    instanceContext: effectiveContext,
    chatInstructions: effectiveChatInstructions,
    draftEmojisEnabled: effectiveIncludeEmojis,
  };
}

function resolveMockQuoted(
  thread: ThreadMessage[],
  contactName: string | null,
  quoted?: QuotedMessageRef,
): { ok: true; preview: QuotedMessagePreview | null } | { ok: false; status: 400 | 404; message: string } {
  if (!quoted) return { ok: true, preview: null };
  const target = thread.find(
    (m) =>
      m.id === quoted.id &&
      (quoted.fromMe === undefined || Boolean(m.fromMe ?? m.direction === "outbound") === quoted.fromMe),
  );
  if (!target) {
    return { ok: false, status: 404, message: "quoted message not found" };
  }
  if (target.quotable === false) {
    return { ok: false, status: 400, message: "message type cannot be quoted" };
  }
  const fromMe = Boolean(target.fromMe ?? target.direction === "outbound");
  return {
    ok: true,
    preview: {
      id: target.id ?? quoted.id,
      fromMe,
      senderName: fromMe ? "You" : (target.senderName ?? contactName ?? null),
      text: target.content,
    },
  };
}

export function mockTriageAction(
  action: "approve" | "dismiss",
  triageId: string,
  draftText?: string,
  quoted?: QuotedMessageRef,
): { ok: true; sentMessage?: ThreadMessage } | { ok: false; status: 404 | 400 | 409 | 500; message: string } {
  const s = mockState();
  const record = s.triage.find((r) => r.id === triageId);
  if (!record) return { ok: false, status: 404, message: "Triage record not found" };
  // Idempotency guard BEFORE any write: a record that already left
  // pending_approval (approved / dismissed / superseded) must never act again.
  if (record.status !== "pending_approval") {
    return {
      ok: false,
      status: 409,
      message: `Triage record already processed (${record.status})`,
    };
  }
  const conversation = s.conversations.find((c) => c.id === record.conversation_id);
  if (!conversation || !conversation.contact?.phone) {
    return { ok: false, status: 500, message: "Cannot resolve recipient phone for this conversation" };
  }
  if (action === "dismiss") {
    record.status = "dismissed";
    // K2a: a dismissal is a board transition (parity with dismissTriageAtomic).
    advanceBoardState(s, record.conversation_id, "dismissed", new Date().toISOString());
    notifyListeners();
    return { ok: true };
  }
  const existingThread = s.threads[record.conversation_id] ?? mockThreadMessages(record.conversation_id) ?? [];
  const quotedRes = resolveMockQuoted(existingThread, conversation.contact.display_name, quoted);
  if (!quotedRes.ok) return quotedRes;

  const nowIso = new Date().toISOString();
  const sentText = (draftText ?? record.draft_reply ?? "").trim();
  let sentMessage: ThreadMessage | undefined;
  if (sentText) {
    s.seq += 1;
    sentMessage = {
      id: `mock-out-${s.seq}`,
      fromMe: true,
      quotable: true,
      direction: "outbound",
      content: sentText,
      created_at: nowIso,
      senderName: null,
      media: null,
      quoted: quotedRes.preview,
    };
    s.threads[record.conversation_id] = [...existingThread, sentMessage];
  }
  record.status = "approved";
  conversation.status = "waiting_on_client";
  conversation.last_message_at = nowIso;
  // K2a: an approval is a board transition too (parity with approveTriageAtomic).
  advanceBoardState(s, record.conversation_id, "pending", nowIso);
  notifyListeners();
  return { ok: true, ...(sentMessage ? { sentMessage } : {}) };
}

export function mockSendChatMessage(
  conversationId: string,
  text: string,
  quoted?: QuotedMessageRef,
): { ok: true; message: ThreadMessage } | { ok: false; status: 400 | 404; message: string } {
  const trimmed = text.trim();
  if (!trimmed) return { ok: false, status: 400, message: "Message text is required" };
  const s = mockState();
  const conv = s.conversations.find((c) => c.id === conversationId);
  if (!conv) return { ok: false, status: 404, message: "Conversation not found" };

  const existingThread = s.threads[conversationId] ?? mockThreadMessages(conversationId) ?? [];
  const quotedRes = resolveMockQuoted(existingThread, conv.contact.display_name, quoted);
  if (!quotedRes.ok) return quotedRes;

  const nowIso = new Date().toISOString();
  s.seq += 1;
  const msg: ThreadMessage = {
    id: `mock-out-${s.seq}`,
    fromMe: true,
    quotable: true,
    direction: "outbound",
    content: trimmed,
    created_at: nowIso,
    senderName: null,
    media: null,
    quoted: quotedRes.preview,
  };
  s.threads[conversationId] = [...existingThread, msg];
  conv.last_message_at = nowIso;
  // K2a board-aware reconcile (parity with reconcileOutboundMessage): a
  // genuinely newer outbound message supersedes pending drafts and wins the
  // conversation into Pending on Recipient (even overriding a manual Handled
  // move); a replayed send at/before moved_at never undoes a manual move or
  // drops a newer draft.
  const boardState = s.boardStates[conversationId];
  if (boardState) {
    if (nowIso > boardState.moved_at) {
      for (const rec of s.triage) {
        if (rec.conversation_id === conversationId && rec.status === "pending_approval") {
          rec.status = "superseded";
        }
      }
      conv.status = "waiting_on_client";
      advanceBoardState(s, conversationId, "pending", nowIso);
    }
  } else {
    for (const rec of s.triage) {
      if (rec.conversation_id === conversationId && rec.status === "pending_approval") {
        rec.status = "superseded";
      }
    }
    if (conv.status !== "closed") {
      conv.status = "waiting_on_client";
      advanceBoardState(s, conversationId, "pending", nowIso);
    }
  }
  notifyListeners();
  return { ok: true, message: msg };
}

export interface MockMoveResult {
  ok: boolean;
  status: number;
  code?: string;
  message?: string;
  conversationId?: string;
  targetColumn?: BoardColumnId;
  previousColumn?: BoardColumnId | null;
  previousTriageId?: string | null;
  boardVersion?: number;
  needsDraft?: boolean;
  currentVersion?: number;
  /** Re-projected card after the move (null on failure / when unplaced). */
  card?: DashboardCard | null;
}

/**
 * Move one conversation to a Kanban column in mock mode (K2a) — the exact
 * contract twin of `moveConversation` / `localMoveConversation`: 404 on
 * unknown conversations, 409 compare-and-set on `expectedVersion`, Undo
 * fields (`previousColumn` / `previousTriageId`), `needsDraft` for the
 * regenerate flow, and a re-projected card. NEVER sends a WhatsApp message.
 */
export function mockMoveConversation(
  conversationId: string,
  targetColumn: BoardColumnId,
  opts?: { expectedVersion?: number; restoreTriageId?: string; isUndo?: boolean },
): MockMoveResult {
  const s = mockState();
  let conv = s.conversations.find((c) => c.id === conversationId);
  if (!conv) {
    const orphan = s.triage.find((r) => r.conversation_id === conversationId);
    if (!orphan) {
      return { ok: false, status: 404, code: "not_found", message: "Conversation not found" };
    }
    // Orphan triage history: materialize fallback contact + conversation rows
    // (parity with crm-db moveConversation; never clobbers persisted names).
    const nowIso = new Date().toISOString();
    let contact = s.contacts.find((c) => c.id === conversationId);
    if (!contact) {
      contact = {
        id: conversationId,
        display_name: conversationId,
        phone: null,
        sender_role: "unknown",
        first_ref_tag: null,
        persona: {},
        created_at: nowIso,
      };
      s.contacts.push(contact);
    }
    conv = {
      id: conversationId,
      status: "unprocessed",
      last_message_at: nowIso,
      created_at: nowIso,
      contact,
    };
    s.conversations.push(conv);
  }

  // Project the CURRENT placement BEFORE any mutation (Undo target).
  const boardState = s.boardStates[conversationId] ?? null;
  const currentVersion = boardState?.board_version ?? 0;
  const matchesAutoDraftBase =
    opts?.isUndo === true &&
    boardState?.auto_draft_from_version !== null &&
    boardState?.auto_draft_from_version !== undefined &&
    opts?.expectedVersion === boardState.auto_draft_from_version;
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
  const records = s.triage.filter((r) => r.conversation_id === conversationId);
  const previousTriageId =
    [...records]
      .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id))
      .find((r) => r.status === "pending_approval")?.id ?? null;
  const previousColumn = conversationColumn(
    projectBoardColumns({
      conversations: [
        {
          id: conv.id,
          status: conv.status,
          last_message_at: conv.last_message_at,
          contact: conv.contact,
          memory: s.memories[conversationId] ?? null,
          boardState,
        },
      ],
      triageRecords: records.map(toBoardRecord),
    }),
    conversationId,
  );

  const nowIso = new Date().toISOString();
  let activePendingId: string | null = previousTriageId;
  let needsDraft = false;

  if (targetColumn === "pending") {
    for (const rec of records) {
      if (rec.status === "pending_approval") rec.status = "superseded";
    }
    conv.status = "waiting_on_client";
    activePendingId = null;
  } else if (targetColumn === "handled") {
    conv.status = "closed";
    for (const rec of records) {
      if (rec.status === "pending_approval") rec.status = "dismissed";
    }
    activePendingId = null;
  } else if (targetColumn === "dismissed") {
    for (const rec of records) {
      if (rec.status === "pending_approval") rec.status = "dismissed";
    }
    if (conv.status === "action_needed" || conv.status === "closed") {
      conv.status = "unprocessed";
    }
    activePendingId = null;
  } else {
    // "action": reopen into Action Needed.
    conv.status = "action_needed";
    if (!activePendingId && opts?.restoreTriageId) {
      const src = records.find((r) => r.id === opts.restoreTriageId);
      // NEVER resurrect an `approved` row — only dismissed/superseded drafts
      // restore, and only when no active draft already occupies the slot.
      if (src && (src.status === "dismissed" || src.status === "superseded")) {
        s.seq += 1;
        const reopenId = `t-reopen-${s.seq}`;
        s.triage.push({
          id: reopenId,
          conversation_id: conversationId,
          status: "pending_approval",
          category: src.category,
          urgency_score: src.urgency_score,
          extracted_entities: src.extracted_entities,
          summary: src.summary,
          recommended_action: src.recommended_action,
          draft_reply: src.draft_reply,
          draft_options: src.draft_options,
          created_at: nowIso,
          message: src.message,
        });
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

  const nextBoard = advanceBoardState(s, conversationId, targetColumn, nowIso);
  const boardVersion = nextBoard.board_version;

  // Re-project the moved conversation so the UI gets the fresh card.
  const freshRecords = s.triage.filter((r) => r.conversation_id === conversationId);
  const projection = projectBoardColumns({
    conversations: [
      {
        id: conv.id,
        status: conv.status,
        last_message_at: conv.last_message_at,
        contact: conv.contact,
        memory: s.memories[conversationId] ?? null,
        boardState: s.boardStates[conversationId],
      },
    ],
    triageRecords: freshRecords.map(toBoardRecord),
  });
  const card =
    [...projection.actionNeeded, ...projection.waitingOnClient, ...projection.handled, ...projection.dismissed].find(
      (c) => c.conversationId === conversationId,
    ) ?? null;

  notifyListeners();
  return {
    ok: true,
    status: 200,
    conversationId,
    targetColumn,
    previousColumn,
    previousTriageId,
    boardVersion,
    needsDraft,
    card: card
      ? { ...card, shadowDecision: MOCK_SHADOW_DECISIONS[conversationId] ?? null }
      : card,
  };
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
    s.threads[conversationId] = [
      {
        id: messageId,
        fromMe: false,
        quotable: true,
        direction: "inbound",
        content,
        created_at: nowIso,
      },
    ];
  } else {
    conversation.status = "action_needed";
    conversation.last_message_at = nowIso;
    s.threads[conversationId] = [
      ...(s.threads[conversationId] ?? []),
      {
        id: messageId,
        fromMe: false,
        quotable: true,
        direction: "inbound",
        content,
        created_at: nowIso,
      },
    ];
  }

  const existingMemory = s.memories[conversationId] ?? null;
  const existingRow = existingMemory
    ? {
        conversation_id: existingMemory.conversationId,
        summary: existingMemory.summary,
        facts: existingMemory.facts,
        open_commitments: existingMemory.open_commitments,
        tone: existingMemory.tone,
        custom_instructions: existingMemory.customInstructions ?? "",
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
    customInstructions: existingMemory?.customInstructions ?? "",
    last_message_ts: Math.max(existingRow?.last_message_ts ?? 0, nowTs),
    updated_at: nowIso,
  };

  // K2a board-aware inbound parity (recordInboundTriageAtomic): a newer
  // inbound message wins the conversation back into Action Needed; a stale
  // catch-up message at/before moved_at lands as historical `superseded` and
  // never undoes a manual move.
  const boardState = s.boardStates[conversationId];
  const staleCatchUp = Boolean(boardState && nowIso <= boardState.moved_at);
  s.triage.push({
    id: messageId,
    conversation_id: conversationId,
    status: staleCatchUp ? "superseded" : "pending_approval",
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
  if (!staleCatchUp) {
    advanceBoardState(s, conversationId, "action", nowIso);
  }
  notifyListeners();
}
