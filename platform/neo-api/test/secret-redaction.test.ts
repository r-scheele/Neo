// Synthetic values only. Nothing here is a real credential.
import "./support/block-network";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { createOpenAiConversationPlanner, ingestWhatsAppWebhook } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { redactedConversationHistory } from "../src/shared/conversation-about-neo";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import type { ChannelRoute } from "../src/shared/platform/channel-routing";
import { redactSecrets, redactSecretsDeep } from "../src/shared/secret-redaction";
import type { WhatsAppProvider } from "../src/shared/whatsapp-contracts";
import { mockWhatsAppProvider } from "../src/shared/whatsapp-provider";

const SECRETS: Array<[string, string]> = [
  ["PIN na 4821", "4821"], ["my password is mango", "mango"], ["my CVV is 913", "913"], ["PIN: 1/2/3/4", "1/2/3/4"],
  ["my pin is 4821 abeg help", "4821"], ["PIN for my card is 7305", "7305"], ["4821 is my PIN", "4821"], ["CVV 913", "913"],
  ["my card pin 1 2 3 4", "1 2 3 4"], ["pin mi ni 4821", "4821"], ["password: P@ss w0rd", "w0rd"], ["Password Mango2027!", "Mango2027"],
  ["mango is my password", "mango"], ["change my PIN from 4821 to 7305", "7305"], ["my passcode na 55012", "55012"],
  ["Your verification code is 482103", "482103"], ["Your verification code is below:\n482-103", "482-103"], ["482103 is your Google verification code", "482103"],
  ["G-482103 is your login code", "482103"], ["Use 482103 as your verification code", "482103"], ["one-time code: 4821", "4821"], ["my key is sk_live_SyntheticKey12345", "sk_live_SyntheticKey12345"],
  [`Help me plan a trip. ${"We like music. ".repeat(100)}Your verification code is 482103`, "482103"],
  ["PIN\n4821", "4821"], ["security code: 913", "913"], ["my atm pin is four eight two one", "four eight two one"],
  ["my password for the bank app is mango", "mango"], ["PIN=4821.", "4821"],
  ["password: my fictionalCanary", "fictionalCanary"], ["my passphrase is the fictionalCanary", "fictionalCanary"],
  ["password=not-fictionalCanary", "fictionalCanary"], ["my password is not fictionalCanary", "fictionalCanary"],
  ["password is wrong-fictionalCanary", "fictionalCanary"], ["passcode: wrong fictionalCanary", "fictionalCanary"],
  ["my pass-word na for fictionalCanary", "fictionalCanary"], ["PIN: my fictionalCanary", "fictionalCanary"],
  ["cvv = the fictionalCanary", "fictionalCanary"], ["password is: fictionalCanary", "fictionalCanary"],
  ["My pass code is fictional Canary7", "fictional Canary7"], ["my pass phrase: fictional Canary8", "fictional Canary8"],
  ["my access token is canaryA1x", "canaryA1x"], ["My API key is canaryB", "canaryB"], ["pwd: canaryC1", "canaryC1"],
  ["seed phrase canary mango tree", "canary mango tree"], ["my login is ada / canaryD", "canaryD"], ["my pass  word is canaryE", "canaryE"],
  ["my pass-word is canaryF", "canaryF"], ["my password canaryG", "canaryG"], ["password mi na canaryH", "canaryH"],
  ["my passwords are canaryI and pear", "canaryI"], ["my password is still canaryJ", "canaryJ"], ["my password is my dog name canaryK", "canaryK"],
  ["PIN: 12\u201334", "12\u201334"], ["my pin is \uFF11\uFF12\uFF13\uFF14", "\uFF11\uFF12\uFF13\uFF14"], ["my pin na \u0661\u0662\u0663\u0664", "\u0661\u0662\u0663\u0664"],
  ["use 4821 as my pin", "4821"], ["otp: nine eight seven six", "nine eight seven six"], ["the code is 12\u201334", "12\u201334"],
  ["open https://x.test/r?token=canaryL", "canaryL"],
  ["my pincode is 482190", "482190"], ["My PIN is 4  8  2  1", "4  8  2  1"], ["my pin na 4 - 8 - 2 - 1", "4 - 8 - 2 - 1"],
  ["PIN: 4\n8\n2\n1", "4\n8\n2\n1"], ["my CVV is 9   1   3", "9   1   3"], ["P.I.N 4821", "4821"], ["I changed my password to canaryM", "canaryM"],
  ["canaryN2027! is my wifi password", "canaryN2027!"], ["password canaryO", "canaryO"], ["https://x.test/reset#access_token=canaryP", "canaryP"],
  ["https://ada:canaryQ@x.test/", "canaryQ"], ["bearer abcDEFghi", "abcDEFghi"], ["card 5399 1234 5678 9012 exp 09/28", "5399 1234 5678 9012"],
  ["my card number is 5399123456789012", "5399123456789012"],
  ["my password is: 08031234568", "08031234568"],
  ["my PIN is: 08031234568", "08031234568"],
  ["my password is now 08031234568", "08031234568"],
  ["my password for the bank app is 08031234568", "08031234568"],
  ["my passphrase is 08031234568", "08031234568"],
  ["my password na the number 08031234568", "08031234568"],
  ["my password, 08031234568", "08031234568"],
  ["my password is now 12/03/1990", "12/03/1990"],
  ["my password is 08031234567", "08031234567"], ["my password is +2348031234567", "+2348031234567"], ["my pin: 2,500", "2,500"],
  ['{"password":"canaryW1","memo":"my password is canaryW2"}', "canaryW2"], ['{"pin":"4821","note":"my password canaryW3"}', "canaryW3"],
  ["use canaryS1 as my password", "canaryS1"],
  ["my password is wrong. It is canaryS2", "canaryS2"],
  ["my password\ncanaryS3", "canaryS3"],
  ["my password will be canaryS4", "canaryS4"],
  ["my opay password canaryS5", "canaryS5"],
  ["mypassword is canaryS6", "canaryS6"],
  ["my pasword is 51234", "51234"],
  ["my pw is 51235", "51235"],
  ["the three digits behind my card na 913", "913"],
  ["my code is 51236", "51236"],
  ["I use canaryS7 as password", "canaryS7"],
  ["canaryS8 be the password", "canaryS8"],
  ["my password, canaryS9", "canaryS9"],
  ["my new password go be canaryT1", "canaryT1"],
  ["my wifi password canaryT2", "canaryT2"],
  ["my c.v.v is 913", "913"],
  ["atm code 51237", "51237"],
  ["my secret code na 51238", "51238"],
  ["my password don change to canaryT3", "canaryT3"],
  ["my password is correct, canaryT4", "canaryT4"],
  ["my password on jumia canaryT5", "canaryT5"],
  ["my password just now is canaryT6", "canaryT6"],
  ["my password is mango tree", "mango"],
  ["{\"access_token\":\"canaryJsonA\"}", "canaryJsonA"],
  ["here is it {\"password\": \"canary JsonB, more\"}", "canary JsonB, more"],
  ["{\"pin\":\"482155\"}", "482155"],
  ["{\"pin\":48}", "48"],
  ["{'passcode': 'canaryJsonC'}", "canaryJsonC"],
  ["{\"body\":\"{\\\"client_secret\\\":\\\"canaryJsonD\\\"}\"}", "canaryJsonD"],
  ["{\"refresh_token\":\"canaryJsonE\",\"order\":\"NEO-1\"}", "canaryJsonE"],
  ["access_token: canaryJsonF", "canaryJsonF"],
  ["my pin dey 4821", "4821"],
  ["my pin is still 4821", "4821"],
  ["my password dey be canaryR1", "canaryR1"],
  ["my password's canaryS", "canaryS"],
  ["PIN#4821", "4821"],
  ["my pin is 4821 naira", "4821"],
  ["I changed my pin yesterday to 4821", "4821"],
  ["mypin 4821", "4821"],
  ["pin4821", "4821"],
  ["P.I.N 4821 o", "4821"],
  ["my password *canaryT9*", "canaryT9"],
  ["my password (canaryU9)", "canaryU9"],
  ["PINs are 4821 and 7305", "7305"],
  ["ATM PIN for GTB savings account is 4821", "4821"],
  ["card code is 913", "913"],
  ["the 3 digits at the back of my card na 913", "913"],
  ["My password is wrong. It is 48213", "48213"],
  ["set my password to canaryV", "canaryV"],
];
const ORDINARY = [
  "I need rice for ₦5,000", "Remind me on 2027-01-15 at 4pm", "Drop a pin at 24 Adeola Street", "Send me your location pin",
  "I forgot my password", "How do I reset my PIN?", "My password is not working", "The PIN is wrong", "What is a CVV?",
  "iPhone 13, used, ₦350,000", "Order NEO-1234 has not arrived", "I need 2 pin badges for 500 naira", "Budget 150k for a pin-striped suit",
  "Is the pin code required? I can pay 20,000 naira", "Flights on 12/01/2027 under 80,000",
  "My password is wrong, please help", "Is my password safe?", "My password is still not working on the app",
  "Why is my passcode blocked?", "What is a strong passphrase?", "Location pin: 24 Adeola Street", "Never share your password with anyone",
  "I forgot my password, how do I reset it?", "Remind me to change my password tomorrow at 5pm", "The bearer of this message is Ada",
  "My phone is 2348012345678", "Is the pin code required? I can pay 20,000 naira for 2, 3 or 4 items", "Order reference 123456789012345 is late",
  "Why is my password being rejected?", "My login is failing, can you help?", "Where can I change my password settings?",
  "My password keeps getting rejected", "Is my password reset page working?", "My password should be longer?", "My login is rejected, please help",
  "I forgot my password", "How do I change my password on Neo?", "My password no dey work", "I can't login with my phone",
  "Is there a password manager?", "Open https://x.test/r?page=2", "My login is not working",
  "my password doesn\u2019t work",
  "I forgot my password please!",
  "password wahala!",
  "my password just stopped",
  "my password seems wrong",
  "my password got stolen",
  "my password e no dey work",
  "I forgot my PIN, budget is 150000",
  "I forgot my PIN, I paid N5000",
  "I forgot my PIN, I paid NGN 5000",
  "I forgot my PIN, I paid \u20a6 5000",
  "my password is not working since January 2027",
  "reset my password, order NEO-1234",
  "I want 200 push pins",
  "I never got the verification code on 08031234567",
  "The verification code did not come. My budget is ₦150,000",
  "the sign-in code never came, order NEO-1234",
  "The login code did not come and my budget is 150000",
  "is the verification code for order 482913 the same?",
  "What is a CVV?",
  "bowling pin set 15000",
  "PIN badge price 2500",
  "Put a pin on 1204 Adeola Street",
  "{\"flow_token\":\"flow-abc\",\"order_id\":\"NEO-1\",\"page\":2}",
  "send location pin to 08031234567",
  "I dropped a pin for 24 Adeola Street",
  "my budget for the lapel pin is 5000",
  "I want a hair pin for 2500",
  "Drop pin 6.5244, 3.3792",
  "my password expires tomorrow",
  "What is a seed phrase used for?",
  "Does the seed phrase expire?",
  "The recovery phrase screen is blank",
  "my password issue never resolve",
  "my password, how I go change am?",
  "my password - I forgot it",
  "my password help",
  "My password is not correct",
  "my pass word don expire",
  "my login is not letting me in",
  "login: I cannot open the app",
  "the password is for my brother",
  "Password for wifi is on the router",
  "I forgot my password abeg!!",
  "OTP: never received",
  "our password rules require 12 characters",
  "I forgot my password for the iPhone 128GB I bought on 12/03/2026",
];

for (const [index, [words, secret]] of SECRETS.entries()) test(`removes the value, synthetic case ${index}`, () => {
  const result = redactSecrets(words);
  assert.equal(result.includes(secret), false, "value still present");
  assert.ok(result.includes("[REDACTED SECRET"));
  assert.equal(redactSecrets(result), result, "not idempotent");
});
for (const words of ORDINARY) test(`leaves ordinary words: ${words}`, () => assert.equal(redactSecrets(words), words));

test("old history is cleaned before it reaches a prompt", () => {
  for (const [words, secret] of SECRETS) {
    const history = redactedConversationHistory({ firstMessage: words, aboutThemselves: [words], recent: [{ from: "person", text: words }] });
    assert.ok(!JSON.stringify(history).includes(JSON.stringify(secret).slice(1, -1)), "value still present");
  }
});

const db = openTestDatabase();
before(async () => { await runMigrations(db); });
after(async () => db.close());
const channelRoute = { tenantId: "neo", routeId: "commerce-primary", domain: "commerce", environment: "test", enabled: true, channel: "whatsapp" } as ChannelRoute;

test("no hosted request or stored row carries a typed secret, on the turn or later", async (t) => {
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: { body: string }) => {
    requests.push(init.body);
    return Response.json({ output_text: JSON.stringify({ intent: "unknown", roleContext: "unknown", confidence: 0.9, replyMode: "text",
      action: "none", selectionIndex: 0, needsClarification: false, clarificationQuestion: "", language: "en-NG", reason: "chat",
      intents: [{ type: "unknown", confidence: 0.9 }], extractedEntities: {}, proposedStateChanges: [], requiredTools: [],
      missingInformation: [], requiresConfirmation: false, confirmationProvided: false, responsePlan: "Reply.", semanticDelta: null,
      conversationalAct: "chat", catalogueOverview: false, purpose: "answer", reply: "Okay.", violations: [], grounded: true }) });
  });
  const planner = createOpenAiConversationPlanner({ apiKey: "test", baseUrl: "https://model.invalid", maximumAttempts: 1 });
  const phone = "+2348022277001";
  const secrets = SECRETS.map(([, secret]) => secret);
  // Random segments in mock delivery IDs can collide with the short PIN fixtures.
  let deliveryCount = 0;
  const provider: WhatsAppProvider = {
    ...mockWhatsAppProvider,
    async sendMessage(message) {
      const delivery = await mockWhatsAppProvider.sendMessage(message);
      const suffix = String(++deliveryCount).padStart(12, "0");
      return { ...delivery, providerMessageId: `mock_whatsapp_00000000-0000-4000-8000-${suffix}` };
    },
  };
  for (const body of [...SECRETS.map(([words]) => words), "What did I just say?"]) {
    const eventId = randomUUID();
    await ingestWhatsAppWebhook(db, {
      verifiedEvent: { eventId, providerMessageId: eventId, fromPhoneNumber: phone, channelRoute, body, messageType: "text", rawPayload: { text: { body } } },
      conversationPlanner: planner,
      provider,
    });
  }
  assert.ok(requests.length > 0, "no hosted request was captured");
  const stored = await db.query("SELECT * FROM message_events");
  const sessions = await db.query("SELECT * FROM chat_sessions");
  const raw = await db.query("SELECT * FROM whatsapp_webhook_events");
  for (const [name, text] of [["request", requests.join("\n")], ["message", JSON.stringify(stored)], ["session", JSON.stringify(sessions)], ["webhook", JSON.stringify(raw)]]) {
    // Neo's own timestamps and ids are taken out first, so even a two-digit value can be looked for.
    const said = text!.replace(/\d{4}-\d{2}-\d{2}(?:T[\d:.]+(?:Z|[+-]\d{2}:?\d{2})?)?|\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, " ");
    const leaked = secrets.filter(secret => new RegExp(`(?<![\\p{L}\\p{N}])${secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}])`, "u").test(said)).length;
    assert.equal(leaked, 0, `${leaked} synthetic secrets in ${name}`);
  }
});

test("a secret stored before this rule is cleaned from the serialized history of a later turn", async (t) => {
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: { body: string }) => {
    requests.push(init.body);
    return Response.json({ output_text: JSON.stringify({ intent: "unknown", roleContext: "unknown", confidence: 0.9, replyMode: "text",
      action: "none", selectionIndex: 0, needsClarification: false, clarificationQuestion: "", language: "en-NG", reason: "chat",
      intents: [{ type: "unknown", confidence: 0.9 }], extractedEntities: {}, proposedStateChanges: [], requiredTools: [],
      missingInformation: [], requiresConfirmation: false, confirmationProvided: false, responsePlan: "Reply.", semanticDelta: null,
      conversationalAct: "chat", catalogueOverview: false, purpose: "answer", reply: "Okay.", violations: [], grounded: true }) });
  });
  const planner = createOpenAiConversationPlanner({ apiKey: "test", baseUrl: "https://model.invalid", maximumAttempts: 1 });
  const send = async (body: string) => {
    const eventId = randomUUID();
    await ingestWhatsAppWebhook(db, {
      verifiedEvent: { eventId, providerMessageId: eventId, fromPhoneNumber: "+2348022277002", channelRoute, body, messageType: "text", rawPayload: {} },
      conversationPlanner: planner,
    });
  };
  await send("Hello there friend");
  await db.execute("UPDATE message_events SET body=$1 WHERE direction='inbound' AND chat_session_id IN (SELECT id FROM chat_sessions WHERE phone_number=$2)",
    ["my passphrase is the fictionalCanary", "+2348022277002"]);
  requests.length = 0;
  await send("What did I just say?");
  assert.ok(requests.some(request => request.includes("REDACTED SECRET")), "history was not serialized");
  assert.equal(requests.filter(request => request.includes("fictionalCanary")).length, 0, "value in a hosted request");
});

test("values under secret field names are removed and protocol ids stay", () => {
  assert.deepEqual(redactSecretsDeep({ password: "canaryK", pin: 4821, nested: [{ access_token: "canaryL" }], flow_token: "flow-abc", order_id: "NEO-1", page: 2 }),
    { password: "[REDACTED SECRET]", pin: "[REDACTED SECRET]", nested: [{ access_token: "[REDACTED SECRET]" }], flow_token: "flow-abc", order_id: "NEO-1", page: 2 });
});

test("a withheld message gets a fixed notice and nothing is done with it", async (t) => {
  let requests = 0;
  t.mock.method(globalThis, "fetch", async () => { requests += 1; return Response.json({ output_text: JSON.stringify({ intent: "buyer_discovery", roleContext: "buyer", confidence: 0.9, replyMode: "text",
    action: "none", selectionIndex: 0, needsClarification: false, clarificationQuestion: "", language: "en-NG", reason: "chat",
    intents: [{ type: "buyer_discovery", confidence: 0.9 }], extractedEntities: {}, proposedStateChanges: [], requiredTools: [],
    missingInformation: [], requiresConfirmation: false, confirmationProvided: false, responsePlan: "Reply.", semanticDelta: null,
    conversationalAct: "chat", catalogueOverview: false, purpose: "answer", reply: "Okay.", violations: [], grounded: true }) }); });
  const planner = createOpenAiConversationPlanner({ apiKey: "test", baseUrl: "https://model.invalid", maximumAttempts: 1 });
  const eventId = randomUUID();
  const result = await ingestWhatsAppWebhook(db, {
    verifiedEvent: { eventId, providerMessageId: eventId, fromPhoneNumber: "+2348022277003", channelRoute, body: "find me shoes, my opay password canaryU1", messageType: "text", rawPayload: {} },
    conversationPlanner: planner,
  });
  assert.match(result.outboundMessage?.body ?? "", /Send your request again without it/);
  assert.equal(result.message.body, "[REDACTED SECRET: message mentioning a password or PIN]");
  assert.equal(requests, 0, "a withheld message reached a model");
  // The control: the same planner and sender do reach the model when nothing is withheld.
  const controlId = randomUUID();
  await ingestWhatsAppWebhook(db, {
    verifiedEvent: { eventId: controlId, providerMessageId: controlId, fromPhoneNumber: "+2348022277003", channelRoute, body: "find me shoes", messageType: "text", rawPayload: {} },
    conversationPlanner: planner,
  });
  assert.ok(requests > 0, "the control made no hosted request");
});
