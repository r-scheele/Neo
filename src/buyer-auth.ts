import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

import { getUser, type UserRecord } from "./commerce";
import { runInTransaction, type AppDatabase } from "./db";
import { getOrder, getOrderByNumber, type OrderRecord } from "./orders";

const BUYER_ORDER_SESSION_COOKIE = "neo_buyer_order_session";
const CHALLENGE_TTL_MS = 15 * 60 * 1000;
const CHALLENGE_RESEND_WINDOW_MS = 2 * 60 * 1000;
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

  db.prepare(
    `INSERT INTO buyer_order_auth_challenges (id, user_id, order_id, phone_number, token_hash, expires_at, consumed_at, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, NULL, $7)`,
  ).run(id, buyer.id, order.id, buyer.phoneNumber, hashToken(token), expiresAt, now.toISOString());

  return {
    id,
    order,
    phoneNumber: buyer.phoneNumber,
    token,
  };
}

export async function hasRecentBuyerOrderAuthChallenge(db: AppDatabase, orderNumber: string, phoneNumber: string): Promise<boolean> {
  const order = await getOrderByNumber(db, required(orderNumber, "Order number"));
  if (!order) throw new Error("We could not find that order.");
  const buyer = await getUser(db, order.buyerId);
  if (!samePhoneNumber(buyer.phoneNumber, required(phoneNumber, "Buyer WhatsApp phone"))) {
    throw new Error("That phone number does not match this order.");
  }
  const now = new Date();
  const cutoff = new Date(now.getTime() - CHALLENGE_RESEND_WINDOW_MS).toISOString();
  const row = db.prepare(
    `SELECT id FROM buyer_order_auth_challenges
     WHERE order_id = $1 AND user_id = $2 AND consumed_at IS NULL AND expires_at > $3 AND created_at >= $4
     ORDER BY created_at DESC LIMIT 1`,
  ).get(order.id, buyer.id, now.toISOString(), cutoff) as { id: string } | undefined;
  return Boolean(row);
}

export function verifyBuyerOrderAuthChallenge(db: AppDatabase, token: string): BuyerOrderSessionRecord {
  const tokenHash = hashToken(required(token, "Magic link token"));
  const challenge = db
    .prepare(
      `SELECT * FROM buyer_order_auth_challenges
       WHERE token_hash = $1 AND consumed_at IS NULL AND expires_at > $2
       LIMIT 1`,
    )
    .get(tokenHash, new Date().toISOString()) as BuyerOrderAuthChallengeRow | undefined;

  if (!challenge) {
    throw new Error("Order link is invalid or expired.");
  }

  return runInTransaction(db, () => {
    const now = new Date();
    const sessionId = randomUUID();
    const expiresAt = new Date(now.getTime() + SESSION_TTL_MS).toISOString();

    db.prepare("UPDATE buyer_order_auth_challenges SET consumed_at = $1 WHERE id = $2").run(now.toISOString(), challenge.id);
    db.prepare(
      `INSERT INTO buyer_order_sessions (id, user_id, order_id, expires_at, revoked_at, created_at)
       VALUES ($1, $2, $3, $4, NULL, $5)`,
    ).run(sessionId, challenge.user_id, challenge.order_id, expiresAt, now.toISOString());

    return getBuyerOrderSession(db, sessionId);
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

  const session = activeBuyerOrderSession(db, sessionId);

  if (!session) {
    return undefined;
  }

  const order = getOrder(db, session.orderId);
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

function activeBuyerOrderSession(db: AppDatabase, sessionId: string): BuyerOrderSessionRecord | undefined {
  const row = db
    .prepare("SELECT * FROM buyer_order_sessions WHERE id = $1 AND revoked_at IS NULL AND expires_at > $2")
    .get(sessionId, new Date().toISOString()) as BuyerOrderSessionRow | undefined;
  return row ? mapSession(row) : undefined;
}

function getBuyerOrderSession(db: AppDatabase, sessionId: string): BuyerOrderSessionRecord {
  const row = db.prepare("SELECT * FROM buyer_order_sessions WHERE id = $1").get(sessionId) as BuyerOrderSessionRow | undefined;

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
