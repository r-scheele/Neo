import { createChannelRouteDirectory, defineChannelRoute } from "../src/shared/platform/channel-routing";
import { receiveWhatsAppCallback } from "../src/shared/provider-runtime";
import type { AppDatabase } from "../src/shared/db";
import type { WhatsAppOutboundMessage } from "../src/shared/whatsapp-contracts";
import { mockWhatsAppProvider } from "../src/shared/whatsapp-provider";

export const alertRoute = defineChannelRoute({
  schemaVersion: "neo-channel-route-v1", routeId: "alerts-test", channel: "whatsapp", provider: "meta",
  accountId: "alerts-business", addressId: "alerts-number", tenantId: "neo", domain: "commerce", environment: "test",
  eventContractVersion: "neo-commerce-provider-events-v1", turnContractVersion: "neo-commerce-whatsapp-turn-v1", enabled: true,
  operationalProfile: {
    displayAddress: "+2348019000012", credentialProfileId: "fake", credentialVersion: "v1", featureProfileId: "test",
    templateProfileId: "test", flowProfileId: "test", evidenceProfileId: "test",
  },
});

export type ReceiptChange = {
  status?: "sent" | "delivered" | "read" | "failed"; reference?: string; recipient?: string; callback?: string;
  account?: string; number?: string; environment?: "test" | "local"; signature?: string;
};

/** A provider status webhook for one sent message, through the real callback entry. No network. */
export function receipt(db: AppDatabase, sent: WhatsAppOutboundMessage, change: ReceiptChange = {}, ...more: ReceiptChange[]) {
  const statuses = [change, ...more].map(item => ({
    id: item.reference ?? "wamid.fixture", status: item.status ?? "delivered",
    recipient_id: item.recipient ?? sent.toPhoneNumber.slice(1),
    biz_opaque_callback_data: item.callback ?? sent.commandContext!.statusCallbackData,
  }));
  return receiveWhatsAppCallback(db, {
    provider: { ...mockWhatsAppProvider, name: "meta", verifyWebhookSignature: (_body, signature) => signature === "signed" },
    rawBody: JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: change.account ?? alertRoute.accountId, changes: [{
      field: "messages", value: { metadata: { phone_number_id: change.number ?? alertRoute.addressId }, statuses },
    }] }] }),
    signature: change.signature ?? "signed",
    channelRoutes: createChannelRouteDirectory(alertRoute),
    environment: change.environment ?? "test",
  });
}
