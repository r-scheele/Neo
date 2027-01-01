import { insertAuditLogAsync } from "../shared/audit";
import type { AppDatabase } from "../shared/db";
import { stagingReminderRecipient, type RuntimeEnv } from "../shared/env";
import { canonicalParticipantPhoneKeyOf } from "../shared/identity";
import type { NotificationRuntime } from "../shared/notifications/dispatch";
import { ownerReminderPrice, ownerTestOpen, takeOwnerTest, ownerTestUnused, type OwnerTest } from "../shared/notifications/owner-test";
import { getNotificationPreferences, notificationParticipant, notificationRouteBinding } from "../shared/notifications/preferences";
import { createNotificationWhatsAppAdapter } from "../shared/notifications/whatsapp";
import type { ChannelRoute } from "../shared/platform/channel-routing";
import type { ItemAlertScope } from "../shared/durable-queue";
import type { WhatsAppProvider } from "../shared/whatsapp-contracts";
import { configuredStagingWhatsAppRoute } from "../shared/whatsapp-routing";

/** WhatsApp takes free-form messages for 24 hours after the person last wrote. */
const SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;

/** `recipient` is the one number staging may send its one reminder to. Only the local and test mock may go without. */
export type ReminderDeliveryPermission = { routeId: string; recipient?: string };

/** The staging server's one reminder, on the route of its own number. Undefined while STAGING_REMINDER_SENDS is empty. */
export function stagingReminderDelivery(env: RuntimeEnv): ReminderDeliveryPermission | undefined {
  const recipient = env.MOCK_WHATSAPP_PROVIDER ? undefined : stagingReminderRecipient(env);
  return recipient ? { routeId: configuredStagingWhatsAppRoute(env).routeId, recipient } : undefined;
}

type ItemAlerts = { runtime: NotificationRuntime; scope: ItemAlertScope };

/**
 * Delivery of confirmed reminders on one Commerce route, with item alerts when those are composed too.
 * Undefined means reminders cannot be delivered here.
 */
export function composeReminderDelivery(db: AppDatabase, env: RuntimeEnv, routes: ReadonlyMap<string, ChannelRoute>,
  providers: ReadonlyMap<string, WhatsAppProvider>, permission?: ReminderDeliveryPermission, itemAlerts?: ItemAlerts) {
  if (!permission) return;
  const route = routes.get(permission.routeId);
  const provider = providers.get(permission.routeId);
  if (!route?.enabled || !provider || route.environment !== env.APP_ENV || route.domain !== "commerce"
    || route.provider !== "meta" || route.channel !== "whatsapp") return;
  if (itemAlerts && itemAlerts.scope.routeId !== route.routeId) return;
  const fixture = (env.APP_ENV === "local" || env.APP_ENV === "test") && env.MOCK_WHATSAPP_PROVIDER === true && provider.name === "mock";
  const { recipient } = permission;
  // Open access keeps every reply in the outbox, where the test's cost is counted, and names this number to the send guard.
  if (!fixture && !(env.APP_ENV === "staging" && env.STAGING_OPEN_ACCESS_ENABLED && env.NEO_TASK_WAKE_PRODUCTION_ENABLED
    && env.NEO_WHATSAPP_ACCOUNT_TIMEZONE && !env.MOCK_WHATSAPP_PROVIDER && provider.name === "meta"
    && recipient && recipient === stagingReminderRecipient(env)
    && route.addressId === env.META_WHATSAPP_PHONE_NUMBER_ID && route.accountId === env.META_WHATSAPP_BUSINESS_ACCOUNT_ID
    && !env.PRODUCTION_FORBIDDEN_PHONE_NUMBER_IDS?.includes(route.addressId))) return;
  const test: OwnerTest = { recipient: recipient ?? "", routeId: route.routeId, accountId: route.accountId, addressId: route.addressId };
  const items = itemAlerts?.runtime;
  const runtime: NotificationRuntime = {
    ...items,
    enabled: true, environment: route.environment, routes: new Map([[route.routeId, route]]),
    whatsappAccountTimeZone: env.NEO_WHATSAPP_ACCOUNT_TIMEZONE,
    adapters: new Map([[route.routeId, createNotificationWhatsAppAdapter(provider)]]),
    // Item alerts keep their own rule: a free-only item permission must not fall back to a template here.
    sessionOnly: (intent) => intent.eventType === "reminder" ? !fixture : items?.sessionOnly?.(intent) ?? false,
    async reserve(tx, send) {
      const first = send.intents[0];
      if (first?.eventType !== "reminder") return await items?.reserve?.(tx, send) ?? true;
      if (fixture) return true;
      if (send.category !== "service" || send.estimatedMinor === null) return false;
      return await takeOwnerTest(tx, (action) => insertAuditLogAsync(tx, {
        actor: { actorType: "system", actorId: "neo-notifications" }, action, entityType: "neo_notification_attempt",
        entityId: send.attemptId, before: null, after: { routeId: route.routeId, estimatedMinor: send.estimatedMinor },
      }));
    },
    stillAuthorised: (intents, at, send) => intents[0]?.eventType === "reminder" || (items?.stillAuthorised?.(intents, at, send) ?? true),
    async sendStillFree(held, intents, at, send) {
      const [first] = intents;
      if (first?.eventType !== "reminder") return await items?.sendStillFree?.(held, intents, at, send) ?? false;
      return await held.transaction(async (tx) => {
        if (fixture) return !!await notificationParticipant(tx, first.participantId);
        const price = await ownerReminderPrice(tx, test, intents, new Date(at), send?.attemptId);
        return price !== null && !!send && send.estimatedMinor !== null && price <= send.estimatedMinor;
      });
    },
    async hasBudget(tx, intents, cost, now) {
      const [first] = intents;
      if (first?.eventType !== "reminder") return await items?.hasBudget?.(tx, intents, cost, now) ?? false;
      if (!intents.every((intent) => intent.eventType === "reminder" && intent.routeId === route.routeId
        && intent.participantId === first.participantId)) return false;
      if (fixture) return !!await notificationParticipant(tx, first.participantId);
      const price = await ownerReminderPrice(tx, test, intents, new Date(now));
      return price !== null && cost.currency === "NGN" && cost.estimatedMinor !== null && cost.estimatedMinor <= price
        && await ownerTestUnused(tx);
    },
  };
  return {
    runtime,
    scope: { routeId: route.routeId, reminders: true, items: Boolean(itemAlerts) } satisfies ItemAlertScope,
    /**
     * For the turn being answered now, so the window runs from this moment. Pass the turn's transaction when
     * inside one, so the check reads what the turn reads and takes no second connection.
     */
    async available(candidate: ChannelRoute, sender: string, dueAt?: string, held?: AppDatabase): Promise<boolean> {
      const due = Math.max(Date.now(), dueAt === undefined ? 0 : Date.parse(dueAt));
      const phone = canonicalParticipantPhoneKeyOf(sender);
      if (!phone || !fixture && phone !== recipient || !candidate.enabled || candidate.channel !== "whatsapp"
        || candidate.routeId !== route.routeId || notificationRouteBinding(candidate) !== notificationRouteBinding(route)
        || !(due - Date.now() < SERVICE_WINDOW_MS)) return false;
      return await (held ?? db).transaction(async (tx) => {
        if (!fixture && !await ownerTestOpen(tx, test, new Date(due))) return false;
        const user = await tx.queryOne<{ id: string }>("SELECT id FROM users WHERE phone_number = $1", [phone]);
        return !user || !(await getNotificationPreferences(tx, user.id)).optedOut;
      }).catch(() => false);
    },
  };
}
