// The one staging reminder from the signed webhook to the provider call, on the real server, worker, reminder wake and
// send guard. Only the last step, the call to Meta, is replaced. Nothing leaves the process.
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import test, { mock } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { mockConversationPlanner } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { NEO_REGISTRATION_DOMAIN, NEO_REGISTRATION_EVENTS, NEO_REGISTRATION_TURN } from "../../../whatsapp/neo-registration/src/registration";
import { checkDeliveryRecords } from "../scripts/staging-readiness";
import { signInPhoneProof } from "../src/commerce/owner-session";
import { createUser } from "../src/commerce/commerce";
import { signInRequest } from "../src/commerce/whatsapp-sign-in";
import { createAppServer } from "../src/entry/dev-server";
import { stagingReminderDelivery } from "../src/entry/reminder-delivery";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { enqueueOutboxCommand, ProviderResponseError, receiveInboxEvent, replayOutboxCommand } from "../src/shared/durable-queue";
import { readEnv } from "../src/shared/env";
import { ownerTestDecision } from "../src/shared/notifications/owner-test";
import { createPrivacyDeletionRequest, privacyFulfilmentTasksForRequest, recordPrivacyProviderFulfilmentEvidence, reviewPrivacyRequest } from "../src/shared/privacy";
import type { UploadStorage } from "../src/shared/uploads";
import type { WhatsAppOutboundMessage } from "../src/shared/whatsapp-contracts";
import { createMetaWhatsAppProviderFromEnv } from "../src/shared/whatsapp-provider";
import { configuredStagingWhatsAppRoute } from "../src/shared/whatsapp-routing";
import { certifyPropertyRoute } from "./property-certification-fixture";

const owner = "+2348100101297";
const other = "+2348100101298";
const ask = "Remind me in two minutes to call my mum.";
const CAP = 5;
const source = {
  ...Object.fromEntries(["PAYMENT", "LOGISTICS", "AI", "IDENTITY", "NIN", "UPLOAD"].map((name) => [`MOCK_${name}_PROVIDER`, "true"])),
  APP_ENV: "staging", STAGING_PERSONAL_ITEMS_ENABLED: "true", STAGING_OPEN_ACCESS_ENABLED: "true", STAGING_PRIVATE_TURNS_ENABLED: "true",
  NEO_TASK_WAKE_PRODUCTION_ENABLED: "true", NEO_WHATSAPP_ACCOUNT_TIMEZONE: "Africa/Lagos",
  APP_URL: "https://stage.example.test", DATABASE_URL: "postgresql://localhost:5549/staging_fixture",
  AUTH_SESSION_SECRET: "synthetic-session-secret-for-testing", PROVIDER_CERTIFICATION_ENVIRONMENT: "staging-test",
  PRODUCTION_FORBIDDEN_DB_HOSTS: "db.production.example.test", PRODUCTION_FORBIDDEN_HOSTS: "production.example.test",
  PRODUCTION_FORBIDDEN_STORAGE_BUCKETS: "production-fixtures", PRODUCTION_FORBIDDEN_WABA_IDS: "10001", PRODUCTION_FORBIDDEN_PHONE_NUMBER_IDS: "20001",
  STAGING_ALLOWED_RECIPIENT_PHONES: "", CLOSED_BETA_PHONE_NUMBERS: "", PUBLIC_WHATSAPP_PHONE_NUMBER: "+2348000000011",
  CLOSED_BETA_PROVIDER_WRITES_ENABLED: "true", AUTOMATED_COMMERCE_WRITES_ENABLED: "true", PAYSTACK_SECRET_KEY: "sk_test_synthetic_fixture",
  MOCK_WHATSAPP_PROVIDER: "false", META_APP_SECRET: "synthetic-app-secret", META_WHATSAPP_WEBHOOK_VERIFY_TOKEN: "synthetic-verify-token",
  META_CREDENTIAL_VERSION: "meta-staging-fixture", META_WHATSAPP_ACCESS_TOKEN: "synthetic-access-token",
  META_WHATSAPP_PHONE_NUMBER_ID: "30001", META_WHATSAPP_BUSINESS_ACCOUNT_ID: "40001",
};
/** The offline planner does not know this request by its words, as the real one does. */
const planner: typeof mockConversationPlanner = { ...mockConversationPlanner, plan: (input) => /^delete my neo data$/i.test(input.body ?? "")
  ? { intent: "privacy_request", roleContext: "buyer", confidence: 1, replyMode: "text", action: "none", selectionIndex: 0, needsClarification: false, clarificationQuestion: "", language: "en-NG", reason: "fixture" }
  : POINTING[input.body ?? ""] ? { ...mockConversationPlanner.plan(input), purpose: "existing_activity",
    activity: { kind: "any", name: "", position: 0, day: "none", ...POINTING[input.body!] } } as unknown as ReturnType<typeof mockConversationPlanner.plan>
  : mockConversationPlanner.plan(input) };
/** What the real planner would say these words point at, for the replies that can follow what a conversation is about. */
const POINTING: Record<string, object> = {
  "Pause that one": { operation: "pause", reference: "focus" }, "pause it": { operation: "pause", reference: "none", kind: "reminder" },
  "What about that one?": { operation: "show", reference: "none", kind: "reminder" },
  "cancel that one": { operation: "cancel", reference: "recent", day: "today", kind: "reminder" },
  "Show that one": { operation: "show", reference: "recent", day: "today" }, "the first one": { operation: "pause", reference: "ordinal", position: 1 },
  "Pause call my mum": { operation: "pause", reference: "named", kind: "reminder", name: "call my mum" } };
const settings = (named: string | null = owner) => readEnv({ ...source, STAGING_REMINDER_SENDS: named ? `1:${named}` : "" });
const route = configuredStagingWhatsAppRoute(settings());

/** A tap names the message its button is on, as WhatsApp does. */
type Input = string | { id: string; title: string; on: string };
/** Every staging number Neo has: shopping, Homes and a registration programme. */
const addresses = { commerce: source.META_WHATSAPP_PHONE_NUMBER_ID, homes: "30003", registration: "30002" };
type Extra = { quoted?: string; at?: number; id?: string; to?: keyof typeof addresses };
type Out = WhatsAppOutboundMessage & { wamid: string };

async function open(db: AppDatabase, { cents = "0.67", confidence = "verified" }: { cents?: string | null; confidence?: string; behind?: number } = {}) {
  const today = new Date().toISOString().slice(0, 10);
  /** A newer price, in US cents. */
  const priced = (minor: string, daysAgo: number) => db.execute(`INSERT INTO neo_cost_rates (id, provider, product, model, operation, market, category, unit, currency, effective_at,
      tiers, monthly_free_units, source_url, verified_on, confidence)
    VALUES ($1,'meta','whatsapp','','send','NG','service','message','USD',now() - $5 * interval '1 day',$2::jsonb,1000,'https://pricing.example.test/rates',$3,$4)`,
  [randomUUID(), JSON.stringify([{ from: "0", minorPerUnit: minor }]), today, confidence, daysAgo]);
  if (cents) await priced(cents, 2);
  await db.execute(`INSERT INTO neo_cost_fx_rates (id,currency,effective_on,ngn_minor_per_minor,source_url,verified_on,confidence)
    VALUES ($1,'USD',current_date - 1,'1500','https://pricing.example.test/fx',$2,$3)`, [randomUUID(), today, confidence]);
  const manager = await createUser(db, { phoneNumber: "+2348014700020", roles: ["merchant_owner"] });
  const academy = await createNeoWorkspace(db, { actorUserId: manager.id, name: "Test Academy", environment: "staging" });
  const sent: Out[] = [];
  /** What Meta does with the next message: nothing special, or this. */
  let fail: ((message: WhatsAppOutboundMessage) => Error | undefined) | undefined;
  let app: { close: () => Promise<void>; port: number } | undefined;
  let reminding = true;
  async function start(named: string | null = owner) {
    reminding = named !== null;
    const { schemaVersion: _, operationalProfile: { displayAddress, ...profile }, accountId, addressId, channel: _c, provider: _p, ...commerce } = route;
    const number = { ...commerce, ...profile, businessAccountId: accountId };
    const env = { ...settings(named), HOMES_ENABLED: true, WHATSAPP_ROUTE_ACCESS_TOKENS: JSON.stringify({ [profile.credentialProfileId]: "synthetic-route-token" }),
      WHATSAPP_NUMBER_ROUTES: JSON.stringify([
        { ...number, phoneNumberId: addressId, displayPhoneNumber: displayAddress },
        { ...number, routeId: "homes-number", phoneNumberId: addresses.homes, displayPhoneNumber: "+2348019000023", tenantId: "neo-homes", domain: "homes",
          eventContractVersion: "neo-homes-provider-events-v1", turnContractVersion: "neo-homes-whatsapp-turn-v1" },
        { ...number, routeId: "academy-registration", phoneNumberId: addresses.registration, displayPhoneNumber: "+2348019000022", tenantId: academy.id,
          domain: NEO_REGISTRATION_DOMAIN, eventContractVersion: NEO_REGISTRATION_EVENTS, turnContractVersion: NEO_REGISTRATION_TURN },
      ]) };
    const { verifyWebhookSignature, parseInboundWebhook, parseInboundWebhookBatch } = createMetaWhatsAppProviderFromEnv(env);
    const server = createAppServer({ db, env, conversationPlanner: planner, reminderDeliveryPermission: stagingReminderDelivery(env), whatsappProvider: {
      name: "meta", verifyWebhookSignature, parseInboundWebhook, parseInboundWebhookBatch,
      sendMessage(message) {
        const wamid = `wamid.${randomUUID()}`;
        sent.push({ ...message, wamid });
        const error = fail?.(message);
        if (error) throw error;
        return { providerMessageId: wamid };
      },
    } });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    app = { port: (server.address() as { port: number }).port, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
  }
  /** Waits until the worker has nothing left to do at the clock's time. */
  async function settle() {
    for (let quiet = 0, tries = 0; quiet < 3; tries++) {
      assert.ok(tries < 200, "the worker did not finish");
      // More than a second in all: WhatsApp gives whole seconds, so the next message is later than this one.
      mock.timers.tick(600);
      await delay(100);
      const busy = await db.queryOne(`SELECT 1 FROM inbox_events WHERE status IN ('pending', 'retry', 'processing') UNION ALL
        SELECT 1 FROM outbox_commands WHERE status = 'processing' OR status IN ('pending', 'retry') AND next_attempt_at <= $1 AND ($2 OR command_type <> 'neo_notification') UNION ALL
        SELECT 1 FROM neo_task_wake_rules WHERE status = 'active' AND next_due_at <= $1::timestamptz LIMIT 1`, [new Date().toISOString(), reminding]);
      quiet = busy ? 0 : quiet + 1;
    }
  }
  /** A signed WhatsApp message, and everything Neo sent anyone because of it. */
  async function says(phone: string, input: Input, { quoted, at = Date.now(), id = `wamid.${randomUUID()}`, to = "commerce", wait = true }: Extra & { wait?: boolean } = {}) {
    const payload = typeof input === "string" ? { type: "text", text: { body: input } } : { type: "interactive", interactive: { type: "button_reply", button_reply: { id: input.id, title: input.title } } };
    quoted ??= typeof input === "string" ? undefined : input.on;
    const body = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: source.META_WHATSAPP_BUSINESS_ACCOUNT_ID,
      changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { phone_number_id: addresses[to] },
        messages: [{ id, timestamp: String(Math.floor(at / 1000)), from: phone.slice(1), ...(quoted && { context: { id: quoted } }), ...payload }] } }] }] });
    const before = sent.length;
    const response = await fetch(`http://127.0.0.1:${app!.port}/webhooks/whatsapp`, { method: "POST", body,
      headers: { "content-type": "application/json", "x-hub-signature-256": "sha256=" + createHmac("sha256", source.META_APP_SECRET).update(body).digest("hex") } });
    assert.equal(response.status, 200, await response.text());
    if (wait) await settle();
    return { id, out: sent.slice(before) };
  }
  const later = async (minutes: number) => { mock.timers.tick(minutes * 60_000); await settle(); };
  const button = (message: Out | undefined, title: string) => {
    const shown = message?.interactive;
    const found = shown?.type === "button" ? shown.buttons.find((each) => each.title === title)
      : shown?.type === "list" ? shown.sections.flatMap(({ rows }) => rows).find((each) => each.title === title) : undefined;
    assert.ok(found, `${title} on ${message?.body}`);
    return { id: found.id, title, on: message!.wamid };
  };
  /** The request and the tap. */
  async function confirm() {
    const request = await says(owner, ask);
    const [question] = request.out;
    const tap = await says(owner, button(question, "Confirm reminder"));
    return { request, question: question!, tap, saved: tap.out[0]! };
  }
  /** Everything up to the reminder. */
  async function remind() {
    const confirmed = await confirm();
    await later(2);
    const reminder = sent.at(-1)!;
    assert.match(reminder.body!, /^Reminder: call my mum/);
    return { ...confirmed, reminder };
  }
  const lines = async (action = "notification.reminder_test_sent") => (await db.query<{ kept: { step: string; cents: number } }>(
    "SELECT after_snapshot::jsonb AS kept FROM audit_logs WHERE action = $1 ORDER BY created_at, id", [action])).map(({ kept }) => kept);
  const steps = async () => (await lines()).map(({ step }) => step);
  const to = (phone: string) => sent.filter((message) => message.toPhoneNumber === phone);
  async function erase() {
    const user = (await db.queryOne<{ id: string }>("SELECT id FROM users WHERE phone_number = $1", [owner]))!;
    const { request } = await createPrivacyDeletionRequest(db, { userId: user.id, phoneNumber: owner });
    const actor = { actorType: "admin" as const, actorId: "fixture" };
    const review = () => reviewPrivacyRequest(db, { actor, requestId: request.id, status: "completed",
      notes: "Fixture erasure.", executionEnabled: true, uploadStorage: {} as UploadStorage });
    await review();
    // The records WhatsApp itself holds need a person's evidence that they are gone.
    const open = (await privacyFulfilmentTasksForRequest(db, request.id)).find((task) => task.category === "provider_records" && task.status === "blocked");
    if (open) await recordPrivacyProviderFulfilmentEvidence(db, { actor, taskId: open.id, outcome: "deleted", providerReference: "fixture", notes: "Fixture." });
    assert.equal((await review()).status, "completed", JSON.stringify((await privacyFulfilmentTasksForRequest(db, request.id)).filter((task) => task.status !== "completed")));
  }
  const restart = async (named: string | null = owner) => { await app?.close(); await start(named); };
  await start();
  return { db, sent, priced, says, later, settle, button, confirm, remind, steps, lines, to, erase, restart, close: async () => await app?.close(), failing: (next: typeof fail) => { fail = next; } };
}
type Staging = Awaited<ReturnType<typeof open>>;

/** One test on its own database, with the clock an hour behind, or this many minutes, so there is room to move it. */
const journey = (name: string, run: (s: Staging) => Promise<void>, options?: Parameters<typeof open>[1]) => test(name, async () => {
  const db = openTestDatabase();
  let staging: Staging | undefined;
  try {
    await runMigrations(db);
    mock.timers.enable({ apis: ["Date"], now: Date.now() - (options?.behind ?? 60) * 60_000 });
    staging = await open(db, options);
    await run(staging);
    const spent = (await staging.lines()).reduce((sum, { cents }) => sum + cents, 0);
    assert.ok(spent <= CAP, `${spent} cents`);
    assert.ok((await staging.steps()).length <= 4);
    assert.equal(new Set(await staging.steps()).size, (await staging.steps()).length, "each step once");
  } finally {
    await staging?.close();
    mock.timers.reset();
    await db.close();
  }
});

journey("four messages leave: the question, \"Reminder saved\", the reminder and one answer to its button", async (s) => {
  const { question, saved, reminder } = await s.remind();
  assert.match(question.body!, /call my mum/);
  assert.match(saved.body!, /^Reminder saved for/);
  const { out } = await s.says(owner, s.button(reminder, "Done"));
  assert.equal(out.length, 1);
  assert.deepEqual(await s.steps(), ["question", "saved", "reminder", "last"]);
  assert.equal(s.to(owner).length, 4);
  const spent = (await s.lines()).reduce((sum, { cents }) => sum + cents, 0);
  assert.ok(Math.abs(spent - 3.484) < 1e-9, `${spent} US cents`);
  assert.equal((await s.lines("notification.reminder_test_over")).length, 1);
  assert.deepEqual(await s.db.query("SELECT 1 FROM provider_certification_runs"), []);
});

const hello = async (s: Staging, phone = owner) => (await s.says(phone, "Hello")).out.length;
const taskCount = async (s: Staging) => (await s.db.query("SELECT 1 FROM neo_reminders")).length;

journey("nothing before the request is part of the test, and anything else the person says ends it without keeping them waiting", async (s) => {
  assert.equal(await hello(s), 1);
  const signIn = { toPhoneNumber: owner, messageType: "text", body: "Sign in", channelAddress: { routeId: route.routeId, businessAccountId: route.accountId, phoneNumberId: route.addressId },
    commandContext: { commandId: "whatsapp_sign_in:1", idempotencyKey: "whatsapp_sign_in:1", attempt: 1, timeoutMs: 1000, traceId: "1", inReplyTo: { occurredAt: new Date().toISOString() } } } as WhatsAppOutboundMessage;
  assert.equal(await ownerTestDecision(s.db, signIn, owner), "other");
  assert.deepEqual(await s.steps(), [], "a sign-in starts nothing");
  await s.confirm();
  // The setting is emptied and the server restarted. The test is still this person's.
  await s.restart(null);
  assert.equal(await hello(s), 1);
  assert.deepEqual(await s.steps(), ["question", "saved", "last"]);
  for (let i = 0; i < 3; i++) assert.equal(await hello(s), 1, "answered as usual");
  assert.equal((await s.steps()).length, 3, "and no longer paid for by the test");
  await s.restart();
  const before = s.sent.length;
  await s.later(3);
  assert.equal(s.sent.length, before, "a test that ended sends no reminder");
});

journey("a sign-in during the test gets its link, as the last message", async (s) => {
  await s.confirm();
  const signIn = (id: string) => ({ toPhoneNumber: owner, messageType: "text", body: "Sign in", channelAddress: { routeId: route.routeId, businessAccountId: route.accountId, phoneNumberId: route.addressId },
    commandContext: { commandId: id, idempotencyKey: id, attempt: 1, timeoutMs: 1000, traceId: "1", inReplyTo: { occurredAt: new Date().toISOString() } } }) as WhatsAppOutboundMessage;
  assert.equal(await ownerTestDecision(s.db, signIn("whatsapp_sign_in:1"), owner), "other");
  assert.deepEqual(await s.steps(), ["question", "saved", "last"]);
  mock.timers.tick(2000);
  assert.equal(await ownerTestDecision(s.db, signIn("whatsapp_sign_in:2"), owner), "other");
  assert.equal((await s.steps()).length, 3);
});

journey("after the test its buttons and quotes do nothing and get nothing, and nothing grows out of them", async (s) => {
  const { request, question, saved, reminder, tap } = await s.remind();
  const done = s.button(reminder, "Done");
  await s.says(owner, done);
  const questions = async () => (await s.db.query("SELECT 1 FROM platform_pending_confirmations")).length;
  const before = await questions();
  for (const input of [done, s.button(reminder, "Reschedule"), s.button(question, "Confirm reminder"), s.button(question, "Change time")])
    assert.deepEqual((await s.says(owner, input)).out, [], input.title);
  for (const [what, quoted] of Object.entries({ question: question.wamid, saved: saved.wamid, reminder: reminder.wamid, request: request.id, tap: tap.id }))
    assert.deepEqual((await s.says(owner, "Remind me in two hours to call my aunt", { quoted })).out, [], `a quote of the ${what}`);
  assert.equal(await questions(), before, "no question was made");
  // So there is nothing for later words to settle on.
  for (const text of ["Confirm reminder", "Pause my reminder", "Reminder 1", "in five minutes"]) await s.says(owner, text);
  assert.equal(await taskCount(s), 1);
  assert.equal((await s.steps()).length, 4);
  const list = (await s.says(owner, "Show my reminders")).out[0]!;
  assert.doesNotMatch(list.body ?? list.interactive!.body!, /call my mum/, "the test's reminder went with the test");
  // A new one works as usual.
  const fresh = (await s.says(owner, "Remind me in two hours to buy bread")).out[0];
  assert.match((await s.says(owner, s.button(fresh, "Confirm reminder"))).out[0]!.body!, /Reminder saved/);
  assert.equal(await taskCount(s), 2);
  assert.equal((await s.steps()).length, 4);
});

journey("a reminder saved before the test is untouched by it", async (s) => {
  const bread = (await s.says(owner, "Remind me in two hours to buy bread")).out[0];
  await s.says(owner, s.button(bread, "Confirm reminder"));
  assert.deepEqual(await s.steps(), [], "not due within minutes, so no test");
  const { reminder } = await s.remind();
  await s.says(owner, s.button(reminder, "Done"));
  const list = (await s.says(owner, "Show my reminders")).out[0]!;
  const chosen = (await s.says(owner, s.button(list, "Reminder 1"))).out[0]!;
  assert.match(chosen.interactive!.body!, /buy bread/);
  assert.equal((await s.says(owner, s.button(chosen, "Pause reminder"))).out.length, 1);
});

journey("WhatsApp refusing the question's buttons gets no text copy, and an operator replay sends nothing", async (s) => {
  s.failing((message) => message.interactive ? new ProviderResponseError("Rejected", { error: { code: 131009 } }, 400) : undefined);
  await s.says(owner, ask);
  s.failing(undefined);
  assert.equal(s.to(owner).length, 1);
  const failed = (await s.db.queryOne<{ id: string }>("SELECT id FROM outbox_commands WHERE command_type = 'whatsapp_send' AND status = 'dead_letter' ORDER BY created_at LIMIT 1"))!;
  await replayOutboxCommand(s.db, failed.id, { actorType: "admin", actorId: "operator" });
  await s.settle();
  assert.equal(s.to(owner).length, 1);
  assert.deepEqual(await s.steps(), ["question"]);
});

journey("a second \"Confirm reminder\" gets nothing, and \"Cancel\" after it stops the reminder", async (s) => {
  const { question } = await s.confirm();
  assert.deepEqual((await s.says(owner, s.button(question, "Confirm reminder"))).out, []);
  assert.deepEqual(await s.steps(), ["question", "saved"]);
  const { out } = await s.says(owner, s.button(question, "Cancel"));
  assert.equal(out.length, 1);
  await s.later(2);
  assert.deepEqual(await s.steps(), ["question", "saved", "last"]);
});

journey("asking for the reminders during the test ends it with a plain answer, because its reminder is no longer going anywhere", async (s) => {
  await s.confirm();
  const { out } = await s.says(owner, "Show my reminders");
  assert.match(out[0]!.body!, /^No reminders here/);
  assert.ok(!out[0]!.interactive);
  assert.deepEqual(await s.steps(), ["question", "saved", "last"]);
  assert.equal((await s.says(owner, "Show my reminders")).out.length, 1, "the test is over, so this is ordinary");
});

journey("\"Change time\" ends the test, and the new time leads nowhere", async (s) => {
  const question = (await s.says(owner, ask)).out[0];
  assert.deepEqual((await s.says(owner, s.button(question, "Change time"))).out, []);
  await s.says(owner, "in five minutes");
  await s.says(owner, "Confirm reminder");
  assert.equal(await taskCount(s), 0);
  await s.later(6);
  assert.deepEqual(await s.steps(), ["question"]);
});

journey("typing \"Confirm reminder\" saves it but never sends it, because words prove nothing about having seen the question", async (s) => {
  await s.says(owner, ask);
  await s.says(owner, "Confirm reminder");
  assert.equal(await taskCount(s), 1);
  const before = s.sent.length;
  await s.later(3);
  assert.equal(s.sent.length, before);
  assert.deepEqual(await s.steps(), ["question", "last"]);
});

journey("a confirmation typed before the question left, arriving after it, sends nothing", async (s) => {
  const typed = Date.now();
  await s.says(owner, ask);
  await s.says(owner, "Confirm reminder", { at: typed + 1000 });
  const before = s.sent.length;
  await s.later(3);
  assert.equal(s.sent.length, before);
  assert.ok(!(await s.steps()).includes("reminder"));
});

for (const [what, stop] of [["STOP", async (s: Staging) => { await s.says(owner, "STOP"); }],
  ["\"Cancel my reminder\"", async (s: Staging) => { await s.says(owner, "Cancel my reminder"); }],
  ["an erasure", async (s: Staging) => { await s.erase(); }],
  ["an emptied setting", async (s: Staging) => { await s.restart(null); }]] as const)
  journey(`${what} before the reminder is due stops it`, async (s) => {
    await s.confirm();
    await stop(s);
    const before = s.sent.length;
    await s.later(3);
    assert.equal(s.sent.length, before);
    assert.ok(!(await s.steps()).includes("reminder"));
  });

journey("\"Cancel\" on the question is answered and saves nothing", async (s) => {
  const question = (await s.says(owner, ask)).out[0];
  const { out } = await s.says(owner, s.button(question, "Cancel"));
  assert.match(out[0]!.body!, /cancelled/i);
  assert.equal(await taskCount(s), 0);
  await s.later(3);
  assert.deepEqual(await s.steps(), ["question", "saved"]);
});

journey("STOP that quotes the reminder after the test is obeyed without an answer", async (s) => {
  const { reminder } = await s.remind();
  await s.says(owner, s.button(reminder, "Done"));
  assert.deepEqual((await s.says(owner, "STOP", { quoted: reminder.wamid })).out, []);
  assert.deepEqual(await s.db.query("SELECT opted_out FROM neo_notification_preferences"), [{ opted_out: true }]);
});

journey("a request to delete data is answered during the test and can be confirmed after it", async (s) => {
  await s.confirm();
  const { out } = await s.says(owner, "Delete my Neo data");
  assert.equal(out.length, 1);
  assert.deepEqual(await s.steps(), ["question", "saved", "last"]);
  assert.equal((await s.says(owner, s.button(out[0], "Confirm request"))).out.length, 1, "its own button is a new request");
  assert.equal((await s.db.query("SELECT 1 FROM privacy_requests")).length, 1);
});

journey("a reminder whose send timed out is never sent again, and a quote nobody can place gets nothing while its id is unknown", async (s) => {
  await s.confirm();
  s.failing((message) => message.body?.startsWith("Reminder: ") ? Object.assign(new Error("The operation timed out."), { name: "TimeoutError" }) : undefined);
  await s.later(2);
  s.failing(undefined);
  const reminder = s.sent.at(-1)!;
  assert.match(reminder.body!, /^Reminder: /);
  await s.restart();
  await s.later(2);
  assert.equal(s.to(owner).length, 3, "sent once");
  // The button proves it arrived. Its id was never learned.
  assert.equal((await s.says(owner, s.button(reminder, "Done"))).out.length, 1);
  assert.deepEqual((await s.says(owner, "OK", { quoted: reminder.wamid })).out, []);
  assert.equal(await hello(s), 1);
  assert.equal((await s.says(other, "Hello", { quoted: "wamid.unknown" })).out.length, 1, "somebody else's is answered");
  assert.equal((await s.steps()).length, 4);
});

journey("a restart between each step changes nothing, and a second delivery of any message does nothing", async (s) => {
  const request = await s.says(owner, ask);
  await s.restart();
  const confirm = s.button(request.out[0], "Confirm reminder");
  const tap = await s.says(owner, confirm);
  await s.restart();
  await s.later(2);
  const reminder = s.sent.at(-1)!;
  await s.restart();
  const done = s.button(reminder, "Done");
  const answer = await s.says(owner, done);
  assert.equal(s.to(owner).length, 4);
  for (const [input, { id }] of [[ask, request], [confirm, tap], [done, answer]] as const) assert.deepEqual((await s.says(owner, input, { id })).out, []);
  assert.equal(s.to(owner).length, 4);
});

journey("messages and taps arriving together cannot add a fifth message", async (s) => {
  const { reminder } = await s.remind();
  const done = s.button(reminder, "Done");
  await Promise.all(["Hello", done, "What is the weather?", done, "Show my reminders", done].map((input) => s.says(owner, input, { wait: false })));
  await s.settle();
  assert.equal(s.to(owner).length, 4);
  assert.deepEqual(await s.steps(), ["question", "saved", "reminder", "last"]);
});

journey("the test ends by itself after ten minutes, and its question cannot be used after that", async (s) => {
  const question = (await s.says(owner, ask)).out[0];
  await s.later(11);
  assert.equal(await hello(s), 1);
  assert.deepEqual((await s.says(owner, s.button(question, "Confirm reminder"))).out, []);
  await s.says(owner, "Confirm reminder");
  assert.equal(await taskCount(s), 0);
  assert.equal((await s.says(owner, ask)).out.length, 1, "a second request is an ordinary one");
  assert.deepEqual(await s.steps(), ["question"]);
});

journey("something written during the test that arrives after it gets no answer", async (s) => {
  const { reminder } = await s.remind();
  const at = Date.now();
  await s.says(owner, s.button(reminder, "Done"));
  await s.later(1);
  assert.deepEqual((await s.says(owner, "What is the weather?", { at })).out, []);
  assert.equal(await hello(s), 1);
});

journey("without a price no test begins, no delivery is promised and nobody is held", async (s) => {
  const question = (await s.says(owner, ask)).out[0]!;
  assert.match(question.interactive!.body!, /delivery is unavailable/);
  await s.says(owner, s.button(question, "Confirm reminder"));
  const before = s.sent.length;
  await s.later(3);
  assert.equal(s.sent.length, before);
  assert.equal(await hello(s), 1);
  assert.deepEqual(await s.steps(), []);
}, { cents: null });

journey("nobody else is part of it, before, during or after", async (s) => {
  const theirs = (await s.says(other, ask)).out[0]!;
  assert.match(theirs.interactive!.body!, /delivery is unavailable/);
  const { question, reminder } = await s.remind();
  for (const quoted of [undefined, question.wamid, reminder.wamid]) assert.equal((await s.says(other, "Hello", { quoted })).out.length, 1, "during");
  assert.deepEqual(await s.steps(), ["question", "saved", "reminder"], "theirs neither cost nor end it");
  await s.says(owner, s.button(reminder, "Done"));
  for (const quoted of [undefined, question.wamid, reminder.wamid]) assert.equal((await s.says(other, "Hello", { quoted })).out.length, 1, "after");
  // Erased, with the setting still there: it is still known whose test it was.
  await s.erase();
  assert.equal((await s.says(other, "Hello", { quoted: "wamid.unknown" })).out.length, 1, "after the erasure");
  assert.equal(await hello(s, other), 1);
  assert.deepEqual((await s.says(owner, "OK", { quoted: reminder.wamid })).out, [], "the person's own quote is still known");
});

/** A reply already claimed by a worker, in the shape each staging number's queue gives it. */
async function claimed(s: Staging, domain: "commerce" | "homes" | "neo-registration", phone = owner) {
  const at = new Date().toISOString();
  const routeId = domain === "commerce" ? route.routeId : `${domain}-number`;
  const eventId = `wamid.${randomUUID()}`;
  const { event } = await receiveInboxEvent(s.db, { tenantId: domain === "homes" ? "neo-homes" : "neo", domain, provider: "meta", eventType: "whatsapp_message", providerEventId: `${routeId}:${eventId}`,
    conversationKey: `${routeId}:${phone}`, occurredAt: at, now: at, payload: { eventId, body: "Hello", fromPhoneNumber: phone, occurredAt: at }, completed: { outcome: "processed", result: {} } });
  const registration = domain === "neo-registration";
  const key = registration ? `neo-registration-reply:${event.id}` : `${event.id}:whatsapp_response:0`;
  const { command } = await enqueueOutboxCommand(s.db, { tenantId: event.tenantId, domain, commandContractVersion: "fixture-v1", commandType: "whatsapp_send",
    aggregateType: registration ? "neo_registration_delivery" : "conversation", aggregateId: registration ? key : `${routeId}:${phone}`,
    payload: registration ? { kind: "help", sourceId: event.id, toPhoneNumber: phone } : { message: { toPhoneNumber: phone, messageType: "text" } },
    idempotencyKey: key, orderingSequence: 0, provider: "meta", traceId: randomUUID().replaceAll("-", ""), now: at } as never);
  await s.db.execute("UPDATE outbox_commands SET status = 'completed' WHERE id = $1", [command.id]);
  return { toPhoneNumber: phone, messageType: "text", body: "Reply", channelAddress: { routeId, businessAccountId: route.accountId, phoneNumberId: domain },
    commandContext: { commandId: command.id, idempotencyKey: key, attempt: 1, timeoutMs: 1000, traceId: command.traceId } } as WhatsAppOutboundMessage;
}
const numbers = ["commerce", "homes", "neo-registration"] as const;

journey("a Homes answer counts as the one last message too, and answers from both numbers leave together as one", async (s) => {
  await s.confirm();
  const replies = await Promise.all((["commerce", "homes"] as const).map((domain) => claimed(s, domain)));
  const decided = await Promise.all([...replies, ...replies].map((message) => ownerTestDecision(s.db, message, owner)));
  assert.equal(decided.filter((decision) => decision === "other").length, 1);
  assert.deepEqual(await s.steps(), ["question", "saved", "last"]);
});

for (const certified of [false, true])
  journey(`after an erasure and an emptied setting nothing of the test gets out${certified ? ", even with a certification on record" : ""}`, async (s) => {
    const { request, question, saved, reminder, tap } = await s.remind();
    const waiting = await Promise.all(numbers.map((domain) => claimed(s, domain)));
    const theirs = await Promise.all(numbers.map((domain) => claimed(s, domain, other)));
    await s.says(owner, s.button(reminder, "Done"));
    if (certified) await certifyPropertyRoute(s.db, settings(null), route, "meta", new Date().toISOString());
    await s.erase();
    await s.restart(null);
    assert.doesNotMatch(JSON.stringify(await s.db.query("SELECT * FROM audit_logs WHERE entity_type = 'neo_reminder_test'")), /8100101297|mum|wamid/, "the lines name nobody");
    for (const message of waiting) assert.equal(await ownerTestDecision(s.db, message, null), "refused", `still waiting on ${message.channelAddress!.routeId}`);
    for (const message of theirs) assert.equal(await ownerTestDecision(s.db, message, null), "other", "another person's");
    const before = s.sent.length;
    for (const input of [s.button(reminder, "Done"), s.button(reminder, "Snooze 15 mins"), s.button(question, "Confirm reminder")]) await s.says(owner, input);
    for (const quoted of [question.wamid, saved.wamid, request.id, tap.id]) await s.says(owner, "OK", { quoted });
    for (const [input, { id }] of [[ask, request], [s.button(question, "Confirm reminder"), tap]] as const) await s.says(owner, input, { id });
    await s.later(3);
    assert.equal(s.sent.length, before);
    // Something new is an ordinary request from somebody new, and nobody else is held.
    assert.equal(await hello(s), 1);
    assert.equal(await hello(s, other), 1);
    assert.equal((await s.steps()).length, 4);
  });

journey("after an erasure, while the setting is still there, what the person sent during the test and arrives late gets no answer, and nobody else is affected", async (s) => {
  const { reminder } = await s.remind();
  const at = Date.now();
  await s.says(owner, s.button(reminder, "Done"));
  await s.erase();
  await s.restart();
  await s.later(1);
  for (const input of ["What is the weather?", "Show my reminders", ask]) assert.deepEqual((await s.says(owner, input, { at })).out, [], input);
  assert.equal((await s.says(other, "What is the weather?", { at })).out.length, 1, "somebody else's message of the same moment");
  assert.equal((await s.says(other, "OK", { at, quoted: "wamid.unknown" })).out.length, 1);
  assert.equal(await hello(s), 1, "written after the test");
  assert.deepEqual(await s.steps(), ["question", "saved", "reminder", "last"]);
});

// Erasure deletes the reminder's WhatsApp id, and nothing else is kept to know it by. This is the one reply of the test
// known to get out, so it is the reason to hold activation. See docs/RUNBOOK.md, "Known limits".
journey("KNOWN LIMIT: after an erasure and an emptied setting, words quoting the reminder are answered as a new request", async (s) => {
  const { reminder } = await s.remind();
  await s.says(owner, s.button(reminder, "Done"));
  await s.erase();
  assert.deepEqual((await s.says(owner, "OK", { quoted: reminder.wamid })).out, [], "held while the setting is there");
  await s.restart(null);
  assert.equal((await s.says(owner, "OK", { quoted: reminder.wamid })).out.length, 1);
  assert.equal((await s.steps()).length, 4, "at its own cost, outside the test's");
});

/** What left for the person from each number, and what the test paid for. */
async function account(s: Staging) {
  const from = (address: string) => s.to(owner).filter((message) => message.channelAddress!.phoneNumberId === address).length;
  return { commerce: from(addresses.commerce), homes: from(addresses.homes), registration: from(addresses.registration),
    cents: Number((await s.lines()).reduce((sum, { cents }) => sum + cents, 0).toFixed(3)) };
}
const everywhere = ["commerce", "homes", "registration"] as const;

journey("review finding 1: a registration answer never leaves during the test, and no number answers a quote of it", async (s) => {
  const { question, saved, reminder } = await s.remind();
  assert.deepEqual((await s.says(owner, "academy", { to: "registration" })).out, []);
  assert.deepEqual(await account(s), { commerce: 3, homes: 0, registration: 0, cents: 2.613 });
  for (const to of everywhere) for (const quoted of [question.wamid, saved.wamid, reminder.wamid])
    if (to !== "registration") assert.deepEqual((await s.says(owner, "OK", { to, quoted })).out, [], `on ${to}`);
  assert.deepEqual(await account(s), { commerce: 3, homes: 0, registration: 0, cents: 2.613 });
  // The test is over, so every number serves the person as usual again.
  assert.equal((await s.says(owner, "academy", { to: "registration" })).out.length, 1);
  assert.equal(await hello(s), 1);
  assert.deepEqual(await account(s), { commerce: 4, homes: 0, registration: 1, cents: 2.613 });
});

journey("review finding 1: a last answer from the Homes number is the fourth and final message, however often it is quoted", async (s) => {
  await s.remind();
  const { out: [last] } = await s.says(owner, "Hello", { to: "homes" });
  assert.deepEqual(await account(s), { commerce: 3, homes: 1, registration: 0, cents: 3.484 });
  for (let i = 0; i < 4; i++) await s.says(owner, "Hello", { to: i % 2 ? "commerce" : "homes", quoted: last!.wamid });
  assert.deepEqual(await account(s), { commerce: 3, homes: 1, registration: 0, cents: 3.484 });
});

journey("review finding 2: naming somebody else after an erasure touches nothing of theirs, and frees nothing of the test", async (s) => {
  const { request, question, saved, reminder } = await s.remind();
  const at = Date.now();
  const theirs = (await s.says(other, "Remind me in 30 minutes to buy milk.")).out[0];
  const [waiting, theirReply] = [await claimed(s, "commerce"), await claimed(s, "commerce", other)];
  await s.says(owner, s.button(reminder, "Done"));
  await s.erase();
  await s.restart(other);
  assert.equal(await ownerTestDecision(s.db, waiting, other), "refused", "a reply still waiting from the test");
  assert.equal(await ownerTestDecision(s.db, theirReply, other), "other");
  const before = await account(s);
  for (const quoted of [question.wamid, saved.wamid, request.id]) assert.deepEqual((await s.says(owner, "OK", { quoted })).out, []);
  assert.deepEqual(await account(s), before);
  assert.equal((await s.says(other, "OK", { quoted: "wamid.unknown" })).out.length, 1);
  assert.equal((await s.says(other, "What is the weather?", { at })).out.length, 1, "late, and answered");
  const pending = () => s.db.query("SELECT status FROM platform_pending_confirmations WHERE domain = 'reminder-chat' AND displayed_summary LIKE '%milk%'");
  assert.deepEqual(await pending(), [{ status: "awaiting_confirmation" }]);
  assert.match((await s.says(other, s.button(theirs, "Confirm reminder"))).out[0]!.body!, /^Reminder saved/);
  assert.deepEqual(await pending(), [{ status: "completed" }]);
});

journey("review finding 5: a price rise during the test does not hold back a sign-in link", async (s) => {
  await s.confirm();
  await s.priced("2", 1);
  const { out } = await s.says(owner, "Sign in to Neo: " + signInRequest(source.AUTH_SESSION_SECRET, route, "personal_item_owner",
    signInPhoneProof(source.AUTH_SESSION_SECRET, owner), randomUUID(), Date.now()));
  assert.equal(out.length, 1);
  assert.equal((await s.db.query("SELECT 1 FROM commerce_web_challenges")).length, 1);
  assert.deepEqual(await s.steps(), ["question", "saved", "last"]);
  assert.deepEqual(await account(s), { commerce: 3, homes: 0, registration: 0, cents: 4.342 });
}, { behind: 1 });

for (const said of ["Cancel my reminder", "Hello"]) journey(`review finding 7: "${said}" before the reminder is due is answered, and the reminder is really cancelled`, async (s) => {
  await s.confirm();
  const { out } = await s.says(owner, said);
  assert.equal(out.length, 1);
  const state = () => s.db.query(`SELECT t.state, w.status FROM neo_reminders r JOIN neo_tasks t ON t.id = r.task_id JOIN neo_task_wake_rules w ON w.task_id = t.id`);
  const [now] = await state() as { state: string; status: string }[];
  assert.equal(now!.state, "cancelled");
  assert.notEqual(now!.status, "active");
  await s.later(3);
  assert.deepEqual(await state(), [now]);
  assert.deepEqual(await account(s), { commerce: 3, homes: 0, registration: 0, cents: 2.613 });
});

journey("review finding 8: an estimated price is no price: readiness fails and no test begins", async (s) => {
  assert.deepEqual((await checkDeliveryRecords(s.db, settings(), "reminder")).filter(({ ok }) => !ok).map(({ id }) => id), ["reminder-cost"]);
  const question = (await s.says(owner, ask)).out[0]!;
  assert.match(question.interactive!.body!, /delivery is unavailable/);
  await s.says(owner, s.button(question, "Confirm reminder"));
  await s.later(3);
  assert.deepEqual(await s.steps(), []);
  assert.ok(!s.sent.some(({ body }) => body?.startsWith("Reminder: ")));
}, { confidence: "estimated" });

// Words alone can settle on a reminder once replies keep what a conversation is about (docs/conversation-focus.md).
for (const sent of [true, false]) journey(`words that only point at the test's reminder open nothing about it, ${sent ? "after it was sent" : "before it is due"}`, async (s) => {
  if (sent) await s.remind(); else await s.confirm();
  const questions = async () => (await s.db.query("SELECT 1 FROM platform_pending_confirmations WHERE domain = 'reminder-chat'")).length;
  const before = await questions();
  for (const words of Object.keys(POINTING)) {
    const { out } = await s.says(owner, words);
    for (const reply of out) assert.doesNotMatch(JSON.stringify(reply), /rt:|call my mum/, words);
  }
  assert.equal(await questions(), before);
  assert.deepEqual(await s.steps(), sent ? ["question", "saved", "reminder", "last"] : ["question", "saved", "last"]);
  const reminders = s.sent.filter(({ body }) => body?.startsWith("Reminder: ")).length;
  await s.later(3);
  assert.equal(s.sent.filter(({ body }) => body?.startsWith("Reminder: ")).length, reminders);
});
