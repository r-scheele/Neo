import { insertAuditLogAsync } from "../shared/audit";
import type { AppDatabase } from "../shared/db";
import { resolveCanonicalParticipant, type CanonicalParticipantContext } from "../shared/identity";
import { createSubmission, PublicationError, readSubmission } from "./owner-publication";
import { eligibleOwner, savePersonalItemDraft, validatePersonalItemFacts, type PersonalItemFacts } from "./personal-items";

// A private, unsubmitted web draft made from details the owner confirmed in chat. It takes the
// structured item fields only, never chat text or a description, and never asks for review or publishes.

const KEYS = ["name", "condition", "area", "priceKobo", "quantity", "acceptsOffers", "fulfilment", "durationDays", "faults",
  "model", "variant", "size", "storageGB", "batteryHealthPercent"] as const;
const REQUIRED = KEYS.slice(0, 9);

export type ChatDraftFields = Partial<Pick<PersonalItemFacts, typeof KEYS[number]>>;
export type ChatDraft = {
  reference: string;
  /** Moves on every change, including photos. Put it in the id of any control that changes the draft. */
  version: number;
  fields: ChatDraftFields; missing: (typeof KEYS[number])[]; photoCount: number;
};

/** The keys to ask for again. Anything outside the structured fields is refused. */
export function invalidChatDraftFields(fields: object): string[] {
  return Object.entries(fields).filter(([key, value]) => {
    if (!(KEYS as readonly string[]).includes(key)) return true;
    try { validatePersonalItemFacts({ [key]: value }); return false; } catch { return true; }
  }).map(([key]) => key);
}

function check(fields: object) {
  if (invalidChatDraftFields(fields).length) throw new PublicationError("invalid");
}

async function assertOwner(tx: AppDatabase, context: CanonicalParticipantContext, userId: string) {
  if ((await resolveCanonicalParticipant(tx, context))?.userId !== userId
    || !await tx.queryOne(`SELECT 1 FROM users u WHERE u.id=$1 AND ${eligibleOwner}`, [userId])) {
    throw new PublicationError("unavailable");
  }
}

/** Undefined when it is not theirs, not made in chat, no longer a draft, lapsed or discarded. */
export async function readChatDraft(tx: AppDatabase, userId: string, reference: string): Promise<ChatDraft | undefined> {
  if (!await tx.queryOne(`SELECT 1 FROM personal_web_submissions s JOIN neo_personal_items i ON i.reference=s.reference
    JOIN users u ON u.id=s.user_id WHERE s.reference=$1 AND s.user_id=$2 AND i.participant_id=$2 AND i.state='draft' AND s.creation_key LIKE 'chat:%'
      AND s.draft_until > clock_timestamp() AND ${eligibleOwner}`, [reference, userId])) return;
  const { revision, facts, imageIds } = await readSubmission(tx, userId, reference);
  return {
    reference, version: revision,
    fields: Object.fromEntries(KEYS.filter(key => facts[key] !== undefined).map(key => [key, facts[key]])),
    missing: REQUIRED.filter(key => facts[key] === undefined),
    photoCount: imageIds.length,
  };
}

/** Their drafts made in chat that can still be changed, newest first. */
export async function listChatDrafts(tx: AppDatabase, userId: string, tenantId: string): Promise<{ reference: string; name: string }[]> {
  return await tx.query<{ reference: string; name: string }>(`SELECT s.reference, i.facts->>'name' AS name FROM personal_web_submissions s
    JOIN neo_personal_items i ON i.reference=s.reference JOIN users u ON u.id=s.user_id
    WHERE s.user_id=$1 AND i.participant_id=$1 AND s.tenant_id=$2 AND i.state='draft' AND s.creation_key LIKE 'chat:%'
      AND s.draft_until > clock_timestamp() AND ${eligibleOwner} ORDER BY s.created_at DESC, s.reference LIMIT 5`, [userId, tenantId]);
}

/** Only after the owner consented. `creationKey` identifies that consent, so a repeated tap saves once. */
export async function saveChatDraft(tx: AppDatabase, context: CanonicalParticipantContext, userId: string,
  input: { creationKey: string; fields: ChatDraftFields }): Promise<ChatDraft> {
  check(input.fields);
  if (input.fields.name === undefined || !input.creationKey) throw new PublicationError("invalid");
  await assertOwner(tx, context, userId);
  const reference = await createSubmission(tx, context, userId, "chat:" + input.creationKey, input.fields);
  const draft = await readChatDraft(tx, userId, reference);
  if (!draft) throw new PublicationError("stale");
  return draft;
}

type Versioned = { reference: string; version: number };

// Locks the item and its submission, then reads again, so two taps on one version cannot both apply.
async function current(tx: AppDatabase, context: CanonicalParticipantContext, userId: string, input: Versioned) {
  await assertOwner(tx, context, userId);
  const row = await tx.queryOne<{ version: number }>(`SELECT i.version FROM neo_personal_items i
    JOIN personal_web_submissions s ON s.reference=i.reference
    WHERE i.reference=$1 AND i.participant_id=$2 AND s.tenant_id=$3 FOR UPDATE OF i, s`,
  [input.reference, userId, context.tenantId]);
  const draft = row && await readChatDraft(tx, userId, input.reference);
  if (!draft || draft.version !== input.version) throw new PublicationError("stale");
  return { draft, itemVersion: row.version };
}

// For changes that leave the item text alone: anything on screen or waiting for staff described the old draft.
async function touched(tx: AppDatabase, reference: string) {
  await tx.execute("UPDATE personal_web_submissions SET revision=revision+1 WHERE reference=$1", [reference]);
  await tx.execute(`DELETE FROM personal_web_reviews r USING personal_web_submissions s
    WHERE s.id=r.submission_id AND s.reference=$1 AND r.decision='pending'`, [reference]);
}

export async function updateChatDraft(tx: AppDatabase, context: CanonicalParticipantContext, userId: string,
  input: Versioned & { fields: ChatDraftFields }): Promise<ChatDraft> {
  check(input.fields);
  if (!Object.keys(input.fields).length) throw new PublicationError("invalid");
  const { itemVersion } = await current(tx, context, userId, input);
  await savePersonalItemDraft(tx, context, input.fields, { reference: input.reference, version: itemVersion }, "web");
  return (await readChatDraft(tx, userId, input.reference))!;
}

/** `index` counts from 0; the photo at 0 is already the main one. */
export async function makeChatPhotoMain(tx: AppDatabase, context: CanonicalParticipantContext, userId: string,
  input: Versioned & { index: number }): Promise<ChatDraft> {
  const { draft } = await current(tx, context, userId, input);
  if (!Number.isInteger(input.index) || input.index < 0 || input.index >= draft.photoCount) throw new PublicationError("invalid");
  if (!input.index) return draft;
  const { id, imageIds } = await readSubmission(tx, userId, input.reference);
  // Photos are shown oldest first, so the chosen one moves ahead of the oldest.
  await tx.execute(`UPDATE personal_web_media SET created_at =
      (SELECT min(created_at) FROM personal_web_media WHERE submission_id=$1) - interval '1 millisecond'
    WHERE submission_id=$1 AND derivative_upload_id=$2 AND status='ready'`, [id, imageIds[input.index]]);
  await tx.execute("UPDATE neo_personal_items SET review=NULL, review_until=NULL, version=version+1 WHERE reference=$1",
    [input.reference]);
  await touched(tx, input.reference);
  return (await readChatDraft(tx, userId, input.reference))!;
}

/** Closes a saved draft. It is never listed; the private record stays until erasure. */
export async function discardChatDraft(tx: AppDatabase, context: CanonicalParticipantContext, userId: string,
  input: Versioned): Promise<void> {
  const { itemVersion } = await current(tx, context, userId, input);
  await tx.execute(`UPDATE neo_personal_items SET state='withdrawn', web_facts=facts, expires_at=clock_timestamp(),
    review=NULL, review_until=NULL, version=version+1 WHERE reference=$1`, [input.reference]);
  await touched(tx, input.reference);
  await insertAuditLogAsync(tx, { actor: { actorType: "user", actorId: userId }, action: "personal_item.discard",
    entityType: "personal_item", entityId: input.reference, before: null, after: { version: itemVersion + 1, state: "withdrawn" } });
}
