import type { AppDatabase } from "../db";

export type RateKey = {
  provider: string;
  product: string;
  model?: string;
  operation: string;
  market: string;
  category: string;
  unit: string;
};

export type CostRate = {
  id: string;
  currency: string;
  monthly_free_units: string;
  confidence: "verified" | "estimated";
  volume_group: string | null;
  context_threshold: string | null;
  metered_by_volume: boolean;
  flat: boolean;
};

const rateFields = `id, currency, monthly_free_units, confidence, volume_group,
  (SELECT substring(tier->>'context' FROM '[0-9,]+') FROM jsonb_array_elements(coalesce(source_record->'tiers','[]')) tier
    WHERE tier->>'context' ~ '^long [(]>[0-9,]+ input tokens[)]$' LIMIT 1) AS context_threshold,
  monthly_free_units > 0 OR jsonb_array_length(tiers) > 1 AS metered_by_volume, jsonb_array_length(tiers) = 1 AS flat`;

export function findCostRate(db: AppDatabase, key: RateKey, occurredAt: Date) {
  return db.queryOne<CostRate>(`
    SELECT ${rateFields} FROM (
      SELECT * FROM neo_cost_rates
      WHERE provider=$1 AND product=$2 AND model=$3 AND operation=$4 AND market=$5 AND category=$6
        AND unit=$7 AND effective_at <= $8
      ORDER BY effective_at DESC, verified_on DESC, import_sequence DESC LIMIT 1
    ) rate WHERE tiers IS NOT NULL AND confidence <> 'unverified' AND (expires_at IS NULL OR expires_at > $8)`,
  [key.provider, key.product, key.model ?? "", key.operation, key.market, key.category, key.unit, occurredAt.toISOString()]);
}

export function findCostRateVersion(db: AppDatabase, id: string) {
  return db.queryOne<CostRate>(`SELECT ${rateFields} FROM neo_cost_rates WHERE id=$1 AND tiers IS NOT NULL`, [id]);
}

export function findCostFx(db: AppDatabase, currency: string, occurredAt: Date) {
  return db.queryOne<{ id: string; effective_on: string; ngn_minor_per_minor: string; confidence: CostRate["confidence"] }>(`
    SELECT id, effective_on::text, ngn_minor_per_minor, confidence FROM (
      SELECT * FROM neo_cost_fx_rates WHERE currency=$1 AND effective_on <= $2 ORDER BY effective_on DESC LIMIT 1
    ) rate WHERE expires_on IS NULL OR expires_on > $2`, [currency, occurredAt.toISOString().slice(0, 10)]);
}

export async function priceCostQuantity(db: AppDatabase, rate: CostRate, quantity: string, precedingUnits = "0") {
  const price = await db.queryOne<{ amount: string; free: string }>(`
    WITH volume AS (
      SELECT greatest($3::numeric, monthly_free_units) AS paid_start,
        greatest($3::numeric + $2::numeric, monthly_free_units) AS paid_end,
        least($2::numeric, greatest(monthly_free_units - $3::numeric, 0)) AS free,
        markup_bps, tiers
      FROM neo_cost_rates WHERE id=$1
    ), bands AS (
      SELECT (tier->>'from')::numeric AS lower_bound,
        lead((tier->>'from')::numeric) OVER (ORDER BY (tier->>'from')::numeric) AS upper_bound,
        (tier->>'minorPerUnit')::numeric AS price
      FROM volume, jsonb_array_elements(tiers) tier
    )
    SELECT round(sum(greatest(least(paid_end, coalesce(upper_bound, paid_end)) -
      greatest(paid_start, lower_bound), 0) * price) * (10000 + markup_bps) * 0.0001, 18) AS amount, free::numeric(36,18) AS free
    FROM bands CROSS JOIN volume GROUP BY markup_bps, free`, [rate.id, quantity, precedingUnits]);
  return price!;
}

export function firecrawlRateKey(operation: string) {
  return { provider: "firecrawl", product: "firecrawl", operation, market: "global", category: "read", unit: "credit" };
}
