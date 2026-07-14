import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

import { findUserByPhoneNumber, getUser, type UserRecord } from "./commerce";
import { runInTransaction, type AppDatabase } from "./db";
import type { UserRole } from "./domain";

const ADMIN_SESSION_COOKIE = "neo_admin_session";
const CHALLENGE_TTL_MS = 10 * 60 * 1000;
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const ADMIN_ROLES: UserRole[] = ["super_admin", "ops_admin", "support_admin"];

type AdminAuthChallengeRow = {
  id: string;
  user_id: string;
  phone_number: string;
  token_hash: string;
  expires_at: string;
  consumed_at: string | null;
  created_at: string;
};

type AdminSessionRow = {
  id: string;
  user_id: string;
  role: UserRole;
  step_up_at: string;
  expires_at: string;
  revoked_at: string | null;
  created_at: string;
};

export type AdminAuthChallenge = {
  id: string;
  phoneNumber: string;
  token: string;
  userId: string;
  expiresAt: string;
  createdAt: string;
};

export type AdminSessionRecord = {
  id: string;
  userId: string;
  role: UserRole;
  stepUpAt: string;
  expiresAt: string;
  revokedAt?: string;
  createdAt: string;
};

export type AdminSessionContext = {
  role: UserRole;
  session: AdminSessionRecord;
  user: UserRecord;
};

export function isAdminUser(user: UserRecord): boolean {
  return Boolean(adminRoleForUser(user));
}

export async function createAdminAuthChallenge(db: AppDatabase, phoneNumber: string): Promise<AdminAuthChallenge> {
  const user = await findUserByPhoneNumber(db, required(phoneNumber, "Admin phone"));

  if (!user || !isAdminUser(user)) {
    throw new Error("No admin user is linked to that WhatsApp phone.");
  }

  const now = new Date();
  const token = randomBytes(32).toString("base64url");
  const id = randomUUID();
  const expiresAt = new Date(now.getTime() + CHALLENGE_TTL_MS).toISOString();

  db.prepare(
    `INSERT INTO admin_auth_challenges (id, user_id, phone_number, token_hash, expires_at, consumed_at, created_at)
     VALUES ($1, $2, $3, $4, $5, NULL, $6)`,
  ).run(id, user.id, user.phoneNumber, hashToken(token), expiresAt, now.toISOString());

  return {
    id,
    userId: user.id,
    phoneNumber: user.phoneNumber,
    token,
    expiresAt,
    createdAt: now.toISOString(),
  };
}

export async function verifyAdminAuthChallenge(db: AppDatabase, token: string): Promise<AdminSessionRecord> {
  const tokenHash = hashToken(required(token, "Admin step-up token"));
  const challenge = db
    .prepare(
      `SELECT * FROM admin_auth_challenges
       WHERE token_hash = $1 AND consumed_at IS NULL AND expires_at > $2
       LIMIT 1`,
    )
    .get(tokenHash, new Date().toISOString()) as AdminAuthChallengeRow | undefined;

  if (!challenge) {
    throw new Error("Admin step-up link is invalid or expired.");
  }

  const user = await getUser(db, challenge.user_id);
  const role = adminRoleForUser(user);

  if (!role) {
    throw new Error("User no longer has admin access.");
  }

  return runInTransaction(db, () => {
    const now = new Date();
    const sessionId = randomUUID();
    const expiresAt = new Date(now.getTime() + SESSION_TTL_MS).toISOString();

    db.prepare("UPDATE admin_auth_challenges SET consumed_at = $1 WHERE id = $2").run(now.toISOString(), challenge.id);
    db.prepare(
      `INSERT INTO admin_sessions (id, user_id, role, step_up_at, expires_at, revoked_at, created_at)
       VALUES ($1, $2, $3, $4, $5, NULL, $6)`,
    ).run(sessionId, user.id, role, now.toISOString(), expiresAt, now.toISOString());

    return getAdminSession(db, sessionId);
  });
}

export async function adminSessionContext(db: AppDatabase, cookieHeader: string | undefined, secret: string | undefined): Promise<AdminSessionContext | undefined> {
  const sessionId = sessionIdFromCookie(cookieHeader, secret);

  if (!sessionId) {
    return undefined;
  }

  const session = activeAdminSession(db, sessionId);

  if (!session) {
    return undefined;
  }

  const user = await getUser(db, session.userId);
  const role = adminRoleForUser(user);

  return role ? { role, session, user } : undefined;
}

export function adminSessionCookie(session: AdminSessionRecord, secret: string, options: { secure?: boolean } = {}): string {
  const maxAge = Math.max(0, Math.floor((Date.parse(session.expiresAt) - Date.now()) / 1000));
  const secure = options.secure ? "; Secure" : "";
  return `${ADMIN_SESSION_COOKIE}=${session.id}.${sign(session.id, requireSecret(secret))}; HttpOnly; SameSite=Lax; Path=/admin; Max-Age=${maxAge}${secure}`;
}

export function adminVerifyPath(challenge: Pick<AdminAuthChallenge, "token">): string {
  return `/admin/verify?token=${encodeURIComponent(challenge.token)}`;
}

function adminRoleForUser(user: UserRecord): UserRole | undefined {
  return ADMIN_ROLES.find((role) => user.roles.includes(role));
}

function activeAdminSession(db: AppDatabase, sessionId: string): AdminSessionRecord | undefined {
  const row = db
    .prepare("SELECT * FROM admin_sessions WHERE id = $1 AND revoked_at IS NULL AND expires_at > $2")
    .get(sessionId, new Date().toISOString()) as AdminSessionRow | undefined;
  return row ? mapSession(row) : undefined;
}

function getAdminSession(db: AppDatabase, sessionId: string): AdminSessionRecord {
  const row = db.prepare("SELECT * FROM admin_sessions WHERE id = $1").get(sessionId) as AdminSessionRow | undefined;

  if (!row) {
    throw new Error(`Admin session not found: ${sessionId}`);
  }

  return mapSession(row);
}

function sessionIdFromCookie(cookieHeader: string | undefined, secret: string | undefined): string | undefined {
  const cookie = cookieHeader
    ?.split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${ADMIN_SESSION_COOKIE}=`))
    ?.slice(`${ADMIN_SESSION_COOKIE}=`.length);
  const [sessionId, signature] = cookie?.split(".") ?? [];

  if (!sessionId || !signature || !secret) {
    return undefined;
  }

  const expected = sign(sessionId, secret);
  const actualBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expected);

  return actualBuffer.length === expectedBuffer.length && timingSafeEqual(actualBuffer, expectedBuffer) ? sessionId : undefined;
}

function sign(value: string, secret: string): string {
  return createHmac("sha256", requireSecret(secret)).update(value).digest("base64url");
}

function hashToken(token: string): string {
  return createHmac("sha256", "neo-admin-auth-token").update(token).digest("base64url");
}

function requireSecret(secret: string | undefined): string {
  if (!secret) {
    throw new Error("AUTH_SESSION_SECRET is required for admin sessions.");
  }

  return secret;
}

function mapSession(row: AdminSessionRow): AdminSessionRecord {
  return {
    id: row.id,
    userId: row.user_id,
    role: row.role,
    stepUpAt: row.step_up_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at ?? undefined,
    createdAt: row.created_at,
  };
}

function required(value: string | undefined, label: string): string {
  const trimmed = value?.trim();

  if (!trimmed) {
    throw new Error(`${label} is required.`);
  }

  return trimmed;
}
