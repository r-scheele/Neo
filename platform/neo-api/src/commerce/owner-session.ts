import { createHash, createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";

import type { AppDatabase } from "../shared/db";
import {
  canonicalOwnerFromCommerceSession,
  canonicalOwnerFromInterestSession,
  isCanonicalParticipantTenant,
  resolveCanonicalParticipant,
  withCanonicalParticipantLock,
} from "../shared/identity";
import { normalizeNigerianWhatsAppPhone } from "../shared/phone";
import type { ChannelRoute } from "../shared/platform/channel-routing";

// Web sign-in for a Commerce participant. It reuses the expiry, resend and attempt limits of
// Homes Mobile sign-in, and never creates a participant, role, shop or Homes record.

const CHALLENGE_TTL_MS = 10 * 60 * 1000;
const RESEND_WINDOW_MS = 60 * 1000;
const ISSUE_WINDOW_MS = 15 * 60 * 1000;
const ISSUE_WINDOW_LIMIT = 5;
const ATTEMPT_LIMIT = 5;
export const OWNER_SESSION_TTL_MS = 12 * 60 * 60 * 1000;

/** Sends one code to the number. Only a local or test mock exists. */
export type OwnerChallengeDelivery = { deliver(message: { phoneNumber: string; code: string }): Promise<void> };
export type OwnerRoute = { routeId: string; tenantId: string };
export type CommerceOwner = { userId: string; canonicalPhone: string; sessionId: string };

export class OwnerSessionError extends Error {
  constructor(public code: "invalid_phone_number" | "challenge_rate_limited") {
    super(code);
    this.name = "OwnerSessionError";
  }
}

/** Exactly one enabled Commerce WhatsApp route of this environment, or none at all. */
export async function resolveOwnerRoute(db: AppDatabase, routes: readonly ChannelRoute[], environment: string): Promise<OwnerRoute | undefined> {
  const [route, ...others] = routes.filter(candidate => candidate.enabled && candidate.domain === "commerce"
    && candidate.channel === "whatsapp" && candidate.environment === environment);
  if (!route || others.length || !await isCanonicalParticipantTenant(db, route.tenantId)) return undefined;
  return { routeId: route.routeId, tenantId: route.tenantId };
}

const proof = (secret: string, kind: "phone" | "code" | "whatsapp-pending", ...values: string[]) => {
  if (!secret.trim()) throw new Error("Owner sign-in secret is unavailable.");
  return createHmac("sha256", secret).update(JSON.stringify(["neo-commerce-web-v1", kind, ...values])).digest("hex");
};
const sameProof = (left: string, right: string) => left.length === right.length && timingSafeEqual(Buffer.from(left), Buffer.from(right));
/** Marks a challenge that waits for the person's WhatsApp message. No code or link matches it. */
export const whatsAppPendingProof = (secret: string, id: string) => proof(secret, "whatsapp-pending", id);
export const signInPhoneProof = (secret: string, phone: string) => proof(secret, "phone", phone);
export const signInCodeProof = (secret: string, id: string, code: string) => proof(secret, "code", id, code);
const tokenDigest = (token: string) => createHash("sha256").update(token).digest("hex");

// An erased or deleting account is sent no code. The session loader applies the same rule.
export async function eligibleSignInUser(tx: AppDatabase, phone: string): Promise<string | undefined> {
  const [user, ...others] = await tx.query<{ id: string; phone_number: string; identity_state: string }>(
    `SELECT id, phone_number, identity_state FROM users
     WHERE canonical_participant_phone_key(phone_number) = $1 ORDER BY id LIMIT 2 FOR UPDATE`, [phone]);
  if (!user || others.length || user.phone_number !== phone || user.identity_state !== "active") return undefined;
  const closing = await tx.queryOne(
    `SELECT 1 AS closing WHERE EXISTS (SELECT 1 FROM neo_task_erased_participants WHERE participant_id = $1)
       OR EXISTS (SELECT 1 FROM privacy_requests WHERE user_id = $1 AND request_type = 'deletion'
         AND status IN ('pending', 'in_review', 'fulfilment_blocked'))`, [user.id]);
  return closing ? undefined : user.id;
}

function signInFor(purpose: "personal_item_owner" | "item_interest") {
  const interest = purpose === "item_interest";
  const challenges = interest ? "item_interest_challenges" : "commerce_web_challenges";
  const sessions = interest ? "item_interest_sessions" : "commerce_web_sessions";
  const resolveOwner = interest ? canonicalOwnerFromInterestSession : canonicalOwnerFromCommerceSession;

  /**
   * Records a challenge for any valid number. An unknown number gets the same row, limits and
   * answer as a known one, and nothing is delivered to it.
   */
  async function issueOwnerChallenge(db: AppDatabase, input: {
    route: OwnerRoute; phoneNumber: string; secret: string; delivery: OwnerChallengeDelivery | "whatsapp"; now?: string;
  }): Promise<{ challengeId: string }> {
    let phone: string;
    try {
      phone = normalizeNigerianWhatsAppPhone(input.phoneNumber);
    } catch {
      throw new OwnerSessionError("invalid_phone_number");
    }
    const nowMs = Date.parse(input.now ?? new Date().toISOString());
    const at = (offset: number) => new Date(nowMs + offset).toISOString();
    const phoneProof = proof(input.secret, "phone", phone);
    const issued = await withCanonicalParticipantLock(db, phone, async tx => {
      const recent = await tx.queryOne<{ latest: Date | null; count: number }>(
        `SELECT max(created_at) AS latest, count(*)::int AS count FROM (SELECT created_at,phone_proof FROM commerce_web_challenges
           UNION ALL SELECT created_at,phone_proof FROM item_interest_challenges) attempts
         WHERE phone_proof = $1 AND created_at >= $2`, [phoneProof, at(-ISSUE_WINDOW_MS)]);
      if (recent && (recent.count >= ISSUE_WINDOW_LIMIT || (recent.latest && recent.latest.getTime() > nowMs - RESEND_WINDOW_MS))) {
        throw new OwnerSessionError("challenge_rate_limited");
      }
      const id = randomUUID();
      const code = String(randomInt(1_000_000)).padStart(6, "0");
      const userId = await eligibleSignInUser(tx, phone) ?? null;
      await tx.execute(
        `INSERT INTO ${challenges} (id, tenant_id, route_id, purpose, user_id, phone_proof, code_proof, expires_at, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [id, input.route.tenantId, input.route.routeId, purpose, userId, phoneProof,
          input.delivery === "whatsapp" ? whatsAppPendingProof(input.secret, id) : proof(input.secret, "code", id, code),
          at(CHALLENGE_TTL_MS), at(0)]);
      return { id, code, known: userId !== null };
    });
    // Outside the transaction. A delivery failure must not reveal that the number has an account.
    // A WhatsApp challenge sends nothing here. The person's own inbound message asks for the reply.
    if (issued.known && input.delivery !== "whatsapp") await input.delivery.deliver({ phoneNumber: phone, code: issued.code }).catch(() => undefined);
    return { challengeId: issued.id };
  }

  type Challenge = {
    tenant_id: string; route_id: string; user_id: string | null; phone_proof: string; code_proof: string;
    attempts: number; expires_at: Date; consumed_at: Date | null;
  };

  /**
   * Consumes the newest challenge of a number once and starts a new session, ending the one the
   * browser already held. Every refusal looks the same to the caller.
   */
  async function verifyOwnerChallenge(db: AppDatabase, input: {
    route: OwnerRoute; challengeId: string; code: string; secret: string; previousToken?: string; now?: string;
  }): Promise<{ token: string; expiresAt: string } | undefined> {
    const now = input.now ?? new Date().toISOString();
    const peek = await db.queryOne<{ user_id: string | null; phone: string | null }>(
      `SELECT c.user_id, u.phone_number AS phone FROM ${challenges} c LEFT JOIN users u ON u.id = c.user_id WHERE c.id = $1`,
      [input.challengeId]);
    if (!peek) return undefined;

    const consume = async (tx: AppDatabase) => {
      // Account before challenge: a number or state change locks in that order through its trigger.
      if (peek.user_id) await tx.query("SELECT id FROM users WHERE id = $1 FOR UPDATE", [peek.user_id]);
      const row = await tx.queryOne<Challenge>(
        `SELECT tenant_id, route_id, user_id, phone_proof, code_proof, attempts, expires_at, consumed_at
         FROM ${challenges} WHERE id = $1 AND purpose = $2 FOR UPDATE`, [input.challengeId, purpose]);
      if (!row || row.consumed_at || row.attempts >= ATTEMPT_LIMIT || row.expires_at.getTime() <= Date.parse(now)
        || row.tenant_id !== input.route.tenantId || row.route_id !== input.route.routeId) return undefined;
      const latest = await tx.queryOne<{ id: string }>(
        `SELECT id FROM ${challenges} WHERE phone_proof = $1 ORDER BY created_at DESC, id DESC LIMIT 1`, [row.phone_proof]);
      if (latest?.id !== input.challengeId) return undefined;
      if (!sameProof(row.code_proof, proof(input.secret, "code", input.challengeId, input.code.trim())) || !row.user_id) {
        await tx.execute(`UPDATE ${challenges} SET attempts = attempts + 1 WHERE id = $1`, [input.challengeId]);
        return undefined;
      }
      // The account and its number must still be the ones the code was issued for.
      const phone = peek.phone;
      if (!phone || proof(input.secret, "phone", phone) !== row.phone_proof || await eligibleSignInUser(tx, phone) !== row.user_id) return undefined;
      await tx.execute(`UPDATE ${challenges} SET consumed_at = $2 WHERE id = $1`, [input.challengeId, now]);

      const sessionId = randomUUID();
      const token = randomBytes(32).toString("base64url");
      const expiresAt = new Date(Date.parse(now) + OWNER_SESSION_TTL_MS).toISOString();
      await tx.execute(
        `INSERT INTO ${sessions} (id, tenant_id, route_id, purpose, user_id, canonical_phone, token_digest, expires_at, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [sessionId, row.tenant_id, row.route_id, purpose, row.user_id, phone, tokenDigest(token), expiresAt, now]);
      // One eligibility rule: the session is kept only if it resolves like any later request.
      const context = await resolveOwner(tx, { tenantId: row.tenant_id, sessionId });
      if (!context || (await resolveCanonicalParticipant(tx, context))?.userId !== row.user_id) {
        await tx.execute(`DELETE FROM ${sessions} WHERE id = $1`, [sessionId]);
        return undefined;
      }
      if (input.previousToken) await revokeOwnerSession(tx, { token: input.previousToken, now });
      return { token, expiresAt };
    };
    // Failed attempts are returned, not thrown, so their count commits.
    return peek.phone && normalizedPhone(peek.phone)
      ? await withCanonicalParticipantLock(db, peek.phone, consume)
      : await db.transaction(consume);
  }

  async function revokeOwnerSession(db: AppDatabase, input: { token: string; now?: string }): Promise<void> {
    await db.execute(`UPDATE ${sessions} SET revoked_at = $2 WHERE token_digest = $1 AND revoked_at IS NULL`,
      [tokenDigest(input.token), input.now ?? new Date().toISOString()]);
  }

  return { issueOwnerChallenge, verifyOwnerChallenge, revokeOwnerSession };
}

export const { issueOwnerChallenge, verifyOwnerChallenge, revokeOwnerSession } = signInFor("personal_item_owner");
export const { issueOwnerChallenge: issueInterestChallenge, verifyOwnerChallenge: verifyInterestChallenge,
  revokeOwnerSession: revokeInterestSession } = signInFor("item_interest");

function normalizedPhone(phone: string): boolean {
  try {
    return Boolean(normalizeNigerianWhatsAppPhone(phone));
  } catch {
    return false;
  }
}

/**
 * Runs a protected operation as the signed-in owner, under the participant lock. Session, route,
 * tenant, account, number, suspension, pending deletion and expiry are all checked again.
 */
export async function withCommerceOwner<T>(db: AppDatabase, input: { route: OwnerRoute; token: string | undefined },
  action: (tx: AppDatabase, owner: CommerceOwner) => Promise<T>): Promise<{ value: T } | undefined> {
  if (!input.token) return undefined;
  const session = await db.queryOne<{ id: string; tenant_id: string; route_id: string }>(
    "SELECT id, tenant_id, route_id FROM commerce_web_sessions WHERE token_digest = $1 AND purpose = $2",
    [tokenDigest(input.token), "personal_item_owner"]);
  if (!session || session.tenant_id !== input.route.tenantId || session.route_id !== input.route.routeId) return undefined;
  const context = await canonicalOwnerFromCommerceSession(db, { tenantId: session.tenant_id, sessionId: session.id });
  if (!context) return undefined;
  return await withCanonicalParticipantLock(db, context.phoneNumber, async tx => {
    const owner = await resolveCanonicalParticipant(tx, context);
    if (!owner) return undefined;
    return { value: await action(tx, { userId: owner.userId, canonicalPhone: owner.canonicalPhone, sessionId: session.id }) };
  });
}
