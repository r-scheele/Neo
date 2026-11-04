import { conversationQualityDashboard, evaluateConversationQualityAlerts } from "../src/shared/conversation-quality-operations";
import { approvedConversationRegressionFixtures, ingestApprovedConversationRegressions } from "../src/shared/conversation-review";
import { openDatabase, runMigrations } from "../src/shared/db";
import { envSourceFromDotEnv } from "../src/shared/env";

const command = process.argv[2] ?? "inspect";
if (!["inspect", "evaluate-alerts", "ingest-approved-regressions", "export-regression-fixtures"].includes(command)) {
  throw new Error("Usage: npm run ai:quality:ops -- inspect|evaluate-alerts|ingest-approved-regressions|export-regression-fixtures");
}
const env = envSourceFromDotEnv();
const db = openDatabase(env.DATABASE_URL);
await runMigrations(db);
try {
  const windowHours = Math.max(1, Math.min(24 * 30, Number(process.env.QUALITY_WINDOW_HOURS ?? 24)));
  const result = command === "evaluate-alerts"
    ? await evaluateConversationQualityAlerts(db, { windowHours })
    : command === "ingest-approved-regressions"
      ? await ingestApprovedConversationRegressions(db, Math.max(1, Math.min(500, Number(process.env.REGRESSION_INTAKE_LIMIT ?? 100))))
      : command === "export-regression-fixtures"
        ? await approvedConversationRegressionFixtures(db, Math.max(1, Math.min(5_000, Number(process.env.REGRESSION_FIXTURE_LIMIT ?? 500))))
      : await conversationQualityDashboard(db, { windowHours });
  console.log(JSON.stringify(result, null, 2));
} finally {
  await db.close();
}
