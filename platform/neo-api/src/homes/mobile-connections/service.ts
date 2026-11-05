import { createHash, randomUUID, timingSafeEqual } from "node:crypto";

import type { AppDatabase } from "../../shared/db";
import { publicHomesAreaLabel } from "../homes-listings";
import {
  createDomainConfirmation,
  findOpenDomainConfirmation,
} from "../../shared/platform/domain-confirmation";
import {
  INTEREST_CONFIRMATION,
  CONSENT_CONFIRMATION,
  type InterestPayload,
  type ConsentPayload,
  confirmHomesInterest,
  confirmHomesListerConsent,
  declineHomesIntroduction,
  withdrawHomesInterest,
} from "../homes-matching";
import {
  connectionListingSummary,
  connectionListerConsent,
  readHomesConnectionContact,
  connectionNextStep,
  connectionRequestStatus,
  isCurrentConnectionRow,
  loadConnectionMatch,
  loadConnectionRequest,
  maskedParticipantLabel,
  type HomesConnectionMatchRow,
} from "./projections";
import {
  HomesConnectionsError,
  type HomesConnectionConsentState,
  type HomesConnectionRequestStatus,
  type HomesConnectionsScope,
} from "./types";

/**
 * The mobile interest and introductions lane.
 *
 * Every action here writes the same canonical Homes records the WhatsApp
 * channel writes, so an action taken in one channel shows up in the other.
 * The mobile channel keeps its own review confirmations, so a review started
 * in the app never blocks a review started on WhatsApp, and neither channel
 * can confirm the other channel's review.
 */

/** The review window the app offers, the same length the WhatsApp card uses. */
export const HOMES_MOBILE_REVIEW_MINUTES = 15;

export type HomesMobileReviewResult = {
  interestId: string;
  matchId: string;
  status: HomesConnectionRequestStatus;
  listerConsent: HomesConnectionConsentState;
  /** The token the app sends back to confirm. Null when nothing is waiting. */
  token: string | null;
  summary: string;
  reviewExpiresAt: string | null;
  /** True when the request was already recorded, so nothing new was written. */
  idempotent: boolean;
};

export type HomesMobileConsentResult = {
  interestId: string;
  matchId: string;
  status: HomesConnectionRequestStatus;
  listerConsent: HomesConnectionConsentState;
  token: string | null;
  summary: string;
  reviewExpiresAt: string | null;
  introductionId: string | null;
  /** The contact details both sides agreed to share. Only set after an introduction. */
  sharedContact: { name: string | null; phone: string } | null;
  idempotent: boolean;
};

/** The mobile session id. Channel scoped, so one channel never cancels the other. */
function mobileSessionId(scope: HomesConnectionsScope): string {
  return `${scope.conversationIdentity}:mobile`;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function confirmationIdFromToken(token: string): string | undefined {
  const match = token.match(/^confirm:[a-z][a-z0-9-]*:[a-z][a-z0-9_]*:([0-9a-f-]{36}):([0-9a-f]{64})$/i);
  return match?.[1];
}

/**
 * Start a review of one match. The app shows what the seeker is about to
 * agree to, and the review only becomes an interest when the seeker confirms.
 */
export async function stageHomesMobileInterest(
  db: AppDatabase,
  scope: HomesConnectionsScope,
  input: { matchId: string; now?: string },
): Promise<HomesMobileReviewResult> {
  return await db.withAdvisoryLock(`homes-mobile-review:${scope.tenantId}:${scope.participantId}:interest`, async () => {
    const now = input.now ?? new Date().toISOString();
    const match = await loadConnectionMatch(db, scope.tenantId, input.matchId);
    if (!match) throw new HomesConnectionsError("not_found", "That apartment is not available.");
    if (match.seeker_participant_id !== scope.participantId) throw new HomesConnectionsError("forbidden", "That apartment belongs to another search.");
    const existing = await loadInterestForMatch(db, scope.tenantId, match.match_id, scope.participantId);
    if (existing && existing.status !== "review") {
      return await currentReviewResult(db, scope, existing.interest_id, true, now);
    }
    if (match.match_status !== "eligible") {
      throw new HomesConnectionsError("conflict", "This match is no longer open for interest.");
    }
    if (!isCurrentConnectionRow(match, now)) {
      throw new HomesConnectionsError("conflict", "This apartment or search changed. Review your current matches.");
    }
    const interestId = await ensureInterestRow(db, scope, match, now);
    const payload: InterestPayload = {
      matchId: match.match_id,
      listingId: match.listing_id,
      listingVersion: match.match_listing_version,
      subscriptionId: match.subscription_id,
      subscriptionVersion: match.match_subscription_version,
      seekerParticipantId: scope.participantId,
      eligibilityDigest: match.eligibility_digest,
    };
    const costs = await connectionListingSummary(db, scope, match);
    const summary = costs.upfront.lines.join("\n") + "\n\n" + `Send your interest in this ${match.apartment_type ?? "apartment"} in ${publicHomesAreaLabel(match.area_label) ?? "a shared area"}. The person who listed this apartment has to agree before contact details are shared.`;
    const expiresAt = new Date(Date.parse(now) + HOMES_MOBILE_REVIEW_MINUTES * 60_000).toISOString();
    const open = await findOpenDomainConfirmation(db, INTEREST_CONFIRMATION, {
      tenantId: scope.tenantId,
      actorId: scope.participantId,
      subjectId: interestId,
      sessionId: mobileSessionId(scope),
      actionType: "express_interest",
    });
    if (open && open.confirmation.expiresAt > now && open.confirmation.payload.eligibilityDigest === match.eligibility_digest) {
      return {
        interestId,
        matchId: match.match_id,
        status: "awaiting_confirmation",
        listerConsent: "pending",
        token: open.token,
        summary,
        reviewExpiresAt: open.confirmation.expiresAt,
        idempotent: true,
      };
    }
    const confirmation = await createDomainConfirmation(db, INTEREST_CONFIRMATION, {
      tenantId: scope.tenantId,
      actionType: "express_interest",
      actorId: scope.participantId,
      subjectType: "homes_interest",
      subjectId: interestId,
      sessionId: mobileSessionId(scope),
      payload,
      displayedSummary: summary,
      expiresAt,
      idempotencyKey: `homes-mobile-interest:${interestId}:${payload.eligibilityDigest}:${randomUUID()}`,
      now,
    });
    return {
      interestId,
      matchId: match.match_id,
      status: "awaiting_confirmation",
      listerConsent: "pending",
      token: confirmation.token,
      summary,
      reviewExpiresAt: expiresAt,
      idempotent: false,
    };
  });
}

/**
 * Confirm a staged review. Ownership, the review window and the current match
 * are all checked again here, and a repeated confirmation returns the same
 * record instead of writing a second one.
 */
export async function confirmHomesMobileInterest(
  db: AppDatabase,
  scope: HomesConnectionsScope,
  input: { token: string; requestId: string; now?: string },
): Promise<HomesMobileReviewResult> {
  const now = input.now ?? new Date().toISOString();
  const confirmation = await loadConfirmation(db, scope, input.token, "express_interest");
  const interestId = confirmation.subject_id;
  const interest = await loadConnectionRequest(db, scope.tenantId, interestId);
  if (!interest) throw new HomesConnectionsError("not_found", "That request is no longer available.");
  if (confirmation.status === "completed") {
    return await currentReviewResult(db, scope, interestId, true, now);
  }
  if (confirmation.status === "expired") throw new HomesConnectionsError("expired", "That review expired. Start it again.");
  if (confirmation.expires_at <= now) {
    await db.execute("UPDATE platform_pending_confirmations SET status = 'expired', updated_at = $1 WHERE id = $2 AND status = 'awaiting_confirmation'", [now, confirmation.id]);
    throw new HomesConnectionsError("expired", "That review expired. Start it again.");
  }
  if (interest.interest_status === "expressed") {
    return await currentReviewResult(db, scope, interestId, true, now);
  }
  if (interest.interest_status !== "review") {
    throw new HomesConnectionsError("conflict", "That request is closed.");
  }
  try {
    await confirmHomesInterest(db, {
      tenantId: scope.tenantId,
      interestId,
      seekerParticipantId: scope.participantId,
      actorId: scope.participantId,
      conversationIdentity: mobileSessionId(scope),
      token: input.token,
      confirmationEventId: input.requestId,
      traceId: `mobile:${scope.participantId}:${input.requestId}`,
      now,
    });
  } catch (error) {
    const after = await loadConnectionRequest(db, scope.tenantId, interestId);
    if (after?.interest_status === "expressed") return await currentReviewResult(db, scope, interestId, true, now);
    throw mapDomainFailure(error);
  }
  return await currentReviewResult(db, scope, interestId, false, now);
}

/**
 * Withdraw an interest. It only works before an introduction happened, so a
 * request that already shared contact details cannot be pulled back quietly.
 */
export async function withdrawHomesMobileInterest(
  db: AppDatabase,
  scope: HomesConnectionsScope,
  input: { interestId: string; requestId: string; now?: string },
): Promise<HomesMobileReviewResult> {
  const now = input.now ?? new Date().toISOString();
  return await db.transaction(async (transaction) => {
    const interest = await transaction.queryOne<{ id: string; status: string; seeker_participant_id: string; match_id: string }>(
      "SELECT id, status, seeker_participant_id, match_id FROM homes_interests WHERE id = $1 AND tenant_id = $2 FOR UPDATE",
      [input.interestId, scope.tenantId],
    );
    if (!interest) throw new HomesConnectionsError("not_found", "That request is no longer available.");
    if (interest.seeker_participant_id !== scope.participantId) throw new HomesConnectionsError("forbidden", "That request belongs to another search.");
    const introduction = await transaction.queryOne<{ id: string }>("SELECT id FROM homes_introductions WHERE tenant_id = $1 AND match_id = $2", [scope.tenantId, interest.match_id]);
    if (introduction) {
      throw new HomesConnectionsError("already_introduced", "This introduction already happened and contact details were shared.");
    }
    if (interest.status === "withdrawn") return await currentReviewResult(transaction, scope, interest.id, true, now);
    if (!["review", "expressed"].includes(interest.status)) {
      throw new HomesConnectionsError("conflict", "That request is closed.");
    }
    try {
      await withdrawHomesInterest(transaction, {
        tenantId: scope.tenantId,
        interestId: interest.id,
        seekerParticipantId: scope.participantId,
        sourceEventId: input.requestId,
        traceId: `mobile:${scope.participantId}:${input.requestId}`,
        now,
      });
    } catch (error) {
      const after = await transaction.queryOne<{ status: string }>("SELECT status FROM homes_interests WHERE id = $1", [interest.id]);
      if (after?.status === "withdrawn") return await currentReviewResult(transaction, scope, interest.id, true, now);
      throw mapDomainFailure(error);
    }
    return await currentReviewResult(transaction, scope, interest.id, false, now);
  });
}

/**
 * Start a lister review of a request. The lister sees what sharing means
 * before anything is shared.
 */
export async function stageHomesMobileListerConsent(
  db: AppDatabase,
  scope: HomesConnectionsScope,
  input: { interestId: string; now?: string },
): Promise<HomesMobileConsentResult> {
  return await db.withAdvisoryLock(`homes-mobile-review:${scope.tenantId}:${scope.participantId}:consent`, async () => {
    const now = input.now ?? new Date().toISOString();
    const request = await loadConnectionRequest(db, scope.tenantId, input.interestId);
    if (!request) throw new HomesConnectionsError("not_found", "That request is no longer available.");
    if (request.lister_participant_id !== scope.participantId) throw new HomesConnectionsError("forbidden", "That request is for another listing.");
    if (request.introduction_id || ["declined", "withdrawn", "expired"].includes(request.interest_status ?? "")) return await currentConsentResult(db, scope, input.interestId, true, now);
    if (request.interest_status !== "expressed") throw new HomesConnectionsError("conflict", "That request is no longer waiting for you.");
    if (request.match_status !== "interested") throw new HomesConnectionsError("conflict", "That request is no longer waiting for you.");
    if (!isCurrentConnectionRow(request, now)) throw new HomesConnectionsError("conflict", "That listing or search changed, so the request is closed.");
    const payload: ConsentPayload = {
      matchId: request.match_id,
      interestId: request.interest_id!,
      listingId: request.listing_id,
      listingVersion: request.match_listing_version,
      listerParticipantId: scope.participantId,
      eligibilityDigest: request.eligibility_digest,
    };
    const summary = `Share both WhatsApp numbers with each other? The other person already agreed to be connected about this listing.`;
    const expiresAt = new Date(Date.parse(now) + HOMES_MOBILE_REVIEW_MINUTES * 60_000).toISOString();
    const open = await findOpenDomainConfirmation(db, CONSENT_CONFIRMATION, {
      tenantId: scope.tenantId,
      actorId: scope.participantId,
      subjectId: request.interest_id!,
      sessionId: mobileSessionId(scope),
      actionType: "consent_introduction",
    });
    if (open && open.confirmation.expiresAt > now && open.confirmation.payload.eligibilityDigest === request.eligibility_digest) {
      return {
        interestId: request.interest_id!,
        matchId: request.match_id,
        status: "awaiting_approval",
        listerConsent: "pending",
        token: open.token,
        summary: open.confirmation.displayedSummary,
        reviewExpiresAt: open.confirmation.expiresAt,
        introductionId: null,
        sharedContact: null,
        idempotent: true,
      };
    }
    const confirmation = await createDomainConfirmation(db, CONSENT_CONFIRMATION, {
      tenantId: scope.tenantId,
      actionType: "consent_introduction",
      actorId: scope.participantId,
      subjectType: "homes_interest",
      subjectId: request.interest_id!,
      sessionId: mobileSessionId(scope),
      payload,
      displayedSummary: summary,
      expiresAt,
      idempotencyKey: `homes-mobile-lister-consent:${request.interest_id}:${request.eligibility_digest}:${randomUUID()}`,
      now,
    });
    return {
      interestId: request.interest_id!,
      matchId: request.match_id,
      status: "awaiting_approval",
      listerConsent: "pending",
      token: confirmation.token,
      summary,
      reviewExpiresAt: expiresAt,
      introductionId: null,
      sharedContact: null,
      idempotent: false,
    };
  });
}

/**
 * Approve sharing contact details. Both people have to agree, and the lister
 * agreeing here completes the introduction.
 */
export async function confirmHomesMobileListerConsent(
  db: AppDatabase,
  scope: HomesConnectionsScope,
  input: { token: string; requestId: string; now?: string },
): Promise<HomesMobileConsentResult> {
  const now = input.now ?? new Date().toISOString();
  const confirmation = await loadConfirmation(db, scope, input.token, "consent_introduction");
  const interestId = confirmation.subject_id;
  return await db.transaction(async (transaction) => {
    const request = await transaction.queryOne<{ id: string; status: string; seeker_participant_id: string; match_id: string }>(
      "SELECT id, status, seeker_participant_id, match_id FROM homes_interests WHERE id = $1 AND tenant_id = $2 FOR UPDATE",
      [interestId, scope.tenantId],
    );
    if (!request) throw new HomesConnectionsError("not_found", "That request is no longer available.");
    if (request.seeker_participant_id === scope.participantId) throw new HomesConnectionsError("forbidden", "Only the person who listed this apartment can approve this.");
    const introduction = await transaction.queryOne<{ id: string }>("SELECT id FROM homes_introductions WHERE tenant_id = $1 AND match_id = $2", [scope.tenantId, request.match_id]);
    if (confirmation.status === "completed" || introduction) {
      return await currentConsentResult(transaction, scope, interestId, true, now);
    }
    if (confirmation.status === "expired") throw new HomesConnectionsError("expired", "That review expired. Start it again.");
    if (confirmation.expires_at <= now) {
      await transaction.execute("UPDATE platform_pending_confirmations SET status = 'expired', updated_at = $1 WHERE id = $2 AND status = 'awaiting_confirmation'", [now, confirmation.id]);
      throw new HomesConnectionsError("expired", "That review expired. Start it again.");
    }
    if (request.status !== "expressed") throw new HomesConnectionsError("conflict", "That request is closed.");
    try {
      await confirmHomesListerConsent(transaction, {
        tenantId: scope.tenantId,
        matchId: request.match_id,
        interestId,
        listerParticipantId: scope.participantId,
        actorId: scope.participantId,
        conversationIdentity: mobileSessionId(scope),
        token: input.token,
        confirmationEventId: input.requestId,
        traceId: `mobile:${scope.participantId}:${input.requestId}`,
        now,
      });
    } catch (error) {
      const after = await transaction.queryOne<{ id: string }>("SELECT id FROM homes_introductions WHERE tenant_id = $1 AND match_id = $2", [scope.tenantId, request.match_id]);
      if (after) return await currentConsentResult(transaction, scope, interestId, true, now);
      throw mapDomainFailure(error);
    }
    return await currentConsentResult(transaction, scope, interestId, false, now);
  });
}

/**
 * Decline a request. Nothing is shared, and the request stays declined.
 */
export async function declineHomesMobileIntroduction(
  db: AppDatabase,
  scope: HomesConnectionsScope,
  input: { interestId: string; requestId: string; now?: string },
): Promise<HomesMobileConsentResult> {
  const now = input.now ?? new Date().toISOString();
  return await db.transaction(async (transaction) => {
    const request = await transaction.queryOne<{ id: string; status: string; lister_participant_id: string; match_id: string }>(
      `SELECT i.id AS id, i.status AS status, m.lister_participant_id AS lister_participant_id, i.match_id AS match_id
       FROM homes_interests i JOIN homes_matches m ON m.id = i.match_id AND m.tenant_id = i.tenant_id
       WHERE i.id = $1 AND i.tenant_id = $2 FOR UPDATE OF i`,
      [input.interestId, scope.tenantId],
    );
    if (!request) throw new HomesConnectionsError("not_found", "That request is no longer available.");
    if (request.lister_participant_id !== scope.participantId) throw new HomesConnectionsError("forbidden", "That request is for another listing.");
    const introduction = await transaction.queryOne<{ id: string }>("SELECT id FROM homes_introductions WHERE tenant_id = $1 AND match_id = $2", [scope.tenantId, request.match_id]);
    if (introduction) throw new HomesConnectionsError("already_introduced", "This introduction already happened and contact details were shared.");
    if (request.status === "declined") return await currentConsentResult(transaction, scope, request.id, true, now);
    if (request.status !== "expressed") throw new HomesConnectionsError("conflict", "That request is closed.");
    try {
      await declineHomesIntroduction(transaction, {
        tenantId: scope.tenantId,
        matchId: request.match_id,
        listerParticipantId: scope.participantId,
        sourceEventId: input.requestId,
        traceId: `mobile:${scope.participantId}:${input.requestId}`,
        now,
      });
    } catch (error) {
      const after = await transaction.queryOne<{ status: string }>("SELECT status FROM homes_interests WHERE id = $1", [request.id]);
      if (after?.status === "declined") return await currentConsentResult(transaction, scope, request.id, true, now);
      throw mapDomainFailure(error);
    }
    return await currentConsentResult(transaction, scope, request.id, false, now);
  });
}

/** The state of one request after an action, read back from the canonical records. */
async function currentReviewResult(
  db: AppDatabase,
  scope: HomesConnectionsScope,
  interestId: string,
  idempotent: boolean,
  now: string,
): Promise<HomesMobileReviewResult> {
  const request = await loadConnectionRequest(db, scope.tenantId, interestId);
  if (!request) throw new HomesConnectionsError("not_found", "That request is no longer available.");
  const status = connectionRequestStatus(request, now);
  return {
    interestId,
    matchId: request.match_id,
    status,
    listerConsent: connectionListerConsent(request),
    token: null,
    summary: connectionNextStep(request, status),
    reviewExpiresAt: null,
    idempotent,
  };
}

/** The state of one request after a lister action. */
async function currentConsentResult(
  db: AppDatabase,
  scope: HomesConnectionsScope,
  interestId: string,
  idempotent: boolean,
  now: string,
): Promise<HomesMobileConsentResult> {
  const request = await loadConnectionRequest(db, scope.tenantId, interestId);
  if (!request) throw new HomesConnectionsError("not_found", "That request is no longer available.");
  const status = connectionRequestStatus(request, now);
  const introductionId = request.introduction_id ?? null;
  let sharedContact: { name: string | null; phone: string } | null = null;
  if (introductionId) {
    const otherPartyId = request.seeker_participant_id === scope.participantId ? request.lister_participant_id : request.seeker_participant_id;
    const contact = await readHomesConnectionContact(db, scope, otherPartyId);
    if (contact.canonicalPhone) sharedContact = { name: null, phone: contact.canonicalPhone };
  }
  return {
    interestId,
    matchId: request.match_id,
    status,
    listerConsent: connectionListerConsent(request),
    token: null,
    summary: connectionNextStep(request, status),
    reviewExpiresAt: null,
    introductionId,
    sharedContact,
    idempotent,
  };
}

async function loadInterestForMatch(
  db: AppDatabase,
  tenantId: string,
  matchId: string,
  seekerParticipantId: string,
): Promise<{ interest_id: string; status: string } | undefined> {
  return await db.queryOne<{ interest_id: string; status: string }>(
    "SELECT id AS interest_id, status FROM homes_interests WHERE tenant_id = $1 AND match_id = $2 AND seeker_participant_id = $3",
    [tenantId, matchId, seekerParticipantId],
  );
}

/**
 * The interest row behind a review. It is written once per match and seeker,
 * so a repeated request never creates a second one.
 */
async function ensureInterestRow(db: AppDatabase, scope: HomesConnectionsScope, match: HomesConnectionMatchRow, now: string): Promise<string> {
  const existing = await loadInterestForMatch(db, scope.tenantId, match.match_id, scope.participantId);
  if (existing) return existing.interest_id;
  const reviewDigest = sha256(
    [match.match_id, match.listing_id, match.match_listing_version, match.subscription_id, match.match_subscription_version, match.eligibility_digest, scope.participantId].join(":"),
  );
  const id = randomUUID();
  await db.execute(
    `INSERT INTO homes_interests (id, tenant_id, match_id, listing_id, listing_version, subscription_id, subscription_version, seeker_participant_id, status, review_digest, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'review', $9, $10, $11)
     ON CONFLICT (tenant_id, match_id, seeker_participant_id) DO NOTHING`,
    [id, scope.tenantId, match.match_id, match.listing_id, match.match_listing_version, match.subscription_id, match.match_subscription_version, scope.participantId, reviewDigest, now, now],
  );
  const stored = await loadInterestForMatch(db, scope.tenantId, match.match_id, scope.participantId);
  if (!stored) throw new HomesConnectionsError("conflict", "That request could not be prepared.");
  return stored.interest_id;
}

type ConfirmationRow = {
  id: string;
  status: string;
  actor_id: string;
  session_id: string;
  subject_id: string;
  expires_at: string;
  payload_digest: string;
};

/** Reads the review a token points at and checks it belongs to this session. */
async function loadConfirmation(db: AppDatabase, scope: HomesConnectionsScope, token: string, actionType: string): Promise<ConfirmationRow> {
  const id = confirmationIdFromToken(token);
  if (!id) throw new HomesConnectionsError("invalid_request", "That review token is not valid.");
  const row = await db.queryOne<ConfirmationRow>(
    "SELECT id, status, actor_id, session_id, subject_id, expires_at, payload_digest FROM platform_pending_confirmations WHERE id = $1 AND tenant_id = $2 AND domain = 'homes' AND action_type = $3",
    [id, scope.tenantId, actionType],
  );
  if (!row) throw new HomesConnectionsError("not_found", "That review is no longer available.");
  const expectedToken = `confirm:homes:${actionType}:${row.id}:${row.payload_digest}`;
  if (token.length !== expectedToken.length || !timingSafeEqual(Buffer.from(token), Buffer.from(expectedToken))) {
    throw new HomesConnectionsError("forbidden", "That review token is not valid.");
  }
  if (row.actor_id !== scope.participantId || row.session_id !== mobileSessionId(scope)) {
    throw new HomesConnectionsError("forbidden", "That review belongs to another session.");
  }
  return row;
}

/** Turns a domain failure into a typed error the app can act on. */
function mapDomainFailure(error: unknown): HomesConnectionsError {
  const message = error instanceof Error ? error.message : String(error);
  const code = (error as { code?: string } | undefined)?.code;
  if (code === "expired") return new HomesConnectionsError("expired", message);
  if (code === "binding_mismatch" || code === "invalid_token") return new HomesConnectionsError("forbidden", message);
  if (code === "not_open" || code === "duplicate") return new HomesConnectionsError("conflict", message);
  if (/expired/i.test(message)) return new HomesConnectionsError("expired", message);
  if (/no longer/i.test(message) || /not available/i.test(message) || /changed/i.test(message)) return new HomesConnectionsError("conflict", message);
  return new HomesConnectionsError("not_allowed", message);
}

/** The lister a seeker should ask for consent, when the match still stands. */
export async function listerForMatch(db: AppDatabase, tenantId: string, matchId: string): Promise<string | undefined> {
  const row = await db.queryOne<{ lister_participant_id: string }>("SELECT lister_participant_id FROM homes_matches WHERE id = $1 AND tenant_id = $2", [matchId, tenantId]);
  return row?.lister_participant_id;
}
