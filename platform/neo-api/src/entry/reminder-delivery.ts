import type { AppDatabase } from "../shared/db";
import { stagingCertificationEnvironment, type RuntimeEnv } from "../shared/env";
import { canonicalParticipantPhoneKeyOf } from "../shared/identity";
import type { ReminderBudgetPermission } from "./item-alert-budget";
import type { NotificationReservation, NotificationRuntime } from "../shared/notifications/dispatch";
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
  budget?: ReminderBudgetPermission;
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
  if (itemAlerts && itemAlerts.scope.routeId !== route.routeId) return;
  const fixture = (env.APP_ENV === "local" || env.APP_ENV === "test") && env.MOCK_WHATSAPP_PROVIDER === true && provider.name === "mock";
  const target = targets.get(route.routeId);
  const charge = permission.zeroCharge;
  const noCharge = (at: number) => fixture || Boolean(charge && charge.use === "due_reminder_service_message"
    && charge.routeId === route.routeId && charge.addressId === route.addressId && charge.accountId === route.accountId
    && Date.parse(charge.verifiedAt) <= at && at < Date.parse(charge.expiresAt)
    && Date.parse(charge.expiresAt) - Date.parse(charge.verifiedAt) <= ZERO_CHARGE_MAX_MS);
  const budget = env.APP_ENV === "staging" && env.NEO_WHATSAPP_ACCOUNT_TIMEZONE
    && permission.budget?.routeId === route.routeId && permission.budget.routeBinding === notificationRouteBinding(route)
    ? permission.budget : undefined;
  const paid = (at: number) => budget && at < Date.parse(budget.expiresAt);
  const positive = (minor: number | null): minor is number => minor !== null && Number.isSafeInteger(minor) && minor > 0;
  const free = (minor: number | null, at: number) => (minor === 0 || (fixture && minor === null)) && noCharge(at);
  // Keep the approval selected at reservation. An expired free send cannot switch to paid without a hold.
  const needsHold = (send: NotificationReservation) => !free(send.estimatedMinor, Date.parse(send.at));
  if (!fixture && !(env.APP_ENV === "staging" && env.NEO_TASK_WAKE_PRODUCTION_ENABLED && !env.MOCK_WHATSAPP_PROVIDER && provider.name === "meta"
    && target?.provider === "meta" && target.capability === "whatsapp" && target.environment === stagingCertificationEnvironment(env)
    && target.credentialVersion === route.operationalProfile.credentialVersion
    && route.addressId === env.META_WHATSAPP_PHONE_NUMBER_ID && route.accountId === env.META_WHATSAPP_BUSINESS_ACCOUNT_ID
    && !env.PRODUCTION_FORBIDDEN_PHONE_NUMBER_IDS?.includes(route.addressId) && (noCharge(Date.now()) || paid(Date.now())))) return;
  const qualified = async (tx: AppDatabase, at?: string) => fixture || Boolean(target && await validProviderCertification(tx, target, at));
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
      if (!needsHold(send)) return true;
      if (!budget || !positive(send.estimatedMinor) || !paid(Date.parse(send.at)) || send.category !== "service") return false;
      const person = await notificationParticipant(tx, first.participantId);
      return !!person && await budget.reserve(tx, person.phone, send) === true;
    },
    stillAuthorised(intents, at, send) {
      if (intents[0]?.eventType !== "reminder") return items?.stillAuthorised?.(intents, at, send) ?? true;
      return send && needsHold(send) ? positive(send.estimatedMinor) && !!paid(Date.parse(at)) : noCharge(Date.parse(at));
    },
    async sendStillFree(held, intents, at, send) {
      const [first] = intents;
      if (first?.eventType !== "reminder") return await items?.sendStillFree?.(held, intents, at, send) ?? false;
      return await held.transaction(async (tx) => {
        const person = await notificationParticipant(tx, first.participantId);
        if (!person || !await qualified(tx)) return false;
        const rate = await estimateNotificationCost(tx, {
          provider: route.provider, phone: person.phone, category: "service", occurredAt: new Date(at),
        });
        if (!send || !needsHold(send)) return free(rate, Date.parse(at));
        if (!budget || !positive(rate) || !paid(Date.parse(at))) return false;
        const reserved = await budget.heldMinor(tx, person.phone, send.deliveryId, send.attemptId);
        return reserved !== null && reserved === send.estimatedMinor && rate <= reserved;
      });
    },
    async hasBudget(tx, intents, cost, now) {
      const [first] = intents;
      if (first?.eventType !== "reminder") return await items?.hasBudget?.(tx, intents, cost, now) ?? false;
      if (!intents.every((intent) => intent.eventType === "reminder" && intent.routeId === route.routeId
        && intent.participantId === first.participantId)) return false;
      if (cost.currency !== "NGN") return false;
      const person = await notificationParticipant(tx, first.participantId);
      if (!person || !await qualified(tx)) return false;
      if (free(cost.estimatedMinor, Date.parse(now))) return true;
      return !!budget && !!paid(Date.parse(now)) && positive(cost.estimatedMinor)
        && await budget.allowsCost(tx, person.phone, cost.estimatedMinor) === true;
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
      const at = Math.max(now, due);
      const phone = canonicalParticipantPhoneKeyOf(sender);
      if (!phone || !candidate.enabled || candidate.channel !== "whatsapp"
        || candidate.routeId !== route.routeId || notificationRouteBinding(candidate) !== notificationRouteBinding(route)
        || !(due - now < SERVICE_WINDOW_MS) || (!noCharge(at) && !paid(at))) return false;
      return await (held ?? db).transaction(async (tx) => {
        if (!await qualified(tx, new Date(at).toISOString())) return false;
        if (!fixture) {
          const rate = await estimateNotificationCost(tx, {
            provider: route.provider, phone, category: "service", occurredAt: new Date(at),
          });
          if (!free(rate, at) && (!positive(rate) || !budget || !paid(at)
            || !await budget.allowsCost(tx, phone, rate, new Date(at).toISOString()))) return false;
        }
        const user = await tx.queryOne<{ id: string }>("SELECT id FROM users WHERE phone_number = $1", [phone]);
        return !user || !(await getNotificationPreferences(tx, user.id)).optedOut;
      }).catch(() => false);
    },
  };
}
