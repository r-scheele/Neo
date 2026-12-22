import { createHash, randomUUID } from "node:crypto";
import type { AppDatabase } from "../shared/db";
import { DeferredCommandError, enqueueOutboxCommand, type OutboxCommand } from "../shared/durable-queue";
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
const CONTRACT = "neo-firecrawl-commands-v1";
const RETENTION_MS = 15 * 60_000;

type Scope = { workspaceId: string; taskId: string };
type Configuration = {
  policy: ReadPolicy;
  revisionId: string;
};
type Dependencies = {
  environment: AppEnv;
  // This resolver checks the current task, workspace entitlement and that the input is approved public data.
  authorize: (scope: Scope, request: ReadRequest) => Promise<Configuration | undefined>;
  resolveCredential?: (reference: string) => Promise<string | undefined>;
  now?: () => number;
};
type State = "queued" | "starting" | "polling" | "unknown" | "complete" | "partial" | "failed";
type Row = {
  id: string; workspace_id: string; task_id: string; provider_id: string; revision_id: string;
  policy_digest: string; request_digest: string; operation: ReadOperation; request_json: ReadRequest | null;
  state: State; reason: string | null; reserved_credits: number; used_credits: number | null; provider_job_id: string | null;
  cached_read_id: string | null;
  cursor: string | null; polls: number; received_results: number; received_bytes: number; result_json: ReadEvidence[] | null;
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
    return { ...prepared, wire, policy: config.policy, revision, origin, policyDigest: digest(config.policy) };
  }

  async function submit(scope: Scope, requestId: string, input: ReadRequest) {
    if (!validReference(scope.workspaceId) || !validReference(scope.taskId) || !validReference(requestId)) {
      throw new ReadError("policy", true);
    }
    const config = await authorize(scope, input);
    const requestDigest = digest(config.request);
    return db.transaction(async (tx) => {
      // All providers acquiring or holding space in this table take the same provider row lock.
      await tx.queryOne("SELECT id FROM neo_provider_definitions WHERE id = $1 FOR UPDATE", [config.revision.provider_id]);
      const existing = await tx.queryOne<Row>(
        "SELECT * FROM neo_firecrawl_reads WHERE workspace_id=$1 AND task_id=$2 AND request_id=$3",
        [scope.workspaceId, scope.taskId, requestId]);
      if (existing) {
        if (existing.request_digest !== requestDigest || existing.policy_digest !== config.policyDigest
          || existing.revision_id !== config.revision.id) throw new ReadError("conflict", true);
        return view(existing, await cachedSource(tx, existing));
      }

      const cached = await tx.queryOne<Row>(`SELECT * FROM neo_firecrawl_reads
        WHERE workspace_id=$1 AND task_id=$2 AND revision_id=$3 AND policy_digest=$4 AND request_digest=$5
          AND state='complete' AND expires_at > $6 AND result_json IS NOT NULL
        ORDER BY fetched_at DESC LIMIT 1`,
      [scope.workspaceId, scope.taskId, config.revision.id, config.policyDigest, requestDigest, stamp(now())]);
      if (cached) {
        const alias = (await tx.queryOne<Row>(`INSERT INTO neo_firecrawl_reads (
          id, workspace_id, task_id, request_id, provider_id, revision_id, policy_digest, request_digest,
          operation, state, reserved_credits, used_credits, reserved_pages, deadline,
          expires_at, fetched_at, provider_job_id, cached_read_id
        ) SELECT $1, workspace_id, task_id, $2, provider_id, revision_id, policy_digest, request_digest,
          operation, 'complete', 0, 0, 0, deadline, expires_at,
          fetched_at, provider_job_id, id FROM neo_firecrawl_reads WHERE id=$3
        RETURNING *`, [randomUUID(), requestId, cached.id]))!;
        return view(alias, cached);
      }

      const { limits } = config.policy;
      const quota = (await tx.queryOne<{
        provider: number; workspace: number; task: number; operation: number; pages: number; active: number;
      }>(`SELECT coalesce(sum(credits),0)::float8 AS provider,
        coalesce(sum(credits) FILTER (WHERE workspace_id=$2),0)::float8 AS workspace,
        coalesce(sum(credits) FILTER (WHERE workspace_id=$2 AND task_id=$3),0)::float8 AS task,
        coalesce(sum(credits) FILTER (WHERE workspace_id=$2 AND operation=$4),0)::float8 AS operation,
        coalesce(sum(reserved_pages) FILTER (WHERE workspace_id=$2 AND task_id=$3),0)::float8 AS pages,
        count(*) FILTER (WHERE state IN ('queued','starting','polling','unknown') AND deadline > $5)::float8 AS active
        FROM (SELECT *, coalesce(used_credits,reserved_credits) AS credits FROM neo_firecrawl_reads WHERE provider_id=$1) reads`,
      [config.revision.provider_id, scope.workspaceId, scope.taskId, config.request.operation, stamp(now())]))!;
      if (quota.active >= limits.concurrency) throw new ReadError("busy", true);
      if (quota.provider + config.credits > limits.providerCredits || quota.workspace + config.credits > limits.workspaceCredits
        || quota.task + config.credits > limits.taskCredits || quota.operation + config.credits > limits.operationCredits[config.request.operation]!
        || quota.pages + config.pages > limits.taskPages) throw new ReadError("budget", true);

      const id = randomUUID();
      const deadline = stamp(now() + limits.durationMs);
      const expiry = stamp(now() + RETENTION_MS);
      const row = (await tx.queryOne<Row>(`INSERT INTO neo_firecrawl_reads (
        id, workspace_id, task_id, request_id, provider_id, revision_id, policy_digest, request_digest,
        operation, request_json, state, reserved_credits, reserved_pages, deadline, expires_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,'queued',$11,$12,$13,$14) RETURNING *`,
      [id, scope.workspaceId, scope.taskId, requestId, config.revision.provider_id, config.revision.id, config.policyDigest,
        requestDigest, config.request.operation, JSON.stringify(config.request), config.credits, config.pages, deadline, expiry]))!;
      await enqueue(tx, row, RUN, stamp(now()));
      await enqueue(tx, row, EXPIRE, expiry);
      return view(row);
    }, { requireTopLevel: true });
  }

  function view(row: Row, source = row) {
    const expired = now() >= millis(row.expires_at);
    const fresh = !expired && source.result_json !== null
      && (row.state === "complete" || row.state === "partial");
    return {
      id: row.id, state: row.state, reason: row.reason,
      retrieval: fresh ? "fresh" as const : expired ? "expired" as const : "unavailable" as const,
      cacheHit: row.cached_read_id !== null, providerRevision: row.revision_id, providerReference: row.provider_job_id,
      schemaRevision: source.request_json?.operation === "extract" ? source.request_json.schemaRevision : null,
      fetchedAt: row.fetched_at && stamp(row.fetched_at), expiresAt: stamp(row.expires_at),
      credits: row.used_credits,
      evidence: fresh ? source.result_json! : [],
    };
  }

  async function get(scope: Scope, id: string) {
    const row = await db.queryOne<Row>("SELECT * FROM neo_firecrawl_reads WHERE id=$1 AND workspace_id=$2 AND task_id=$3",
      [id, scope.workspaceId, scope.taskId]);
    if (!row || now() >= millis(row.expires_at)) return undefined;
    const source = await cachedSource(db, row);
    if (!source.request_json) return undefined;
    try {
      const config = await authorize(scope, source.request_json);
      if (row.policy_digest !== config.policyDigest || row.revision_id !== config.revision.id) throw new ReadError("denied", true);
      return view(row, source);
    } catch (error) {
      if (error instanceof ReadError) await db.withAdvisoryLock(`neo-firecrawl-read:${source.id}`,
        () => eraseContent(db, source.id, source.workspace_id));
      throw error;
    }
  }

  async function run(command: OutboxCommand<unknown, string>) {
    const id = commandId(command);
    return db.withAdvisoryLock(`neo-firecrawl-read:${id}`, async () => {
      const row = await loadCommandRow(db, command, id);
      if (!row || terminal(row.state)) return;
      if (row.state === "starting") {
        await finish(row, "unknown", "transport");
        return;
      }
      if (!row.request_json || now() + 20 > millis(row.deadline)) {
        await finish(row, "failed", "timeout", row.state === "queued" ? 0 : null);
        return;
      }
      const input = row.request_json;
      let config: Awaited<ReturnType<typeof authorize>>;
      try {
        config = await authorize({ workspaceId: row.workspace_id, taskId: row.task_id }, input);
        if (row.policy_digest !== config.policyDigest || row.revision_id !== config.revision.id) throw new ReadError("denied", true);
      } catch (error) {
        if (!(error instanceof ReadError)) throw error;
        await finish(row, "failed", error.code, row.state === "queued" ? 0 : null);
        await eraseContent(db, row.id, row.workspace_id);
        return;
      }

      const starting = row.state === "queued";
      if (!starting && row.polls >= config.policy.limits.polls) {
        await finish(row, "failed", "poll_limit");
        return;
      }
      const remainingBytes = config.policy.limits.bytes - row.received_bytes;
      const auth = config.revision.manifest.auth;
      const credential = auth.profile === "bearer" && auth.credentialRef ? await deps.resolveCredential?.(auth.credentialRef) : undefined;
      if (auth.profile !== "none" && (auth.profile !== "bearer" || !credential)) {
        await finish(row, "failed", "disabled", starting ? 0 : null);
        return;
      }
      const transport = firecrawlTransport(config.origin, credential);
      const remainingMs = millis(row.deadline) - now();
      if (remainingBytes < 1 || remainingMs < 20) {
        await finish(row, "failed", remainingBytes < 1 ? "bytes" : "timeout", starting ? 0 : null);
        return;
      }
      await db.execute(starting ? "UPDATE neo_firecrawl_reads SET state='starting' WHERE id=$1"
        : "UPDATE neo_firecrawl_reads SET polls=polls+1 WHERE id=$1", [row.id]);

      let usage: number | null = null;
      try {
        const path = starting ? config.wire.path : `${asyncPath(row.operation)}/${row.provider_job_id}${row.cursor ?? ""}`;
        if (!starting && !validReference(row.provider_job_id)) throw new ReadError("malformed", true);
        const response = await transport.call(path, { bytes: remainingBytes,
          timeoutMs: Math.min(config.policy.limits.timeoutMs, remainingMs) }, starting ? config.wire.body : undefined);
        const isJob = row.operation === "crawl" || row.operation === "batch";
        const json = response.json;
        if (starting && isJob) {
          if (json.success !== true || !validReference(json.id)) throw new ReadError("malformed");
          await db.execute("UPDATE neo_firecrawl_reads SET state='polling', provider_job_id=$1, received_bytes=$2 WHERE id=$3",
            [json.id, response.bytes, row.id]);
          defer(250, row);
        }
        const receivedBytes = row.received_bytes + response.bytes;
        if (isJob && json.status === "scraping" && row.cursor === null) {
          await db.execute("UPDATE neo_firecrawl_reads SET received_bytes=$1 WHERE id=$2", [receivedBytes, row.id]);
          defer(500, row);
        }

        if (integer(json.creditsUsed, 0, 2_147_483_647)) usage = json.creditsUsed;
        if (usage === null || usage > row.reserved_credits) throw new ReadError("cost");
        if (isJob && (json.status === "failed" || json.status === "cancelled")) throw new ReadError("denied");
        if (isJob ? json.status !== "completed" : json.success !== true) throw new ReadError("malformed");
        if (isJob && (!integer(json.total, 0, config.count) || !integer(json.completed, 0, json.total))) {
          throw new ReadError("malformed");
        }

        const records = isJob ? resultList(json.data)
          : row.operation === "search" ? resultList(object(json.data).web)
          : row.operation === "map" ? resultList(json.links) : [json.data];
        const count = row.received_results + records.length;
        if (count > config.count || (isJob && count > Number(json.total))) throw new ReadError("malformed");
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
        if (next && (next === row.cursor || count >= config.count || records.length === 0 ||
          Number(next.slice(6)) !== count)) throw new ReadError("malformed");
        partial ||= isJob && !next && (Number(json.total) !== count || Number(json.completed) !== evidence.length ||
          (input.operation === "batch" && count !== config.count));
        const reference = row.provider_job_id ?? (validReference(json.id) ? json.id : null);
        await db.execute(`UPDATE neo_firecrawl_reads SET state=$1, reason=$2, used_credits=$3, cursor=$4,
          result_json=$5::jsonb, received_results=$6, received_bytes=$7, fetched_at=$8, provider_job_id=$9
          WHERE id=$10`,
        [next ? "polling" : partial ? "partial" : "complete",
          partial ? "partial" : null, next ? null : usage, next, JSON.stringify(evidence), count,
          receivedBytes, row.fetched_at ?? stamp(now()), reference, row.id]);
        if (next) defer(250, row);
      } catch (error) {
        if (error instanceof DeferredCommandError) throw error;
        if (!(error instanceof ReadError)) throw error;
        if (!starting && ["retry_after", "transport", "timeout"].includes(error.code)) {
          const retryMs = error.retryMs || 500;
          if (row.polls + 1 < config.policy.limits.polls && now() + retryMs + 20 < millis(row.deadline)) defer(retryMs, row);
        }
        const uncertain = starting && !error.notSent && usage === null && error.code !== "denied";
        await finish(row, uncertain ? "unknown" : "failed", error.code, error.notSent && starting ? 0 : usage);
      }
    });
  }

  function defer(delay: number, row: Row): never {
    const next = Math.min(now() + delay, millis(row.deadline));
    throw new DeferredCommandError(stamp(next));
  }

  async function finish(row: Row, state: State, reason: string, usage: number | null = null) {
    await db.execute(`UPDATE neo_firecrawl_reads SET state=$1, reason=$2, used_credits=$3,
      result_json=NULL, cursor=NULL WHERE id=$4`, [state, reason, usage, row.id]);
  }

  return { submit, get, run };
}

async function cachedSource(db: AppDatabase, row: Row): Promise<Row> {
  if (!row.cached_read_id) return row;
  return (await db.queryOne<Row>(`SELECT * FROM neo_firecrawl_reads
    WHERE id=$1 AND workspace_id=$2 AND task_id=$3`, [row.cached_read_id, row.workspace_id, row.task_id])) ?? row;
}

async function enqueue(db: AppDatabase, row: Row, commandType: typeof RUN | typeof EXPIRE, notBefore: string) {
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

export function registerFirecrawlQueue(service?: ReturnType<typeof createFirecrawlReadService>) {
  return defineDomainQueueRegistration({
    schemaVersion: "neo-domain-queue-registration-v1",
    domain: FIRECRAWL_DOMAIN, commandContractVersion: CONTRACT, eventContractVersion: "neo-firecrawl-events-v1",
    inbox: {},
    outbox: {
      [RUN]: async (db, command) => {
        if (service) return service.run(command);
        const id = commandId(command);
        await db.withAdvisoryLock(`neo-firecrawl-read:${id}`, async () => {
          await db.execute(`UPDATE neo_firecrawl_reads SET state = CASE WHEN state='queued' THEN 'failed' ELSE 'unknown' END,
            reason='disabled', used_credits = CASE WHEN state='queued' THEN 0 ELSE used_credits END,
            request_json=NULL, result_json=NULL, cursor=NULL
            WHERE id=$1 AND workspace_id=$2 AND state IN ('queued','starting','polling')`, [id, command.tenantId]);
        });
      },
      [EXPIRE]: async (db, command) => {
        const id = commandId(command);
        await db.withAdvisoryLock(`neo-firecrawl-read:${id}`, async () => {
          const row = await loadCommandRow(db, command, id);
          if (!row) return;
          if (millis(row.expires_at) > Date.now()) throw new DeferredCommandError(stamp(row.expires_at));
          await eraseContent(db, id, row.workspace_id);
        });
      },
    },
  });
}
