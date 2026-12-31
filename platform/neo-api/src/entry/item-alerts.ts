import { itemMatchRelevance } from "../commerce/item-matching";
import { isApprovedPublication } from "../commerce/publication-approval";
import { publicItemLink, type PublicItemSite } from "../commerce/public-item";
import type { AppDatabase } from "../shared/db";
import { stagingCertificationEnvironment, type RuntimeEnv } from "../shared/env";
import { canonicalParticipantPhoneKeyOf } from "../shared/identity";
import { estimateNotificationCost, serviceMessageUnchargeable } from "../shared/notifications/cost";
import { itemMatchVersion, type NotificationIntent } from "../shared/notifications/contract";
import type { NotificationReservation, NotificationRuntime } from "../shared/notifications/dispatch";
import { notificationParticipant, notificationRouteBinding } from "../shared/notifications/preferences";
import { currentNotificationTemplates, loadNotificationTemplates } from "../shared/notifications/templates";
import { createNotificationWhatsAppAdapter } from "../shared/notifications/whatsapp";
import type { ChannelRoute } from "../shared/platform/channel-routing";
import { validProviderCertification, type ProviderCertificationTarget } from "../shared/provider-certification";
import type { WhatsAppProvider } from "../shared/whatsapp-contracts";

/**
 * True only for a verified zero-charge in-window service message at `at` (ISO time). The dispatcher checks the window.
 * It does not replace provider certification, which this path needs like any other.
 */
export type ItemAlertFreeCheck = (tx: AppDatabase, input: { route: ChannelRoute; phone: string; at: string }) => Promise<boolean>;

export type ItemAlertPermission = {
  routeId: string;
  /** When set, the route must still be exactly the approved provider, account and number. */
  routeBinding?: string;
  /**
   * Free delivery only: an alert goes as a service message inside the window or is held. No template is sent and no
   * money is held, so `allowsCost` and `reserve` are never called.
   */
  free?: ItemAlertFreeCheck;
  /** A missing decision or unknown price never authorizes a paid send. */
  allowsCost: (tx: AppDatabase, phone: string, ngnMinor: number) => Promise<boolean>;
  /** Holds the estimate for one attempt. Without it the check above is the only gate, which suits fixtures only. */
  reserve?: (tx: AppDatabase, phone: string, send: NotificationReservation) => Promise<boolean>;
};

export function composeItemAlerts(db: AppDatabase, env: RuntimeEnv, site: PublicItemSite | undefined,
  routes: ReadonlyMap<string, ChannelRoute>, providers: ReadonlyMap<string, WhatsAppProvider>,
  targets: ReadonlyMap<string, ProviderCertificationTarget>, permission?: ItemAlertPermission) {
  if (!permission || !site || !site.origin.startsWith("https://")) return;
  const route = routes.get(permission.routeId);
  const link = publicItemLink(site);
  if (permission.routeBinding !== undefined && route && permission.routeBinding !== notificationRouteBinding(route)) return;
  if (!link || !route?.enabled || route.environment !== env.APP_ENV || route.domain !== "commerce"
    || route.provider !== "meta" || route.channel !== "whatsapp" || route.tenantId !== site.tenantId) return;
  const provider = providers.get(route.routeId);
  const target = targets.get(route.routeId);
  const fixture = env.APP_ENV === "test" && env.MOCK_WHATSAPP_PROVIDER && provider?.name === "mock";
  const free = permission.free;
  if (!provider || (!fixture && !free && !permission.reserve) || (!fixture && !(env.APP_ENV === "staging" && env.STAGING_SAVED_REQUESTS_ENABLED
    && env.STAGING_PERSONAL_ITEMS_ENABLED && site.deployed && !env.MOCK_WHATSAPP_PROVIDER
    && provider.name === "meta" && target?.provider === "meta" && target.capability === "whatsapp"
    && target.environment === stagingCertificationEnvironment(env) && target.credentialVersion === route.operationalProfile.credentialVersion
    && route.addressId === env.META_WHATSAPP_PHONE_NUMBER_ID && route.accountId === env.META_WHATSAPP_BUSINESS_ACCOUNT_ID
    && !env.PRODUCTION_FORBIDDEN_PHONE_NUMBER_IDS?.includes(route.addressId)))) return;
  const qualified = async (tx: AppDatabase) => fixture || Boolean(target && await validProviderCertification(tx, target));
  const maxTemplateAgeMs = (env.NEO_NOTIFICATION_TEMPLATE_MAX_AGE_HOURS ?? 24) * 3_600_000;
  const matching = { environment: route.environment, routes: new Map([[route.routeId, route]]), publicItemLink: link };
  // The free check is the authority, so an unknown price is covered. A recorded positive price is not. No cost is claimed.
  const noCharge = (minor: number | null) => minor === null || minor === 0;
  // An unsupported market or a rate that does not come to zero refuses the send, whatever the free check says.
  const freeNow = async (tx: AppDatabase, phone: string, at: string) => !!free
    && await serviceMessageUnchargeable(tx, route.provider, phone, new Date(at))
    && await free(tx, { route, phone, at }) === true;
  const relevant = itemMatchRelevance(isApprovedPublication, link);
  // Read again just before transport: a sold, withdrawn or changed listing is not announced.
  const stillListed = async (tx: AppDatabase, intents: readonly NotificationIntent[]) => {
    for (const intent of intents) {
      const version = itemMatchVersion(intent);
      if (intent.eventType !== "item_match" || !version
        || !await relevant(tx, intent.participantId, intent.data.reference, version)) return false;
    }
    return true;
  };
  const stillFree = async (tx: AppDatabase, participantId: string, at: string) => {
    const person = await notificationParticipant(tx, participantId);
    return !!person && await qualified(tx) && await freeNow(tx, person.phone, at);
  };
  const runtime: NotificationRuntime = {
    enabled: true, environment: route.environment, routes: matching.routes, maxTemplateAgeMs,
    whatsappAccountTimeZone: env.NEO_WHATSAPP_ACCOUNT_TIMEZONE,
    adapters: new Map([[route.routeId, createNotificationWhatsAppAdapter(provider)]]),
    stillRelevant: relevant,
    ...(free && {
      sessionOnly: (intent) => intent.eventType === "item_match",
      stillAuthorised: (_intents, _at, send) => !send || (send.category === "service" && noCharge(send.estimatedMinor)),
      sendStillFree: async (held, intents, at) => !!intents[0] && intents[0].eventType === "item_match"
        // The listing is read last, so a slow free check cannot carry a sold one past it.
        && await held.transaction(async tx => await stillFree(tx, intents[0]!.participantId, at)
          && await stillListed(tx, intents)),
    }),
    async hasBudget(tx, intents, cost, at) {
      const first = intents[0];
      if (!first || cost.currency !== "NGN" ||
        !intents.every(i => i.eventType === "item_match" && i.purpose === "item_match_alerts"
          && i.routeId === route.routeId && i.participantId === first.participantId)) return false;
      if (free) return noCharge(cost.estimatedMinor) && await stillFree(tx, first.participantId, at);
      const person = await notificationParticipant(tx, first.participantId);
      return cost.estimatedMinor !== null && !!person && await qualified(tx)
        && await permission.allowsCost(tx, person.phone, cost.estimatedMinor) === true;
    },
    async reserve(tx, send) {
      const first = send.intents[0];
      // Other notices sharing this runtime are not paid from the item-alert budget.
      if (first?.eventType !== "item_match") return true;
      if (free) return send.category === "service" && noCharge(send.estimatedMinor);
      if (!permission.reserve) return true;
      const person = await notificationParticipant(tx, first.participantId);
      return !!person && await permission.reserve(tx, person.phone, send) === true;
    },
  };
  return {
    matching, runtime, scope: { routeId: route.routeId },
    async available(candidate: ChannelRoute, sender: string) {
      const phone = canonicalParticipantPhoneKeyOf(sender);
      if (!phone || !candidate.enabled || candidate.channel !== "whatsapp"
        || candidate.routeId !== route.routeId || notificationRouteBinding(candidate) !== notificationRouteBinding(route)) return false;
      return db.transaction(async tx => {
        if (!await qualified(tx)) return false;
        const now = new Date();
        if (free) return await freeNow(tx, phone, now.toISOString());
        const templates = await loadNotificationTemplates(tx, route);
        if (!currentNotificationTemplates(templates, route, "en", "item_match_alerts", now.toISOString(), maxTemplateAgeMs)
          .some(template => template.eventTypes.includes("item_match"))) return false;
        const cost = await estimateNotificationCost(tx, { phone, category: "marketing", provider: route.provider, occurredAt: now });
        return cost !== null && await permission.allowsCost(tx, phone, cost) === true;
      }).catch(() => false);
    },
  };
}
