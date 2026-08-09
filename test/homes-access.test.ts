import assert from "node:assert/strict";
import test from "node:test";

import { openTestDatabase, runMigrations } from "../src/db";
import {
  confirmHomesAccessGrant,
  createHomesAccessProduct,
  expireHomesAccessGrants,
  HOMES_ACCESS_PRODUCT_EXAMPLES,
  recordHomesAccessPaymentEvidence,
  revokeHomesAccessGrant,
  stageHomesAccessGrant,
} from "../src/verticals/homes/homes-access";
import { getOrCreateHomesParticipant } from "../src/verticals/homes/homes-listings";

test("MV-06 urgency access is default-off, exact-review-bound, provider-neutral, and deterministically expires", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    assert.deepEqual(HOMES_ACCESS_PRODUCT_EXAMPLES.map((item) => item.durationHours), [24, 168, 720]);
    const participant = await getOrCreateHomesParticipant(db, { tenantId: "neo-homes", phoneNumber: "+2348000000091", now: "2026-08-03T10:00:00.000Z" });
    const product = await createHomesAccessProduct(db, { tenantId: "neo-homes", code: "urgency-24h", version: 1, durationHours: 24, benefits: ["instant_alerts", "priority_processing"], status: "active", now: "2026-08-03T10:00:00.000Z" });
    const base = { tenantId: "neo-homes", participantId: participant.id, actorId: "+2348000000091", conversationIdentity: "homes-primary:+2348000000091", productId: product.id, source: "promotion" as const, sourceEventId: "grant-review", traceId: "trace-grant", expiresAt: "2026-08-03T10:20:00.000Z", now: "2026-08-03T10:01:00.000Z" };
    await assert.rejects(() => stageHomesAccessGrant(db, { ...base, enabled: false }), /disabled/);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_access_grants"))?.count, 0);
    const staged = await stageHomesAccessGrant(db, { ...base, enabled: true });
    assert.match(staged.summary, /ordinary relevant matching stays free/i);
    assert.doesNotMatch(staged.summary, /₦|price|renew automatically/i);
    await assert.rejects(() => confirmHomesAccessGrant(db, { enabled: false, tenantId: "neo-homes", grantId: staged.grant.id, participantId: participant.id, actorId: "+2348000000091", conversationIdentity: base.conversationIdentity, token: staged.token, confirmationEventId: "disabled-confirm", traceId: "trace-disabled" }), /disabled/);
    await assert.rejects(() => confirmHomesAccessGrant(db, { enabled: true, tenantId: "neo-homes", grantId: staged.grant.id, participantId: participant.id, actorId: "+2348000000099", conversationIdentity: base.conversationIdentity, token: staged.token, confirmationEventId: "wrong-confirm", traceId: "trace-wrong", now: "2026-08-03T10:02:00.000Z" }), /does not match/);
    const active = await confirmHomesAccessGrant(db, { enabled: true, tenantId: "neo-homes", grantId: staged.grant.id, participantId: participant.id, actorId: "+2348000000091", conversationIdentity: base.conversationIdentity, token: staged.token, confirmationEventId: "grant-confirm", traceId: "trace-confirm", now: "2026-08-03T10:03:00.000Z" });
    assert.equal(active.status, "active");
    assert.equal(active.expiresAt, "2026-08-04T10:03:00.000Z");
    assert.equal(await expireHomesAccessGrants(db, "neo-homes", "2026-08-04T10:03:00.000Z"), 1);
    assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM homes_access_grants WHERE id = $1", [active.id]))?.status, "expired");
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM payments"))?.count, 0);
  } finally { await db.close(); }
});

test("MV-06 payment evidence stays provider-owned and cannot activate a grant without the separate confirmation", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const participant = await getOrCreateHomesParticipant(db, { tenantId: "neo-homes", phoneNumber: "+2348000000092" });
    const product = await createHomesAccessProduct(db, { tenantId: "neo-homes", code: "search-pass-7d", version: 3, durationHours: 168, benefits: ["additional_active_searches"], status: "active" });
    const evidenceId = await recordHomesAccessPaymentEvidence(db, { tenantId: "neo-homes", participantId: participant.id, provider: "future-provider", providerReference: "secret-provider-reference", status: "confirmed", amountMinorUnits: 1000, currency: "NGN", observedAt: "2026-08-03T11:00:00.000Z", evidence: { eventType: "settled", providerReference: "must-not-persist", token: "must-not-persist" } });
    const row = await db.queryOne<{ provider_reference_hash: string; evidence_json: string }>("SELECT provider_reference_hash, evidence_json FROM homes_access_payment_evidence WHERE id = $1", [evidenceId]);
    assert.notEqual(row?.provider_reference_hash, "secret-provider-reference");
    assert.doesNotMatch(row?.evidence_json ?? "", /must-not-persist|token|providerReference/);
    const staged = await stageHomesAccessGrant(db, { enabled: true, tenantId: "neo-homes", participantId: participant.id, actorId: "+2348000000092", conversationIdentity: "homes-primary:+2348000000092", productId: product.id, source: "payment_evidence", paymentEvidenceId: evidenceId, sourceEventId: "payment-grant-review", traceId: "trace-payment-grant", expiresAt: "2026-08-03T11:20:00.000Z", now: "2026-08-03T11:01:00.000Z" });
    assert.equal(staged.grant.status, "pending_review");
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM payments"))?.count, 0);
    const revoked = await revokeHomesAccessGrant(db, { tenantId: "neo-homes", grantId: staged.grant.id, participantId: participant.id, actorId: "ops-1", sourceEventId: "grant-revoke", traceId: "trace-revoke" });
    assert.equal(revoked.status, "revoked");
    await assert.rejects(() => confirmHomesAccessGrant(db, { enabled: true, tenantId: "neo-homes", grantId: staged.grant.id, participantId: participant.id, actorId: "+2348000000092", conversationIdentity: "homes-primary:+2348000000092", token: staged.token, confirmationEventId: "revoked-confirm", traceId: "trace-revoked", now: "2026-08-03T11:02:00.000Z" }), /changed|no longer open/);
  } finally { await db.close(); }
});
