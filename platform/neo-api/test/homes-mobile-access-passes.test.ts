import assert from "node:assert/strict";
import test from "node:test";
import { once } from "node:events";
import type { AddressInfo } from "node:net";

import { createAppServer } from "../src/entry/dev-server";
import { createObservability } from "../src/shared/observability";

import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { getOrCreateHomesParticipant } from "../src/homes/homes-listings";
import {
  confirmHomesSearchAction,
  createOrResumeHomesSearchDraft,
  stageHomesSearchAction,
  updateHomesSearch,
} from "../src/homes/homes-searches";
import {
  activateHomesAccessCheckout,
  applyHomesAccessCheckoutWebhook,
  createSandboxHomesAccessCheckoutProvider,
  expireHomesAccessCheckouts,
  getHomesAccessCheckout,
  listHomesAccessCheckouts,
  startHomesAccessCheckout,
  unavailableHomesAccessCheckoutProvider,
  type HomesAccessCheckout,
} from "../src/homes/mobile-access-passes/access-pass-checkout";
import {
  activateHomesAccessPassByOperations,
  grantHomesAccessPassByOperations,
  homesAccessAlertDeliveryPlan,
  homesAccessBenefitPresentations,
  homesAccessBenefitSnapshot,
  homesAccessDeliveryPolicy,
  homesAccessSearchCapacity,
  HOMES_ACCESS_EXTRA_ACTIVE_SEARCHES,
  HOMES_ACCESS_FREE_ACTIVE_SEARCHES,
  HOMES_ACCESS_STANDARD_ALERT_DELAY_MINUTES,
} from "../src/homes/mobile-access-passes/access-pass-entitlements";
import {
  getHomesAccessOffer,
  listHomesAccessOffers,
  retireHomesAccessOffer,
  upsertHomesAccessOffer,
} from "../src/homes/mobile-access-passes/access-pass-offers";
import { createHomesAccessPassRoutes, homesAccessPassOverview } from "../src/homes/mobile-access-passes/access-pass-http";

const TENANT = "neo-homes";
const SANDBOX_SECRET = "homes-access-test-secret";

test("AP-R1-02 a signed callback must match both provider reference and checkout", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const participant = await getOrCreateHomesParticipant(db, { tenantId: TENANT, phoneNumber: "+2348000000091" });
    const offer = await seedOffer(db);
    const provider = sandbox();
    const checkout = await startHomesAccessCheckout(db, {
      enabled: true, tenantId: TENANT, participantId: participant.id, offerId: offer.id,
      provider: provider.provider, traceId: "reference-binding", now: "2026-08-03T10:00:00.000Z",
    });
    for (const references of [
      { checkoutReference: checkout.id, providerReference: "sandbox_other_payment" },
      { checkoutReference: checkout.id },
      { checkoutReference: "another-checkout", providerReference: provider.providerReferenceFor(checkout.id) },
    ]) {
      const signed = provider.signEvent({
        ...references, eventId: `reference-${JSON.stringify(references)}`, type: "payment_confirmed",
        amountMinorUnits: checkout.amountMinorUnits, currency: checkout.currency, occurredAt: "2026-08-03T10:10:00.000Z",
      });
      await assert.rejects(() => applyHomesAccessCheckoutWebhook(db, {
        enabled: true, tenantId: TENANT, verifier: provider.verifier, ...signed,
      }), /was not found for this event/);
    }
    const valid = signedConfirmation(checkout, "correct-reference");
    await assert.rejects(() => applyHomesAccessCheckoutWebhook(db, {
      enabled: true, tenantId: TENANT, ...valid,
      verifier: { provider: "other-provider", verify: (input) => ({ ...provider.verifier.verify(input), provider: "other-provider" }) },
    }), /was not found for this event/);
    assert.equal((await getHomesAccessCheckout(db, { tenantId: TENANT, participantId: participant.id, checkoutId: checkout.id }))?.status, "awaiting_payment");
    assert.equal(Number((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_access_payment_evidence"))?.count), 0);
    assert.equal(Number((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_access_checkout_events"))?.count), 0);
    assert.equal((await applyHomesAccessCheckoutWebhook(db, { enabled: true, tenantId: TENANT, verifier: provider.verifier, ...valid })).checkout.status, "paid");
  } finally { await db.close(); }
});

test("AP-R1-03 a reversal remains terminal when confirmation arrives later", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const participant = await getOrCreateHomesParticipant(db, { tenantId: TENANT, phoneNumber: "+2348000000091" });
    const offer = await seedOffer(db);
    const provider = sandbox();
    for (const paidFirst of [false, true]) {
      const checkout = await startHomesAccessCheckout(db, {
        enabled: true, tenantId: TENANT, participantId: participant.id, offerId: offer.id,
        provider: provider.provider, traceId: `reversal-${paidFirst}`, now: "2026-08-03T10:00:00.000Z",
      });
      if (paidFirst) await applyHomesAccessCheckoutWebhook(db, {
        enabled: true, tenantId: TENANT, verifier: provider.verifier, ...signedConfirmation(checkout, "before-reversal"),
      });
      const reversal = provider.signEvent({
        eventId: `reversal-${paidFirst}`, type: "payment_reversed", checkoutReference: checkout.id,
        providerReference: provider.providerReferenceFor(checkout.id), occurredAt: "2026-08-03T10:15:00.000Z",
      });
      await applyHomesAccessCheckoutWebhook(db, { enabled: true, tenantId: TENANT, verifier: provider.verifier, ...reversal });
      const delayed = await applyHomesAccessCheckoutWebhook(db, {
        enabled: true, tenantId: TENANT, verifier: provider.verifier, ...signedConfirmation(checkout, `delayed-${paidFirst}`),
      });
      assert.equal(delayed.checkout.status, "refunded");
      await assert.rejects(() => activateHomesAccessCheckout(db, {
        enabled: true, tenantId: TENANT, participantId: participant.id, checkoutId: checkout.id,
        traceId: "no-refunded-access", now: "2026-08-03T10:20:00.000Z",
      }), /not paid/);
    }
    assert.equal(Number((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_access_grants"))?.count), 0);
    assert.equal(Number((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_access_payment_evidence WHERE status = 'confirmed'"))?.count), 0);
  } finally { await db.close(); }
});

test("AP-R1-04 retry expires an unpaid checkout without a sweeper and preserves paid ones", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const participant = await getOrCreateHomesParticipant(db, { tenantId: TENANT, phoneNumber: "+2348000000091" });
    const offer = await seedOffer(db);
    const provider = sandbox();
    const input = {
      enabled: true, tenantId: TENANT, participantId: participant.id, offerId: offer.id,
      provider: provider.provider, traceId: "expiry-retry", now: "2026-08-03T10:00:00.000Z",
    };
    const first = await startHomesAccessCheckout(db, input);
    const retry = await startHomesAccessCheckout(db, { ...input, now: "2026-08-03T11:00:00.000Z" });
    assert.notEqual(retry.id, first.id);
    assert.equal(retry.status, "awaiting_payment");
    assert.equal(retry.expiresAt, "2026-08-03T11:30:00.000Z");
    assert.equal((await getHomesAccessCheckout(db, { tenantId: TENANT, participantId: participant.id, checkoutId: first.id }))?.status, "expired");
    await applyHomesAccessCheckoutWebhook(db, {
      enabled: true, tenantId: TENANT, verifier: provider.verifier, ...signedConfirmation(retry, "paid-before-expiry"), now: "2026-08-03T11:10:00.000Z",
    });
    const paidRetry = await startHomesAccessCheckout(db, { ...input, now: "2026-08-03T12:00:00.000Z" });
    assert.equal(paidRetry.id, retry.id);
    assert.equal(paidRetry.status, "paid");
  } finally { await db.close(); }
});

async function seedOffer(db: AppDatabase, overrides: Partial<{ code: string; version: number; amountMinorUnits: number; benefits: string[] }> = {}) {
  return await upsertHomesAccessOffer(db, {
    tenantId: TENANT,
    code: overrides.code ?? "urgency-24h",
    version: overrides.version ?? 1,
    durationHours: 24,
    benefits: (overrides.benefits ?? ["instant_alerts", "priority_processing"]) as never,
    amountMinorUnits: overrides.amountMinorUnits ?? 500_000,
    currency: "NGN",
    title: "24-hour urgency pass",
    summary: "Alerts arrive without the standard wait.",
    sortOrder: 1,
    status: "active",
    now: "2026-08-03T10:00:00.000Z",
  });
}

function sandbox() {
  return createSandboxHomesAccessCheckoutProvider({ secret: SANDBOX_SECRET });
}

function signedConfirmation(checkout: HomesAccessCheckout, eventId: string, amountMinorUnits = checkout.amountMinorUnits) {
  const provider = sandbox();
  return provider.signEvent({
    eventId,
    type: "payment_confirmed",
    checkoutReference: checkout.id,
    providerReference: provider.providerReferenceFor(checkout.id),
    amountMinorUnits,
    currency: checkout.currency,
    occurredAt: "2026-08-03T10:10:00.000Z",
  });
}

test("MV-06 access pass offers are priced from records, retire cleanly and never rewrite a published price", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const offer = await seedOffer(db);
    assert.equal(offer.amountMinorUnits, 500_000);
    assert.equal(offer.currency, "NGN");
    assert.deepEqual(offer.benefits, ["instant_alerts", "priority_processing"]);
    const listed = await listHomesAccessOffers(db, { tenantId: TENANT });
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.id, offer.id);
    assert.equal((await getHomesAccessOffer(db, { tenantId: TENANT, offerId: offer.id }))?.title, "24-hour urgency pass");

    // A price change needs a new product version, so a buyer never sees the
    // same product version sold at two prices.
    await assert.rejects(
      () => upsertHomesAccessOffer(db, {
        tenantId: TENANT, code: "urgency-24h", version: 1, durationHours: 24,
        benefits: ["instant_alerts", "priority_processing"], amountMinorUnits: 900_000, currency: "NGN",
        title: "24-hour urgency pass", summary: "Changed price.", now: "2026-08-03T10:30:00.000Z",
      }),
      /new product version/,
    );
    const reoffered = await seedOffer(db, { version: 2, amountMinorUnits: 900_000 });
    assert.equal(reoffered.productVersion, 2);
    assert.equal(reoffered.amountMinorUnits, 900_000);

    await retireHomesAccessOffer(db, { tenantId: TENANT, offerId: offer.id, now: "2026-08-03T11:00:00.000Z" });
    const afterRetire = await listHomesAccessOffers(db, { tenantId: TENANT });
    assert.equal(afterRetire.length, 1);
    assert.equal(afterRetire[0]?.id, reoffered.id);
  } finally { await db.close(); }
});

test("MV-06 checkout starts one session per participant and never bills twice", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const participant = await getOrCreateHomesParticipant(db, { tenantId: TENANT, phoneNumber: "+2348000000091" });
    const offer = await seedOffer(db);
    const provider = sandbox();
    const first = await startHomesAccessCheckout(db, {
      enabled: true, tenantId: TENANT, participantId: participant.id, offerId: offer.id,
      provider: provider.provider, traceId: "trace-checkout", now: "2026-08-03T10:00:00.000Z",
    });
    assert.equal(first.status, "awaiting_payment");
    assert.equal(first.amountMinorUnits, 500_000);
    assert.equal(first.currency, "NGN");
    assert.ok(first.providerCheckoutUrl);
    const second = await startHomesAccessCheckout(db, {
      enabled: true, tenantId: TENANT, participantId: participant.id, offerId: offer.id,
      provider: provider.provider, traceId: "trace-checkout-again", now: "2026-08-03T10:01:00.000Z",
    });
    assert.equal(second.id, first.id);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_access_checkouts"))?.count, 1);
  } finally { await db.close(); }
});

test("MV-06 a payment callback needs a valid signature, and a paid checkout is not access yet", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const participant = await getOrCreateHomesParticipant(db, { tenantId: TENANT, phoneNumber: "+2348000000092" });
    const offer = await seedOffer(db);
    const provider = sandbox();
    const checkout = await startHomesAccessCheckout(db, {
      enabled: true, tenantId: TENANT, participantId: participant.id, offerId: offer.id,
      provider: provider.provider, traceId: "trace-signed", now: "2026-08-03T10:00:00.000Z",
    });

    const tampered = signedConfirmation(checkout, "event-tampered");
    await assert.rejects(
      () => applyHomesAccessCheckoutWebhook(db, {
        enabled: true, tenantId: TENANT, verifier: provider.verifier,
        headers: { ...tampered.headers, "x-homes-access-signature": "0".repeat(64) },
        rawBody: tampered.rawBody, now: "2026-08-03T10:05:00.000Z",
      }),
      /signature does not match/,
    );
    assert.equal((await getHomesAccessCheckout(db, { tenantId: TENANT, participantId: participant.id, checkoutId: checkout.id }))?.status, "awaiting_payment");

    const confirmed = signedConfirmation(checkout, "event-confirmed");
    const applied = await applyHomesAccessCheckoutWebhook(db, {
      enabled: true, tenantId: TENANT, verifier: provider.verifier,
      headers: confirmed.headers, rawBody: confirmed.rawBody, now: "2026-08-03T10:10:00.000Z",
    });
    assert.equal(applied.checkout.status, "paid");
    // A payment is not access: no grant exists until the pass is activated.
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_access_grants"))?.count, 0);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_access_payment_evidence WHERE status = 'confirmed'"))?.count, 1);

    // The same callback replayed changes nothing.
    const replay = await applyHomesAccessCheckoutWebhook(db, {
      enabled: true, tenantId: TENANT, verifier: provider.verifier,
      headers: confirmed.headers, rawBody: confirmed.rawBody, now: "2026-08-03T10:11:00.000Z",
    });
    assert.equal(replay.duplicate, true);
    assert.equal(replay.checkout.status, "paid");
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_access_checkout_events"))?.count, 1);
  } finally { await db.close(); }
});

test("MV-06 activation needs confirmed evidence and the owning participant, and expiry is deterministic", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const participant = await getOrCreateHomesParticipant(db, { tenantId: TENANT, phoneNumber: "+2348000000093" });
    const other = await getOrCreateHomesParticipant(db, { tenantId: TENANT, phoneNumber: "+2348000000094" });
    const offer = await seedOffer(db);
    const provider = sandbox();
    const checkout = await startHomesAccessCheckout(db, {
      enabled: true, tenantId: TENANT, participantId: participant.id, offerId: offer.id,
      provider: provider.provider, traceId: "trace-activate", now: "2026-08-03T10:00:00.000Z",
    });

    await assert.rejects(
      () => activateHomesAccessCheckout(db, {
        enabled: true, tenantId: TENANT, checkoutId: checkout.id, participantId: participant.id, traceId: "trace-early", now: "2026-08-03T10:01:00.000Z",
      }),
      /not paid/,
    );

    const confirmed = signedConfirmation(checkout, "event-activate");
    await applyHomesAccessCheckoutWebhook(db, {
      enabled: true, tenantId: TENANT, verifier: provider.verifier,
      headers: confirmed.headers, rawBody: confirmed.rawBody, now: "2026-08-03T10:05:00.000Z",
    });

    await assert.rejects(
      () => activateHomesAccessCheckout(db, {
        enabled: true, tenantId: TENANT, checkoutId: checkout.id, participantId: other.id, traceId: "trace-wrong-owner", now: "2026-08-03T10:06:00.000Z",
      }),
      /not found for this participant/,
    );

    const activated = await activateHomesAccessCheckout(db, {
      enabled: true, tenantId: TENANT, checkoutId: checkout.id, participantId: participant.id, traceId: "trace-activate", now: "2026-08-03T10:07:00.000Z",
    });
    assert.equal(activated.status, "active");
    assert.ok(activated.grantId);
    assert.equal(activated.grantExpiresAt, "2026-08-04T10:07:00.000Z");
    const grant = await db.queryOne<{ status: string; source: string }>("SELECT status, source FROM homes_access_grants WHERE id = $1", [activated.grantId]);
    assert.equal(grant?.status, "active");
    assert.equal(grant?.source, "payment_evidence");

    // Activating twice keeps the same grant.
    const again = await activateHomesAccessCheckout(db, {
      enabled: true, tenantId: TENANT, checkoutId: checkout.id, participantId: participant.id, traceId: "trace-activate-again", now: "2026-08-03T10:08:00.000Z",
    });
    assert.equal(again.grantId, activated.grantId);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_access_grants"))?.count, 1);
  } finally { await db.close(); }
});

test("MV-06 a mismatched amount never activates, an unpaid checkout times out, and a refund revokes the pass", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const participant = await getOrCreateHomesParticipant(db, { tenantId: TENANT, phoneNumber: "+2348000000095" });
    const offer = await seedOffer(db);
    const provider = sandbox();

    const mismatched = await startHomesAccessCheckout(db, {
      enabled: true, tenantId: TENANT, participantId: participant.id, offerId: offer.id,
      provider: provider.provider, traceId: "trace-mismatch", now: "2026-08-03T10:00:00.000Z",
    });
    const wrongAmount = signedConfirmation(mismatched, "event-wrong-amount", 1_000);
    await assert.rejects(
      () => applyHomesAccessCheckoutWebhook(db, {
        enabled: true, tenantId: TENANT, verifier: provider.verifier,
        headers: wrongAmount.headers, rawBody: wrongAmount.rawBody, now: "2026-08-03T10:02:00.000Z",
      }),
      /does not match the checkout amount/,
    );
    const failed = await getHomesAccessCheckout(db, { tenantId: TENANT, participantId: participant.id, checkoutId: mismatched.id });
    assert.equal(failed?.status, "failed");
    assert.equal(failed?.failureCode, "amount_mismatch");
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_access_grants"))?.count, 0);

    // A confirmation that does not state the money it paid is not evidence of
    // anything, so it never pays either.
    const silent = await startHomesAccessCheckout(db, {
      enabled: true, tenantId: TENANT, participantId: participant.id, offerId: offer.id,
      provider: provider.provider, traceId: "trace-silent", now: "2026-08-03T10:30:00.000Z",
    });
    const withoutAmount = provider.signEvent({
      eventId: "event-without-amount",
      type: "payment_confirmed",
      checkoutReference: silent.id,
      providerReference: provider.providerReferenceFor(silent.id),
      occurredAt: "2026-08-03T10:31:00.000Z",
    });
    await assert.rejects(
      () => applyHomesAccessCheckoutWebhook(db, {
        enabled: true, tenantId: TENANT, verifier: provider.verifier,
        headers: withoutAmount.headers, rawBody: withoutAmount.rawBody, now: "2026-08-03T10:31:30.000Z",
      }),
      /does not match the checkout amount/,
    );
    const rejected = await getHomesAccessCheckout(db, { tenantId: TENANT, participantId: participant.id, checkoutId: silent.id });
    assert.equal(rejected?.status, "failed");
    assert.equal(rejected?.failureCode, "amount_mismatch");
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_access_grants"))?.count, 0);

    // A checkout nobody paid for times out.
    const abandoned = await startHomesAccessCheckout(db, {
      enabled: true, tenantId: TENANT, participantId: participant.id, offerId: offer.id,
      provider: provider.provider, traceId: "trace-timeout", now: "2026-08-03T11:00:00.000Z",
    });
    assert.equal(await expireHomesAccessCheckouts(db, { tenantId: TENANT, now: "2026-08-03T11:10:00.000Z" }), 0);
    assert.equal(await expireHomesAccessCheckouts(db, { tenantId: TENANT, now: "2026-08-03T11:45:00.000Z" }), 1);
    assert.equal((await getHomesAccessCheckout(db, { tenantId: TENANT, participantId: participant.id, checkoutId: abandoned.id }))?.status, "expired");

    // A refund after activation revokes the pass.
    const paid = await startHomesAccessCheckout(db, {
      enabled: true, tenantId: TENANT, participantId: participant.id, offerId: offer.id,
      provider: provider.provider, traceId: "trace-refund", now: "2026-08-03T12:00:00.000Z",
    });
    const confirmed = signedConfirmation(paid, "event-refund-confirmed");
    await applyHomesAccessCheckoutWebhook(db, {
      enabled: true, tenantId: TENANT, verifier: provider.verifier,
      headers: confirmed.headers, rawBody: confirmed.rawBody, now: "2026-08-03T12:05:00.000Z",
    });
    const active = await activateHomesAccessCheckout(db, {
      enabled: true, tenantId: TENANT, checkoutId: paid.id, participantId: participant.id, traceId: "trace-refund-activate", now: "2026-08-03T12:06:00.000Z",
    });
    assert.equal(active.status, "active");
    const refund = provider.signEvent({
      eventId: "event-refunded",
      type: "payment_reversed",
      checkoutReference: paid.id,
      providerReference: provider.providerReferenceFor(paid.id),
      occurredAt: "2026-08-03T12:30:00.000Z",
    });
    await applyHomesAccessCheckoutWebhook(db, {
      enabled: true, tenantId: TENANT, verifier: provider.verifier,
      headers: refund.headers, rawBody: refund.rawBody, now: "2026-08-03T12:31:00.000Z",
    });
    assert.equal((await getHomesAccessCheckout(db, { tenantId: TENANT, participantId: participant.id, checkoutId: paid.id }))?.status, "refunded");
    assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM homes_access_grants WHERE id = $1", [active.grantId!]))?.status, "revoked");
    assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM homes_access_payment_evidence WHERE id = $1", [await evidenceIdFor(db, paid.id)]))?.status, "reversed");
  } finally { await db.close(); }
});

test("MV-06 without a payment provider the checkout stays pending and the app is told the truth", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const participant = await getOrCreateHomesParticipant(db, { tenantId: TENANT, phoneNumber: "+2348000000096" });
    const offer = await seedOffer(db);
    const checkout = await startHomesAccessCheckout(db, {
      enabled: true, tenantId: TENANT, participantId: participant.id, offerId: offer.id,
      provider: unavailableHomesAccessCheckoutProvider, traceId: "trace-unavailable", now: "2026-08-03T10:00:00.000Z",
    });
    assert.equal(checkout.status, "pending");
    assert.equal(checkout.failureCode, "provider_unavailable");
    assert.equal(checkout.providerCheckoutUrl, undefined);
    await assert.rejects(
      () => activateHomesAccessCheckout(db, {
        enabled: true, tenantId: TENANT, checkoutId: checkout.id, participantId: participant.id, traceId: "trace-unavailable-activate", now: "2026-08-03T10:01:00.000Z",
      }),
      /not paid/,
    );
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_access_grants"))?.count, 0);
  } finally { await db.close(); }
});

test("MV-06 pass benefits change alert timing, priority and search capacity, and free matching keeps working", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const participant = await getOrCreateHomesParticipant(db, { tenantId: TENANT, phoneNumber: "+2348000000097" });
    const offer = await seedOffer(db, { benefits: ["instant_alerts", "early_access", "priority_processing", "additional_active_searches"] });
    await assert.rejects(() => startHomesAccessCheckout(db, {
      enabled: true, tenantId: TENANT, participantId: participant.id, offerId: offer.id,
      provider: sandbox().provider, traceId: "undefined-early-access", now: "2026-08-03T10:00:00.000Z",
    }), /Early access is not available until its rules are defined/);
    const productId = offer.productId;

    const free = await homesAccessBenefitSnapshot(db, { tenantId: TENANT, participantId: participant.id, now: "2026-08-03T10:00:00.000Z" });
    assert.equal(free.active, false);
    const freePolicy = homesAccessDeliveryPolicy(free);
    assert.equal(freePolicy.instantAlerts, false);
    assert.equal(freePolicy.standardAlertDelayMinutes, HOMES_ACCESS_STANDARD_ALERT_DELAY_MINUTES);
    assert.equal(freePolicy.maxActiveSearches, HOMES_ACCESS_FREE_ACTIVE_SEARCHES);
    const freePlan = await homesAccessAlertDeliveryPlan(db, { tenantId: TENANT, participantId: participant.id, listedAt: "2026-08-03T10:00:00.000Z", now: "2026-08-03T10:00:00.000Z" });
    assert.equal(freePlan.deliverAfter, "2026-08-03T10:30:00.000Z");

    const staged = await grantHomesAccessPassByOperations(db, {
      tenantId: TENANT, participantId: participant.id, actorId: "+2348000000097",
      conversationIdentity: "homes-primary:+2348000000097", productId,
      sourceEventId: "ops-grant", traceId: "trace-ops", expiresAt: "2026-08-03T11:00:00.000Z", now: "2026-08-03T10:00:00.000Z",
    });
    const grant = await activateHomesAccessPassByOperations(db, {
      tenantId: TENANT, grantId: staged.grant.id, participantId: participant.id, actorId: "+2348000000097",
      conversationIdentity: "homes-primary:+2348000000097", token: staged.token,
      confirmationEventId: "ops-grant-confirm", traceId: "trace-ops-confirm", now: "2026-08-03T10:05:00.000Z",
    });
    assert.equal(grant.status, "active");
    assert.equal(grant.source, "operations");

    const paid = await homesAccessBenefitSnapshot(db, { tenantId: TENANT, participantId: participant.id, now: "2026-08-03T10:10:00.000Z" });
    assert.deepEqual(paid.benefits, ["additional_active_searches", "early_access", "instant_alerts", "priority_processing"]);
    const policy = homesAccessDeliveryPolicy(paid);
    assert.equal(policy.instantAlerts, true);
    assert.equal(policy.standardAlertDelayMinutes, 0);
    assert.equal(policy.earlyAccessMinutes, 0);
    assert.ok(policy.priority < 100);
    assert.equal(policy.extraActiveSearches, HOMES_ACCESS_EXTRA_ACTIVE_SEARCHES);
    assert.equal(policy.maxActiveSearches, HOMES_ACCESS_FREE_ACTIVE_SEARCHES + HOMES_ACCESS_EXTRA_ACTIVE_SEARCHES);

    const plan = await homesAccessAlertDeliveryPlan(db, { tenantId: TENANT, participantId: participant.id, listedAt: "2026-08-03T10:00:00.000Z", now: "2026-08-03T10:10:00.000Z" });
    assert.equal(plan.deliverAfter, "2026-08-03T10:00:00.000Z");
    assert.equal(plan.instantAlerts, true);
    assert.equal(plan.earlyAccess, false);

    const capacity = await homesAccessSearchCapacity(db, { tenantId: TENANT, participantId: participant.id, now: "2026-08-03T10:10:00.000Z" });
    assert.equal(capacity.active, 0);
    assert.equal(capacity.allowed, HOMES_ACCESS_FREE_ACTIVE_SEARCHES + HOMES_ACCESS_EXTRA_ACTIVE_SEARCHES);

    const presentations = homesAccessBenefitPresentations(paid.benefits, policy);
    assert.equal(presentations.length, 4);
    assert.match(presentations[0]!.detail, /active searches|alerts|listing/i);
  } finally { await db.close(); }
});

test("MV-06 the feature routes give the app offers, history and a checkout it can follow", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const participant = await getOrCreateHomesParticipant(db, { tenantId: TENANT, phoneNumber: "+2348000000098" });
    const offer = await seedOffer(db);
    const provider = sandbox();
    const routes = createHomesAccessPassRoutes({
      db, tenantId: TENANT, enabled: true, provider: provider.provider, verifier: provider.verifier,
    });

    const overview = await routes({ method: "GET", path: "/" , participantId: participant.id });
    assert.equal(overview.status, 200);
    const body = overview.body as { offers: Array<{ id: string; amountMinorUnits: number; benefits: Array<{ label: string }> }>; activePass: unknown; policy: { instantAlerts: boolean } };
    assert.equal(body.offers.length, 1);
    assert.equal(body.offers[0]?.amountMinorUnits, 500_000);
    assert.equal(body.offers[0]?.benefits.length, 2);
    assert.equal(body.activePass, null);
    assert.equal(body.policy.instantAlerts, false);

    const started = await routes({ method: "POST", path: "/checkouts", participantId: participant.id, body: { offerId: offer.id } });
    assert.equal(started.status, 201);
    const checkoutId = (started.body as { checkout: { id: string; status: string } }).checkout.id;
    assert.equal((started.body as { checkout: { status: string } }).checkout.status, "awaiting_payment");

    const signed = provider.signEvent({
      eventId: "route-event", type: "payment_confirmed", checkoutReference: checkoutId,
      providerReference: provider.providerReferenceFor(checkoutId),
      amountMinorUnits: 500_000, currency: "NGN", occurredAt: "2026-08-03T10:10:00.000Z",
    });
    const callback = await routes({ method: "POST", path: "/webhook", headers: signed.headers, body: signed.rawBody });
    assert.equal(callback.status, 200);

    const read = await routes({ method: "GET", path: `/checkouts/${checkoutId}`, participantId: participant.id });
    assert.equal(read.status, 200);
    assert.equal((read.body as { checkout: { status: string } }).checkout.status, "paid");

    const activated = await routes({ method: "POST", path: `/checkouts/${checkoutId}/activate`, participantId: participant.id });
    assert.equal(activated.status, 200);
    assert.equal((activated.body as { checkout: { status: string; grantExpiresAt?: string } }).checkout.status, "active");
    assert.ok((activated.body as { checkout: { grantExpiresAt?: string } }).checkout.grantExpiresAt);

    const history = await routes({ method: "GET", path: "/history", participantId: participant.id });
    assert.equal(history.status, 200);
    const historyRows = (history.body as { checkouts: Array<{ id: string; status: string; grantExpiresAt?: string }> }).checkouts;
    assert.equal(historyRows.length, 1);
    assert.equal(historyRows[0]?.status, "active");
    assert.ok(historyRows[0]?.grantExpiresAt, "an active pass states when it runs out");
    assert.ok(new Date(historyRows[0]!.grantExpiresAt!).getTime() > Date.now(), "the grant expiry is in the future");

    const other = await getOrCreateHomesParticipant(db, { tenantId: TENANT, phoneNumber: "+2348000000099" });
    const denied = await routes({ method: "GET", path: `/checkouts/${checkoutId}`, participantId: other.id });
    assert.equal(denied.status, 404);
    const anonymous = await routes({ method: "GET", path: "/" });
    assert.equal(anonymous.status, 400);
  } finally { await db.close(); }
});

test("MV-06 an unpaid checkout stops being open once its window closes", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const participant = await getOrCreateHomesParticipant(db, { tenantId: TENANT, phoneNumber: "+2348000000101" });
    const offer = await seedOffer(db);
    const provider = sandbox();
    const checkout = await startHomesAccessCheckout(db, {
      enabled: true, tenantId: TENANT, participantId: participant.id, offerId: offer.id,
      provider: provider.provider, traceId: "trace-open", now: "2026-08-03T10:00:00.000Z",
    });
    const whileOpen = await homesAccessPassOverview(db, { tenantId: TENANT, participantId: participant.id, now: "2026-08-03T10:05:00.000Z" });
    assert.equal(whileOpen.openCheckout?.id, checkout.id);

    // The sweeper has not run yet, but the window is closed, so the app must
    // not offer a checkout that can no longer be paid.
    const afterWindow = await homesAccessPassOverview(db, { tenantId: TENANT, participantId: participant.id, now: "2026-08-03T10:45:00.000Z" });
    assert.equal(afterWindow.openCheckout, null);
  } finally { await db.close(); }
});

test("MV-06 the overview projection is the same shape the app reads", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const participant = await getOrCreateHomesParticipant(db, { tenantId: TENANT, phoneNumber: "+2348000000100" });
    await seedOffer(db);
    const overview = await homesAccessPassOverview(db, { tenantId: TENANT, participantId: participant.id });
    assert.equal(overview.offers.length, 1);
    assert.equal(overview.offers[0]?.currency, "NGN");
    assert.equal(overview.activePass, null);
    assert.equal(overview.capacity.allowed, HOMES_ACCESS_FREE_ACTIVE_SEARCHES);
    const checkouts = await listHomesAccessCheckouts(db, { tenantId: TENANT, participantId: participant.id });
    assert.equal(checkouts.length, 0);
  } finally { await db.close(); }
});

async function evidenceIdFor(db: AppDatabase, checkoutId: string): Promise<string> {
  const row = await db.queryOne<{ payment_evidence_id: string | null }>("SELECT payment_evidence_id FROM homes_access_checkouts WHERE id = $1", [checkoutId]);
  return row?.payment_evidence_id ?? "";
}

async function seedActiveSearch(db: AppDatabase, phone: string): Promise<void> {
  const created = await createOrResumeHomesSearchDraft(db, {
    tenantId: TENANT, actorId: phone, phoneNumber: phone, conversationIdentity: `homes-primary:${phone}`,
    sourceRouteId: "homes-primary", sourceEventId: `search:${phone}`, traceId: `trace:search:${phone}`, now: "2026-08-03T11:00:00.000Z",
  });
  const scope = { tenantId: TENANT, actorId: phone, participantId: created.participant.id, subscriptionId: created.subscription.id, conversationIdentity: `homes-primary:${phone}` };
  const search = await updateHomesSearch(db, {
    ...scope, expectedVersion: 1, apartmentType: "Two-bedroom flat", areaLabel: "Gwarinpa",
    maxRentMinorUnits: 4_000_000, maxRentPeriod: "annual", feeTreatment: "rent_plus_disclosed_fees",
    moveInStart: "2026-09-01", moveInEnd: "2026-09-30", mobilityPreferenceConfirmed: true,
    notificationPreference: "standard", notificationConsent: true, expiresAt: "2026-10-01T00:00:00.000Z",
    sourceEventId: `search-details:${phone}`, traceId: `trace:search-details:${phone}`, now: "2026-08-03T11:01:00.000Z",
  });
  const review = await stageHomesSearchAction(db, {
    ...scope, action: "activate_search", expectedVersion: search.version,
    sourceEventId: `search-review:${phone}`, traceId: `trace:search-review:${phone}`, expiresAt: "2026-08-03T11:30:00.000Z", now: "2026-08-03T11:02:00.000Z",
  });
  await confirmHomesSearchAction(db, {
    ...scope, action: "activate_search", token: review.token, confirmationEventId: `search-activate:${phone}`,
    traceId: `trace:search-activate:${phone}`, now: "2026-08-03T11:03:00.000Z",
  });
}

test("the signed Homes access callback records payment during invalid-signature throttling", async () => {
  const db = openTestDatabase();
  const server = createAppServer({ db, rateLimitNow: () => new Date("2026-12-22T09:00:00.000Z"),
    env: { APP_ENV: "local", APP_URL: "http://127.0.0.1", PROCESS_ROLE: "web", RUN_LIVE_INTEGRATION_TESTS: false,
      MOCK_WHATSAPP_PROVIDER: true, MOCK_PAYMENT_PROVIDER: true, MOCK_AI_PROVIDER: true, MOCK_LOGISTICS_PROVIDER: true,
      MOCK_IDENTITY_PROVIDER: true, MOCK_UPLOAD_PROVIDER: true, HOMES_ACCESS_SANDBOX_SECRET: SANDBOX_SECRET },
    observability: createObservability({ enabled: false }) });
  try {
    await runMigrations(db);
    const participant = await getOrCreateHomesParticipant(db, { tenantId: TENANT, phoneNumber: "+2348000000098" });
    const offer = await seedOffer(db);
    const checkout = await startHomesAccessCheckout(db, {
      enabled: true, tenantId: TENANT, participantId: participant.id, offerId: offer.id,
      provider: sandbox().provider, traceId: "synthetic-http-sandbox-access", now: "2026-08-03T10:00:00.000Z",
    });
    const signed = signedConfirmation(checkout, "synthetic-http-access-callback");
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/homes/access-passes/webhook`;
    const post = (valid: boolean) => fetch(endpoint, { method: "POST", body: signed.rawBody,
      headers: { "content-type": "application/json", ...(valid ? signed.headers : {}) } });
    for (let attempt = 0; attempt < 20; attempt++) {
      const invalid = await post(false);
      assert.equal(invalid.status, 400);
      await invalid.arrayBuffer();
    }
    const throttled = await post(false);
    assert.equal(throttled.status, 429);
    assert.equal(throttled.headers.get("retry-after"), "60");
    await throttled.arrayBuffer();
    const [valid, invalidDuringReceipt] = await Promise.all([post(true), post(false)]);
    assert.equal(valid.status, 200);
    assert.deepEqual(await valid.json(), { ok: true, duplicate: false, status: "paid" });
    assert.equal(invalidDuringReceipt.status, 429);
    await invalidDuringReceipt.arrayBuffer();
    assert.equal((await getHomesAccessCheckout(db, { tenantId: TENANT, participantId: participant.id, checkoutId: checkout.id }))?.status, "paid");
  } finally {
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    await db.close();
  }
});
