import { applyProductTitlePriceRepairs, productTitlePriceRepairs } from "../src/commerce/catalog";
import { openDatabase, runMigrations } from "../src/shared/db";
import { readEnv } from "../src/shared/env";

const env = readEnv();
const apply = process.argv.includes("--apply");
const db = openDatabase(env.DATABASE_URL);

try {
  await runMigrations(db);
  const repairs = await productTitlePriceRepairs(db);
  console.log(JSON.stringify({ mode: apply ? "apply" : "dry-run", count: repairs.length, repairs }, null, 2));
  if (apply && repairs.length > 0) {
    await db.transaction(async (transaction) => {
      await applyProductTitlePriceRepairs(transaction, repairs, { actorType: "system", actorId: "catalog-title-repair" });
    });
    console.log(JSON.stringify({ applied: repairs.length, remaining: (await productTitlePriceRepairs(db)).length }));
  }
} finally {
  await db.close();
}
