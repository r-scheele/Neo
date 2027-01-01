import "./support/block-network";
import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import test, { after, before, mock } from "node:test";
import { AmbiguousProviderError } from "../src/shared/durable-queue";
import { readEnv } from "../src/shared/env";
import { createFlutterwavePaymentProvider, createPaystackPaymentProvider } from "../src/shared/payments";
import { createPaystackPayoutProvider } from "../src/shared/payout-provider";
import { sendOnce } from "../src/shared/send-once";
import { createKwikLogisticsProviderFromEnv, createSendboxLogisticsProviderFromEnv } from "../src/shared/shipments";
import { createMetaWhatsAppProvider } from "../src/shared/whatsapp-provider";

type Seen = { path: string; headers: IncomingHttpHeaders; body: string };
let seen: Seen[] = [];
const server = createServer((request, response) => {
  const chunks: Buffer[] = [];
  request.on("data", (chunk: Buffer) => chunks.push(chunk));
  request.on("end", () => {
    seen.push({ path: request.url!, headers: request.headers, body: Buffer.concat(chunks).toString() });
    // Kwik signs in before it books. Only the booking is answered with 421.
    if (request.url === "/vendor_login") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ status: 200, data: { access_token: "token", vendor_details: { vendor_id: 7, user_id: 8 } } }));
      return;
    }
    response.writeHead(421).end();
  });
});
let base = "";
before(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => { server.closeAllConnections(); server.close(); });

/** The action reaches the provider exactly once and is reported as unknown. */
async function sendsOnce(path: string, action: () => unknown) {
  seen = [];
  await assert.rejects(async () => await action(), AmbiguousProviderError);
  const received = seen.filter((entry) => entry.path === path);
  assert.equal(received.length, 1, `${path} was received ${received.length} times`);
  assert.equal(received[0]!.headers["transfer-encoding"], undefined);
  assert.equal(Number(received[0]!.headers["content-length"]), Buffer.byteLength(received[0]!.body));
  return received[0]!;
}

test("sendOnce keeps the body, its type and its length for text, form and empty bodies", async () => {
  const text = await (sendsOnce("/text", () => sendOnce(`${base}/text`, { method: "POST", headers: { "content-type": "application/json" }, body: "{\"a\":\"₦\"}" })));
  assert.equal(text.headers["content-type"], "application/json");
  assert.equal(text.body, "{\"a\":\"₦\"}");
  const form = new FormData();
  form.set("type", "image/png");
  const upload = await sendsOnce("/form", () => sendOnce(`${base}/form`, { method: "POST", body: form }));
  assert.match(upload.headers["content-type"]!, /^multipart\/form-data; boundary=/);
  assert.match(upload.body, /image\/png/);
  await sendsOnce("/empty", () => sendOnce(`${base}/empty`, { method: "POST" }));
});

test("a payment, a refund and a payout are each sent once when the provider answers 421", async () => {
  const payment = { orderId: "order-1", orderNumber: "NEO-1", customerPhone: "+2348012345678", amount: 500_00, currency: "NGN" as const, method: "payment_link" as const, callbackUrl: `${base}/back` };
  const refund = { providerTransactionId: "txn-1", providerReference: "ref-1", amount: 500_00, currency: "NGN" as const, reason: "test", idempotencyKey: "refund-1" };
  const paystack = createPaystackPaymentProvider({ secretKey: "sk_test_x", baseUrl: base });
  await sendsOnce("/transaction/initialize", () => paystack.initiatePayment(payment));
  await sendsOnce("/charge", () => paystack.initiatePayment({ ...payment, method: "bank_transfer" }));
  await sendsOnce("/refund", () => paystack.createRefund!(refund));
  const flutterwave = createFlutterwavePaymentProvider({ secretKey: "sk_test_x", webhookSecret: "hook", baseUrl: base });
  await sendsOnce("/payments", () => flutterwave.initiatePayment(payment));
  await sendsOnce("/transactions/txn-1/refund", () => flutterwave.createRefund!(refund));
  const payout = createPaystackPayoutProvider({ secretKey: "sk_test_x", baseUrl: base });
  await sendsOnce("/transfer", () => payout.createTransfer({ amount: 500_00, currency: "NGN", idempotencyKey: "payout-1", ownerId: "seller-1", ownerType: "merchant", recipientReference: "RCP_1", traceId: "trace" }));
});

test("a courier booking is sent once when the courier answers 421", async () => {
  const environment = { ...readEnv({ DATABASE_URL: "postgresql://neo:neo@localhost:5432/neo_test" }), APP_URL: "https://app.neo.example", API_URL: "https://api.neo.example", MOCK_LOGISTICS_PROVIDER: false };
  const address = { id: "a", recipientName: "Neo Buyer", phoneNumber: "+2348012345678", line1: "1 Test Street", city: "Lagos", state: "Lagos", country: "Nigeria" };
  const order = { orderId: "order-1", orderNumber: "NEO-1", pickup: address, delivery: address, totalValue: 500_00, weightKg: 2 };
  const quote = { providerReference: "quote-1", serviceName: "Kwik", fee: 250_000, currency: "NGN" as const, promisedDeliveryWindow: "Today", expiresAt: new Date(Date.now() + 60_000).toISOString() };
  const kwik = createKwikLogisticsProviderFromEnv({ ...environment, LOGISTICS_PROVIDER: "kwik", KWIK_API_BASE_URL: base, KWIK_CLIENT_ID: "merchant@example.com", KWIK_CLIENT_SECRET: "x", KWIK_WEBHOOK_SECRET: "hook" });
  await sendsOnce("/create_task_via_vendor", () => kwik.createShipment({ ...order, quote }));
  const sendbox = createSendboxLogisticsProviderFromEnv({ ...environment, LOGISTICS_PROVIDER: "sendbox", SENDBOX_API_BASE_URL: base, SENDBOX_API_KEY: "token", SENDBOX_WEBHOOK_SECRET: "hook" });
  await sendsOnce("/shipping/shipments", () => sendbox.createShipment!({ ...order, quote: { ...quote, rawPayload: { key: "rate", rate_card_id: "card", quoted_name: "x" } } }));
});

test("a WhatsApp message is sent once when Meta answers 421", async () => {
  const provider = createMetaWhatsAppProvider({ appSecret: "secret", accessToken: "token", phoneNumberId: "555", graphApiVersion: "v25.0", graphApiBaseUrl: base });
  await sendsOnce("/v25.0/555/messages", () => provider.sendMessage({ toPhoneNumber: "+2348012345678", messageType: "text", body: "Neo test message" }));
});

test("an ordinary refusal is still returned as a refusal", async () => {
  const fetchMock = mock.method(globalThis, "fetch", async () => new Response("no", { status: 400 }));
  assert.equal((await sendOnce(`${base}/x`, { method: "POST", body: "a" })).status, 400);
  fetchMock.mock.restore();
});
