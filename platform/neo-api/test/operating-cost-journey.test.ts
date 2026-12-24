import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { calculateJourney, journeyReport, loadJourney, validateJourney } from "../scripts/operating-cost-journey.mjs";

const apiRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
type Options = NonNullable<Parameters<typeof calculateJourney>[1]>;
type Result = ReturnType<typeof calculateJourney>;
type Server = { id: string; currency: string };

const approx = (actual: number | null | undefined, expected: number, tolerance = 0.01) => {
  assert.ok(typeof actual === "number" && Math.abs(actual - expected) <= tolerance, `expected ${expected}, got ${actual}`);
};
const usd = (result: Result, id: string) => result.lines.find((line) => line.id === id)?.usd;
const measured = (value: number | null, unit: string) => ({
  label: "replacement", unit, value, basis: "measured", source: { title: "local benchmark", date: "2026-12-24", path: "bench.json" },
});
const run = (options: Options = {}) => calculateJourney(loadJourney(), options);

test("journey fixture, scales and both plan margins match bench-job-monthly-v1", () => {
  const model = loadJourney();
  const report = journeyReport(model);
  assert.equal(report.fixture.id, "bench-job-monthly-v1");
  assert.deepEqual(model.scales, [1, 10, 40, 100, 1000, 10000, 100000]);
  assert.deepEqual(model.fxSensitivity, [1400, 1500, 1600, 1700, 2000]);
  assert.equal(report.grid.length, 3 * 4 * model.scales.length);
  const base = run();
  assert.equal(base.volume.confirmedApplications, 300 * 40);
  assert.equal(base.volume.failedAttempts, 60 * 40);
  approx(base.ngnPerConfirmedApplication, base.ngnPerCustomer! / 300);
  approx(base.contributionMargin, 1 - base.ngnPerCustomer! / 25000, 1e-6);
  // Paystack on NGN 25,000 is 1.5% + 100, not the brief's NGN 300.
  approx(base.categories.payments, 475);
  approx(run({ planPriceNgn: 30000 }).categories.payments, 550);
});

test("hosted Firecrawl cost picks the cheapest published plan plus top-ups", () => {
  const result = run({ strategy: "A" });
  // search 300 + reads 600*(1+0.2*4) + 396 billed attempts * 3 min * 3.25 credits = 5,241 per customer.
  assert.equal(result.volume.firecrawlCredits, 5241 * 40);
  assert.equal(usd(result, "firecrawl"), 99 + Math.ceil((5241 * 40 - 100000) / 3500) * 5);
  assert.equal(usd(result, "browser-servers"), undefined);
});

test("Firecrawl plans must cover peak concurrency; beyond them the route is unknown", () => {
  // One customer: the free plan plus two top-ups is cheaper than Hobby.
  assert.equal(usd(run({ strategy: "A", customers: 1 }), "firecrawl"), 10);
  // 132 peak sessions exceed Scale's 100.
  const large = run({ strategy: "A", customers: 1000 });
  assert.equal(usd(large, "firecrawl"), null);
  assert.equal(large.ngnPerCustomer, null);
  // Credits alone would allow Free or Hobby at 40 customers; 6 sessions need Standard.
  const model = loadJourney();
  model.inputs.fc_standard_concurrency = measured(5, "session");
  assert.equal(usd(calculateJourney(model, { strategy: "A" }), "firecrawl"), 399);
});

test("utility templates are discounted per volume band", () => {
  const at = (customers: number) => usd(run({ customers }), "whatsapp-templates") as number;
  approx(at(1000), 60 * 1000 * 0.0067, 1e-6);
  approx(at(100000), 100000 * 0.0067 + 900000 * 0.0064 + 3500000 * 0.006 + 1500000 * 0.0057, 1e-6);
  // 120 million messages reach every band.
  approx(at(2_000_000), 670 + 5760 + 21000 + 35500000 * 0.0057 + 40000000 * 0.0054 + 40000000 * 0.005, 1e-6);
});

test("reduction routes, fleet cases and sensitivities come from the data file", () => {
  const model = loadJourney();
  const report = journeyReport(model);
  for (const [index, route] of model.routes.entries()) {
    approx(report.routes[index].at40, calculateJourney(model, { overrides: route.overrides }).ngnPerCustomer!);
  }
  const [dedicated, noSpares, shared] = report.fleetCases.map((entry) => entry.at40!);
  assert.ok(dedicated > noSpares && dedicated > shared);
  assert.ok(report.sensitivities.every((entry) => entry.ngnDeltaAt40! > 0));
  const base = calculateJourney(model);
  assert.deepEqual(base.outsideMargin.unknownItems, ["maintenance-on-call"]);
  approx(base.outsideMargin.marginAfterRangedItems!.high, base.contributionMargin!, 1e-6);
  approx(base.outsideMargin.marginAfterRangedItems!.low, base.contributionMargin! - 0.119767, 1e-5);
  model.routes[0].overrides.not_an_input = 1;
  assert.throws(() => validateJourney(model), /existing input/);
});

test("a missing price is unknown, never zero", () => {
  const cases: Array<[string, string]> = [
    ["wa_utility_price", "whatsapp-templates"],
    ["economy_output_price", "ai-job-application"],
    ["paystack_percent", "payment-fee"],
    ["browser_peak_memory_bytes", "browser-servers"],
    ["resend_free_emails", "email"],
    // One unpriced candidate server could be the cheapest, so the fleet is unknown.
    ["do_4gb_price", "browser-servers"],
  ];
  for (const [input, line] of cases) {
    const model = loadJourney();
    model.inputs[input] = measured(null, "unit");
    validateJourney(model);
    const result = calculateJourney(model);
    assert.equal(usd(result, line), null, input);
    assert.ok(result.unknownLines.includes(line), input);
    assert.equal(result.ngnPerCustomer, null, input);
    assert.equal(result.contributionMargin, null, input);
    assert.ok(result.knownSubtotalNgnPerCustomer! > 0, input);
  }
});

test("traffic beyond an allowance is priced, or unknown without an overage rate", () => {
  const model = loadJourney();
  model.inputs.browser_bytes_per_attempt = measured(1e12, "byte");
  assert.ok((usd(calculateJourney(model), "browser-bandwidth") as number) > 0);
  model.servers = model.servers.filter((server: Server) => server.id.startsWith("do_"));
  assert.ok((usd(calculateJourney(model), "browser-bandwidth") as number) > 0);
  model.inputs.do_transfer_overage = measured(null, "USD per GiB");
  assert.equal(usd(calculateJourney(model), "browser-bandwidth"), null);
});

test("FX changes NGN for dollar costs only", () => {
  const low = run({ ngnRate: 1400 });
  const high = run({ ngnRate: 2000 });
  for (const category of ["browser", "ai", "whatsapp", "infrastructure"]) {
    approx(high.categories[category], (low.categories[category]! * 2000) / 1400);
  }
  approx(high.categories.support, low.categories.support!);
  approx(high.categories.payments, low.categories.payments!);
});

test("each server is billed once and the total is the sum of its lines", () => {
  const model = loadJourney();
  const roles = [["browser", "browser-servers"], ["app", "app-and-reader-servers"], ["db", "postgresql-servers"]] as const;
  for (const scenario of model.scenarioNames) {
    for (const strategy of ["A", "B", "C", "D"]) {
      for (const customers of model.scales) {
        const result = calculateJourney(model, { scenario, strategy, customers });
        const ids = result.lines.map((line) => line.id);
        assert.equal(new Set(ids).size, ids.length);
        const categories = Object.values(result.categories);
        if (result.ngnPerCustomer === null) assert.ok(categories.includes(null));
        else approx((categories as number[]).reduce((a, b) => a + b, 0), result.ngnPerCustomer, 0.05);
        assert.equal(ids.includes("browser-servers"), strategy === "C" || strategy === "D");
        for (const [role, line] of roles) {
          const fleet = result.fleet[role];
          if (!fleet) continue;
          const server = model.servers.find((entry: Server) => entry.id === fleet.server);
          const price = model.inputs[`${fleet.server}_price`].value * (server.currency === "EUR" ? model.inputs.usd_per_eur.value : 1);
          approx(usd(result, line), fleet.count * price, 0.001);
        }
      }
    }
  }
});

test("browser capacity follows measured drop-ins and sharing needs more than one customer", () => {
  const model = loadJourney();
  const before = calculateJourney(model, { customers: 1000 });
  model.inputs.browser_peak_memory_bytes = measured(1_400_000_000, "byte");
  validateJourney(model);
  const after = calculateJourney(model, { customers: 1000 });
  assert.ok(after.fleet.browser!.slotsPerServer! < before.fleet.browser!.slotsPerServer!);
  assert.ok((usd(after, "browser-servers") as number) > (usd(before, "browser-servers") as number));
  assert.equal(calculateJourney(model, { customers: 1 }).volume.sharedReadRatio, 0);
});

test("every journey input affects a calculation and the CLI prints the report", () => {
  const model = loadJourney();
  const used = new Set<string>();
  model.inputs = new Proxy(model.inputs, { get: (target, key: string) => (used.add(key), target[key]) });
  journeyReport(model);
  // Overage rates and the top two utility bands are only reached beyond these scales (covered above).
  const unused = Object.keys(model.inputs).filter((id) => !used.has(id) && !/_transfer_overage$|^wa_utility_tier[56]_/.test(id));
  assert.deepEqual(unused, []);
  const cli = spawnSync(process.execPath, [join(apiRoot, "scripts", "operating-cost-model.mjs"), "--journey"], { encoding: "utf8" });
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /bench-job-monthly-v1/);
});
