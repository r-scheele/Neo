import { randomUUID } from "node:crypto";

import type { AppDatabase } from "../../shared/db";
import { isCurrency } from "../../shared/domain";
import { createHomesAccessProduct, type HomesAccessBenefit } from "../homes-access";

// A priced, sellable urgency pass. The versioned product owns duration and
// benefits; this record owns the money and the wording the app shows.
export type HomesAccessOffer = {
  id: string;
  tenantId: string;
  productId: string;
  productCode: string;
  productVersion: number;
  durationHours: number;
  benefits: HomesAccessBenefit[];
  title: string;
  summary: string;
  amountMinorUnits: number;
  currency: string;
  sortOrder: number;
  status: "active" | "retired";
  createdAt: string;
  updatedAt: string;
};

type OfferRow = {
  id: string;
  tenant_id: string;
  product_id: string;
  amount_minor_units: string | number;
  currency: string;
  title: string;
  summary: string;
  sort_order: number;
  status: "active" | "retired";
  created_at: string;
  updated_at: string;
  product_code: string;
  product_version: number;
  duration_hours: number;
  benefits_json: string;
  product_status: string;
};

const OFFER_COLUMNS = `p.id, p.tenant_id, p.product_id, p.amount_minor_units, p.currency, p.title, p.summary, p.sort_order, p.status, p.created_at, p.updated_at,
  pr.code AS product_code, pr.version AS product_version, pr.duration_hours, pr.benefits_json, pr.status AS product_status`;

/**
 * Creates or updates one priced offer. Duration and benefits stay owned by the
 * versioned access product, so a money change needs a new product version: a
 * published price is never silently rewritten under a buyer.
 */
export async function upsertHomesAccessOffer(db: AppDatabase, input: {
  tenantId: string;
  code: string;
  version: number;
  durationHours: number;
  benefits: HomesAccessBenefit[];
  amountMinorUnits: number;
  currency: string;
  title: string;
  summary: string;
  sortOrder?: number;
  status?: "active" | "retired";
  now?: string;
}): Promise<HomesAccessOffer> {
  if (!Number.isSafeInteger(input.amountMinorUnits) || input.amountMinorUnits <= 0) throw new Error("Homes access offer needs a positive amount in minor units.");
  if (!isCurrency(input.currency)) throw new Error("Homes access offer currency is not supported.");
  if (!input.title.trim() || !input.summary.trim()) throw new Error("Homes access offer needs a title and a summary.");
  const now = input.now ?? new Date().toISOString();
  const product = await createHomesAccessProduct(db, {
    tenantId: input.tenantId,
    code: input.code,
    version: input.version,
    durationHours: input.durationHours,
    benefits: input.benefits,
    status: input.status === "retired" ? "retired" : "active",
    now,
  });
  const existing = await db.queryOne<OfferRow>(
    `SELECT ${OFFER_COLUMNS} FROM homes_access_offer_prices p
     JOIN homes_access_products pr ON pr.id = p.product_id AND pr.tenant_id = p.tenant_id
     WHERE p.tenant_id = $1 AND p.product_id = $2`,
    [input.tenantId, product.id],
  );
  if (existing) {
    if (Number(existing.amount_minor_units) !== input.amountMinorUnits || existing.currency !== input.currency) {
      throw new Error("Homes access offer price changes need a new product version.");
    }
    await db.execute(
      "UPDATE homes_access_offer_prices SET title = $1, summary = $2, sort_order = $3, status = $4, updated_at = $5 WHERE id = $6",
      [input.title.trim(), input.summary.trim(), input.sortOrder ?? existing.sort_order, input.status ?? existing.status, now, existing.id],
    );
    return mapOffer((await db.queryOne<OfferRow>(
      `SELECT ${OFFER_COLUMNS} FROM homes_access_offer_prices p
       JOIN homes_access_products pr ON pr.id = p.product_id AND pr.tenant_id = p.tenant_id
       WHERE p.id = $1`,
      [existing.id],
    ))!);
  }
  const id = randomUUID();
  await db.execute(
    `INSERT INTO homes_access_offer_prices (id, tenant_id, product_id, amount_minor_units, currency, title, summary, sort_order, status, created_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [id, input.tenantId, product.id, input.amountMinorUnits, input.currency, input.title.trim(), input.summary.trim(), input.sortOrder ?? 0, input.status ?? "active", now, now],
  );
  return mapOffer((await db.queryOne<OfferRow>(
    `SELECT ${OFFER_COLUMNS} FROM homes_access_offer_prices p
     JOIN homes_access_products pr ON pr.id = p.product_id AND pr.tenant_id = p.tenant_id
     WHERE p.id = $1`,
    [id],
  ))!);
}

/** Every offer a participant may buy right now, in display order. */
export async function listHomesAccessOffers(db: AppDatabase, input: { tenantId: string; now?: string }): Promise<HomesAccessOffer[]> {
  const rows = await db.query<OfferRow>(
    `SELECT ${OFFER_COLUMNS} FROM homes_access_offer_prices p
     JOIN homes_access_products pr ON pr.id = p.product_id AND pr.tenant_id = p.tenant_id
     WHERE p.tenant_id = $1 AND p.status = 'active' AND pr.status = 'active'
     ORDER BY p.sort_order, p.created_at, p.id`,
    [input.tenantId],
  );
  return rows.map(mapOffer);
}

export async function getHomesAccessOffer(db: AppDatabase, input: { tenantId: string; offerId: string }): Promise<HomesAccessOffer | undefined> {
  const row = await db.queryOne<OfferRow>(
    `SELECT ${OFFER_COLUMNS} FROM homes_access_offer_prices p
     JOIN homes_access_products pr ON pr.id = p.product_id AND pr.tenant_id = p.tenant_id
     WHERE p.tenant_id = $1 AND p.id = $2`,
    [input.tenantId, input.offerId],
  );
  return row ? mapOffer(row) : undefined;
}

/** Withdraws an offer from sale. Bought passes keep working until they expire. */
export async function retireHomesAccessOffer(db: AppDatabase, input: { tenantId: string; offerId: string; now?: string }): Promise<HomesAccessOffer> {
  const offer = await getHomesAccessOffer(db, input);
  if (!offer) throw new Error("Homes access offer was not found.");
  const now = input.now ?? new Date().toISOString();
  await db.execute("UPDATE homes_access_offer_prices SET status = 'retired', updated_at = $1 WHERE id = $2", [now, offer.id]);
  return { ...offer, status: "retired", updatedAt: now };
}

function mapOffer(row: OfferRow): HomesAccessOffer {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    productId: row.product_id,
    productCode: row.product_code,
    productVersion: row.product_version,
    durationHours: row.duration_hours,
    benefits: JSON.parse(row.benefits_json) as HomesAccessBenefit[],
    title: row.title,
    summary: row.summary,
    amountMinorUnits: Number(row.amount_minor_units),
    currency: row.currency,
    sortOrder: row.sort_order,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
