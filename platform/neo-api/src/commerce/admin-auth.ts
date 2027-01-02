import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

import { findUserByPhoneNumber, getUser, type UserRecord } from "./commerce";
import type { AppDatabase } from "../shared/db";
import type { UserRole } from "../shared/domain";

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

/**
 * The only message that may carry an admin step-up link. It is plain text, not a button, so the link can be copied
 * into another browser. The sender keeps link previews off: fetching this link would use it up.
 */
export const adminSignInText = (url: string) =>
  `Your secure Neo admin sign-in link is ready. It works once, for 10 minutes. Tap to open it, or press and hold to copy it.\n\n${url}`;

/** A queued sign-in message as it is about to leave. */
export type SignInCta = { body: string; buttonText: string; url: string };

const linkToken = (url: string) => URL.canParse(url) ? new URL(url).searchParams.get("token") ?? "" : "";

/** Read only: the live, unused challenge whose exact admin link this is, issued to this phone's current, active admin. */
export async function pendingAdminSignInChallengeId(db: AppDatabase, body: string, phoneNumber: string, origin: string): Promise<string | undefined> {
  const url = body.slice(body.lastIndexOf("\n") + 1);
  const token = linkToken(url);
  if (!token || url !== origin + adminVerifyPath({ token }) || body !== adminSignInText(url)) return;
  const challenge = await db.queryOne<AdminAuthChallengeRow>(
    `SELECT c.* FROM admin_auth_challenges c JOIN users u ON u.id = c.user_id
     WHERE c.token_hash = $1 AND c.consumed_at IS NULL AND c.expires_at > $2 AND c.phone_number = $3
       AND u.phone_number = c.phone_number AND u.identity_state = 'active'`,
    [hashToken(token), new Date().toISOString(), phoneNumber],
  );
  return challenge && isAdminUser(await getUser(db, challenge.user_id)) ? challenge.id : undefined;
}

export function isAdminUser(user: UserRecord): boolean {
  return Boolean(adminRoleForUser(user));
}

export async function createAdminAuthChallenge(db: AppDatabase, phoneNumber: string, challengeId: string = randomUUID()): Promise<AdminAuthChallenge> {
  const user = await findUserByPhoneNumber(db, required(phoneNumber, "Admin phone"));

  if (!user || !isAdminUser(user)) {
    throw new Error("No admin user is linked to that WhatsApp phone.");
  }

  const now = new Date();
  const token = randomBytes(32).toString("base64url");
  const id = challengeId;
  const expiresAt = new Date(now.getTime() + CHALLENGE_TTL_MS).toISOString();

  await db.execute(
    `INSERT INTO admin_auth_challenges (id, user_id, phone_number, token_hash, expires_at, consumed_at, created_at)
     VALUES ($1, $2, $3, $4, $5, NULL, $6)`,
    [id, user.id, user.phoneNumber, hashToken(token), expiresAt, now.toISOString()],
  );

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
  return await db.transaction(async (transaction) => {
    const now = new Date();
    const nowIso = now.toISOString();
    const challenge = await transaction.queryOne<AdminAuthChallengeRow>(
      `SELECT * FROM admin_auth_challenges
       WHERE token_hash = $1 AND consumed_at IS NULL AND expires_at > $2
       LIMIT 1`,
      [tokenHash, nowIso],
    );

    if (!challenge) {
      throw new Error("Admin step-up link is invalid or expired.");
    }

    const user = await getUser(transaction, challenge.user_id);
    const role = adminRoleForUser(user);

    if (!role) {
      throw new Error("User no longer has admin access.");
    }

    const sessionId = randomUUID();
    const expiresAt = new Date(now.getTime() + SESSION_TTL_MS).toISOString();

    const claimed = await transaction.execute(
      "UPDATE admin_auth_challenges SET consumed_at = $1 WHERE id = $2 AND consumed_at IS NULL AND expires_at > $3",
      [nowIso, challenge.id, nowIso],
    );
    if (Number(claimed.changes) !== 1) {
      throw new Error("Admin step-up link is invalid or expired.");
    }

    await transaction.execute(
      `INSERT INTO admin_sessions (id, user_id, role, step_up_at, expires_at, revoked_at, created_at)
       VALUES ($1, $2, $3, $4, $5, NULL, $6)`,
      [sessionId, user.id, role, nowIso, expiresAt, nowIso],
    );

    return await getAdminSession(transaction, sessionId);
  });
}

export async function adminSessionContext(db: AppDatabase, cookieHeader: string | undefined, secret: string | undefined): Promise<AdminSessionContext | undefined> {
  const sessionId = sessionIdFromCookie(cookieHeader, secret);

  if (!sessionId) {
    return undefined;
  }

  const session = await activeAdminSession(db, sessionId);

  if (!session) {
    return undefined;
  }

  const user = await getUser(db, session.userId);
  const role = adminRoleForUser(user);

  return role ? { role, session, user } : undefined;
}

/** The current super admin, with the session and user rows locked so a revocation cannot race the action. */
export async function lockSuperAdminActor(db: AppDatabase, operator: { cookie?: string; secret?: string }) {
  const context = await adminSessionContext(db, operator.cookie, operator.secret);
  if (!context || !await db.queryOne("SELECT id FROM users WHERE id=$1 AND identity_state <> 'erased' FOR SHARE", [context.user.id])) return undefined;
  await db.queryOne("SELECT id FROM admin_sessions WHERE id=$1 FOR SHARE", [context.session.id]);
  const actor = await adminSessionContext(db, operator.cookie, operator.secret);
  if (actor?.role !== "super_admin" || actor.session.role !== "super_admin") return undefined;
  return { actorType: "admin" as const, actorId: actor.user.id };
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

async function activeAdminSession(db: AppDatabase, sessionId: string): Promise<AdminSessionRecord | undefined> {
  const row = await db.queryOne<AdminSessionRow>(
    "SELECT * FROM admin_sessions WHERE id = $1 AND revoked_at IS NULL AND expires_at > $2",
    [sessionId, new Date().toISOString()],
  );
  return row ? mapSession(row) : undefined;
}

async function getAdminSession(db: AppDatabase, sessionId: string): Promise<AdminSessionRecord> {
  const row = await db.queryOne<AdminSessionRow>("SELECT * FROM admin_sessions WHERE id = $1", [sessionId]);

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

export async function revokeAdminSession(db: AppDatabase, sessionId: string): Promise<void> {
  await db.execute("UPDATE admin_sessions SET revoked_at = $1 WHERE id = $2 AND revoked_at IS NULL", [new Date().toISOString(), sessionId]);
}

export function adminSignOutCookie(options: { secure?: boolean } = {}): string {
  return `${ADMIN_SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/admin; Max-Age=0${options.secure ? "; Secure" : ""}`;
}

// The sign-in link itself cannot carry a destination: delivery only accepts the exact link it was issued.
const RETURN_COOKIE = "neo_admin_next";
const returnPath = (value: string | null | undefined) =>
  value && value.length <= 300 && /^\/admin(\/[A-Za-z0-9_-]+){0,3}(\?[A-Za-z0-9_=&.%+-]*)?$/.test(value) && !/^\/admin\/(claim|verify|sign-out)\b/.test(value) ? value : "/admin";

/** Remembers, in the browser that asked for the link, which admin page to open after sign-in. */
export function adminReturnCookie(path: string | null | undefined, options: { secure?: boolean } = {}): string {
  return `${RETURN_COOKIE}=${returnPath(path)}; HttpOnly; SameSite=Lax; Path=/admin; Max-Age=900${options.secure ? "; Secure" : ""}`;
}

export function adminReturnPath(cookieHeader: string | undefined): string {
  return returnPath(cookieHeader?.split(";").map((part) => part.trim()).find((part) => part.startsWith(`${RETURN_COOKIE}=`))?.slice(RETURN_COOKIE.length + 1));
}

/** The form token bound to one signed-in session. */
export function sessionCsrfToken(sessionId: string, secret: string | undefined): string {
  return `${sessionId}.${createHmac("sha256", requireSecret(secret)).update(`csrf:${sessionId}`).digest("base64url")}`;
}
