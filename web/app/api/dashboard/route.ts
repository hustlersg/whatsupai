import { NextResponse } from "next/server";
import { supabaseServiceClient } from "@/lib/supabase";
import { mockDashboardPayload } from "@/lib/mock";
import { isBackendConfigured, localDashboardPayload } from "@/lib/local-backend";
import {
  isServiceRoleConfigured,
  MISSING_ENV_MESSAGE,
  type DashboardCard,
  type DashboardContact,
  type DashboardPayload,
  type ListingChip,
} from "@/lib/dashboard";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Aggregated board payload for /dashboard. Service-role (server-side only).
 * The UI populates all 4 Kanban columns from this single response.
 */

const CONTACT_FIELDS = "display_name, phone, sender_role, persona";

function triageCard(row: Record<string, unknown>): DashboardCard {
  const conv = (row.conversations ?? {}) as Record<string, unknown>;
  const contact = (conv.contact ?? {}) as Record<string, unknown>;
  const message = (row.messages ?? {}) as Record<string, unknown>;
  const entities = row.extracted_entities;
  const refTag =
    entities && typeof entities === "object" && "ref_tag" in (entities as object)
      ? String((entities as Record<string, unknown>).ref_tag ?? "") || null
      : null;
  return {
    kind: "triage",
    triageId: String(row.id),
    conversationId: String(row.conversation_id ?? ""),
    status: String(row.status),
    displayName: (contact.display_name as string) ?? null,
    phone: (contact.phone as string) ?? null,
    senderRole: (contact.sender_role as string) ?? null,
    refTag,
    category: (row.category as string) ?? null,
    urgencyScore: (row.urgency_score as number) ?? null,
    entities: (entities as Record<string, unknown>) ?? null,
    summary: (row.summary as string) ?? null,
    recommendedAction: (row.recommended_action as string) ?? null,
    draftReply: (row.draft_reply as string) ?? null,
    rawMessage: (message.content as string) ?? null,
    createdAt: String(row.created_at ?? new Date().toISOString()),
  };
}

function conversationCard(row: Record<string, unknown>, status: string): DashboardCard {
  const contact = (row.contact ?? {}) as Record<string, unknown>;
  return {
    kind: "conversation",
    conversationId: String(row.id),
    status,
    displayName: (contact.display_name as string) ?? null,
    phone: (contact.phone as string) ?? null,
    senderRole: (contact.sender_role as string) ?? null,
    refTag: null,
    createdAt: String(row.last_message_at ?? row.created_at ?? new Date().toISOString()),
  };
}

export async function GET(): Promise<NextResponse> {
  if (process.env.TRIAGE_MOCK === "true") {
    return NextResponse.json(mockDashboardPayload());
  }
  if (isBackendConfigured()) {
    try {
      return NextResponse.json(await localDashboardPayload());
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown backend error";
      console.error("[dashboard] WhatsApp backend fetch failed:", message);
      return NextResponse.json({ error: "backend_error", message }, { status: 502 });
    }
  }
  if (!isServiceRoleConfigured()) {
    return NextResponse.json(
      { error: "not_configured", message: MISSING_ENV_MESSAGE },
      { status: 503 },
    );
  }

  const supabase = supabaseServiceClient();
  try {
    const [triageRes, conversationsRes, contactsRes] = await Promise.all([
      supabase
        .from("triage_records")
        .select(
          `id, conversation_id, status, category, urgency_score, extracted_entities,
           summary, recommended_action, draft_reply, created_at,
           conversations(status, contact:contacts(${CONTACT_FIELDS})),
           messages(content)`,
        )
        .in("status", ["pending_approval", "dismissed"])
        .order("created_at", { ascending: false })
        .limit(300),
      supabase
        .from("conversations")
        .select(`id, status, last_message_at, created_at, contact:contacts(${CONTACT_FIELDS})`)
        .in("status", ["waiting_on_client", "closed"])
        .order("last_message_at", { ascending: false })
        .limit(300),
      supabase
        .from("contacts")
        .select("id, display_name, phone, sender_role, first_ref_tag, persona, created_at")
        .order("created_at", { ascending: false })
        .limit(500),
    ]);

    if (triageRes.error) throw triageRes.error;
    if (conversationsRes.error) throw conversationsRes.error;
    if (contactsRes.error) throw contactsRes.error;

    const triageRows = (triageRes.data ?? []) as unknown as Record<string, unknown>[];
    const convRows = (conversationsRes.data ?? []) as unknown as Record<string, unknown>[];
    const contacts = (contactsRes.data ?? []) as unknown as DashboardContact[];

    const actionNeeded = triageRows
      .filter((r) => r.status === "pending_approval")
      .map(triageCard)
      .sort(
        (a, b) => (b.urgencyScore ?? 0) - (a.urgencyScore ?? 0) ||
          b.createdAt.localeCompare(a.createdAt),
      );
    const dismissed = triageRows
      .filter((r) => r.status === "dismissed")
      .map(triageCard);
    const waitingOnClient = convRows
      .filter((r) => r.status === "waiting_on_client")
      .map((r) => conversationCard(r, "waiting_on_client"));
    const handled = convRows
      .filter((r) => r.status === "closed")
      .map((r) => conversationCard(r, "closed"));

    const payload: DashboardPayload = {
      actionNeeded,
      waitingOnClient,
      handled,
      dismissed,
      contacts,
      boardMovesSupported: false,
    };
    return NextResponse.json(payload);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown database error";
    console.error("[dashboard] fetch failed:", message);
    return NextResponse.json({ error: "db_error", message }, { status: 500 });
  }
}