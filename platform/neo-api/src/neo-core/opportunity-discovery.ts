import { createHash, randomUUID } from "node:crypto";

import { lockSuperAdminActor } from "../commerce/admin-auth";
import { insertAuditLogAsync } from "../shared/audit";
import type { AppDatabase } from "../shared/db";
import { enqueueOutboxCommand, TransientProviderError } from "../shared/durable-queue";
import { defineDomainQueueRegistration } from "../shared/platform/domain-queue";
import { canonicalJsonString } from "./application-definition";
import {
  identifiesOpening, JSON_CONTRACTS, LEVER_PAGE_SIZE, mapFeedEntry, mapJsonRecord, nameKey, OPPORTUNITY_CONTRACT_VERSION,
  type OpportunityFacts, type ParsedListing, type SourceKind,
} from "./opportunity-contracts";
import { createPublicReader, type PublicFeed, type PublicReadResult } from "./public-read";

export const OPPORTUNITY_DOMAIN = "neo-opportunity";
const REFRESH = "neo_opportunity_refresh";
const COMMAND_CONTRACT = "neo-opportunity-commands-v1";
const DAY_MS = 86_400_000;
const MAX_PAGES = 10;
// A refresh stays inside the queue's 30 second lease: the budget stops new pages, and one read takes at most 5 seconds.
const RUN_BUDGET_MS = 15_000;
const READ_TIMEOUT_MS = 5_000;

export type PermissionScope = "discovery" | "submission";
type Operator = { cookie?: string; secret?: string };
type SourceRow = {
  id: string; source_key: string; kind: SourceKind; endpoint_url: string; link_hosts: string[]; issuer_key: string; issuer_name: string;
  authoritative: boolean; exhaustive: boolean; max_requests_per_day: number; min_interval_seconds: number; stale_after_seconds: number;
  refresh_sequence: number; next_fetch_at: Date | null; consecutive_failures: number; checkpoint: Checkpoint | null;
};
type Checkpoint = { version: string; runId: string; hash: string; etag?: string; lastModified?: string };
type Listing = Extract<ParsedListing, { facts: OpportunityFacts }>;
type ListingRow = {
  id: string; external_id: string; opportunity_id: string; content_hash: string; state: "open" | "withdrawn"; version: number;
  requisition_key: string | null; canonical_url: string | null;
};
export type RunOutcome = "complete" | "unchanged" | "partial" | "failed" | "denied" | "rate_limited" | "not_permitted" | "quota";
/** Plain usage counts. #517 owns turning them into cost events. */
export type RunCounts = { requests: number; bytes: number; parsed: number; rejected: number; changed: number; withdrawn: number };
export type RefreshResult = { runId: string; outcome: RunOutcome; reason?: string } & RunCounts;

export class NeoOpportunityError extends Error {
  constructor(readonly code: "invalid_input" | "forbidden" | "not_found" | "unavailable", message: string) {
    super(message);
    this.name = "NeoOpportunityError";
  }
}

const sha256 = (value: unknown) => createHash("sha256").update(canonicalJsonString(value)).digest("hex");
const iso = (at: number) => new Date(at).toISOString();

export function createOpportunityDiscovery(db: AppDatabase, dependencies: { now?: () => number } = {}) {
  const now = dependencies.now ?? Date.now;

  async function operatorAction<T>(operator: Operator, action: (tx: AppDatabase, actor: { actorType: "admin"; actorId: string }) => Promise<T>) {
    return await db.transaction(async (tx) => {
      const actor = await lockSuperAdminActor(tx, operator);
      if (!actor) throw new NeoOpportunityError("forbidden", "A super admin session is required.");
      return await action(tx, actor);
    });
  }

  /** Registers a source. It grants nothing: discovery and submission stay denied until each is decided. */
  async function registerSource(operator: Operator, input: {
    key: string; kind: SourceKind; board?: string; feedUrl?: string; linkHosts: string[]; issuerKey: string; issuerName: string;
    authoritative: boolean; exhaustive?: boolean; maxRequestsPerDay: number; minIntervalSeconds: number; staleAfterSeconds: number;
  }): Promise<string> {
    const endpoint = endpointFor(input);
    const host = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;
    if (!input.linkHosts.length || input.linkHosts.length > 20 || !input.linkHosts.every((value) => value.length <= 253 && host.test(value))
      || !input.issuerName.trim()) throw new NeoOpportunityError("invalid_input", "The source registration is invalid.");
    return await operatorAction(operator, async (tx, actor) => {
      const id = randomUUID();
      const row = {
        source_key: input.key, kind: input.kind, endpoint_url: endpoint, link_hosts: input.linkHosts, issuer_key: input.issuerKey,
        issuer_name: input.issuerName.trim(), authoritative: input.authoritative,
        // The ATS endpoints return the whole board. A feed usually holds only its latest entries.
        exhaustive: input.kind === "feed" ? input.exhaustive === true : true,
        max_requests_per_day: input.maxRequestsPerDay, min_interval_seconds: input.minIntervalSeconds, stale_after_seconds: input.staleAfterSeconds,
      };
      const columns = Object.keys(row);
      await tx.execute(`INSERT INTO neo_opportunity_sources (id, ${columns.join(", ")}) VALUES ($1, ${columns.map((_, index) => `$${index + 2}`).join(", ")})`,
        [id, ...Object.values(row)]);
      await insertAuditLogAsync(tx, { actor, action: "opportunity.source.registered", entityType: "neo_opportunity_source", entityId: id, before: null, after: row });
      return id;
    });
  }

  /** Records one decision for one scope. Granting discovery never grants submission. */
  async function decidePermission(operator: Operator, input: {
    sourceId: string; scope: PermissionScope; decision: "granted" | "denied"; evidenceUrl?: string; effectiveFrom?: string; effectiveUntil?: string; reviewAt?: string;
  }): Promise<void> {
    const instants = [input.effectiveFrom, input.effectiveUntil, input.reviewAt];
    if (!["discovery", "submission"].includes(input.scope) || !["granted", "denied"].includes(input.decision)
      || instants.some((value) => value !== undefined && !Number.isFinite(Date.parse(value)))
      || (input.decision === "granted" && (!input.reviewAt || !URL.canParse(input.evidenceUrl ?? "")))) {
      throw new NeoOpportunityError("invalid_input", "A grant needs its terms evidence and a review date.");
    }
    await operatorAction(operator, async (tx, actor) => {
      const before = await lockSource(tx, input.sourceId);
      if (!before) throw new NeoOpportunityError("not_found", "Source not found.");
      await recordDecision(tx, actor, { ...input, reason: "operator" }, now());
      if (input.scope === "discovery") await projectSource(tx, input.sourceId, now());
    });
  }

  /**
   * Asks for a refresh on behalf of any number of customers. They share one queued command, and a
   * source read within its interval is not read again.
   */
  async function requestRefresh(sourceId: string): Promise<"queued" | "already_queued" | "fresh" | "not_permitted"> {
    const at = now();
    // Almost every request stops here, so it costs one query.
    const source = await db.queryOne<Pick<SourceRow, "refresh_sequence" | "next_fetch_at" | "min_interval_seconds" | "consecutive_failures">
      & { permitted: boolean; command: string | null; command_at: string | null }>(
      `SELECT refresh_sequence, next_fetch_at, min_interval_seconds, consecutive_failures, command.status AS command, command.updated_at AS command_at, EXISTS (SELECT 1 FROM (${LATEST_PERMISSION} = 'discovery' ORDER BY sequence DESC LIMIT 1) permission WHERE ${inForce("$2")}) AS permitted
       FROM neo_opportunity_sources source
       LEFT JOIN outbox_commands command ON command.idempotency_key = 'neo-opportunity-refresh:' || source.id || ':' || source.refresh_sequence
       WHERE source.id = $1`, [sourceId, iso(at)]);
    if (!source) throw new NeoOpportunityError("not_found", "Source not found.");
    if (!source.permitted) return "not_permitted";
    if (source.next_fetch_at && source.next_fetch_at.getTime() > at) return "fresh";
    if (source.command === "dead_letter" || source.command === "cancelled") {
      // That command will never run. Give up on it and start the next one, after the same back-off as any other failed read.
      const next = Date.parse(source.command_at!) + backoff(source, source.consecutive_failures + 1);
      await db.execute(`UPDATE neo_opportunity_sources SET refresh_sequence = refresh_sequence + 1, consecutive_failures = consecutive_failures + 1,
        next_fetch_at = $3, checkpoint = NULL WHERE id = $1 AND refresh_sequence = $2`, [sourceId, source.refresh_sequence, iso(next)]);
      return await requestRefresh(sourceId);
    }
    if (source.command) return "already_queued";
    const { duplicate } = await enqueueOutboxCommand(db, {
      domain: OPPORTUNITY_DOMAIN, commandContractVersion: COMMAND_CONTRACT, commandType: REFRESH, provider: "internal",
      aggregateType: "neo_opportunity_source", orderingSequence: 1,
      // Its own ordering group, because the queue never runs a command behind a dead letter of the same group.
      aggregateId: `${sourceId}:${source.refresh_sequence}`, now: iso(at),
      payload: { sourceId, sequence: source.refresh_sequence },
      idempotencyKey: `neo-opportunity-refresh:${sourceId}:${source.refresh_sequence}`,
    });
    return duplicate ? "already_queued" : "queued";
  }

  /** Queues every permitted source that is due, and re-projects records whose supplying permission has lapsed. */
  async function scheduleDue(): Promise<number> {
    const at = now();
    await db.transaction(async (tx) => {
      const lapsed = await tx.query<{ id: string }>(
        "SELECT id FROM neo_opportunities WHERE status = 'open' AND permitted_until <= $1 LIMIT 1000", [iso(at)]);
      await project(tx, lapsed.map(({ id }) => id), at);
    });
    const due = await db.query<{ id: string }>(
      "SELECT id FROM neo_opportunity_sources WHERE next_fetch_at IS NULL OR next_fetch_at <= $1 ORDER BY next_fetch_at NULLS FIRST, id", [iso(at)]);
    let queued = 0;
    for (const { id } of due) if (await requestRefresh(id) === "queued") queued += 1;
    return queued;
  }

  async function refresh(sourceId: string, sequence: number): Promise<RefreshResult | undefined> {
    return await db.withAdvisoryLock(`neo-opportunity-source:${sourceId}`, async () => {
      const runId = randomUUID();
      const opened = await db.transaction(async (tx) => {
        const source = await lockSource(tx, sourceId);
        // Another delivery of this command already settled this refresh.
        if (!source || source.refresh_sequence !== sequence) return undefined;
        await tx.execute("UPDATE neo_opportunity_runs SET outcome = 'interrupted', finished_at = $2 WHERE source_id = $1 AND outcome = 'running'", [sourceId, iso(now())]);
        await tx.execute("INSERT INTO neo_opportunity_runs (id, source_id, started_at, outcome) VALUES ($1, $2, $3, 'running')", [runId, sourceId, iso(now())]);
        return { source, permission: await activePermission(tx, sourceId, "discovery", now()) };
      });
      if (!opened) return undefined;
      const read = await readSource(opened.source, opened.permission?.sequence, runId);
      return await db.transaction(async (tx) => await settle(tx, runId, opened.permission?.sequence, read));
    });
  }

  type SourceRead = {
    counts: RunCounts; outcome: RunOutcome; reason?: string; retryAt?: number; listings: ParsedListing[];
    hash?: string; validators?: { etag?: string; lastModified?: string };
  };

  async function readSource(source: SourceRow, permission: number | undefined, runId: string): Promise<SourceRead> {
    const counts: RunCounts = { requests: 0, bytes: 0, parsed: 0, rejected: 0, changed: 0, withdrawn: 0 };
    const read: SourceRead = { counts, outcome: "partial", listings: [] };
    const endpoint = new URL(source.endpoint_url);
    const reader = createPublicReader({
      allowedHosts: source.kind === "feed" ? [...new Set([endpoint.hostname, ...source.link_hosts])] : [endpoint.hostname],
      idleTimeoutMs: READ_TIMEOUT_MS, totalTimeoutMs: READ_TIMEOUT_MS, maxResponseBytes: 2_000_000, maxTextChars: 8_000,
      maxLinks: 1, maxFeedEntries: 500, maxJsonLdBlocks: 0, maxJsonLdChars: 0,
    }, { now });
    const checkpoint = source.checkpoint?.version === OPPORTUNITY_CONTRACT_VERSION ? source.checkpoint : undefined;
    const hashes: string[] = [];
    const started = performance.now();
    for (let page = 0; page < MAX_PAGES && performance.now() - started < RUN_BUDGET_MS; page += 1) {
      const refusal = permission === undefined ? "not_permitted" as const : await reserveRequest(source, permission, runId);
      if (refusal) return { ...read, outcome: page && refusal === "quota" ? "partial" : refusal, reason: refusal, retryAt: refusal === "quota" ? now() + DAY_MS / 24 : undefined };
      counts.requests += 1;
      if (source.kind === "lever") {
        endpoint.searchParams.set("skip", String(page * LEVER_PAGE_SIZE));
        endpoint.searchParams.set("limit", String(LEVER_PAGE_SIZE));
      }
      const request = { url: endpoint.href, ...(checkpoint?.etag ? { etag: checkpoint.etag } : {}), ...(checkpoint?.lastModified ? { lastModified: checkpoint.lastModified } : {}) };
      const result: PublicReadResult<unknown> = source.kind === "feed" ? await reader.readFeed(request) : await reader.readJson(page ? { url: request.url } : request);
      if (result.status === "not_modified") {
        // Validators are kept only for one-page sources, so this covers the whole source.
        return checkpoint ? { ...read, outcome: "unchanged", hash: checkpoint.hash, validators: checkpoint } : { ...read, outcome: "failed", reason: "not_modified" };
      }
      if (result.status === "denied" || (result.status === "failed" && result.httpStatus === 451)) {
        return { ...read, listings: [], outcome: "denied", reason: `http_${result.httpStatus}` };
      }
      if (result.status !== "ok") {
        const limited = result.status === "rate_limited";
        return {
          ...read, outcome: page ? "partial" : limited ? "rate_limited" : "failed", reason: limited ? "rate_limited" : result.code,
          retryAt: limited ? now() + (result.retryAfterMs ?? 0) : undefined,
        };
      }
      counts.bytes += result.bytes;
      const context = { issuerName: source.issuer_name, authoritative: source.authoritative, linkHosts: source.link_hosts };
      const kind = source.kind;
      const records = kind === "feed" ? (result.value as PublicFeed).entries : JSON_CONTRACTS[kind].records(result.value);
      if (!records) return { ...read, outcome: page ? "partial" : "failed", reason: "contract" };
      read.listings.push(...(kind === "feed"
        ? (result.value as PublicFeed).entries.map((entry) => mapFeedEntry(entry, context))
        : records.map((record) => mapJsonRecord(kind, record, context))));
      const total = kind === "feed" ? undefined : JSON_CONTRACTS[kind].total?.(result.value);
      if (total !== undefined && total !== records.length) return { ...read, outcome: "partial", reason: "total_mismatch" };
      hashes.push(result.contentHash);
      if (kind !== "lever" || records.length < LEVER_PAGE_SIZE) {
        const hash = sha256(hashes);
        return {
          ...read, outcome: hash === checkpoint?.hash ? "unchanged" : "complete", hash,
          validators: page ? undefined : { etag: result.etag, lastModified: result.lastModified },
        };
      }
    }
    return { ...read, reason: "page_limit" };
  }

  /** Counts a request before it is sent, and only while the same permission decision and the daily quota allow it. */
  async function reserveRequest(source: SourceRow, permission: number, runId: string): Promise<"quota" | "not_permitted" | undefined> {
    return await db.transaction(async (tx) => {
      if ((await activePermission(tx, source.id, "discovery", now()))?.sequence !== permission) return "not_permitted";
      const used = await tx.queryOne<{ requests: number }>(
        "SELECT COALESCE(sum(requests), 0)::int AS requests FROM neo_opportunity_runs WHERE source_id = $1 AND started_at > $2", [source.id, iso(now() - DAY_MS)]);
      if (used!.requests >= source.max_requests_per_day) return "quota";
      await tx.execute("UPDATE neo_opportunity_runs SET requests = requests + 1 WHERE id = $1", [runId]);
      return undefined;
    });
  }

  async function settle(tx: AppDatabase, runId: string, permission: number | undefined, read: SourceRead): Promise<RefreshResult> {
    const at = now();
    const { counts } = read;
    let { outcome, reason } = read;
    let detached: string[] = [];
    const run = await tx.queryOne<{ source_id: string }>("SELECT source_id FROM neo_opportunity_runs WHERE id = $1", [runId]);
    const source = (await lockSource(tx, run!.source_id))!;
    // A decision made while the read was in flight discards what it returned.
    const current = await activePermission(tx, source.id, "discovery", at);
    if (permission === undefined || current?.sequence !== permission) [outcome, reason] = ["not_permitted", "not_permitted"];
    let checkpoint = source.checkpoint;
    if (outcome === "denied") {
      // The refusal stands for every route until an operator records a new grant.
      await recordDecision(tx, { actorType: "system", actorId: "neo-opportunity-discovery" },
        { sourceId: source.id, scope: "discovery", decision: "denied", reason: "source_refused" }, at);
      checkpoint = null;
    } else if (outcome === "unchanged") {
      await tx.execute(`UPDATE neo_opportunity_listings SET last_verified_at = $3
        WHERE source_id = $1 AND last_run_id = $2 AND state = 'open'`, [source.id, source.checkpoint!.runId, iso(at)]);
      if (source.exhaustive) counts.withdrawn = await withdraw(tx, source.id, "missing_since IS NOT NULL", [], at);
      checkpoint = { ...source.checkpoint!, ...read.validators };
    } else if (outcome === "complete" || outcome === "partial") {
      const applied = await applyListings(tx, source, runId, read.listings, outcome === "complete", at);
      Object.assign(counts, applied.counts);
      detached = applied.detached;
      if (applied.unidentified) [outcome, reason] = ["partial", "invalid_records"];
      if (!applied.valid && counts.rejected) [outcome, reason] = ["failed", "invalid_records"];
      checkpoint = outcome === "complete"
        ? { version: OPPORTUNITY_CONTRACT_VERSION, runId, hash: read.hash!, ...read.validators } : null;
    }
    await projectSource(tx, source.id, at, detached);
    const settled = outcome === "complete" || outcome === "unchanged" || outcome === "not_permitted";
    const failures = settled ? 0 : source.consecutive_failures + 1;
    const interval = source.min_interval_seconds * 1_000;
    const next = Math.max(at + (settled ? interval : backoff(source, failures)), read.retryAt ?? 0);
    await tx.execute(`UPDATE neo_opportunity_sources SET refresh_sequence = refresh_sequence + 1, next_fetch_at = $2,
      consecutive_failures = $3, checkpoint = $4::jsonb WHERE id = $1`,
    [source.id, outcome === "not_permitted" ? source.next_fetch_at : iso(next), failures, checkpoint && JSON.stringify(checkpoint)]);
    await tx.execute(`UPDATE neo_opportunity_runs SET outcome = $2, reason = $3, finished_at = $4, bytes = $5, parsed = $6,
      rejected = $7, changed = $8, withdrawn = $9 WHERE id = $1`,
    [runId, outcome, reason ?? null, iso(at), counts.bytes, counts.parsed, counts.rejected, counts.changed, counts.withdrawn]);
    return { runId, outcome, ...(reason ? { reason } : {}), ...counts };
  }

  return {
    registerSource, decidePermission, requestRefresh, scheduleDue, refresh,
    queue: defineDomainQueueRegistration({
      schemaVersion: "neo-domain-queue-registration-v1", domain: OPPORTUNITY_DOMAIN, commandContractVersion: COMMAND_CONTRACT,
      eventContractVersion: "neo-opportunity-events-v1", inbox: {},
      outbox: {
        // Source failures settle the run and set its next time. Only a database failure reaches the queue's retry.
        [REFRESH]: async (_database, command) => {
          const { sourceId, sequence } = command.payload as { sourceId: string; sequence: number };
          try {
            return { response: await refresh(sourceId, sequence) ?? { outcome: "skipped" } };
          } catch (error) {
            throw new TransientProviderError(`Opportunity refresh persistence needs a retry (${(error as { code?: string }).code ?? "internal"}).`);
          }
        },
      },
    }),
  };
}

function endpointFor(input: { kind: SourceKind; board?: string; feedUrl?: string }): string {
  if (input.kind === "feed") {
    const url = URL.parse(input.feedUrl ?? "");
    if (url?.protocol === "https:" && !url.username && !url.password && !url.port && !url.hash) return url.href;
  } else if (Object.hasOwn(JSON_CONTRACTS, input.kind) && /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,99}$/.test(input.board ?? "")) {
    return JSON_CONTRACTS[input.kind].endpoint(encodeURIComponent(input.board!));
  }
  throw new NeoOpportunityError("invalid_input", "The source needs its official board name or an HTTPS feed address.");
}

function backoff(source: Pick<SourceRow, "min_interval_seconds">, failures: number): number {
  const interval = source.min_interval_seconds * 1_000;
  return Math.max(interval, Math.min(DAY_MS, interval * 2 ** Math.min(failures, 10)));
}

/**
 * Held only while new listings are linked to records, so two sources cannot create one opening twice.
 * Every writer takes its source row first, then this lock if it needs it, then record rows in ID order.
 */
async function lockCatalogue(tx: AppDatabase) {
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('neo-opportunity-catalogue', 0))");
}
async function lockSource(tx: AppDatabase, sourceId: string) {
  return await tx.queryOne<SourceRow>("SELECT * FROM neo_opportunity_sources WHERE id = $1 FOR UPDATE", [sourceId]);
}

// LEAST ignores a missing end date. A passed review date ends a grant.
const LATEST_PERMISSION = `SELECT sequence, decision, effective_from, LEAST(effective_until, review_at) AS permitted_until
  FROM neo_opportunity_source_permissions WHERE source_id = source.id AND scope`;

/** `at` is the parameter that holds the current instant. */
const inForce = (at: "$2" | "$3") => `permission.decision = 'granted' AND permission.effective_from <= ${at}::timestamptz AND permission.permitted_until > ${at}::timestamptz`;
/** The grant in force now, or nothing. The latest decision alone counts, so a refusal cannot fall back to an older grant. */
export async function activePermission(db: AppDatabase, sourceId: string, scope: PermissionScope, at: number) {
  return await db.queryOne<{ sequence: number }>(`SELECT permission.sequence FROM neo_opportunity_sources source
    CROSS JOIN LATERAL (${LATEST_PERMISSION} = $2 ORDER BY sequence DESC LIMIT 1) permission
    WHERE source.id = $1 AND ${inForce("$3")}`,
  [sourceId, scope, iso(at)]);
}

/**
 * What an application to one opportunity depends on now: whether every source with an open listing of it permits
 * submission, and the records and keys that may be the same opening. Undefined when the opportunity is unknown, closed,
 * suppressed, or past its deadline with no fresh listing. Unmerged likenesses count in full while their listing is open;
 * a withdrawn listing's source no longer has a say.
 */
export async function submissionTarget(db: AppDatabase, opportunityId: string, at: number) {
  // One source can list an opening again under a new ID. Only a link that names an opening relates such listings, and
  // SQL cannot judge that, so each pass adds the links the last one found.
  for (let links: string[] = [];;) {
    const target = await relatedListings(db, opportunityId, at, links);
    if (!target.related) return undefined;
    const found = (target.urls ?? []).filter(identifiesOpening);
    if (found.every((link) => links.includes(link))) {
      return { related: target.related, keys: [...target.keys ?? [], ...found.map((link) => `link:${link}`)], permitted: target.permitted === true };
    }
    links = found;
  }
}

async function relatedListings(db: AppDatabase, opportunityId: string, at: number, links: readonly string[]) {
  return (await db.queryOne<{ related: string[] | null; keys: string[] | null; urls: string[] | null; permitted: boolean | null }>(`WITH RECURSIVE related AS (
      SELECT id FROM neo_opportunities WHERE id = $1 AND status = 'open' AND permitted_until > $2::timestamptz
        AND (deadline_at IS NULL OR deadline_at > $2::timestamptz OR fresh_until > $2::timestamptz)
      UNION
      SELECT other.id FROM related CROSS JOIN LATERAL (
        SELECT possible_duplicate_of AS id FROM neo_opportunities WHERE id = related.id AND possible_duplicate_of IS NOT NULL
        UNION ALL SELECT id FROM neo_opportunities WHERE possible_duplicate_of = related.id
        UNION ALL SELECT theirs.opportunity_id FROM neo_opportunity_listings mine JOIN neo_opportunity_listings theirs
          ON theirs.requisition_key = mine.requisition_key OR (theirs.canonical_url = mine.canonical_url
            AND (theirs.source_id <> mine.source_id OR mine.canonical_url = ANY($3::text[])))
          WHERE mine.opportunity_id = related.id
      ) other
    )
    SELECT (SELECT array_agg(id) FROM related) AS related,
      (SELECT array_agg(DISTINCT item.key) FROM related JOIN neo_opportunity_listings listing ON listing.opportunity_id = related.id
        CROSS JOIN LATERAL (VALUES ('listing:' || listing.id), ('requisition:' || listing.requisition_key)) item(key) WHERE item.key IS NOT NULL) AS keys,
      (SELECT array_agg(DISTINCT canonical_url) FROM related JOIN neo_opportunity_listings listing ON listing.opportunity_id = related.id
        WHERE canonical_url IS NOT NULL) AS urls,
      (SELECT bool_and(EXISTS (SELECT 1 FROM (${LATEST_PERMISSION} = 'submission' ORDER BY sequence DESC LIMIT 1) permission WHERE ${inForce("$2")}))
        FROM related JOIN neo_opportunity_listings listing ON listing.opportunity_id = related.id AND listing.state = 'open'
        JOIN neo_opportunity_sources source ON source.id = listing.source_id) AS permitted`, [opportunityId, iso(at), links]))!;
}

async function recordDecision(tx: AppDatabase, actor: { actorType: "admin" | "system"; actorId: string }, input: {
  sourceId: string; scope: PermissionScope; decision: "granted" | "denied"; reason: "operator" | "source_refused";
  evidenceUrl?: string; effectiveFrom?: string; effectiveUntil?: string; reviewAt?: string;
}, at: number) {
  await tx.execute(`INSERT INTO neo_opportunity_source_permissions
    (source_id, scope, decision, reason, evidence_url, effective_from, effective_until, review_at, decided_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
  [input.sourceId, input.scope, input.decision, input.reason, input.evidenceUrl ?? null, input.effectiveFrom ?? iso(at),
    input.effectiveUntil ?? null, input.reviewAt ?? null, iso(at)]);
  const { sourceId, ...after } = input;
  await insertAuditLogAsync(tx, { actor, action: `opportunity.permission.${input.decision}`, entityType: "neo_opportunity_source", entityId: sourceId, before: null, after });
}

function groupBy<Row, Key>(rows: readonly Row[], keyOf: (row: Row) => Key): Map<Key, Row[]> {
  const groups = new Map<Key, Row[]>();
  for (const row of rows) {
    const group = groups.get(keyOf(row));
    if (group) group.push(row);
    else groups.set(keyOf(row), [row]);
  }
  return groups;
}

const WRITE_BATCH = 500;
type Keyed = { externalId: string; originalUrl: string | null; facts: OpportunityFacts; hash: string; requisition: string | null; url: string | null; duplicate: string | null };
const VERSION_COLUMNS = "(listing_id, version, change, content_hash, record, observed_at)";

/** `condition` is code-owned SQL whose parameters start at $3. */
async function withdraw(tx: AppDatabase, sourceId: string, condition: string, params: unknown[], at: number): Promise<number> {
  return (await tx.execute(`WITH gone AS (
      UPDATE neo_opportunity_listings SET state = 'withdrawn', version = version + 1, missing_since = NULL
      WHERE source_id = $1 AND state = 'open' AND ${condition} RETURNING *
    ) INSERT INTO neo_opportunity_listing_versions ${VERSION_COLUMNS}
    SELECT id, version, 'withdrawn', content_hash, record - 'description', $2 FROM gone`, [sourceId, iso(at), ...params])).changes;
}

async function applyListings(tx: AppDatabase, source: SourceRow, runId: string, parsed: readonly ParsedListing[], complete: boolean, at: number) {
  const valid = new Map<string, Listing>();
  const seen = new Set<string>();
  const unlisted = new Set<string>();
  let rejected = 0;
  let unidentified = false;
  for (const item of parsed) {
    if ("rejected" in item) {
      rejected += 1;
      if (!item.externalId) unidentified ||= item.rejected === "invalid";
      else (item.rejected === "unlisted" ? unlisted : seen).add(item.externalId);
    } else {
      seen.add(item.externalId);
      if (!valid.has(item.externalId)) valid.set(item.externalId, item);
    }
  }
  const existing = new Map((await tx.query<ListingRow>(
    "SELECT id, external_id, opportunity_id, content_hash, state, version, requisition_key, canonical_url FROM neo_opportunity_listings WHERE source_id = $1", [source.id]))
    .map((row) => [row.external_id, row]));
  const keys = [...valid.values()].map(({ externalId, originalUrl, facts }) => ({
    externalId, originalUrl: originalUrl ?? null, facts, hash: sha256(facts),
    requisition: source.authoritative && facts.requisitionId ? `${source.issuer_key}:${facts.requisitionId.toLowerCase()}` : null,
    url: facts.url ?? null,
    // Hashed, because a long name can outgrow an index row.
    duplicate: facts.employer ? sha256([nameKey(facts.employer), nameKey(facts.title)]) : null,
  }));

  const unchanged: string[] = [];
  const detached: string[] = [];
  const changes: Array<{ item: Keyed; row?: ListingRow; moved: boolean }> = [];
  for (const item of keys) {
    const row = existing.get(item.externalId);
    if (row?.state === "open" && row.content_hash === item.hash) { unchanged.push(row.id); continue; }
    // A post moved to another requisition is another opening.
    const moved = Boolean(row?.requisition_key && item.requisition && row.requisition_key !== item.requisition);
    if (row && moved) detached.push(row.opportunity_id);
    changes.push({ item, row, moved });
  }
  const unlinked = changes.filter(({ row, moved }) => !row || moved).map(({ item }) => item);
  const links = unlinked.length ? await linkListings(tx, source, unlinked, keys, existing, at) : new Map<string, string>();
  for (let start = 0; start < changes.length; start += WRITE_BATCH) {
    const rows = changes.slice(start, start + WRITE_BATCH).map(({ item, row, moved }) => ({
      id: row?.id ?? randomUUID(), external_id: item.externalId, opportunity_id: row && !moved ? row.opportunity_id : links.get(item.externalId)!,
      requisition_key: item.requisition, canonical_url: item.url, duplicate_key: item.duplicate, original_url: item.originalUrl, record: item.facts,
      content_hash: item.hash, version: (row?.version ?? 0) + 1, change: !row ? "published" : row.state === "withdrawn" ? "reopened" : "changed",
    }));
    await tx.execute(`WITH item AS (
        SELECT * FROM jsonb_to_recordset($1::jsonb) AS item(id text, external_id text, opportunity_id text, requisition_key text, canonical_url text,
          duplicate_key text, original_url text, record jsonb, content_hash text, version int, change text)
      ), listing AS (
        INSERT INTO neo_opportunity_listings (id, source_id, external_id, opportunity_id, requisition_key, canonical_url, duplicate_key,
          original_url, record, content_hash, version, state, first_seen_at, last_verified_at, last_run_id)
        SELECT id, $2, external_id, opportunity_id, requisition_key, canonical_url, duplicate_key, original_url, record, content_hash, version, 'open', $3, $3, $4 FROM item
        ON CONFLICT (id) DO UPDATE SET opportunity_id = EXCLUDED.opportunity_id, requisition_key = EXCLUDED.requisition_key,
          canonical_url = EXCLUDED.canonical_url, duplicate_key = EXCLUDED.duplicate_key, original_url = EXCLUDED.original_url, record = EXCLUDED.record,
          content_hash = EXCLUDED.content_hash, version = EXCLUDED.version, state = 'open', missing_since = NULL,
          last_verified_at = EXCLUDED.last_verified_at, last_run_id = EXCLUDED.last_run_id
        RETURNING id
      ) INSERT INTO neo_opportunity_listing_versions ${VERSION_COLUMNS}
      SELECT item.id, item.version, item.change, item.content_hash, item.record - 'description', $3 FROM item JOIN listing USING (id)`,
    [JSON.stringify(rows), source.id, iso(at), runId]);
  }
  await tx.execute("UPDATE neo_opportunity_listings SET last_verified_at = $2, last_run_id = $3, missing_since = NULL WHERE id = ANY($1::text[])",
    [unchanged, iso(at), runId]);
  let withdrawn = await withdraw(tx, source.id, "external_id = ANY($3::text[])", [[...unlisted].filter((id) => !seen.has(id))], at);
  // Absence counts only in a complete read of an exhaustive source, and only the second time in a row.
  if (complete && source.exhaustive && !unidentified && (valid.size || !rejected)) {
    withdrawn += await withdraw(tx, source.id, "missing_since IS NOT NULL AND external_id <> ALL($3::text[])", [[...seen]], at);
    await tx.execute(`UPDATE neo_opportunity_listings SET missing_since = $2
      WHERE source_id = $1 AND state = 'open' AND missing_since IS NULL AND external_id <> ALL($3::text[])`, [source.id, iso(at), [...seen]]);
  }
  return { counts: { parsed: parsed.length, rejected, changed: changes.length, withdrawn }, valid: valid.size, unidentified, detached };
}

/**
 * Finds or creates the record each new listing belongs to. Listings merge only on one issuer requisition or
 * one link that names an opening. Weaker likenesses create a record that points at its possible duplicate.
 */
async function linkListings(
  tx: AppDatabase, source: SourceRow, items: readonly Keyed[], all: readonly Keyed[], existing: ReadonlyMap<string, ListingRow>, at: number,
): Promise<Map<string, string>> {
  await lockCatalogue(tx);
  const given = (values: Array<string | null>) => [...new Set(values.filter((value) => value !== null))];
  const others = await tx.query<{ opportunity_id: string; requisition_key: string | null; canonical_url: string | null }>(
    `SELECT opportunity_id, requisition_key, canonical_url FROM neo_opportunity_listings
     WHERE source_id <> $1 AND (requisition_key = ANY($2::text[]) OR canonical_url = ANY($3::text[])) ORDER BY first_seen_at, id`,
    [source.id, given(items.map(({ requisition }) => requisition)), given(items.map(({ url }) => url))]);
  const alike = await tx.query<{ opportunity_id: string; duplicate_key: string; requisition_key: string | null }>(
    `SELECT DISTINCT ON (duplicate_key, requisition_key) opportunity_id, duplicate_key, requisition_key FROM neo_opportunity_listings
     WHERE source_id <> $1 AND duplicate_key = ANY($2::text[]) ORDER BY duplicate_key, requisition_key, first_seen_at, id`,
    [source.id, given(items.map(({ duplicate }) => duplicate))]);
  const requisitions = groupBy(await tx.query<{ opportunity_id: string; requisition_key: string }>(
    "SELECT DISTINCT opportunity_id, requisition_key FROM neo_opportunity_listings WHERE opportunity_id = ANY($1::text[]) AND requisition_key IS NOT NULL",
    [given(others.map((row) => row.opportunity_id))]), (row) => row.opportunity_id);
  const byRequisition = groupBy(others, (row) => row.requisition_key);
  const byUrl = groupBy(others, (row) => row.canonical_url);
  const byDuplicate = groupBy(alike, (row) => row.duplicate_key);

  // A key shared by two records of one source does not identify one opening, and one source has one listing per record.
  const current = new Set(all.map(({ externalId }) => externalId));
  const uses = new Map<string, number>();
  for (const key of [
    ...all.flatMap(({ requisition, url }) => [requisition, url]),
    ...[...existing.values()].filter((row) => !current.has(row.external_id)).flatMap((row) => [row.requisition_key, row.canonical_url]),
  ]) if (key) uses.set(key, (uses.get(key) ?? 0) + 1);
  const taken = new Set([...existing.values()].map((row) => row.opportunity_id));

  const links = new Map<string, string>();
  const created: Array<{ id: string; probable: string | null }> = [];
  for (const item of items) {
    const usable = (rows: typeof others | undefined, key: string | null) => key && uses.get(key) === 1
      ? given((rows ?? []).map((row) => row.opportunity_id)).filter((id) => !taken.has(id)
        && !(item.requisition && requisitions.get(id)?.some((row) => row.requisition_key !== item.requisition))) : [];
    const sameUrl = usable(byUrl.get(item.url), item.url);
    const candidates = given([...usable(byRequisition.get(item.requisition), item.requisition), ...(item.url && identifiesOpening(item.url) ? sameUrl : [])]);
    let id = candidates.length === 1 ? candidates[0]! : undefined;
    if (!id) {
      id = randomUUID();
      const similar = item.duplicate ? byDuplicate.get(item.duplicate)?.find((row) =>
        !row.requisition_key || !item.requisition || row.requisition_key === item.requisition)?.opportunity_id : undefined;
      created.push({ id, probable: candidates[0] ?? similar ?? sameUrl[0] ?? null });
    }
    taken.add(id);
    links.set(item.externalId, id);
  }
  await tx.execute(`INSERT INTO neo_opportunities (id, status, facts, provenance, possible_duplicate_of, created_at)
    SELECT id, 'closed', '{}', '{}', probable, $2 FROM jsonb_to_recordset($1::jsonb) AS item(id text, probable text)`, [JSON.stringify(created), iso(at)]);
  return links;
}

/** `detached` are records a listing of this source just left. One call covers both, so rows are locked once and in order. */
async function projectSource(tx: AppDatabase, sourceId: string, at: number, detached: readonly string[] = []) {
  const rows = await tx.query<{ id: string }>("SELECT DISTINCT opportunity_id AS id FROM neo_opportunity_listings WHERE source_id = $1", [sourceId]);
  await project(tx, [...new Set([...rows.map(({ id }) => id), ...detached])], at);
}

const CONFLICT_FIELDS = ["deadline", "salary", "workplace", "countries", "eligibleCountries", "employmentType", "experienceYears"];

/**
 * Rebuilds canonical records from open listings whose source may be used now. Issuer sources
 * outrank the rest; a lower tier never fills or contradicts an issuer's record.
 */
async function project(tx: AppDatabase, ids: readonly string[], at: number) {
  if (!ids.length) return;
  // Two sources can share a record. The second writer waits here, and its projection below then sees the first one's changes.
  await tx.query("SELECT id FROM neo_opportunities WHERE id = ANY($1::text[]) ORDER BY id FOR NO KEY UPDATE", [ids]);
  await tx.execute(`WITH usable AS (
      SELECT listing.*, source.authoritative, source.stale_after_seconds, permission.permitted_until,
        source.authoritative = bool_or(source.authoritative) OVER (PARTITION BY listing.opportunity_id) AS preferred
      FROM neo_opportunity_listings listing JOIN neo_opportunity_sources source ON source.id = listing.source_id
      CROSS JOIN LATERAL (${LATEST_PERMISSION} = 'discovery' ORDER BY sequence DESC LIMIT 1) permission
      WHERE listing.opportunity_id = ANY($1::text[]) AND listing.state = 'open'
        AND ${inForce("$2")}
    ), fields AS (
      SELECT opportunity_id, field.key,
        (array_agg(field.value ORDER BY first_seen_at, id))[1] AS value, (array_agg(id ORDER BY first_seen_at, id))[1] AS listing_id,
        count(DISTINCT field.value) > 1 AND field.key = ANY($3::text[]) AS conflict
      FROM usable CROSS JOIN LATERAL jsonb_each(record) field WHERE preferred GROUP BY opportunity_id, field.key
    ), facts AS (
      SELECT opportunity_id, jsonb_object_agg(key, value) AS facts, jsonb_object_agg(key, listing_id) AS provenance,
        COALESCE(array_agg(key ORDER BY key) FILTER (WHERE conflict), '{}') AS conflicts
      FROM fields GROUP BY opportunity_id
    ), state AS (
      SELECT opportunity_id, max((record->>'deadline')::timestamptz) AS deadline_at, max(last_verified_at) AS last_verified_at,
        max(last_verified_at + stale_after_seconds * interval '1 second') FILTER (WHERE missing_since IS NULL) AS fresh_until,
        min(permitted_until) AS permitted_until
      FROM usable WHERE preferred GROUP BY opportunity_id
    )
    UPDATE neo_opportunities opportunity SET status = CASE WHEN state.opportunity_id IS NOT NULL THEN 'open'
        WHEN EXISTS (SELECT 1 FROM neo_opportunity_listings WHERE opportunity_id = target.id AND state = 'open') THEN 'suppressed' ELSE 'closed' END,
      facts = COALESCE(facts.facts - 'description', opportunity.facts), provenance = COALESCE(facts.provenance, opportunity.provenance),
      conflicts = COALESCE(facts.conflicts, opportunity.conflicts), deadline_at = CASE WHEN state.opportunity_id IS NULL THEN opportunity.deadline_at ELSE state.deadline_at END,
      last_verified_at = COALESCE(state.last_verified_at, opportunity.last_verified_at), fresh_until = state.fresh_until, permitted_until = state.permitted_until,
      search = CASE WHEN facts.facts IS NULL THEN opportunity.search ELSE
        setweight(to_tsvector('english', facts.facts->>'title'), 'A')
        || setweight(to_tsvector('english', COALESCE(facts.facts->>'employer', '') || ' ' || COALESCE(facts.facts->>'location', '')), 'C')
        || setweight(to_tsvector('english', COALESCE(facts.facts->>'description', '')), 'D') END
    FROM unnest($1::text[]) AS target(id) LEFT JOIN state ON state.opportunity_id = target.id LEFT JOIN facts ON facts.opportunity_id = target.id
    WHERE opportunity.id = target.id`, [ids, iso(at), CONFLICT_FIELDS]);
}
