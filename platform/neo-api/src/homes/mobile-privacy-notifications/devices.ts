import { createHash, randomUUID } from "node:crypto";

import type { AppDatabase } from "../../shared/db";
import { requireLiveHomesParticipant } from "../homes-listings";
import { homesDevicePlatform, type HomesDevicePlatform } from "./types";

export type HomesDeviceTokenStatus = "active" | "revoked" | "replaced";

export type HomesDeviceToken = {
  id: string;
  tenantId: string;
  participantId: string;
  sessionId?: string;
  platform: HomesDevicePlatform;
  appVersion?: string;
  status: HomesDeviceTokenStatus;
  revokedReason?: string;
  revokedAt?: string;
  replacedByTokenId?: string;
  createdAt: string;
  updatedAt: string;
};

type DeviceTokenRow = {
  id: string; tenant_id: string; participant_id: string; session_id: string | null; platform: HomesDevicePlatform;
  push_token: string; token_fingerprint: string; app_version: string | null; status: HomesDeviceTokenStatus;
  revoked_reason: string | null; revoked_at: string | null; replaced_by_token_id: string | null; created_at: string; updated_at: string;
};

export function homesDeviceTokenFingerprint(tenantId: string, pushToken: string): string {
  return createHash("sha256").update(`${tenantId}:${pushToken}`).digest("hex");
}

/**
 * Registers a device push token for one participant and one mobile session.
 *
 * Registering the same token again refreshes the binding, so a token refresh
 * never creates a second row and never leaves an orphaned registration behind.
 * A token that moves to a different account is handed over, so the previous
 * account can never receive notifications on a device it no longer owns.
 */
export async function registerHomesDeviceToken(
  db: AppDatabase,
  input: {
    tenantId: string;
    participantId: string;
    sessionId?: string | null;
    platform: HomesDevicePlatform;
    pushToken: string;
    appVersion?: string | null;
    now?: string;
  },
): Promise<{ token: HomesDeviceToken; created: boolean; replacedAccount: boolean }> {
  const pushToken = input.pushToken?.trim() ?? "";
  if (pushToken.length < 8 || pushToken.length > 4096) throw new Error("Homes device push token is invalid.");
  const platform = homesDevicePlatform(input.platform);
  const now = input.now ?? new Date().toISOString();
  const fingerprint = homesDeviceTokenFingerprint(input.tenantId, pushToken);
  return await db.withAdvisoryLock(`homes-mobile-device-session:${input.tenantId}:${input.sessionId ?? input.participantId}:${platform}`, () =>
    db.withAdvisoryLock(`homes-mobile-token:${input.tenantId}:${fingerprint}`, () => db.transaction(async (transaction) => {
    // The session was resolved before this transaction: wait for an erasure in flight, and never
    // register a token for an erased participant. Taken before the token rows, as erasure does.
    await requireLiveHomesParticipant(transaction, input.tenantId, input.participantId);
    // Lock all affected rows in one order, including the token being handed over.
    await transaction.query(`SELECT id FROM homes_mobile_device_tokens WHERE tenant_id=$1
      AND (token_fingerprint=$2 OR (participant_id=$3 AND session_id=$4 AND platform=$5 AND status='active'))
      ORDER BY token_fingerprint FOR UPDATE`, [input.tenantId,fingerprint,input.participantId,input.sessionId ?? null,platform]);
    if (input.sessionId) await transaction.execute(`UPDATE homes_mobile_device_tokens SET status='replaced', revoked_reason='token_replaced', revoked_at=$1, updated_at=$1
      WHERE tenant_id=$2 AND participant_id=$3 AND session_id=$4 AND platform=$5 AND token_fingerprint<>$6 AND status='active'`,
      [now,input.tenantId,input.participantId,input.sessionId,platform,fingerprint]);
    const existing = await transaction.queryOne<DeviceTokenRow>(
      "SELECT * FROM homes_mobile_device_tokens WHERE tenant_id = $1 AND token_fingerprint = $2 FOR UPDATE",
      [input.tenantId, fingerprint],
    );
    if (existing && existing.participant_id === input.participantId) {
      await transaction.execute(
        `UPDATE homes_mobile_device_tokens SET session_id = $1, platform = $2, app_version = $3, status = 'active',
         revoked_reason = NULL, revoked_at = NULL, replaced_by_token_id = NULL, updated_at = $4 WHERE id = $5`,
        [input.sessionId ?? null, platform, input.appVersion ?? null, now, existing.id],
      );
      const token = await readDeviceToken(transaction, input.tenantId, existing.id);
      if (!token) throw new Error("Homes device token could not be refreshed.");
      return { token, created: false, replacedAccount: false };
    }
    if (existing) {
      await transaction.execute(
        `UPDATE homes_mobile_device_tokens SET participant_id = $1, session_id = $2, platform = $3, app_version = $4,
           status = 'active', revoked_reason = NULL, revoked_at = NULL, replaced_by_token_id = NULL, updated_at = $5
         WHERE id = $6`,
        [input.participantId, input.sessionId ?? null, platform, input.appVersion ?? null, now, existing.id],
      );
      const token = await readDeviceToken(transaction, input.tenantId, existing.id);
      if (!token) throw new Error("Homes device token could not be moved.");
      return { token, created: false, replacedAccount: true };
    }
    const id = randomUUID();
    await transaction.execute(
      `INSERT INTO homes_mobile_device_tokens (
         id, tenant_id, participant_id, session_id, platform, push_token, token_fingerprint, app_version, status, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'active', $9, $10)`,
      [id, input.tenantId, input.participantId, input.sessionId ?? null, platform, pushToken, fingerprint, input.appVersion ?? null, now, now],
    );
    const token = await readDeviceToken(transaction, input.tenantId, id);
    if (!token) throw new Error("Homes device token could not be stored.");
    return { token, created: true, replacedAccount: !!existing };
  })));
}

export async function revokeHomesDeviceToken(
  db: AppDatabase,
  input: { tenantId: string; participantId: string; deviceId: string; reason?: string; now?: string },
): Promise<boolean> {
  const now = input.now ?? new Date().toISOString();
  const changed = await db.execute(
    `UPDATE homes_mobile_device_tokens SET status = 'revoked', revoked_reason = $1, revoked_at = $2, updated_at = $3
     WHERE id = $4 AND tenant_id = $5 AND participant_id = $6 AND status <> 'revoked'`,
    [input.reason ?? "revoked_by_owner", now, now, input.deviceId, input.tenantId, input.participantId],
  );
  return Number(changed.changes) > 0;
}

/**
 * Revokes every device bound to one mobile session. The foundation lane calls
 * this when a session signs out or an account is unlinked, so a signed out
 * device stops receiving private notifications.
 */
export async function revokeHomesDeviceTokensForSession(
  db: AppDatabase,
  input: { tenantId: string; sessionId: string; reason?: string; now?: string },
): Promise<number> {
  const now = input.now ?? new Date().toISOString();
  const changed = await db.execute(
    `UPDATE homes_mobile_device_tokens SET status = 'revoked', revoked_reason = $1, revoked_at = $2, updated_at = $3
     WHERE tenant_id = $4 AND session_id = $5 AND status <> 'revoked'`,
    [input.reason ?? "session_signed_out", now, now, input.tenantId, input.sessionId],
  );
  return Number(changed.changes);
}

/** Revokes every device of one participant, used when Homes data is deleted. */
export async function revokeHomesDeviceTokensForParticipant(
  db: AppDatabase,
  input: { tenantId: string; participantId: string; reason?: string; now?: string },
): Promise<number> {
  const now = input.now ?? new Date().toISOString();
  const changed = await db.execute(
    `UPDATE homes_mobile_device_tokens SET status = 'revoked', revoked_reason = $1, revoked_at = $2, updated_at = $3
     WHERE tenant_id = $4 AND participant_id = $5 AND status <> 'revoked'`,
    [input.reason ?? "homes_information_deleted", now, now, input.tenantId, input.participantId],
  );
  return Number(changed.changes);
}

export async function listHomesDeviceTokens(
  db: AppDatabase,
  input: { tenantId: string; participantId: string },
): Promise<HomesDeviceToken[]> {
  const rows = await db.query<DeviceTokenRow>(
    `SELECT * FROM homes_mobile_device_tokens WHERE tenant_id = $1 AND participant_id = $2 ORDER BY created_at DESC, id DESC`,
    [input.tenantId, input.participantId],
  );
  return rows.map(mapDeviceToken);
}

export async function activeHomesDeviceTokens(
  db: AppDatabase,
  input: { tenantId: string; participantId: string },
): Promise<Array<HomesDeviceToken & { pushToken: string }>> {
  const rows = await db.query<DeviceTokenRow>(
    `SELECT * FROM homes_mobile_device_tokens WHERE tenant_id = $1 AND participant_id = $2 AND status = 'active' ORDER BY created_at, id`,
    [input.tenantId, input.participantId],
  );
  return rows.map((row) => ({ ...mapDeviceToken(row), pushToken: row.push_token }));
}

async function readDeviceToken(db: AppDatabase, tenantId: string, id: string): Promise<HomesDeviceToken | undefined> {
  const row = await db.queryOne<DeviceTokenRow>("SELECT * FROM homes_mobile_device_tokens WHERE id = $1 AND tenant_id = $2", [id, tenantId]);
  return row ? mapDeviceToken(row) : undefined;
}

function mapDeviceToken(row: DeviceTokenRow): HomesDeviceToken {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    participantId: row.participant_id,
    ...(row.session_id ? { sessionId: row.session_id } : {}),
    platform: row.platform,
    ...(row.app_version ? { appVersion: row.app_version } : {}),
    status: row.status,
    ...(row.revoked_reason ? { revokedReason: row.revoked_reason } : {}),
    ...(row.revoked_at ? { revokedAt: row.revoked_at } : {}),
    ...(row.replaced_by_token_id ? { replacedByTokenId: row.replaced_by_token_id } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
