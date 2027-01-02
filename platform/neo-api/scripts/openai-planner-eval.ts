import { mkdirSync, writeFileSync } from "node:fs";

import { envSourceFromDotEnv } from "../src/shared/env";
import { createOpenAiConversationPlanner } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { capabilitiesForTurn } from "../src/shared/turn-capabilities";
import { type ConversationPlannerInput } from "../src/shared/commerce-conversation-contracts";
import { conversationEvalCases } from "./conversation-eval-corpus";

const env = envSourceFromDotEnv();
const apiKey = env.OPENAI_API_KEY?.trim();
if (!apiKey) throw new Error("OPENAI_API_KEY is required for the conversation evaluation.");

/** A case that starts as a seller stands for someone who owns a shop. */
const offeredFor = (input: ConversationPlannerInput) =>
  capabilitiesForTurn({ commerceEnabled: input.commerceEnabled !== false, ownsShop: input.session?.roleContext === "seller" });

const planner = createOpenAiConversationPlanner({
  apiKey,
  baseUrl: env.AI_DRAFT_BASE_URL,
  model: env.AI_DRAFT_MODEL,
  requestTimeoutMs: 30_000,
});
const selectedCases = process.env.EVAL_CASE_ID
  ? conversationEvalCases.filter((testCase) => testCase.id === process.env.EVAL_CASE_ID)
  : conversationEvalCases;
if (selectedCases.length === 0) throw new Error(`No conversation evaluation case matched EVAL_CASE_ID=${process.env.EVAL_CASE_ID}.`);
// The structured planner request is intentionally rich. Keep the default below the
// project TPM ceiling; callers can raise it explicitly for projects with higher limits.
const concurrency = Math.max(1, Math.min(10, Number(process.env.EVAL_CONCURRENCY ?? 2)));
const results: Record<string, unknown>[] = new Array(selectedCases.length);
let cursor = 0;

async function worker() {
  while (cursor < selectedCases.length) {
    const index = cursor++;
    const testCase = selectedCases[index]!;
    try {
      const actual = await planner.plan({ ...testCase.input, offered: offeredFor(testCase.input) });
      const expectedIntents = Array.isArray(testCase.expected.intent) ? testCase.expected.intent : [testCase.expected.intent];
      const actualDecisionIntents = actual.intents?.map((intent) => intent.type) ?? [];
      const missingDecisionIntents = testCase.expected.decisionIntents?.filter((intent) => {
        const allowed = Array.isArray(intent) ? intent : [intent];
        return !allowed.some((candidate) => actualDecisionIntents.includes(candidate));
      }) ?? [];
      const entityErrors = Object.entries(testCase.expected.entities ?? {}).flatMap(([key, expected]) => {
        const actualValue = actual.extractedEntities?.[key as keyof NonNullable<typeof actual.extractedEntities>];
        const matches = typeof expected === "string"
          ? typeof actualValue === "string" && actualValue.toLowerCase() === expected.toLowerCase()
          : typeof expected === "number" && actualValue === expected;
        return matches ? [] : [`entity ${key}=${String(actualValue ?? "missing")}`];
      });
      const actualVariantSizes = actual.extractedEntities?.requestedVariants?.map((variant) => variant.size).filter((size): size is string => Boolean(size)) ?? [];
      const missingVariantSizes = testCase.expected.requestedVariantSizes?.filter((size) => !actualVariantSizes.includes(size)) ?? [];
      const errors = [
        !expectedIntents.includes(actual.intent) ? `intent ${actual.intent}` : "",
        testCase.expected.roleContext && actual.roleContext !== testCase.expected.roleContext ? `role ${actual.roleContext}` : "",
        testCase.expected.action && actual.action !== testCase.expected.action ? `action ${actual.action}` : "",
        testCase.expected.needsClarification !== undefined && actual.needsClarification !== testCase.expected.needsClarification
          ? `clarification ${actual.needsClarification}`
          : "",
        missingDecisionIntents.length ? `decision intents missing ${missingDecisionIntents.map((intent) => Array.isArray(intent) ? intent.join("|") : intent).join(",")}` : "",
        ...entityErrors,
        missingVariantSizes.length ? `variant sizes missing ${missingVariantSizes.join(",")}` : "",
      ].filter(Boolean);
      results[index] = { ...testCase, actual, pass: errors.length === 0, errors };
    } catch (error) {
      results[index] = { ...testCase, pass: false, errors: [error instanceof Error ? error.message : String(error)] };
    }
  }
}

await Promise.all(Array.from({ length: concurrency }, () => worker()));
const failed = results.filter((result) => !result.pass);
const groups = Object.fromEntries(
  [...new Set(selectedCases.map((item) => item.group))].map((group) => {
    const groupResults = results.filter((result) => result.group === group);
    return [group, { total: groupResults.length, passed: groupResults.filter((result) => result.pass).length }];
  }),
);

mkdirSync("artifacts", { recursive: true });
writeFileSync("artifacts/openai-conversation-eval.json", `${JSON.stringify({ total: results.length, passed: results.length - failed.length, groups, results }, null, 2)}\n`);
console.log(JSON.stringify({ total: results.length, passed: results.length - failed.length, failed: failed.length, groups }, null, 2));
for (const failure of failed.slice(0, 40)) {
  const input = failure.input as ConversationPlannerInput;
  console.log(`FAIL ${failure.id}: ${JSON.stringify(failure.errors)} | ${input.body}`);
}
if (failed.length > 0) process.exitCode = 1;
