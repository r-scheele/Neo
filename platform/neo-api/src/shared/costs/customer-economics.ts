import { resolveNeoCoreTenantContext } from "../../neo-core/tenant-isolation";
import type { AppDatabase } from "../db";

export type CostWindow =
  | { period: "today" | "month"; asOf?: Date }
  | { period: "custom"; from: Date; until: Date; asOf?: Date };

export type CustomerEconomicsRow = {
  /** Opaque, workspace-scoped reference; never a participant id. */
  customerRef: string;
  costNgnMinor: string | null;
  revenueNgnMinor: string | null;
  /** revenue - cost, only when both figures are priced and attributed. */
  contributionNgnMinor: string | null;
  negativeContribution: boolean;
  unpricedCostEvents: number;
};

// The window and revision/allocation/spend/revenue CTEs below must stay aligned with
// readOperatingCostReport in reports.ts so the per-customer cost and revenue totals
// reconcile with the dashboard's overall figures. Customer references use the same
// sha256(workspaceId, participant_id) hash the report exposes.
export function readCustomerEconomics(db: AppDatabase, input: CostWindow & {
  actorUserId: string; workspaceId: string;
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
    const rows = await tx.query<CustomerEconomicsRow>(`
      WITH RECURSIVE revisions AS MATERIALIZED (
        SELECT e.*, coalesce(e.corrects_id,e.id) AS root_id FROM neo_cost_events e WHERE e.environment=$2
          AND e.occurred_at >= $3 AND e.occurred_at < $4 AND e.recorded_at <= $5
          AND (e.workspace_id=$1 OR (e.disposition='overhead' AND EXISTS (
            SELECT 1 FROM neo_cost_allocation_versions v JOIN neo_cost_allocation_shares s ON s.version_id=v.id
            JOIN neo_cost_events b ON b.id=v.event_id
            WHERE coalesce(b.corrects_id,b.id)=coalesce(e.corrects_id,e.id) AND s.workspace_id=$1)))
      ), current AS (
        SELECT DISTINCT ON (root_id) * FROM revisions e
        WHERE NOT EXISTS (
          SELECT 1 FROM neo_cost_events newer WHERE newer.corrects_id=e.root_id AND newer.revision>e.revision AND newer.recorded_at <= $5
        ) ORDER BY root_id,revision DESC
      ), allocated AS MATERIALIZED (
        SELECT e.id,s.workspace_id,s.participant_id,s.task_id,
          neo_cost_weighted_share(e.ngn_minor,s.weight,v.total_weight) AS ngn_minor
        FROM current e
        JOIN LATERAL (SELECT v.id,v.total_weight FROM neo_cost_allocation_versions v
          JOIN neo_cost_events b ON b.id=v.event_id AND coalesce(b.corrects_id,b.id)=e.root_id
          WHERE b.revision<=e.revision AND v.recorded_at <= $5
          ORDER BY b.revision DESC,v.version DESC LIMIT 1) v ON true
        JOIN neo_cost_allocation_shares s ON s.version_id=v.id
      ), spend AS MATERIALIZED (
        SELECT e.participant_id,e.task_id, e.ngn_minor - coalesce(a.ngn,0) AS ngn_minor
        FROM current e LEFT JOIN LATERAL (
          SELECT sum(ngn_minor) AS ngn FROM allocated a WHERE a.id=e.id
        ) a ON true WHERE e.workspace_id=$1
        UNION ALL
        SELECT a.participant_id,a.task_id,a.ngn_minor FROM allocated a JOIN current e ON e.id=a.id WHERE a.workspace_id=$1
      ), task_roots AS (
        SELECT id,id AS root_id FROM neo_tasks WHERE tenant_id=$1 AND parent_id IS NULL
        UNION ALL SELECT child.id,parent.root_id FROM neo_tasks child JOIN task_roots parent ON child.parent_id=parent.id
        WHERE child.tenant_id=$1
      ), originals AS (
        SELECT t.root_id AS task_id,j.id,j.occurred_at::timestamptz AS recognised_at
        FROM task_roots t JOIN financial_journal_transactions j ON j.source_type='neo_task' AND j.source_id=t.id
        WHERE j.reversal_of_transaction_id IS NULL AND j.created_at::timestamptz <= $5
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
      ), customer_spend AS (
        SELECT participant_id,sum(ngn_minor) AS cost,count(*) FILTER (WHERE ngn_minor IS NULL)::int AS unpriced
        FROM spend WHERE participant_id IS NOT NULL GROUP BY participant_id
      ), customer_revenue AS (
        SELECT c.participant_id,sum(r.amount) AS amount
        FROM (SELECT DISTINCT s.participant_id,tr.root_id FROM spend s
              JOIN task_roots tr ON tr.id=s.task_id
              WHERE s.participant_id IS NOT NULL AND s.task_id IS NOT NULL) c
        JOIN revenue r ON r.task_id=c.root_id
        GROUP BY c.participant_id
      )
      SELECT encode(sha256(convert_to(jsonb_build_array($1::text,c.participant_id)::text,'UTF8')),'hex') AS "customerRef",
        c.cost::text AS "costNgnMinor",r.amount::text AS "revenueNgnMinor",
        CASE WHEN r.amount IS NOT NULL AND c.cost IS NOT NULL THEN (r.amount-c.cost)::text END AS "contributionNgnMinor",
        (r.amount IS NOT NULL AND c.cost IS NOT NULL AND r.amount < c.cost) AS "negativeContribution",
        c.unpriced AS "unpricedCostEvents"
      FROM customer_spend c LEFT JOIN customer_revenue r ON r.participant_id=c.participant_id
      ORDER BY "customerRef"`,
    [workspaceId, environment, from, until, iso]);
    return rows;
  }, { requireTopLevel: true });
}
