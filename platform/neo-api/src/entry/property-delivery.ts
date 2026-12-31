import { sweepPropertyWatches } from "../../../../whatsapp/neo-commerce/src/property-watch-sweep";
import { watchedRental } from "../../../../whatsapp/neo-commerce/src/property-watch-worker";
import type { AppDatabase } from "../shared/db";
import type { ItemAlertScope } from "../shared/durable-queue";
import { privateHomesRoute, stagingCertificationEnvironment, stagingPropertyAlertEvidence, type RuntimeEnv } from "../shared/env";
import { canonicalParticipantPhoneKeyOf } from "../shared/identity";
import type { NotificationIntent } from "../shared/notifications/contract";
import { estimateNotificationCost, serviceMessageUnchargeable } from "../shared/notifications/cost";
import type { NotificationRuntime } from "../shared/notifications/dispatch";
import { getNotificationPreferences, notificationParticipant, notificationRouteBinding } from "../shared/notifications/preferences";
import { createNotificationWhatsAppAdapter } from "../shared/notifications/whatsapp";
import type { ChannelRoute } from "../shared/platform/channel-routing";
import { validProviderCertification, type ProviderCertificationTarget } from "../shared/provider-certification";
import type { WhatsAppProvider } from "../shared/whatsapp-contracts";

export type PropertyDeliveryQualification = {
  routeId: string;
  homesTenantId: string;
  /**
   * True only when verified evidence says a free-form service message from this route to this phone is not charged
   * at `at` (ISO time). It adds to the route's provider certification and the rate check, and replaces neither.
   * It must fail closed: an unfunded or unverified account is not evidence.
   */
  freeServiceMessage(tx: AppDatabase, input: { route: ChannelRoute; phone: string; at: string }): Promise<boolean>;
};

/**
 * What the staging server passes in, from STAGING_PROPERTY_ALERT_ZERO_CHARGE. Besides unexpired evidence for this
 * route it needs a current rate that is known to be zero: a missing or unreadable rate is not enough here.
 */
export function stagingPropertyQualification(env: RuntimeEnv): PropertyDeliveryQualification | undefined {
  const evidence = stagingPropertyAlertEvidence(env);
  if (!evidence) return;
  const verified = Date.parse(evidence.verifiedAt);
  const expires = Date.parse(evidence.expiresAt);
  return {
    routeId: evidence.routeId,
    homesTenantId: evidence.homesTenantId,
    async freeServiceMessage(tx, { route, phone, at }) {
      const time = Date.parse(at);
      if (route.routeId !== evidence.routeId || route.accountId !== evidence.accountId || route.addressId !== evidence.addressId
        || !(verified <= time && time < expires)) return false;
      return await estimateNotificationCost(tx, { provider: route.provider, phone, category: "service", occurredAt: new Date(time) }) === 0;
    },
  };
}

/** A send with a positive estimate is never made. */
const unpriced = (minor: number | null) => minor === null || minor === 0;
const isProperty = (intent: NotificationIntent | undefined) => intent?.eventType === "property_match";

/**
 * Adds saved rental search alerts on one Commerce route to whatever notification delivery is already composed.
 * They go only as free-form messages inside the service window. Undefined means they cannot be delivered here.
 */
export function composePropertyDelivery(db: AppDatabase, env: RuntimeEnv, routes: ReadonlyMap<string, ChannelRoute>,
  providers: ReadonlyMap<string, WhatsAppProvider>, targets: ReadonlyMap<string, ProviderCertificationTarget>,
  base: { runtime: NotificationRuntime; scope: ItemAlertScope | boolean }, qualification?: PropertyDeliveryQualification,
  /** The Homes tenant private turns search in test and local, where no private route mapping is set. */
  browseTenantId?: string) {
  if (!qualification) return;
  const route = routes.get(qualification.routeId);
  const provider = providers.get(qualification.routeId);
  const { homesTenantId } = qualification;
  if (!route?.enabled || !provider || !homesTenantId.trim() || route.environment !== env.APP_ENV || route.domain !== "commerce"
    || route.provider !== "meta" || route.channel !== "whatsapp") return;
  // A narrow composition claims one route. Never widen it, and never move it.
  if (typeof base.scope === "object" && base.scope.routeId !== route.routeId) return;
  const fixture = (env.APP_ENV === "local" || env.APP_ENV === "test") && env.MOCK_WHATSAPP_PROVIDER === true && provider.name === "mock";
  if (!fixture && !(env.APP_ENV === "staging" && !env.MOCK_WHATSAPP_PROVIDER && provider.name === "meta"
    && route.addressId === env.META_WHATSAPP_PHONE_NUMBER_ID && route.accountId === env.META_WHATSAPP_BUSINESS_ACCOUNT_ID
    && !env.PRODUCTION_FORBIDDEN_PHONE_NUMBER_IDS?.includes(route.addressId))) return;
  // Alerts search the same Homes tenant as the private turns that registered the watch, and no other.
  const mapping = privateHomesRoute(env);
  if (mapping ? mapping.routeId !== route.routeId || mapping.tenantId !== route.tenantId || mapping.accountId !== route.accountId
    || mapping.addressId !== route.addressId || mapping.homesTenantId !== homesTenantId
    : !fixture || browseTenantId !== homesTenantId) return;
  const target = targets.get(route.routeId);
  if (target?.capability !== "whatsapp" || target.provider !== provider.name
    || target.credentialVersion !== route.operationalProfile.credentialVersion
    || (!fixture && target.environment !== stagingCertificationEnvironment(env))) return;
  const covered = async (tx: AppDatabase, phone: string, at: string) =>
    !!await validProviderCertification(tx, target, at) && await serviceMessageUnchargeable(tx, route.provider, phone, new Date(at))
    && await qualification.freeServiceMessage(tx, { route, phone, at }) === true;
  const current = async (tx: AppDatabase, intent: NotificationIntent, at: string) => {
    if (intent.eventType !== "property_match") return true;
    const person = await notificationParticipant(tx, intent.participantId);
    return !!person && intent.routeId === route.routeId && !!await watchedRental(tx,
      { route, homesTenantId, userId: intent.participantId, deliver: true }, person.phone, intent.data.reference, at);
  };
  const inner = base.runtime;
  const runtime: NotificationRuntime = {
    ...inner,
    enabled: true, environment: route.environment,
    routes: new Map([...(inner.enabled ? inner.routes : []), [route.routeId, route]]),
    adapters: new Map([...(inner.enabled ? inner.adapters : []), [route.routeId, createNotificationWhatsAppAdapter(provider)]]),
    sessionOnly: (intent) => isProperty(intent) || (inner.sessionOnly?.(intent) ?? false),
    async stillCurrent(tx, intent, at) {
      return isProperty(intent) ? await current(tx, intent, at) : await inner.stillCurrent?.(tx, intent, at) ?? true;
    },
    async reserve(tx, send) {
      if (!isProperty(send.intents[0])) return await inner.reserve?.(tx, send) ?? true;
      const person = await notificationParticipant(tx, send.intents[0]!.participantId);
      return send.category === "service" && unpriced(send.estimatedMinor) && !!person && await covered(tx, person.phone, send.at);
    },
    stillAuthorised(intents, at, send) {
      return isProperty(intents[0]) || (inner.stillAuthorised?.(intents, at, send) ?? true);
    },
    async sendStillFree(held, intents, at, send) {
      const [first] = intents;
      if (!isProperty(first)) return await inner.sendStillFree?.(held, intents, at, send) ?? false;
      return await held.transaction(async (tx) => {
        const person = await notificationParticipant(tx, first!.participantId);
        if (!person) return false;
        for (const intent of intents) if (!await current(tx, intent, at)) return false;
        return await covered(tx, person.phone, at);
      });
    },
    async hasBudget(tx, intents, cost, now) {
      if (!isProperty(intents[0])) return inner.hasBudget ? await inner.hasBudget(tx, intents, cost, now) : cost.estimatedMinor === 0;
      if (!intents.every(isProperty) || cost.currency !== "NGN" || !unpriced(cost.estimatedMinor)) return false;
      const person = await notificationParticipant(tx, intents[0]!.participantId);
      return !!person && await covered(tx, person.phone, now);
    },
  };
  let after = "";
  return {
    runtime,
    scope: (base.scope === true ? true
      : { ...(base.scope || { routeId: route.routeId, items: false }), properties: true }) satisfies ItemAlertScope | true,
    /** One bounded page of saved searches per call. It publishes notices; the notification worker sends them. */
    async sweep(now = new Date().toISOString()) {
      const page = await sweepPropertyWatches(db, { route, homesTenantId, deliver: true, covered }, now, { after });
      after = page.after;
      return page;
    },
    /** For the turn being answered now: may this person be told an alert can reach them? */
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
