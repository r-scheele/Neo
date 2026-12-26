import { modelCostProvider } from "../shared/costs/metering";
import { createHash, randomUUID } from "node:crypto";
import type { AppDatabase } from "../shared/db";
import type { RuntimeEnv } from "../shared/env";
import type { Observability } from "../shared/observability";
import { createNeoJsonPlannerTransportFromEnv, OpenAiJsonPlannerError } from "../shared/whatsapp-provider";
import { loadNeoApplicationDefinitionVersion } from "./application-lifecycle";
import { parseNeoModelBudget, runNeoModelBudget } from "./model-budget";
import { NeoTenantIsolationError } from "./tenant-isolation";
import { PROGRAMME_OPEN_PAYMENT_CASES_SQL, PROGRAMME_PAYABLE_STATES, PROGRAMME_UNLINKED_PAYMENT_EVENT_SQL } from "./programme-payment-balances";
import { programmeCheckoutNeedsReviewSql, programmePaymentSlots } from "./programme-payment-intents";
import {
  aggregateNeoProgrammeReport, authorizeNeoReport, neoProgrammeReportMonths, parseNeoReportSelection,
  type NeoProgrammeReport, type NeoReportActor,
} from "./programme-reporting";
import {
  profileMemoryForInsights, PROFILE_MEMORY_PURPOSE, type InsightMemoryContext, type ProfileMemoryCategory,
} from "./profile-memory";

type Fact = {
  id: string;
  instanceId: string;
  programme: string;
  kind: string;
  confidence: "recorded" | "review_signal";
  source: string;
  sourceCount: number;
  statement: string;
};

type InsightSelectionRequest = { db: AppDatabase; actor: NeoReportActor; goalRef: string };
// Only aggregate candidate fields and the highlight limit are sent to the provider.
export type NeoInsightSelector = (
  facts: ReadonlyArray<Pick<Fact, "id" | "kind" | "confidence" | "sourceCount">>,
  signal: AbortSignal,
  memory: Readonly<InsightMemoryContext>,
  request: InsightSelectionRequest,
) => Promise<unknown>;

const WEEK_MS = 7 * 86_400_000;
const MAX_HIGHLIGHTS = 5;
const SELECT_TIMEOUT_MS = 1500;
const SELECTION_TTL_MS = 10 * 60_000;
const FALLBACK_TTL_MS = 5_000;
const MAX_CACHE_ENTRIES = 256;
const MAX_OUTPUT_TOKENS = 128;
type SelectionRefusal = "budget_unavailable" | "plan_limit" | "replay";
class NoModelSelection {
  constructor(readonly reason: SelectionRefusal) {}
}

type CacheEntry = { selection: Promise<string[] | undefined>; expiresAt?: number };
type SelectionCache = { entries: Map<string, CacheEntry>; log?: Observability["log"] };
const selectionCaches = new WeakMap<NeoInsightSelector, SelectionCache>();

export function createNeoInsightSelectorFromEnv(env: RuntimeEnv, log?: Observability["log"]): NeoInsightSelector | undefined {
  const secret = env.AUTH_SESSION_SECRET;
  if (env.AI_DRAFT_PROVIDER === "disabled" || !secret) return undefined;

  const transport = env.MOCK_AI_PROVIDER ? undefined : createNeoJsonPlannerTransportFromEnv(env, SELECT_TIMEOUT_MS);
  if (!transport && !env.MOCK_AI_PROVIDER) return undefined;
  const configured = parseNeoModelBudget(env.NEO_MODEL_BUDGET);
  // Reserve against the output this request can actually use, not the shared policy ceiling.
  const capped = <M extends { maximumOutputTokens: number }>(model: M) =>
    ({ ...model, maximumOutputTokens: Math.min(MAX_OUTPUT_TOKENS, model.maximumOutputTokens) });
  const policy = configured && {
    ...configured, primary: capped(configured.primary), ...(configured.fallback ? { fallback: capped(configured.fallback) } : {}),
  };
  // Only the highlight limit leaves the server; saved preferences are applied by the fact order.
  const select: NeoInsightSelector = async (facts, signal, memory, { db, actor, goalRef }) => {
    const input = [
      { role: "system", content: `Select up to ${highlightLimit(memory)} highlights from these computed facts. Return only a JSON object with a highlightIds array containing distinct IDs from the input, in order of importance. Do not provide any prose or additional keys.` },
      { role: "user", content: JSON.stringify(facts) },
    ];
    const inputTokens = Buffer.byteLength(JSON.stringify(input)) + 256;
    let failure: { error: unknown } | undefined;
    const result = await runNeoModelBudget<unknown>(db, {
      ...actor, secret, goalRef, turnRef: randomUUID(), operation: "programme_insights",
      costProvider: env.MOCK_AI_PROVIDER ? "mock" : modelCostProvider(env.AI_DRAFT_BASE_URL),
      policy, inputTokens, promptVersion: "neo-programme-insights-prompt-v1",
      schemaVersion: "neo-programme-insights-response-v1", toolRegistryVersion: "neo-programme-insights-v1",
      deterministic: () => undefined,
      async call(model) {
        try {
          signal.throwIfAborted();
          if (!transport) {
            const value = [...facts]
              .sort((a, b) => Number(b.confidence === "recorded") - Number(a.confidence === "recorded"))
              .slice(0, highlightLimit(memory)).map(({ id }) => id);
            return { value, usage: { inputTokens, outputTokens: 16 } };
          }
          const { proposedOutput, providerUsage } = await transport.generate(() => ({
            model: model.model, input, max_output_tokens: model.maximumOutputTokens,
            text: { format: { type: "json_object" } },
          }), signal);
          return { value: Object.keys(proposedOutput).length === 1 ? proposedOutput.highlightIds : undefined, usage: providerUsage };
        } catch (error) {
          failure = { error };
          throw error;
        }
      },
    });
    if (failure) throw failure.error;
    return "value" in result ? result.value : new NoModelSelection(result.kind);
  };
  selectionCaches.set(select, { entries: new Map(), log });
  return select;
}

function counted(count: number, singular: string, plural = `${singular}s`) {
  return `${count} ${count === 1 ? singular : plural}`;
}

export async function readNeoProgrammeInsights(
  db: AppDatabase, actor: NeoReportActor,
  input: { selection: unknown; fromMonth: string; throughMonth: string; summaryLength?: "brief" | "standard" },
  options: { now?: string; selectHighlights?: NeoInsightSelector } = {},
) {
  const selection = parseNeoReportSelection(input.selection);
  const asOf = new Date(options.now ?? Date.now()).toISOString();
  const months = neoProgrammeReportMonths(input, asOf);
  const readFacts = () => db.transaction(async (tx) => {
    await tx.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
    const programmes = await authorizeNeoReport(tx, actor, selection);
    const report = await aggregateNeoProgrammeReport(tx, actor.workspaceId, selection, programmes, months, asOf);
    const results: Fact[] = [];
    for (const { id, name } of programmes) {
      const add = (
        kind: string, confidence: Fact["confidence"], source: string, sourceCount: number, statement: string,
      ) => results.push({ id: `F${results.length + 1}`, instanceId: id, programme: name, kind, confidence, source, sourceCount, statement });
      const scope = [actor.workspaceId, id];
      const rows = report.rows.filter(({ instanceId }) => instanceId === id);
      if (selection.metrics.includes("completion")) {
        await registrationFacts(tx, scope, asOf, add);
      }
      if (selection.metrics.includes("revenue")) {
        paymentGapFacts(rows, add);
        if (selection.metrics.includes("completion")) await balanceFacts(tx, scope, asOf, add);
      }
      comparisonFacts(report.months, rows, add);
    }
    return results;
  });
  const facts = await readFacts().catch((error: unknown) => {
    if ((error as { code?: string } | null)?.code !== "40001") throw error;
    // A concurrent update can invalidate a row lock. Recheck access in a fresh snapshot.
    return readFacts();
  });
  const relevance: ProfileMemoryCategory[] = ["preference"];
  if (selection.metrics.includes("revenue") && selection.metrics.includes("completion")) relevance.push("profile");
  if (facts.some(({ kind }) => kind === "monthly_comparison" || kind === "stale_drafts")) relevance.push("stable_fact");
  const context = () => profileMemoryForInsights(db, actor, {
    purpose: PROFILE_MEMORY_PURPOSE, relevance, summaryLength: input.summaryLength,
  });
  // The goal is one report per UTC day. Month names, not the in-progress month boundary (which moves with asOf),
  // keep repeated views on the same day in one goal, and the daily key lets a regularly viewed report recover.
  const goalRef = JSON.stringify([
    "programme_insights", asOf.slice(0, 10), [...selection.instanceIds].sort(), [...selection.metrics].sort(), months.map(({ month }) => month),
  ]);
  return {
    asOf, months, facts,
    explanation: await explain({ db, actor, goalRef }, facts, context, options.selectHighlights),
    limits: [
      "Registration and balance checks use current saved records. Month comparisons use recorded dates and completed months only.",
      "Duplicate keys, draft age and capacity thresholds identify cases to review. They cannot establish intent or predict outcomes.",
      ...(selection.metrics.includes("revenue") ? [
        "Amounts are in minor units and stay in their recorded currency. Payment movements are not bank settlement.",
        selection.metrics.includes("completion")
          ? "Outstanding balances cover allocated payments per slot. They include future instalments and exclude applications with unresolved evidence."
          : "Select Approved applications as well to check current balances.",
      ] : []),
    ],
  };
}

type AddFact = (kind: string, confidence: Fact["confidence"], source: string, sourceCount: number, statement: string) => void;

async function registrationFacts(db: AppDatabase, scope: string[], asOf: string, add: AddFact) {
  const staleBefore = new Date(Date.parse(asOf) - WEEK_MS).toISOString();
  const totals = await db.queryOne<{
    capacity: number; status: string; closes_at: string | null; submissions: number;
    occupied: number; stale: number; changes: number; groups: number; duplicates: number; keyed: number;
  }>(
    `WITH applications AS (
       SELECT id, status, updated_at FROM neo_programme_submissions
       WHERE workspace_id = $1 AND instance_id = $2 AND kind = 'application'
     ), duplicate_groups AS (
       SELECT COUNT(*)::int AS size FROM neo_form_drafts f JOIN applications a ON a.id = f.submission_id
       WHERE f.workspace_id = $1 AND f.instance_id = $2 AND f.duplicate_key IS NOT NULL
         AND a.status IN ('submitted', 'under_review', 'changes_requested', 'approved')
       GROUP BY f.form_key, f.duplicate_key
     )
     SELECT p.effective_max_applications AS capacity, p.status, p.closes_at,
       COUNT(a.id)::int AS submissions,
       COUNT(*) FILTER (WHERE a.status IN ('submitted', 'under_review', 'changes_requested', 'approved'))::int AS occupied,
       COUNT(*) FILTER (WHERE a.status = 'draft' AND a.updated_at <= $3)::int AS stale,
       COUNT(*) FILTER (WHERE a.status = 'changes_requested')::int AS changes,
       (SELECT COUNT(*)::int FROM duplicate_groups WHERE size > 1) AS groups,
       (SELECT COALESCE(SUM(size), 0)::int FROM duplicate_groups WHERE size > 1) AS duplicates,
       (SELECT COALESCE(SUM(size), 0)::int FROM duplicate_groups) AS keyed
     FROM neo_programme_instances p LEFT JOIN applications a ON TRUE
     WHERE p.workspace_id = $1 AND p.id = $2 GROUP BY p.id`, [...scope, staleBefore],
  );
  if (!totals) return;
  if (totals.groups) add("duplicate_registration", "review_signal", "Saved registration duplicate keys", totals.keyed,
    `Matching registration keys appear in ${counted(totals.groups, "group")} covering ${totals.duplicates} registrations. Each group is within one form.`);
  if (totals.stale) add("stale_drafts", "review_signal", "Current application submissions", totals.submissions,
    `Saved application drafts without an update for at least 7 days (${totals.stale}).`);
  if (totals.changes) add("changes_requested", "recorded", "Current application submissions", totals.submissions,
    `Applications waiting for requested changes (${totals.changes}).`);
  if (totals.status === "open" && totals.occupied * 10 >= totals.capacity * 9) {
    add("capacity", "review_signal", "Current application submissions and programme capacity", totals.submissions + 1,
      `${totals.occupied} of ${totals.capacity} application places are occupied.`);
  }
  const closesAt = Date.parse(totals.closes_at ?? "");
  if (totals.status === "open" && closesAt <= Date.parse(asOf) + WEEK_MS) {
    const close = new Date(closesAt).toISOString();
    add("registration_window", "recorded", "Programme registration window", 1, close <= asOf
      ? `The recorded registration deadline passed at ${close}.`
      : `The recorded registration deadline is within 7 days, at ${close}.`);
  }
}

type ReportRows = NeoProgrammeReport["rows"];
function paymentGapFacts(rows: ReportRows, add: AddFact) {
  const counts = { captures: 0, refunds: 0, unallocatedReceipts: 0, unlinkedRefunds: 0, legacyEvents: 0 };
  for (const entry of rows.flatMap(({ revenue }) => revenue ?? [])) {
    counts.captures += entry.captures;
    counts.refunds += entry.refunds;
    counts.unallocatedReceipts += entry.unallocatedReceipts;
    counts.unlinkedRefunds += entry.unlinkedRefunds;
    counts.legacyEvents += entry.legacyEvents;
  }
  const gaps = counts.unallocatedReceipts + counts.unlinkedRefunds + counts.legacyEvents;
  if (gaps) add("payment_evidence_gaps", "review_signal", "Selected-period payment receipts, refunds and legacy events",
    counts.captures + counts.refunds + gaps, `The selected period has ${counted(counts.unallocatedReceipts, "unallocated receipt")}, ${counted(counts.unlinkedRefunds, "unlinked refund")} and ${counted(counts.legacyEvents, "legacy event")} to review.`);
}

async function balanceFacts(db: AppDatabase, scope: string[], asOf: string, add: AddFact) {
  const [workspaceId, instanceId] = scope as [string, string];
  const programme = await db.queryOne<{ version_id: string }>(
    "SELECT version_id FROM neo_programme_instances WHERE workspace_id = $1 AND id = $2 AND status <> 'archived'", scope,
  );
  if (!programme) return;
  const { compiled: { definition } } = await loadNeoApplicationDefinitionVersion(db, { workspaceId, versionId: programme.version_id });
  const slots = programmePaymentSlots(definition).map(({ ruleKey, instalmentKey, amountMinorUnits }) =>
    ({ rule_key: ruleKey, instalment_key: instalmentKey, amount: amountMinorUnits }));
  if (!slots.length) return;

  const balance = await db.queryOne<{ eligible: number; excluded: number; outstanding: number; amount: string }>(
    `WITH eligible AS (
       SELECT id FROM neo_programme_submissions WHERE workspace_id = $1 AND instance_id = $2 AND kind = 'application'
         AND status = ANY($6::text[])
     ), scoped_intents AS (
       SELECT i.id, i.submission_id, i.rule_key, i.instalment_key, i.currency,
         i.status, i.expires_at, i.checkout_issued_at, i.provider_state
       FROM neo_programme_payment_intents i
       JOIN eligible a ON a.id = i.submission_id WHERE i.workspace_id = $1 AND i.instance_id = $2
     ), receipts AS (
       SELECT r.intent_id, r.submission_id, r.disposition, r.amount_minor_units, r.currency
       FROM neo_programme_payment_receipts r JOIN scoped_intents i ON i.id = r.intent_id
       WHERE r.workspace_id = $1 AND r.instance_id = $2
     ), refunds AS (
       SELECT r.intent_id, r.submission_id, r.amount_minor_units, r.currency, r.allocation_event_id
       FROM neo_programme_payment_refund_evidence r JOIN scoped_intents i ON i.id = r.intent_id
       WHERE r.workspace_id = $1 AND r.instance_id = $2
     ), open_cases AS (
       ${PROGRAMME_OPEN_PAYMENT_CASES_SQL}
     ), uncertain AS (
       SELECT submission_id FROM open_cases
       UNION
       SELECT event.submission_id FROM neo_programme_payment_events event JOIN eligible a ON a.id = event.submission_id
       WHERE event.workspace_id = $1 AND event.instance_id = $2 AND ${PROGRAMME_UNLINKED_PAYMENT_EVENT_SQL}
       UNION
       SELECT i.submission_id FROM scoped_intents i WHERE ${programmeCheckoutNeedsReviewSql("$5")}
       UNION
       SELECT submission_id FROM scoped_intents WHERE currency <> $4
       UNION
       SELECT submission_id FROM receipts WHERE currency <> $4
       UNION
       SELECT submission_id FROM refunds WHERE currency <> $4
     ), movements AS (
       SELECT i.submission_id, i.rule_key, i.instalment_key, r.amount_minor_units AS amount
       FROM receipts r JOIN scoped_intents i ON i.id = r.intent_id WHERE r.disposition = 'allocated' AND r.currency = $4
       UNION ALL
       SELECT i.submission_id, i.rule_key, i.instalment_key, -r.amount_minor_units
       FROM refunds r JOIN scoped_intents i ON i.id = r.intent_id WHERE r.allocation_event_id IS NOT NULL AND r.currency = $4
     ), nets AS (
       SELECT submission_id, rule_key, instalment_key, SUM(amount) AS net
       FROM movements GROUP BY submission_id, rule_key, instalment_key
     ), balances AS (
       SELECT a.id, SUM(GREATEST(0, slot.amount - COALESCE(n.net, 0))) AS due
       FROM eligible a CROSS JOIN jsonb_to_recordset($3::jsonb) AS slot(rule_key text, instalment_key text, amount bigint)
       LEFT JOIN nets n ON n.submission_id = a.id AND n.rule_key = slot.rule_key
         AND n.instalment_key IS NOT DISTINCT FROM slot.instalment_key
       WHERE NOT EXISTS (SELECT 1 FROM uncertain u WHERE u.submission_id = a.id)
       GROUP BY a.id
     )
     SELECT (SELECT COUNT(*)::int FROM eligible) AS eligible, (SELECT COUNT(*)::int FROM uncertain) AS excluded,
       COUNT(*) FILTER (WHERE due > 0)::int AS outstanding, COALESCE(SUM(due), 0)::text AS amount FROM balances`,
    [...scope, JSON.stringify(slots), definition.payments.currency, asOf, PROGRAMME_PAYABLE_STATES],
  );
  if (!balance) return;
  const source = "Payable applications, saved payment slots, checkout status and allocated payment ledger";
  if (balance.excluded) add("balance_coverage", "recorded", source, balance.eligible,
    `Excluded ${balance.excluded} of ${balance.eligible} payable applications from the balance because their payment evidence needs review.`);
  if (balance.outstanding) add("outstanding_balance", "recorded", source, balance.eligible - balance.excluded,
    `The outstanding balance across ${counted(balance.outstanding, "application")} is ${balance.amount} ${definition.payments.currency} minor units.`);
}

function comparisonFacts(months: NeoProgrammeReport["months"], rows: ReportRows, add: AddFact) {
  const [previous, latest] = months.filter(({ inProgress }) => !inProgress).slice(-2)
    .map(({ month }) => rows.find((row) => row.month === month));
  if (!previous || !latest) return;
  const compare = (label: string, source: string, before: number | string, after: number | string, count: number) => {
    if (count) add("monthly_comparison", "recorded", source, count,
      `${label}: ${before} in ${previous.month} and ${after} in ${latest.month}.`);
  };
  if (previous.completion && latest.completion) {
    const before = previous.completion.approvedApplications;
    const after = latest.completion.approvedApplications;
    compare("Approved applications", "Currently approved applications by decision month", before, after, before + after);
  }
  if (previous.records && latest.records) {
    const before = previous.records.reduce((sum, row) => sum + row.activeCreated, 0);
    const after = latest.records.reduce((sum, row) => sum + row.activeCreated, 0);
    compare("Active records created", "Active records by creation month", before, after, before + after);
  }
  const previousMoney = new Map(previous.revenue?.map((row) => [row.currency, row]));
  for (const after of latest.revenue ?? []) {
    const before = previousMoney.get(after.currency);
    if (before?.netMinor == null || after.netMinor == null) continue;
    compare(`Net payment movements in ${after.currency} minor units`, "Allocated receipts and refunds by movement month",
      before.netMinor, after.netMinor, before.captures + before.refunds + after.captures + after.refunds);
  }
}

function highlightPriority(fact: Fact, context: InsightMemoryContext) {
  const finance = ["payment_evidence_gaps", "balance_coverage", "outstanding_balance"].includes(fact.kind);
  const focus = context.reportingFocus === (finance ? "finance" : "operations");
  const routine = (context.reportingRoutine === "weekly" && fact.kind === "stale_drafts")
    || (context.reportingRoutine === "monthly" && fact.kind === "monthly_comparison");
  return Number(focus) + Number(routine);
}

function highlightLimit(context: InsightMemoryContext) {
  return context.summaryLength === "brief" ? 3 : MAX_HIGHLIGHTS;
}

async function explain(
  request: InsightSelectionRequest, facts: Fact[], context: () => Promise<InsightMemoryContext>, select?: NeoInsightSelector,
) {
  if (!facts.length) return { status: "insufficient_evidence" as const, message: "There is not enough evidence to explain an insight for this selection.", highlights: [] };
  let memory = await context();
  const sorted = (current: InsightMemoryContext) =>
    [...facts].sort((a, b) => highlightPriority(b, current) - highlightPriority(a, current));
  if (select) {
    const selected = await cachedSelection(request, sorted(memory), memory, select);
    // Memory can be withdrawn or changed while the selector runs; only a selection made with current memory is used.
    const current = await context();
    if (selected && JSON.stringify(current) === JSON.stringify(memory)) {
      return { status: "grounded" as const, method: "ai_selected" as const, highlights: [...selected] };
    }
    memory = current;
  }
  const highlights = sorted(memory).slice(0, highlightLimit(memory)).map(({ id }) => id);
  return { status: "grounded" as const, method: "recorded_facts" as const, highlights };
}

function cachedSelection(request: InsightSelectionRequest, facts: Fact[], memory: InsightMemoryContext, select: NeoInsightSelector) {
  let cache = selectionCaches.get(select);
  if (!cache) {
    cache = { entries: new Map() };
    selectionCaches.set(select, cache);
  }
  const { entries, log } = cache;
  // The selection depends on the facts and the current memory, not on the record identifiers used to look them up.
  const digest = createHash("sha256").update(JSON.stringify({
    facts: facts.map(({ instanceId: _instanceId, ...fact }) => fact), memory,
  })).digest("hex");
  const key = `${request.actor.workspaceId}:${digest}`;
  const existing = entries.get(key);
  if (existing) {
    entries.delete(key);
    if (existing.expiresAt === undefined || existing.expiresAt > performance.now()) {
      entries.set(key, existing);
      return existing.selection;
    }
  }
  if (entries.size >= MAX_CACHE_ENTRIES) {
    // Keep pending entries available to their matching requests.
    const oldestSettled = [...entries].find(([, entry]) => entry.expiresAt !== undefined);
    if (!oldestSettled) return undefined;
    entries.delete(oldestSettled[0]);
  }

  const entry: CacheEntry = {
    selection: selectRecordedHighlights(request, facts, memory, select, log).then((selection) => {
      entry.expiresAt = performance.now() + (selection ? SELECTION_TTL_MS : FALLBACK_TTL_MS);
      return selection;
    }),
  };
  entries.set(key, entry);
  return entry.selection;
}

async function selectRecordedHighlights(
  request: InsightSelectionRequest, facts: Fact[], memory: InsightMemoryContext, select: NeoInsightSelector, log?: Observability["log"],
) {
  const candidates = facts.slice(0, 30).map(({ id, kind, confidence, sourceCount }) => ({ id, kind, confidence, sourceCount }));
  const allowed = new Set(candidates.map(({ id }) => id));
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let reason: "timeout" | "http_error" | "invalid_output" | "network" | "not_permitted" | SelectionRefusal = "invalid_output";
  try {
    const deadline = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => { controller.abort(); resolve(undefined); }, SELECT_TIMEOUT_MS);
    });
    const selection = await Promise.race([deadline, select(candidates, controller.signal, Object.freeze({ ...memory }), request)]);
    if (controller.signal.aborted) {
      reason = "timeout";
    } else if (selection instanceof NoModelSelection) {
      reason = selection.reason;
    } else if (Array.isArray(selection) && selection.length > 0 && selection.length <= highlightLimit(memory)) {
      const references: unknown[] = Array.from(selection);
      if (references.every((id): id is string => typeof id === "string" && allowed.has(id))
        && new Set(references).size === references.length) {
        return references;
      }
    }
  } catch (error) {
    if (controller.signal.aborted || (error instanceof DOMException && error.name === "AbortError")) reason = "timeout";
    else if (error instanceof OpenAiJsonPlannerError) reason = error.reason;
    else reason = error instanceof NeoTenantIsolationError ? "not_permitted" : "network";
  } finally {
    clearTimeout(timer);
  }
  try {
    log?.({ event: "insight_planner.fallback", level: "warn", reason });
  } catch {
    // A failing log sink must not reject the selection and strand its cache entry.
  }
  return undefined;
}
