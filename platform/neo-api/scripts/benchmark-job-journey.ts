// Measures one synthetic customer's month across shared discovery and deterministic application forms.
// No Firecrawl, model or live credentials. From platform/neo-api:
// NEO_TEST_POSTGRES_URL=postgresql://neo:neo@127.0.0.1:5549/neo_test_journey node --import tsx scripts/benchmark-job-journey.ts [days] [ledger.jsonl]
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { chromium, type Browser } from "@playwright/test";

import { greenhouseBoard, greenhouseJob, rssFeed, sendJson, startFixtureServer, syntheticOperator } from "../benchmarks/opportunities/fixtures";
import { createOpportunityDiscovery } from "../src/neo-core/opportunity-discovery";
import { markOpportunity, matchOpportunities, savePreferences } from "../src/neo-core/opportunity-matching";
import { createPublicReader } from "../src/neo-core/public-read";
import type { AppDatabase } from "../src/shared/db";
import { runDurableWorkerOnce } from "../src/shared/durable-queue";
import { createDomainQueueDirectory, dispatchDomainOutbox } from "../src/shared/platform/domain-queue";
import { applicationHarness } from "../test/support/neo-application-portal";

export const CORRELATION_ID = "bench-job-monthly-v1";
const DAY_MS = 86_400_000;

/** Every way an attempt here ends without a receipt, used in turn. */
export const FAILURES = [
  "uncertain", "rejected", "browser_crash", "changed_after_approval", "captcha", "stopped_before_submit", "wrong_receipt", "otp",
] as const;
type Failure = (typeof FAILURES)[number];
const EXPECTED: Record<Failure, { status: string; posts: number; handoff?: string }> = {
  uncertain: { status: "pending_verification", posts: 1 },
  rejected: { status: "rejected", posts: 1, handoff: "issuer_rejected" },
  browser_crash: { status: "blocked", posts: 0 },
  changed_after_approval: { status: "blocked", posts: 0, handoff: "form_changed" },
  captcha: { status: "blocked", posts: 0, handoff: "captcha" },
  stopped_before_submit: { status: "stopped", posts: 0 },
  wrong_receipt: { status: "pending_verification", posts: 1 },
  otp: { status: "blocked", posts: 0, handoff: "otp" },
};

export type Scale = { days: number; confirmedPerDay: number; failedPerDay: number; boardPerDay: number; feedPerDay: number; detailsPerDay: number };
/** 30 days: 300 confirmed, 60 failed or interrupted, 1,500 search results, 600 detail reads. */
export const MONTH: Scale = { days: 30, confirmedPerDay: 10, failedPerDay: 2, boardPerDay: 40, feedPerDay: 10, detailsPerDay: 20 };

const exec = promisify(execFile);
const psSeconds = (time: string) => {
  const [clock, days] = time.split("-").reverse();
  return clock!.split(":").reduce((total, part) => total * 60 + Number(part), 0) + Number(days ?? 0) * 86_400;
};

/**
 * Samples one process tree every 200 ms. CPU is a lower bound: the last CPU time of an exited process is lost. In a
 * six-day comparison it read about 40-45% under 20 ms sampling and /usr/bin/time. Summed RSS counts shared pages once
 * per process, and very short processes can be missed.
 */
function sampleTree(pid: number) {
  const cpu = new Map<number, number>();
  let peakBytes = 0;
  let active: Promise<void> | undefined;
  const sample = () => active ??= exec("ps", ["-axo", "pid=,ppid=,rss=,time="], { maxBuffer: 8 << 20 }).then(({ stdout }) => {
    const rows = stdout.trim().split("\n").map((line) => line.trim().split(/\s+/));
    const tree = new Set([pid]);
    for (let size = 0; size !== tree.size;) {
      size = tree.size;
      for (const [child, parent] of rows) if (tree.has(Number(parent))) tree.add(Number(child));
    }
    let rss = 0;
    for (const [child, , kib, time] of rows) {
      if (!tree.has(Number(child))) continue;
      rss += Number(kib) * 1024;
      cpu.set(Number(child), Math.max(cpu.get(Number(child)) ?? 0, psSeconds(time!)));
    }
    peakBytes = Math.max(peakBytes, rss);
  }).finally(() => { active = undefined; });
  const timer = setInterval(() => { void sample().catch(() => undefined); }, 200);
  return {
    async finish() {
      clearInterval(timer);
      await sample();
      return { cpuSeconds: [...cpu.values()].reduce((a, b) => a + b, 0), peakBytes };
    },
    stop: () => clearInterval(timer),
  };
}

async function schemaBytes(db: AppDatabase): Promise<number> {
  const row = await db.queryOne<{ bytes: string }>(`SELECT COALESCE(sum(pg_total_relation_size(c.oid)), 0)::bigint AS bytes
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = current_schema() AND c.relkind IN ('r', 'm')`);
  return Number(row!.bytes);
}

type Job = { id: string; url: string; day: number };
type Entry = { correlationId: string; sourceOperationId: string; outcome: string; opportunityId?: string; runId?: string; issuerReceipt?: string };
type Record_ = (day: number, kind: string, entry: Omit<Entry, "correlationId" | "sourceOperationId">) => void;

/** Ingests each day's synthetic feeds through the queue, matches the participants, reads job pages and hands over the day's openings. */
async function discover(db: AppDatabase, scale: Scale, customer: string, others: string[], record: Record_, apply: (jobs: Job[], clock: number) => Promise<void>) {
  const base = Date.now();
  let day = 1;
  let clock = base;
  const jobUrl = (id: number) => `https://boards.greenhouse.io/acme/jobs/${id}`;
  const place = (n: number) => n <= Math.ceil(scale.boardPerDay * 0.6) ? "Lagos, Nigeria" : n <= Math.ceil(scale.boardPerDay * 0.85) ? "London, UK" : "Remote";
  const server = await startFixtureServer((request, response) => {
    const url = new URL(request.url!, `https://${request.headers.host}`);
    if (url.hostname === "boards-api.greenhouse.io") {
      sendJson(response, greenhouseBoard(Array.from({ length: scale.boardPerDay }, (_, i) =>
        greenhouseJob(day * 1_000 + i + 1, { title: `Backend Engineer ${day}-${i + 1}`, location: { name: place(i + 1) }, absolute_url: jobUrl(day * 1_000 + i + 1) }))));
    } else if (url.hostname === "feeds.neo.test") {
      response.writeHead(200, { "content-type": "application/rss+xml" }).end(rssFeed(Array.from({ length: scale.feedPerDay }, (_, i) => ({
        id: `feed-${day}-${i + 1}`, title: `Product Designer ${day}-${i + 1}`, link: jobUrl(day * 1_000 + 500 + i),
      }))));
    } else {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
        .end(`<!doctype html><title>Synthetic job</title><h1>Synthetic job ${url.pathname}</h1><p>${"Build synthetic services. ".repeat(40)}</p>`);
    }
  });
  try {
    const operator = await syntheticOperator(db);
    const discovery = createOpportunityDiscovery(db, { now: () => clock });
    const queue = createDomainQueueDirectory(discovery.queue);
    const sources: string[] = [];
    for (const kind of ["greenhouse", "feed"] as const) {
      const id = await discovery.registerSource(operator, {
        key: `journey-${kind}`, kind, ...(kind === "feed" ? { feedUrl: "https://feeds.neo.test/jobs.xml" } : { board: "synthetic" }),
        linkHosts: ["boards.greenhouse.io"], issuerKey: `${kind}.example`, issuerName: `Synthetic ${kind}`, authoritative: kind === "greenhouse",
        maxRequestsPerDay: 10, minIntervalSeconds: 3_600, staleAfterSeconds: 2 * 86_400,
      });
      await discovery.decidePermission(operator, {
        sourceId: id, scope: "discovery", decision: "granted", evidenceUrl: "https://employer.example/terms",
        reviewAt: new Date(base + (scale.days + 30) * DAY_MS).toISOString(),
      });
      // Discovery never implies submission. Only the issuer's own board permits applications here.
      if (kind === "greenhouse") await discovery.decidePermission(operator, {
        sourceId: id, scope: "submission", decision: "granted", evidenceUrl: "https://employer.example/terms",
        reviewAt: new Date(base + (scale.days + 30) * DAY_MS).toISOString(),
      });
      sources.push(id);
    }
    await savePreferences(db, customer, { roles: ["Backend Engineer"], countries: ["NG"], experienceYears: 4 });
    const variants = [{ countries: ["GB"], experienceYears: 5 }, { countries: ["NG"], experienceYears: 1 }, { roles: ["Product Designer"] }];
    for (const [i, person] of others.entries()) await savePreferences(db, person, variants[i % variants.length]);
    const reader = createPublicReader({
      allowedHosts: ["boards.greenhouse.io"], idleTimeoutMs: 5_000, totalTimeoutMs: 5_000, maxResponseBytes: 2_000_000, maxTextChars: 8_000,
      maxLinks: 1, maxFeedEntries: 1, maxJsonLdBlocks: 0, maxJsonLdChars: 0,
    });
    const matched = new Map<string, Record<string, number>>();
    let detailReads = 0;
    let detailBytes = 0;
    for (; day <= scale.days; day++) {
      clock = base + (day - 1) * DAY_MS;
      for (const source of sources) assert.equal(await discovery.requestRefresh(source), "queued");
      let refreshes = 0;
      for (;;) {
        const { outbox } = await runDurableWorkerOnce(db, {
          inbox: () => { throw new Error("The benchmark receives no messages."); },
          outbox: async (command) => await dispatchDomainOutbox(db, queue, command) as { response?: unknown },
        }, { now: new Date(clock).toISOString() });
        if (!outbox) break;
        assert.equal(outbox.status, "completed");
        refreshes += 1;
      }
      assert.equal(refreshes, sources.length);
      for (const person of others) matched.set(person, (await matchOpportunities(db, person, { now: clock })).counts);
      const result = await matchOpportunities(db, customer, { now: clock, limit: 2_000 });
      matched.set(customer, result.counts);
      const today = result.matches.filter(({ verdict, facts }) => verdict === "eligible" && facts.title.startsWith(`Backend Engineer ${day}-`))
        .map(({ opportunityId, facts }) => ({ id: opportunityId, url: facts.url!, day }))
        .sort((a, b) => a.url.localeCompare(b.url));
      const wanted = scale.confirmedPerDay + scale.failedPerDay;
      assert.ok(today.length >= wanted, `Day ${day} has ${today.length} eligible openings.`);
      // The discovery slice has no detail step. These reads use its bounded reader on the day's results.
      for (let n = 1; n <= scale.detailsPerDay; n++) {
        const read = await reader.readPage({ url: jobUrl(day * 1_000 + n) });
        assert.ok(read.status === "ok", `Detail read ended as ${read.status}.`);
        detailBytes += read.bytes;
        detailReads += 1;
        record(day, "detail", { outcome: "read" });
      }
      // The next day's board drops these openings, and a closed opening cannot be applied to.
      await apply(today.slice(0, wanted), clock);
    }
    const usage = (await db.queryOne<{ requests: number; bytes: number; parsed: number; rejected: number }>(
      "SELECT sum(requests)::int AS requests, sum(bytes)::int AS bytes, sum(parsed)::int AS parsed, sum(rejected)::int AS rejected FROM neo_opportunity_runs"))!;
    assert.equal(usage.rejected, 0);
    assert.equal(usage.parsed, scale.days * (scale.boardPerDay + scale.feedPerDay));
    assert.equal(server.requests.length, usage.requests + detailReads);
    for (let d = 1; d <= scale.days; d++) for (let n = 0; n < scale.boardPerDay + scale.feedPerDay; n++) record(d, "search", { outcome: "parsed" });
    return {
      clock: base + (scale.days - 1) * DAY_MS, searchResults: usage.parsed, detailReads,
      sourceRequests: usage.requests, sourceBodyBytes: usage.bytes, detailBodyBytes: detailBytes, matching: [...matched.values()],
    };
  } finally {
    await server.close();
  }
}

export async function runJobJourney(scale: Scale) {
  const started = performance.now();
  const cpuStart = process.cpuUsage();
  const ledger: Entry[] = [];
  const counters = new Map<string, number>();
  const record: Record_ = (day, kind, entry) => {
    const key = `d${String(day).padStart(2, "0")}:${kind}`;
    const n = (counters.get(key) ?? 0) + 1;
    counters.set(key, n);
    ledger.push({ correlationId: CORRELATION_ID, sourceOperationId: `${CORRELATION_ID}:${key}:${n}`, ...entry });
  };

  const realFetch = globalThis.fetch;
  let server: Awaited<ReturnType<typeof chromium.launchServer>> | undefined;
  let tracker: ReturnType<typeof sampleTree> | undefined;
  let harness: Awaited<ReturnType<typeof applicationHarness>> | undefined;
  let peakNodeBytes = process.memoryUsage.rss();
  const nodeTimer = setInterval(() => { peakNodeBytes = Math.max(peakNodeBytes, process.memoryUsage.rss()); }, 200);
  try {
    // Application traffic uses fetch. Anything that is not the loopback portal is a failure.
    globalThis.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      assert.equal(url.hostname, "127.0.0.1", "The benchmark made a request outside the loopback portal.");
      return await realFetch(input, init);
    };
    server = await chromium.launchServer({ host: "127.0.0.1" });
    tracker = sampleTree(server.process().pid!);
    const browser = await chromium.connect(server.wsEndpoint());
    const crashed = new Map<string, Browser>();
    harness = await applicationHarness(async (id) => crashed.get(id) ?? browser);
    const { db, fixture } = harness;
    const owner = await harness.owner("+2348010081200");
    const others: string[] = [];
    for (let i = 1; i <= 3; i++) others.push((await harness.owner(`+234801008120${i}`)).actor.actorUserId);
    const bytesBefore = await schemaBytes(db);

    // A stopped or finished run can leave a command behind, so drain the queue between steps.
    const drain = async () => {
      for (let i = 0; (await owner.tick()).outbox; i++) assert.ok(i < 10, "The browser queue did not drain.");
    };
    const runs: string[] = [];
    const receipts = new Set<string>();
    const applied = new Set<string>();
    const failures: Partial<Record<Failure, number>> = {};
    let confirmed = 0;
    let failed = 0;
    let recovered = 0;
    let duplicatesRefused = 0;
    let posts = 0;

    /** One attempt through the service and worker. The packet names the matched opening; the task is its own. */
    const attempt = async (job: Job, clock: number, failure?: Failure, lostReply = false) => {
      const draft = owner.packet();
      draft.scope.opportunityId = job.id;
      const { id } = await owner.start(draft);
      runs.push(id);
      if (failure === "uncertain" || failure === "rejected" || failure === "captcha" || failure === "otp" || failure === "wrong_receipt") fixture.mode(id, failure);
      else if (lostReply) fixture.mode(id, "disconnect");
      await drain();
      if ((await owner.service.get(owner.actor, id)).status === "awaiting_confirmation") {
        await owner.approve(id);
        if (failure === "changed_after_approval") fixture.mode(id, "changed");
        if (failure === "stopped_before_submit") await owner.service.stop(owner.actor, id);
        if (failure === "browser_crash") {
          const broken = await chromium.launch();
          await broken.close();
          crashed.set(id, broken);
        }
        await drain();
        crashed.delete(id);
      }
      const result = await owner.service.get(owner.actor, id);
      const sent = fixture.posts.get(id)?.length ?? 0;
      const expected = failure ? EXPECTED[failure] : { status: "verified", posts: 1, handoff: undefined };
      assert.deepEqual([result.status, sent, owner.handoffs.get(id)], [expected.status, expected.posts, expected.handoff], `${failure ?? "success"} on ${job.url}`);
      posts += sent;
      const issuerReceipt = "issuerReceipt" in result ? result.issuerReceipt as string : undefined;
      if (failure) {
        assert.equal(result.receipt, null);
        failed += 1;
        failures[failure] = (failures[failure] ?? 0) + 1;
      } else {
        assert.ok(issuerReceipt && result.receipt === id && !receipts.has(issuerReceipt), "A confirmation needs its own receipt.");
        receipts.add(issuerReceipt);
        confirmed += 1;
        if (lostReply) recovered += 1;
        await markOpportunity(db, owner.actor.actorUserId, job.id, "applied", clock);
        applied.add(job.id);
      }
      record(job.day, failure ? (expected.handoff ? "handoff" : "failed") : "apply",
        { outcome: failure ?? "verified", opportunityId: job.id, runId: id, issuerReceipt });
      return draft;
    };

    let applySeconds = 0;
    let index = 0;
    const applyDay = async (jobs: Job[], clock: number) => {
      const applyStarted = performance.now();
      for (let n = 0; n < scale.confirmedPerDay; n++) {
        const draft = await attempt(jobs[n]!, clock, undefined, n === 0);
        if (n) continue;
        // The same opening again, under another task, once a day.
        draft.scope.taskId = randomUUID();
        const key = owner.service.packetBinding(owner.actor, draft) as string;
        owner.packets.set(key, draft);
        assert.deepEqual(await owner.service.start(owner.actor, key), { status: "human_handoff", reason: "duplicate_attempt" });
        duplicatesRefused += 1;
        record(jobs[n]!.day, "duplicate", { outcome: "refused", opportunityId: jobs[n]!.id });
      }
      for (let n = 0; n < scale.failedPerDay; n++) {
        await attempt(jobs[scale.confirmedPerDay + n]!, clock, FAILURES[(index * scale.failedPerDay + n) % FAILURES.length]);
      }
      index += 1;
      if (index % 5 === 0) console.error(`Applied through day ${index}.`);
      applySeconds += (performance.now() - applyStarted) / 1_000;
    };
    const journeyStarted = performance.now();
    const found = await discover(db, scale, owner.actor.actorUserId, others, record, applyDay);
    const discoverySeconds = (performance.now() - journeyStarted) / 1_000 - applySeconds;

    const remaining = await matchOpportunities(db, owner.actor.actorUserId, { now: found.clock, limit: 2_000 });
    assert.ok(!remaining.matches.some(({ opportunityId }) => applied.has(opportunityId)), "An applied opening was matched again.");
    // The portal counts a connection when it closes.
    await delay(200);
    let portalRequests = 0;
    let portalBytes = 0;
    for (const id of runs) {
      const traffic = fixture.traffic(id);
      portalRequests += traffic.connections;
      portalBytes += traffic.bytes;
    }
    const stored = await db.queryOne<{ receipts: number; distinct: number }>(
      `SELECT count(issuer_receipt)::int AS receipts, count(DISTINCT issuer_receipt)::int AS "distinct" FROM neo_application_attempts`);
    assert.deepEqual(stored, { receipts: confirmed, distinct: confirmed });
    const databaseGrowthBytes = await schemaBytes(db) - bytesBefore;
    const chromiumUse = await tracker.finish();
    const node = process.cpuUsage(cpuStart);
    return {
      ledger,
      summary: {
        correlationId: CORRELATION_ID, days: scale.days,
        searchResults: found.searchResults, detailReads: found.detailReads, matching: found.matching,
        confirmed, confirmedAfterLostReply: recovered, failedOrInterrupted: failed, failures, duplicatesRefused,
        browserRuns: runs.length, posts,
        wallSeconds: (performance.now() - started) / 1_000, discoverySeconds, applySeconds,
        nodeCpuSeconds: (node.user + node.system) / 1e6, chromiumCpuSecondsLowerBound: chromiumUse.cpuSeconds,
        chromiumPeakTreeBytes: chromiumUse.peakBytes, nodePeakRssBytes: peakNodeBytes,
        sourceRequests: found.sourceRequests, sourceBodyBytes: found.sourceBodyBytes, detailBodyBytes: found.detailBodyBytes,
        portalRequests, portalWireBytes: portalBytes, databaseGrowthBytes,
        // A constant, not a measurement: neither slice contains model code, and tailoring is not built.
        modelCalls: 0,
      },
    };
  } finally {
    globalThis.fetch = realFetch;
    clearInterval(nodeTimer);
    tracker?.stop();
    try { await harness?.close(); } finally { await server?.close(); }
  }
}

async function main() {
  const days = Number(process.argv[2] ?? MONTH.days);
  assert.ok(Number.isSafeInteger(days) && days >= 1 && days <= MONTH.days, "Days must be 1 to 30.");
  const database = new URL(process.env.NEO_TEST_POSTGRES_URL ?? "");
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(database.hostname) && database.pathname.startsWith("/neo_test"),
    "Set NEO_TEST_POSTGRES_URL to a loopback neo_test database.");
  const { summary, ledger } = await runJobJourney({ ...MONTH, days });
  if (process.argv[3]) writeFileSync(process.argv[3], ledger.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  console.log(JSON.stringify(summary, null, 2));
  console.log("Loopback fixtures understate real network time and page weight. PostgreSQL CPU and memory are not included.");
  console.log("Chromium CPU is a lower bound (about 40-45% low in a six-day comparison). modelCalls is a constant, not a measurement.");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main();
