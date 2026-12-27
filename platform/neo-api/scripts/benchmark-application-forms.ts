import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

import { chromium, type Browser } from "@playwright/test";

import { applicationHarness } from "../test/support/neo-application-portal";

function seconds(time: string) {
  const [clock, days] = time.split("-").reverse();
  return clock.split(":").reduce((total, part) => total * 60 + Number(part), 0) + Number(days ?? 0) * 86_400;
}

type ProcessSample = { pid: number; parent: number; rss: number; cpu: number };
const exec = promisify(execFile);
async function processes(): Promise<ProcessSample[]> {
  const { stdout } = await exec("ps", ["-axo", "pid=,ppid=,rss=,time="], { encoding: "utf8" });
  return stdout.trim().split("\n").map((line) => {
    const [pid, parent, rss, cpu] = line.trim().split(/\s+/);
    return { pid: Number(pid), parent: Number(parent), rss: Number(rss) * 1024, cpu: seconds(cpu) };
  });
}

function measureTree(pid: number) {
  const cpu = new Map<number, number>();
  let peakBytes = 0;
  const sample = (rows: ProcessSample[]) => {
    const descendants = new Set([pid, ...cpu.keys()]);
    let previousSize: number;
    do {
      previousSize = descendants.size;
      for (const row of rows) if (descendants.has(row.parent)) descendants.add(row.pid);
    } while (descendants.size !== previousSize);
    let rss = 0;
    for (const row of rows) {
      if (!descendants.has(row.pid)) continue;
      rss += row.rss;
      cpu.set(row.pid, Math.max(cpu.get(row.pid) ?? 0, row.cpu));
    }
    peakBytes = Math.max(peakBytes, rss);
  };
  return {
    sample,
    result: () => ({ cpuSeconds: [...cpu.values()].reduce((a, b) => a + b, 0), peakBytes }),
  };
}

async function main() {
  const iterations = Number(process.argv[2] ?? 2);
  assert.ok(Number.isSafeInteger(iterations) && iterations >= 1 && iterations <= 20, "Iterations must be 1 to 20.");
  const db = new URL(process.env.NEO_TEST_POSTGRES_URL ?? "");
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(db.hostname) && db.pathname.startsWith("/neo_test"),
    "Set NEO_TEST_POSTGRES_URL to a loopback neo_test database.");
  const browsers = new Map<string, Browser>();
  const samplers = new Set<ReturnType<typeof measureTree>>();
  const harness = await applicationHarness(async (id) => {
    const browser = browsers.get(id);
    assert.ok(browser, "Each benchmark application owns one Chromium process tree.");
    return browser;
  });
  let activeSample: Promise<void> | undefined;
  let samplingError: unknown;
  const sampleAll = () => {
    if (!samplers.size) return Promise.resolve();
    activeSample ??= processes().then((rows) => {
      for (const sampler of samplers) sampler.sample(rows);
    }).catch((error: unknown) => { samplingError = error; }).finally(() => { activeSample = undefined; });
    return activeSample;
  };
  const samplerTimer = setInterval(() => { void sampleAll(); }, 100);
  try {
    const owners = await Promise.all(Array.from({ length: 4 }, (_, i) => harness.owner(`+234801005291${i}`)));
    const results = [];
    for (const concurrency of [1, 2, 4]) {
      for (const scenario of ["verified", "pending_verification"] as const) {
        const groupStart = performance.now();
        for (let batch = 1; batch <= iterations; batch++) {
          const rows = await Promise.allSettled(owners.slice(0, concurrency).map(async (owner, index) => {
            const start = performance.now();
            const server = await chromium.launchServer();
            const tracker = measureTree(server.process().pid!);
            samplers.add(tracker);
            let runId: string | undefined;
            try {
              const browser = await chromium.connect(server.wsEndpoint());
              const ready = performance.now();
              await sampleAll();
              const { id } = await owner.start();
              runId = id;
              browsers.set(id, browser);
              harness.fixture.mode(id, scenario === "verified" ? "success" : "uncertain");
              await owner.tick();
              const inspected = await owner.service.get(owner.actor, id);
              if (inspected.status === "awaiting_confirmation") {
                await owner.approve(id);
                await owner.tick();
                await owner.tick();
              }
              const result = await owner.service.get(owner.actor, id);
              const posts = harness.fixture.posts.get(id)?.length ?? 0;
              assert.ok(posts <= 1);
              if (result.status === "verified") assert.ok(scenario === "verified" && posts === 1 && result.receipt === id);
              else assert.equal(result.receipt, null);
              if (result.status !== scenario) console.error(`Unexpected fixture outcome at concurrency ${concurrency}, batch ${batch}, slot ${index + 1}: ${result.status} (${result.failure ?? "no failure code"})`);
              const executionSeconds = (performance.now() - ready) / 1_000;
              await sampleAll();
              // The fixture counts both directions when each HTTP connection closes.
              if (posts) {
                for (let i = 0; harness.fixture.traffic(id).connections < 4 && i < 10; i++) await delay(10);
              }
              const { bytes, connections } = harness.fixture.traffic(id);
              if (result.status === "verified") assert.equal(connections, 4);
              if (samplingError) throw samplingError;
              const { cpuSeconds, peakBytes } = tracker.result();
              assert.ok(peakBytes > 0 && Number.isFinite(cpuSeconds) && cpuSeconds >= 0);
              return { concurrency, scenario, outcome: result.status, batch, slot: index + 1, startupSeconds: (ready - start) / 1_000,
                executionSeconds, cpuSeconds, peakBytes, bytes };
            } finally {
              samplers.delete(tracker);
              if (runId) browsers.delete(runId);
              await server.close();
            }
          }));
          for (const row of rows) {
            if (row.status === "rejected") throw row.reason;
            results.push(row.value);
          }
        }
        console.log(JSON.stringify({ concurrency, scenario, applications: concurrency * iterations,
          wallSeconds: (performance.now() - groupStart) / 1_000 }));
      }
    }
    console.table(results);
    console.log("Startup ends when Playwright connects. Execution includes review and durable-worker operations.");
    console.log("CPU includes Chromium startup and excludes Node and PostgreSQL. CPU and summed RSS are sampled every 100 ms; short-lived processes can be missed. RSS counts shared pages per process. Linux ps can round CPU to whole seconds.");
    console.log("Bytes are loopback HTTP request and response bytes, including headers; exclude Playwright and PostgreSQL traffic.");
    console.log("Loopback fixtures understate real network latency and page weight. The failed scenario deliberately withholds the receipt; other failures are reported as observed.");
  } finally {
    clearInterval(samplerTimer);
    await harness.close();
  }
}

await main();
