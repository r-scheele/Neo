// Measures shared discovery on synthetic fixtures: 1, 40 and 1000 customers asking for the same sources,
// then two 2,500-job boards of one issuer, and matching against 20,000 open records.
// NEO_TEST_POSTGRES_URL=postgresql://neo:neo@127.0.0.1:5549/neo_test node --import tsx scripts/benchmark-discovery.ts
import {
  ashbyJob, greenhouseBoard, greenhouseJob, leverPosting, rssFeed, sendJson, startFixtureServer, syntheticOperator,
} from "../benchmarks/opportunities/fixtures";
import { createUser } from "../src/commerce/commerce";
import type { SourceKind } from "../src/neo-core/opportunity-contracts";
import { createOpportunityDiscovery } from "../src/neo-core/opportunity-discovery";
import { matchOpportunities, savePreferences, type OpportunityPreferences } from "../src/neo-core/opportunity-matching";
import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { runDurableWorkerOnce } from "../src/shared/durable-queue";
import { createDomainQueueDirectory, dispatchDomainOutbox } from "../src/shared/platform/domain-queue";

type Operator = Awaited<ReturnType<typeof syntheticOperator>>;
const SCALES = [1, 40, 1_000];
const HOUR = 3_600_000;
const countries = [["Lagos, Nigeria", "NG"], ["Nairobi, Kenya", "KE"], ["Accra, Ghana", "GH"], ["London, UK", "GB"]] as const;
const roles = ["Backend Engineer", "Product Designer", "Data Analyst", "Nurse", "Accountant"];
const pick = <T>(items: readonly T[], index: number) => items[index % items.length]!;

const greenhouse = greenhouseBoard(Array.from({ length: 200 }, (_, index) =>
  greenhouseJob(index + 1, { title: pick(roles, index), location: { name: pick(countries, index)[0] } })));
const lever = Array.from({ length: 120 }, (_, index) => leverPosting(`posting-${index}`, {
  text: pick(roles, index), country: pick(countries, index)[1], categories: { location: pick(countries, index)[0], commitment: "Full-time", allLocations: [pick(countries, index)[0]] },
}));
const ashby = { apiVersion: "1", jobs: Array.from({ length: 100 }, (_, index) => ashbyJob(`job-${index}`, { title: pick(roles, index) })) };
// Every feed entry reposts a Greenhouse opening.
const feed = rssFeed(Array.from({ length: 50 }, (_, index) => ({
  id: `repost-${index}`, title: pick(roles, index), link: `https://boards.greenhouse.io/acme/jobs/${index + 1}?utm_source=feed`,
})));
const definitions: Array<{ kind: SourceKind; linkHosts: string[] }> = [
  { kind: "greenhouse", linkHosts: ["boards.greenhouse.io"] }, { kind: "lever", linkHosts: ["jobs.lever.co"] },
  { kind: "ashby", linkHosts: ["jobs.ashbyhq.com"] }, { kind: "feed", linkHosts: ["boards.greenhouse.io"] },
];

function preferences(index: number): OpportunityPreferences {
  return {
    roles: [pick(roles, index)], countries: [pick(countries, index)[1]], experienceYears: index % 8,
    ...(index % 3 ? {} : { employmentTypes: ["full_time"] }), ...(index % 5 ? {} : { minimumSalary: { amount: 35_000, currency: "USD", interval: "year" } }),
  };
}
/** A few customers at a time, below the database pool's ten connections. */
async function concurrently<T>(items: readonly T[], action: (item: T, index: number) => Promise<unknown>, parallel = 6) {
  let next = 0;
  await Promise.all(Array.from({ length: parallel }, async () => {
    while (next < items.length) { const index = next++; await action(items[index]!, index); }
  }));
}
const percentile = (sorted: number[], share: number) => Number(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))]!.toFixed(1));

/** Two boards with the same requisitions, so the second one links every listing. Also times a denial of an unrelated source meanwhile. */
async function largeBoards(db: AppDatabase, operator: Operator, serve: (jobs: unknown[]) => void) {
  const discovery = createOpportunityDiscovery(db);
  const board = async (name: string) => {
    const id = await discovery.registerSource(operator, {
      key: `bench-${name}`, kind: "greenhouse", board: name, linkHosts: ["boards.greenhouse.io"], issuerKey: "large.example", issuerName: "Large", authoritative: true,
      maxRequestsPerDay: 100, minIntervalSeconds: 3_600, staleAfterSeconds: 86_400,
    });
    await decide(id, "granted");
    return id;
  };
  const decide = async (sourceId: string, decision: "granted" | "denied") => await discovery.decidePermission(operator, {
    sourceId, scope: "discovery", decision, evidenceUrl: "https://employer.example/terms", reviewAt: new Date(Date.now() + 30 * 24 * HOUR).toISOString(),
  });
  const timed = async (action: () => Promise<unknown>) => { const started = performance.now(); await action(); return Math.round(performance.now() - started); };
  const unrelated = await board("unrelated");
  const ids = [await board("large-a"), await board("large-b")];
  const result: Record<string, number> = { jobs: 2_500 };
  for (const [index, id] of ids.entries()) {
    serve(Array.from({ length: 2_500 }, (_, job) => greenhouseJob(index * 10_000 + job + 1, { requisition_id: `REQ-${job + 1}`, title: `${pick(roles, job)} ${job}` })));
    let done = false;
    let slowest = 0;
    const denials = (async () => {
      while (!done) {
        slowest = Math.max(slowest, await timed(() => decide(unrelated, "denied")));
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    })();
    const ms = await timed(async () => {
      const refreshed = await discovery.refresh(id, 0);
      if (refreshed?.outcome !== "complete" || refreshed.changed !== 2_500) throw new Error(`Large board ended as ${refreshed?.outcome}.`);
    });
    done = true;
    await denials;
    result[index ? "secondBoardMs" : "firstBoardMs"] = ms;
    result[index ? "slowestDenialDuringSecondMs" : "slowestDenialDuringFirstMs"] = slowest;
  }
  return result;
}

async function largeCatalogue(db: AppDatabase, customers: string[]) {
  await db.execute(`TRUNCATE neo_opportunity_sources, neo_opportunity_source_permissions, neo_opportunity_runs, neo_opportunities,
    neo_opportunity_listings, neo_opportunity_listing_versions, neo_opportunity_marks, neo_application_attempts`);
  await db.execute(`INSERT INTO neo_opportunities (id, status, facts, provenance, last_verified_at, fresh_until, permitted_until, search, created_at)
    SELECT 'opening-' || n, 'open', jsonb_build_object('title', role, 'employer', 'Synthetic ' || n % 200, 'location', place, 'countries', jsonb_build_array(code), 'workplace', 'on_site',
        'employmentType', 'full_time', 'experienceYears', n % 9, 'publishedAt', to_char(now() - n * interval '1 minute', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')), '{}',
      now(), now() + interval '1 day', now() + interval '30 days',
      setweight(to_tsvector('english', role), 'A') || setweight(to_tsvector('english', (SELECT string_agg('word' || (n * 31 + word * 17) % 5000, ' ') FROM generate_series(1, 150) word)), 'D'), now()
    FROM (SELECT n, ($1::text[])[1 + n % 5] AS role, ($2::text[])[1 + n / 5 % 4] AS place, ($3::text[])[1 + n / 5 % 4] AS code FROM generate_series(1, 20000) n) opening`,
  [roles, countries.map(([place]) => place), countries.map(([, code]) => code)]);
  await db.execute("ANALYZE neo_opportunities");
  const rows = [];
  for (const parallel of [1, 6]) {
    const times: number[] = [];
    await concurrently(customers.slice(0, 120), async (person) => {
      const started = performance.now();
      await matchOpportunities(db, person);
      times.push(performance.now() - started);
    }, parallel);
    times.sort((left, right) => left - right);
    rows.push({ openings: 20_000, parallel, matchP50Ms: percentile(times, 0.5), matchP95Ms: percentile(times, 0.95) });
  }
  return rows;
}

async function main() {
  const db = openTestDatabase();
  let large: unknown[] | undefined;
  const server = await startFixtureServer((request, response) => {
    const url = new URL(request.url!, `https://${request.headers.host}`);
    if (url.hostname === "boards-api.greenhouse.io") sendJson(response, large ? greenhouseBoard(large) : greenhouse);
    else if (url.hostname === "api.ashbyhq.com") sendJson(response, ashby);
    else if (url.hostname === "api.lever.co") {
      const skip = Number(url.searchParams.get("skip"));
      sendJson(response, lever.slice(skip, skip + Number(url.searchParams.get("limit"))));
    } else response.writeHead(200, { "content-type": "application/rss+xml" }).end(feed);
  });
  try {
    await runMigrations(db);
    const operator = await syntheticOperator(db);
    const customers: string[] = Array(Math.max(...SCALES)).fill("");
    await concurrently(customers, async (_, index) => {
      const { id } = await createUser(db, { phoneNumber: `+23480700${String(index).padStart(5, "0")}` });
      await savePreferences(db, id, preferences(index));
      customers[index] = id;
    });
    const rows = [];
    for (const scale of SCALES) {
      await db.execute(`TRUNCATE neo_opportunity_sources, neo_opportunity_source_permissions, neo_opportunity_runs, neo_opportunities,
        neo_opportunity_listings, neo_opportunity_listing_versions, neo_opportunity_marks, neo_application_attempts`);
      await db.execute("DELETE FROM outbox_commands WHERE domain = 'neo-opportunity'");
      let clock = Date.now();
      const discovery = createOpportunityDiscovery(db, { now: () => clock });
      const queue = createDomainQueueDirectory(discovery.queue);
      const sources: string[] = [];
      for (const { kind, linkHosts } of definitions) {
        const id = await discovery.registerSource(operator, {
          key: `bench-${kind}`, kind, ...(kind === "feed" ? { feedUrl: "https://feeds.neo.test/jobs.xml" } : { board: "synthetic" }), linkHosts,
          issuerKey: `${kind}.example`, issuerName: `Synthetic ${kind}`, authoritative: kind !== "feed", maxRequestsPerDay: 100, minIntervalSeconds: 3_600, staleAfterSeconds: 86_400,
        });
        await discovery.decidePermission(operator, {
          sourceId: id, scope: "discovery", decision: "granted", evidenceUrl: "https://employer.example/terms", reviewAt: new Date(clock + 30 * 24 * HOUR).toISOString(),
        });
        sources.push(id);
      }
      const people = customers.slice(0, scale);
      // Every customer asks for every source, then a worker drains the queue.
      const cycle = async () => {
        server.requests.length = 0;
        const asked = performance.now();
        await concurrently(people.flatMap(() => sources), (source) => discovery.requestRefresh(source));
        const read = performance.now();
        for (;;) {
          const { outbox } = await runDurableWorkerOnce(db, {
            inbox: () => { throw new Error("The benchmark receives no messages."); },
            outbox: async (command) => await dispatchDomainOutbox(db, queue, command) as { response?: unknown },
          }, { now: new Date(clock).toISOString() });
          if (!outbox) break;
          if (outbox.status !== "completed") throw new Error(`Refresh ended as ${outbox.status}.`);
        }
        return { requests: server.requests.length, askMs: Math.round(read - asked), readMs: Math.round(performance.now() - read) };
      };
      const first = await cycle();
      clock += 2 * HOUR;
      const unchanged = await cycle();

      const totals = { evaluated: 0, eligible: 0, uncertain: 0, ineligible: 0 };
      const times: number[] = [];
      const started = performance.now();
      await concurrently(people, async (person) => {
        const before = performance.now();
        const { counts } = await matchOpportunities(db, person, { now: clock });
        times.push(performance.now() - before);
        for (const key of Object.keys(totals) as Array<keyof typeof totals>) totals[key] += counts[key];
      });
      const matchMs = performance.now() - started;
      times.sort((left, right) => left - right);
      const usage = await db.queryOne<{ bytes: number; parsed: number; rejected: number }>(
        "SELECT sum(bytes)::bigint AS bytes, sum(parsed)::int AS parsed, sum(rejected)::int AS rejected FROM neo_opportunity_runs");
      const catalogue = await db.queryOne<{ listings: number; opportunities: number }>(
        "SELECT (SELECT count(*)::int FROM neo_opportunity_listings) AS listings, (SELECT count(*)::int FROM neo_opportunities) AS opportunities");
      rows.push({
        customers: scale, requests: first.requests, perCustomerRequests: first.requests * scale, unchangedRequests: unchanged.requests, ...usage, ...catalogue,
        askMs: first.askMs, ingestMs: first.readMs, unchangedMs: unchanged.readMs, matchTotalMs: Math.round(matchMs),
        matchP50Ms: percentile(times, 0.5), matchP95Ms: percentile(times, 0.95), ...totals,
      });
    }
    console.log(JSON.stringify(rows, null, 2));
    console.log(JSON.stringify(await largeBoards(db, operator, (jobs) => { large = jobs; })));
    for (const row of await largeCatalogue(db, customers)) console.log(JSON.stringify(row));
    if (new Set(rows.map(({ requests }) => requests)).size !== 1) throw new Error("Source requests grew with the number of customers.");
  } finally {
    await server.close();
    await db.close();
  }
}

await main();
