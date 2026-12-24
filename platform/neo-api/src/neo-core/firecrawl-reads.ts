import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { adminSessionContext } from "../commerce/admin-auth";
import { insertAuditLogAsync } from "../shared/audit";
import { boundOperatingCost, reconcileOperatingReservation, reserveOperatingCost } from "../shared/costs/budgets";
import { adjustCost, findCurrentCost, recordCost, type CostInput } from "../shared/costs/events";
import { observeOperatingCost } from "../shared/costs/metering";
import { findCostRateVersion, priceCostQuantity } from "../shared/costs/pricing";
import type { AppDatabase } from "../shared/db";
import { DeferredCommandError, enqueueOutboxCommand, isRetryablePostgresError, TransientProviderError, type OutboxCommand } from "../shared/durable-queue";
import type { AppEnv } from "../shared/env";
import { defineDomainQueueRegistration } from "../shared/platform/domain-queue";
import { canonicalJsonString } from "./application-definition";
import {
  firecrawlCursor, firecrawlRequest, firecrawlTransport, integer, object, prepareRead, readEvidence,
  ReadError, type ReadEvidence, type ReadOperation, type ReadPolicy, type ReadRequest, validReference,
} from "./firecrawl-http";
import { loadPublishedProviderRevision } from "./provider-registry";

export const FIRECRAWL_DOMAIN = "neo-firecrawl";
const RUN = "neo_firecrawl_read";
const EXPIRE = "neo_firecrawl_expire";
const PRUNE = "neo_firecrawl_prune";
const CONTRACT = "neo-firecrawl-commands-v1";
const RETENTION_MS = 15 * 60_000;
const SETTLED_RETENTION_MS = 30 * 24 * 60 * 60_000;

type Scope = { workspaceId: string; taskId: string };
type Configuration = {
  policy: ReadPolicy;
  revisionId: string;
  participantUserId?: string;
};
type Dependencies = {
  environment: AppEnv;
  // This resolver checks the current task, workspace entitlement and that the input is approved public data.
  authorize: (scope: Scope, request: ReadRequest) => Promise<Configuration | undefined>;
  resolveCredential?: (reference: string) => Promise<string | undefined>;
  now?: () => number;
};
type State = "queued" | "starting" | "polling" | "unknown" | "complete" | "partial" | "failed";
type CostBasis = "estimated" | "measured" | "operator" | "waived" | "cache";
type Cost = { credits: number; basis: CostBasis };
const waived: Cost = { credits: 0, basis: "waived" };
type Row = {
  id: string; workspace_id: string; task_id: string; provider_id: string; revision_id: string;
  policy_digest: string; request_digest: string; operation: ReadOperation; request_json: ReadRequest | null;
  state: State; reason: string | null; reserved_credits: number; used_credits: number | null; provider_job_id: string | null;
  cached_read_id: string | null; participant_user_id: string | null;
  source_addresses: string[] | null; source_erased: boolean; submitted_at: string | Date;
  booked_at: string | Date | null; cost_basis: CostBasis | null; crawl_errors_checked: boolean;
  settlement_version: number;
  cursor: string | null; polls: number; received_results: number; result_json: ReadEvidence[] | null;
  fetched_at: string | Date | null; deadline: string | Date; expires_at: string | Date;
};

const digest = (value: unknown) => createHash("sha256").update(canonicalJsonString(value)).digest("hex");
const stamp = (value: number | string | Date) => new Date(value).toISOString();
const millis = (value: string | Date) => new Date(value).getTime();
const terminal = (state: State) => ["unknown", "complete", "partial", "failed"].includes(state);
const asyncPath = (operation: ReadOperation) => operation === "crawl" ? "/v2/crawl" : "/v2/batch/scrape";
const resultList = (value: unknown): unknown[] => {
  if (!Array.isArray(value)) throw new ReadError("malformed");
  return value;
};
async function databaseClock(db: AppDatabase): Promise<string> {
  const row = await db.queryOne<{ database_time: string | Date }>("SELECT clock_timestamp() AS database_time");
  if (!row) throw new Error("Database clock unavailable.");
  return stamp(row.database_time);
}

function canRetrySave(error: unknown) {
  if (isRetryablePostgresError(error)) return true;
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^(?:08...|57P0[123]|ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT)$/.test(code)
    || error instanceof Error && /connection terminated|not queryable|Postgres transaction is not active|connection is not active/i.test(error.message);
}

async function retrySave(save: () => Promise<unknown>) {
  for (let attempt = 0; ; attempt++) {
    try {
      await save();
      return;
    } catch (error) {
      if (attempt >= 5 || !canRetrySave(error)) throw error;
      await delay(50 * 2 ** attempt);
    }
  }
}

export function createFirecrawlReadService(db: AppDatabase, deps: Dependencies) {
  const now = deps.now ?? Date.now;

  async function authorize(scope: Scope, input: ReadRequest) {
    const config = await deps.authorize(scope, input);
    if (!config) throw new ReadError("denied", true);
    const prepared = prepareRead(input, config.policy);
    const wire = firecrawlRequest(prepared.request, config.policy);
    const revision = await loadPublishedProviderRevision(db, { revisionId: config.revisionId, environment: deps.environment });
    const operation = revision?.manifest.operations.find((entry) =>
      entry.key === input.operation && entry.enabled && entry.policyRef === config.policy.revision);
    const origin = revision?.manifest.endpoints.find((endpoint) => endpoint.key === operation?.endpoint)?.origin;
    // #694 must qualify the hosted service before it can be enabled.
    if (revision?.manifest.providerKey !== "firecrawl" || !operation || !origin ||
      config.policy.limits.timeoutMs > revision.manifest.limits.timeoutMs ||
      !["test", "local"].includes(deps.environment) || !URL.parse(origin)?.hostname.endsWith(".test")) {
      throw new ReadError("disabled", true);
    }
    return { ...prepared, wire, participantUserId: config.participantUserId ?? null, policy: config.policy, revision, origin, policyDigest: digest(config.policy) };
  }

  async function submit(scope: Scope, requestId: string, input: ReadRequest) {
    if (!validReference(scope.workspaceId) || !validReference(scope.taskId) || !validReference(requestId)) {
      throw new ReadError("policy", true);
    }
    const config = await authorize(scope, input);
    const requestDigest = digest(config.request);
    return db.transaction(async (tx) => {
      if (config.participantUserId && !await tx.queryOne(
        "SELECT id FROM users WHERE id=$1 AND identity_state <> 'erased' FOR SHARE", [config.participantUserId])) {
        throw new ReadError("denied", true);
      }
      if (!await tx.queryOne("SELECT id FROM neo_workspaces WHERE id=$1 AND status='active' FOR SHARE", [scope.workspaceId])) {
        throw new ReadError("denied", true);
      }
      // See the lock order in ENG-PLAN-0632. The provider lock must allow FK key-share locks from settlement.
      await tx.queryOne("SELECT id FROM neo_provider_definitions WHERE id = $1 FOR NO KEY UPDATE", [config.revision.provider_id]);
      const submittedAt = await databaseClock(tx);
      const month = utcMonth(submittedAt);
      const requestTime = stamp(now());
      const existing = await tx.queryOne<Row>(
        "SELECT * FROM neo_firecrawl_reads WHERE workspace_id=$1 AND task_id=$2 AND request_id=$3",
        [scope.workspaceId, scope.taskId, requestId]);
      if (existing) {
        if (existing.request_digest !== requestDigest || existing.policy_digest !== config.policyDigest
          || existing.revision_id !== config.revision.id || existing.source_erased || existing.participant_user_id !== config.participantUserId) throw new ReadError("conflict", true);
        return view(existing, await cachedSource(tx, existing));
      }

      const cached = await tx.queryOne<Row>(`SELECT * FROM neo_firecrawl_reads
        WHERE workspace_id=$1 AND task_id=$2 AND revision_id=$3 AND policy_digest=$4 AND request_digest=$5
          AND state='complete' AND expires_at > $6 AND result_json IS NOT NULL AND participant_user_id IS NOT DISTINCT FROM $7
        ORDER BY fetched_at DESC LIMIT 1`,
      [scope.workspaceId, scope.taskId, config.revision.id, config.policyDigest, requestDigest, requestTime, config.participantUserId]);
      if (cached) {
        const bucket = await tx.queryOne(`INSERT INTO neo_firecrawl_credit_buckets
          (provider_id, workspace_id, scope_key, month, credits, pages, cache_hits)
          VALUES ($1,$2,'workspace',$3,0,0,1)
          ON CONFLICT (provider_id,workspace_id,scope_key,month) DO UPDATE SET cache_hits=neo_firecrawl_credit_buckets.cache_hits+1
          WHERE neo_firecrawl_credit_buckets.cache_hits < $4 RETURNING cache_hits`,
        [config.revision.provider_id, scope.workspaceId, month, config.policy.limits.workspaceCacheHits]);
        if (!bucket) throw new ReadError("budget", true);
        const alias = (await tx.queryOne<Row>(`INSERT INTO neo_firecrawl_reads (
          id, workspace_id, task_id, request_id, provider_id, revision_id, policy_digest, request_digest,
          operation, state, reserved_credits, used_credits, reserved_pages, deadline,
          expires_at, fetched_at, provider_job_id, cached_read_id, participant_user_id, submitted_at, booked_at, cost_basis
        ) SELECT $1, workspace_id, task_id, $2, provider_id, revision_id, policy_digest, request_digest,
          operation, 'complete', 0, 0, 0, deadline, expires_at,
          fetched_at, provider_job_id, id, participant_user_id, $4, $4, 'cache' FROM neo_firecrawl_reads WHERE id=$3
        RETURNING *`, [randomUUID(), requestId, cached.id, submittedAt]))!;
        await enqueue(tx, alias, PRUNE, stamp(millis(submittedAt) + SETTLED_RETENTION_MS));
        return view(alias, cached);
      }

      const { limits } = config.policy;
      const buckets = await tx.query<{ scope_key: string; credits: number; pages: number }>(`
        SELECT scope_key, sum(credits)::float8 AS credits, sum(pages)::float8 AS pages
        FROM (
          SELECT scope_key,credits,pages FROM neo_firecrawl_credit_buckets
          WHERE provider_id=$1 AND workspace_id IS NULL AND scope_key='provider' AND month IN ($5,DATE '0001-01-01')
          UNION ALL
          SELECT scope_key,credits,pages FROM neo_firecrawl_credit_buckets
          WHERE provider_id=$1 AND workspace_id=$2 AND scope_key IN ('workspace',$3,$4) AND month IN ($5,DATE '0001-01-01')
        ) buckets GROUP BY scope_key`, [config.revision.provider_id, scope.workspaceId,
        `task:${scope.taskId}`, `operation:${config.request.operation}`, month]);
      const byScope = new Map(buckets.map((row) => [row.scope_key, row]));
      const credits = (key: string) => (byScope.get(key)?.credits ?? 0) + config.credits;
      const active = await tx.queryOne<{ count: number }>(`SELECT count(*)::float8 AS count FROM (
        SELECT 1 FROM neo_firecrawl_reads WHERE provider_id=$1 AND deadline > $2
        AND state IN ('queued','starting','polling','unknown') LIMIT $3) active`,
      [config.revision.provider_id, requestTime, limits.concurrency]);
      if (active && active.count >= limits.concurrency) throw new ReadError("busy", true);
      if (credits("provider") > limits.providerCredits || credits("workspace") > limits.workspaceCredits
        || credits(`task:${scope.taskId}`) > limits.taskCredits
        || credits(`operation:${config.request.operation}`) > limits.operationCredits[config.request.operation]!
        || (byScope.get(`task:${scope.taskId}`)?.pages ?? 0) + config.pages > limits.taskPages) {
        throw new ReadError("budget", true);
      }

      const id = randomUUID();
      const deadline = stamp(now() + limits.durationMs);
      const expiry = stamp(now() + RETENTION_MS);
      const row = (await tx.queryOne<Row>(`INSERT INTO neo_firecrawl_reads (
        id, workspace_id, task_id, request_id, provider_id, revision_id, policy_digest, request_digest,
        operation, request_json, state, reserved_credits, reserved_pages, deadline, expires_at,
        submitted_at, participant_user_id, source_addresses
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,'queued',$11,$12,$13,$14,$15,$16,$17::jsonb) RETURNING *`,
      [id, scope.workspaceId, scope.taskId, requestId, config.revision.provider_id, config.revision.id, config.policyDigest,
        requestDigest, config.request.operation, JSON.stringify(config.request), config.credits, config.pages, deadline, expiry, submittedAt,
        config.participantUserId, JSON.stringify("url" in config.request ? [config.request.url]
          : "urls" in config.request ? config.request.urls : null)]))!;
      await enqueue(tx, row, RUN, stamp(now()));
      await enqueue(tx, row, EXPIRE, expiry);
      return view(row);
    }, { requireTopLevel: true });
  }

  function view(row: Row, source = row) {
    const expired = now() >= millis(row.expires_at);
    const fresh = !expired && Boolean(source.result_json?.length)
      && (row.state === "complete" || row.state === "partial");
    return {
      id: row.id, state: row.state, reason: row.reason,
      retrieval: fresh ? "fresh" as const : expired ? "expired" as const : "unavailable" as const,
      cacheHit: row.cached_read_id !== null, providerRevision: row.revision_id, providerReference: row.provider_job_id,
      schemaRevision: source.request_json?.operation === "extract" ? source.request_json.schemaRevision : null,
      fetchedAt: row.fetched_at && stamp(row.fetched_at), expiresAt: stamp(row.expires_at),
      credits: row.used_credits, costBasis: row.cost_basis,
      evidence: fresh ? source.result_json! : [],
    };
  }

  async function get(scope: Scope, id: string, original?: ReadRequest) {
    const row = await db.queryOne<Row>("SELECT * FROM neo_firecrawl_reads WHERE id=$1 AND workspace_id=$2 AND task_id=$3",
      [id, scope.workspaceId, scope.taskId]);
    if (!row || now() >= millis(row.expires_at)) return undefined;
    const source = await cachedSource(db, row);
    const input = source.request_json ?? original;
    if (!input || source.source_erased) return undefined;
    try {
      const config = await authorize(scope, input);
      if (source.request_digest !== digest(config.request)) throw new ReadError("conflict", true);
      if (row.policy_digest !== config.policyDigest || row.revision_id !== config.revision.id || source.participant_user_id !== config.participantUserId) throw new ReadError("denied", true);
      return view(row, source);
    } catch (error) {
      if (error instanceof ReadError && error.code === "denied") await db.withAdvisoryLock(`neo-firecrawl-read:${source.id}`,
        () => eraseContent(db, source.id, source.workspace_id));
      throw error;
    }
  }

  async function run(command: OutboxCommand<unknown, string>) {
    const id = commandId(command);
    const recovery: { save?: () => Promise<unknown> } = {};
    const save = async (write: () => Promise<unknown>) => {
      recovery.save = write;
      await write();
      recovery.save = undefined;
    };
    const runLocked = () => db.withAdvisoryLock(`neo-firecrawl-read:${id}`, async () => {
      const row = await loadCommandRow(db, command, id);
      if (!row || terminal(row.state)) return;
      if (row.state === "starting") {
        await finish(db, row, "unknown", "transport", null);
        return;
      }
      const starting = row.state === "queued";
      const input = row.request_json;
      if (!input || millis(row.deadline) - now() < 500) {
        await finish(db, row, starting ? "failed" : "unknown", "timeout", starting ? waived : null);
        return;
      }

      let config: Awaited<ReturnType<typeof authorize>>;
      let transport: ReturnType<typeof firecrawlTransport>;
      try {
        config = await authorize({ workspaceId: row.workspace_id, taskId: row.task_id }, input);
        if (row.policy_digest !== config.policyDigest || row.revision_id !== config.revision.id ||
          row.participant_user_id !== config.participantUserId) throw new ReadError("denied", true);
        const auth = config.revision.manifest.auth;
        const credential = auth.profile === "bearer" && auth.credentialRef ? await deps.resolveCredential?.(auth.credentialRef) : undefined;
        if (auth.profile !== "none" && (auth.profile !== "bearer" || !credential)) throw new ReadError("disabled", true);
        transport = firecrawlTransport(config.origin, credential);
      } catch (error) {
        const reason = error instanceof ReadError ? error.code : "transport";
        await finish(db, row, starting ? "failed" : "unknown", reason, starting ? waived : null);
        if (reason === "denied") await eraseContent(db, row.id, row.workspace_id);
        return;
      }

      const { limits } = config.policy;
      const remainingMs = millis(row.deadline) - now();
      if (remainingMs < (starting ? limits.timeoutMs + 500 : 500) || (!starting && row.polls >= limits.polls)) {
        await finish(db, row, starting ? "failed" : "unknown", remainingMs < 500 || starting ? "timeout" : "poll_limit",
          starting ? waived : null);
        return;
      }
      const marked = starting ? await db.transaction(async (tx) => {
        const scope = await firecrawlCostInput(tx, row);
        if (!scope) return false;
        const occurredAt = new Date(now());
        const estimateNgnMinor = await boundOperatingCost(tx, { ...scope, occurredAt, quantity: String(row.reserved_credits) });
        const budget = await reserveOperatingCost(tx, { ...scope, occurredAt, estimateNgnMinor });
        if (budget.kind === "paused") {
          await finish(tx, row, "failed", "budget", waived);
          return false;
        }
        if (budget.kind === "replay") return false;
        const claimed = await tx.execute("UPDATE neo_firecrawl_reads SET state='starting' WHERE id=$1 AND state='queued'", [row.id]);
        if (!claimed.changes) throw new ReadError("conflict", true);
        return true;
      }) : (await db.execute("UPDATE neo_firecrawl_reads SET polls=polls+1 WHERE id=$1 AND state='polling'", [row.id])).changes === 1;
      if (!marked) return;
      if (starting) row.state = "starting";

      let cost: Cost | null = null;
      let errorReference: string | undefined;
      try {
        const path = starting ? config.wire.path : `${asyncPath(row.operation)}/${row.provider_job_id}${row.cursor ?? ""}`;
        if (!starting && !validReference(row.provider_job_id)) throw new ReadError("malformed", true);
        const callLimits = { bytes: limits.bytes, timeoutMs: Math.min(limits.timeoutMs + 500, remainingMs) };
        const json = await transport.call(path, callLimits, starting ? config.wire.body : undefined);
        if (validReference(json.jobId)) errorReference = json.jobId;
        const isJob = row.operation === "crawl" || row.operation === "batch";
        if (starting && isJob) {
          if (json.success !== true || !validReference(json.id)) throw new ReadError("malformed");
          const jobId = json.id;
          await save(async () => {
            const stored = await db.execute(`UPDATE neo_firecrawl_reads SET state='polling', provider_job_id=$1
              WHERE id=$2 AND used_credits IS NULL AND NOT source_erased
                AND (state='starting' OR (state='polling' AND provider_job_id=$1))`, [jobId, row.id]);
            if (stored.changes) defer(250, row);
          });
          return;
        }
        if (isJob && json.status === "scraping" && row.cursor === null) defer(500, row);

        if (isJob ? !["completed", "failed", "cancelled"].includes(String(json.status)) : json.success !== true) {
          throw new ReadError("malformed");
        }
        if (integer(json.creditsUsed, 0, 2_147_483_647)) cost = { credits: json.creditsUsed, basis: "measured" };
        else if (!isJob && (json.creditsUsed === undefined || json.creditsUsed === null)) {
          let blocked = false;
          if (row.operation === "scrape" || row.operation === "extract") {
            const metadata = object(object(json.data).metadata);
            if (metadata.provider || !integer(metadata.statusCode, 100, 599)) throw new ReadError("cost");
            blocked = [401, 403, 429].includes(metadata.statusCode);
          } else if (row.operation === "search") resultList(object(json.data).web);
          else resultList(json.links);
          cost = { credits: blocked ? 0 : config.credits, basis: "estimated" };
        }
        if (!cost || cost.credits > row.reserved_credits) throw new ReadError("cost");
        if (isJob && json.status !== "completed") throw new ReadError("denied");
        if (isJob && (!integer(json.total, 0, config.count) || !integer(json.completed, 0, json.total))) throw new ReadError("malformed");

        const records = isJob ? resultList(json.data)
          : row.operation === "search" ? resultList(object(json.data).web)
          : row.operation === "map" ? resultList(json.links) : [json.data];
        const offset = (row.cursor ? Number(row.cursor.slice(6)) : 0) + records.length;
        if (records.length > config.count || (isJob && offset > Number(json.completed))) throw new ReadError("malformed");
        const evidence = row.result_json ?? [];
        let partial = row.reason === "partial" || Boolean(json.warning);
        for (const item of records) {
          let entry: ReadEvidence;
          try {
            entry = readEvidence(input, config.policy, item, stamp(now()));
          } catch (error) {
            if (error instanceof ReadError && (isJob || row.operation === "search" || row.operation === "map")) {
              partial = true;
              continue;
            }
            throw error;
          }
          if (evidence.some((previous) => previous.url === entry.url)) {
            partial = true;
            continue;
          }
          evidence.push(entry);
        }

        const next = isJob ? firecrawlCursor(json.next, config.origin, path.split("?")[0]!) : null;
        if (next && (next === row.cursor || offset >= config.count || records.length === 0 ||
          Number(next.slice(6)) !== offset)) throw new ReadError("malformed");
        const saved = isJob || row.operation === "scrape" || row.operation === "extract" ? evidence.length : 0;
        const reference = row.provider_job_id ?? (validReference(json.id) ? json.id : null);
        if (next) {
          await db.execute(`UPDATE neo_firecrawl_reads SET reason=$1,cursor=$2,result_json=$3::jsonb,received_results=$4,fetched_at=$5
            WHERE id=$6 AND state='polling'`, [partial ? "partial" : null, next, JSON.stringify(evidence),
            saved, row.fetched_at ?? stamp(now()), row.id]);
          defer(250, row);
        }

        partial ||= isJob && (Number(json.total) !== offset || Number(json.completed) !== evidence.length ||
          (input.operation === "batch" && evidence.length !== config.count));
        let reason = partial ? "partial" : null;
        if (row.operation === "crawl") {
          const checkMs = Math.min(limits.timeoutMs + 500, millis(row.deadline) - now());
          const canCheck = row.polls + 1 < limits.polls && checkMs >= 500 && !row.crawl_errors_checked &&
            (await db.execute(`UPDATE neo_firecrawl_reads SET crawl_errors_checked=TRUE,polls=polls+1
              WHERE id=$1 AND state='polling' AND NOT crawl_errors_checked`, [row.id])).changes === 1;
          try {
            if (!canCheck) throw new ReadError("poll_limit");
            const errors = await transport.call(`/v2/crawl/${row.provider_job_id}/errors`, { bytes: limits.bytes, timeoutMs: checkMs });
            if (resultList(errors.errors).length + resultList(errors.robotsBlocked).length) reason = "partial";
          } catch (error) {
            if (!(error instanceof ReadError)) throw error;
            reason = "completeness_unknown";
          }
        }

        await save(() => finish(db, row, reason ? "partial" : "complete", reason, cost, {
          evidence, pages: saved, reference, fetchedAt: row.fetched_at ?? stamp(now()),
        }));
      } catch (error) {
        if (error instanceof DeferredCommandError) throw error;
        if (!(error instanceof ReadError)) throw error;
        if (!starting && ["retry_after", "transport", "timeout"].includes(error.code) && !cost) {
          const retryMs = error.retryMs || 500;
          if (row.polls + 1 < limits.polls && now() + retryMs + 500 < millis(row.deadline)) defer(retryMs, row);
        }
        if (starting && (error.notSent || error.refusal?.preflight)) cost = waived;
        else if (starting && error.refusal?.status === 408 && error.refusal.empty &&
          (row.operation === "scrape" || row.operation === "extract")) cost = { credits: 0, basis: "estimated" };
        await save(() => finish(db, row, cost ? "failed" : "unknown", error.code, cost, undefined, error.refusal?.jobId ?? errorReference));
      }
    });

    try {
      await runLocked();
    } catch (error) {
      if (!recovery.save || !canRetrySave(error)) throw error;
      // A lost connection also loses the advisory lock. Retry just the guarded save on a fresh connection.
      await retrySave(recovery.save);
    }
  }

  function defer(delay: number, row: Row): never {
    const next = Math.min(now() + delay, millis(row.deadline));
    throw new DeferredCommandError(stamp(next));
  }

  return { submit, get, run };
}

async function firecrawlCostInput(db: AppDatabase, row: Row) {
  const workspace = await db.queryOne<{ environment: AppEnv; market: string; task_id: string | null; started_at: string | Date | null }>(`
    SELECT w.environment,w.country_code AS market,t.id AS task_id,r.occurred_at AS started_at FROM neo_workspaces w
    LEFT JOIN neo_tasks t ON t.tenant_id=w.id AND t.id=$2
    LEFT JOIN neo_cost_reservations r ON r.workspace_id=w.id AND r.environment=w.environment
      AND r.source_operation_id=$3 AND r.attempt_id='read' AND r.category='read'
    WHERE w.id=$1`, [row.workspace_id, row.task_id, row.id]);
  if (!workspace) return;
  return {
    workspaceId: row.workspace_id, participantId: row.participant_user_id ?? undefined,
    taskId: workspace.task_id ?? undefined, environment: workspace.environment, market: workspace.market,
    activityId: row.id, sourceOperationId: row.id, attemptId: "read", category: "read",
    capability: "public_read", provider: "firecrawl", product: "firecrawl", operation: row.operation,
    unit: "credit", occurredAt: new Date(workspace.started_at ?? row.submitted_at), volumeAccount: row.provider_id,
  };
}

async function meterFirecrawl(db: AppDatabase, row: Row, state: State, cost: Cost | null, version?: number) {
  if (row.source_erased || row.state === "queued" || row.cached_read_id) return;
  await observeOperatingCost(db, "firecrawl_settlement", async () => {
    const key = await firecrawlCostInput(db, row);
    if (!key) return;
    const outcome: CostInput["outcome"] = state === "unknown" ? "unknown" : state === "complete" ? "success" : "failure";
    const evidence: CostInput["evidence"] = !cost ? "pending"
      : cost.basis === "estimated" ? "estimated" : cost.basis === "waived" ? "non_billable" : "actual";
    const quantity = cost ? String(cost.credits) : null;
    const ref = cost ? `firecrawl:${row.id}:settlement:${version ?? 0}` : undefined;
    if (version && quantity !== null && ref) {
      const original = await findCurrentCost(db, key);
      const rate = original?.rate_id ? await findCostRateVersion(db, original.rate_id) : undefined;
      // A tiered invoice correction needs the provider's amount for the affected period.
      if (original && rate && !rate.metered_by_volume && original.amount_minor !== null) {
        const price = await priceCostQuantity(db, rate, quantity);
        await adjustCost(db, { ...key, eventId: original.root_id, reconciliationRef: ref, amountMinor: price.amount,
          currency: rate.currency, quantity });
        await reconcileOperatingReservation(db, key);
        return;
      }
      if (original?.amount_minor != null) return;
    }
    await recordCost(db, { ...key, outcome, evidence, quantity, reconciliationRef: ref }, Boolean(ref));
    await reconcileOperatingReservation(db, key);
  });
}

const utcMonth = (time: string) => `${time.slice(0, 7)}-01`;

async function finish(db: AppDatabase, row: Row, state: State, reason: string | null, cost: Cost | null,
  result?: { evidence: ReadEvidence[]; pages: number; reference: string | null; fetchedAt: string | Date }, errorReference?: string) {
  return db.transaction(async (tx) => {
    if (row.participant_user_id) await tx.queryOne("SELECT id FROM users WHERE id=$1 FOR SHARE", [row.participant_user_id]);
    if (!await lockReadWorkspace(tx, row.workspace_id)) return false;
    const bookedAt = cost ? await databaseClock(tx) : null;
    const changed = await tx.execute(`UPDATE neo_firecrawl_reads SET state=$1,reason=$2,used_credits=$3,cost_basis=$4,booked_at=$5,
      result_json=CASE WHEN expires_at > clock_timestamp() THEN $6::jsonb ELSE NULL END,
      received_results=$7, cursor=NULL, fetched_at=$8, provider_job_id=$9,
      source_addresses=CASE WHEN $3::integer IS NULL THEN source_addresses ELSE NULL END,
      request_json=CASE WHEN $1='unknown' THEN NULL ELSE request_json END
      WHERE id=$10 AND (state=$11 OR ($11='starting' AND state='unknown' AND reason='transport'))
        AND used_credits IS NULL AND (NOT source_erased OR $4='operator')`,
    [state, reason, cost?.credits ?? null, cost?.basis ?? null, bookedAt,
      result ? JSON.stringify(result.evidence) : null, result?.pages ?? 0,
      state === "unknown" ? null : result?.fetchedAt ?? row.fetched_at, result?.reference ?? row.provider_job_id ?? errorReference, row.id, row.state]);
    if (changed.changes) await meterFirecrawl(tx, row, state, cost);
    if (changed.changes && bookedAt) await enqueue(tx, row, PRUNE, stamp(millis(bookedAt) + SETTLED_RETENTION_MS));
    return changed.changes === 1;
  });
}

type Operator = { cookie?: string; secret?: string };
type Decision = { used: false } | { used: true; credits: number; confirmOverageCredits?: number };

async function lockReadWorkspace(db: AppDatabase, workspaceId: string) {
  return db.queryOne("SELECT id FROM neo_workspaces WHERE id=$1 FOR KEY SHARE", [workspaceId]);
}

async function lockOperatorRead(db: AppDatabase, id: string, action: "settle" | "correct") {
  const scope = await db.queryOne<{ workspace_id: string; participant_user_id: string | null }>(
    "SELECT workspace_id,participant_user_id FROM neo_firecrawl_reads WHERE id=$1", [id]);
  if (scope?.participant_user_id) await db.queryOne("SELECT id FROM users WHERE id=$1 FOR SHARE", [scope.participant_user_id]);
  if (!scope || !await lockReadWorkspace(db, scope.workspace_id)) return undefined;
  return db.queryOne<Row>(`SELECT * FROM neo_firecrawl_reads WHERE id=$1 AND workspace_id=$2 AND
    ${action === "settle" ? "state='unknown' AND used_credits IS NULL" : "cost_basis='operator'"} FOR UPDATE`, [id, scope.workspace_id]);
}

function confirmCost(row: Row, credits: number, confirmation?: number) {
  if (!integer(credits, 0, 2_147_483_647) || (row.source_erased && credits !== row.reserved_credits)
    || (credits > row.reserved_credits && credits !== confirmation)) throw new ReadError("cost", true);
}

async function settlementActor(db: AppDatabase, { cookie, secret }: Operator) {
  const context = await adminSessionContext(db, cookie, secret);
  if (!context) throw new ReadError("denied", true);
  if (!await db.queryOne("SELECT id FROM users WHERE id=$1 AND identity_state <> 'erased' FOR SHARE", [context.user.id])) {
    throw new ReadError("denied", true);
  }
  await db.queryOne("SELECT id FROM admin_sessions WHERE id=$1 FOR SHARE", [context.session.id]);
  const actor = await adminSessionContext(db, cookie, secret);
  if (actor?.role !== "super_admin" || actor.session.role !== "super_admin") throw new ReadError("denied", true);
  return { actorType: "admin" as const, actorId: actor.user.id };
}

export function createFirecrawlSettlement(db: AppDatabase) {
  return {
    list: (operator: Operator, after = "") => db.transaction(async (tx) => {
      await settlementActor(tx, operator);
      return tx.query(`SELECT id,submitted_at,operation,provider_job_id,reserved_credits,source_erased
        FROM neo_firecrawl_reads WHERE state='unknown' AND used_credits IS NULL AND id > $1 ORDER BY id LIMIT 50`, [after]);
    }),
    listDetached: (operator: Operator, after = "") => db.transaction(async (tx) => {
      await settlementActor(tx, operator);
      return tx.query(`SELECT provider_id,detached_credits FROM neo_firecrawl_credit_buckets
        WHERE workspace_id IS NULL AND scope_key='provider' AND month=DATE '0001-01-01'
          AND detached_credits > 0 AND provider_id > $1 ORDER BY provider_id LIMIT 50`, [after]);
    }),
    inspect: (operator: Operator, id: string) => db.transaction(async (tx) => {
      const actor = await settlementActor(tx, operator);
      const record = await tx.queryOne(`SELECT submitted_at,operation,source_addresses,provider_job_id,reserved_credits,
        source_erased,used_credits,settlement_version FROM neo_firecrawl_reads
        WHERE id=$1 AND ((state='unknown' AND used_credits IS NULL) OR cost_basis='operator')`, [id]);
      if (record) await insertAuditLogAsync(tx, { actor, action: "firecrawl.read.inspected", entityType: "neo_firecrawl_read",
        entityId: id, before: null, after: null });
      return record;
    }),
    settle: (operator: Operator, id: string, decision: Decision) => db.transaction(async (tx) => {
      const actor = await settlementActor(tx, operator);
      const row = await lockOperatorRead(tx, id, "settle");
      if (!row) throw new ReadError("conflict", true);
      if (decision.used !== true && decision.used !== false) throw new ReadError("cost", true);
      const credits = decision.used ? decision.credits : 0;
      if (decision.used && credits === 0) throw new ReadError("cost", true);
      confirmCost(row, credits, decision.used ? decision.confirmOverageCredits : undefined);
      if (!await finish(tx, row, "failed", "operator_settled", { credits, basis: "operator" })) throw new ReadError("conflict", true);
      await insertAuditLogAsync(tx, { actor, action: "firecrawl.read.settled", entityType: "neo_firecrawl_read",
        entityId: id, before: { reservedCredits: row.reserved_credits }, after: { credits, basis: "operator", ...(credits > row.reserved_credits ? { confirmedOverageCredits: credits } : {}) } });
      return { credits, basis: "operator" as const };
    }),
    correct: (operator: Operator, id: string, input: { expectedVersion: number; credits: number; confirmOverageCredits?: number }) =>
      db.transaction(async (tx) => {
        const actor = await settlementActor(tx, operator);
        const row = await lockOperatorRead(tx, id, "correct");
        if (!row || row.settlement_version !== input.expectedVersion || row.used_credits === input.credits) throw new ReadError("conflict", true);
        confirmCost(row, input.credits, input.confirmOverageCredits);
        const version = row.settlement_version + 1;
        await tx.execute("UPDATE neo_firecrawl_reads SET used_credits=$1,settlement_version=$2 WHERE id=$3",
          [input.credits, version, id]);
        await meterFirecrawl(tx, row, row.state, { credits: input.credits, basis: "operator" }, version);
        await insertAuditLogAsync(tx, { actor, action: "firecrawl.read.corrected", entityType: "neo_firecrawl_read", entityId: id,
          before: { credits: row.used_credits, version: row.settlement_version }, after: { credits: input.credits, version, ...(input.credits > row.reserved_credits ? { confirmedOverageCredits: input.credits } : {}) } });
        return { credits: input.credits, version };
      }),
    bookDetached: (operator: Operator, providerId: string, credits: number) => db.transaction(async (tx) => {
      const actor = await settlementActor(tx, operator);
      if (!integer(credits, 1, 2_147_483_647)) throw new ReadError("cost", true);
      await tx.queryOne("SELECT id FROM neo_provider_definitions WHERE id=$1 FOR NO KEY UPDATE", [providerId]);
      const month = utcMonth(await databaseClock(tx));
      const hold = await tx.execute(`UPDATE neo_firecrawl_credit_buckets SET
        credits=credits-$2, detached_credits=detached_credits-$2
        WHERE provider_id=$1 AND workspace_id IS NULL AND scope_key='provider' AND month=DATE '0001-01-01'
          AND detached_credits = $2`, [providerId, credits]);
      if (hold.changes !== 1) throw new ReadError("conflict", true);
      await tx.execute(`INSERT INTO neo_firecrawl_credit_buckets (provider_id,workspace_id,scope_key,month,credits,pages)
        VALUES ($1,NULL,'provider',$2,$3,0) ON CONFLICT (provider_id,workspace_id,scope_key,month)
        DO UPDATE SET credits=neo_firecrawl_credit_buckets.credits+excluded.credits`,
      [providerId, month, credits]);
      await insertAuditLogAsync(tx, { actor, action: "firecrawl.detached.booked", entityType: "neo_provider",
        entityId: providerId, before: null, after: { credits, basis: "operator" } });
    }),
  };
}

async function cachedSource(db: AppDatabase, row: Row): Promise<Row> {
  if (!row.cached_read_id) return row;
  return (await db.queryOne<Row>(`SELECT * FROM neo_firecrawl_reads
    WHERE id=$1 AND workspace_id=$2 AND task_id=$3`, [row.cached_read_id, row.workspace_id, row.task_id])) ?? row;
}

async function enqueue(db: AppDatabase, row: Row, commandType: typeof RUN | typeof EXPIRE | typeof PRUNE, notBefore: string) {
  await enqueueOutboxCommand(db, { tenantId: row.workspace_id, domain: FIRECRAWL_DOMAIN,
    commandType, commandContractVersion: CONTRACT, aggregateType: commandType, aggregateId: row.id,
    idempotencyKey: `${commandType}:${row.id}`, provider: "firecrawl", orderingSequence: 1,
    payload: { id: row.id }, notBefore });
}

function commandId(command: OutboxCommand<unknown, string>) {
  const id = object(command.payload).id;
  if (!validReference(id) || id !== command.aggregateId) throw new ReadError("policy", true);
  return id;
}

async function loadCommandRow(db: AppDatabase, command: OutboxCommand<unknown, string>, id: string) {
  return db.queryOne<Row>("SELECT * FROM neo_firecrawl_reads WHERE id=$1 AND workspace_id=$2", [id, command.tenantId]);
}

async function eraseContent(db: AppDatabase, id: string, workspaceId: string) {
  await db.execute("UPDATE neo_firecrawl_reads SET request_json=NULL, result_json=NULL, cursor=NULL WHERE id=$1 AND workspace_id=$2",
    [id, workspaceId]);
}

function retryableHandler(handler: (db: AppDatabase, command: OutboxCommand<unknown, string>) => Promise<unknown>) {
  return async (db: AppDatabase, command: OutboxCommand<unknown, string>) => {
    try {
      return await handler(db, command);
    } catch (error) {
      if (error instanceof DeferredCommandError || error instanceof ReadError) throw error;
      throw new TransientProviderError("Public read persistence needs a retry.");
    }
  };
}

export function registerFirecrawlQueue(service?: ReturnType<typeof createFirecrawlReadService>) {
  return defineDomainQueueRegistration({
    schemaVersion: "neo-domain-queue-registration-v1",
    domain: FIRECRAWL_DOMAIN, commandContractVersion: CONTRACT, eventContractVersion: "neo-firecrawl-events-v1",
    inbox: {},
    outbox: {
      [RUN]: retryableHandler(async (db, command) => {
        if (service) return service.run(command);
        const id = commandId(command);
        await db.withAdvisoryLock(`neo-firecrawl-read:${id}`, async () => {
          const row = await loadCommandRow(db, command, id);
          if (!row || terminal(row.state)) return;
          await finish(db, row, row.state === "queued" ? "failed" : "unknown", "disabled", row.state === "queued" ? waived : null);
          await eraseContent(db, id, command.tenantId);
        });
      }),
      [EXPIRE]: retryableHandler(async (db, command) => {
        const id = commandId(command);
        await db.withAdvisoryLock(`neo-firecrawl-read:${id}`, async () => {
          const row = await loadCommandRow(db, command, id);
          if (!row) return;
          if (millis(row.expires_at) > millis(await databaseClock(db))) throw new DeferredCommandError(stamp(row.expires_at));
          if (!terminal(row.state)) {
            const queued = row.state === "queued";
            await finish(db, row, queued ? "failed" : "unknown", "timeout", queued ? waived : null);
          }
          await eraseContent(db, id, row.workspace_id);
          if (row.booked_at) await enqueue(db, row, PRUNE, stamp(millis(row.booked_at) + SETTLED_RETENTION_MS));
        });
      }),
      [PRUNE]: retryableHandler(async (db, command) => {
        const id = commandId(command);
        const row = await db.queryOne<{ due_at: string | Date }>(`SELECT booked_at + interval '720 hours' AS due_at
          FROM neo_firecrawl_reads WHERE id=$1 AND workspace_id=$2 AND booked_at IS NOT NULL`, [id, command.tenantId]);
        if (!row) return;
        if (millis(row.due_at) > millis(await databaseClock(db))) throw new DeferredCommandError(stamp(row.due_at));
        await db.execute(`DELETE FROM neo_firecrawl_reads WHERE id=$1 AND workspace_id=$2
          AND booked_at <= clock_timestamp() - interval '720 hours'`, [id, command.tenantId]);
      }),
    },
  });
}
