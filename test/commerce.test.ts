import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import test from "node:test";

import {
  auditLogsForEntity,
  createAddress,
  createMerchant,
  createStore,
  createUser,
  getMerchant,
  updateMerchantStatus,
  updateMerchantVerificationStatus,
} from "../src/commerce";
import { openDatabase, runMigrations, type AppDatabase } from "../src/db";

test("creates user, address, merchant, and store records", async () => {
  await withDatabaseAsync(async (db) => {
    const owner = await createUser(db, {
      phoneNumber: "+2348012345678",
      name: "Ada Seller",
      roles: ["buyer", "merchant_owner"],
      defaultLocation: "Lagos",
    });
    const address = await createAddress(db, {
      userId: owner.id,
      recipientName: "Ada Seller",
      phoneNumber: owner.phoneNumber,
      line1: "12 Market Road",
      city: "Ikeja",
      state: "Lagos",
    });
    const merchant = await createMerchant(db, {
      ownerUserId: owner.id,
      businessName: "Ada Beauty Store",
      category: "beauty",
      whatsappNumber: owner.phoneNumber,
      pickupAddressId: address.id,
    });
    const store = await createStore(db, {
      merchantId: merchant.id,
      name: "Ada Beauty Store",
      slug: "ada-beauty-store",
      publicCatalogueUrl: "https://neo.example/stores/ada-beauty-store",
    });

    assert.deepEqual(owner.roles, ["buyer", "merchant_owner"]);
    assert.equal(merchant.ownerUserId, owner.id);
    assert.equal(merchant.verificationStatus, "unverified");
    assert.equal(merchant.kycLevel, "none");
    assert.equal(merchant.status, "draft");
    assert.equal(store.merchantId, merchant.id);
    assert.equal(store.status, "draft");
  });
});

test("rejects invalid roles before writing users", async () => {
  await withDatabaseAsync(async (db) => {
    await assert.rejects(
      async () => await createUser(db, {
          phoneNumber: "+2348012345678",
          roles: ["admin" as never],
        }),
      /Invalid user role/,
    );
  });
});

test("enforces merchant owner foreign key", async () => {
  await withDatabaseAsync(async (db) => {
    await assert.rejects(
      async () => await createMerchant(db, {
          ownerUserId: "missing-user",
          businessName: "No Owner Store",
          category: "fashion",
          whatsappNumber: "+2348012345678",
        }),
      /constraint/i,
    );
  });
});

test("audits merchant status changes", async () => {
  await withDatabaseAsync(async (db) => {
    const owner = await createUser(db, {
      phoneNumber: "+2348012345678",
      roles: ["merchant_owner"],
    });
    const merchant = await createMerchant(db, {
      ownerUserId: owner.id,
      businessName: "Ada Beauty Store",
      category: "beauty",
      whatsappNumber: owner.phoneNumber,
    });

    const pending = await updateMerchantVerificationStatus(db, merchant.id, "pending", {
      actorType: "user",
      actorId: owner.id,
    }, "Seller submitted CAC and bank details.");
    const active = await updateMerchantStatus(db, merchant.id, "active", {
      actorType: "admin",
      actorId: "ops-admin-1",
      ipAddress: "127.0.0.1",
    });
    const logs = auditLogsForEntity(db, "merchant", merchant.id);

    assert.equal(pending.verificationStatus, "pending");
    assert.equal(active.status, "active");
    assert.equal((await getMerchant(db, merchant.id)).status, "active");
    assert.equal(logs.length, 2);
    assert.equal(logs[0]?.action, "merchant.verification_status_changed");
    assert.match(logs[0]?.before_snapshot ?? "", /"verificationStatus":"unverified"/);
    assert.match(logs[0]?.after_snapshot ?? "", /"verificationStatus":"pending"/);
    assert.match(logs[0]?.after_snapshot ?? "", /Seller submitted CAC and bank details/);
    assert.equal(logs[1]?.ip_address, "127.0.0.1");
  });
});

test("applies migrations idempotently", () => {
  withDatabase((db) => {
    runMigrations(db);
    const migration = db.prepare("SELECT id FROM schema_migrations WHERE id = ?").get("001_identity_core.sql") as { id: string } | undefined;

    assert.equal(migration?.id, "001_identity_core.sql");
  });
});

function withDatabase(fn: (db: AppDatabase) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "neo-sqlite-"));
  const db = openDatabase(`file:${join(dir, "test.sqlite")}`);

  try {
    runMigrations(db);
    fn(db);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function withDatabaseAsync(fn: (db: AppDatabase) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "neo-sqlite-"));
  const db = openDatabase(`file:${join(dir, "test.sqlite")}`);

  try {
    runMigrations(db);
    await fn(db);
  } finally {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
