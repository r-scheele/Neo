export type NeoReferencePageId =
  | "store"
  | "product"
  | "checkout"
  | "payment"
  | "tracking"
  | "dispute-intake"
  | "dispute-status"
  | "seller-waitlist"
  | "seller-dashboard"
  | "catalogue-studio"
  | "orders-inbox"
  | "payout-ledger"
  | "customer-crm"
  | "operations-admin"
  | "seller-trust"
  | "buyer-reviews"
  | "group-deal";

export type NeoReferenceStateId =
  | "loading"
  | "empty"
  | "error"
  | "pending-payment"
  | "confirmed-payment"
  | "in-transit"
  | "delivered"
  | "dispute-opened";

export type NeoReferencePage = {
  board: string;
  description: string;
  id: NeoReferencePageId;
  imagePath: string;
  label: string;
  phase: string;
};

export const neoReferencePages: readonly NeoReferencePage[] = [
  {
    board: "Commerce flow",
    description: "Seller trust, available products, and WhatsApp as the natural handoff.",
    id: "store",
    imagePath: "/ui-references/neo-mobile-commerce-flow.png",
    label: "Store catalogue",
    phase: "Phase 3.1",
  },
  {
    board: "Commerce flow",
    description: "Product proof, delivery clarity, returns, order now, and WhatsApp support.",
    id: "product",
    imagePath: "/ui-references/neo-mobile-commerce-flow.png",
    label: "Product detail",
    phase: "Phase 3.1",
  },
  {
    board: "Commerce flow",
    description: "Buyer details, pay-by-transfer, order summary, and protected dispatch copy.",
    id: "checkout",
    imagePath: "/ui-references/neo-mobile-commerce-flow.png",
    label: "Checkout",
    phase: "Phase 3.2",
  },
  {
    board: "Commerce flow",
    description: "Exact bank transfer details, order reference, tracking path, and WhatsApp.",
    id: "payment",
    imagePath: "/ui-references/neo-mobile-commerce-flow.png",
    label: "Payment",
    phase: "Phase 3.2",
  },
  {
    board: "Support flow",
    description: "Payment and shipment status, milestone timeline, seller info, and support.",
    id: "tracking",
    imagePath: "/ui-references/neo-order-support-flow.png",
    label: "Tracking",
    phase: "Phase 3.3",
  },
  {
    board: "Support flow",
    description: "Issue type, short explanation, evidence placeholder, and calm trust copy.",
    id: "dispute-intake",
    imagePath: "/ui-references/neo-order-support-flow.png",
    label: "Dispute intake",
    phase: "Phase 3.4",
  },
  {
    board: "Support flow",
    description: "Case reference, review timeline, evidence summary, and response time.",
    id: "dispute-status",
    imagePath: "/ui-references/neo-order-support-flow.png",
    label: "Case status",
    phase: "Phase 3.4",
  },
  {
    board: "Seller acquisition",
    description: "Outcome-first seller promise, concrete working benefits, WhatsApp consent, and one clear early-access action.",
    id: "seller-waitlist",
    imagePath: "/ui-references/neo-seller-waitlist.svg",
    label: "Seller waitlist",
    phase: "Messaging surface",
  },
  {
    board: "Seller dashboard shell",
    description: "Seller identity, sidebar navigation, onboarding progress, and setup states.",
    id: "seller-dashboard",
    imagePath: "/ui-references/neo-seller-dashboard-shell.svg",
    label: "Seller dashboard",
    phase: "Phase 4.1",
  },
  {
    board: "Catalogue studio",
    description: "Seller product list, edit form, stock controls, AI suggestions, and publish actions.",
    id: "catalogue-studio",
    imagePath: "/ui-references/neo-catalogue-studio.svg",
    label: "Catalogue studio",
    phase: "Phase 4.2",
  },
  {
    board: "Orders inbox",
    description: "Status filters, paid order actions, order detail, payment state, and dispatch request.",
    id: "orders-inbox",
    imagePath: "/ui-references/neo-orders-inbox.svg",
    label: "Orders inbox",
    phase: "Phase 4.3",
  },
  {
    board: "Payout ledger",
    description: "Order-linked pending, eligible, paid, and held payouts with clear hold reasons.",
    id: "payout-ledger",
    imagePath: "/ui-references/neo-payout-ledger.svg",
    label: "Payout ledger",
    phase: "Phase 4.4",
  },
  {
    board: "Customer CRM",
    description: "Buyer segments, order history, and WhatsApp follow-up templates.",
    id: "customer-crm",
    imagePath: "/ui-references/neo-customer-crm.svg",
    label: "Customer CRM",
    phase: "Phase 4.5",
  },
  {
    board: "Operations admin",
    description: "Operations risk flags with merchant patterns, payout holds, and monitor-only signals.",
    id: "operations-admin",
    imagePath: "/ui-references/neo-operations-admin.svg",
    label: "Operations admin",
    phase: "Phase 5.5",
  },
  {
    board: "Trust flow",
    description: "KYC, verified seller proof, return policy, support path, and safe payments.",
    id: "seller-trust",
    imagePath: "/ui-references/neo-order-support-flow.png",
    label: "Seller trust",
    phase: "Trust surface",
  },
  {
    board: "Trust flow",
    description: "Delivered buyers leave one protected review; public pages show verified review count and recent comments.",
    id: "buyer-reviews",
    imagePath: "/ui-references/neo-buyer-reviews.svg",
    label: "Buyer reviews",
    phase: "Trust surface",
  },
  {
    board: "Growth flow",
    description: "Group price, deadline, buyer progress, and share-to-WhatsApp action.",
    id: "group-deal",
    imagePath: "/ui-references/neo-responsive-group-deal.png",
    label: "Group deal",
    phase: "Later growth",
  },
] as const;

export const neoReferenceStates: readonly {
  description: string;
  id: NeoReferenceStateId;
  label: string;
}[] = [
  { description: "Show skeleton cards and keep the next action calm.", id: "loading", label: "Loading" },
  { description: "Explain what is missing and offer WhatsApp help.", id: "empty", label: "Empty" },
  { description: "Say what failed, keep order data safe, and offer retry/support.", id: "error", label: "Error" },
  { description: "Use amber accents and show exact transfer details.", id: "pending-payment", label: "Pending payment" },
  { description: "Use green proof and explain dispatch can continue.", id: "confirmed-payment", label: "Payment confirmed" },
  { description: "Show shipment progress and tracking number clearly.", id: "in-transit", label: "In transit" },
  { description: "Close the loop with delivery proof and support access.", id: "delivered", label: "Delivered" },
  { description: "Keep tone calm and show case review progress.", id: "dispute-opened", label: "Dispute opened" },
] as const;

export function getNeoReferencePage(value: unknown): NeoReferencePage {
  return (
    neoReferencePages.find((page) => page.id === value) ?? neoReferencePages[0]
  );
}

export function getNeoReferenceState(value: unknown) {
  return (
    neoReferenceStates.find((state) => state.id === value) ?? neoReferenceStates[3]
  );
}
