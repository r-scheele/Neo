import { openDatabase, runMigrations } from "../src/shared/db";
import { runOperationsConvergenceScan, type OperationsConvergenceMode } from "../src/shared/operations/convergence-scanner";

const ownerAdminId = argument("owner");
const idempotencyKey = argument("key");
const mode = (argument("mode", "shadow") as OperationsConvergenceMode);
if (!ownerAdminId || !idempotencyKey || !["shadow", "blocking"].includes(mode)) {
  throw new Error("Usage: node --import tsx scripts/operations-convergence-scan.ts --owner=<ops-admin-id> --key=<scheduled-run-key> [--mode=shadow|blocking]");
}

const db = openDatabase();
await runMigrations(db);
try {
  const result = await runOperationsConvergenceScan(db, {
    ownerAdminId,
    idempotencyKey,
    mode,
  });
  console.log(JSON.stringify(result, null, 2));
} finally {
  await db.close();
}

function argument(name: string, fallback = ""): string {
  return process.argv.find((value) => value.startsWith(`--${name}=`))?.slice(name.length + 3).trim() || fallback;
}
