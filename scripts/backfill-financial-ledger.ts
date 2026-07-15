import { openDatabase } from "../src/db";
import { backfillConfirmedPaymentLedger } from "../src/finance/ledger";

const db = openDatabase();
try {
  const result = await backfillConfirmedPaymentLedger(db);
  console.log(JSON.stringify({ operation: "financial-ledger-backfill", ...result }));
} finally {
  await db.close();
}
