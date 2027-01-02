import { inspectionMutation } from "./mutation";
import { createHash, randomUUID } from "node:crypto";

import type { AppDatabase } from "../../shared/db";
import { UploadStorageTimeoutError, type UploadStorage } from "../../shared/uploads";
import { preparedPhoto, safePhoto } from "../homes-media-variants";
import { inspectionBadRequest, inspectionConflict, inspectionForbidden, inspectionNotFound, requireRole, requireActiveInspector } from "./authorization";
import { boundedInteger, boundedText, optionalText } from "./support";
import type { InspectionEvidence, InspectionEvidenceKind, InspectionEvidenceVisibility, InspectionReport, ResolvedInspectionActor } from "./types";

type EvidenceRow = {
  id: string;
  tenant_id: string;
  request_id: string;
  booking_id: string | null;
  listing_id: string;
  kind: string;
  listing_media_id: string | null;
  storage_key: string | null;
  content_type: string | null;
  content_sha256: string | null;
  checklist_json: string | null;
  notes: string | null;
  visibility: string;
  created_by_participant_id: string;
  source_event_id: string;
  created_at: string;
};

type ReportRow = {
  id: string;
  tenant_id: string;
  request_id: string;
  booking_id: string;
  listing_id: string;
  agent_participant_id: string;
  status: string;
  summary: string;
  findings: string;
  checklist_json: string;
  submitted_at: string;
  created_at: string;
  updated_at: string;
};

function mapEvidence(row: EvidenceRow): InspectionEvidence {
  return {
    id: row.id,
    requestId: row.request_id,
    ...(row.booking_id ? { bookingId: row.booking_id } : {}),
    listingId: row.listing_id,
    kind: row.kind as InspectionEvidenceKind,
    ...(row.listing_media_id ? { listingMediaId: row.listing_media_id } : {}),
    ...(row.checklist_json ? { checklist: JSON.parse(row.checklist_json) as Record<string, unknown> } : {}),
    ...(row.notes ? { notes: row.notes } : {}),
    visibility: row.visibility as InspectionEvidenceVisibility,
    createdByParticipantId: row.created_by_participant_id,
    sourceEventId: row.source_event_id,
    createdAt: row.created_at,
  };
}

function mapReport(row: ReportRow): InspectionReport {
  return {
    id: row.id,
    requestId: row.request_id,
    bookingId: row.booking_id,
    listingId: row.listing_id,
    agentParticipantId: row.agent_participant_id,
    status: row.status as InspectionReport["status"],
    summary: row.summary,
    findings: row.findings,
    checklist: JSON.parse(row.checklist_json) as Record<string, unknown>,
    submittedAt: row.submitted_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Adds one piece of inspection evidence.
 *
 * Only the booked agent can add evidence, and the evidence stays private to
 * the guest and Homes staff. Making evidence public is a staff decision.
 */
async function storeInspectionEvidence(
  db: AppDatabase,
  actor: ResolvedInspectionActor,
  input: {
    bookingId: string;
    kind: InspectionEvidenceKind;
    listingMediaId?: string;
    photo?: { base64: string; contentType: string };
    checklist?: Record<string, unknown>;
    notes?: string;
    visibility?: InspectionEvidenceVisibility;
    sourceEventId: string;
    traceId: string;
    now?: string;
  },
  storage?: UploadStorage,
  upload?: { id: string; key: string },
): Promise<InspectionEvidence> {
  let uploadedKey: string | undefined;
  await requireActiveInspector(db, actor, input.now);
  return await inspectionMutation(db, actor, "submitInspectionEvidence", input, async (db) => {
    requireRole(actor, "inspection_agent");
    if (!actor.agentId) throw inspectionForbidden("Only an inspection agent can add inspection evidence.");
    const now = input.now ?? new Date().toISOString();
    await requireActiveInspector(db, actor, now);
    const booking = await db.queryOne<{ id: string; tenant_id: string; request_id: string; listing_id: string; agent_id: string; status: string; listing_version: number; starts_at: string }>(
      "SELECT id, tenant_id, request_id, listing_id, agent_id, status, listing_version, starts_at FROM homes_inspection_bookings WHERE tenant_id = $1 AND id = $2 FOR UPDATE",
      [actor.tenantId, input.bookingId],
    );
    if (!booking) throw inspectionNotFound("That inspection booking was not found.");
    if (booking.agent_id !== actor.agentId) throw inspectionForbidden("Only the booked inspection agent can add evidence.");
    if (!["confirmed", "rescheduled", "in_progress"].includes(booking.status)) {
      throw inspectionConflict("This inspection is closed, so no more evidence can be added.");
    }
    if (Date.parse(booking.starts_at) > Date.parse(now)) throw inspectionConflict("The inspection has not started yet.");
    const listing = await db.queryOne<{ version: number }>("SELECT version FROM homes_listings WHERE tenant_id = $1 AND id = $2 FOR SHARE", [actor.tenantId, booking.listing_id]);
    if (listing?.version !== booking.listing_version) throw inspectionConflict("The listing changed. A new inspection is required.", "stale_evidence");
    const kind = input.kind;
    if (kind !== "photo" && kind !== "checklist" && kind !== "note") throw inspectionBadRequest("Inspection evidence must be a photo, a checklist or a note.");
    const notes = optionalText(input.notes, "Evidence notes", 2_000);
    if (kind === "photo" && !input.listingMediaId && !input.photo) throw inspectionBadRequest("A photo needs the listing media it came from.");
    if (kind === "checklist" && !input.checklist) throw inspectionBadRequest("A checklist needs its answers.");
    if (input.listingMediaId) {
      const media = await db.queryOne<{ id: string; listing_id: string }>(
        "SELECT id, listing_id FROM homes_listing_media WHERE tenant_id = $1 AND id = $2 AND status = 'approved'",
        [actor.tenantId, input.listingMediaId],
      );
      if (!media) throw inspectionNotFound("That listing media was not found.");
      if (media.listing_id !== booking.listing_id) throw inspectionBadRequest("That media belongs to another listing.");
    }
    const visibility = input.visibility ?? "requester";
    if (visibility === "public" && !actor.staffRole) throw inspectionForbidden("Only Homes staff can make inspection evidence public.");
    const sourceEventId = boundedText(input.sourceEventId, "Source event", 200);
    const existing = await db.queryOne<EvidenceRow>(
      "SELECT * FROM homes_inspection_evidence WHERE tenant_id = $1 AND request_id = $2 AND source_event_id = $3 AND kind = $4",
      [actor.tenantId, booking.request_id, sourceEventId, kind],
    );
    if (existing) return mapEvidence(existing);
    const id = upload?.id ?? randomUUID();
    let photo: Buffer | undefined;
    if (input.photo) {
      if (kind !== "photo" || input.listingMediaId) throw inspectionBadRequest("Choose one inspection photo source.");
      if (!storage) throw inspectionConflict("Inspection photo storage is unavailable.");
      if (!["image/jpeg", "image/png"].includes(input.photo.contentType) || input.photo.base64.length > 6_666_668 || (/[^A-Za-z0-9+/=]/.test(input.photo.base64) || Buffer.from(input.photo.base64, "base64").toString("base64") !== input.photo.base64)) throw inspectionBadRequest("Choose a JPEG or PNG photo up to 5 MB.");
      try { photo = safePhoto(Buffer.from(input.photo.base64, "base64"), input.photo.contentType); }
      catch { throw inspectionBadRequest("That photo could not be read. Choose a JPEG or PNG up to 5 MB."); }
      if (!upload) throw inspectionConflict("Inspection photo storage was not prepared.");
      uploadedKey = upload.key;
      await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`inspection-photo:${uploadedKey}`]);
      if (!await db.queryOne("SELECT storage_key FROM homes_inspection_photo_cleanup WHERE tenant_id=$1 AND storage_key=$2", [actor.tenantId, uploadedKey])) throw inspectionConflict("Photo upload expired. Select the photo again.");
      await storage.put(uploadedKey, { contentType: input.photo.contentType, data: photo });
      try {
        await preparedPhoto(db, storage, { id, tenant_id: actor.tenantId, storage_key: uploadedKey, content_type: input.photo.contentType, byte_size: photo.length, content_sha256: createHash("sha256").update(photo).digest("hex") });
      } catch (error) {
        if (error instanceof UploadStorageTimeoutError) throw error;
        throw inspectionBadRequest("That photo could not be decoded. Choose a JPEG or PNG up to 5 MB.");
      }
    }
    await db.execute(
      `INSERT INTO homes_inspection_evidence (id, tenant_id, request_id, booking_id, listing_id, kind, listing_media_id,
        checklist_json, notes, visibility, created_by_participant_id, source_event_id, created_at, storage_key, content_type, byte_size, content_sha256)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
      [id, actor.tenantId, booking.request_id, booking.id, booking.listing_id, kind, input.listingMediaId ?? null,
        input.checklist ? JSON.stringify(input.checklist) : null, notes ?? null, visibility, actor.participantId ?? "", sourceEventId, now, uploadedKey ?? null, input.photo?.contentType ?? null, photo?.length ?? null, photo ? createHash("sha256").update(photo).digest("hex") : null],
    );
    // The first evidence means the visit has started. The request says so too.
    if (booking.status === "confirmed" || booking.status === "rescheduled") {
      await db.execute("UPDATE homes_inspection_bookings SET status = 'in_progress', version = version + 1, updated_at = $1 WHERE id = $2 AND status = $3", [now, booking.id, booking.status]);
      await db.execute("UPDATE homes_inspection_requests SET status = 'in_progress', version = version + 1, updated_at = $1 WHERE id = $2 AND status IN ('confirmed','awaiting_confirmation')", [now, booking.request_id]);
    }
    return mapEvidence((await db.queryOne<EvidenceRow>("SELECT * FROM homes_inspection_evidence WHERE id = $1", [id]))!);
  });
}

async function reconcileInspectionPhoto(db: AppDatabase, storage: UploadStorage, tenantId: string, key: string): Promise<boolean> {
  return await db.transaction(async transaction => {
    const lock = await transaction.queryOne<{ acquired: boolean }>("SELECT pg_try_advisory_xact_lock(hashtext($1)) AS acquired", [`inspection-photo:${key}`]);
    if (!lock?.acquired) return false;
    const referenced = await transaction.queryOne("SELECT id FROM homes_inspection_evidence WHERE tenant_id=$1 AND storage_key=$2", [tenantId, key]);
    if (!referenced) await storage.remove(key);
    await transaction.execute("DELETE FROM homes_inspection_photo_cleanup WHERE tenant_id=$1 AND storage_key=$2", [tenantId, key]);
    return true;
  });
}

/** Recover interrupted uploads; a failed check/remove keeps the durable work item. */
export async function drainInspectionPhotoCleanup(db: AppDatabase, storage: UploadStorage, limit = 5, minimumAgeMs = 60_000): Promise<number> {
  const rows = await db.query<{ tenant_id: string; storage_key: string }>("SELECT tenant_id,storage_key FROM homes_inspection_photo_cleanup WHERE created_at <= $1 ORDER BY created_at LIMIT $2", [new Date(Date.now() - minimumAgeMs).toISOString(), limit]);
  let resolved = 0;
  for (const row of rows) {
    try {
      if (await reconcileInspectionPhoto(db, storage, row.tenant_id, row.storage_key)) resolved++;
    } catch (error) {
      // The record remains available for the next cleanup attempt. Storage that is not answering would hold up every row,
      // so stop, and let the other rows go first next time.
      if (error instanceof UploadStorageTimeoutError) {
        await db.execute("UPDATE homes_inspection_photo_cleanup SET created_at=$1 WHERE tenant_id=$2 AND storage_key=$3", [new Date().toISOString(), row.tenant_id, row.storage_key]);
        break;
      }
    }
  }
  return resolved;
}

/** Register the private object before the evidence transaction can write bytes. */
export async function submitInspectionEvidence(db: AppDatabase, actor: ResolvedInspectionActor, input: Parameters<typeof storeInspectionEvidence>[2], storage?: UploadStorage): Promise<InspectionEvidence> {
  if (!input.photo) return await storeInspectionEvidence(db, actor, input, storage);
  await requireActiveInspector(db, actor, input.now);
  if (!storage) throw inspectionConflict("Inspection photo storage is unavailable.");
  await drainInspectionPhotoCleanup(db, storage);
  const id = randomUUID();
  const key = `homes-inspections/${actor.tenantId}/${id}`;
  await db.execute("INSERT INTO homes_inspection_photo_cleanup (storage_key,tenant_id,created_at) VALUES ($1,$2,$3)", [key, actor.tenantId, new Date().toISOString()]);
  // A file that storage did not confirm may still arrive, so its record waits for a later cleanup.
  let waiting = false;
  try { return await storeInspectionEvidence(db, actor, input, storage, { id, key }); }
  catch (error) { waiting = error instanceof UploadStorageTimeoutError; throw error; }
  finally { if (!waiting) await reconcileInspectionPhoto(db, storage, actor.tenantId, key).catch(() => undefined); }
}

/**
 * The evidence of a request, filtered by who is asking.
 *
 * A guest sees what was shared with them and what staff made public. Staff
 * see everything, including the private notes.
 */
export async function listInspectionEvidence(
  db: AppDatabase,
  actor: ResolvedInspectionActor,
  requestId: string,
): Promise<InspectionEvidence[]> {
  const request = await db.queryOne<{ id: string; requester_participant_id: string; agent_id: string | null }>(
    "SELECT id, requester_participant_id, agent_id FROM homes_inspection_requests WHERE tenant_id = $1 AND id = $2",
    [actor.tenantId, requestId],
  );
  if (!request) throw inspectionNotFound("That inspection request was not found.");
  const isGuest = !!actor.participantId && request.requester_participant_id === actor.participantId;
  const isAgent = !!actor.agentId && request.agent_id === actor.agentId;
  if (isAgent && !isGuest && !actor.staffRole) await requireActiveInspector(db, actor);
  if (!isGuest && !isAgent && !actor.staffRole) throw inspectionForbidden("You cannot see this inspection evidence.");
  const rows = actor.staffRole
    ? await db.query<EvidenceRow>("SELECT * FROM homes_inspection_evidence WHERE tenant_id = $1 AND request_id = $2 ORDER BY created_at, id", [actor.tenantId, requestId])
    : isAgent
      ? await db.query<EvidenceRow>("SELECT * FROM homes_inspection_evidence WHERE tenant_id = $1 AND request_id = $2 ORDER BY created_at, id", [actor.tenantId, requestId])
      : await db.query<EvidenceRow>(
        "SELECT * FROM homes_inspection_evidence WHERE tenant_id = $1 AND request_id = $2 AND visibility IN ('requester','public') ORDER BY created_at, id",
        [actor.tenantId, requestId],
      );
  return rows.map(mapEvidence);
}

/** Resolve a shared photo only after report visibility and approved media have been checked. */
export async function readInspectionEvidencePhoto(db: AppDatabase, storage: UploadStorage, actor: ResolvedInspectionActor, requestId: string, evidenceId: string): Promise<{ uri: string }> {
  const evidence = (await listInspectionEvidence(db, actor, requestId)).find((item) => item.id === evidenceId && item.kind === "photo");
  if (!evidence) throw inspectionNotFound("That inspection photo was not found.");
  const uploaded = await db.queryOne<EvidenceRow>("SELECT * FROM homes_inspection_evidence WHERE tenant_id=$1 AND request_id=$2 AND id=$3", [actor.tenantId, requestId, evidence.id]);
  if (uploaded?.storage_key && uploaded.content_type) {
    const bytes = await storage.get(uploaded.storage_key);
    if (createHash("sha256").update(bytes).digest("hex") !== uploaded.content_sha256) throw inspectionConflict("That inspection photo is unavailable.");
    const safe = safePhoto(bytes, uploaded.content_type);
    return { uri: `data:${uploaded.content_type};base64,${safe.toString("base64")}` };
  }
  if (!evidence.listingMediaId) throw inspectionNotFound("That inspection photo was not found.");
  const media = await db.queryOne<{ id: string; tenant_id: string; storage_key: string; content_type: string; byte_size: number; content_sha256: string }>("SELECT id, tenant_id, storage_key, content_type, byte_size, content_sha256 FROM homes_listing_media WHERE tenant_id = $1 AND listing_id = $2 AND id = $3 AND status = 'approved' AND media_type = 'photo'", [actor.tenantId, evidence.listingId, evidence.listingMediaId]);
  if (!media || !["image/jpeg", "image/png", "image/webp"].includes(media.content_type)) throw inspectionNotFound("That inspection photo is unavailable.");
  const photo = await preparedPhoto(db, storage, media);
  const bytes = safePhoto(await storage.get(photo.storageKey), photo.contentType);
  return { uri: `data:${photo.contentType};base64,${bytes.toString("base64")}` };
}

/**
 * Publishes the inspection report.
 *
 * The report finishes the inspection, but it never verifies the listing. The
 * listing goes to a pending verification review that staff must decide.
 */
export async function submitInspectionReport(
  db: AppDatabase,
  actor: ResolvedInspectionActor,
  input: { bookingId: string; summary: string; findings: string; checklist: Record<string, unknown>; sourceEventId: string; traceId: string; now?: string },
): Promise<InspectionReport> {
  await requireActiveInspector(db, actor, input.now);
  return await inspectionMutation(db, actor, "submitInspectionReport", input, async (db) => {
    requireRole(actor, "inspection_agent");
    if (!actor.agentId) throw inspectionForbidden("Only an inspection agent can publish an inspection report.");
    const now = input.now ?? new Date().toISOString();
    await requireActiveInspector(db, actor, now);
    const summary = boundedText(input.summary, "Report summary", 1_000);
    const findings = boundedText(input.findings, "Report findings", 4_000);
    const sourceEventId = boundedText(input.sourceEventId, "Source event", 200);
    return await db.transaction(async (transaction) => {
      const booking = await transaction.queryOne<{ id: string; request_id: string; listing_id: string; agent_id: string; status: string; starts_at: string; listing_version: number }>(
        "SELECT id, request_id, listing_id, agent_id, status, starts_at, listing_version FROM homes_inspection_bookings WHERE tenant_id = $1 AND id = $2 FOR UPDATE",
        [actor.tenantId, input.bookingId],
      );
      if (!booking) throw inspectionNotFound("That inspection booking was not found.");
      if (booking.agent_id !== actor.agentId) throw inspectionForbidden("Only the booked inspection agent can publish the report.");
      if (!["confirmed", "rescheduled", "in_progress", "completed"].includes(booking.status)) throw inspectionConflict("This inspection cannot accept a report.");
      if (Date.parse(booking.starts_at) > Date.parse(now)) throw inspectionConflict("The inspection has not started yet.");
      const existing = await transaction.queryOne<ReportRow>("SELECT * FROM homes_inspection_reports WHERE tenant_id = $1 AND booking_id = $2", [actor.tenantId, booking.id]);
      if (existing) return mapReport(existing);
      const id = randomUUID();
      await transaction.execute(
        `INSERT INTO homes_inspection_reports (id, tenant_id, request_id, booking_id, listing_id, agent_participant_id,
          status, summary, findings, checklist_json, submitted_at, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,'submitted',$7,$8,$9,$10,$10,$10)`,
        [id, actor.tenantId, booking.request_id, booking.id, booking.listing_id, actor.participantId ?? "", summary, findings,
          JSON.stringify(input.checklist ?? {}), now],
      );
      await transaction.execute(
        "UPDATE homes_inspection_bookings SET status = 'completed', version = version + 1, updated_at = $1 WHERE id = $2 AND status <> 'cancelled'",
        [now, booking.id],
      );
      await transaction.execute(
        "UPDATE homes_inspection_requests SET status = 'completed', version = version + 1, updated_at = $1 WHERE id = $2 AND status <> 'cancelled'",
        [now, booking.request_id],
      );
      const listing = await transaction.queryOne<{ version: number }>("SELECT version FROM homes_listings WHERE tenant_id = $1 AND id = $2 FOR SHARE", [actor.tenantId, booking.listing_id]);
      if (listing?.version !== booking.listing_version) throw inspectionConflict("The listing changed. A new inspection is required.", "stale_evidence");
      await transaction.execute(
        `INSERT INTO homes_verification_reviews (id, tenant_id, listing_id, inspection_report_id, status, evidence_version, created_at, updated_at)
         VALUES ($1,$2,$3,$4,'pending',$5,$6,$6)`,
        [randomUUID(), actor.tenantId, booking.listing_id, id, booking.listing_version, now],
      );
      await transaction.execute(
        `INSERT INTO homes_inspection_events (id, tenant_id, request_id, booking_id, listing_id, actor_participant_id, actor_role,
          event_type, from_status, to_status, version, source_event_id, trace_id, metadata_json, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,'inspection_agent','inspection_report_submitted',$7,'completed',$8,$9,$10,$11,$12)`,
        [randomUUID(), actor.tenantId, booking.request_id, booking.id, booking.listing_id, actor.participantId ?? "", booking.status,
          (booking.listing_version), sourceEventId, input.traceId, JSON.stringify({ reportId: id, verificationReviewCreated: true }), now],
      );
      return mapReport((await transaction.queryOne<ReportRow>("SELECT * FROM homes_inspection_reports WHERE id = $1", [id]))!);
  });
  });
}

/** The report of a request, for the people allowed to see it. */
export async function getInspectionReport(db: AppDatabase, actor: ResolvedInspectionActor, requestId: string): Promise<InspectionReport | undefined> {
  const request = await db.queryOne<{ requester_participant_id: string; agent_id: string | null }>(
    "SELECT requester_participant_id, agent_id FROM homes_inspection_requests WHERE tenant_id = $1 AND id = $2",
    [actor.tenantId, requestId],
  );
  if (!request) throw inspectionNotFound("That inspection request was not found.");
  const isGuest = !!actor.participantId && request.requester_participant_id === actor.participantId;
  const isAgent = !!actor.agentId && request.agent_id === actor.agentId;
  if (isAgent && !isGuest && !actor.staffRole) await requireActiveInspector(db, actor);
  if (!isGuest && !isAgent && !actor.staffRole) throw inspectionForbidden("You cannot see this inspection report.");
  const row = await db.queryOne<ReportRow>("SELECT * FROM homes_inspection_reports WHERE tenant_id = $1 AND request_id = $2", [actor.tenantId, requestId]);
  return row ? mapReport(row) : undefined;
}

/** The guest rates the agent after the inspection. */
export async function rateInspectionAgent(
  db: AppDatabase,
  actor: ResolvedInspectionActor,
  input: { bookingId: string; rating: number; comment?: string; sourceEventId: string; now?: string },
): Promise<void> {
  requireRole(actor, "homes_user");
  if (!actor.participantId) throw inspectionForbidden("Sign in to rate an inspection.");
  const rating = boundedInteger(input.rating, "Rating", 1, 5);
  const comment = optionalText(input.comment, "Rating comment", 500);
  const now = input.now ?? new Date().toISOString();
  const booking = await db.queryOne<{ id: string; requester_participant_id: string; agent_id: string; status: string }>(
    "SELECT id, requester_participant_id, agent_id, status FROM homes_inspection_bookings WHERE tenant_id = $1 AND id = $2",
    [actor.tenantId, input.bookingId],
  );
  if (!booking) throw inspectionNotFound("That inspection booking was not found.");
  if (booking.requester_participant_id !== actor.participantId) throw inspectionForbidden("Only the guest who booked can rate the agent.");
  if (booking.status !== "completed") throw inspectionConflict("You can rate an agent once the inspection is finished.");
  await db.execute(
    `INSERT INTO homes_inspection_agent_ratings (id, tenant_id, booking_id, agent_id, requester_participant_id, rating, comment, source_event_id, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING`,
    [randomUUID(), actor.tenantId, booking.id, booking.agent_id, actor.participantId, rating, comment ?? null, input.sourceEventId, now],
  );
}

/**
 * Raises a dispute about a finished inspection.
 *
 * The dispute is recorded as a listing report so staff see it in the same
 * place as every other report. It does not undo the inspection on its own.
 */
export async function disputeInspection(
  db: AppDatabase,
  actor: ResolvedInspectionActor,
  input: { bookingId: string; reason: string; details?: string; sourceEventId: string; traceId: string; now?: string },
): Promise<{ reportId: string; status: "open" }> {
  return await inspectionMutation(db, actor, "disputeInspection", input, async (db) => {
    requireRole(actor, "homes_user");
    if (!actor.participantId) throw inspectionForbidden("Sign in to raise a dispute.");
    const now = input.now ?? new Date().toISOString();
    const reason = boundedText(input.reason, "Dispute reason", 120);
    const details = optionalText(input.details, "Dispute details", 2_000);
    const sourceEventId = boundedText(input.sourceEventId, "Source event", 200);
    return await db.transaction(async (transaction) => {
      const booking = await transaction.queryOne<{ id: string; request_id: string; listing_id: string; requester_participant_id: string; status: string }>(
        "SELECT id, request_id, listing_id, requester_participant_id, status FROM homes_inspection_bookings WHERE tenant_id = $1 AND id = $2 FOR UPDATE",
        [actor.tenantId, input.bookingId],
      );
      if (!booking) throw inspectionNotFound("That inspection booking was not found.");
      if (booking.requester_participant_id !== actor.participantId) throw inspectionForbidden("Only the guest who booked can dispute the inspection.");
      if (booking.status !== "completed" && booking.status !== "disputed") throw inspectionConflict("You can dispute a finished inspection.");
      const existing = await transaction.queryOne<{ id: string; status: string }>(
        "SELECT id, status FROM homes_listing_reports WHERE tenant_id = $1 AND listing_id = $2 AND reporter_participant_id = $3 AND source_event_id = $4",
        [actor.tenantId, booking.listing_id, actor.participantId, sourceEventId],
      );
      if (existing) return { reportId: existing.id, status: existing.status as "open" };
      const reportId = randomUUID();
      await transaction.execute(
        `INSERT INTO homes_listing_reports (id, tenant_id, listing_id, reporter_participant_id, reason, details, status, source_event_id, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,'open',$7,$8,$8)`,
        [reportId, actor.tenantId, booking.listing_id, actor.participantId, `inspection_dispute:${reason}`, details ?? null, sourceEventId, now],
      );
      await transaction.execute(
        "UPDATE homes_inspection_bookings SET status = 'disputed', version = version + 1, updated_at = $1 WHERE id = $2",
        [now, booking.id],
      );
      await transaction.execute(
        "UPDATE homes_inspection_requests SET status = 'disputed', version = version + 1, updated_at = $1 WHERE id = $2",
        [now, booking.request_id],
      );
      await transaction.execute(
        `INSERT INTO homes_inspection_events (id, tenant_id, request_id, booking_id, listing_id, actor_participant_id, actor_role,
          event_type, from_status, to_status, version, source_event_id, trace_id, metadata_json, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,'requester','inspection_disputed',$7,'disputed',$8,$9,$10,$11,$12)`,
        [randomUUID(), actor.tenantId, booking.request_id, booking.id, booking.listing_id, actor.participantId, booking.status, 1,
          sourceEventId, input.traceId, JSON.stringify({ reportId }), now],
      );
      return { reportId, status: "open" };
  });
  });
}
