import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { createProduct, createProductVariant } from "../src/commerce/catalog";
import { createMerchant, createStore, createUser } from "../src/commerce/commerce";
import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { enqueueOutboxCommand, receiveInboxEvent } from "../src/shared/durable-queue";
import { reconcileFinancialPeriod } from "../src/shared/finance/reconciliation";
import {
  assertOperationalEffectClear,
  executeOperationalEffect,
  operationsConvergenceCases,
  operationsConvergenceScannerSnapshot,
  runOperationsConvergenceScan,
} from "../src/shared/operations/convergence-scanner";
import { createOrderFromVariant } from "../src/commerce/orders";

const NOW = "2026-07-28T12:00:00.000Z";
const OLD = "2026-07-28T10:00:00.000Z";
const THRESHOLDS = {
  agedCommandMs: 1_000,
  missingCallbackMs: 1_000,
  staleReservationMs: 1_000,
  catalogueConvergenceMs: 1_000,
};

test("shadow, blocking, restart, and recovery preserve one owned case and only its dependent effect", async () => {
  const db = await scannerDb();
  try {
    const owner = await createUser(db, { phoneNumber: "+2348011114101", roles: ["ops_admin"] });
    const command = (await enqueueOutboxCommand(db, {
      commandType: "payment_initialize",
      aggregateType: "order",
      aggregateId: "order-scanner-1",
      payload: { paymentId: "payment-scanner-1" },
      idempotencyKey: "scanner:aged-payment",
      orderingSequence: 0,
      provider: "paystack",
      traceId: "trace-scanner-aged",
      now: OLD,
    })).command;

    const shadow = await runOperationsConvergenceScan(db, {
      idempotencyKey: "scanner-run-shadow-1",
      ownerAdminId: owner.id,
      mode: "shadow",
      thresholds: THRESHOLDS,
      now: NOW,
    });
    const restarted = await runOperationsConvergenceScan(db, {
      idempotencyKey: "scanner-run-shadow-1",
      ownerAdminId: owner.id,
      mode: "shadow",
      thresholds: THRESHOLDS,
      now: NOW,
    });

    assert.equal(restarted.id, shadow.id);
    await assert.rejects(
      runOperationsConvergenceScan(db, {
        idempotencyKey: "scanner-run-shadow-1",
        ownerAdminId: owner.id,
        mode: "blocking",
        thresholds: THRESHOLDS,
        now: NOW,
      }),
      /idempotency key was already used with different parameters/i,
    );
    assert.equal(shadow.findingCount, 1);
    assert.equal(shadow.openedCount, 1);
    assert.equal(shadow.activeBlockCount, 0);
    let cases = await operationsConvergenceCases(db);
    assert.equal(cases.length, 1);
    assert.equal(cases[0]?.sourceId, command.id);
    assert.equal(cases[0]?.ownerAdminId, owner.id);
    assert.equal(cases[0]?.occurrenceCount, 1);
    await assertOperationalEffectClear(db, {
      effectType: "payment_initialization",
      scopeType: "order",
      scopeId: "order-scanner-1",
    });

    const blocking = await runOperationsConvergenceScan(db, {
      idempotencyKey: "scanner-run-blocking-1",
      ownerAdminId: owner.id,
      mode: "blocking",
      thresholds: THRESHOLDS,
      now: "2026-07-28T12:00:01.000Z",
    });
    assert.equal(blocking.openedCount, 0);
    assert.equal(blocking.observedCount, 1);
    assert.equal(blocking.activeBlockCount, 1);
    await assert.rejects(
      assertOperationalEffectClear(db, {
        effectType: "payment_initialization",
        scopeType: "order",
        scopeId: "order-scanner-1",
      }),
      /blocked by unresolved operations convergence case/i,
    );
    await assert.doesNotReject(assertOperationalEffectClear(db, {
      effectType: "logistics_booking",
      scopeType: "order",
      scopeId: "order-scanner-1",
    }));
    await assert.doesNotReject(assertOperationalEffectClear(db, {
      effectType: "payment_initialization",
      scopeType: "order",
      scopeId: "another-order",
    }));

    await db.execute(
      "UPDATE outbox_commands SET status = 'cancelled', completed_at = $1, updated_at = $2 WHERE id = $3",
      ["2026-07-28T12:00:02.000Z", "2026-07-28T12:00:02.000Z", command.id],
    );
    const recovery = await runOperationsConvergenceScan(db, {
      idempotencyKey: "scanner-run-recovery-1",
      ownerAdminId: owner.id,
      mode: "blocking",
      thresholds: THRESHOLDS,
      now: "2026-07-28T12:00:03.000Z",
    });
    assert.equal(recovery.findingCount, 0);
    assert.equal(recovery.resolvedCount, 1);
    assert.equal(recovery.activeBlockCount, 0);
    cases = await operationsConvergenceCases(db);
    assert.equal(cases.length, 1);
    assert.equal(cases[0]?.status, "resolved");
    assert.equal(cases[0]?.occurrenceCount, 2);
    await assert.doesNotReject(assertOperationalEffectClear(db, {
      effectType: "payment_initialization",
      scopeType: "order",
      scopeId: "order-scanner-1",
    }));
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM operations_convergence_scans"))?.count, 3);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM operations_convergence_cases"))?.count, 1);
    assert.deepEqual(
      (await db.query<{ event_type: string }>("SELECT event_type FROM operations_convergence_case_events ORDER BY created_at, event_type"))
        .map((row) => row.event_type)
        .sort(),
      ["block_activated", "block_released", "observed", "opened", "resolved"].sort(),
    );
    await assert.rejects(
      db.execute("DELETE FROM operations_convergence_scans WHERE id = $1", [shadow.id]),
      /immutable/i,
    );
    await assert.rejects(
      db.execute("UPDATE operations_convergence_case_events SET event_type = 'observed'"),
      /immutable/i,
    );
  } finally {
    await db.close();
  }
});

test("scanner opens deduplicated cases for missing callbacks, partial effects, stale reservations, and financial divergence", async () => {
  const db = await scannerDb();
  try {
    const owner = await createUser(db, { phoneNumber: "+2348011114102", roles: ["ops_admin"] });
    const fixture = await orderFixture(db);
    await db.execute("UPDATE orders SET updated_at = $1 WHERE id = $2", [OLD, fixture.orderId]);
    await db.execute(
      `INSERT INTO payments (
        id, order_id, provider, method, status, amount, currency, provider_reference, neo_reference,
        virtual_account_number, bank_name, account_name, payer_name, webhook_payload,
        confirmed_at, created_at, updated_at, checkout_url, provider_fee, provider_transaction_id
      ) VALUES ($1, $2, 'paystack', 'card', 'confirmed', 10000, 'NGN', $3, $4,
        NULL, NULL, NULL, NULL, NULL, $5, $6, $7, NULL, NULL, NULL)`,
      ["payment-partial-1", fixture.orderId, "provider-partial-1", "neo-partial-1", OLD, OLD, OLD],
    );

    const reconciling = (await enqueueOutboxCommand(db, {
      commandType: "payment_refund",
      aggregateType: "order",
      aggregateId: fixture.orderId,
      payload: { paymentId: "payment-partial-1" },
      idempotencyKey: "scanner:missing-callback",
      orderingSequence: 0,
      provider: "paystack",
      traceId: "trace-scanner-reconciling",
      now: OLD,
    })).command;
    await db.execute(
      `UPDATE outbox_commands SET status = 'reconciling', reconciliation_status = 'pending',
       provider_reference = 'refund-pending-1', updated_at = $1 WHERE id = $2`,
      [OLD, reconciling.id],
    );

    await reconcileFinancialPeriod(db, {
      actor: { actorType: "system", actorId: "operations-scanner-test" },
      environment: "test",
      provider: "paystack",
      currency: "NGN",
      periodStart: "2026-07-28T08:00:00.000Z",
      periodEnd: "2026-07-28T09:00:00.000Z",
      providerOpeningBalance: 0,
      providerMovementTotal: 0,
      providerClosingBalance: 1,
      providerReference: "scanner-divergence-1",
      operationsOwnerId: owner.id,
      evidence: { report: "scanner-fixture" },
    });
    await db.execute(
      `INSERT INTO settlement_negative_balances (
        owner_type, owner_id, currency, amount, created_at, updated_at
      ) VALUES ('merchant', $1, 'NGN', 500, $2, $3)`,
      [fixture.merchantId, OLD, OLD],
    );
    for (const providerEventId of ["duplicate-provider-event-1", "duplicate-provider-event-2"]) {
      await receiveInboxEvent(db, {
        provider: "paystack",
        eventType: "payment_callback",
        providerEventId,
        conversationKey: "provider-partial-1",
        payload: { reference: "provider-partial-1", status: "success" },
        now: OLD,
      });
    }

    const scan = await runOperationsConvergenceScan(db, {
      idempotencyKey: "scanner-run-all-detectors",
      ownerAdminId: owner.id,
      mode: "shadow",
      thresholds: THRESHOLDS,
      now: NOW,
    });
    assert.equal(scan.findingCount, 6);
    assert.equal(scan.activeBlockCount, 0);
    const cases = await operationsConvergenceCases(db, { status: "open" });
    assert.equal(cases.length, 6);
    assert.deepEqual(
      new Set(cases.map((item) => item.detector)),
      new Set(["missing_callback", "partial_effect", "stale_reservation", "financial_divergence"]),
    );
    assert.equal(cases.some((item) => item.sourceType === "provider_event_duplicate"), true);
    assert.equal(cases.some((item) => item.sourceType === "settlement_negative_balance"), true);
    assert.equal(cases.every((item) => item.ownerAdminId === owner.id), true);
    assert.equal(cases.every((item) => !JSON.stringify(item.evidence).includes("+234")), true);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM operations_effect_blocks WHERE status = 'active'"))?.count, 0);
  } finally {
    await db.close();
  }
});

test("all four provider effects honor blocking, shadow rollback, and recovered scopes", async () => {
  const db = await scannerDb();
  try {
    const owner = await createUser(db, { phoneNumber: "+2348011114103", roles: ["ops_admin"] });
    const effects = [
      { commandType: "payment_initialize", effectType: "payment_initialization", scopeType: "order", scopeId: "effect-order-1" },
      { commandType: "payment_refund", effectType: "payment_refund", scopeType: "payment", scopeId: "effect-payment-1" },
      { commandType: "logistics_book", effectType: "logistics_booking", scopeType: "shipment_quote", scopeId: "effect-quote-1" },
      { commandType: "payout_transfer", effectType: "payout_transfer", scopeType: "payout", scopeId: "effect-payout-1" },
    ] as const;
    const commandIds: string[] = [];
    for (const item of effects) {
      const command = (await enqueueOutboxCommand(db, {
        commandType: item.commandType,
        aggregateType: item.scopeType,
        aggregateId: item.scopeId,
        payload: { fixture: true },
        idempotencyKey: `scanner-effect:${item.commandType}`,
        orderingSequence: 0,
        provider: item.commandType === "logistics_book" ? "sendbox" : "paystack",
        now: OLD,
      })).command;
      commandIds.push(command.id);
    }

    const blocking = await runOperationsConvergenceScan(db, {
      idempotencyKey: "scanner-effect-blocking-1",
      ownerAdminId: owner.id,
      mode: "blocking",
      thresholds: THRESHOLDS,
      now: NOW,
    });
    assert.equal(blocking.activeBlockCount, 4);
    let providerEffects = 0;
    for (const item of effects) {
      await assert.rejects(
        executeOperationalEffect(db, {
          effectType: item.effectType,
          scopes: [{ scopeType: item.scopeType, scopeId: item.scopeId }],
        }, () => { providerEffects += 1; }),
        /temporarily blocked/i,
      );
    }
    assert.equal(providerEffects, 0);

    const snapshot = await operationsConvergenceScannerSnapshot(db, new Date(NOW));
    assert.equal(snapshot.activeBlockCount, 4);
    assert.equal(snapshot.freshness, "fresh");
    assert.equal(snapshot.registeredDetectors.includes("catalogue_convergence"), true);
    assert.deepEqual(snapshot.remediationGaps.map((item) => [item.id, item.registered]), [
      ["provider_status_polling", false],
    ]);

    const shadow = await runOperationsConvergenceScan(db, {
      idempotencyKey: "scanner-effect-shadow-rollback",
      ownerAdminId: owner.id,
      mode: "shadow",
      thresholds: THRESHOLDS,
      now: "2026-07-28T12:00:01.000Z",
    });
    assert.equal(shadow.findingCount, 4);
    assert.equal(shadow.activeBlockCount, 0);
    for (const item of effects) {
      await executeOperationalEffect(db, {
        effectType: item.effectType,
        scopes: [{ scopeType: item.scopeType, scopeId: item.scopeId }],
      }, () => { providerEffects += 1; });
    }
    assert.equal(providerEffects, 4);

    const reblocked = await runOperationsConvergenceScan(db, {
      idempotencyKey: "scanner-effect-blocking-2",
      ownerAdminId: owner.id,
      mode: "blocking",
      thresholds: THRESHOLDS,
      now: "2026-07-28T12:00:02.000Z",
    });
    assert.equal(reblocked.activeBlockCount, 4);
    for (const commandId of commandIds) {
      await db.execute("UPDATE outbox_commands SET status = 'cancelled', updated_at = $1 WHERE id = $2", ["2026-07-28T12:00:03.000Z", commandId]);
    }
    const recovery = await runOperationsConvergenceScan(db, {
      idempotencyKey: "scanner-effect-recovery",
      ownerAdminId: owner.id,
      mode: "blocking",
      thresholds: THRESHOLDS,
      now: "2026-07-28T12:00:04.000Z",
    });
    assert.equal(recovery.resolvedCount, 4);
    assert.equal(recovery.activeBlockCount, 0);
    for (const item of effects) {
      await executeOperationalEffect(db, {
        effectType: item.effectType,
        scopes: [{ scopeType: item.scopeType, scopeId: item.scopeId }],
      }, () => { providerEffects += 1; });
    }
    assert.equal(providerEffects, 8);

    const packageJson = await readFile(new URL("../package.json", import.meta.url), "utf8");
    assert.match(packageJson, /"operations:convergence:scan": "node --import tsx scripts\/operations-convergence-scan\.ts"/);
  } finally {
    await db.close();
  }
});

test("catalogue failures open an owned case, block further imports, and recover", async () => {
  const db = await scannerDb();
  try {
    const owner = await createUser(db, { phoneNumber: "+2348011114104", roles: ["ops_admin"] });
    const seller = await createUser(db, { phoneNumber: "+2348011114105", roles: ["merchant_owner"] });
    const merchant = await createMerchant(db, {
      ownerUserId: seller.id,
      businessName: "Scanner catalogue merchant",
      category: "Fashion",
      whatsappNumber: seller.phoneNumber,
    });
    await db.execute(
      `INSERT INTO seller_catalog_connections (
        id, merchant_id, authorized_by_user_id, provider, status, business_id, business_name,
        whatsapp_business_account_id, catalog_id, catalog_name, available_catalogs_json,
        access_token_encrypted, access_token_hash, access_token_expires_at, sync_mode,
        authorized_at, last_imported_at, last_error, created_at, updated_at
      ) VALUES (
        $1, $2, $3, 'meta', 'failed', 'business-scanner-catalogue', 'Scanner catalogue',
        NULL, NULL, NULL, '[]', NULL, NULL, NULL, 'one_time_import_neo_primary',
        $4, NULL, 'provider timeout', $4, $4
      )`,
      ["scanner-catalogue-connection", merchant.id, seller.id, OLD],
    );

    const blocked = await runOperationsConvergenceScan(db, {
      idempotencyKey: "scanner-catalogue-blocking",
      ownerAdminId: owner.id,
      mode: "blocking",
      thresholds: THRESHOLDS,
      now: NOW,
    });
    assert.equal(blocked.findingCount, 1);
    assert.equal(blocked.activeBlockCount, 1);
    const catalogueCase = (await operationsConvergenceCases(db, { status: "open" }))[0];
    assert.equal(catalogueCase?.detector, "catalogue_convergence");
    assert.equal(catalogueCase?.dependentEffect, "catalogue_import");
    assert.equal(catalogueCase?.scopeType, "merchant");
    assert.equal(catalogueCase?.scopeId, merchant.id);
    await assert.rejects(
      assertOperationalEffectClear(db, {
        effectType: "catalogue_import",
        scopeType: "merchant",
        scopeId: merchant.id,
      }),
      /temporarily blocked/i,
    );

    await db.execute(
      "UPDATE seller_catalog_connections SET status = 'revoked', last_error = NULL, updated_at = $1 WHERE id = $2",
      ["2026-07-28T12:00:01.000Z", "scanner-catalogue-connection"],
    );
    const recovered = await runOperationsConvergenceScan(db, {
      idempotencyKey: "scanner-catalogue-recovery",
      ownerAdminId: owner.id,
      mode: "blocking",
      thresholds: THRESHOLDS,
      now: "2026-07-28T12:00:02.000Z",
    });
    assert.equal(recovered.resolvedCount, 1);
    assert.equal(recovered.activeBlockCount, 0);
    await assert.doesNotReject(assertOperationalEffectClear(db, {
      effectType: "catalogue_import",
      scopeType: "merchant",
      scopeId: merchant.id,
    }));
  } finally {
    await db.close();
  }
});

async function scannerDb(): Promise<AppDatabase> {
  const db = openTestDatabase();
  await runMigrations(db);
  return db;
}

async function orderFixture(db: AppDatabase): Promise<{ orderId: string; merchantId: string }> {
  const suffix = randomUUID().slice(0, 8);
  const seller = await createUser(db, { phoneNumber: `+23482${suffix.replaceAll(/[a-f]/g, "1").slice(0, 8)}`, roles: ["merchant_owner"] });
  const buyer = await createUser(db, { phoneNumber: `+23483${suffix.replaceAll(/[a-f]/g, "2").slice(0, 8)}`, roles: ["buyer"] });
  const merchant = await createMerchant(db, {
    ownerUserId: seller.id,
    businessName: `Scanner Store ${suffix}`,
    category: "Fashion",
    whatsappNumber: seller.phoneNumber,
  });
  const store = await createStore(db, {
    merchantId: merchant.id,
    name: `Scanner Store ${suffix}`,
    slug: `scanner-store-${suffix}`,
  });
  const product = await createProduct(db, {
    storeId: store.id,
    title: "Scanner Product",
    category: "Fashion",
    basePrice: 10_000,
    status: "published",
  });
  const variant = await createProductVariant(db, {
    productId: product.id,
    sku: `SCANNER-${suffix}`,
    name: "Default",
    price: 10_000,
    initialStock: 5,
  });
  const order = await createOrderFromVariant(db, {
    buyerId: buyer.id,
    merchantId: merchant.id,
    storeId: store.id,
    productVariantId: variant.id,
    quantity: 1,
    actor: { actorType: "user", actorId: buyer.id },
  });
  return { orderId: order.id, merchantId: merchant.id };
}
