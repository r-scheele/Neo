import "./support/block-network";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";

import { createProduct, createProductVariant, publishProduct } from "../src/commerce/catalog";
import { createAddress, createMerchant, createStore, createUser } from "../src/commerce/commerce";
import { createOrderFromVariant } from "../src/commerce/orders";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import { isAmbiguousProviderFailure, isTransientProviderFailure, receiveInboxEvent, runDurableWorkerOnce } from "../src/shared/durable-queue";
import type { RuntimeEnv } from "../src/shared/env";
import { initiatePayment } from "../src/shared/payments";
import { createUploadStorageFromEnv, UploadStorageTimeoutError } from "../src/shared/uploads";
import type { WhatsAppInboundWebhookEvent } from "../src/shared/whatsapp-contracts";
import { mockWhatsAppProvider } from "../src/shared/whatsapp-provider";
import { ingestWhatsAppWebhook } from "../../../whatsapp/neo-commerce/src/commerce-conversation";

type Trouble = "none" | "silent" | "reset" | "cut" | "unavailable" | "denied";

/** The real storage client against a local store that can go wrong. A silent store does keep the file. */
async function storageServer() {
  const store = { trouble: "none" as Trouble, files: new Set<string>() };
  const server = createServer((req, res) => {
    const path = new URL(req.url!, "http://local").pathname;
    req.resume();
    if (path === "/neo-private/") { res.writeHead(200).end(); return; }
    if (store.trouble === "reset") { req.socket.destroy(); return; }
    if (store.trouble === "cut") { res.writeHead(200, { "content-length": "1000" }); res.write("part", () => res.destroy()); return; }
    if (store.trouble === "unavailable") { res.writeHead(503).end(); return; }
    if (store.trouble === "denied") { res.writeHead(403).end(); return; }
    if (req.method === "PUT") store.files.add(path.slice("/neo-private/".length));
    if (store.trouble === "none") res.writeHead(200).end();
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  const storage = createUploadStorageFromEnv({
    APP_ENV: "test", MOCK_UPLOAD_PROVIDER: false, UPLOAD_PROVIDER: "minio", MINIO_ENDPOINT: `http://127.0.0.1:${port}`,
    MINIO_BUCKET: "neo-private", MINIO_ACCESS_KEY: "local", MINIO_SECRET_KEY: "local-secret", MINIO_REGION: "af-south-1",
  } as RuntimeEnv, { totalMs: 1_000, bytesPerSecond: 1_000_000 });
  const close = () => { server.closeAllConnections(); return new Promise<void>(resolve => { server.close(() => resolve()); }); };
  return { store, storage, close };
}

test("storage that gives no usable answer has one clear message, and the queue judges it by what went wrong", async () => {
  const { store, storage, close } = await storageServer();
  try {
    const failure = async (trouble: Trouble) => {
      store.trouble = trouble;
      return await storage.get("a.png").then(() => assert.fail("no error"), (error: Error) => error);
    };
    const expected = { silent: true, reset: true, cut: true, unavailable: false, refused: false };
    for (const trouble of ["silent", "reset", "cut", "unavailable", "refused"] as const) {
      if (trouble === "refused") await close();
      const error = await failure(trouble === "refused" ? "none" : trouble);
      assert.ok(error instanceof UploadStorageTimeoutError, `${trouble}: ${error}`);
      assert.equal(error.message, "File storage is not answering. Try again in a few minutes.");
      const original = error.cause as Error;
      assert.equal(error.name, original.name, "the logs still show the original kind of error");
      assert.equal(isTransientProviderFailure(error), expected[trouble], `${trouble} is retried by the queue as before`);
      assert.equal(isTransientProviderFailure(error), isTransientProviderFailure(original));
      assert.equal(isAmbiguousProviderFailure(error), isAmbiguousProviderFailure(original));
    }
  } finally { await close(); }
});

test("denied access to storage is not called an outage", async () => {
  const { store, storage, close } = await storageServer();
  try {
    store.trouble = "denied";
    await assert.rejects(storage.get("a.png"), error => !(error instanceof UploadStorageTimeoutError));
  } finally { await close(); }
});

for (const kind of ["receipt", "return evidence"] as const) {
  for (const trouble of ["reset", "silent"] as const) {
    test(`a WhatsApp ${kind} is handled again after storage was ${trouble}, and its file keeps a record`, async () => {
      const db = openTestDatabase();
      const { store, storage, close } = await storageServer();
      try {
        await runMigrations(db);
        const buyer = await createUser(db, { phoneNumber: "+2348023456789", roles: ["buyer"] });
        const owner = await createUser(db, { phoneNumber: "+2348044444444", roles: ["merchant_owner"] });
        const merchant = await createMerchant(db, { ownerUserId: owner.id, businessName: "Plates", category: "general", whatsappNumber: owner.phoneNumber, status: "active" });
        const shop = await createStore(db, { merchantId: merchant.id, name: "Plates", slug: "plates", status: "active" });
        const product = await createProduct(db, { storeId: shop.id, title: "Plate", category: "general", basePrice: 1_000_00 });
        const variant = await createProductVariant(db, { productId: product.id, sku: "PLATE", name: "Default", price: 1_000_00, initialStock: 2 });
        await publishProduct(db, product.id);
        const address = await createAddress(db, { userId: buyer.id, recipientName: "Buyer", phoneNumber: buyer.phoneNumber, line1: "1 Road", city: "Ikeja", state: "Lagos" });
        const actor = { actorType: "user" as const, actorId: buyer.id };
        const order = await createOrderFromVariant(db, { buyerId: buyer.id, merchantId: merchant.id, storeId: shop.id, productVariantId: variant.id, quantity: 1, deliveryAddressId: address.id, actor });
        const payment = await initiatePayment(db, { orderId: order.id, actor });
        if (kind === "return evidence") await db.execute("UPDATE orders SET status='paid' WHERE id=$1", [order.id]);
        const [intent, state, metadata] = kind === "receipt"
          ? ["buyer_discovery", "buyer_order_payment_pending", { buyerDiscovery: { step: "ordered", orderId: order.id, orderNumber: order.orderNumber, paymentId: payment.id } }]
          : ["order_tracking", "buyer_return_evidence_pending", { orderTracking: { orderNumber: order.orderNumber }, buyerReturn: { step: "evidence", orderId: order.id, orderNumber: order.orderNumber, type: "damaged", buyerClaim: "Two plates arrived cracked." } }];
        const now = new Date().toISOString();
        await db.execute(
          `INSERT INTO chat_sessions
             (id, channel, user_id, phone_number, role_context, current_intent, state, metadata_json, started_at, last_message_at,
              conversation_identity, platform_conversation_id, state_version, state_schema_version, automation_status)
           VALUES ('session', 'whatsapp', $1, $2, 'buyer', $3, $4, $5, $6, $6, $7, 'session', 0, 1, 'active')`,
          [buyer.id, buyer.phoneNumber, intent, state, JSON.stringify(metadata), now, `whatsapp:${buyer.phoneNumber}`],
        );
        const event: WhatsAppInboundWebhookEvent = {
          eventId: "file", providerMessageId: "file", fromPhoneNumber: buyer.phoneNumber, messageType: "image", body: "file.jpg",
          media: { id: "media", kind: "image", mimeType: "image/jpeg", fileName: "file.jpg" }, rawPayload: {},
        };
        await receiveInboxEvent(db, { provider: "mock", eventType: "whatsapp_message", providerEventId: "file", conversationKey: buyer.phoneNumber, payload: event });
        const provider = { ...mockWhatsAppProvider, downloadMedia: async () => ({ data: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]), contentType: "image/jpeg", fileName: "file.jpg" }) };
        const work = async (at?: string) => {
          await runDurableWorkerOnce(db, {
            inbox: async inbox => { await ingestWhatsAppWebhook(db, { verifiedEvent: inbox.payload as WhatsAppInboundWebhookEvent, provider, uploadStorage: storage, identityHashSecret: "test-secret", inboxEvent: inbox }); },
            outbox: () => undefined,
          }, { now: at });
          return await db.queryOne<{ status: string; results: number; replies: number }>(
            `SELECT (SELECT status FROM inbox_events) AS status,
                    (SELECT COUNT(*) FROM ${kind === "receipt" ? "payment_receipts" : "return_cases"}) AS results,
                    (SELECT COUNT(*) FROM message_events WHERE direction='outbound') AS replies`,
          );
        };
        const recorded = async () => (await db.query<{ storage_key: string }>("SELECT storage_key FROM private_uploads")).map(row => row.storage_key).sort();

        store.trouble = trouble;
        const first = await work();
        assert.deepEqual([first!.status, Number(first!.results), Number(first!.replies)], ["retry", 0, 0]);
        if (trouble === "silent") {
          assert.equal(store.files.size, 1);
          assert.deepEqual(await recorded(), [...store.files], "erasure finds the file that arrived after the turn was rolled back");
        }

        store.trouble = "none";
        const second = await work(new Date(Date.now() + 600_000).toISOString());
        assert.deepEqual([second!.status, Number(second!.results), Number(second!.replies)], ["completed", 1, 1]);
        for (const file of store.files) assert.ok((await recorded()).includes(file));
      } finally {
        await close();
        await db.close();
      }
    });
  }
}
