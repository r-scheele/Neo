import assert from "node:assert/strict";
import test from "node:test";

import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { expireHomesAccessGrants } from "../src/homes/homes-access";
import { getOrCreateHomesParticipant } from "../src/homes/homes-listings";
import { upsertHomesAccessOffer } from "../src/homes/mobile-access-passes/access-pass-offers";
import { homesAccessBenefitSnapshot } from "../src/homes/mobile-access-passes/access-pass-entitlements";
import {
  activateHomesAccessCheckout, applyHomesAccessCheckoutWebhook, createSandboxHomesAccessCheckoutProvider,
  getHomesAccessCheckout, startHomesAccessCheckout, type HomesAccessCheckout, type HomesAccessWebhookEventType,
} from "../src/homes/mobile-access-passes/access-pass-checkout";

const tenantId = "neo-homes";
const now = "2026-08-03T10:00:00.000Z";

// Inject a failure inside the real transaction, including nested owning-domain calls.
function failOnce(db: AppDatabase, sqlFragment: string): AppDatabase {
  let armed = true;
  const proxy: AppDatabase = new Proxy(db, {
    get(target, key) {
      if (key === "transaction") return (action: (db: AppDatabase) => unknown) => target.transaction(() => action(proxy));
      if (key === "execute") return (sql: string, params?: unknown[]) => {
        if (armed && sql.includes(sqlFragment)) { armed = false; throw new Error("Injected interruption"); }
        return target.execute(sql, params);
      };
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return proxy;
}

async function fixture(run: (f: Awaited<ReturnType<typeof prepare>>) => Promise<void>) {
  const db = openTestDatabase();
  try { await runMigrations(db); await run(await prepare(db)); }
  finally { await db.close(); }
}

async function prepare(db: AppDatabase) {
  const participant = await getOrCreateHomesParticipant(db, { tenantId, phoneNumber: "+2348000000091" });
  const offer = await upsertHomesAccessOffer(db, {
    tenantId, code: "recovery-fixture", version: 1, durationHours: 24, benefits: ["instant_alerts"],
    amountMinorUnits: 500000, currency: "NGN", title: "Sandbox recovery fixture", summary: "Disposable recovery test only", now,
  });
  const sandbox = createSandboxHomesAccessCheckoutProvider({ secret: "isolated-recovery-test" });
  const scope = { enabled: true, tenantId, participantId: participant.id, offerId: offer.id, traceId: "recovery", now };
  const start = (at = now) => startHomesAccessCheckout(db, { ...scope, provider: sandbox.provider, now: at });
  const read = (c: HomesAccessCheckout) => getHomesAccessCheckout(db, { tenantId, participantId: participant.id, checkoutId: c.id });
  const activate = (c: HomesAccessCheckout, useDb = db) => activateHomesAccessCheckout(useDb, { ...scope, checkoutId: c.id });
  const event = (c: HomesAccessCheckout, type: HomesAccessWebhookEventType, id: string, useDb = db, amount = c.amountMinorUnits) => {
    const signed = sandbox.signEvent({ eventId: id, type, checkoutReference: c.id, providerReference: sandbox.providerReferenceFor(c.id), amountMinorUnits: amount, currency: c.currency, occurredAt: now });
    return applyHomesAccessCheckoutWebhook(useDb, { enabled: true, tenantId, verifier: sandbox.verifier, ...signed, now });
  };
  const count = async (table: "homes_access_checkout_events" | "homes_access_payment_evidence" | "homes_access_grants") => Number((await db.queryOne<{ count: number }>(`SELECT COUNT(*) AS count FROM ${table}`))?.count);
  return { db, participant, start, read, activate, event, count };
}

test("AP-SR3-01 callback and refund interruptions roll back receipts and retry completely", async () => fixture(async (f) => {
  const c = await f.start();
  await assert.rejects(() => f.event(c, "payment_confirmed", "paid", failOnce(f.db, "UPDATE homes_access_checkouts SET status = 'paid'")), /Injected interruption/);
  assert.equal(await f.count("homes_access_checkout_events"), 0);
  assert.equal(await f.count("homes_access_payment_evidence"), 0);
  assert.equal((await f.read(c))?.status, "awaiting_payment");
  assert.equal((await f.event(c, "payment_confirmed", "paid")).checkout.status, "paid");
  const active = await f.activate(c);
  await assert.rejects(() => f.event(c, "payment_reversed", "refund", failOnce(f.db, "UPDATE homes_access_checkouts SET status = 'refunded'")), /Injected interruption/);
  assert.equal((await f.read(c))?.status, "active");
  assert.equal((await f.db.queryOne<{ status: string }>("SELECT status FROM homes_access_grants WHERE id=$1", [active.grantId]))?.status, "active");
  assert.equal((await f.db.queryOne<{ status: string }>("SELECT status FROM homes_access_payment_evidence"))?.status, "confirmed");
  assert.equal((await f.event(c, "payment_reversed", "refund")).checkout.status, "refunded");
  assert.equal((await f.event(c, "payment_reversed", "refund")).duplicate, true);
  assert.equal((await homesAccessBenefitSnapshot(f.db, { tenantId, participantId: f.participant.id, now })).active, false);
}));

test("AP-SR3-01 late confirmations after an expired retry preserve both actual payments", async () => fixture(async (f) => {
  const first = await f.start();
  const retry = await f.start("2026-08-03T11:00:00.000Z");
  assert.notEqual(retry.id, first.id);
  assert.equal((await f.event(first, "payment_confirmed", "late-first")).checkout.status, "paid");
  assert.equal((await f.start("2026-08-03T11:05:00.000Z")).id, first.id, "new attempts reuse the paid purchase");
  assert.equal((await f.event(retry, "payment_confirmed", "also-paid-retry")).checkout.status, "paid");
  assert.equal(await f.count("homes_access_payment_evidence"), 2);
  assert.equal((await f.read(first))?.status, "paid");
  assert.equal((await f.read(retry))?.status, "paid");
}));

test("AP-SR3-02 activation is atomic and legacy orphan grants are recovered or refunded", async () => fixture(async (f) => {
  const c = await f.start();
  await f.event(c, "payment_confirmed", "payment");
  await assert.rejects(() => f.activate(c, failOnce(f.db, "UPDATE homes_access_checkouts SET status = 'active'")), /Injected interruption/);
  assert.equal((await f.read(c))?.status, "paid");
  assert.equal(await f.count("homes_access_grants"), 0);
  const active = await f.activate(c);
  // Simulate an interruption left by the earlier implementation, without deleting history.
  await f.db.execute("UPDATE homes_access_checkouts SET status='paid',grant_id=NULL,activated_at=NULL WHERE id=$1", [c.id]);
  assert.equal((await f.activate(c)).grantId, active.grantId);
  assert.equal(await f.count("homes_access_grants"), 1);
  await f.db.execute("UPDATE homes_access_checkouts SET status='paid',grant_id=NULL,activated_at=NULL WHERE id=$1", [c.id]);
  await f.event(c, "payment_reversed", "orphan-refund");
  assert.equal((await f.db.queryOne<{ status: string }>("SELECT status FROM homes_access_grants WHERE id=$1", [active.grantId]))?.status, "revoked");
  assert.equal((await homesAccessBenefitSnapshot(f.db, { tenantId, participantId: f.participant.id, now })).active, false);
}));

test("AP-SR3-03 paid money survives delayed failure and malformed confirmations", async () => fixture(async (f) => {
  const c = await f.start();
  await f.event(c, "payment_confirmed", "payment");
  await f.event(c, "payment_failed", "late-failure");
  await f.event(c, "payment_confirmed", "malformed-later", f.db, 1);
  assert.equal((await f.event(c, "payment_confirmed", "payment")).duplicate, true);
  assert.equal((await f.read(c))?.status, "paid");
  assert.equal((await f.activate(c)).status, "active");
  assert.equal(await f.count("homes_access_payment_evidence"), 1);
  assert.equal(await f.count("homes_access_grants"), 1);
}));

test("AP-SR3-04 an expired grant does not prevent refund reconciliation", async () => fixture(async (f) => {
  const c = await f.start();
  await f.event(c, "payment_confirmed", "payment");
  const active = await f.activate(c);
  assert.equal(await expireHomesAccessGrants(f.db, tenantId, "2026-08-05T10:00:00.000Z", active.grantId), 1);
  assert.equal((await f.event(c, "payment_reversed", "expired-refund")).checkout.status, "refunded");
  assert.equal((await f.event(c, "payment_reversed", "expired-refund")).duplicate, true);
  assert.equal((await f.db.queryOne<{ status: string }>("SELECT status FROM homes_access_payment_evidence"))?.status, "reversed");
  assert.equal((await homesAccessBenefitSnapshot(f.db, { tenantId, participantId: f.participant.id, now })).active, false);
}));
