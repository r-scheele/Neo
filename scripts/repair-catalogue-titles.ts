import { applyProductTitlePriceRepairs, productTitlePriceRepairs } from "../src/catalog";
import { openDatabase, runInTransaction, runMigrations } from "../src/db";
import { readEnv } from "../src/env";

const env = readEnv();
const apply = process.argv.includes("--apply");
const db = openDatabase(env.DATABASE_URL);

try {
  runMigrations(db);
  const repairs = productTitlePriceRepairs(db);
  console.log(JSON.stringify({ mode: apply ? "apply" : "dry-run", count: repairs.length, repairs }, null, 2));
  if (apply && repairs.length > 0) {
    runInTransaction(db, () => applyProductTitlePriceRepairs(db, repairs, { actorType: "system", actorId: "catalog-title-repair" }));
    console.log(JSON.stringify({ applied: repairs.length, remaining: productTitlePriceRepairs(db).length }));
  }
} finally {
  db.close();
}
