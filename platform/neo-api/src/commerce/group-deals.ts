import { randomUUID } from "node:crypto";

import { type AuditActor, insertAuditLogAsync } from "../shared/audit";
import { createAddress } from "./commerce";
import type { AppDatabase } from "../shared/db";
import {
  type Currency,
  type GroupDealParticipantStatus,
  type GroupDealStatus,
  isCurrency,
  isGroupDealParticipantStatus,
  isGroupDealStatus,
} from "../shared/domain";
import { createOrderFromVariant, getOrder, type OrderRecord } from "./orders";
import type { StagedDeliveryAddress } from "../shared/pending-actions";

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

export type GroupDealJoinExpectedState = {
  dealId: string;
  merchantId: string;
  storeId: string;
  productId: string;
  productVariantId: string;
  regularPrice: number;
  discountedPrice: number;
  currency: Currency;
  deadlineAt: string;
  threshold: number;
  joinedCount: number;
  availableForSale: number;
  dealUpdatedAt: string;
};

export async function createGroupDeal(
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
): Promise<GroupDealRecord> {
  const now = validDate(input.now ?? new Date(), "Current time");
  const deadlineAt = validDate(input.deadlineAt, "Group deal deadline");
  const target = await productContextForVariant(db, input.productVariantId);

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

  return await db.transaction(async (transaction) => {
    const id = randomUUID();
    const code = await uniqueGroupDealCode(transaction, input.code);
    const createdAt = now.toISOString();

    await transaction.execute(
      `INSERT INTO group_deals (
        id, merchant_id, store_id, product_id, product_variant_id, code, title, threshold,
        regular_price, discounted_price, currency, status, deadline_at, completed_at, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'active', $12, NULL, $13, $14)`,
      [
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
      ],
    );

    const deal = await getGroupDeal(transaction, id);
    await insertAuditLogAsync(transaction, {
      actor: input.actor,
      action: "group_deal.created",
      entityType: "group_deal",
      entityId: deal.id,
      before: null,
      after: deal,
    });
    return deal;
  });
}

export async function getGroupDeal(db: AppDatabase, id: string): Promise<GroupDealRecord> {
  const row = await db.queryOne<GroupDealRow>("SELECT * FROM group_deals WHERE id = $1", [id]);

  if (!row) {
    throw new Error(`Group deal not found: ${id}`);
  }

  return mapGroupDeal(row);
}

export async function groupDealPageByCode(db: AppDatabase, code: string, options: { now?: Date } = {}): Promise<GroupDealPage | undefined> {
  const deal = await groupDealByCode(db, code);

  if (!deal) {
    return undefined;
  }

  const synced = await syncGroupDealDeadline(db, deal, validDate(options.now ?? new Date(), "Current time"));
  return await hydrateGroupDealPage(db, synced.id);
}

export async function searchActiveGroupDeals(db: AppDatabase, query: string, options: { limit?: number; now?: Date } = {}): Promise<GroupDealPage[]> {
  const now = validDate(options.now ?? new Date(), "Current time");
  const limit = Math.max(1, Math.min(10, options.limit ?? 3));
  const terms = query
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, " ")
    .split(/\s+/)
    .filter((term) => term.length > 2 && !["buy", "deal", "group", "verified", "seller", "families", "together", "delivery", "from", "any", "there"].includes(term));
  const rows = await db.query<{ code: string }>(
    "SELECT code FROM group_deals WHERE status = 'active' AND deadline_at > $1 ORDER BY deadline_at ASC",
    [now.toISOString()],
  );

  return (await Promise.all(rows
    .map(async (row) => await groupDealPageByCode(db, row.code, { now }))))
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

export async function joinGroupDeal(
  db: AppDatabase,
  input: {
    actor: AuditActor;
    code: string;
    buyerId: string;
    deliveryAddressId?: string;
    stagedAddress?: StagedDeliveryAddress;
    expected?: GroupDealJoinExpectedState;
    now?: Date;
  },
): Promise<GroupDealJoinResult> {
  const now = validDate(input.now ?? new Date(), "Current time");

  return await db.withAdvisoryLock(`group-deal:${normalizeDealCode(input.code)}`, async () => await db.transaction(async (transaction) => {
    const found = await groupDealByCode(transaction, input.code);

    if (!found) {
      throw new Error("Group deal was not found.");
    }

    const deal = await syncGroupDealDeadline(transaction, found, now);
    if (input.actor.actorType === "user" && input.actor.actorId !== input.buyerId) {
      throw new Error("Group deal participation must be confirmed by the buyer.");
    }
    const existing = await participantForBuyer(transaction, deal.id, input.buyerId);

    if (existing) {
      return await joinResult(transaction, deal.id, existing);
    }

    if (deal.status !== "active") {
      throw new Error("This group deal is no longer accepting buyers.");
    }

    const target = await productContextForVariant(transaction, deal.productVariantId);
    assertSellableTarget(target);
    const joinedBefore = await participantCount(transaction, deal.id);
    assertJoinState(deal, target, joinedBefore, input.expected);
    if (target.availableForSale < joinedBefore + 1) {
      throw new Error("This group deal no longer has enough available stock for another buyer.");
    }

    const deliveryAddressId = input.deliveryAddressId
      ? await requireBuyerAddress(transaction, input.deliveryAddressId, input.buyerId)
      : input.stagedAddress
        ? (await createAddress(transaction, { userId: input.buyerId, label: "WhatsApp group deal", ...input.stagedAddress })).id
        : undefined;
    if (!deliveryAddressId) throw new Error("A buyer-owned delivery address is required to join this group deal.");

    const participantId = randomUUID();
    const joinedAt = now.toISOString();

    await transaction.execute(
      `INSERT INTO group_deal_participants (
        id, group_deal_id, buyer_id, delivery_address_id, order_id, status, joined_at, updated_at
      ) VALUES ($1, $2, $3, $4, NULL, 'joined', $5, $6)`,
      [participantId, deal.id, input.buyerId, deliveryAddressId, joinedAt, joinedAt],
    );

    const participant = await getGroupDealParticipant(transaction, participantId);
    const joinedCount = await participantCount(transaction, deal.id);
    await insertAuditLogAsync(transaction, {
      actor: input.actor,
      action: "group_deal.joined",
      entityType: "group_deal",
      entityId: deal.id,
      before: null,
      after: {
        participant,
        joinedCount,
      },
    });

    if (joinedCount >= deal.threshold) {
      await completeGroupDeal(transaction, deal, now);
    }

    const updatedParticipant = await getGroupDealParticipant(transaction, participant.id);
    return await joinResult(transaction, deal.id, updatedParticipant);
  }));
}

function assertJoinState(deal: GroupDealRecord, target: ProductContext, joinedCount: number, expected?: GroupDealJoinExpectedState): void {
  if (deal.merchantId !== target.merchantId
    || deal.storeId !== target.storeId
    || deal.productId !== target.productId
    || deal.productVariantId !== target.variantId
    || deal.currency !== target.productCurrency
    || deal.regularPrice !== target.variantPrice) {
    throw new Error("This group deal's product, seller, price, or availability changed.");
  }
  if (!expected) return;
  const current = {
    dealId: deal.id,
    merchantId: deal.merchantId,
    storeId: deal.storeId,
    productId: deal.productId,
    productVariantId: deal.productVariantId,
    regularPrice: deal.regularPrice,
    discountedPrice: deal.discountedPrice,
    currency: deal.currency,
    deadlineAt: deal.deadlineAt,
    threshold: deal.threshold,
    joinedCount,
    availableForSale: target.availableForSale,
    dealUpdatedAt: deal.updatedAt,
  };
  if (JSON.stringify(current) !== JSON.stringify(expected)) {
    throw new Error("This group deal changed after the confirmation summary was created.");
  }
}

async function requireBuyerAddress(db: AppDatabase, addressId: string, buyerId: string): Promise<string> {
  const address = await db.queryOne<{ id: string }>("SELECT id FROM addresses WHERE id = $1 AND user_id = $2", [addressId, buyerId]);
  if (!address) throw new Error("The delivery address does not belong to this buyer.");
  return address.id;
}

async function completeGroupDeal(db: AppDatabase, deal: GroupDealRecord, now: Date): Promise<GroupDealRecord> {
  const before = await getGroupDeal(db, deal.id);

  if (before.status !== "active") {
    return before;
  }

  const participants = await participantsForDeal(db, deal.id);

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

    const order = await createOrderFromVariant(db, {
      buyerId: participant.buyerId,
      merchantId: deal.merchantId,
      storeId: deal.storeId,
      productVariantId: deal.productVariantId,
      quantity: 1,
      deliveryAddressId: participant.deliveryAddressId,
      discount,
      actor,
    });

    await db.execute(
      "UPDATE group_deal_participants SET status = 'converted', order_id = $1, updated_at = $2 WHERE id = $3",
      [order.id, updatedAt, participant.id],
    );
  }

  await db.execute(
    "UPDATE group_deals SET status = 'successful', completed_at = $1, updated_at = $2 WHERE id = $3",
    [updatedAt, updatedAt, deal.id],
  );

  const after = await getGroupDeal(db, deal.id);
  await insertAuditLogAsync(db, {
    actor,
    action: "group_deal.completed",
    entityType: "group_deal",
    entityId: deal.id,
    before,
    after: {
      ...after,
      convertedOrders: (await participantsForDeal(db, deal.id)).filter((participant) => participant.orderId).length,
    },
  });
  return after;
}

async function syncGroupDealDeadline(db: AppDatabase, deal: GroupDealRecord, now: Date): Promise<GroupDealRecord> {
  if (deal.status !== "active") {
    return deal;
  }

  if (new Date(deal.deadlineAt).getTime() > now.getTime()) {
    return deal;
  }

  return await db.transaction(async (transaction) => {
    const before = await getGroupDeal(transaction, deal.id);

    if (before.status !== "active") {
      return before;
    }

    const updatedAt = now.toISOString();
    await transaction.execute("UPDATE group_deals SET status = 'expired', updated_at = $1 WHERE id = $2", [updatedAt, deal.id]);

    const after = await getGroupDeal(transaction, deal.id);
    await insertAuditLogAsync(transaction, {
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

async function hydrateGroupDealPage(db: AppDatabase, dealId: string): Promise<GroupDealPage> {
  const deal = await getGroupDeal(db, dealId);
  const [context, participants] = await Promise.all([
    productContextForVariant(db, deal.productVariantId),
    participantsForDeal(db, deal.id),
  ]);
  const orders = (await Promise.all(participants.map(async (participant) => (participant.orderId ? await getOrder(db, participant.orderId) : undefined))))
    .filter((order): order is OrderRecord => Boolean(order));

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

async function joinResult(db: AppDatabase, dealId: string, participant: GroupDealParticipantRecord): Promise<GroupDealJoinResult> {
  const page = await hydrateGroupDealPage(db, dealId);
  const updatedParticipant = await getGroupDealParticipant(db, participant.id);

  return {
    page,
    participant: updatedParticipant,
    order: updatedParticipant.orderId ? await getOrder(db, updatedParticipant.orderId) : undefined,
  };
}

async function groupDealByCode(db: AppDatabase, code: string): Promise<GroupDealRecord | undefined> {
  let dealCode: string;

  try {
    dealCode = normalizeDealCode(code);
  } catch {
    return undefined;
  }

  const row = await db.queryOne<GroupDealRow>("SELECT * FROM group_deals WHERE code = $1", [dealCode]);
  return row ? mapGroupDeal(row) : undefined;
}

async function getGroupDealParticipant(db: AppDatabase, id: string): Promise<GroupDealParticipantRecord> {
  const row = await db.queryOne<GroupDealParticipantRow>("SELECT * FROM group_deal_participants WHERE id = $1", [id]);

  if (!row) {
    throw new Error(`Group deal participant not found: ${id}`);
  }

  return mapParticipant(row);
}

async function participantForBuyer(db: AppDatabase, groupDealId: string, buyerId: string): Promise<GroupDealParticipantRecord | undefined> {
  const row = await db.queryOne<GroupDealParticipantRow>(
    "SELECT * FROM group_deal_participants WHERE group_deal_id = $1 AND buyer_id = $2",
    [groupDealId, buyerId],
  );
  return row ? mapParticipant(row) : undefined;
}

async function participantsForDeal(db: AppDatabase, groupDealId: string): Promise<GroupDealParticipantRecord[]> {
  const rows = await db.query<GroupDealParticipantRow>(
    "SELECT * FROM group_deal_participants WHERE group_deal_id = $1 ORDER BY joined_at ASC, id ASC",
    [groupDealId],
  );
  return rows.map(mapParticipant);
}

async function participantCount(db: AppDatabase, groupDealId: string): Promise<number> {
  const row = await db.queryOne<{ count: number }>(
    "SELECT COUNT(*) AS count FROM group_deal_participants WHERE group_deal_id = $1",
    [groupDealId],
  );
  return row?.count ?? 0;
}

async function productContextForVariant(db: AppDatabase, variantId: string): Promise<ProductContext> {
  const row = await db.queryOne<ProductContextRow>(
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
      [variantId],
    );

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

async function uniqueGroupDealCode(db: AppDatabase, requested?: string): Promise<string> {
  if (requested) {
    const code = normalizeDealCode(requested);

    if (await groupDealCodeExists(db, code)) {
      throw new Error("Group deal code is already in use.");
    }

    return code;
  }

  for (let attempt = 0; attempt < 8; attempt += 1) {
    const code = normalizeDealCode(`DEAL-${randomUUID().replaceAll("-", "").slice(0, 8)}`);

    if (!await groupDealCodeExists(db, code)) {
      return code;
    }
  }

  throw new Error("Could not generate a unique group deal code.");
}

async function groupDealCodeExists(db: AppDatabase, code: string): Promise<boolean> {
  const row = await db.queryOne<{ id: string }>("SELECT id FROM group_deals WHERE code = $1", [code]);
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
