import { operationErrorMetadata } from "../../../platform/neo-api/src/neo-core/operation-telemetry";
import { maskLongNumbers } from "../../../platform/neo-api/src/shared/conversation-about-neo";
import { fixtureIntent, fixtureReply } from "./fixture-turn";
import { simulatedWatchRegistration } from "./property-watch-worker";
import { type HomeChange, type TurnFocus, homeQuestionAsked, openHomes, reviewHomeFocus, propertyWatch, propertyWatchIntent, stopMonitoring, noteSaving } from "./property-watch";
import { taskConversation, taskConversationIntent } from "./task-conversation";
import { redactSecretsDeep } from "../../../platform/neo-api/src/shared/secret-redaction";
import type { OpenItem } from "../../../platform/neo-api/src/shared/commerce-conversation-contracts";
import type { AppDatabase } from "../../../platform/neo-api/src/shared/db";
import type { RuntimeEnv } from "../../../platform/neo-api/src/shared/env";
import { canonicalEntryFromVerifiedRoute, canonicalParticipantPhoneKeyOf, isCanonicalParticipantTenant, resolveCanonicalParticipant, type CanonicalParticipantContext } from "../../../platform/neo-api/src/shared/identity";
import type { ChannelRoute } from "../../../platform/neo-api/src/shared/platform/channel-routing";
import type { WhatsAppInboundWebhookEvent } from "../../../platform/neo-api/src/shared/whatsapp-contracts";
import { presentPrivateReply, recordPrivateTurn, type PrivateReply, type PrivateWorkflow } from "./private-presentation";

type Probe = { focus?: TurnFocus; inboundEventId?: string; tenantId: string; routeId: string; phone: string; now: string; userId?: string; text?: string; choiceId?: string; homesBrowseTenantId?: string };
type Turn = Probe & { homeChange?: HomeChange; homeStop?: { item?: string }; unread?: boolean; registerWatch?: ReturnType<typeof simulatedWatchRegistration>; context: CanonicalParticipantContext; userId: string; eventId: string; deliveryAvailableAt?: (dueAt: string) => Promise<boolean>; deliveryAvailable?: boolean };
type Handler = {
  accepts: (db: AppDatabase, input: Probe) => Promise<boolean>;
  reply: (tx: AppDatabase, input: Turn) => Promise<PrivateReply | undefined>;
};
const handlers: Record<"reminder" | "property", Handler> = {
  property: { accepts: propertyWatchIntent, reply: propertyWatch },
  reminder: { accepts: taskConversationIntent, reply: taskConversation },
};
export type PrivateTurnOptions = {
  privateTurnsEnabled?: boolean;
  privateHomesRoute?: Pick<ChannelRoute, "tenantId" | "routeId" | "provider" | "accountId" | "addressId"> & { homesTenantId: string };
  reminderDeliveryAvailable?: (route: ChannelRoute, sender: string, dueAt: string, tx: AppDatabase) => Promise<boolean>;
  propertyDeliveryAvailable?: (route: ChannelRoute, sender: string) => Promise<boolean>;
};

export function verifiedPrivateHomesRoute(mapping: PrivateTurnOptions["privateHomesRoute"], route?: ChannelRoute) {
  if (!mapping || !route?.enabled || route.domain !== "commerce" || route.channel !== "whatsapp" || route.environment !== "staging") return;
  if (mapping.tenantId === route.tenantId && mapping.routeId === route.routeId && mapping.provider === "meta"
      && mapping.provider === route.provider && mapping.accountId && mapping.accountId === route.accountId
      && mapping.addressId && mapping.addressId === route.addressId && mapping.homesTenantId.trim()) return mapping;
}

export function privateRouteAllowed(route: ChannelRoute, phone: string, staging?: RuntimeEnv) {
  if (!route.enabled || route.domain !== "commerce" || route.channel !== "whatsapp") return false;
  if (!staging) return route.environment === "test" || route.environment === "local";
  if (route.environment !== "staging" || staging.APP_ENV !== "staging" || staging.STAGING_PRIVATE_TURNS_ENABLED !== true) return false;
  if (staging.STAGING_OPEN_ACCESS_ENABLED === true) return /^\+[1-9]\d{7,14}$/.test(phone);
  return staging.STAGING_ALLOWED_RECIPIENT_PHONES?.includes(phone) === true && staging.CLOSED_BETA_PHONE_NUMBERS?.includes(phone) === true;
}

/** The same connection, which refuses another query after this time. Several slow queries together would otherwise keep a reply waiting. */
function until(db: AppDatabase, milliseconds: number): AppDatabase {
  const end = performance.now() + milliseconds;
  return new Proxy(db, { get(target, key) {
    if (performance.now() > end) throw new Error("Reading the open items took too long.");
    const value = Reflect.get(target, key) as unknown;
    return typeof value === "function" ? value.bind(target) : value;
  } });
}

/**
 * What the verified sender has open on this number. The planner works without it, so a failed or slow read never stops a turn.
 * PostgreSQL ends a slow query itself: a turn holds one connection, so a query left running would keep the reply waiting.
 * The read is rolled back, never committed: after a lost connection the worker retries a message only while its turn has saved nothing.
 */
export async function openItemsFor(db: AppDatabase, event: WhatsAppInboundWebhookEvent, now: string, homesBrowseTenantId: string,
  chat: { sessionId?: string; inboundEventId?: string } = {}): Promise<OpenItem[] | undefined> {
  const route = event.channelRoute, phone = canonicalParticipantPhoneKeyOf(event.fromPhoneNumber);
  if (!route || !phone || event.messageType !== "text") return;
  try {
    let items: OpenItem[] | undefined;
    const done = new Error("Open items were read.");
    await db.transaction(async connection => {
      await connection.execute("SET LOCAL statement_timeout = '1s'");
      const tx = until(connection, 1_500);
      const user = await tx.queryOne<{ id: string }>("SELECT id FROM users WHERE phone_number=$1 AND identity_state='active'", [phone]);
      items = user && await openHomes(tx, { tenantId: route.tenantId, routeId: route.routeId, phone, userId: user.id, homesBrowseTenantId, now,
        focus: chat.sessionId ? { sessionId: chat.sessionId } : undefined, inboundEventId: chat.inboundEventId });
      throw done;
    }, { requireTopLevel: true }).catch(error => { if (error !== done) throw error; });
    return items?.length ? redactSecretsDeep(items).map(item => ({ ...item, label: maskLongNumbers(item.label),
      ...(item.waitingFor ? { waitingFor: maskLongNumbers(item.waitingFor) } : {}) })) : undefined;
  } catch (error) {
    console.warn("whatsapp.open_items.unread", operationErrorMetadata(error));
    return;
  }
}

// Only an intent read may run before the inbox duplicate check. A tap is never inferred from typed text.
export async function preparePrivateTurn(db: AppDatabase, event: WhatsAppInboundWebhookEvent, now: string,
  options: PrivateTurnOptions & { focus?: TurnFocus; provider?: { name: string }; assistantToolsEnabled?: boolean; stagingCommerceEnv?: RuntimeEnv; homesBrowseTenantId?: string; inboxEvent?: { id: string } },
  // `note_saving`: another answer goes out, and the open home only keeps the wish whether to save it.
  // `unread_home`: the planner failed. Neo then only asks, and only when it just asked about a home or the message asks for one.
  review?: "start_home" | "resume_home" | "leave_home" | "change_home" | "stop_home" | "request_home_alert" | "unread_home" | "note_saving", homeChange?: HomeChange & { mentioned?: boolean; unclear?: boolean },
): Promise<((tx: AppDatabase, userId: string, focus?: TurnFocus) => Promise<ReturnType<typeof presentPrivateReply>>) | undefined> {
  const route = event.channelRoute;
  const phone = canonicalParticipantPhoneKeyOf(event.fromPhoneNumber);
  if (!options.privateTurnsEnabled || !route || !phone || !privateRouteAllowed(route, phone, options.stagingCommerceEnv)) return;
  const text = event.messageType === "text" ? event.body : undefined;
  const choiceId = event.messageType === "interactive" || event.messageType === "template" ? event.body : undefined;
  if (!text && !choiceId?.startsWith("rt:") && !choiceId?.startsWith("pw:")) return;
  if (text && /^(?:rt|pw|shop):/.test(text.trim())) return async () => expired(text.startsWith("pw:") ? "property" : text.startsWith("shop:") ? "shopping" : "reminder");
  if (!await isCanonicalParticipantTenant(db, route.tenantId)) return;
  const sender = await db.queryOne<{ id: string; identity_state: string }>("SELECT id, identity_state FROM users WHERE phone_number=$1", [phone]);
  if (sender && sender.identity_state !== "active") return;
  if (!options.assistantToolsEnabled && text && /^what(?:['’]s| is) my name[?!.]*$/i.test(text.trim())) {
    return async (tx: AppDatabase, userId: string) => {
      const context = canonicalEntryFromVerifiedRoute(route, phone, options.inboxEvent?.id);
      const owner = context && await resolveCanonicalParticipant(tx, context);
      const profile = owner?.userId === userId && sender?.id === userId
        ? await tx.queryOne<{ name: string | null }>("SELECT name FROM users WHERE id=$1 AND phone_number=$2 AND identity_state='active'", [userId, phone])
        : undefined;
      const name = profile?.name?.trim();
      return { messageType: "text" as const, body: name && /^[\p{L}\p{M}][\p{L}\p{M} ’'.-]{0,79}$/u.test(name)
        ? "Your name is " + name + "." : "I don’t know your name yet." };
    };
  }
  const homesBrowseTenantId = route.environment !== "staging" ? options.homesBrowseTenantId
    : verifiedPrivateHomesRoute(options.privateHomesRoute, route)?.homesTenantId;
  const probe = { focus: options.focus, inboundEventId: options.inboxEvent?.id, tenantId: route.tenantId, routeId: route.routeId, phone, userId: sender?.id, now, text, choiceId,
    homesBrowseTenantId };
  if (review === "unread_home" && !homeChange?.mentioned && !(homesBrowseTenantId && await homeQuestionAsked(db, probe))) return;
  for (const workflow of ["property", "reminder"] as const) {
    const handler = handlers[workflow];
    if (choiceId && !choiceId.startsWith(workflow === "property" ? "pw:" : "rt:")) continue;
    if (review ? workflow !== "property" : !await handler.accepts(db, probe)) continue;
    if (workflow === "property" && !homesBrowseTenantId) {
      const body = stopMonitoring.test(text?.trim() ?? "")
        ? "I can’t check property watches on this number. Nothing was changed."
        : "I can’t check rentals on this number yet. Nothing was saved.";
      return async () => presentPrivateReply("property", { body });
    }
    return async (tx: AppDatabase, userId: string, focus?: TurnFocus) => {
      if (focus) focus.answeredBy = workflow;
      const context = canonicalEntryFromVerifiedRoute(route, phone, options.inboxEvent?.id);
      if (!context || (await resolveCanonicalParticipant(tx, context))?.userId !== userId) return expired(workflow);
      if (choiceId) {
        const payload = event.rawPayload as { entry?: { changes?: { value?: { messages?: { interactive?: { type?: string } }[] } }[] }[] };
        const kind = payload?.entry?.[0]?.changes?.[0]?.value?.messages?.[0]?.interactive?.type;
        recordPrivateTurn(workflow, kind === "list_reply" ? "list_selection" : kind === "button_reply" ? "button_selection" : "selection");
      }
      let registerWatch: Turn["registerWatch"];
      const provider = options.provider?.name;
      if (workflow === "property" && route.provider === "meta"
          && ((route.environment === "test" && provider === "mock") || (route.environment === "staging" && provider === "meta"))
          && route.accountId?.trim() && route.addressId?.trim() && homesBrowseTenantId?.trim()
          && options.inboxEvent && options.propertyDeliveryAvailable
          && await tx.queryOne(`SELECT 1 FROM inbox_events WHERE id=$1 AND provider=$6 AND event_type='whatsapp_message'
            AND tenant_id=$2 AND domain='commerce' AND privacy_erased_at IS NULL AND provider_event_id=$3
            AND payload_json::jsonb->'channelRoute'=$4::jsonb AND payload_json::jsonb->>'fromPhoneNumber'=$5`,
            [options.inboxEvent.id, route.tenantId, route.routeId + ":" + event.eventId, JSON.stringify(route), event.fromPhoneNumber, provider])) {
        try {
          if (await options.propertyDeliveryAvailable(route, phone) === true)
            registerWatch = simulatedWatchRegistration({ route, homesTenantId: homesBrowseTenantId, userId });
        } catch { /* Keep alerts hidden when delivery cannot be verified. */ }
      }
      // A wish about saving holds whatever else the message is about.
      if (review && review !== "start_home" && review !== "change_home" && homeChange?.save) await noteSaving(tx, { ...probe, userId, focus }, homeChange.save, homeChange.item, homeChange.unclear);
      if (review === "note_saving") return presentPrivateReply("property", { body: "" });
      if (review === "resume_home" || review === "leave_home" || review === "request_home_alert") return presentPrivateReply("property", await reviewHomeFocus(tx,
        { ...probe, userId, focus }, review, !!registerWatch, undefined, homeChange?.item));
      const deliveryAvailableAt = async (dueAt: string) => await options.reminderDeliveryAvailable?.(route, phone, dueAt, tx) === true;
      const reply = await handler.reply(tx, { ...probe, focus, userId, context, eventId: event.eventId, deliveryAvailable: !!registerWatch, registerWatch, deliveryAvailableAt, homeChange: review === "start_home" ? { ...homeChange, starts: true } : review === "change_home" ? homeChange ?? {} : undefined, homeStop: review === "stop_home" ? { item: homeChange?.item } : undefined, unread: review === "unread_home" });
      if (!reply && review) return presentPrivateReply("property", { body: "Which home search do you mean? Nothing changed." });
      return reply ? presentPrivateReply(workflow, reply) : expired(workflow);
    };
  }
  if (fixtureIntent(event)) {
    return async (tx: AppDatabase) => {
      let remindersAvailable = false;
      try { remindersAvailable = await options.reminderDeliveryAvailable?.(route, phone, now, tx) === true; }
      catch { /* Omit the suggestion if eligibility is unknown. */ }
      return { messageType: "text" as const, ...fixtureReply({ remindersAvailable }) };
    };
  }
}

export function expired(workflow: PrivateWorkflow) {
  return presentPrivateReply(workflow, { outcome: "expired", body: "That option is no longer available. Please ask again." });
}
