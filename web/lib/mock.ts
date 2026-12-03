import type {
  ChatMemorySummary,
  ChatSummary,
  DashboardCard,
  DashboardContact,
  DashboardPayload,
  DraftOption,
  QuotedMessagePreview,
  QuotedMessageRef,
  ThreadMessage,
} from "@/lib/dashboard";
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
): {
  card: DashboardCard | null;
  memory: ChatMemorySummary | null;
  instanceContext: string;
  chatInstructions: string;
  draftEmojisEnabled: boolean;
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
    return {
      card: record ? cardFromTriage(record, record.status) : null,
      memory: updatedMem,
      instanceContext: effectiveContext,
      chatInstructions: effectiveChatInstructions,
      draftEmojisEnabled: effectiveIncludeEmojis,
    };
  }

  const latestInbound = [...thread].reverse().find((m) => m.direction === "inbound");
  const latestText = latestInbound?.content ?? thread[thread.length - 1]?.content ?? "";
  const triage = mockTriageResult(latestText, { includeEmojis: effectiveIncludeEmojis });

  if (!record) {
    s.seq += 1;
    record = {
      id: `t-regen-${s.seq}`,
      conversation_id: conversationId,
      status: "pending_approval",
      category: triage.category,
      urgency_score: triage.urgency,
      extracted_entities: { ...triage.extracted_entities, mock: true },
      summary: triage.summary,
      recommended_action: triage.recommended_action,
      draft_reply: triage.draft_reply,
      draft_options: triage.draft_replies,
      created_at: nowIso,
      message: latestText,
    };
    s.triage.push(record);
  } else {
    record.status = "pending_approval";
    record.category = triage.category;
    record.urgency_score = triage.urgency;
    record.extracted_entities = {
      ...triage.extracted_entities,
      ...(combinedNote ? { context: combinedNote.slice(0, 60) } : {}),
      mock: true,
    };
    record.summary = combinedNote
      ? `${triage.summary} (Context: ${combinedNote.slice(0, 60)})`
      : triage.summary;
    record.recommended_action = triage.recommended_action;
    record.draft_reply = triage.draft_reply;
    record.draft_options = triage.draft_replies;
  }
  conv.status = "action_needed";
  notifyListeners();
  return {
    card: cardFromTriage(record, "pending_approval"),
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
): { ok: true; sentMessage?: ThreadMessage } | { ok: false; status: 404 | 400 | 500; message: string } {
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
  for (const rec of s.triage) {
    if (rec.conversation_id === conversationId && rec.status === "pending_approval") {
      rec.status = "superseded";
    }
  }
  if (conv.status !== "closed") {
    conv.status = "waiting_on_client";
  }
  notifyListeners();
  return { ok: true, message: msg };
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
