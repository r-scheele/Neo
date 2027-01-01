import "./support/block-network";
import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { after, afterEach, before, beforeEach, test } from "node:test";

import {
  ashbyJob, greenhouseBoard, greenhouseJob, LABELLED_MATCHES, LABELLED_NOW, LABELLED_PREFERENCES, leverPosting, rssFeed, sendJson,
  startFixtureServer, syntheticOperator,
} from "../benchmarks/opportunities/fixtures";
import { createUser } from "../src/commerce/commerce";
import { identifiesOpening, mapFeedEntry, mapJsonRecord, publicLink, readExperience, readLocations, type SourceKind } from "../src/neo-core/opportunity-contracts";
import { activePermission, createOpportunityDiscovery, submissionTarget } from "../src/neo-core/opportunity-discovery";
import { assessOpportunity, markOpportunity, matchOpportunities, parsePreferences, savePreferences } from "../src/neo-core/opportunity-matching";
import { openDatabase, openTestDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import { runDurableWorkerOnce } from "../src/shared/durable-queue";
import { mockPaymentProvider } from "../src/shared/payments";
import { createRuntimeWorkerHandlers } from "../src/shared/provider-runtime";
import { mockLogisticsProvider } from "../src/shared/shipments";
import { mockWhatsAppProvider } from "../src/shared/whatsapp-provider";

const HOUR = 3_600_000;
const START = Date.parse("2026-12-24T12:00:00.000Z");
let db: AppDatabase;
let operator: Awaited<ReturnType<typeof syntheticOperator>>;
let server: Awaited<ReturnType<typeof startFixtureServer>>;
let respond: (request: IncomingMessage, response: ServerResponse) => void;
let clock: number;
let sources = 0;
let phones = 0;
const discovery = () => createOpportunityDiscovery(db, { now: () => clock });

before(async () => {
  db = openTestDatabase();
  await runMigrations(db);
  operator = await syntheticOperator(db);
  server = await startFixtureServer((request, response) => respond(request, response));
});
after(async () => { await server?.close(); await db?.close(); });
beforeEach(() => {
  clock = START;
  server.requests.length = 0;
  respond = (_request, response) => { response.writeHead(500).end(); };
});
afterEach(async () => {
  await db.execute(`TRUNCATE neo_opportunity_sources, neo_opportunity_source_permissions, neo_opportunity_runs, neo_opportunities,
    neo_opportunity_listings, neo_opportunity_listing_versions, neo_opportunity_preferences, neo_opportunity_marks, neo_application_attempts`);
  await db.execute("DELETE FROM outbox_commands WHERE domain = 'neo-opportunity'");
});

const hosts: Record<SourceKind, string[]> = {
  greenhouse: ["boards.greenhouse.io"], lever: ["jobs.lever.co"], ashby: ["jobs.ashbyhq.com"], feed: ["boards.greenhouse.io", "feeds.neo.test"],
};
type Overrides = Partial<Parameters<ReturnType<typeof createOpportunityDiscovery>["registerSource"]>[1]>;
async function register(kind: SourceKind, overrides: Overrides = {}) {
  sources += 1;
  return await discovery().registerSource(operator, {
    key: `source-${sources}`, kind, ...(kind === "feed" ? { feedUrl: `https://feeds.neo.test/jobs-${sources}.xml` } : { board: `board${sources}` }),
    linkHosts: hosts[kind], issuerKey: "acme.example", issuerName: "Acme", authoritative: kind !== "feed",
    maxRequestsPerDay: 100, minIntervalSeconds: 3_600, staleAfterSeconds: 6 * 3_600, ...overrides,
  });
}
async function decide(sourceId: string, decision: "granted" | "denied" = "granted", overrides: object = {}) {
  await discovery().decidePermission(operator, {
    sourceId, scope: "discovery", decision, evidenceUrl: "https://employer.example/terms", reviewAt: new Date(clock + 30 * 24 * HOUR).toISOString(), ...overrides,
  });
}
async function approved(kind: SourceKind, overrides: Overrides = {}) {
  const id = await register(kind, overrides);
  await decide(id);
  return id;
}
async function refresh(sourceId: string) {
  // The earliest sighting supplies a shared record, so no two reads may share an instant.
  clock += 1;
  const row = await db.queryOne<{ refresh_sequence: number }>("SELECT refresh_sequence FROM neo_opportunity_sources WHERE id = $1", [sourceId]);
  return (await discovery().refresh(sourceId, row!.refresh_sequence))!;
}
async function customer(preferences: object | null = { countries: ["NG"] }) {
  phones += 1;
  const user = await createUser(db, { phoneNumber: `+23480600${String(phones).padStart(5, "0")}` });
  if (preferences) await savePreferences(db, user.id, preferences, clock);
  return user.id;
}
const match = (participantId: string) => matchOpportunities(db, participantId, { now: clock, limit: 100 });
const titles = async (participantId: string) => (await match(participantId)).matches.map(({ facts }) => facts.title).sort();
const board = (...jobs: unknown[]) => { respond = (_request, response) => sendJson(response, greenhouseBoard(jobs)); };
const count = async (table: string) => (await db.queryOne<{ count: number }>(`SELECT count(*)::int AS count FROM ${table}`))!.count;
const work = () => runDurableWorkerOnce(db, createRuntimeWorkerHandlers(db, {
  whatsappProvider: mockWhatsAppProvider, paymentProvider: mockPaymentProvider, logisticsProvider: mockLogisticsProvider,
  whatsappDeliveryMode: "outbox", paymentDeliveryMode: "outbox", logisticsDeliveryMode: "outbox",
  conversationPlanner: { name: "unused", plan: () => { throw new Error("Discovery must not call a model."); } },
  automatedCommerceWritesEnabled: false, domainQueueRegistrations: [discovery().queue],
}), { now: new Date(clock).toISOString() });

test("many customers share one queued read and get separate results, with no paid provider configured", async () => {
  for (const name of ["FIRECRAWL_API_KEY", "OPENAI_API_KEY"]) assert.equal(process.env[name], undefined, name);
  board(greenhouseJob(1), greenhouseJob(2, { title: "Berlin Engineer", location: { name: "Berlin, Germany" } }));
  const source = await approved("greenhouse");
  const lagos = await customer({ roles: ["backend"], countries: ["NG"], experienceYears: 5 });
  const berlin = await customer({ countries: ["DE"], experienceYears: 1 });
  const others = await Promise.all(Array.from({ length: 38 }, () => customer({ countries: ["NG"], experienceYears: 3 })));

  const asked = await Promise.all([lagos, berlin, ...others].map(() => discovery().requestRefresh(source)));
  assert.equal(asked.filter((status) => status === "queued").length, 1);
  assert.equal(asked.filter((status) => status === "already_queued").length, 39);
  const { outbox } = await work();
  assert.equal(outbox?.status, "completed");
  assert.deepEqual(server.requests.map((url) => url.replace(/board\d+/, "board")), ["https://boards-api.greenhouse.io/v1/boards/board/jobs?content=true"]);
  assert.equal(await discovery().requestRefresh(source), "fresh");

  const first = await match(lagos);
  // Neither listing states a workplace, so the place abroad is a question and not a rejection.
  assert.deepEqual(first.counts, { evaluated: 2, eligible: 1, uncertain: 1, ineligible: 0 });
  assert.equal(first.matches[0]!.facts.title, "Backend Engineer");
  assert.equal(first.matches[0]!.verdict, "eligible");
  assert.ok(first.matches[0]!.relevance > first.matches[1]!.relevance);
  const second = await match(berlin);
  assert.deepEqual(second.counts, { evaluated: 2, eligible: 0, uncertain: 0, ineligible: 2 });
  for (const other of others) assert.equal((await match(other)).counts.eligible, 1);
  assert.equal(server.requests.length, 1);
  const run = await db.queryOne<{ requests: number; bytes: number; parsed: number; rejected: number; changed: number }>(
    "SELECT requests, bytes, parsed, rejected, changed FROM neo_opportunity_runs");
  assert.deepEqual({ ...run, bytes: run!.bytes > 500 }, { requests: 1, bytes: true, parsed: 2, rejected: 0, changed: 2 });
});

test("preferences and applications stay with their participant and out of the public catalogue", async () => {
  board(greenhouseJob(1), greenhouseJob(2, { title: "Second Role" }));
  await refresh(await approved("greenhouse"));
  const secretive = await customer({ roles: ["synthetic private ambition"], excludedEmployers: ["Private Dislike"], experienceYears: 9 });
  const other = await customer({ experienceYears: 9 });
  const applied = (await match(secretive)).matches.find(({ facts }) => facts.title === "Backend Engineer")!.opportunityId;
  await markOpportunity(db, secretive, applied, "applied", clock);
  await markOpportunity(db, secretive, applied, "dismissed", clock);
  assert.equal((await db.queryOne("SELECT mark FROM neo_opportunity_marks"))?.mark, "applied");
  assert.deepEqual(await titles(secretive), ["Second Role"]);
  assert.deepEqual(await titles(other), ["Backend Engineer", "Second Role"]);

  const publicTables = ["neo_opportunity_sources", "neo_opportunity_source_permissions", "neo_opportunity_runs", "neo_opportunities", "neo_opportunity_listings", "neo_opportunity_listing_versions"];
  assert.deepEqual(await db.query(`SELECT table_name FROM information_schema.columns WHERE table_schema = current_schema()
    AND table_name = ANY($1::text[]) AND column_name ~ 'participant|user|workspace|tenant'`, [publicTables]), []);
  for (const table of publicTables) {
    const text = JSON.stringify(await db.query(`SELECT to_jsonb(entry)::text AS entry FROM ${table} entry`));
    assert.doesNotMatch(text, new RegExp(`synthetic private|Private Dislike|${secretive}`), table);
  }

  await assert.rejects(match(await customer(null)), { code: "unavailable" });
  await db.execute(`INSERT INTO neo_opportunity_marks VALUES ($1, $2, 'dismissed', now())`, [other, applied]);
  await db.execute("UPDATE users SET identity_state = 'erased' WHERE id = $1", [secretive]);
  assert.deepEqual(await db.query("SELECT participant_id FROM neo_opportunity_preferences UNION ALL SELECT participant_id FROM neo_opportunity_marks"),
    [{ participant_id: other }, { participant_id: other }]);
  await assert.rejects(savePreferences(db, secretive, {}, clock), { code: "unavailable" });
  await assert.rejects(match(secretive), { code: "unavailable" });
  await savePreferences(db, other, null);
  assert.equal(await count("neo_opportunity_preferences"), 0);
});

test("discovery and submission are denied separately until a super admin decides each", async () => {
  board(greenhouseJob(1));
  const source = await register("greenhouse");
  assert.equal(await discovery().requestRefresh(source), "not_permitted");
  assert.equal((await refresh(source)).outcome, "not_permitted");
  assert.equal(server.requests.length, 0);
  await decide(source);
  assert.ok(await activePermission(db, source, "discovery", clock));
  assert.equal(await activePermission(db, source, "submission", clock), undefined);
  const submitOnly = await register("lever");
  await decide(submitOnly, "granted", { scope: "submission" });
  assert.ok(await activePermission(db, submitOnly, "submission", clock));
  assert.equal(await discovery().requestRefresh(submitOnly), "not_permitted");

  await assert.rejects(discovery().decidePermission({}, { sourceId: source, scope: "submission", decision: "granted", evidenceUrl: "https://employer.example/", reviewAt: "2027-01-01T00:00:00Z" }), { code: "forbidden" });
  await assert.rejects(decide(source, "granted", { evidenceUrl: undefined }), { code: "invalid_input" });
  await assert.rejects(register("greenhouse", { board: "../other" }), { code: "invalid_input" });
  await assert.rejects(register("feed", { feedUrl: "http://feeds.neo.test/" }), { code: "invalid_input" });
  await assert.rejects(db.execute("UPDATE neo_opportunity_source_permissions SET decision = 'granted'"), /immutable/);
  const audited = await db.query("SELECT action FROM audit_logs WHERE entity_id = $1 ORDER BY id", [source]);
  assert.deepEqual(audited.map(({ action }) => action), ["opportunity.source.registered", "opportunity.permission.granted"]);
});

test("a revoked, expired or future permission stops reads and hides what the source supplied", async () => {
  board(greenhouseJob(1));
  const source = await approved("greenhouse");
  const person = await customer({});
  await refresh(source);
  assert.equal((await match(person)).counts.evaluated, 1);
  await decide(source, "denied");
  assert.equal((await match(person)).counts.evaluated, 0);
  assert.equal((await db.queryOne("SELECT status FROM neo_opportunities"))?.status, "suppressed");
  clock += 2 * HOUR;
  assert.equal(await discovery().requestRefresh(source), "not_permitted");
  await decide(source, "granted", { effectiveFrom: new Date(clock + HOUR).toISOString() });
  assert.equal(await discovery().requestRefresh(source), "not_permitted");
  await decide(source, "granted", { effectiveUntil: new Date(clock + HOUR).toISOString() });
  assert.equal((await match(person)).counts.evaluated, 1);
  clock += HOUR;
  assert.equal((await match(person)).counts.evaluated, 0);
  assert.equal(await discovery().requestRefresh(source), "not_permitted");
  assert.equal(server.requests.length, 1);
});

test("a decision made during a read discards what the read returned", async () => {
  const source = await approved("greenhouse");
  let revoked: Promise<void> | undefined;
  respond = (_request, response) => {
    revoked = decide(source, "denied");
    void revoked.then(() => sendJson(response, greenhouseBoard([greenhouseJob(1)])));
  };
  assert.equal((await refresh(source)).outcome, "not_permitted");
  await revoked;
  assert.equal(await count("neo_opportunity_listings"), 0);
});

for (const status of [401, 403, 451]) {
  test(`a ${status} stays a denial with one request and no other route`, async () => {
    board(greenhouseJob(1));
    const source = await approved("greenhouse");
    const person = await customer({});
    await refresh(source);
    clock += 2 * HOUR;
    respond = (_request, response) => { response.writeHead(status).end(); };
    assert.equal((await refresh(source)).outcome, "denied");
    assert.equal(server.requests.length, 2);
    clock += 48 * HOUR;
    assert.equal(await discovery().scheduleDue(), 0);
    assert.equal((await refresh(source)).outcome, "not_permitted");
    assert.equal(server.requests.length, 2);
    assert.equal((await match(person)).counts.evaluated, 0);
    assert.equal(await count("neo_firecrawl_reads"), 0);
    assert.deepEqual(await db.queryOne("SELECT decision, reason FROM neo_opportunity_source_permissions ORDER BY sequence DESC LIMIT 1"), { decision: "denied", reason: "source_refused" });
  });
}

test("unchanged sources are verified without being parsed again, by validator or by body", async () => {
  const conditional: Array<string | undefined> = [];
  respond = (request, response) => {
    conditional.push(request.headers["if-none-match"]);
    if (request.headers["if-none-match"] === '"v1"') response.writeHead(304, { etag: '"v1"' }).end();
    else sendJson(response, greenhouseBoard([greenhouseJob(1)]), { etag: '"v1"' });
  };
  const source = await approved("greenhouse");
  await refresh(source);
  clock += 2 * HOUR;
  const again = await refresh(source);
  assert.deepEqual(conditional, [undefined, '"v1"']);
  assert.deepEqual({ ...again, runId: "" }, { runId: "", outcome: "unchanged", requests: 1, bytes: 0, parsed: 0, rejected: 0, changed: 0, withdrawn: 0 });
  const verified = await db.queryOne<{ last_verified_at: Date; version: number }>("SELECT last_verified_at, version FROM neo_opportunity_listings");
  assert.equal(verified!.last_verified_at.getTime(), clock);
  assert.equal(verified!.version, 1);

  board(greenhouseJob(1, { title: "Senior Backend Engineer" }));
  clock += 2 * HOUR;
  assert.deepEqual([(await refresh(source)).outcome, await count("neo_opportunity_listing_versions")], ["complete", 2]);
  clock += 2 * HOUR;
  assert.equal((await refresh(source)).outcome, "unchanged");
  assert.deepEqual(await db.query("SELECT change FROM neo_opportunity_listing_versions ORDER BY version"), [{ change: "published" }, { change: "changed" }]);
  assert.equal((await db.queryOne<{ facts: { title: string } }>("SELECT facts FROM neo_opportunities"))!.facts.title, "Senior Backend Engineer");
});

test("a listing closes only after two complete reads without it, and can reopen", async () => {
  const source = await approved("greenhouse");
  const person = await customer({});
  board(greenhouseJob(1), greenhouseJob(2, { title: "Leaving Role" }));
  await refresh(source);
  board(greenhouseJob(1));
  clock += 2 * HOUR;
  assert.equal((await refresh(source)).withdrawn, 0);
  const pending = (await match(person)).matches.find(({ facts }) => facts.title === "Leaving Role")!;
  assert.deepEqual([pending.verdict, pending.reasons], ["uncertain", [{ code: "availability_unknown", outcome: "uncertain" }, { code: "experience_unknown", outcome: "uncertain" }]]);
  clock += 2 * HOUR;
  const second = await refresh(source);
  assert.deepEqual([second.outcome, second.withdrawn], ["unchanged", 1]);
  assert.deepEqual(await titles(person), ["Backend Engineer"]);
  board(greenhouseJob(1), greenhouseJob(2, { title: "Leaving Role" }));
  clock += 2 * HOUR;
  await refresh(source);
  assert.deepEqual(await titles(person), ["Backend Engineer", "Leaving Role"]);
  assert.deepEqual((await db.query("SELECT change FROM neo_opportunity_listing_versions ORDER BY observed_at, version")).map(({ change }) => change),
    ["published", "published", "withdrawn", "reopened"]);
});

test("a failed, partial or unreadable read closes nothing", async () => {
  const source = await approved("lever");
  const person = await customer({});
  const postings = Array.from({ length: 60 }, (_, index) => leverPosting(`posting-${index}`, { text: `Role ${index}` }));
  const page = (request: IncomingMessage) => Number(new URL(request.url!, "https://api.lever.co").searchParams.get("skip"));
  const serve = (items: unknown[]) => (request: IncomingMessage, response: ServerResponse) => sendJson(response, items.slice(page(request), page(request) + 50));
  respond = serve(postings);
  assert.deepEqual([(await refresh(source)).parsed, server.requests.length], [60, 2]);
  const verified = new Date(clock).toISOString();

  const failures: Array<[typeof respond, string]> = [
    [(request, response) => page(request) ? response.writeHead(503).end() : sendJson(response, postings.slice(0, 50)), "partial"],
    [(_request, response) => { response.writeHead(503).end(); }, "failed"],
    [(_request, response) => sendJson(response, { ok: false }), "failed"],
    [(_request, response) => sendJson(response, postings.map(() => ({ text: "No identity" }))), "failed"],
    [(_request, response) => sendJson(response, [...postings.slice(0, 5), { text: "No identity" }]), "partial"],
    [(_request, response) => { response.writeHead(200, { "content-type": "text/html" }).end("<html></html>"); }, "failed"],
  ];
  for (const [answer, outcome] of [...failures, ...failures]) {
    respond = answer;
    clock += 25 * HOUR;
    assert.equal((await refresh(source)).outcome, outcome);
  }
  assert.equal((await db.query("SELECT 1 FROM neo_opportunity_listings WHERE state = 'withdrawn' OR missing_since IS NOT NULL")).length, 0);
  assert.equal((await match(person)).counts.evaluated, 60);
  const stale = (await match(person)).matches.find(({ facts }) => facts.title === "Role 59")!;
  assert.equal(stale.reasons[0]!.code, "availability_unknown");
  assert.equal(stale.lastVerifiedAt, verified);
  // Nothing has confirmed the listing for 30 days, so it is no longer offered.
  clock = START + 31 * 24 * HOUR;
  assert.ok((await match(person)).matches.every(({ facts }) => facts.title !== "Role 59"));
});

test("an unreadable record keeps its last good version and does not stop the others", async () => {
  const source = await approved("greenhouse");
  board(greenhouseJob(1), greenhouseJob(2));
  await refresh(source);
  for (let round = 0; round < 3; round += 1) {
    board(greenhouseJob(1, { title: `Edited ${round}` }), greenhouseJob(2, { title: null }));
    clock += 2 * HOUR;
    const run = await refresh(source);
    assert.deepEqual([run.outcome, run.parsed, run.rejected, run.changed, run.withdrawn], ["complete", 2, 1, 1, 0]);
  }
  assert.deepEqual(await db.query("SELECT external_id, state, version, record->>'title' AS title FROM neo_opportunity_listings ORDER BY external_id"), [
    { external_id: "1", state: "open", version: 4, title: "Edited 2" }, { external_id: "2", state: "open", version: 1, title: "Backend Engineer" },
  ]);
});

test("records the source marks as not public never enter the catalogue and leave it at once", async () => {
  const source = await approved("ashby");
  respond = (_request, response) => sendJson(response, { apiVersion: "1", jobs: [ashbyJob("one"), ashbyJob("two", { isListed: false })] });
  await refresh(source);
  assert.equal(await count("neo_opportunity_listings"), 1);
  respond = (_request, response) => sendJson(response, { apiVersion: "1", jobs: [ashbyJob("one", { isListed: false }), ashbyJob("two", { isListed: false })] });
  clock += 2 * HOUR;
  assert.equal((await refresh(source)).withdrawn, 1);
  assert.equal((await db.queryOne("SELECT status FROM neo_opportunities"))?.status, "closed");
});

test("one opening from several sources is one record, and distinct requisitions stay apart", async () => {
  const issuer = await approved("greenhouse");
  board(greenhouseJob(1), greenhouseJob(2));
  await refresh(issuer);
  assert.equal(await count("neo_opportunities"), 2);

  const second = await approved("greenhouse");
  board(greenhouseJob(77, { requisition_id: "req-1", absolute_url: "https://boards.greenhouse.io/acme-careers/jobs/77", location: { name: "Abuja, Nigeria" } }));
  await refresh(second);
  assert.equal(await count("neo_opportunities"), 2);

  const aggregator = await approved("feed", { issuerKey: "aggregator.example", issuerName: "Aggregator" });
  respond = (_request, response) => {
    response.writeHead(200, { "content-type": "application/rss+xml" }).end(rssFeed([
      { id: "a", title: "HOT JOB at Acme", link: "https://boards.greenhouse.io/acme/jobs/1?utm_source=feed&amp;gh_src=x" },
      { id: "b", title: "Meaningful query", link: "https://feeds.neo.test/view?id=1&amp;utm_medium=rss" },
      { id: "c", title: "Meaningful query", link: "https://feeds.neo.test/view?id=2" },
      { id: "d", title: "Off-host link", link: "https://phishing.example/apply" },
    ]));
  };
  assert.equal((await refresh(aggregator)).parsed, 4);
  assert.equal(await count("neo_opportunities"), 5);
  const merged = await db.queryOne<{ facts: Record<string, unknown>; conflicts: string[]; provenance: Record<string, string>; listings: number }>(
    `SELECT facts, conflicts, provenance, (SELECT count(*)::int FROM neo_opportunity_listings WHERE opportunity_id = opportunity.id) AS listings
     FROM neo_opportunities opportunity WHERE facts->>'requisitionId' = 'REQ-1'`);
  assert.equal(merged!.listings, 3);
  // The issuer's record wins over the repost, and the first issuer source seen supplies it.
  assert.equal(merged!.facts.title, "Backend Engineer");
  assert.equal(merged!.facts.employer, "Acme");
  assert.equal(merged!.facts.url, "https://boards.greenhouse.io/acme/jobs/1");
  assert.deepEqual(merged!.conflicts, []);
  assert.ok(await db.queryOne("SELECT 1 FROM neo_opportunity_listings WHERE id = $1 AND source_id = $2", [merged!.provenance.title, issuer]));
  const offHost = await db.queryOne<{ record: Record<string, unknown>; original_url: string | null }>("SELECT record, original_url FROM neo_opportunity_listings WHERE external_id = 'd'");
  assert.equal(offHost!.record.applyUrl, undefined);
  assert.equal(offHost!.record.employer, undefined);

  // The repost keeps the opening only while its own source is permitted.
  await decide(issuer, "denied");
  await decide(second, "denied");
  assert.equal((await db.queryOne<{ facts: { title: string } }>("SELECT facts FROM neo_opportunities WHERE id = (SELECT opportunity_id FROM neo_opportunity_listings WHERE external_id = 'a')"))!.facts.title, "HOT JOB at Acme");
});

test("ambiguous duplicates are flagged, never merged, and an application to one is asked about on the other", async () => {
  const first = await approved("greenhouse");
  // Two posts of one requisition in one board are two openings, so the requisition cannot identify either.
  board(greenhouseJob(1, { requisition_id: "SHARED" }), greenhouseJob(2, { requisition_id: "SHARED", location: { name: "Abuja, Nigeria" } }));
  await refresh(first);
  const second = await approved("greenhouse");
  board(greenhouseJob(9, { requisition_id: "SHARED", absolute_url: "https://boards.greenhouse.io/mirror/jobs/9" }));
  await refresh(second);
  assert.equal(await count("neo_opportunities"), 3);
  const flagged = await db.queryOne<{ id: string; possible_duplicate_of: string }>("SELECT id, possible_duplicate_of FROM neo_opportunities WHERE possible_duplicate_of IS NOT NULL");
  assert.ok(flagged);
  const person = await customer({ experienceYears: 5 });
  await markOpportunity(db, person, flagged.possible_duplicate_of, "applied", clock);
  const found = (await match(person)).matches.find(({ opportunityId }) => opportunityId === flagged.id)!;
  assert.deepEqual([found.verdict, found.reasons.map(({ code }) => code)], ["uncertain", ["already_applied_unknown"]]);

  // An application to either record of the flagged pair depends on both sources.
  await decide(second, "granted", { scope: "submission" });
  assert.equal((await submissionTarget(db, flagged.id, clock))?.permitted, false);
  await decide(first, "granted", { scope: "submission" });
  const pair = [flagged.id, flagged.possible_duplicate_of].sort();
  for (const id of pair) {
    const target = await submissionTarget(db, id, clock);
    assert.deepEqual([target?.permitted, target?.related.sort()], [true, pair]);
  }
  assert.equal((await submissionTarget(db, flagged.id, clock + 31 * 24 * HOUR))?.permitted, undefined);
  await decide(first, "denied", { scope: "submission" });
  assert.equal((await submissionTarget(db, flagged.id, clock))?.permitted, false);
});

for (const kind of ["greenhouse", "feed"] as const) for (const [path, related] of [["jobs/4412", true], ["careers", false]] as const) {
  test(`a ${kind} repost under a new ID is ${related ? "related by" : "not related by"} the link ${path}`, async () => {
    const link = `https://boards.greenhouse.io/acme/${path}`;
    const source = await approved(kind);
    for (const id of [1, 2]) {
      if (kind === "greenhouse") board(greenhouseJob(id, { requisition_id: null, absolute_url: link }));
      else respond = (_request, response) => response.writeHead(200, { "content-type": "application/rss+xml" })
        .end(rssFeed([{ id: `guid-${id}`, title: "Backend Engineer", link }]));
      clock += 2 * HOUR;
      await refresh(source);
    }
    const ids = (await db.query<{ id: string }>("SELECT id FROM neo_opportunities")).map(({ id }) => id).sort();
    assert.equal(ids.length, 2);
    for (const id of ids) {
      const target = await submissionTarget(db, id, clock);
      assert.deepEqual(target?.related.sort(), related ? ids : [id]);
      assert.equal(target?.keys.includes(`link:${link}`), related);
    }
  });
}

test("a post moved to a new requisition leaves the shared record", async () => {
  const first = await approved("greenhouse");
  board(greenhouseJob(1));
  await refresh(first);
  const second = await approved("greenhouse");
  board(greenhouseJob(5, { requisition_id: "REQ-1", absolute_url: "https://boards.greenhouse.io/mirror/jobs/5" }));
  await refresh(second);
  assert.equal(await count("neo_opportunities"), 1);
  board(greenhouseJob(5, { requisition_id: "REQ-900", absolute_url: "https://boards.greenhouse.io/mirror/jobs/5" }));
  clock += 2 * HOUR;
  await refresh(second);
  assert.deepEqual((await db.query<{ requisition: string }>("SELECT facts->>'requisitionId' AS requisition FROM neo_opportunities ORDER BY 1")).map((row) => row.requisition), ["REQ-1", "REQ-900"]);
});

test("a link too long once encoded rejects its own record and nothing else", async () => {
  const source = await approved("greenhouse");
  board(greenhouseJob(1), greenhouseJob(2, { absolute_url: `https://boards.greenhouse.io/${"求".repeat(1_900)}` }));
  const run = await refresh(source);
  assert.deepEqual([run.outcome, run.parsed, run.rejected], ["complete", 2, 1]);
  assert.deepEqual(await db.query("SELECT external_id FROM neo_opportunity_listings"), [{ external_id: "1" }]);
});

test("a date that stands for no date leaves the job in place with an unclear deadline", async () => {
  const source = await approved("greenhouse");
  const person = await customer({ experienceYears: 5 });
  board(greenhouseJob(1, { application_deadline: "2027-01-05T00:00:00Z" }));
  await refresh(source);
  assert.equal((await match(person)).counts.eligible, 1);
  // The whole board uses such dates, and the edited job must not keep its old deadline.
  for (const date of ["9999-12-31T23:59:59-05:00", "0000-01-01T00:00:00Z", "0001-01-01T00:00:00Z"]) {
    clock += 2 * HOUR;
    board(greenhouseJob(1, { application_deadline: date, first_published: date }), greenhouseJob(2, { application_deadline: date, first_published: date }));
    const run = await refresh(source);
    assert.deepEqual([run.outcome, run.rejected], ["complete", 0], date);
    const rows = await db.query<{ facts: Record<string, unknown>; deadline_at: Date | null }>("SELECT facts, deadline_at FROM neo_opportunities");
    assert.deepEqual(rows.map(({ facts, deadline_at }) => [facts.deadline, facts.publishedAt, facts.unclear, deadline_at]), Array(2).fill([undefined, undefined, ["deadline"], null]), date);
    assert.deepEqual((await match(person)).matches.map(({ verdict, reasons }) => [verdict, reasons[0]!.code]), Array(2).fill(["uncertain", "deadline_unknown"]));
  }
});

test("names that grow when normalised, and hidden direction marks, are stored safely", async () => {
  const source = await approved("greenhouse", { issuerName: "ﷺ".repeat(200) });
  // Random letters keep PostgreSQL from compressing the value under its index limit.
  const wide = Array.from({ length: 300 }, (_, index) => String.fromCodePoint(0x4E00 + (index * 7_919) % 20_000)).join("");
  board(greenhouseJob(1, { title: wide }), greenhouseJob(2, { title: "Nurse \u202Eesrun" }));
  assert.equal((await refresh(source)).outcome, "complete");
  assert.equal((await db.queryOne<{ title: string }>("SELECT record->>'title' AS title FROM neo_opportunity_listings WHERE external_id = '2'"))!.title, "Nurse esrun");
  const entry = { id: "1", title: "Nurse", url: "https://feeds.neo.test/1", summary: "", publishedAt: "+010000-01-01T00:00:00.000Z" };
  assert.deepEqual(mapFeedEntry(entry as unknown as Parameters<typeof mapFeedEntry>[0], { issuerName: "x", authoritative: false, linkHosts: ["feeds.neo.test"] }), {
    externalId: "1", originalUrl: "https://feeds.neo.test/1", facts: { title: "Nurse", url: "https://feeds.neo.test/1", applyUrl: "https://feeds.neo.test/1" },
  });
});

test("a dead-lettered refresh backs off and then starts again", async () => {
  board(greenhouseJob(1));
  const source = await approved("greenhouse");
  assert.equal(await discovery().requestRefresh(source), "queued");
  await db.execute("UPDATE outbox_commands SET status = 'dead_letter', updated_at = $1 WHERE domain = 'neo-opportunity'", [new Date(clock).toISOString()]);
  assert.deepEqual(await Promise.all([1, 2, 3].map(() => discovery().requestRefresh(source))), ["fresh", "fresh", "fresh"]);
  assert.deepEqual(await db.queryOne("SELECT refresh_sequence, consecutive_failures FROM neo_opportunity_sources"), { refresh_sequence: 1, consecutive_failures: 1 });
  clock += 2 * HOUR;
  assert.equal(await discovery().scheduleDue(), 1);
  assert.equal((await work()).outbox?.status, "completed");
  assert.equal(await count("neo_opportunity_listings"), 1);
  // Replaying the abandoned command later changes nothing.
  assert.equal(await discovery().refresh(source, 0), undefined);
  assert.equal(server.requests.length, 1);
});

const separate = async (sql = "SELECT count(*)::int AS open, count(possible_duplicate_of)::int AS flagged FROM neo_opportunities WHERE status = 'open'") => await db.queryOne(sql);
test("placeholder requisition IDs never merge openings", async () => {
  for (const [index, placeholder] of ["N/A", "TBD", "0", "-"].entries()) {
    for (const [offset, title] of ["Nurse", "Welder"].entries()) {
      board(greenhouseJob(index * 10 + offset + 1, { title: `${title} ${index}`, requisition_id: placeholder }));
      await refresh(await approved("greenhouse"));
    }
  }
  assert.deepEqual(await separate(), { open: 8, flagged: 0 });
  assert.equal((await db.query("SELECT 1 FROM neo_opportunities WHERE facts ? 'requisitionId'")).length, 0);
});

for (const page of ["careers", "careers?p=2", "careers?id=2", "careers#section-2", "careers/page-2"]) {
  test(`a shared page (${page}) flags a possible duplicate and never merges`, async () => {
    for (const [index, title] of ["Nurse", "Driver"].entries()) {
      board(greenhouseJob(index + 1, { title, requisition_id: null, absolute_url: `https://boards.greenhouse.io/${page}` }));
      await refresh(await approved("greenhouse"));
    }
    assert.deepEqual(await separate(), { open: 2, flagged: 1 });
  });
}

test("hash-routed openings on one page stay apart", async () => {
  for (const [index, title] of ["Nurse", "Welder"].entries()) {
    board(greenhouseJob(index + 1, { title, requisition_id: null, absolute_url: `https://boards.greenhouse.io/careers#/job/${index + 1}` }));
    await refresh(await approved("greenhouse"));
  }
  assert.deepEqual(await separate(), { open: 2, flagged: 0 });
});

test("a board that returns fewer jobs than it declares closes nothing", async () => {
  const source = await approved("greenhouse");
  const jobs = Array.from({ length: 20 }, (_, index) => greenhouseJob(index + 1));
  board(...jobs);
  assert.equal((await refresh(source)).outcome, "complete");
  respond = (_request, response) => sendJson(response, { jobs: jobs.slice(0, 1), meta: { total: 20 } });
  for (let read = 0; read < 3; read += 1) {
    clock += 25 * HOUR;
    const run = await refresh(source);
    assert.deepEqual([run.outcome, run.reason, run.withdrawn], ["partial", "total_mismatch", 0]);
  }
  assert.equal((await db.query("SELECT 1 FROM neo_opportunity_listings WHERE state = 'open' AND missing_since IS NULL")).length, 20);
});

test("a denial and a routine refresh do not wait while another source links new listings", async (t) => {
  const [denied, routine] = [await approved("greenhouse"), await approved("greenhouse")];
  board(greenhouseJob(1));
  await refresh(routine);
  const schema = (await db.queryOne<{ schema: string }>("SELECT current_schema() AS schema"))!.schema;
  const peer = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
  t.after(() => peer.close());
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  let holding!: Promise<void>;
  await new Promise<void>((locked, failed) => {
    holding = peer.transaction(async (tx) => {
      await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('neo-opportunity-catalogue', 0))");
      locked();
      await released;
    });
    holding.catch(failed);
  });
  const finished = Promise.all([decide(denied, "denied"), refresh(routine), discovery().scheduleDue()]).then(() => "finished");
  const timeout = new Promise((resolve) => { setTimeout(resolve, 5_000, "waited").unref(); });
  const first = await Promise.race([finished, timeout]);
  release();
  await Promise.all([holding, finished]);
  assert.equal(first, "finished");
});

test("decisions and refreshes of sources that share records do not deadlock or lose a denial", async () => {
  const jobs = Array.from({ length: 30 }, (_, index) => greenhouseJob(index + 1));
  const pair = [await approved("greenhouse"), await approved("greenhouse")];
  for (let round = 0; round < 4; round += 1) {
    board(...jobs.map((job) => ({ ...job, title: `Role ${round}` })));
    clock += 2 * HOUR;
    await Promise.all([refresh(pair[0]!), refresh(pair[1]!), decide(pair[1]!, round % 2 ? "granted" : "denied"), discovery().scheduleDue()]);
    // Leaves both sources granted for the next round.
    if (round % 2 === 0) {
      await decide(pair[0]!, "denied");
      assert.equal((await db.query("SELECT 1 FROM neo_opportunities WHERE status = 'open'")).length, 0);
      await Promise.all(pair.map((id) => decide(id)));
    }
  }
  assert.equal((await db.query("SELECT 1 FROM neo_opportunities WHERE status = 'open'")).length, 30);
});

/** Writes records straight into the catalogue, for sizes and mixtures no fixture source holds. */
async function seed(records: Array<{ facts: object; conflicts?: string[] }>) {
  await db.execute(`INSERT INTO neo_opportunities (id, status, facts, provenance, conflicts, last_verified_at, fresh_until, permitted_until, search, created_at)
    SELECT 'seeded-' || n, 'open', item->'facts', '{}', ARRAY(SELECT jsonb_array_elements_text(COALESCE(item->'conflicts', '[]'))), $2::timestamptz, $2::timestamptz + interval '1 day',
      $2::timestamptz + interval '1 day', setweight(to_tsvector('english', item->'facts'->>'title'), 'A'), $2::timestamptz
    FROM jsonb_array_elements($1::jsonb) WITH ORDINALITY AS record(item, n)`, [JSON.stringify(records), new Date(clock).toISOString()]);
}

test("openings the customer cannot take never crowd out the ones they can", async () => {
  const job = { title: "Backend Engineer", workplace: "on_site", publishedAt: "2026-12-20T00:00:00.000Z" };
  await seed([
    ...Array.from({ length: 2_500 }, () => ({ facts: { ...job, title: "Backend Backend Engineer", countries: ["DE"] } })),
    ...Array.from({ length: 3 }, () => ({ facts: { ...job, countries: ["NG"], publishedAt: "2026-12-01T00:00:00.000Z" } })),
  ]);
  const found = await match(await customer({ roles: ["backend"], countries: ["NG"] }));
  assert.deepEqual([found.counts, found.truncated, found.matches.length], [{ evaluated: 2_503, eligible: 3, uncertain: 0, ineligible: 2_500 }, false, 3]);
});

test("a match reads at most 2,000 candidates and says when more remained", async () => {
  await seed(Array.from({ length: 2_001 }, () => ({ facts: { title: "Nurse" } })));
  const found = await match(await customer({}));
  assert.deepEqual([found.counts.evaluated, found.counts.eligible, found.truncated], [2_000, 2_000, true]);
});

test("certain matches come before uncertain ones under the limit", async () => {
  const job = { title: "Backend Engineer", countries: ["NG"], publishedAt: "2026-12-20T00:00:00.000Z" };
  await seed([
    ...Array.from({ length: 2_100 }, () => ({ facts: { ...job, title: "Backend Backend Engineer" } })),
    ...Array.from({ length: 3 }, () => ({ facts: { ...job, workplace: "remote", publishedAt: "2026-12-01T00:00:00.000Z" } })),
  ]);
  const found = await match(await customer({ roles: ["backend"], countries: ["NG"], workplaces: ["remote"] }));
  assert.deepEqual([found.counts, found.truncated], [{ evaluated: 2_000, eligible: 3, uncertain: 1_997, ineligible: 0 }, true]);
  assert.deepEqual(found.matches.slice(0, 4).map(({ verdict }) => verdict), ["eligible", "eligible", "eligible", "uncertain"]);
});

test("the SQL sorting agrees with the assessment on every mixture of facts and preferences", async () => {
  let state = 523;
  const random = (size: number) => { state = (state * 1_103_515_245 + 12_345) % 2_147_483_648; return Math.floor(state / 65_536) % size; };
  const maybe = <T>(...values: T[]): T | undefined => values[random(values.length + 1)];
  const defined = (value: object) => Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined));
  await approved("greenhouse", { issuerName: "Umbrella Ltd" });
  const conflictable = ["deadline", "salary", "workplace", "countries", "eligibleCountries", "employmentType", "experienceYears"];
  const records = Array.from({ length: 1_500 }, () => ({
    facts: defined({
      title: "Nurse", employer: maybe("Umbrella Ltd", "Acme"), location: maybe("Ikeja, LAGOS", "Lagoson", "Berlin"), deadline: maybe("2027-02-01T00:00:00.000Z"), countries: maybe(["NG"], ["DE"], ["DE", "NG"]), eligibleCountries: maybe(["*"], ["NG"], ["US"]),
      workplace: maybe("remote", "hybrid", "on_site"), employmentType: maybe("full_time", "contract"), experienceYears: maybe(0, 3, 4, 8), unclear: maybe(["experienceYears"], ["deadline"]),
      salary: maybe(...["month", "year", "hour"].flatMap((interval) => [{ max: 100_000, currency: "NGN", interval }, { min: 1, max: 8_400_000, currency: "NGN", interval }, { min: 5, currency: "NGN", interval }, { max: 5, currency: "USD", interval }])),
    }),
    conflicts: random(3) ? [] : [conflictable[random(conflictable.length)]!],
  }));
  await seed(records);
  for (const preferences of [
    {}, { countries: ["NG"] }, { places: ["Lagos"] }, { workplaces: ["remote"] }, { employmentTypes: ["contract"] }, { experienceYears: 3 }, { excludedEmployers: ["UMBRELLA limited"] },
    { minimumSalary: { amount: 700_000, currency: "NGN", interval: "month" } }, { minimumSalary: { amount: 100_000, currency: "NGN", interval: "year" } }, { minimumSalary: { amount: 6, currency: "USD", interval: "hour" } },
    { countries: ["NG", "US"], places: ["lagos"], excludedEmployers: ["Umbrella"], workplaces: ["remote", "on_site"], employmentTypes: ["full_time"], experienceYears: 4, minimumSalary: { amount: 8_400_000, currency: "NGN", interval: "year" } },
  ]) {
    const expected = { evaluated: records.length, eligible: 0, uncertain: 0, ineligible: 0 };
    for (const { facts, conflicts } of records) {
      expected[assessOpportunity({ facts: facts as unknown as Parameters<typeof assessOpportunity>[0]["facts"], conflicts, freshUntil: clock + HOUR }, parsePreferences(preferences), clock).verdict] += 1;
    }
    const person = await customer(preferences);
    assert.deepEqual((await match(person)).counts, expected, JSON.stringify(preferences));
    // With room for the eligible ones only, any uncertain record placed among them would push one out.
    const tight = await matchOpportunities(db, person, { now: clock, candidates: expected.eligible });
    assert.deepEqual(tight.counts, { ...expected, evaluated: expected.eligible + expected.ineligible, uncertain: 0 }, JSON.stringify(preferences));
  }
});

test("two sources read at the same time create one record", async () => {
  const pair = [await approved("greenhouse"), await approved("greenhouse")];
  let calls = 0;
  respond = (_request, response) => {
    calls += 1;
    sendJson(response, greenhouseBoard(Array.from({ length: 20 }, (_, index) => greenhouseJob(calls * 100 + index, { requisition_id: `REQ-${index + 1}` }))));
  };
  await Promise.all(pair.map((id) => refresh(id)));
  assert.deepEqual([await count("neo_opportunity_listings"), await count("neo_opportunities")], [40, 20]);
});

test("issuer sources that disagree make the field a question", async () => {
  const deadlines = ["2026-12-30T20:00:00Z", "2027-01-15T20:00:00Z"];
  for (const [index, application_deadline] of deadlines.entries()) {
    board(greenhouseJob(index + 1, { requisition_id: "REQ-1", application_deadline, absolute_url: `https://boards.greenhouse.io/board${index}/jobs/1` }));
    await refresh(await approved("greenhouse", { staleAfterSeconds: 30 * 86_400 }));
  }
  const person = await customer({ experienceYears: 5 });
  assert.deepEqual((await match(person)).matches.map(({ verdict, reasons }) => [verdict, reasons[0]?.code]), [["uncertain", "deadline_conflicting"]]);
  // The opening stays visible until every stated deadline has passed.
  clock = Date.parse("2027-01-10T00:00:00Z");
  assert.equal((await match(person)).counts.evaluated, 1);
  clock = Date.parse("2027-01-15T20:00:00Z");
  assert.equal((await match(person)).counts.evaluated, 0);
});

test("a windowed feed never closes entries that scrolled out of it", async () => {
  const source = await approved("feed");
  const feed = (...ids: string[]) => (_request: IncomingMessage, response: ServerResponse) => {
    response.writeHead(200, { "content-type": "application/rss+xml" }).end(rssFeed(ids.map((id) => ({ id, title: `Entry ${id}`, link: `https://feeds.neo.test/${id}` }))));
  };
  for (const ids of [["1", "2"], ["2", "3"], ["3", "4"]]) {
    respond = feed(...ids);
    await refresh(source);
    clock += 2 * HOUR;
  }
  assert.equal((await db.query("SELECT 1 FROM neo_opportunity_listings WHERE state = 'open' AND missing_since IS NULL")).length, 4);
  const facts = (await db.queryOne<{ facts: Record<string, unknown> }>("SELECT facts FROM neo_opportunities LIMIT 1"))!.facts;
  for (const unknown of ["employer", "salary", "workplace", "countries", "deadline", "employmentType"]) assert.equal(facts[unknown], undefined, unknown);
});

test("rate limits, quotas and interrupted runs hold the next read back", async () => {
  const source = await approved("greenhouse", { maxRequestsPerDay: 2 });
  respond = (_request, response) => { response.writeHead(429, { "retry-after": "36000" }).end(); };
  assert.equal((await refresh(source)).outcome, "rate_limited");
  clock += 9 * HOUR;
  assert.equal(await discovery().requestRefresh(source), "fresh");
  clock += 2 * HOUR;
  assert.equal(await discovery().requestRefresh(source), "queued");
  // A worker that died after reserving a request still spent it.
  await db.execute(`INSERT INTO neo_opportunity_runs (id, source_id, started_at, outcome, requests) VALUES ('interrupted', $1, $2, 'running', 1)`, [source, new Date(clock).toISOString()]);
  board(greenhouseJob(1));
  assert.equal((await refresh(source)).outcome, "quota");
  assert.equal(server.requests.length, 1);
  assert.equal((await db.queryOne("SELECT outcome FROM neo_opportunity_runs WHERE id = 'interrupted'"))?.outcome, "interrupted");
  clock += 25 * HOUR;
  assert.equal((await refresh(source)).outcome, "complete");
});

test("a repeated or concurrent delivery of one command reads the source once", async (t) => {
  board(greenhouseJob(1));
  const source = await approved("greenhouse");
  const schema = (await db.queryOne<{ schema: string }>("SELECT current_schema() AS schema"))!.schema;
  const peer = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
  t.after(() => peer.close());
  const results = await Promise.all([discovery().refresh(source, 0), createOpportunityDiscovery(peer, { now: () => clock }).refresh(source, 0)]);
  assert.equal(results.filter(Boolean).length, 1);
  assert.equal(await discovery().refresh(source, 0), undefined);
  assert.equal(server.requests.length, 1);
});

test("a permitted source takes over once another source's permission lapses", async () => {
  const first = await register("greenhouse");
  await decide(first, "granted", { effectiveUntil: new Date(clock + 3 * HOUR).toISOString() });
  board(greenhouseJob(1));
  await refresh(first);
  board(greenhouseJob(8, { requisition_id: "REQ-1", title: "Backend Engineer II", absolute_url: "https://boards.greenhouse.io/mirror/jobs/8" }));
  await refresh(await approved("greenhouse"));
  const person = await customer({});
  assert.deepEqual(await titles(person), ["Backend Engineer"]);
  clock += 3 * HOUR;
  assert.deepEqual(await titles(person), []);
  await discovery().scheduleDue();
  assert.deepEqual(await titles(person), ["Backend Engineer II"]);
});

test("the vendor contracts map documented fields and leave the rest unknown", () => {
  const context = (host: string) => ({ issuerName: "Synthetic", authoritative: true, linkHosts: [host] });
  assert.deepEqual(mapJsonRecord("greenhouse", greenhouseJob(1), context("boards.greenhouse.io")), {
    externalId: "1", originalUrl: "https://boards.greenhouse.io/acme/jobs/1?gh_src=synthetic",
    facts: {
      title: "Backend Engineer", requisitionId: "REQ-1", location: "Lagos, Nigeria", countries: ["NG"], description: "Build TypeScript services.\n\nYou need at least 3 years of experience",
      employer: "Synthetic", experienceYears: 3, url: "https://boards.greenhouse.io/acme/jobs/1", applyUrl: "https://boards.greenhouse.io/acme/jobs/1",
    },
  });
  assert.deepEqual(mapJsonRecord("lever", leverPosting("p1"), context("jobs.lever.co")), {
    externalId: "p1", originalUrl: "https://jobs.lever.co/globex/p1",
    facts: {
      title: "Product Designer", location: "Nairobi, Kenya", countries: ["KE"], workplace: "hybrid", employmentType: "full_time",
      salary: { min: 40_000, max: 60_000, currency: "USD", interval: "year" }, applyUrl: "https://jobs.lever.co/globex/p1/apply",
      description: "Design useful products.\nRequirements\nMinimum of 4 years experience in design", employer: "Synthetic", experienceYears: 4, url: "https://jobs.lever.co/globex/p1",
    },
  });
  assert.deepEqual(mapJsonRecord("ashby", ashbyJob("a1"), context("jobs.ashbyhq.com")), {
    externalId: "https://jobs.ashbyhq.com/initech/a1", originalUrl: "https://jobs.ashbyhq.com/initech/a1",
    facts: {
      title: "Data Analyst", location: "Remote", workplace: "remote", countries: ["GH"], employmentType: "full_time", salary: { min: 30_000, max: 45_000, currency: "USD", interval: "year" },
      publishedAt: "2026-12-10T09:00:00.000Z", applyUrl: "https://jobs.ashbyhq.com/initech/a1/application", description: "Analyse data.", employer: "Synthetic", url: "https://jobs.ashbyhq.com/initech/a1",
    },
  });
  const factsOf = (kind: "greenhouse" | "lever" | "ashby", raw: unknown, host: string) => {
    const parsed = mapJsonRecord(kind, raw, context(host));
    assert.ok("facts" in parsed);
    return parsed.facts;
  };
  assert.deepEqual(factsOf("greenhouse", greenhouseJob(1, { application_deadline: "2026-12-31" }), "boards.greenhouse.io").unclear, ["deadline"]);
  const odd = factsOf("lever", leverPosting("p2", { workplaceType: "unspecified", salaryRange: { currency: "USD", interval: "one-time", min: 5, max: 1 },
    categories: { commitment: "Seasonal", location: "Lagos", allLocations: ["Lagos", "Accra"] }, applyUrl: "https://phishing.example/", text: "Bad \uD800 text \u0000" }), "jobs.lever.co");
  assert.deepEqual([odd.workplace, odd.salary, odd.employmentType, odd.countries, odd.applyUrl, odd.title],
    [undefined, undefined, undefined, undefined, "https://jobs.lever.co/globex/p2", "Bad text"]);
  const twoSalaries = ashbyJob("a2");
  twoSalaries.compensation.summaryComponents.push({ compensationType: "Salary", interval: "1 YEAR", currencyCode: "GBP", minValue: 1, maxValue: 2 });
  assert.equal(factsOf("ashby", twoSalaries, "jobs.ashbyhq.com").salary, undefined);
  assert.deepEqual(mapJsonRecord("greenhouse", greenhouseJob(3, { internal_job_id: null }), context("boards.greenhouse.io")), { externalId: "3", rejected: "unlisted" });
  assert.deepEqual(mapJsonRecord("ashby", null, context("jobs.ashbyhq.com")), { rejected: "invalid" });
});

test("locations, links and experience are read only where they are explicit", () => {
  const cases: Array<[string, object]> = [
    ["Remote - Worldwide", { workplace: "remote", eligibleCountries: ["*"] }],
    ["Remote (US only)", { workplace: "remote", countries: ["US"], eligibleCountries: ["US"] }],
    ["Remote, Germany", { workplace: "remote", countries: ["DE"] }],
    ["Remote - Anywhere in Nigeria", { workplace: "remote" }],
    ["Remote or Lagos, Nigeria", {}],
    ["Hybrid - Lagos, Nigeria", { workplace: "hybrid", countries: ["NG"] }],
    ["Paris, France; London, UK", { countries: ["FR", "GB"] }],
    ["San Francisco, CA", {}], ["Atlanta, Georgia", {}], ["Newark, New Jersey", {}],
    ["London, UK", { countries: ["GB"] }], ["Lagos", {}],
    ["Nigeria, Kenya", {}], ["Lagos, Nigeria and London, UK", {}], ["Nigeria & Ghana", {}], ["Nigeria - Kenya", {}], ["Lagos, Nigeria (or Kenya)", { countries: ["KE", "NG"] }],
    ["Hybrid - Lagos, London, UK", { workplace: "hybrid" }], ["Lagos, London, UK", {}], ["Hybrid – New York – London, UK", { workplace: "hybrid" }], ["Lagos to Accra, Ghana", {}],
    ["Austin, TX, USA", { countries: ["US"] }], ["Ikeja, Lagos State, Nigeria", { countries: ["NG"] }], ["London, England, UK", { countries: ["GB"] }],
    ["Austin, Texas, United States", { countries: ["US"] }], ["Toronto, Ontario, Canada", { countries: ["CA"] }], ["Ikeja, Lagos, Nigeria", { countries: ["NG"] }],
    ["Atlanta, Georgia, United States", { countries: ["US"] }], ["Minna, Niger, Nigeria", { countries: ["NG"] }], ["St. John's, Newfoundland and Labrador, Canada", { countries: ["CA"] }],
    ["Remote - Austin, Texas, United States", { workplace: "remote", countries: ["US"] }], ["Lagos, New York, United States", {}], ["Niger, Nigeria", {}], ["Austin, Toronto, Ontario, Canada", {}],
    ["Port of Spain, Trinidad and Tobago", { countries: ["TT"] }], ["Bosnia and Herzegovina", { countries: ["BA"] }],
  ];
  for (const [location, expected] of cases) assert.deepEqual(readLocations([location]), { location, ...expected }, location);
  assert.deepEqual(readLocations([undefined]), {});

  // A country the source supplies settles a line the text leaves open, but not a line that plainly lists several places.
  const context = { issuerName: "Acme", authoritative: true, linkHosts: ["jobs.lever.co", "jobs.ashbyhq.com"] };
  for (const [location, name, code, expected] of [
    ["Munich, Bavaria, Germany", "Germany", "DE", ["DE"]], ["Austin, Texas, United States", "United States", "US", ["US"]], ["Lagos, London, UK", "United Kingdom", "GB", ["GB"]],
    ["Lagos, London, UK", undefined, undefined, undefined], ["Lagos, Nigeria and London, UK", "United Kingdom", "GB", undefined],
  ] as const) {
    const lever = mapJsonRecord("lever", { id: "1", text: "Nurse", hostedUrl: "https://jobs.lever.co/acme/1", categories: { location }, country: code }, context);
    const ashby = mapJsonRecord("ashby", { title: "Nurse", isListed: true, jobUrl: "https://jobs.ashbyhq.com/acme/1", location, address: { postalAddress: { addressCountry: name } } }, context);
    for (const parsed of [lever, ashby]) assert.deepEqual("rejected" in parsed ? parsed.rejected : parsed.facts.countries, expected, location);
  }

  assert.equal(publicLink("https://jobs.example/a/?utm_source=x&id=2&b=1#top", ["jobs.example"]), "https://jobs.example/a?b=1&id=2");
  for (const unsafe of ["http://jobs.example/a", "https://user@jobs.example/", "https://jobs.example:8443/", "https://jobs.example.evil.example/", "javascript:alert(1)", 5]) {
    assert.equal(publicLink(unsafe, ["jobs.example"]), undefined);
  }

  // A hash route is a page of its own. A position on the page is not.
  assert.equal(publicLink("https://jobs.example/careers#/job/1", ["jobs.example"]), "https://jobs.example/careers#/job/1");
  assert.equal(publicLink("https://jobs.example/a#utm_source=x1", ["jobs.example"]), "https://jobs.example/a");
  for (const path of ["jobs/12", "jobs/nurse-4411", "acme/4000012", "view?job_id=1", "careers?gh_jid=77", "careers#/job/1", "0f8fad5b-d9cb-469f-a165-70867728950e"]) {
    assert.equal(identifiesOpening(`https://jobs.example/${path}`), true, path);
  }
  for (const path of ["", "careers", "careers/2026", "careers?page=2", "careers?department=4", "departments/12", "v2", "caf%C3%A9", "careers#/jobs", "careers/page/2",
    "careers?p=2", "view?id=1", "careers#section-2", "careers#/section-2", "jobs/section-2", "jobs/b2b", "careers#/page/2024", "teams/12345"]) {
    assert.equal(identifiesOpening(`https://jobs.example/${path}`), false, path);
  }

  const experience: Array<[string, number | "unclear" | undefined]> = [
    // Only an explicit demand on the applicant is a minimum.
    ["You must have at least 5 years of experience with SQL", 5], ["Applicants need a minimum of 2 years' experience.", 2], ["Requirements: at least 3 years of experience in sales", 3],
    ["At least 4 years of professional software engineering experience is required.", 4], ["Minimum 3 years experience required", 3], ["Requirements\n- At least 5 years of experience with Go", 5],
    ["Must have at least 2 years of experience.\nYou need at least 2 years of experience", 2],
    ...[
      "At least 5 years of experience with SQL", "5+ years of experience", "3-5 years of experience", "You must have at least 5 years of experience or a degree",
      "Preferred qualifications\nAt least 5 years of experience with Go", "Nice to have\nMinimum 7 years of backend experience", "Desirable:\nYou must have at least 5 years of experience",
      "Requirements\nAt least 5 years of experience\nor a relevant degree", "Requirements\nAt least 5 years of experience; equivalent education accepted", "You must have at least 5 years of experience.\nA degree may substitute.",
      "Acme brings at least 20 years of experience to its clients", "The team has at least 10 years of combined experience", "About us\nAt least 20 years of experience in banking",
      "At least 5 years of experience would be helpful", "At least 5 years of experience is welcome", "Requirements\nAt least 5 years of experience\nThis is useful in the role",
      "You must have at least 8 years of experience for the senior role", "If you apply for the senior role, you must have at least 8 years of experience", "Must have at least 5 years of experience if based abroad",
      "Requirements\nMinimum 3 years experience\nBenefits\nMinimum 6 years experience", "You must have at least 3 years of experience.\nYou must have at least 6 years of experience",
      "We require at least 4 years of experience", "Minimum of 3 years experience is not required", "At least 3 years experience isn't needed", "No experience needed, at least 2 years experience helps",
      "Minimum 6 years of experience required, preferably in fintech", "You must have at least 6 years of experience, ideally in B2B SaaS",
      "We are looking for someone with 6+ years of experience", "You bring 6+ years of experience to help us scale", "Our team has an opening for someone with 6+ years of experience",
      "Our team has 20 years of experience and wants someone with 6+ years of experience", "Ideally at least 7 years of experience",
      "At least 18 years and some experience", "At least 21 years of age and at least 2 years of driving experience",
    ].map((description): [string, "unclear"] => [description, "unclear"]),
    ...["Our team has 20 years of experience", "We have over 20 years of combined experience.", "Founded 10 years ago", "", "Applicants must be at least 18 years old with customer service experience"]
      .map((description): [string, undefined] => [description, undefined]),
  ];
  for (const [description, expected] of experience) assert.equal(readExperience(description), expected, description);
});

test("labelled openings get their expected verdict and no suitable one is rejected", () => {
  for (const { name, facts: given, stated, preferences, verdict, reasons, suitable } of LABELLED_MATCHES) {
    const facts = { ...given };
    if (stated?.location) Object.assign(facts, { countries: undefined }, readLocations([stated.location]));
    const experience = readExperience(stated?.description);
    if (experience === "unclear") facts.unclear = ["experienceYears"];
    else if (experience !== undefined) facts.experienceYears = experience;
    const result = assessOpportunity({ facts: { title: "Untitled", ...facts }, freshUntil: LABELLED_NOW + HOUR }, parsePreferences(preferences ?? LABELLED_PREFERENCES), LABELLED_NOW);
    assert.deepEqual([result.verdict, result.reasons.map(({ code }) => code)], [verdict, reasons], name);
    if (suitable) assert.notEqual(result.verdict, "ineligible", name);
  }
  assert.ok(LABELLED_MATCHES.filter(({ suitable }) => suitable).length >= 15);
});

test("preferences accept only known, bounded values", () => {
  for (const invalid of [undefined, [], { unknown: 1 }, { countries: ["Nigeria"] }, { countries: ["EU"] }, { roles: [""] }, { roles: ["\uD800"] }, { roles: Array(21).fill("x") },
    { workplaces: ["office"] }, { experienceYears: -1 }, { minimumSalary: { amount: 1, currency: "NGN" } }, { minimumSalary: null }, { __proto__: null, toString: [] }]) {
    assert.throws(() => parsePreferences(invalid), { code: "invalid_input" });
  }
});
