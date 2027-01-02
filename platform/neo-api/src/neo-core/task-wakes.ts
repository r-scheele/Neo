import { randomUUID } from "node:crypto";

import type { AppDatabase } from "../shared/db";
import {
  DeferredCommandError, enqueueOutboxCommand, NEO_TASK_WAKE_COMMAND, type TaskWakeOutboxHandler,
} from "../shared/durable-queue";
import { publishDueReminder } from "./reminders";
import { NeoTaskError, withNeoTaskWakeScope, type NeoTaskActor } from "./tasks";
import { NeoTenantIsolationError } from "./tenant-isolation";
import {
  invalidWake, neoTaskNominalAt, NEO_TASK_WAKE_GRACE_MS, normaliseNeoTaskWakeRule, wakeInstant,
  wakeReference, type NeoTaskSignalSource, type NeoTaskWakeRule,
} from "./task-wake-rules";

type Scope = Parameters<Parameters<typeof withNeoTaskWakeScope>[3]>[1];
type RuleStatus = "active" | "exhausted" | "stopped" | "superseded" | "failed";
type RuleRow = {
  id: string; task_id: string; revision: number; registration_version: number;
  rule: NeoTaskWakeRule; effective_at: Date; next_index: number; next_due_at: Date | null;
  status: RuleStatus; wait_version: number | null; restore_wait: boolean;
};
type Occurrence = {
  id: string; kind: "timer" | "event" | "expire"; revision: number; task_epoch: number;
  ancestor_epochs: Scope["ancestors"]; wait_version: number | null; due_at: Date;
};
type WakeOutcome = "ready" | "signal" | "timeout" | "completed" | "expired" | "fenced" | "failed";
type VerifiedSignal = NeoTaskSignalSource & {
  tenantId: string; ownerKey: string; taskId: string; registrationId: string;
  revision: number; registrationVersion: number; eventId: string; receivedAt: string;
};

const CONTRACT = "neo-task-wake@1";
const WORKER_DOMAIN = "neo-task";
/** A dead-lettered expiry is tried again after this long, so a deadline is never abandoned or retried in a loop. */
const EXPIRY_RETRY_MS = 3_600_000;
const terminal = new Set(["completed", "cancelled", "expired", "failed", "compensated"]);
const toIso = (date: string | Date | null | undefined) => date == null ? undefined : new Date(date).toISOString();

function unavailable(error: unknown) {
  return (error instanceof NeoTaskError || error instanceof NeoTenantIsolationError)
    && (error.code === "forbidden" || error.code === "not_found" || error.code === "workspace_inactive");
}

async function readRule(db: AppDatabase, taskId: string) {
  return await db.queryOne<RuleRow>("SELECT * FROM neo_task_wake_rules WHERE task_id = $1 FOR UPDATE", [taskId]);
}

function ruleReceipt(row: RuleRow) {
  return {
    id: row.id, revision: row.revision, registrationVersion: row.registration_version,
    rule: row.rule, status: row.status, nextDueAt: toIso(row.next_due_at),
  };
}

/** How the latest run ended. A rule that ended without one reports the run it repeats, or that it was skipped. */
async function lastOutcome(db: AppDatabase, rule: RuleRow): Promise<WakeOutcome | "queued" | "skipped" | undefined> {
  const exhausted = rule.status === "exhausted";
  const lastSlot = neoTaskNominalAt(rule.rule, Math.max(rule.next_index - 1, 0), rule.effective_at.toISOString());
  const occurrence = await db.queryOne<{ status: WakeOutcome | "queued" }>(
    `SELECT status FROM neo_task_wake_occurrences WHERE rule_id = $1 AND (revision = $2
       OR ($3::boolean AND kind = 'timer' AND due_at = $4::timestamptz AND status NOT IN ('fenced', 'failed')))
     ORDER BY (revision = $2) DESC, due_at DESC, (status = 'fenced'), id LIMIT 1`,
    [rule.id, rule.revision, exhausted, lastSlot ?? null],
  );
  return occurrence?.status ?? (exhausted ? "skipped" : undefined);
}

export async function saveNeoTaskWake(
  db: AppDatabase, actor: NeoTaskActor, input: {
    taskId: string; expectedTaskVersion: number; expectedRevision: number; rule: NeoTaskWakeRule;
  }, at = new Date().toISOString(),
) {
  const now = wakeInstant(at);
  const rule = normaliseNeoTaskWakeRule(input.rule);
  return withNeoTaskWakeScope(db, input.taskId, actor, async (tx, { task }) => {
    if (terminal.has(task.state)) invalidWake("This task has stopped.");
    if (task.state_version !== input.expectedTaskVersion) throw new NeoTaskError("stale", "Task version changed.");
    const existing = await readRule(tx, task.id);
    const sameWait = rule.kind !== "event" || (existing?.status === "active"
      && (task.state !== "waiting_signal" || existing.wait_version === task.state_version));
    if (existing && sameWait && ["active", "exhausted"].includes(existing.status)
      && JSON.stringify(normaliseNeoTaskWakeRule(existing.rule)) === JSON.stringify(rule)) {
      // Saving against the current revision asks again for a wake that ended without running. An older revision is a replay.
      const askedAgain = existing.status === "exhausted" && existing.revision === input.expectedRevision
        && ["fenced", "skipped"].includes(await lastOutcome(tx, existing) ?? "");
      if (!askedAgain) return ruleReceipt(existing);
    }
    if ((existing?.revision ?? 0) !== input.expectedRevision) throw new NeoTaskError("stale", "Task wake revision changed.");
    if (rule.kind === "event" && (rule.deadlineAt <= now
      || (task.state === "waiting_signal" && task.wait_reason !== rule.reason))) invalidWake("This signal does not match an open wait.");

    let index = 0;
    let nextDue = neoTaskNominalAt(rule, index, now);
    while ("maxOccurrences" in rule && nextDue && nextDue < now) nextDue = neoTaskNominalAt(rule, ++index, now);
    const waitVersion = rule.kind === "event" && task.state === "waiting_signal" ? task.state_version : null;
    const row = await tx.queryOne<RuleRow>(
      `INSERT INTO neo_task_wake_rules (id, task_id, revision, registration_version, rule, effective_at,
         next_index, next_due_at, status, wait_version)
       VALUES ($1, $2, 1, $3, $4::jsonb, $5, $6, $7, $8, $9)
       ON CONFLICT (task_id) DO UPDATE SET revision = neo_task_wake_rules.revision + 1,
         registration_version = EXCLUDED.registration_version, rule = EXCLUDED.rule, effective_at = EXCLUDED.effective_at,
         next_index = EXCLUDED.next_index, next_due_at = EXCLUDED.next_due_at, status = EXCLUDED.status,
         wait_version = EXCLUDED.wait_version, restore_wait = FALSE
       RETURNING *`,
      [existing?.id ?? randomUUID(), task.id, task.state_version, JSON.stringify(rule), now, index, nextDue ?? null,
        nextDue ? "active" : "exhausted", waitVersion],
    );
    return ruleReceipt(row!);
  });
}

export function getNeoTaskWake(db: AppDatabase, actor: NeoTaskActor, taskId: string, at = new Date().toISOString()) {
  return withNeoTaskWakeScope(db, taskId, actor, async (tx, { task, ancestors }) => {
    const rule = await readRule(tx, task.id);
    if (!rule) return;
    const state = await tx.queryOne<{ paused: boolean; deadline: Date | null }>(
      `WITH ancestry AS (
         SELECT state, deadline_at FROM neo_tasks WHERE id = ANY($1::text[])
       )
       SELECT (SELECT bool_or(state = 'paused') FROM ancestry) AS paused,
         (SELECT min(deadline_at) FROM ancestry) AS deadline`,
      [[task.id, ...ancestors.map(({ id }) => id)]],
    );
    const deadlineAt = toIso(state!.deadline);
    const deadlinePassed = Boolean(deadlineAt && deadlineAt <= wakeInstant(at));
    const receipt = ruleReceipt(rule);
    return { ...receipt, paused: state!.paused, deadlinePassed, deadlineAt, taskState: task.state,
      nextDueAt: state!.paused || deadlinePassed ? undefined : receipt.nextDueAt,
      lastOutcome: await lastOutcome(tx, rule) };
  }, { read: true });
}

/** Wiring belongs to a trusted ingress adapter. Its verifier must derive every field from authenticated server evidence. */
export function createNeoTaskWakeSignalIngress(verify: (input: unknown) => Promise<VerifiedSignal | undefined>) {
  return async (db: AppDatabase, input: unknown) => {
    const signal = await verify(input);
    if (!signal) return "refused" as const;
    const receivedAt = wakeInstant(signal.receivedAt);
    const taskId = wakeReference(signal.taskId);
    const eventId = wakeReference(signal.eventId);
    try {
      return await withNeoTaskWakeScope(db, taskId, undefined, async (tx, { task, ancestors }) => {
        const rule = await readRule(tx, taskId);
        if (!rule || rule.rule.kind !== "event" || signal.tenantId !== task.origin_tenant_id
          || signal.ownerKey !== task.owner_key || signal.registrationId !== rule.id || signal.revision !== rule.revision
          || signal.registrationVersion !== rule.registration_version || signal.reason !== rule.rule.reason
          || signal.sourceId !== rule.rule.sourceId || signal.purpose !== rule.rule.purpose) return "refused" as const;
        const prior = await tx.queryOne<{ event_id: string }>(
          "SELECT event_id FROM neo_task_wake_signals WHERE rule_id = $1 AND revision = $2", [rule.id, rule.revision],
        );
        if (prior) return prior.event_id === eventId ? "duplicate" as const : "closed" as const;
        if (rule.status !== "active" || terminal.has(task.state)) return "closed" as const;
        if (receivedAt < rule.effective_at.toISOString()) return "refused" as const;
        const receipt = await tx.queryOne<{ ahead: boolean; late: boolean; received: Date }>(
          `SELECT $1::timestamptz > checked.at + INTERVAL '5 seconds' AS ahead,
             LEAST($1::timestamptz, checked.at) >= LEAST($2::timestamptz, task.deadline_at,
               (SELECT min(deadline_at) FROM neo_tasks WHERE id = ANY($4::text[]))) AS late,
             LEAST($1::timestamptz, checked.at) AS received
           FROM neo_tasks task CROSS JOIN (SELECT clock_timestamp() AS at) checked WHERE task.id = $3`,
          [receivedAt, rule.rule.deadlineAt, taskId, ancestors.map(({ id }) => id)],
        );
        if (receipt!.ahead) return "refused" as const;
        if (receipt!.late) return "late" as const;
        await tx.execute(
          "INSERT INTO neo_task_wake_signals (rule_id, revision, event_id, received_at) VALUES ($1, $2, $3, $4)",
          [rule.id, rule.revision, eventId, receipt!.received],
        );
        return "accepted" as const;
      });
    } catch (error) {
      if (unavailable(error)) return "refused" as const;
      throw error;
    }
  };
}

async function readySignal(db: AppDatabase, rule: RuleRow, now: string) {
  const result = await db.queryOne<{ received: Date | null }>(
    `SELECT neo_task_ready_wake_signal(rule.*, task, 'infinity') AS received
     FROM neo_task_wake_rules rule JOIN neo_tasks task ON task.id = rule.task_id WHERE rule.id = $1`, [rule.id],
  );
  const received = toIso(result?.received);
  return received && received <= now ? received : undefined;
}

async function predecessorsAvailable(db: AppDatabase, taskId: string, at: string) {
  const result = await db.queryOne<{ available: boolean }>(
    "SELECT neo_task_predecessors_available(task, $2) AS available FROM neo_tasks task WHERE id = $1", [taskId, at],
  );
  return result?.available === true;
}

async function pendingChildSignal(db: AppDatabase, taskId: string, at: string) {
  return (await db.queryOne<{ pending: boolean }>(
    "SELECT neo_task_wake_signal_before_expiry($1, $2) AS pending", [taskId, at],
  ))?.pending === true;
}

async function queueOccurrence(tx: AppDatabase, scope: Scope, rule: RuleRow, input: {
  kind: Occurrence["kind"]; due: string; key: string; missed: number;
}, now: string) {
  const id = randomUUID();
  const inserted = await tx.execute(
    `INSERT INTO neo_task_wake_occurrences
       (id, rule_id, occurrence_key, revision, task_epoch, ancestor_epochs, wait_version, due_at, missed_count, kind)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10)
     ON CONFLICT (rule_id, occurrence_key) DO NOTHING`,
    [id, rule.id, input.key, rule.revision, scope.task.execution_epoch, JSON.stringify(scope.ancestors),
      scope.task.state === "waiting_timer" ? scope.task.state_version : null, input.due, input.missed, input.kind],
  );
  if (!inserted.changes) return false;
  const { command } = await enqueueOutboxCommand(tx, {
    tenantId: scope.task.origin_tenant_id, domain: WORKER_DOMAIN, commandContractVersion: CONTRACT,
    commandType: NEO_TASK_WAKE_COMMAND, aggregateType: WORKER_DOMAIN, aggregateId: id,
    payload: { occurrenceId: id }, idempotencyKey: `neo-task-wake:${id}`, orderingSequence: 1,
    provider: "local", notBefore: now, now,
  });
  await tx.execute("UPDATE neo_task_wake_occurrences SET outbox_id = $2 WHERE id = $1", [id, command.id]);
  return true;
}

/** A run that ended without delivering, under any revision, leaves its instant open. A delivered run keeps its key. */
async function claimKey(tx: AppDatabase, rule: RuleRow, kind: "timer" | "expire", due: string, key: string) {
  const undelivered = await tx.queryOne<{ count: number }>(
    `SELECT count(*)::int AS count FROM neo_task_wake_occurrences
     WHERE rule_id = $1 AND kind = $2 AND due_at = $3 AND status IN ('fenced', 'failed')`, [rule.id, kind, due],
  );
  return undelivered!.count ? `${key}:${undelivered!.count}` : key;
}

async function advanceRule(tx: AppDatabase, scope: Scope, rule: RuleRow, now: string) {
  const { task } = scope;
  // Every status reaches the deadline check: a superseded or failed rule has no next run but still expires its task.
  if (terminal.has(task.state)
    || await tx.queryOne("SELECT id FROM neo_task_wake_occurrences WHERE rule_id = $1 AND status = 'queued'", [rule.id])) return false;
  const deadline = toIso(task.deadline_at);
  const nextDueAt = toIso(rule.next_due_at);
  if (scope.canWake && rule.rule.kind === "event" && nextDueAt) {
    const signal = await readySignal(tx, rule, now);
    const waitKey = `wait:${rule.revision}`;
    if (signal) return queueOccurrence(tx, scope, rule, { kind: "event", due: signal, key: waitKey, missed: 0 }, now);
    if (nextDueAt <= now && (!deadline || (deadline > now && nextDueAt < deadline)) && rule.wait_version !== null
      && (task.state === "waiting_signal" && task.state_version === rule.wait_version || task.state === "running" && rule.restore_wait)
      && await predecessorsAvailable(tx, task.id, now)) {
      const prior = await tx.queryOne<{ count: number }>(
        `SELECT count(*)::int AS count FROM neo_task_wake_occurrences
         WHERE rule_id = $1 AND revision = $2 AND kind = 'event' AND status = 'fenced'`, [rule.id, rule.revision],
      );
      // A refused command stays fenced. The still-open wait can get a fresh timeout claim.
      const key = prior?.count ? `wait-timeout:${rule.revision}:${prior.count}` : waitKey;
      return queueOccurrence(tx, scope, rule, { kind: "event", due: nextDueAt, key, missed: 0 }, now);
    }
  }
  if (deadline && deadline <= now && !await pendingChildSignal(tx, task.id, deadline)) {
    const key = await claimKey(tx, rule, "expire", deadline, `expire:${rule.revision}:${deadline}`);
    return queueOccurrence(tx, scope, rule, { kind: "expire", due: deadline, key, missed: 0 }, now);
  }
  if (!scope.canWake || !nextDueAt || rule.rule.kind === "event" || nextDueAt > now || (deadline && deadline <= now)
    || !(task.state === "running" || task.state === "waiting_timer") || !await predecessorsAvailable(tx, task.id, now)) return false;

  // Only a pause during this registration suppresses its ticks. The owner saved the rule knowing about earlier ones.
  const latestResume = await tx.queryOne<{ resume: Date | null }>(
    `SELECT max(recorded_at) AS resume FROM neo_task_events WHERE task_id = ANY($1::text[]) AND operation = 'resume'
       AND CASE WHEN task_id = $2 THEN state_version > $3 ELSE recorded_at > $4 END`,
    [[task.id, ...scope.ancestors.map(({ id }) => id)], task.id, rule.registration_version, rule.effective_at],
  );
  const resumedAt = toIso(latestResume?.resume);
  let next = nextDueAt as string | undefined;
  let index = rule.next_index;
  let due: string | undefined;
  let candidates = 0;
  while (next && next <= now) {
    if (!resumedAt || next >= resumedAt || rule.rule.kind === "deadline") {
      if (next !== due) candidates++;
      due = next;
    }
    next = neoTaskNominalAt(rule.rule, ++index, rule.effective_at.toISOString());
  }
  const prior = await tx.queryOne<{ due_at: Date; status: string; missed_count: number }>(
    `SELECT due_at, status, missed_count FROM neo_task_wake_occurrences WHERE rule_id = $1 AND revision = $2 AND kind = 'timer'
     ORDER BY due_at DESC, (status = 'fenced') LIMIT 1`, [rule.id, rule.revision],
  );
  const priorDue = toIso(prior?.due_at);
  // A refused run and the ticks it stood for are still undelivered, unless a pause has since suppressed them.
  const undelivered = prior?.status === "fenced" && (!resumedAt || priorDue! >= resumedAt || rule.rule.kind === "deadline")
    ? prior.missed_count + (priorDue === due ? 0 : 1) : 0;
  // The skip policy judges lateness when a run is first accepted. A refused last run stays due.
  const skip = "missed" in rule.rule && rule.rule.missed === "skip" && due !== undefined && priorDue !== due
    && Date.parse(now) - Date.parse(due) >= NEO_TASK_WAKE_GRACE_MS;
  const queued = Boolean(due && !skip && await queueOccurrence(tx, scope, rule, {
    kind: "timer", due, key: await claimKey(tx, rule, "timer", due, `time:${due}`), missed: candidates - 1 + undelivered,
  }, now));
  const advanced = await tx.execute(
    `UPDATE neo_task_wake_rules SET next_index = $2, next_due_at = $3, status = $4
     WHERE id = $1 AND revision = $5 AND next_due_at = $6`,
    [rule.id, index, next ?? null, next || queued ? "active" : "exhausted", rule.revision, nextDueAt],
  );
  if (!advanced.changes) throw new Error("Task wake cursor changed during handoff.");
  return queued;
}

// Mirrors the stored-owner refusals. A refused task would otherwise hold a page slot on every sweep.
const SETTLEABLE_OWNER = `CASE WHEN task.tenant_id IS NULL
  THEN EXISTS (SELECT 1 FROM users owner WHERE owner.id = task.participant_id AND owner.identity_state = 'active'
    AND canonical_participant_phone_key(owner.phone_number) = owner.phone_number)
  ELSE EXISTS (SELECT 1 FROM neo_workspaces workspace WHERE workspace.id = task.tenant_id AND workspace.status = 'active')
END`;

/**
 * Ends tasks past their deadline that no wake rule will expire (#522). It starts no wake or effect.
 * A timely receipt or completion anywhere in the tree is settled first.
 */
async function expireUnruledNeoTasks(db: AppDatabase, now: string) {
  const due = await db.query<{ task_id: string }>(
    `WITH candidates AS (
      SELECT task.id AS task_id, task.deadline_at,
        row_number() OVER (PARTITION BY task.origin_tenant_id ORDER BY task.deadline_at, task.id) AS tenant_rank
      FROM neo_tasks task
      WHERE task.deadline_at <= $1 AND NOT neo_task_terminal(task.state) AND NOT neo_task_erased_scope(task.id)
        AND ${SETTLEABLE_OWNER}
        AND NOT EXISTS (SELECT 1 FROM neo_task_wake_rules rule WHERE rule.task_id = task.id AND rule.status <> 'stopped')
        AND NOT neo_task_has_pending_completion(task.id)
        AND NOT neo_task_wake_signal_before_expiry(task.id, task.deadline_at)
    )
    SELECT task_id FROM candidates ORDER BY tenant_rank, deadline_at, task_id LIMIT 20`,
    [now],
  );
  let failures = 0;
  for (const { task_id } of due) {
    try {
      await withNeoTaskWakeScope(db, task_id, undefined, async (tx, scope) => {
        const deadline = toIso(scope.task.deadline_at);
        // Checked again under the graph lock: a rule, receipt or edit may have arrived since the page was read.
        // Saving a rule takes the same lock, so the rule sweep and this one never both own a task.
        if (await tx.queryOne("SELECT id FROM neo_task_wake_rules WHERE task_id = $1 AND status <> 'stopped'", [task_id])) return;
        const open = await tx.queryOne<{ waiting: boolean }>(
          `SELECT neo_task_has_pending_completion($1) OR neo_task_wake_signal_before_expiry($1, $2) AS waiting`,
          [task_id, deadline],
        );
        if (terminal.has(scope.task.state) || !deadline || deadline > now || open?.waiting) return;
        await scope.transition(`deadline-recovery:${scope.task.state_version}`, { operation: "expire" }, now);
      }, { cascade: true, skipLocked: true, allowWorkspaceExpiry: true });
    } catch (error) {
      if (unavailable(error) || error instanceof NeoTaskError && error.code === "conflict") continue;
      failures++;
    }
  }
  return failures;
}

export async function sweepNeoTaskWakes(db: AppDatabase, at = new Date().toISOString()) {
  const now = wakeInstant(at);
  const due = await db.query<{ task_id: string }>(
    `WITH due_rule_ids AS (
      SELECT id FROM neo_task_wake_rules WHERE status = 'active' AND next_due_at <= $1
      UNION
      SELECT rule.id FROM neo_task_wake_signals signal JOIN neo_task_wake_rules rule
        ON rule.id = signal.rule_id AND rule.revision = signal.revision
      WHERE rule.status = 'active' AND signal.received_at <= $1
      UNION
      SELECT rule.id FROM neo_tasks task JOIN neo_task_wake_rules rule ON rule.task_id = task.id
      WHERE rule.status <> 'stopped' AND task.deadline_at <= $1
    ), candidates AS (
      SELECT rule.task_id, LEAST(task.deadline_at, rule.next_due_at,
        neo_task_ready_wake_signal(rule.*, task, 'infinity')) AS due,
        row_number() OVER (PARTITION BY task.origin_tenant_id ORDER BY
          LEAST(task.deadline_at, rule.next_due_at, neo_task_ready_wake_signal(rule.*, task, 'infinity')), task.id) AS tenant_rank
      FROM due_rule_ids JOIN neo_task_wake_rules rule ON rule.id = due_rule_ids.id
      JOIN neo_tasks task ON task.id = rule.task_id
      WHERE rule.status <> 'stopped' AND NOT neo_task_terminal(task.state)
        AND NOT neo_task_erased_scope(task.id)
        AND ${SETTLEABLE_OWNER}
        AND NOT EXISTS (SELECT 1 FROM neo_task_wake_occurrences occurrence WHERE occurrence.rule_id = rule.id AND occurrence.status = 'queued')
        AND (
          (task.deadline_at <= $1 AND NOT neo_task_wake_signal_before_expiry(task.id, task.deadline_at)
            AND NOT EXISTS (SELECT 1 FROM neo_task_wake_occurrences failed
              JOIN outbox_commands command ON command.id = failed.outbox_id
              WHERE failed.rule_id = rule.id AND failed.kind = 'expire' AND failed.status = 'failed'
                AND command.updated_at::timestamptz > $2::timestamptz))
          OR (
            neo_task_wake_owner_authorized(task) AND task.state IN ('running', 'waiting_timer', 'waiting_signal') AND (
              (rule.rule->>'kind' = 'event' AND
                (neo_task_ready_wake_signal(rule.*, task, 'infinity') <= $1 OR
                  (rule.next_due_at <= $1 AND rule.wait_version IS NOT NULL
                   AND ((task.state = 'waiting_signal' AND task.state_version = rule.wait_version)
                     OR (task.state = 'running' AND rule.restore_wait))
                   AND (task.deadline_at IS NULL OR task.deadline_at > $1)
                   AND neo_task_predecessors_available(task, $1))))
              OR (rule.rule->>'kind' <> 'event' AND task.state IN ('running', 'waiting_timer')
                   AND rule.next_due_at <= $1 AND (task.deadline_at IS NULL OR task.deadline_at > $1)
                   AND neo_task_predecessors_available(task, $1))
            )
          )
        )
    )
    SELECT task_id FROM candidates WHERE due <= $1 ORDER BY tenant_rank, due, task_id LIMIT 20`,
    [now, new Date(Date.parse(now) - EXPIRY_RETRY_MS).toISOString()],
  );
  let queued = 0;
  let failures = 0;
  for (const { task_id } of due) {
    try {
      if (await withNeoTaskWakeScope(db, task_id, undefined, async (tx, scope) => {
        const rule = await readRule(tx, task_id);
        return rule && advanceRule(tx, scope, rule, now);
      }, { skipLocked: true, allowWorkspaceExpiry: true })) queued++;
    } catch (error) {
      if (unavailable(error) || error instanceof NeoTaskError && error.code === "conflict") continue;
      failures++;
    }
  }
  return { queued, failures: failures + await expireUnruledNeoTasks(db, now) };
}

async function finishOccurrence(tx: AppDatabase, occurrence: Occurrence, rule: RuleRow, outcome: WakeOutcome) {
  await tx.execute("UPDATE neo_task_wake_occurrences SET status = $2 WHERE id = $1 AND status = 'queued'", [occurrence.id, outcome]);
  if (occurrence.revision !== rule.revision) return { outcome };
  // A refused timer delivered nothing. With no later slot, keep this one due. Pause still suppresses elapsed ticks.
  if (occurrence.kind === "timer" && outcome === "fenced" && !rule.next_due_at && (await tx.execute(
    `UPDATE neo_task_wake_rules SET next_index = next_index - 1, next_due_at = $2
     WHERE id = $1 AND status = 'active' AND (rule->>'kind' = 'deadline'
       OR NOT EXISTS (SELECT 1 FROM neo_tasks task WHERE task.id = task_id AND task.state = 'paused'))`,
    [rule.id, occurrence.due_at],
  )).changes) return { outcome };
  if (outcome === "failed" || !rule.next_due_at || rule.rule.kind === "event" && outcome !== "fenced") {
    // A dead-lettered expiry can belong to an exhausted rule, which the sweep would otherwise keep selecting.
    await tx.execute(
      `UPDATE neo_task_wake_rules SET status = $2, next_due_at = NULL
       WHERE id = $1 AND (status = 'active' OR (status = 'exhausted' AND $2 = 'failed'))`,
      [rule.id, outcome === "failed" ? "failed" : "exhausted"],
    );
  }
  return { outcome };
}

async function recordWaitFact(tx: AppDatabase, scope: Scope, occurrence: Occurrence,
  kind: "signal" | "wait_timeout" | "timer", waitVersion: number, at: string, now: string,
) {
  await tx.execute(
    `INSERT INTO neo_task_evidence (task_id, id, kind, execution_epoch, ancestor_epochs, received_at, occurred_at, wait_version)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $6, $7)`,
    [scope.task.id, occurrence.id, kind, scope.task.execution_epoch, JSON.stringify(scope.ancestors), at, waitVersion],
  );
  const evidence = { kind, id: occurrence.id };
  await scope.transition(occurrence.id, kind === "wait_timeout"
    ? { operation: "wait_timeout", evidence: { kind, id: occurrence.id } }
    : { operation: "continue", evidence }, now);
}

async function executeWake(tx: AppDatabase, scope: Scope, rule: RuleRow, wake: Occurrence, now: string): Promise<WakeOutcome> {
  const { task, ancestors } = scope;
  if (wake.revision !== rule.revision || terminal.has(task.state)
    || (rule.status !== "active" && wake.kind !== "expire")) return "fenced";
  const sameFence = task.execution_epoch === wake.task_epoch && ancestors.length === wake.ancestor_epochs.length
    && ancestors.every(({ id, epoch }, i) => id === wake.ancestor_epochs[i]?.id && epoch === wake.ancestor_epochs[i]?.epoch);
  const deadline = toIso(task.deadline_at);
  if (wake.kind === "expire" || (wake.kind === "timer" && deadline && deadline <= now)) {
    if (!deadline || deadline > now || (wake.kind === "expire" && deadline !== wake.due_at.toISOString())) return "fenced";
    const pending = await tx.queryOne<{ waiting: boolean }>(
      `SELECT neo_task_has_pending_completion($1) OR neo_task_wake_signal_before_expiry($1, $2) AS waiting`,
      [task.id, deadline],
    );
    if (pending?.waiting) throw new DeferredCommandError(new Date(Date.parse(now) + 1_000).toISOString());
    const settlement = await scope.transition(wake.id, { operation: "expire" }, now);
    return settlement.state === "completed" ? "completed" : "expired";
  }
  if (!scope.canWake) return "fenced";
  if (wake.kind === "event" && rule.rule.kind === "event") {
    const event = await readySignal(tx, rule, now);
    const timeout = rule.rule.deadlineAt <= now && (!deadline || (deadline > now && rule.rule.deadlineAt < deadline))
      && await predecessorsAvailable(tx, task.id, now);
    if ((!event && !timeout) || task.state === "paused") {
      if (deadline && deadline <= now) return "fenced";
      // An ancestor's deadline never reopens, so a claim waiting on it is refused, not retried.
      if (await tx.queryOne("SELECT id FROM neo_tasks WHERE id = ANY($1::text[]) AND deadline_at <= $2 LIMIT 1",
        [ancestors.map(({ id }) => id), now])) return "fenced";
      throw new DeferredCommandError(new Date(Date.parse(now) + 30_000).toISOString());
    }
    let waitVersion = rule.wait_version;
    if (task.state === "running" && rule.restore_wait) {
      // Only this worker can rebind a resumed registration. An explicit wait supersedes it.
      await tx.execute(
        `UPDATE neo_task_wake_rules SET wait_version = NULL, restore_wait = FALSE WHERE id = $1`, [rule.id],
      );
      const rearmed = await scope.transition(`rearm:${wake.id}`, { operation: "wait", reason: rule.rule.reason },
        toIso(task.changed_at) ?? now);
      waitVersion = rearmed.version;
    } else if (task.state !== "waiting_signal" || task.state_version !== waitVersion) return "fenced";

    // The same registration can survive a pause. Record the fence that actually consumed it.
    await tx.execute(
      `UPDATE neo_task_wake_occurrences SET task_epoch = $2, ancestor_epochs = $3::jsonb, wait_version = $4, due_at = $5
       WHERE id = $1`, [wake.id, task.execution_epoch, JSON.stringify(ancestors), waitVersion, event ?? rule.rule.deadlineAt],
    );
    await recordWaitFact(tx, scope, wake, event ? "signal" : "wait_timeout", waitVersion!, event ?? rule.rule.deadlineAt, now);
    return event ? "signal" : "timeout";
  }
  if (!sameFence || (deadline && deadline <= now) || !await predecessorsAvailable(tx, task.id, now)) return "fenced";
  if (task.state === "waiting_timer" && task.state_version === wake.wait_version) {
    const kind = rule.rule.kind === "deadline" ? "wait_timeout" : "timer";
    await recordWaitFact(tx, scope, wake, kind, task.state_version, now, now);
  } else if (task.state !== "running" || wake.wait_version !== null) return "fenced";
  return rule.rule.kind === "deadline" ? "timeout" : "ready";
}

export const neoTaskWakeOutbox: TaskWakeOutboxHandler = async (tx, command, run) => {
  const binding = await tx.queryOne<{ task_id: string; can_expire: boolean }>(
    `SELECT rule.task_id, occurrence.kind <> 'event' AND task.deadline_at IS NOT NULL AS can_expire
     FROM neo_task_wake_occurrences occurrence JOIN neo_task_wake_rules rule ON rule.id = occurrence.rule_id
     JOIN neo_tasks task ON task.id = rule.task_id WHERE occurrence.outbox_id = $1`, [command.id],
  );
  if (binding && command.domain === WORKER_DOMAIN && command.commandContractVersion === CONTRACT) {
    let entered = false;
    try {
      await withNeoTaskWakeScope(tx, binding.task_id, undefined, async (db, scope) => {
        entered = true;
        const rule = await readRule(db, binding.task_id);
        const wake = await db.queryOne<Occurrence>(
          "SELECT * FROM neo_task_wake_occurrences WHERE outbox_id = $1 AND status = 'queued' FOR UPDATE", [command.id],
        );
        if (!rule || !wake) return run({ execute: async () => ({ outcome: "fenced" }), recordFailure: async () => {} });
        await run({
          execute: async (now) => {
            const outcome = scope.task.origin_tenant_id === command.tenantId && command.aggregateId === wake.id
              && (command.payload as { occurrenceId?: string } | null)?.occurrenceId === wake.id
              ? await executeWake(db, scope, rule, wake, now) : "fenced";
            if (outcome === "ready") await publishDueReminder(db, { id: wake.id, taskId: scope.task.id, dueAt: wake.due_at }, now);
            return finishOccurrence(db, wake, rule, outcome);
          },
          recordFailure: async (failed) => {
            if (failed.status === "dead_letter") await finishOccurrence(db, wake, rule, "failed");
          },
        });
      }, { cascade: binding.can_expire, allowWorkspaceExpiry: true });
      return;
    } catch (error) {
      if (entered || !unavailable(error)) throw error;
    }
  }
  const rule = binding && await readRule(tx, binding.task_id);
  const wake = rule && await tx.queryOne<Occurrence>(
    "SELECT * FROM neo_task_wake_occurrences WHERE outbox_id = $1 AND status = 'queued' FOR UPDATE", [command.id],
  );
  await run({
    execute: async () => rule && wake ? finishOccurrence(tx, wake, rule, "fenced") : { outcome: "fenced" },
    recordFailure: async (failed) => {
      if (rule && wake && failed.status === "dead_letter") await finishOccurrence(tx, wake, rule, "failed");
    },
  });
};
