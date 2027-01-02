import { eraseHomesOriginNeoTasks } from "../neo-core/task-privacy";
import { randomUUID } from "node:crypto";

import {
  HOMES_PARTICIPANT_ERASURE_CLASSIFICATION, HOMES_REPORTS_ABOUT_AGENT_INSPECTIONS, PARTICIPANT_ERASURE_JSON_STUB,
  PARTICIPANT_ERASURE_TEXT_PLACEHOLDER, type ParticipantErasureColumns,
} from "../neo-core/data-classification";
import { insertAuditLogAsync } from "../shared/audit";
import { DURABLE_DISPATCH_COMMAND_TYPES } from "../shared/durable-queue";
import type { AppDatabase } from "../shared/db";
import { canonicalParticipantPhoneKeyOf, homesErasurePhoneKey, withCanonicalParticipantLock } from "../shared/identity";
import { withHomesCapabilityDispatchGate } from "../shared/platform/homes-capability-dispatch";

/** The confirmed request that authorizes an erasure. Its ID reaches the restricted redaction routine. */
export type HomesErasureAuthority =
  | { kind: "homes_privacy_request"; requestId: string }
  | { kind: "canonical_privacy_request"; requestId: string };

/** holds: safety reports kept for staff until closed, at most HOMES_ERASURE_HOLD_DAYS (see homes_privacy_erasure_holds). */
export type HomesErasureResult = { searchesDeleted: number; listingsWithdrawn: number; alertsSuppressed: number; holds: number; alreadyErased?: boolean };

/** How long a safety report that was open at erasure keeps its evidence for staff. */
export const HOMES_ERASURE_HOLD_DAYS = 90;

/** What the participant is told when erasure held a safety report. */
export const HOMES_ERASURE_HOLD_RETAINED_RECORD = `A safety report that was still open, and its evidence, are kept for our safety team until the report is closed, at most ${HOMES_ERASURE_HOLD_DAYS} days. Your details are then removed from it.`;

/** Days a released hold row (IDs only) is kept after its expiry, as declared in the data classification. */
export const HOMES_ERASURE_HOLD_RETENTION_DAYS = 1;

/** Audit entities staff write about a participant: their copies keep the wording and lose only the number. */
export const HOMES_STAFF_AUDIT_ENTITY_TYPES = ["homes_listing_report", "homes_access_grant"] as const;

/** Held report and listing IDs: erasure leaves their rows alone, release reaches only them. */
export type HomesErasureHeldRows = { mode: "exclude" | "only"; reports: readonly string[]; listings: readonly string[] };

export function homesErasureMarker(participantId: string): string {
  return `deleted:participant:${participantId}`;
}

/**
 * Erases one Homes participant in a single transaction under the canonical participant lock
 * that credential issuance also takes. It revokes every credential and pending effect, clears
 * personal data, unlinks the canonical user and pseudonymises the phone to a per-participant
 * marker, so the same verified number can enrol again as a new participant. Immutable history
 * is redacted only through the restricted database routine. Repeating it is a no-op.
 */
export async function deleteHomesParticipantData(db: AppDatabase, input: {
  tenantId: string;
  participantId: string;
  actorId: string;
  sourceEventId: string;
  traceId: string;
  authority: HomesErasureAuthority;
  now?: string;
}): Promise<HomesErasureResult> {
  const now = input.now ?? new Date().toISOString();
  const current = await db.queryOne<{ canonical_phone: string }>(
    "SELECT canonical_phone FROM homes_participants WHERE tenant_id = $1 AND id = $2",
    [input.tenantId, input.participantId],
  );
  if (!current) throw new Error("Homes participant was not found in this tenant.");
  const erase = async (transaction: AppDatabase): Promise<HomesErasureResult> => {
    // Introduction dispatch locks the introduction and then both participants. Take the same
    // order here, so an erasure waits for an in-flight send instead of deadlocking with it.
    await transaction.query(
      "SELECT id FROM homes_introductions WHERE tenant_id = $1 AND $2 IN (seeker_participant_id, lister_participant_id) ORDER BY id FOR UPDATE",
      [input.tenantId, input.participantId],
    );
    const participant = await transaction.queryOne<{ id: string; canonical_phone: string; user_id: string | null; erased_at: string | null }>(
      "SELECT id, canonical_phone, user_id, erased_at FROM homes_participants WHERE tenant_id = $1 AND id = $2 FOR UPDATE",
      [input.tenantId, input.participantId],
    );
    if (!participant) throw new Error("Homes participant was not found in this tenant.");
    if (participant.erased_at || participant.canonical_phone.startsWith("deleted:")) {
      return { searchesDeleted: 0, listingsWithdrawn: 0, alertsSuppressed: 0, holds: (await activeHolds(transaction, input.tenantId, participant.id)).reports.length, alreadyErased: true };
    }
    // Capture the canonical link before it is cleared; audit records only this opaque ID.
    const canonicalParticipantId = participant.user_id;
    const phoneKey = canonicalParticipantPhoneKeyOf(participant.canonical_phone);
    // The number pattern and the subject IDs select rows below; neither ever edits text.
    const selectors = phoneKey ? (await transaction.queryOne<{ pattern: string; subjects: string[] }>(
      "SELECT homes_privacy_phone_pattern($3) AS pattern, homes_privacy_subject_ids($1, $2, $3) AS subjects",
      [input.tenantId, participant.id, homesErasurePhoneKey(phoneKey)],
    ))! : undefined;
    // Safety reports still open when the request was made keep their evidence for staff. Held
    // first, so every step below can leave the held rows alone.
    const held = await holdOpenSafetyReports(transaction, { tenantId: input.tenantId, participantId: participant.id, phone: participant.canonical_phone, authority: input.authority, now });
    const revoked = await revokeHomesAccess(transaction, {
      tenantId: input.tenantId, participantId: participant.id, phone: participant.canonical_phone, now,
      pattern: selectors?.pattern, subjects: selectors?.subjects ?? [participant.id], held, canonicalParticipantId,
    });
    await transaction.execute("INSERT INTO homes_media_cleanup (storage_key,tenant_id,media_id,created_at) SELECT storage_key,tenant_id,version,$1 FROM homes_profile_photos WHERE tenant_id=$2 AND participant_id=$3 ON CONFLICT DO NOTHING", [now, input.tenantId, input.participantId]);
    await transaction.execute("DELETE FROM homes_profile_photos WHERE tenant_id=$1 AND participant_id=$2", [input.tenantId, input.participantId]);
    await transaction.execute("DELETE FROM homes_workplaces WHERE tenant_id=$1 AND participant_id=$2", [input.tenantId, input.participantId]);
    await transaction.execute("DELETE FROM homes_workplace_changes WHERE tenant_id=$1 AND participant_id=$2", [input.tenantId, input.participantId]);
    const searches = await transaction.query<{ id: string; version: number; status: string }>(
      "SELECT id, version, status FROM homes_search_subscriptions WHERE tenant_id = $1 AND participant_id = $2 AND status <> 'deleted' FOR UPDATE",
      [input.tenantId, input.participantId],
    );
    for (const search of searches) {
      await transaction.execute(`UPDATE homes_search_subscriptions SET status = 'deleted', hard_requirements=NULL,preferences=NULL, apartment_type = NULL, area_label = NULL,
        reference_latitude = NULL, reference_longitude = NULL, reference_location_source = NULL, reference_location_event_id = NULL,
        max_rent_minor_units = NULL, currency = NULL, max_rent_period = NULL, max_upfront_minor_units = NULL, unresolved_budget_minor_units = NULL, fee_treatment = NULL, move_in_start = NULL,
        move_in_end = NULL, max_distance_km = NULL, desired_travel_minutes = NULL, travel_mode = NULL,
        mobility_preference_confirmed = FALSE, notification_preference = NULL, notification_consent = FALSE,
        notification_consent_at = NULL, notification_consent_event_id = NULL, review_digest = NULL, deleted_at = $1,
        version = version + 1, updated_at = $2 WHERE id = $3`, [now, now, search.id]);
      await transaction.execute(`INSERT INTO homes_search_events (id, tenant_id, subscription_id, participant_id, actor_id, event_type,
        from_status, to_status, subscription_version, source_event_id, trace_id, metadata_json, created_at)
        VALUES ($1,$2,$3,$4,$5,'privacy_search_deleted',$6,'deleted',$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING`, [
        randomUUID(), input.tenantId, search.id, input.participantId, input.actorId, search.status, search.version + 1,
        input.sourceEventId, input.traceId, JSON.stringify({ personalCriteriaCleared: true }), now,
      ]);
    }
    await transaction.execute("DELETE FROM homes_rental_cost_drafts WHERE tenant_id=$1 AND owner_participant_id=$2", [input.tenantId, input.participantId]);
    // The published breakdown holds the lister's charge names, explanations and description.
    // It is cleared, never parsed, so no stored value can stop erasure. Counterparty views read a
    // missing breakdown as costs not itemised; the rent and fee rows stay.
    await transaction.execute("UPDATE homes_listings SET rental_costs_json=NULL WHERE tenant_id=$1 AND owner_participant_id=$2 AND rental_costs_json IS NOT NULL", [input.tenantId, input.participantId]);
    const listings = await transaction.execute(`UPDATE homes_listings SET status = 'withdrawn', latitude = NULL, longitude = NULL,
      location_source = NULL, location_provenance_event_id = NULL, review_digest = NULL, withdrawn_at = $1,
      version = version + 1, updated_at = $2 WHERE tenant_id = $3 AND owner_participant_id = $4 AND status IN ('draft','review','published')`,
    [now, now, input.tenantId, input.participantId]);
    await transaction.execute("UPDATE homes_listing_media SET status = 'removed', removed_at = $1 WHERE tenant_id = $2 AND owner_participant_id = $3 AND status <> 'removed'", [now, input.tenantId, input.participantId]);
    await transaction.execute(`INSERT INTO homes_media_cleanup (storage_key,tenant_id,media_id,created_at)
      SELECT i.storage_key,i.tenant_id,i.media_id,$1 FROM homes_media_images i JOIN homes_listing_media m ON m.id=i.media_id AND m.tenant_id=i.tenant_id
      WHERE i.tenant_id=$2 AND m.owner_participant_id=$3 ON CONFLICT DO NOTHING`, [now, input.tenantId, input.participantId]);
    await transaction.execute(`INSERT INTO homes_media_cleanup (storage_key,tenant_id,media_id,created_at)
      SELECT c.storage_key,c.tenant_id,c.media_id,$1 FROM homes_media_chapters c JOIN homes_listing_media m ON m.id=c.media_id AND m.tenant_id=c.tenant_id
      WHERE c.tenant_id=$2 AND m.owner_participant_id=$3 ON CONFLICT DO NOTHING`, [now, input.tenantId, input.participantId]);
    await transaction.execute('DELETE FROM homes_media_images WHERE tenant_id=$1 AND media_id IN (SELECT id FROM homes_listing_media WHERE tenant_id=$1 AND owner_participant_id=$2)', [input.tenantId, input.participantId]);
    await transaction.execute('DELETE FROM homes_media_chapters WHERE tenant_id=$1 AND media_id IN (SELECT id FROM homes_listing_media WHERE tenant_id=$1 AND owner_participant_id=$2)', [input.tenantId, input.participantId]);
    const alerts = await transaction.execute(`UPDATE homes_match_alerts SET status = 'suppressed', updated_at = $1
      WHERE tenant_id = $2 AND status IN ('pending','reconciling') AND (recipient_participant_id = $3 OR match_id IN (
        SELECT id FROM homes_matches WHERE tenant_id = $2 AND (seeker_participant_id = $3 OR lister_participant_id = $3)
      ))`, [now, input.tenantId, input.participantId]);
    await transaction.execute(`UPDATE homes_matches SET status = 'stale', updated_at = $1 WHERE tenant_id = $2
      AND (seeker_participant_id = $3 OR lister_participant_id = $3) AND status NOT IN ('introduced','stale','expired')`, [now, input.tenantId, input.participantId]);
    await transaction.execute(`UPDATE homes_interests SET status = 'expired', updated_at = $1 WHERE tenant_id = $2
      AND seeker_participant_id = $3 AND status IN ('review','expressed')`, [now, input.tenantId, input.participantId]);
    await transaction.execute(`UPDATE homes_introduction_consents SET status = 'expired', updated_at = $1 WHERE tenant_id = $2
      AND participant_id = $3 AND status IN ('pending','consented')`, [now, input.tenantId, input.participantId]);
    await transaction.execute(`UPDATE homes_access_grants SET status = 'revoked', revoked_at = $1, version = version + 1, updated_at = $2
      WHERE tenant_id = $3 AND participant_id = $4 AND status IN ('pending_review','active')`, [now, now, input.tenantId, input.participantId]);
    await transaction.execute(`UPDATE homes_access_payment_evidence SET evidence_json = '{}', amount_minor_units = NULL, currency = NULL,
      updated_at = $1 WHERE tenant_id = $2 AND participant_id = $3`, [now, input.tenantId, input.participantId]);
    await transaction.execute("UPDATE homes_listing_reports SET details = NULL, updated_at = $1 WHERE tenant_id = $2 AND reporter_participant_id = $3 AND id <> ALL($4::text[])", [now, input.tenantId, input.participantId, held.reports]);
    await transaction.execute("DELETE FROM homes_renter_context WHERE tenant_id=$1 AND participant_id=$2",[input.tenantId,input.participantId]);
    await transaction.execute("DELETE FROM homes_media_dispatches WHERE tenant_id=$1 AND participant_id=$2",[input.tenantId,input.participantId]);
    await transaction.execute("DELETE FROM homes_media_preference WHERE tenant_id=$1 AND participant_id=$2",[input.tenantId,input.participantId]);
    await transaction.execute("DELETE FROM homes_shortlist WHERE tenant_id=$1 AND participant_id=$2",[input.tenantId,input.participantId]);
    await transaction.execute("UPDATE homes_operations_tasks SET status='cancelled',context_json='{}',question='',reply='',version=version+1 WHERE tenant_id=$1 AND participant_id=$2",[input.tenantId,input.participantId]);
    await transaction.execute("UPDATE homes_self_visits SET status='cancelled',slot_at=NULL,preferred_slots='',meeting_details='',meeting_authorized=FALSE,charges_text='Unknown',access_evidence='',outcome='',version=version+1 WHERE tenant_id=$1 AND participant_id=$2",[input.tenantId,input.participantId]);
    await clearHomesJourneyConfirmations(transaction,input.tenantId,input.participantId);
    await transaction.execute("UPDATE homes_visit_reminders SET status='cancelled' WHERE tenant_id=$1 AND participant_id=$2",[input.tenantId,input.participantId]);
    // Conversation identities embed the route and number; owned rows keep only an opaque marker.
    const erasedConversation = `erased:${participant.id}`;
    await transaction.execute("UPDATE homes_listings SET conversation_identity = $1 WHERE tenant_id = $2 AND owner_participant_id = $3", [erasedConversation, input.tenantId, participant.id]);
    await transaction.execute("UPDATE homes_search_subscriptions SET conversation_identity = $1 WHERE tenant_id = $2 AND participant_id = $3", [erasedConversation, input.tenantId, participant.id]);
    await transaction.execute("UPDATE homes_match_alerts SET conversation_identity = $1 WHERE tenant_id = $2 AND recipient_participant_id = $3", [erasedConversation, input.tenantId, participant.id]);
    // Every column the classification registry marks for redaction, in the rows the participant
    // wrote, owns or is a party to.
    const textRedacted = selectors
      ? await replaceClassifiedParticipantText(transaction, { tenantId: input.tenantId, participantId: participant.id, pattern: selectors.pattern, held })
      : {};
    // Erase and unlink first, redact history while the row still proves which number is being
    // redacted, then replace the number. All three commit together or not at all.
    await transaction.execute(
      "UPDATE homes_participants SET user_id = NULL, erased_at = $1, updated_at = $1 WHERE id = $2",
      [now, participant.id],
    );
    if (input.authority.kind === "homes_privacy_request" && canonicalParticipantId) {
      await eraseHomesOriginNeoTasks(transaction, {
        participantId: canonicalParticipantId, homesParticipantId: participant.id,
        requestId: input.authority.requestId, now,
      });
    }
    const redacted = phoneKey
      ? (await transaction.queryOne<{ counts: Record<string, number> | string }>(
        "SELECT homes_privacy_redact_participant_history($1, $2, $3, $4) AS counts",
        [input.tenantId, participant.id, participant.canonical_phone, authorityReference(input.authority)],
      ))?.counts
      : undefined;
    // A closed-beta tester entry for the number keeps its ID, staff actors, outcome and the staff
    // wording of its note and revoke reason; the phone goes, and the number is cut out of the
    // staff text. After the routine, which finds staff actions on the entry through its phone.
    revoked.testers = phoneKey && selectors ? Number((await transaction.execute(
      `UPDATE homes_approved_testers SET phone_number = 'deleted:tester:' || id,
         note = homes_privacy_cut_number(note, $4), revoke_reason = homes_privacy_cut_number(revoke_reason, $4),
         status = 'revoked', revoked_at = COALESCE(revoked_at, $1), version = version + 1, updated_at = $1
       WHERE tenant_id = $2 AND canonical_participant_phone_key(phone_number) = $3`,
      [now, input.tenantId, phoneKey, selectors.pattern],
    )).changes) : 0;
    await transaction.execute(
      "UPDATE homes_participants SET canonical_phone = $1, updated_at = $2 WHERE id = $3",
      [homesErasureMarker(participant.id), now, participant.id],
    );
    await insertAuditLogAsync(transaction, {
      actor: { actorType: "system", actorId: input.actorId.startsWith("participant:") || input.actorId === "privacy-fulfilment" ? input.actorId : "homes-privacy" },
      action: "homes.privacy_deleted",
      entityType: "homes_participant",
      entityId: input.participantId,
      before: { status: "identifiable" },
      after: {
        status: "pseudonymized", canonicalParticipantId, authority: input.authority.kind, searchesDeleted: searches.length,
        listingsWithdrawn: listings.changes, alertsSuppressed: alerts.changes, revoked, textRedacted,
        historyRedacted: typeof redacted === "string" ? JSON.parse(redacted) : redacted ?? {}, reportsHeld: held.reports.length,
      },
    });
    return { searchesDeleted: searches.length, listingsWithdrawn: listings.changes, alertsSuppressed: alerts.changes, holds: held.reports.length };
  };
  return withHomesCapabilityDispatchGate(db, input.tenantId, [input.participantId], async () => canonicalParticipantPhoneKeyOf(current.canonical_phone)
    ? await withCanonicalParticipantLock(db, current.canonical_phone, async (transaction) => await erase(transaction))
    : await db.transaction(erase));
}

const chatSearch = (who: string) => `SELECT 1 FROM homes_search_subscriptions s JOIN homes_search_events e ON e.subscription_id = s.id AND e.tenant_id = s.tenant_id
  JOIN users u ON u.id = e.actor_id WHERE s.tenant_id = p.tenant_id AND s.participant_id = p.id AND e.event_type = 'search_draft_created' AND ${who}`;
/**
 * Participants that hold a home search a user ($1) started in the WhatsApp chat, which does not link them. The first event of that search
 * names the user who sent the signed message. The same number alone is not enough. While one is left, a deletion is not complete.
 */
export const CHAT_HOME_PARTICIPANTS = `FROM homes_participants p WHERE p.erased_at IS NULL AND EXISTS (${chatSearch("u.id = $1")})`;

/**
 * The Homes participants a canonical account deletion concerns: the linked one, and those from the user's WhatsApp chat. Erasure takes a
 * whole participant, so `erasable` is false when another account that is not erased started a search on it, or when it is not linked to
 * this user and is linked to someone else or no longer holds the user's number. Staff separate those first.
 */
export async function homesParticipantsOf(db: AppDatabase, userId: string): Promise<{ id: string; tenant_id: string; linked: boolean; erasable: boolean }[]> {
  return await db.query<{ id: string; tenant_id: string; linked: boolean; erasable: boolean }>(
    `SELECT p.id, p.tenant_id, p.user_id IS NOT DISTINCT FROM $1 AS linked, NOT EXISTS (${chatSearch("u.id <> $1 AND u.identity_state <> 'erased'")}) AND (p.user_id IS NOT DISTINCT FROM $1
       OR (p.user_id IS NULL AND p.canonical_phone = (SELECT phone_number FROM users WHERE id = $1))) AS erasable
     FROM homes_participants p WHERE p.erased_at IS NULL AND (p.user_id = $1 OR p.id IN (SELECT p.id ${CHAT_HOME_PARTICIPANTS}))
     ORDER BY p.user_id NULLS LAST, p.tenant_id, p.id`,
    [userId],
  );
}

/**
 * Erases the Homes participants of a canonical user that are only theirs. `shared` are those left for staff. `holds` counts held safety reports.
 * Erasure needs the user's link and ends it, and a user has one link at a time. So while the linked participant is shared, the others wait too.
 */
export async function eraseHomesParticipants(
  db: AppDatabase,
  input: { userId: string; requestId: string; now: string },
): Promise<{ holds: number; shared: string[] }> {
  const participants = await homesParticipantsOf(db, input.userId);
  const linkTaken = participants.some(({ linked, erasable }) => linked && !erasable);
  let holds = 0;
  for (const participant of participants.filter(({ erasable }) => erasable && !linkTaken)) {
    await db.execute("UPDATE homes_participants SET user_id = $1 WHERE id = $2 AND user_id IS NULL AND erased_at IS NULL", [input.userId, participant.id]);
    holds += (await deleteHomesParticipantData(db, {
      tenantId: participant.tenant_id, participantId: participant.id, actorId: "privacy-fulfilment", sourceEventId: `privacy:${input.requestId}`,
      traceId: `privacy:${input.requestId}`, authority: { kind: "canonical_privacy_request", requestId: input.requestId }, now: input.now,
    })).holds;
  }
  return { holds, shared: participants.filter(({ erasable }) => !erasable).map(({ id }) => id) };
}

function authorityReference(authority: HomesErasureAuthority): string {
  return authority.kind === "homes_privacy_request" ? `homes:${authority.requestId}` : `canonical:${authority.requestId}`;
}

/** Reports the participant filed, that are about its listing, or that dispute its inspection. */
const HOMES_REPORTS_INVOLVING_PARTICIPANT = `reporter_participant_id = $2
  OR listing_id IN (SELECT id FROM homes_listings WHERE tenant_id = $1 AND owner_participant_id = $2)
  OR ${HOMES_REPORTS_ABOUT_AGENT_INSPECTIONS}`;

/** The registry text of a listing, which erasure replaces on the listing even while a report on it is held. */
const HOMES_HELD_LISTING_COLUMNS = (() => {
  const listings = HOMES_PARTICIPANT_ERASURE_CLASSIFICATION.find((entry) => entry.table === "homes_listings")!;
  return participantErasureReplacements(listings.participantErasure).map(([column]) => column);
})();

/**
 * Holds every safety report involving the participant that was open or in review before the
 * authorising request was made, one row per report in homes_privacy_erasure_holds, with the phone
 * release needs and an expiry HOMES_ERASURE_HOLD_DAYS from now. When the participant listed the
 * reported listing, the hold keeps a staff-only copy of the listing's text: erasure replaces it on
 * the listing at once, so no counterparty projection shows it during the hold. The reports are
 * locked, so a staff decision racing erasure either lands first (and the report is not held) or
 * waits and releases the hold. A repeat creates no second hold. Returns the participant's active holds.
 */
async function holdOpenSafetyReports(
  db: AppDatabase,
  input: { tenantId: string; participantId: string; phone: string; authority: HomesErasureAuthority; now: string },
): Promise<HomesErasureHeldRows> {
  const requestedAt = (input.authority.kind === "homes_privacy_request"
    ? await db.queryOne<{ at: string }>("SELECT created_at AS at FROM homes_privacy_requests WHERE id = $1 AND tenant_id = $2", [input.authority.requestId, input.tenantId])
    : await db.queryOne<{ at: string }>("SELECT requested_at AS at FROM privacy_requests WHERE id = $1", [input.authority.requestId]))?.at;
  if (requestedAt) {
    const reports = await db.query<{ id: string; listing_id: string }>(
      `SELECT id, listing_id FROM homes_listing_reports WHERE tenant_id = $1 AND status IN ('open', 'reviewing') AND created_at < $3
         AND (${HOMES_REPORTS_INVOLVING_PARTICIPANT}) ORDER BY id FOR UPDATE`,
      [input.tenantId, input.participantId, requestedAt],
    );
    const expiresAt = new Date(Date.parse(input.now) + HOMES_ERASURE_HOLD_DAYS * 86_400_000).toISOString();
    for (const report of reports) {
      await db.execute(
        `INSERT INTO homes_privacy_erasure_holds (id, tenant_id, participant_id, authority_ref, report_id, listing_id, retained_phone, held_listing_text, status, expires_at, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7,
           (SELECT jsonb_build_object(${HOMES_HELD_LISTING_COLUMNS.map((column) => `'${column}', ${column}`).join(", ")})::text
              FROM homes_listings WHERE tenant_id = $2 AND id = $6 AND owner_participant_id = $3),
           'active', $8, $9)
         ON CONFLICT (tenant_id, participant_id, report_id) WHERE status = 'active' DO NOTHING`,
        [randomUUID(), input.tenantId, input.participantId, authorityReference(input.authority), report.id, report.listing_id, input.phone, expiresAt, input.now],
      );
    }
  }
  return await activeHolds(db, input.tenantId, input.participantId);
}

async function activeHolds(db: AppDatabase, tenantId: string, participantId: string): Promise<HomesErasureHeldRows> {
  const rows = await db.query<{ report_id: string; listing_id: string | null }>(
    "SELECT report_id, listing_id FROM homes_privacy_erasure_holds WHERE tenant_id = $1 AND participant_id = $2 AND status = 'active' ORDER BY report_id",
    [tenantId, participantId],
  );
  return {
    mode: "exclude",
    reports: rows.map((row) => row.report_id),
    listings: [...new Set(rows.flatMap((row) => row.listing_id ? [row.listing_id] : []))],
  };
}

type HomesErasureHoldRow = {
  id: string; tenant_id: string; participant_id: string; authority_ref: string; report_id: string; listing_id: string | null; retained_phone: string | null;
};

/**
 * Ends one erasure hold and runs, on the held rows only, what erasure left for them: the
 * registry text replacement (the number found from the retained phone), the reporter's details,
 * the reporter's evidence for a Homes request, and the audit copies. Then the phone and the listing
 * copy are cleared and the hold is released, in one transaction with the hold locked; releasing a
 * released hold is a no-op. The report is locked first, the order staff decisions and erasure take.
 */
export async function releaseHomesErasureHold(
  db: AppDatabase,
  input: { tenantId: string; holdId: string; reason: "report_closed" | "expired"; actorId?: string; now?: string },
): Promise<boolean> {
  return await db.transaction(async (transaction) => {
    const now = input.now ?? new Date().toISOString();
    const report = await transaction.queryOne<{ report_id: string }>(
      "SELECT report_id FROM homes_privacy_erasure_holds WHERE id = $1 AND tenant_id = $2", [input.holdId, input.tenantId],
    );
    if (!report) return false;
    await transaction.query("SELECT id FROM homes_listing_reports WHERE id = $1 AND tenant_id = $2 FOR UPDATE", [report.report_id, input.tenantId]);
    const hold = await transaction.queryOne<HomesErasureHoldRow>(
      "SELECT * FROM homes_privacy_erasure_holds WHERE id = $1 AND tenant_id = $2 AND status = 'active' FOR UPDATE", [input.holdId, input.tenantId],
    );
    if (!hold) return false;
    // A listing stays held while another open report of the same erasure still holds it.
    const listingStillHeld = !hold.listing_id || Boolean(await transaction.queryOne(
      "SELECT 1 FROM homes_privacy_erasure_holds WHERE tenant_id = $1 AND participant_id = $2 AND listing_id = $3 AND status = 'active' AND id <> $4",
      [hold.tenant_id, hold.participant_id, hold.listing_id, hold.id],
    ));
    const released: HomesErasureHeldRows = { mode: "only", reports: [hold.report_id], listings: listingStillHeld ? [] : [hold.listing_id!] };
    const phoneKey = hold.retained_phone ? canonicalParticipantPhoneKeyOf(hold.retained_phone) : undefined;
    // Without a canonical number erasure replaced no registry text, and neither does release.
    const pattern = phoneKey
      ? (await transaction.queryOne<{ pattern: string }>("SELECT homes_privacy_phone_pattern($1) AS pattern", [homesErasurePhoneKey(phoneKey)]))!.pattern
      : "$^";
    const textRedacted = phoneKey
      ? await replaceClassifiedParticipantText(transaction, { tenantId: hold.tenant_id, participantId: hold.participant_id, pattern, held: released })
      : {};
    const details = await transaction.execute(
      "UPDATE homes_listing_reports SET details = NULL, updated_at = $1 WHERE tenant_id = $2 AND id = $3 AND reporter_participant_id = $4 AND details IS NOT NULL",
      [now, hold.tenant_id, hold.report_id, hold.participant_id],
    );
    const evidence = hold.authority_ref.startsWith("homes:") ? await transaction.execute(
      `DELETE FROM homes_listing_report_evidence WHERE tenant_id = $1 AND report_id IN
         (SELECT id FROM homes_listing_reports WHERE tenant_id = $1 AND id = $2 AND reporter_participant_id = $3)`,
      [hold.tenant_id, hold.report_id, hold.participant_id],
    ) : { changes: 0 };
    const audit = await eraseAuditSnapshots(transaction, { tenantId: hold.tenant_id, participantId: hold.participant_id, pattern, subjects: [], held: released });
    await transaction.execute(
      "UPDATE homes_privacy_erasure_holds SET retained_phone = NULL, held_listing_text = NULL, status = 'released', release_reason = $1, released_at = $2 WHERE id = $3",
      [input.reason, now, hold.id],
    );
    await insertAuditLogAsync(transaction, {
      actor: { actorType: "system", actorId: input.actorId ?? "homes-privacy" },
      action: "homes.privacy_hold_released",
      entityType: "homes_privacy_erasure_hold",
      entityId: hold.id,
      before: { status: "active" },
      // IDs, counts and the reason only: never the phone or any text.
      after: {
        status: "released", reason: input.reason, reportId: hold.report_id, listingId: hold.listing_id, listingReleased: !listingStillHeld,
        textRedacted, detailsCleared: Number(details.changes), evidenceDeleted: Number(evidence.changes), auditSnapshots: audit,
      },
    });
    return true;
  });
}

/** Every digit the erasure number pattern recognises (ASCII, fullwidth, Arabic-Indic, Persian). */
const HELD_NUMBER_DIGITS = /[0-9\uff10-\uff19\u0660-\u0669\u06f0-\u06f9]/g;

/**
 * Staff or system free text with the number of every active erasure hold in the tenant cut out,
 * whatever the text is about. Staff can read a held number in the held report, and what they write
 * goes to append-only history, staged confirmations and idempotency caches that no later erasure
 * scope reaches, so it is cut once at each such write boundary, before it is stored. Any match
 * holds at least 8 recognised digits, so text with fewer is returned as is; otherwise one indexed lookup of
 * the tenant's active holds, and the pattern runs only for holds whose digits the text contains.
 * Once a hold has ended its number is gone and text written after that is kept as written
 * (ENG-PLAN-0088 2.9).
 */
export async function cutHeldNumbersFromStaffText<T extends string | null | undefined>(db: AppDatabase, tenantId: string, text: T): Promise<T> {
  if (!text || (text.match(HELD_NUMBER_DIGITS)?.length ?? 0) < 8) return text;
  return (await db.queryOne<{ text: string }>("SELECT homes_privacy_cut_held_numbers($1, $2) AS text", [tenantId, text]))!.text as T;
}

/** Releases a report's active holds when staff close it. Call inside the decision's transaction. */
export async function releaseHomesErasureHoldsForReport(
  db: AppDatabase,
  input: { tenantId: string; reportId: string; actorId: string; now: string },
): Promise<number> {
  const holds = await db.query<{ id: string }>(
    "SELECT id FROM homes_privacy_erasure_holds WHERE tenant_id = $1 AND report_id = $2 AND status = 'active' ORDER BY id", [input.tenantId, input.reportId],
  );
  let released = 0;
  for (const hold of holds) {
    if (await releaseHomesErasureHold(db, { tenantId: input.tenantId, holdId: hold.id, reason: "report_closed", actorId: input.actorId, now: input.now })) released += 1;
  }
  return released;
}

/** How often the worker runs the expiry sweep; a hold later than this past its expiry is overdue. */
export const HOMES_ERASURE_HOLD_SWEEP_INTERVAL_MS = 60 * 60_000;

/** overdue: active holds past expires_at by more than one sweep interval (count, and up to 20 IDs). */
export type HomesErasureHoldSweep = {
  released: number; purged: number; failed: Array<{ holdId: string; error: string }>; overdue: { count: number; holdIds: string[] };
};

/**
 * The hourly worker sweep. Releases every hold whose expiry has passed, each in its own
 * transaction, batch after batch until a batch comes back short. A release that fails is rolled
 * back, reported by hold ID and SQLSTATE (or error name; never the message, phone or any text), and skipped for the
 * rest of this run, so one bad hold cannot keep the others past their expiry. Then it purges
 * released rows, which hold IDs only, HOMES_ERASURE_HOLD_RETENTION_DAYS after their expiry, and
 * reports holds still active more than one sweep interval past their expiry, by ID only.
 */
export async function releaseExpiredHomesErasureHolds(db: AppDatabase, now: string = new Date().toISOString(), batchSize = 100): Promise<HomesErasureHoldSweep> {
  const failed: HomesErasureHoldSweep["failed"] = [];
  const skipped: string[] = [];
  let released = 0;
  for (;;) {
    const holds = await db.query<{ id: string; tenant_id: string }>(
      "SELECT id, tenant_id FROM homes_privacy_erasure_holds WHERE status = 'active' AND expires_at <= $1 AND id <> ALL($2::text[]) ORDER BY expires_at, id LIMIT $3",
      [now, skipped, batchSize],
    );
    for (const hold of holds) {
      try {
        if (await releaseHomesErasureHold(db, { tenantId: hold.tenant_id, holdId: hold.id, reason: "expired", now })) released += 1;
        else skipped.push(hold.id);
      } catch (error) {
        skipped.push(hold.id);
        // The SQLSTATE or error name only: a message can quote stored values.
        const code = (error as { code?: unknown } | undefined)?.code;
        failed.push({ holdId: hold.id, error: typeof code === "string" ? code : error instanceof Error ? error.name : "UnknownError" });
      }
    }
    if (holds.length < batchSize) break;
  }
  const purgeBefore = new Date(Date.parse(now) - HOMES_ERASURE_HOLD_RETENTION_DAYS * 86_400_000).toISOString();
  const purged = Number((await db.execute("DELETE FROM homes_privacy_erasure_holds WHERE status = 'released' AND expires_at <= $1", [purgeBefore])).changes);
  const overdueBefore = new Date(Date.parse(now) - HOMES_ERASURE_HOLD_SWEEP_INTERVAL_MS).toISOString();
  const overdue = await db.query<{ id: string; count: string | number }>(
    "SELECT id, COUNT(*) OVER () AS count FROM homes_privacy_erasure_holds WHERE status = 'active' AND expires_at < $1 ORDER BY expires_at, id LIMIT 20",
    [overdueBefore],
  );
  return { released, purged, failed, overdue: { count: Number(overdue[0]?.count ?? 0), holdIds: overdue.map((row) => row.id) } };
}

/** The audit snapshot value with the erased number ($1) cut out, or the stub ($2) when the cut is not JSON. */
function numberCutSnapshot(column: string): string {
  const cut = `homes_privacy_cut_number(${column}, $1)`;
  return `${column} = CASE WHEN ${column} ~ $1 THEN CASE WHEN pg_input_is_valid(${cut}, 'jsonb') THEN ${cut} ELSE $2 END ELSE ${column} END`;
}

/**
 * Audit snapshots. The participant's own subjects (HOMES_ERASURE_AUDIT_ENTITY_TYPES) become the
 * stub. Staff entities about it (reports by, on or about it; its access grants) keep their
 * wording: only the number is cut out, and a snapshot the cut would leave invalid becomes the
 * stub. Actor, action, entity, time and IP stay: Homes never records a participant's IP, so any
 * IP on these rows is the staff member's. In "exclude" mode held reports and listings are left
 * alone; in "only" mode (release) only they are reached.
 */
async function eraseAuditSnapshots(
  db: AppDatabase,
  input: { tenantId: string; participantId: string; pattern: string; subjects: readonly string[]; held: HomesErasureHeldRows },
): Promise<number> {
  const { tenantId, participantId, pattern, held } = input;
  const stub = async (where: string, params: unknown[]) => Number((await db.execute(
    `UPDATE audit_logs SET before_snapshot = CASE WHEN before_snapshot IS NULL THEN NULL ELSE $1 END,
       after_snapshot = CASE WHEN after_snapshot IS NULL THEN NULL ELSE $1 END
     WHERE (before_snapshot IS DISTINCT FROM $1 AND before_snapshot IS NOT NULL OR after_snapshot IS DISTINCT FROM $1 AND after_snapshot IS NOT NULL)
       AND ${where}`,
    [PARTICIPANT_ERASURE_JSON_STUB, ...params],
  )).changes);
  // The entity IDs are resolved first, so the audit rows are found through the (entity_type,
  // entity_id) index and the number pattern runs only over the participant's few rows.
  const cutNumber = async (entityType: string, ids: readonly string[]) => ids.length === 0 ? 0 : Number((await db.execute(
    `UPDATE audit_logs SET ${numberCutSnapshot("before_snapshot")}, ${numberCutSnapshot("after_snapshot")}
     WHERE entity_type = $3 AND entity_id = ANY($4::text[]) AND (before_snapshot ~ $1 OR after_snapshot ~ $1)`,
    [pattern, PARTICIPANT_ERASURE_JSON_STUB, entityType, ids],
  )).changes);
  if (held.mode === "only") {
    return (held.listings.length === 0 ? 0 : await stub(
      "entity_type = 'homes_listing' AND entity_id = ANY($2::text[]) AND entity_id IN (SELECT id FROM homes_listings WHERE tenant_id = $3 AND owner_participant_id = $4)",
      [held.listings, tenantId, participantId],
    )) + await cutNumber("homes_listing_report", held.reports);
  }
  const reports = (await db.query<{ id: string }>(
    `SELECT id FROM homes_listing_reports WHERE tenant_id = $1 AND (${HOMES_REPORTS_INVOLVING_PARTICIPANT}) AND id <> ALL($3::text[])`,
    [tenantId, participantId, held.reports],
  )).map((row) => row.id);
  const grants = (await db.query<{ id: string }>("SELECT id FROM homes_access_grants WHERE tenant_id = $1 AND participant_id = $2", [tenantId, participantId])).map((row) => row.id);
  return await stub(
    "entity_type = ANY($2::text[]) AND entity_id = ANY($3::text[]) AND NOT (entity_type = 'homes_listing' AND entity_id = ANY($4::text[]))",
    [HOMES_ERASURE_AUDIT_ENTITY_TYPES, input.subjects, held.listings],
  ) + await cutNumber("homes_listing_report", reports) + await cutNumber("homes_access_grant", grants);
}

/**
 * Non-skippable loss of access: sessions on every device, challenges for the number, push
 * registrations in every state, staff proof, identity checks, inspection bank and
 * application data, introduction disclosure, and queued Homes work bound to the number.
 */
async function revokeHomesAccess(
  db: AppDatabase,
  input: {
    tenantId: string; participantId: string; phone: string; now: string; pattern?: string; subjects: string[];
    held: HomesErasureHeldRows; canonicalParticipantId: string | null;
  },
): Promise<Record<string, number>> {
  const { tenantId, participantId, phone, now, subjects } = input;
  // Without a canonical number there is nothing to match: this pattern matches no text.
  const pattern = input.pattern ?? "$^";
  const key = canonicalParticipantPhoneKeyOf(phone) ?? phone;
  const count = async (sql: string, params: unknown[]) => Number((await db.execute(sql, params)).changes);
  const counts: Record<string, number> = {};
  const digits = homesErasurePhoneKey(key).replace(/^\+/, "");
  // Queue work first, while the challenge rows that bind auth sends still exist. Homes
  // conversation keys are `<route>:<number>`; they are read from the keys themselves, never
  // from payloads, which another fulfilment step may already have blanked.
  const keys = (await db.query<{ conversation_key: string }>(
    `SELECT conversation_key FROM inbox_events
     WHERE domain = 'homes' AND tenant_id = $1 AND privacy_erased_at IS NULL AND strpos(conversation_key, $3) > 0
       AND canonical_participant_phone_key(regexp_replace(conversation_key, '^.*:', '')) = $2
     UNION
     SELECT aggregate_id FROM outbox_commands
     WHERE domain = 'homes' AND tenant_id = $1 AND aggregate_type = 'conversation' AND privacy_erased_at IS NULL AND strpos(aggregate_id, $3) > 0
       AND canonical_participant_phone_key(regexp_replace(aggregate_id, '^.*:', '')) = $2`,
    [tenantId, key, digits],
  )).map((row) => row.conversation_key);
  counts.outboxCommands = await count(
    `UPDATE outbox_commands SET privacy_erased_at = $1, canonical_payload_json = '{}', response_json = NULL, error_message = NULL,
       provider_reference = NULL, lease_owner = NULL, lease_expires_at = NULL,
       aggregate_id = 'erased:' || id, trace_id = '[erased]',
       status = CASE WHEN status IN ('pending', 'retry', 'processing') THEN 'cancelled' ELSE status END,
       error_type = CASE WHEN status = 'processing' THEN 'privacy_erased_in_flight'
         WHEN status IN ('pending', 'retry') THEN 'privacy_erased' ELSE error_type END, updated_at = $1
     WHERE domain = 'homes' AND tenant_id = $2 AND NOT (command_type = ANY($7::text[])) AND privacy_erased_at IS NULL AND (
       aggregate_id = ANY($3::text[])
       OR (aggregate_type = 'homes_auth_challenge' AND aggregate_id IN (
         SELECT id FROM homes_mobile_auth_challenges WHERE tenant_id = $2 AND canonical_participant_phone_key(canonical_phone) = $5))
       -- Homes notifications are filed under their match or search, not the conversation key: any
       -- that names the participant or carries the number, and every undelivered introduction
       -- that would disclose either side of one of the participant's introductions.
       -- The payload is compact JSON the server wrote (enqueueOutboxCommand); it is matched as text
       -- and never cast, so no payload can make erasure fail.
       OR (command_type = 'domain_notification' AND (
         strpos(canonical_payload_json, '"recipientParticipantId":"' || $6 || '"') > 0
         OR strpos(canonical_payload_json, '"seekerParticipantId":"' || $6 || '"') > 0
         OR strpos(canonical_payload_json, '"listerParticipantId":"' || $6 || '"') > 0
         OR canonical_payload_json ~ $4
         OR (status IN ('pending', 'retry', 'processing', 'reconciling') AND strpos(canonical_payload_json, '"kind":"introduction"') > 0
           AND EXISTS (SELECT 1 FROM homes_introductions introduction WHERE introduction.tenant_id = $2
             AND $6 IN (introduction.seeker_participant_id, introduction.lister_participant_id)
             AND strpos(canonical_payload_json, '"introductionId":"' || introduction.id || '"') > 0)))))`,
    [now, tenantId, keys, pattern, key, participantId, DURABLE_DISPATCH_COMMAND_TYPES],
  );
  if (keys.length > 0) await db.execute("DELETE FROM outbox_aggregate_sequences WHERE aggregate_id = ANY($1::text[])", [keys]);
  counts.inboxEvents = await count(
    `UPDATE inbox_events SET privacy_erased_at = $1, conversation_key = 'erased:' || id, payload_json = '{}', result_json = NULL,
       error_message = NULL, write_eligible = 0, lease_owner = NULL, lease_expires_at = NULL, trace_id = '[erased]',
       status = CASE WHEN status IN ('completed', 'dead_letter') THEN status ELSE 'dead_letter' END,
       error_type = CASE WHEN status IN ('completed', 'dead_letter') THEN error_type ELSE 'privacy_erased' END, updated_at = $1
     WHERE domain = 'homes' AND tenant_id = $2 AND privacy_erased_at IS NULL AND conversation_key = ANY($3::text[])`,
    [now, tenantId, keys],
  );
  // Reviewed WhatsApp, app and staff actions keep their outcome, not the person. One the
  // participant acted in, or whose actor or session names the number, loses actor, session,
  // payload, result and summary. Elsewhere a payload, summary or result naming the number does the
  // same, except on one of the participant's subjects, handled next.
  const participantActed = "(actor_id IN ($4, $5, 'participant:' || $5) OR COALESCE(actor_id, '') ~ $3 OR COALESCE(session_id, '') ~ $3)";
  const capabilityApprovals = await db.query<{ id: string; subject_id: string }>(
    `SELECT id, subject_id FROM platform_pending_confirmations WHERE tenant_id = $1 AND domain = 'homes'
       AND subject_type = 'homes_provider_capability' AND actor_id NOT LIKE 'deleted:%'
       AND (actor_id IN ($3, $4, 'participant:' || $4, $6) OR actor_id ~ $2 OR session_id ~ $2
         OR subject_id = ANY($5::text[]) OR subject_id = $4 OR canonical_payload_json ~ $2
         OR displayed_summary ~ $2 OR COALESCE(result_json, '') ~ $2)
       ORDER BY id FOR UPDATE`,
    [tenantId, pattern, phone, participantId, subjects, input.canonicalParticipantId],
  );
  const capabilityApprovalIds = capabilityApprovals.map(({ id }) => id);
  if (capabilityApprovals.length > 0) {
    const commands = await db.query<{ id: string }>(
      `SELECT id FROM outbox_commands WHERE tenant_id = $1 AND domain = 'homes' AND command_type = ANY($3::text[])
        AND action_id = ANY($2::text[]) AND privacy_erased_at IS NULL ORDER BY id FOR UPDATE`,
      [tenantId, capabilityApprovalIds, DURABLE_DISPATCH_COMMAND_TYPES],
    );
    const commandIds = commands.map(({ id }) => id);
    counts.outboxCommands += await count(
      `UPDATE outbox_commands SET privacy_erased_at = $1, canonical_payload_json = '{}',
         response_json = CASE
           WHEN (status = 'reconciling' OR (status = 'processing' AND response_json::jsonb ->> 'dispatchState' = 'started'))
             THEN '{"dispatchState":"started","outcome":"unknown"}'
           WHEN status = 'completed' THEN '{"dispatchState":"started","outcome":"settled"}'
           ELSE NULL END,
         status = CASE WHEN (status = 'reconciling' OR (status = 'processing' AND response_json::jsonb ->> 'dispatchState' = 'started'))
             THEN 'reconciling' WHEN status IN ('pending', 'retry', 'processing') THEN 'cancelled' ELSE status END,
         reconciliation_status = CASE
           WHEN (status = 'reconciling' OR (status = 'processing' AND response_json::jsonb ->> 'dispatchState' = 'started'))
             THEN 'pending' ELSE reconciliation_status END,
         error_type = CASE WHEN (status = 'reconciling' OR (status = 'processing' AND response_json::jsonb ->> 'dispatchState' = 'started'))
           THEN 'ErasedDispatchNeedsReview' ELSE error_type END,
         provider_reference = NULL, provider = '[erased]', action_id = NULL, error_message = NULL,
         lease_owner = NULL, lease_expires_at = NULL, aggregate_id = 'erased:' || id, trace_id = 'erased:' || id,
         idempotency_key = 'erased:' || id, updated_at = $1
       WHERE tenant_id = $2 AND domain = 'homes' AND command_type = ANY($4::text[])
         AND id = ANY($3::text[]) AND privacy_erased_at IS NULL`,
      [now, tenantId, commandIds, DURABLE_DISPATCH_COMMAND_TYPES],
    );
    await db.execute(
      `DELETE FROM outbox_aggregate_sequences sequence
       WHERE sequence.aggregate_type = ANY($2::text[]) AND sequence.aggregate_id = ANY($1::text[])
         AND NOT EXISTS (SELECT 1 FROM outbox_commands command WHERE command.aggregate_type = sequence.aggregate_type
           AND command.aggregate_id = sequence.aggregate_id AND command.privacy_erased_at IS NULL)`,
      [capabilityApprovals.map(({ subject_id }) => subject_id), DURABLE_DISPATCH_COMMAND_TYPES],
    );
  }
  counts.confirmations = await count(
    `UPDATE platform_pending_confirmations SET canonical_payload_json = '{}', displayed_summary = 'Homes personal data deleted',
       actor_id = 'deleted:' || id, session_id = 'deleted:' || id, result_json = NULL, confirmation_event_id = NULL,
       idempotency_key = CASE WHEN idempotency_key ~ $3 THEN 'deleted:' || id ELSE idempotency_key END,
       status = CASE WHEN status IN ('awaiting_confirmation', 'executing') THEN 'invalidated' ELSE status END, updated_at = $1
     WHERE tenant_id = $2 AND domain = 'homes' AND actor_id NOT LIKE 'deleted:%' AND (${participantActed}
       OR (NOT COALESCE(subject_id = ANY($6::text[]), FALSE)
         AND (canonical_payload_json ~ $3 OR displayed_summary ~ $3 OR COALESCE(result_json, '') ~ $3)))`,
    [now, tenantId, pattern, phone, participantId, subjects],
  );
  if (capabilityApprovals.length > 0) {
    await db.execute(
      `UPDATE platform_pending_confirmations SET canonical_payload_json = '{}', result_json = NULL,
         displayed_summary = 'Homes personal data deleted', actor_id = 'deleted:' || id, subject_id = 'deleted:' || id,
         session_id = 'deleted:' || id, idempotency_key = 'deleted:' || id, confirmation_event_id = NULL,
         confirmation_digest = NULL, payload_digest = 'deleted:' || id, updated_at = $1,
         status = CASE WHEN status IN ('awaiting_confirmation', 'executing') THEN 'invalidated' ELSE status END
       WHERE tenant_id = $2 AND domain = 'homes' AND id = ANY($3::text[])`, [now, tenantId, capabilityApprovalIds],
    );
  }
  // A staff or system action on one of the participant's subjects keeps who did it, its session,
  // status and confirmation event. Its shown summary and payload are generated from the subject
  // (an agent registration copies the whole profile), so they are the participant's and go whole,
  // as before; a result or key that names the number becomes the stub. An open action can no
  // longer run.
  counts.staffConfirmations = await count(
    `UPDATE platform_pending_confirmations SET canonical_payload_json = '{}', displayed_summary = 'Homes personal data deleted',
       result_json = CASE WHEN result_json ~ $3 THEN $7 ELSE result_json END,
       idempotency_key = CASE WHEN idempotency_key ~ $3 THEN 'deleted:' || id ELSE idempotency_key END,
       status = CASE WHEN status IN ('awaiting_confirmation', 'executing') THEN 'invalidated' ELSE status END, updated_at = $1
     WHERE tenant_id = $2 AND domain = 'homes' AND actor_id NOT LIKE 'deleted:%' AND subject_id = ANY($6::text[]) AND NOT ${participantActed}
       AND (displayed_summary <> 'Homes personal data deleted' OR canonical_payload_json <> '{}' OR COALESCE(result_json, '') ~ $3 OR idempotency_key ~ $3)`,
    [now, tenantId, pattern, phone, participantId, subjects, PARTICIPANT_ERASURE_JSON_STUB],
  );
  // Checkout audits hold amounts and opaque IDs only and are kept.
  counts.auditSnapshots = await eraseAuditSnapshots(db, { tenantId, participantId, pattern, subjects, held: input.held });
  counts.sessions = await count("DELETE FROM homes_mobile_sessions WHERE tenant_id = $1 AND participant_id = $2", [tenantId, participantId]);
  counts.challenges = await count(
    "DELETE FROM homes_mobile_auth_challenges WHERE tenant_id = $1 AND canonical_participant_phone_key(canonical_phone) = $2",
    [tenantId, key],
  );
  counts.deviceTokens = await count("DELETE FROM homes_mobile_device_tokens WHERE tenant_id = $1 AND participant_id = $2", [tenantId, participantId]);
  counts.notifications = await count("DELETE FROM homes_mobile_notifications WHERE tenant_id = $1 AND participant_id = $2", [tenantId, participantId]);
  await db.execute("DELETE FROM homes_mobile_notification_preferences WHERE tenant_id = $1 AND participant_id = $2", [tenantId, participantId]);
  counts.staffAuthorizations = await count("DELETE FROM homes_staff_authorizations WHERE tenant_id = $1 AND participant_id = $2", [tenantId, participantId]);
  counts.identityChecks = await count("DELETE FROM homes_identity_checks WHERE tenant_id = $1 AND participant_id = $2", [tenantId, participantId]);
  counts.inspectionApplications = await count(
    `UPDATE homes_inspection_applications SET display_name = '[erased]', experience = '[erased]', review_reference = NULL, updated_at = $1
     WHERE tenant_id = $2 AND participant_id = $3 AND display_name <> '[erased]'`,
    [now, tenantId, participantId],
  );
  // An open checkout cannot be paid once its owner is erased, and a paid one that never became a
  // pass is held for staff refund review: the owner can no longer activate it. One statement, so
  // a payment write racing it is re-read after it commits. No refund is sent here.
  const closedCheckouts = await db.query<{ id: string; failure_code: string; amount_minor_units: number | string; currency: string }>(
    `UPDATE homes_access_checkouts SET status = 'failed',
       failure_code = CASE WHEN status = 'paid' THEN 'refund_review' ELSE 'privacy_erased' END,
       provider_checkout_url = NULL, updated_at = $1, version = version + 1
     WHERE tenant_id = $2 AND participant_id = $3 AND (status IN ('pending', 'awaiting_payment') OR (status = 'paid' AND grant_id IS NULL))
     RETURNING id, failure_code, amount_minor_units, currency`,
    [now, tenantId, participantId],
  );
  counts.checkoutsClosed = closedCheckouts.length;
  for (const checkout of closedCheckouts.filter((row) => row.failure_code === "refund_review")) {
    await insertAuditLogAsync(db, {
      actor: { actorType: "system", actorId: "homes-privacy" },
      action: "homes_access.checkout_refund_review",
      entityType: "homes_access_checkout",
      entityId: checkout.id,
      before: { status: "paid" },
      after: { status: "failed", failureCode: "refund_review", reason: "paid_before_privacy_erasure", amountMinorUnits: Number(checkout.amount_minor_units), currency: checkout.currency },
    });
  }
  await db.execute("DELETE FROM homes_inspection_provider_preferences WHERE tenant_id = $1 AND participant_id = $2", [tenantId, participantId]);
  // Bank events reference their destinations, so a destination stays as a cleared, unusable row.
  counts.paymentDestinations = await count(
    `UPDATE homes_inspection_payment_destinations SET bank_code = '', bank_name = '', account_number_encrypted = '', account_last4 = '0000',
       account_name = '', status = 'removed', version = version + 1, updated_at = $1
     WHERE tenant_id = $2 AND participant_id = $3 AND account_number_encrypted <> ''`,
    [now, tenantId, participantId],
  );
  await db.execute(
    "UPDATE homes_inspection_arrangements SET access_note = '', updated_at = $1 WHERE tenant_id = $2 AND access_note <> '' AND listing_id IN (SELECT id FROM homes_listings WHERE tenant_id = $2 AND owner_participant_id = $3)",
    [now, tenantId, participantId],
  );
  await db.execute(
    "UPDATE homes_inspection_agents SET status = 'retired', display_name = '[erased]', updated_at = $1 WHERE tenant_id = $2 AND participant_id = $3",
    [now, tenantId, participantId],
  );
  counts.introductionsRevoked = await count(
    `UPDATE homes_introductions SET disclosure_revoked_at = $1
     WHERE tenant_id = $2 AND disclosure_revoked_at IS NULL AND $3 IN (seeker_participant_id, lister_participant_id)`,
    [now, tenantId, participantId],
  );
  await db.execute("DELETE FROM homes_mobile_privacy_settings WHERE tenant_id = $1 AND participant_id = $2", [tenantId, participantId]);
  return counts;
}

/** Audit entity types whose rows are the participant's own subjects (see homes_privacy_subject_ids). */
const HOMES_ERASURE_AUDIT_ENTITY_TYPES = ["homes_participant", "homes_inspection_agent", "homes_inspection_request", "homes_approved_tester", "homes_listing"];

/** Each redacted column of a registry entry with the fixed SQL value that replaces it whole. */
export function participantErasureReplacements(columns: ParticipantErasureColumns): Array<[string, string]> {
  return [
    ...(columns.redact ?? []).map((column): [string, string] => [column, `'${PARTICIPANT_ERASURE_TEXT_PLACEHOLDER}'`]),
    // The row id keeps a replaced value unique under the column's UNIQUE constraint.
    ...(columns.redactDistinct ?? []).map((column): [string, string] => [column, `'${PARTICIPANT_ERASURE_TEXT_PLACEHOLDER} #' || id`]),
    ...(columns.redactJson ?? []).map((column): [string, string] => [column, `'${PARTICIPANT_ERASURE_JSON_STUB}'`]),
  ];
}

/**
 * Replaces the values HOMES_PARTICIPANT_ERASURE_CLASSIFICATION marks for redaction:
 * - in rows the owner conditions select, every non-empty redact, redactDistinct and redactJson
 *   value the participant wrote, whole;
 * - in those rows' writtenByOthers columns, and in rows the party conditions select, only each
 *   value that itself names the number, whole. The row's other values belong to someone else and stay.
 * - in staffText columns, wherever they are reached, only the number itself: staff and system text
 *   keeps its wording and the number becomes "[number removed]".
 * Each owner or party condition is one indexed lookup, so the number pattern only runs over rows
 * already found that way. Whole values are never parsed; the in-text cut is homes_privacy_cut_number,
 * a plain regular expression replacement that falls back to the whole placeholder if any match is
 * left, so no stored value can make erasure fail and a cut value never matches again. With held rows, "exclude"
 * leaves the participant-written text of held reports and listings (registry heldBy) alone, and
 * "only" reaches just them. Staff text is never held: its number is cut in held rows too. Returns the rows changed per table.
 */
export async function replaceClassifiedParticipantText(
  db: AppDatabase,
  input: { tenantId: string; participantId: string; pattern: string; held?: HomesErasureHeldRows },
): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const { table, participantErasure: columns } of HOMES_PARTICIPANT_ERASURE_CLASSIFICATION) {
    const replacements = participantErasureReplacements(columns);
    if (replacements.length === 0) continue;
    if (!columns.owner?.length) throw new Error(`${table} has redacted columns but no owner condition.`);
    const others = new Set(columns.writtenByOthers ?? []);
    for (const column of others) {
      if (!replacements.some(([name]) => name === column)) throw new Error(`${table}.${column} is writtenByOthers but not redacted.`);
    }
    const staff = new Set(columns.staffText ?? []);
    for (const column of staff) if (!others.has(column)) throw new Error(`${table}.${column} is staffText but not writtenByOthers.`);
    // The held rows of this table, if any: [column, IDs].
    const heldBy = typeof columns.heldBy === "object" ? columns.heldBy : undefined;
    const heldRows = heldBy && input.held
      ? ("report" in heldBy ? [heldBy.report, input.held.reports] as const : [heldBy.listing, input.held.listings] as const)
      : undefined;
    if (input.held?.mode === "only" && !heldRows?.[1].length) continue;
    // A whole value, or the value only where it names the number ($3). The placeholders, the stub
    // and a cut value never match the pattern, so a replaced value is not selected again.
    type Part = { set: string; pending: string; usesPattern: boolean; staff: boolean };
    const whole = ([column, value]: [string, string]): Part => ({
      set: `${column} = CASE WHEN ${column} IS NULL OR ${column} = '' THEN ${column} ELSE ${value} END`,
      pending: `(${column} <> '' AND ${column} IS DISTINCT FROM ${value})`, usesPattern: false, staff: false,
    });
    const named = ([column, value]: [string, string]): Part => ({
      set: `${column} = CASE WHEN ${column} ~ $3 THEN ${value} ELSE ${column} END`,
      pending: `${column} ~ $3`, usesPattern: true, staff: false,
    });
    const cut = ([column]: [string, string]): Part => ({
      set: `${column} = homes_privacy_cut_number(${column}, $3)`,
      pending: `${column} ~ $3`, usesPattern: true, staff: true,
    });
    const held = heldRows && heldRows[1].length > 0 ? heldRows : undefined;
    // Staff text is never held: it loses only the number in held rows too (a held dispute's staff
    // follow-up is shown to the renter and the agent). Participant text in held rows waits for release.
    const statement = async (condition: string, parts: Part[]) => {
      const groups: Array<[Part[], "" | "only" | "exclude"]> = !held ? [[parts, ""]]
        : input.held!.mode === "only" ? [[parts, "only"]]
        : [[parts, "exclude"], [parts.filter((part) => part.staff), "only"]];
      let rows = 0;
      for (const [group, filter] of groups) {
        if (group.length === 0) continue;
        const params: unknown[] = group.some((part) => part.usesPattern) ? [input.tenantId, input.participantId, input.pattern] : [input.tenantId, input.participantId];
        let heldCondition = "";
        if (held && filter) {
          params.push(held[1]);
          const matches = `${held[0]} = ANY($${params.length}::text[])`;
          heldCondition = filter === "only" ? ` AND ${matches}` : ` AND NOT COALESCE(${matches}, FALSE)`;
        }
        rows += Number((await db.execute(
          `UPDATE ${table} SET ${group.map((part) => part.set).join(", ")} WHERE tenant_id = $1 AND (${condition})${heldCondition} AND (${group.map((part) => part.pending).join(" OR ")})`,
          params,
        )).changes);
      }
      return rows;
    };
    let changed = 0;
    const ownerParts = replacements.map((replacement) => staff.has(replacement[0]) ? cut(replacement) : others.has(replacement[0]) ? named(replacement) : whole(replacement));
    const partyParts = replacements.map((replacement) => staff.has(replacement[0]) ? cut(replacement) : named(replacement));
    for (const condition of columns.owner) changed += await statement(condition, ownerParts);
    for (const condition of columns.party ?? []) changed += await statement(condition, partyParts);
    if (changed > 0) counts[table] = changed;
  }
  return counts;
}

export async function clearHomesJourneyConfirmations(db:AppDatabase,tenantId:string,participantId:string,subscriptionId?:string):Promise<void>{
  await db.execute(`UPDATE platform_pending_confirmations SET canonical_payload_json='{}',displayed_summary='Homes personal data deleted',actor_id='deleted:' || id,session_id='deleted:' || id,result_json=NULL,confirmation_event_id=NULL,status='invalidated',updated_at=$1
    WHERE tenant_id=$2 AND domain='homes' AND (
      (action_type='accept_self_visit' AND subject_id IN (SELECT v.id FROM homes_self_visits v JOIN homes_matches m ON m.id=v.match_id AND m.tenant_id=v.tenant_id WHERE v.tenant_id=$2 AND v.participant_id=$3 AND ($4::text IS NULL OR m.subscription_id=$4)))
      OR ($4::text IS NULL AND action_type IN ('permit_matched_media','permit_matched_videos') AND subject_id IN (SELECT id FROM homes_listings WHERE tenant_id=$2 AND owner_participant_id=$3)))`,[new Date().toISOString(),tenantId,participantId,subscriptionId??null]);
}
