import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const apiRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const scriptPath = join(apiRoot, "scripts", "operating-cost-model.mjs");
const dataPath = join(apiRoot, "scripts", "operating-cost-model.data.json");

const EXPECTED_SCENARIOS = [100, 1000, 10000, 100000, 1000000];
const EXPECTED_CATEGORIES = [
  "compute",
  "postgresql",
  "storage",
  "network",
  "ai-inference",
  "browser",
  "web-retrieval",
  "documents-ocr",
  "voice",
  "messaging",
  "payments",
  "external-providers",
  "monitoring",
  "retries-failures",
  "peak-capacity",
];

type ModelInput = {
  label: string;
  value: number;
  unit: string;
  basis: string;
  note?: string;
  source?: { title?: string; url?: string; date?: string; path?: string };
};

type ModelData = {
  scenarios: number[];
  fx: { ngnPerUsd: ModelInput };
  inputs: Record<string, ModelInput>;
  categories: Array<{ id: string }>;
};

type ScenarioCategory = {
  id: string;
  fixedUsd: number;
  variableUsd: number;
  totalUsd: number;
  fixedNgn: number;
  variableNgn: number;
  totalNgn: number;
  lines: Array<{ feePerOrderNgN?: number }>;
};

type ScenarioResult = {
  activeCustomers: number;
  fixedUsd: number;
  variableUsd: number;
  totalUsd: number;
  fixedNgn: number;
  variableNgn: number;
  totalNgn: number;
  categories: ScenarioCategory[];
  planContext?: { costAsShareOfPlanInput: number };
};

type CliResult = {
  ngnPerUsd: { value: number; basis: string };
  scenarios: ScenarioResult[];
};

function runCli(args: string[]) {
  return spawnSync(process.execPath, [scriptPath, ...args], {
    cwd: apiRoot,
    encoding: "utf8",
  });
}

function runJson(args: string[] = []): CliResult {
  const result = runCli(["--json", ...args]);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout) as CliResult;
}

function readModel(): ModelData {
  return JSON.parse(readFileSync(dataPath, "utf8")) as ModelData;
}

function withTempModel(mutate: (model: ModelData) => void) {
  const directory = mkdtempSync(join(tmpdir(), "neo-cost-model-"));
  const filePath = join(directory, "model.json");
  try {
    const model = readModel();
    mutate(model);
    writeFileSync(filePath, JSON.stringify(model));
    return { directory, filePath };
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}

function paymentCategory(scenario: ScenarioResult) {
  const category = scenario.categories.find((entry) => entry.id === "payments");
  assert.ok(category, "payments category is required");
  return category;
}

test("model labels every input and documented inputs cite official dated URLs", () => {
  const model = readModel();
  assert.deepEqual(model.scenarios, EXPECTED_SCENARIOS);
  assert.deepEqual(
    model.categories.map((category) => category.id).sort(),
    [...EXPECTED_CATEGORIES].sort(),
  );
  assert.ok(Object.keys(model.inputs).length > 0);
  for (const [id, input] of Object.entries(model.inputs)) {
    assert.ok(["measured", "documented", "hypothetical"].includes(input.basis), `invalid basis for ${id}`);
    assert.equal(typeof input.value, "number", `numeric value required for ${id}`);
    assert.ok(Number.isFinite(input.value) && input.value >= 0, `non-negative finite value required for ${id}`);
    if (input.basis === "documented") {
      assert.ok(input.source?.title, `documented input ${id} needs source.title`);
      assert.match(input.source?.url ?? "", /^https:\/\//, `documented input ${id} needs official URL`);
      assert.match(input.source?.date ?? "", /^\d{4}-\d{2}-\d{2}$/, `documented input ${id} needs date`);
    } else if (input.basis === "hypothetical") {
      assert.ok(input.note && input.note.trim().length > 0, `hypothetical input ${id} needs a note`);
    } else {
      assert.ok(input.source?.date, `measured input ${id} needs source.date`);
    }
  }
  assert.equal(model.fx.ngnPerUsd.basis, "hypothetical");
  assert.ok(model.fx.ngnPerUsd.note);
});

test("calculator produces all scenarios and internally consistent category totals", () => {
  const result = runJson();
  assert.deepEqual(
    result.scenarios.map((scenario) => scenario.activeCustomers),
    EXPECTED_SCENARIOS,
  );
  for (const scenario of result.scenarios) {
    assert.deepEqual(
      scenario.categories.map((category) => category.id).sort(),
      [...EXPECTED_CATEGORIES].sort(),
    );
    assert.ok(Math.abs(scenario.fixedUsd + scenario.variableUsd - scenario.totalUsd) < 1e-4);
    const categoryUsd = scenario.categories.reduce((sum, category) => sum + category.totalUsd, 0);
    assert.ok(Math.abs(categoryUsd - scenario.totalUsd) < 1e-3);
    for (const category of scenario.categories) {
      assert.ok(category.totalUsd >= 0, `${category.id} must not be negative`);
      assert.ok(Math.abs(category.fixedUsd + category.variableUsd - category.totalUsd) < 1e-4);
      assert.ok(Math.abs(category.fixedNgn + category.variableNgn - category.totalNgn) < 0.05);
    }
    assert.ok(Math.abs(scenario.fixedNgn + scenario.variableNgn - scenario.totalNgn) < 0.05);
    assert.ok(scenario.totalNgn > scenario.totalUsd, "NGN total should exceed USD total at 1600 NGN/USD");
  }
});

test("NGN rate override and optional plan price input are configurable", () => {
  const baseline = runJson();
  const overridden = runJson(["--ngn-rate", "2000", "--plan-price-ngn", "1000"]);
  assert.equal(overridden.ngnPerUsd.value, 2000);
  assert.equal(overridden.ngnPerUsd.basis, "override");
  assert.ok(overridden.scenarios[0].totalNgn > baseline.scenarios[0].totalNgn);
  for (const scenario of overridden.scenarios) {
    const roundedNgn = scenario.totalUsd * 2000;
    assert.ok(Math.abs(scenario.totalNgn - roundedNgn) < 0.05);
  }
  const baselinePayments = paymentCategory(baseline.scenarios[0]).totalNgn;
  const overriddenPayments = paymentCategory(overridden.scenarios[0]).totalNgn;
  assert.ok(Math.abs(overriddenPayments - baselinePayments) < 0.02, "NGN transaction fees stay NGN-denominated");
  const scenario = overridden.scenarios[0];
  assert.ok(scenario.planContext);
  assert.ok(
    Math.abs(scenario.planContext.costAsShareOfPlanInput - scenario.totalNgn / (1000 * scenario.activeCustomers)) < 1e-5,
  );
  assert.equal(baseline.scenarios[0].planContext, undefined);
});

test("Paystack local fee formula handles waiver boundary, normal fee and cap", () => {
  const cases: Array<{ amount: number; expected: number }> = [
    { amount: 2000, expected: 30 },
    { amount: 2500, expected: 137.5 },
    { amount: 3000, expected: 145 },
    { amount: 1000000, expected: 2000 },
  ];
  const temp = withTempModel((model) => {
    model.inputs.average_order_value_ngn.value = cases[0].amount;
  });
  try {
    for (const entry of cases) {
      const model = readModel();
      model.inputs.average_order_value_ngn.value = entry.amount;
      writeFileSync(temp.filePath, JSON.stringify(model));
      const result = runJson(["--data", temp.filePath]);
      const line = paymentCategory(result.scenarios[0]).lines[0];
      assert.equal(line.feePerOrderNgN, entry.expected, `fee for NGN ${entry.amount}`);
    }
  } finally {
    rmSync(temp.directory, { recursive: true, force: true });
  }
});

test("invalid documented provenance fails validation", () => {
  const temp = withTempModel((model) => {
    delete model.inputs.cf_workers_paid_plan_monthly_usd.source?.url;
  });
  try {
    const result = runCli(["--data", temp.filePath]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /source\.url/);
  } finally {
    rmSync(temp.directory, { recursive: true, force: true });
  }
});
