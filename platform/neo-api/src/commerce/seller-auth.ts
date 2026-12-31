import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

import { findUserByPhoneNumber, getMerchant, getUser, merchantForOwner, type MerchantRecord, type UserRecord } from "./commerce";
import type { AppDatabase } from "../shared/db";

const SELLER_SESSION_COOKIE = "neo_seller_session";
const CHALLENGE_TTL_MS = 15 * 60 * 1000;
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

type SellerAuthChallengeRow = {
  id: string;
  user_id: string;
  merchant_id: string;
  phone_number: string;
  token_hash: string;
  expires_at: string;
  consumed_at: string | null;
  created_at: string;
};

type SellerSessionRow = {
  id: string;
  user_id: string;
  merchant_id: string;
  expires_at: string;
  revoked_at: string | null;
  created_at: string;
};

export type SellerAuthChallenge = {
  id: string;
  userId: string;
  merchantId: string;
  phoneNumber: string;
  token: string;
  expiresAt: string;
  createdAt: string;
};

export type SellerSessionRecord = {
  id: string;
  userId: string;
  merchantId: string;
  expiresAt: string;
  revokedAt?: string;
  createdAt: string;
};

export type SellerSessionContext = {
  merchant: MerchantRecord;
  session: SellerSessionRecord;
  user: UserRecord;
};

export const SELLER_SIGN_IN_CTA = { body: "Your secure Neo seller dashboard link is ready.", buttonText: "Open dashboard" } as const;

/** Read only: the live, unused challenge whose exact dashboard link this is, for the current owner of that shop. */
export async function pendingSellerSignInChallengeId(db: AppDatabase, cta: { body: string; buttonText: string; url: string }, phoneNumber: string, origin: string): Promise<string | undefined> {
  const token = URL.canParse(cta.url) ? new URL(cta.url).searchParams.get("token") : null;
  if (!token || cta.url !== origin + sellerVerifyPath({ token })
      || cta.body !== SELLER_SIGN_IN_CTA.body || cta.buttonText !== SELLER_SIGN_IN_CTA.buttonText) return;
  const challenge = await db.queryOne<SellerAuthChallengeRow>(
    `SELECT c.* FROM seller_auth_challenges c JOIN users u ON u.id = c.user_id
     WHERE c.token_hash = $1 AND c.consumed_at IS NULL AND c.expires_at > $2 AND c.phone_number = $3
       AND u.phone_number = c.phone_number AND u.identity_state = 'active'`,
    [hashToken(token), new Date().toISOString(), phoneNumber],
  );
  return challenge && (await merchantForOwner(db, challenge.user_id))?.id === challenge.merchant_id ? challenge.id : undefined;
}

export async function createSellerAuthChallenge(db: AppDatabase, phoneNumber: string): Promise<SellerAuthChallenge> {
  const user = await findUserByPhoneNumber(db, required(phoneNumber, "WhatsApp phone"));
  const merchant = user ? await merchantForOwner(db, user.id) : undefined;

  if (!user || !merchant) {
    throw new Error("No seller merchant is linked to that WhatsApp phone.");
  }

  const now = new Date();
  const token = randomBytes(32).toString("base64url");
  const id = randomUUID();
  const expiresAt = new Date(now.getTime() + CHALLENGE_TTL_MS).toISOString();

  await db.execute(
    `INSERT INTO seller_auth_challenges (id, user_id, merchant_id, phone_number, token_hash, expires_at, consumed_at, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, NULL, $7)`,
    [id, user.id, merchant.id, user.phoneNumber, hashToken(token), expiresAt, now.toISOString()],
  );

  return {
    id,
    userId: user.id,
    merchantId: merchant.id,
    phoneNumber: user.phoneNumber,
    token,
    expiresAt,
    createdAt: now.toISOString(),
  };
}

export async function verifySellerAuthChallenge(db: AppDatabase, token: string): Promise<SellerSessionRecord> {
  const tokenHash = hashToken(required(token, "Magic link token"));
  return await db.transaction(async (transaction) => {
    const now = new Date();
    const nowIso = now.toISOString();
    const challenge = await transaction.queryOne<SellerAuthChallengeRow>(
      `SELECT * FROM seller_auth_challenges
       WHERE token_hash = $1 AND consumed_at IS NULL AND expires_at > $2
       LIMIT 1`,
      [tokenHash, nowIso],
    );

    if (!challenge) {
      throw new Error("Magic link is invalid or expired.");
    }

    const sessionId = randomUUID();
    const expiresAt = new Date(now.getTime() + SESSION_TTL_MS).toISOString();

    const claimed = await transaction.execute(
      "UPDATE seller_auth_challenges SET consumed_at = $1 WHERE id = $2 AND consumed_at IS NULL AND expires_at > $3",
      [nowIso, challenge.id, nowIso],
    );
    if (Number(claimed.changes) !== 1) {
      throw new Error("Magic link is invalid or expired.");
    }

    await transaction.execute(
      `INSERT INTO seller_sessions (id, user_id, merchant_id, expires_at, revoked_at, created_at)
       VALUES ($1, $2, $3, $4, NULL, $5)`,
      [sessionId, challenge.user_id, challenge.merchant_id, expiresAt, nowIso],
    );

    return await getSellerSession(transaction, sessionId);
  });
}

/** The shop a sign-in link was issued for, spent or not. It proves nothing and signs nobody in. */
export async function sellerAuthChallengeMerchantId(db: AppDatabase, token: string): Promise<string | undefined> {
  const row = await db.queryOne<{ merchantId: string }>(
    `SELECT merchant_id AS "merchantId" FROM seller_auth_challenges WHERE token_hash = $1`,
    [hashToken(token)],
  );
  return row?.merchantId;
}

export async function sellerSessionContext(db: AppDatabase, cookieHeader: string | undefined, secret: string | undefined): Promise<SellerSessionContext | undefined> {
  const sessionId = sessionIdFromCookie(cookieHeader, secret);

  if (!sessionId) {
    return undefined;
  }

  const session = await activeSellerSession(db, sessionId);

  if (!session) {
    return undefined;
  }

  const user = await getUser(db, session.userId);
  const merchant = await getMerchant(db, session.merchantId);

  if (merchant.ownerUserId !== user.id) {
    return undefined;
  }

  return { merchant, session, user };
}

export function sellerSessionCookie(session: SellerSessionRecord, secret: string, options: { secure?: boolean } = {}): string {
  const maxAge = Math.max(0, Math.floor((Date.parse(session.expiresAt) - Date.now()) / 1000));
  const secure = options.secure ? "; Secure" : "";
  return `${SELLER_SESSION_COOKIE}=${session.id}.${sign(session.id, requireSecret(secret))}; HttpOnly; SameSite=Lax; Path=/seller; Max-Age=${maxAge}${secure}`;
}

export function sellerVerifyPath(
  challenge: Pick<SellerAuthChallenge, "token">,
  options: { returnTo?: "/seller/catalogue/connect" | "/seller/handoff" | `/seller/handoff/${string}` } = {},
): string {
  const query = new URLSearchParams({ token: challenge.token });
  if (options.returnTo) query.set("returnTo", options.returnTo);
  return `/seller/verify?${query.toString()}`;
}

async function activeSellerSession(db: AppDatabase, sessionId: string): Promise<SellerSessionRecord | undefined> {
  const row = await db.queryOne<SellerSessionRow>(
    "SELECT * FROM seller_sessions WHERE id = $1 AND revoked_at IS NULL AND expires_at > $2",
    [sessionId, new Date().toISOString()],
  );
  return row ? mapSession(row) : undefined;
}

async function getSellerSession(db: AppDatabase, sessionId: string): Promise<SellerSessionRecord> {
  const row = await db.queryOne<SellerSessionRow>("SELECT * FROM seller_sessions WHERE id = $1", [sessionId]);

  if (!row) {
    throw new Error(`Seller session not found: ${sessionId}`);
  }

  return mapSession(row);
}

function sessionIdFromCookie(cookieHeader: string | undefined, secret: string | undefined): string | undefined {
  const cookie = cookieHeader
    ?.split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${SELLER_SESSION_COOKIE}=`))
    ?.slice(`${SELLER_SESSION_COOKIE}=`.length);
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
  return createHmac("sha256", "neo-seller-auth-token").update(token).digest("base64url");
}

function requireSecret(secret: string | undefined): string {
  if (!secret) {
    throw new Error("AUTH_SESSION_SECRET is required for seller dashboard sessions.");
  }

  return secret;
}

function mapSession(row: SellerSessionRow): SellerSessionRecord {
  return {
    id: row.id,
    userId: row.user_id,
    merchantId: row.merchant_id,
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
