import { parseNigerianPriceConstraint } from "./commerce-language";
import { publishedCatalogueVariant, searchPublishedProductsWithOptions, type CatalogueSearchResult } from "./catalog";
import type { AppDatabase } from "../shared/db";
import type {
  BuyerCheckoutDiscoveryFilters,
  BuyerCheckoutFlowCartItem,
} from "../shared/whatsapp-flow-contracts";

const KNOWN_COLORS = new Set(["black", "white", "red", "blue", "green", "yellow", "orange", "purple", "pink", "brown", "grey", "gray", "gold", "silver", "beige", "cream"]);

export type BuyerCheckoutOffer = {
  id: string;
  productId: string;
  storeId: string;
  merchantId: string;
  productTitle: string;
  productDescription?: string;
  category: string;
  imageUrl?: string;
  variantName: string;
  variantAttributes: Record<string, string>;
  price: number;
  currency: "NGN";
  availableForSale: number;
  storeName: string;
  merchantName: string;
  verified: boolean;
  rating?: number;
  reviewCount: number;
  location?: string;
  brand?: string;
  color?: string;
  size?: string;
};

export type BuyerCheckoutOfferFacets = {
  brands: string[];
  colors: string[];
  locations: string[];
  sizes: string[];
};

export function initialBuyerCheckoutFilters(query: string): BuyerCheckoutDiscoveryFilters {
  const price = parseNigerianPriceConstraint(query);
  const words = query.toLowerCase().split(/[^a-z0-9.-]+/).filter(Boolean);
  const color = words.find((word) => KNOWN_COLORS.has(word));
  const size = /\bsizes?\s+([a-z0-9.-]+)/i.exec(query)?.[1];
  return {
    ...(price?.minimumPriceNaira ? { minimumPriceNaira: price.minimumPriceNaira } : {}),
    ...(price?.maximumPriceNaira ? { maximumPriceNaira: price.maximumPriceNaira } : {}),
    ...(color ? { color } : {}),
    ...(size ? { size } : {}),
    verifiedOnly: /\bverified\b/i.test(query),
    sort: "relevance",
    deliveryPreference: "earliest_available",
  };
}

export async function readBuyerCheckoutOffers(
  db: AppDatabase,
  input: { query: string; filters: BuyerCheckoutDiscoveryFilters; recoveryItems?: BuyerCheckoutFlowCartItem[] },
): Promise<{ offers: BuyerCheckoutOffer[]; facets: BuyerCheckoutOfferFacets }> {
  const results = input.recoveryItems?.length
    ? (await Promise.all(input.recoveryItems.map((item) => publishedCatalogueVariant(db, item.productVariantId))))
      .filter((result): result is CatalogueSearchResult => Boolean(result))
    : await searchPublishedProductsWithOptions(db, input.query, {
      filters: {
        colors: input.filters.color ? [input.filters.color] : [],
        sizes: input.filters.size ? [input.filters.size] : [],
        minimumPrice: input.filters.minimumPriceNaira === undefined ? undefined : input.filters.minimumPriceNaira * 100,
        maximumPrice: input.filters.maximumPriceNaira === undefined ? undefined : input.filters.maximumPriceNaira * 100,
        verifiedOnly: input.filters.verifiedOnly,
      },
    });
  const enriched = await enrichOffers(db, results);
  const facets = offerFacets(enriched);
  const filtered = input.recoveryItems?.length
    ? enriched
    : enriched.filter((offer) => {
      if (input.filters.brand && normalize(offer.brand) !== normalize(input.filters.brand)) return false;
      if (input.filters.location && normalize(offer.location) !== normalize(input.filters.location)) return false;
      return true;
    });
  return { offers: sortOffers(filtered, input.filters.sort), facets };
}

export function isBroadBuyerCheckoutQuery(query: string, offers: BuyerCheckoutOffer[]): boolean {
  const normalizedQuery = normalize(query.replace(/^browse\s+/i, ""));
  if (!normalizedQuery || /\bbrowse\b/i.test(query)) return true;
  const categories = new Set(offers.map((offer) => normalize(offer.category)));
  return categories.size === 1 && categories.has(normalizedQuery);
}

async function enrichOffers(db: AppDatabase, results: CatalogueSearchResult[]): Promise<BuyerCheckoutOffer[]> {
  const merchantIds = [...new Set(results.map((result) => result.merchantId))];
  const placeholders = merchantIds.map((_id, index) => `$${index + 1}`).join(", ");
  const reviewRows = merchantIds.length === 0 ? [] : await db.query<{ merchant_id: string; review_count: number; average_rating: number | null }>(
    `SELECT merchant_id, COUNT(*) AS review_count, AVG(rating) AS average_rating
       FROM reviews
      WHERE status = 'published' AND merchant_id IN (${placeholders})
      GROUP BY merchant_id`,
    merchantIds,
  );
  const locationRows = merchantIds.length === 0 ? [] : await db.query<{ merchant_id: string; city: string | null; state: string | null }>(
    `SELECT merchants.id AS merchant_id, addresses.city, addresses.state
       FROM merchants
       LEFT JOIN addresses ON addresses.id = merchants.pickup_address_id
      WHERE merchants.id IN (${placeholders})`,
    merchantIds,
  );
  const reviews = new Map(reviewRows.map((row) => [row.merchant_id, {
    count: Number(row.review_count),
    rating: row.average_rating === null ? undefined : Math.round(Number(row.average_rating) * 10) / 10,
  }]));
  const locations = new Map(locationRows.map((row) => [row.merchant_id, row.city && row.state ? `${row.city}, ${row.state}` : undefined]));
  return results.map((result) => {
    const review = reviews.get(result.merchantId);
    return {
      id: result.variant.id,
      productId: result.product.id,
      storeId: result.storeId,
      merchantId: result.merchantId,
      productTitle: result.product.title,
      productDescription: result.product.description,
      category: result.product.category,
      imageUrl: result.product.images[0],
      variantName: result.variant.name,
      variantAttributes: result.variant.attributes,
      price: result.variant.price,
      currency: "NGN",
      availableForSale: result.availableForSale,
      storeName: result.storeName,
      merchantName: result.merchantName,
      verified: result.merchantVerificationStatus === "verified",
      rating: review?.rating,
      reviewCount: review?.count ?? 0,
      location: locations.get(result.merchantId),
      brand: attribute(result.variant.attributes, ["brand"]),
      color: attribute(result.variant.attributes, ["color", "colour"]),
      size: attribute(result.variant.attributes, ["size"]),
    };
  });
}

function offerFacets(offers: BuyerCheckoutOffer[]): BuyerCheckoutOfferFacets {
  return {
    brands: uniqueSorted(offers.map((offer) => offer.brand)),
    colors: uniqueSorted(offers.map((offer) => offer.color)),
    locations: uniqueSorted(offers.map((offer) => offer.location)),
    sizes: uniqueSorted(offers.map((offer) => offer.size)),
  };
}

function sortOffers(offers: BuyerCheckoutOffer[], sort: BuyerCheckoutDiscoveryFilters["sort"]): BuyerCheckoutOffer[] {
  return [...offers].sort((left, right) => {
    if (sort === "price_low_to_high") return left.price - right.price || left.id.localeCompare(right.id);
    if (sort === "rating_high_to_low") return (right.rating ?? -1) - (left.rating ?? -1) || right.reviewCount - left.reviewCount || left.price - right.price || left.id.localeCompare(right.id);
    return 0;
  });
}

function attribute(attributes: Record<string, string>, keys: string[]): string | undefined {
  for (const [key, value] of Object.entries(attributes)) {
    if (keys.includes(key.toLowerCase()) && value.trim()) return value.trim();
  }
  return undefined;
}

function uniqueSorted(values: Array<string | undefined>): string[] {
  return [...new Set(values.map((value) => value?.trim()).filter((value): value is string => Boolean(value)))].sort((left, right) => left.localeCompare(right));
}

function normalize(value: string | undefined): string {
  return value?.trim().toLowerCase().replace(/[^a-z0-9]+/g, " ").trim() ?? "";
}
