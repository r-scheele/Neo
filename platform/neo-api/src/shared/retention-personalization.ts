import type { CatalogueSearchResult } from "../commerce/catalog";
import type { AppDatabase } from "./db";
import { extraPaymentSql } from "./finance/extra-payments";
import { listBuyerSavedIntents, removeBuyerSavedIntent } from "./saved-intents";

export type PersonalisedRecommendation = {
  result: CatalogueSearchResult;
  why: string;
  evidence: Array<"current_request" | "saved_preference" | "fulfilled_purchase_history" | "current_catalogue_facts">;
  forgettableSavedIntentIds: string[];
};

export async function rankPersonalisedDiscovery(
  db: AppDatabase,
  input: {
    buyerId: string;
    currentExplicitQuery: string;
    currentResults: CatalogueSearchResult[];
    enabled: boolean;
  },
): Promise<PersonalisedRecommendation[]> {
  const currentQuery = input.currentExplicitQuery.trim();
  if (!currentQuery) throw new Error("Personalised discovery requires the buyer's current explicit request.");
  const saved = input.enabled ? await listBuyerSavedIntents(db, input.buyerId) : [];
  const history = input.enabled ? await fulfilledPurchaseSignals(db, input.buyerId) : { categories: new Map<string, number>(), products: new Map<string, number>(), merchants: new Map<string, number>() };

  return input.currentResults.map((result, index) => {
    const savedMatches = saved.filter((intent) => {
      if (intent.intentType === "product") return intent.productId === result.product.id || intent.productVariantId === result.variant.id;
      if (intent.intentType === "search") return savedSearchMatches(intent.normalizedQuery ?? "", intent.constraints, result);
      return false;
    });
    const historyScore = (history.categories.get(result.product.category.toLowerCase()) ?? 0)
      + (history.products.get(result.product.id) ?? 0) * 2
      + (history.merchants.get(result.merchantId) ?? 0);
    const score = 1_000_000 - index * 10_000 + savedMatches.length * 100 + historyScore;
    const evidence: PersonalisedRecommendation["evidence"] = ["current_request", "current_catalogue_facts"];
    if (savedMatches.length) evidence.push("saved_preference");
    if (historyScore > 0) evidence.push("fulfilled_purchase_history");
    return {
      score,
      recommendation: {
        result,
        why: recommendationReason(savedMatches.length > 0, historyScore > 0),
        evidence,
        forgettableSavedIntentIds: savedMatches.map((intent) => intent.id),
      },
    };
  }).sort((left, right) => right.score - left.score).map((entry) => entry.recommendation);
}

export async function forgetPersonalisationPreference(db: AppDatabase, buyerId: string, savedIntentId: string): Promise<void> {
  await removeBuyerSavedIntent(db, buyerId, savedIntentId);
}

async function fulfilledPurchaseSignals(db: AppDatabase, buyerId: string): Promise<{
  categories: Map<string, number>;
  products: Map<string, number>;
  merchants: Map<string, number>;
}> {
  const rows = await db.query<{ category: string; product_id: string; merchant_id: string; purchases: number }>(
    `SELECT product.category, item.product_id, order_record.merchant_id, COUNT(DISTINCT order_record.id) AS purchases
     FROM orders order_record
     INNER JOIN order_items item ON item.order_id = order_record.id
     INNER JOIN products product ON product.id = item.product_id
     WHERE order_record.buyer_id = $1 AND order_record.status IN ('delivered', 'completed')
       AND EXISTS (SELECT 1 FROM payments payment WHERE payment.order_id = order_record.id AND payment.status = 'confirmed' AND NOT ${extraPaymentSql("payment")})
       AND NOT EXISTS (SELECT 1 FROM payments payment WHERE payment.order_id = order_record.id AND payment.status = 'refunded' AND NOT ${extraPaymentSql("payment")})
     GROUP BY product.category, item.product_id, order_record.merchant_id`,
    [buyerId],
  );
  const categories = new Map<string, number>();
  const products = new Map<string, number>();
  const merchants = new Map<string, number>();
  for (const row of rows) {
    categories.set(row.category.toLowerCase(), (categories.get(row.category.toLowerCase()) ?? 0) + Number(row.purchases));
    products.set(row.product_id, (products.get(row.product_id) ?? 0) + Number(row.purchases));
    merchants.set(row.merchant_id, (merchants.get(row.merchant_id) ?? 0) + Number(row.purchases));
  }
  return { categories, products, merchants };
}

function savedSearchMatches(query: string, constraints: Record<string, unknown>, result: CatalogueSearchResult): boolean {
  const haystack = `${result.product.title} ${result.product.description ?? ""} ${result.product.category}`.toLowerCase();
  const queryTerms = query.split(/\s+/).filter((term) => term.length > 1);
  if (queryTerms.length && !queryTerms.every((term) => haystack.includes(term))) return false;
  if (typeof constraints.category === "string" && result.product.category.toLowerCase() !== constraints.category.toLowerCase()) return false;
  if (typeof constraints.minPrice === "number" && result.variant.price < constraints.minPrice) return false;
  if (typeof constraints.maxPrice === "number" && result.variant.price > constraints.maxPrice) return false;
  if (constraints.verifiedOnly === true && result.merchantVerificationStatus !== "verified") return false;
  return true;
}

function recommendationReason(savedMatch: boolean, historyMatch: boolean): string {
  if (savedMatch) return "It matches your current request and an explicit preference you saved. Current stock, seller, price, and review facts still decide availability.";
  if (historyMatch) return "It matches your current request and a category, product, or seller from a verified fulfilled purchase. Your current request takes priority.";
  return "It matches your current request and current catalogue availability, trust, review, and relevance facts.";
}
