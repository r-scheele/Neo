import { randomBytes, randomUUID } from "node:crypto";
import { confirmationWebHandoffStore } from "../shared/platform/web-handoff-store";
import { planScopedWebHandoffSubmit } from "../shared/presentation/web-handoff";
import { enqueueMatch } from "../neo-core/item-match-jobs";
import { insertAuditLogAsync } from "../shared/audit";
import type { AppDatabase } from "../shared/db";
import { resolveCanonicalParticipant, type CanonicalParticipantContext } from "../shared/identity";
import { bindApproval, findApproval, isApprovedPublication, publicationDigest } from "./publication-approval";

export type PersonalItemFacts = {
  name: string;
  condition: "new" | "used" | "refurbished";
  area: string;
  priceKobo: number;
  quantity: number;
  acceptsOffers: boolean;
  fulfilment: "pickup" | "delivery" | "either";
  durationDays: number;
  faults: string[];
  storageGB?: number;
  batteryHealthPercent?: number;
  model?: string;
  variant?: string;
  size?: string;
  description?: string;
  imageIds?: string[];
};
type Draft = Partial<PersonalItemFacts>;
export type PublicPersonalItem = Omit<PersonalItemFacts, "description" | "imageIds" | "durationDays"> & {
  reference: string; version: number; expiresAt: string; mediaReferences: string[];
};
type Action = "publish" | "pause" | "resume" | "withdraw" | "sold" | "price";
type Review = { version: number; token: string; action: Action; publication?: PersonalItemFacts; allowStatus?: boolean };
type Item = {
  reference: string; version: number; facts: Draft; review: Review | null;
  state: "draft" | "published" | "paused" | "withdrawn" | "sold" | "expired";
  expires_at: Date | null;
};

const required = ["name", "condition", "area", "priceKobo", "quantity", "acceptsOffers", "fulfilment", "durationDays", "faults"] as const;
const missing = (facts: Draft) => required.filter(key => facts[key] === undefined);
const positive = (n: number) => Number.isSafeInteger(n) && n > 0;

// Only short product labels and coarse areas can leave the private draft.
function label(value: string) {
  return typeof value === "string" && /^[\p{L}][\p{L}0-9 '-]{0,79}$/u.test(value)
    && value.replace(/\D/g, "").length < 7 && !/\b(street|st|road|rd|avenue|ave|close|lane|flat|house|plot|block|building|apartment|drive|call|phone number|whatsapp|email|telegram|contact|https?|www)\b/i.test(value);
}

export function validatePersonalItemFacts(f: Draft) {
  const allowed = [...required, "model", "size", "variant", "storageGB", "batteryHealthPercent", "description", "imageIds"];
  if (Object.keys(f).some(key => !allowed.includes(key))
    || (f.name !== undefined && !label(f.name))
    || (f.area !== undefined && (!label(f.area) || /\d/.test(f.area)))
    || (f.model !== undefined && !label(f.model))
    || (f.size !== undefined && (typeof f.size !== "string" || !/^(?:[0-9]{1,3}(?:[.][05])?|[a-z]{1,5}|(?:UK|US|EU) [0-9]{1,3})$/i.test(f.size)))
    || (f.variant !== undefined && !label(f.variant))
    || (f.condition !== undefined && !["new", "used", "refurbished"].includes(f.condition))
    || (f.fulfilment !== undefined && !["pickup", "delivery", "either"].includes(f.fulfilment))
    || (f.acceptsOffers !== undefined && typeof f.acceptsOffers !== "boolean")
    || (f.priceKobo !== undefined && !positive(f.priceKobo))
    || (f.quantity !== undefined && !positive(f.quantity))
    || (f.durationDays !== undefined && (!positive(f.durationDays) || f.durationDays > 365))
    || (f.storageGB !== undefined && (!positive(f.storageGB) || f.storageGB > 65536))
    || (f.batteryHealthPercent !== undefined && (!Number.isInteger(f.batteryHealthPercent) || f.batteryHealthPercent < 0 || f.batteryHealthPercent > 100))
    || (f.description !== undefined && (typeof f.description !== "string" || f.description.length > 2000))
    || (f.faults !== undefined && (!Array.isArray(f.faults) || f.faults.length > 20 || !f.faults.every(label)))
    || (f.imageIds !== undefined && (!Array.isArray(f.imageIds) || f.imageIds.length > 10 || !f.imageIds.every(id => typeof id === "string"))))
    throw new Error("Invalid or private personal item details.");
}

async function imagesEligible(db: AppDatabase, user: string, ids: string[] = []) {
  if (!ids.length) return true;
  const images = await db.query(`SELECT id FROM private_uploads WHERE owner_user_id = $1 AND id = ANY($2::text[])
    AND purpose = 'seller_product_image' AND order_id IS NULL AND content_type IN ('image/jpeg','image/png','image/webp') FOR SHARE NOWAIT`, [user, ids]);
  return images.length === ids.length;
}

/** An active account with no erasure under way. Staff reviewers are held to the same rule. */
export const eligibleOwner = `u.identity_state='active'
  AND NOT EXISTS (SELECT 1 FROM neo_task_erased_participants e WHERE e.participant_id=u.id)
  AND NOT EXISTS (SELECT 1 FROM privacy_requests p WHERE p.user_id=u.id AND p.request_type='deletion'
    AND p.status IN ('pending','in_review','fulfilment_blocked'))`;

async function owner(db: AppDatabase, context: CanonicalParticipantContext) {
  const actor = await resolveCanonicalParticipant(db, context);
  if (!actor || !await db.queryOne(`SELECT 1 FROM users u WHERE u.id=$1 AND ${eligibleOwner}`, [actor.userId])) throw new Error("Verified participant required.");
  return actor.userId;
}

const currentState = `CASE WHEN state IN ('published','paused') AND expires_at <= clock_timestamp() THEN 'expired' ELSE state END`;
async function owned(db: AppDatabase, participant: string, reference: string) {
  const item = await db.queryOne<Item>(`SELECT reference, version, COALESCE(web_facts, facts) AS facts, expires_at, ` + currentState + ` AS state,
    CASE WHEN review_until > clock_timestamp() THEN review END AS review FROM neo_personal_items
    WHERE reference = $1 AND participant_id = $2 FOR UPDATE`, [reference, participant]);
  if (!item) throw new Error("Personal item unavailable.");
  return item;
}

async function record(db: AppDatabase, user: string, item: Item, action: string) {
  await insertAuditLogAsync(db, { actor: { actorType: "user", actorId: user }, action: "personal_item." + action,
    entityType: "personal_item", entityId: item.reference, before: null, after: { version: item.version, state: item.state } });
  return { ...item, missing: missing(item.facts) };
}

export function savePersonalItemDraft(db: AppDatabase, context: CanonicalParticipantContext, patch: Draft,
  previous?: { reference: string; version: number }, origin: "chat" | "web" = "chat") {
  return db.transaction(async tx => {
    const user = await owner(tx, context);
    const current = previous && await owned(tx, user, previous.reference);
    if (current && (current.state !== "draft" || current.version !== previous?.version)) throw new Error("Stale draft.");
    // A draft stays with the channel that made it.
    if (current && Boolean(await tx.queryOne("SELECT 1 AS web FROM personal_web_submissions WHERE reference=$1", [current.reference]))
      !== (origin === "web")) throw new Error("Stale draft.");
    const facts = { ...current?.facts, ...patch };
    validatePersonalItemFacts(facts);
    if (!await imagesEligible(tx, user, facts.imageIds)) throw new Error("Ineligible item image.");
    const reference = current?.reference ?? randomUUID();
    if (current) {
      await tx.execute(`UPDATE neo_personal_items SET facts=$2, version=version+1, review=NULL, review_until=NULL
        WHERE reference=$1`, [reference, JSON.stringify(facts)]);
    } else await tx.execute("INSERT INTO neo_personal_items(reference,participant_id,facts) VALUES ($1,$2,$3)", [reference, user, JSON.stringify(facts)]);
    // Any saved web edit is a new revision: staff approval of an earlier one never returns, even if the edit is undone.
    if (current && origin === "web") {
      await tx.execute("UPDATE personal_web_submissions SET revision=revision+1 WHERE reference=$1", [reference]);
      await tx.execute(`DELETE FROM personal_web_reviews r USING personal_web_submissions s
        WHERE s.id=r.submission_id AND s.reference=$1 AND r.decision='pending'`, [reference]);
    }
    return record(tx, user, await owned(tx, user, reference), "draft");
  });
}

export function readPersonalItem(db: AppDatabase, context: CanonicalParticipantContext, reference: string) {
  return db.transaction(async tx => {
    const item = await owned(tx, await owner(tx, context), reference);
    return { ...item, missing: missing(item.facts) };
  });
}

// A separate authenticated web publisher issues this receipt after collecting its own facts
// and fresh media. A chat draft, upload ID or client-supplied source label is never a receipt.
type WebSubmission = { receipt: string; facts: PersonalItemFacts; allowStatus?: boolean };
export const personalItemSubmissionDigest: (facts: PersonalItemFacts) => string = publicationDigest;

export function reviewPersonalItem(db: AppDatabase, context: CanonicalParticipantContext, reference: string,
  action: Action, submission?: WebSubmission) {
  return db.transaction(async tx => {
    const user = await owner(tx, context);
    const item = await owned(tx, user, reference);
    const allowed = item.state === "draft" ? ["publish"] : item.state === "published" ? ["pause", "price", "withdraw", "sold"]
      : item.state === "paused" ? ["resume", "price", "withdraw", "sold"] : [];
    if (!allowed.includes(action)) throw new Error("Personal item action unavailable.");
    const review: Review = { version: item.version, token: randomUUID(), action };
    if (action === "publish" || action === "price") {
      if (!submission) throw new Error("Independent web submission required.");
      const facts = structuredClone(submission.facts);
      validatePersonalItemFacts(facts);
      if (missing(facts).length) throw new Error("Incomplete web submission.");
      if (action === "price" && personalItemSubmissionDigest(facts) !== personalItemSubmissionDigest({
        ...item.facts, priceKobo: facts.priceKobo,
      } as PersonalItemFacts)) throw new Error("Only the price can change.");
      if (!await imagesEligible(tx, user, facts.imageIds)) throw new Error("Ineligible item image.");
      if (facts.imageIds?.length && await tx.queryOne(`SELECT 1 FROM neo_personal_item_versions v
        JOIN neo_personal_items i USING (reference) WHERE i.participant_id=$1 AND v.state='draft'
          AND (v.facts->'imageIds') ?| $2::text[]`, [user, facts.imageIds]))
        throw new Error("Private draft images cannot be published.");
      const receipt = await planScopedWebHandoffSubmit({
        token: submission.receipt, store: confirmationWebHandoffStore(tx, context.tenantId), viewerActorId: user,
        expected: { purpose: "commerce.personal_item." + action, route: "web.personal_item" },
        isCurrent: async claims => claims.subjectId === reference && claims.subjectVersion === String(item.version)
          && claims.goalId === personalItemSubmissionDigest(facts),
      });
      if (receipt.status !== "accepted") throw new Error("Invalid web submission.");
      review.publication = facts;
      if (action === "publish" && submission.allowStatus === true) review.allowStatus = true;
    }
    if ((action === "publish" || action === "price" || action === "resume")
      && !await findApproval(tx, reference, review.publication ?? item.facts)) throw new Error("Staff approval required.");
    await tx.execute(`UPDATE neo_personal_items SET review=$2, review_until=clock_timestamp()+interval '15 minutes'
      WHERE reference=$1`, [reference, JSON.stringify(review)]);
    return { ...item, facts: review.publication ?? item.facts, review };
  });
}

export function confirmPersonalItem(db: AppDatabase, context: CanonicalParticipantContext, reference: string, token: string) {
  return db.transaction(async tx => {
    const user = await owner(tx, context);
    const item = await owned(tx, user, reference);
    if (!item.review || item.review.version !== item.version || item.review.token !== token || item.state === "expired") throw new Error("Stale personal item review.");
    const { action, publication } = item.review;
    if ((action === "publish" || action === "price") && !publication) throw new Error("Missing web submission.");
    const facts = publication ?? item.facts;
    if ((action === "publish" || action === "resume" || action === "price") && !await imagesEligible(tx, user, facts.imageIds))
      throw new Error("Ineligible item image.");
    const state = { publish: "published", resume: "published", pause: "paused", withdraw: "withdrawn", sold: "sold", price: item.state }[action];
    const result = await tx.execute(`UPDATE neo_personal_items SET state=$2, web_facts=$3, version=version+1,
      expires_at=COALESCE(expires_at,clock_timestamp()+make_interval(days => $4::int)), review=NULL, review_until=NULL
      WHERE reference=$1 AND review_until > clock_timestamp() AND (expires_at IS NULL OR expires_at > clock_timestamp())`,
    [reference, state, JSON.stringify(facts), facts.durationDays]);
    if (!result.changes) throw new Error("Stale personal item review.");
    if ((action === "publish" || action === "price" || action === "resume") && !await bindApproval(tx, reference, facts, item.version + 1))
      throw new Error("Staff approval required.");
    if (action === "publish") {
      const issued = await tx.execute(`INSERT INTO personal_item_links(alias,tenant_id,reference,allow_status)
        SELECT $1,tenant_id,reference,$5 FROM personal_web_submissions WHERE reference=$2 AND user_id=$3 AND tenant_id=$4`,
      [randomBytes(16).toString("hex"), reference, user, context.tenantId, item.review.allowStatus === true]);
      if (!issued.changes) throw new Error("Publication unavailable.");
    }
    const saved = await owned(tx, user, reference);
    if (state === "published") await enqueueMatch(tx, { reference, version: saved.version, after: "" });
    return record(tx, user, saved, action);
  });
}

// The caller holds the transaction through its final dispatch decision. Lock in owner/write order.
export async function lockCurrentPersonalItem(tx: AppDatabase, reference: string, expectedVersion: number,
  excludeParticipantId: string): Promise<PublicPersonalItem | undefined> {
  if (!positive(expectedVersion) || !excludeParticipantId?.trim()) return;
  const owner = await tx.queryOne(`SELECT u.id FROM users u JOIN neo_personal_items i ON i.participant_id=u.id
    WHERE i.reference=$1 AND u.identity_state='active' AND u.id<>$2 FOR UPDATE OF u NOWAIT`, [reference, excludeParticipantId]);
  if (!owner) return;
  await tx.queryOne("SELECT reference FROM neo_personal_items WHERE reference=$1 FOR SHARE NOWAIT", [reference]);
  return getPublicPersonalItem(tx, reference, expectedVersion, excludeParticipantId);
}

export async function getPublicPersonalItem(db: AppDatabase, reference: string, expectedVersion?: number,
  excludeParticipantId?: string): Promise<PublicPersonalItem | undefined> {
  const item = await db.queryOne<{ participant_id: string; version: number; facts: PersonalItemFacts; expires_at: Date }>(
    `SELECT participant_id, version, web_facts AS facts, expires_at FROM neo_personal_items i WHERE reference=$1 AND state='published'
     AND expires_at > clock_timestamp() AND ($2::int IS NULL OR version=$2)
     AND participant_id IS DISTINCT FROM $3::text
     AND EXISTS (SELECT 1 FROM users u WHERE u.id=i.participant_id AND ${eligibleOwner})`, [reference, expectedVersion, excludeParticipantId]);
  if (!item || !await imagesEligible(db, item.participant_id, item.facts.imageIds)
    || !await isApprovedPublication(db, reference, item.version)) return;
  const { version, facts, expires_at } = item;
  const { name, condition, area, priceKobo, quantity, acceptsOffers, fulfilment, faults, model, size, variant, storageGB, batteryHealthPercent } = facts;
  return { reference, version, name, condition, area, priceKobo, quantity, acceptsOffers, fulfilment, faults,
    model, size, variant, storageGB, batteryHealthPercent, expiresAt: expires_at.toISOString(),
    mediaReferences: (facts.imageIds ?? []).map((_, index) => [reference, version, index].join("/")) };
}

export function listItemCandidates(db: AppDatabase, productKey: string, after: string, limit: number) {
  return db.query<{ reference: string; participantId: string; version: number }>(
    `SELECT i.reference, i.participant_id AS "participantId", i.version
     FROM neo_personal_items i JOIN users u ON u.id=i.participant_id
     WHERE i.state='published' AND i.expires_at > now() AND ${eligibleOwner} AND i.reference > $1
       AND (neo_match_key(web_facts->>'name')=$2 OR neo_match_key(web_facts->>'model')=$2)
     ORDER BY i.reference LIMIT $3`, [after, productKey, limit]);
}
