import type { AppDatabase } from "../shared/db";
import { stagingCertificationEnvironment, type RuntimeEnv } from "../shared/env";
import { canonicalParticipantPhoneKeyOf } from "../shared/identity";
import type { NotificationRuntime } from "../shared/notifications/dispatch";
import { estimateNotificationCost } from "../shared/notifications/cost";
import { getNotificationPreferences, notificationParticipant, notificationRouteBinding } from "../shared/notifications/preferences";
import { createNotificationWhatsAppAdapter } from "../shared/notifications/whatsapp";
import type { ChannelRoute } from "../shared/platform/channel-routing";
import { validProviderCertification, type ProviderCertificationTarget } from "../shared/provider-certification";
import type { ItemAlertScope } from "../shared/durable-queue";
import type { WhatsAppProvider } from "../shared/whatsapp-contracts";

/** WhatsApp takes free-form messages for 24 hours after the person last wrote. */
const SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;
/** A zero-charge verification is good for at most a week. */
const ZERO_CHARGE_MAX_MS = 7 * SERVICE_WINDOW_MS;

export type ReminderDeliveryPermission = {
  routeId: string;
  /** Operator verification for this account and reminder use. A zero service rate is also required. */
  zeroCharge?: {
    use: "due_reminder_service_message"; routeId: string; accountId: string; addressId: string;
    verifiedAt: string; expiresAt: string;
  };
};

type ItemAlerts = { runtime: NotificationRuntime; scope: ItemAlertScope };

/**
 * Delivery of confirmed reminders on one Commerce route, with item alerts when those are composed too.
 * Undefined means reminders cannot be delivered here.
 */
export function composeReminderDelivery(db: AppDatabase, env: RuntimeEnv, routes: ReadonlyMap<string, ChannelRoute>,
  providers: ReadonlyMap<string, WhatsAppProvider>, targets: ReadonlyMap<string, ProviderCertificationTarget>,
  permission?: ReminderDeliveryPermission, itemAlerts?: ItemAlerts) {
  if (!permission) return;
  const route = routes.get(permission.routeId);
  const provider = providers.get(permission.routeId);
  if (!route?.enabled || !provider || route.environment !== env.APP_ENV || route.domain !== "commerce"
    || route.provider !== "meta" || route.channel !== "whatsapp") return;
  if (itemAlerts && itemAlerts.scope.routeId !== route.routeId) throw new Error("Reminders and item alerts must share one route.");
  const fixture = (env.APP_ENV === "local" || env.APP_ENV === "test") && env.MOCK_WHATSAPP_PROVIDER === true && provider.name === "mock";
  const target = targets.get(route.routeId);
  const charge = permission.zeroCharge;
  const noCharge = (at: number) => fixture || Boolean(charge && charge.use === "due_reminder_service_message"
    && charge.routeId === route.routeId && charge.addressId === route.addressId && charge.accountId === route.accountId
    && Date.parse(charge.verifiedAt) <= at && at < Date.parse(charge.expiresAt)
    && Date.parse(charge.expiresAt) - Date.parse(charge.verifiedAt) <= ZERO_CHARGE_MAX_MS);
  if (!fixture && !(env.APP_ENV === "staging" && env.NEO_TASK_WAKE_PRODUCTION_ENABLED && !env.MOCK_WHATSAPP_PROVIDER && provider.name === "meta"
    && target?.provider === "meta" && target.capability === "whatsapp" && target.environment === stagingCertificationEnvironment(env)
    && target.credentialVersion === route.operationalProfile.credentialVersion
    && route.addressId === env.META_WHATSAPP_PHONE_NUMBER_ID && route.accountId === env.META_WHATSAPP_BUSINESS_ACCOUNT_ID
    && !env.PRODUCTION_FORBIDDEN_PHONE_NUMBER_IDS?.includes(route.addressId) && noCharge(Date.now()))) return;
  const qualified = async (tx: AppDatabase) => fixture || Boolean(target && await validProviderCertification(tx, target));
  const items = itemAlerts?.runtime;
  const runtime: NotificationRuntime = {
    ...items,
    enabled: true, environment: route.environment, routes: new Map([[route.routeId, route]]),
    whatsappAccountTimeZone: env.NEO_WHATSAPP_ACCOUNT_TIMEZONE,
    adapters: new Map([[route.routeId, createNotificationWhatsAppAdapter(provider)]]),
    sessionOnly: (intent) => !fixture && intent.eventType === "reminder",
    stillAuthorised: (intents, at) => intents[0]?.eventType === "reminder" ? noCharge(Date.parse(at))
      : items?.stillAuthorised?.(intents, at) ?? true,
    async sendStillFree(held, intents, at) {
      const [first] = intents;
      if (first?.eventType !== "reminder" || !noCharge(Date.parse(at))) return false;
      return await held.transaction(async (tx) => {
        const person = await notificationParticipant(tx, first.participantId);
        if (!person) return false;
        const rate = await estimateNotificationCost(tx, {
          provider: route.provider, phone: person.phone, category: "service", occurredAt: new Date(at),
        });
        // Only the local mock may send without a rate record, as at preparation.
        return rate === 0 || (fixture && rate === null);
      });
    },
    async hasBudget(tx, intents, cost, now) {
      const [first] = intents;
      if (first?.eventType !== "reminder") return await items?.hasBudget?.(tx, intents, cost, now) ?? false;
      if (!intents.every((intent) => intent.eventType === "reminder" && intent.routeId === route.routeId
        && intent.participantId === first.participantId)) return false;
      if (cost.estimatedMinor !== 0 && !(fixture && cost.estimatedMinor === null)) return false;
      const person = await notificationParticipant(tx, first.participantId);
      return !!person && noCharge(Date.parse(now)) && await qualified(tx);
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
      const now = Date.now();
      const due = dueAt === undefined ? now : Date.parse(dueAt);
      const phone = canonicalParticipantPhoneKeyOf(sender);
      if (!phone || !candidate.enabled || candidate.channel !== "whatsapp"
        || candidate.routeId !== route.routeId || notificationRouteBinding(candidate) !== notificationRouteBinding(route)
        || !(due - now < SERVICE_WINDOW_MS) || !noCharge(Math.max(now, due))) return false;
      return await (held ?? db).transaction(async (tx) => {
        if (!await qualified(tx)) return false;
        if (!fixture && await estimateNotificationCost(tx, {
          provider: route.provider, phone, category: "service", occurredAt: new Date(Math.max(now, due)),
        }) !== 0) return false;
        const user = await tx.queryOne<{ id: string }>("SELECT id FROM users WHERE phone_number = $1", [phone]);
        return !user || !(await getNotificationPreferences(tx, user.id)).optedOut;
      }).catch(() => false);
    },
  };
}
