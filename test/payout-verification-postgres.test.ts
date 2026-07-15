import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { createMerchant, createUser } from "../src/commerce";
import { openDatabase, runMigrations } from "../src/db";
import { createMockPayoutProvider } from "../src/payout-provider";
import { refreshPayoutVerification, reviewPayoutVerification, startPayoutVerification } from "../src/payout-verification";

const postgresUrl = process.env.NEO_TEST_POSTGRES_URL;

test("Postgres serializes concurrent payout-recipient approval to one active recipient", { skip: !postgresUrl }, async () => {
  const first = openDatabase(postgresUrl!, { useTestPostgresOverride: true });
  const second = openDatabase(postgresUrl!, { useTestPostgresOverride: true });
  try {
    await runMigrations(first);
    const suffix = randomUUID().slice(0, 8);
    const owner = await createUser(first, { phoneNumber: `+23480${Date.now().toString().slice(-8)}`, roles: ["merchant_owner"] });
    const admin = await createUser(first, { phoneNumber: `+23481${Date.now().toString().slice(-8)}`, roles: ["ops_admin"] });
    const merchant = await createMerchant(first, { ownerUserId: owner.id, businessName: `Race Merchant ${suffix}`, category: "fashion", whatsappNumber: owner.phoneNumber, status: "active", verificationStatus: "verified" });
    const provider = createMockPayoutProvider();
    const started = await startPayoutVerification(first, { actor: { actorType: "user", actorId: owner.id }, callbackUrl: "https://app.example.test/return", consent: true, encryptionSecret: "postgres-race-secret", ownerId: merchant.id, ownerType: "merchant", provider, source: "web" });
    await refreshPayoutVerification(first, { actor: { actorType: "user", actorId: owner.id }, attemptId: started.attempt.id, encryptionSecret: "postgres-race-secret", ownerId: merchant.id, ownerType: "merchant", provider });
    const review = (db: typeof first) => reviewPayoutVerification(db, { actor: { actorType: "admin", actorId: admin.id }, attemptId: started.attempt.id, decision: "approve", notes: "Concurrent approval race check.", ownerId: merchant.id, ownerType: "merchant" });
    const outcomes = await Promise.allSettled([review(first), review(second)]);
    assert.equal(outcomes.filter((outcome) => outcome.status === "fulfilled").length, 1);
    assert.equal(outcomes.filter((outcome) => outcome.status === "rejected").length, 1);
    assert.equal((await first.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM payout_recipients WHERE owner_type = 'merchant' AND owner_id = $1 AND status = 'active'", [merchant.id]))?.count, 1);
    assert.equal((await first.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM payout_verification_reviews WHERE owner_type = 'merchant' AND owner_id = $1 AND decision = 'approve'", [merchant.id]))?.count, 1);
  } finally {
    await Promise.all([first.close(), second.close()]);
  }
});
