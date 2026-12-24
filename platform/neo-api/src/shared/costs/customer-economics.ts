import { resolveNeoCoreTenantContext } from "../../neo-core/tenant-isolation";
import type { AppDatabase } from "../db";

export type CostWindow =
  | { period: "today" | "month"; asOf?: Date }
  | { period: "custom"; from: Date; until: Date; asOf?: Date };

export type CustomerRevenueRow = {
  /** Opaque, workspace-scoped reference; never a participant id. */
  customerRef: string;
  revenueNgnMinor: string;
};

export type CustomerRevenue = {
  rows: CustomerRevenueRow[];
  /** Root tasks whose cost is attributed to more than one participant. */
  ambiguousTasks: number;
  /** Root tasks that have cost events but no participant attribution at all. */
  untaggedTaskCosts: number;
};

// Lightweight per-customer revenue attribution. Cost is intentionally NOT
// recomputed here: the report's `groups` (group = "customer") is the authoritative
// per-customer cost, so the dashboard joins this result against it. Revenue is
// attributed to a task's single owner; a task whose cost is split across multiple
// participants (or has no participant) is excluded and counted so the dashboard can
// show "not available" instead of a figure that does not reconcile with the report.
export function readCustomerRevenue(db: AppDatabase, input: CostWindow & {
  actorUserId: string; workspaceId: string;
}): Promise<CustomerRevenue> {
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
    const result = await tx.queryOne<{ rows: CustomerRevenueRow[]; ambiguousTasks: number; untaggedTaskCosts: number }>(`
      WITH RECURSIVE task_roots AS (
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
      ), participants AS (
        SELECT tr.root_id,e.participant_id
        FROM neo_cost_events e JOIN task_roots tr ON tr.id=e.task_id
        WHERE e.environment=$2 AND e.workspace_id=$1 AND e.task_id IS NOT NULL AND e.participant_id IS NOT NULL
        GROUP BY tr.root_id,e.participant_id
      ), owners AS (
        SELECT root_id,count(*) AS owner_count,min(participant_id) AS participant_id FROM participants GROUP BY root_id
      ), costed AS (
        SELECT tr.root_id FROM neo_cost_events e JOIN task_roots tr ON tr.id=e.task_id
        WHERE e.environment=$2 AND e.workspace_id=$1 AND e.task_id IS NOT NULL GROUP BY tr.root_id
      ), attribution AS (
        SELECT c.root_id AS task_id,
          CASE WHEN o.owner_count=1 THEN o.participant_id END AS participant_id,
          o.owner_count=1 AS attributable,
          o.owner_count IS NULL AS untagged,
          o.owner_count>1 AS ambiguous
        FROM costed c LEFT JOIN owners o ON o.root_id=c.root_id
      ), customer_revenue AS (
        SELECT a.participant_id,sum(r.amount) AS amount
        FROM attribution a JOIN revenue r ON r.task_id=a.task_id WHERE a.attributable GROUP BY a.participant_id
      ), flags AS (
        SELECT
          (SELECT count(*)::int FROM attribution WHERE ambiguous) AS ambiguous_count,
          (SELECT count(*)::int FROM attribution WHERE untagged) AS untagged_count
      )
      SELECT
        coalesce((SELECT jsonb_agg(jsonb_build_object(
          'customerRef', encode(sha256(convert_to(jsonb_build_array($1::text,cr.participant_id)::text,'UTF8')),'hex'),
          'revenueNgnMinor', cr.amount::text) ORDER BY cr.participant_id) FROM customer_revenue cr), '[]'::jsonb) AS rows,
        flags.ambiguous_count AS "ambiguousTasks", flags.untagged_count AS "untaggedTaskCosts"
      FROM flags`,
    [workspaceId, environment, from, until, iso]);
    return {
      rows: result?.rows ?? [],
      ambiguousTasks: result?.ambiguousTasks ?? 0,
      untaggedTaskCosts: result?.untaggedTaskCosts ?? 0,
    };
  }, { requireTopLevel: true });
}
