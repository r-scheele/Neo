import { randomUUID } from "node:crypto";

import {
  HOMES_PARTICIPANT_ERASURE_CLASSIFICATION, HOMES_REPORTS_ABOUT_AGENT_INSPECTIONS, PARTICIPANT_ERASURE_JSON_STUB, PARTICIPANT_ERASURE_TEXT_PLACEHOLDER,
  type ParticipantErasureColumns,
} from "../neo-core/data-classification";
import { insertAuditLogAsync } from "../shared/audit";
import type { AppDatabase } from "../shared/db";
import { canonicalParticipantPhoneKeyOf, withCanonicalParticipantLock } from "../shared/identity";

/** The confirmed request that authorizes an erasure. Its ID reaches the restricted redaction routine. */
export type HomesErasureAuthority =
  | { kind: "homes_privacy_request"; requestId: string }
  | { kind: "canonical_privacy_request"; requestId: string };

export type HomesErasureResult = { searchesDeleted: number; listingsWithdrawn: number; alertsSuppressed: number; alreadyErased?: boolean };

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
      return { searchesDeleted: 0, listingsWithdrawn: 0, alertsSuppressed: 0, alreadyErased: true };
    }
    // Capture the canonical link before it is cleared; audit records only this opaque ID.
    const canonicalParticipantId = participant.user_id;
    const phoneKey = canonicalParticipantPhoneKeyOf(participant.canonical_phone);
    // The number pattern and the subject IDs select rows below; neither ever edits text.
    const selectors = phoneKey ? (await transaction.queryOne<{ pattern: string; subjects: string[] }>(
      "SELECT homes_privacy_phone_pattern($3) AS pattern, homes_privacy_subject_ids($1, $2, $3) AS subjects",
      [input.tenantId, participant.id, phoneKey.slice(-10)],
    ))! : undefined;
    const revoked = await revokeHomesAccess(transaction, {
      tenantId: input.tenantId, participantId: participant.id, phone: participant.canonical_phone, now,
      pattern: selectors?.pattern, subjects: selectors?.subjects ?? [participant.id],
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
    await transaction.execute("UPDATE homes_listing_reports SET details = NULL, updated_at = $1 WHERE tenant_id = $2 AND reporter_participant_id = $3", [now, input.tenantId, input.participantId]);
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
      ? await replaceClassifiedParticipantText(transaction, { tenantId: input.tenantId, participantId: participant.id, pattern: selectors.pattern })
      : {};
    // Erase and unlink first, redact history while the row still proves which number is being
    // redacted, then replace the number. All three commit together or not at all.
    await transaction.execute(
      "UPDATE homes_participants SET user_id = NULL, erased_at = $1, updated_at = $1 WHERE id = $2",
      [now, participant.id],
    );
    const redacted = phoneKey
      ? (await transaction.queryOne<{ counts: Record<string, number> | string }>(
        "SELECT homes_privacy_redact_participant_history($1, $2, $3, $4) AS counts",
        [input.tenantId, participant.id, participant.canonical_phone, authorityReference(input.authority)],
      ))?.counts
      : undefined;
    // A closed-beta tester entry for the number keeps its ID, staff actors and outcome, not the
    // phone or the staff note about the person. After the routine, which finds staff actions on
    // the entry through its phone.
    revoked.testers = phoneKey ? Number((await transaction.execute(
      `UPDATE homes_approved_testers SET phone_number = 'deleted:tester:' || id,
         note = CASE WHEN note IS NULL OR note = '' THEN note ELSE $4 END,
         revoke_reason = CASE WHEN revoke_reason IS NULL OR revoke_reason = '' THEN revoke_reason ELSE $4 END,
         status = 'revoked', revoked_at = COALESCE(revoked_at, $1), version = version + 1, updated_at = $1
       WHERE tenant_id = $2 AND canonical_participant_phone_key(phone_number) = $3`,
      [now, input.tenantId, phoneKey, PARTICIPANT_ERASURE_TEXT_PLACEHOLDER],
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
        historyRedacted: typeof redacted === "string" ? JSON.parse(redacted) : redacted ?? {},
      },
    });
    return { searchesDeleted: searches.length, listingsWithdrawn: listings.changes, alertsSuppressed: alerts.changes };
  };
  return canonicalParticipantPhoneKeyOf(current.canonical_phone)
    ? await withCanonicalParticipantLock(db, current.canonical_phone, async (transaction) => await erase(transaction))
    : await db.transaction(erase);
}

/** Erases the Homes participant linked to a canonical user, for canonical account erasure. */
export async function eraseLinkedHomesParticipant(
  db: AppDatabase,
  input: { userId: string; requestId: string; now: string },
): Promise<HomesErasureResult | undefined> {
  const linked = await db.queryOne<{ id: string; tenant_id: string }>(
    "SELECT id, tenant_id FROM homes_participants WHERE user_id = $1 AND erased_at IS NULL",
    [input.userId],
  );
  if (!linked) return undefined;
  return await deleteHomesParticipantData(db, {
    tenantId: linked.tenant_id, participantId: linked.id, actorId: "privacy-fulfilment", sourceEventId: `privacy:${input.requestId}`,
    traceId: `privacy:${input.requestId}`, authority: { kind: "canonical_privacy_request", requestId: input.requestId }, now: input.now,
  });
}

function authorityReference(authority: HomesErasureAuthority): string {
  return authority.kind === "homes_privacy_request" ? `homes:${authority.requestId}` : `canonical:${authority.requestId}`;
}

/**
 * Non-skippable loss of access: sessions on every device, challenges for the number, push
 * registrations in every state, staff proof, identity checks, inspection bank and
 * application data, introduction disclosure, and queued Homes work bound to the number.
 */
async function revokeHomesAccess(
  db: AppDatabase,
  input: { tenantId: string; participantId: string; phone: string; now: string; pattern?: string; subjects: string[] },
): Promise<Record<string, number>> {
  const { tenantId, participantId, phone, now, subjects } = input;
  // Without a canonical number there is nothing to match: this pattern matches no text.
  const pattern = input.pattern ?? "$^";
  const key = canonicalParticipantPhoneKeyOf(phone) ?? phone;
  const count = async (sql: string, params: unknown[]) => Number((await db.execute(sql, params)).changes);
  const counts: Record<string, number> = {};
  const digits = key.slice(-10);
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
       aggregate_id = 'erased:' || id, trace_id = CASE WHEN trace_id ~ $4 THEN '[erased]' ELSE trace_id END,
       status = CASE WHEN status IN ('pending', 'retry', 'processing') THEN 'cancelled' ELSE status END,
       error_type = CASE WHEN status = 'processing' THEN 'privacy_erased_in_flight'
         WHEN status IN ('pending', 'retry') THEN 'privacy_erased' ELSE error_type END, updated_at = $1
     WHERE domain = 'homes' AND tenant_id = $2 AND privacy_erased_at IS NULL AND (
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
    [now, tenantId, keys, pattern, key, participantId],
  );
  if (keys.length > 0) await db.execute("DELETE FROM outbox_aggregate_sequences WHERE aggregate_id = ANY($1::text[])", [keys]);
  counts.inboxEvents = await count(
    `UPDATE inbox_events SET privacy_erased_at = $1, conversation_key = 'erased:' || id, payload_json = '{}', result_json = NULL,
       error_message = NULL, write_eligible = 0, lease_owner = NULL, lease_expires_at = NULL, trace_id = CASE WHEN trace_id ~ $4 THEN '[erased]' ELSE trace_id END,
       status = CASE WHEN status IN ('completed', 'dead_letter') THEN status ELSE 'dead_letter' END,
       error_type = CASE WHEN status IN ('completed', 'dead_letter') THEN error_type ELSE 'privacy_erased' END, updated_at = $1
     WHERE domain = 'homes' AND tenant_id = $2 AND privacy_erased_at IS NULL AND conversation_key = ANY($3::text[])`,
    [now, tenantId, keys, pattern],
  );
  // Reviewed WhatsApp, app and staff actions keep their outcome, not the person: the actor, the
  // conversation session, the payload and the shown summary can all name the participant, and a
  // staff review of one of its subjects shows its profile.
  counts.confirmations = await count(
    `UPDATE platform_pending_confirmations SET canonical_payload_json = '{}', displayed_summary = 'Homes personal data deleted',
       actor_id = 'deleted:' || id, session_id = 'deleted:' || id, result_json = NULL, confirmation_event_id = NULL,
       idempotency_key = CASE WHEN idempotency_key ~ $3 THEN 'deleted:' || id ELSE idempotency_key END,
       status = CASE WHEN status IN ('awaiting_confirmation', 'executing') THEN 'invalidated' ELSE status END, updated_at = $1
     WHERE tenant_id = $2 AND domain = 'homes' AND actor_id NOT LIKE 'deleted:%' AND (
       actor_id IN ($4, $5, 'participant:' || $5)
       OR subject_id = ANY($6::text[])
       OR actor_id ~ $3 OR session_id ~ $3 OR canonical_payload_json ~ $3 OR displayed_summary ~ $3
       OR COALESCE(result_json, '') ~ $3)`,
    [now, tenantId, pattern, phone, participantId, subjects],
  );
  // Audit snapshots of the participant's subjects, of reports by, on or about it (staff outcome
  // and escalation reasons) and of its access grants (staff revoke reasons) become the stub. Actor,
  // action, entity, time and IP stay: Homes never records a participant's IP, so any IP on these
  // rows is the staff member's. Checkout audits hold amounts and opaque IDs only and are kept.
  counts.auditSnapshots = await count(
    `UPDATE audit_logs SET before_snapshot = CASE WHEN before_snapshot IS NULL THEN NULL ELSE $3 END,
       after_snapshot = CASE WHEN after_snapshot IS NULL THEN NULL ELSE $3 END
     WHERE (before_snapshot IS DISTINCT FROM $3 AND before_snapshot IS NOT NULL OR after_snapshot IS DISTINCT FROM $3 AND after_snapshot IS NOT NULL)
       AND ((entity_type = ANY($1::text[]) AND entity_id = ANY($2::text[]))
         OR (entity_type = 'homes_listing_report' AND entity_id IN (SELECT id FROM homes_listing_reports WHERE tenant_id = $4 AND (
           reporter_participant_id = $5
           OR listing_id IN (SELECT id FROM homes_listings WHERE tenant_id = $4 AND owner_participant_id = $5)
           OR ${HOMES_REPORTS_ABOUT_AGENT_INSPECTIONS.replaceAll("$1", "$4").replaceAll("$2", "$5")})))
         OR (entity_type = 'homes_access_grant' AND entity_id IN (SELECT id FROM homes_access_grants WHERE tenant_id = $4 AND participant_id = $5)))`,
    [HOMES_ERASURE_AUDIT_ENTITY_TYPES, subjects, PARTICIPANT_ERASURE_JSON_STUB, tenantId, participantId],
  );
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
 * Replaces whole the values HOMES_PARTICIPANT_ERASURE_CLASSIFICATION marks for redaction:
 * - in rows the owner conditions select, every non-empty redact, redactDistinct and redactJson
 *   value the participant wrote;
 * - in those rows' writtenByOthers columns, and in rows the party conditions select, only each
 *   value that itself names the number. The row's other values belong to someone else and stay.
 * Each owner or party condition is one indexed lookup, so the number pattern only runs over rows
 * already found that way. The pattern only selects; no stored text is parsed or edited, so no
 * stored value can make erasure fail. Returns the rows changed per table.
 */
export async function replaceClassifiedParticipantText(
  db: AppDatabase,
  input: { tenantId: string; participantId: string; pattern: string },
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
    // A whole value, or the value only where it names the number ($3). The placeholder and the
    // stub never match the pattern, so a replaced value is not selected again.
    const whole = ([column, value]: [string, string]) => ({
      set: `${column} = CASE WHEN ${column} IS NULL OR ${column} = '' THEN ${column} ELSE ${value} END`,
      pending: `(${column} <> '' AND ${column} IS DISTINCT FROM ${value})`,
    });
    const named = ([column, value]: [string, string]) => ({
      set: `${column} = CASE WHEN ${column} ~ $3 THEN ${value} ELSE ${column} END`,
      pending: `${column} ~ $3`,
    });
    const statement = async (condition: string, parts: Array<{ set: string; pending: string }>, usesPattern: boolean) => Number((await db.execute(
      `UPDATE ${table} SET ${parts.map((part) => part.set).join(", ")} WHERE tenant_id = $1 AND (${condition}) AND (${parts.map((part) => part.pending).join(" OR ")})`,
      usesPattern ? [input.tenantId, input.participantId, input.pattern] : [input.tenantId, input.participantId],
    )).changes);
    let changed = 0;
    const ownerParts = replacements.map((replacement) => others.has(replacement[0]) ? named(replacement) : whole(replacement));
    for (const condition of columns.owner) changed += await statement(condition, ownerParts, others.size > 0);
    for (const condition of columns.party ?? []) changed += await statement(condition, replacements.map(named), true);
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
