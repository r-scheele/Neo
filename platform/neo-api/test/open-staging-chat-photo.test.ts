import "./support/block-network";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createAppServer } from "../src/entry/dev-server";
import { mockConversationPlanner } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { createMerchant, createStore, createUser } from "../src/commerce/commerce";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import { readEnv } from "../src/shared/env";
import type { WhatsAppOutboundMessage } from "../src/shared/whatsapp-contracts";
import { createMetaWhatsAppProviderFromEnv } from "../src/shared/whatsapp-provider";

const source = {
  ...Object.fromEntries(["PAYMENT", "LOGISTICS", "AI", "IDENTITY", "NIN", "UPLOAD"].map((name) => [`MOCK_${name}_PROVIDER`, "true"])),
  APP_ENV: "staging",
  STAGING_OPEN_ACCESS_ENABLED: "true", STAGING_SAVED_REQUESTS_ENABLED: "true",
  APP_URL: "https://stage.example.test",
  DATABASE_URL: "postgresql://localhost:5549/staging_fixture",
  AUTH_SESSION_SECRET: "synthetic-session-secret-for-testing",
  PROVIDER_CERTIFICATION_ENVIRONMENT: "staging-test",
  PRODUCTION_FORBIDDEN_DB_HOSTS: "db.production.example.test",
  PRODUCTION_FORBIDDEN_HOSTS: "production.example.test",
  PRODUCTION_FORBIDDEN_STORAGE_BUCKETS: "production-fixtures",
  PRODUCTION_FORBIDDEN_WABA_IDS: "10001",
  PRODUCTION_FORBIDDEN_PHONE_NUMBER_IDS: "20001",
  STAGING_ALLOWED_RECIPIENT_PHONES: "",
  STAGING_PERSONAL_ITEMS_ENABLED: "true", PUBLIC_WHATSAPP_PHONE_NUMBER: "+2348000000011",
  CLOSED_BETA_PROVIDER_WRITES_ENABLED: "true",
  AUTOMATED_COMMERCE_WRITES_ENABLED: "true",
  PAYSTACK_SECRET_KEY: "sk_test_synthetic_fixture",
  CLOSED_BETA_PHONE_NUMBERS: "",
  MOCK_WHATSAPP_PROVIDER: "false",
  META_APP_SECRET: "synthetic-app-secret",
  META_WHATSAPP_WEBHOOK_VERIFY_TOKEN: "synthetic-verify-token",
  META_CREDENTIAL_VERSION: "meta-staging-fixture",
  META_WHATSAPP_ACCESS_TOKEN: "synthetic-access-token",
  META_WHATSAPP_PHONE_NUMBER_ID: "30001",
  META_WHATSAPP_BUSINESS_ACCOUNT_ID: "40001",
};

test("open staging stores a signed chat photo under the shop owner who sent it, and none for a personal seller", async t => {
  const root = await mkdtemp(join(tmpdir(), "neo-chat-photo-"));
  const env = readEnv({ ...source, PRIVATE_UPLOAD_DIR: root });
  const jpeg = (id: string) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]), Buffer.from(id)]);
  const db = openTestDatabase();
  const sent: WhatsAppOutboundMessage[] = [];
  const downloads: string[] = [];
  const { verifyWebhookSignature, parseInboundWebhook, parseInboundWebhookBatch } = createMetaWhatsAppProviderFromEnv(env);
  await runMigrations(db);
  let drafting = false;
  // The mock planner answers "unknown"; a deployed model names the seller's product request.
  const conversationPlanner: typeof mockConversationPlanner = { ...mockConversationPlanner, async plan(input) {
    const planned = await mockConversationPlanner.plan(input);
    return drafting ? { ...planned, intent: "product_creation", roleContext: "seller" } : planned;
  } };
  const server = createAppServer({ db, env, conversationPlanner, workerEnabled: () => true, whatsappProvider: {
    name: "meta", verifyWebhookSignature, parseInboundWebhook, parseInboundWebhookBatch,
    sendMessage(message) { sent.push(message); return { providerMessageId: "wamid." + randomUUID() }; },
    async downloadMedia(media) { downloads.push(media.id!); return { contentType: "image/jpeg", data: jpeg(media.id!), fileName: "item.jpg" }; },
  } });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await db.close();
    await rm(root, { recursive: true, force: true });
  });
  const port = (server.address() as { port: number }).port;
  async function send(phone: string, message: { type: "text"; text: { body: string } } | { type: "image"; image: { id: string; mime_type: string } }) {
    const body = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: source.META_WHATSAPP_BUSINESS_ACCOUNT_ID,
      changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { phone_number_id: source.META_WHATSAPP_PHONE_NUMBER_ID },
        messages: [{ id: "wamid." + randomUUID(), timestamp: String(Math.floor(Date.now() / 1000)), from: phone.slice(1), ...message }] } }] }] });
    const before = sent.length;
    const response = await fetch(`http://127.0.0.1:${port}/webhooks/whatsapp`, { method: "POST", body, headers: {
      "content-type": "application/json", "x-hub-signature-256": "sha256=" + createHmac("sha256", source.META_APP_SECRET).update(body).digest("hex") } });
    const receipt = await response.text();
    assert.equal(response.status, 200, receipt);
    const { inboxEventId } = JSON.parse(receipt) as { inboxEventId: string };
    const completed = () => db.queryOne("SELECT id FROM inbox_events WHERE id=$1 AND status='completed'", [inboxEventId]);
    for (let i = 0; i < 150 && (sent.length === before || !await completed()); i++) await delay(100);
    assert.ok(await completed(), "signed event did not complete");
    assert.equal(sent[before]?.toPhoneNumber, phone);
    return sent[before]!.body ?? sent[before]!.interactive?.body ?? "";
  }
  const text = (body: string) => ({ type: "text" as const, text: { body } });
  const photo = (id: string) => ({ type: "image" as const, image: { id, mime_type: "image/jpeg" } });
  const uploads = () => db.query<{ owner_user_id: string; purpose: string }>("SELECT owner_user_id, purpose FROM private_uploads");
  const files = async () => (await readdir(root, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile());

  const personal = "+2348100101301";
  assert.match(await send(personal, photo("personal-photo")), /buy or sell/i);
  assert.match(await send(personal, text("Sell")), /photos separately[\s\S]*https:\/\/stage\.example\.test\/sell/);
  assert.deepEqual([downloads, await uploads(), await files()], [[], [], []], "a personal seller's chat photo is not fetched or kept");

  const owners = [];
  for (const [index, phone] of ["+2348100101302", "+2348100101303"].entries()) {
    const owner = await createUser(db, { phoneNumber: phone, roles: ["merchant_owner"] });
    const merchant = await createMerchant(db, { ownerUserId: owner.id, businessName: `Shop ${index}`, category: "general", whatsappNumber: phone, status: "active" });
    await createStore(db, { merchantId: merchant.id, name: `Shop ${index}`, slug: `shop-${index}`, status: "active" });
    owners.push({ id: owner.id, phone });
  }
  const seller = owners[1]!;
  drafting = true;
  await send(seller.phone, text("Add product: Blue tote bag, ₦12,000, 2 available"));
  drafting = false;
  assert.deepEqual(await db.query("SELECT state FROM chat_sessions WHERE user_id=$1", [seller.id]), [{ state: "product_creation_confirm" }]);
  assert.match(await send(seller.phone, photo("shop-photo")), /photo/i);
  assert.deepEqual(downloads, ["shop-photo"]);
  assert.deepEqual(await uploads(), [{ owner_user_id: seller.id, purpose: "seller_product_image" }], "owned by the sender, not the other shop");
  const stored = await files();
  assert.equal(stored.length, 1);
  assert.deepEqual(await readFile(join(stored[0]!.parentPath, stored[0]!.name)), jpeg("shop-photo"));
});
