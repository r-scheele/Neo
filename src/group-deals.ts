import { randomUUID } from "node:crypto";

import { type AuditActor, insertAuditLog } from "./audit";
import { runInTransaction, type AppDatabase } from "./db";
import {
  type Currency,
  type GroupDealParticipantStatus,
  type GroupDealStatus,
  isCurrency,
  isGroupDealParticipantStatus,
  isGroupDealStatus,
} from "./domain";
import { createOrderFromVariant, getOrder, type OrderRecord } from "./orders";

type GroupDealRow = {
  id: string;
  merchant_id: string;
  store_id: string;
  product_id: string;
  product_variant_id: string;
  code: string;
  title: string;
  threshold: number;
  regular_price: number;
  discounted_price: number;
  currency: Currency;
  status: GroupDealStatus;
  deadline_at: string;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
};

type GroupDealParticipantRow = {
  id: string;
  group_deal_id: string;
  buyer_id: string;
  delivery_address_id: string;
  order_id: string | null;
  status: GroupDealParticipantStatus;
  joined_at: string;
  updated_at: string;
};

type ProductContextRow = {
  merchant_id: string;
  merchant_business_name: string;
  merchant_whatsapp_number: string;
  merchant_verification_status: string;
  merchant_kyc_level: string;
  merchant_status: string;
  store_id: string;
  store_slug: string;
  store_name: string;
  store_status: string;
  product_id: string;
  product_title: string;
  product_description: string | null;
  product_category: string;
  product_images_json: string;
  product_status: string;
  product_currency: Currency;
  variant_id: string;
  variant_name: string;
  variant_price: number;
  variant_quantity_available: number;
  variant_reserved_quantity: number;
  variant_status: string;
};

type ProductContext = {
  merchantId: string;
  merchantBusinessName: string;
  merchantWhatsappNumber: string;
  merchantVerificationStatus: string;
  merchantKycLevel: string;
  merchantStatus: string;
  storeId: string;
  storeSlug: string;
  storeName: string;
  storeStatus: string;
  productId: string;
  productTitle: string;
  productDescription?: string;
  productCategory: string;
  productImages: string[];
  productStatus: string;
  productCurrency: Currency;
  variantId: string;
  variantName: string;
  variantPrice: number;
  variantQuantityAvailable: number;
  variantReservedQuantity: number;
  variantStatus: string;
  availableForSale: number;
};

export type GroupDealRecord = {
  id: string;
  merchantId: string;
  storeId: string;
  productId: string;
  productVariantId: string;
  code: string;
  title: string;
  threshold: number;
  regularPrice: number;
  discountedPrice: number;
  currency: Currency;
  status: GroupDealStatus;
  deadlineAt: string;
  completedAt?: string;
  createdAt: string;
  updatedAt: string;
};

export type GroupDealParticipantRecord = {
  id: string;
  groupDealId: string;
  buyerId: string;
  deliveryAddressId: string;
  orderId?: string;
  status: GroupDealParticipantStatus;
  joinedAt: string;
  updatedAt: string;
};

export type GroupDealPage = {
  deal: GroupDealRecord;
  joinedCount: number;
  remainingToSuccess: number;
  participants: GroupDealParticipantRecord[];
  orders: OrderRecord[];
  product: {
    id: string;
    title: string;
    description?: string;
    category: string;
    images: string[];
    variantName: string;
    availableForSale: number;
  };
  store: {
    id: string;
    slug: string;
    name: string;
  };
  merchant: {
    id: string;
    businessName: string;
    whatsappNumber: string;
    verificationStatus: string;
    kycLevel: string;
  };
};

export type GroupDealJoinResult = {
  page: GroupDealPage;
  participant: GroupDealParticipantRecord;
  order?: OrderRecord;
};

export function createGroupDeal(
  db: AppDatabase,
  input: {
    actor: AuditActor;
    merchantId: string;
    productVariantId: string;
    threshold: number;
    discountedPrice: number;
    deadlineAt: Date | string;
    code?: string;
    title?: string;
    now?: Date;
  },
): GroupDealRecord {
  const now = validDate(input.now ?? new Date(), "Current time");
  const deadlineAt = validDate(input.deadlineAt, "Group deal deadline");
  const target = productContextForVariant(db, input.productVariantId);

  assertThreshold(input.threshold);
  assertSellableTarget(target);

  if (target.merchantId !== input.merchantId) {
    throw new Error("Product variant does not belong to the selected merchant.");
  }

  if (target.availableForSale < input.threshold) {
    throw new Error("Group deal threshold cannot exceed currently available stock.");
  }

  if (deadlineAt.getTime() <= now.getTime()) {
    throw new Error("Group deal deadline must be in the future.");
  }

  assertDiscountedPrice(input.discountedPrice, target.variantPrice);

  const id = randomUUID();
  const code = uniqueGroupDealCode(db, input.code);
  const createdAt = now.toISOString();

  db.prepare(
    `INSERT INTO group_deals (
      id, merchant_id, store_id, product_id, product_variant_id, code, title, threshold,
      regular_price, discounted_price, currency, status, deadline_at, completed_at, created_at, updated_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'active', $12, NULL, $13, $14)`,
  ).run(
    id,
    target.merchantId,
    target.storeId,
    target.productId,
    target.variantId,
    code,
    input.title?.trim() || target.productTitle,
    input.threshold,
    target.variantPrice,
    input.discountedPrice,
    target.productCurrency,
    deadlineAt.toISOString(),
    createdAt,
    createdAt,
  );

  const deal = getGroupDeal(db, id);
  insertAuditLog(db, {
    actor: input.actor,
    action: "group_deal.created",
    entityType: "group_deal",
    entityId: deal.id,
    before: null,
    after: deal,
  });
  return deal;
}

export function getGroupDeal(db: AppDatabase, id: string): GroupDealRecord {
  const row = db.prepare("SELECT * FROM group_deals WHERE id = $1").get(id) as GroupDealRow | undefined;

  if (!row) {
    throw new Error(`Group deal not found: ${id}`);
  }

  return mapGroupDeal(row);
}

export function groupDealPageByCode(db: AppDatabase, code: string, options: { now?: Date } = {}): GroupDealPage | undefined {
  const deal = groupDealByCode(db, code);

  if (!deal) {
    return undefined;
  }

  const synced = syncGroupDealDeadline(db, deal, validDate(options.now ?? new Date(), "Current time"));
  return hydrateGroupDealPage(db, synced.id);
}

export function searchActiveGroupDeals(db: AppDatabase, query: string, options: { limit?: number; now?: Date } = {}): GroupDealPage[] {
  const now = validDate(options.now ?? new Date(), "Current time");
  const limit = Math.max(1, Math.min(10, options.limit ?? 3));
  const terms = query
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, " ")
    .split(/\s+/)
    .filter((term) => term.length > 2 && !["buy", "deal", "group", "verified", "seller", "families", "together", "delivery", "from", "any", "there"].includes(term));
  const rows = db
    .prepare("SELECT code FROM group_deals WHERE status = 'active' AND deadline_at > $1 ORDER BY deadline_at ASC")
    .all(now.toISOString()) as { code: string }[];

  return rows
    .map((row) => groupDealPageByCode(db, row.code, { now }))
    .filter((page): page is GroupDealPage => Boolean(page))
    .map((page) => ({
      page,
      score: terms.filter((term) => `${page.deal.title} ${page.product.title} ${page.product.description ?? ""} ${page.product.category} ${page.store.name} ${page.merchant.businessName}`.toLowerCase().includes(term)).length,
    }))
    .filter((result) => terms.length === 0 || result.score > 0)
    .sort((left, right) => right.score - left.score || left.page.deal.deadlineAt.localeCompare(right.page.deal.deadlineAt))
    .slice(0, limit)
    .map((result) => result.page);
}

export function joinGroupDeal(
  db: AppDatabase,
  input: {
    actor: AuditActor;
    code: string;
    buyerId: string;
    deliveryAddressId: string;
    now?: Date;
  },
): GroupDealJoinResult {
  const now = validDate(input.now ?? new Date(), "Current time");

  return runInTransaction(db, () => {
    const found = groupDealByCode(db, input.code);

    if (!found) {
      throw new Error("Group deal was not found.");
    }

    const deal = syncGroupDealDeadline(db, found, now);
    const existing = participantForBuyer(db, deal.id, input.buyerId);

    if (existing) {
      return joinResult(db, deal.id, existing);
    }

    if (deal.status !== "active") {
      throw new Error("This group deal is no longer accepting buyers.");
    }

    const participantId = randomUUID();
    const joinedAt = now.toISOString();

    db.prepare(
      `INSERT INTO group_deal_participants (
        id, group_deal_id, buyer_id, delivery_address_id, order_id, status, joined_at, updated_at
      ) VALUES ($1, $2, $3, $4, NULL, 'joined', $5, $6)`,
    ).run(participantId, deal.id, input.buyerId, input.deliveryAddressId, joinedAt, joinedAt);

    const participant = getGroupDealParticipant(db, participantId);
    insertAuditLog(db, {
      actor: input.actor,
      action: "group_deal.joined",
      entityType: "group_deal",
      entityId: deal.id,
      before: null,
      after: {
        participant,
        joinedCount: participantCount(db, deal.id),
      },
    });

    if (participantCount(db, deal.id) >= deal.threshold) {
      completeGroupDeal(db, deal, now);
    }

    const updatedParticipant = getGroupDealParticipant(db, participant.id);
    return joinResult(db, deal.id, updatedParticipant);
  });
}

function completeGroupDeal(db: AppDatabase, deal: GroupDealRecord, now: Date): GroupDealRecord {
  const before = getGroupDeal(db, deal.id);

  if (before.status !== "active") {
    return before;
  }

  const participants = participantsForDeal(db, deal.id);

  if (participants.length < deal.threshold) {
    return before;
  }

  const actor: AuditActor = { actorType: "system", actorId: `group-deal:${deal.code}` };
  const discount = deal.regularPrice - deal.discountedPrice;
  const updatedAt = now.toISOString();

  for (const participant of participants) {
    if (participant.orderId) {
      continue;
    }

    const order = createOrderFromVariant(db, {
      buyerId: participant.buyerId,
      merchantId: deal.merchantId,
      storeId: deal.storeId,
      productVariantId: deal.productVariantId,
      quantity: 1,
      deliveryAddressId: participant.deliveryAddressId,
      discount,
      actor,
    });

    db.prepare("UPDATE group_deal_participants SET status = 'converted', order_id = $1, updated_at = $2 WHERE id = $3").run(order.id, updatedAt, participant.id);
  }

  db.prepare("UPDATE group_deals SET status = 'successful', completed_at = $1, updated_at = $2 WHERE id = $3").run(updatedAt, updatedAt, deal.id);

  const after = getGroupDeal(db, deal.id);
  insertAuditLog(db, {
    actor,
    action: "group_deal.completed",
    entityType: "group_deal",
    entityId: deal.id,
    before,
    after: {
      ...after,
      convertedOrders: participantsForDeal(db, deal.id).filter((participant) => participant.orderId).length,
    },
  });
  return after;
}

function syncGroupDealDeadline(db: AppDatabase, deal: GroupDealRecord, now: Date): GroupDealRecord {
  if (deal.status !== "active") {
    return deal;
  }

  if (new Date(deal.deadlineAt).getTime() > now.getTime()) {
    return deal;
  }

  return runInTransaction(db, () => {
    const before = getGroupDeal(db, deal.id);

    if (before.status !== "active") {
      return before;
    }

    const updatedAt = now.toISOString();
    db.prepare("UPDATE group_deals SET status = 'expired', updated_at = $1 WHERE id = $2").run(updatedAt, deal.id);

    const after = getGroupDeal(db, deal.id);
    insertAuditLog(db, {
      actor: { actorType: "system", actorId: "group-deal-expiry" },
      action: "group_deal.expired",
      entityType: "group_deal",
      entityId: deal.id,
      before,
      after,
    });
    return after;
  });
}

function hydrateGroupDealPage(db: AppDatabase, dealId: string): GroupDealPage {
  const deal = getGroupDeal(db, dealId);
  const context = productContextForVariant(db, deal.productVariantId);
  const participants = participantsForDeal(db, deal.id);
  const orders = participants.map((participant) => (participant.orderId ? getOrder(db, participant.orderId) : undefined)).filter((order): order is OrderRecord => Boolean(order));

  return {
    deal,
    joinedCount: participants.length,
    remainingToSuccess: Math.max(deal.threshold - participants.length, 0),
    participants,
    orders,
    product: {
      id: context.productId,
      title: context.productTitle,
      description: context.productDescription,
      category: context.productCategory,
      images: context.productImages,
      variantName: context.variantName,
      availableForSale: context.availableForSale,
    },
    store: {
      id: context.storeId,
      slug: context.storeSlug,
      name: context.storeName,
    },
    merchant: {
      id: context.merchantId,
      businessName: context.merchantBusinessName,
      whatsappNumber: context.merchantWhatsappNumber,
      verificationStatus: context.merchantVerificationStatus,
      kycLevel: context.merchantKycLevel,
    },
  };
}

function joinResult(db: AppDatabase, dealId: string, participant: GroupDealParticipantRecord): GroupDealJoinResult {
  const page = hydrateGroupDealPage(db, dealId);
  const updatedParticipant = getGroupDealParticipant(db, participant.id);

  return {
    page,
    participant: updatedParticipant,
    order: updatedParticipant.orderId ? getOrder(db, updatedParticipant.orderId) : undefined,
  };
}

function groupDealByCode(db: AppDatabase, code: string): GroupDealRecord | undefined {
  let dealCode: string;

  try {
    dealCode = normalizeDealCode(code);
  } catch {
    return undefined;
  }

  const row = db.prepare("SELECT * FROM group_deals WHERE code = $1").get(dealCode) as GroupDealRow | undefined;
  return row ? mapGroupDeal(row) : undefined;
}

function getGroupDealParticipant(db: AppDatabase, id: string): GroupDealParticipantRecord {
  const row = db.prepare("SELECT * FROM group_deal_participants WHERE id = $1").get(id) as GroupDealParticipantRow | undefined;

  if (!row) {
    throw new Error(`Group deal participant not found: ${id}`);
  }

  return mapParticipant(row);
}

function participantForBuyer(db: AppDatabase, groupDealId: string, buyerId: string): GroupDealParticipantRecord | undefined {
  const row = db
    .prepare("SELECT * FROM group_deal_participants WHERE group_deal_id = $1 AND buyer_id = $2")
    .get(groupDealId, buyerId) as GroupDealParticipantRow | undefined;
  return row ? mapParticipant(row) : undefined;
}

function participantsForDeal(db: AppDatabase, groupDealId: string): GroupDealParticipantRecord[] {
  const rows = db.prepare("SELECT * FROM group_deal_participants WHERE group_deal_id = $1 ORDER BY joined_at ASC, rowid ASC").all(groupDealId) as GroupDealParticipantRow[];
  return rows.map(mapParticipant);
}

function participantCount(db: AppDatabase, groupDealId: string): number {
  const row = db.prepare("SELECT COUNT(*) AS count FROM group_deal_participants WHERE group_deal_id = $1").get(groupDealId) as { count: number };
  return row.count;
}

function productContextForVariant(db: AppDatabase, variantId: string): ProductContext {
  const row = db
    .prepare(
      `SELECT
        merchants.id AS merchant_id,
        merchants.business_name AS merchant_business_name,
        merchants.whatsapp_number AS merchant_whatsapp_number,
        merchants.verification_status AS merchant_verification_status,
        merchants.kyc_level AS merchant_kyc_level,
        merchants.status AS merchant_status,
        stores.id AS store_id,
        stores.slug AS store_slug,
        stores.name AS store_name,
        stores.status AS store_status,
        products.id AS product_id,
        products.title AS product_title,
        products.description AS product_description,
        products.category AS product_category,
        products.images_json AS product_images_json,
        products.status AS product_status,
        products.currency AS product_currency,
        product_variants.id AS variant_id,
        product_variants.name AS variant_name,
        product_variants.price AS variant_price,
        product_variants.quantity_available AS variant_quantity_available,
        product_variants.reserved_quantity AS variant_reserved_quantity,
        product_variants.status AS variant_status
       FROM product_variants
       INNER JOIN products ON products.id = product_variants.product_id
       INNER JOIN stores ON stores.id = products.store_id
       INNER JOIN merchants ON merchants.id = stores.merchant_id
       WHERE product_variants.id = $1`,
    )
    .get(variantId) as ProductContextRow | undefined;

  if (!row) {
    throw new Error(`Product variant not found: ${variantId}`);
  }

  if (!isCurrency(row.product_currency)) {
    throw new Error(`Unsupported currency: ${row.product_currency}`);
  }

  return {
    merchantId: row.merchant_id,
    merchantBusinessName: row.merchant_business_name,
    merchantWhatsappNumber: row.merchant_whatsapp_number,
    merchantVerificationStatus: row.merchant_verification_status,
    merchantKycLevel: row.merchant_kyc_level,
    merchantStatus: row.merchant_status,
    storeId: row.store_id,
    storeSlug: row.store_slug,
    storeName: row.store_name,
    storeStatus: row.store_status,
    productId: row.product_id,
    productTitle: row.product_title,
    productDescription: row.product_description ?? undefined,
    productCategory: row.product_category,
    productImages: parseStringArray(row.product_images_json),
    productStatus: row.product_status,
    productCurrency: row.product_currency,
    variantId: row.variant_id,
    variantName: row.variant_name,
    variantPrice: row.variant_price,
    variantQuantityAvailable: row.variant_quantity_available,
    variantReservedQuantity: row.variant_reserved_quantity,
    variantStatus: row.variant_status,
    availableForSale: row.variant_quantity_available - row.variant_reserved_quantity,
  };
}

function mapGroupDeal(row: GroupDealRow): GroupDealRecord {
  if (!isGroupDealStatus(row.status)) {
    throw new Error(`Invalid group deal status: ${row.status}`);
  }

  if (!isCurrency(row.currency)) {
    throw new Error(`Unsupported currency: ${row.currency}`);
  }

  return {
    id: row.id,
    merchantId: row.merchant_id,
    storeId: row.store_id,
    productId: row.product_id,
    productVariantId: row.product_variant_id,
    code: row.code,
    title: row.title,
    threshold: row.threshold,
    regularPrice: row.regular_price,
    discountedPrice: row.discounted_price,
    currency: row.currency,
    status: row.status,
    deadlineAt: row.deadline_at,
    completedAt: row.completed_at ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapParticipant(row: GroupDealParticipantRow): GroupDealParticipantRecord {
  if (!isGroupDealParticipantStatus(row.status)) {
    throw new Error(`Invalid group deal participant status: ${row.status}`);
  }

  return {
    id: row.id,
    groupDealId: row.group_deal_id,
    buyerId: row.buyer_id,
    deliveryAddressId: row.delivery_address_id,
    orderId: row.order_id ?? undefined,
    status: row.status,
    joinedAt: row.joined_at,
    updatedAt: row.updated_at,
  };
}

function assertSellableTarget(target: ProductContext): void {
  if (target.merchantStatus !== "active") {
    throw new Error("Group deals require an active merchant.");
  }

  if (target.storeStatus !== "active") {
    throw new Error("Group deals require an active store.");
  }

  if (target.productStatus !== "published") {
    throw new Error("Group deals require a published product.");
  }

  if (target.variantStatus !== "active") {
    throw new Error("Group deals require an active product variant.");
  }

  if (target.availableForSale <= 0) {
    throw new Error("Group deals require available stock.");
  }
}

function assertThreshold(threshold: number): void {
  if (!Number.isSafeInteger(threshold) || threshold < 2) {
    throw new Error("Group deal threshold must be at least two buyers.");
  }
}

function assertDiscountedPrice(discountedPrice: number, regularPrice: number): void {
  if (!Number.isSafeInteger(discountedPrice) || discountedPrice <= 0) {
    throw new Error("Group deal price must be a positive minor-unit amount.");
  }

  if (discountedPrice >= regularPrice) {
    throw new Error("Group deal price must be lower than the regular price.");
  }
}

function uniqueGroupDealCode(db: AppDatabase, requested?: string): string {
  if (requested) {
    const code = normalizeDealCode(requested);

    if (groupDealCodeExists(db, code)) {
      throw new Error("Group deal code is already in use.");
    }

    return code;
  }

  for (let attempt = 0; attempt < 8; attempt += 1) {
    const code = normalizeDealCode(`DEAL-${randomUUID().replaceAll("-", "").slice(0, 8)}`);

    if (!groupDealCodeExists(db, code)) {
      return code;
    }
  }

  throw new Error("Could not generate a unique group deal code.");
}

function groupDealCodeExists(db: AppDatabase, code: string): boolean {
  const row = db.prepare("SELECT id FROM group_deals WHERE code = $1").get(code);
  return Boolean(row);
}

function normalizeDealCode(value: string): string {
  const code = value
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);

  if (code.length < 4) {
    throw new Error("Group deal code must contain at least four letters or numbers.");
  }

  return code;
}

function validDate(value: Date | string, label: string): Date {
  const date = value instanceof Date ? value : new Date(value);

  if (Number.isNaN(date.getTime())) {
    throw new Error(`${label} is invalid.`);
  }

  return date;
}

function parseStringArray(value: string): string[] {
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}
