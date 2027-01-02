import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

import { getUser, type UserRecord } from "./commerce";
import type { AppDatabase } from "../shared/db";
import { getOrder, getOrderByNumber, type OrderRecord } from "./orders";

const BUYER_ORDER_SESSION_COOKIE = "neo_buyer_order_session";
const CHALLENGE_TTL_MS = 15 * 60 * 1000;
export const CHALLENGE_RESEND_WINDOW_MS = 2 * 60 * 1000;
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

type BuyerOrderAuthChallengeRow = {
  id: string;
  user_id: string;
  order_id: string;
  phone_number: string;
  token_hash: string;
  expires_at: string;
  consumed_at: string | null;
  created_at: string;
};

type BuyerOrderSessionRow = {
  id: string;
  user_id: string;
  order_id: string;
  expires_at: string;
  revoked_at: string | null;
  created_at: string;
};

export type BuyerOrderAuthChallenge = {
  id: string;
  order: OrderRecord;
  phoneNumber: string;
  token: string;
};

export type BuyerOrderSessionRecord = {
  id: string;
  userId: string;
  orderId: string;
  expiresAt: string;
  revokedAt?: string;
  createdAt: string;
};

export type BuyerOrderSessionContext = {
  order: OrderRecord;
  session: BuyerOrderSessionRecord;
  user: UserRecord;
};

export const buyerOrderSignInCta = (orderNumber: string) =>
  ({ body: `Secure tracking for order ${orderNumber} is ready. This link expires in 15 minutes.`, buttonText: "Track order" });

/** Read only: the live, unused challenge whose exact tracking link this is, for the buyer of that order.
 *  The only extra parameters are the dispute continuation the claim page itself adds. */
export async function pendingBuyerOrderSignInChallengeId(db: AppDatabase, cta: { body: string; buttonText: string; url: string }, phoneNumber: string, origin: string): Promise<string | undefined> {
  const token = URL.canParse(cta.url) ? new URL(cta.url).searchParams.get("token") : null;
  if (!token) return;
  const challenge = await db.queryOne<BuyerOrderAuthChallengeRow & { order_number: string; buyer_id: string }>(
    `SELECT c.*, o.order_number, o.buyer_id FROM buyer_order_auth_challenges c
     JOIN users u ON u.id = c.user_id JOIN orders o ON o.id = c.order_id
     WHERE c.token_hash = $1 AND c.consumed_at IS NULL AND c.expires_at > $2 AND c.phone_number = $3
       AND u.phone_number = c.phone_number AND u.identity_state = 'active'`,
    [hashToken(token), new Date().toISOString(), phoneNumber],
  );
  if (!challenge || challenge.buyer_id !== challenge.user_id) return;
  const base = origin + buyerOrderVerifyPath({ order: { orderNumber: challenge.order_number } as OrderRecord, token });
  const expected = buyerOrderSignInCta(challenge.order_number);
  if (!cta.url.startsWith(base) || !/^(&next=dispute(&issue=[a-z_]{1,40})?)?$/.test(cta.url.slice(base.length))
      || cta.body !== expected.body || cta.buttonText !== expected.buttonText) return;
  return challenge.id;
}

export async function createBuyerOrderAuthChallenge(db: AppDatabase, orderNumber: string, phoneNumber: string): Promise<BuyerOrderAuthChallenge> {
  const order = await getOrderByNumber(db, required(orderNumber, "Order number"));

  if (!order) {
    throw new Error("We could not find that order.");
  }

  const buyer = await getUser(db, order.buyerId);

  if (!samePhoneNumber(buyer.phoneNumber, required(phoneNumber, "Buyer WhatsApp phone"))) {
    throw new Error("That phone number does not match this order.");
  }

  const now = new Date();
  const id = randomUUID();
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(now.getTime() + CHALLENGE_TTL_MS).toISOString();

  await db.execute(
    `INSERT INTO buyer_order_auth_challenges (id, user_id, order_id, phone_number, token_hash, expires_at, consumed_at, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, NULL, $7)`,
    [id, buyer.id, order.id, buyer.phoneNumber, hashToken(token), expiresAt, now.toISOString()],
  );

  return {
    id,
    order,
    phoneNumber: buyer.phoneNumber,
    token,
  };
}

export async function hasRecentBuyerOrderAuthChallenge(db: AppDatabase, orderNumber: string, phoneNumber: string): Promise<boolean> {
  return (await recentBuyerOrderAuthChallengeIds(db, orderNumber, phoneNumber)).length > 0;
}

export async function recentBuyerOrderAuthChallengeIds(db: AppDatabase, orderNumber: string, phoneNumber: string): Promise<string[]> {
  const order = await getOrderByNumber(db, required(orderNumber, "Order number"));
  if (!order) throw new Error("We could not find that order.");
  const buyer = await getUser(db, order.buyerId);
  if (!samePhoneNumber(buyer.phoneNumber, required(phoneNumber, "Buyer WhatsApp phone"))) {
    throw new Error("That phone number does not match this order.");
  }
  const now = new Date();
  const cutoff = new Date(now.getTime() - CHALLENGE_RESEND_WINDOW_MS).toISOString();
  const rows = await db.query<{ id: string }>(
    `SELECT id FROM buyer_order_auth_challenges
     WHERE order_id = $1 AND user_id = $2 AND consumed_at IS NULL AND expires_at > $3 AND created_at >= $4
     ORDER BY created_at DESC`,
    [order.id, buyer.id, now.toISOString(), cutoff],
  );
  return rows.map((row) => row.id);
}

export async function verifyBuyerOrderAuthChallenge(db: AppDatabase, token: string): Promise<BuyerOrderSessionRecord> {
  const tokenHash = hashToken(required(token, "Magic link token"));
  return await db.transaction(async (transaction) => {
    const now = new Date();
    const nowIso = now.toISOString();
    const challenge = await transaction.queryOne<BuyerOrderAuthChallengeRow>(
      `SELECT * FROM buyer_order_auth_challenges
       WHERE token_hash = $1 AND consumed_at IS NULL AND expires_at > $2
       LIMIT 1`,
      [tokenHash, nowIso],
    );

    if (!challenge) {
      throw new Error("Order link is invalid or expired.");
    }

    const sessionId = randomUUID();
    const expiresAt = new Date(now.getTime() + SESSION_TTL_MS).toISOString();

    const claimed = await transaction.execute(
      "UPDATE buyer_order_auth_challenges SET consumed_at = $1 WHERE id = $2 AND consumed_at IS NULL AND expires_at > $3",
      [nowIso, challenge.id, nowIso],
    );
    if (Number(claimed.changes) !== 1) {
      throw new Error("Order link is invalid or expired.");
    }

    await transaction.execute(
      `INSERT INTO buyer_order_sessions (id, user_id, order_id, expires_at, revoked_at, created_at)
       VALUES ($1, $2, $3, $4, NULL, $5)`,
      [sessionId, challenge.user_id, challenge.order_id, expiresAt, nowIso],
    );

    return await getBuyerOrderSession(transaction, sessionId);
  });
}

export async function buyerOrderSessionContext(
  db: AppDatabase,
  cookieHeader: string | undefined,
  secret: string | undefined,
  orderNumber: string,
): Promise<BuyerOrderSessionContext | undefined> {
  const sessionId = sessionIdFromCookie(cookieHeader, secret);

  if (!sessionId) {
    return undefined;
  }

  const session = await activeBuyerOrderSession(db, sessionId);

  if (!session) {
    return undefined;
  }

  const order = await getOrder(db, session.orderId);
  const user = await getUser(db, session.userId);

  if (order.orderNumber !== orderNumber || order.buyerId !== user.id) {
    return undefined;
  }

  return { order, session, user };
}

export function buyerOrderSessionCookie(session: BuyerOrderSessionRecord, secret: string, options: { secure?: boolean } = {}): string {
  const maxAge = Math.max(0, Math.floor((Date.parse(session.expiresAt) - Date.now()) / 1000));
  const secure = options.secure ? "; Secure" : "";
  return `${BUYER_ORDER_SESSION_COOKIE}=${session.id}.${sign(session.id, requireSecret(secret))}; HttpOnly; SameSite=Lax; Path=/orders; Max-Age=${maxAge}${secure}`;
}

export function buyerOrderVerifyPath(challenge: Pick<BuyerOrderAuthChallenge, "order" | "token">): string {
  return `/orders/${encodeURIComponent(challenge.order.orderNumber)}/verify?token=${encodeURIComponent(challenge.token)}`;
}

async function activeBuyerOrderSession(db: AppDatabase, sessionId: string): Promise<BuyerOrderSessionRecord | undefined> {
  const row = await db.queryOne<BuyerOrderSessionRow>(
    "SELECT * FROM buyer_order_sessions WHERE id = $1 AND revoked_at IS NULL AND expires_at > $2",
    [sessionId, new Date().toISOString()],
  );
  return row ? mapSession(row) : undefined;
}

async function getBuyerOrderSession(db: AppDatabase, sessionId: string): Promise<BuyerOrderSessionRecord> {
  const row = await db.queryOne<BuyerOrderSessionRow>("SELECT * FROM buyer_order_sessions WHERE id = $1", [sessionId]);

  if (!row) {
    throw new Error(`Buyer order session not found: ${sessionId}`);
  }

  return mapSession(row);
}

function sessionIdFromCookie(cookieHeader: string | undefined, secret: string | undefined): string | undefined {
  const cookie = cookieHeader
    ?.split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${BUYER_ORDER_SESSION_COOKIE}=`))
    ?.slice(`${BUYER_ORDER_SESSION_COOKIE}=`.length);
  const [sessionId, signature] = cookie?.split(".") ?? [];

  if (!sessionId || !signature || !secret) {
    return undefined;
  }

  const expected = sign(sessionId, secret);
  const actualBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expected);

  return actualBuffer.length === expectedBuffer.length && timingSafeEqual(actualBuffer, expectedBuffer) ? sessionId : undefined;
}

function mapSession(row: BuyerOrderSessionRow): BuyerOrderSessionRecord {
  return {
    id: row.id,
    userId: row.user_id,
    orderId: row.order_id,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at ?? undefined,
    createdAt: row.created_at,
  };
}

function sign(value: string, secret: string): string {
  return createHmac("sha256", requireSecret(secret)).update(value).digest("base64url");
}

function hashToken(token: string): string {
  return createHmac("sha256", "neo-buyer-order-auth-token").update(token).digest("base64url");
}

function requireSecret(secret: string | undefined): string {
  if (!secret) {
    throw new Error("AUTH_SESSION_SECRET is required for buyer order sessions.");
  }

  return secret;
}

function required(value: string | undefined, label: string): string {
  const trimmed = value?.trim();

  if (!trimmed) {
    throw new Error(`${label} is required.`);
  }

  return trimmed;
}

function samePhoneNumber(left: string, right: string): boolean {
  return left.replace(/\s+/g, "") === right.replace(/\s+/g, "");
}
