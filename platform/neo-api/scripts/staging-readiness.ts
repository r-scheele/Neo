import { readFileSync } from "node:fs";
import { parseArgs, parseEnv } from "node:util";
import { openDatabase, type AppDatabase } from "../src/shared/db";
import { privateHomesRoute, readEnv, stagingCertificationEnvironment, stagingPropertyAlertEvidence, stagingReminderRecipient, type RuntimeEnv } from "../src/shared/env";
import { estimateNotificationCost } from "../src/shared/notifications/cost";
import { ownerTestPrice, ownerTestUnused } from "../src/shared/notifications/owner-test";
import { providerCertificationTargetsFromEnv, validProviderCertification } from "../src/shared/provider-certification";
import { configuredStagingWhatsAppRoute, whatsappNumberRouteCertificationTarget } from "../src/shared/whatsapp-routing";

// Read-only public staging checks for reminders, rental alerts and personal buying and selling. See docs/STAGING_READINESS.md.
export interface Check { id: string; ok: boolean; detail: string }
type Source = Record<string, string | undefined>;
export type Profile = "journey" | "reminder" | "rental";

function validate(source: Source): string[] {
  try {
    readEnv(source as NodeJS.ProcessEnv);
    return [];
  } catch (error) {
    return (error as { issues?: string[] }).issues ?? ["The environment could not be read."];
  }
}

/** The application's own parser, so the default and the accepted spellings cannot drift from it. */
function processRole(value: string | undefined): string | undefined {
  try {
    return readEnv({ DATABASE_URL: "postgresql://unused.invalid/unused", PROCESS_ROLE: value }).PROCESS_ROLE;
  } catch {
    return undefined;
  }
}

/** Reports names and rules only. Never put a configured value in a detail. */
export function checkStagingConfig(source: Source, issues: (source: Source) => string[] = validate,
  profile: Profile = "journey"): Check[] {
  const is = (name: string) => ["true", "1", "yes"].includes(source[name]?.trim().toLowerCase() ?? "");
  const list = (name: string) => (source[name] ?? "").split(",").map((phone) => phone.trim()).filter(Boolean);
  const sender = source.META_WHATSAPP_PHONE_NUMBER_ID?.trim();
  const productionSenders = list("PRODUCTION_FORBIDDEN_PHONE_NUMBER_IDS");
  const paystack = source.PAYSTACK_SECRET_KEY?.trim();
  const invalid = issues(source);
  const now = Date.now();
  const rental = profile === "rental" && !invalid.length ? readEnv(source) : undefined;
  const evidence = rental && stagingPropertyAlertEvidence(rental);
  const check = (id: string, ok: boolean, detail: string): Check => ({ id, ok, detail });
  return [
    check("app-env", source.APP_ENV === "staging", "APP_ENV must be staging."),
    check("open-access", is("STAGING_OPEN_ACCESS_ENABLED"),
      "STAGING_OPEN_ACCESS_ENABLED must be true: anyone may message staging. It gives nobody staff permission."),
    check("sender-isolation", !!sender && productionSenders.length > 0 && !productionSenders.includes(sender),
      "META_WHATSAPP_PHONE_NUMBER_ID must name the staging number and PRODUCTION_FORBIDDEN_PHONE_NUMBER_IDS must list others, not it."),
    check("legacy-retention", !is("RETENTION_ALERTS_ENABLED") && !is("RETENTION_SAVED_INTENTS_ENABLED"),
      "RETENTION_ALERTS_ENABLED and RETENTION_SAVED_INTENTS_ENABLED must be false; only the private request path runs."),
    check("reply-outbox", (source.WHATSAPP_DELIVERY_MODE?.trim() || "outbox") === "outbox",
      "Public staging needs WHATSAPP_DELIVERY_MODE=outbox so each ordinary reply can be matched to its incoming message."),
    check("real-transport", !is("MOCK_WHATSAPP_PROVIDER"), "MOCK_WHATSAPP_PROVIDER must not be true on a public staging server."),
    check("sandbox-money", !is("CLOSED_BETA_REAL_MONEY_ENABLED") && !is("PAYOUT_TRANSFERS_ENABLED")
      && !is("PAYMENT_REFUNDS_ENABLED") && (!paystack || paystack.startsWith("sk_test_")),
    "Real money, transfers and refunds must be off and any Paystack key must be a test key."),
    check("sandbox-delivery", (source.LOGISTICS_PROVIDER ?? "manual") === "manual", "LOGISTICS_PROVIDER must be manual."),
    ...(profile === "journey"
      ? [
        check("homes", is("HOMES_ENABLED"), "HOMES_ENABLED must be true for the apartment step of the journey."),
        check("saved-requests", is("STAGING_SAVED_REQUESTS_ENABLED"), "STAGING_SAVED_REQUESTS_ENABLED must be true."),
        check("personal-items", is("STAGING_PERSONAL_ITEMS_ENABLED"), "STAGING_PERSONAL_ITEMS_ENABLED must be true."),
        check("public-number", /^\+[1-9]\d{7,14}$/.test(source.PUBLIC_WHATSAPP_PHONE_NUMBER?.trim() ?? ""),
          "PUBLIC_WHATSAPP_PHONE_NUMBER must be the Neo Test number in international format with a leading +."),
      ]
      : [
        ...(profile === "rental" ? [
          check("rental-route", !!rental && !!privateHomesRoute(rental), "STAGING_PRIVATE_HOMES_ROUTE must bind the staging sender to its Homes catalogue."),
          check("rental-charge", !!evidence && Date.parse(evidence.verifiedAt) <= now && now < Date.parse(evidence.expiresAt),
            "STAGING_PROPERTY_ALERT_ZERO_CHARGE must be current for that route and Homes tenant, for at most seven days."),
        ] : [
          check("task-wakes", is("NEO_TASK_WAKE_PRODUCTION_ENABLED"), "NEO_TASK_WAKE_PRODUCTION_ENABLED must be true, or no wake is swept."),
          check("reminder-recipient", !!stagingReminderRecipient(source as unknown as RuntimeEnv),
            "STAGING_REMINDER_SENDS must be 1: followed by the one +234 number approved for the one reminder."),
          check("account-timezone", !!source.NEO_WHATSAPP_ACCOUNT_TIMEZONE?.trim(),
            "NEO_WHATSAPP_ACCOUNT_TIMEZONE must be set, or a charged reminder cannot be priced."),
        ]),
        check("commerce-whatsapp", !source.COMMERCE_WHATSAPP_ENABLED?.trim() || is("COMMERCE_WHATSAPP_ENABLED"),
          "COMMERCE_WHATSAPP_ENABLED must be on (default) for private conversations."),
        check("private-turns", is("STAGING_PRIVATE_TURNS_ENABLED"),
          "STAGING_PRIVATE_TURNS_ENABLED must be true, or nobody gets conversation controls."),
        check("worker-role", ["all", "worker"].includes(processRole(source.PROCESS_ROLE) ?? ""),
          "PROCESS_ROLE must be all or worker (unset means all), so the delivery sweep runs."),
        check("dispatch-flag", !is("NEO_NOTIFICATION_DISPATCH_ENABLED"),
          "NEO_NOTIFICATION_DISPATCH_ENABLED must stay false on staging: startup refuses it."),
      ]),
    ...(invalid.length ? invalid.map((issue) => check("env-valid", false, issue))
      : [check("env-valid", true, "The application accepts this environment.")]),
  ];
}

// A page passes only on its own heading and the form that starts its journey: the app answers 200 to unknown paths.
const PAGES = [
  { id: "sell-page", path: "/sell", heading: "<h1>Sign in to sell</h1>", action: "/sell/start", field: "phoneNumber",
    what: "Owner sign-in" },
  { id: "interest-page", path: "/interest", heading: "<h1>Sign in to connect</h1>", action: "/interest", field: "phone",
    what: "Buyer interest sign-in" },
];

function json(body: string): Record<string, unknown> {
  try { return Object(JSON.parse(body)); } catch { return {}; }
}

/** GET requests only: no messages, forms, credentials or writes. */
export async function smokeStaging(base: string, allowedHost?: string,
  { profile = "journey", expectCommit }: { profile?: Profile; expectCommit?: string } = {}): Promise<Check[]> {
  if (expectCommit !== undefined && !/^[a-f0-9]{40}$/.test(expectCommit)) throw new Error("Pass the full commit hash.");
  const url = new URL(base);
  if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) {
    if (url.protocol !== "https:") throw new Error("A remote server must use HTTPS.");
    if (url.hostname !== allowedHost) throw new Error(`Pass --allow-host ${url.hostname} to read a remote server.`);
  }
  const get = async (path: string) => {
    try {
      const response = await fetch(new URL(path, url), { redirect: "manual", signal: AbortSignal.timeout(10_000) });
      return { status: response.status, type: response.headers.get("content-type")?.split(";")[0] ?? "",
        body: await response.text() };
    } catch {
      return { status: 0, type: "", body: "" };
    }
  };
  const health = await get("/health");
  const report = json(health.body);
  const healthy = health.status === 200 && report.ok === true && report.appEnv === "staging"
    && report.mockProvidersEnabled === false && report.whatsappMocked === false;
  const open = health.status === 200 && Object(report.publicTesting).stagingOpenAccess === true;
  const checks: Check[] = [
    { id: "health", ok: healthy, detail: healthy ? "Staging health checks passed."
      : "/health must report a staging server, with whatsappMocked and mockProvidersEnabled both false." },
    { id: "public-access", ok: open, detail: open ? "Staging reports that anyone may message it."
      : "/health must report publicTesting.stagingOpenAccess true. A release without that field cannot show it." },
  ];
  if (expectCommit) {
    const running = typeof report.applicationRelease === "string" && report.applicationRelease.endsWith(`-${expectCommit}`);
    checks.push({ id: "release", ok: running, detail: `The running release must end with ${expectCommit}.` });
  }
  const ready = await get("/ready");
  checks.push({ id: "ready", ok: ready.status === 200 && ready.type === "application/json" && json(ready.body).ok === true,
    detail: `The database is ready: /ready answered ${ready.status || "nothing"}, expected 200 JSON with ok true.` });
  for (const page of profile === "journey" ? PAGES : []) {
    const { status, type, body } = await get(page.path);
    const form = body.match(/<form\b[^>]*>[\s\S]*?<\/form>/g)?.some((html) =>
      html.slice(0, html.indexOf(">")).includes(`action="${page.action}"`) && html.includes(`name="${page.field}"`));
    checks.push({ id: page.id, ok: status === 200 && type === "text/html" && body.includes(page.heading) && !!form,
      detail: `${page.what}: ${page.path} answered ${status || "nothing"}, expected its own HTML sign-in form.` });
  }
  return checks;
}

/** Nigerian prices only. No recipient lookup, allowance assumption or reservation. */
export async function checkDeliveryRecords(db: AppDatabase, env: RuntimeEnv, profile: "reminder" | "rental"): Promise<Check[]> {
  if (env.APP_ENV !== "staging" || env.MOCK_WHATSAPP_PROVIDER) throw new Error("Expected staging Meta settings.");
  const route = configuredStagingWhatsAppRoute(env);
  const base = providerCertificationTargetsFromEnv(env, { whatsapp: "meta", payment: "mock", logistics: "mock", payout: "mock" });
  const target = whatsappNumberRouteCertificationTarget(route, base.whatsapp);
  const now = Date.now();
  const times = profile === "reminder" ? [now, now + 120_000] : [now];
  return db.transaction(async tx => {
    await tx.execute("SET TRANSACTION READ ONLY");
    const certified = target.environment === stagingCertificationEnvironment(env)
      && await validProviderCertification(tx, target, new Date(times.at(-1)!).toISOString());
    const rates = [];
    for (const time of times) {
      // The cost service uses only the country prefix to select a market.
      rates.push(profile === "reminder" ? await ownerTestPrice(tx, "+234", new Date(time), 4)
        : await estimateNotificationCost(tx, { provider: route.provider, phone: "+234", category: "service", occurredAt: new Date(time) }));
    }
    return [
      // The one approved reminder has its own signed check and needs no certification.
      ...(profile === "reminder" ? [] : [{ id: profile + "-certification", ok: !!certified, detail: "Require current WhatsApp certification for the exact route, callback and credential version through the check time." }]),
      ...(profile === "reminder" ? [
        { id: "reminder-cost", ok: !rates.includes(null),
          detail: "The Nigerian service rate and a current dollar exchange rate must be on record, and the test's four messages must fit US$0.05." },
        { id: "reminder-attempt", ok: await ownerTestUnused(tx), detail: "The one approved reminder attempt must be unused and its one-hour test not over." },
      ] : [{ id: profile + "-cost", ok: rates.every(rate => rate === 0),
        detail: rates.includes(null) ? "The Nigerian service rate or conversion is unavailable."
          : "The Nigerian service estimate must be zero, regardless of free units." }]),
    ];
  });
}

async function databaseChecks(source: Source, profile: "reminder" | "rental"): Promise<Check[]> {
  try {
    const env = readEnv(source);
    if (env.APP_ENV !== "staging" || env.MOCK_WHATSAPP_PROVIDER || !env.DATABASE_URL || process.env.NEO_TEST_POSTGRES_SCHEMA) throw new Error();
    const db = openDatabase(env.DATABASE_URL);
    try { return await checkDeliveryRecords(db, env, profile); }
    finally { await db.close(); }
  } catch {
    // Connection and parser errors may include credentials or private target details.
    return ["cost", profile === "reminder" ? "attempt" : "certification"].map(gate => ({ id: profile + "-" + gate, ok: false,
      detail: "Could not verify. Check staging configuration, route and read-only database access." }));
  }
}

async function main(args: string[]) {
  const { values, tokens } = parseArgs({ args, tokens: true, options: {
    "check-database": { type: "boolean" }, profile: { type: "string" }, "env-file": { type: "string" }, "base-url": { type: "string" },
    "allow-host": { type: "string" }, "expect-commit": { type: "string" },
  } });
  for (const token of tokens) {
    if (token.kind === "option" && token.name !== "check-database" && !token.value?.trim()) throw new Error(`--${token.name} needs a non-empty value.`);
  }
  const profile = values.profile ?? "journey";
  if (profile !== "journey" && profile !== "reminder" && profile !== "rental") throw new Error("--profile must be journey, reminder or rental.");
  const file = values["env-file"];
  const base = values["base-url"];
  if (values["expect-commit"] !== undefined && !base) throw new Error("--expect-commit requires --base-url.");
  if (!file && !base) throw new Error("Pass --env-file <path>, --base-url <url> or both.");
  if (values["check-database"] && (!file || profile === "journey")) throw new Error("--check-database requires --env-file and a reminder or rental profile.");
  const source = file ? parseEnv(readFileSync(file, "utf8")) : undefined;
  const checks = [
    ...(source ? checkStagingConfig(source, undefined, profile) : []),
    ...(source && profile !== "journey" && values["check-database"] ? await databaseChecks(source, profile) : []),
    ...(base ? await smokeStaging(base, values["allow-host"], { profile, expectCommit: values["expect-commit"] }) : []),
  ];
  for (const check of checks) console.log(`${check.ok ? "PASS" : "FAIL"} ${check.id}: ${check.detail}`);
  if (profile !== "journey" && !values["check-database"]) console.log("NOT VERIFIED: database records (service cost, and certification or the unused attempt). See docs/STAGING_READINESS.md.");
  if (checks.some((check) => !check.ok)) process.exitCode = 1;
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch((error: Error) => {
    console.error(error.message);
    process.exitCode = 2;
  });
}
