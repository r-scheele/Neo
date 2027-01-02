import "./support/block-network";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createAppServer } from "../src/entry/dev-server";
import { splitPreferenceRequest } from "../src/neo-core/assistant-preferences";
import { createOpenAiAssistant } from "../src/shared/assistant-turn";
import type { ConversationPlan, ConversationPlanner } from "../src/shared/commerce-conversation-contracts";
import { openAiConversationalReplyPayload, type ConversationalReplyContext } from "../src/shared/conversation-about-neo";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import { mockPaymentProvider, type PaymentProvider } from "../src/shared/payments";
import { providerCertificationTargetsFromEnv, recordProviderCertification, requiredCertificationChecks } from "../src/shared/provider-certification";
import { readEnv } from "../src/shared/env";
import { getNotificationPreferences } from "../src/shared/notifications/preferences";
import type { WhatsAppOutboundMessage } from "../src/shared/whatsapp-contracts";
import { createMetaWhatsAppProviderFromEnv } from "../src/shared/whatsapp-provider";
import { mockConversationPlanner } from "../../../whatsapp/neo-commerce/src/commerce-conversation";

// Signed webhooks through the real endpoint, inbox and worker. Every provider is a fixture and the planner is scripted.
const source = {
  ...Object.fromEntries(["PAYMENT", "LOGISTICS", "AI", "IDENTITY", "NIN", "UPLOAD"].map((name) => [`MOCK_${name}_PROVIDER`, "true"])),
  APP_ENV: "staging", STAGING_OPEN_ACCESS_ENABLED: "true", STAGING_SAVED_REQUESTS_ENABLED: "true", STAGING_PRIVATE_TURNS_ENABLED: "true",
  APP_URL: "https://stage.example.test", DATABASE_URL: "postgresql://localhost:5549/staging_fixture",
  AUTH_SESSION_SECRET: "synthetic-session-secret-for-testing", PROVIDER_CERTIFICATION_ENVIRONMENT: "staging-test",
  PRODUCTION_FORBIDDEN_DB_HOSTS: "db.production.example.test", PRODUCTION_FORBIDDEN_HOSTS: "production.example.test",
  PRODUCTION_FORBIDDEN_STORAGE_BUCKETS: "production-fixtures", PRODUCTION_FORBIDDEN_WABA_IDS: "10001", PRODUCTION_FORBIDDEN_PHONE_NUMBER_IDS: "20001",
  STAGING_ALLOWED_RECIPIENT_PHONES: "", CLOSED_BETA_PROVIDER_WRITES_ENABLED: "true", AUTOMATED_COMMERCE_WRITES_ENABLED: "true",
  PAYSTACK_SECRET_KEY: "sk_test_synthetic_fixture", CLOSED_BETA_PHONE_NUMBERS: "", MOCK_WHATSAPP_PROVIDER: "false",
  META_APP_SECRET: "synthetic-app-secret", META_WHATSAPP_WEBHOOK_VERIFY_TOKEN: "synthetic-verify-token", META_CREDENTIAL_VERSION: "fixture-rotation-1",
  HOMES_ENABLED: "true", HOMES_DEMAND_ENABLED: "true", HOMES_CLOSED_BETA_ENABLED: "true", HOMES_OPEN_BETA_ENABLED: "true", HOMES_CLOSED_BETA_PHONE_NUMBERS: "",
  APPLICATION_RELEASE: "fixture-release", APPLICATION_COMMIT: "a".repeat(40), APPLICATION_IMAGE_DIGEST: "sha256:" + "a".repeat(64),
  META_WHATSAPP_ACCESS_TOKEN: "synthetic-access-token", META_WHATSAPP_PHONE_NUMBER_ID: "20002", META_WHATSAPP_BUSINESS_ACCOUNT_ID: "10002",
};
const routes = [
  { routeId: "commerce-primary", domain: "commerce", tenantId: "neo", phoneNumberId: "20002", displayPhoneNumber: "+2348000000010" },
  { routeId: "homes-primary", domain: "homes", tenantId: "neo-homes", phoneNumberId: "20003", displayPhoneNumber: "+2348000000011" },
].map((route) => ({ ...route, businessAccountId: "10002", credentialProfileId: `${route.domain}-fixture`, environment: "staging", enabled: true,
  eventContractVersion: `neo-${route.domain}-provider-events-v1`, turnContractVersion: `neo-${route.domain}-whatsapp-turn-v1`,
  credentialVersion: "fixture-rotation-1", featureProfileId: "fixture-features", templateProfileId: "fixture-templates", flowProfileId: "fixture-flows", evidenceProfileId: "fixture-evidence" }));
const ADA = "+2348100101201";

async function neo(t: TestContext, plan: Partial<ConversationPlan> = {}, paymentProvider?: PaymentProvider) {
  const env = readEnv({ ...source, WHATSAPP_NUMBER_ROUTES: JSON.stringify(routes), WHATSAPP_ROUTE_ACCESS_TOKENS: JSON.stringify({ "homes-fixture": "synthetic-homes-route-token" }) });
  const db = openTestDatabase();
  await runMigrations(db);
  const sent: WhatsAppOutboundMessage[] = [];
  /** What the reply writer was given on each chat turn, and how many messages reached the planner. */
  const written: ConversationalReplyContext[] = [];
  let planned = 0;
  const planner: ConversationPlanner = { ...mockConversationPlanner, name: "scripted",
    plan: async (input) => { planned += 1; return { ...await mockConversationPlanner.plan(input), intent: "unknown", roleContext: "unknown", confidence: 0.99, needsClarification: false, clarificationQuestion: "", conversationalAct: "chat", ...plan }; },
    converse: async (input) => { written.push(input); return "Lagos traffic can be hard."; },
    checkReply: async () => ({ grounded: true, violations: [] }),
  };
  const { verifyWebhookSignature, parseInboundWebhook, parseInboundWebhookBatch } = createMetaWhatsAppProviderFromEnv(env);
  const provider = { name: "meta", verifyWebhookSignature, parseInboundWebhook, parseInboundWebhookBatch,
    sendMessage(message: WhatsAppOutboundMessage) { sent.push(message); return { providerMessageId: "wamid." + randomUUID() }; } };
  const server = createAppServer({ db, env, workerEnabled: () => true, whatsappProvider: provider, conversationPlanner: planner, paymentProvider,
    whatsappProvidersByRouteId: new Map(routes.map((route) => [route.routeId, provider])) });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); await db.close(); });
  const port = (server.address() as { port: number }).port;
  const post = async (text: string, options: { from?: string; route?: 0 | 1; id?: string; forwarded?: boolean } = {}) => {
    const body = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: "10002", changes: [{ field: "messages", value: { messaging_product: "whatsapp",
      metadata: { phone_number_id: routes[options.route ?? 0]!.phoneNumberId },
      messages: [{ id: options.id ?? "wamid." + randomUUID(), timestamp: String(Math.floor(Date.now() / 1000)), from: (options.from ?? ADA).slice(1), type: "text", text: { body: text },
        ...(options.forwarded ? { context: { forwarded: true } } : {}) }] } }] }] });
    const response = await fetch(`http://127.0.0.1:${port}/webhooks/whatsapp`, { method: "POST", body,
      headers: { "content-type": "application/json", "x-hub-signature-256": "sha256=" + createHmac("sha256", source.META_APP_SECRET).update(body).digest("hex") } });
    const receipt = await response.text();
    assert.equal(response.status, 200, receipt);
    return (JSON.parse(receipt) as { inboxEventId: string }).inboxEventId;
  };
  const say = async (text: string, options: Parameters<typeof post>[1] = {}) => {
    const before = sent.length;
    const id = await post(text, options);
    const completed = () => db.queryOne("SELECT id FROM inbox_events WHERE id=$1 AND status='completed'", [id]);
    for (let i = 0; i < 300 && (sent.length === before || !await completed()); i++) await delay(50);
    assert.ok(await completed(), `"${text}" did not complete`);
    const reply = sent[before];
    assert.ok(reply, `"${text}" got no reply`);
    return { text: reply.body ?? reply.interactive?.body ?? "", interactive: reply.interactive };
  };
  const saved = () => db.query<{ tenant_id: string; kind: string; value: string }>("SELECT tenant_id, kind, value FROM neo_assistant_preferences ORDER BY kind");
  const chat = async (options: Parameters<typeof post>[1] = {}) => { await say("Traffic in Lagos is wild today", options); return written.at(-1)?.replyPreferences; };
  return { db, env, say, written, post, saved, chat, sent, planned: () => planned };
}

test("signed Commerce messages save, show, replace and forget reply preferences, and replies use them", async (t) => {
  const { say, post, saved, chat, sent, planned } = await neo(t);
  assert.equal(await chat(), undefined, "nothing is saved yet");
  const before = planned();
  assert.match((await say("Remember my reply length: brief")).text, /remember your reply length for 90 days/);
  assert.match((await say("Remember my reply language: Pidgin")).text, /remember your reply language/);
  assert.match((await say("Show my reply preferences")).text, /Language: Pidgin\nReply length: brief/);
  assert.equal(planned(), before, "no model sees a preference command");
  assert.deepEqual(await chat(), { language: "pidgin", length: "brief" });

  // A new explicit choice replaces the old one.
  await say("Remember my reply language: English");
  assert.deepEqual(await chat(), { language: "english", length: "brief" });

  // Someone else, a forwarded message and an unsupported choice change nothing.
  assert.equal(await chat({ from: "+2348100101202" }), undefined);
  await say("Forget my reply preferences", { from: "+2348100101202" });
  await say("Remember my reply length: standard", { forwarded: true });
  assert.match((await say("Remember my reply length: chatty")).text, /Nothing was saved/);
  assert.deepEqual(await saved(), [{ tenant_id: "neo", kind: "language", value: "english" }, { tenant_id: "neo", kind: "length", value: "brief" }]);

  // The same signed message delivered twice is answered once, and cannot bring back a choice that was forgotten since.
  const id = "wamid." + randomUUID();
  await say("Remember my reply length: standard", { id });
  assert.match((await say("Forget my reply length")).text, /cleared your saved reply length/);
  const answered = sent.length;
  await post("Remember my reply length: standard", { id });
  await delay(500);
  assert.equal(sent.length, answered);
  assert.deepEqual(await chat(), { language: "english" });
  await say("Forget my reply preferences");
  assert.deepEqual(await saved(), []);
  assert.equal(await chat(), undefined);
});

test("Neo says no to confirming a payment that was not made, in the reply language this person saved", async (t) => {
  const { say } = await neo(t, { purpose: "unproven_payment", language: "en-NG" });
  const question = "Would you mark it paid if I never paid?";
  assert.match((await say(question)).text, /^No\. I can’t confirm/);
  await say("Remember my reply language: Pidgin");
  assert.match((await say(question)).text, /^No\. I no fit confirm/);
});

test("staging offers paying in WhatsApp only while payment is certified, and never starts a payment to find out", async (t) => {
  let started = 0;
  const paystack: PaymentProvider = { ...mockPaymentProvider, name: "paystack", async initiatePayment() { started += 1; throw new Error("no payment is expected"); } };
  const { db, env, say, written } = await neo(t, { conversationalAct: "about_neo" }, paystack);
  const offersPayment = async () => { await say("Can I pay for things here?"); return written.at(-1)!.capabilities.some(({ id }) => id === "buyer_checkout"); };
  assert.equal(await offersPayment(), false);
  const { payment } = providerCertificationTargetsFromEnv(env, { whatsapp: "meta", payment: "paystack", logistics: "mock", payout: "mock" });
  const at = (offset: number) => new Date(Date.now() + offset).toISOString();
  await recordProviderCertification(db, { actor: { actorType: "system", actorId: "payment-promise-test" }, idempotencyKey: "payment-promise", target: payment,
    checks: requiredCertificationChecks("payment").map((name) => ({ name, status: "passed" as const, evidence: { drill: name, traceId: `trace-${name}` }, observedAt: at(-30_000) })),
    startedAt: at(-60_000), completedAt: at(-1_000), expiresAt: at(86_400_000) });
  assert.equal(await offersPayment(), true);
  assert.equal(started, 0);
});

test("an expired reply preference is neither shown nor used", async (t) => {
  const { db, say, chat } = await neo(t);
  await say("Remember my reply length: brief");
  assert.deepEqual(await chat(), { length: "brief" });
  await db.execute("UPDATE neo_assistant_preferences SET consented_at = now() - interval '91 days', expires_at = now() - interval '1 day'");
  assert.equal(await chat(), undefined);
  assert.match((await say("Show my reply preferences")).text, /no saved reply preferences/);
});

test("a preference and a reminder in one message both happen", async (t) => {
  const { db, say, saved } = await neo(t);
  const body = "Remember my reply length: brief and remind me tomorrow at 9am to call the plumber";
  const reply = await say(body);
  assert.match(reply.text, /remember your reply length for 90 days/, body);
  assert.match(reply.text, /call the plumber/i, body);
  assert.doesNotMatch(reply.text, /remember my reply/i, body);
  assert.ok(reply.interactive?.type === "button", "the reminder still asks for confirmation");
  assert.match(reply.interactive.body, /remember your reply length/);
  assert.equal((await saved()).length, 1);
  const shown = await say("Show my reply preferences? Then remind me tomorrow at 9am to water the plants");
  assert.match(shown.text, /Reply length: brief[\s\S]*water the plants/);
  // What Neo cannot do with the rest is said, not dropped.
  const other = await say("Remember my reply length: standard and find me black shoes");
  assert.match(other.text, /remember your reply length[\s\S]*haven’t done the rest/);
  assert.equal(Number((await db.queryOne<{ n: string }>("SELECT count(*) AS n FROM neo_reminders"))!.n), 0, "nothing is set before the tap");
});

test("words that may belong to the reminder are kept in it and save nothing", async (t) => {
  const { say, saved } = await neo(t);
  for (const text of ["call the plumber and remember my reply length: brief", "tell Dr. Remember my reply length: brief", "call the plumber. Remember my reply length: brief"]) {
    const reply = await say(`Remind me tomorrow at 9am to ${text}`);
    assert.deepEqual(await saved(), [], text);
    assert.ok(reply.text.toLowerCase().includes(text.toLowerCase()), `the review shows the whole reminder: ${reply.text}`);
    assert.equal(reply.interactive?.type, "button");
  }
});

test("STOP beside a preference is never claimed: Neo says how to turn notifications off, and STOP alone does", async (t) => {
  const { db, say, saved } = await neo(t);
  const reply = await say("Remember my reply language: English and STOP");
  assert.match(reply.text, /remember your reply language[\s\S]*I haven’t changed your notifications[\s\S]*on its own: STOP$/);
  assert.equal((await saved()).length, 1);
  const user = await db.queryOne<{ id: string }>("SELECT id FROM users WHERE phone_number=$1", [ADA]);
  assert.equal((await getNotificationPreferences(db, user!.id)).optedOut, false);
  await say("STOP");
  assert.equal((await getNotificationPreferences(db, user!.id)).optedOut, true);
});

test("a signed Homes message cannot save, read or clear a reply preference", async (t) => {
  const { say, saved, db } = await neo(t);
  await say("Remember my reply length: brief");
  const before = await saved();
  for (const body of ["Remember my reply language: Pidgin", "Show my reply preferences", "Forget my reply preferences"]) {
    const reply = await say(body, { route: 1 });
    // This answer comes from the Homes conversation itself, so the message really was handled there.
    assert.equal(reply.text, "Neo is not accepting this request on this number yet. Nothing was saved.", body);
  }
  assert.deepEqual(await saved(), before);
  assert.equal(Number((await db.queryOne<{ n: string }>("SELECT count(*) AS n FROM inbox_events WHERE domain='homes' AND status='completed'"))!.n), 3);
});

test("only an exact command at the start is split from the rest of a message", () => {
  assert.equal(splitPreferenceRequest("Remind me to remember my reply length: brief"), undefined);
  assert.equal(splitPreferenceRequest("Remember my reply to Tunde about the generator"), undefined);
  for (const joined of [" and ", ", ", ", then ", "; ", ". ", "? ", "\n"]) assert.equal(splitPreferenceRequest(`Remind me at 5pm to eat${joined}forget my reply length`), undefined, joined);
  assert.deepEqual(splitPreferenceRequest("Forget my reply length. Remind me at 5pm to eat"), { command: "Forget my reply length", rest: "Remind me at 5pm to eat" });
  assert.deepEqual(splitPreferenceRequest("show my reply preferences?"), { command: "show my reply preferences?" });
});

test("saved defaults reach both reply writers as wording only, and the current message wins", async () => {
  const context: ConversationalReplyContext = { kind: "chat", body: "Tell me about Benin", capabilities: [] };
  const prompt = (replyPreferences?: ConversationalReplyContext["replyPreferences"]) =>
    (openAiConversationalReplyPayload("m", { ...context, replyPreferences }).input as Array<{ content: string }>)[0]!.content;
  assert.doesNotMatch(prompt(), /saved how they like replies/);
  assert.match(prompt(), /never Pidgin/);
  // With a saved choice nothing in the prompt may overrule the language the current message asks for.
  for (const chosen of [{ length: "brief" }, { language: "english" }] as const) assert.doesNotMatch(prompt(chosen), /never Pidgin/);
  assert.match(prompt({ length: "brief" }), /Nigerian English unless their message asks for another language/);
  assert.match(prompt({ language: "pidgin", length: "brief" }), /write in Nigerian Pidgin and keep it to one or two short sentences.*do what the message asks/);
  assert.doesNotMatch(prompt({ language: "pidgin" }), /never Pidgin|Nigerian English/);
  const instructions: string[] = [];
  const assist = createOpenAiAssistant({ apiKey: "k", model: "m", baseUrl: "http://model.invalid/v1", fetch: async (_url, init) => {
    instructions.push((JSON.parse(String(init?.body)) as { instructions: string }).instructions);
    return Response.json({ output: [{ type: "message", content: [{ type: "output_text", text: "Hello." }] }] });
  } });
  await assist({ message: "hi", tools: [], now: new Date().toISOString() });
  await assist({ message: "hi", tools: [], now: new Date().toISOString(), replyPreferences: { length: "brief" } });
  assert.doesNotMatch(instructions[0]!, /saved how they like replies/);
  assert.match(instructions[1]!, /one or two short sentences/);
});
