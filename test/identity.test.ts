import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { auditLogsForEntity } from "../src/audit";
import { createMerchant, createUser, getMerchant } from "../src/commerce";
import { openDatabase, runMigrations } from "../src/db";
import { activePayoutAccountForMerchant, confirmMerchantPayoutAccount, decryptMerchantPayoutAccountNumber, mockIdentityProvider, submitMerchantPayoutAccount } from "../src/identity";

test("seller resolves and confirms a masked payout account without granting full merchant verification", async () => {
  const dir = mkdtempSync(join(tmpdir(), "neo-identity-"));
  const db = openDatabase(`file:${join(dir, "test.sqlite")}`);
  try {
    runMigrations(db);
    const user = createUser(db, { phoneNumber: "+2348012345678", roles: ["merchant_owner"] });
    const merchant = createMerchant(db, { ownerUserId: user.id, businessName: "Neo Test", category: "fashion", whatsappNumber: user.phoneNumber });
    const actor = { actorType: "user" as const, actorId: user.id };
    const pending = await submitMerchantPayoutAccount(db, { merchantId: merchant.id, bankCode: "058", accountNumber: "0123456789", encryptionSecret: "test-encryption-secret", provider: mockIdentityProvider, actor });

    assert.equal(pending.accountNumberLast4, "6789");
    assert.equal(pending.resolvedAccountName, "NEO TEST MERCHANT");
    assert.equal(JSON.stringify(pending).includes("0123456789"), false);
    assert.equal(decryptMerchantPayoutAccountNumber(db, merchant.id, pending.id, "test-encryption-secret"), "0123456789");

    const confirmed = await confirmMerchantPayoutAccount(db, { merchantId: merchant.id, payoutAccountId: pending.id, confirm: true, actor });
    assert.equal(confirmed.status, "confirmed");
    assert.equal(activePayoutAccountForMerchant(db, merchant.id)?.id, pending.id);
    assert.equal((await getMerchant(db, merchant.id)).kycLevel, "bank_verified");
    assert.equal((await getMerchant(db, merchant.id)).verificationStatus, "unverified");
    assert.deepEqual(auditLogsForEntity(db, "merchant_payout_account", pending.id).map((log) => log.action), ["merchant.payout_account_resolved", "merchant.payout_account_confirmed"]);
    assert.equal(auditLogsForEntity(db, "merchant_payout_account", pending.id).some((log) => `${log.before_snapshot}${log.after_snapshot}`.includes("0123456789")), false);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("payout account confirmation is merchant scoped and replacement is single-active", async () => {
  const dir = mkdtempSync(join(tmpdir(), "neo-identity-"));
  const db = openDatabase(`file:${join(dir, "test.sqlite")}`);
  try {
    runMigrations(db);
    const user = createUser(db, { phoneNumber: "+2348012345678", roles: ["merchant_owner"] });
    const other = createUser(db, { phoneNumber: "+2348099999999", roles: ["merchant_owner"] });
    const merchant = createMerchant(db, { ownerUserId: user.id, businessName: "One", category: "fashion", whatsappNumber: user.phoneNumber });
    const otherMerchant = createMerchant(db, { ownerUserId: other.id, businessName: "Two", category: "home", whatsappNumber: other.phoneNumber });
    const actor = { actorType: "user" as const, actorId: user.id };
    const first = await submitMerchantPayoutAccount(db, { merchantId: merchant.id, bankCode: "058", accountNumber: "0123456789", encryptionSecret: "secret", provider: mockIdentityProvider, actor });
    await assert.rejects(() => confirmMerchantPayoutAccount(db, { merchantId: otherMerchant.id, payoutAccountId: first.id, confirm: true, actor }), /not found/);
    await confirmMerchantPayoutAccount(db, { merchantId: merchant.id, payoutAccountId: first.id, confirm: true, actor });
    const second = await submitMerchantPayoutAccount(db, { merchantId: merchant.id, bankCode: "044", accountNumber: "1111111111", encryptionSecret: "secret", provider: mockIdentityProvider, actor });
    await confirmMerchantPayoutAccount(db, { merchantId: merchant.id, payoutAccountId: second.id, confirm: true, actor });
    assert.equal(activePayoutAccountForMerchant(db, merchant.id)?.id, second.id);
    assert.equal((db.prepare("SELECT COUNT(*) AS count FROM merchant_payout_accounts WHERE merchant_id = ? AND status = 'confirmed'").get(merchant.id) as { count: number }).count, 1);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
