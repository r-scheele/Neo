import type { CatalogueSearchResult } from "./catalog";
import type { GroupDealPage } from "./group-deals";

export type CatalogueToolFact = {
  productId: string;
  variantId: string;
  storeId?: string;
  title: string;
  variantName: string;
  price: number;
  availableForSale: number;
  merchantId: string;
  merchantName: string;
  merchantVerificationStatus: CatalogueSearchResult["merchantVerificationStatus"];
};

export type GroupDealToolFact = {
  dealId: string;
  code: string;
  title: string;
  regularPrice: number;
  discountedPrice: number;
  currency: string;
  remainingToSuccess: number;
  deadlineAt: string;
  status: string;
  productId: string;
  variantId: string;
  availableForSale: number;
  storeId: string;
  storeName: string;
  merchantId: string;
  merchantName: string;
  merchantVerificationStatus: string;
};

export function catalogueToolFact(item: CatalogueSearchResult): CatalogueToolFact {
  return {
    productId: item.product.id,
    variantId: item.variant.id,
    storeId: item.storeId,
    title: item.product.title,
    variantName: item.variant.name,
    price: item.variant.price,
    availableForSale: item.availableForSale,
    merchantId: item.merchantId,
    merchantName: item.merchantName,
    merchantVerificationStatus: item.merchantVerificationStatus,
  };
}

export function groupDealToolFact(page: GroupDealPage): GroupDealToolFact {
  return {
    dealId: page.deal.id,
    code: page.deal.code,
    title: page.deal.title,
    regularPrice: page.deal.regularPrice,
    discountedPrice: page.deal.discountedPrice,
    currency: page.deal.currency,
    remainingToSuccess: page.remainingToSuccess,
    deadlineAt: page.deal.deadlineAt,
    status: page.deal.status,
    productId: page.product.id,
    variantId: page.deal.productVariantId,
    availableForSale: page.product.availableForSale,
    storeId: page.store.id,
    storeName: page.store.name,
    merchantId: page.merchant.id,
    merchantName: page.merchant.businessName,
    merchantVerificationStatus: page.merchant.verificationStatus,
  };
}
