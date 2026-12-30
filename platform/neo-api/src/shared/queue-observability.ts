import type { AppDatabase } from "./db";
import { queueSnapshot } from "./durable-queue";
import { bounded, queueCapability, withProviderObserver, type Observability, type ProviderAttempt } from "./observability";
import { withConversationLifecycleSink } from "./platform/domain-observability";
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
         WHERE tenant_id = $1 AND privacy_erased_at IS NULL AND trace_id <> '[erased]' AND
           (trace_id = $2 OR (trace_id = '' AND id = $3)) ORDER BY created_at LIMIT $4
       ), outbox AS (
         SELECT id, status, attempts, created_at, updated_at, command_type FROM outbox_commands
         WHERE tenant_id = $1 AND privacy_erased_at IS NULL AND trace_id <> '[erased]' AND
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

export function queueOperationsHealth(db: AppDatabase, environment: string, now?: string, tenants: readonly string[] = ["neo", "neo-homes"]) {
  if (now) return readQueueHealth(db, environment, now, tenants);
  const time = Date.now();
  const prior = healthCache.get(db);
  if (prior && prior.until > time) return prior.result;
  const result = readQueueHealth(db, environment, new Date(time).toISOString(), tenants);
  healthCache.set(db, { until: time + 5_000, result });
  return result;
}

async function healthPart<T>(db: AppDatabase, now: string, read: (tx: AppDatabase) => Promise<T>) {
  try {
    return { status: "ok" as const, asOf: now, data: await boundedRead(db, read) };
  } catch {
    return { status: "unavailable" as const, asOf: null, data: undefined };
  }
}

async function readQueueHealth(db: AppDatabase, environment: string, now: string, tenants: readonly string[]) {
  const age = (at?: string | null) => at ? Math.max(0, Date.parse(now) - Date.parse(at)) : undefined;
  const [queue, worker, provider] = await Promise.all([
    healthPart(db, now, async (tx) => {
      const snapshot = await queueSnapshot(tx);
      const pressure = await tx.queryOne<{ inbox_expired: number; outbox_expired: number; oldest_reconciliation: string | null }>(
        `SELECT (SELECT COUNT(*) FROM inbox_events WHERE status = 'processing' AND lease_expires_at <= $1) AS inbox_expired,
           (SELECT COUNT(*) FROM outbox_commands WHERE status = 'processing' AND lease_expires_at <= $1) AS outbox_expired,
           (SELECT MIN(updated_at) FROM outbox_commands WHERE status = 'reconciling') AS oldest_reconciliation`, [now],
      );
      const examples = await tx.query<{ tenant_id: string; trace_id: string; kind: string; status: string }>(
        `WITH examples AS (
          (SELECT 'inbox' AS kind, tenant_id, trace_id, status, created_at AS at FROM inbox_events
           WHERE status IN ('pending','retry','processing') AND privacy_erased_at IS NULL
             AND left(trace_id, 6) = 'trace_' AND (tenant_id = ANY($1::text[]) OR EXISTS (SELECT 1 FROM neo_workspaces WHERE id = tenant_id))
           ORDER BY created_at LIMIT 5)
          UNION ALL
          (SELECT 'outbox', tenant_id, trace_id, status, created_at FROM outbox_commands
           WHERE status IN ('pending','retry','processing','reconciling') AND privacy_erased_at IS NULL
             AND left(trace_id, 6) = 'trace_' AND (tenant_id = ANY($1::text[]) OR EXISTS (SELECT 1 FROM neo_workspaces WHERE id = tenant_id))
           ORDER BY created_at LIMIT 5)
          UNION ALL
          (SELECT 'inbox', tenant_id, trace_id, status, updated_at FROM inbox_events
           WHERE status = 'dead_letter' AND privacy_erased_at IS NULL
             AND left(trace_id, 6) = 'trace_' AND (tenant_id = ANY($1::text[]) OR EXISTS (SELECT 1 FROM neo_workspaces WHERE id = tenant_id))
           ORDER BY updated_at DESC LIMIT 5)
          UNION ALL
          (SELECT 'outbox', tenant_id, trace_id, status, updated_at FROM outbox_commands
           WHERE status = 'dead_letter' AND privacy_erased_at IS NULL
             AND left(trace_id, 6) = 'trace_' AND (tenant_id = ANY($1::text[]) OR EXISTS (SELECT 1 FROM neo_workspaces WHERE id = tenant_id))
           ORDER BY updated_at DESC LIMIT 5)
         )
         (SELECT kind, tenant_id, trace_id, status FROM examples WHERE status <> 'dead_letter' ORDER BY at LIMIT 5)
         UNION ALL
         (SELECT kind, tenant_id, trace_id, status FROM examples WHERE status = 'dead_letter' ORDER BY at DESC LIMIT 5)`, [tenants],
      );
      return {
        queues: [snapshot.inbox, snapshot.outbox].flatMap((counts, index) => QUEUE_STATES
          .filter((status) => status in counts)
          .map((status) => ({
            kind: index === 0 ? "inbox" : "outbox", status, depth: counts[status],
            expiredLeases: status === "processing" ? (index === 0 ? pressure?.inbox_expired : pressure?.outbox_expired) : undefined,
          }))),
        oldestInboxAgeMs: age(snapshot.oldestInboxAt),
        oldestOutboxAgeMs: age(snapshot.oldestOutboxAt),
        reconciliationAgeMs: age(pressure?.oldest_reconciliation),
        traceExamples: examples.filter((row) => isExecutionTraceId(row.trace_id)).map((row) => ({
          kind: row.kind, status: bounded(row.status, QUEUE_STATES), tenantId: row.tenant_id, traceId: row.trace_id,
        })),
      };
    }),
    healthPart(db, now, (tx) => tx.query<{
      role: "all" | "worker"; ready: number; stale: number; stopped: number; dropped: number; last_checkpoint_at: Date;
    }>(`SELECT role, COUNT(*) FILTER (WHERE stopped_at IS NULL AND checked_at > $1::timestamptz - INTERVAL '30 seconds') AS ready,
        COUNT(*) FILTER (WHERE stopped_at IS NULL AND checked_at <= $1::timestamptz - INTERVAL '30 seconds') AS stale,
        COUNT(*) FILTER (WHERE stopped_at IS NOT NULL) AS stopped, SUM(dropped)::bigint AS dropped,
        MAX(checked_at) AS last_checkpoint_at FROM neo_worker_checkpoints
        WHERE checked_at >= $1::timestamptz - INTERVAL '7 days' GROUP BY role ORDER BY role`, [now])),
    healthPart(db, now, (tx) => tx.query<{ capability: string; outcome: string; count: number; mean_ms: number; last_at: Date }>(
      `SELECT capability, outcome, SUM(attempts)::integer AS count,
         ROUND(SUM(elapsed_ms) / SUM(attempts)::numeric)::integer AS mean_ms, MAX(minute) AS last_at
       FROM neo_provider_attempt_minutes
       WHERE environment = $1 AND minute >= date_trunc('minute', $2::timestamptz) - INTERVAL '59 minutes'
         AND minute <= $2::timestamptz GROUP BY capability, outcome ORDER BY capability, outcome`, [environment, now])),
  ]);
  const workers = (worker.data ?? []).map((row) => ({
    role: row.role, ready: row.ready, stale: row.stale, stopped: row.stopped, dropped: row.dropped, lastCheckpointAt: row.last_checkpoint_at,
  }));
  const dropped = worker.data?.reduce((sum, row) => sum + row.dropped, 0);
  const fresh = workers.some((row) => row.ready > 0) && !workers.some((row) => row.stale > 0);
  return {
    environment: bounded(environment, ["test", "local", "staging", "production"]),
    asOf: now,
    sections: {
      queue: { status: queue.status, asOf: queue.asOf },
      workers: { status: worker.status === "unavailable" ? worker.status : fresh ? "ok" : "out_of_date", asOf: worker.asOf },
      providers: {
        status: provider.status === "unavailable" ? provider.status : !fresh ? "out_of_date" : dropped ? "degraded" : "ok",
        asOf: provider.asOf,
      },
    },
    ...queue.data,
    queues: queue.data?.queues ?? [],
    workers,
    dropped,
    providers: (provider.data ?? []).map((row) => ({
      capability: row.capability, outcome: row.outcome, count: row.count, meanMs: row.mean_ms, lastAt: row.last_at,
    })),
  };
}

type TelemetryWrite = { sql: string; params: unknown[]; after?: (rows: Record<string, unknown>[]) => void };

export function createQueueTelemetryWriter(db: AppDatabase, log: Observability["log"]) {
  const pool = db.openTelemetryPool?.();
  const pending: TelemetryWrite[] = [];
  let active: Promise<void> | undefined;
  let closed = false;
  let dropped = 0;
  let heartbeat: { id: string; role: "all" | "worker"; at: string } | undefined;
  let checkpointPending = false;

  function drop(persist = true) {
    dropped++;
    if (persist && heartbeat) checkpointPending = true;
    if (dropped === 1 || dropped % 100 === 0) {
      const count = dropped;
      queueMicrotask(() => { try { log({ event: "queue.telemetry_dropped", level: "warn", count }); } catch {} });
    }
  }

  function saveCheckpoint(stoppedAt?: string) {
    if (!heartbeat) return;
    return pool?.query(`INSERT INTO neo_worker_checkpoints (instance_id, role, checked_at, dropped, stopped_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (instance_id) DO UPDATE SET checked_at = GREATEST(neo_worker_checkpoints.checked_at, EXCLUDED.checked_at),
         dropped = GREATEST(neo_worker_checkpoints.dropped, EXCLUDED.dropped), stopped_at = EXCLUDED.stopped_at`,
    [heartbeat.id, heartbeat.role, heartbeat.at, dropped, stoppedAt ?? null]);
  }

  function startDrain() {
    if (active || closed || !pool) return;
    active = Promise.resolve().then(async () => {
      while (!closed && (checkpointPending || pending.length)) {
        if (checkpointPending) {
          checkpointPending = false;
          try {
            await saveCheckpoint();
          } catch {
            drop(false);
            // The loss update can fail while the previous checkpoint is still readable.
            if (heartbeat) {
              try {
                await pool.query(`UPDATE neo_worker_checkpoints
                  SET checked_at = LEAST(checked_at, $2::timestamptz - INTERVAL '30 seconds')
                  WHERE instance_id = $1 AND stopped_at IS NULL`, [heartbeat.id, heartbeat.at]);
              } catch { /* Health falls back to checkpoint age if both writes fail. */ }
            }
          }
          continue;
        }
        const next = pending.shift()!;
        try {
          const result = await pool.query(next.sql, next.params);
          next.after?.(result.rows);
        } catch { drop(); }
      }
    }).finally(() => { active = undefined; if (checkpointPending || pending.length) startDrain(); });
  }
  pool?.on("error", () => { if (!closed) { drop(false); } });

  function write(sql: string, params: unknown[], after?: TelemetryWrite["after"]) {
    if (!pool || closed || pending.length >= 16) { drop(); startDrain(); return; }
    pending.push({ sql, params, after });
    startDrain();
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
      if (closed) return;
      heartbeat = { id: instanceId, role, at };
      checkpointPending = true;
      startDrain();
    },
    readAfterCommit: write,
    async observePass<T>(environment: string, run: () => Promise<T>, settledOutbox?: (result: T) => { id: string; status: string } | undefined): Promise<T> {
      const attempts: ProviderAttempt[] = [];
      const events: TelemetryWrite[] = [];
      const hasRoom = () => attempts.length + events.length < 16;
      try {
        const result = await withConversationLifecycleSink((sql, params) => {
          if (hasRoom()) events.push({ sql, params });
          else drop();
        }, () => withProviderObserver((attempt) => {
          if (hasRoom()) attempts.push(attempt);
          else drop();
        }, run));
        for (const event of events) write(event.sql, event.params);
        const outbox = settledOutbox?.(result);
        for (const attempt of attempts) {
          if (outbox && attempt.failureOutboxId === outbox.id) {
            if (outbox.status === "retry") attempt.outcome = "retryable_failure";
            if (outbox.status === "dead_letter") attempt.outcome = "final_failure";
            if (outbox.status === "reconciling") attempt.outcome = "unknown";
          }
          provider(environment, attempt);
        }
        return result;
      } catch (error) {
        for (const _attempt of attempts) drop();
        for (const _event of events) drop();
        startDrain();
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
      for (const _write of pending.splice(0)) drop(false);
      await active;
      try { await saveCheckpoint(new Date().toISOString()); } catch { drop(false); }
      await pool?.end();
    },
  };
}
