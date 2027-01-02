import type { AppDatabase } from "../shared/db";
import type { ItemAlertScope } from "../shared/durable-queue";
import { stagingCertificationEnvironment, stagingPriceDropAlertEvidence, type RuntimeEnv } from "../shared/env";
import { canonicalParticipantPhoneKeyOf } from "../shared/identity";
import type { NotificationIntent } from "../shared/notifications/contract";
import { estimateNotificationCost, serviceMessageUnchargeable } from "../shared/notifications/cost";
import type { NotificationRuntime } from "../shared/notifications/dispatch";
import { getNotificationPreferences, notificationParticipant, notificationRouteBinding } from "../shared/notifications/preferences";
import { createNotificationWhatsAppAdapter } from "../shared/notifications/whatsapp";
import type { ChannelRoute } from "../shared/platform/channel-routing";
import { priceStillDropped, sweepPriceDrops } from "../shared/price-drop-alerts";
import { validProviderCertification, type ProviderCertificationTarget } from "../shared/provider-certification";
import type { WhatsAppProvider } from "../shared/whatsapp-contracts";

export type PriceDropQualification = {
  routeId: string;
  /** Read again at the moment of sending: false once the evidence has run out, with no database read. */
  stillValid(at: string): boolean;
  /**
   * True only when verified evidence says a free-form service message from this route to this phone is not charged
   * at `at` (ISO time). It adds to provider certification and the rate check, and replaces neither. It fails closed.
   */
  freeServiceMessage(tx: AppDatabase, input: { route: ChannelRoute; phone: string; at: string }): Promise<boolean>;
};

/** What the staging server passes in, from STAGING_PRICE_DROP_ZERO_CHARGE. Unset by default, so nothing is composed. */
export function stagingPriceDropQualification(env: RuntimeEnv): PriceDropQualification | undefined {
  const evidence = stagingPriceDropAlertEvidence(env);
  if (!evidence) return;
  const verified = Date.parse(evidence.verifiedAt);
  const expires = Date.parse(evidence.expiresAt);
  const current = (at: string) => verified <= Date.parse(at) && Date.parse(at) < expires;
  return {
    routeId: evidence.routeId,
    stillValid: current,
    async freeServiceMessage(tx, { route, phone, at }) {
      if (route.routeId !== evidence.routeId || route.accountId !== evidence.accountId || route.addressId !== evidence.addressId
        || !current(at)) return false;
      return await estimateNotificationCost(tx, { provider: route.provider, phone, category: "service", occurredAt: new Date(at) }) === 0;
    },
  };
}

const unpriced = (minor: number | null) => minor === null || minor === 0;
const isPriceDrop = (intent: NotificationIntent | undefined) => intent?.eventType === "price_drop";

/**
 * Adds price drop notices for watched Neo variants on one Commerce route to whatever delivery is already composed.
 * They go only as free-form messages inside the service window, never as a template. Undefined means they cannot.
 */
export function composePriceDropDelivery(db: AppDatabase, env: RuntimeEnv, routes: ReadonlyMap<string, ChannelRoute>,
  providers: ReadonlyMap<string, WhatsAppProvider>, targets: ReadonlyMap<string, ProviderCertificationTarget>,
  base: { runtime: NotificationRuntime; scope: ItemAlertScope | boolean }, qualification?: PriceDropQualification) {
  if (!qualification) return;
  const route = routes.get(qualification.routeId);
  const provider = providers.get(qualification.routeId);
  if (!route?.enabled || !provider || route.environment !== env.APP_ENV || route.domain !== "commerce"
    || route.provider !== "meta" || route.channel !== "whatsapp") return;
  // A narrow composition claims one route. Never widen it, and never move it.
  if (typeof base.scope === "object" && base.scope.routeId !== route.routeId) return;
  const fixture = (env.APP_ENV === "local" || env.APP_ENV === "test") && env.MOCK_WHATSAPP_PROVIDER === true && provider.name === "mock";
  if (!fixture && !(env.APP_ENV === "staging" && !env.MOCK_WHATSAPP_PROVIDER && provider.name === "meta"
    && route.addressId === env.META_WHATSAPP_PHONE_NUMBER_ID && route.accountId === env.META_WHATSAPP_BUSINESS_ACCOUNT_ID
    && !env.PRODUCTION_FORBIDDEN_PHONE_NUMBER_IDS?.includes(route.addressId))) return;
  const target = targets.get(route.routeId);
  if (target?.capability !== "whatsapp" || target.provider !== provider.name
    || target.credentialVersion !== route.operationalProfile.credentialVersion
    || (!fixture && target.environment !== stagingCertificationEnvironment(env))) return;
  const covered = async (tx: AppDatabase, phone: string, at: string) =>
    !!await validProviderCertification(tx, target, at) && await serviceMessageUnchargeable(tx, route.provider, phone, new Date(at))
    && await qualification.freeServiceMessage(tx, { route, phone, at }) === true;
  const current = async (tx: AppDatabase, intent: NotificationIntent) => intent.eventType !== "price_drop"
    || (intent.routeId === route.routeId && await priceStillDropped(tx, intent.participantId, intent.data.reference));
  const inner = base.runtime;
  const runtime: NotificationRuntime = {
    ...inner,
    enabled: true, environment: route.environment,
    routes: new Map([...(inner.enabled ? inner.routes : []), [route.routeId, route]]),
    adapters: new Map([...(inner.enabled ? inner.adapters : []), [route.routeId, createNotificationWhatsAppAdapter(provider)]]),
    sessionOnly: (intent) => isPriceDrop(intent) || (inner.sessionOnly?.(intent) ?? false),
    async stillCurrent(tx, intent, at) {
      return isPriceDrop(intent) ? await current(tx, intent) : await inner.stillCurrent?.(tx, intent, at) ?? true;
    },
    async reserve(tx, send) {
      if (!isPriceDrop(send.intents[0])) return await inner.reserve?.(tx, send) ?? true;
      const person = await notificationParticipant(tx, send.intents[0]!.participantId);
      return send.category === "service" && unpriced(send.estimatedMinor) && !!person && await covered(tx, person.phone, send.at);
    },
    stillAuthorised(intents, at, send) {
      return isPriceDrop(intents[0]) ? qualification.stillValid(at) : inner.stillAuthorised?.(intents, at, send) ?? true;
    },
    async sendStillFree(held, intents, at, send) {
      const [first] = intents;
      if (!isPriceDrop(first)) return await inner.sendStillFree?.(held, intents, at, send) ?? false;
      return await held.transaction(async (tx) => {
        const person = await notificationParticipant(tx, first!.participantId);
        if (!person) return false;
        for (const intent of intents) if (!await current(tx, intent)) return false;
        return await covered(tx, person.phone, at);
      });
    },
    async hasBudget(tx, intents, cost, now) {
      if (!isPriceDrop(intents[0])) return inner.hasBudget ? await inner.hasBudget(tx, intents, cost, now) : cost.estimatedMinor === 0;
      if (!intents.every(isPriceDrop) || cost.currency !== "NGN" || !unpriced(cost.estimatedMinor)) return false;
      const person = await notificationParticipant(tx, intents[0]!.participantId);
      return !!person && await covered(tx, person.phone, now);
    },
  };
  let after = "";
  return {
    runtime,
    scope: (base.scope === true ? true
      : { ...(base.scope || { routeId: route.routeId, items: false }), prices: true }) satisfies ItemAlertScope | true,
    /** One bounded page of watches per call. It publishes notices; the notification worker sends them. */
    async sweep(now = new Date().toISOString()) {
      const page = await sweepPriceDrops(db, { route, covered }, now, after);
      after = page.after;
      return page;
    },
    /** For the turn being answered now: may this person be told a notice can reach them? */
    async available(candidate: ChannelRoute, sender: string): Promise<boolean> {
      const phone = canonicalParticipantPhoneKeyOf(sender);
      if (!phone || !candidate.enabled || candidate.routeId !== route.routeId
        || notificationRouteBinding(candidate) !== notificationRouteBinding(route)) return false;
      return await db.transaction(async (tx) => {
        if (!await covered(tx, phone, new Date().toISOString())) return false;
        const user = await tx.queryOne<{ id: string }>("SELECT id FROM users WHERE phone_number = $1", [phone]);
        const preferences = user && await getNotificationPreferences(tx, user.id);
        return !preferences?.optedOut && !preferences?.marketingOptedOut;
      }).catch(() => false);
    },
  };
}
