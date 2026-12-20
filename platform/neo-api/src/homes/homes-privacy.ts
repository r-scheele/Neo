import { randomUUID } from "node:crypto";

import { HOMES_PARTICIPANT_ERASURE_CLASSIFICATION } from "../neo-core/data-classification";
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
    const revoked = await revokeHomesAccess(transaction, { tenantId: input.tenantId, participantId: participant.id, phone: participant.canonical_phone, now });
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
    await transaction.execute(`UPDATE homes_rental_cost_reviews SET input_json=(input_json::jsonb-'originalDescription')::text,breakdown_json=(breakdown_json::jsonb-'originalDescription')::text,
      previous_breakdown_json=CASE WHEN previous_breakdown_json IS NULL THEN NULL ELSE (previous_breakdown_json::jsonb-'originalDescription')::text END WHERE tenant_id=$1 AND owner_participant_id=$2`, [input.tenantId, input.participantId]);
    await transaction.execute("UPDATE homes_listings SET rental_costs_json=(rental_costs_json::jsonb-'originalDescription')::text WHERE tenant_id=$1 AND owner_participant_id=$2 AND rental_costs_json IS NOT NULL", [input.tenantId, input.participantId]);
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
    const textRedacted = canonicalParticipantPhoneKeyOf(participant.canonical_phone)
      ? await redactClassifiedParticipantText(transaction, { tenantId: input.tenantId, participantId: participant.id, phone: participant.canonical_phone })
      : {};
    // Erase and unlink first, redact history while the row still proves which number is being
    // redacted, then replace the number. All three commit together or not at all.
    await transaction.execute(
      "UPDATE homes_participants SET user_id = NULL, erased_at = $1, updated_at = $1 WHERE id = $2",
      [now, participant.id],
    );
    const redacted = canonicalParticipantPhoneKeyOf(participant.canonical_phone)
      ? (await transaction.queryOne<{ counts: Record<string, number> | string }>(
        "SELECT homes_privacy_redact_participant_history($1, $2, $3, $4) AS counts",
        [input.tenantId, participant.id, participant.canonical_phone, authorityReference(input.authority)],
      ))?.counts
      : undefined;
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
  input: { tenantId: string; participantId: string; phone: string; now: string },
): Promise<Record<string, number>> {
  const { tenantId, participantId, phone, now } = input;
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
       aggregate_id = 'erased:' || id, trace_id = homes_privacy_redact_text(trace_id, $4),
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
       OR (command_type = 'domain_notification' AND (
         canonical_payload_json::jsonb ->> 'recipientParticipantId' = $6
         OR canonical_payload_json::jsonb ->> 'seekerParticipantId' = $6
         OR canonical_payload_json::jsonb ->> 'listerParticipantId' = $6
         OR homes_privacy_redact_text(canonical_payload_json, $4) <> canonical_payload_json
         OR (status IN ('pending', 'retry', 'processing', 'reconciling') AND canonical_payload_json::jsonb ->> 'kind' = 'introduction'
           AND canonical_payload_json::jsonb ->> 'introductionId' IN (
             SELECT id FROM homes_introductions WHERE tenant_id = $2 AND $6 IN (seeker_participant_id, lister_participant_id))))))`,
    [now, tenantId, keys, digits, key, participantId],
  );
  if (keys.length > 0) await db.execute("DELETE FROM outbox_aggregate_sequences WHERE aggregate_id = ANY($1::text[])", [keys]);
  counts.inboxEvents = await count(
    `UPDATE inbox_events SET privacy_erased_at = $1, conversation_key = 'erased:' || id, payload_json = '{}', result_json = NULL,
       error_message = NULL, write_eligible = 0, lease_owner = NULL, lease_expires_at = NULL, trace_id = homes_privacy_redact_text(trace_id, $4),
       status = CASE WHEN status IN ('completed', 'dead_letter') THEN status ELSE 'dead_letter' END,
       error_type = CASE WHEN status IN ('completed', 'dead_letter') THEN error_type ELSE 'privacy_erased' END, updated_at = $1
     WHERE domain = 'homes' AND tenant_id = $2 AND privacy_erased_at IS NULL AND conversation_key = ANY($3::text[])`,
    [now, tenantId, keys, digits],
  );
  // Reviewed WhatsApp and app actions keep their outcome, not the number: the actor, the
  // conversation session, the payload and the shown summary all name the participant.
  counts.confirmations = await count(
    `UPDATE platform_pending_confirmations SET canonical_payload_json = '{}', displayed_summary = 'Homes personal data deleted',
       actor_id = 'deleted:' || id, session_id = 'deleted:' || id, result_json = NULL, confirmation_event_id = NULL,
       idempotency_key = CASE WHEN homes_privacy_redact_text(idempotency_key, $3) <> idempotency_key THEN 'deleted:' || id ELSE idempotency_key END,
       status = CASE WHEN status IN ('awaiting_confirmation', 'executing') THEN 'invalidated' ELSE status END, updated_at = $1
     WHERE tenant_id = $2 AND domain = 'homes' AND actor_id NOT LIKE 'deleted:%' AND (
       actor_id IN ($4, $5, 'participant:' || $5)
       OR homes_privacy_redact_text(actor_id, $3) <> actor_id
       OR homes_privacy_redact_text(session_id, $3) <> session_id
       OR homes_privacy_redact_text(canonical_payload_json, $3) <> canonical_payload_json
       OR homes_privacy_redact_text(displayed_summary, $3) <> displayed_summary
       OR homes_privacy_redact_text(COALESCE(result_json, ''), $3) <> COALESCE(result_json, ''))`,
    [now, tenantId, digits, phone, participantId],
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
  // A closed-beta tester entry for the number keeps its ID, staff actors and outcome, not the phone.
  counts.testers = await count(
    `UPDATE homes_approved_testers SET phone_number = 'deleted:tester:' || id, note = homes_privacy_redact_text(note, $3),
       revoke_reason = homes_privacy_redact_text(revoke_reason, $3), status = 'revoked', revoked_at = COALESCE(revoked_at, $1),
       version = version + 1, updated_at = $1
     WHERE tenant_id = $2 AND canonical_participant_phone_key(phone_number) = $4`,
    [now, tenantId, digits, key],
  );
  return counts;
}

/**
 * Redacts every spelling of the participant's number from each redact and redactJson column of
 * HOMES_PARTICIPANT_ERASURE_CLASSIFICATION, in the rows the entry's owner condition selects
 * within the tenant. Returns the rows changed per table.
 */
async function redactClassifiedParticipantText(
  db: AppDatabase,
  input: { tenantId: string; participantId: string; phone: string },
): Promise<Record<string, number>> {
  const digits = (canonicalParticipantPhoneKeyOf(input.phone) ?? input.phone).slice(-10);
  const pattern = (await db.queryOne<{ pattern: string }>("SELECT homes_privacy_phone_pattern($1) AS pattern", [digits]))!.pattern;
  const counts: Record<string, number> = {};
  for (const { table, participantErasure: columns } of HOMES_PARTICIPANT_ERASURE_CLASSIFICATION) {
    const text = columns.redact ?? [];
    const distinct = columns.redactDistinct ?? [];
    const json = columns.redactJson ?? [];
    if (text.length + distinct.length + json.length === 0) continue;
    if (!columns.owner) throw new Error(`${table} has redacted columns but no owner condition.`);
    const assignments = [
      ...text.map((column) => `${column} = homes_privacy_redact_text(${column}, $3)`),
      // The row id keeps a redacted value unique: "fee 0803…" and "fee +234 803…" both become "fee [erased]".
      ...distinct.map((column) => `${column} = CASE WHEN ${column} ~ $4 THEN homes_privacy_redact_text(${column}, $3) || ' #' || id ELSE ${column} END`),
      ...json.map((column) => `${column} = homes_privacy_redact_json(${column}, $3)`),
    ];
    const changed = await db.execute(
      `UPDATE ${table} SET ${assignments.join(", ")}
       WHERE tenant_id = $1 AND (${columns.owner}) AND (${[...text, ...distinct, ...json].map((column) => `${column} ~ $4`).join(" OR ")})`,
      [input.tenantId, input.participantId, digits, pattern],
    );
    if (Number(changed.changes) > 0) counts[table] = Number(changed.changes);
  }
  return counts;
}

export async function clearHomesJourneyConfirmations(db:AppDatabase,tenantId:string,participantId:string,subscriptionId?:string):Promise<void>{
  await db.execute(`UPDATE platform_pending_confirmations SET canonical_payload_json='{}',displayed_summary='Homes personal data deleted',actor_id='deleted:' || id,session_id='deleted:' || id,result_json=NULL,confirmation_event_id=NULL,status='invalidated',updated_at=$1
    WHERE tenant_id=$2 AND domain='homes' AND (
      (action_type='accept_self_visit' AND subject_id IN (SELECT v.id FROM homes_self_visits v JOIN homes_matches m ON m.id=v.match_id AND m.tenant_id=v.tenant_id WHERE v.tenant_id=$2 AND v.participant_id=$3 AND ($4::text IS NULL OR m.subscription_id=$4)))
      OR ($4::text IS NULL AND action_type IN ('permit_matched_media','permit_matched_videos') AND subject_id IN (SELECT id FROM homes_listings WHERE tenant_id=$2 AND owner_participant_id=$3)))`,[new Date().toISOString(),tenantId,participantId,subscriptionId??null]);
}
