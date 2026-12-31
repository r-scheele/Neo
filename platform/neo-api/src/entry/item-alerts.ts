import { itemMatchRelevance } from "../commerce/item-matching";
import { isApprovedPublication } from "../commerce/publication-approval";
import { publicItemLink, type PublicItemSite } from "../commerce/public-item";
import type { AppDatabase } from "../shared/db";
import type { RuntimeEnv } from "../shared/env";
import { canonicalParticipantPhoneKeyOf } from "../shared/identity";
import { estimateNotificationCost } from "../shared/notifications/cost";
import type { NotificationRuntime } from "../shared/notifications/dispatch";
import { notificationParticipant, notificationRouteBinding } from "../shared/notifications/preferences";
import { currentNotificationTemplates, loadNotificationTemplates } from "../shared/notifications/templates";
import { createNotificationWhatsAppAdapter } from "../shared/notifications/whatsapp";
import type { ChannelRoute } from "../shared/platform/channel-routing";
import { validProviderCertification, type ProviderCertificationTarget } from "../shared/provider-certification";
import type { WhatsAppProvider } from "../shared/whatsapp-contracts";

export type ItemAlertPermission = {
  routeId: string;
  /** A missing decision or unknown price never authorizes a send. */
  allowsCost: (tx: AppDatabase, phone: string, ngnMinor: number) => Promise<boolean>;
};

export function composeItemAlerts(db: AppDatabase, env: RuntimeEnv, site: PublicItemSite | undefined,
  routes: ReadonlyMap<string, ChannelRoute>, providers: ReadonlyMap<string, WhatsAppProvider>,
  targets: ReadonlyMap<string, ProviderCertificationTarget>, permission?: ItemAlertPermission) {
  if (!permission || !site || !site.origin.startsWith("https://") || env.STAGING_OPEN_ACCESS_ENABLED) return;
  const route = routes.get(permission.routeId);
  const link = publicItemLink(site);
  if (!link || !route?.enabled || route.environment !== env.APP_ENV || route.domain !== "commerce"
    || route.provider !== "meta" || route.channel !== "whatsapp" || route.tenantId !== site.tenantId) return;
  const provider = providers.get(route.routeId);
  const target = targets.get(route.routeId);
  const fixture = env.APP_ENV === "test" && env.MOCK_WHATSAPP_PROVIDER && provider?.name === "mock";
  if (!provider || (!fixture && !(env.APP_ENV === "staging" && env.STAGING_SAVED_REQUESTS_ENABLED
    && env.STAGING_PERSONAL_ITEMS_ENABLED && site.deployed && !env.MOCK_WHATSAPP_PROVIDER
    && provider.name === "meta" && target?.provider === "meta" && target.capability === "whatsapp"
    && target.environment === "staging" && target.credentialVersion === route.operationalProfile.credentialVersion
    && route.addressId === env.META_WHATSAPP_PHONE_NUMBER_ID && route.accountId === env.META_WHATSAPP_BUSINESS_ACCOUNT_ID
    && !env.PRODUCTION_FORBIDDEN_PHONE_NUMBER_IDS?.includes(route.addressId)))) return;
  const recipients = new Set(env.STAGING_ALLOWED_RECIPIENT_PHONES?.filter(phone => env.CLOSED_BETA_PHONE_NUMBERS?.includes(phone)));
  if (!recipients.size) return;
  const qualified = async (tx: AppDatabase) => fixture || Boolean(target && await validProviderCertification(tx, target));
  const maxTemplateAgeMs = (env.NEO_NOTIFICATION_TEMPLATE_MAX_AGE_HOURS ?? 24) * 3_600_000;
  const matching = { environment: route.environment, routes: new Map([[route.routeId, route]]), recipients, publicItemLink: link };
  const runtime: NotificationRuntime = {
    enabled: true, environment: route.environment, routes: matching.routes, maxTemplateAgeMs,
    whatsappAccountTimeZone: env.NEO_WHATSAPP_ACCOUNT_TIMEZONE,
    adapters: new Map([[route.routeId, createNotificationWhatsAppAdapter(provider)]]),
    stillRelevant: itemMatchRelevance(isApprovedPublication, link),
    async hasBudget(tx, intents, cost) {
      const first = intents[0];
      if (!first || cost.currency !== "NGN" || cost.estimatedMinor === null ||
        !intents.every(i => i.eventType === "item_match" && i.purpose === "item_match_alerts"
          && i.routeId === route.routeId && i.participantId === first.participantId)) return false;
      const person = await notificationParticipant(tx, first.participantId);
      return !!person && recipients.has(person.phone) && await qualified(tx)
        && await permission.allowsCost(tx, person.phone, cost.estimatedMinor) === true;
    },
  };
  return {
    matching, runtime, scope: { routeId: route.routeId, recipients: [...recipients] },
    async available(candidate: ChannelRoute, sender: string) {
      const phone = canonicalParticipantPhoneKeyOf(sender);
      if (!phone || !recipients.has(phone) || !candidate.enabled || candidate.channel !== "whatsapp"
        || candidate.routeId !== route.routeId || notificationRouteBinding(candidate) !== notificationRouteBinding(route)) return false;
      return db.transaction(async tx => {
        if (!await qualified(tx)) return false;
        const now = new Date();
        const templates = await loadNotificationTemplates(tx, route);
        if (!currentNotificationTemplates(templates, route, "en", "item_match_alerts", now.toISOString(), maxTemplateAgeMs)
          .some(template => template.eventTypes.includes("item_match"))) return false;
        const cost = await estimateNotificationCost(tx, { phone, category: "marketing", provider: route.provider, occurredAt: now });
        return cost !== null && await permission.allowsCost(tx, phone, cost) === true;
      }).catch(() => false);
    },
  };
}
