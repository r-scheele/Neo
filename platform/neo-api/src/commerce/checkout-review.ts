import type { BuyerRecommendation } from "../shared/commerce-conversation-contracts";
import type { AppDatabase } from "../shared/db";
import type { PendingPlaceOrderItem, PendingPlaceOrderPayload } from "../shared/pending-actions";
import { getProduct, type CatalogueSearchResult } from "./catalog";

/** What a buyer was shown of an item besides its title and price. Kept in the review, so the agreement says it too. */
export type ReviewedItemDetails = {
  variantName: string;
  variantAttributes: Record<string, string>;
  description?: string;
  imageUrl?: string;
  storeName: string;
  sellerVerified: boolean;
};

/** The chat keeps no description with a shown product, so without `current` that one is read when the review is made. */
export async function reviewedItemDetails(db: AppDatabase, shown: BuyerRecommendation, current?: CatalogueSearchResult): Promise<ReviewedItemDetails> {
  const { description } = current?.product ?? await getProduct(db, shown.productId);
  return {
    variantName: shown.variantName,
    variantAttributes: shown.variantAttributes,
    description,
    imageUrl: shown.imageUrl,
    storeName: shown.storeName,
    sellerVerified: shown.merchantVerificationStatus === "verified",
  };
}

export type ReviewedItemChange = "price" | "name" | "option" | "description" | "picture" | "shop" | "stock" | "other";

/**
 * Which parts of a reviewed item are no longer what the buyer agreed to. Empty means the review still holds.
 * Stock counts, SKU, weight, category and timestamps are left out on purpose: they do not change what this buyer gets or pays.
 * The caller checks that the item is still for sale in this quantity, and compares the delivery quote.
 */
export function reviewedItemChanges(
  item: PendingPlaceOrderItem,
  review: Pick<PendingPlaceOrderPayload, "storeId" | "merchantId" | "currency">,
  current: CatalogueSearchResult,
  reviewedAt: string,
): ReviewedItemChange[] {
  const { product, variant } = current;
  const changes: ReviewedItemChange[] = [];
  if (variant.price !== item.unitPrice) changes.push("price");
  if (product.title !== item.productTitle) changes.push("name");
  if (product.id !== item.productId || current.storeId !== review.storeId || current.merchantId !== review.merchantId || product.currency !== review.currency) changes.push("other");

  const reviewed = item.reviewed;
  if (!reviewed) {
    // Written before these details were kept, or by a server that does not keep them yet: any change at all asks again.
    if (current.availableForSale !== item.availableForSale) changes.push("stock");
    if (variant.updatedAt !== item.variantUpdatedAt || product.updatedAt > reviewedAt) changes.push("other");
    return changes;
  }
  if (variant.name !== reviewed.variantName || !sameAttributes(variant.attributes, reviewed.variantAttributes)) changes.push("option");
  if (product.description !== reviewed.description) changes.push("description");
  if (firstImage(current) !== reviewed.imageUrl) changes.push("picture");
  if (current.storeName !== reviewed.storeName || (current.merchantVerificationStatus === "verified") !== reviewed.sellerVerified) changes.push("shop");
  return changes;
}

/** WhatsApp shows only the first picture. */
export function firstImage(result: Pick<CatalogueSearchResult, "product">): string | undefined {
  return result.product.images[0]?.trim() || undefined;
}

/**
 * "stopped": the shop or its seller was paused or suspended, which the catalogue read does not look at.
 * "edited": either was edited since a review that does not say which shop name the buyer saw.
 */
export async function reviewedShop(db: AppDatabase, review: PendingPlaceOrderPayload, reviewedAt: string): Promise<"stopped" | "edited" | "unchanged"> {
  const shop = await db.queryOne<{ stopped: boolean; updated_at: string }>(
    `SELECT (stores.status IN ('paused', 'suspended') OR merchants.status IN ('paused', 'suspended') OR merchants.verification_status = 'suspended') AS stopped,
            GREATEST(stores.updated_at, merchants.updated_at) AS updated_at
     FROM stores INNER JOIN merchants ON merchants.id = stores.merchant_id
     WHERE stores.id = $1`,
    [review.storeId],
  );
  if (!shop || shop.stopped) return "stopped";
  return shop.updated_at > reviewedAt && !review.items?.every((item) => item.reviewed) ? "edited" : "unchanged";
}

/** Values are not always text: imported options can hold lists, and a new array is never equal to the old one. */
function sameAttributes(left: Record<string, unknown>, right: Record<string, unknown>): boolean {
  const text = (attributes: unknown) => JSON.stringify(attributes, (_key, value: unknown) =>
    value && typeof value === "object" && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : 1)) : value);
  return text(left) === text(right);
}
