import { resolveNeoCoreTenantContext } from "../../neo-core/tenant-isolation";
import type { AppDatabase } from "../db";

type Window = { period: "today" | "month"; asOf?: Date }
  | { period: "custom"; from: Date; until: Date; asOf?: Date };

export type CostTotals = {
  eventCount: number;
  ngnMinor: string | null;
  actualNgnMinor: string | null;
  estimatedNgnMinor: string | null;
  adjustedNgnMinor: string | null;
  directNgnMinor: string | null;
  allocatedNgnMinor: string | null;
  overheadNgnMinor: string | null;
  failureNgnMinor: string | null;
  retryNgnMinor: string | null;
  avoidedNgnMinor: string | null;
  actual: number;
  estimated: number;
  adjusted: number;
  missing: number;
  pending: number;
  missingFx: number;
};

export type CustomerRevenue = {
  /** Opaque, workspace-scoped references; never participant ids. */
  rows: Array<{ customerRef: string; revenueNgnMinor: string }>;
  /** Root tasks whose cost is attributed to more than one participant. */
  ambiguousTasks: number;
  /** Root tasks that have cost lines but no participant attribution at all. */
  untaggedTaskCosts: number;
  /** Recognised revenue that no single customer owns; with the rows it adds up to the report total. */
  unattributedNgnMinor: string | null;
};

type ReportGroup = "customer" | "capability" | "provider" | "model" | "budget_category";
type OperatingCostReport = {
  from: string;
  until: string;
  asOf: string;
  totals: CostTotals;
  groups: Array<{ group: ReportGroup; key: string | null } & CostTotals>;
  reservations: { reservedNgnMinor: string | null; held: number; unpriced: number };
  meteringGaps: number;
  unpricedUsage: Array<{ provider: string; unit: string; quantity: string | null; count: number }>;
  budgetTargets: Array<{
    category: string | null; capability: string | null; provider: string | null; period: "day" | "month";
    softNgnMinor: string | null; hardNgnMinor: string | null;
  }>;
  customers: CustomerRevenue;
  economics: {
    revenueTasksWithoutCost: number;
    completions: number;
    completedTasksWithCost: number;
    recognisedRevenueNgnMinor: string | null;
    tasksWithRevenue: number;
    tasksMissingRevenue: number;
    contributionNgnMinor: string | null;
    marginPercent: string | null;
    costPerSuccessfulOutcomeNgnMinor: string | null;
    medianSuccessfulOutcomeNgnMinor: string | null;
    p95SuccessfulOutcomeNgnMinor: string | null;
  };
};

const totalsSql = `
  count(*)::int AS "eventCount",
  sum(ngn_minor)::text AS "ngnMinor",
  (sum(ngn_minor) FILTER (WHERE state='actual'))::text AS "actualNgnMinor",
  (sum(ngn_minor) FILTER (WHERE state='estimated'))::text AS "estimatedNgnMinor",
  (sum(ngn_minor) FILTER (WHERE state='adjusted'))::text AS "adjustedNgnMinor",
  (sum(ngn_minor) FILTER (WHERE disposition='direct'))::text AS "directNgnMinor",
  (sum(ngn_minor) FILTER (WHERE disposition='allocated'))::text AS "allocatedNgnMinor",
  (sum(ngn_minor) FILTER (WHERE disposition='overhead'))::text AS "overheadNgnMinor",
  (sum(ngn_minor) FILTER (WHERE outcome='failure'))::text AS "failureNgnMinor",
  (sum(ngn_minor) FILTER (WHERE retry))::text AS "retryNgnMinor",
  sum(avoided_ngn_minor)::text AS "avoidedNgnMinor",
  count(*) FILTER (WHERE state='actual')::int AS actual,
  count(*) FILTER (WHERE state='estimated')::int AS estimated,
  count(*) FILTER (WHERE state='adjusted')::int AS adjusted,
  count(*) FILTER (WHERE state='missing')::int AS missing,
  count(*) FILTER (WHERE state='pending')::int AS pending,
  count(*) FILTER (WHERE amount_minor IS NOT NULL AND ngn_minor IS NULL)::int AS "missingFx"`;

export function readOperatingCostReport(db: AppDatabase, input: Window & {
  actorUserId: string; workspaceId: string; capability?: string; correlationId?: string;
}) {
  const asOf = input.asOf ?? new Date();
  const iso = asOf.toISOString();
  const from = input.period === "custom" ? input.from.toISOString()
    : input.period === "today" ? `${iso.slice(0, 10)}T00:00:00.000Z` : `${iso.slice(0, 7)}-01T00:00:00.000Z`;
  const until = input.period === "custom" ? input.until.toISOString() : iso;
  if (from > until || until > iso) throw new Error("Invalid operating cost report window.");
  return db.transaction(async (tx) => {
    await tx.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const { workspaceId, environment } = await resolveNeoCoreTenantContext(tx, {
      actorUserId: input.actorUserId, workspaceId: input.workspaceId, permission: "workspace.view_audit",
      scope: { type: "workspace", ref: input.workspaceId },
    });
    const report = await tx.queryOne<Omit<OperatingCostReport, "from" | "until" | "asOf">>(`
      WITH RECURSIVE shared AS MATERIALIZED (
        SELECT DISTINCT coalesce(b.corrects_id,b.id) AS root_id FROM neo_cost_allocation_shares s
        JOIN neo_cost_allocation_versions v ON v.id=s.version_id JOIN neo_cost_events b ON b.id=v.event_id
        WHERE s.workspace_id=$1
      ), revisions AS (
        -- A line keeps its owner and time across revisions, so both branches return every revision as of the cutoff.
        SELECT e.*, coalesce(e.corrects_id,e.id) AS root_id FROM neo_cost_events e
        WHERE e.scope_key='workspace:' || $1 AND e.environment=$2
          AND e.occurred_at >= $3 AND e.occurred_at < $4 AND e.recorded_at <= $5
        UNION ALL
        SELECT e.*, s.root_id FROM shared s JOIN neo_cost_events e ON coalesce(e.corrects_id,e.id)=s.root_id
        WHERE e.workspace_id IS DISTINCT FROM $1 AND e.disposition='overhead' AND e.environment=$2
          AND e.occurred_at >= $3 AND e.occurred_at < $4 AND e.recorded_at <= $5
      ), current AS MATERIALIZED (
        -- The latest revision is chosen before filtering, so a superseded one never stands in for it. An anti-join
        -- on the base table also keeps the row estimate realistic; DISTINCT ON here led to quadratic joins.
        SELECT e.* FROM revisions e WHERE NOT EXISTS (
          SELECT 1 FROM neo_cost_events newer WHERE newer.corrects_id=e.root_id AND newer.revision>e.revision AND newer.recorded_at <= $5
        ) AND ($6::text IS NULL OR e.capability=$6) AND ($7::text IS NULL OR e.correlation_id=$7)
      ), allocated AS MATERIALIZED (
        SELECT e.id,s.workspace_id,s.participant_id,s.task_id,
          neo_cost_weighted_share(e.amount_minor,s.weight,v.total_weight) AS amount_minor,
          neo_cost_weighted_share(e.ngn_minor,s.weight,v.total_weight) AS ngn_minor
        FROM current e
        JOIN LATERAL (SELECT v.id,v.total_weight FROM neo_cost_allocation_versions v
          JOIN neo_cost_events b ON b.id=v.event_id AND coalesce(b.corrects_id,b.id)=e.root_id
          WHERE b.revision<=e.revision AND v.recorded_at <= $5
          ORDER BY b.revision DESC,v.version DESC LIMIT 1) v ON true
        JOIN neo_cost_allocation_shares s ON s.version_id=v.id
        WHERE e.disposition='overhead'
      ), spend AS MATERIALIZED (
        SELECT e.participant_id,e.task_id,e.capability,e.budget_category,e.provider,e.model,e.state,e.outcome,e.retry,e.disposition,
          e.unit,e.quantity,e.avoided_ngn_minor,
          e.amount_minor - coalesce(a.amount,0) AS amount_minor,e.ngn_minor - coalesce(a.ngn,0) AS ngn_minor
        FROM current e LEFT JOIN (
          SELECT id,sum(amount_minor) AS amount,sum(ngn_minor) AS ngn FROM allocated GROUP BY id
        ) a ON a.id=e.id WHERE e.workspace_id=$1
        UNION ALL
        SELECT a.participant_id,a.task_id,e.capability,e.budget_category,e.provider,e.model,e.state,e.outcome,e.retry,
          'allocated',e.unit,NULL,NULL,a.amount_minor,a.ngn_minor FROM allocated a JOIN current e ON e.id=a.id WHERE a.workspace_id=$1
      ), totals AS (SELECT ${totalsSql} FROM spend),
      grouped AS (
        SELECT dimension."group",dimension.key,${totalsSql} FROM spend
        CROSS JOIN LATERAL (VALUES ('customer',CASE WHEN participant_id IS NOT NULL THEN encode(sha256(convert_to(jsonb_build_array($1::text,participant_id)::text,'UTF8')),'hex') END),('capability',capability),
          ('provider',provider),('model',nullif(model,'')),('budget_category',budget_category)) dimension("group",key)
        WHERE dimension.key IS NOT NULL GROUP BY dimension."group",dimension.key
      ), task_roots AS (
        SELECT id,id AS root_id FROM neo_tasks WHERE tenant_id=$1 AND parent_id IS NULL
        UNION ALL SELECT child.id,parent.root_id FROM neo_tasks child JOIN task_roots parent ON child.parent_id=parent.id
        WHERE child.tenant_id=$1
      ), completed AS (
        SELECT DISTINCT t.root_id AS id FROM task_roots t JOIN neo_task_events ev ON ev.task_id=t.id
        WHERE t.id=t.root_id AND ev.to_state='completed' AND ev.operation='complete'
          AND ev.occurred_at >= $3 AND ev.occurred_at < $4 AND ev.recorded_at <= $5
          AND (($6::text IS NULL AND $7::text IS NULL) OR t.root_id IN (
            SELECT linked.root_id FROM spend s JOIN task_roots linked ON linked.id=s.task_id))
      ), task_costs AS (
        SELECT t.root_id AS id, CASE WHEN bool_and(s.ngn_minor IS NOT NULL) THEN sum(s.ngn_minor) END AS amount
        FROM spend s JOIN task_roots t ON t.id=s.task_id GROUP BY t.root_id
      ), originals AS (
        SELECT t.root_id AS task_id,j.id,j.occurred_at::timestamptz AS recognised_at
        FROM task_roots t JOIN financial_journal_transactions j ON j.source_type='neo_task' AND j.source_id=t.id
        WHERE j.reversal_of_transaction_id IS NULL AND j.created_at::timestamptz <= $5
          AND $6::text IS NULL AND $7::text IS NULL
      ), ledger_refs AS (
        SELECT task_id,id FROM originals WHERE recognised_at >= $3 AND recognised_at < $4
        UNION ALL SELECT o.task_id,r.id FROM originals o JOIN financial_journal_transactions r ON r.reversal_of_transaction_id=o.id
        WHERE r.occurred_at::timestamptz >= $3 AND r.occurred_at::timestamptz < $4 AND r.created_at::timestamptz <= $5
      ), revenue AS (
        SELECT refs.task_id,
          CASE WHEN bool_and(a.currency='NGN') THEN sum(CASE WHEN e.direction='credit' THEN e.amount::numeric ELSE -e.amount::numeric END) END AS amount
        FROM ledger_refs refs JOIN financial_journal_entries e ON e.journal_transaction_id=refs.id
        JOIN financial_accounts a ON e.account_id=a.id
        WHERE a.owner_type='platform' AND a.owner_id='neo' AND a.account_class='revenue' GROUP BY refs.task_id
      ), latest_task_shares AS (
        SELECT DISTINCT ON (s.root_id) v.id FROM shared s
        JOIN neo_cost_events b ON coalesce(b.corrects_id,b.id)=s.root_id AND b.environment=$2 AND b.recorded_at <= $5
        JOIN neo_cost_allocation_versions v ON v.event_id=b.id AND v.recorded_at <= $5
        ORDER BY s.root_id,b.revision DESC,v.version DESC
      ), task_lines AS (
        -- Every cost line a task has had up to the cutoff, direct or allocated, whatever window it fell in.
        SELECT t.root_id,e.participant_id FROM neo_cost_events e JOIN task_roots t ON t.id=e.task_id
        WHERE e.workspace_id=$1 AND e.environment=$2 AND e.recorded_at <= $5
        UNION ALL
        SELECT t.root_id,s.participant_id FROM latest_task_shares l
        JOIN neo_cost_allocation_shares s ON s.version_id=l.id AND s.workspace_id=$1
        JOIN task_roots t ON t.id=s.task_id
      ), attribution AS (
        -- An untagged line beside a customer's makes the owner as uncertain as two customers do.
        SELECT root_id AS task_id,count(DISTINCT participant_id)
          + (count(DISTINCT participant_id) > 0 AND bool_or(participant_id IS NULL))::int AS owners,
          min(participant_id) AS participant_id
        FROM task_lines GROUP BY root_id
      ), attributed_revenue AS (
        SELECT CASE WHEN a.owners=1 THEN a.participant_id END AS participant_id,sum(r.amount) AS amount
        FROM revenue r LEFT JOIN attribution a ON a.task_id=r.task_id GROUP BY 1
      ), customers AS (
        SELECT
          coalesce((SELECT jsonb_agg(jsonb_build_object(
            'customerRef',encode(sha256(convert_to(jsonb_build_array($1::text,participant_id)::text,'UTF8')),'hex'),
            'revenueNgnMinor',amount::text) ORDER BY participant_id)
            FROM attributed_revenue WHERE participant_id IS NOT NULL AND amount IS NOT NULL),'[]'::jsonb) AS rows,
          (SELECT count(*)::int FROM attribution WHERE owners>1) AS "ambiguousTasks",
          (SELECT count(*)::int FROM attribution WHERE owners=0) AS "untaggedTaskCosts",
          (SELECT amount::text FROM attributed_revenue WHERE participant_id IS NULL) AS "unattributedNgnMinor"
      ), uncosted AS (
        SELECT count(*)::int AS count FROM revenue r
        WHERE r.amount > 0 AND NOT EXISTS (SELECT 1 FROM attribution a WHERE a.task_id=r.task_id)
      ), cohort AS (
        SELECT id FROM completed UNION SELECT id FROM task_costs UNION SELECT task_id FROM revenue
      ), gaps AS (
        SELECT count(*)::int AS count,count(*) FILTER (WHERE g.resolved_at IS NULL OR g.resolved_at > $5)::int AS unresolved
        FROM neo_cost_metering_gaps g WHERE g.workspace_id=$1
          AND g.occurred_at >= $3 AND g.occurred_at < $4 AND g.recorded_at <= $5
          AND ($6::text IS NULL OR g.capability=$6) AND ($7::text IS NULL OR g.correlation_id=$7)
      ), ranked AS (
        SELECT t.amount,row_number() OVER (ORDER BY t.amount) AS rank,count(*) OVER () AS n FROM completed c
        JOIN task_costs t ON t.id=c.id WHERE t.amount IS NOT NULL
      ), outcomes AS (
        SELECT (SELECT count(*)::int FROM completed) AS completed_count, count(*)::int AS priced_count,
          (avg(amount) FILTER (WHERE rank IN ((n+1)/2,(n+2)/2)))::text AS median,
          (min(amount) FILTER (WHERE rank >= (95*n+99)/100))::text AS p95 FROM ranked
      ), earnings AS (
        SELECT sum(r.amount) AS revenue,count(r.amount)::int AS covered,count(*) FILTER (WHERE r.amount IS NULL)::int AS missing
        FROM cohort c LEFT JOIN revenue r ON r.task_id=c.id
      ), economics AS (
        SELECT o.completed_count AS completions,o.priced_count AS "completedTasksWithCost",
          f.revenue::text AS "recognisedRevenueNgnMinor",f.covered AS "tasksWithRevenue",f.missing AS "tasksMissingRevenue",
          u.count AS "revenueTasksWithoutCost",
          CASE WHEN f.missing=0 AND u.count=0 AND t.missing+t.pending+t."missingFx"+g.unresolved=0
            THEN (f.revenue-t."ngnMinor"::numeric)::text END AS "contributionNgnMinor",
          CASE WHEN f.missing=0 AND u.count=0 AND t.missing+t.pending+t."missingFx"+g.unresolved=0 AND f.revenue>0
            THEN round((f.revenue-t."ngnMinor"::numeric)*100/f.revenue, 6)::text END AS "marginPercent",
          CASE WHEN t.missing+t.pending+t."missingFx"+g.unresolved=0
            THEN round(t."ngnMinor"::numeric/nullif(o.completed_count,0), 18)::text END AS "costPerSuccessfulOutcomeNgnMinor",
          o.median AS "medianSuccessfulOutcomeNgnMinor",o.p95 AS "p95SuccessfulOutcomeNgnMinor"
        FROM outcomes o CROSS JOIN earnings f CROSS JOIN totals t CROSS JOIN gaps g CROSS JOIN uncosted u
      )
      , reservations AS (
        SELECT sum(r.reserved_ngn_minor)::text AS "reservedNgnMinor",count(*)::int AS held,
          count(*) FILTER (WHERE r.reserved_ngn_minor IS NULL)::int AS unpriced
        FROM neo_cost_reservations r WHERE r.workspace_id=$1 AND r.environment=$2 AND r.reserved_at IS NOT NULL
          AND r.occurred_at < $4 AND (r.settled_at IS NULL OR r.settled_at > $5)
          AND ($6::text IS NULL OR r.capability=$6) AND ($7::text IS NULL OR r.correlation_id=$7)
      ), unpriced AS (
        SELECT provider,unit,sum(quantity)::text AS quantity,count(*)::int AS count
        FROM spend WHERE ngn_minor IS NULL GROUP BY provider,unit
      ), target_versions AS (
        SELECT DISTINCT ON (task_id,participant_id,budget_category,capability,provider,period)
          budget_category AS category,capability,provider,period,expires_at,
          soft_ngn_minor::text AS "softNgnMinor",hard_ngn_minor::text AS "hardNgnMinor"
        FROM neo_cost_budget_limits WHERE workspace_id=$1 AND environment=$2 AND effective_at <= $5
          AND ($6::text IS NULL OR capability IS NULL OR capability=$6)
        ORDER BY task_id,participant_id,budget_category,capability,provider,period,effective_at DESC
      )
      SELECT to_jsonb(totals) AS totals,to_jsonb(economics) AS economics,to_jsonb(reservations) AS reservations,to_jsonb(customers) AS customers,gaps.count AS "meteringGaps",
        coalesce((SELECT jsonb_agg(g ORDER BY g."group",g.key) FROM grouped g),'[]'::jsonb) AS groups,
        coalesce((SELECT jsonb_agg(u ORDER BY u.provider,u.unit) FROM unpriced u),'[]'::jsonb) AS "unpricedUsage",
        coalesce((SELECT jsonb_agg(to_jsonb(p) - 'expires_at') FROM target_versions p
          WHERE (p.expires_at IS NULL OR p.expires_at>$5) AND (p."softNgnMinor" IS NOT NULL OR p."hardNgnMinor" IS NOT NULL)),'[]'::jsonb) AS "budgetTargets"
      FROM totals,economics,reservations,gaps,customers`,
    [workspaceId, environment, from, until, iso, input.capability ?? null, input.correlationId ?? null]);
    return { from, until, asOf: iso, ...report! };
  }, { requireTopLevel: true });
}
