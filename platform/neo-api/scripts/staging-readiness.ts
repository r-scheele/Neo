import { readFileSync } from "node:fs";
import { parseArgs, parseEnv } from "node:util";
import { readEnv } from "../src/shared/env";

// Read-only public staging checks for the reminder test and the buying and selling test. See docs/STAGING_READINESS.md.
export interface Check { id: string; ok: boolean; detail: string }
type Source = Record<string, string | undefined>;
/** "journey" is personal buying and selling; "reminder" is the reminder-only deployment. */
export type Profile = "journey" | "reminder";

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
  // readEnv validates the route and timestamp format. This rehearsal also needs time to deliver.
  const proof = json(source.STAGING_REMINDER_ZERO_CHARGE ?? "");
  const start = Date.parse(String(proof.verifiedAt));
  const end = Date.parse(String(proof.expiresAt));
  const now = Date.now();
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
        check("reminder-charge", start <= now && now + 120_000 < end && end - start <= 7 * 86_400_000,
          "STAGING_REMINDER_ZERO_CHARGE must cover the two-minute test and last at most seven days."),
        check("private-turns", is("STAGING_PRIVATE_TURNS_ENABLED"),
          "STAGING_PRIVATE_TURNS_ENABLED must be true, or nobody gets conversation controls."),
        check("worker-role", ["all", "worker"].includes(processRole(source.PROCESS_ROLE) ?? ""),
          "PROCESS_ROLE must be all or worker (unset means all), so a due reminder is picked up."),
        check("task-wakes", is("NEO_TASK_WAKE_PRODUCTION_ENABLED"), "NEO_TASK_WAKE_PRODUCTION_ENABLED must be true, or no wake is swept."),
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

async function main(args: string[]) {
  const { values, tokens } = parseArgs({ args, tokens: true, options: {
    profile: { type: "string" }, "env-file": { type: "string" }, "base-url": { type: "string" },
    "allow-host": { type: "string" }, "expect-commit": { type: "string" },
  } });
  for (const token of tokens) {
    if (token.kind === "option" && !token.value?.trim()) throw new Error(`--${token.name} needs a non-empty value.`);
  }
  const profile = values.profile ?? "journey";
  if (profile !== "journey" && profile !== "reminder") throw new Error("--profile must be journey or reminder.");
  const file = values["env-file"];
  const base = values["base-url"];
  if (values["expect-commit"] !== undefined && !base) throw new Error("--expect-commit requires --base-url.");
  if (!file && !base) throw new Error("Pass --env-file <path>, --base-url <url> or both.");
  const checks = [
    ...(file ? checkStagingConfig(parseEnv(readFileSync(file, "utf8")) as Source, undefined, profile) : []),
    ...(base ? await smokeStaging(base, values["allow-host"], { profile, expectCommit: values["expect-commit"] }) : []),
  ];
  for (const check of checks) console.log(`${check.ok ? "PASS" : "FAIL"} ${check.id}: ${check.detail}`);
  if (profile === "reminder") console.log("NOT VERIFIED: this check cannot read service rates. Missing or positive rates block reminders even with free units left. See docs/STAGING_READINESS.md.");
  if (checks.some((check) => !check.ok)) process.exitCode = 1;
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch((error: Error) => {
    console.error(error.message);
    process.exitCode = 2;
  });
}
