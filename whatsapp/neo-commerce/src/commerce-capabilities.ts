import type { NeoCapability } from "../../../platform/neo-api/src/shared/conversation-about-neo";

/** The runtime switches the commerce conversation already obeys; the summary reads the same values, so it cannot drift from behaviour. */
export type CommerceCapabilitySwitches = {
  /** When false, Commerce shopping/cart/order/seller/payout flows are disabled on the WhatsApp front door. Defaults to true. */
  commerceEnabled?: boolean;
  /** This person owns a shop on Neo. Shop work is never described to anyone else. */
  ownsShop?: boolean;
  /** Live public web lookup backed by the bounded Firecrawl read adapter. Defaults to false. */
  webLookupEnabled?: boolean;
  automatedCommerceWritesEnabled?: boolean;
  /** The configured payment provider can take payment inside WhatsApp; checkout refuses any other before creating anything. */
  inWhatsAppPaymentAvailable: boolean;
  /** Staging limits checkout writes to approved testers; true when this sender would be refused. */
  checkoutRefusedForSender: boolean;
  appUrlConfigured: boolean;
  sellerVerificationConfigured: boolean;
  sellerCatalogImportEnabled?: boolean;
  retentionSellerAttentionEnabled?: boolean;
  retentionPostPurchaseEnabled?: boolean;
  retentionReorderEnabled?: boolean;
  externalSupplyConfigured: boolean;
};

/**
 * Everything a customer can do in the WhatsApp chat right now, in the order a newcomer needs it.
 * An entry appears only when the handler behind it is reachable with these switches. Abilities that exist in code
 * but are not wired at runtime (availability alerts, chat-started payout transfers, group-deal creation) are left out.
 * Nothing here is a promise about stock, prices or timing, which always come from records at the moment of the request.
 */
export function commerceChatCapabilities(switches: CommerceCapabilitySwitches): NeoCapability[] {
  const commerceEnabled = switches.commerceEnabled !== false;
  // Undefined keeps the conversation's own default (writes on); only an explicit false pauses them.
  const writesEnabled = switches.automatedCommerceWritesEnabled !== false;
  const commerceCapabilities: Array<NeoCapability | false | undefined> = commerceEnabled ? [
    // Group deals are left out: shoppers can search and join them, but nothing in production creates one yet.
    { id: "catalogue_discovery", summary: "Find products from sellers on Neo, browse categories and compare options" },
    switches.externalSupplyConfigured && { id: "external_supply", summary: "Show options from outside Neo when no Neo seller has what you want" },
    writesEnabled && switches.inWhatsAppPaymentAvailable && !switches.checkoutRefusedForSender
      && { id: "buyer_checkout", summary: "Build a cart, check out and pay without leaving WhatsApp" },
    { id: "order_tracking", summary: "Track your orders and show what you have bought before" },
    { id: "order_remedies", summary: "Cancel an order, ask for a refund, get help with a return, or rate an order you received" },
    switches.retentionPostPurchaseEnabled && { id: "post_purchase_support", summary: "Change a delivery address, reschedule a delivery or report a delay" },
    switches.retentionReorderEnabled && { id: "reorder", summary: "Reorder something you bought before" },
    ...(switches.ownsShop ? shopCapabilities(switches) : []),
  ] : [];
  const capabilities: Array<NeoCapability | false | undefined> = [
    ...commerceCapabilities,
    switches.webLookupEnabled && { id: "web_lookup", summary: "Search the public web and send you links" },
    { id: "human_support", summary: "Connect you with a person on the Neo team" },
    { id: "privacy_request", summary: "Take a request to delete your Neo data" },
  ];
  return capabilities.filter((capability): capability is NeoCapability => Boolean(capability));
}

function shopCapabilities(switches: CommerceCapabilitySwitches): Array<NeoCapability | false | undefined> {
  return [
    {
      id: "seller_registration",
      summary: switches.sellerVerificationConfigured
        ? "Check your existing shop’s status and verify it if you want to"
        : "Check your existing shop’s status",
    },
    { id: "product_creation", summary: "Add products to your shop from a description or photos" },
    switches.sellerCatalogImportEnabled && switches.appUrlConfigured
      && { id: "seller_catalog_import", summary: "Connect your existing product catalogue to your shop" },
    { id: "seller_orders", summary: "Show your shop's orders and help you accept, prepare and dispatch them" },
    { id: "seller_payouts", summary: "Show your payout summary" },
    { id: "seller_customers", summary: "Show your customers and help you follow up with them" },
    switches.retentionSellerAttentionEnabled && { id: "seller_attention", summary: "Tell you what in your shop needs attention" },
  ];
}
