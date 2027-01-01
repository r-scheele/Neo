import { createHash, randomUUID } from "node:crypto";

import type { AppDatabase } from "../shared/db";
import { canonicalOwnerFromCommerceSession, resolveCanonicalParticipant, withCanonicalParticipantLock, type CanonicalParticipantContext } from "../shared/identity";
import type { OwnerRoute } from "./owner-session";
import { insertAuditLogAsync } from "../shared/audit";
import { createPrivateUpload, privateUploadKey, type UploadStorage } from "../shared/uploads";
import { adminSessionContext, lockSuperAdminActor } from "./admin-auth";
import { eligibleOwner, savePersonalItemDraft, type PersonalItemFacts } from "./personal-items";
import { PUBLICATION_POLICY, publicationDigest } from "./publication-approval";

export { isApprovedPublication } from "./publication-approval";

// The owner's independent web submission and its staff review. Item text lives in the personal
// item service; nothing is copied from chat.

const DESCRIPTION_CHUNK = 400;
const SUBMISSION_DAYS = 30;
const APPROVAL_DAYS = 90;
export const MAX_IMAGE_BYTES = 5_000_000;
const MAX_IMAGES = 10;
// Removed photos stay stored, so the history of one item is bounded too.
const MAX_RETAINED_IMAGES = 30;
// How long an upload may run before its unclaimed object is treated as abandoned.
const UPLOAD_GRACE_MINUTES = 15;
export const APPROVED_PAGE = 20;
const IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp"];

/** A qualified decoder: one still image in, an oriented copy without metadata out, or a throw. */
export type PersonalImageProcessor = {
  process(input: { data: Buffer; contentType: string }): Promise<{ data: Buffer; contentType: "image/jpeg" | "image/png" | "image/webp" }>;
};

export class PublicationError extends Error {
  constructor(public code: "unavailable" | "stale" | "changed_key" | "too_long" | "invalid" | "image" | "photo_limit" | "denied" | "busy" | "approval") {
    super(code);
    this.name = "PublicationError";
  }
}

export type Submission = {
  id: string; reference: string; revision: number; state: "draft" | "published" | "paused" | "withdrawn" | "sold" | "expired";
  facts: PersonalItemFacts; imageIds: string[]; chunks: string[];
  /** A new price for a published or paused item that the owner has not confirmed yet. */
  proposedPriceKobo?: number;
  review?: { id: string; decision: "pending" | "approved" | "rejected" | "revoked"; reason: string | null; current: boolean };
};

const digest = (value: string) => createHash("sha256").update(value).digest("hex");

export async function createSubmission(tx: AppDatabase, context: CanonicalParticipantContext, userId: string,
  creationKey: string, facts: Partial<PersonalItemFacts>): Promise<string> {
  const inputDigest = publicationDigest(facts);
  const existing = await tx.queryOne<{ reference: string; input_digest: string }>(
    "SELECT reference, input_digest FROM personal_web_submissions WHERE tenant_id=$1 AND user_id=$2 AND creation_key=$3",
    [context.tenantId, userId, creationKey]);
  if (existing) {
    if (existing.input_digest !== inputDigest) throw new PublicationError("changed_key");
    return existing.reference;
  }
  const item = await savePersonalItemDraft(tx, context, facts, undefined, "web");
  await tx.execute(`INSERT INTO personal_web_submissions(id,tenant_id,user_id,creation_key,input_digest,reference,draft_until)
    VALUES ($1,$2,$3,$4,$5,$6,clock_timestamp()+make_interval(days => $7::int))`,
  [randomUUID(), context.tenantId, userId, creationKey, inputDigest, item.reference, SUBMISSION_DAYS]);
  return item.reference;
}

export async function listSubmissions(tx: AppDatabase, userId: string) {
  return await tx.query<{ reference: string; name: string | null; state: string }>(
    `SELECT s.reference, COALESCE(i.web_facts, i.facts)->>'name' AS name, i.state FROM personal_web_submissions s
     JOIN neo_personal_items i ON i.reference = s.reference WHERE s.user_id = $1 AND NOT (${LAPSED_CHAT_DRAFT})
     ORDER BY s.created_at DESC LIMIT 50`, [userId]);
}

// Over `personal_web_submissions s` joined to `neo_personal_items i`.
const LAPSED_CHAT_DRAFT = "i.state = 'draft' AND s.creation_key LIKE 'chat:%' AND s.draft_until <= clock_timestamp()";

/** An unsent draft saved from chat ends after its 30 days: its owner can no longer open or change it. */
export async function lapsedChatDraft(tx: AppDatabase, userId: string, reference: string): Promise<boolean> {
  return Boolean(await tx.queryOne(`SELECT 1 FROM personal_web_submissions s JOIN neo_personal_items i ON i.reference = s.reference
    WHERE s.reference = $1 AND s.user_id = $2 AND ${LAPSED_CHAT_DRAFT}`, [reference, userId]));
}

export async function readSubmission(tx: AppDatabase, userId: string, reference: string): Promise<Submission> {
  const row = await tx.queryOne<{ id: string; revision: number; state: Submission["state"]; facts: PersonalItemFacts; chunks: string[];
    price: number | null }>(
    `SELECT s.id, s.revision, s.description_chunks AS chunks, s.proposed_price_kobo::float8 AS price, COALESCE(i.web_facts, i.facts) AS facts,
       CASE WHEN i.state IN ('published','paused') AND i.expires_at <= clock_timestamp() THEN 'expired' ELSE i.state END AS state
     FROM personal_web_submissions s JOIN neo_personal_items i ON i.reference = s.reference
     WHERE s.reference = $1 AND s.user_id = $2`, [reference, userId]);
  if (!row) throw new PublicationError("unavailable");
  const media = await tx.query<{ derivative_upload_id: string }>(
    "SELECT derivative_upload_id FROM personal_web_media WHERE submission_id=$1 AND status='ready' ORDER BY created_at, id", [row.id]);
  const imageIds = row.state === "draft" ? media.map(m => m.derivative_upload_id) : row.facts.imageIds ?? [];
  const latest = await tx.queryOne<NonNullable<Submission["review"]> & {
    digest: string; live: boolean; revision: number; policy: string;
  }>(
    `SELECT id, decision, reason, digest, revision, policy_version AS policy,
       (approved_until IS NULL OR approved_until > clock_timestamp()) AS live
     FROM personal_web_reviews WHERE submission_id=$1 ORDER BY requested_at DESC, id DESC LIMIT 1`, [row.id]);
  const submission: Submission = { id: row.id, reference, revision: row.revision, state: row.state, facts: row.facts, imageIds, chunks: row.chunks };
  if (row.price && (row.state === "published" || row.state === "paused")) submission.proposedPriceKobo = row.price;
  if (latest) submission.review = { id: latest.id, decision: latest.decision, reason: latest.reason,
    current: latest.live && latest.revision === row.revision && latest.policy === PUBLICATION_POLICY
      && latest.digest === publicationDigest(proposedFacts(submission)) };
  return submission;
}

/** Exactly what would be published: the saved text plus the processed photos, never originals. */
export function proposedFacts(submission: Pick<Submission, "state" | "facts" | "imageIds" | "proposedPriceKobo">): PersonalItemFacts {
  if (submission.proposedPriceKobo) return { ...submission.facts, priceKobo: submission.proposedPriceKobo };
  return submission.state === "draft" && submission.imageIds.length
    ? { ...submission.facts, imageIds: submission.imageIds } : submission.facts;
}

async function editable(tx: AppDatabase, userId: string, reference: string, revision: number) {
  if (await lapsedChatDraft(tx, userId, reference)) throw new PublicationError("unavailable");
  const submission = await readSubmission(tx, userId, reference);
  if (submission.state !== "draft" || submission.revision !== revision) throw new PublicationError("stale");
  return submission;
}

async function revise(tx: AppDatabase, submission: Submission, chunks = submission.chunks) {
  await tx.execute("UPDATE personal_web_submissions SET revision=revision+1, description_chunks=$2 WHERE id=$1",
    [submission.id, JSON.stringify(chunks)]);
  // A pending request described the old content.
  await tx.execute("DELETE FROM personal_web_reviews WHERE submission_id=$1 AND decision='pending'", [submission.id]);
}

// A price confirmation on screen describes the proposal it was made from.
async function dropPriceConfirmation(tx: AppDatabase, reference: string) {
  await tx.execute(`UPDATE neo_personal_items SET review=NULL, review_until=NULL
    WHERE reference=$1 AND review->>'action'='price'`, [reference]);
}

/**
 * Forgets the unconfirmed price and the reviews made for it, so the approval of the published
 * facts is the newest again. A withdrawal by staff is kept.
 */
export async function discardPrice(tx: AppDatabase, userId: string, reference: string, revision: number) {
  const submission = await readSubmission(tx, userId, reference);
  if (!submission.proposedPriceKobo || submission.revision !== revision) throw new PublicationError("stale");
  await tx.execute(`DELETE FROM personal_web_reviews WHERE submission_id=$1 AND publication_version IS NULL
    AND decision<>'revoked' AND digest=$2`, [submission.id, publicationDigest(proposedFacts(submission))]);
  await tx.execute("UPDATE personal_web_submissions SET proposed_price_kobo=NULL WHERE id=$1", [submission.id]);
  await dropPriceConfirmation(tx, reference);
}

/** Sends a new price to staff. Buyers keep seeing the published one until the owner confirms. */
export async function proposePrice(tx: AppDatabase, userId: string, reference: string, revision: number, priceKobo: number) {
  const submission = await readSubmission(tx, userId, reference);
  if (!["published", "paused"].includes(submission.state) || submission.revision !== revision) throw new PublicationError("stale");
  // The same price again asks once more, for example after a refusal.
  if (submission.proposedPriceKobo === priceKobo) return requestReview(tx, userId, reference, revision, true);
  if (!Number.isSafeInteger(priceKobo) || priceKobo <= 0 || priceKobo === submission.facts.priceKobo) {
    throw new PublicationError("invalid");
  }
  if (submission.proposedPriceKobo) await discardPrice(tx, userId, reference, revision);
  await tx.execute("UPDATE personal_web_submissions SET proposed_price_kobo=$2 WHERE id=$1", [submission.id, priceKobo]);
  await dropPriceConfirmation(tx, reference);
  await requestReview(tx, userId, reference, revision, true);
}

async function saveDraft(tx: AppDatabase, context: CanonicalParticipantContext, submission: Submission, patch: Partial<PersonalItemFacts>) {
  const item = await tx.queryOne<{ version: number }>("SELECT version FROM neo_personal_items WHERE reference=$1", [submission.reference]);
  await savePersonalItemDraft(tx, context, patch, { reference: submission.reference, version: item!.version }, "web");
}

/** The structured fields of a draft, from the owner's own form. */
export async function changeDetails(tx: AppDatabase, context: CanonicalParticipantContext, userId: string,
  reference: string, revision: number, patch: Partial<PersonalItemFacts>) {
  const submission = await editable(tx, userId, reference, revision);
  await saveDraft(tx, context, submission, patch);
}

/**
 * One fault per step, so twenty long labels never exceed one form's size limit. `none` is the owner
 * saying there are none; an unanswered draft has no list at all.
 */
export async function changeFaults(tx: AppDatabase, context: CanonicalParticipantContext, userId: string,
  reference: string, revision: number, change: { add: string } | { remove: number } | { none: true }) {
  const submission = await editable(tx, userId, reference, revision);
  const faults = submission.facts.faults ?? [];
  // Neither action may drop an answer the owner did not ask to change.
  if ("none" in change ? faults.length : "remove" in change && !(change.remove < faults.length)) {
    throw new PublicationError("invalid");
  }
  const next = "add" in change ? [...faults, change.add.trim()]
    : "remove" in change ? faults.filter((_, index) => index !== change.remove) : [];
  // Taking the last fault off asks the question again; it does not answer "none".
  await saveDraft(tx, context, submission, { faults: "remove" in change && !next.length ? undefined : next });
  await revise(tx, submission);
}

/** Ordered chunks: an identical repeat is a no-op; a gap, a changed repeat or overflow is refused. */
export async function addDescriptionChunk(tx: AppDatabase, context: CanonicalParticipantContext, userId: string,
  reference: string, revision: number, index: number, text: string) {
  const current = await readSubmission(tx, userId, reference);
  if (current.chunks[index] === digest(text)) return;
  const submission = await editable(tx, userId, reference, revision);
  if (index !== submission.chunks.length || !text || [...text].length > DESCRIPTION_CHUNK) throw new PublicationError("invalid");
  const description = (submission.facts.description ?? "") + text;
  if (description.length > 2000) throw new PublicationError("too_long");
  await saveDraft(tx, context, submission, { description });
  await revise(tx, submission, [...submission.chunks, digest(text)]);
}

export async function clearDescription(tx: AppDatabase, context: CanonicalParticipantContext, userId: string,
  reference: string, revision: number) {
  const submission = await editable(tx, userId, reference, revision);
  await saveDraft(tx, context, submission, { description: "" });
  await revise(tx, submission, []);
}

type ReservedUpload = { id: string; data: Buffer; contentType: string; fileName: string };

// Committed on its own, before anything is written, so a failure later always leaves a record.
async function reserveUploads(db: AppDatabase, userId: string, reference: string, uploads: ReservedUpload[]) {
  await db.transaction(async tx => {
    const submission = await tx.queryOne<{ id: string }>(
      "SELECT id FROM personal_web_submissions WHERE reference=$1 AND user_id=$2 FOR UPDATE", [reference, userId]);
    if (!submission) throw new PublicationError("unavailable");
    const held = await tx.queryOne<{ objects: number }>(`SELECT
      (SELECT count(*)::int * 2 FROM personal_web_media WHERE submission_id=$1)
      + (SELECT count(*)::int FROM personal_web_upload_intents WHERE submission_id=$1) AS objects`, [submission.id]);
    if (held!.objects + uploads.length > MAX_RETAINED_IMAGES * 2) throw new PublicationError("photo_limit");
    for (const upload of uploads) {
      await tx.execute(`INSERT INTO personal_web_upload_intents(id,user_id,submission_id,storage_key,not_before)
        VALUES ($1,$2,$3,$4,clock_timestamp()+make_interval(mins => $5::int))`,
      [upload.id, userId, submission.id, privateUploadKey("seller_product_image", upload.id, upload), UPLOAD_GRACE_MINUTES]);
    }
  });
}

/**
 * Removes objects left by uploads that never committed. An upload in progress holds its rows
 * locked and is skipped. A failed removal keeps the row and tries again later.
 */
export async function sweepPersonalUploads(db: AppDatabase, storage: UploadStorage,
  options: { ids?: string[]; limit?: number } = {}): Promise<{ removed: number; failed: number }> {
  const result = { removed: 0, failed: 0 };
  for (let count = 0; count < (options.ids?.length ?? options.limit ?? 10); count += 1) {
    const found = await db.transaction(async tx => {
      const intent = await tx.queryOne<{ id: string; storage_key: string }>(
        `SELECT id, storage_key FROM personal_web_upload_intents WHERE not_before <= clock_timestamp()
         AND ($1::text[] IS NULL OR id = ANY($1::text[])) ORDER BY not_before LIMIT 1 FOR UPDATE SKIP LOCKED`,
        [options.ids ?? null]);
      if (!intent) return false;
      // A committed upload is never touched.
      if (!await tx.queryOne("SELECT 1 AS kept FROM private_uploads WHERE storage_key=$1", [intent.storage_key])) {
        try {
          await storage.remove(intent.storage_key);
          result.removed += 1;
        } catch {
          result.failed += 1;
          await tx.execute(`UPDATE personal_web_upload_intents SET attempts=attempts+1,
            not_before=clock_timestamp()+make_interval(mins => LEAST(attempts+1, 60)) WHERE id=$1`, [intent.id]);
          return true;
        }
      }
      await tx.execute("DELETE FROM personal_web_upload_intents WHERE id=$1", [intent.id]);
      return true;
    });
    if (!found) break;
  }
  return result;
}

/**
 * Stores the original and the processed copy. `transact` runs the work in the owner's locked
 * transaction and answers false when the owner may no longer act. Call outside any transaction:
 * the record of what is about to be written has to commit first.
 */
export async function addImage(db: AppDatabase, images: { processor: PersonalImageProcessor; storage: UploadStorage },
  input: { userId: string; reference: string; revision: number; file: { data: Buffer; contentType: string } },
  transact: (work: (tx: AppDatabase) => Promise<void>) => Promise<boolean>,
  withReservation: (reserve: () => Promise<void>) => Promise<void> = reserve => reserve()): Promise<boolean> {
  const { userId, reference, revision, file } = input;
  if (!file.data.length || file.data.length > MAX_IMAGE_BYTES || !IMAGE_TYPES.includes(file.contentType)) {
    throw new PublicationError("image");
  }
  let derivative: Awaited<ReturnType<PersonalImageProcessor["process"]>>;
  try {
    derivative = await images.processor.process(file);
  } catch {
    throw new PublicationError("image");
  }
  const uploads: ReservedUpload[] = [file, derivative].map(({ data, contentType }) => ({
    id: randomUUID(), data, contentType, fileName: "item." + contentType.slice("image/".length).replace("jpeg", "jpg"),
  }));
  const ids = uploads.map(upload => upload.id);
  await withReservation(() => reserveUploads(db, userId, reference, uploads));
  let saved = false;
  try {
    saved = await transact(async tx => {
      const held = await tx.query("SELECT id FROM personal_web_upload_intents WHERE id = ANY($1::text[]) FOR UPDATE", [ids]);
      if (held.length !== ids.length) throw new PublicationError("stale");
      const submission = await editable(tx, userId, reference, revision);
      if (submission.imageIds.length >= MAX_IMAGES) throw new PublicationError("image");
      for (const { id, ...upload } of uploads) {
        await createPrivateUpload(tx, images.storage, { id, ownerUserId: userId, purpose: "seller_product_image", file: upload });
      }
      await tx.execute(`INSERT INTO personal_web_media(id,submission_id,revision,source_upload_id,derivative_upload_id,draft_until)
        VALUES ($1,$2,$3,$4,$5,clock_timestamp()+make_interval(days => $6::int))`,
      [randomUUID(), submission.id, submission.revision, ids[0], ids[1], SUBMISSION_DAYS]);
      await revise(tx, submission);
      await tx.execute("DELETE FROM personal_web_upload_intents WHERE id = ANY($1::text[])", [ids]);
    });
    return saved;
  } finally {
    if (!saved) {
      // If this cannot run either, the periodic sweep picks the rows up after the grace period.
      await db.execute("UPDATE personal_web_upload_intents SET not_before=clock_timestamp() WHERE id = ANY($1::text[])", [ids])
        .then(() => sweepPersonalUploads(db, images.storage, { ids })).catch(() => undefined);
    }
  }
}

/**
 * Hides the photo from the draft. The original and the processed copy stay stored under the
 * retention policy until erasure, so a rollback cannot leave a record without its file.
 */
export async function removeImage(tx: AppDatabase, userId: string, reference: string, revision: number, index: number) {
  const submission = await editable(tx, userId, reference, revision);
  const removed = await tx.execute(`UPDATE personal_web_media SET status='removed'
    WHERE submission_id=$1 AND derivative_upload_id=$2 AND status='ready'`, [submission.id, submission.imageIds[index] ?? ""]);
  if (!removed.changes) throw new PublicationError("unavailable");
  await revise(tx, submission);
}

/**
 * Asks staff to look at the saved content. Also the way back after a suspension, an expired or a
 * revoked approval; the owner still has to confirm publication or resume afterwards.
 */
export async function requestReview(tx: AppDatabase, userId: string, reference: string, revision: number, textOnly: boolean) {
  const submission = await readSubmission(tx, userId, reference);
  if (!["draft", "published", "paused"].includes(submission.state) || submission.revision !== revision) throw new PublicationError("stale");
  if (submission.review?.current && ["pending", "approved"].includes(submission.review.decision)) return;
  const facts = proposedFacts(submission);
  const required = ["name", "condition", "area", "priceKobo", "quantity", "acceptsOffers", "fulfilment", "durationDays", "faults"] as const;
  if (required.some(key => facts[key] === undefined)) throw new PublicationError("invalid");
  if (!facts.imageIds?.length && !textOnly) throw new PublicationError("image");
  if (submission.state === "draft" && !await tx.queryOne(
    "SELECT 1 AS live FROM personal_web_submissions WHERE id=$1 AND draft_until > clock_timestamp()", [submission.id])) {
    throw new PublicationError("unavailable");
  }
  await tx.execute("DELETE FROM personal_web_reviews WHERE submission_id=$1 AND decision='pending'", [submission.id]);
  await tx.execute(`INSERT INTO personal_web_reviews(id,submission_id,revision,digest,media_ids,policy_version)
    VALUES ($1,$2,$3,$4,$5,$6)`,
  [randomUUID(), submission.id, submission.revision, publicationDigest(facts), JSON.stringify(facts.imageIds ?? []), PUBLICATION_POLICY]);
}

/**
 * The one staging account the operator named, using its own sign-in. It can only review, in its
 * route's tenant, while it holds a grant. It is never an admin session.
 */
export type StagingReviewer = { userId: string; token: string | undefined; route: OwnerRoute };
export type Operator = { cookie?: string; secret?: string; reviewer?: StagingReviewer };
export const REVIEW_SIGN_IN_MINUTES = 60;
export type ReviewEntry = {
  id: string; decision: "pending" | "approved"; reference: string; userId: string; facts: PersonalItemFacts;
  /** Set when the facts are a new price for an item published at this one. */
  publishedPriceKobo?: number;
};

const activeGrant = `EXISTS (SELECT 1 FROM personal_review_grants g WHERE g.tenant_id = s.tenant_id AND g.user_id = $1
  AND g.revoked_at IS NULL AND g.granted_until > clock_timestamp())`;

async function activeAccount(db: AppDatabase, userId: string) {
  return Boolean(await db.queryOne(`SELECT 1 AS active FROM users u WHERE u.id=$1 AND ${eligibleOwner}`, [userId]));
}

/**
 * The named reviewer's live grant and a sign-in verified after it was issued, within the last hour.
 * Returns when the grant was issued. A session from before the grant, or before a regrant, never counts.
 * `hold` keeps both rows for the rest of the caller's transaction, without waiting.
 */
export async function namedReviewerSignIn(db: AppDatabase, named: StagingReviewer, hold = false): Promise<string | undefined> {
  if (!named.token) return undefined;
  const found = await db.queryOne<{ id: string; issued: string }>(
    `SELECT s.id, g.issued_at::text AS issued FROM commerce_web_sessions s
     JOIN personal_review_grants g ON g.tenant_id = s.tenant_id AND g.user_id = s.user_id
     WHERE s.token_digest = $1 AND s.purpose = 'personal_item_owner' AND s.user_id = $2 AND s.tenant_id = $3 AND s.route_id = $4
       AND s.revoked_at IS NULL AND s.expires_at > clock_timestamp()
       AND s.verified_at > g.issued_at AND s.verified_at > clock_timestamp() - make_interval(mins => $5::int)
       AND g.revoked_at IS NULL AND g.granted_until > clock_timestamp() ${hold ? "FOR SHARE OF s, g NOWAIT" : ""}`,
    [createHash("sha256").update(named.token).digest("hex"), named.userId, named.route.tenantId, named.route.routeId,
      REVIEW_SIGN_IN_MINUTES]);
  if (!found) return undefined;
  // The same account, number, suspension and deletion rules as any other use of this session.
  const context = await canonicalOwnerFromCommerceSession(db, { tenantId: named.route.tenantId, sessionId: found.id });
  const participant = context && await resolveCanonicalParticipant(db, context);
  return participant?.userId === named.userId ? found.issued : undefined;
}

/** Who may look at the queue, and the one tenant they are held to. An admin is held to their grants. */
async function reviewer(db: AppDatabase, operator: Operator): Promise<{ userId: string; tenantId: string | null } | undefined> {
  const named = operator.reviewer;
  if (named) {
    if (!await namedReviewerSignIn(db, named) || !await activeAccount(db, named.userId)) return undefined;
    return { userId: named.userId, tenantId: named.route.tenantId };
  }
  const staff = await adminSessionContext(db, operator.cookie, operator.secret);
  if (staff?.role !== "super_admin" || staff.session.role !== "super_admin") return undefined;
  return await activeAccount(db, staff.user.id) ? { userId: staff.user.id, tenantId: null } : undefined;
}

// The approval behind a published or paused listing: the one bound last. Pausing moves the item's
// version on, so it is not compared. A withdrawn one leaves nothing: no older approval replaces it.
const live = `(r.decision = 'approved' AND i.state IN ('published','paused') AND r.publication_version =
  (SELECT max(b.publication_version) FROM personal_web_reviews b WHERE b.submission_id = r.submission_id))`;

// What a reviewer may see: the newest review of the current revision and policy, still open or in
// force, and the approval behind a published or paused listing, for an eligible owner other than themselves. Filtered here so stale rows never fill a page.
const reviewable = `FROM personal_web_reviews r JOIN personal_web_submissions s ON s.id = r.submission_id
  JOIN neo_personal_items i ON i.reference = s.reference JOIN users u ON u.id = s.user_id
  WHERE r.revision = s.revision AND r.policy_version = '${PUBLICATION_POLICY}'
  AND (r.decision = 'pending' OR (r.decision = 'approved' AND r.approved_until > clock_timestamp()))
  AND i.state IN ('draft','published','paused') AND (i.expires_at IS NULL OR i.expires_at > clock_timestamp())
  AND (${live} OR NOT EXISTS (SELECT 1 FROM personal_web_reviews later WHERE later.submission_id = r.submission_id
    AND (later.requested_at, later.id) > (r.requested_at, r.id)))
  AND ${eligibleOwner} AND s.user_id <> $1 AND s.tenant_id = COALESCE($2::text, s.tenant_id) AND ${activeGrant}`;

/**
 * Up to 50 waiting reviews, oldest first, and one page of approvals in force, newest first, of the
 * tenants this staff member holds a grant for.
 */
export async function reviewQueue(db: AppDatabase, operator: Operator, approvedPage = 1): Promise<ReviewEntry[] | undefined> {
  const staff = await reviewer(db, operator);
  if (!staff) return undefined;
  type Row = { id: string; decision: ReviewEntry["decision"]; reference: string; user_id: string; live: boolean };
  const select = `SELECT r.id, r.decision, s.reference, s.user_id, COALESCE(${live}, false) AS live ${reviewable}`;
  const rows = [
    ...await db.query<Row>(`${select} AND r.decision = 'pending' ORDER BY r.requested_at, r.id LIMIT 50`, [staff.userId, staff.tenantId]),
    ...await db.query<Row>(`${select} AND r.decision = 'approved' ORDER BY r.decided_at DESC, r.id DESC LIMIT $3 OFFSET $4`,
      [staff.userId, staff.tenantId, APPROVED_PAGE, (approvedPage - 1) * APPROVED_PAGE]),
  ];
  const entries: ReviewEntry[] = [];
  for (const row of rows) {
    const submission = await readSubmission(db, row.user_id, row.reference);
    const entry = { id: row.id, decision: row.decision, reference: row.reference, userId: row.user_id };
    if (row.live) entries.push({ ...entry, facts: submission.facts });
    else if (submission.review?.id === row.id && submission.review.current) {
      entries.push({ ...entry, facts: proposedFacts(submission),
        ...(submission.proposedPriceKobo ? { publishedPriceKobo: submission.facts.priceKobo } : {}) });
    }
  }
  return entries;
}

/** Whether this staff member may see a proposed photo, on whichever queue page its item is. */
export async function canReviewPhoto(db: AppDatabase, operator: Operator, uploadId: string): Promise<boolean> {
  const staff = await reviewer(db, operator);
  return Boolean(staff) && Boolean(await db.queryOne(`SELECT 1 AS shown ${reviewable} AND r.media_ids @> jsonb_build_array($3::text)`,
    [staff!.userId, staff!.tenantId, uploadId]));
}

/**
 * Lock order: owner number, owner row, item row, then the staff rows without waiting. Two staff
 * reviewing each other's items therefore get one "busy" answer instead of a deadlock.
 */
export async function decideReview(db: AppDatabase, operator: Operator,
  input: { reviewId: string; decision: "approved" | "rejected" | "revoked"; reason?: string }): Promise<void> {
  const peek = await db.queryOne<{ user_id: string; reference: string; phone: string | null }>(
    `SELECT s.user_id, s.reference, u.phone_number AS phone FROM personal_web_reviews r
     JOIN personal_web_submissions s ON s.id = r.submission_id JOIN users u ON u.id = s.user_id WHERE r.id = $1`, [input.reviewId]);
  if (!peek?.phone) throw new PublicationError("unavailable");
  try {
    await withCanonicalParticipantLock(db, peek.phone, async tx => {
      await tx.query("SELECT id FROM users WHERE id=$1 FOR UPDATE", [peek.user_id]);
      await tx.query("SELECT reference FROM neo_personal_items WHERE reference=$1 FOR UPDATE", [peek.reference]);
      if (!await activeAccount(tx, peek.user_id)) throw new PublicationError("unavailable");
      const named = operator.reviewer;
      const staff = named ? undefined : await adminSessionContext(tx, operator.cookie, operator.secret);
      const reviewerId = named?.userId ?? staff?.user.id;
      if (!reviewerId || reviewerId === peek.user_id) throw new PublicationError("denied");
      await tx.query("SELECT id FROM users WHERE id=$1 FOR SHARE NOWAIT", [reviewerId]);
      if (staff) await tx.query("SELECT id FROM admin_sessions WHERE id=$1 FOR SHARE NOWAIT", [staff.session.id]);
      const granted = await tx.queryOne(`SELECT g.user_id FROM personal_review_grants g
        JOIN personal_web_submissions s ON s.tenant_id = g.tenant_id JOIN personal_web_reviews r ON r.submission_id = s.id
        WHERE r.id = $2 AND g.user_id = $1 AND g.tenant_id = COALESCE($3::text, g.tenant_id)
          AND g.revoked_at IS NULL AND g.granted_until > clock_timestamp()
        FOR SHARE OF g NOWAIT`, [reviewerId, input.reviewId, named?.route.tenantId ?? null]);
      const actor = !granted ? undefined : !named ? await lockSuperAdminActor(tx, operator)
        : await namedReviewerSignIn(tx, named, true) ? { actorType: "admin" as const, actorId: named.userId } : undefined;
      // Rechecked now that the staff rows are locked.
      if (!actor || !await activeAccount(tx, actor.actorId)) throw new PublicationError("denied");

      const submission = await readSubmission(tx, peek.user_id, peek.reference);
      const review = await tx.queryOne<{ decision: string; digest: string; revision: number; reviewer_user_id: string | null;
        decided_at: Date | null; approved_until: Date | null }>(
        `SELECT decision, digest, revision, reviewer_user_id, decided_at, approved_until FROM personal_web_reviews
         WHERE id=$1 FOR UPDATE`, [input.reviewId]);
      const from = input.decision === "revoked" ? "approved" : "pending";
      if (review?.decision !== from) throw new PublicationError("stale");
      if (input.decision === "approved" && (review.revision !== submission.revision
        || review.digest !== publicationDigest(proposedFacts(submission)))) throw new PublicationError("stale");
      await tx.execute(`UPDATE personal_web_reviews SET decision=$2, reviewer_user_id=$3, reason=$4, decided_at=clock_timestamp(),
        approved_until=CASE WHEN $2='approved' THEN clock_timestamp()+make_interval(days => $5::int) ELSE approved_until END WHERE id=$1`,
      [input.reviewId, input.decision, actor.actorId, input.reason?.trim().slice(0, 200) || null, APPROVAL_DAYS]);
      // Nothing else approved or waiting for this item may bring it back after a withdrawal.
      if (input.decision === "revoked") {
        await tx.execute(`UPDATE personal_web_reviews SET decision='revoked', decided_at=clock_timestamp(), reviewer_user_id=$2
          WHERE submission_id=$1 AND id<>$3 AND decision IN ('pending','approved')`, [submission.id, actor.actorId, input.reviewId]);
      }
      // The row keeps only the latest decision; the audit trail keeps who approved before a withdrawal.
      await insertAuditLogAsync(tx, { actor, action: "personal_review." + input.decision,
        entityType: "personal_review", entityId: input.reviewId,
        before: { decision: review.decision, reviewerUserId: review.reviewer_user_id, decidedAt: review.decided_at,
          approvedUntil: review.approved_until },
        after: { decision: input.decision, reviewerUserId: actor.actorId, reference: peek.reference, revision: review.revision,
          ...(named ? { authority: "staging_named_reviewer" } : {}) } });
    });
  } catch (error) {
    if ((error as { code?: string }).code === "55P03") throw new PublicationError("busy");
    throw error;
  }
}
