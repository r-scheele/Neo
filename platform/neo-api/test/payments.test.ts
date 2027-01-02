import "./support/block-network";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { auditLogsForEntity } from "../src/shared/audit";
import { createProduct, createProductVariant, publishProduct } from "../src/commerce/catalog";
import { createMerchant, createStore, createUser } from "../src/commerce/commerce";
import { openDatabase, openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { getOutboxCommand, runDurableWorkerOnce } from "../src/shared/durable-queue";
import type { RuntimeEnv } from "../src/shared/env";
import { createOrderFromVariant, getOrder } from "../src/commerce/orders";
import { reconcileProviderCommandSucceeded } from "../src/shared/provider-runtime";
import { observePaymentProvider } from "../src/shared/provider-operations";
import { createQueueTelemetryWriter } from "../src/shared/queue-observability";
import {
  assertManualPaymentReconciliationAllowed,
  canTransitionPaymentStatus,
  createFlutterwavePaymentProvider,
  createPaystackPaymentProvider,
  deliverPaymentInitializationCommand,
  initiatePayment,
  initiatePaymentAsync,
  latestPaymentReceiptForPayment,
  mockPaymentProvider,
  paymentForOrder,
  processPaymentWebhook,
  queuePaymentInitialization,
  reconcilePaymentManually,
  reviewPaymentReceipt,
  submitPaymentReceipt,
  type PaymentProvider,
  type PaymentInitializeCommandPayload,
} from "../src/shared/payments";
import { createPrivateUploadPath } from "./helpers/private-upload";

test("defines payment status transitions", () => {
  assert.equal(canTransitionPaymentStatus("initiated", "pending"), true);
  assert.equal(canTransitionPaymentStatus("pending", "confirmed"), true);
  assert.equal(canTransitionPaymentStatus("confirmed", "refunded"), true);
  assert.equal(canTransitionPaymentStatus("confirmed", "failed"), false);
  assert.equal(canTransitionPaymentStatus("failed", "confirmed"), false);
});

test("defines manual payment reconciliation guardrails", () => {
  assert.doesNotThrow(() =>
    assertManualPaymentReconciliationAllowed({
      decision: "confirm",
      orderStatus: "payment_pending",
      paymentStatus: "failed",
      reason: "Provider dashboard shows late successful settlement.",
    }),
  );
  assert.doesNotThrow(() =>
    assertManualPaymentReconciliationAllowed({
      decision: "fail",
      orderStatus: "payment_pending",
      paymentStatus: "pending",
      reason: "Provider dashboard shows no settlement after support review.",
    }),
  );
  assert.throws(
    () =>
      assertManualPaymentReconciliationAllowed({
        decision: "confirm",
        orderStatus: "payment_pending",
        paymentStatus: "pending",
      }),
    /reason is required/,
  );
  assert.throws(
    () =>
      assertManualPaymentReconciliationAllowed({
        decision: "fail",
        orderStatus: "paid",
        paymentStatus: "confirmed",
        reason: "Support asked to reverse it.",
      }),
    /cannot be manually failed/,
  );
  assert.throws(
    () =>
      assertManualPaymentReconciliationAllowed({
        decision: "confirm",
        orderStatus: "cancelled",
        paymentStatus: "expired",
        reason: "Buyer says they paid late.",
      }),
    /Cannot confirm payment for order in cancelled status/,
  );
});

test("mock payment provider satisfies provider contract", () => {
  assertPaymentProviderContract(mockPaymentProvider);
});

test("Paystack provider initializes hosted checkout payments", async () => {
  await withPaymentFixtureAsync(async (db, fixture) => {
    const originalFetch = globalThis.fetch;
    const provider = createPaystackPaymentProvider({ secretKey: "sk_test_paystack", baseUrl: "https://paystack.test" });
    let requestBody: Record<string, unknown> | undefined;

    try {
      globalThis.fetch = (async (url, init) => {
        assert.equal(url, "https://paystack.test/transaction/initialize");
        assert.equal((Object.fromEntries(new Headers(init?.headers)) as Record<string, string>).authorization, "Bearer sk_test_paystack");
        requestBody = JSON.parse(await new Response(init?.body).text()) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            status: true,
            data: {
              authorization_url: "https://checkout.paystack.test/pay/neo",
              reference: requestBody.reference,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch;

      const payment = await initiatePaymentAsync(db, {
        orderId: fixture.orderId,
        method: "payment_link",
        provider,
        callbackUrl: "https://neo.example/orders/NEO-20260705-ABC123",
        actor: { actorType: "user", actorId: fixture.buyerId },
      });

      assert.equal(payment.provider, "paystack");
      assert.equal(payment.method, "payment_link");
      assert.equal(payment.checkoutUrl, "https://checkout.paystack.test/pay/neo");
      assert.equal(requestBody?.amount, 26_000_00);
      assert.equal(requestBody?.currency, "NGN");
      assert.equal(requestBody?.callback_url, "https://neo.example/orders/NEO-20260705-ABC123");
      assert.equal(typeof requestBody?.email, "string");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

test("Paystack provider creates a temporary transfer account without a hosted checkout", async () => {
  await withPaymentFixtureAsync(async (db, fixture) => {
    const originalFetch = globalThis.fetch;
    const provider = createPaystackPaymentProvider({ secretKey: "sk_test_paystack", baseUrl: "https://paystack.test" });
    let requestBody: Record<string, unknown> | undefined;

    try {
      globalThis.fetch = (async (url, init) => {
        assert.equal(url, "https://paystack.test/charge");
        requestBody = JSON.parse(await new Response(init?.body).text()) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            status: true,
            data: {
              reference: requestBody.reference,
              status: "pending_bank_transfer",
              account_name: "NEO-COLLECTIONS",
              account_number: "1260257501",
              bank: { name: "Paystack-Titan" },
              account_expires_at: (requestBody.bank_transfer as { account_expires_at: string }).account_expires_at,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch;

      const payment = await initiatePaymentAsync(db, {
        orderId: fixture.orderId,
        method: "bank_transfer",
        provider,
        actor: { actorType: "user", actorId: fixture.buyerId },
      });

      assert.equal(payment.provider, "paystack");
      assert.equal(payment.method, "bank_transfer");
      assert.equal(payment.checkoutUrl, undefined);
      assert.equal(payment.virtualAccountNumber, "1260257501");
      assert.equal(payment.bankName, "Paystack-Titan");
      assert.equal(payment.accountName, "NEO-COLLECTIONS");
      assert.equal(requestBody?.amount, 26_000_00);
      assert.equal(requestBody?.currency, "NGN");
      assert.equal(typeof (requestBody?.bank_transfer as { account_expires_at?: unknown })?.account_expires_at, "string");
      assert.equal(requestBody && "callback_url" in requestBody, false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

test("Paystack webhook verifies the raw-body signature before confirming payment", async () => {
  await withPaymentFixtureAsync(async (db, fixture) => {
    const provider = createPaystackPaymentProvider({ secretKey: "sk_test_paystack", baseUrl: "https://paystack.test" });
    const originalFetch = globalThis.fetch;

    try {
      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            status: true,
            data: {
              authorization_url: "https://checkout.paystack.test/pay/neo",
              reference: "paystack-ref-1",
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )) as typeof fetch;

      const payment = await initiatePaymentAsync(db, {
        orderId: fixture.orderId,
        method: "payment_link",
        provider,
        actor: { actorType: "user", actorId: fixture.buyerId },
      });
      const order = await getOrder(db, fixture.orderId);
      const rawBody = JSON.stringify({
        event: "charge.success",
        data: {
          id: 12345,
          reference: payment.providerReference,
          status: "success",
          amount: payment.amount,
          fees: 390_00,
          currency: payment.currency,
          metadata: { orderId: order.id, orderNumber: order.orderNumber },
          paid_at: "2026-07-05T12:00:00.000Z",
          customer: { first_name: "Ada", last_name: "Buyer", email: "ada@example.com" },
        },
      });
      const signature = createHmac("sha512", "sk_test_paystack").update(rawBody).digest("hex");

      await assert.rejects(
        async () =>
          await processPaymentWebhook(db, {
            provider,
            payload: { rawBody, signature: "bad" },
          }),
        /Invalid Paystack webhook signature/,
      );

      const result = await processPaymentWebhook(db, {
        provider,
        payload: { rawBody, signature },
      });

      assert.equal(result.payment.status, "confirmed");
      assert.equal(result.payment.providerFee, 390_00);
      assert.equal(result.payment.payerName, "Ada Buyer");
      assert.equal(result.order.status, "paid");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

test("Paystack rejects missing or mismatched amount, currency, reference, status, and order metadata", async () => {
  await withPaymentFixtureAsync(async (db, fixture) => {
    const provider = createPaystackPaymentProvider({ secretKey: "sk_test_paystack", baseUrl: "https://paystack.test" });
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async () => new Response(JSON.stringify({ status: true, data: { authorization_url: "https://checkout.paystack.test/pay/neo", reference: "paystack-mismatch-ref" } }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
      const payment = await initiatePaymentAsync(db, { orderId: fixture.orderId, method: "payment_link", provider, actor: { actorType: "user", actorId: fixture.buyerId } });
      const order = await getOrder(db, fixture.orderId);
      const base = {
        event: "charge.success",
        data: {
          id: 98765,
          reference: payment.providerReference,
          status: "success",
          amount: payment.amount,
          currency: payment.currency,
          metadata: { orderId: order.id, orderNumber: order.orderNumber },
        },
      };
      const cases: Array<{ name: string; payload: unknown; error: RegExp }> = [
        { name: "missing amount", payload: { ...base, data: { ...base.data, amount: undefined } }, error: /amount/i },
        { name: "wrong amount", payload: { ...base, data: { ...base.data, amount: payment.amount + 1 } }, error: /amount mismatch/i },
        { name: "missing currency", payload: { ...base, data: { ...base.data, currency: undefined } }, error: /currency/i },
        { name: "wrong currency", payload: { ...base, data: { ...base.data, currency: "USD" } }, error: /currency/i },
        { name: "missing status", payload: { ...base, data: { ...base.data, status: undefined } }, error: /status/i },
        { name: "wrong status", payload: { ...base, data: { ...base.data, status: "processing" } }, error: /status/i },
        { name: "invalid provider fee", payload: { ...base, data: { ...base.data, fees: -1 } }, error: /provider fee/i },
        { name: "missing metadata", payload: { ...base, data: { ...base.data, metadata: undefined } }, error: /metadata/i },
        { name: "wrong order id", payload: { ...base, data: { ...base.data, metadata: { ...base.data.metadata, orderId: "wrong-order" } } }, error: /order id mismatch/i },
        { name: "wrong order number", payload: { ...base, data: { ...base.data, metadata: { ...base.data.metadata, orderNumber: "NEO-WRONG" } } }, error: /order number mismatch/i },
        { name: "wrong reference", payload: { ...base, data: { ...base.data, reference: "wrong-reference" } }, error: /Payment not found/i },
      ];

      for (const item of cases) {
        const rawBody = JSON.stringify(item.payload);
        const signature = createHmac("sha512", "sk_test_paystack").update(rawBody).digest("hex");
        await assert.rejects(async () => await processPaymentWebhook(db, { provider, payload: { rawBody, signature } }), item.error, item.name);
      }
      assert.equal((await paymentForOrder(db, order.id))?.status, "pending");
      assert.equal((await getOrder(db, order.id)).status, "payment_pending");
      assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM payment_webhook_events"))?.count, 0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

test("Paystack accepts a signed Pay with Transfer rejection without treating it as settlement", () => {
  const secret = "sk_test_transfer_rejection";
  const provider = createPaystackPaymentProvider({ secretKey: secret });
  const rawBody = JSON.stringify({
    event: "bank.transfer.rejected",
    data: { id: 991, reference: "NEO-PWT-REJECTED", amount: 50_000, currency: "NGN", reason: "incorrect amount" },
  });
  const event = provider.parseWebhook({ rawBody, signature: createHmac("sha512", secret).update(rawBody).digest("hex") });
  assert.equal(event.kind, undefined);
  assert.equal(event.status, "failed");
  assert.equal(event.providerReference, "NEO-PWT-REJECTED");
  assert.equal(event.orderId, undefined);
  assert.equal(event.orderNumber, undefined);
});

test("Paystack parses signed refund and chargeback evidence without treating it as a payment capture", () => {
  const provider = createPaystackPaymentProvider({ secretKey: "sk_test_adjustments", baseUrl: "https://paystack.test" });
  const parse = (payload: unknown) => {
    const rawBody = JSON.stringify(payload);
    return provider.parseWebhook({ rawBody, signature: createHmac("sha512", "sk_test_adjustments").update(rawBody).digest("hex") });
  };
  const refund = parse({ event: "refund.processed", data: { id: 71, transaction_reference: "payment-ref-1", refund_reference: "refund-ref-1", amount: 500_00, currency: "NGN" } });
  assert.equal(refund.kind, "adjustment");
  if (refund.kind !== "adjustment") assert.fail("Expected payment adjustment event");
  assert.deepEqual({ type: refund.adjustmentType, status: refund.status, amount: refund.amount }, { type: "refund", status: "succeeded", amount: 500_00 });

  const opened = parse({ event: "charge.dispute.create", data: { id: 72, refund_amount: 400_00, currency: "NGN", transaction: { reference: "payment-ref-1" } } });
  assert.equal(opened.kind, "adjustment");
  if (opened.kind !== "adjustment") assert.fail("Expected payment adjustment event");
  assert.equal(opened.status, "opened");

  const resolved = (resolution: string) => {
    const event = parse({ event: "charge.dispute.resolve", data: { id: 72, refund_amount: 400_00, currency: "NGN", resolution, transaction: { reference: "payment-ref-1" } } });
    return event.kind === "adjustment" ? event.status : undefined;
  };
  assert.deepEqual(["merchant-accepted", "auto-accepted", "declined"].map(resolved), ["lost", "lost", "won"]);
  assert.throws(() => resolved("something-new"), /Unsupported Paystack dispute resolution/);
});

test("Flutterwave provider initializes hosted checkout with integrity fields", async () => {
  await withPaymentFixtureAsync(async (db, fixture) => {
    const originalFetch = globalThis.fetch;
    const provider = createFlutterwavePaymentProvider({ secretKey: "FLWSECK_TEST-neo", webhookSecret: "flutterwave-webhook", baseUrl: "https://flutterwave.test/v3" });
    let requestBody: Record<string, unknown> | undefined;

    try {
      globalThis.fetch = (async (url, init) => {
        assert.equal(url, "https://flutterwave.test/v3/payments");
        assert.equal((Object.fromEntries(new Headers(init?.headers)) as Record<string, string>).authorization, "Bearer FLWSECK_TEST-neo");
        requestBody = JSON.parse(await new Response(init?.body).text()) as Record<string, unknown>;
        return new Response(JSON.stringify({ status: "success", data: { link: "https://checkout.flutterwave.test/neo" } }), { status: 200, headers: { "content-type": "application/json" } });
      }) as typeof fetch;

      const payment = await initiatePaymentAsync(db, {
        orderId: fixture.orderId,
        method: "payment_link",
        provider,
        callbackUrl: "https://neo.example/orders/NEO-20260705-ABC123",
        actor: { actorType: "user", actorId: fixture.buyerId },
      });

      assert.equal(payment.provider, "flutterwave");
      assert.equal(payment.checkoutUrl, "https://checkout.flutterwave.test/neo");
      assert.equal(requestBody?.amount, 26_000);
      assert.equal(requestBody?.currency, "NGN");
      assert.equal(requestBody?.redirect_url, "https://neo.example/orders/NEO-20260705-ABC123");
      assert.equal(requestBody?.tx_ref, `${(await getOrder(db, fixture.orderId)).orderNumber}-P1`);
      assert.match(String(requestBody?.payload_hash), /^[a-f0-9]{64}$/);
      assert.equal((requestBody?.customer as { email?: string }).email?.includes("@neo.africa"), true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

test("queued payment initialization uses one stable provider key and persists success before completion", async () => {
  await withPaymentFixtureAsync(async (db, fixture) => {
    let calls = 0;
    let idempotencyKey: string | undefined;
    const provider: PaymentProvider = {
      name: "paystack",
      initiatePayment(request) {
        calls += 1;
        idempotencyKey = request.idempotencyKey;
        return { providerReference: "paystack-stable-1", method: "payment_link", status: "pending", checkoutUrl: "https://pay.test/stable" };
      },
      parseWebhook: mockPaymentProvider.parseWebhook,
    };
    const payment = await queuePaymentInitialization(db, {
      orderId: fixture.orderId,
      method: "payment_link",
      provider,
      actor: { actorType: "user", actorId: fixture.buyerId },
      traceId: "trace-payment-1",
    });
    const commandRow = await db.queryOne<{ id: string }>("SELECT id FROM outbox_commands WHERE action_id = $1", [payment.id]);
    assert.ok(commandRow);
    const command = await getOutboxCommand<PaymentInitializeCommandPayload>(db, commandRow.id);
    assert.equal(payment.providerReference, `outbox:${command.id}`);
    const delivered = await deliverPaymentInitializationCommand(db, command, provider);
    assert.equal(delivered.providerReference, "paystack-stable-1");
    assert.equal(idempotencyKey, command.idempotencyKey);
    assert.equal((await paymentForOrder(db, fixture.orderId))?.checkoutUrl, "https://pay.test/stable");
    await deliverPaymentInitializationCommand(db, command, provider);
    assert.equal(calls, 1);
  });
});

test("Paystack payment HTTP 503 telemetry follows the queue's existing final disposition", async () => {
  await withPaymentFixtureAsync(async (db, fixture) => {
    const writer = createQueueTelemetryWriter(db, () => undefined);
    const originalFetch = globalThis.fetch;
    const paths: string[] = [];
    globalThis.fetch = async (url) => {
      paths.push(new URL(String(url)).pathname);
      return Response.json({ status: false, message: "Unavailable" }, { status: 503 });
    };
    try {
      const provider = observePaymentProvider(createPaystackPaymentProvider({ secretKey: "synthetic", baseUrl: "https://payment.example.test" }));
      const payment = await queuePaymentInitialization(db, {
        orderId: fixture.orderId, method: "payment_link", provider,
        actor: { actorType: "user", actorId: fixture.buyerId }, traceId: "synthetic-payment-503",
      });
      const result = await writer.observePass("test", () => runDurableWorkerOnce(db, {
        inbox: () => undefined,
        outbox: (command) => deliverPaymentInitializationCommand(db, command as Parameters<typeof deliverPaymentInitializationCommand>[1], provider),
      }), (pass) => pass.outbox);
      assert.equal(result.outbox?.status, "dead_letter");
      assert.equal(result.outbox?.actionId, payment.id);
      assert.equal((await paymentForOrder(db, fixture.orderId))?.status, "pending");
      assert.deepEqual(paths, ["/transaction/initialize"]);
      const deadline = performance.now() + 6_000;
      const samples = () => db.query("SELECT outcome, attempts FROM neo_provider_attempt_minutes WHERE capability = 'payment'");
      let rows = await samples();
      while (rows.length === 0 && performance.now() < deadline) {
        await delay(30);
        rows = await samples();
      }
      assert.deepEqual(rows, [{ outcome: "final_failure", attempts: 1 }]);
    } finally {
      globalThis.fetch = originalFetch;
      await writer.close();
    }
  });
});

test("queued transfer initialization sends verified account details inside WhatsApp", async () => {
  await withPaymentFixtureAsync(async (db, fixture) => {
    const provider: PaymentProvider = {
      name: "paystack",
      initiatePayment() {
        return {
          providerReference: "paystack-transfer-1",
          method: "bank_transfer",
          status: "pending",
          virtualAccountNumber: "1260257501",
          bankName: "Paystack-Titan",
          accountName: "NEO-COLLECTIONS",
        };
      },
      parseWebhook: mockPaymentProvider.parseWebhook,
    };
    const payment = await queuePaymentInitialization(db, {
      orderId: fixture.orderId,
      method: "bank_transfer",
      provider,
      actor: { actorType: "user", actorId: fixture.buyerId },
      traceId: "trace-payment-transfer",
      notification: { chatSessionId: "chat-transfer-1", phoneNumber: "+2348090001111", provider: "meta" },
    });
    const commandRow = await db.queryOne<{ id: string }>("SELECT id FROM outbox_commands WHERE action_id = $1", [payment.id]);
    assert.ok(commandRow);
    await deliverPaymentInitializationCommand(db, await getOutboxCommand<PaymentInitializeCommandPayload>(db, commandRow.id), provider);

    const notification = await db.queryOne<{ canonical_payload_json: string }>(
      "SELECT canonical_payload_json FROM outbox_commands WHERE command_type = 'whatsapp_send' AND aggregate_id = $1",
      ["chat-transfer-1"],
    );
    const payload = JSON.parse(notification?.canonical_payload_json ?? "{}") as { message?: { body?: string } };
    const order = await getOrder(db, fixture.orderId);
    assert.match(payload.message?.body ?? "", /Payment instructions for Ankara Dress/);
    assert.match(payload.message?.body ?? "", /Paystack-Titan 1260257501/);
    assert.match(payload.message?.body ?? "", /NEO-COLLECTIONS/);
    assert.match(payload.message?.body ?? "", new RegExp(`Payment reference: ${order.orderNumber}`));
    assert.doesNotMatch(payload.message?.body ?? "", new RegExp(`checkout ${order.orderNumber}`, "i"));
    assert.match(payload.message?.body ?? "", /Neo will confirm your payment and order here after the provider webhook verifies the transfer/);
    assert.doesNotMatch(payload.message?.body ?? "", /order .* is now confirmed|payment confirmed/i);
    assert.doesNotMatch(payload.message?.body ?? "", /open|link|tracking/i);
  });
});

test("provider success followed by local payment persistence failure reconciles without a second provider effect", async () => {
  await withPaymentFixtureAsync(async (db, fixture) => {
    let providerCalls = 0;
    const provider: PaymentProvider = {
      name: "paystack",
      initiatePayment() {
        providerCalls += 1;
        return { providerReference: "paystack-ambiguous-1", method: "payment_link", status: "pending", checkoutUrl: "https://pay.test/ambiguous" };
      },
      parseWebhook: mockPaymentProvider.parseWebhook,
    };
    const payment = await queuePaymentInitialization(db, {
      orderId: fixture.orderId,
      method: "payment_link",
      provider,
      actor: { actorType: "user", actorId: fixture.buyerId },
      traceId: "trace-payment-local-failure",
    });
    const commandRow = await db.queryOne<{ id: string }>("SELECT id FROM outbox_commands WHERE action_id = $1", [payment.id]);
    assert.ok(commandRow);
    const failingDb = failNextQueuedPaymentPersistence(db);

    const first = await runDurableWorkerOnce(db, {
      inbox: () => undefined,
      outbox: (command) => deliverPaymentInitializationCommand(failingDb, command as Parameters<typeof deliverPaymentInitializationCommand>[1], provider),
    }, { workerId: "payment-local-failure" });

    assert.equal(providerCalls, 1);
    assert.equal(first.outbox?.status, "reconciling");
    assert.equal(first.outbox?.providerReference, "paystack-ambiguous-1");
    assert.equal((await paymentForOrder(db, fixture.orderId))?.providerReference, `outbox:${commandRow.id}`);

    const recovered = await reconcileProviderCommandSucceeded(db, commandRow.id, {
      actor: { actorType: "admin", actorId: "ops-1" },
      note: "Retry the recorded provider result after the local commit failure.",
    });

    assert.equal(recovered.status, "completed");
    assert.equal(providerCalls, 1);
    assert.equal((await paymentForOrder(db, fixture.orderId))?.providerReference, "paystack-ambiguous-1");
    assert.equal((await paymentForOrder(db, fixture.orderId))?.checkoutUrl, "https://pay.test/ambiguous");
  });
});

test("payment reconciliation restores a provider-success result before completing the command", async () => {
  await withPaymentFixtureAsync(async (db, fixture) => {
    const payment = await queuePaymentInitialization(db, {
      orderId: fixture.orderId, method: "payment_link", provider: { ...mockPaymentProvider, name: "paystack" },
      actor: { actorType: "user", actorId: fixture.buyerId }, traceId: "trace-payment-reconcile",
    });
    const commandRow = await db.queryOne<{ id: string }>("SELECT id FROM outbox_commands WHERE action_id = $1", [payment.id]);
    assert.ok(commandRow);
    const response = { providerReference: "paystack-reconciled-1", method: "payment_link", status: "pending", checkoutUrl: "https://pay.test/reconciled" };
    await db.execute("UPDATE outbox_commands SET status = 'reconciling', reconciliation_status = 'pending', provider_reference = $1, response_json = $2 WHERE id = $3",
      [response.providerReference, JSON.stringify(response), commandRow.id]);

    const reconciled = await reconcileProviderCommandSucceeded(db, commandRow.id, {
      actor: { actorType: "admin", actorId: "ops-1" }, note: "Confirmed in Paystack dashboard",
    });

    assert.equal(reconciled.status, "completed");
    assert.equal(reconciled.reconciliationStatus, "succeeded");
    assert.equal((await paymentForOrder(db, fixture.orderId))?.providerReference, response.providerReference);
    assert.equal((await paymentForOrder(db, fixture.orderId))?.checkoutUrl, response.checkoutUrl);
  });
});

test("Flutterwave webhook verifies HMAC, amount, currency, and duplicate event identity", async () => {
  await withPaymentFixtureAsync(async (db, fixture) => {
    const originalFetch = globalThis.fetch;
    const provider = createFlutterwavePaymentProvider({ secretKey: "FLWSECK_TEST-neo", webhookSecret: "flutterwave-webhook", baseUrl: "https://flutterwave.test/v3" });

    try {
      globalThis.fetch = (async () => new Response(JSON.stringify({ status: "success", data: { link: "https://checkout.flutterwave.test/neo" } }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
      const payment = await initiatePaymentAsync(db, {
        orderId: fixture.orderId,
        provider,
        callbackUrl: "https://neo.example/orders/NEO-20260705-ABC123",
        actor: { actorType: "user", actorId: fixture.buyerId },
      });
      const event = (amount: number) => JSON.stringify({
        id: "wbk_flutterwave_1",
        type: "charge.completed",
        data: { id: 321, tx_ref: payment.providerReference, status: "succeeded", amount, app_fee: 390, currency: "NGN", created_at: "2026-07-12T10:00:00.000Z", customer: { name: "Ada Buyer" } },
      });
      const signed = (rawBody: string) => createHmac("sha256", "flutterwave-webhook").update(rawBody).digest("base64");

      await assert.rejects(async () => await processPaymentWebhook(db, { provider, payload: { rawBody: event(26_000), signature: "bad" } }), /Invalid Flutterwave webhook signature/);
      const wrongAmount = event(25_000);
      await assert.rejects(async () => await processPaymentWebhook(db, { provider, payload: { rawBody: wrongAmount, signature: signed(wrongAmount) } }), /Payment amount mismatch/);
      const rawBody = event(26_000);
      const result = await processPaymentWebhook(db, { provider, payload: { rawBody, signature: signed(rawBody) } });
      const duplicate = await processPaymentWebhook(db, { provider, payload: { rawBody, signature: signed(rawBody) } });

      assert.equal(result.payment.status, "confirmed");
      assert.equal(result.payment.providerFee, 390_00);
      assert.equal(result.payment.payerName, "Ada Buyer");
      assert.equal(result.order.status, "paid");
      assert.equal(duplicate.duplicate, true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

test("Flutterwave parses signed refund completion and chargeback lifecycle events", () => {
  const provider = createFlutterwavePaymentProvider({ secretKey: "FLWSECK_TEST-neo", webhookSecret: "flutterwave-adjustments", baseUrl: "https://flutterwave.test/v3" });
  const parse = (payload: unknown) => {
    const rawBody = JSON.stringify(payload);
    return provider.parseWebhook({ rawBody, signature: createHmac("sha256", "flutterwave-adjustments").update(rawBody).digest("base64") });
  };
  const refund = parse({ id: "fw-refund-event", type: "refund.completed", data: { id: 81, refund_id: "fw-refund-1", tx_ref: "fw-payment-1", status: "succeeded", amount: 25, currency: "NGN", created_at: "2026-07-15T12:00:00.000Z" } });
  assert.equal(refund.kind, "adjustment");
  if (refund.kind !== "adjustment") assert.fail("Expected payment adjustment event");
  assert.equal(refund.amount, 2_500);
  assert.equal(refund.status, "succeeded");

  const chargeback = parse({ id: "fw-chargeback-event", event: "chargeback.initiated", data: { id: 82, tx_ref: "fw-payment-1", status: "initiated", amount: 25, currency: "NGN", created_at: "2026-07-15T12:01:00.000Z" } });
  assert.equal(chargeback.kind, "adjustment");
  if (chargeback.kind !== "adjustment") assert.fail("Expected payment adjustment event");
  assert.equal(chargeback.status, "opened");
});

test("initiates a mock payment and links it to the order", async () => {
  await withPaymentFixture(async (db, fixture) => {
    const payment = await initiatePayment(db, {
      orderId: fixture.orderId,
      actor: { actorType: "user", actorId: fixture.buyerId },
    });
    const order = await getOrder(db, fixture.orderId);
    const orderLogs = await auditLogsForEntity(db, "order", fixture.orderId);
    const paymentLogs = await auditLogsForEntity(db, "payment", payment.id);

    assert.equal(payment.provider, "mock");
    assert.equal(payment.method, "bank_transfer");
    assert.equal(payment.status, "pending");
    assert.equal(payment.amount, 26_000_00);
    assert.equal(payment.neoReference, order.orderNumber);
    assert.equal(payment.virtualAccountNumber, "0000000000");
    assert.equal(order.status, "payment_pending");
    assert.equal(order.paymentId, payment.id);
    assert.equal((await paymentForOrder(db, fixture.orderId))?.id, payment.id);
    assert.equal(orderLogs.at(-1)?.action, "order.status_changed");
    assert.equal(paymentLogs[0]?.action, "payment.initiated");
  });
});

test("confirmed mock webhook moves payment and order to confirmed/paid", async () => {
  await withPaymentFixture(async (db, fixture) => {
    const payment = await initiatePayment(db, {
      orderId: fixture.orderId,
      actor: { actorType: "user", actorId: fixture.buyerId },
    });
    const result = await processPaymentWebhook(db, {
      payload: {
        eventId: "evt-confirm-1",
        providerReference: payment.providerReference,
        status: "confirmed",
        payerName: "Ada Buyer",
        confirmedAt: "2026-07-04T12:00:00.000Z",
      },
    });
    const paymentLogs = await auditLogsForEntity(db, "payment", payment.id);
    const orderLogs = await auditLogsForEntity(db, "order", fixture.orderId);

    assert.equal(result.duplicate, false);
    assert.equal(result.payment.status, "confirmed");
    assert.equal(result.payment.payerName, "Ada Buyer");
    assert.equal(result.payment.confirmedAt, "2026-07-04T12:00:00.000Z");
    assert.equal(result.order.status, "paid");
    assert.equal(paymentLogs.map((log) => log.action).join(","), "payment.initiated,payment.status_changed");
    assert.deepEqual(
      orderLogs.map((log) => log.action),
      ["order.created", "order.status_changed", "order.status_changed"],
    );
    assert.match(orderLogs.at(-1)?.before_snapshot ?? "", /"status":"payment_pending"/);
    assert.match(orderLogs.at(-1)?.after_snapshot ?? "", /"status":"paid"/);
  });
});

test("duplicate mock webhooks do not duplicate side effects", async () => {
  await withPaymentFixture(async (db, fixture) => {
    const payment = await initiatePayment(db, {
      orderId: fixture.orderId,
      actor: { actorType: "user", actorId: fixture.buyerId },
    });
    const payload = {
      eventId: "evt-confirm-duplicate",
      providerReference: payment.providerReference,
      status: "confirmed",
      payerName: "Ada Buyer",
    };

    await processPaymentWebhook(db, { payload });
    const firstPaymentLogs = (await auditLogsForEntity(db, "payment", payment.id)).length;
    const firstOrderLogs = (await auditLogsForEntity(db, "order", fixture.orderId)).length;
    const duplicate = await processPaymentWebhook(db, { payload });
    const secondPaymentLogs = (await auditLogsForEntity(db, "payment", payment.id)).length;
    const secondOrderLogs = (await auditLogsForEntity(db, "order", fixture.orderId)).length;
    const webhookEvents = await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM payment_webhook_events");
    assert.ok(webhookEvents);

    assert.equal(duplicate.duplicate, true);
    assert.equal(duplicate.payment.status, "confirmed");
    assert.equal(duplicate.order.status, "paid");
    assert.equal(secondPaymentLogs, firstPaymentLogs);
    assert.equal(secondOrderLogs, firstOrderLogs);
    assert.equal(webhookEvents.count, 1);
  });
});

test("failed webhook updates payment without marking order paid", async () => {
  await withPaymentFixture(async (db, fixture) => {
    const payment = await initiatePayment(db, {
      orderId: fixture.orderId,
      actor: { actorType: "user", actorId: fixture.buyerId },
    });
    const result = await processPaymentWebhook(db, {
      payload: {
        eventId: "evt-failed-1",
        providerReference: payment.providerReference,
        status: "failed",
      },
    });

    assert.equal(result.payment.status, "failed");
    assert.equal(result.order.status, "payment_pending");
  });
});

test("manual reconciliation can confirm a failed payment with an admin audit reason", async () => {
  await withPaymentFixture(async (db, fixture) => {
    const payment = await initiatePayment(db, {
      orderId: fixture.orderId,
      actor: { actorType: "user", actorId: fixture.buyerId },
    });

    await processPaymentWebhook(db, {
      payload: {
        eventId: "evt-failed-before-admin-reconcile",
        providerReference: payment.providerReference,
        status: "failed",
      },
    });

    const result = await reconcilePaymentManually(db, {
      actor: { actorType: "admin", actorId: "ops-admin-1" },
      decision: "confirm",
      paymentId: payment.id,
      reason: "Provider dashboard shows late successful settlement.",
    });
    const paymentLogs = await auditLogsForEntity(db, "payment", payment.id);
    const orderLogs = await auditLogsForEntity(db, "order", fixture.orderId);

    assert.equal(result.payment.status, "confirmed");
    assert.equal(result.order.status, "paid");
    assert.equal((await paymentForOrder(db, fixture.orderId))?.status, "confirmed");
    assert.equal(paymentLogs.at(-1)?.action, "payment.reconciled_by_admin");
    assert.match(paymentLogs.at(-1)?.after_snapshot ?? "", /late successful settlement/);
    assert.match(orderLogs.at(-1)?.after_snapshot ?? "", /"status":"paid"/);
  });
});

test("buyers submit payment receipts and admins review them", async () => {
  await withPaymentFixtureAsync(async (db, fixture) => {
    const admin = await createUser(db, {
      phoneNumber: "+2348077777777",
      roles: ["ops_admin"],
      name: "Ops Admin",
    });
    const payment = await initiatePayment(db, {
      orderId: fixture.orderId,
      actor: { actorType: "user", actorId: fixture.buyerId },
    });

    await assert.rejects(
      async () =>
        await submitPaymentReceipt(db, {
          buyerId: fixture.buyerId,
          paymentId: payment.id,
          receiptUrl: "/uploads/not-real",
        }),
      /must be uploaded through Neo private storage/,
    );
    await assert.rejects(
      async () =>
        await submitPaymentReceipt(db, {
          buyerId: admin.id,
          paymentId: payment.id,
          receiptUrl: "/uploads/not-real",
        }),
      /Only this order's buyer/,
    );

    const receiptPath = await createPrivateUploadPath(db, testEnv, {
      orderId: fixture.orderId,
      ownerUserId: fixture.buyerId,
      purpose: "payment_receipt",
    });
    const receipt = await submitPaymentReceipt(db, {
      buyerId: fixture.buyerId,
      paymentId: payment.id,
      receiptUrl: receiptPath,
    });

    assert.equal(receipt.status, "pending_review");
    assert.equal(receipt.receiptUrl, receiptPath);
    assert.equal((await latestPaymentReceiptForPayment(db, payment.id))?.id, receipt.id);
    await assert.rejects(
      async () =>
        await submitPaymentReceipt(db, {
          buyerId: fixture.buyerId,
          paymentId: payment.id,
          receiptUrl: receiptPath,
        }),
      /already awaiting review/,
    );

    const rejected = await reviewPaymentReceipt(db, {
      actor: { actorType: "admin", actorId: admin.id },
      decision: "reject",
      receiptId: receipt.id,
      reason: "Receipt amount does not match the order.",
    });

    assert.equal(rejected.receipt.status, "rejected");
    assert.equal(rejected.payment.status, "pending");
    assert.equal(rejected.order.status, "payment_pending");

    const replacementPath = await createPrivateUploadPath(db, testEnv, {
      orderId: fixture.orderId,
      ownerUserId: fixture.buyerId,
      purpose: "payment_receipt",
      fileName: "replacement.png",
      contentType: "image/png",
    });
    const replacement = await submitPaymentReceipt(db, {
      buyerId: fixture.buyerId,
      paymentId: payment.id,
      receiptUrl: replacementPath,
    });
    const confirmed = await reviewPaymentReceipt(db, {
      actor: { actorType: "admin", actorId: admin.id },
      decision: "confirm",
      receiptId: replacement.id,
      reason: "Bank statement matches order reference.",
    });
    const receiptLogs = await auditLogsForEntity(db, "payment_receipt", replacement.id);

    assert.equal(confirmed.receipt.status, "confirmed");
    assert.equal(confirmed.payment.status, "confirmed");
    assert.equal(confirmed.order.status, "paid");
    assert.equal((await paymentForOrder(db, fixture.orderId))?.status, "confirmed");
    assert.deepEqual(
      receiptLogs.map((log) => log.action),
      ["payment_receipt.submitted", "payment_receipt.reviewed"],
    );
  });
});

const testEnv: RuntimeEnv = {
  APP_ENV: "test",
  APP_URL: "http://127.0.0.1:3000",
  DATABASE_URL: "postgresql://neo:neo@127.0.0.1:5432/neo_test",
  RUN_LIVE_INTEGRATION_TESTS: false,
  MOCK_WHATSAPP_PROVIDER: true,
  MOCK_PAYMENT_PROVIDER: true,
  MOCK_LOGISTICS_PROVIDER: true,
  MOCK_AI_PROVIDER: true,
  MOCK_IDENTITY_PROVIDER: true,
  MOCK_UPLOAD_PROVIDER: true,
};

function assertPaymentProviderContract(provider: PaymentProvider): void {
  const initiated = provider.initiatePayment({
    orderId: "order-1",
    orderNumber: "NEO-20260704-ABC123",
    amount: 10_000_00,
    currency: "NGN",
    method: "bank_transfer",
  });
  assert.ok(!(initiated instanceof Promise));
  const event = provider.parseWebhook({
    eventId: "evt-1",
    providerReference: initiated.providerReference,
    status: "confirmed",
  });

  assert.equal(provider.name, "mock");
  assert.equal(initiated.method, "bank_transfer");
  assert.equal(initiated.status, "pending");
  assert.ok(initiated.providerReference);
  assert.equal(event.status, "confirmed");
  assert.equal(event.providerReference, initiated.providerReference);
}

async function withPaymentFixtureAsync(
  fn: (
    db: AppDatabase,
    fixture: {
      buyerId: string;
      merchantId: string;
      storeId: string;
      orderId: string;
    },
  ) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "neo-payments-"));
  const db = openTestDatabase();

  try {
    await runMigrations(db);
    const buyer = await createUser(db, {
      phoneNumber: "+2348011111111",
      roles: ["buyer"],
    });
    const owner = await createUser(db, {
      phoneNumber: "+2348022222222",
      roles: ["merchant_owner"],
    });
    const merchant = await createMerchant(db, {
      ownerUserId: owner.id,
      businessName: "Ada Store",
      category: "fashion",
      whatsappNumber: owner.phoneNumber,
    });
    const store = await createStore(db, {
      merchantId: merchant.id,
      name: "Ada Store",
      slug: `ada-store-${Math.random().toString(36).slice(2)}`,
    });
    const product = await createProduct(db, {
      storeId: store.id,
      title: "Ankara Dress",
      category: "fashion",
      basePrice: 25_000_00,
    });
    const variant = await createProductVariant(db, {
      productId: product.id,
      sku: `ANK-${Math.random().toString(36).slice(2)}`,
      name: "Small",
      price: 25_000_00,
      initialStock: 5,
    });

    await publishProduct(db, product.id);

    const order = await createOrderFromVariant(db, {
      buyerId: buyer.id,
      merchantId: merchant.id,
      storeId: store.id,
      productVariantId: variant.id,
      quantity: 1,
      deliveryFee: 1_000_00,
      actor: { actorType: "user", actorId: buyer.id },
    });

    await fn(db, {
      buyerId: buyer.id,
      merchantId: merchant.id,
      storeId: store.id,
      orderId: order.id,
    });
  } finally {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function failNextQueuedPaymentPersistence(db: AppDatabase): AppDatabase {
  let failed = false;
  let proxy: AppDatabase;
  proxy = new Proxy(db, {
    get(target, property, receiver) {
      if (property === "execute") {
        return async (sql: string, params?: unknown[]) => {
          if (!failed && sql.includes("UPDATE payments SET provider_reference")) {
            failed = true;
            throw new Error("injected queued payment persistence failure");
          }
          return await target.execute(sql, params);
        };
      }
      if (property === "transaction") {
        return <T>(action: (transaction: AppDatabase) => Promise<T> | T) => target.transaction(() => action(proxy));
      }
      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return proxy;
}

async function withPaymentFixture(
  fn: (
    db: AppDatabase,
    fixture: {
      buyerId: string;
      merchantId: string;
      storeId: string;
      orderId: string;
    },
  ) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "neo-payments-"));
  const db = openTestDatabase();

  try {
    await runMigrations(db);
    const buyer = await createUser(db, {
      phoneNumber: "+2348011111111",
      roles: ["buyer"],
    });
    const owner = await createUser(db, {
      phoneNumber: "+2348022222222",
      roles: ["merchant_owner"],
    });
    const merchant = await createMerchant(db, {
      ownerUserId: owner.id,
      businessName: "Ada Store",
      category: "fashion",
      whatsappNumber: owner.phoneNumber,
    });
    const store = await createStore(db, {
      merchantId: merchant.id,
      name: "Ada Store",
      slug: `ada-store-${Math.random().toString(36).slice(2)}`,
    });
    const product = await createProduct(db, {
      storeId: store.id,
      title: "Ankara Dress",
      category: "fashion",
      basePrice: 25_000_00,
    });
    const variant = await createProductVariant(db, {
      productId: product.id,
      sku: `ANK-${Math.random().toString(36).slice(2)}`,
      name: "Small",
      price: 25_000_00,
      initialStock: 5,
    });

    await publishProduct(db, product.id);

    const order = await createOrderFromVariant(db, {
      buyerId: buyer.id,
      merchantId: merchant.id,
      storeId: store.id,
      productVariantId: variant.id,
      quantity: 1,
      deliveryFee: 1_000_00,
      actor: { actorType: "user", actorId: buyer.id },
    });

    await fn(db, {
      buyerId: buyer.id,
      merchantId: merchant.id,
      storeId: store.id,
      orderId: order.id,
    });
  } finally {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
