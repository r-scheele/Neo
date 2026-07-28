import type { AppDatabase } from "./db";

export const AI_ROUTE_CONTRACT_VERSION = "neo-ai-route-v1" as const;
export const OUTCOME_COST_REPORT_VERSION = "neo-outcome-cost-report-v1" as const;

export type PlannerRoute = {
  name: string;
  provider: string;
  model: string;
  promptVersion: string;
  schemaVersion: string;
  toolRegistryVersion: string;
  status: "qualified" | "safe_fallback" | "disabled";
  supportsStructuredOutput: boolean;
  maximumInputTokens: number;
  estimatedCostUsdPerTurn: number;
};

export type PlannerRouteRequirement = {
  primaryRoute: string;
  promptVersion: string;
  schemaVersion: string;
  toolRegistryVersion: string;
  requiresStructuredOutput: boolean;
  inputTokens: number;
  maximumCostUsd: number;
  unavailableRoutes?: string[];
};

export type ModelPricing = {
  provider: string;
  model: string;
  inputUsdPerMillionTokens: number;
  cachedInputUsdPerMillionTokens: number;
  outputUsdPerMillionTokens: number;
};

export type OutcomeCostLine = {
  decisionId: string;
  traceId?: string;
  provider: string;
  model: string;
  outcome: "completed" | "blocked" | "failed" | "unobserved";
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  totalTokens: number;
  costUsd?: number;
};

export type OutcomeCostReport = {
  version: typeof OUTCOME_COST_REPORT_VERSION;
  from: string;
  to: string;
  outcomes: number;
  successfulOutcomes: number;
  blockedOrFailedOutcomes: number;
  unpricedOutcomes: number;
  totalCostUsd: number;
  costPerSuccessfulOutcomeUsd?: number;
  lines: OutcomeCostLine[];
};

export class AiOperationalContractError extends Error {
  constructor(
    public readonly code: "no_compatible_route" | "budget_exhausted" | "invalid_route" | "invalid_pricing",
    message: string,
  ) {
    super(message);
    this.name = "AiOperationalContractError";
  }
}

export function selectCompatiblePlannerRoute(
  routes: readonly PlannerRoute[],
  requirement: PlannerRouteRequirement,
): PlannerRoute {
  validateRoutes(routes);
  if (!Number.isInteger(requirement.inputTokens) || requirement.inputTokens < 0
    || !Number.isFinite(requirement.maximumCostUsd) || requirement.maximumCostUsd < 0) {
    throw new AiOperationalContractError("invalid_route", "Planner routing limits must be finite and non-negative.");
  }
  const unavailable = new Set(requirement.unavailableRoutes ?? []);
  const compatible = routes.filter((route) =>
    route.status !== "disabled"
    && !unavailable.has(route.name)
    && route.promptVersion === requirement.promptVersion
    && route.schemaVersion === requirement.schemaVersion
    && route.toolRegistryVersion === requirement.toolRegistryVersion
    && (!requirement.requiresStructuredOutput || route.supportsStructuredOutput)
    && route.maximumInputTokens >= requirement.inputTokens,
  );
  if (compatible.length === 0) {
    throw new AiOperationalContractError("no_compatible_route", "No qualified planner route matches the current prompt, schema, tool, and input contract.");
  }
  const ordered = [
    ...compatible.filter((route) => route.name === requirement.primaryRoute && route.status === "qualified"),
    ...compatible.filter((route) => route.name !== requirement.primaryRoute && route.status === "qualified"),
    ...compatible.filter((route) => route.status === "safe_fallback"),
  ];
  const withinBudget = ordered.find((route) => route.estimatedCostUsdPerTurn <= requirement.maximumCostUsd);
  if (!withinBudget) {
    throw new AiOperationalContractError("budget_exhausted", "No compatible planner route fits the current cost ceiling.");
  }
  return { ...withinBudget };
}

export function modelUsageCost(
  usage: { inputTokens?: number; cachedInputTokens?: number; outputTokens?: number },
  pricing: ModelPricing,
): number {
  validatePricing(pricing);
  const inputTokens = nonNegativeInteger(usage.inputTokens);
  const cachedInputTokens = Math.min(inputTokens, nonNegativeInteger(usage.cachedInputTokens));
  const uncachedInputTokens = inputTokens - cachedInputTokens;
  const outputTokens = nonNegativeInteger(usage.outputTokens);
  return roundUsd(
    (uncachedInputTokens * pricing.inputUsdPerMillionTokens
      + cachedInputTokens * pricing.cachedInputUsdPerMillionTokens
      + outputTokens * pricing.outputUsdPerMillionTokens) / 1_000_000,
  );
}

export async function conversationOutcomeCostReport(
  db: AppDatabase,
  input: { from: string; to: string; pricing: readonly ModelPricing[] },
): Promise<OutcomeCostReport> {
  if (!Number.isFinite(Date.parse(input.from)) || !Number.isFinite(Date.parse(input.to)) || input.from >= input.to) {
    throw new Error("Outcome cost report requires a valid half-open time range.");
  }
  for (const price of input.pricing) validatePricing(price);
  const prices = new Map(input.pricing.map((price) => [`${price.provider}:${price.model}`, price]));
  const replayRows = await db.query<{ decision_id: string; envelope_json: string }>(
    `SELECT decision_id, envelope_json FROM conversation_replay_envelopes
     WHERE created_at >= $1 AND created_at < $2
     ORDER BY created_at, id`,
    [input.from, input.to],
  );
  const lifecycleRows = await db.query<{ trace_id: string; outcome: "completed" | "blocked" | "failed"; metadata_json: string }>(
    `SELECT trace_id, outcome, metadata_json FROM platform_lifecycle_events
     WHERE domain = 'commerce' AND code IN ('conversation.user_visible', 'conversation.user_visible_missing', 'conversation.failed')
       AND occurred_at >= $1 AND occurred_at < $2
     ORDER BY occurred_at, id`,
    [input.from, input.to],
  );
  const lifecycleByDecision = new Map<string, { traceId: string; outcome: "completed" | "blocked" | "failed" }>();
  for (const row of lifecycleRows) {
    const metadata = parseRecord(row.metadata_json);
    if (typeof metadata.decisionId === "string") lifecycleByDecision.set(metadata.decisionId, { traceId: row.trace_id, outcome: row.outcome });
  }

  const lines: OutcomeCostLine[] = replayRows.map((row) => {
    const envelope = parseRecord(row.envelope_json);
    const versions = record(envelope.versions);
    const metrics = record(envelope.metrics);
    const provider = text(versions.plannerProvider) ?? "unknown";
    const model = text(versions.plannerModel) ?? "unknown";
    const observed = lifecycleByDecision.get(row.decision_id);
    const inputTokens = nonNegativeInteger(metrics.inputTokens);
    const cachedInputTokens = Math.min(inputTokens, nonNegativeInteger(metrics.cachedInputTokens));
    const outputTokens = nonNegativeInteger(metrics.outputTokens);
    const totalTokens = nonNegativeInteger(metrics.totalTokens) || inputTokens + outputTokens;
    const explicitCost = nonNegativeNumber(metrics.costUsd);
    const price = prices.get(`${provider}:${model}`);
    const costUsd = explicitCost ?? (price ? modelUsageCost({ inputTokens, cachedInputTokens, outputTokens }, price) : undefined);
    return {
      decisionId: row.decision_id,
      ...(observed ? { traceId: observed.traceId } : {}),
      provider,
      model,
      outcome: observed?.outcome ?? "unobserved",
      inputTokens,
      cachedInputTokens,
      outputTokens,
      totalTokens,
      ...(costUsd !== undefined ? { costUsd } : {}),
    };
  });
  const successfulOutcomes = lines.filter((line) => line.outcome === "completed").length;
  const totalCostUsd = roundUsd(lines.reduce((total, line) => total + (line.costUsd ?? 0), 0));
  return {
    version: OUTCOME_COST_REPORT_VERSION,
    from: input.from,
    to: input.to,
    outcomes: lines.length,
    successfulOutcomes,
    blockedOrFailedOutcomes: lines.filter((line) => line.outcome === "blocked" || line.outcome === "failed").length,
    unpricedOutcomes: lines.filter((line) => line.costUsd === undefined).length,
    totalCostUsd,
    ...(successfulOutcomes > 0 ? { costPerSuccessfulOutcomeUsd: roundUsd(totalCostUsd / successfulOutcomes) } : {}),
    lines,
  };
}

function validateRoutes(routes: readonly PlannerRoute[]): void {
  if (routes.length === 0 || new Set(routes.map((route) => route.name)).size !== routes.length) {
    throw new AiOperationalContractError("invalid_route", "Planner routes require unique non-empty names.");
  }
  for (const route of routes) {
    if (![route.name, route.provider, route.model, route.promptVersion, route.schemaVersion, route.toolRegistryVersion].every((value) => value.trim())
      || !Number.isInteger(route.maximumInputTokens) || route.maximumInputTokens <= 0
      || !Number.isFinite(route.estimatedCostUsdPerTurn) || route.estimatedCostUsdPerTurn < 0) {
      throw new AiOperationalContractError("invalid_route", `Planner route ${route.name || "[missing]"} is incomplete.`);
    }
  }
}

function validatePricing(pricing: ModelPricing): void {
  if (!pricing.provider.trim() || !pricing.model.trim()
    || [pricing.inputUsdPerMillionTokens, pricing.cachedInputUsdPerMillionTokens, pricing.outputUsdPerMillionTokens]
      .some((value) => !Number.isFinite(value) || value < 0)) {
    throw new AiOperationalContractError("invalid_pricing", "Model pricing must identify the provider/model and use non-negative finite rates.");
  }
}

function parseRecord(value: string): Record<string, unknown> {
  return record(JSON.parse(value));
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function nonNegativeInteger(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : 0;
}

function nonNegativeNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function roundUsd(value: number): number {
  return Math.round(value * 100_000_000) / 100_000_000;
}
