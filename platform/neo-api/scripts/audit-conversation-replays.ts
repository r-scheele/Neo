import { auditPendingConversationReplays } from "../src/shared/conversation-replay-audit";
import { openDatabase, runMigrations } from "../src/shared/db";
import { envSourceFromDotEnv } from "../src/shared/env";

const args = parseArgs(process.argv.slice(2));
const env = envSourceFromDotEnv();
const candidateRelease = args.candidateRelease ?? env.APPLICATION_RELEASE?.trim();
if (!candidateRelease) throw new Error("--candidate-release or APPLICATION_RELEASE is required.");

const db = openDatabase(env.DATABASE_URL);
await runMigrations(db);
try {
  const result = await auditPendingConversationReplays(db, {
    candidateRelease,
    limit: args.limit,
    actionBindingVerificationKey: env.AUTH_SESSION_SECRET,
  });
  console.log(JSON.stringify(result, null, 2));
  if (result.counts.diverged > 0 || result.counts.invalid_evidence > 0 || result.counts.failed > 0) process.exitCode = 2;
} finally {
  await db.close();
}

function parseArgs(values: string[]): { candidateRelease?: string; limit?: number } {
  const parsed: { candidateRelease?: string; limit?: number } = {};
  for (let index = 0; index < values.length; index += 1) {
    const key = values[index];
    if (key !== "--candidate-release" && key !== "--limit") throw new Error(`Unknown argument: ${key}`);
    const value = values[index + 1]?.trim();
    if (!value || value.startsWith("--")) throw new Error(`${key} requires a value.`);
    if (key === "--candidate-release") parsed.candidateRelease = value;
    if (key === "--limit") parsed.limit = Number(value);
    index += 1;
  }
  return parsed;
}
