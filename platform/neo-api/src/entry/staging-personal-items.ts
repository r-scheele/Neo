// Owner sign-in, review and public item pages on staging. Nothing here exists unless
// STAGING_PERSONAL_ITEMS_ENABLED is on, and production refuses that setting.

import { createPersonalImageProcessor } from "../commerce/personal-image-processor";
import type { OwnerChallengeDelivery } from "../commerce/owner-session";
import { lookupPublicReference, resolvePublicItem, type PublicItemSite } from "../commerce/public-item";
import type { RuntimeEnv } from "../shared/env";
import type { ChannelRoute } from "../shared/platform/channel-routing";
import type { UploadStorage } from "../shared/uploads";
import type { WhatsAppProvider } from "../shared/whatsapp-contracts";
import type { InterestSite } from "./item-interest";
import type { OwnerSessionComposition } from "./owner-publication";

export const stagingPersonalItemsOn = (env: RuntimeEnv) => env.APP_ENV === "staging"
  && env.STAGING_PERSONAL_ITEMS_ENABLED === true && !env.STAGING_OPEN_ACCESS_ENABLED;

export function stagingPersonalItems(input: {
  env: RuntimeEnv;
  routes: readonly ChannelRoute[];
  /** Must be the route's guarded provider. */
  providers: ReadonlyMap<string, WhatsAppProvider>;
  storage?: UploadStorage;
  onDeliveryFailure: () => void;
}): { ownerSession: OwnerSessionComposition; publicItems: PublicItemSite; itemInterest: InterestSite } | undefined {
  const { env } = input;
  if (!stagingPersonalItemsOn(env)) return;
  const [route, ...others] = input.routes.filter((candidate) => candidate.enabled && candidate.domain === "commerce"
    && candidate.channel === "whatsapp" && candidate.environment === env.APP_ENV);
  const provider = route && !others.length ? input.providers.get(route.routeId) : undefined;
  const [name, languageCode] = env.STAGING_OWNER_AUTH_TEMPLATE?.split(":") ?? [];
  if (!route || !provider || provider.name === "mock" || !name || !languageCode) return;

  const allows = (phone: string) => env.STAGING_ALLOWED_RECIPIENT_PHONES?.includes(phone) === true;
  // Only an authentication template can carry a code. A template that Meta has not approved is refused there,
  // and there is no other way to send it.
  const delivery: OwnerChallengeDelivery = {
    async deliver({ phoneNumber, code }) {
      if (!allows(phoneNumber)) return;
      // Not awaited: a slower answer for a known number would show that it has an account.
      void (async () => await provider.sendMessage({
        toPhoneNumber: phoneNumber, messageType: "template",
        channelAddress: { businessAccountId: route.accountId, phoneNumberId: route.addressId, routeId: route.routeId },
        template: { name, languageCode, components: [
          { type: "body", parameters: [{ type: "text", text: code }] },
          { type: "button", sub_type: "url", index: "0", parameters: [{ type: "text", text: code }] },
        ] },
      }))().catch(input.onDeliveryFailure);
    },
  };
  // Photos need storage that keeps them. A mock keeps them only until a restart.
  const images = input.storage && !env.MOCK_UPLOAD_PROVIDER
    ? { processor: createPersonalImageProcessor(), storage: input.storage } : undefined;
  return {
    ownerSession: { delivery, routes: [route], images, links: true, staging: { allows } },
    publicItems: { tenantId: route.tenantId, origin: new URL(env.APP_URL).origin, deployed: true },
    itemInterest: { delivery, routes: [route], links: { lookupPublicReference, resolvePublicItem }, staging: { allows } },
  };
}
