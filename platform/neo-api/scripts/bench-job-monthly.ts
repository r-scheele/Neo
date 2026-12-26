// Counts and prices the #545 communication benchmark. Simulated: fixture data and fake WhatsApp.
//   NEO_TEST_POSTGRES_URL=... node --import tsx scripts/bench-job-monthly.ts [--operations]
import { BENCH_ID, benchBefore, benchCostNgn, NGN_PER_USD, TARGET_NGN, type BenchOperation } from "./fixtures/bench-job-monthly";
import { runBenchAfter } from "./support/bench-job-monthly-run";

async function main() {
  const rows: Array<[string, BenchOperation[]]> = [];
  for (const optOut of [false, true]) {
    const label = optOut ? "opt-out after day 15" : "full month";
    const after = await runBenchAfter(optOut);
    rows.push([`BEFORE, ${label}`, benchBefore(optOut)], [`AFTER, ${label}`, after.operations]);
    console.log(`AFTER ${label}: ${after.attempts} send attempts; not sent: ${after.held.length} (${[...new Set(after.held.map((item) => item.split(":")[2]))].join(", ")})`);
  }
  if (process.argv.includes("--operations")) {
    for (const [scenario, operations] of rows) for (const operation of operations) console.log(JSON.stringify({ scenario, ...operation }));
    return;
  }
  console.log(`\n${BENCH_ID}, list prices dated 2026-12-24, target NGN ${TARGET_NGN} a month\n`);
  console.log(`| Scenario | utility | service | marketing | inbound | ${NGN_PER_USD.map((rate) => `NGN at ${rate}`).join(" | ")} |`);
  console.log(`|---|--:|--:|--:|--:|${NGN_PER_USD.map(() => "--:").join("|")}|`);
  for (const [scenario, operations] of rows) {
    const count = (category: string, billable = true) => operations.filter((item) => item.category === category && item.billable === billable).length;
    console.log(`| ${scenario} | ${count("utility")} | ${count("service")} | 0 | ${scenario.startsWith("BEFORE") ? "not modelled" : count("service", false)} | `
      + `${NGN_PER_USD.map((rate) => benchCostNgn(operations, rate).toFixed(0)).join(" | ")} |`);
  }
}

main().catch((error: unknown) => { console.error(error); process.exitCode = 1; });
