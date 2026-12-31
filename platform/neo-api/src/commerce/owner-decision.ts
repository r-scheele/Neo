import { createHash, randomUUID } from "node:crypto";

import { insertAuditLogAsync } from "../shared/audit";
import type { AppDatabase } from "../shared/db";
import type { CanonicalParticipantContext } from "../shared/identity";
import { confirmationWebHandoffStore } from "../shared/platform/web-handoff-store";
import { issueScopedWebHandoff } from "../shared/presentation/web-handoff";
import { proposedFacts, PublicationError, readSubmission } from "./owner-publication";
import { confirmPersonalItem, personalItemSubmissionDigest, readPersonalItem, reviewPersonalItem } from "./personal-items";

// The owner's confirmation of a publication or a change to it. Call every function inside the
// owner's locked transaction.

export const OWNER_ACTIONS = ["publish", "price", "pause", "resume", "withdraw", "sold"] as const;
export type OwnerAction = typeof OWNER_ACTIONS[number];
const RECEIPT_MINUTES = 10;

const REFUSALS: Record<string, ConstructorParameters<typeof PublicationError>[0]> = {
  "Staff approval required.": "approval",
  "Personal item action unavailable.": "stale",
  "Stale personal item review.": "stale",
  "Ineligible item image.": "image",
  "Private draft images cannot be published.": "image",
};
// The item service reports these as plain errors. A held lock is someone else mid-change.
async function refusing<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if ((error as { code?: string }).code === "55P03") throw new PublicationError("busy");
    const code = error instanceof Error ? REFUSALS[error.message] : undefined;
    throw code ? new PublicationError(code) : error;
  }
}

/** Puts one action up for confirmation. Nothing changes until the owner confirms it. */
export async function prepareDecision(tx: AppDatabase, context: CanonicalParticipantContext, userId: string,
  reference: string, revision: number, action: OwnerAction, allowStatus = false): Promise<void> {
  const submission = await readSubmission(tx, userId, reference);
  if (submission.revision !== revision) throw new PublicationError("stale");
  let publication: { receipt: string; facts: ReturnType<typeof proposedFacts>; allowStatus: boolean } | undefined;
  if (action === "publish" || action === "price") {
    if (action === "price" ? !submission.proposedPriceKobo : submission.state !== "draft") throw new PublicationError("stale");
    if (action === "publish" && !await tx.queryOne(
      "SELECT 1 AS live FROM personal_web_submissions WHERE id=$1 AND draft_until > clock_timestamp()", [submission.id])) {
      throw new PublicationError("unavailable");
    }
    if (!(submission.review?.current && submission.review.decision === "approved")) throw new PublicationError("approval");
    const facts = proposedFacts(submission);
    const item = await readPersonalItem(tx, context, reference);
    const issuedAt = Date.now();
    const receipt = await issueScopedWebHandoff({ store: confirmationWebHandoffStore(tx, context.tenantId), claims: {
      route: "web.personal_item", purpose: "commerce.personal_item." + action, actorId: userId, subjectId: reference,
      subjectVersion: String(item.version), goalId: personalItemSubmissionDigest(facts),
      issuedAt: new Date(issuedAt).toISOString(), expiresAt: new Date(issuedAt + RECEIPT_MINUTES * 60_000).toISOString(),
    } });
    publication = { receipt, facts, allowStatus };
  }
  await refusing(() => reviewPersonalItem(tx, context, reference, action, publication));
}

/** The action waiting for an answer, or nothing once it is answered, expired or out of date. */
export async function pendingDecision(tx: AppDatabase, context: CanonicalParticipantContext, userId: string, reference: string) {
  // Refuses someone else's item before the item service is asked about it.
  const submission = await readSubmission(tx, userId, reference);
  const item = await readPersonalItem(tx, context, reference);
  const review = item.review;
  if (!review || review.version !== item.version || item.state === "expired") return undefined;
  if ((review.action === "publish" || review.action === "price")
    && !(submission.review?.current && submission.review.decision === "approved")) return undefined;
  return { action: review.action as OwnerAction, token: review.token, facts: review.publication ?? item.facts,
    expiresAt: item.expires_at };
}

export type Decision = { action: OwnerAction; outcome: "confirmed" | "cancelled" };

/**
 * Confirms or cancels exactly one pending action. The answer is stored with the change under a
 * digest of its token, so a repeat returns the same answer and changes nothing.
 */
export async function decide(tx: AppDatabase, context: CanonicalParticipantContext, userId: string,
  reference: string, token: string, choice: "confirm" | "cancel"): Promise<Decision> {
  const digest = createHash("sha256").update(token).digest("hex");
  if (!await tx.queryOne("SELECT reference FROM neo_personal_items WHERE reference=$1 AND participant_id=$2 FOR UPDATE",
    [reference, userId])) throw new PublicationError("unavailable");
  const stored = await tx.queryOne<Decision>(
    "SELECT action, outcome FROM personal_web_decisions WHERE user_id=$1 AND reference=$2 AND digest=$3", [userId, reference, digest]);
  if (stored) return { action: stored.action, outcome: stored.outcome };

  const item = await readPersonalItem(tx, context, reference);
  if (!item.review || item.review.token !== token || item.review.version !== item.version) throw new PublicationError("stale");
  const action = item.review.action as OwnerAction;
  const outcome = choice === "confirm" ? "confirmed" : "cancelled";
  if (choice === "confirm") {
    await refusing(() => confirmPersonalItem(tx, context, reference, token));
    if (action === "price") {
      await tx.execute("UPDATE personal_web_submissions SET proposed_price_kobo=NULL WHERE reference=$1", [reference]);
    }
  } else {
    await tx.execute("UPDATE neo_personal_items SET review=NULL, review_until=NULL WHERE reference=$1", [reference]);
    await insertAuditLogAsync(tx, { actor: { actorType: "user", actorId: userId }, action: "personal_item.cancelled",
      entityType: "personal_item", entityId: reference, before: null, after: { action, version: item.version } });
  }
  await tx.execute(`INSERT INTO personal_web_decisions(id,user_id,reference,digest,action,expected_revision,outcome)
    VALUES ($1,$2,$3,$4,$5,$6,$7)`, [randomUUID(), userId, reference, digest, action, item.version, outcome]);
  return { action, outcome };
}
