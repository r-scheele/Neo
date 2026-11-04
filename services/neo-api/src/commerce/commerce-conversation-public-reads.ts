import {
  publishedCatalogueVariant,
  searchPublishedProducts,
  type CatalogueSearchResult,
} from "./catalog";
import type { AppDatabase } from "../shared/db";
import { searchActiveGroupDeals, type GroupDealPage } from "./group-deals";
import { reviewSummaryForMerchant, type ReviewSummary } from "./reviews";
import type { ConversationToolName } from "../shared/conversation-state";
import {
  COMMERCE_CONVERSATION_TOOL_REGISTRATION,
  type ConversationToolAuthorization,
  type ConversationToolConfirmation,
  type ConversationToolIdempotency,
} from "./commerce-conversation-tools";
import {
  catalogueToolFact,
  groupDealToolFact,
  type CatalogueToolFact,
  type GroupDealToolFact,
} from "./commerce-conversation-facts";
import { defineDomainReadRuntime } from "../shared/platform/domain-reads";

export type CommercePublicReadContext = {
  db: AppDatabase;
  searchQuery?: string;
  groupDealQuery?: string;
  now?: Date;
  selectedVariantId?: string;
  catalogueResults?: CatalogueSearchResult[];
  groupDealResults?: GroupDealPage[];
  selectedResult?: CatalogueSearchResult;
};

export type CommercePublicReadFact =
  | { query: string; matches: CatalogueToolFact[] }
  | { query: string; deals: GroupDealToolFact[] }
  | CatalogueToolFact
  | { inventory: Array<Pick<CatalogueToolFact, "productId" | "variantId" | "availableForSale">> }
  | { merchants: Array<{ merchantId: string; merchantName: string; verificationStatus: string; reviews: ReviewSummary }> };

const PUBLIC_READ_TOOLS = new Set<ConversationToolName>([
  "search_products",
  "search_active_group_deals",
  "get_product_details",
  "check_inventory",
  "get_delivery_options",
  "get_seller_reputation",
]);

export function hasCommercePublicReadHandler(tool: ConversationToolName): boolean {
  return PUBLIC_READ_TOOLS.has(tool);
}

function uniqueBy<T, K>(items: T[], key: (item: T) => K): T[] {
  const seen = new Set<K>();
  return items.filter((item) => {
    const value = key(item);
    if (seen.has(value)) return false;
    seen.add(value);
    return true;
  });
}

const blockedNonPublicAuthorization = () => ({
  allowed: false as const,
  blocker: "public_read_handler_requires_public_authorization",
});

export const COMMERCE_PUBLIC_READ_RUNTIME = defineDomainReadRuntime<
  "commerce",
  ConversationToolName,
  ConversationToolAuthorization,
  ConversationToolConfirmation,
  ConversationToolIdempotency,
  CommercePublicReadContext,
  CommercePublicReadFact
>({
  registration: COMMERCE_CONVERSATION_TOOL_REGISTRATION,
  authorizationPolicies: {
    public: () => ({ allowed: true }),
    verified_buyer: blockedNonPublicAuthorization,
    verified_seller: blockedNonPublicAuthorization,
    pending_action: blockedNonPublicAuthorization,
    verified_identity: blockedNonPublicAuthorization,
    verified_requester: blockedNonPublicAuthorization,
  },
  handlers: {
    search_products: async ({ context }) => {
      if (!context.searchQuery?.trim()) return { status: "blocked", blocker: "product_query_required" };
      context.catalogueResults = await searchPublishedProducts(context.db, context.searchQuery, 3);
      return {
        status: "executed",
        fact: {
          query: context.searchQuery,
          matches: context.catalogueResults.map(catalogueToolFact),
        },
      };
    },
    search_active_group_deals: async ({ context }) => {
      if (!context.groupDealQuery?.trim()) return { status: "blocked", blocker: "group_deal_query_required" };
      context.groupDealResults = await searchActiveGroupDeals(context.db, context.groupDealQuery, {
        limit: 10,
        now: context.now,
      });
      return {
        status: "executed",
        fact: { query: context.groupDealQuery, deals: context.groupDealResults.map(groupDealToolFact) },
      };
    },
    get_product_details: async ({ context }) => {
      context.selectedResult = context.selectedVariantId
        ? await publishedCatalogueVariant(context.db, context.selectedVariantId)
        : context.catalogueResults?.length === 1
          ? context.catalogueResults[0]
          : undefined;
      return context.selectedResult
        ? { status: "executed", fact: catalogueToolFact(context.selectedResult) }
        : { status: "blocked", blocker: "exact_product_selection_required" };
    },
    check_inventory: ({ context }) => {
      const inventory = (context.selectedResult ? [context.selectedResult] : context.catalogueResults ?? []).map((item) => ({
        productId: item.product.id,
        variantId: item.variant.id,
        availableForSale: item.availableForSale,
      }));
      return inventory.length > 0
        ? { status: "executed", fact: { inventory } }
        : { status: "blocked", blocker: "published_in_stock_product_required" };
    },
    get_seller_reputation: async ({ context }) => {
      const candidates = context.selectedResult ? [context.selectedResult] : context.catalogueResults ?? [];
      const merchants = uniqueBy(candidates, (item) => item.merchantId);
      if (merchants.length === 0) return { status: "blocked", blocker: "published_seller_required" };
      const reputation: Array<{ merchantId: string; merchantName: string; verificationStatus: string; reviews: ReviewSummary }> = [];
      for (const item of merchants) {
        reputation.push({
          merchantId: item.merchantId,
          merchantName: item.merchantName,
          verificationStatus: item.merchantVerificationStatus,
          reviews: await reviewSummaryForMerchant(context.db, item.merchantId),
        });
      }
      return { status: "executed", fact: { merchants: reputation } };
    },
    get_delivery_options: () => ({
      status: "blocked",
      blocker: "exact_address_and_current_quote_required",
    }),
  },
});
