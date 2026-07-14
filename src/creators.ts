import { randomUUID } from "node:crypto";

import { type AuditActor, insertAuditLogAsync } from "./audit";
import { addUserRole, getUser } from "./commerce";
import type { AppDatabase } from "./db";
import {
  type CreatorPayoutAccountStatus,
  type CreatorVerificationStatus,
  isCreatorPayoutAccountStatus,
  isCreatorVerificationStatus,
} from "./domain";

type CreatorRow = {
  id: string;
  user_id: string;
  display_name: string;
  handle: string;
  verification_status: CreatorVerificationStatus;
  payout_account_id: string | null;
  payout_account_status: CreatorPayoutAccountStatus;
  created_at: string;
  updated_at: string;
};

export type CreatorRecord = {
  id: string;
  userId: string;
  displayName: string;
  handle: string;
  verificationStatus: CreatorVerificationStatus;
  payoutAccountId?: string;
  payoutAccountStatus: CreatorPayoutAccountStatus;
  createdAt: string;
  updatedAt: string;
};

export async function createCreatorProfile(
  db: AppDatabase,
  input: {
    actor: AuditActor;
    displayName: string;
    handle: string;
    userId: string;
  },
): Promise<CreatorRecord> {
  assertCanManageCreatorUser(input.actor, input.userId);
  await getUser(db, input.userId);

  const now = new Date().toISOString();
  const id = randomUUID();

  return await db.transaction(async (transaction) => {
    await transaction.execute(
      `INSERT INTO creators (
        id, user_id, display_name, handle, verification_status,
        payout_account_id, payout_account_status, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, 'unverified', NULL, 'unsubmitted', $5, $6)`,
      [id, input.userId, required(input.displayName, "Creator display name"), normalizeHandle(input.handle), now, now],
    );

    await addUserRole(transaction, input.userId, "creator");
    const creator = await getCreatorProfile(transaction, id);
    await insertAuditLogAsync(transaction, {
      actor: input.actor,
      action: "creator.created",
      entityType: "creator",
      entityId: creator.id,
      before: null,
      after: creator,
    });
    return creator;
  });
}

export async function getCreatorProfile(db: AppDatabase, id: string): Promise<CreatorRecord> {
  const row = await db.queryOne<CreatorRow>("SELECT * FROM creators WHERE id = $1", [id]);

  if (!row) {
    throw new Error(`Creator not found: ${id}`);
  }

  return mapCreator(row);
}

export async function creatorForUser(db: AppDatabase, userId: string): Promise<CreatorRecord | undefined> {
  const row = await db.queryOne<CreatorRow>("SELECT * FROM creators WHERE user_id = $1", [required(userId, "User")]);
  return row ? mapCreator(row) : undefined;
}

export async function creatorByHandle(db: AppDatabase, handle: string): Promise<CreatorRecord | undefined> {
  const row = await db.queryOne<CreatorRow>("SELECT * FROM creators WHERE handle = $1", [normalizeHandle(handle)]);
  return row ? mapCreator(row) : undefined;
}

export async function submitCreatorPayoutAccount(
  db: AppDatabase,
  input: {
    actor: AuditActor;
    creatorId: string;
    payoutAccountId: string;
  },
): Promise<CreatorRecord> {
  const before = await getCreatorProfile(db, input.creatorId);
  assertCanManageCreatorUser(input.actor, before.userId);

  return await updateCreator(db, before, input.actor, "creator.payout_account_submitted", {
    payoutAccountId: required(input.payoutAccountId, "Payout account"),
    payoutAccountStatus: "pending",
  });
}

export async function updateCreatorVerificationStatus(
  db: AppDatabase,
  input: {
    actor: AuditActor;
    creatorId: string;
    status: CreatorVerificationStatus;
  },
): Promise<CreatorRecord> {
  assertAdmin(input.actor);

  if (!isCreatorVerificationStatus(input.status)) {
    throw new Error(`Invalid creator verification status: ${input.status}`);
  }

  return await updateCreator(db, await getCreatorProfile(db, input.creatorId), input.actor, "creator.verification_status_changed", {
    verificationStatus: input.status,
  });
}

export async function updateCreatorPayoutAccountStatus(
  db: AppDatabase,
  input: {
    actor: AuditActor;
    creatorId: string;
    status: CreatorPayoutAccountStatus;
  },
): Promise<CreatorRecord> {
  assertAdmin(input.actor);

  if (!isCreatorPayoutAccountStatus(input.status)) {
    throw new Error(`Invalid creator payout account status: ${input.status}`);
  }

  return await updateCreator(db, await getCreatorProfile(db, input.creatorId), input.actor, "creator.payout_account_status_changed", {
    payoutAccountStatus: input.status,
  });
}

async function updateCreator(
  db: AppDatabase,
  before: CreatorRecord,
  actor: AuditActor,
  action: string,
  patch: Partial<Pick<CreatorRecord, "displayName" | "verificationStatus" | "payoutAccountId" | "payoutAccountStatus">>,
): Promise<CreatorRecord> {
  const afterValues = { ...before, ...patch };

  return await db.transaction(async (transaction) => {
    await transaction.execute(
      `UPDATE creators
       SET display_name = $1, verification_status = $2, payout_account_id = $3, payout_account_status = $4, updated_at = $5
       WHERE id = $6`,
      [
        afterValues.displayName,
        afterValues.verificationStatus,
        afterValues.payoutAccountId ?? null,
        afterValues.payoutAccountStatus,
        new Date().toISOString(),
        before.id,
      ],
    );

    const after = await getCreatorProfile(transaction, before.id);
    await insertAuditLogAsync(transaction, {
      actor,
      action,
      entityType: "creator",
      entityId: before.id,
      before,
      after,
    });
    return after;
  });
}

function assertCanManageCreatorUser(actor: AuditActor, userId: string): void {
  if (actor.actorType === "admin" || (actor.actorType === "user" && actor.actorId === userId)) {
    return;
  }

  throw new Error("Only the creator or an admin can manage this creator profile.");
}

function assertAdmin(actor: AuditActor): void {
  if (actor.actorType !== "admin") {
    throw new Error("Only admins can change creator verification or payout review status.");
  }
}

function mapCreator(row: CreatorRow): CreatorRecord {
  if (!isCreatorVerificationStatus(row.verification_status)) {
    throw new Error(`Invalid creator verification status: ${row.verification_status}`);
  }

  if (!isCreatorPayoutAccountStatus(row.payout_account_status)) {
    throw new Error(`Invalid creator payout account status: ${row.payout_account_status}`);
  }

  return {
    id: row.id,
    userId: row.user_id,
    displayName: row.display_name,
    handle: row.handle,
    verificationStatus: row.verification_status,
    payoutAccountId: row.payout_account_id ?? undefined,
    payoutAccountStatus: row.payout_account_status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function normalizeHandle(value: string): string {
  const handle = required(value, "Creator handle").replace(/^@/, "").toLowerCase();

  if (!/^[a-z0-9][a-z0-9_-]{2,29}$/.test(handle)) {
    throw new Error("Creator handle must be 3-30 characters using letters, numbers, underscores, or hyphens.");
  }

  return handle;
}

function required(value: string | undefined, label: string): string {
  const trimmed = value?.trim();

  if (!trimmed) {
    throw new Error(`${label} is required.`);
  }

  return trimmed;
}
