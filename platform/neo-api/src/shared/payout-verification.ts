import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

import { insertAuditLogAsync, type AuditActor } from "./audit";
import { getMerchant, getUser } from "../commerce/commerce";
import { getCreatorProfile } from "../commerce/creators";
import type { AppDatabase } from "./db";
import { createSortableId, type PayoutRecipientType } from "./domain";
import type { PayoutProvider } from "./payout-provider";
import { activePayoutAccountForMerchant, decryptMerchantPayoutAccountNumber } from "./identity";
import { payoutHoldReasonForMerchant } from "./risk";

export const PAYOUT_VERIFICATION_POLICY_VERSION = "payout-verification-consent-v1";
export const DEFAULT_PAYOUT_REPLACEMENT_COOLING_MS = 72 * 60 * 60 * 1000;

export type PayoutVerificationStatus = "starting" | "awaiting_provider" | "pending_review" | "approved" | "rejected" | "provider_failed" | "expired" | "cancelled";
export type PayoutRecipientStatus = "pending_review" | "active" | "replaced" | "rejected" | "revoked";
export type PayoutEligibilityStatus = "ineligible" | "pending_review" | "cooling" | "eligible" | "rejected" | "revoked";

type AttemptRow = {
  id: string; owner_type: PayoutRecipientType; owner_id: string; consent_id: string; requested_by_user_id: string; provider: string;
  provider_reference_encrypted: string | null; provider_reference_hash: string | null; provider_reference_last4: string | null;
  hosted_url_encrypted: string | null; hosted_url_expires_at: string | null; status: PayoutVerificationStatus; failure_reason: string | null;
  provider_completed_at: string | null; created_at: string; updated_at: string;
};

type RecipientRow = {
  id: string; owner_type: PayoutRecipientType; owner_id: string; verification_attempt_id: string; provider: string;
  provider_reference_encrypted: string; provider_reference_hash: string; provider_reference_last4: string; account_name: string;
  bank_name: string; account_number_last4: string; status: PayoutRecipientStatus; cooling_until: string | null;
  activated_at: string | null; replaced_at: string | null; revoked_at: string | null; created_at: string; updated_at: string;
};

type EligibilityRow = {
  id: string; owner_type: PayoutRecipientType; owner_id: string; recipient_id: string | null; verification_attempt_id: string | null;
  status: PayoutEligibilityStatus; reason: string; cooling_until: string | null; reviewed_by_user_id: string | null;
  reviewed_at: string | null; created_at: string; updated_at: string;
};

export type PayoutVerificationAttempt = {
  id: string; ownerType: PayoutRecipientType; ownerId: string; provider: string; providerReferenceLast4?: string;
  status: PayoutVerificationStatus; failureReason?: string; hostedUrlExpiresAt?: string; providerCompletedAt?: string;
  createdAt: string; updatedAt: string;
};

export type PayoutRecipientRecord = {
  id: string; ownerType: PayoutRecipientType; ownerId: string; verificationAttemptId: string; provider: string;
  providerReferenceLast4: string; accountName: string; bankName: string; accountNumberLast4: string; status: PayoutRecipientStatus;
  coolingUntil?: string; activatedAt?: string; replacedAt?: string; revokedAt?: string; createdAt: string; updatedAt: string;
};

export type PayoutEligibilityRecord = {
  id: string; ownerType: PayoutRecipientType; ownerId: string; recipientId?: string; verificationAttemptId?: string;
  status: PayoutEligibilityStatus; reason: string; coolingUntil?: string; reviewedByUserId?: string; reviewedAt?: string;
  createdAt: string; updatedAt: string;
};

export async function startPayoutVerification(db: AppDatabase, input: {
  actor: AuditActor; callbackUrl: string; consent: boolean; encryptionSecret: string; ownerId: string; ownerType: PayoutRecipientType;
  provider: PayoutProvider; source: "web" | "whatsapp";
}): Promise<{ attempt: PayoutVerificationAttempt; hostedUrl: string }> {
  if (!input.consent) throw new Error("Consent is required before payout verification starts.");
  const ownerUserId = await payoutOwnerUserId(db, input.ownerType, input.ownerId);
  assertOwnerActor(input.actor, ownerUserId);

  return await db.withAdvisoryLock(`payout-verification:${input.ownerType}:${input.ownerId}`, async () => {
    let attempt = await openAttempt(db, input.ownerType, input.ownerId);
    if (attempt?.hosted_url_encrypted) {
      return { attempt: mapAttempt(attempt), hostedUrl: decryptSecret(attempt.hosted_url_encrypted, input.encryptionSecret) };
    }

    if (!attempt) {
      const now = new Date().toISOString();
      const consentId = createSortableId();
      const attemptId = createSortableId();
      await db.transaction(async (transaction) => {
        await transaction.execute(
          "UPDATE payout_verification_consents SET revoked_at = $1 WHERE owner_type = $2 AND owner_id = $3 AND revoked_at IS NULL",
          [now, input.ownerType, input.ownerId],
        );
        await transaction.execute(
          `INSERT INTO payout_verification_consents (id, owner_type, owner_id, user_id, policy_version, source, granted_at, revoked_at, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, $8)`,
          [consentId, input.ownerType, input.ownerId, ownerUserId, PAYOUT_VERIFICATION_POLICY_VERSION, input.source, now, now],
        );
        await transaction.execute(
          `INSERT INTO payout_verification_attempts (
             id, owner_type, owner_id, consent_id, requested_by_user_id, provider, provider_reference_encrypted,
             provider_reference_hash, provider_reference_last4, hosted_url_encrypted, hosted_url_expires_at, status,
             failure_reason, provider_completed_at, created_at, updated_at
           ) VALUES ($1, $2, $3, $4, $5, $6, NULL, NULL, NULL, NULL, NULL, 'starting', NULL, NULL, $7, $8)`,
          [attemptId, input.ownerType, input.ownerId, consentId, ownerUserId, input.provider.name, now, now],
        );
        await upsertEligibility(transaction, {
          ownerType: input.ownerType, ownerId: input.ownerId, recipientId: undefined, attemptId, status: "ineligible",
          reason: "Protected provider verification has not completed.", now,
        });
        const created = await getAttemptRow(transaction, attemptId);
        await insertAuditLogAsync(transaction, { actor: input.actor, action: "payout.verification_started", entityType: "payout_verification_attempt", entityId: attemptId, before: null, after: mapAttempt(created) });
      });
      attempt = await getAttemptRow(db, attemptId);
    } else if (attempt.provider !== input.provider.name) {
      throw new Error("The open payout verification belongs to a different provider.");
    }

    try {
      const destination = input.provider.name === "paystack" && input.ownerType === "merchant"
        ? await merchantPayoutDestination(db, input.ownerId, input.encryptionSecret)
        : undefined;
      const started = await input.provider.startHostedVerification({
        callbackUrl: required(input.callbackUrl, "Verification callback URL"), idempotencyKey: attempt.id,
        ownerId: input.ownerId, ownerType: input.ownerType, destination,
      });
      const now = new Date().toISOString();
      await db.transaction(async (transaction) => {
        await transaction.execute(
          `UPDATE payout_verification_attempts
           SET provider_reference_encrypted = $1, provider_reference_hash = $2, provider_reference_last4 = $3,
               hosted_url_encrypted = $4, hosted_url_expires_at = $5, status = 'awaiting_provider', failure_reason = NULL, updated_at = $6
           WHERE id = $7 AND status = 'starting'`,
          [encryptSecret(started.providerReference, input.encryptionSecret), referenceHash(input.provider.name, started.providerReference), last4(started.providerReference), encryptSecret(started.hostedUrl, input.encryptionSecret), started.hostedUrlExpiresAt, now, attempt!.id],
        );
        const after = await getAttemptRow(transaction, attempt!.id);
        await insertAuditLogAsync(transaction, { actor: input.actor, action: "payout.verification_hosted", entityType: "payout_verification_attempt", entityId: after.id, before: mapAttempt(attempt!), after: mapAttempt(after) });
      });
      return { attempt: mapAttempt(await getAttemptRow(db, attempt.id)), hostedUrl: started.hostedUrl };
    } catch (error) {
      const now = new Date().toISOString();
      const reason = safeReason(error);
      await db.execute("UPDATE payout_verification_attempts SET status = 'provider_failed', failure_reason = $1, updated_at = $2 WHERE id = $3 AND status = 'starting'", [reason, now, attempt.id]);
      throw error;
    }
  });
}

async function merchantPayoutDestination(db: AppDatabase, merchantId: string, encryptionSecret: string) {
  const account = await activePayoutAccountForMerchant(db, merchantId);
  if (!account) throw new Error("Confirm a resolved Nigerian bank account before starting payout verification.");
  return {
    accountName: account.resolvedAccountName,
    accountNumber: await decryptMerchantPayoutAccountNumber(db, merchantId, account.id, encryptionSecret),
    bankCode: account.bankCode,
    bankName: account.bankName,
  };
}

export async function refreshPayoutVerification(db: AppDatabase, input: {
  actor: AuditActor; attemptId: string; encryptionSecret: string; ownerId: string; ownerType: PayoutRecipientType; provider: PayoutProvider;
}): Promise<{ attempt: PayoutVerificationAttempt; recipient?: PayoutRecipientRecord; eligibility: PayoutEligibilityRecord }> {
  const ownerUserId = await payoutOwnerUserId(db, input.ownerType, input.ownerId);
  assertOwnerActor(input.actor, ownerUserId);
  return await db.withAdvisoryLock(`payout-verification:${input.ownerType}:${input.ownerId}`, async () => {
    const before = await getAttemptRow(db, input.attemptId, input.ownerType, input.ownerId);
    if (before.provider !== input.provider.name) throw new Error("Payout verification provider mismatch.");
    if (before.status === "rejected" || before.status === "approved") return verificationState(db, before);
    if (before.status !== "awaiting_provider" && before.status !== "pending_review") throw new Error("This payout verification cannot be refreshed.");
    const providerReference = decryptSecret(required(before.provider_reference_encrypted ?? undefined, "Provider reference"), input.encryptionSecret);
    const result = await input.provider.getHostedVerification({ ownerId: input.ownerId, ownerType: input.ownerType, providerReference });
    if (result.status === "pending") return verificationState(db, before);
    const now = new Date().toISOString();
    if (result.status === "rejected") {
      await db.transaction(async (transaction) => {
        await transaction.execute("UPDATE payout_verification_attempts SET status = 'rejected', failure_reason = $1, provider_completed_at = $2, updated_at = $3 WHERE id = $4", [required(result.reason, "Rejection reason"), now, now, before.id]);
        await upsertEligibility(transaction, { ownerType: input.ownerType, ownerId: input.ownerId, recipientId: undefined, attemptId: before.id, status: "rejected", reason: result.reason, now });
        await insertAuditLogAsync(transaction, { actor: { actorType: "provider", actorId: input.provider.name }, action: "payout.verification_rejected", entityType: "payout_verification_attempt", entityId: before.id, before: mapAttempt(before), after: mapAttempt(await getAttemptRow(transaction, before.id)) });
      });
      return verificationState(db, await getAttemptRow(db, before.id));
    }

    const recipientHash = referenceHash(input.provider.name, required(result.recipientReference, "Recipient reference"));
    await db.transaction(async (transaction) => {
      let recipient = await transaction.queryOne<RecipientRow>("SELECT * FROM payout_recipients WHERE provider = $1 AND provider_reference_hash = $2", [input.provider.name, recipientHash]);
      if (recipient && (recipient.owner_type !== input.ownerType || recipient.owner_id !== input.ownerId)) throw new Error("Provider recipient is already bound to another payout owner.");
      if (!recipient) {
        const recipientId = createSortableId();
        await transaction.execute(
          `INSERT INTO payout_recipients (
             id, owner_type, owner_id, verification_attempt_id, provider, provider_reference_encrypted, provider_reference_hash,
             provider_reference_last4, account_name, bank_name, account_number_last4, status, cooling_until,
             activated_at, replaced_at, revoked_at, created_at, updated_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'pending_review', NULL, NULL, NULL, NULL, $12, $13)`,
          [recipientId, input.ownerType, input.ownerId, before.id, input.provider.name, encryptSecret(result.recipientReference, input.encryptionSecret), recipientHash, last4(result.recipientReference), required(result.accountName, "Account name"), required(result.bankName, "Bank name"), maskedLast4(result.accountNumberLast4), now, now],
        );
        recipient = await getRecipientRow(transaction, recipientId);
        await insertAuditLogAsync(transaction, { actor: { actorType: "provider", actorId: input.provider.name }, action: "payout.recipient_created", entityType: "payout_recipient", entityId: recipientId, before: null, after: mapRecipient(recipient) });
      }
      await transaction.execute("UPDATE payout_verification_attempts SET status = 'pending_review', failure_reason = NULL, provider_completed_at = $1, updated_at = $2 WHERE id = $3", [now, now, before.id]);
      await upsertEligibility(transaction, { ownerType: input.ownerType, ownerId: input.ownerId, recipientId: recipient.id, attemptId: before.id, status: "pending_review", reason: "Provider verification passed; an operations review is required.", now });
      await insertAuditLogAsync(transaction, { actor: { actorType: "provider", actorId: input.provider.name }, action: "payout.verification_provider_approved", entityType: "payout_verification_attempt", entityId: before.id, before: mapAttempt(before), after: mapAttempt(await getAttemptRow(transaction, before.id)) });
    });
    return verificationState(db, await getAttemptRow(db, before.id));
  });
}

export async function reviewPayoutVerification(db: AppDatabase, input: {
  actor: AuditActor; attemptId: string; decision: "approve" | "reject" | "revoke"; notes: string;
  now?: Date; ownerId: string; ownerType: PayoutRecipientType; replacementCoolingMs?: number;
}): Promise<{ attempt: PayoutVerificationAttempt; recipient?: PayoutRecipientRecord; eligibility: PayoutEligibilityRecord }> {
  await assertAdminActor(db, input.actor);
  const notes = required(input.notes, "Review notes");
  const nowDate = input.now ?? new Date();
  const now = nowDate.toISOString();
  return await db.withAdvisoryLock(`payout-verification:${input.ownerType}:${input.ownerId}`, async () => db.transaction(async (transaction) => {
    const attempt = await getAttemptRow(transaction, input.attemptId, input.ownerType, input.ownerId);
    const recipient = await transaction.queryOne<RecipientRow>("SELECT * FROM payout_recipients WHERE verification_attempt_id = $1 AND owner_type = $2 AND owner_id = $3", [attempt.id, input.ownerType, input.ownerId]);
    if (!recipient) throw new Error("Payout recipient not found for this verification.");
    if (input.decision === "approve") {
      if (attempt.status !== "pending_review" || recipient.status !== "pending_review") throw new Error("This payout verification is no longer awaiting review.");
      await assertPayoutOwnerRiskEligible(transaction, input.ownerType, input.ownerId);
      const active = await activeRecipientRow(transaction, input.ownerType, input.ownerId);
      const replacement = Boolean(active && active.id !== recipient.id);
      const coolingUntil = replacement ? new Date(nowDate.getTime() + (input.replacementCoolingMs ?? DEFAULT_PAYOUT_REPLACEMENT_COOLING_MS)).toISOString() : undefined;
      if (active && active.id !== recipient.id) {
        await transaction.execute("UPDATE payout_recipients SET status = 'replaced', replaced_at = $1, updated_at = $2 WHERE id = $3 AND status = 'active'", [now, now, active.id]);
      }
      await transaction.execute("UPDATE payout_recipients SET status = 'active', cooling_until = $1, activated_at = $2, updated_at = $3 WHERE id = $4 AND status = 'pending_review'", [coolingUntil ?? null, now, now, recipient.id]);
      await transaction.execute("UPDATE payout_verification_attempts SET status = 'approved', updated_at = $1 WHERE id = $2 AND status = 'pending_review'", [now, attempt.id]);
      await upsertEligibility(transaction, { ownerType: input.ownerType, ownerId: input.ownerId, recipientId: recipient.id, attemptId: attempt.id, status: coolingUntil ? "cooling" : "eligible", reason: coolingUntil ? `A replacement payout account is cooling until ${coolingUntil}.` : "Provider verification and operations review are complete.", coolingUntil, reviewerUserId: input.actor.actorId, reviewedAt: now, now });
    } else {
      const nextRecipientStatus: PayoutRecipientStatus = input.decision === "revoke" ? "revoked" : "rejected";
      const nextEligibilityStatus: PayoutEligibilityStatus = input.decision === "revoke" ? "revoked" : "rejected";
      await transaction.execute("UPDATE payout_recipients SET status = $1, revoked_at = $2, updated_at = $3 WHERE id = $4 AND status IN ('pending_review', 'active')", [nextRecipientStatus, input.decision === "revoke" ? now : null, now, recipient.id]);
      await transaction.execute("UPDATE payout_verification_attempts SET status = $1, failure_reason = $2, updated_at = $3 WHERE id = $4", [input.decision === "revoke" ? "cancelled" : "rejected", notes, now, attempt.id]);
      await upsertEligibility(transaction, { ownerType: input.ownerType, ownerId: input.ownerId, recipientId: recipient.id, attemptId: attempt.id, status: nextEligibilityStatus, reason: notes, reviewerUserId: input.actor.actorId, reviewedAt: now, now });
    }
    const afterRecipient = await getRecipientRow(transaction, recipient.id);
    if (input.ownerType === "creator") {
      const creatorBefore = await getCreatorProfile(transaction, input.ownerId);
      await transaction.execute(
        "UPDATE creators SET payout_account_id = $1, payout_account_status = $2, updated_at = $3 WHERE id = $4",
        [input.decision === "approve" ? recipient.id : creatorBefore.payoutAccountId ?? null, input.decision === "approve" ? "verified" : "rejected", now, input.ownerId],
      );
      await insertAuditLogAsync(transaction, { actor: input.actor, action: "creator.payout_recipient_status_changed", entityType: "creator", entityId: input.ownerId, before: creatorBefore, after: await getCreatorProfile(transaction, input.ownerId) });
    }
    await transaction.execute(
      `INSERT INTO payout_verification_reviews (id, owner_type, owner_id, verification_attempt_id, recipient_id, reviewer_user_id, decision, notes, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [createSortableId(nowDate), input.ownerType, input.ownerId, attempt.id, recipient.id, input.actor.actorId, input.decision, notes, now],
    );
    const reviewAction = input.decision === "approve" ? "payout.verification_approved" : input.decision === "reject" ? "payout.verification_rejected" : "payout.verification_revoked";
    await insertAuditLogAsync(transaction, { actor: input.actor, action: reviewAction, entityType: "payout_verification_attempt", entityId: attempt.id, before: { attempt: mapAttempt(attempt), recipient: mapRecipient(recipient) }, after: { attempt: mapAttempt(await getAttemptRow(transaction, attempt.id)), recipient: mapRecipient(afterRecipient), eligibility: mapEligibility(await getEligibilityRow(transaction, input.ownerType, input.ownerId)) } });
    return verificationState(transaction, await getAttemptRow(transaction, attempt.id));
  }));
}

export async function releasePayoutRecipientCooling(db: AppDatabase, input: { actor: AuditActor; notes: string; now?: Date; ownerId: string; ownerType: PayoutRecipientType }): Promise<PayoutEligibilityRecord> {
  await assertAdminActor(db, input.actor);
  const now = (input.now ?? new Date()).toISOString();
  return await db.withAdvisoryLock(`payout-verification:${input.ownerType}:${input.ownerId}`, async () => db.transaction(async (transaction) => {
    const eligibility = await getEligibilityRow(transaction, input.ownerType, input.ownerId);
    if (eligibility.status !== "cooling" || !eligibility.cooling_until) throw new Error("This payout recipient is not in a cooling period.");
    if (eligibility.cooling_until > now) throw new Error(`The payout recipient is cooling until ${eligibility.cooling_until}.`);
    await assertPayoutOwnerRiskEligible(transaction, input.ownerType, input.ownerId);
    await transaction.execute("UPDATE payout_eligibilities SET status = 'eligible', reason = $1, cooling_until = NULL, reviewed_by_user_id = $2, reviewed_at = $3, updated_at = $4 WHERE id = $5 AND status = 'cooling'", [required(input.notes, "Review notes"), input.actor.actorId, now, now, eligibility.id]);
    await transaction.execute("INSERT INTO payout_verification_reviews (id, owner_type, owner_id, verification_attempt_id, recipient_id, reviewer_user_id, decision, notes, created_at) VALUES ($1, $2, $3, $4, $5, $6, 'release_cooling', $7, $8)", [createSortableId(new Date(now)), input.ownerType, input.ownerId, eligibility.verification_attempt_id, eligibility.recipient_id, input.actor.actorId, input.notes, now]);
    const after = await getEligibilityRow(transaction, input.ownerType, input.ownerId);
    await insertAuditLogAsync(transaction, { actor: input.actor, action: "payout.recipient_cooling_released", entityType: "payout_eligibility", entityId: after.id, before: mapEligibility(eligibility), after: mapEligibility(after) });
    return mapEligibility(after);
  }));
}

export async function payoutEligibilityForOwner(db: AppDatabase, ownerType: PayoutRecipientType, ownerId: string): Promise<PayoutEligibilityRecord | undefined> {
  const row = await db.queryOne<EligibilityRow>("SELECT * FROM payout_eligibilities WHERE owner_type = $1 AND owner_id = $2", [ownerType, ownerId]);
  return row ? mapEligibility(row) : undefined;
}

export async function latestPayoutVerificationAttemptForOwner(db: AppDatabase, ownerType: PayoutRecipientType, ownerId: string): Promise<PayoutVerificationAttempt | undefined> {
  const row = await db.queryOne<AttemptRow>("SELECT * FROM payout_verification_attempts WHERE owner_type = $1 AND owner_id = $2 ORDER BY created_at DESC, id DESC LIMIT 1", [ownerType, ownerId]);
  return row ? mapAttempt(row) : undefined;
}

export async function activePayoutRecipientForOwner(db: AppDatabase, ownerType: PayoutRecipientType, ownerId: string): Promise<PayoutRecipientRecord | undefined> {
  const row = await activeRecipientRow(db, ownerType, ownerId);
  return row ? mapRecipient(row) : undefined;
}

export async function payoutVerificationQueue(db: AppDatabase): Promise<Array<{ attempt: PayoutVerificationAttempt; recipient: PayoutRecipientRecord; eligibility: PayoutEligibilityRecord }>> {
  const rows = await db.query<{ attempt: AttemptRow; recipient: RecipientRow; eligibility: EligibilityRow }>(
    `SELECT row_to_json(a) AS attempt, row_to_json(r) AS recipient, row_to_json(e) AS eligibility
     FROM payout_verification_attempts a
     JOIN payout_eligibilities e ON e.owner_type = a.owner_type AND e.owner_id = a.owner_id AND e.verification_attempt_id = a.id
     JOIN payout_recipients r ON r.verification_attempt_id = a.id
     WHERE a.status IN ('pending_review', 'approved') AND e.status IN ('pending_review', 'cooling', 'eligible')
     ORDER BY a.updated_at ASC, a.id ASC`,
  );
  const result: Array<{ attempt: PayoutVerificationAttempt; recipient: PayoutRecipientRecord; eligibility: PayoutEligibilityRecord }> = [];
  for (const [index, row] of rows.entries()) {
    const { attempt, eligibility } = row;
    if (rows[index - 1]?.attempt.id === attempt.id) continue;
    // Several recipients can share an attempt. Keep the original lookup's choice in that case.
    const recipient = rows[index + 1]?.attempt.id === attempt.id
      ? await db.queryOne<RecipientRow>("SELECT * FROM payout_recipients WHERE verification_attempt_id = $1", [attempt.id])
      : row.recipient;
    if (recipient) result.push({ attempt: mapAttempt(attempt), recipient: mapRecipient(recipient), eligibility: mapEligibility(eligibility) });
  }
  return result;
}

export async function decryptPayoutRecipientReference(db: AppDatabase, input: { encryptionSecret: string; ownerId: string; ownerType: PayoutRecipientType; recipientId: string }): Promise<string> {
  const row = await db.queryOne<RecipientRow>("SELECT * FROM payout_recipients WHERE id = $1 AND owner_type = $2 AND owner_id = $3", [input.recipientId, input.ownerType, input.ownerId]);
  if (!row) throw new Error("Payout recipient not found.");
  return decryptSecret(row.provider_reference_encrypted, input.encryptionSecret);
}

async function payoutOwnerUserId(db: AppDatabase, ownerType: PayoutRecipientType, ownerId: string): Promise<string> {
  if (ownerType === "merchant") return (await getMerchant(db, ownerId)).ownerUserId;
  return (await getCreatorProfile(db, ownerId)).userId;
}

async function assertPayoutOwnerRiskEligible(db: AppDatabase, ownerType: PayoutRecipientType, ownerId: string): Promise<void> {
  if (ownerType === "merchant") {
    const hold = await payoutHoldReasonForMerchant(db, ownerId);
    if (hold) throw new Error(hold);
    return;
  }
  const creator = await getCreatorProfile(db, ownerId);
  if (creator.verificationStatus !== "verified") throw new Error(`Creator verification is ${creator.verificationStatus}.`);
}

function assertOwnerActor(actor: AuditActor, ownerUserId: string): void {
  if (actor.actorType !== "user" || actor.actorId !== ownerUserId) throw new Error("Only the payout owner can start or refresh verification.");
}

async function assertAdminActor(db: AppDatabase, actor: AuditActor): Promise<void> {
  if (actor.actorType !== "admin") throw new Error("Only an operations admin can review payout verification.");
  const user = await getUser(db, actor.actorId);
  if (!user.roles.some((role) => role === "ops_admin" || role === "super_admin")) throw new Error("Ops admin access is required.");
}

async function openAttempt(db: AppDatabase, ownerType: PayoutRecipientType, ownerId: string): Promise<AttemptRow | undefined> {
  return await db.queryOne<AttemptRow>("SELECT * FROM payout_verification_attempts WHERE owner_type = $1 AND owner_id = $2 AND status IN ('starting', 'awaiting_provider', 'pending_review') ORDER BY created_at DESC, id DESC LIMIT 1", [ownerType, ownerId]);
}

async function getAttemptRow(db: AppDatabase, id: string, ownerType?: PayoutRecipientType, ownerId?: string): Promise<AttemptRow> {
  const row = ownerType && ownerId
    ? await db.queryOne<AttemptRow>("SELECT * FROM payout_verification_attempts WHERE id = $1 AND owner_type = $2 AND owner_id = $3", [id, ownerType, ownerId])
    : await db.queryOne<AttemptRow>("SELECT * FROM payout_verification_attempts WHERE id = $1", [id]);
  if (!row) throw new Error("Payout verification attempt not found.");
  return row;
}

async function getRecipientRow(db: AppDatabase, id: string): Promise<RecipientRow> {
  const row = await db.queryOne<RecipientRow>("SELECT * FROM payout_recipients WHERE id = $1", [id]);
  if (!row) throw new Error("Payout recipient not found.");
  return row;
}

async function activeRecipientRow(db: AppDatabase, ownerType: PayoutRecipientType, ownerId: string): Promise<RecipientRow | undefined> {
  return await db.queryOne<RecipientRow>("SELECT * FROM payout_recipients WHERE owner_type = $1 AND owner_id = $2 AND status = 'active' ORDER BY activated_at DESC, id DESC LIMIT 1", [ownerType, ownerId]);
}

async function getEligibilityRow(db: AppDatabase, ownerType: PayoutRecipientType, ownerId: string): Promise<EligibilityRow> {
  const row = await db.queryOne<EligibilityRow>("SELECT * FROM payout_eligibilities WHERE owner_type = $1 AND owner_id = $2", [ownerType, ownerId]);
  if (!row) throw new Error("Payout eligibility not found.");
  return row;
}

async function verificationState(db: AppDatabase, attempt: AttemptRow): Promise<{ attempt: PayoutVerificationAttempt; recipient?: PayoutRecipientRecord; eligibility: PayoutEligibilityRecord }> {
  const recipient = await db.queryOne<RecipientRow>("SELECT * FROM payout_recipients WHERE verification_attempt_id = $1", [attempt.id]);
  return { attempt: mapAttempt(attempt), recipient: recipient ? mapRecipient(recipient) : undefined, eligibility: mapEligibility(await getEligibilityRow(db, attempt.owner_type, attempt.owner_id)) };
}

async function upsertEligibility(db: AppDatabase, input: {
  ownerType: PayoutRecipientType; ownerId: string; recipientId?: string; attemptId?: string; status: PayoutEligibilityStatus;
  reason: string; coolingUntil?: string; reviewerUserId?: string; reviewedAt?: string; now: string;
}): Promise<void> {
  const existing = await db.queryOne<EligibilityRow>("SELECT * FROM payout_eligibilities WHERE owner_type = $1 AND owner_id = $2", [input.ownerType, input.ownerId]);
  if (existing) {
    await db.execute("UPDATE payout_eligibilities SET recipient_id = $1, verification_attempt_id = $2, status = $3, reason = $4, cooling_until = $5, reviewed_by_user_id = $6, reviewed_at = $7, updated_at = $8 WHERE id = $9", [input.recipientId ?? null, input.attemptId ?? null, input.status, input.reason, input.coolingUntil ?? null, input.reviewerUserId ?? null, input.reviewedAt ?? null, input.now, existing.id]);
    return;
  }
  await db.execute(
    `INSERT INTO payout_eligibilities (id, owner_type, owner_id, recipient_id, verification_attempt_id, status, reason, cooling_until, reviewed_by_user_id, reviewed_at, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [createSortableId(new Date(input.now)), input.ownerType, input.ownerId, input.recipientId ?? null, input.attemptId ?? null, input.status, input.reason, input.coolingUntil ?? null, input.reviewerUserId ?? null, input.reviewedAt ?? null, input.now, input.now],
  );
}

function mapAttempt(row: AttemptRow): PayoutVerificationAttempt {
  return { id: row.id, ownerType: row.owner_type, ownerId: row.owner_id, provider: row.provider, providerReferenceLast4: row.provider_reference_last4 ?? undefined, status: row.status, failureReason: row.failure_reason ?? undefined, hostedUrlExpiresAt: row.hosted_url_expires_at ?? undefined, providerCompletedAt: row.provider_completed_at ?? undefined, createdAt: row.created_at, updatedAt: row.updated_at };
}

function mapRecipient(row: RecipientRow): PayoutRecipientRecord {
  return { id: row.id, ownerType: row.owner_type, ownerId: row.owner_id, verificationAttemptId: row.verification_attempt_id, provider: row.provider, providerReferenceLast4: row.provider_reference_last4, accountName: row.account_name, bankName: row.bank_name, accountNumberLast4: row.account_number_last4, status: row.status, coolingUntil: row.cooling_until ?? undefined, activatedAt: row.activated_at ?? undefined, replacedAt: row.replaced_at ?? undefined, revokedAt: row.revoked_at ?? undefined, createdAt: row.created_at, updatedAt: row.updated_at };
}

function mapEligibility(row: EligibilityRow): PayoutEligibilityRecord {
  return { id: row.id, ownerType: row.owner_type, ownerId: row.owner_id, recipientId: row.recipient_id ?? undefined, verificationAttemptId: row.verification_attempt_id ?? undefined, status: row.status, reason: row.reason, coolingUntil: row.cooling_until ?? undefined, reviewedByUserId: row.reviewed_by_user_id ?? undefined, reviewedAt: row.reviewed_at ?? undefined, createdAt: row.created_at, updatedAt: row.updated_at };
}

function referenceHash(provider: string, value: string): string { return createHash("sha256").update(`${provider}:${required(value, "Provider reference")}`).digest("hex"); }
function last4(value: string): string { const normalized = required(value, "Reference"); return normalized.slice(-4).padStart(4, "*"); }
function maskedLast4(value: string): string { const normalized = required(value, "Account ending").replace(/\D/g, ""); if (normalized.length !== 4) throw new Error("Provider must return only the last four account digits."); return normalized; }

function encryptSecret(value: string, secret: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", createHash("sha256").update(required(secret, "Encryption secret")).digest(), iv);
  const encrypted = Buffer.concat([cipher.update(required(value, "Protected value"), "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), encrypted].map((part) => part.toString("base64url")).join(".");
}

function decryptSecret(value: string, secret: string): string {
  const parts = value.split(".");
  if (parts.length !== 3) throw new Error("Protected value is malformed.");
  const [iv, tag, encrypted] = parts.map((part) => Buffer.from(part!, "base64url"));
  const decipher = createDecipheriv("aes-256-gcm", createHash("sha256").update(required(secret, "Encryption secret")).digest(), iv!);
  decipher.setAuthTag(tag!);
  return Buffer.concat([decipher.update(encrypted!), decipher.final()]).toString("utf8");
}

function required(value: string | undefined, label: string): string { const trimmed = value?.trim(); if (!trimmed) throw new Error(`${label} is required.`); return trimmed; }
function safeReason(error: unknown): string { const message = error instanceof Error ? error.message : "Provider request failed."; return message.slice(0, 500); }
