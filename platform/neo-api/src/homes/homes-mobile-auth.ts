import { createHash, createHmac, randomBytes, randomInt, randomUUID } from "node:crypto";

import type { AppDatabase } from "../shared/db";
import { canonicalEntryFromConsumedHomesChallenge, canonicalParticipantPhoneKeyOf, withCanonicalParticipantLock } from "../shared/identity";
import { normalizeNigerianWhatsAppPhone } from "../shared/phone";
import { getOrCreateHomesParticipant } from "./homes-listings";
import { revokeHomesDeviceTokensForSession } from "./mobile-privacy-notifications/devices";
import { listHomesSearches } from "./homes-searches";

export const HOMES_MOBILE_DEFAULT_TENANT_ID = "neo-homes";
export const HOMES_MOBILE_DEFAULT_ROUTE_ID = "homes-primary";
export const HOMES_MOBILE_SESSION_COOKIE = "homes_mobile_session";

export type HomesMobileAuthErrorCode =
  | "phone_required"
  | "invalid_phone_number"
  | "challenge_rate_limited"
  | "challenge_not_found"
  | "challenge_expired"
  | "challenge_consumed"
  | "challenge_attempts_exceeded"
  | "invalid_verification_code"
  | "verification_required";

export class HomesMobileAuthError extends Error {
  constructor(public code: HomesMobileAuthErrorCode, message: string, readonly retryAfterSeconds?: number) {
    super(message);
    this.name = "HomesMobileAuthError";
  }
}

const CHALLENGE_TTL_MS = 10 * 60 * 1000;
const CHALLENGE_RESEND_WINDOW_MS = 60 * 1000;
const CHALLENGE_ATTEMPT_LIMIT = 5;
const CHALLENGE_WINDOW_MS = 15 * 60 * 1000;
const CHALLENGE_WINDOW_LIMIT = 5;
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * The resend window stops a phone being spammed with codes. Local previews
 * and tests can shorten it; the default stays at one minute.
 */
function challengeResendWindowMs(): number {
  const configured = Number(process.env.HOMES_MOBILE_CHALLENGE_RESEND_WINDOW_MS);
  if (!Number.isFinite(configured) || configured < 0) return CHALLENGE_RESEND_WINDOW_MS;
  return configured;
}

export type HomesStaffRole = "super_admin" | "ops_admin" | "support_admin";

export type HomesMobileSession = {
  sessionId: string;
  tenantId: string;
  routeId: string;
  participantId: string;
  canonicalPhone: string;
  conversationIdentity: string;
  displayName: string | null;
  photoVersion?: string | null;
  location?: string;
  userId?: string | null;
  staffRole?: HomesStaffRole | null;
  isStaff: boolean;
  platform: "native" | "web";
  createdAt: string;
  expiresAt: string;
};

export type HomesMobileAuthChallenge = {
  challengeId: string;
  canonicalPhone: string;
  maskedPhone: string;
  mode: "whatsapp_code" | "whatsapp_link";
  code: string;
  expiresAt: string;
};

export type HomesOverviewListing = {
  id: string;
  status: string;
  apartmentType: string | null;
  rentMinorUnits: number | null;
  currency: string | null;
  rentPeriod: string | null;
  areaLabel: string | null;
  hasExactLocation: boolean;
  version: number;
  publishedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type HomesOverviewSearch = {
  id: string;
  status: string;
  apartmentType: string | null;
  areaLabel: string | null;
  hardRequirements: string | null;
  preferences: string | null;
  maxRentMinorUnits: number | null;
  currency: string | null;
  maxRentPeriod: string | null;
  maxUpfrontMinorUnits: number | null;
  moveInStart: string | null;
  moveInEnd: string | null;
  notificationConsent: boolean;
  version: number;
  updatedAt: string;
};

export type HomesOverviewMatch = {
  id: string;
  listingId: string;
  subscriptionId: string;
  role: "seeker" | "lister";
  status: string;
  annualTotalMinorUnits: number;
  distanceKm: number | null;
  distanceEvidenceType: string | null;
  createdAt: string;
};

export type HomesOverviewInterest = {
  id: string;
  matchId: string;
  listingId: string;
  status: string;
  expressedAt: string | null;
  updatedAt: string;
};

export type HomesOverviewConsent = {
  id: string;
  matchId: string;
  party: "seeker" | "lister";
  status: string;
  consentedAt: string | null;
};

export type HomesOverviewIntroduction = {
  id: string;
  matchId: string;
  listingId: string;
  status: string;
  introducedAt: string;
};

export type HomesOverviewVisit = {
  id: string;
  matchId: string;
  status: string;
  slotAt: string | null;
  chargesText: string;
  version: number;
};

export type HomesOverviewAccessGrant = {
  id: string;
  status: string;
  benefits: string[];
  source: string;
  startsAt: string | null;
  expiresAt: string | null;
};

export type HomesParticipantOverview = {
  participantId: string;
  tenantId: string;
  canonicalPhone: string;
  maskedPhone: string;
  displayName: string | null;
  participantCreatedAt: string;
  searches: HomesOverviewSearch[];
  listings: HomesOverviewListing[];
  matches: HomesOverviewMatch[];
  interests: HomesOverviewInterest[];
  consents: HomesOverviewConsent[];
  introductions: HomesOverviewIntroduction[];
  visits: HomesOverviewVisit[];
  accessGrants: HomesOverviewAccessGrant[];
  counts: {
    searches: number;
    listings: number;
    matches: number;
    interests: number;
    introductions: number;
    visits: number;
    activeAccessGrants: number;
  };
};

type ChallengeRow = {
  id: string;
  tenant_id: string;
  route_id: string;
  canonical_phone: string;
  mode: "whatsapp_code" | "whatsapp_link";
  code_hash: string;
  attempts: number;
  expires_at: string;
  consumed_at: string | null;
  created_at: string;
};

type SessionRow = {
  id: string;
  tenant_id: string;
  route_id: string;
  participant_id: string;
  canonical_phone: string;
  token_hash: string;
  platform: "native" | "web";
  device_label: string;
  expires_at: string;
  revoked_at: string | null;
  created_at: string;
  last_seen_at: string;
};

type PlatformUserRow = {
  id: string;
  name: string | null;
  email: string | null;
  roles_json: string;
  default_location: string | null;
};

/**
 * Creates a WhatsApp verification challenge for a canonical Nigerian number.
 * The code is returned to the caller only so an approved delivery adapter can
 * send it over the participant's own WhatsApp conversation.
 */
export async function createHomesMobileAuthChallenge(
  db: AppDatabase,
  input: { tenantId?: string; routeId?: string; phoneNumber: string; mode?: "whatsapp_code" | "whatsapp_link"; codeSecret?: string; now?: string },
): Promise<HomesMobileAuthChallenge> {
  const tenantId = input.tenantId?.trim() || HOMES_MOBILE_DEFAULT_TENANT_ID;
  const routeId = input.routeId?.trim() || HOMES_MOBILE_DEFAULT_ROUTE_ID;
  let canonicalPhone: string;
  try {
    canonicalPhone = normalizeNigerianWhatsAppPhone(input.phoneNumber);
  } catch {
    throw new HomesMobileAuthError("invalid_phone_number", "Enter a valid WhatsApp number. Outside Nigeria, start with + and the country code.");
  }
  const mode = input.mode ?? "whatsapp_code";
  const now = input.now ?? new Date().toISOString();
  const nowMs = Date.parse(now);

  return await db.withAdvisoryLock(`homes-mobile-challenge:${tenantId}:${canonicalPhone}`, async () => {
  const resendWindow = challengeResendWindowMs();
  const recent = await db.queryOne<{ created_at: string }>(
    "SELECT created_at FROM homes_mobile_auth_challenges WHERE tenant_id = $1 AND canonical_phone = $2 AND created_at >= $3 ORDER BY created_at DESC LIMIT 1",
    [tenantId, canonicalPhone, new Date(nowMs - resendWindow).toISOString()],
  );
  if (recent) throw new HomesMobileAuthError("challenge_rate_limited", "A verification code was just requested. Please wait before requesting another.",
    Math.max(1, Math.ceil((Date.parse(recent.created_at) + resendWindow - nowMs) / 1000)));

  const windowCount = await db.queryOne<{ count: string; oldest: string | null }>(
    "SELECT COUNT(*) AS count, MIN(created_at) AS oldest FROM homes_mobile_auth_challenges WHERE tenant_id = $1 AND canonical_phone = $2 AND created_at >= $3",
    [tenantId, canonicalPhone, new Date(nowMs - CHALLENGE_WINDOW_MS).toISOString()],
  );
  if (windowCount?.oldest && Number(windowCount.count) >= CHALLENGE_WINDOW_LIMIT) {
    throw new HomesMobileAuthError("challenge_rate_limited", "Too many verification codes requested. Please try again later.",
      Math.max(1, Math.ceil((Date.parse(windowCount.oldest) + CHALLENGE_WINDOW_MS - nowMs) / 1000)));
  }

  const id = randomUUID();
  const code = input.codeSecret === undefined ? String(randomInt(1_000_000)).padStart(6, "0")
    : deriveHomesMobileAuthCode(input.codeSecret, tenantId, routeId, canonicalPhone, id);
  const expiresAt = new Date(nowMs + CHALLENGE_TTL_MS).toISOString();
  await db.execute(
    "INSERT INTO homes_mobile_auth_challenges (id, tenant_id, route_id, canonical_phone, mode, code_hash, attempts, expires_at, consumed_at, created_at) VALUES ($1,$2,$3,$4,$5,$6,0,$7,NULL,$8)",
    [id, tenantId, routeId, canonicalPhone, mode, hashChallengeCode(tenantId, id, code), expiresAt, now],
  );

  return { challengeId: id, canonicalPhone, maskedPhone: maskHomesPhone(canonicalPhone), mode, code, expiresAt };
  });
}

export function deriveHomesMobileAuthCode(secret: string, tenantId: string, routeId: string, phone: string, challengeId: string): string {
  if (!secret.trim()) throw new Error("WhatsApp verification secret is unavailable.");
  const digest = createHmac("sha256", secret).update(JSON.stringify(["neo-homes-mobile-auth-v1", tenantId, routeId, phone, challengeId])).digest("hex");
  return (BigInt(`0x${digest}`) % 1_000_000n).toString().padStart(6, "0");
}

export async function pendingHomesMobileAuthCode(db: AppDatabase, input: { tenantId: string; routeId: string; phone: string; challengeId: string; secret: string; now: string }): Promise<string | undefined> {
  const row = await db.queryOne<ChallengeRow>("SELECT * FROM homes_mobile_auth_challenges WHERE tenant_id=$1 AND id=$2", [input.tenantId, input.challengeId]);
  if (!row || row.route_id !== input.routeId || row.canonical_phone !== input.phone || row.consumed_at || row.attempts >= CHALLENGE_ATTEMPT_LIMIT || Date.parse(row.expires_at) <= Date.parse(input.now)) return undefined;
  const latest = await db.queryOne<{ id: string }>("SELECT id FROM homes_mobile_auth_challenges WHERE tenant_id=$1 AND route_id=$2 AND canonical_phone=$3 ORDER BY created_at DESC, id DESC LIMIT 1", [input.tenantId, input.routeId, input.phone]);
  if (latest?.id !== row.id) return undefined;
  const code = deriveHomesMobileAuthCode(input.secret, input.tenantId, input.routeId, input.phone, row.id);
  return hashChallengeCode(input.tenantId, row.id, code) === row.code_hash ? code : undefined;
}

/**
 * Consumes a challenge exactly once and returns the canonical participant it
 * belongs to. Expired, replayed and wrong-code challenges are rejected.
 */
export async function consumeHomesMobileAuthChallenge(
  db: AppDatabase,
  input: { tenantId?: string; challengeId: string; code: string; now?: string },
): Promise<{ participantId: string; canonicalPhone: string; routeId: string }> {
  const tenantId = input.tenantId?.trim() || HOMES_MOBILE_DEFAULT_TENANT_ID;
  const now = input.now ?? new Date().toISOString();
  const challengeId = input.challengeId.trim();
  const code = input.code.trim();
  if (!challengeId || !code) throw new HomesMobileAuthError("verification_required", "Enter the verification code you received.");

  const consume = async (transaction: AppDatabase): Promise<{ error: HomesMobileAuthError } | { participantId: string; canonicalPhone: string; routeId: string }> => {
    const row = await transaction.queryOne<ChallengeRow>(
      "SELECT * FROM homes_mobile_auth_challenges WHERE id = $1 AND tenant_id = $2 FOR UPDATE",
      [challengeId, tenantId],
    );
    if (!row) throw new HomesMobileAuthError("challenge_not_found", "That verification request is not available.");
    if (row.consumed_at) throw new HomesMobileAuthError("challenge_consumed", "That verification code was already used.");
    if (Date.parse(row.expires_at) <= Date.parse(now)) throw new HomesMobileAuthError("challenge_expired", "That verification code expired.");
    if (row.attempts >= CHALLENGE_ATTEMPT_LIMIT) throw new HomesMobileAuthError("challenge_attempts_exceeded", "Too many incorrect attempts. Request a new code.",
      Math.max(1, Math.ceil((Date.parse(row.expires_at) - Date.parse(now)) / 1000)));

    if (row.code_hash !== hashChallengeCode(tenantId, row.id, code)) {
      await transaction.execute(
        "UPDATE homes_mobile_auth_challenges SET attempts = attempts + 1 WHERE id = $1 AND consumed_at IS NULL",
        [row.id],
      );
      return { error: new HomesMobileAuthError("invalid_verification_code", "That verification code is not correct.") };
    }

    const claimed = await transaction.execute(
      "UPDATE homes_mobile_auth_challenges SET consumed_at = $1 WHERE id = $2 AND consumed_at IS NULL",
      [now, row.id],
    );
    if (Number(claimed.changes) !== 1) throw new HomesMobileAuthError("challenge_consumed", "That verification code was already used.");

    const canonical = await canonicalEntryFromConsumedHomesChallenge(transaction, { tenantId, challengeId: row.id });
    const participant = await getOrCreateHomesParticipant(transaction, { tenantId, phoneNumber: row.canonical_phone, now, canonical });
    return { participantId: participant.id, canonicalPhone: row.canonical_phone, routeId: row.route_id };
  };
  const peek = await db.queryOne<{ canonical_phone: string }>("SELECT canonical_phone FROM homes_mobile_auth_challenges WHERE id = $1 AND tenant_id = $2", [challengeId, tenantId]);
  if (!peek) throw new HomesMobileAuthError("challenge_not_found", "That verification request is not available.");
  const result = await withHomesChallengeIdentityLock(db, peek.canonical_phone, consume);
  // Throw after commit so failed attempts cannot be rolled back.
  if ("error" in result) throw result.error;
  return result;
}

// Issuance and erasure serialize on the same canonical participant lock. The lock is taken
// before the challenge row lock, so a concurrent erasure either sees the session or deletes
// the challenge before it can be consumed.
async function withHomesChallengeIdentityLock<T>(db: AppDatabase, phone: string, action: (transaction: AppDatabase) => Promise<T>): Promise<T> {
  return canonicalParticipantPhoneKeyOf(phone)
    ? await withCanonicalParticipantLock(db, phone, async (transaction) => await action(transaction))
    : await db.transaction(action);
}

/**
 * Consumes a challenge, provisions or resolves the participant, rechecks admission and
 * issues the session in one transaction under the identity lock. Attempt accounting and a
 * consumed challenge still commit when the request returns an error.
 */
export async function verifyHomesMobileChallengeAndCreateSession(
  db: AppDatabase,
  input: {
    tenantId?: string; challengeId: string; code: string; platform: "native" | "web"; deviceLabel?: string; now?: string;
    admit?: (canonicalPhone: string) => Promise<void>;
  },
): Promise<{ token: string; session: HomesMobileSession }> {
  const tenantId = input.tenantId?.trim() || HOMES_MOBILE_DEFAULT_TENANT_ID;
  const challengeId = input.challengeId.trim();
  if (!challengeId || !input.code.trim()) throw new HomesMobileAuthError("verification_required", "Enter the verification code you received.");
  const peek = await db.queryOne<{ canonical_phone: string }>("SELECT canonical_phone FROM homes_mobile_auth_challenges WHERE id = $1 AND tenant_id = $2", [challengeId, tenantId]);
  if (!peek) throw new HomesMobileAuthError("challenge_not_found", "That verification request is not available.");
  const result = await withHomesChallengeIdentityLock(db, peek.canonical_phone, async (transaction): Promise<{ error: Error } | { token: string; session: HomesMobileSession }> => {
    let consumed: { participantId: string; canonicalPhone: string; routeId: string };
    try {
      consumed = await consumeHomesMobileAuthChallenge(transaction, { tenantId, challengeId, code: input.code, now: input.now });
    } catch (error) {
      if (error instanceof HomesMobileAuthError && error.code === "invalid_verification_code") return { error };
      throw error;
    }
    try { await input.admit?.(consumed.canonicalPhone); } catch (error) { return { error: error as Error }; }
    return await createHomesMobileSession(transaction, {
      tenantId, routeId: consumed.routeId, participantId: consumed.participantId, canonicalPhone: consumed.canonicalPhone,
      platform: input.platform, deviceLabel: input.deviceLabel, now: input.now,
    });
  });
  if ("error" in result) throw result.error;
  return result;
}

export async function createHomesMobileSession(
  db: AppDatabase,
  input: {
    tenantId?: string;
    routeId?: string;
    participantId: string;
    canonicalPhone: string;
    platform: "native" | "web";
    deviceLabel?: string;
    now?: string;
  },
): Promise<{ token: string; session: HomesMobileSession }> {
  const tenantId = input.tenantId?.trim() || HOMES_MOBILE_DEFAULT_TENANT_ID;
  const routeId = input.routeId?.trim() || HOMES_MOBILE_DEFAULT_ROUTE_ID;
  const now = input.now ?? new Date().toISOString();
  const token = randomBytes(32).toString("base64url");
  const sessionId = randomUUID();
  const expiresAt = new Date(Date.parse(now) + SESSION_TTL_MS).toISOString();

  await db.execute(
    "INSERT INTO homes_mobile_sessions (id, tenant_id, route_id, participant_id, canonical_phone, token_hash, platform, device_label, expires_at, revoked_at, created_at, last_seen_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NULL,$10,$10)",
    [sessionId, tenantId, routeId, input.participantId, input.canonicalPhone, hashSessionToken(token), input.platform, input.deviceLabel ?? "", expiresAt, now],
  );

  const session = await loadHomesMobileSession(db, { tenantId, sessionId, now });
  if (!session) throw new Error("Homes mobile session did not converge.");
  await recordHomesMobileSessionEvent(db, { tenantId, sessionId, participantId: input.participantId, actorId: input.participantId, eventType: "session_created", sourceEventId: sessionId, now });
  return { token, session };
}

export async function resolveHomesMobileSession(
  db: AppDatabase,
  input: { tenantId?: string; token?: string | null; now?: string },
): Promise<HomesMobileSession | undefined> {
  const tenantId = input.tenantId?.trim() || HOMES_MOBILE_DEFAULT_TENANT_ID;
  const token = input.token?.trim();
  if (!token) return undefined;
  const now = input.now ?? new Date().toISOString();
  const row = await db.queryOne<SessionRow>(
    "SELECT s.* FROM homes_mobile_sessions s JOIN homes_participants p ON p.id = s.participant_id AND p.tenant_id = s.tenant_id AND p.canonical_phone = s.canonical_phone WHERE s.tenant_id = $1 AND s.token_hash = $2 AND s.revoked_at IS NULL AND s.expires_at > $3",
    [tenantId, hashSessionToken(token), now],
  );
  if (!row) return undefined;
  return await mapHomesMobileSession(db, row);
}

export async function revokeHomesMobileSession(
  db: AppDatabase,
  input: { tenantId?: string; sessionId: string; participantId?: string; now?: string },
): Promise<boolean> {
  const tenantId = input.tenantId?.trim() || HOMES_MOBILE_DEFAULT_TENANT_ID;
  const now = input.now ?? new Date().toISOString();
  return await db.transaction(async (tx) => {
    // Device admission locks precede session locks in notification delivery too.
    await revokeHomesDeviceTokensForSession(tx, { tenantId, sessionId: input.sessionId, now });
    const changed = await tx.execute(
      "UPDATE homes_mobile_sessions SET revoked_at = $1 WHERE id = $2 AND tenant_id = $3 AND revoked_at IS NULL",
      [now, input.sessionId, tenantId],
    );
    if (Number(changed.changes) !== 1) return false;
    await recordHomesMobileSessionEvent(tx, { tenantId, sessionId: input.sessionId, participantId: input.participantId ?? "", actorId: input.sessionId, eventType: "session_revoked", sourceEventId: `${input.sessionId}:${now}`, now });
    return true;
  });
}

export async function recordHomesMobileSessionEvent(
  db: AppDatabase,
  input: { tenantId: string; sessionId: string; participantId: string; actorId: string; eventType: string; sourceEventId: string; metadata?: Record<string, unknown>; now: string },
): Promise<void> {
  await db.execute(
    "INSERT INTO homes_mobile_session_events (id, tenant_id, session_id, participant_id, actor_id, event_type, source_event_id, metadata_json, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING",
    [randomUUID(), input.tenantId, input.sessionId, input.participantId || null, input.actorId, input.eventType, input.sourceEventId, JSON.stringify(input.metadata ?? {}), input.now],
  );
}

/**
 * Builds the participant's own canonical Homes view. Every record is scoped by
 * the tenant and the authenticated participant id, never by a client-supplied
 * owner id, and private listing coordinates are never returned.
 */
export async function buildHomesParticipantOverview(
  db: AppDatabase,
  input: { tenantId?: string; participantId: string },
): Promise<HomesParticipantOverview> {
  const tenantId = input.tenantId?.trim() || HOMES_MOBILE_DEFAULT_TENANT_ID;
  const participantId = input.participantId;

  const participant = await db.queryOne<{ id: string; canonical_phone: string; created_at: string }>(
    "SELECT id, canonical_phone, created_at FROM homes_participants WHERE id = $1 AND tenant_id = $2",
    [participantId, tenantId],
  );
  if (!participant) throw new Error("Homes participant is unavailable.");

  const platformUser = await linkedPlatformUser(db, tenantId, participant.id);

  const searchRows = await listHomesSearches(db, { tenantId, participantId });
  const listingRows = await db.query<{
    id: string; status: string; apartment_type: string | null; rent_minor_units: string | number | null; currency: string | null;
    rent_period: string | null; area_label: string | null; latitude: string | number | null; longitude: string | number | null;
    version: number; published_at: string | null; created_at: string; updated_at: string;
  }>(
    "SELECT id, status, apartment_type, rent_minor_units, currency, rent_period, area_label, latitude, longitude, version, published_at, created_at, updated_at FROM homes_listings WHERE tenant_id = $1 AND owner_participant_id = $2 ORDER BY updated_at DESC, id DESC",
    [tenantId, participantId],
  );
  const matchRows = await db.query<{
    id: string; listing_id: string; subscription_id: string; seeker_participant_id: string; lister_participant_id: string;
    status: string; annual_total_minor_units: string | number; distance_km: string | number | null; distance_evidence_type: string | null; created_at: string;
  }>(
    "SELECT id, listing_id, subscription_id, seeker_participant_id, lister_participant_id, status, annual_total_minor_units, distance_km, distance_evidence_type, created_at FROM homes_matches WHERE tenant_id = $1 AND (seeker_participant_id = $2 OR lister_participant_id = $2) ORDER BY created_at DESC, id DESC",
    [tenantId, participantId],
  );
  const interestRows = await db.query<{
    id: string; match_id: string; listing_id: string; status: string; expressed_at: string | null; updated_at: string;
  }>(
    "SELECT id, match_id, listing_id, status, expressed_at, updated_at FROM homes_interests WHERE tenant_id = $1 AND seeker_participant_id = $2 ORDER BY updated_at DESC, id DESC",
    [tenantId, participantId],
  );
  const consentRows = await db.query<{
    id: string; match_id: string; party: "seeker" | "lister"; status: string; consented_at: string | null;
  }>(
    "SELECT id, match_id, party, status, consented_at FROM homes_introduction_consents WHERE tenant_id = $1 AND participant_id = $2 ORDER BY id DESC",
    [tenantId, participantId],
  );
  const introductionRows = await db.query<{
    id: string; match_id: string; listing_id: string; status: string; introduced_at: string;
  }>(
    "SELECT id, match_id, listing_id, status, introduced_at FROM homes_introductions WHERE tenant_id = $1 AND (seeker_participant_id = $2 OR lister_participant_id = $2) ORDER BY introduced_at DESC, id DESC",
    [tenantId, participantId],
  );
  const visitRows = await db.query<{
    id: string; match_id: string; status: string; slot_at: string | null; charges_text: string; version: number;
  }>(
    "SELECT id, match_id, status, slot_at, charges_text, version FROM homes_self_visits WHERE tenant_id = $1 AND participant_id = $2 ORDER BY updated_at DESC, id DESC",
    [tenantId, participantId],
  );
  const grantRows = await db.query<{
    id: string; status: string; benefits_json: string; source: string; starts_at: string | null; expires_at: string | null;
  }>(
    "SELECT id, status, benefits_json, source, starts_at, expires_at FROM homes_access_grants WHERE tenant_id = $1 AND participant_id = $2 ORDER BY created_at DESC, id DESC",
    [tenantId, participantId],
  );

  const searches: HomesOverviewSearch[] = searchRows.map((row) => ({
    id: row.id,
    status: row.status,
    apartmentType: row.apartmentType ?? null,
    areaLabel: row.areaLabel ?? null,
    hardRequirements: row.hardRequirements ?? null,
    preferences: row.preferences ?? null,
    maxRentMinorUnits: row.maxRentMinorUnits ?? null,
    currency: row.currency ?? null,
    maxRentPeriod: row.maxRentPeriod ?? null,
    maxUpfrontMinorUnits: row.maxUpfrontMinorUnits ?? null,
    moveInStart: row.moveInStart ?? null,
    moveInEnd: row.moveInEnd ?? null,
    notificationConsent: Boolean(row.notificationConsent),
    version: row.version,
    updatedAt: row.updatedAt,
  }));
  const listings: HomesOverviewListing[] = listingRows.map((row) => ({
    id: row.id,
    status: row.status,
    apartmentType: row.apartment_type ?? null,
    rentMinorUnits: row.rent_minor_units === null ? null : Number(row.rent_minor_units),
    currency: row.currency ?? null,
    rentPeriod: row.rent_period ?? null,
    areaLabel: row.area_label ?? null,
    hasExactLocation: row.latitude !== null && row.longitude !== null,
    version: row.version,
    publishedAt: row.published_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }));
  const matches: HomesOverviewMatch[] = matchRows.map((row) => ({
    id: row.id,
    listingId: row.listing_id,
    subscriptionId: row.subscription_id,
    role: row.seeker_participant_id === participantId ? "seeker" : "lister",
    status: row.status,
    annualTotalMinorUnits: Number(row.annual_total_minor_units),
    // Precise location-derived evidence is authorized by the maps/details flow.
    distanceKm: null,
    distanceEvidenceType: null,
    createdAt: row.created_at,
  }));
  const interests: HomesOverviewInterest[] = interestRows.map((row) => ({
    id: row.id,
    matchId: row.match_id,
    listingId: row.listing_id,
    status: row.status,
    expressedAt: row.expressed_at ?? null,
    updatedAt: row.updated_at,
  }));
  const consents: HomesOverviewConsent[] = consentRows.map((row) => ({
    id: row.id,
    matchId: row.match_id,
    party: row.party,
    status: row.status,
    consentedAt: row.consented_at ?? null,
  }));
  const introductions: HomesOverviewIntroduction[] = introductionRows.map((row) => ({
    id: row.id,
    matchId: row.match_id,
    listingId: row.listing_id,
    status: row.status,
    introducedAt: row.introduced_at,
  }));
  const visits: HomesOverviewVisit[] = visitRows.map((row) => ({
    id: row.id,
    matchId: row.match_id,
    status: row.status,
    slotAt: row.slot_at ?? null,
    chargesText: row.charges_text,
    version: row.version,
  }));
  const accessGrants: HomesOverviewAccessGrant[] = grantRows.map((row) => ({
    id: row.id,
    status: row.status,
    benefits: safeJsonArray(row.benefits_json),
    source: row.source,
    startsAt: row.starts_at ?? null,
    expiresAt: row.expires_at ?? null,
  }));

  return {
    participantId: participant.id,
    tenantId,
    canonicalPhone: participant.canonical_phone,
    maskedPhone: maskHomesPhone(participant.canonical_phone),
    displayName: platformUser?.name ?? null,
    participantCreatedAt: participant.created_at,
    searches,
    listings,
    matches,
    interests,
    consents,
    introductions,
    visits,
    accessGrants,
    counts: {
      searches: searches.length,
      listings: listings.length,
      matches: matches.length,
      interests: interests.length,
      introductions: introductions.length,
      visits: visits.length,
      activeAccessGrants: accessGrants.filter((grant) => grant.status === "active" && (!grant.startsAt || Date.parse(grant.startsAt) <= Date.now()) && (!grant.expiresAt || Date.parse(grant.expiresAt) > Date.now())).length,
    },
  };
}

export function maskHomesPhone(phone: string): string {
  const digits = phone.replace(/\D/g, "");
  if (digits.length <= 4) return "••••";
  return `•••• ${digits.slice(-4)}`;
}

export function hashSessionToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function hashChallengeCode(tenantId: string, challengeId: string, code: string): string {
  return createHash("sha256").update(`${tenantId}:${challengeId}:${code}`).digest("hex");
}

export function homesMobileSessionCookie(token: string, options: { secure?: boolean } = {}): string {
  const secure = options.secure ? "; Secure" : "";
  return `${HOMES_MOBILE_SESSION_COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}${secure}`;
}

export function homesMobileSessionCookieClear(): string {
  return `${HOMES_MOBILE_SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`;
}

function safeJsonArray(value: string): string[] {
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

async function loadHomesMobileSession(db: AppDatabase, input: { tenantId: string; sessionId: string; now: string }): Promise<HomesMobileSession | undefined> {
  const row = await db.queryOne<SessionRow>(
    "SELECT * FROM homes_mobile_sessions WHERE id = $1 AND tenant_id = $2",
    [input.sessionId, input.tenantId],
  );
  if (!row) return undefined;
  return await mapHomesMobileSession(db, row);
}

// Shared profile data comes only through the participant's canonical link, never by
// matching a phone. An unlinked (legacy or excluded) participant stays domain-only.
/**
 * Writes shared profile fields through the participant's current canonical link only. The
 * guard is re-read inside the write, so a session resolved before an erasure, unlink or
 * relink committed changes nothing. Returns whether the canonical user was updated.
 */
export async function updateHomesLinkedProfile(
  db: AppDatabase,
  session: Pick<HomesMobileSession, "userId" | "participantId" | "tenantId">,
  input: { name: string | null; location: string | null; now: string },
): Promise<boolean> {
  if (!session.userId) return false;
  const updated = await db.execute(
    `UPDATE users SET name = $1, default_location = $2, updated_at = $3
     WHERE id = $4 AND identity_state = 'active' AND id = (SELECT user_id FROM homes_participants WHERE id = $5 AND tenant_id = $6 AND erased_at IS NULL)`,
    [input.name, input.location, input.now, session.userId, session.participantId, session.tenantId],
  );
  return Number(updated.changes) === 1;
}

async function linkedPlatformUser(db: AppDatabase, tenantId: string, participantId: string): Promise<PlatformUserRow | undefined> {
  return await db.queryOne<PlatformUserRow>(
    `SELECT u.id, u.name, u.email, u.roles_json, u.default_location FROM homes_participants p
     JOIN users u ON u.id = p.user_id AND u.identity_state = 'active'
     WHERE p.id = $1 AND p.tenant_id = $2 AND p.erased_at IS NULL`,
    [participantId, tenantId],
  );
}

async function mapHomesMobileSession(db: AppDatabase, row: SessionRow): Promise<HomesMobileSession> {
  const platformUser = await linkedPlatformUser(db, row.tenant_id, row.participant_id);
  const photo = await db.queryOne<{ version: string }>("SELECT version FROM homes_profile_photos WHERE tenant_id=$1 AND participant_id=$2", [row.tenant_id, row.participant_id]);
  // An ordinary Homes session never carries staff authority, whatever roles the linked
  // user holds. The router adds staff scope only after verifying an explicit staff proof.
  return {
    sessionId: row.id,
    tenantId: row.tenant_id,
    routeId: row.route_id,
    participantId: row.participant_id,
    canonicalPhone: row.canonical_phone,
    conversationIdentity: `whatsapp:${row.canonical_phone}`,
    displayName: platformUser?.name ?? null,
    photoVersion: photo?.version ?? null,
    location: platformUser?.default_location ?? "",
    userId: platformUser?.id ?? null,
    staffRole: null,
    isStaff: false,
    platform: row.platform,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  };
}
