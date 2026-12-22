import type { AppDatabase } from "./db";
import { queueSnapshot } from "./durable-queue";
import { bounded, queueCapability, withProviderObserver, type Observability, type ProviderAttempt } from "./observability";
import { isExecutionTraceId } from "./request-correlation";

const QUEUE_STATES = ["pending", "processing", "retry", "reconciling", "completed", "dead_letter", "cancelled"] as const;
const TRACE_LIMIT = 200;

export function validQueueTraceLookup(value: string) {
  return value.length > 0 && value.length <= 512 && value !== "[erased]" && !/[\x00-\x1f\x7f]/.test(value);
}

export async function readQueueTrace(db: AppDatabase, tenantId: string, traceId: string, options: { requireWorkspace?: boolean } = {}) {
  if (tenantId.length > 200 || !validQueueTraceLookup(traceId)) return undefined;
  return await boundedRead(db, async (tx) => {
    if (options.requireWorkspace && !await tx.queryOne("SELECT 1 FROM neo_workspaces WHERE id = $1", [tenantId])) return undefined;
    const rows = await tx.query<{
      kind: string; status: string; attempts: number | null; created_at: string; updated_at: string; command_type: string;
    }>(`WITH inbox AS (
         SELECT status, attempts, created_at, updated_at FROM inbox_events
         WHERE tenant_id = $1 AND privacy_erased_at IS NULL AND
           (trace_id = $2 OR (trace_id = '' AND id = $3)) ORDER BY created_at LIMIT $4
       ), outbox AS (
         SELECT id, status, attempts, created_at, updated_at, command_type FROM outbox_commands
         WHERE tenant_id = $1 AND privacy_erased_at IS NULL AND
           (trace_id = $2 OR (trace_id = '' AND id = $3)) ORDER BY created_at LIMIT $4
       ), receipts AS (
         SELECT receipt.status, receipt.recorded_at
         FROM outbox
         JOIN neo_application_messages message ON message.workspace_id = $1 AND message.outbox_id = outbox.id
         JOIN neo_application_message_delivery_events receipt
           ON receipt.workspace_id = message.workspace_id AND receipt.message_id = message.id
         ORDER BY receipt.recorded_at LIMIT $4
       )
       SELECT * FROM (
         SELECT 'inbox_event' AS kind, status, attempts, created_at, updated_at, '' AS command_type FROM inbox
         UNION ALL SELECT 'outbox_command', status, attempts, created_at, updated_at, command_type FROM outbox
         UNION ALL SELECT 'provider_result', status, NULL, recorded_at, recorded_at, 'neo_application_message' FROM receipts
       ) steps ORDER BY created_at, kind LIMIT $4`,
    [tenantId, traceId, isExecutionTraceId(traceId) ? traceId.slice(6) : null, TRACE_LIMIT + 1]);
    if (!rows.length) return undefined;
    return {
      traceId: isExecutionTraceId(traceId) ? traceId : undefined,
      truncated: rows.length > TRACE_LIMIT,
      stages: rows.slice(0, TRACE_LIMIT).map((row) => ({
        kind: row.kind,
        status: row.kind === "provider_result"
          ? bounded(row.status, ["delivered", "failed", "bounced", "opted_out"])
          : bounded(row.status, QUEUE_STATES),
        attempts: row.attempts ?? undefined,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        capability: row.command_type ? queueCapability(row.command_type) : undefined,
      })),
    };
  });
}

async function boundedRead<T>(db: AppDatabase, read: (tx: AppDatabase) => Promise<T>): Promise<T> {
  return await db.transaction(async (tx) => {
    await tx.execute("SET LOCAL statement_timeout = '1500ms'");
    await tx.execute("SET LOCAL lock_timeout = '250ms'");
    return await read(tx);
  });
}

const healthCache = new WeakMap<AppDatabase, { until: number; result: ReturnType<typeof readQueueHealth> }>();

export function queueOperationsHealth(db: AppDatabase, environment: string, now?: string) {
  if (now) return readQueueHealth(db, environment, now);
  const time = Date.now();
  const prior = healthCache.get(db);
  if (prior && prior.until > time) return prior.result;
  const result = readQueueHealth(db, environment, new Date(time).toISOString());
  healthCache.set(db, { until: time + 5_000, result });
  void result.catch(() => { if (healthCache.get(db)?.result === result) healthCache.delete(db); });
  return result;
}

async function readQueueHealth(db: AppDatabase, environment: string, now: string) {
  return await boundedRead(db, async (tx) => {
    const snapshot = await queueSnapshot(tx);
    const pressure = await tx.queryOne<{ inbox_expired: number; outbox_expired: number; oldest_reconciliation: string | null }>(
      `SELECT (SELECT COUNT(*) FROM inbox_events WHERE status = 'processing' AND lease_expires_at <= $1) AS inbox_expired,
         (SELECT COUNT(*) FROM outbox_commands WHERE status = 'processing' AND lease_expires_at <= $1) AS outbox_expired,
         (SELECT MIN(updated_at) FROM outbox_commands WHERE status = 'reconciling') AS oldest_reconciliation`, [now],
    );
    const workers = await tx.query<{ role: "all" | "worker"; ready: number; stale: number; last_checkpoint_at: Date }>(
      `SELECT role, COUNT(*) FILTER (WHERE checked_at > $1::timestamptz - INTERVAL '30 seconds') AS ready,
         COUNT(*) FILTER (WHERE checked_at <= $1::timestamptz - INTERVAL '30 seconds') AS stale,
         MAX(checked_at) AS last_checkpoint_at FROM neo_worker_checkpoints
         WHERE checked_at >= $1::timestamptz - INTERVAL '7 days' GROUP BY role ORDER BY role`, [now],
    );
    const providers = await tx.query<{ capability: string; outcome: string; count: number; mean_ms: number; last_at: Date }>(
      `SELECT capability, outcome, SUM(attempts)::integer AS count,
         ROUND(SUM(elapsed_ms) / SUM(attempts)::numeric)::integer AS mean_ms, MAX(minute) AS last_at
       FROM neo_provider_attempt_minutes
       WHERE environment = $1 AND minute >= date_trunc('minute', $2::timestamptz) - INTERVAL '59 minutes'
         AND minute <= $2::timestamptz GROUP BY capability, outcome ORDER BY capability, outcome`, [environment, now],
    );
    const age = (at?: string | null) => at ? Math.max(0, Date.parse(now) - Date.parse(at)) : undefined;
    return {
      environment: bounded(environment, ["test", "local", "staging", "production"]),
      queues: [snapshot.inbox, snapshot.outbox].flatMap((counts, index) => QUEUE_STATES
        .filter((status) => status in counts)
        .map((status) => ({
          kind: index === 0 ? "inbox" : "outbox", status, depth: counts[status],
          expiredLeases: status === "processing" ? (index === 0 ? pressure?.inbox_expired : pressure?.outbox_expired) : undefined,
        }))),
      oldestInboxAgeMs: age(snapshot.oldestInboxAt),
      oldestOutboxAgeMs: age(snapshot.oldestOutboxAt),
      reconciliationAgeMs: age(pressure?.oldest_reconciliation),
      workers: workers.map((row) => ({ role: row.role, ready: row.ready, stale: row.stale, lastCheckpointAt: row.last_checkpoint_at })),
      providers: providers.map((row) => ({
        capability: row.capability, outcome: row.outcome, count: row.count, meanMs: row.mean_ms, lastAt: row.last_at,
      })),
    };
  });
}

export function createQueueTelemetryWriter(db: AppDatabase, log: Observability["log"]) {
  const pool = db.openTelemetryPool?.();
  const pending: Array<{ sql: string; params: unknown[] }> = [];
  let active = false;
  let closed = false;
  let dropped = 0;

  function drop() {
    dropped++;
    // Emit outside the caller's stack. The counter itself is process-local.
    if (dropped === 1 || dropped % 100 === 0) {
      const count = dropped;
      queueMicrotask(() => { try { log({ event: "queue.telemetry_dropped", count }); } catch {} });
    }
  }
  pool?.on("error", drop);

  async function drain() {
    active = true;
    try {
      while (!closed && pending.length) {
        const next = pending.shift()!;
        try { await pool!.query(next.sql, next.params); } catch { drop(); }
      }
    } finally {
      active = false;
    }
  }

  function write(sql: string, params: unknown[]) {
    if (!pool || closed || pending.length >= 16) { drop(); return; }
    pending.push({ sql, params });
    if (!active) {
      active = true;
      queueMicrotask(() => { void drain(); });
    }
  }

  function provider(environment: string, attempt: ProviderAttempt) {
    write(`INSERT INTO neo_provider_attempt_minutes (environment, minute, capability, outcome, attempts, elapsed_ms)
      VALUES ($1, date_trunc('minute', $2::timestamptz), $3, $4, 1, $5)
      ON CONFLICT (environment, minute, capability, outcome) DO UPDATE
      SET attempts = neo_provider_attempt_minutes.attempts + 1,
          elapsed_ms = neo_provider_attempt_minutes.elapsed_ms + EXCLUDED.elapsed_ms`,
    [environment, attempt.at, attempt.capability, attempt.outcome, attempt.durationMs]);
  }

  return {
    checkpoint(instanceId: string, role: "all" | "worker", at: string) {
      write(`INSERT INTO neo_worker_checkpoints (instance_id, role, checked_at) VALUES ($1, $2, $3)
        ON CONFLICT (instance_id) DO UPDATE SET checked_at = GREATEST(neo_worker_checkpoints.checked_at, EXCLUDED.checked_at)`,
      [instanceId, role, at]);
    },
    async observePass<T>(environment: string, run: () => Promise<T>): Promise<T> {
      const attempts: ProviderAttempt[] = [];
      try {
        const result = await withProviderObserver((attempt) => {
          if (attempts.length < 16) attempts.push(attempt);
          else drop();
        }, run);
        for (const attempt of attempts) provider(environment, attempt);
        return result;
      } catch (error) {
        for (const _attempt of attempts) drop();
        throw error;
      }
    },
    prune(now: string) {
      write(`WITH expired AS (DELETE FROM neo_worker_checkpoints
        WHERE checked_at < $1::timestamptz - INTERVAL '7 days')
        DELETE FROM neo_provider_attempt_minutes WHERE minute < $1::timestamptz - INTERVAL '7 days'`, [now]);
    },
    dropped: () => dropped,
    async close() {
      closed = true;
      for (const _write of pending.splice(0)) drop();
      await pool?.end();
    },
  };
}
