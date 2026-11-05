import { backfillDerivableConversationOutcomes } from "../src/shared/conversation-shadow";
import { openDatabase, runMigrations } from "../src/shared/db";

const apply = process.argv.includes("--apply");
const limitArgument = process.argv.find((argument) => argument.startsWith("--limit="));
const limit = limitArgument ? Number(limitArgument.slice("--limit=".length)) : undefined;
const db = openDatabase();
try {
  await runMigrations(db);
  const result = await backfillDerivableConversationOutcomes(db, { apply, limit });
  console.log(JSON.stringify({ operation: "conversation-shadow-outcome-backfill", ...result }));
  if (!apply) console.log("Dry run only. Re-run with --apply to write exact historical search outcomes.");
} finally {
  await db.close();
}
