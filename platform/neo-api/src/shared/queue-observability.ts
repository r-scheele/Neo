import type { AppDatabase } from "./db";
import { bounded, finiteDuration, QUEUE_CAPABILITIES, queueFailureClass } from "./observability";
import { isExecutionTraceId } from "./request-correlation";

const QUEUE_STATES = ["pending", "processing", "retry", "reconciling", "completed", "dead_letter", "cancelled"] as const;
const TRACE_CODES = [
  "queue.received", "queue.queued", "queue.claimed", "queue.attempted", "queue.completed",
  "queue.retry_scheduled", "queue.reconciling", "queue.dead_letter", "queue.deferred",
  "queue.replayed", "queue.reconciled", "provider.result",
] as const;

type TraceRow = {
  code: string;
  kind: string;
  stage: string;
  outcome: string;
  status: string | null;
  attempts: number | null;
  duration_ms: number | null;
  occurred_at: string;
  capability: string | null;
};

// The HTTP caller authorizes the platform scope; workspace callers use the
// membership-checked service. Legacy metadata never passes through this projection.
export async function readQueueTrace(db: AppDatabase, tenantId: string, traceId: string) {
  if (!isExecutionTraceId(traceId)) return undefined;
  const rows = await db.query<TraceRow>(
    `SELECT code, kind, stage, outcome, status, attempts, duration_ms, occurred_at, capability FROM (
       SELECT code, source_type AS kind, stage, outcome, metadata_json::jsonb->>'status' AS status,
         CASE WHEN jsonb_typeof(metadata_json::jsonb->'attempts') = 'number'
           THEN (metadata_json::jsonb->>'attempts')::numeric END AS attempts,
         duration_ms, occurred_at, metadata_json::jsonb->>'capability' AS capability, id AS tie
       FROM platform_lifecycle_events
       WHERE tenant_id = $1 AND trace_id = $2 AND source_type IN ('inbox_event', 'outbox_command')
         AND code = ANY($3::text[])
       UNION ALL
       SELECT 'provider.result', 'outbox_command', 'provider',
         CASE receipt.status WHEN 'delivered' THEN 'completed' WHEN 'opted_out' THEN 'blocked' ELSE 'failed' END,
         NULL, NULL, NULL, receipt.recorded_at, 'messaging', message.id
       FROM outbox_commands command
       JOIN neo_application_messages message ON message.workspace_id = command.tenant_id AND message.outbox_id = command.id
       JOIN neo_application_message_delivery_events receipt
         ON receipt.workspace_id = message.workspace_id AND receipt.message_id = message.id
       WHERE command.tenant_id = $1 AND command.trace_id = $2 AND command.privacy_erased_at IS NULL
     ) events ORDER BY occurred_at, array_position($3::text[], code), tie LIMIT 201`,
    [tenantId, traceId, TRACE_CODES],
  );
  if (!rows.length) return undefined;
  return {
    traceId,
    truncated: rows.length > 200,
    stages: rows.slice(0, 200).map((row) => ({
      code: bounded(row.code, TRACE_CODES),
      kind: bounded(row.kind, ["inbox_event", "outbox_command"]),
      stage: bounded(row.stage, ["queue", "provider", "replay"]),
      outcome: bounded(row.outcome, ["started", "completed", "blocked", "failed"]),
      status: row.status === null ? undefined : bounded(row.status, QUEUE_STATES),
      attempt: finiteDuration(row.attempts === null ? undefined : Number(row.attempts)),
      durationMs: finiteDuration(row.duration_ms),
      occurredAt: new Date(row.occurred_at).toISOString(),
      capability: row.capability === null ? undefined : bounded(row.capability, QUEUE_CAPABILITIES),
      failureClass: ["queue.retry_scheduled", "queue.dead_letter", "queue.reconciling"].includes(row.code)
        ? queueFailureClass(row.code) : undefined,
    })),
  };
}

export async function checkpointQueueWorker(db: AppDatabase, instanceId: string, role: "all" | "worker", now: string) {
  await db.execute(
    `WITH pruned AS (DELETE FROM neo_worker_checkpoints WHERE checked_at < $3::timestamptz - INTERVAL '7 days')
     INSERT INTO neo_worker_checkpoints (instance_id, role, checked_at) VALUES ($1, $2, $3)
     ON CONFLICT (instance_id) DO UPDATE SET checked_at = GREATEST(neo_worker_checkpoints.checked_at, EXCLUDED.checked_at)`,
    [instanceId, role, now],
  );
}

export async function queueOperationsHealth(db: AppDatabase, environment: string, now = new Date().toISOString()) {
  const age = (at: string | null) => at ? Math.max(0, Date.parse(now) - Date.parse(at)) : undefined;
  const queues = await db.query<{
    kind: "inbox" | "outbox"; status: string; depth: number; due: number; expired: number;
    oldest: string | null; oldest_reconciliation: string | null;
  }>(`SELECT kind, status, COUNT(*) AS depth,
          COUNT(*) FILTER (WHERE status IN ('pending','retry') AND next_attempt_at <= $1) AS due,
          COUNT(*) FILTER (WHERE status = 'processing' AND lease_expires_at <= $1) AS expired,
          MIN(created_at) FILTER (WHERE status NOT IN ('completed','dead_letter','cancelled')) AS oldest,
          MIN(updated_at) FILTER (WHERE status = 'reconciling') AS oldest_reconciliation
       FROM (
         SELECT 'inbox' AS kind, status, next_attempt_at, lease_expires_at, created_at, updated_at FROM inbox_events
         UNION ALL
         SELECT 'outbox', status, next_attempt_at, lease_expires_at, created_at, updated_at FROM outbox_commands
       ) jobs GROUP BY kind, status ORDER BY kind, status`, [now]);
  const workers = await db.query<{ role: "all" | "worker"; ready: number; stale: number; last_checkpoint_at: Date }>(
    `SELECT role, COUNT(*) FILTER (WHERE checked_at > $1::timestamptz - INTERVAL '30 seconds') AS ready,
       COUNT(*) FILTER (WHERE checked_at <= $1::timestamptz - INTERVAL '30 seconds') AS stale,
       MAX(checked_at) AS last_checkpoint_at FROM neo_worker_checkpoints
       WHERE checked_at >= $1::timestamptz - INTERVAL '7 days' GROUP BY role ORDER BY role`, [now],
  );
  const providers = await db.query<{ capability: string; outcome: string; count: number; mean_ms: number; last_at: string }>(
    `WITH results AS (
       SELECT CASE WHEN metadata_json::jsonb->>'capability' = ANY($2::text[])
         THEN metadata_json::jsonb->>'capability' ELSE 'other' END AS capability,
         CASE code WHEN 'queue.completed' THEN 'succeeded' WHEN 'queue.reconciling' THEN 'uncertain'
           WHEN 'queue.retry_scheduled' THEN 'retryable' ELSE 'failed' END AS outcome,
         duration_ms, occurred_at
       FROM platform_lifecycle_events
       WHERE source_type = 'outbox_command' AND duration_ms IS NOT NULL
         AND code IN ('queue.completed','queue.reconciling','queue.retry_scheduled','queue.dead_letter')
         AND occurred_at >= $1 AND occurred_at <= $3
     )
     SELECT capability, outcome, COUNT(*) AS count, ROUND(AVG(duration_ms))::integer AS mean_ms,
       MAX(occurred_at) AS last_at FROM results GROUP BY capability, outcome ORDER BY capability, outcome`,
    [new Date(Date.parse(now) - 3_600_000).toISOString(), QUEUE_CAPABILITIES, now],
  );
  return {
    environment: bounded(environment, ["test", "local", "staging", "production"]),
    queues: queues.map((row) => ({
      kind: row.kind, status: bounded(row.status, QUEUE_STATES), depth: row.depth, due: row.due,
      expiredLeases: row.expired, oldestAgeMs: age(row.oldest), reconciliationAgeMs: age(row.oldest_reconciliation),
    })),
    workers: workers.map((row) => ({ role: row.role, ready: row.ready, stale: row.stale, lastCheckpointAt: row.last_checkpoint_at })),
    providers: providers.map((row) => ({
      capability: row.capability, outcome: row.outcome, count: row.count, meanMs: row.mean_ms, lastAt: row.last_at,
    })),
  };
}
