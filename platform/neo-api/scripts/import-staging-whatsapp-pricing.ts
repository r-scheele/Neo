import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { openDatabase, type AppDatabase } from "../src/shared/db";
import { readEnv } from "../src/shared/env";
import { databaseTargetSha256 } from "../src/shared/release-qualification";
import { loadProviderPricing } from "../src/shared/costs/pricing-import";
import prices from "../../../docs/neo-core/0517-provider-pricing.json" with { type: "json" };

export function stagingDatabase(source: NodeJS.ProcessEnv) {
  const env = readEnv(source);
  if (env.APP_ENV !== "staging" || !env.DATABASE_URL || source.NEO_TEST_POSTGRES_SCHEMA) {
    throw new Error("Requires the isolated staging database.");
  }
  const url = new URL(env.DATABASE_URL);
  if (!url.pathname.slice(1) || url.hostname.includes("%") || [...url.searchParams.keys()].some(k => k !== "sslmode")) {
    throw new Error("Unsafe database target.");
  }
  return env.DATABASE_URL;
}

function day(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().startsWith(value);
}

export async function importPricing(db: AppDatabase, databaseUrl: string, target: string, input: unknown) {
  const fx = input as Record<string, unknown>;
  const today = new Date().toISOString().slice(0, 10);
  if (fx?.currency !== "USD" || fx.confidence !== "verified"
    || typeof fx.ngnPerUsd !== "string" || !/^\d{1,18}(\.\d{1,18})?$/.test(fx.ngnPerUsd) || !/[1-9]/.test(fx.ngnPerUsd)
    || !day(fx.effectiveOn) || !day(fx.verifiedOn) || !day(fx.expiresOn)
    || fx.effectiveOn > today || fx.verifiedOn > today || fx.expiresOn <= today
    || typeof fx.sourceUrl !== "string" || !/^https:\/\/[^\s]+$/.test(fx.sourceUrl)) {
    throw new Error("Expected a current, verified USD quote and HTTPS source.");
  }
  const source = new URL(fx.sourceUrl);
  if (source.username || source.password) throw new Error("Unsafe source URL.");
  const rows = prices.filter(p => p.provider === "Meta" && p.product === "WhatsApp Business Platform"
    && p.market === "NG" && p.currency === "USD" && p.confidence === "verified" && p.unitPrice !== null);
  if (!rows.length) throw new Error("No verified WhatsApp prices.");
  return db.transaction(async tx => {
    if (await databaseTargetSha256(tx, databaseUrl) !== target) throw new Error("Staging target mismatch.");
    // Do not supersede an operator's existing card with the bundled one.
    await tx.execute("LOCK TABLE neo_cost_rates IN SHARE ROW EXCLUSIVE MODE");
    if (await tx.queryOne(`SELECT 1 FROM neo_cost_rates WHERE provider='meta' AND product='whatsapp' AND market='NG'
      AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements($1::jsonb) r WHERE r = source_record)`, [JSON.stringify(rows)])) {
      throw new Error("Existing WhatsApp pricing differs from the bundled card.");
    }
    const count = await loadProviderPricing(tx, rows);
    // Both currencies have 100 minor units. NGN per dollar equals kobo per cent.
    const values = [fx.effectiveOn, fx.expiresOn, fx.ngnPerUsd, fx.sourceUrl, fx.verifiedOn];
    await tx.execute(`INSERT INTO neo_cost_fx_rates
      (currency,effective_on,expires_on,ngn_minor_per_minor,source_url,verified_on,confidence,id)
      VALUES ('USD',$1,$2,$3,$4,$5,'verified',$6) ON CONFLICT (currency,effective_on) DO NOTHING`,
    [...values, randomUUID()]);
    if (!await tx.queryOne(`SELECT 1 FROM neo_cost_fx_rates WHERE currency='USD' AND effective_on=$1
      AND expires_on=$2 AND ngn_minor_per_minor=$3 AND source_url=$4 AND verified_on=$5 AND confidence='verified'
      AND NOT EXISTS (SELECT 1 FROM neo_cost_fx_rates WHERE currency='USD' AND effective_on > $1 AND effective_on <= $6)`,
    [...values, today])) throw new Error("Conflicting or newer USD quote.");
    return count;
  });
}

if (import.meta.main) {
  const [target, file, ...extra] = process.argv.slice(2);
  try {
    if (!/^[a-f0-9]{64}$/.test(target ?? "") || !file || extra.length) throw new Error();
    const url = stagingDatabase(process.env);
    const quote = JSON.parse(readFileSync(file, "utf8"));
    const db = openDatabase(url);
    try {
      console.log("WhatsApp source rows checked:", await importPricing(db, url, target, quote));
    } finally {
      await db.close();
    }
  } catch {
    console.error("Import failed. Check staging configuration, target fingerprint, price conflicts and verified FX file.");
    process.exitCode = 1;
  }
}
