import { createHash } from "node:crypto";
import type { AppDatabase } from "../db";
import { firecrawlRateKey, type RateKey } from "./pricing";

type SourcePrice = {
  provider: string;
  product: string;
  model: string;
  operation: string;
  market: string;
  billingCategory: string;
  unit: string;
  currency: string;
  unitPrice: string | null;
  tiers: Array<Record<string, string | null>>;
  freeAllowance: string | null;
  effectiveFrom: string | null;
  effectiveTo: string | null;
  sourceUrl: string;
  verifiedOn: string;
  confidence: "verified" | "estimated" | "unverified";
  markupBps?: number;
};

type Tier = { from: string; minorPerUnit: string };
type CompiledPrice = { key: RateKey; tiers?: Tier[]; free?: string; volumeGroup?: string; confidence?: SourcePrice["confidence"] };
const decimal = /^[0-9]{1,18}(\.[0-9]{1,12})?$/;
const date = /^\d{4}-\d{2}-\d{2}$/;

function validate(value: unknown): SourcePrice {
  const record = value as SourcePrice | undefined;
  if (!record || typeof record !== "object" || ![
    record.provider, record.product, record.operation, record.market, record.billingCategory, record.unit, record.sourceUrl,
  ].every((text) => typeof text === "string" && text.length >= 1 && text.length <= 2000)
    || typeof record.model !== "string" || !/^[A-Z]{3}$/.test(record.currency)
    || (record.unitPrice !== null && (typeof record.unitPrice !== "string" || !decimal.test(record.unitPrice)))
    || ([record.verifiedOn, record.effectiveFrom ?? record.verifiedOn, record.effectiveTo ?? record.verifiedOn]
      .some((day) => typeof day !== "string" || !date.test(day)))
    || (record.freeAllowance !== null && typeof record.freeAllowance !== "string")
    || !["verified", "estimated", "unverified"].includes(record.confidence)
    || !Array.isArray(record.tiers) || record.tiers.length > 100 || record.tiers.some((tier) =>
      !tier || typeof tier !== "object" || Array.isArray(tier) ||
      Object.values(tier).some((field) => field !== null && typeof field !== "string"))) {
    throw new Error("Invalid provider pricing row.");
  }
  return record;
}

// Move the decimal point exactly. The source records use major units, the cost ledger uses minor units.
function scaleDecimal(value: string, places: number) {
  if (!decimal.test(value)) throw new Error("Invalid sourced pricing decimal.");
  const [whole, fraction = ""] = value.split(".");
  const digits = whole + fraction;
  const point = whole.length + places;
  if (point <= 0) return `0.${"0".repeat(-point)}${digits}`;
  return point >= digits.length ? digits.padEnd(point, "0") : `${digits.slice(0, point)}.${digits.slice(point)}`;
}

function compile(record: SourcePrice): CompiledPrice[] {
  const raw: RateKey = {
    provider: record.provider, product: record.product, model: record.model || record.tiers[0]?.plan || "",
    operation: record.operation, market: record.market, category: record.billingCategory, unit: record.unit,
  };
  const priced = record.unitPrice !== null && record.confidence !== "unverified";
  const flat = (unitPrice: string, places = 2): Tier[] => [{ from: "0", minorPerUnit: scaleDecimal(unitPrice, places) }];
  if (record.provider === "Meta" && record.product === "WhatsApp Business Platform") {
    const category = record.operation.split(/[ -]/, 1)[0];
    const operation = record.operation.startsWith("authentication-international") ? "send-international" : "send";
    const key = { ...raw, provider: "meta", product: "whatsapp", operation, category, unit: "message" };
    const bands = record.tiers.filter((tier) => tier.fromMessages != null);
    const tiers = !priced ? undefined : bands.length ? bands.map((tier, index) => ({
      from: index === 0 ? "0" : (BigInt(tier.fromMessages!) - 1n).toString(),
      minorPerUnit: scaleDecimal(tier.unitPrice!, 2),
    })) : flat(record.unitPrice!);
    return [{ key, tiers, free: category === "service" ? allowance(record.freeAllowance) : undefined }];
  }
  if (record.billingCategory === "model_tokens") {
    const category = record.operation.startsWith("cached") ? "cached_input" :
      record.operation.startsWith("text input") ? "input" : record.operation.startsWith("text output") ? "output" : "model_usage";
    const key = { ...raw, provider: record.provider.toLowerCase(), product: "model", operation: "usage", category, unit: "token" };
    const long = record.tiers.find((tier) => tier.context && /^long [(]>[0-9,]+ input tokens[)]$/.test(tier.context))?.unitPrice;
    return [{ key, tiers: priced ? flat(record.unitPrice!, -4) : undefined },
      ...(priced && long ? [{ key: { ...key, operation: "usage-long-context" }, tiers: flat(long, -4) }] : [])];
  }
  if (record.provider === "Firecrawl" && record.billingCategory === "credits") {
    // The free-plan list price is a reference estimate until account-specific costs are reconciled.
    const operation = record.operation === "batch scrape" ? "batch" : record.operation.split(" ", 1)[0];
    return [{ key: firecrawlRateKey(operation), confidence: priced ? "estimated" : record.confidence,
      tiers: priced ? flat(record.unitPrice!) : undefined, free: allowance(record.freeAllowance), volumeGroup: "firecrawl-free-payg" }];
  }
  const maps = record.tiers.filter((tier) => tier.fromRequests != null);
  if (record.provider === "Google Maps Platform" && maps.length && priced) {
    return [{ key: { ...raw, unit: "request" }, free: allowance(record.freeAllowance),
      tiers: maps.map((tier, index) => ({ from: index === 0 ? "0" : (BigInt(tier.fromRequests!) - 1n).toString(),
        minorPerUnit: scaleDecimal(tier.unitPrice!, -1) })) }];
  }
  // Conditional fees and bundles remain source evidence until the caller supplies its actual contract or invoice.
  return [{ key: raw, tiers: priced && !record.tiers.length ? flat(record.unitPrice!) : undefined }];
}

function allowance(text: string | null) {
  return text?.match(/^([0-9,]+) /)?.[1].replaceAll(",", "") ?? "0";
}

/** Explicit data import. Absent source dates start at the verified date and never price earlier work. */
export function loadProviderPricing(db: AppDatabase, data: unknown) {
  if (!Array.isArray(data)) throw new Error("Expected a list of provider prices.");
  const records = data.map(validate);
  return db.transaction(async (tx) => {
    for (const record of records) {
      for (const rule of compile(record)) {
        const p = rule.key;
        const evidence = JSON.stringify(record);
        const effective = record.effectiveFrom ?? record.verifiedOn;
        // For one effective date the last import wins, so a return to an earlier price appends it again.
        const active = await tx.queryOne<{ id: string; same: boolean | null }>(`
          SELECT id, source_record = $9::jsonb AS same FROM neo_cost_rates
          WHERE provider=$1 AND product=$2 AND model=$3 AND operation=$4 AND market=$5 AND category=$6 AND unit=$7
            AND effective_at = $8::date::timestamp AT TIME ZONE 'UTC'
          ORDER BY import_sequence DESC LIMIT 1`,
        [p.provider, p.product, p.model ?? "", p.operation, p.market, p.category, p.unit, effective, evidence]);
        if (active?.same) continue;
        const id = createHash("sha256").update(JSON.stringify([evidence, p, active?.id])).digest("hex");
        await tx.execute(`INSERT INTO neo_cost_rates (
          id,provider,product,model,operation,market,category,unit,currency,effective_at,expires_at,tiers,monthly_free_units,
          markup_bps,source_url,verified_on,confidence,source_record,volume_group)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::date::timestamp AT TIME ZONE 'UTC',$11::date::timestamp AT TIME ZONE 'UTC',
            $12::jsonb,$13,$14,$15,$16,$17,$18::jsonb,$19)
          ON CONFLICT (id) DO NOTHING`,
        [id, p.provider, p.product, p.model ?? "", p.operation, p.market, p.category, p.unit, record.currency,
          effective, record.effectiveTo, rule.tiers ? JSON.stringify(rule.tiers) : null,
          rule.free ?? "0", record.markupBps ?? 0, record.sourceUrl, record.verifiedOn, rule.confidence ?? record.confidence, evidence, rule.volumeGroup ?? null]);
      }
    }
    return records.length;
  });
}
