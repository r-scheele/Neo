import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

import { findUserByPhoneNumber, getUser, type UserRecord } from "../commerce/commerce";
import { creatorForUser, getCreatorProfile, type CreatorRecord } from "../commerce/creators";
import type { AppDatabase } from "./db";

import { CHALLENGE_RESEND_WINDOW_MS } from "../commerce/buyer-auth";
const COOKIE = "neo_creator_session";
const CHALLENGE_TTL_MS = 15 * 60 * 1000;
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

type ChallengeRow = { id: string; user_id: string; creator_id: string; phone_number: string; token_hash: string; expires_at: string; consumed_at: string | null; created_at: string };
type SessionRow = { id: string; user_id: string; creator_id: string; expires_at: string; revoked_at: string | null; created_at: string };

export type CreatorAuthChallenge = { id: string; userId: string; creatorId: string; phoneNumber: string; token: string; expiresAt: string; createdAt: string };
export type CreatorSessionRecord = { id: string; userId: string; creatorId: string; expiresAt: string; revokedAt?: string; createdAt: string };
export type CreatorSessionContext = { creator: CreatorRecord; session: CreatorSessionRecord; user: UserRecord };

export const CREATOR_SIGN_IN_CTA = { body: "Your secure Neo creator payout link is ready.", buttonText: "Open payout setup" } as const;

/** Read only: the live, unused challenge whose exact payout link this is, for that person's own creator profile. */
export async function pendingCreatorSignInChallengeId(db: AppDatabase, cta: { body: string; buttonText: string; url: string }, phoneNumber: string, origin: string): Promise<string | undefined> {
  const token = URL.canParse(cta.url) ? new URL(cta.url).searchParams.get("token") : null;
  if (!token || cta.url !== origin + creatorVerifyPath({ token })
      || cta.body !== CREATOR_SIGN_IN_CTA.body || cta.buttonText !== CREATOR_SIGN_IN_CTA.buttonText) return;
  const challenge = await db.queryOne<ChallengeRow>(
    `SELECT c.* FROM creator_auth_challenges c JOIN users u ON u.id = c.user_id
     WHERE c.token_hash = $1 AND c.consumed_at IS NULL AND c.expires_at > $2 AND c.phone_number = $3
       AND u.phone_number = c.phone_number AND u.identity_state = 'active'`,
    [hashToken(token), new Date().toISOString(), phoneNumber],
  );
  return challenge && (await creatorForUser(db, challenge.user_id))?.id === challenge.creator_id ? challenge.id : undefined;
}

export async function createCreatorAuthChallenge(db: AppDatabase, phoneNumber: string): Promise<CreatorAuthChallenge> {
  const user = await findUserByPhoneNumber(db, required(phoneNumber, "WhatsApp phone"));
  const creator = user ? await creatorForUser(db, user.id) : undefined;
  if (!user || !creator) throw new Error("No creator profile is linked to that WhatsApp phone.");
  const now = new Date();
  const token = randomBytes(32).toString("base64url");
  const id = randomUUID();
  const expiresAt = new Date(now.getTime() + CHALLENGE_TTL_MS).toISOString();
  await db.execute("INSERT INTO creator_auth_challenges (id, user_id, creator_id, phone_number, token_hash, expires_at, consumed_at, created_at) VALUES ($1, $2, $3, $4, $5, $6, NULL, $7)", [id, user.id, creator.id, user.phoneNumber, hashToken(token), expiresAt, now.toISOString()]);
  return { id, userId: user.id, creatorId: creator.id, phoneNumber: user.phoneNumber, token, expiresAt, createdAt: now.toISOString() };
}

/** Unused, unexpired links issued to this phone inside the same resend window as order links. */
export async function recentCreatorAuthChallengeIds(db: AppDatabase, phoneNumber: string): Promise<string[]> {
  const user = await findUserByPhoneNumber(db, required(phoneNumber, "WhatsApp phone"));
  if (!user) return [];
  const now = Date.now();
  const rows = await db.query<{ id: string }>(
    "SELECT id FROM creator_auth_challenges WHERE user_id = $1 AND consumed_at IS NULL AND expires_at > $2 AND created_at >= $3",
    [user.id, new Date(now).toISOString(), new Date(now - CHALLENGE_RESEND_WINDOW_MS).toISOString()]);
  return rows.map((row) => row.id);
}

export async function verifyCreatorAuthChallenge(db: AppDatabase, token: string): Promise<CreatorSessionRecord> {
  const tokenHash = hashToken(required(token, "Magic link token"));
  return await db.transaction(async (transaction) => {
    const now = new Date();
    const nowIso = now.toISOString();
    const challenge = await transaction.queryOne<ChallengeRow>("SELECT * FROM creator_auth_challenges WHERE token_hash = $1 AND consumed_at IS NULL AND expires_at > $2 LIMIT 1", [tokenHash, nowIso]);
    if (!challenge) throw new Error("Magic link is invalid or expired.");
    const claimed = await transaction.execute("UPDATE creator_auth_challenges SET consumed_at = $1 WHERE id = $2 AND consumed_at IS NULL AND expires_at > $3", [nowIso, challenge.id, nowIso]);
    if (Number(claimed.changes) !== 1) throw new Error("Magic link is invalid or expired.");
    const sessionId = randomUUID();
    const expiresAt = new Date(now.getTime() + SESSION_TTL_MS).toISOString();
    await transaction.execute("INSERT INTO creator_sessions (id, user_id, creator_id, expires_at, revoked_at, created_at) VALUES ($1, $2, $3, $4, NULL, $5)", [sessionId, challenge.user_id, challenge.creator_id, expiresAt, nowIso]);
    return await getSession(transaction, sessionId);
  });
}

export async function creatorSessionContext(db: AppDatabase, cookieHeader: string | undefined, secret: string | undefined): Promise<CreatorSessionContext | undefined> {
  const sessionId = sessionIdFromCookie(cookieHeader, secret);
  if (!sessionId) return undefined;
  const row = await db.queryOne<SessionRow>("SELECT * FROM creator_sessions WHERE id = $1 AND revoked_at IS NULL AND expires_at > $2", [sessionId, new Date().toISOString()]);
  if (!row) return undefined;
  const session = mapSession(row);
  const user = await getUser(db, session.userId);
  const creator = await getCreatorProfile(db, session.creatorId);
  return creator.userId === user.id ? { creator, session, user } : undefined;
}

export function creatorSessionCookie(session: CreatorSessionRecord, secret: string, options: { secure?: boolean } = {}): string {
  const maxAge = Math.max(0, Math.floor((Date.parse(session.expiresAt) - Date.now()) / 1000));
  return `${COOKIE}=${session.id}.${sign(session.id, requireSecret(secret))}; HttpOnly; SameSite=Lax; Path=/creator; Max-Age=${maxAge}${options.secure ? "; Secure" : ""}`;
}

export function creatorVerifyPath(challenge: Pick<CreatorAuthChallenge, "token">): string { return `/creator/verify?token=${encodeURIComponent(challenge.token)}`; }

async function getSession(db: AppDatabase, id: string): Promise<CreatorSessionRecord> {
  const row = await db.queryOne<SessionRow>("SELECT * FROM creator_sessions WHERE id = $1", [id]);
  if (!row) throw new Error(`Creator session not found: ${id}`);
  return mapSession(row);
}

function sessionIdFromCookie(cookieHeader: string | undefined, secret: string | undefined): string | undefined {
  const cookie = cookieHeader?.split(";").map((part) => part.trim()).find((part) => part.startsWith(`${COOKIE}=`))?.slice(`${COOKIE}=`.length);
  const [id, signature] = cookie?.split(".") ?? [];
  if (!id || !signature || !secret) return undefined;
  const expected = Buffer.from(sign(id, secret));
  const actual = Buffer.from(signature);
  return expected.length === actual.length && timingSafeEqual(expected, actual) ? id : undefined;
}

function sign(value: string, secret: string): string { return createHmac("sha256", secret).update(value).digest("base64url"); }
function hashToken(value: string): string { return createHmac("sha256", "neo-creator-auth-token").update(value).digest("base64url"); }
function requireSecret(value: string | undefined): string { if (!value) throw new Error("AUTH_SESSION_SECRET is required for creator sessions."); return value; }
function mapSession(row: SessionRow): CreatorSessionRecord { return { id: row.id, userId: row.user_id, creatorId: row.creator_id, expiresAt: row.expires_at, revokedAt: row.revoked_at ?? undefined, createdAt: row.created_at }; }
function required(value: string | undefined, label: string): string { const trimmed = value?.trim(); if (!trimmed) throw new Error(`${label} is required.`); return trimmed; }
