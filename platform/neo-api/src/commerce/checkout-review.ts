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

/** The chat keeps no description with a shown product, so that one is read when the review is made. */
export async function reviewedItemDetails(db: AppDatabase, shown: BuyerRecommendation): Promise<ReviewedItemDetails> {
  const { description } = await getProduct(db, shown.productId);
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

/** True when the shop or its seller was paused or suspended. The catalogue read does not look at this. */
export async function shopStoppedSelling(db: AppDatabase, storeId: string): Promise<boolean> {
  return Boolean(await db.queryOne(
    `SELECT stores.id FROM stores INNER JOIN merchants ON merchants.id = stores.merchant_id
     WHERE stores.id = $1
       AND (stores.status IN ('paused', 'suspended') OR merchants.status IN ('paused', 'suspended') OR merchants.verification_status = 'suspended')`,
    [storeId],
  ));
}

function sameAttributes(left: Record<string, string>, right: Record<string, string>): boolean {
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every((key) => left[key] === right[key]);
}
