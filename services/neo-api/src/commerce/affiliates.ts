import { randomUUID } from "node:crypto";

import { type AuditActor, insertAuditLogAsync } from "../shared/audit";
import { getCreatorProfile } from "./creators";
import type { AppDatabase } from "../shared/db";
import {
  type AffiliateLinkStatus,
  type AttributionEventType,
  type CampaignCommissionType,
  type CampaignStatus,
  isAffiliateLinkStatus,
  isAttributionEventType,
  isCampaignCommissionType,
  isCampaignStatus,
} from "../shared/domain";
import { getMerchant } from "./commerce";
import { getOrder } from "./orders";

type CampaignRow = {
  id: string;
  merchant_id: string;
  title: string;
  commission_type: CampaignCommissionType;
  commission_value: number;
  status: CampaignStatus;
  starts_at: string | null;
  ends_at: string | null;
  created_at: string;
  updated_at: string;
};

type AffiliateLinkRow = {
  id: string;
  campaign_id: string;
  creator_id: string;
  code: string;
  url: string;
  status: AffiliateLinkStatus;
  created_at: string;
  updated_at: string;
};

type AttributionEventRow = {
  id: string;
  affiliate_link_id: string;
  buyer_id: string | null;
  order_id: string | null;
  event_type: AttributionEventType;
  metadata_json: string;
  created_at: string;
};

export type CampaignRecord = {
  id: string;
  merchantId: string;
  title: string;
  commissionType: CampaignCommissionType;
  commissionValue: number;
  status: CampaignStatus;
  startsAt?: string;
  endsAt?: string;
  productIds: string[];
  createdAt: string;
  updatedAt: string;
};

export type AffiliateLinkRecord = {
  id: string;
  campaignId: string;
  creatorId: string;
  code: string;
  url: string;
  status: AffiliateLinkStatus;
  createdAt: string;
  updatedAt: string;
};

export type AttributionEventRecord = {
  id: string;
  affiliateLinkId: string;
  buyerId?: string;
  orderId?: string;
  eventType: AttributionEventType;
  metadata: Record<string, unknown>;
  createdAt: string;
};

export type AffiliateLinkTarget = {
  campaign: CampaignRecord;
  link: AffiliateLinkRecord;
  productId: string;
  storeSlug: string;
};

export async function createAffiliateCampaign(
  db: AppDatabase,
  input: {
    actor: AuditActor;
    merchantId: string;
    title: string;
    productIds: string[];
    commissionType: CampaignCommissionType;
    commissionValue: number;
    status?: CampaignStatus;
    startsAt?: string;
    endsAt?: string;
  },
): Promise<CampaignRecord> {
  const merchant = await getMerchant(db, input.merchantId);
  assertMerchantActor(input.actor, merchant.ownerUserId);
  assertCommission(input.commissionType, input.commissionValue);

  const status = input.status ?? "active";

  if (!isCampaignStatus(status)) {
    throw new Error(`Invalid campaign status: ${status}`);
  }

  assertCampaignWindow(input.startsAt, input.endsAt);

  const productIds = [...new Set(input.productIds.map((id) => required(id, "Product id")))];

  if (productIds.length === 0) {
    throw new Error("Campaign needs at least one product.");
  }

  for (const productId of productIds) {
    await assertProductCanJoinCampaign(db, merchant.id, productId);
  }

  const now = new Date().toISOString();
  const id = randomUUID();

  return await db.transaction(async (transaction) => {
    await transaction.execute(
      `INSERT INTO campaigns (
        id, merchant_id, title, commission_type, commission_value, status,
        starts_at, ends_at, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        id,
        merchant.id,
        required(input.title, "Campaign title"),
        input.commissionType,
        input.commissionValue,
        status,
        input.startsAt ?? null,
        input.endsAt ?? null,
        now,
        now,
      ],
    );

    for (const productId of productIds) {
      await transaction.execute(
        "INSERT INTO campaign_products (campaign_id, product_id, created_at) VALUES ($1, $2, $3)",
        [id, productId, now],
      );
    }

    const campaign = await getAffiliateCampaign(transaction, id);
    await insertAuditLogAsync(transaction, {
      actor: input.actor,
      action: "affiliate_campaign.created",
      entityType: "campaign",
      entityId: campaign.id,
      before: null,
      after: campaign,
    });
    return campaign;
  });
}

export async function getAffiliateCampaign(db: AppDatabase, id: string): Promise<CampaignRecord> {
  const row = await db.queryOne<CampaignRow>("SELECT * FROM campaigns WHERE id = $1", [required(id, "Campaign id")]);

  if (!row) {
    throw new Error(`Campaign not found: ${id}`);
  }

  return mapCampaign(row, await campaignProductIds(db, row.id));
}

export async function createAffiliateLink(
  db: AppDatabase,
  input: {
    actor: AuditActor;
    campaignId: string;
    creatorId: string;
    code?: string;
  },
): Promise<AffiliateLinkRecord> {
  const [campaign, creator] = await Promise.all([
    getAffiliateCampaign(db, input.campaignId),
    getCreatorProfile(db, input.creatorId),
  ]);

  if (!campaignIsActive(campaign)) {
    throw new Error("Affiliate links can only be created for active campaigns.");
  }

  if (creator.verificationStatus === "rejected" || creator.verificationStatus === "suspended") {
    throw new Error("Creator is not eligible for affiliate links.");
  }

  const now = new Date().toISOString();
  const code = normalizeAffiliateCode(input.code ?? `${creator.handle}-${randomUUID().slice(0, 6)}`);
  const id = randomUUID();

  return await db.transaction(async (transaction) => {
    await transaction.execute(
      `INSERT INTO affiliate_links (
        id, campaign_id, creator_id, code, url, status, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, 'active', $6, $7)`,
      [id, campaign.id, creator.id, code, `/r/${encodeURIComponent(code)}`, now, now],
    );

    const link = await getAffiliateLink(transaction, id);
    await insertAuditLogAsync(transaction, {
      actor: input.actor,
      action: "affiliate_link.created",
      entityType: "affiliate_link",
      entityId: link.id,
      before: null,
      after: link,
    });
    return link;
  });
}

export async function getAffiliateLink(db: AppDatabase, id: string): Promise<AffiliateLinkRecord> {
  const row = await db.queryOne<AffiliateLinkRow>("SELECT * FROM affiliate_links WHERE id = $1", [required(id, "Affiliate link id")]);

  if (!row) {
    throw new Error(`Affiliate link not found: ${id}`);
  }

  return mapAffiliateLink(row);
}

export async function affiliateLinkByCode(db: AppDatabase, code: string): Promise<AffiliateLinkRecord | undefined> {
  const normalized = tryNormalizeAffiliateCode(code);

  if (!normalized) {
    return undefined;
  }

  const row = await db.queryOne<AffiliateLinkRow>("SELECT * FROM affiliate_links WHERE code = $1", [normalized]);
  return row ? mapAffiliateLink(row) : undefined;
}

export async function affiliateLinkTargetByCode(db: AppDatabase, code: string): Promise<AffiliateLinkTarget | undefined> {
  const link = await affiliateLinkByCode(db, code);

  if (!link || link.status !== "active") {
    return undefined;
  }

  const campaign = await getAffiliateCampaign(db, link.campaignId);

  if (!campaignIsActive(campaign)) {
    return undefined;
  }

  const row = await db.queryOne<{ store_slug: string; product_id: string }>(
      `SELECT stores.slug AS store_slug, products.id AS product_id
       FROM campaign_products
       INNER JOIN products ON products.id = campaign_products.product_id
       INNER JOIN stores ON stores.id = products.store_id
       INNER JOIN product_variants ON product_variants.product_id = products.id
       WHERE campaign_products.campaign_id = $1
         AND products.status = 'published'
         AND stores.status = 'active'
         AND product_variants.status = 'active'
         AND product_variants.quantity_available > product_variants.reserved_quantity
       ORDER BY campaign_products.created_at ASC
       LIMIT 1`,
      [campaign.id],
    );

  return row ? { campaign, link, storeSlug: row.store_slug, productId: row.product_id } : undefined;
}

export async function recordAffiliateClick(db: AppDatabase, code: string, metadata: Record<string, unknown> = {}): Promise<AttributionEventRecord | undefined> {
  const target = await affiliateLinkTargetByCode(db, code);

  if (!target) {
    return undefined;
  }

  return await recordAttributionEvent(db, {
    affiliateLinkId: target.link.id,
    eventType: "click",
    metadata: { ...metadata, code: target.link.code, campaignId: target.campaign.id },
  });
}

export async function attributeOrderToAffiliateLink(
  db: AppDatabase,
  input: {
    actor: AuditActor;
    affiliateLinkId: string;
    orderId: string;
    buyerId?: string;
  },
): Promise<{ orderId: string; event: AttributionEventRecord }> {
  return await db.transaction(async (transaction) => {
    const link = await getAffiliateLink(transaction, input.affiliateLinkId);
    const campaign = await getAffiliateCampaign(transaction, link.campaignId);

    if (link.status !== "active" || !campaignIsActive(campaign)) {
      throw new Error("Affiliate link is not active.");
    }

    const before = await getOrder(transaction, input.orderId);

    if (input.buyerId && before.buyerId !== input.buyerId) {
      throw new Error("Affiliate attribution buyer does not match this order.");
    }

    if (before.attributionId && before.attributionId !== link.id) {
      throw new Error("Order is already attributed to a different affiliate link.");
    }

    await assertOrderMatchesCampaign(transaction, campaign.id, before.id);

    if (!before.attributionId) {
      await transaction.execute(
        "UPDATE orders SET attribution_id = $1, updated_at = $2 WHERE id = $3",
        [link.id, new Date().toISOString(), before.id],
      );
      await insertAuditLogAsync(transaction, {
        actor: input.actor,
        action: "creator_order_attributed",
        entityType: "order",
        entityId: before.id,
        before,
        after: await getOrder(transaction, before.id),
      });
    }

    const event = await recordAttributionEvent(transaction, {
      affiliateLinkId: link.id,
      buyerId: input.buyerId ?? before.buyerId,
      orderId: before.id,
      eventType: "order_created",
      metadata: { campaignId: campaign.id, code: link.code },
    });

    return { orderId: before.id, event };
  });
}

export async function recordAttributionEvent(
  db: AppDatabase,
  input: {
    affiliateLinkId: string;
    eventType: AttributionEventType;
    buyerId?: string;
    orderId?: string;
    metadata?: Record<string, unknown>;
  },
): Promise<AttributionEventRecord> {
  if (!isAttributionEventType(input.eventType)) {
    throw new Error(`Invalid attribution event type: ${input.eventType}`);
  }

  await getAffiliateLink(db, input.affiliateLinkId);

  const id = randomUUID();
  const createdAt = new Date().toISOString();

  await db.execute(
    `INSERT INTO attribution_events (
      id, affiliate_link_id, buyer_id, order_id, event_type, metadata_json, created_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [id, input.affiliateLinkId, input.buyerId ?? null, input.orderId ?? null, input.eventType, JSON.stringify(input.metadata ?? {}), createdAt],
  );

  return await getAttributionEvent(db, id);
}

export async function attributionEventsForOrder(db: AppDatabase, orderId: string): Promise<AttributionEventRecord[]> {
  const rows = await db.query<AttributionEventRow>(
    "SELECT * FROM attribution_events WHERE order_id = $1 ORDER BY created_at ASC, id ASC",
    [required(orderId, "Order id")],
  );
  return rows.map(mapAttributionEvent);
}

async function getAttributionEvent(db: AppDatabase, id: string): Promise<AttributionEventRecord> {
  const row = await db.queryOne<AttributionEventRow>("SELECT * FROM attribution_events WHERE id = $1", [id]);

  if (!row) {
    throw new Error(`Attribution event not found: ${id}`);
  }

  return mapAttributionEvent(row);
}

async function campaignProductIds(db: AppDatabase, campaignId: string): Promise<string[]> {
  const rows = await db.query<{ product_id: string }>(
    "SELECT product_id FROM campaign_products WHERE campaign_id = $1 ORDER BY created_at ASC",
    [campaignId],
  );
  return rows.map((row) => row.product_id);
}

function assertMerchantActor(actor: AuditActor, ownerUserId: string): void {
  if (actor.actorType === "admin" || (actor.actorType === "user" && actor.actorId === ownerUserId)) {
    return;
  }

  throw new Error("Only the merchant owner or an admin can manage affiliate campaigns.");
}

function assertCommission(type: string, value: number): asserts type is CampaignCommissionType {
  if (!isCampaignCommissionType(type)) {
    throw new Error(`Invalid campaign commission type: ${type}`);
  }

  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error("Campaign commission value must be a positive integer.");
  }

  if (type === "percentage" && value > 10_000) {
    throw new Error("Percentage campaign commission must be 10000 basis points or less.");
  }
}

function assertCampaignWindow(startsAt: string | undefined, endsAt: string | undefined): void {
  if (startsAt && Number.isNaN(Date.parse(startsAt))) {
    throw new Error("Campaign start time must be a valid ISO timestamp.");
  }

  if (endsAt && Number.isNaN(Date.parse(endsAt))) {
    throw new Error("Campaign end time must be a valid ISO timestamp.");
  }

  if (startsAt && endsAt && endsAt <= startsAt) {
    throw new Error("Campaign end time must be after the start time.");
  }
}

async function assertProductCanJoinCampaign(db: AppDatabase, merchantId: string, productId: string): Promise<void> {
  const row = await db.queryOne<{ status: string; sellable_variants: number }>(
      `SELECT products.status AS status, COUNT(product_variants.id) AS sellable_variants
       FROM products
       INNER JOIN stores ON stores.id = products.store_id
       LEFT JOIN product_variants ON product_variants.product_id = products.id
         AND product_variants.status = 'active'
         AND product_variants.quantity_available > product_variants.reserved_quantity
       WHERE products.id = $1 AND stores.merchant_id = $2
       GROUP BY products.id`,
      [productId, merchantId],
    );

  if (!row) {
    throw new Error("Campaign products must belong to the merchant.");
  }

  if (row.status !== "published" || row.sellable_variants <= 0) {
    throw new Error("Campaign products must be published and in stock.");
  }
}

async function assertOrderMatchesCampaign(db: AppDatabase, campaignId: string, orderId: string): Promise<void> {
  const row = await db.queryOne<{ count: number }>(
      `SELECT COUNT(*) AS count
       FROM order_items
       INNER JOIN campaign_products ON campaign_products.product_id = order_items.product_id
       WHERE order_items.order_id = $1 AND campaign_products.campaign_id = $2`,
      [orderId, campaignId],
    );

  if (!row || row.count === 0) {
    throw new Error("Order does not contain a product from this affiliate campaign.");
  }
}

function campaignIsActive(campaign: CampaignRecord, date: Date = new Date()): boolean {
  const now = date.toISOString();
  return campaign.status === "active" && (!campaign.startsAt || campaign.startsAt <= now) && (!campaign.endsAt || campaign.endsAt > now);
}

function normalizeAffiliateCode(value: string): string {
  const code = required(value, "Affiliate code").toLowerCase().replace(/[\s_]+/g, "-");

  if (!/^[a-z0-9][a-z0-9-]{2,39}$/.test(code)) {
    throw new Error("Affiliate code must be 3-40 characters using letters, numbers, or hyphens.");
  }

  return code;
}

function tryNormalizeAffiliateCode(value: string): string | undefined {
  try {
    return normalizeAffiliateCode(value);
  } catch {
    return undefined;
  }
}

function mapCampaign(row: CampaignRow, productIds: string[]): CampaignRecord {
  if (!isCampaignCommissionType(row.commission_type)) {
    throw new Error(`Invalid campaign commission type: ${row.commission_type}`);
  }

  if (!isCampaignStatus(row.status)) {
    throw new Error(`Invalid campaign status: ${row.status}`);
  }

  return {
    id: row.id,
    merchantId: row.merchant_id,
    title: row.title,
    commissionType: row.commission_type,
    commissionValue: row.commission_value,
    status: row.status,
    startsAt: row.starts_at ?? undefined,
    endsAt: row.ends_at ?? undefined,
    productIds,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapAffiliateLink(row: AffiliateLinkRow): AffiliateLinkRecord {
  if (!isAffiliateLinkStatus(row.status)) {
    throw new Error(`Invalid affiliate link status: ${row.status}`);
  }

  return {
    id: row.id,
    campaignId: row.campaign_id,
    creatorId: row.creator_id,
    code: row.code,
    url: row.url,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapAttributionEvent(row: AttributionEventRow): AttributionEventRecord {
  if (!isAttributionEventType(row.event_type)) {
    throw new Error(`Invalid attribution event type: ${row.event_type}`);
  }

  return {
    id: row.id,
    affiliateLinkId: row.affiliate_link_id,
    buyerId: row.buyer_id ?? undefined,
    orderId: row.order_id ?? undefined,
    eventType: row.event_type,
    metadata: JSON.parse(row.metadata_json) as Record<string, unknown>,
    createdAt: row.created_at,
  };
}

function required(value: string | undefined, label: string): string {
  const trimmed = value?.trim();

  if (!trimmed) {
    throw new Error(`${label} is required.`);
  }

  return trimmed;
}
