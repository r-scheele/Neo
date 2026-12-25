#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { formatJourney, journeyDataPath, journeyReport, loadJourney } from "./operating-cost-journey.mjs";

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const defaultDataPath = join(scriptDirectory, "operating-cost-model.data.json");

export const REQUIRED_SCENARIOS = [100, 1000, 10000, 100000, 1000000];

export const REQUIRED_CATEGORIES = [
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

const BASIS_VALUES = new Set(["measured", "documented", "hypothetical"]);

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireString(value, label) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value;
}

function requireFiniteNumber(value, label, { positive = false, allowZero = true } = {}) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${label} must be a finite number`);
  }
  if (positive && value <= 0) throw new Error(`${label} must be positive`);
  if (!allowZero && value === 0) throw new Error(`${label} must be non-zero`);
  if (value < 0) throw new Error(`${label} must not be negative`);
  return value;
}

function requireDateString(value, label) {
  requireString(value, label);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error(`${label} must use YYYY-MM-DD`);
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
    throw new Error(`${label} must be a valid calendar date`);
  }
  return value;
}

export function validateProvenance(entry, label) {
  if (!BASIS_VALUES.has(entry.basis)) {
    throw new Error(`${label} basis must be measured, documented or hypothetical`);
  }
  if (entry.basis === "documented") {
    const source = entry.source;
    if (!isRecord(source)) throw new Error(`${label} documented input requires source`);
    requireString(source.title, `${label} source.title`);
    requireString(source.url, `${label} source.url`);
    if (!source.url.startsWith("https://")) {
      throw new Error(`${label} documented source.url must be an official https URL`);
    }
    requireDateString(source.date, `${label} source.date`);
  } else if (entry.basis === "measured") {
    const source = entry.source;
    if (!isRecord(source)) throw new Error(`${label} measured input requires source`);
    requireString(source.title, `${label} source.title`);
    requireDateString(source.date, `${label} source.date`);
    const hasUrl = typeof source.url === "string" && source.url.startsWith("https://");
    const hasPath = typeof source.path === "string" && source.path.trim() !== "";
    if (!hasUrl && !hasPath) {
      throw new Error(`${label} measured source requires an https url or a repository path`);
    }
  } else {
    requireString(entry.note, `${label} hypothetical input requires a note`);
  }
}

function validateInputs(inputs) {
  if (!isRecord(inputs)) throw new Error("inputs must be an object");
  const ids = Object.keys(inputs);
  if (ids.length === 0) throw new Error("inputs must not be empty");
  for (const id of ids) {
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(id)) throw new Error(`invalid input id: ${id}`);
    const input = inputs[id];
    if (!isRecord(input)) throw new Error(`input ${id} must be an object`);
    requireString(input.label, `input ${id} label`);
    requireString(input.unit, `input ${id} unit`);
    requireFiniteNumber(input.value, `input ${id} value`);
    validateProvenance(input, `input ${id}`);
  }
  return new Set(ids);
}

function validateLine(line, categoryIndex, categories, inputIds, usedInputs, lineIds) {
  if (!isRecord(line)) throw new Error(`category ${categoryIndex} line must be an object`);
  const lineId = requireString(line.id, `category ${categoryIndex} line id`);
  if (lineIds.has(lineId)) throw new Error(`duplicate line id: ${lineId}`);
  lineIds.add(lineId);
  requireString(line.label, `line ${lineId} label`);
  const useInput = (name, field = name) => {
    requireString(line[field], `line ${lineId} ${field}`);
    if (!inputIds.has(line[field])) {
      throw new Error(`line ${lineId} references unknown input ${line[field]} in ${field}`);
    }
    usedInputs.add(line[field]);
    return line[field];
  };
  const checkDivisor = () => {
    if (line.divisor !== undefined) requireFiniteNumber(line.divisor, `line ${lineId} divisor`, { positive: true });
  };

  if (line.kind === "fixed") {
    useInput("rateInput");
    useInput("input");
  } else if (line.kind === "perCustomer") {
    useInput("rateInput");
    useInput("input");
    checkDivisor();
  } else if (line.kind === "overage") {
    useInput("rateInput");
    useInput("input");
    useInput("includedInput");
    checkDivisor();
  } else if (line.kind === "paymentFee") {
    for (const field of [
      "percentInput",
      "fixedInput",
      "capInput",
      "waiverThresholdInput",
      "averageOrderValueInput",
      "ordersPerCustomerInput",
    ]) {
      useInput(field);
    }
  } else if (line.kind === "categoryShare") {
    if (!Array.isArray(line.categories) || line.categories.length === 0) {
      throw new Error(`line ${lineId} categoryShare requires non-empty categories`);
    }
    const refs = new Set();
    for (const ref of line.categories) {
      requireString(ref, `line ${lineId} category reference`);
      if (refs.has(ref)) throw new Error(`line ${lineId} repeats category ${ref}`);
      refs.add(ref);
      const refIndex = categories.findIndex((category) => category.id === ref);
      if (refIndex < 0) throw new Error(`line ${lineId} references unknown category ${ref}`);
      if (refIndex >= categoryIndex) {
        throw new Error(`line ${lineId} categoryShare must reference an earlier category (${ref})`);
      }
    }
    useInput("shareInput");
    if (line.costPart !== "total" && line.costPart !== "variable") {
      throw new Error(`line ${lineId} categoryShare costPart must be total or variable`);
    }
  } else {
    throw new Error(`line ${lineId} has unknown kind ${JSON.stringify(line.kind)}`);
  }
}

export function validateModel(model) {
  if (!isRecord(model)) throw new Error("model must be a JSON object");
  if (model.schemaVersion !== 1) throw new Error("model schemaVersion must be 1");
  requireString(model.model, "model");
  requireDateString(model.asOf, "model asOf");
  if (!Array.isArray(model.notes) || model.notes.length === 0 || model.notes.some((note) => typeof note !== "string" || note.trim() === "")) {
    throw new Error("model notes must be non-empty strings");
  }
  if (!Array.isArray(model.scenarios) || model.scenarios.length === 0) {
    throw new Error("model scenarios must be a non-empty list");
  }
  const scenarioSet = new Set();
  for (const scenario of model.scenarios) {
    if (!Number.isSafeInteger(scenario) || scenario <= 0) throw new Error("scenario counts must be positive integers");
    if (scenarioSet.has(scenario)) throw new Error(`duplicate scenario ${scenario}`);
    scenarioSet.add(scenario);
  }
  for (const required of REQUIRED_SCENARIOS) {
    if (!scenarioSet.has(required)) throw new Error(`missing required scenario ${required}`);
  }

  if (!isRecord(model.fx) || !isRecord(model.fx.ngnPerUsd)) throw new Error("model fx.ngnPerUsd is required");
  requireString(model.fx.ngnPerUsd.label, "fx.ngnPerUsd label");
  requireString(model.fx.ngnPerUsd.unit, "fx.ngnPerUsd unit");
  requireFiniteNumber(model.fx.ngnPerUsd.value, "fx.ngnPerUsd value", { positive: true });
  validateProvenance(model.fx.ngnPerUsd, "fx.ngnPerUsd");

  const inputIds = validateInputs(model.inputs);
  if (!Array.isArray(model.categories) || model.categories.length === 0) {
    throw new Error("model categories must be a non-empty list");
  }
  const categoryIds = new Set();
  const normalizedCategories = [];
  for (const category of model.categories) {
    if (!isRecord(category)) throw new Error("category must be an object");
    const id = requireString(category.id, "category id");
    if (categoryIds.has(id)) throw new Error(`duplicate category id ${id}`);
    categoryIds.add(id);
    requireString(category.label, `category ${id} label`);
    if (!Array.isArray(category.lines) || category.lines.length === 0) {
      throw new Error(`category ${id} requires at least one line`);
    }
    normalizedCategories.push({ id, label: category.label, lines: category.lines });
  }
  for (const required of REQUIRED_CATEGORIES) {
    if (!categoryIds.has(required)) throw new Error(`missing required category ${required}`);
  }

  const usedInputs = new Set();
  const lineIds = new Set();
  model.categories.forEach((category, index) => {
    for (const line of category.lines) {
      validateLine(line, index, normalizedCategories, inputIds, usedInputs, lineIds);
    }
  });
  for (const id of inputIds) {
    if (!usedInputs.has(id)) throw new Error(`input ${id} is not referenced by any category line`);
  }
  return model;
}

export function loadModel(filePath = defaultDataPath) {
  const absolutePath = resolve(filePath);
  const model = JSON.parse(readFileSync(absolutePath, "utf8"));
  validateModel(model);
  return model;
}

export function calculatePaymentFeeNgN({ amountNgN, percent, fixedNgN, capNgN, waiverThresholdNgN }) {
  for (const [label, value] of [
    ["amountNgN", amountNgN],
    ["percent", percent],
    ["fixedNgN", fixedNgN],
    ["capNgN", capNgN],
    ["waiverThresholdNgN", waiverThresholdNgN],
  ]) {
    requireFiniteNumber(value, label);
  }
  const fixed = amountNgN < waiverThresholdNgN ? 0 : fixedNgN;
  return Math.min(capNgN, amountNgN * percent + fixed);
}

function round(value, digits) {
  const factor = 10 ** digits;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

function uniqueSorted(values) {
  return [...new Set(values)].sort();
}

function lineInputReferences(line) {
  if (line.kind === "paymentFee") {
    return [
      line.percentInput,
      line.fixedInput,
      line.capInput,
      line.waiverThresholdInput,
      line.averageOrderValueInput,
      line.ordersPerCustomerInput,
    ];
  }
  if (line.kind === "categoryShare") return [line.shareInput];
  return line.kind === "overage"
    ? [line.rateInput, line.input, line.includedInput]
    : [line.rateInput, line.input];
}

function evaluateLine(line, model, customers, ngnPerUsd, resultsByCategory) {
  const input = (id) => model.inputs[id];
  const qty = (value) => round(value, 6);
  if (line.kind === "fixed") {
    const rate = input(line.rateInput).value;
    const quantity = input(line.input).value;
    const totalUsd = rate * quantity;
    return { fixedUsd: totalUsd, variableUsd: 0, quantity: qty(quantity) };
  }
  if (line.kind === "perCustomer" || line.kind === "overage") {
    const rate = input(line.rateInput).value;
    const divisor = line.divisor ?? 1;
    const rawPerCustomer = input(line.input).value;
    let quantity;
    if (line.kind === "overage") {
      const included = input(line.includedInput).value;
      quantity = Math.max(0, rawPerCustomer * customers - included) / divisor;
    } else {
      quantity = (rawPerCustomer * customers) / divisor;
    }
    const totalUsd = rate * quantity;
    return { fixedUsd: 0, variableUsd: totalUsd, quantity: qty(quantity) };
  }
  if (line.kind === "paymentFee") {
    const feePerOrderNgN = calculatePaymentFeeNgN({
      amountNgN: input(line.averageOrderValueInput).value,
      percent: input(line.percentInput).value,
      fixedNgN: input(line.fixedInput).value,
      capNgN: input(line.capInput).value,
      waiverThresholdNgN: input(line.waiverThresholdInput).value,
    });
    const orders = input(line.ordersPerCustomerInput).value * customers;
    const monthlyNgN = feePerOrderNgN * orders;
    return {
      fixedUsd: 0,
      variableUsd: monthlyNgN / ngnPerUsd,
      quantity: qty(orders),
      feePerOrderNgN: round(feePerOrderNgN, 6),
    };
  }
  if (line.kind === "categoryShare") {
    const share = input(line.shareInput).value;
    let referencedFixedUsd = 0;
    let referencedVariableUsd = 0;
    for (const categoryId of line.categories) {
      const category = resultsByCategory.get(categoryId);
      referencedFixedUsd += category.fixedUsdRaw;
      referencedVariableUsd += category.variableUsdRaw;
    }
    if (line.costPart === "variable") {
      const variableUsd = share * referencedVariableUsd;
      return { fixedUsd: 0, variableUsd, quantity: qty(share) };
    }
    const fixedUsd = share * referencedFixedUsd;
    const variableUsd = share * referencedVariableUsd;
    return { fixedUsd, variableUsd, quantity: qty(share) };
  }
  throw new Error(`unsupported line kind: ${line.kind}`);
}

export function calculateScenario(model, customers, options = {}) {
  validateModel(model);
  if (!Number.isSafeInteger(customers) || customers <= 0) throw new Error("customers must be a positive integer");
  const ngnPerUsd = options.ngnRate ?? model.fx.ngnPerUsd.value;
  requireFiniteNumber(ngnPerUsd, "ngnRate", { positive: true });
  if (options.planPriceNgn !== undefined && options.planPriceNgn !== null) {
    requireFiniteNumber(options.planPriceNgn, "planPriceNgn", { positive: true });
  }

  const resultsByCategory = new Map();
  const categories = model.categories.map((category) => {
    let fixedUsdRaw = 0;
    let variableUsdRaw = 0;
    const lines = [];
    for (const line of category.lines) {
      const evaluated = evaluateLine(line, model, customers, ngnPerUsd, resultsByCategory);
      fixedUsdRaw += evaluated.fixedUsd;
      variableUsdRaw += evaluated.variableUsd;
      const totalUsdRaw = evaluated.fixedUsd + evaluated.variableUsd;
      const inputReferences = lineInputReferences(line);
      const basis = uniqueSorted(inputReferences.map((id) => model.inputs[id].basis));
      lines.push({
        id: line.id,
        label: line.label,
        kind: line.kind,
        fixedUsd: round(evaluated.fixedUsd, 6),
        variableUsd: round(evaluated.variableUsd, 6),
        totalUsd: round(totalUsdRaw, 6),
        totalNgn: round(totalUsdRaw * ngnPerUsd, 2),
        basis,
        inputs: inputReferences,
        ...(evaluated.quantity !== undefined ? { quantity: evaluated.quantity } : {}),
        ...(evaluated.feePerOrderNgN !== undefined ? { feePerOrderNgN: evaluated.feePerOrderNgN } : {}),
      });
    }
    const totalUsdRaw = fixedUsdRaw + variableUsdRaw;
    const result = {
      id: category.id,
      label: category.label,
      fixedUsdRaw,
      variableUsdRaw,
      totalUsdRaw,
      basis: uniqueSorted(lines.flatMap((line) => line.basis)),
      fixedUsd: round(fixedUsdRaw, 6),
      variableUsd: round(variableUsdRaw, 6),
      totalUsd: round(totalUsdRaw, 6),
      fixedNgn: round(fixedUsdRaw * ngnPerUsd, 2),
      variableNgn: round(variableUsdRaw * ngnPerUsd, 2),
      totalNgn: round(totalUsdRaw * ngnPerUsd, 2),
      lines,
    };
    resultsByCategory.set(category.id, result);
    return result;
  });

  const fixedUsdRaw = categories.reduce((sum, category) => sum + category.fixedUsdRaw, 0);
  const variableUsdRaw = categories.reduce((sum, category) => sum + category.variableUsdRaw, 0);
  const totalUsdRaw = fixedUsdRaw + variableUsdRaw;
  const result = {
    activeCustomers: customers,
    fixedUsd: round(fixedUsdRaw, 6),
    variableUsd: round(variableUsdRaw, 6),
    totalUsd: round(totalUsdRaw, 6),
    fixedNgn: round(fixedUsdRaw * ngnPerUsd, 2),
    variableNgn: round(variableUsdRaw * ngnPerUsd, 2),
    totalNgn: round(totalUsdRaw * ngnPerUsd, 2),
    usdPerCustomer: round(totalUsdRaw / customers, 6),
    ngnPerCustomer: round((totalUsdRaw * ngnPerUsd) / customers, 2),
    categories: categories.map(({ fixedUsdRaw, variableUsdRaw, totalUsdRaw, ...category }) => category),
  };
  if (options.planPriceNgn !== undefined && options.planPriceNgn !== null) {
    const monthlyPlanRevenueNgn = options.planPriceNgn * customers;
    result.planContext = {
      planPriceNgn: options.planPriceNgn,
      monthlyPlanRevenueNgn: round(monthlyPlanRevenueNgn, 2),
      costAsShareOfPlanInput: round((totalUsdRaw * ngnPerUsd) / monthlyPlanRevenueNgn, 6),
      note: "Operator-supplied plan price input only; not a launch recommendation or margin forecast. #713 owns approved margin forecasting.",
    };
  }
  return result;
}

function provenanceCounts(model) {
  const counts = { measured: 0, documented: 0, hypothetical: 0 };
  for (const entry of Object.values(model.inputs)) counts[entry.basis] += 1;
  counts[model.fx.ngnPerUsd.basis] += 1;
  return counts;
}

export function calculateModel(model, options = {}) {
  const scenarios = [...model.scenarios].sort((a, b) => a - b).map((customers) => calculateScenario(model, customers, options));
  const ngnPerUsd = options.ngnRate ?? model.fx.ngnPerUsd.value;
  return {
    model: model.model,
    asOf: model.asOf,
    ngnPerUsd: { value: ngnPerUsd, basis: options.ngnRate !== undefined ? "override" : model.fx.ngnPerUsd.basis },
    provenance: provenanceCounts(model),
    notes: model.notes,
    scenarios,
  };
}

function formatUsd(value) {
  return value.toFixed(2);
}

function formatNgn(value) {
  return value.toFixed(2);
}

export function formatMarkdown(result, model, options = {}) {
  const lines = [];
  lines.push(`# ${result.model}`);
  lines.push("");
  lines.push(`As of: ${result.asOf}`);
  lines.push(`NGN rate: ${result.ngnPerUsd.value} NGN per USD (${result.ngnPerUsd.basis})`);
  lines.push("");
  lines.push("These are reproducible scenario estimates from labelled inputs, not production cost claims or claimed savings.");
  lines.push("");
  const scenarioHeaders = result.scenarios.map((scenario) => scenario.activeCustomers.toLocaleString("en-US"));
  lines.push(`| Active customers | Fixed USD/month | Variable USD/month | Total USD/month | Total NGN/month | USD/customer/month | NGN/customer/month |`);
  lines.push(`| ---: | ---: | ---: | ---: | ---: | ---: | ---: |`);
  for (const scenario of result.scenarios) {
    lines.push(
      `| ${scenario.activeCustomers.toLocaleString("en-US")} | ${formatUsd(scenario.fixedUsd)} | ${formatUsd(scenario.variableUsd)} | ${formatUsd(scenario.totalUsd)} | ${formatNgn(scenario.totalNgn)} | ${scenario.usdPerCustomer.toFixed(4)} | ${formatNgn(scenario.ngnPerCustomer)} |`,
    );
  }
  lines.push("");
  lines.push("## Category breakdown (USD/month)");
  lines.push("");
  lines.push(`| Category | ${scenarioHeaders.join(" | ")} |`);
  lines.push(`| --- | ${scenarioHeaders.map(() => "---:").join(" | ")} |`);
  for (const category of result.scenarios[0].categories) {
    const cells = result.scenarios.map((scenario) => {
      const row = scenario.categories.find((entry) => entry.id === category.id);
      return formatUsd(row.totalUsd);
    });
    lines.push(`| ${category.label} | ${cells.join(" | ")} |`);
  }
  lines.push("");
  lines.push(
    `Input provenance: ${result.provenance.documented} documented, ${result.provenance.hypothetical} hypothetical, ${result.provenance.measured} measured (NGN rate included).`,
  );
  if (options.planPriceNgn !== undefined && options.planPriceNgn !== null) {
    lines.push("");
    lines.push(`Plan price input: NGN ${options.planPriceNgn.toLocaleString("en-US")} per customer-month (operator-supplied; not a launch recommendation or margin forecast).`);
  }
  const sources = new Map();
  for (const entry of Object.values(model.inputs)) {
    if (entry.basis === "documented") {
      sources.set(`${entry.source.title} (${entry.source.date}) ${entry.source.url}`, entry.source);
    }
  }
  if (sources.size > 0) {
    lines.push("");
    lines.push("## Documented sources");
    lines.push("");
    for (const [key] of sources) lines.push(`- ${key}`);
  }
  lines.push("");
  lines.push(model.notes.map((note) => `- ${note}`).join("\n"));
  return `${lines.join("\n")}\n`;
}

export function parseArgs(argv) {
  const options = { dataPath: defaultDataPath, json: false, help: false, journey: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => {
      index += 1;
      if (index >= argv.length) throw new Error(`missing value for ${arg}`);
      return argv[index];
    };
    if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg === "--journey") {
      options.journey = true;
    } else if (arg === "--json") {
      options.json = true;
    } else if (arg === "--data" || arg.startsWith("--data=")) {
      options.dataPath = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : next();
    } else if (arg === "--ngn-rate" || arg.startsWith("--ngn-rate=")) {
      const raw = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : next();
      const value = Number(raw);
      if (!Number.isFinite(value) || value <= 0) throw new Error("--ngn-rate must be a positive number");
      options.ngnRate = value;
    } else if (arg === "--plan-price-ngn" || arg.startsWith("--plan-price-ngn=")) {
      const raw = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : next();
      const value = Number(raw);
      if (!Number.isFinite(value) || value <= 0) throw new Error("--plan-price-ngn must be a positive number");
      options.planPriceNgn = value;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

function usage() {
  return [
    "Usage: node scripts/operating-cost-model.mjs [--journey] [--json] [--ngn-rate <ngn-per-usd>] [--plan-price-ngn <ngn>] [--data <path>]",
    "",
    "--journey reports the job-application journey (operating-cost-model.journey.json); --plan-price-ngn does not apply to it.",
    "",
    "Reads the labelled cost model data file and prints scenario totals for 100, 1,000, 10,000, 100,000 and 1,000,000 active customers.",
    "Hypothetical inputs are assumptions, not measured production costs; documented inputs cite official source URLs and dates.",
  ].join("\n");
}

export function run(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (options.help) return usage() + "\n";
  if (options.journey) {
    if (options.planPriceNgn !== undefined) throw new Error("--plan-price-ngn does not apply to --journey (plans come from its data file)");
    const journey = loadJourney(options.dataPath === defaultDataPath ? journeyDataPath() : options.dataPath);
    const journeyOptions = { ngnRate: options.ngnRate };
    return options.json ? `${JSON.stringify(journeyReport(journey, journeyOptions), null, 2)}\n` : formatJourney(journey, journeyOptions);
  }
  const model = loadModel(options.dataPath);
  const result = calculateModel(model, {
    ngnRate: options.ngnRate,
    planPriceNgn: options.planPriceNgn,
  });
  if (options.json) return `${JSON.stringify(result, null, 2)}\n`;
  return formatMarkdown(result, model, { planPriceNgn: options.planPriceNgn });
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : "";
if (import.meta.url === invokedPath) {
  try {
    process.stdout.write(run());
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
