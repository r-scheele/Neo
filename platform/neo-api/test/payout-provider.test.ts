import { createHmac } from "node:crypto";
import assert from "node:assert/strict";
import test from "node:test";

import { createPaystackPayoutProvider, PayoutTransferRejectedError } from "../src/shared/payout-provider";

test("Paystack payout adapter creates a verified recipient and keeps queued transfers pending", async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ path: string; body?: Record<string, unknown> }> = [];
  globalThis.fetch = (async (url, init) => {
    const path = new URL(String(url)).pathname;
    requests.push({ path, ...(init?.body ? { body: JSON.parse(await new Response(init.body).text()) as Record<string, unknown> } : {}) });
    if (path === "/transferrecipient" && init?.method === "POST") return paystackResponse({ recipient_code: "RCP_verified", name: "Neo Seller" });
    if (path === "/transferrecipient/RCP_verified") return paystackResponse({ recipient_code: "RCP_verified", name: "Neo Seller", type: "nuban", currency: "NGN", active: true, details: { account_name: "NEO SELLER", account_number: "0123456789", bank_name: "Test Bank", bank_code: "058" } });
    if (path === "/transfer") return paystackResponse({ reference: "neo-transfer-reference", status: "pending", transfer_code: "TRF_1" });
    if (path === "/transfer/verify/neo-transfer-reference") return paystackResponse({ reference: "neo-transfer-reference", amount: 50_000, currency: "NGN", status: "success", updatedAt: "2026-07-18T12:05:00.000Z" });
    if (path === "/balance") return paystackResponse([{ currency: "NGN", balance: 1_000_000 }]);
    return new Response(JSON.stringify({ status: false, message: "not found" }), { status: 404 });
  }) as typeof fetch;
  try {
    const provider = createPaystackPayoutProvider({ secretKey: "sk_live_test", baseUrl: "https://paystack.example" });
    const started = await provider.startHostedVerification({
      callbackUrl: "https://api.withneo.app/seller/payout-verification/callback",
      idempotencyKey: "verification-1",
      ownerId: "merchant-1",
      ownerType: "merchant",
      destination: { accountName: "NEO SELLER", accountNumber: "0123456789", bankCode: "058", bankName: "Test Bank" },
    });
    assert.equal(started.providerReference, "RCP_verified");
    assert.equal(new URL(started.hostedUrl).origin, "https://api.withneo.app");
    assert.deepEqual(await provider.getHostedVerification({ ownerId: "merchant-1", ownerType: "merchant", providerReference: started.providerReference }), {
      status: "approved", accountName: "NEO SELLER", accountNumberLast4: "6789", bankName: "Test Bank", recipientReference: "RCP_verified",
    });
    const transfer = await provider.createTransfer({ amount: 50_000, currency: "NGN", idempotencyKey: "payout:one:transfer:v1", ownerId: "merchant-1", ownerType: "merchant", recipientReference: "RCP_verified", traceId: "trace-1" });
    assert.deepEqual(transfer, { providerReference: "neo-transfer-reference", status: "pending" });
    assert.match(String(requests.find((request) => request.path === "/transfer")?.body?.reference), /^neo-[a-f0-9]{40}$/);
    assert.deepEqual(await provider.getTransferStatus({ idempotencyKey: "ignored", providerReference: transfer.providerReference }), {
      status: "succeeded", providerReference: "neo-transfer-reference", amount: 50_000, currency: "NGN", observedAt: "2026-07-18T12:05:00.000Z",
    });
    const balance = await provider.getBalance();
    assert.deepEqual({ ...balance, observedAt: "[timestamp]" }, { currency: "NGN", available: 1_000_000, pending: 0, observedAt: "[timestamp]" });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Paystack transfer initiation requires a terminal status to prove rejection", async (t) => {
  const responses = [
    new Response(JSON.stringify({ status: false, message: "Reference already exists" }), { status: 409 }),
    paystackResponse({ reference: "neo-transfer-reference", status: "failed" }),
  ];
  t.mock.method(globalThis, "fetch", async () => responses.shift());
  const provider = createPaystackPayoutProvider({ secretKey: "sk_live_test", baseUrl: "https://paystack.example" });
  const request = { amount: 50_000, currency: "NGN", idempotencyKey: "payout:one:transfer:v1", ownerId: "merchant-1", ownerType: "merchant", recipientReference: "RCP_verified", traceId: "trace-1" } as const;
  await assert.rejects(() => provider.createTransfer(request), (error: unknown) =>
    error instanceof Error && !(error instanceof PayoutTransferRejectedError)
      && error.message === "Reference already exists" && "status" in error && error.status === 409);
  await assert.rejects(() => provider.createTransfer(request), PayoutTransferRejectedError);
});

test("Paystack payout callbacks require the live-key HMAC and expose terminal evidence", () => {
  const provider = createPaystackPayoutProvider({ secretKey: "sk_live_test", baseUrl: "https://paystack.example" });
  const rawBody = JSON.stringify({ event: "transfer.success", data: { reference: "neo-transfer-reference", transfer_code: "TRF_1", amount: 50_000, currency: "NGN", status: "success", updatedAt: "2026-07-18T12:05:00.000Z" } });
  const signature = createHmac("sha512", "sk_live_test").update(rawBody).digest("hex");
  assert.equal(provider.verifyTransferCallback(rawBody, signature), true);
  assert.equal(provider.verifyTransferCallback(rawBody, "bad"), false);
  assert.deepEqual(provider.parseTransferCallback(rawBody), {
    eventId: "transfer.success:neo-transfer-reference:2026-07-18T12:05:00.000Z",
    status: "succeeded", providerReference: "neo-transfer-reference", idempotencyKey: undefined,
    amount: 50_000, currency: "NGN", occurredAt: "2026-07-18T12:05:00.000Z", rawPayload: JSON.parse(rawBody),
  });
});

function paystackResponse(data: unknown): Response {
  return new Response(JSON.stringify({ status: true, message: "ok", data }), { status: 200, headers: { "content-type": "application/json" } });
}
