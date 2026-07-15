import { createOpenAiConversationQualityReviewer, reviewPendingConversations } from "../src/conversation-review";
import { openDatabase, runMigrations } from "../src/db";
import { envSourceFromDotEnv } from "../src/env";

const env = envSourceFromDotEnv();
const apiKey = env.OPENAI_API_KEY?.trim() || env.AI_DRAFT_API_KEY?.trim();
if (!apiKey) throw new Error("OPENAI_API_KEY or AI_DRAFT_API_KEY is required for conversation review.");

const db = openDatabase(env.DATABASE_URL);
await runMigrations(db);

try {
  const reviewer = createOpenAiConversationQualityReviewer({
    apiKey,
    model: env.AI_DRAFT_MODEL,
    baseUrl: env.AI_DRAFT_BASE_URL,
  });
  const limit = Math.max(1, Math.min(100, Number(process.env.REVIEW_LIMIT ?? 25)));
  const result = await reviewPendingConversations(db, reviewer, limit);
  console.log(JSON.stringify(result));
} finally {
  await db.close();
}
