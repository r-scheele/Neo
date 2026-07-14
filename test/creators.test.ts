import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import test from "node:test";

import { auditLogsForEntity } from "../src/audit";
import { createUser, getUser } from "../src/commerce";
import {
  createCreatorProfile,
  creatorByHandle,
  creatorForUser,
  submitCreatorPayoutAccount,
  updateCreatorPayoutAccountStatus,
  updateCreatorVerificationStatus,
} from "../src/creators";
import { openDatabase, runMigrations, type AppDatabase } from "../src/db";

test("creates a creator profile without requiring a merchant", async () => {
  await withCreatorDb(async (db) => {
    const user = createUser(db, {
      phoneNumber: "+2348091112222",
      name: "Ada Creator",
      roles: ["buyer"],
    });
    const creator = await createCreatorProfile(db, {
      actor: { actorType: "user", actorId: user.id },
      displayName: "Ada Styles",
      handle: "@Ada_Styles",
      userId: user.id,
    });
    const merchantCount = (db.prepare("SELECT COUNT(*) AS count FROM merchants").get() as { count: number }).count;
    const logs = auditLogsForEntity(db, "creator", creator.id);

    assert.equal(creator.userId, user.id);
    assert.equal(creator.handle, "ada_styles");
    assert.equal(creator.verificationStatus, "unverified");
    assert.equal(creator.payoutAccountStatus, "unsubmitted");
    assert.equal(creatorForUser(db, user.id)?.id, creator.id);
    assert.equal(creatorByHandle(db, "ADA_STYLES")?.id, creator.id);
    assert.deepEqual((await getUser(db, user.id)).roles, ["buyer", "creator"]);
    assert.equal(merchantCount, 0);
    assert.equal(logs.at(-1)?.action, "creator.created");
  });
});

test("creator payout and verification review states are auditable", async () => {
  await withCreatorDb(async (db) => {
    const user = createUser(db, {
      phoneNumber: "+2348091113333",
      roles: ["creator"],
    });
    const creator = await createCreatorProfile(db, {
      actor: { actorType: "user", actorId: user.id },
      displayName: "Bola Finds",
      handle: "bola-finds",
      userId: user.id,
    });

    const submitted = submitCreatorPayoutAccount(db, {
      actor: { actorType: "user", actorId: user.id },
      creatorId: creator.id,
      payoutAccountId: "psp_acct_bola",
    });
    const verifiedPayout = updateCreatorPayoutAccountStatus(db, {
      actor: { actorType: "admin", actorId: "ops-admin-1" },
      creatorId: creator.id,
      status: "verified",
    });
    const verifiedCreator = updateCreatorVerificationStatus(db, {
      actor: { actorType: "admin", actorId: "ops-admin-1" },
      creatorId: creator.id,
      status: "verified",
    });
    const logs = auditLogsForEntity(db, "creator", creator.id);

    assert.equal(submitted.payoutAccountId, "psp_acct_bola");
    assert.equal(submitted.payoutAccountStatus, "pending");
    assert.equal(verifiedPayout.payoutAccountStatus, "verified");
    assert.equal(verifiedCreator.verificationStatus, "verified");
    assert.deepEqual(
      logs.map((log) => log.action),
      ["creator.created", "creator.payout_account_submitted", "creator.payout_account_status_changed", "creator.verification_status_changed"],
    );
  });
});

test("creator profile writes are scoped to the creator or admin", async () => {
  await withCreatorDb(async (db) => {
    const user = createUser(db, {
      phoneNumber: "+2348091114444",
      roles: ["buyer"],
    });
    const other = createUser(db, {
      phoneNumber: "+2348091115555",
      roles: ["buyer"],
    });
    const creator = await createCreatorProfile(db, {
      actor: { actorType: "user", actorId: user.id },
      displayName: "Chi Content",
      handle: "chi_content",
      userId: user.id,
    });

    assert.throws(
      () =>
        submitCreatorPayoutAccount(db, {
          actor: { actorType: "user", actorId: other.id },
          creatorId: creator.id,
          payoutAccountId: "psp_acct_other",
        }),
      /Only the creator or an admin/,
    );
    assert.throws(
      () =>
        updateCreatorVerificationStatus(db, {
          actor: { actorType: "user", actorId: user.id },
          creatorId: creator.id,
          status: "verified",
        }),
      /Only admins/,
    );
  });
});

test("creator handles are unique and validated", async () => {
  await withCreatorDb(async (db) => {
    const first = createUser(db, {
      phoneNumber: "+2348091116666",
      roles: ["buyer"],
    });
    const second = createUser(db, {
      phoneNumber: "+2348091117777",
      roles: ["buyer"],
    });

    await createCreatorProfile(db, {
      actor: { actorType: "user", actorId: first.id },
      displayName: "First Creator",
      handle: "first-creator",
      userId: first.id,
    });

    await assert.rejects(
      async () =>
        createCreatorProfile(db, {
          actor: { actorType: "user", actorId: second.id },
          displayName: "Handle Clash",
          handle: "first-creator",
          userId: second.id,
        }),
      /constraint/i,
    );
    await assert.rejects(
      async () =>
        createCreatorProfile(db, {
          actor: { actorType: "user", actorId: second.id },
          displayName: "Bad Handle",
          handle: "no",
          userId: second.id,
        }),
      /Creator handle/,
    );
  });
});

async function withCreatorDb(fn: (db: AppDatabase) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "neo-creators-"));
  const db = openDatabase(`file:${join(dir, "test.sqlite")}`);

  try {
    runMigrations(db);
    await fn(db);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
