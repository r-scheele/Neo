import { createOpenAiConversationQualityReviewer, gradeConversationDecisions } from "../src/shared/conversation-review";
import { openDatabase, runMigrations } from "../src/shared/db";
import { envSourceFromDotEnv } from "../src/shared/env";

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
  const maximumProviderCalls = Math.max(1, Math.min(100, Number(process.env.REVIEW_MAX_PROVIDER_CALLS ?? process.env.REVIEW_LIMIT ?? 25)));
  const estimatedCostUsdPerReview = Math.max(0.000001, Number(process.env.REVIEW_ESTIMATED_COST_USD_PER_CALL ?? 0.01));
  const result = await gradeConversationDecisions(db, reviewer, {
    policy: {
      ordinarySampleBasisPoints: Math.max(0, Math.min(10_000, Number(process.env.REVIEW_ORDINARY_SAMPLE_BPS ?? 500))),
      scanLimit: Math.max(1, Math.min(5_000, Number(process.env.REVIEW_SCAN_LIMIT ?? 1_000))),
    },
    budget: {
      maximumProviderCalls,
      estimatedCostUsdPerReview,
      maximumEstimatedCostUsd: Math.max(0, Number(process.env.REVIEW_MAX_ESTIMATED_COST_USD ?? maximumProviderCalls * estimatedCostUsdPerReview)),
      maximumAttemptsPerDecision: Math.max(1, Math.min(10, Number(process.env.REVIEW_MAX_ATTEMPTS_PER_DECISION ?? 2))),
    },
  });
  console.log(JSON.stringify(result));
} finally {
  await db.close();
}
