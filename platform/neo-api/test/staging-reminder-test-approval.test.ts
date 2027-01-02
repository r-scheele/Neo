import "./support/block-network";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { request, type Server } from "node:http";
import test from "node:test";

import prices from "../../../docs/neo-core/0517-provider-pricing.json" with { type: "json" };
import { createAppServer } from "../src/entry/dev-server";
import { reminderBudgetPermission, type ReminderBudget } from "../src/entry/item-alert-budget";
import { approveReminderTest, reminderTestOffer, reminderTestOwner, reminderTestState } from "../src/entry/reminder-test-approval";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { loadProviderPricing } from "../src/shared/costs/pricing-import";
import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { readEnv } from "../src/shared/env";
import { channelRoutesById } from "../src/shared/platform/channel-routing";
import type { WhatsAppOutboundMessage, WhatsAppProvider } from "../src/shared/whatsapp-contracts";
import { createMetaWhatsAppProviderFromEnv } from "../src/shared/whatsapp-provider";
import { whatsappRouteDirectoryFromEnv } from "../src/shared/whatsapp-routing";
import { insertFixtureUser } from "./canonical-participant-fixture";

const OWNER = "+2348000000001";
const OTHER = "+2348000000002";
// A synthetic quote. 926 kobo is what it makes of the recorded USD 0.0067.
const QUOTE = 1381.51;

const source = {
  ...Object.fromEntries(["PAYMENT", "LOGISTICS", "AI", "IDENTITY", "NIN", "UPLOAD"].map((name) => [`MOCK_${name}_PROVIDER`, "true"])),
  APP_ENV: "staging", APP_URL: "https://stage.example.test", DATABASE_URL: "postgresql://localhost:5549/staging_fixture",
  AUTH_SESSION_SECRET: "synthetic-session-secret-for-testing", PROVIDER_CERTIFICATION_ENVIRONMENT: "staging-test",
  PRODUCTION_FORBIDDEN_DB_HOSTS: "db.production.example.test", PRODUCTION_FORBIDDEN_HOSTS: "production.example.test",
  PRODUCTION_FORBIDDEN_STORAGE_BUCKETS: "production-fixtures", PRODUCTION_FORBIDDEN_WABA_IDS: "10001",
  PRODUCTION_FORBIDDEN_PHONE_NUMBER_IDS: "20001", STAGING_ALLOWED_RECIPIENT_PHONES: `${OWNER},${OTHER}`,
  CLOSED_BETA_PHONE_NUMBERS: `${OWNER},${OTHER}`, CLOSED_BETA_PROVIDER_WRITES_ENABLED: "true",
  AUTOMATED_COMMERCE_WRITES_ENABLED: "true", PAYSTACK_SECRET_KEY: "sk_test_synthetic_fixture", MOCK_WHATSAPP_PROVIDER: "false",
  META_APP_SECRET: "synthetic", META_WHATSAPP_WEBHOOK_VERIFY_TOKEN: "synthetic", META_CREDENTIAL_VERSION: "fixture-1",
  META_WHATSAPP_ACCESS_TOKEN: "synthetic", META_WHATSAPP_PHONE_NUMBER_ID: "30001", META_WHATSAPP_BUSINESS_ACCOUNT_ID: "40001",
  STAGING_PERSONAL_ITEMS_ENABLED: "true", STAGING_OWNER_AUTH_TEMPLATE: "owner_code:en_US",
  STAGING_REMINDER_TEST_OWNER_USER_ID: "owner", STAGING_REMINDER_TEST_CAP_KOBO: "926",
};

const routeOf = (env = readEnv(source)) => [...channelRoutesById(whatsappRouteDirectoryFromEnv(env)!).values()]
  .find((route) => route.domain === "commerce")!;

async function record(db: AppDatabase, { quote = QUOTE, expiresOn = null as string | null } = {}) {
  const row = prices.find((r) => r.provider === "Meta" && r.market === "NG" && r.operation.startsWith("service message"))!;
  await loadProviderPricing(db, [row]);
  await db.execute(`INSERT INTO neo_cost_fx_rates (id,currency,effective_on,expires_on,ngn_minor_per_minor,source_url,verified_on,confidence)
    VALUES ($1,'USD','2026-10-01',$2,$3,'https://fixture.example.test/fx','2026-10-01','verified')`, [randomUUID(), expiresOn, quote]);
}

async function database(t: test.TestContext, rates?: Parameters<typeof record>[1] | false) {
  const db = openTestDatabase();
  t.after(() => db.close());
  await runMigrations(db);
  await insertFixtureUser(db, "owner", OWNER);
  await insertFixtureUser(db, "other", OTHER);
  if (rates !== false) await record(db, rates);
  return db;
}

async function world(t: test.TestContext, change: Record<string, string> = {}) {
  let active: Server | undefined;
  // Registered first, so the server closes before its database does.
  t.after(async () => {
    if (!active) return;
    active.closeAllConnections();
    await new Promise<void>((resolve) => active!.close(() => resolve()));
  });
  const db = await database(t);
  const sent: WhatsAppOutboundMessage[] = [];
  const env = readEnv({ ...source, ...change });
  const { verifyWebhookSignature, parseInboundWebhook, parseInboundWebhookBatch } = createMetaWhatsAppProviderFromEnv(env);
  const provider = { verifyWebhookSignature, parseInboundWebhook, parseInboundWebhookBatch, name: "meta",
    sendMessage: async (message: WhatsAppOutboundMessage) => { sent.push(message); return { providerMessageId: `wamid.${sent.length}` }; },
  } as unknown as WhatsAppProvider;
  active = createAppServer({ db, env, whatsappProvider: provider, workerEnabled: () => false });
  await new Promise<void>((resolve) => active!.listen(0, "127.0.0.1", resolve));
  const port = (active.address() as { port: number }).port;
  const browser = () => {
    const jar = new Map<string, string>();
    const send = (path: string, body?: Record<string, string>, origin = "https://stage.example.test") =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const data = body && new URLSearchParams(body).toString();
        const outgoing = request({ host: "127.0.0.1", port, path, method: data === undefined ? "GET" : "POST", headers: {
          host: "stage.example.test", cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "),
          ...(data === undefined ? {} : { origin, "content-type": "application/x-www-form-urlencoded", "content-length": Buffer.byteLength(data) }),
        } }, (response) => {
          const chunks: Buffer[] = [];
          response.on("data", (chunk) => chunks.push(chunk));
          response.on("end", () => {
            for (const header of response.headers["set-cookie"] ?? []) {
              const [pair] = header.split(";"); const at = pair!.indexOf("=");
              jar.set(pair!.slice(0, at), pair!.slice(at + 1));
            }
            resolve({ status: response.statusCode!, body: Buffer.concat(chunks).toString() });
          });
        });
        outgoing.on("error", reject);
        outgoing.end(data);
      });
    const fields = (page: string, action?: string) => {
      const form = [...page.matchAll(/<form[^>]*action="([^"]+)"[^>]*>([\s\S]*?)<\/form>/g)]
        .find((match) => !action || match[2]!.includes(`value="${action}"`) || match[1] === action)?.[2];
      assert.ok(form, `no form for ${action}`);
      return Object.fromEntries([...form.matchAll(/type="hidden" name="([^"]+)" value="([^"]*)"/g)].map((m) => [m[1]!, m[2]!]));
    };
    const signIn = async (phone: string) => {
      const code = await send("/sell/start", { ...fields((await send("/sell")).body, "/sell/start"), phoneNumber: phone });
      for (let i = 0; i < 50 && !sent.some((m) => m.toPhoneNumber === phone); i += 1) await new Promise((r) => setTimeout(r, 20));
      const message = sent.find((m) => m.toPhoneNumber === phone)!;
      const digits = (message.template!.components![0] as { parameters: { text: string }[] }).parameters[0]!.text;
      assert.equal((await send("/sell/verify", { ...fields(code.body, "/sell/verify"), code: digits })).status, 303);
    };
    return { send, fields, signIn };
  };
  return { db, env, sent, browser };
}

const count = async (db: AppDatabase, table: string) =>
  Number((await db.queryOne<{ n: string }>(`SELECT count(*) AS n FROM ${table}`))!.n);
const written = async (db: AppDatabase) => [await count(db, "neo_workspaces"), await count(db, "neo_cost_budget_limits")];
const allows = (db: AppDatabase, budget: ReminderBudget) =>
  db.transaction((tx) => reminderBudgetPermission(budget).allowsCost(tx, OWNER, budget.capMinor));
// The page's window is at least 15 minutes inside one UTC day.
const nearMidnight = () => new Date(Date.now() + 20 * 60_000).getUTCDate() !== new Date().getUTCDate();
const PAGE = "/sell/reminder-test";

test("the named owner approves once from their session, sees it, and can withdraw it", async (t) => {
  if (nearMidnight()) return t.skip("no window is offered this close to midnight UTC");
  const { db, sent, browser } = await world(t);
  const owner = browser();
  assert.equal((await owner.send(PAGE)).status, 404, "signed out");
  await owner.signIn(OWNER);
  const roles = await db.query("SELECT id, roles_json FROM users ORDER BY id");
  const offer = await owner.send(PAGE);
  assert.equal(offer.status, 200);
  assert.match(offer.body, /At most 926 kobo, once/);
  assert.match(offer.body, /<p class="eyebrow">Staging test<\/p>/);
  assert.doesNotMatch(offer.body, /Sell an item/i);
  const [, signed, shownAs] = offer.body.match(/until <time datetime="([^"]+)">([^<]+)<\/time>/)!;
  assert.match(offer.body, new RegExp(`name="until" value="${signed}"`), "the exact signed time is unchanged");
  assert.match(shownAs!, /^\d{1,2} [A-Z][a-z]+ \d{4} at \d{2}:\d{2} UTC$/);
  const behind = Date.parse(signed!) - Date.parse(`${shownAs!.replace(" at ", " ")}`.replace(" UTC", " GMT"));
  assert.equal(behind, 0, "the signed approval ends at the displayed minute");
  assert.deepEqual(await written(db), [0, 0], "reading writes nothing");

  const approve = owner.fields(offer.body, "approve");
  const messages = sent.length;
  assert.equal((await owner.send(PAGE, { ...approve, csrf: "wrong" })).status, 403);
  assert.equal((await owner.send(PAGE, approve, "https://elsewhere.example.test")).status, 403);
  assert.equal((await owner.send(PAGE, { ...approve, extra: "1" })).status, 403);
  // No shown term can be changed, and the button cannot be turned into another action.
  const later = new Date(Date.parse(approve.until!) + 60_000).toISOString();
  for (const change of [{ cap: "927" }, { until: later }, { action: "revoke" }] as Record<string, string>[]) {
    assert.equal((await owner.send(PAGE, { ...approve, ...change })).status, 403, JSON.stringify(change));
  }
  assert.deepEqual(await written(db), [0, 0]);
  // Two presses at once make one of everything.
  const pressed = await Promise.all([owner.send(PAGE, approve), owner.send(PAGE, approve)]);
  assert.deepEqual(pressed.map((r) => r.status).sort(), [303, 409]);
  assert.equal((await owner.send(PAGE, approve)).status, 409);
  assert.deepEqual(await written(db), [1, 1]);
  assert.equal(sent.length, messages, "approving sends nothing");
  assert.deepEqual((await db.query<{ until: Date }>("SELECT expires_at AS until FROM neo_cost_budget_limits"))
    .map((row) => row.until.toISOString()), [approve.until], "the expiry recorded is the one shown");

  assert.deepEqual(await db.query("SELECT owner_user_id AS owner, environment, slug FROM neo_workspaces"),
    [{ owner: "owner", environment: "staging", slug: "staging-reminder-test" }]);
  assert.deepEqual(await db.query("SELECT user_id AS user FROM neo_workspace_members"), [{ user: "owner" }]);
  assert.deepEqual(await db.query("SELECT id, roles_json FROM users ORDER BY id"), roles, "no platform role changes");
  assert.deepEqual(await db.query("SELECT DISTINCT actor_id AS actor FROM audit_logs WHERE action='reminder_budget.recorded'"),
    [{ actor: "owner" }]);

  const page = await owner.send(PAGE);
  const budget = JSON.parse(page.body.match(/<pre[^>]*>([\s\S]*?)<\/pre>/)![1]!
    .replaceAll("&quot;", "\"").replaceAll("&#39;", "'").replaceAll("&amp;", "&")) as ReminderBudget;
  assert.deepEqual([budget.capMinor, budget.once, budget.approvedByUserId], [926, { recipient: OWNER }, "owner"]);
  assert.ok(Date.parse(budget.expiresAt) - Date.parse(budget.effectiveAt) <= 2 * 60 * 60_000);
  assert.equal(await allows(db, budget), true, "what the page shows is what was recorded");

  assert.equal((await owner.send(PAGE, owner.fields(page.body, "revoke"))).status, 303);
  assert.match((await owner.send(PAGE)).body, /one approval is revoked/);
  assert.equal(await allows(db, budget), false);
  assert.equal((await owner.send(PAGE, approve)).status, 409, "a withdrawn approval is not given again");
  assert.deepEqual(await written(db), [1, 2]);
});

test("another signed-in account has no page and can write nothing", async (t) => {
  const { db, browser } = await world(t);
  const other = browser();
  await other.signIn(OTHER);
  assert.equal((await other.send(PAGE)).status, 404);
  for (const action of ["approve", "revoke"]) {
    assert.equal((await other.send(PAGE, { csrf: "x", action })).status, 404);
  }
  const env = readEnv(source);
  assert.equal(await press(db, env, MORNING, { userId: "other", canonicalPhone: OTHER }), "refused");
  assert.deepEqual(await written(db), [0, 0]);
});

test("with no account named there is no approval page", async (t) => {
  const { db, browser } = await world(t, { STAGING_REMINDER_TEST_OWNER_USER_ID: "" });
  const owner = browser();
  await owner.signIn(OWNER);
  const page = await owner.send(PAGE);
  assert.doesNotMatch(page.body, /Reminder test/);
  assert.deepEqual(await written(db), [0, 0]);
});

const me = { userId: "owner", canonicalPhone: OWNER };

/** Mid-morning. No window is offered in the last 15 minutes of a UTC day, so a press on the real clock could be refused for that alone. */
const MORNING = new Date("2027-03-01T10:00:00Z");

/** Presses the button the page would have shown at `at`. */
async function press(db: AppDatabase, env: ReturnType<typeof readEnv>, at = MORNING, owner = me) {
  const shown = await reminderTestOffer(db, env, routeOf(env), owner, at)
    ?? { capMinor: 926, expiresAt: new Date(at.getTime() + 60 * 60_000).toISOString() };
  return await db.transaction((tx) => approveReminderTest(tx, env, routeOf(env), owner, shown, at));
}

test("the window ends with the day and the quote, and an expired approval allows nothing", async (t) => {
  const db = await database(t, { expiresOn: "2027-03-02" });
  const env = readEnv(source);
  const offer = (at: string) => reminderTestOffer(db, env, routeOf(env), me, new Date(at));
  assert.deepEqual(await offer("2027-03-01T10:00:59.999Z"), { capMinor: 926, expiresAt: "2027-03-01T12:00:00.000Z" });
  assert.deepEqual(await offer("2027-03-01T23:00:00Z"), { capMinor: 926, expiresAt: "2027-03-02T00:00:00.000Z" });
  assert.equal(await offer("2027-03-01T23:50:00Z"), undefined, "too short a window");
  assert.equal(await offer("2027-03-02T10:00:00Z"), undefined, "the quote has lapsed");

  assert.equal(await press(db, env, new Date("2027-03-01T23:50:00Z")), "refused", "too close to midnight to approve");
  assert.deepEqual(await written(db), [0, 0]);

  // A fixed day that is over and inside the quote, whatever today is.
  assert.equal(await press(db, env, new Date("2026-12-30T10:00:00Z")), "recorded");
  const state = await db.transaction((tx) => reminderTestState(tx, env, routeOf(env), me));
  assert.ok(state.kind === "recorded" && state.state === "expired");
  assert.equal(await allows(db, state.budget), false);
});

test("a page left open never lengthens the window, and changed terms are refused", async (t) => {
  const db = await database(t);
  const env = readEnv(source);
  const route = routeOf(env);
  const loaded = new Date("2027-03-01T10:00:00Z");
  const shown = (await reminderTestOffer(db, env, route, me, loaded))!;
  const later = (minutes: number, terms = shown, setting = env) => db.transaction((tx) =>
    approveReminderTest(tx, setting, route, me, terms, new Date(loaded.getTime() + minutes * 60_000)));
  assert.equal(await later(1, shown, readEnv({ ...source, STAGING_REMINDER_TEST_CAP_KOBO: "927" })), "refused", "the operator changed the amount");
  assert.equal(await later(106), "refused", "less than the shortest window is left");
  assert.equal(await later(121), "refused", "past the shown expiry");
  assert.equal(await later(1, { ...shown, expiresAt: "2027-03-01T13:00:00.000Z" }), "refused", "longer than can be offered");
  assert.equal(await later(1, { ...shown, expiresAt: "soon" }), "refused");
  assert.deepEqual(await written(db), [0, 0]);
  assert.equal(await later(30), "recorded");
  const state = await db.transaction((tx) => reminderTestState(tx, env, route, me));
  assert.ok(state.kind === "recorded");
  assert.equal(state.budget.expiresAt, shown.expiresAt);
});

test("any other price, quote or existing workspace is refused and writes nothing", async (t) => {
  const env = readEnv(source);
  for (const [name, rates, change] of [
    ["no price on record", false, {}], ["a different quote", { quote: 1500 }, {}],
    ["no pinned amount", {}, { STAGING_REMINDER_TEST_CAP_KOBO: "" }], ["a different pinned amount", {}, { STAGING_REMINDER_TEST_CAP_KOBO: "927" }],
    ["a number off the tester lists", {}, { STAGING_ALLOWED_RECIPIENT_PHONES: OTHER }],
  ] as const) {
    await t.test(name, async (t) => {
      const db = await database(t, rates);
      const local = readEnv({ ...source, ...change });
      assert.equal(await press(db, local), "refused");
      assert.deepEqual(await written(db), [0, 0]);
    });
  }
  const db = await database(t);
  await createNeoWorkspace(db, { actorUserId: "other", name: "Someone else", environment: "staging" });
  assert.equal(await press(db, env), "refused");
  assert.deepEqual(await written(db), [1, 0]);
});

test("a failure while recording leaves no workspace behind", async (t) => {
  const db = await database(t);
  const env = readEnv(source);
  await db.execute(`CREATE FUNCTION g_refuse() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RAISE EXCEPTION ''synthetic''; END'`);
  await db.execute(`CREATE TRIGGER g_refuse BEFORE INSERT ON neo_cost_budget_limits FOR EACH ROW EXECUTE FUNCTION g_refuse()`);
  await assert.rejects(press(db, env), /synthetic/);
  assert.deepEqual(await written(db), [0, 0]);
});

test("the settings are staging only", () => {
  const env = readEnv(source);
  assert.equal(reminderTestOwner(env, "owner"), true);
  for (const APP_ENV of ["production", "local", "test"]) {
    assert.equal(reminderTestOwner({ ...env, APP_ENV } as typeof env, "owner"), false);
    for (const setting of ["STAGING_REMINDER_TEST_OWNER_USER_ID", "STAGING_REMINDER_TEST_CAP_KOBO"]) {
      assert.throws(() => readEnv({ DATABASE_URL: source.DATABASE_URL, APP_ENV, [setting]: "1" }), /APP_ENV|STAGING_/);
    }
  }
});
