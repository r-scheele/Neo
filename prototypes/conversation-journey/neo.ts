// Neo itself, used by every arm as the only way to read or change anything.
import { openDatabase, type AppDatabase } from "../../platform/neo-api/src/shared/db";
import type { ConversationPlanner } from "../../platform/neo-api/src/shared/commerce-conversation-contracts";
import { ingestWhatsAppWebhook, mockConversationPlanner } from "../../whatsapp/neo-commerce/src/commerce-conversation";
import type { Records } from "./journey";

export type Control = { id: string; title: string };
export type NeoReply = { body: string; controls: Control[] };

export const database = (url: string) => openDatabase(url, { schema: "public", dropSchemaOnClose: false });

export async function neoTurn(db: AppDatabase, phone: string, eventId: string, body: string, messageType: "text" | "interactive" = "text",
  model?: ConversationPlanner): Promise<NeoReply> {
  const result: any = await ingestWhatsAppWebhook(db, {
    verifiedEvent: { eventId, providerMessageId: eventId, fromPhoneNumber: phone, body, messageType, rawPayload: {},
      channelRoute: { tenantId: "neo", routeId: "commerce-primary", domain: "commerce", environment: "test", enabled: true, channel: "whatsapp" } as never },
    conversationPlanner: model ?? mockConversationPlanner, assistantToolsEnabled: Boolean(model),
    privateTurnsEnabled: true, homesBrowseTenantId: "neo-homes", savedRequestsEnabled: true,
    reminderDeliveryAvailable: async () => true,
  });
  // A redelivery returns no reply: Neo committed it the first time and its outbox sends it. Read that stored reply.
  const outbound = result.duplicate ? await db.queryOne<{ body: string; raw_payload: string }>(`SELECT body, raw_payload::text AS raw_payload FROM message_events
    WHERE chat_session_id=$1 AND direction='outbound' AND created_at >= $2 ORDER BY created_at LIMIT 1`, [result.message.chatSessionId, result.message.createdAt])
    .then((row) => row && { body: row.body, rawPayload: JSON.parse(row.raw_payload) }) : result.outboundMessage;
  const interactive = outbound?.rawPayload?.interactive;
  const controls: any[] = interactive?.type === "button" ? interactive.buttons : interactive?.sections?.flatMap((s: any) => s.rows) ?? [];
  return { body: outbound?.body ?? "", controls: controls.map((c) => ({ id: c.id, title: c.title })) };
}

/** One database holds one customer's journey, so every row belongs to that customer. */
export async function records(db: AppDatabase): Promise<Records> {
  return {
    homes: await db.query<Records["homes"][number]>("SELECT area_label AS area, max_rent_minor_units::text AS rent, status FROM homes_search_subscriptions"),
    items: await db.query<Records["items"][number]>("SELECT state, requirements::text AS requirements FROM neo_demand_requests"),
    reminders: await db.query<Records["reminders"][number]>("SELECT t.state, r.request::text AS request FROM neo_reminders r JOIN neo_tasks t ON t.id=r.task_id"),
  };
}
