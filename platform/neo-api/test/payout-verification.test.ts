import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { auditLogsForEntity } from "../src/shared/audit";
import { createMerchant, createUser, updateMerchantVerificationStatus } from "../src/commerce/commerce";
import { createCreatorProfile, getCreatorProfile, updateCreatorVerificationStatus } from "../src/commerce/creators";
import { openDatabase, openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { createMockPayoutProvider } from "../src/shared/payout-provider";
import {
  activePayoutRecipientForOwner,
  decryptPayoutRecipientReference,
  payoutEligibilityForOwner,
  payoutVerificationQueue,
  refreshPayoutVerification,
  releasePayoutRecipientCooling,
  reviewPayoutVerification,
  startPayoutVerification,
} from "../src/shared/payout-verification";

const SECRET = "test-payout-verification-secret";

test("merchant hosted verification requires consent and ownership, keeps provider references protected, and needs admin review", async () => {
  await withDb(async (db) => {
    const owner = await createUser(db, { phoneNumber: "+2348011110001", roles: ["merchant_owner"] });
    const other = await createUser(db, { phoneNumber: "+2348011110002", roles: ["merchant_owner"] });
    const admin = await createUser(db, { phoneNumber: "+2348011110003", roles: ["ops_admin"] });
    const merchant = await createMerchant(db, { ownerUserId: owner.id, businessName: "Verified Goods", category: "home", whatsappNumber: owner.phoneNumber, status: "active" });
    const provider = createMockPayoutProvider();

    await assert.rejects(() => startPayoutVerification(db, { actor: { actorType: "user", actorId: owner.id }, callbackUrl: "https://app.example.test/seller/payout-verification", consent: false, encryptionSecret: SECRET, ownerId: merchant.id, ownerType: "merchant", provider, source: "web" }), /Consent is required/);
    await assert.rejects(() => startPayoutVerification(db, { actor: { actorType: "user", actorId: other.id }, callbackUrl: "https://app.example.test/seller/payout-verification", consent: true, encryptionSecret: SECRET, ownerId: merchant.id, ownerType: "merchant", provider, source: "web" }), /Only the payout owner/);

    const started = await startPayoutVerification(db, { actor: { actorType: "user", actorId: owner.id }, callbackUrl: "https://app.example.test/seller/payout-verification", consent: true, encryptionSecret: SECRET, ownerId: merchant.id, ownerType: "merchant", provider, source: "web" });
    const repeated = await startPayoutVerification(db, { actor: { actorType: "user", actorId: owner.id }, callbackUrl: "https://app.example.test/seller/payout-verification", consent: true, encryptionSecret: SECRET, ownerId: merchant.id, ownerType: "merchant", provider, source: "web" });
    assert.equal(repeated.attempt.id, started.attempt.id);
    assert.equal(repeated.hostedUrl, started.hostedUrl);
    assert.equal(provider.starts.length, 1);
    assert.equal((await payoutEligibilityForOwner(db, "merchant", merchant.id))?.status, "ineligible");

    const refreshed = await refreshPayoutVerification(db, { actor: { actorType: "user", actorId: owner.id }, attemptId: started.attempt.id, encryptionSecret: SECRET, ownerId: merchant.id, ownerType: "merchant", provider });
    assert.equal(refreshed.attempt.status, "pending_review");
    assert.equal(refreshed.recipient?.status, "pending_review");
    assert.equal(refreshed.eligibility.status, "pending_review");
    assert.equal(JSON.stringify(refreshed).includes("RCP_mock"), false);
    assert.equal(await decryptPayoutRecipientReference(db, { encryptionSecret: SECRET, ownerId: merchant.id, ownerType: "merchant", recipientId: refreshed.recipient!.id }), `RCP_mock_verify_${started.attempt.id}`);

    const raw = await db.queryOne<{ provider_reference_encrypted: string; provider_reference_hash: string }>("SELECT provider_reference_encrypted, provider_reference_hash FROM payout_recipients WHERE id = $1", [refreshed.recipient!.id]);
    assert.ok(raw);
    assert.doesNotMatch(raw.provider_reference_encrypted, /RCP_mock/);
    assert.doesNotMatch(raw.provider_reference_hash, /RCP_mock/);
    assert.equal((await auditLogsForEntity(db, "payout_recipient", refreshed.recipient!.id)).some((log) => `${log.before_snapshot}${log.after_snapshot}`.includes("RCP_mock")), false);

    await assert.rejects(() => reviewPayoutVerification(db, { actor: { actorType: "admin", actorId: admin.id }, attemptId: started.attempt.id, decision: "approve", notes: "Provider and account ownership reviewed.", ownerId: merchant.id, ownerType: "merchant" }), /Risk review/);
    await updateMerchantVerificationStatus(db, merchant.id, "verified", { actorType: "admin", actorId: admin.id }, "Business review complete.");
    const approved = await reviewPayoutVerification(db, { actor: { actorType: "admin", actorId: admin.id }, attemptId: started.attempt.id, decision: "approve", notes: "Provider and account ownership reviewed.", ownerId: merchant.id, ownerType: "merchant" });
    assert.equal(approved.attempt.status, "approved");
    assert.equal(approved.recipient?.status, "active");
    assert.equal(approved.eligibility.status, "eligible");
    assert.equal((await activePayoutRecipientForOwner(db, "merchant", merchant.id))?.id, approved.recipient?.id);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM outbox_commands WHERE command_type LIKE 'payout%' OR command_type LIKE 'transfer%'"))?.count, 0);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM payouts"))?.count, 0);
  });
});

test("provider mismatch fails closed and duplicate provider recipients cannot cross payout owners", async () => {
  await withDb(async (db) => {
    const firstOwner = await createUser(db, { phoneNumber: "+2348011110011", roles: ["merchant_owner"] });
    const secondOwner = await createUser(db, { phoneNumber: "+2348011110012", roles: ["merchant_owner"] });
    const first = await createMerchant(db, { ownerUserId: firstOwner.id, businessName: "First", category: "fashion", whatsappNumber: firstOwner.phoneNumber });
    const second = await createMerchant(db, { ownerUserId: secondOwner.id, businessName: "Second", category: "fashion", whatsappNumber: secondOwner.phoneNumber });
    const sharedRecipient = () => ({ status: "approved" as const, accountName: "SHARED", accountNumberLast4: "1111", bankName: "Test Bank", recipientReference: "RCP_shared" });
    const firstProvider = createMockPayoutProvider({ result: sharedRecipient });
    const secondProvider = createMockPayoutProvider({ result: sharedRecipient });
    const started = await startPayoutVerification(db, { actor: { actorType: "user", actorId: firstOwner.id }, callbackUrl: "https://app.example.test/return", consent: true, encryptionSecret: SECRET, ownerId: first.id, ownerType: "merchant", provider: firstProvider, source: "web" });
    await assert.rejects(() => refreshPayoutVerification(db, { actor: { actorType: "user", actorId: firstOwner.id }, attemptId: started.attempt.id, encryptionSecret: SECRET, ownerId: first.id, ownerType: "merchant", provider: { ...firstProvider, name: "other-provider" } }), /provider mismatch/i);
    await refreshPayoutVerification(db, { actor: { actorType: "user", actorId: firstOwner.id }, attemptId: started.attempt.id, encryptionSecret: SECRET, ownerId: first.id, ownerType: "merchant", provider: firstProvider });
    const secondStarted = await startPayoutVerification(db, { actor: { actorType: "user", actorId: secondOwner.id }, callbackUrl: "https://app.example.test/return", consent: true, encryptionSecret: SECRET, ownerId: second.id, ownerType: "merchant", provider: secondProvider, source: "web" });
    await assert.rejects(() => refreshPayoutVerification(db, { actor: { actorType: "user", actorId: secondOwner.id }, attemptId: secondStarted.attempt.id, encryptionSecret: SECRET, ownerId: second.id, ownerType: "merchant", provider: secondProvider }), /already bound to another payout owner/);
  });
});

test("replacement recipient stays unavailable through cooling and is released only after the deadline", async () => {
  await withDb(async (db) => {
    const owner = await createUser(db, { phoneNumber: "+2348011110021", roles: ["merchant_owner"] });
    const admin = await createUser(db, { phoneNumber: "+2348011110022", roles: ["ops_admin"] });
    const merchant = await createMerchant(db, { ownerUserId: owner.id, businessName: "Cooling Shop", category: "beauty", whatsappNumber: owner.phoneNumber, verificationStatus: "verified", status: "active" });
    let sequence = 0;
    const provider = createMockPayoutProvider({ result: (input) => ({ status: "approved", accountName: "COOLING OWNER", accountNumberLast4: String(5000 + sequence).slice(-4), bankName: "Test Bank", recipientReference: `RCP_${input.ownerId}_${++sequence}` }) });
    const actor = { actorType: "user" as const, actorId: owner.id };
    const adminActor = { actorType: "admin" as const, actorId: admin.id };

    const first = await startPayoutVerification(db, { actor, callbackUrl: "https://app.example.test/return", consent: true, encryptionSecret: SECRET, ownerId: merchant.id, ownerType: "merchant", provider, source: "web" });
    await refreshPayoutVerification(db, { actor, attemptId: first.attempt.id, encryptionSecret: SECRET, ownerId: merchant.id, ownerType: "merchant", provider });
    await reviewPayoutVerification(db, { actor: adminActor, attemptId: first.attempt.id, decision: "approve", notes: "Initial recipient approved.", ownerId: merchant.id, ownerType: "merchant" });

    const second = await startPayoutVerification(db, { actor, callbackUrl: "https://app.example.test/return", consent: true, encryptionSecret: SECRET, ownerId: merchant.id, ownerType: "merchant", provider, source: "web" });
    const secondRefreshed = await refreshPayoutVerification(db, { actor, attemptId: second.attempt.id, encryptionSecret: SECRET, ownerId: merchant.id, ownerType: "merchant", provider });
    const reviewTime = new Date("2026-07-15T10:00:00.000Z");
    const replacement = await reviewPayoutVerification(db, { actor: adminActor, attemptId: second.attempt.id, decision: "approve", notes: "Replacement ownership reviewed.", now: reviewTime, ownerId: merchant.id, ownerType: "merchant", replacementCoolingMs: 60_000 });
    assert.equal(replacement.eligibility.status, "cooling");
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM payout_recipients WHERE owner_type = 'merchant' AND owner_id = $1 AND status = 'active'", [merchant.id]))?.count, 1);
    assert.equal((await activePayoutRecipientForOwner(db, "merchant", merchant.id))?.id, secondRefreshed.recipient?.id);
    await assert.rejects(() => releasePayoutRecipientCooling(db, { actor: adminActor, notes: "Cooling check.", now: new Date("2026-07-15T10:00:30.000Z"), ownerId: merchant.id, ownerType: "merchant" }), /cooling until/);
    const released = await releasePayoutRecipientCooling(db, { actor: adminActor, notes: "Cooling elapsed and risk rechecked.", now: new Date("2026-07-15T10:01:01.000Z"), ownerId: merchant.id, ownerType: "merchant" });
    assert.equal(released.status, "eligible");
  });
});

test("creator verification uses the same owned flow and supports admin rejection and revocation", async () => {
  await withDb(async (db) => {
    const user = await createUser(db, { phoneNumber: "+2348011110031", roles: ["creator"] });
    const admin = await createUser(db, { phoneNumber: "+2348011110032", roles: ["ops_admin"] });
    const creator = await createCreatorProfile(db, { actor: { actorType: "user", actorId: user.id }, displayName: "Ada Creator", handle: "ada-payouts", userId: user.id });
    await updateCreatorVerificationStatus(db, { actor: { actorType: "admin", actorId: admin.id }, creatorId: creator.id, status: "verified" });
    const provider = createMockPayoutProvider();
    const started = await startPayoutVerification(db, { actor: { actorType: "user", actorId: user.id }, callbackUrl: "https://app.example.test/creator/return", consent: true, encryptionSecret: SECRET, ownerId: creator.id, ownerType: "creator", provider, source: "web" });
    await refreshPayoutVerification(db, { actor: { actorType: "user", actorId: user.id }, attemptId: started.attempt.id, encryptionSecret: SECRET, ownerId: creator.id, ownerType: "creator", provider });
    assert.equal((await payoutVerificationQueue(db)).some((item) => item.attempt.ownerId === creator.id), true);
    const rejected = await reviewPayoutVerification(db, { actor: { actorType: "admin", actorId: admin.id }, attemptId: started.attempt.id, decision: "reject", notes: "Provider name did not match the creator profile.", ownerId: creator.id, ownerType: "creator" });
    assert.equal(rejected.eligibility.status, "rejected");

    const retry = await startPayoutVerification(db, { actor: { actorType: "user", actorId: user.id }, callbackUrl: "https://app.example.test/creator/return", consent: true, encryptionSecret: SECRET, ownerId: creator.id, ownerType: "creator", provider, source: "web" });
    await refreshPayoutVerification(db, { actor: { actorType: "user", actorId: user.id }, attemptId: retry.attempt.id, encryptionSecret: SECRET, ownerId: creator.id, ownerType: "creator", provider });
    const approved = await reviewPayoutVerification(db, { actor: { actorType: "admin", actorId: admin.id }, attemptId: retry.attempt.id, decision: "approve", notes: "Remediation completed.", ownerId: creator.id, ownerType: "creator" });
    assert.equal((await getCreatorProfile(db, creator.id)).payoutAccountId, approved.recipient?.id);
    assert.equal((await getCreatorProfile(db, creator.id)).payoutAccountStatus, "verified");
    const revoked = await reviewPayoutVerification(db, { actor: { actorType: "admin", actorId: admin.id }, attemptId: retry.attempt.id, decision: "revoke", notes: "Eligibility revoked after a new provider risk signal.", ownerId: creator.id, ownerType: "creator" });
    assert.equal(approved.eligibility.status, "eligible");
    assert.equal(revoked.eligibility.status, "revoked");
    assert.equal((await getCreatorProfile(db, creator.id)).payoutAccountStatus, "rejected");
    assert.equal((await activePayoutRecipientForOwner(db, "creator", creator.id)), undefined);
  });
});

test("verification queue reads current attempts together and keeps the original recipient choice", async (t) => {
  await withDb(async (db) => {
    const provider = createMockPayoutProvider();
    const expected = [];
    for (const phoneNumber of ["+2348011110101", "+2348011110102", "+2348011110103"]) {
      const owner = await createUser(db, { phoneNumber, roles: ["merchant_owner"] });
      const merchant = await createMerchant(db, { ownerUserId: owner.id, businessName: "Verified Goods", category: "home", whatsappNumber: phoneNumber, status: "active" });
      const input = { actor: { actorType: "user" as const, actorId: owner.id }, ownerId: merchant.id, ownerType: "merchant" as const, encryptionSecret: SECRET, provider };
      const { attempt } = await startPayoutVerification(db, { ...input, callbackUrl: "https://app.example.test/return", consent: true, source: "web" });
      expected.push(await refreshPayoutVerification(db, { ...input, attemptId: attempt.id }));
    }
    const reads = t.mock.method(db, "query");
    assert.deepEqual(await payoutVerificationQueue(db), expected);
    assert.equal(reads.mock.callCount(), 1);

    const [first, second, third] = expected;
    await db.execute("UPDATE payout_eligibilities SET verification_attempt_id = $1 WHERE owner_id = $2", [first.attempt.id, second.attempt.ownerId]);
    await db.execute("UPDATE payout_recipients SET verification_attempt_id = $1 WHERE id = $2", [first.attempt.id, third.recipient!.id]);
    const chosen = await db.queryOne("SELECT * FROM payout_recipients WHERE verification_attempt_id = $1", [first.attempt.id]);
    const recipient = chosen?.id === first.recipient!.id ? first.recipient : { ...third.recipient, verificationAttemptId: first.attempt.id };
    assert.deepEqual(await payoutVerificationQueue(db), [{ ...first, recipient }]);
  });
});

async function withDb(fn: (db: AppDatabase) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "neo-payout-verification-"));
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    await fn(db);
  } finally {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
