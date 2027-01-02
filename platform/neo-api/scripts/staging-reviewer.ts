// Gives or removes review access for the one staging account named in STAGING_PERSONAL_REVIEWER_USER_ID.
// Run it inside the staging API environment: node --import tsx scripts/staging-reviewer.ts grant|revoke

import { ReviewGrantError, setStagingReviewerGrant } from "../src/commerce/personal-review-grants";
import { openDatabase } from "../src/shared/db";
import { readEnv } from "../src/shared/env";

const [action, ...rest] = process.argv.slice(2);
if ((action !== "grant" && action !== "revoke") || rest.length) {
  console.error("Use: staging-reviewer.ts grant|revoke");
  process.exit(2);
}
const env = readEnv(process.env);
const db = openDatabase(env.DATABASE_URL ?? env.POSTGRES_DATABASE_URL);
try {
  const until = await setStagingReviewerGrant(db, env, { tenantId: "neo", action });
  console.log(action === "grant" ? `Review access given until ${until.toISOString()}.` : "Review access removed.");
} catch (error) {
  // Only the reason: a database message could carry the account.
  console.error(`Nothing changed (${error instanceof ReviewGrantError ? error.code : "unavailable"}).`);
  process.exitCode = 1;
} finally {
  await db.close();
}
