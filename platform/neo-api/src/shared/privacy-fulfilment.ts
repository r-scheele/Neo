import { eraseParticipantDeliveries } from "../commerce/personal-delivery";
import { eraseParticipantNotifications } from "./notifications/store";
import { CHAT_HOME_PARTICIPANTS, eraseHomesParticipants, HOMES_ERASURE_HOLD_DAYS, HOMES_STAFF_AUDIT_ENTITY_TYPES } from "../homes/homes-privacy";
import { randomUUID } from "node:crypto";
import { eraseParticipantDemandRequests } from "../neo-core/demand-requests";
import { eraseParticipantProfileMemory, hasParticipantProfileMemory } from "../neo-core/profile-memory";
import { erasePersonalNeoTasks, hasPersonalNeoTasks, neoTaskPrivacyReference, stopPersonalNeoTasks } from "../neo-core/task-privacy";

import { type AuditActor, insertAuditLogAsync } from "./audit";
import type { AppDatabase } from "./db";
import { RECIPIENT } from "./durable-queue";
import { canonicalParticipantPhoneKeyOf, homesErasurePhoneKey, withCanonicalParticipantLock } from "./identity";
import { createPlatformLifecycleRecorder } from "./platform/domain-observability";
import { fulfilRetentionPrivacyDeletion } from "./saved-intents";
import type { UploadStorage } from "./uploads";

export const PRIVACY_FULFILMENT_PLAN_VERSION = "neo-privacy-fulfilment-v3" as const;
export const PRIVACY_LEGAL_HOLD_POLICY_VERSION = "neo-privacy-legal-holds-v1" as const;

export type PrivacyFulfilmentCategory =
  | "identity_profile"
  | "conversation_records"
  | "private_uploads"
  | "commerce_records"
  | "provider_records"
  | "retention_preferences";

export type PrivacyFulfilmentReasonCode =
  | "handler_complete"
  | "no_records"
  | "execution_disabled"
  | "provider_evidence_required"
  | "legal_hold_applied"
  | "dependency_pending"
  | "homes_participant_shared"
  | "postcondition_failed"
  | "execution_failed"
  | "historical_completion_unassessed";

export type PrivacyFulfilmentTaskStatus =
  | "pending"
  | "processing"
  | "retry"
  | "blocked"
  | "completed"
  | "cancelled";

export type PrivacyFulfilmentTask = {
  id: string;
  requestId: string;
  planVersion: string;
  category: PrivacyFulfilmentCategory;
  handlerVersion: string;
  operation: "delete" | "anonymise" | "retain_under_hold" | "provider_delete" | "verify_postcondition";
  provider?: string;
  subjectReference: string;
  status: PrivacyFulfilmentTaskStatus;
  attemptCount: number;
  reasonCode?: string;
  evidence: Record<string, unknown>;
  completedAt?: string;
  createdAt: string;
  updatedAt: string;
};

export type PrivacyLegalHold = {
  id: string;
  requestId: string;
  category: PrivacyFulfilmentCategory;
  policyVersion: string;
  legalBasis: string;
  scopeReference: string;
  status: "active" | "released" | "expired";
  reviewedByUserId: string;
  reviewNotes: string;
  expiresAt?: string;
  createdAt: string;
  releasedAt?: string;
};

export type PrivacyFulfilmentSubject = {
  requestId: string;
  userId: string;
  phoneNumber: string;
};

type PrivacyInventoryItem = {
  operation: PrivacyFulfilmentTask["operation"];
  subjectReference: string;
  provider?: string;
  evidence?: Record<string, unknown>;
};

export type PrivacyDomainHandler = {
  category: PrivacyFulfilmentCategory;
  handlerVersion: string;
  inventory(db: AppDatabase, subject: PrivacyFulfilmentSubject): Promise<PrivacyInventoryItem[]>;
  plan(db: AppDatabase, subject: PrivacyFulfilmentSubject, now: string): Promise<void>;
  execute(db: AppDatabase, context: PrivacyExecutionContext): Promise<void>;
  postcondition(db: AppDatabase, context: PrivacyExecutionContext): Promise<{ fulfilled: boolean; reasonCode: PrivacyFulfilmentReasonCode }>;
};

type PrivacyExecutionContext = {
  subject: PrivacyFulfilmentSubject;
  task: PrivacyFulfilmentTask;
  now: string;
  /** The time at this moment. `now` is when the run began, before it waited for the person's lock. */
  clock?: () => string;
  uploadStorage?: UploadStorage;
  /** This step already erased what it covers. Someone else's new message that only mentions the number then stays. */
  again?: boolean;
};

export type RunPrivacyFulfilmentInput = {
  actor: AuditActor;
  subject: PrivacyFulfilmentSubject;
  executionEnabled: boolean;
  uploadStorage?: UploadStorage;
  now: string;
};

/**
 * What Neo asked this person about their home search on WhatsApp, answered or not. These rows are kept under the canonical user,
 * so Homes erasure, which looks for the participant, leaves them. Staff actions have other types and stay with Homes erasure.
 */
export const HOMES_CHAT_QUESTIONS = `(domain = 'homes' AND action_type IN ('property_kind', 'which_home', 'stop_home', 'ask_before_saving', 'property_watch', 'replace_search',
  'change_rent', 'change_search', 'activate_search', 'pause_search', 'resume_search', 'delete_search', 'complete_search'))`;

/**
 * Audit rows a Homes erasure hold still keeps for staff ($4 is the erased number): the held report,
 * and the held listing when the number's participant listed it. Release erases them.
 */
const HOMES_HELD_AUDIT_ROWS = `((entity_type = 'homes_listing_report' AND entity_id IN (SELECT report_id FROM homes_privacy_erasure_holds
      WHERE status = 'active' AND canonical_participant_phone_key(retained_phone) = canonical_participant_phone_key($4)))
    OR (entity_type = 'homes_listing' AND entity_id IN (SELECT hold.listing_id FROM homes_privacy_erasure_holds hold
      JOIN homes_listings listing ON listing.id = hold.listing_id AND listing.tenant_id = hold.tenant_id AND listing.owner_participant_id = hold.participant_id
      WHERE hold.status = 'active' AND canonical_participant_phone_key(hold.retained_phone) = canonical_participant_phone_key($4))))`;

/**
 * An audit snapshot that names the number. A staff copy about a Homes participant ($5 entity types,
 * not written by the subject) keeps its wording with the number cut out, the rule Homes erasure
 * applies (homes_privacy_cut_number, with the Homes number pattern for $6, else the literal
 * number); it becomes '{}' if the cut is not JSON or still holds the number. Any other becomes '{}'.
 */
function erasedAuditSnapshot(column: string): string {
  const cut = `COALESCE(homes_privacy_cut_number(${column}, homes_privacy_phone_pattern($6::text)), replace(${column}, $4, '[number removed]'))`;
  return `CASE WHEN ${column} IS NULL THEN NULL
    WHEN actor_id IS DISTINCT FROM $1 AND entity_type = ANY($5::text[]) THEN
      CASE WHEN pg_input_is_valid(${cut}, 'jsonb') AND position($4 in ${cut}) = 0 THEN ${cut} ELSE '{}' END
    ELSE '{}' END`;
}

const identityHandler = defineHandler({
  category: "identity_profile",
  handlerVersion: "neo-privacy-identity-v2",
  operation: "anonymise",
  async inventory(db, subject) {
    const row = await db.queryOne<{ count: number }>(
      `SELECT
        (SELECT COUNT(*) FROM users
          WHERE id = $1 AND (
            phone_number <> $3 OR email IS NOT NULL OR name IS NOT NULL OR default_location IS NOT NULL
          ))
        + (SELECT COUNT(*) FROM privacy_requests
          WHERE id = $2 AND (phone_number <> $3 OR confirmation_code <> $3))
        + (SELECT COUNT(*) FROM waitlist_leads
          WHERE phone_number = $4 OR raw_phone_number = $4)
        + (SELECT COUNT(*) FROM closed_beta_enrollments
          WHERE phone_number = $4)
        + (SELECT COUNT(*) FROM users WHERE id = $1 AND identity_state <> 'erased')
        + (SELECT COUNT(*) FROM neo_notification_intents WHERE participant_id = $1)
        + (SELECT COUNT(*) FROM neo_notification_deliveries WHERE participant_id = $1)
        + (SELECT COUNT(*) FROM neo_notification_permissions WHERE participant_id = $1)
        + (SELECT COUNT(*) FROM neo_notification_preferences WHERE participant_id = $1)
        + (SELECT COUNT(*) FROM neo_notification_windows WHERE participant_id = $1)
        + (SELECT COUNT(*) FROM neo_notification_ingress WHERE phone = $4)
        + (SELECT COUNT(*) FROM neo_job_daily_reports WHERE participant_id = $1)
        + (SELECT COUNT(*) FROM neo_demand_requests WHERE participant_id = $1)
        + (SELECT COUNT(*) FROM neo_demand_reviews WHERE participant_id = $1)
        + (SELECT COUNT(*) FROM personal_delivery_arrangements WHERE buyer_id = $1 OR owner_id = $1)
        + (SELECT COUNT(*) FROM platform_pending_confirmations WHERE domain = 'personal-delivery' AND actor_id = $1)
        + (SELECT COUNT(*) FROM platform_pending_confirmations WHERE actor_id = $1 AND (domain IN ('web-handoff', 'reminder-chat') OR ${HOMES_CHAT_QUESTIONS}))
        + (SELECT COUNT(*) FROM item_interest_challenges WHERE user_id=$1)
        + (SELECT COUNT(*) FROM item_interest_sessions WHERE user_id=$1)
        + (SELECT COUNT(*) FROM item_interests WHERE $1 IN (buyer_id,owner_id))
        + (SELECT COUNT(*) FROM item_blocks WHERE $1 IN (blocker_id,blocked_id))
        + (SELECT COUNT(*) FROM item_reports WHERE $1 IN (reporter_id,subject_id))
        + (SELECT COUNT(*) FROM platform_pending_confirmations WHERE domain='item-interest'
          AND (actor_id=$1 OR canonical_payload_json::jsonb->>'recipient'=$1))
        + (SELECT COUNT(*) FROM commerce_web_challenges WHERE user_id = $1)
        + (SELECT COUNT(*) FROM commerce_web_sessions WHERE user_id = $1)
        + (SELECT COUNT(*) FROM personal_item_links JOIN personal_web_submissions USING (reference) WHERE user_id = $1)
        + (SELECT COUNT(*) FROM personal_web_submissions WHERE user_id = $1)
        + (SELECT COUNT(*) FROM personal_web_decisions WHERE user_id = $1)
        + (SELECT COUNT(*) FROM personal_review_grants WHERE user_id = $1)
        + (SELECT COUNT(*) FROM personal_web_reviews WHERE reviewer_user_id = $1)
        + (SELECT COUNT(*) FROM homes_participants WHERE user_id = $1)
        + (SELECT COUNT(*) ${CHAT_HOME_PARTICIPANTS}) AS count`,
      [subject.userId, subject.requestId, deletedSubjectReference(subject), subject.phoneNumber],
    );
    return Number(row?.count ?? 0) > 0
      ? [{ operation: "anonymise", subjectReference: subject.userId }]
      : [];
  },
  async execute(db, { subject, now, clock }) {
    // The verified Homes link was already erased before any category ran (see
    // runPrivacyFulfilment). A matching phone alone never reaches another holder's Homes records.
    await db.execute(
      "DELETE FROM web_checkout_identity_proofs WHERE canonical_participant_phone_key(canonical_phone) = canonical_participant_phone_key($1)",
      [subject.phoneNumber],
    );
    await eraseParticipantNotifications(db, subject.userId, now);
    await db.execute("DELETE FROM neo_job_daily_reports WHERE participant_id = $1", [subject.userId]);
    await eraseParticipantDemandRequests(db, subject.userId);
    await eraseParticipantDeliveries(db, subject.userId);
    await db.execute(`DELETE FROM platform_pending_confirmations WHERE actor_id = $1 AND (domain IN ('web-handoff', 'reminder-chat') OR ${HOMES_CHAT_QUESTIONS})`, [subject.userId]);
    await db.execute("DELETE FROM item_interest_challenges WHERE user_id=$1", [subject.userId]);
    await db.execute("DELETE FROM item_interest_sessions WHERE user_id=$1", [subject.userId]);
    await db.execute("DELETE FROM item_interests WHERE $1 IN (buyer_id,owner_id)", [subject.userId]);
    await db.execute("DELETE FROM item_blocks WHERE $1 IN (blocker_id,blocked_id)", [subject.userId]);
    await db.execute("DELETE FROM item_reports WHERE NOT legal_hold AND $1 IN (reporter_id,subject_id)", [subject.userId]);
    await db.execute("UPDATE item_reports SET reporter_id=NULL WHERE reporter_id=$1", [subject.userId]);
    await db.execute("UPDATE item_reports SET subject_id=NULL WHERE subject_id=$1", [subject.userId]);
    await db.execute(`DELETE FROM platform_pending_confirmations WHERE domain='item-interest'
      AND (actor_id=$1 OR canonical_payload_json::jsonb->>'recipient'=$1)`, [subject.userId]);
    await db.execute("DELETE FROM commerce_web_challenges WHERE user_id = $1", [subject.userId]);
    await db.execute("DELETE FROM commerce_web_sessions WHERE user_id = $1", [subject.userId]);
    await db.execute("DELETE FROM personal_web_submissions WHERE user_id = $1", [subject.userId]);
    await db.execute("DELETE FROM personal_web_decisions WHERE user_id = $1", [subject.userId]);
    await db.execute("DELETE FROM personal_review_grants WHERE user_id = $1", [subject.userId]);
    await db.execute("UPDATE personal_web_reviews SET reviewer_user_id = NULL, reason = NULL WHERE reviewer_user_id = $1", [subject.userId]);
    await db.execute("DELETE FROM buyer_order_auth_challenges WHERE user_id = $1", [subject.userId]);
    await db.execute("DELETE FROM buyer_order_sessions WHERE user_id = $1", [subject.userId]);
    await db.execute("DELETE FROM seller_auth_challenges WHERE user_id = $1", [subject.userId]);
    await db.execute("DELETE FROM seller_sessions WHERE user_id = $1", [subject.userId]);
    await db.execute("DELETE FROM admin_auth_challenges WHERE user_id = $1", [subject.userId]);
    await db.execute("DELETE FROM admin_sessions WHERE user_id = $1", [subject.userId]);
    await db.execute("DELETE FROM creator_auth_challenges WHERE user_id = $1", [subject.userId]);
    await db.execute("DELETE FROM creator_sessions WHERE user_id = $1", [subject.userId]);
    await db.execute("DELETE FROM waitlist_leads WHERE phone_number = $1 OR raw_phone_number = $1", [subject.phoneNumber]);
    await db.execute("DELETE FROM closed_beta_enrollments WHERE phone_number = $1", [subject.phoneNumber]);
    // Audit copies a Homes erasure hold keeps stay for staff until release erases them; staff
    // copies about a Homes participant lose only the number (ENG-PLAN-0088 88C).
    await db.execute(
      `UPDATE audit_logs
       SET actor_id = CASE WHEN actor_id = $1 THEN $3 ELSE actor_id END,
           before_snapshot = ${erasedAuditSnapshot("before_snapshot")},
           after_snapshot = ${erasedAuditSnapshot("after_snapshot")},
           ip_address = NULL
       WHERE actor_id = $1
          OR (entity_type = 'user' AND entity_id = $1)
          OR (entity_type = 'privacy_request' AND entity_id = $2)
          OR ((position($4 in COALESCE(before_snapshot, '')) > 0
            OR position($4 in COALESCE(after_snapshot, '')) > 0) AND NOT ${HOMES_HELD_AUDIT_ROWS})`,
      [subject.userId, subject.requestId, deletedSubjectReference(subject), subject.phoneNumber, HOMES_STAFF_AUDIT_ENTITY_TYPES,
        canonicalParticipantPhoneKeyOf(subject.phoneNumber) ? homesErasurePhoneKey(subject.phoneNumber) : null],
    );
    await db.execute(
      `UPDATE users
       SET phone_number = $1, email = NULL, name = NULL, default_location = NULL, identity_state = 'erased', updated_at = $2
       WHERE id = $3`,
      [deletedSubjectReference(subject), now, subject.userId],
    );
    await db.execute(
      `UPDATE privacy_requests
       SET phone_number = $1, confirmation_code = $1
       WHERE id = $2`,
      [deletedSubjectReference(subject), subject.requestId],
    );
    if (subject.phoneNumber.startsWith("deleted:")) return;
    // The account loses its number here. When this request's chat step has not erased yet, because of a legal hold, each open request's chat step
    // keeps the number and the time until it has. That is the time now: a message may have come while this run waited for the person's lock.
    const waiting = await db.execute(
      `UPDATE privacy_fulfilment_tasks SET evidence_json = evidence_json::jsonb || $2::jsonb
       WHERE category = 'conversation_records' AND subject_reference = 'user:' || $1 AND reason_code IS DISTINCT FROM 'handler_complete'
         AND privacy_request_id IN (SELECT id FROM privacy_requests WHERE user_id = $1 AND status <> 'rejected')
         AND EXISTS (SELECT 1 FROM privacy_fulfilment_tasks own WHERE own.privacy_request_id = $3 AND own.category = 'conversation_records'
           AND own.subject_reference = 'user:' || $1 AND own.reason_code IS DISTINCT FROM 'handler_complete')`,
      [subject.userId, JSON.stringify({ erasedNumber: subject.phoneNumber, erasedAt: clock?.() ?? now }), subject.requestId],
    );
    if (waiting.changes) {
      await closeUnsettledMessages(db, subject.phoneNumber, now);
      // The kept chat lets go of the number too. Otherwise the next owner of the number would continue in it.
      await db.execute(
        `UPDATE chat_sessions SET user_id = COALESCE(user_id, $1), phone_number = $3, conversation_identity = 'deleted:' || id
         WHERE user_id = $1 OR phone_number = $2`,
        [subject.userId, subject.phoneNumber, deletedSubjectReference(subject)],
      );
    }
  },
  async postcondition(db, { subject }) {
    const row = await db.queryOne<{ count: number }>(
      `SELECT
        (SELECT COUNT(*) FROM users
          WHERE id = $1 AND (
            phone_number <> $3 OR email IS NOT NULL OR name IS NOT NULL OR default_location IS NOT NULL
          ))
        + (SELECT COUNT(*) FROM privacy_requests
          WHERE id = $2 AND (phone_number <> $3 OR confirmation_code <> $3))
        + (SELECT COUNT(*) FROM waitlist_leads
          WHERE phone_number = $4 OR raw_phone_number = $4)
        + (SELECT COUNT(*) FROM closed_beta_enrollments
          WHERE phone_number = $4)
        + (SELECT COUNT(*) FROM audit_logs
          WHERE actor_id = $1
            OR ((position($4 in COALESCE(before_snapshot, '')) > 0
              OR position($4 in COALESCE(after_snapshot, '')) > 0) AND NOT ${HOMES_HELD_AUDIT_ROWS}))
        + (SELECT COUNT(*) FROM users WHERE id = $1 AND identity_state <> 'erased')
        + (SELECT COUNT(*) FROM neo_notification_intents WHERE participant_id = $1)
        + (SELECT COUNT(*) FROM neo_notification_deliveries WHERE participant_id = $1)
        + (SELECT COUNT(*) FROM neo_notification_permissions WHERE participant_id = $1)
        + (SELECT COUNT(*) FROM neo_notification_preferences WHERE participant_id = $1)
        + (SELECT COUNT(*) FROM neo_notification_windows WHERE participant_id = $1)
        + (SELECT COUNT(*) FROM neo_notification_ingress WHERE phone = $4)
        + (SELECT COUNT(*) FROM neo_job_daily_reports WHERE participant_id = $1)
        + (SELECT COUNT(*) FROM neo_demand_requests WHERE participant_id = $1)
        + (SELECT COUNT(*) FROM neo_demand_reviews WHERE participant_id = $1)
        + (SELECT COUNT(*) FROM personal_delivery_arrangements WHERE buyer_id = $1 OR owner_id = $1)
        + (SELECT COUNT(*) FROM platform_pending_confirmations WHERE domain = 'personal-delivery' AND actor_id = $1)
        + (SELECT COUNT(*) FROM platform_pending_confirmations WHERE actor_id = $1 AND (domain IN ('web-handoff', 'reminder-chat') OR ${HOMES_CHAT_QUESTIONS}))
        + (SELECT COUNT(*) FROM item_interest_challenges WHERE user_id=$1)
        + (SELECT COUNT(*) FROM item_interest_sessions WHERE user_id=$1)
        + (SELECT COUNT(*) FROM item_interests WHERE $1 IN (buyer_id,owner_id))
        + (SELECT COUNT(*) FROM item_blocks WHERE $1 IN (blocker_id,blocked_id))
        + (SELECT COUNT(*) FROM item_reports WHERE $1 IN (reporter_id,subject_id))
        + (SELECT COUNT(*) FROM platform_pending_confirmations WHERE domain='item-interest'
          AND (actor_id=$1 OR canonical_payload_json::jsonb->>'recipient'=$1))
        + (SELECT COUNT(*) FROM commerce_web_challenges WHERE user_id = $1)
        + (SELECT COUNT(*) FROM commerce_web_sessions WHERE user_id = $1)
        + (SELECT COUNT(*) FROM personal_item_links JOIN personal_web_submissions USING (reference) WHERE user_id = $1)
        + (SELECT COUNT(*) FROM personal_web_submissions WHERE user_id = $1)
        + (SELECT COUNT(*) FROM personal_web_decisions WHERE user_id = $1)
        + (SELECT COUNT(*) FROM personal_review_grants WHERE user_id = $1)
        + (SELECT COUNT(*) FROM personal_web_reviews WHERE reviewer_user_id = $1)
        + (SELECT COUNT(*) FROM homes_participants WHERE user_id = $1)
        + (SELECT COUNT(*) ${CHAT_HOME_PARTICIPANTS}) AS count`,
      [subject.userId, subject.requestId, deletedSubjectReference(subject), subject.phoneNumber],
    );
    return outcomeForCount(row?.count);
  },
});

/**
 * Closes every WhatsApp message to the number whose sending is not settled ($3: only what came before). It must not reach the number's next owner. Once it
 * is marked as erased, nobody can send it again and it holds no later message back. Its contents stay.
 */
async function closeUnsettledMessages(db: AppDatabase, phone: string, now: string, until: string | null = null): Promise<void> {
  await db.execute(
    `UPDATE outbox_commands command SET status = 'cancelled', privacy_erased_at = $2, lease_owner = NULL, lease_expires_at = NULL,
       error_type = CASE WHEN status IN ('processing', 'reconciling') THEN 'privacy_erased_in_flight' ELSE 'privacy_erased' END, error_message = NULL, updated_at = $2
     WHERE command_type = 'whatsapp_send' AND status NOT IN ('completed', 'cancelled') AND ($3::text IS NULL OR created_at <= $3) AND ${RECIPIENT} = COALESCE(canonical_participant_phone_key($1), $1)`,
    [phone, now, until],
  );
}

/** Who a queued message is for. Without a recipient, its key names the conversation. */
const QUEUED_FOR = `COALESCE(substring(canonical_payload_json from '"toPhoneNumber":"([^"]*)"'), aggregate_id)`;
/** The number a chat step erases by. Once the account is erased it may be someone else's, so then only what came before counts. */
const chatNumber = (subject: PrivacyFulfilmentSubject, { evidence }: PrivacyFulfilmentTask): [phone: string, until: string | null] =>
  typeof evidence.erasedNumber === "string" && typeof evidence.erasedAt === "string" ? [evidence.erasedNumber, evidence.erasedAt] : [subject.phoneNumber, null];
/** A message kept under someone else's number: conversation keys end with the number, and some queued messages use the chat's id. */
const othersConversation = (key: string, phone: string) => `((regexp_replace(${key}, '^.*:', '') ~ '^[+][0-9]{7,15}$' AND regexp_replace(${key}, '^.*:', '') <> ${phone})
  OR ${key} IN (SELECT id FROM chat_sessions WHERE phone_number <> ${phone}))`;

const conversationHandler = defineHandler({
  category: "conversation_records",
  handlerVersion: "neo-privacy-conversation-v2",
  operation: "anonymise",
  async inventory(db, subject) {
    const row = await db.queryOne<{ count: number }>(
      `SELECT
        (SELECT COUNT(*) FROM chat_sessions WHERE user_id = $1 OR phone_number = $2)
        + (SELECT COUNT(*) FROM inbox_events
          WHERE conversation_key = $2 OR position($2 in payload_json) > 0
            OR position($2 in COALESCE(result_json, '')) > 0)
        + (SELECT COUNT(*) FROM outbox_commands
          WHERE position($2 in canonical_payload_json) > 0
            OR position($2 in COALESCE(response_json, '')) > 0) AS count`,
      [subject.userId, subject.phoneNumber],
    );
    const inventory: PrivacyInventoryItem[] = Number(row?.count ?? 0) > 0
      ? [{ operation: "anonymise", subjectReference: `user:${subject.userId}` }]
      : [];
    if (await hasPersonalNeoTasks(db, subject.userId)) {
      inventory.push({ operation: "delete", subjectReference: neoTaskPrivacyReference(subject.userId) });
    }
    return inventory;
  },
  async execute(db, { subject, task, now, again = false }) {
    if (task.subjectReference === neoTaskPrivacyReference(subject.userId)) {
      await erasePersonalNeoTasks(db, subject.userId);
      return;
    }
    const [phone, until] = chatNumber(subject, task);
    // Before the contents go: they say who a message is for.
    await closeUnsettledMessages(db, phone, now, until);
    await db.execute(
      `DELETE FROM whatsapp_webhook_events
       WHERE message_event_id IN (
         SELECT me.id FROM message_events me
         JOIN chat_sessions cs ON cs.id = me.chat_session_id
         WHERE cs.user_id = $1 OR cs.phone_number = $2
      )`,
      [subject.userId, subject.phoneNumber],
    );
    await db.execute(
      `UPDATE outbox_commands
       SET canonical_payload_json = '{}', response_json = CASE WHEN response_json IS NULL THEN NULL ELSE '{}' END,
           error_message = NULL, trace_id = '[erased]',
           idempotency_key = 'deleted:' || $1 || ':' || id
       WHERE aggregate_id IN (
         SELECT id FROM chat_sessions WHERE user_id = $2 OR phone_number = $3
       ) OR ((position($5 in canonical_payload_json) > 0
         OR position($5 in COALESCE(response_json, '')) > 0) AND ($6::text IS NULL OR created_at <= $6)
         AND NOT ($4::boolean AND ${othersConversation(QUEUED_FOR, "$5")}))`,
      [subject.requestId, subject.userId, subject.phoneNumber, again, phone, until],
    );
    // A message to someone else can be filed under this person's chat. It loses the number, not its contents.
    await db.execute(
      `UPDATE outbox_commands SET aggregate_id = 'erased:' || id
       WHERE position($2 in aggregate_id) > 0 AND ($3::text IS NULL OR created_at <= $3) AND NOT ($1::boolean AND ${othersConversation("aggregate_id", "$2")})`,
      [again, phone, until],
    );
    await db.execute(
      `UPDATE inbox_events
       SET conversation_key = 'deleted:' || $1 || ':' || receipt_order,
           trace_id = '[erased]', payload_json = '{}',
           payload_hash = '44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a',
           result_json = CASE WHEN result_json IS NULL THEN NULL ELSE '{}' END,
           error_message = NULL
       WHERE (conversation_key = $2 OR position($2 in payload_json) > 0
         OR position($2 in COALESCE(result_json, '')) > 0) AND ($4::text IS NULL OR created_at <= $4)
         AND NOT ($3::boolean AND ${othersConversation("conversation_key", "$2")})`,
      [subject.requestId, phone, again, until],
    );
    await db.execute("DELETE FROM chat_sessions WHERE user_id = $1 OR phone_number = $2", [subject.userId, subject.phoneNumber]);
  },
  async postcondition(db, { subject, task, again = false }) {
    if (task.subjectReference === neoTaskPrivacyReference(subject.userId)) {
      return outcomeForCount(Number(await hasPersonalNeoTasks(db, subject.userId)));
    }
    const [phone, until] = chatNumber(subject, task);
    const row = await db.queryOne<{ count: number }>(
      `SELECT
        (SELECT COUNT(*) FROM chat_sessions WHERE user_id = $1 OR phone_number = $2)
        + (SELECT COUNT(*) FROM inbox_events
          WHERE (conversation_key = $4 OR position($4 in payload_json) > 0
            OR position($4 in COALESCE(result_json, '')) > 0) AND ($5::text IS NULL OR created_at <= $5)
            AND NOT ($3::boolean AND ${othersConversation("conversation_key", "$4")}))
        + (SELECT COUNT(*) FROM outbox_commands
          WHERE (position($4 in canonical_payload_json) > 0
            OR position($4 in COALESCE(response_json, '')) > 0) AND ($5::text IS NULL OR created_at <= $5)
            AND NOT ($3::boolean AND ${othersConversation(QUEUED_FOR, "$4")}))
        + (SELECT COUNT(*) FROM outbox_commands
          WHERE position($4 in aggregate_id) > 0 AND ($5::text IS NULL OR created_at <= $5)
            AND NOT ($3::boolean AND ${othersConversation("aggregate_id", "$4")})) AS count`,
      [subject.userId, subject.phoneNumber, again, phone, until],
    );
    return outcomeForCount(row?.count);
  },
});

/** Each file has its own step and its own legal hold, and a step erases every file that is not held ($2: request, $3: now). */
const NOT_HELD_UPLOAD = `id NOT IN (SELECT scope_reference FROM privacy_legal_holds WHERE privacy_request_id = $2 AND category = 'private_uploads'
  AND status = 'active' AND (expires_at IS NULL OR expires_at > $3))`;

const uploadHandler = defineHandler({
  category: "private_uploads",
  handlerVersion: "neo-privacy-uploads-v1",
  operation: "delete",
  async inventory(db, subject) {
    const rows = await db.query<{ id: string; storage_key: string }>(
      `SELECT id, storage_key FROM private_uploads WHERE owner_user_id = $1
       UNION ALL SELECT id, storage_key FROM personal_web_upload_intents WHERE user_id = $1 ORDER BY id`,
      [subject.userId],
    );
    return rows.map((row) => ({
      operation: "delete" as const,
      subjectReference: row.id,
      evidence: { storageKey: row.storage_key },
    }));
  },
  async execute(db, { subject, uploadStorage, now }) {
    if (!uploadStorage) throw new Error("Private upload storage is required for privacy fulfilment.");
    const rows = await db.query<{ id: string; storage_key: string }>(
      `SELECT id, storage_key FROM private_uploads WHERE owner_user_id = $1 AND ${NOT_HELD_UPLOAD} ORDER BY created_at, id`,
      [subject.userId, subject.requestId, now],
    );
    for (const row of rows) {
      await uploadStorage.remove(row.storage_key);
      await db.execute("DELETE FROM private_uploads WHERE id = $1", [row.id]);
    }
    // Objects from personal photo uploads that never committed. FOR UPDATE waits for one in progress.
    const unclaimed = await db.query<{ id: string; storage_key: string }>(
      `SELECT id, storage_key FROM personal_web_upload_intents WHERE user_id = $1 AND ${NOT_HELD_UPLOAD} ORDER BY id FOR UPDATE`,
      [subject.userId, subject.requestId, now],
    );
    for (const row of unclaimed) {
      await uploadStorage.remove(row.storage_key);
      await db.execute("DELETE FROM personal_web_upload_intents WHERE id = $1", [row.id]);
    }
  },
  async postcondition(db, { subject, now }) {
    const row = await db.queryOne<{ count: number }>(`SELECT (SELECT COUNT(*) FROM private_uploads WHERE owner_user_id = $1 AND ${NOT_HELD_UPLOAD})
      + (SELECT COUNT(*) FROM personal_web_upload_intents WHERE user_id = $1 AND ${NOT_HELD_UPLOAD}) AS count`, [subject.userId, subject.requestId, now]);
    return outcomeForCount(row?.count);
  },
});

const commerceHandler = defineHandler({
  category: "commerce_records",
  handlerVersion: "neo-privacy-commerce-v1",
  operation: "anonymise",
  async inventory(db, subject) {
    const row = await db.queryOne<{ count: number }>(
      `SELECT
        (SELECT COUNT(*) FROM addresses WHERE user_id = $1)
        + (SELECT COUNT(*) FROM carts WHERE buyer_id = $1)
        + (SELECT COUNT(*) FROM orders WHERE buyer_id = $1)
        + (SELECT COUNT(*) FROM merchants WHERE owner_user_id = $1)
        + (SELECT COUNT(*) FROM creators WHERE user_id = $1)
        + (SELECT COUNT(*) FROM whatsapp_flow_submissions WHERE user_id = $1)
        + (SELECT COUNT(*) FROM payout_verification_attempts WHERE requested_by_user_id = $1)
        + (SELECT COUNT(*) FROM commerce_retention_events WHERE actor_user_id = $1)
        + (SELECT COUNT(*) FROM commerce_demand_ledger_entries WHERE buyer_id = $1) AS count`,
      [subject.userId],
    );
    return Number(row?.count ?? 0) > 0
      ? [{ operation: "anonymise", subjectReference: `user:${subject.userId}` }]
      : [];
  },
  async execute(db, { subject, now }) {
    await db.execute("DELETE FROM commerce_demand_ledger_entries WHERE buyer_id = $1", [subject.userId]);
    await db.execute(
      `UPDATE addresses
       SET label = NULL, recipient_name = 'Deleted user', phone_number = $1,
           line_1 = 'Redacted', line_2 = NULL, city = 'Redacted', state = 'Redacted',
           landmark = NULL, latitude = NULL, longitude = NULL, updated_at = $2
       WHERE user_id = $3`,
      [`deleted:${subject.requestId}`, now, subject.userId],
    );
    await db.execute(
      `UPDATE merchants
       SET whatsapp_number = $1, description = NULL, updated_at = $2
       WHERE owner_user_id = $3`,
      [`deleted:${subject.requestId}`, now, subject.userId],
    );
    await db.execute(
      `UPDATE creators
       SET display_name = 'Deleted creator', handle = 'deleted-' || id, updated_at = $1
       WHERE user_id = $2`,
      [now, subject.userId],
    );
    await db.execute(
      `UPDATE whatsapp_flow_submissions
       SET payload_redacted_json = '{}', updated_at = $1
       WHERE user_id = $2`,
      [now, subject.userId],
    );
    await db.execute(
      `UPDATE payments
       SET virtual_account_number = NULL, account_name = NULL, payer_name = NULL,
           webhook_payload = NULL, updated_at = $1
       WHERE order_id IN (SELECT id FROM orders WHERE buyer_id = $2)`,
      [now, subject.userId],
    );
    await db.execute(
      `UPDATE payment_webhook_events
       SET payload_json = '{}'
       WHERE payment_id IN (
         SELECT p.id FROM payments p JOIN orders o ON o.id = p.order_id WHERE o.buyer_id = $1
       )`,
      [subject.userId],
    );
    await db.execute(
      `UPDATE shipment_quotes
       SET provider_payload = NULL, updated_at = $1
       WHERE order_id IN (SELECT id FROM orders WHERE buyer_id = $2)`,
      [now, subject.userId],
    );
    await db.execute(
      `UPDATE shipments
       SET tracking_url = NULL, provider_payload = NULL, updated_at = $1
       WHERE order_id IN (SELECT id FROM orders WHERE buyer_id = $2)`,
      [now, subject.userId],
    );
    await db.execute(
      `UPDATE tracking_events
       SET description = 'Redacted event', location = NULL, raw_payload = '{}'
       WHERE shipment_id IN (
         SELECT s.id FROM shipments s JOIN orders o ON o.id = s.order_id WHERE o.buyer_id = $1
       )`,
      [subject.userId],
    );
    await db.execute(
      `UPDATE shipment_webhook_events
       SET payload_json = '{}'
       WHERE shipment_id IN (
         SELECT s.id FROM shipments s JOIN orders o ON o.id = s.order_id WHERE o.buyer_id = $1
       )`,
      [subject.userId],
    );
    await db.execute(
      `UPDATE merchant_identity_verification_requests
       SET legal_name = '[DELETED]', identity_number_hash = NULL, provider_reference = NULL,
           provider_message_id = NULL, identity_number_encrypted = NULL, identity_number_last4 = NULL,
           legal_name_encrypted = NULL, legal_name_hash = NULL, provider_result_hash = NULL,
           registered_phone_last4 = NULL, updated_at = $1
       WHERE merchant_id IN (SELECT id FROM merchants WHERE owner_user_id = $2)`,
      [now, subject.userId],
    );
    await db.execute(
      `UPDATE merchant_payout_accounts
       SET account_number_encrypted = 'deleted:' || id, account_number_last4 = '0000',
           resolved_account_name = 'Deleted user', provider_reference = NULL, updated_at = $1
       WHERE merchant_id IN (SELECT id FROM merchants WHERE owner_user_id = $2)`,
      [now, subject.userId],
    );
    await db.execute(
      `UPDATE payout_verification_attempts
       SET provider_reference_encrypted = NULL, provider_reference_hash = NULL,
           provider_reference_last4 = NULL, hosted_url_encrypted = NULL,
           failure_reason = NULL, updated_at = $1
       WHERE requested_by_user_id = $2`,
      [now, subject.userId],
    );
    await db.execute(
      `UPDATE payout_recipients
       SET provider_reference_encrypted = 'deleted:' || id,
           provider_reference_hash = md5('deleted:' || $1 || ':' || id),
           provider_reference_last4 = '0000', account_name = 'Deleted user',
           account_number_last4 = '0000', updated_at = $2
       WHERE (owner_type = 'merchant' AND owner_id IN (SELECT id FROM merchants WHERE owner_user_id = $3))
          OR (owner_type = 'creator' AND owner_id IN (SELECT id FROM creators WHERE user_id = $3))`,
      [subject.requestId, now, subject.userId],
    );
    await db.execute("UPDATE commerce_retention_events SET actor_user_id = NULL WHERE actor_user_id = $1", [subject.userId]);
  },
  async postcondition(db, { subject }) {
    const row = await db.queryOne<{ count: number }>(
      `SELECT
        (SELECT COUNT(*) FROM addresses
          WHERE user_id = $1 AND (
            recipient_name <> 'Deleted user' OR phone_number NOT LIKE 'deleted:%'
            OR line_1 <> 'Redacted' OR line_2 IS NOT NULL OR landmark IS NOT NULL
            OR latitude IS NOT NULL OR longitude IS NOT NULL
          ))
        + (SELECT COUNT(*) FROM merchants
          WHERE owner_user_id = $1 AND (whatsapp_number NOT LIKE 'deleted:%' OR description IS NOT NULL))
        + (SELECT COUNT(*) FROM creators
          WHERE user_id = $1 AND (display_name <> 'Deleted creator' OR handle NOT LIKE 'deleted-%'))
        + (SELECT COUNT(*) FROM whatsapp_flow_submissions
          WHERE user_id = $1 AND payload_redacted_json <> '{}')
        + (SELECT COUNT(*) FROM payments p JOIN orders o ON o.id = p.order_id
          WHERE o.buyer_id = $1 AND (
            p.virtual_account_number IS NOT NULL OR p.account_name IS NOT NULL
            OR p.payer_name IS NOT NULL OR p.webhook_payload IS NOT NULL
          ))
        + (SELECT COUNT(*) FROM payment_webhook_events pwe
          JOIN payments p ON p.id = pwe.payment_id JOIN orders o ON o.id = p.order_id
          WHERE o.buyer_id = $1 AND pwe.payload_json <> '{}')
        + (SELECT COUNT(*) FROM shipment_quotes sq JOIN orders o ON o.id = sq.order_id
          WHERE o.buyer_id = $1 AND sq.provider_payload IS NOT NULL)
        + (SELECT COUNT(*) FROM shipments s JOIN orders o ON o.id = s.order_id
          WHERE o.buyer_id = $1 AND (s.tracking_url IS NOT NULL OR s.provider_payload IS NOT NULL))
        + (SELECT COUNT(*) FROM tracking_events te JOIN shipments s ON s.id = te.shipment_id
          JOIN orders o ON o.id = s.order_id
          WHERE o.buyer_id = $1 AND (te.description <> 'Redacted event' OR te.location IS NOT NULL OR te.raw_payload <> '{}'))
        + (SELECT COUNT(*) FROM shipment_webhook_events swe JOIN shipments s ON s.id = swe.shipment_id
          JOIN orders o ON o.id = s.order_id
          WHERE o.buyer_id = $1 AND swe.payload_json <> '{}')
        + (SELECT COUNT(*) FROM merchant_identity_verification_requests mivr
          JOIN merchants m ON m.id = mivr.merchant_id
          WHERE m.owner_user_id = $1 AND (
            mivr.legal_name <> '[DELETED]' OR mivr.identity_number_hash IS NOT NULL
            OR mivr.provider_reference IS NOT NULL OR mivr.identity_number_encrypted IS NOT NULL
            OR mivr.legal_name_encrypted IS NOT NULL
          ))
        + (SELECT COUNT(*) FROM merchant_payout_accounts mpa JOIN merchants m ON m.id = mpa.merchant_id
          WHERE m.owner_user_id = $1 AND (
            mpa.account_number_encrypted NOT LIKE 'deleted:%' OR mpa.account_number_last4 <> '0000'
            OR mpa.resolved_account_name <> 'Deleted user' OR mpa.provider_reference IS NOT NULL
          ))
        + (SELECT COUNT(*) FROM payout_verification_attempts
          WHERE requested_by_user_id = $1 AND (
            provider_reference_encrypted IS NOT NULL OR provider_reference_hash IS NOT NULL
            OR provider_reference_last4 IS NOT NULL OR hosted_url_encrypted IS NOT NULL
          ))
        + (SELECT COUNT(*) FROM payout_recipients pr
          WHERE (
            (pr.owner_type = 'merchant' AND pr.owner_id IN (SELECT id FROM merchants WHERE owner_user_id = $1))
            OR (pr.owner_type = 'creator' AND pr.owner_id IN (SELECT id FROM creators WHERE user_id = $1))
          ) AND (
            pr.provider_reference_encrypted NOT LIKE 'deleted:%' OR pr.provider_reference_last4 <> '0000'
            OR pr.account_name <> 'Deleted user' OR pr.account_number_last4 <> '0000'
          ))
        + (SELECT COUNT(*) FROM commerce_retention_events WHERE actor_user_id = $1)
        + (SELECT COUNT(*) FROM commerce_demand_ledger_entries WHERE buyer_id = $1) AS count`,
      [subject.userId],
    );
    return outcomeForCount(row?.count);
  },
});

const providerHandler: PrivacyDomainHandler = {
  category: "provider_records",
  handlerVersion: "neo-privacy-providers-v1",
  async inventory(db, subject) {
    const rows = await db.query<{ provider: string; source: string }>(
      `SELECT me.provider, 'whatsapp_messages' AS source
       FROM message_events me JOIN chat_sessions cs ON cs.id = me.chat_session_id
       WHERE cs.user_id = $1 OR cs.phone_number = $2
       UNION ALL
       SELECT p.provider, 'payments' AS source
       FROM payments p JOIN orders o ON o.id = p.order_id WHERE o.buyer_id = $1
       UNION ALL
       SELECT s.provider, 'shipments' AS source
       FROM shipments s JOIN orders o ON o.id = s.order_id WHERE o.buyer_id = $1
       UNION ALL
       SELECT pva.provider, 'payout_identity' AS source
       FROM payout_verification_attempts pva WHERE pva.requested_by_user_id = $1
       UNION ALL
       SELECT scc.provider, 'seller_catalogue' AS source
       FROM seller_catalog_connections scc WHERE scc.authorized_by_user_id = $1
       UNION ALL
       SELECT msc.provider_id AS provider, 'merchant_system' AS source
       FROM merchant_system_connections msc
       JOIN merchants merchant ON merchant.id = msc.merchant_id
       WHERE merchant.owner_user_id = $1
       ORDER BY provider, source`,
      [subject.userId, subject.phoneNumber],
    );
    const sourcesByProvider = new Map<string, Set<string>>();
    for (const row of rows) {
      if (["mock", "mock-hosted", "local", "test", "manual", "disabled"].includes(row.provider)) continue;
      const sources = sourcesByProvider.get(row.provider) ?? new Set<string>();
      sources.add(row.source);
      sourcesByProvider.set(row.provider, sources);
    }
    return [...sourcesByProvider.entries()].map(([provider, sources]) => ({
      operation: "provider_delete",
      provider,
      subjectReference: `${provider}:${subject.userId}`,
      evidence: { sources: [...sources].sort() },
    }));
  },
  async plan(db, subject, now) {
    await planHandlerTasks(db, providerHandler, subject, now);
  },
  async execute(db, context) {
    if (context.task.operation === "verify_postcondition" && context.task.evidence.emptyInventory === true) return;
    const evidence = context.task.evidence;
    if (evidence.outcome === "deleted" && typeof evidence.reviewedByUserId === "string") {
      if (context.task.provider === "meta") {
        await db.execute(
          `UPDATE seller_catalog_connections
           SET status = 'revoked', business_name = 'Deleted business',
               whatsapp_business_account_id = NULL, catalog_id = NULL, catalog_name = NULL,
               available_catalogs_json = '[]', access_token_encrypted = NULL,
               access_token_hash = NULL, access_token_expires_at = NULL, last_error = NULL,
               updated_at = $1
           WHERE authorized_by_user_id = $2`,
          [context.now, context.subject.userId],
        );
      }
      await db.execute(
        `UPDATE products SET status = 'hidden', updated_at = $1 WHERE id IN (
           SELECT product.neo_product_id FROM merchant_system_product_projections product
           JOIN merchant_system_connections connection ON connection.id = product.connection_id
           JOIN merchants merchant ON merchant.id = connection.merchant_id
           WHERE merchant.owner_user_id = $2 AND connection.provider_id = $3
         )`,
        [context.now, context.subject.userId, context.task.provider],
      );
      await db.execute(
        `UPDATE product_variants SET status = 'inactive', quantity_available = 0, reserved_quantity = 0, updated_at = $1 WHERE id IN (
           SELECT variant.neo_variant_id FROM merchant_system_variant_projections variant
           JOIN merchant_system_connections connection ON connection.id = variant.connection_id
           JOIN merchants merchant ON merchant.id = connection.merchant_id
           WHERE merchant.owner_user_id = $2 AND connection.provider_id = $3
         )`,
        [context.now, context.subject.userId, context.task.provider],
      );
      await db.execute(
        `DELETE FROM merchant_system_variant_projections WHERE merchant_id IN (
           SELECT id FROM merchants WHERE owner_user_id = $1
         ) AND connection_id IN (
           SELECT id FROM merchant_system_connections WHERE provider_id = $2
         )`,
        [context.subject.userId, context.task.provider],
      );
      await db.execute(
        `DELETE FROM merchant_system_product_projections WHERE merchant_id IN (
           SELECT id FROM merchants WHERE owner_user_id = $1
         ) AND connection_id IN (
           SELECT id FROM merchant_system_connections WHERE provider_id = $2
         )`,
        [context.subject.userId, context.task.provider],
      );
      await db.execute(
        `DELETE FROM merchant_system_customer_projections WHERE merchant_id IN (
           SELECT id FROM merchants WHERE owner_user_id = $1
         ) AND connection_id IN (
           SELECT id FROM merchant_system_connections WHERE provider_id = $2
         )`,
        [context.subject.userId, context.task.provider],
      );
      await db.execute(
        `DELETE FROM merchant_system_order_projections WHERE merchant_id IN (
           SELECT id FROM merchants WHERE owner_user_id = $1
         ) AND connection_id IN (
           SELECT id FROM merchant_system_connections WHERE provider_id = $2
         )`,
        [context.subject.userId, context.task.provider],
      );
      await db.execute(
        `UPDATE merchant_system_connections
         SET status = 'revoked', provider_state = 'disabled', reads_enabled = FALSE,
             sync_enabled = FALSE, writes_enabled = FALSE, credential_secret_ref = NULL,
             external_account_id = 'deleted:' || id, sync_cursor = NULL, last_failure_code = NULL,
             revoked_at = COALESCE(revoked_at, $1), updated_at = $2
         WHERE provider_id = $3 AND merchant_id IN (
           SELECT id FROM merchants WHERE owner_user_id = $4
         )`,
        [context.now, context.now, context.task.provider, context.subject.userId],
      );
      return;
    }
    if (await activeLegalHold(db, context.subject.requestId, "provider_records", context.task.provider ?? "", context.now)) return;
    throw new ProviderEvidenceRequiredError(context.task.provider ?? "unknown");
  },
  async postcondition(db, context) {
    if (context.task.operation === "verify_postcondition" && context.task.evidence.emptyInventory === true) {
      return { fulfilled: true, reasonCode: "no_records" };
    }
    if (await activeLegalHold(db, context.subject.requestId, "provider_records", context.task.provider ?? "", context.now)) {
      return { fulfilled: true, reasonCode: "legal_hold_applied" };
    }
    if (context.task.evidence.outcome !== "deleted" || typeof context.task.evidence.reviewedByUserId !== "string") {
      return { fulfilled: false, reasonCode: "provider_evidence_required" };
    }
    if (context.task.provider === "meta") {
      const row = await db.queryOne<{ count: number }>(
        `SELECT COUNT(*) AS count FROM seller_catalog_connections
         WHERE authorized_by_user_id = $1 AND (
           status <> 'revoked' OR access_token_encrypted IS NOT NULL OR access_token_hash IS NOT NULL
           OR whatsapp_business_account_id IS NOT NULL OR catalog_id IS NOT NULL
         )`,
        [context.subject.userId],
      );
      if (Number(row?.count ?? 0) > 0) return { fulfilled: false, reasonCode: "postcondition_failed" };
    }
    const merchantSystem = await db.queryOne<{ count: number }>(
      `SELECT COUNT(*) AS count FROM merchant_system_connections connection
       JOIN merchants merchant ON merchant.id = connection.merchant_id
       WHERE merchant.owner_user_id = $1 AND connection.provider_id = $2 AND (
         connection.status <> 'revoked' OR connection.provider_state <> 'disabled'
         OR connection.reads_enabled = TRUE OR connection.sync_enabled = TRUE OR connection.writes_enabled = TRUE
         OR connection.credential_secret_ref IS NOT NULL OR connection.external_account_id NOT LIKE 'deleted:%'
         OR EXISTS (SELECT 1 FROM merchant_system_product_projections product WHERE product.connection_id = connection.id)
         OR EXISTS (SELECT 1 FROM merchant_system_variant_projections variant WHERE variant.connection_id = connection.id)
         OR EXISTS (SELECT 1 FROM merchant_system_customer_projections customer WHERE customer.connection_id = connection.id)
         OR EXISTS (SELECT 1 FROM merchant_system_order_projections orders WHERE orders.connection_id = connection.id)
       )`,
      [context.subject.userId, context.task.provider],
    );
    if (Number(merchantSystem?.count ?? 0) > 0) return { fulfilled: false, reasonCode: "postcondition_failed" };
    return { fulfilled: true, reasonCode: "handler_complete" };
  },
};

const retentionHandler = defineHandler({
  category: "retention_preferences",
  handlerVersion: "neo-privacy-retention-v2",
  operation: "delete",
  async inventory(db, subject) {
    const items: PrivacyInventoryItem[] = [{ operation: "delete", subjectReference: `user:${subject.userId}` }];
    if (await hasParticipantProfileMemory(db, subject.userId)) {
      items.push({ operation: "delete", subjectReference: `profile-memory:${subject.userId}` });
    }
    return items;
  },
  async execute(db, { subject, now, task }) {
    if (task.subjectReference === `profile-memory:${subject.userId}`) {
      return await eraseParticipantProfileMemory(db, subject.userId);
    }
    await fulfilRetentionPrivacyDeletion(db, subject.userId, now);
  },
  async postcondition(db, { subject, task }) {
    if (task.subjectReference === `profile-memory:${subject.userId}`) {
      return outcomeForCount(Number(await hasParticipantProfileMemory(db, subject.userId)));
    }
    const row = await db.queryOne<{ count: number }>(
      `SELECT
        (SELECT COUNT(*) FROM buyer_notification_deliveries WHERE buyer_id = $1)
        + (SELECT COUNT(*) FROM buyer_notification_consents WHERE buyer_id = $1)
        + (SELECT COUNT(*) FROM buyer_saved_intents WHERE buyer_id = $1) AS count`,
      [subject.userId],
    );
    return outcomeForCount(row?.count);
  },
});

export const privacyFulfilmentRegistry: readonly PrivacyDomainHandler[] = [
  identityHandler,
  conversationHandler,
  uploadHandler,
  commerceHandler,
  providerHandler,
  retentionHandler,
];

export async function runPrivacyFulfilment(db: AppDatabase, input: RunPrivacyFulfilmentInput): Promise<PrivacyFulfilmentTask[]> {
  const { userId, requestId, phoneNumber } = input.subject, began = performance.now();
  const clock = () => new Date(Date.parse(input.now) + performance.now() - began).toISOString();
  const run = async (transaction: AppDatabase, canonicalPhone?: string) => {
    // Another request already erased this account, so the number may be someone else's by now. Only the account's own id is used then.
    const erased = !!await transaction.queryOne("SELECT 1 AS erased FROM users WHERE id = $1 AND identity_state = 'erased' AND phone_number <> $2", [userId, phoneNumber]);
    if (input.executionEnabled) await stopPersonalNeoTasks(transaction, userId, requestId, input.now, erased ? undefined : canonicalPhone);
    return await fulfilPrivacyRequest(transaction, erased ? { ...input, subject: { ...input.subject, phoneNumber: deletedSubjectReference(input.subject) } } : input, clock);
  };
  if (!input.executionEnabled) return await run(db);
  return canonicalParticipantPhoneKeyOf(phoneNumber)
    ? await withCanonicalParticipantLock(db, phoneNumber, run)
    : await db.transaction(run);
}

async function fulfilPrivacyRequest(db: AppDatabase, input: RunPrivacyFulfilmentInput, clock: () => string): Promise<PrivacyFulfilmentTask[]> {
  const lifecycle = createPlatformLifecycleRecorder(db, {
    traceId: `privacy:${input.subject.requestId}`,
    tenantId: "neo",
    domain: "commerce",
    sourceType: "privacy_request",
    sourceId: input.subject.requestId,
    actorId: input.subject.userId,
    executionId: input.subject.requestId,
  });
  await lifecycle.record({
    eventKey: `${input.subject.requestId}:fulfilment:${PRIVACY_FULFILMENT_PLAN_VERSION}:requested`,
    stage: "action",
    outcome: "started",
    code: "privacy.fulfilment.requested",
    occurredAt: input.now,
    metadata: {
      planVersion: PRIVACY_FULFILMENT_PLAN_VERSION,
      executionEnabled: input.executionEnabled,
    },
  });
  for (const handler of privacyFulfilmentRegistry) await handler.plan(db, input.subject, input.now);

  // Loss of access comes before any category: the person's Homes participant is erased (its
  // sessions, proofs and queued work keyed by the number) while the number and the queue keys
  // are still intact, and a legal hold on a category never keeps that access alive.
  let sharedHomes: string[] = [];
  if (input.executionEnabled) {
    const { holds, shared } = await eraseHomesParticipants(db, { userId: input.subject.userId, requestId: input.subject.requestId, now: input.now });
    sharedHomes = shared;
    // An open Homes safety report and its evidence stay with the safety team until it is closed,
    // at most HOMES_ERASURE_HOLD_DAYS. Recorded for the request's history; counts only.
    if (holds) {
      await lifecycle.record({
        eventKey: `${input.subject.requestId}:homes:safety_report_held`,
        stage: "action",
        outcome: "completed",
        code: "privacy.fulfilment.homes_safety_report_held",
        occurredAt: input.now,
        metadata: { holds, maxDays: HOMES_ERASURE_HOLD_DAYS },
      });
    }
  }

  for (const category of [
    "retention_preferences",
    "conversation_records",
    "private_uploads",
    "commerce_records",
    "provider_records",
    "identity_profile",
  ] satisfies PrivacyFulfilmentCategory[]) {
    const handler = privacyFulfilmentRegistry.find((candidate) => candidate.category === category)!;
    const tasks = (await privacyFulfilmentTasksForRequest(db, input.subject.requestId)).filter((task) => task.category === category);
    for (const task of tasks) {
      if (task.status === "cancelled") continue;
      const holdScope = task.provider ?? task.subjectReference;
      const held = await activeLegalHold(db, input.subject.requestId, category, holdScope, input.now);
      if (task.status === "completed" && !(input.executionEnabled && await leftSinceCompleted(db, handler, input, task, held))) continue;
      if (!input.executionEnabled) {
        await updateTask(db, task, "blocked", "execution_disabled", input.now, input.actor, {});
        continue;
      }
      // Nothing was found at first. Records that came later have their own step, and maybe their own hold, so this one leaves them alone.
      if (task.operation === "verify_postcondition" && tasks.length > 1 && handler !== identityHandler) {
        await updateTask(db, task, "completed", "no_records", input.now, input.actor, {});
        continue;
      }
      // A Homes participant was left because it may hold someone else's data. Neither a legal hold nor another open step hides that. The
      // account keeps its number until staff have separated the two, so the next run can still find this person's participant.
      if (category === "identity_profile" && sharedHomes.length) {
        await updateTask(db, task, "blocked", "homes_participant_shared", input.now, input.actor, { homesParticipantIds: sharedHomes });
        continue;
      }
      if (held) {
        await updateTask(db, task, "completed", "legal_hold_applied", input.now, input.actor, { holdScope });
        continue;
      }
      if (category === "identity_profile") {
        const otherIncomplete = (await privacyFulfilmentTasksForRequest(db, input.subject.requestId))
          .some((candidate) => candidate.category !== category && candidate.status !== "completed" && candidate.status !== "cancelled");
        if (otherIncomplete) {
          await updateTask(db, task, "blocked", "dependency_pending", input.now, input.actor, {});
          continue;
        }
      }

      const currentTask = (await privacyFulfilmentTasksForRequest(db, input.subject.requestId)).find((candidate) => candidate.id === task.id)!;
      const attempt = currentTask.attemptCount + 1;
      try {
        const claimed = await db.execute(
          `UPDATE privacy_fulfilment_tasks
           SET status = 'processing', attempt_count = attempt_count + 1, lease_owner = 'privacy-inline',
               lease_expires_at = $1, reason_code = NULL, updated_at = $2
           WHERE id = $3 AND status IN ('pending', 'retry', 'blocked', 'completed')`,
          [input.now, input.now, task.id],
        );
        if (claimed.changes !== 1) continue;
        await lifecycle.record({
          eventKey: `${task.id}:attempt:${attempt}:started`,
          stage: "action",
          outcome: "started",
          code: "privacy.fulfilment.task.started",
          occurredAt: input.now,
          metadata: {
            category,
            operation: task.operation,
            handlerVersion: handler.handlerVersion,
            attempt,
          },
        });
        const processingTask = (await privacyFulfilmentTasksForRequest(db, input.subject.requestId)).find((candidate) => candidate.id === task.id) ?? currentTask;
        const context = { subject: input.subject, task: processingTask, now: input.now, clock, uploadStorage: input.uploadStorage, again: await erasedBefore(db, task) };
        await handler.execute(db, context);
        const result = await handler.postcondition(db, {
          ...context,
          task: (await privacyFulfilmentTasksForRequest(db, input.subject.requestId)).find((candidate) => candidate.id === task.id) ?? processingTask,
        });
        if (!result.fulfilled) {
          await updateTask(db, task, "blocked", result.reasonCode, input.now, input.actor, {});
          await lifecycle.record({
            eventKey: `${task.id}:attempt:${attempt}:blocked`,
            stage: "action",
            outcome: "blocked",
            code: `privacy.fulfilment.${result.reasonCode}`,
            occurredAt: input.now,
            metadata: { category, operation: task.operation, attempt },
          });
        } else {
          await updateTask(db, task, "completed", result.reasonCode, input.now, input.actor, {});
          await lifecycle.record({
            eventKey: `${task.id}:attempt:${attempt}:completed`,
            stage: "action",
            outcome: "completed",
            code: `privacy.fulfilment.${result.reasonCode}`,
            occurredAt: input.now,
            metadata: { category, operation: task.operation, attempt },
          });
        }
      } catch (error) {
        const reasonCode = error instanceof ProviderEvidenceRequiredError ? "provider_evidence_required" : "execution_failed";
        await updateTask(db, task, "blocked", reasonCode, input.now, input.actor, {
          error: error instanceof Error ? error.message : String(error),
        });
        await lifecycle.record({
          eventKey: `${task.id}:attempt:${attempt}:blocked`,
          stage: "action",
          outcome: "blocked",
          code: `privacy.fulfilment.${reasonCode}`,
          occurredAt: input.now,
          metadata: {
            category,
            operation: task.operation,
            attempt,
            errorType: error instanceof Error ? error.name : "unknown",
          },
        });
      }
    }
  }

  return await privacyFulfilmentTasksForRequest(db, input.subject.requestId);
}

/**
 * While a deletion waits on a later step, the account can still be used. A step that already completed then runs again when its proof no
 * longer holds, or when the legal hold it stopped for has ended. A step that found nothing stays done: what came later has its own step.
 * The identity step has no such proof. It comes last, so it runs again only after a hold.
 */
async function leftSinceCompleted(
  db: AppDatabase, handler: PrivacyDomainHandler, { subject, now }: RunPrivacyFulfilmentInput, task: PrivacyFulfilmentTask, held: boolean,
): Promise<boolean> {
  if (task.reasonCode === "legal_hold_applied") return !held;
  if (task.operation === "verify_postcondition" || handler === identityHandler) return false;
  return !(await handler.postcondition(db, { subject, task, now, again: true })).fulfilled;
}

/** Whether this step erased its records in an earlier run. Stopping for a legal hold is not that. */
async function erasedBefore(db: AppDatabase, task: PrivacyFulfilmentTask): Promise<boolean> {
  return !!await db.queryOne(`SELECT 1 AS erased FROM privacy_fulfilment_task_events
    WHERE privacy_fulfilment_task_id = $1 AND event_type = 'completed' AND evidence_json::jsonb->>'reasonCode' = 'handler_complete' LIMIT 1`, [task.id]);
}

export async function privacyFulfilmentTasksForRequest(db: AppDatabase, requestId: string): Promise<PrivacyFulfilmentTask[]> {
  const rows = await db.query<PrivacyFulfilmentTaskRow>(
    "SELECT * FROM privacy_fulfilment_tasks WHERE privacy_request_id = $1 ORDER BY created_at, id",
    [requestId],
  );
  return rows.map(mapTask);
}

export async function recordPrivacyProviderFulfilmentEvidence(
  db: AppDatabase,
  input: {
    actor: AuditActor;
    taskId: string;
    outcome: "deleted";
    providerReference: string;
    notes: string;
    now?: string;
  },
): Promise<PrivacyFulfilmentTask> {
  if (input.actor.actorType !== "admin") throw new Error("Only admins can review provider privacy evidence.");
  if (!input.providerReference.trim() || !input.notes.trim()) throw new Error("Provider reference and review notes are required.");
  const now = input.now ?? new Date().toISOString();
  const row = await db.queryOne<PrivacyFulfilmentTaskRow>("SELECT * FROM privacy_fulfilment_tasks WHERE id = $1", [input.taskId]);
  if (!row || row.category !== "provider_records" || !row.provider) throw new Error("Provider privacy fulfilment task not found.");
  const before = mapTask(row);
  const providerReference = input.providerReference.trim();
  const reviewNotes = input.notes.trim();
  if (
    before.evidence.outcome === input.outcome
    && before.evidence.providerReference === providerReference
    && before.evidence.reviewNotes === reviewNotes
    && before.evidence.reviewedByUserId === input.actor.actorId
  ) {
    return before;
  }
  const evidence = {
    ...before.evidence,
    outcome: input.outcome,
    providerReference,
    reviewNotes,
    reviewedByUserId: input.actor.actorId,
    reviewedAt: now,
  };
  await db.execute(
    `UPDATE privacy_fulfilment_tasks
     SET evidence_json = $1, status = 'pending', reason_code = NULL, updated_at = $2
     WHERE id = $3`,
    [JSON.stringify(evidence), now, before.id],
  );
  const after = (await privacyFulfilmentTasksForRequest(db, before.requestId)).find((task) => task.id === before.id)!;
  await insertAuditLogAsync(db, {
    actor: input.actor,
    action: "privacy_provider_fulfilment.reviewed",
    entityType: "privacy_fulfilment_task",
    entityId: before.id,
    before,
    after,
  });
  return after;
}

export async function applyPrivacyLegalHold(
  db: AppDatabase,
  input: {
    actor: AuditActor;
    requestId: string;
    category: PrivacyFulfilmentCategory;
    legalBasis: string;
    scopeReference: string;
    notes: string;
    expiresAt?: string;
    now?: string;
  },
): Promise<PrivacyLegalHold> {
  if (input.actor.actorType !== "admin") throw new Error("Only admins can apply privacy legal holds.");
  if (!input.legalBasis.trim() || !input.scopeReference.trim() || !input.notes.trim()) {
    throw new Error("Legal basis, exact scope, and review notes are required.");
  }
  const now = input.now ?? new Date().toISOString();
  const hold: PrivacyLegalHold = {
    id: randomUUID(),
    requestId: input.requestId,
    category: input.category,
    policyVersion: PRIVACY_LEGAL_HOLD_POLICY_VERSION,
    legalBasis: input.legalBasis.trim(),
    scopeReference: input.scopeReference.trim(),
    status: "active",
    reviewedByUserId: input.actor.actorId,
    reviewNotes: input.notes.trim(),
    ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
    createdAt: now,
  };
  const persistHold = () => db.transaction(async (transaction) => {
    await transaction.execute(
      `INSERT INTO privacy_legal_holds (
        id, privacy_request_id, category, policy_version, legal_basis, scope_reference, status,
        reviewed_by_user_id, review_notes, expires_at, created_at
      ) VALUES ($1, $2, $3, $4, $5, $6, 'active', $7, $8, $9, $10)`,
      [
        hold.id, hold.requestId, hold.category, hold.policyVersion, hold.legalBasis,
        hold.scopeReference, hold.reviewedByUserId, hold.reviewNotes, hold.expiresAt ?? null, hold.createdAt,
      ],
    );
    await transaction.execute(
      `INSERT INTO privacy_legal_hold_events (
        id, privacy_legal_hold_id, privacy_request_id, event_type, actor_user_id, evidence_json, created_at
      ) VALUES ($1, $2, $3, 'applied', $4, $5, $6)`,
      [randomUUID(), hold.id, hold.requestId, hold.reviewedByUserId, JSON.stringify(hold), hold.createdAt],
    );
    await insertAuditLogAsync(transaction, {
      actor: input.actor,
      action: "privacy_legal_hold.applied",
      entityType: "privacy_legal_hold",
      entityId: hold.id,
      before: null,
      after: hold,
    });
  });
  if (hold.category === "conversation_records" && hold.scopeReference.startsWith("neo-tasks:")) {
    await db.withAdvisoryLock(`privacy-request:${hold.requestId}`, async () => {
      const request = await db.queryOne<{ phone_number: string }>("SELECT phone_number FROM privacy_requests WHERE id = $1", [hold.requestId]);
      if (request && canonicalParticipantPhoneKeyOf(request.phone_number)) {
        await withCanonicalParticipantLock(db, request.phone_number, persistHold);
      } else {
        await persistHold();
      }
    });
  } else {
    await persistHold();
  }
  return hold;
}

export async function releasePrivacyLegalHold(
  db: AppDatabase,
  input: {
    actor: AuditActor;
    holdId: string;
    notes: string;
    now?: string;
  },
): Promise<PrivacyLegalHold> {
  if (input.actor.actorType !== "admin") throw new Error("Only admins can release privacy legal holds.");
  if (!input.notes.trim()) throw new Error("Legal-hold release notes are required.");
  const now = input.now ?? new Date().toISOString();
  const held = await db.queryOne<{ id: string }>("SELECT privacy_request_id AS id FROM privacy_legal_holds WHERE id = $1", [input.holdId]);
  if (!held) throw new Error("Privacy legal hold not found.");
  // A run that is working still sees the hold. The release waits for it, so it finds what the run kept and opens the request again.
  return await db.withAdvisoryLock(`privacy-request:${held.id}`, async () => await db.transaction(async (transaction) => {
    const row = await transaction.queryOne<PrivacyLegalHoldRow>("SELECT * FROM privacy_legal_holds WHERE id = $1", [input.holdId]);
    if (!row) throw new Error("Privacy legal hold not found.");
    const before = mapLegalHold(row);
    if (before.status !== "active") return before;
    const other = await transaction.queryOne(
      `SELECT 1 FROM privacy_requests own JOIN privacy_requests other ON other.user_id = own.user_id AND other.request_type = own.request_type AND other.id <> own.id
       WHERE own.id = $1 AND own.status = 'completed' AND own.coordinated_by_request_id IS NULL
         AND other.status IN ('pending', 'in_review', 'fulfilment_blocked') AND other.coordinated_by_request_id IS NULL`,
      [before.requestId],
    );
    if (other) throw new Error("This person has another open privacy request. Finish that one first, then release this hold.");
    const updated = await transaction.execute(
      `UPDATE privacy_legal_holds
       SET status = 'released', released_at = $1
       WHERE id = $2 AND status = 'active'`,
      [now, before.id],
    );
    if (updated.changes !== 1) throw new Error("Privacy legal hold changed during release.");
    await transaction.execute(
      `INSERT INTO privacy_legal_hold_events (
        id, privacy_legal_hold_id, privacy_request_id, event_type, actor_user_id, evidence_json, created_at
      ) VALUES ($1, $2, $3, 'released', $4, $5, $6)`,
      [randomUUID(), before.id, before.requestId, input.actor.actorId, JSON.stringify({ notes: input.notes.trim() }), now],
    );
    const taskScope = before.scopeReference;
    await transaction.execute(
      `UPDATE privacy_fulfilment_tasks
       SET status = 'pending', reason_code = NULL, completed_at = NULL, updated_at = $1
       WHERE privacy_request_id = $2 AND category = $3
         AND (provider = $4 OR subject_reference = $4)
         AND status = 'completed' AND reason_code = 'legal_hold_applied'`,
      [now, before.requestId, before.category, taskScope],
    );
    await transaction.execute(
      `UPDATE privacy_requests
       SET status = 'fulfilment_blocked', resolved_at = NULL,
           resolution_notes = 'A legal hold was released; retained data requires renewed fulfilment.'
       WHERE id = $1 AND status = 'completed'`,
      [before.requestId],
    );
    const afterRow = await transaction.queryOne<PrivacyLegalHoldRow>("SELECT * FROM privacy_legal_holds WHERE id = $1", [before.id]);
    const after = mapLegalHold(afterRow!);
    await insertAuditLogAsync(transaction, {
      actor: input.actor,
      action: "privacy_legal_hold.released",
      entityType: "privacy_legal_hold",
      entityId: before.id,
      before,
      after,
    });
    return after;
  }));
}

type DefineHandlerInput = {
  category: PrivacyFulfilmentCategory;
  handlerVersion: string;
  operation: PrivacyFulfilmentTask["operation"];
  inventory(db: AppDatabase, subject: PrivacyFulfilmentSubject): Promise<PrivacyInventoryItem[]>;
  execute(db: AppDatabase, context: PrivacyExecutionContext): Promise<void>;
  postcondition(db: AppDatabase, context: PrivacyExecutionContext): Promise<{ fulfilled: boolean; reasonCode: PrivacyFulfilmentReasonCode }>;
};

function defineHandler(input: DefineHandlerInput): PrivacyDomainHandler {
  const handler: PrivacyDomainHandler = {
    category: input.category,
    handlerVersion: input.handlerVersion,
    inventory: input.inventory,
    async plan(db, subject, now) {
      await planHandlerTasks(db, handler, subject, now);
    },
    execute: input.execute,
    postcondition: input.postcondition,
  };
  return handler;
}

async function planHandlerTasks(
  db: AppDatabase,
  handler: PrivacyDomainHandler,
  subject: PrivacyFulfilmentSubject,
  now: string,
): Promise<void> {
  const inventory = await handler.inventory(db, subject);
  if (inventory.length === 0) {
    const existing = await db.queryOne(
      `SELECT id FROM privacy_fulfilment_tasks
       WHERE privacy_request_id = $1 AND category = $2 AND handler_version = $3
       LIMIT 1`,
      [subject.requestId, handler.category, handler.handlerVersion],
    );
    if (existing) return;
  }
  const items = inventory.length > 0
    ? inventory
    : [{ operation: "verify_postcondition" as const, subjectReference: `none:${subject.userId}`, evidence: { emptyInventory: true } }];
  for (const item of items) {
    const idempotencyKey = `${PRIVACY_FULFILMENT_PLAN_VERSION}:${subject.requestId}:${handler.category}:${item.provider ?? "local"}:${item.subjectReference}`;
    const id = randomUUID();
    const inserted = await db.execute(
      `INSERT INTO privacy_fulfilment_tasks (
        id, privacy_request_id, plan_version, category, handler_version, operation, provider,
        subject_reference, idempotency_key, status, next_attempt_at, evidence_json, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'pending', $10, $11, $12, $13)
      ON CONFLICT (idempotency_key) DO NOTHING`,
      [
        id, subject.requestId, PRIVACY_FULFILMENT_PLAN_VERSION, handler.category, handler.handlerVersion,
        item.operation, item.provider ?? null, item.subjectReference, idempotencyKey, now,
        JSON.stringify(item.evidence ?? {}), now, now,
      ],
    );
    if (inserted.changes === 1) {
      await db.execute(
        `INSERT INTO privacy_fulfilment_task_events (
          id, privacy_fulfilment_task_id, privacy_request_id, event_type, actor_type, actor_id, evidence_json, created_at
        ) VALUES ($1, $2, $3, 'planned', 'system', 'privacy-fulfilment', $4, $5)`,
        [randomUUID(), id, subject.requestId, JSON.stringify({ category: handler.category, handlerVersion: handler.handlerVersion }), now],
      );
    }
  }
}

async function updateTask(
  db: AppDatabase,
  task: PrivacyFulfilmentTask,
  status: "blocked" | "completed",
  reasonCode: PrivacyFulfilmentReasonCode,
  now: string,
  actor: AuditActor,
  evidence: Record<string, unknown>,
): Promise<void> {
  await db.execute(
    `UPDATE privacy_fulfilment_tasks
     SET status = $1, reason_code = $2, evidence_json = (evidence_json::jsonb || $3::jsonb) - $7::text[],
         completed_at = CASE WHEN $1 = 'completed' THEN $4 ELSE NULL END,
         lease_owner = NULL, lease_expires_at = NULL, updated_at = $5
     WHERE id = $6`,
    [status, reasonCode, JSON.stringify(evidence), now, now, task.id, reasonCode === "handler_complete" ? ["erasedNumber", "erasedAt"] : []],
  );
  await db.execute(
    `INSERT INTO privacy_fulfilment_task_events (
      id, privacy_fulfilment_task_id, privacy_request_id, event_type, actor_type, actor_id, evidence_json, created_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      randomUUID(), task.id, task.requestId, status === "completed" ? "completed" : "blocked",
      actor.actorType === "admin" ? "admin" : "system", actor.actorId,
      JSON.stringify({ reasonCode, ...evidence }), now,
    ],
  );
}

async function activeLegalHold(
  db: AppDatabase,
  requestId: string,
  category: PrivacyFulfilmentCategory,
  scopeReference: string,
  now: string,
): Promise<boolean> {
  return Boolean(await db.queryOne(
    `SELECT id FROM privacy_legal_holds
     WHERE privacy_request_id = $1 AND category = $2 AND scope_reference = $3 AND status = 'active'
       AND (expires_at IS NULL OR expires_at > $4)
     LIMIT 1`,
    [requestId, category, scopeReference, now],
  ));
}

function outcomeForCount(count: number | undefined): { fulfilled: boolean; reasonCode: PrivacyFulfilmentReasonCode } {
  return Number(count ?? 0) === 0
    ? { fulfilled: true, reasonCode: "handler_complete" }
    : { fulfilled: false, reasonCode: "postcondition_failed" };
}

function deletedSubjectReference(subject: PrivacyFulfilmentSubject): string {
  return `deleted:${subject.requestId}`;
}

type PrivacyFulfilmentTaskRow = {
  id: string;
  privacy_request_id: string;
  plan_version: string;
  category: PrivacyFulfilmentCategory;
  handler_version: string;
  operation: PrivacyFulfilmentTask["operation"];
  provider: string | null;
  subject_reference: string;
  status: PrivacyFulfilmentTaskStatus;
  attempt_count: number;
  reason_code: string | null;
  evidence_json: string;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
};

type PrivacyLegalHoldRow = {
  id: string;
  privacy_request_id: string;
  category: PrivacyFulfilmentCategory;
  policy_version: string;
  legal_basis: string;
  scope_reference: string;
  status: "active" | "released" | "expired";
  reviewed_by_user_id: string;
  review_notes: string;
  expires_at: string | null;
  created_at: string;
  released_at: string | null;
};

function mapTask(row: PrivacyFulfilmentTaskRow): PrivacyFulfilmentTask {
  return {
    id: row.id,
    requestId: row.privacy_request_id,
    planVersion: row.plan_version,
    category: row.category,
    handlerVersion: row.handler_version,
    operation: row.operation,
    ...(row.provider ? { provider: row.provider } : {}),
    subjectReference: row.subject_reference,
    status: row.status,
    attemptCount: Number(row.attempt_count),
    ...(row.reason_code ? { reasonCode: row.reason_code } : {}),
    evidence: JSON.parse(row.evidence_json) as Record<string, unknown>,
    ...(row.completed_at ? { completedAt: row.completed_at } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapLegalHold(row: PrivacyLegalHoldRow): PrivacyLegalHold {
  return {
    id: row.id,
    requestId: row.privacy_request_id,
    category: row.category,
    policyVersion: row.policy_version,
    legalBasis: row.legal_basis,
    scopeReference: row.scope_reference,
    status: row.status,
    reviewedByUserId: row.reviewed_by_user_id,
    reviewNotes: row.review_notes,
    ...(row.expires_at ? { expiresAt: row.expires_at } : {}),
    createdAt: row.created_at,
    ...(row.released_at ? { releasedAt: row.released_at } : {}),
  };
}

class ProviderEvidenceRequiredError extends Error {
  constructor(provider: string) {
    super(`Reviewed deletion evidence is required for provider ${provider}.`);
  }
}
