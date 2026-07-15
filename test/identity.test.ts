import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { auditLogsForEntity } from "../src/audit";
import { createMerchant, createUser, getMerchant } from "../src/commerce";
import { openDatabase, runMigrations, type AppDatabase } from "../src/db";
import { activePayoutAccountForMerchant, confirmMerchantPayoutAccount, decryptMerchantPayoutAccountNumber, mockIdentityProvider, payoutAccountsForMerchant, submitMerchantPayoutAccount } from "../src/identity";

test("seller resolves and confirms a masked payout account without granting full merchant verification", async () => {
  const dir = mkdtempSync(join(tmpdir(), "neo-identity-"));
  const db = openDatabase(`file:${join(dir, "test.sqlite")}`, { sqlitePurpose: "isolated-test" });
  try {
    await runMigrations(db);
    const user = await createUser(db, { phoneNumber: "+2348012345678", roles: ["merchant_owner"] });
    const merchant = await createMerchant(db, { ownerUserId: user.id, businessName: "Neo Test", category: "fashion", whatsappNumber: user.phoneNumber });
    const actor = { actorType: "user" as const, actorId: user.id };
    const pending = await submitMerchantPayoutAccount(db, { merchantId: merchant.id, bankCode: "058", accountNumber: "0123456789", encryptionSecret: "test-encryption-secret", provider: mockIdentityProvider, actor });

    assert.equal(pending.accountNumberLast4, "6789");
    assert.equal(pending.resolvedAccountName, "NEO TEST MERCHANT");
    assert.equal(JSON.stringify(pending).includes("0123456789"), false);
    assert.equal(await decryptMerchantPayoutAccountNumber(db, merchant.id, pending.id, "test-encryption-secret"), "0123456789");
    assert.deepEqual((await payoutAccountsForMerchant(db, merchant.id)).map((account) => account.id), [pending.id]);

    const confirmed = await confirmMerchantPayoutAccount(db, { merchantId: merchant.id, payoutAccountId: pending.id, confirm: true, actor });
    assert.equal(confirmed.status, "confirmed");
    assert.equal((await activePayoutAccountForMerchant(db, merchant.id))?.id, pending.id);
    assert.equal((await getMerchant(db, merchant.id)).kycLevel, "bank_verified");
    assert.equal((await getMerchant(db, merchant.id)).verificationStatus, "unverified");
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM payout_eligibilities WHERE owner_type = 'merchant' AND owner_id = $1", [merchant.id]))?.count, 0);
    assert.deepEqual((await auditLogsForEntity(db, "merchant_payout_account", pending.id)).map((log) => log.action), ["merchant.payout_account_resolved", "merchant.payout_account_confirmed"]);
    assert.equal((await auditLogsForEntity(db, "merchant_payout_account", pending.id)).some((log) => `${log.before_snapshot}${log.after_snapshot}`.includes("0123456789")), false);
  } finally {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("payout account confirmation is merchant scoped and replacement is single-active", async () => {
  const dir = mkdtempSync(join(tmpdir(), "neo-identity-"));
  const db = openDatabase(`file:${join(dir, "test.sqlite")}`, { sqlitePurpose: "isolated-test" });
  try {
    await runMigrations(db);
    const user = await createUser(db, { phoneNumber: "+2348012345678", roles: ["merchant_owner"] });
    const other = await createUser(db, { phoneNumber: "+2348099999999", roles: ["merchant_owner"] });
    const merchant = await createMerchant(db, { ownerUserId: user.id, businessName: "One", category: "fashion", whatsappNumber: user.phoneNumber });
    const otherMerchant = await createMerchant(db, { ownerUserId: other.id, businessName: "Two", category: "home", whatsappNumber: other.phoneNumber });
    const actor = { actorType: "user" as const, actorId: user.id };
    const first = await submitMerchantPayoutAccount(db, { merchantId: merchant.id, bankCode: "058", accountNumber: "0123456789", encryptionSecret: "secret", provider: mockIdentityProvider, actor });
    await assert.rejects(() => confirmMerchantPayoutAccount(db, { merchantId: otherMerchant.id, payoutAccountId: first.id, confirm: true, actor }), /not found/);
    await assert.rejects(() => decryptMerchantPayoutAccountNumber(db, otherMerchant.id, first.id, "secret"), /not found/);
    await confirmMerchantPayoutAccount(db, { merchantId: merchant.id, payoutAccountId: first.id, confirm: true, actor });
    const second = await submitMerchantPayoutAccount(db, { merchantId: merchant.id, bankCode: "044", accountNumber: "1111111111", encryptionSecret: "secret", provider: mockIdentityProvider, actor });
    await confirmMerchantPayoutAccount(db, { merchantId: merchant.id, payoutAccountId: second.id, confirm: true, actor });
    const declined = await submitMerchantPayoutAccount(db, { merchantId: merchant.id, bankCode: "058", accountNumber: "2222222222", encryptionSecret: "secret", provider: mockIdentityProvider, actor });
    assert.equal((await confirmMerchantPayoutAccount(db, { merchantId: merchant.id, payoutAccountId: declined.id, confirm: false, actor })).status, "declined");
    assert.equal((await activePayoutAccountForMerchant(db, merchant.id))?.id, second.id);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM merchant_payout_accounts WHERE merchant_id = $1 AND status = 'confirmed'", [merchant.id]))?.count, 1);
    assert.deepEqual((await payoutAccountsForMerchant(db, merchant.id)).map((account) => account.status), ["declined", "confirmed", "replaced"]);

    let failingAuditDb: AppDatabase;
    failingAuditDb = new Proxy(db, {
      get(target, property, receiver) {
        if (property === "execute") {
          return async (sql: string, params?: unknown[]) => {
            if (sql.includes("INSERT INTO audit_logs")) throw new Error("injected payout audit failure");
            return await target.execute(sql, params);
          };
        }
        if (property === "transaction") {
          return <T>(action: (transaction: AppDatabase) => Promise<T> | T) => target.transaction(() => action(failingAuditDb));
        }
        const value = Reflect.get(target, property, receiver) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    await assert.rejects(
      () => submitMerchantPayoutAccount(failingAuditDb, { merchantId: merchant.id, bankCode: "058", accountNumber: "3333333333", encryptionSecret: "secret", provider: mockIdentityProvider, actor }),
      /injected payout audit failure/,
    );
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM merchant_payout_accounts WHERE merchant_id = $1", [merchant.id]))?.count, 3);
  } finally {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
