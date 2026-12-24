import type { AppDatabase } from "../db";
import { operationErrorMetadata } from "../../neo-core/operation-telemetry";
import { recordCost, type CostInput } from "./events";

// Cost observations must never undo an authoritative provider settlement.
export async function observeOperatingCost(db: AppDatabase, source: string, observe: () => Promise<unknown>) {
  await db.execute("SAVEPOINT neo_operating_cost_observation");
  try {
    await observe();
  } catch (error) {
    await db.execute("ROLLBACK TO SAVEPOINT neo_operating_cost_observation");
    console.warn("neo.operating_cost.observation_failed", { source, ...operationErrorMetadata(error) });
  } finally {
    await db.execute("RELEASE SAVEPOINT neo_operating_cost_observation");
  }
}

export type ModelTokenUsage = { inputTokens: number; cachedInputTokens: number; outputTokens: number };

export async function recordModelCost(db: AppDatabase, input: {
  workspaceId: string; participantId: string; sourceOperationId: string; correlationId: string;
  provider: string; model: string; operation: string; occurredAt: Date;
  outcome: "actual" | "provider_failed" | "usage_missing" | "provider_overrun";
  usage?: ModelTokenUsage;
}) {
  const workspace = await db.queryOne<{ environment: CostInput["environment"] }>(
    "SELECT environment FROM neo_workspaces WHERE id=$1", [input.workspaceId]);
  if (!workspace) throw new Error("Unavailable model cost workspace.");
  const common = {
    ...input, environment: workspace.environment, attemptId: "model-reservation", capability: "planner",
    product: "model", market: "global",
    outcome: input.outcome === "provider_failed" ? "failure" as const : input.outcome === "actual" ? "success" as const : "unknown" as const,
  };
  if (!input.usage) {
    await recordCost(db, { ...common, category: "model_usage", unit: "token", quantity: null, evidence: "pending" });
    return;
  }
  const { inputTokens, cachedInputTokens, outputTokens } = input.usage;
  const priceOperation = input.provider === "openai"
    ? (input.model === "gpt-5.6-luna" && inputTokens > 272_000 ? "usage-long-context" : "usage")
    : input.provider === "deepseek" ? "usage" : undefined;
  for (const [category, tokens] of [["input", inputTokens - cachedInputTokens], ["cached_input", cachedInputTokens], ["output", outputTokens]] as const) {
    await recordCost(db, { ...common, category, priceOperation, unit: "token", quantity: String(tokens), volumeAccount: "neo-model",
      evidence: tokens === 0 ? "non_billable" : "actual" });
  }
}

export type WhatsAppCostInput = Omit<CostInput, "capability" | "product" | "operation" | "category" | "unit" | "quantity" | "evidence"> & {
  category: "service" | "utility" | "marketing" | "authentication";
  billing: "billable" | "free" | "unknown";
  volumeAccount: string;
  internationalAuthentication?: boolean;
  accountTimeZone?: string;
};

export function recordWhatsAppCost(db: AppDatabase, input: WhatsAppCostInput) {
  const volumeMonth = input.category === "service" && input.accountTimeZone
    ? whatsAppServiceMonth(input.occurredAt, input.accountTimeZone) : input.volumeMonth;
  if (input.category === "service" && input.billing === "billable" && !volumeMonth) {
    throw new Error("A billed service message needs the Meta account billing month.");
  }
  return recordCost(db, {
    ...input, volumeMonth, capability: "notifications", product: "whatsapp",
    operation: input.category === "authentication" && input.internationalAuthentication ? "send-international" : "send", unit: "message",
    quantity: input.billing === "unknown" ? null : "1",
    evidence: input.billing === "free" ? "non_billable" : input.billing === "billable" ? "actual" : "pending",
  });
}

function whatsAppServiceMonth(at: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", hourCycle: "h23" }).formatToParts(at);
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)!.value;
  const first = `${get("year")}-${get("month")}-01`;
  return get("day") === "01" && Number(get("hour")) < 12
    ? `${new Date(Date.parse(first) - 1).toISOString().slice(0, 7)}-01`
    : first;
}
