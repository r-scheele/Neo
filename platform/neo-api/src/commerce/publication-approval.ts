import { createHash } from "node:crypto";

import type { AppDatabase } from "../shared/db";

// Staff approval of personal item publications. This module imports nothing from the item
// service, so both it and the web publisher depend on the same check without a cycle.

export const PUBLICATION_POLICY = "personal-items-v1";

export function publicationDigest(facts: object) {
  return createHash("sha256").update(JSON.stringify(facts, Object.keys(facts).sort())).digest("hex");
}

type Facts = { imageIds?: string[] };
type Review = { id: string; media_ids: string[]; digest: string; facts: Facts | null };

const reviews = `FROM personal_web_reviews r JOIN personal_web_submissions s ON s.id = r.submission_id
  JOIN neo_personal_items i ON i.reference = s.reference AND i.participant_id = s.user_id`;
// Only an approval of the submission's current revision, under the current policy, counts.
const current = `r.decision = 'approved' AND r.revision = s.revision AND r.policy_version = '${PUBLICATION_POLICY}'
  AND r.approved_until > clock_timestamp()`;

// The approved photos must be exactly the published ones, each still a ready processed copy.
async function sameMedia(tx: AppDatabase, review: Review, facts: Facts) {
  const ids = facts.imageIds ?? [];
  if (JSON.stringify(ids) !== JSON.stringify(review.media_ids)) return false;
  if (!ids.length) return true;
  const rows = await tx.query(`SELECT m.id FROM personal_web_media m JOIN personal_web_reviews r ON r.submission_id = m.submission_id
    WHERE r.id = $1 AND m.status = 'ready' AND m.derivative_upload_id = ANY($2::text[]) FOR SHARE OF m NOWAIT`, [review.id, ids]);
  return rows.length === ids.length;
}

/**
 * The newest review request, only if it approves exactly these facts. An older approval never
 * stands in for a newer one that is pending, rejected, expired or withdrawn. Contention (55P03)
 * propagates for retry.
 */
export async function findApproval(tx: AppDatabase, reference: string, facts: Facts): Promise<string | undefined> {
  const newest = await tx.queryOne<{ id: string }>(`SELECT r.id ${reviews} WHERE s.reference = $1
    ORDER BY r.requested_at DESC, r.id DESC LIMIT 1`, [reference]);
  const review = newest && await tx.queryOne<Review>(`SELECT r.id, r.media_ids, r.digest ${reviews}
    WHERE r.id = $1 AND r.digest = $2 AND ${current} FOR SHARE OF r NOWAIT`, [newest.id, publicationDigest(facts)]);
  return review && await sameMedia(tx, review, facts) ? review.id : undefined;
}

/** Ties the approval to the version being published, inside the publishing transaction. */
export async function bindApproval(tx: AppDatabase, reference: string, facts: Facts, version: number): Promise<boolean> {
  const id = await findApproval(tx, reference, facts);
  if (!id) return false;
  await tx.execute("UPDATE personal_web_reviews SET publication_version = $2 WHERE id = $1", [id, version]);
  return true;
}

/**
 * False on a missing, stale, expired or withdrawn approval, including a withdrawal of any later
 * review. A later request still waiting does not hide what is already published. Call inside the
 * transaction that acts on the answer, after the item locks. It takes no owner lock and opens no
 * transaction.
 */
export async function isApprovedPublication(tx: AppDatabase, reference: string, version: number): Promise<boolean> {
  const review = await tx.queryOne<Review>(`SELECT r.id, r.media_ids, r.digest, i.web_facts AS facts ${reviews}
    WHERE s.reference = $1 AND ${current} AND r.publication_version = $2 AND i.version = $2
    AND NOT EXISTS (SELECT 1 FROM personal_web_reviews later WHERE later.submission_id = r.submission_id
      AND later.decision = 'revoked' AND later.requested_at > r.requested_at) FOR SHARE OF r NOWAIT`, [reference, version]);
  return Boolean(review?.facts) && publicationDigest(review!.facts!) === review!.digest && sameMedia(tx, review!, review!.facts!);
}
