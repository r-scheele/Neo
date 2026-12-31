import type { AppDatabase } from "../db";
import { operationErrorMetadata } from "../../neo-core/operation-telemetry";
import { recordCost, type CostInput } from "./events";
import { findCostRate, findCostFx, priceCostQuantity } from "./pricing";

type MeteringGap = {
  workspaceId: string; participantId?: string; source: string; capability: string;
  sourceOperationId: string; correlationId?: string; occurredAt: Date;
  // What is known about the unobserved charge, used to match it to operating limits.
  provider?: string; taskId?: string; category?: string; budgetCategory?: string;
};

/** Marks a charge whose recorded evidence is absent or out of date. A new failure reopens a resolved gap. */
export function recordMeteringGap(db: AppDatabase, input: MeteringGap) {
  return db.execute(`INSERT INTO neo_cost_metering_gaps
    (workspace_id,source,source_operation_id,participant_id,capability,correlation_id,occurred_at,provider,task_id,budget_category)
    SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10
    WHERE $4::text IS NULL OR EXISTS (SELECT 1 FROM users WHERE id=$4 AND identity_state <> 'erased' FOR SHARE)
    ON CONFLICT (workspace_id,source,source_operation_id)
    DO UPDATE SET resolved_at=NULL,resolution_reason=NULL,resolved_by_user_id=NULL`,
  [input.workspaceId, input.source, input.sourceOperationId, input.participantId ?? null, input.capability,
    input.correlationId ?? null, input.occurredAt.toISOString(), input.provider ?? null, input.taskId ?? null,
    input.budgetCategory ?? input.category ?? null]);
}

export function clearMeteringGap(db: AppDatabase, input: Pick<MeteringGap, "workspaceId" | "source" | "sourceOperationId">) {
  return db.execute("DELETE FROM neo_cost_metering_gaps WHERE workspace_id=$1 AND source=$2 AND source_operation_id=$3",
    [input.workspaceId, input.source, input.sourceOperationId]);
}

// Cost observations must never undo an authoritative provider settlement.
export async function observeOperatingCost(db: AppDatabase, input: MeteringGap, observe: () => Promise<unknown>) {
  await db.execute("SAVEPOINT neo_operating_cost_observation");
  try {
    await observe();
    await clearMeteringGap(db, input);
  } catch (error) {
    await db.execute("ROLLBACK TO SAVEPOINT neo_operating_cost_observation");
    await recordMeteringGap(db, input);
    console.warn("neo.operating_cost.observation_failed", { source: input.source, ...operationErrorMetadata(error) });
  } finally {
    await db.execute("RELEASE SAVEPOINT neo_operating_cost_observation");
  }
}

export function modelCostProvider(baseUrl: string | undefined) {
  const host = baseUrl?.trim() ? URL.parse(baseUrl.trim())?.hostname : "api.openai.com";
  if (host === "api.openai.com") return "openai";
  if (host === "api.deepseek.com") return "deepseek";
  return "compatible-model-provider";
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
  const baseRate = await findCostRate(db, { ...common, operation: "usage", category: "input", unit: "token" }, input.occurredAt);
  const threshold = baseRate?.context_threshold?.replaceAll(",", "");
  const priceOperation = threshold && inputTokens > Number(threshold) ? "usage-long-context" : baseRate ? "usage" : undefined;
  for (const [category, tokens] of [["input", inputTokens - cachedInputTokens], ["cached_input", cachedInputTokens], ["output", outputTokens]] as const) {
    const quantity = String(tokens);
    const avoidedNgnMinor = category === "cached_input" && tokens > 0 && input.provider !== "mock" ? await cachedModelSavings(db, {
      ...common, operation: priceOperation ?? common.operation, category, unit: "token", quantity,
    }) : undefined;
    await recordCost(db, { ...common, category, priceOperation, unit: "token", quantity, avoidedNgnMinor,
      volumeAccount: "neo-model", evidence: tokens === 0 || input.provider === "mock" ? "non_billable" : "actual" });
  }
}

async function cachedModelSavings(db: AppDatabase,
  input: Parameters<typeof findCostRate>[1] & { occurredAt: Date; quantity: string }) {
  const standard = await findCostRate(db, { ...input, category: "input" }, input.occurredAt);
  const cached = await findCostRate(db, input, input.occurredAt);
  if (!standard || !cached || standard.metered_by_volume || cached.metered_by_volume
    || standard.currency !== cached.currency || ![standard, cached].every((rate) => rate.confidence === "verified")) return;
  const fx = standard.currency === "NGN" ? undefined : await findCostFx(db, standard.currency, input.occurredAt);
  const ratio = standard.currency === "NGN" ? "1" : fx?.confidence === "verified" ? fx.ngn_minor_per_minor : undefined;
  if (!ratio) return;
  const fullPrice = await priceCostQuantity(db, standard, input.quantity);
  const cachePrice = await priceCostQuantity(db, cached, input.quantity);
  const row = await db.queryOne<{ savings: string }>(`SELECT round(greatest($1::numeric-$2::numeric,0)*$3::numeric,18) AS savings`,
    [fullPrice.amount, cachePrice.amount, ratio]);
  return row?.savings;
}

export type WhatsAppCostInput = Omit<CostInput, "capability" | "product" | "operation" | "category" | "unit" | "quantity" | "evidence"> & {
  category: "service" | "utility" | "marketing" | "authentication";
  billing: "billable" | "free" | "unknown";
  volumeAccount: string;
  internationalAuthentication?: boolean;
  accountTimeZone?: string;
  capability?: string;
};

export function recordWhatsAppCost(db: AppDatabase, input: WhatsAppCostInput) {
  const volumeMonth = input.category === "service" && input.accountTimeZone
    ? whatsAppServiceMonth(input.occurredAt, input.accountTimeZone) : input.volumeMonth;
  if (input.category === "service" && input.billing === "billable" && !volumeMonth) {
    throw new Error("A billed service message needs the Meta account billing month.");
  }
  return recordCost(db, {
    ...input, volumeMonth, capability: input.capability ?? "notifications", product: "whatsapp",
    operation: input.category === "authentication" && input.internationalAuthentication ? "send-international" : "send", unit: "message",
    quantity: input.billing === "unknown" ? null : "1", billed: input.billing === "billable",
    evidence: input.billing === "free" ? "non_billable" : input.billing === "billable" ? "actual" : "pending",
  }, input.billing !== "unknown");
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
