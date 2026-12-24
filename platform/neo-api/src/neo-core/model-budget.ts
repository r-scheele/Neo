import { createHmac } from "node:crypto";

import { AiOperationalContractError, selectCompatiblePlannerRoute, type PlannerRoute } from "../shared/ai-operations";
import type { AppDatabase } from "../shared/db";
import { resolveNeoCoreTenantContext } from "./tenant-isolation";
import { recordNeoModelDecision, reserveNeoModelUsage, settleNeoModelUsage, type ModelQuote, type ModelUnits } from "./workspace-billing";

type Model = {
  model: string; maximumInputTokens: number; maximumOutputTokens: number;
  inputNanosPerToken: number; outputNanosPerToken: number; cachedInputNanosPerToken?: number;
};
type Usage = { inputTokens?: number; outputTokens?: number; cachedInputTokens?: number; totalTokens?: number };
type Policy = { version: string; goal: ModelUnits; turn: ModelUnits; softPercent: number; primary: Model; fallback?: Model };

export function parseNeoModelBudget(raw: string | undefined): Policy | undefined {
  if (!raw) return;
  try {
    const policy = JSON.parse(raw) as Policy;
    if (/^neo-model-budget-v[1-9][0-9]{0,5}$/.test(policy.version) && validLimit(policy.goal) && validLimit(policy.turn)
      && integer(policy.softPercent, 1, 100) && validModel(policy.primary)
      && (policy.fallback === undefined || (validModel(policy.fallback) && policy.fallback.model !== policy.primary.model))) {
      return policy;
    }
  } catch {
    // Without validated limits and rates, the planner may only take a non-AI path.
  }
}

export async function runNeoModelBudget<T>(db: AppDatabase, input: {
  workspaceId: string; actorUserId: string; goalRef: string; turnRef: string; operation: string; secret: string;
  policy?: Policy; inputTokens: number; promptVersion: string; schemaVersion: string; toolRegistryVersion: string;
  deterministic(phase: "fast_path" | "fallback"): T | undefined;
  call(model: Model): Promise<{ value: T; usage?: Usage }>;
  clock?: () => Date;
  costProvider?: string;
}): Promise<{ kind: "model" | "deterministic"; value: T } | { kind: "budget_unavailable" | "plan_limit" | "replay" }> {
  const { workspaceId, actorUserId, operation, policy } = input;
  await resolveNeoCoreTenantContext(db, { workspaceId, actorUserId, permission: "programme.manage" });
  const hash = (...parts: string[]) => createHmac("sha256", input.secret).update(JSON.stringify(parts)).digest("hex");
  const goalKey = hash("neo-model-goal", workspaceId, actorUserId, input.goalRef);
  const turnKey = hash("neo-model-turn", goalKey, input.turnRef);
  const scope = { workspaceId, actorUserId, goalKey, turnKey, operationId: hash("neo-model-operation", turnKey, operation), operation };
  const now = input.clock ?? (() => new Date());
  const policyVersion = policy?.version ?? "unconfigured";
  const evidence = (decision: string) => recordNeoModelDecision(db, scope, policyVersion, decision, {}, now());

  const direct = input.deterministic("fast_path");
  if (direct !== undefined) {
    await evidence("deterministic_fast_path");
    return { kind: "deterministic", value: direct };
  }

  const fallback = async (reason: "budget_unavailable" | "plan_limit" = "budget_unavailable") => {
    const value = input.deterministic("fallback");
    if (value !== undefined) {
      await evidence("deterministic_fallback");
      return { kind: "deterministic", value } as const;
    }
    await evidence("refused");
    return { kind: reason } as const;
  };
  if (!policy) {
    await evidence("policy_unavailable");
    return await fallback();
  }

  const quotes = compatibleQuotes(policy, input);
  if (!quotes.length) {
    await evidence("no_compatible_route");
    return await fallback();
  }
  const reserved = await reserveNeoModelUsage(db, scope, policy, quotes, now);
  if (reserved.kind === "replay") return reserved;
  if (reserved.kind !== "reserved") return await fallback(reserved.kind);

  const quote = reserved.quote;
  const model = quote.route === "primary" ? policy.primary : policy.fallback!;
  let result: Awaited<ReturnType<typeof input.call>>;
  try {
    result = await input.call(model);
  } catch {
    await settleNeoModelUsage(db, scope, policyVersion, quote, "provider_failed", quote, now(), undefined, input.costProvider);
    return await fallback();
  }
  const usage = result.usage;
  const actual = actualUnits(usage, model);
  if (!actual || !usage) {
    await settleNeoModelUsage(db, scope, policyVersion, quote, "usage_missing", quote, now(), undefined, input.costProvider);
    return await fallback();
  }
  const overrun = (usage.inputTokens ?? 0) > input.inputTokens || (usage.outputTokens ?? 0) > model.maximumOutputTokens;
  await settleNeoModelUsage(db, scope, policyVersion, quote, overrun ? "provider_overrun" : "actual", actual, now(), {
    inputTokens: usage.inputTokens!, cachedInputTokens: usage.cachedInputTokens ?? 0, outputTokens: usage.outputTokens!,
  }, input.costProvider);
  return overrun ? await fallback() : { kind: "model", value: result.value };
}

function compatibleQuotes(policy: Policy, requirement: {
  inputTokens: number; promptVersion: string; schemaVersion: string; toolRegistryVersion: string;
}): ModelQuote[] {
  if (!integer(requirement.inputTokens, 1, 1_000_000)) return [];
  const { inputTokens, promptVersion, schemaVersion, toolRegistryVersion } = requirement;
  const quote = (route: string, model: Model): ModelQuote => ({
    provider: "openai", model: model.model, route, tokens: inputTokens + model.maximumOutputTokens,
    costNanos: inputTokens * model.inputNanosPerToken + model.maximumOutputTokens * model.outputNanosPerToken,
  });
  const primary = quote("primary", policy.primary);
  const fallback = policy.fallback && quote("fallback", policy.fallback);
  const candidates = fallback && fallback.costNanos < primary.costNanos ? [primary, fallback] : [primary];
  return candidates.filter((candidate) => {
    const model = candidate.route === "primary" ? policy.primary : policy.fallback!;
    const route: PlannerRoute = {
      name: candidate.route, provider: candidate.provider, model: model.model, promptVersion, schemaVersion, toolRegistryVersion,
      status: "qualified", supportsStructuredOutput: true, maximumInputTokens: model.maximumInputTokens,
      estimatedCostUsdPerTurn: candidate.costNanos / 1_000_000_000,
    };
    try {
      selectCompatiblePlannerRoute([route], {
        promptVersion, schemaVersion, toolRegistryVersion, primaryRoute: "primary", requiresStructuredOutput: true,
        inputTokens, maximumCostUsd: route.estimatedCostUsdPerTurn,
      });
      return true;
    } catch (error) {
      if (error instanceof AiOperationalContractError) return false;
      throw error;
    }
  });
}

function actualUnits(usage: Usage | undefined, model: Model): ModelUnits | undefined {
  if (!usage || !integer(usage.inputTokens, 1, 1_000_000) || !integer(usage.outputTokens, 0, 1_000_000)) return;
  const tokens = usage.inputTokens + usage.outputTokens;
  if (usage.totalTokens !== undefined && usage.totalTokens !== tokens) return;
  const cached = usage.cachedInputTokens ?? 0;
  if (!integer(cached, 0, usage.inputTokens)) return;
  return { tokens, costNanos: (usage.inputTokens - cached) * model.inputNanosPerToken
    + cached * (model.cachedInputNanosPerToken ?? model.inputNanosPerToken) + usage.outputTokens * model.outputNanosPerToken };
}

function validLimit(value: ModelUnits | undefined) {
  return value && integer(value.tokens, 0, 1_000_000_000) && integer(value.costNanos, 0, 1_000_000_000_000);
}

function validModel(value: Model | undefined) {
  return value && typeof value.model === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$/.test(value.model)
    && integer(value.maximumInputTokens, 1, 1_000_000) && integer(value.maximumOutputTokens, 16, 6_000)
    && integer(value.inputNanosPerToken, 0, 1_000_000) && integer(value.outputNanosPerToken, 0, 1_000_000)
    && (value.cachedInputNanosPerToken === undefined || integer(value.cachedInputNanosPerToken, 0, value.inputNanosPerToken));
}

function integer(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}
