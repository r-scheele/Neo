// Job-application journey layer of operating-cost-model.mjs. Run it with `operating-cost-model.mjs --journey`.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { calculatePaymentFeeNgN, validateProvenance } from "./operating-cost-model.mjs";

export const journeyDataPath = () => join(dirname(fileURLToPath(import.meta.url)), "operating-cost-model.journey.json");

export const STRATEGIES = {
  A: "Hosted Firecrawl for search, reads and browser",
  B: "Local reader and feeds, paid browser comparator",
  C: "Local reader, shared discovery, own Playwright",
  D: "C plus a bounded paid fallback",
};
const FIRECRAWL_PLANS = ["free", "hobby", "standard", "growth", "scale"];
export const FLEET_CASES = ["dedicated", "no-spares", "shared"];
const MONTH_DAYS = 30;

const isAmount = (value) => value === null || (typeof value === "number" && Number.isFinite(value) && value >= 0);
const sum = (values) => values.reduce((total, value) => total + value, 0);
// NaN carries "unknown" through the arithmetic; it leaves the model as null, never as zero.
const whole = (value) => Math.ceil(Math.round(value * 1e6) / 1e6);
const known = (value) => (Number.isFinite(value) ? Math.round(value * 1e6) / 1e6 : null);

export function validateJourney(model) {
  if (model?.schemaVersion !== 1) throw new Error("journey schemaVersion must be 1");
  for (const [id, input] of [...Object.entries(model.inputs), ["fx.ngnPerUsd", model.fx.ngnPerUsd]]) {
    const hasValue = "value" in input;
    if (hasValue === "scenarios" in input) throw new Error(`input ${id} needs exactly one of value or scenarios`);
    const values = hasValue ? [input.value] : model.scenarioNames.map((name) => input.scenarios[name]);
    if (!values.every(isAmount)) throw new Error(`input ${id} values must be non-negative numbers or null`);
    validateProvenance(input, `input ${id}`);
  }
  for (const { id, overrides } of [...model.routes, ...model.sensitivities]) {
    for (const [key, value] of Object.entries(overrides)) {
      if (!model.inputs[key] || !isAmount(value)) throw new Error(`override ${id}.${key} must set an existing input`);
    }
  }
  return model;
}

export function loadJourney(filePath = journeyDataPath()) {
  return validateJourney(JSON.parse(readFileSync(filePath, "utf8")));
}

function reader(model, scenario, overrides) {
  return (id) => {
    const input = model.inputs[id];
    if (!input) throw new Error(`unknown journey input ${id}`);
    const value = id in overrides ? overrides[id] : input.scenarios ? input.scenarios[scenario] : input.value;
    return value === null ? NaN : value;
  };
}

// Cheapest published plan, plus top-ups, whose concurrency covers the peak. Beyond the established
// browser session cap, or the largest plan, the route is unknown. Top-ups past Scale are extrapolation.
function firecrawlUsd(v, credits, sessions) {
  if (credits === 0) return 0;
  if (!Number.isFinite(credits) || !Number.isFinite(sessions) || !(sessions <= v("fc_interact_session_cap"))) return NaN;
  const prices = [];
  for (const plan of FIRECRAWL_PLANS) {
    const concurrency = v(`fc_${plan}_concurrency`);
    if (!Number.isFinite(concurrency)) return NaN;
    if (concurrency < sessions) continue;
    prices.push(v(`fc_${plan}_price`) + Math.ceil(Math.max(0, credits - v(`fc_${plan}_credits`)) / v(`fc_${plan}_block`)) * 5);
  }
  return prices.length ? Math.min(...prices) : NaN;
}

// Meta discounts each volume band separately. Only this journey's messages are counted toward the bands.
function utilityUsd(model, v, messages) {
  let usd = 0;
  let from = 0;
  for (const { upToMessages, priceInput } of model.utilityTiers) {
    const inBand = Math.min(messages, upToMessages ?? Infinity) - from;
    if (inBand > 0 || !Number.isFinite(messages)) usd += inBand * v(priceInput);
    from = upToMessages ?? Infinity;
  }
  return usd;
}

const toUsd = (v, server, amount) => amount * (server.currency === "EUR" ? v("usd_per_eur") : 1);
const serverUsd = (v, server) => toUsd(v, server, v(`${server.id}_price`));

// One fleet per role: idle time is paid for, spares are explicit, and no server is billed to two roles.
// `minShare` charges a fraction of shared servers (and of their spares) instead of whole machines.
function cheapestFleet(model, v, slotsPerServer, demand, spares, minShare) {
  if (!Number.isFinite(demand)) return { usd: NaN };
  let best;
  for (const server of model.servers) {
    const slots = slotsPerServer(server);
    if (slots === 0) continue;
    const units = minShare === undefined ? Math.max(1, Math.ceil(demand / slots)) + spares
      : Math.max(minShare, demand / slots) * (1 + spares);
    const count = Number.isFinite(slots) ? units : NaN;
    const usd = count * serverUsd(v, server);
    // An unpriced or unmeasured candidate cannot be ruled out as cheapest.
    if (!Number.isFinite(usd)) return { usd: NaN };
    if (!best || usd < best.usd) best = { server: server.id, candidate: server, count, slotsPerServer: slots, usd };
  }
  return best ?? { usd: NaN };
}

export function browserSlots(v, server) {
  const memory = (server.memoryBytes * v("utilisation_target") - v("os_reserve_bytes")) / v("browser_peak_memory_bytes");
  const cpu = (server.vcpu * v("utilisation_target")) / (v("browser_cpu_seconds_per_attempt") / v("browser_seconds_per_attempt"));
  return Math.max(0, Math.floor(Math.min(memory, cpu)));
}

export function calculateJourney(model, { scenario = "expected", strategy = "C", customers = 40, ngnRate, planPriceNgn = 25000, economyModel = "economy", fleetCase = "dedicated", overrides = {} } = {}) {
  if (!STRATEGIES[strategy]) throw new Error(`unknown strategy ${strategy}`);
  if (!model.scenarioNames.includes(scenario)) throw new Error(`unknown scenario ${scenario}`);
  if (!Number.isSafeInteger(customers) || customers <= 0) throw new Error("customers must be a positive integer");
  const fx = ngnRate ?? model.fx.ngnPerUsd.value ?? model.fx.ngnPerUsd.scenarios[scenario];
  if (!(fx > 0)) throw new Error("ngnRate must be positive");
  if (!FLEET_CASES.includes(fleetCase)) throw new Error(`unknown fleet case ${fleetCase}`);
  const spareInputs = ["browser_spare_servers", "app_spare_servers", "db_spare_servers"];
  const v = reader(model, scenario, fleetCase === "no-spares" ? { ...overrides, ...Object.fromEntries(spareInputs.map((id) => [id, 0])) } : overrides);

  const ownReader = strategy !== "A";
  const ownBrowser = strategy === "C" || strategy === "D";
  const sharing = strategy === "C" || strategy === "D" ? v("shared_discovery_ratio") * (1 - 1 / customers) : 0;
  const confirmed = v("confirmed_applications");
  const attempts = confirmed + v("failed_attempts");
  const totalAttempts = attempts * customers;
  const totalReads = v("detail_reads") * customers * (1 - sharing);
  const retry = 1 + v("retry_share");
  const lines = [];
  const add = (category, capability, id, usd) => lines.push({ category, capability, id, usd });
  const addNgn = (category, capability, id, ngn) => add(category, capability, id, ngn / fx);

  // Discovery and browser work.
  const browserMinutes = (totalAttempts * retry * Math.max(60, v("browser_seconds_per_attempt"))) / 60;
  // Scrape-bound Interact: every session is opened by a billed scrape, then charged per browser minute.
  const interactCredits = totalAttempts * retry * v("fc_credits_per_page")
    + browserMinutes * ((1 - v("fc_prompt_share")) * v("fc_interact_code_credits") + v("fc_prompt_share") * v("fc_interact_prompt_credits"));
  const searchCredits = ((v("search_results") * customers) / 10) * v("fc_credits_per_10_results");
  const readCredits = v("detail_reads") * customers * (v("fc_credits_per_page") + v("fc_json_share") * v("fc_json_extra_credits"));
  let credits = 0;
  if (strategy === "A") credits = searchCredits + readCredits + interactCredits;
  if (strategy === "B") credits = interactCredits;
  if (strategy === "D") credits = (searchCredits + readCredits + interactCredits) * v("paid_fallback_share");
  let browser;
  const requiredSessions = whole((totalAttempts * retry * v("browser_seconds_per_attempt") * v("peak_factor"))
    / (MONTH_DAYS * v("schedule_window_hours") * 3600));
  if (strategy !== "C") {
    add(strategy === "B" ? "browser" : "discovery", strategy === "B" ? "job_application" : "job_discovery",
      strategy === "D" ? "paid-fallback" : "firecrawl", firecrawlUsd(v, whole(credits), strategy === "D" ? whole(requiredSessions * v("paid_fallback_share")) : requiredSessions));
  }

  if (ownBrowser) {
    browser = cheapestFleet(model, v, (server) => browserSlots(v, server), requiredSessions, v("browser_spare_servers"));
    add("browser", "job_application", "browser-servers", browser.usd);
  }

  // Application/worker servers also carry the local reader's CPU, so it is not billed separately.
  const readerCpuSeconds = ownReader ? totalReads * retry * v("reader_cpu_seconds_per_page") : 0;
  const app = cheapestFleet(model, v, (server) => {
    const readerShare = (readerCpuSeconds * v("peak_factor")) / (MONTH_DAYS * 86400 * server.vcpu * v("utilisation_target"));
    const needed = customers / v("customers_per_app_server") + readerShare;
    return customers / needed;
  }, customers, v("app_spare_servers"), fleetCase === "shared" ? v("shared_host_min_share") : undefined);
  const db = cheapestFleet(model, v, () => v("customers_per_db_server"), customers, v("db_spare_servers"),
    fleetCase === "shared" ? v("shared_host_min_share") : undefined);
  add("infrastructure", "job_discovery", "app-and-reader-servers", app.usd);
  add("infrastructure", "job_application", "postgresql-servers", db.usd);
  add("infrastructure", "job_application", "database-backups", db.usd * v("backup_price_share"));
  const serverSpend = app.usd + db.usd + (ownBrowser ? browser.usd : 0);
  add("infrastructure", "job_application", "monitoring", serverSpend * v("monitoring_share"));

  const readerBytes = ownReader ? totalReads * retry * v("reader_bytes_per_page") : 0;
  const browserBytes = ownBrowser ? totalAttempts * retry * v("browser_bytes_per_attempt") : 0;
  const storageGb = (totalAttempts * v("artefact_bytes_per_attempt") * v("artefact_retention_months")) / 1e9;
  add("infrastructure", "job_application", "artefact-storage", storageGb * v("r2_storage_price"));
  const emails = v("emails_per_customer") * customers;
  const beyondFree = emails - v("resend_free_emails");
  // `beyondFree * 0` keeps an unknown volume or allowance unknown instead of falling through to the paid price.
  add("infrastructure", "notification", "email", beyondFree <= 0 ? 0 : beyondFree * 0 + v("resend_pro_price") + (Math.max(0, emails - v("resend_pro_emails")) / 1000) * v("resend_overage_price"));
  addBandwidth(v, [["browser", ownBrowser ? browser : null, browserBytes], ["app", app, readerBytes], ["db", db, 0]], add);

  // AI. Tokens are per customer-month.
  const tokens = {
    job_application: [
      attempts * (v("tailor_input_tokens") + v("form_ai_share") * v("form_input_tokens") + v("verify_input_tokens")),
      attempts * (v("tailor_output_tokens") + v("form_ai_share") * v("form_output_tokens") + v("verify_output_tokens")),
    ],
    job_discovery: [
      v("detail_reads") * v("match_review_share") * v("match_input_tokens"),
      v("detail_reads") * v("match_review_share") * v("match_output_tokens"),
    ],
    conversation: [v("conversation_turns") * v("conversation_input_tokens"), v("conversation_turns") * v("conversation_output_tokens")],
  };
  const price = (tier, input, output) => {
    const cached = v("cached_input_share");
    const name = tier === "economy" ? economyModel : tier;
    return (input * ((1 - cached) * v(`${name}_input_price`) + cached * v(`${name}_cached_price`)) + output * v(`${name}_output_price`)) / 1e6;
  };
  for (const [capability, [input, output]] of Object.entries(tokens)) {
    const premium = v("premium_share");
    add("ai", capability, `ai-${capability.replace("_", "-")}`,
      ((1 - premium) * price("economy", input, output) + premium * price("premium", input, output)) * retry * customers);
  }

  // WhatsApp bills delivered messages only; the free service allowance is per business number, not per customer.
  add("whatsapp", "notification", "whatsapp-templates",
    utilityUsd(model, v, (v("wa_report_templates") + v("wa_other_templates")) * customers));
  add("whatsapp", "conversation", "whatsapp-service",
    Math.max(0, v("wa_service_messages") * customers - v("wa_free_service_per_number") * v("wa_numbers")) * v("wa_service_price"));

  const minutes = v("support_base_minutes") + v("failed_attempts") * v("support_failure_share") * v("support_minutes_per_triage");
  addNgn("support", "job_application", "support", (minutes / 60) * v("support_ngn_per_hour") * customers);

  add("contingency", "job_application", "contingency", sum(lines.map((line) => line.usd)) * v("contingency_share"));
  const fee = calculateFee(v, planPriceNgn);
  addNgn("payments", "job_application", "payment-fee", fee * customers);

  const perCustomerNgn = (usd) => known((usd * fx) / customers);
  const categories = {};
  for (const category of ["discovery", "browser", "ai", "whatsapp", "infrastructure", "support", "payments", "contingency"]) {
    categories[category] = perCustomerNgn(sum(lines.filter((line) => line.category === category).map((line) => line.usd)));
  }
  const totalUsd = sum(lines.map((line) => line.usd));
  const perCustomer = perCustomerNgn(totalUsd);
  return {
    scenario, strategy, customers, fleetCase, ngnPerUsd: fx, planPriceNgn,
    ngnPerCustomer: perCustomer,
    knownSubtotalNgnPerCustomer: perCustomerNgn(sum(lines.map((line) => line.usd).filter(Number.isFinite))),
    unknownLines: lines.filter((line) => !Number.isFinite(line.usd)).map((line) => line.id),
    ngnPerConfirmedApplication: perCustomer === null ? null : known(perCustomer / confirmed),
    contributionMargin: perCustomer === null ? null : known(1 - perCustomer / planPriceNgn),
    // The contribution margin excludes these. Unknown items stay listed and are not assumed to be zero.
    outsideMargin: {
      marginAfterRangedItems: perCustomer === null ? null : {
        low: known(1 - perCustomer / planPriceNgn - sum(model.outsideMargin.map((item) => item.highShareOfPrice ?? 0))),
        high: known(1 - perCustomer / planPriceNgn - sum(model.outsideMargin.map((item) => item.lowShareOfPrice ?? 0))),
      },
      unknownItems: model.outsideMargin.filter((item) => item.highShareOfPrice === null).map((item) => item.id),
    },
    categories,
    lines: lines.map((line) => ({ ...line, usd: known(line.usd), ngnPerCustomer: perCustomerNgn(line.usd) })),
    volume: {
      confirmedApplications: known(confirmed * customers),
      failedAttempts: known(v("failed_attempts") * customers),
      uniqueDetailReads: known(totalReads),
      sharedReadRatio: known(sharing),
      browserConcurrentSessions: known(requiredSessions),
      browserHours: known(browserMinutes / 60),
      cpuSeconds: known(readerCpuSeconds + (ownBrowser ? totalAttempts * retry * v("browser_cpu_seconds_per_attempt") : 0)),
      browserPeakMemoryBytes: known(ownBrowser ? requiredSessions * v("browser_peak_memory_bytes") : 0),
      transferBytes: known(readerBytes + browserBytes),
      storedGb: known(storageGb),
      firecrawlCredits: known(whole(credits)),
      firecrawlBeyondScalePlan: credits > v("fc_scale_credits"),
    },
    fleet: Object.fromEntries(Object.entries({ browser: ownBrowser ? browser : null, app, db })
      .filter(([, fleet]) => fleet?.server)
      .map(([role, fleet]) => [role, { server: fleet.server, count: fleet.count, slotsPerServer: known(fleet.slotsPerServer) }])),
  };
}

// Pooled providers share one allowance across every server in the journey; others are billed per fleet.
function addBandwidth(v, fleets, add) {
  const pools = new Map();
  for (const [role, fleet, bytes] of fleets) {
    const server = fleet?.candidate;
    if (!server) continue;
    const key = server.pooledTransfer ? server.overageInput : role;
    const pool = pools.get(key) ?? { server, role, bytes: 0, allowance: 0 };
    pool.bytes += server.outboundOnly ? bytes * v("outbound_byte_share") : bytes;
    pool.allowance += fleet.count * server.includedTransferBytes;
    pools.set(key, pool);
  }
  for (const { server, role, bytes, allowance } of pools.values()) {
    const over = Math.max(0, bytes - allowance);
    const usd = over === 0 ? 0 : toUsd(v, server, (over / server.overageUnitBytes) * v(server.overageInput));
    add("infrastructure", "job_application", server.pooledTransfer ? "pooled-bandwidth" : `${role}-bandwidth`, usd);
  }
}

// Every customer count, because whole-server steps make the cost cross a target more than once.
export function ceilingSweep(model, scenario = "expected", strategy = "C", options = {}) {
  const found = model.targetsNgn.map((targetNgn) => ({ scenario, targetNgn, firstBelow: null, lastAtOrAbove: null, unknown: false }));
  for (let customers = 1; customers <= model.sweepMaxCustomers; customers += 1) {
    const cost = calculateJourney(model, { ...options, scenario, strategy, customers }).ngnPerCustomer;
    for (const entry of found) {
      if (cost === null) entry.unknown = true;
      else if (cost < entry.targetNgn) entry.firstBelow ??= customers;
      else entry.lastAtOrAbove = customers;
    }
  }
  const heavy = model.sensitivities.find((item) => item.id === "heavy-live-pages").overrides;
  return found.map((entry) => ({ ...entry, heavyPagesAtFirstBelow: entry.firstBelow === null ? null
    : calculateJourney(model, { ...options, scenario, strategy, customers: entry.firstBelow, overrides: heavy }).ngnPerCustomer }));
}

export function sweepStatement(entry, maxCustomers) {
  const count = (value) => value.toLocaleString("en-US");
  const head = `${entry.scenario}, NGN ${count(entry.targetNgn)}`;
  if (entry.unknown) return `${head}: unknown, because an input is missing.`;
  if (entry.firstBelow === null) return `${head}: never below at any of 1 to ${count(maxCustomers)} customers.`;
  const holds = (entry.lastAtOrAbove ?? 0) < entry.firstBelow
    ? "below at every count from there"
    : `intermittent, last at or above it at ${count(entry.lastAtOrAbove)}`;
  return `${head}: first below at ${count(entry.firstBelow)} customers, ${holds}; `
    + `with heavier live pages the cost at ${count(entry.firstBelow)} is NGN ${count(Math.round(entry.heavyPagesAtFirstBelow))}.`;
}

function calculateFee(v, amountNgN) {
  const values = { percent: v("paystack_percent"), fixedNgN: v("paystack_fixed_ngn"), capNgN: v("paystack_cap_ngn"), waiverThresholdNgN: v("paystack_waiver_ngn") };
  if (!Object.values(values).every(Number.isFinite)) return NaN;
  return calculatePaymentFeeNgN({ amountNgN, ...values }) * (1 + v("payment_fee_vat_share"));
}

export function journeyReport(model, options = {}) {
  const run = (extra) => calculateJourney(model, { ...options, ...extra });
  const grid = [];
  for (const scenario of model.scenarioNames) {
    for (const strategy of Object.keys(STRATEGIES)) {
      for (const customers of model.scales) {
        const result = run({ scenario, strategy, customers, planPriceNgn: model.plansNgn[0] });
        const upper = run({ scenario, strategy, customers, planPriceNgn: model.plansNgn[1] });
        grid.push({ ...result, contributionMarginAtUpperPlan: upper.contributionMargin });
      }
    }
  }
  const fxSensitivity = model.fxSensitivity.flatMap((ngnRate) => model.scenarioNames.map((scenario) => {
    const result = run({ scenario, strategy: "C", customers: 40, ngnRate });
    return { ngnRate, scenario, ngnPerCustomer: result.ngnPerCustomer, contributionMargin: result.contributionMargin };
  }));
  const at = (customers, extra = {}) => run({ scenario: "expected", strategy: "C", customers, ...extra });
  const routes = model.routes.map(({ id, label, overrides }) => ({ id, label, overrides,
    at40: at(40, { overrides }).ngnPerCustomer, at1000: at(1000, { overrides }).ngnPerCustomer }));
  const sensitivities = model.sensitivities.map(({ id, label, overrides }) => ({ id, label,
    ngnDeltaAt40: known(at(40, { overrides }).ngnPerCustomer - at(40).ngnPerCustomer) }));
  const fleetCases = FLEET_CASES.map((fleetCase) => ({ fleetCase,
    at40: at(40, { fleetCase }).ngnPerCustomer, at1000: at(1000, { fleetCase }).ngnPerCustomer }));
  const browserDurations = model.browserDurations.map((seconds) => {
    const overrides = { browser_seconds_per_attempt: seconds };
    const small = at(40, { overrides });
    const large = at(1000, { overrides });
    return { seconds, at40: small.ngnPerCustomer, at1000: large.ngnPerCustomer,
      sessionsAt1000: large.volume.browserConcurrentSessions, serversAt1000: large.fleet.browser?.count ?? null };
  });
  const margin = model.scenarioNames.map((scenario) => ({ scenario, ...run({ scenario, strategy: "C", customers: 40 }) }))
    .map(({ scenario, contributionMargin, outsideMargin }) => ({ scenario, contributionMargin, ...outsideMargin }));
  const alternativeModel = model.scenarioNames.map((scenario) => {
    const result = run({ scenario, strategy: "C", customers: 40, economyModel: "alt" });
    return { scenario, ngnPerCustomer: result.ngnPerCustomer };
  });
  const sweep = model.scenarioNames.flatMap((scenario) => ceilingSweep(model, scenario, "C", options));
  return { sweep, model: model.model, asOf: model.asOf, fixture: model.fixture, strategies: STRATEGIES, grid, fxSensitivity, alternativeModel, routes, sensitivities, fleetCases, margin, browserDurations };
}

const money = (value) => (value === null ? "unknown" : Math.round(value).toLocaleString("en-US"));
const percent = (value) => (value === null ? "unknown" : `${(value * 100).toFixed(1)}%`);

export function formatJourney(model, options = {}) {
  const report = journeyReport(model, options);
  const out = [`# ${report.model} (${report.asOf}), fixture ${report.fixture.id}`, "",
    `NGN per USD: ${options.ngnRate ?? model.scenarioNames.map((s) => `${s} ${model.fx.ngnPerUsd.value ?? model.fx.ngnPerUsd.scenarios[s]}`).join(", ")}. NGN per customer per month. Forecast, not measured spend.`];
  const row = (cells) => out.push(`| ${cells.join(" | ")} |`);
  const table = (headers) => { out.push(""); row(headers); row(headers.map(() => "---:")); };
  const find = (scenario, strategy, customers) => report.grid.find((r) => r.scenario === scenario && r.strategy === strategy && r.customers === customers);
  for (const scenario of model.scenarioNames) {
    out.push("", `## ${scenario}`);
    table(["Customers", ...Object.keys(STRATEGIES), "C per confirmed", "C margin 25k", "C margin 30k"]);
    for (const customers of model.scales) {
      const c = find(scenario, "C", customers);
      row([customers.toLocaleString("en-US"), ...Object.keys(STRATEGIES).map((s) => money(find(scenario, s, customers).ngnPerCustomer)),
        money(c.ngnPerConfirmedApplication), percent(c.contributionMargin), percent(c.contributionMarginAtUpperPlan)]);
    }
  }
  out.push("", `## Targets, strategy C, every customer count from 1 to ${model.sweepMaxCustomers.toLocaleString("en-US")}`, "");
  for (const entry of report.sweep) out.push(`- ${sweepStatement(entry, model.sweepMaxCustomers)}`);
  out.push("", "## Strategy C categories at 40 customers");
  table(["Category", ...model.scenarioNames]);
  for (const category of Object.keys(find("expected", "C", 40).categories)) {
    row([category, ...model.scenarioNames.map((s) => money(find(s, "C", 40).categories[category]))]);
  }
  out.push("", "## Strategy C capacity (expected)");
  table(["Customers", "Browser sessions at peak", "Browser fleet", "App fleet", "DB fleet", "Browser hours", "Transfer GB", "Stored GB", "Unique reads"]);
  for (const customers of model.scales) {
    const c = find("expected", "C", customers);
    const fleet = (role) => (c.fleet[role] ? `${c.fleet[role].count} x ${c.fleet[role].server}` : "unknown");
    row([customers.toLocaleString("en-US"), money(c.volume.browserConcurrentSessions), fleet("browser"), fleet("app"), fleet("db"),
      money(c.volume.browserHours), money(c.volume.transferBytes === null ? null : c.volume.transferBytes / 1e9), money(c.volume.storedGb), money(c.volume.uniqueDetailReads)]);
  }
  out.push("", "## Fleet cases, strategy C, expected");
  table(["Fleet", "40 customers", "1,000 customers"]);
  for (const entry of report.fleetCases) row([entry.fleetCase, money(entry.at40), money(entry.at1000)]);
  out.push("", "PostgreSQL sizing is a customers-per-server guess; disk size and IO are not checked.");
  out.push("", "## Margin at the lower plan, strategy C, 40 customers");
  table(["Scenario", "Contribution margin", "After VAT and refunds (range)", "Still unknown"]);
  for (const entry of report.margin) {
    const range = entry.marginAfterRangedItems;
    row([entry.scenario, percent(entry.contributionMargin), range ? `${percent(range.low)} to ${percent(range.high)}` : "unknown",
      entry.unknownItems.join(", ")]);
  }
  out.push("", "## Sensitivity, strategy C, expected, 40 customers");
  table(["Change", "NGN per customer"]);
  for (const entry of report.sensitivities) row([entry.label, `+${money(entry.ngnDeltaAt40)}`]);
  out.push("", "## Browser session duration, strategy C, expected (2 s is the loopback fixture, not a live portal)");
  table(["Seconds", "40 customers", "1,000 customers", "Sessions at 1,000", "Browser servers at 1,000"]);
  for (const entry of report.browserDurations) {
    row([entry.seconds, money(entry.at40), money(entry.at1000), money(entry.sessionsAt1000), money(entry.serversAt1000)]);
  }
  out.push("", "## Reduction routes, strategy C, expected (hypothetical; exact overrides in the data file)");
  table(["Route", "40 customers", "1,000 customers"]);
  for (const entry of report.routes) row([entry.label, money(entry.at40), money(entry.at1000)]);
  out.push("", "## FX sensitivity, strategy C, 40 customers");
  table(["NGN per USD", ...model.scenarioNames]);
  for (const rate of model.fxSensitivity) {
    row([rate, ...model.scenarioNames.map((s) => money(report.fxSensitivity.find((f) => f.ngnRate === rate && f.scenario === s).ngnPerCustomer))]);
  }
  out.push("", `DeepSeek flash (peak) as the economy model, strategy C, 40 customers: ${report.alternativeModel
    .map((entry) => `${entry.scenario} ${money(entry.ngnPerCustomer)}`).join(", ")}.`);
  return `${out.join("\n")}\n`;
}
