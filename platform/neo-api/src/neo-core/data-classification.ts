export const NEO_CORE_DATA_CLASSIFICATION_VERSION = "neo-core-data-classification-v1" as const;

function cols(list: string): readonly string[] {
  return list.split(/\s+/).filter(Boolean);
}

export type NeoCoreDataRetention = {
  kind: "while_active" | "fixed_days" | "days_after_expiry" | "legal_hold";
  days?: number;
  note: string;
};

export type NeoCoreDataDeletion = {
  method: "cascade_on_workspace_delete" | "revoke_and_expire" | "immutable_audit_minimize" | "participant_erase" | "operator_managed";
  note: string;
};

/**
 * How Homes participant erasure treats each text or JSON column of a table. Every such column
 * is in exactly one list; the ratchet in neo-core-workspace-audit.test.ts fails on any column
 * left out, so a new free-text column cannot ship without a decision.
 */
export type ParticipantErasureColumns = {
  /**
   * SQL conditions ($1 = tenant, $2 = participant), each on one indexed column, selecting the
   * rows the participant wrote or owns. Erasure replaces every non-empty redact, redactDistinct
   * and redactJson value in these rows whole, except the writtenByOthers columns. Required when
   * the table has such columns.
   */
  owner?: readonly string[];
  /**
   * SQL conditions selecting rows another person wrote about something the participant is a
   * party to (a booking with its agent profile, a report on its listing or about its
   * inspection). In these rows only a value that itself names the participant's number is
   * replaced whole; the row's other values stay.
   */
  party?: readonly string[];
  /**
   * Redacted columns that only someone other than the participant writes, even in the rows the
   * owner conditions select: a staff or system note on the participant's listing, an agent's
   * quote on its request, a staff reason on its report. Treated as in party rows: replaced whole
   * only when the value names the number, unless listed in staffText. Text the participant writes
   * itself (such as the report and evidence it wrote as agent) or text copied from it (such as its
   * area label in risk evidence) never belongs here. Each must also be in redact, redactDistinct or
   * redactJson.
   */
  writtenByOthers?: readonly string[];
  /**
   * The writtenByOthers columns that staff or the system write (not another participant). They
   * keep their wording: in owner and party rows only the number is cut out, replaced by
   * "[number removed]" (homes_privacy_cut_number; a value that would still name the number becomes
   * "[erased]"). Text another participant wrote stays replaced whole when it names the number.
   */
  staffText?: readonly string[];
  /**
   * How a row belongs to a safety report that an erasure hold keeps unchanged until it is
   * released: through its report ID, or through the reported listing's ID. "not_held" records
   * that the table's text proceeds at erasure even for a held report's listing (homes_listings
   * itself: counterparties read it, so the hold keeps a staff-only copy instead). Required for every
   * table with redacted columns and a listing or report column (see the ratchet).
   */
  heldBy?: { report: string } | { listing: string } | "not_held";
  /** Free text that can hold participant data: replaced whole by "[erased]". */
  redact?: readonly string[];
  /** Free text under a UNIQUE constraint: replaced by "[erased] #<row id>", so replacements never collide. */
  redactDistinct?: readonly string[];
  /** JSON text that can hold participant data: replaced whole by {"privacyErased":true}. */
  redactJson?: readonly string[];
  /** Personal columns a dedicated erasure step deletes, clears, replaces with a marker or stub. */
  erasedByStep?: readonly string[];
  /** Machine values: IDs, codes, enums, timestamps, amounts, digests, hashes, storage keys. */
  structured?: readonly string[];
  /** Text that never holds participant data, such as catalogue or policy text. */
  notPersonal?: readonly string[];
  /** Staff-authored free text erasure does not reach yet; listed as a follow-up in the PR. */
  deferred?: readonly string[];
};

export type NeoCoreTableClassification = {
  table: string;
  category: "workspace_metadata" | "membership" | "invitation" | "public_access" | "audit" | "identity";
  privacySensitiveFields: string[];
  /** Columns explicitly reviewed as not personal. Required for tables created from migration 172 on. */
  nonSensitiveFields?: string[];
  retention: NeoCoreDataRetention;
  deletion: NeoCoreDataDeletion;
  legalHold: "supported" | "not_applicable";
  participantErasure?: ParticipantErasureColumns;
};

const fields = (list: string) => [...cols(list)];

export const NEO_CORE_DATA_CLASSIFICATION: readonly NeoCoreTableClassification[] = [
  {
    table: "neo_item_matches", category: "workspace_metadata",
    privacySensitiveFields: fields("participant_id request_id reference reasons declined_at"),
    nonSensitiveFields: fields("id request_version item_version rule_version created_at updated_at"),
    retention: { kind: "while_active", note: "Keep match history and declines while both records exist." },
    deletion: { method: "participant_erase", note: "Deleting either participant's request or listing cascades to its matches." },
    legalHold: "not_applicable",
  },
  {
    table: "neo_personal_items", category: "workspace_metadata",
    privacySensitiveFields: fields("reference participant_id facts web_facts review"),
    nonSensitiveFields: fields("version state expires_at review_until"),
    retention: { kind: "while_active", note: "Keep the owner's listing until participant erasure." },
    deletion: { method: "participant_erase", note: "Delete on owner erasure or deletion." },
    legalHold: "not_applicable",
  },
  {
    table: "neo_personal_item_versions", category: "audit",
    privacySensitiveFields: fields("reference facts"),
    nonSensitiveFields: fields("version state expires_at recorded_at"),
    retention: { kind: "while_active", note: "Keep revision history with the listing." },
    deletion: { method: "participant_erase", note: "Cascade with the erased listing." },
    legalHold: "not_applicable",
  },
  {
    table: "neo_notification_attempts", category: "audit",
    privacySensitiveFields: fields("id delivery_id claim provider_reference"),
    nonSensitiveFields: fields("provider account_id address_id environment mode state estimated_minor currency observed_minor started_at updated_at"),
    retention: { kind: "while_active", note: "Keep attempts with the owning delivery. No message body is stored." },
    deletion: { method: "participant_erase", note: "Cascade when the participant’s delivery is erased." },
    legalHold: "not_applicable",
  },
  {
    table: "neo_notification_deliveries", category: "workspace_metadata",
    privacySensitiveFields: fields("id participant_id period_scope outbox_id offer"),
    nonSensitiveFields: fields("route_id period_key period_ends_at state reason_code created_at updated_at"),
    retention: { kind: "while_active", note: "Keep delivery outcomes and offers for participant history." },
    deletion: { method: "participant_erase", note: "Delete the participant’s deliveries and scrub their outbox commands." },
    legalHold: "not_applicable",
  },
  {
    table: "neo_notification_ingress", category: "workspace_metadata",
    privacySensitiveFields: fields("inbox_event_id phone window_at command purpose"),
    nonSensitiveFields: fields("receipt_order route_id route_binding"),
    retention: { kind: "while_active", note: "Held only until the facts are applied to a participant." },
    deletion: { method: "participant_erase", note: "Delete by phone, and whenever the owning inbox event is erased." },
    legalHold: "not_applicable",
  },
  {
    table: "neo_job_daily_reports", category: "workspace_metadata",
    privacySensitiveFields: fields("participant_id task_id"),
    nonSensitiveFields: fields("report_date outcome provenance discovered prepared submitted failed needs_input created_at"),
    retention: { kind: "while_active", note: "Keep daily application counts for the owning task." },
    deletion: { method: "participant_erase", note: "Delete the participant’s job reports." },
    legalHold: "not_applicable",
  },
  {
    table: "neo_notification_intents", category: "workspace_metadata",
    privacySensitiveFields: fields("id participant_id workspace_id task_id deduplication_key supersede_key intent delivery_id seen_at"),
    nonSensitiveFields: fields("route_id purpose delivery_mode expires_at digest_due_at created_at ordinal suppressed_reason"),
    retention: { kind: "while_active", note: "Keep bounded structured updates for participant history." },
    deletion: { method: "participant_erase", note: "Delete the participant’s intents." },
    legalHold: "not_applicable",
  },
  {
    table: "neo_notification_templates", category: "workspace_metadata",
    privacySensitiveFields: fields(""),
    nonSensitiveFields: fields("provider account_id environment name language version purpose event_types category status variables quick_replies last_verified_at"),
    retention: { kind: "while_active", note: "Keep operator-managed template versions and verification state." },
    deletion: { method: "operator_managed", note: "Templates contain no participant data. Operators retire them." },
    legalHold: "not_applicable",
  },
  {
    table: "neo_notification_permissions", category: "workspace_metadata",
    privacySensitiveFields: fields("participant_id scope_key granted paused_until weekends_only stopped_receipt_order"),
    nonSensitiveFields: fields("scope"),
    retention: { kind: "while_active", note: "Keep current consent and pauses while the participant uses Neo." },
    deletion: { method: "participant_erase", note: "Delete the participant’s grants and pauses." },
    legalHold: "not_applicable",
  },
  {
    table: "neo_notification_preferences", category: "workspace_metadata",
    privacySensitiveFields: fields("participant_id last_receipt_order opted_out opted_out_at marketing_opted_out paused_until timezone quiet_from quiet_to daily_cap digest_minute weekly_day delivery_preference include_no_change"),
    nonSensitiveFields: fields(""),
    retention: { kind: "while_active", note: "Keep while the participant uses Neo." },
    deletion: { method: "participant_erase", note: "Delete the participant’s preferences." },
    legalHold: "not_applicable",
  },
  {
    table: "neo_notification_windows", category: "workspace_metadata",
    privacySensitiveFields: fields("participant_id"),
    nonSensitiveFields: fields("route_id route_binding last_inbound_at"),
    retention: { kind: "while_active", note: "Keep the latest timestamp for the verified participant route." },
    deletion: { method: "participant_erase", note: "Delete the participant’s route windows." },
    legalHold: "not_applicable",
  },
  {
    table: "neo_cost_rates", category: "audit", privacySensitiveFields: [],
    nonSensitiveFields: [...cols("id provider product model operation market category unit currency effective_at expires_at tiers source_record volume_group monthly_free_units markup_bps source_url verified_on confidence import_sequence")],
    retention: { kind: "while_active", note: "Preserve historical operating cost pricing evidence." },
    deletion: { method: "operator_managed", note: "Immutable reference data without participant links." },
    legalHold: "not_applicable",
  },
  {
    table: "neo_cost_fx_rates", category: "audit", privacySensitiveFields: [],
    nonSensitiveFields: [...cols("id currency effective_on expires_on ngn_minor_per_minor source_url verified_on confidence")],
    retention: { kind: "while_active", note: "Preserve historical operating cost pricing evidence." },
    deletion: { method: "operator_managed", note: "Immutable reference data without participant links." },
    legalHold: "not_applicable",
  },
  {
    table: "neo_cost_events", category: "audit",
    privacySensitiveFields: [...cols("id workspace_id participant_id scope_key task_id activity_id conversation_id correlation_id source_operation_id attempt_id receipt_ref reconciliation_ref corrects_id")],
    nonSensitiveFields: [...cols("retry capability budget_category provider product model operation market category unit quantity free_quantity volume_position currency amount_minor avoided_ngn_minor rate_id fx_rate_id fx_ratio fx_on ngn_minor occurred_at recorded_at environment disposition state outcome revision")],
    retention: { kind: "while_active", note: "Keep cost and correction evidence with the corresponding scoped owner." },
    deletion: { method: "participant_erase", note: "Erase identifiable events with the participant or workspace. Shared volume totals are anonymous." },
    legalHold: "not_applicable",
  },
  {
    table: "neo_cost_volumes", category: "audit", privacySensitiveFields: [],
    nonSensitiveFields: [...cols("environment bucket_key month quantity line_sequence returned_quantity")],
    retention: { kind: "while_active", note: "Preserve anonymous provider-account totals for allowance and tier reconciliation." },
    deletion: { method: "operator_managed", note: "No tenant or participant identifiers." },
    legalHold: "not_applicable",
  },
  {
    table: "neo_cost_allocation_versions", category: "audit",
    privacySensitiveFields: [...cols("id event_id")],
    nonSensitiveFields: [...cols("version basis unallocated_weight total_weight recorded_at")],
    retention: { kind: "while_active", note: "Keep versioned allocation bases with their cost evidence." },
    deletion: { method: "participant_erase", note: "Cascade from the owning cost evidence." },
    legalHold: "not_applicable",
  },
  {
    table: "neo_cost_allocation_shares", category: "audit",
    privacySensitiveFields: [...cols("id version_id workspace_id participant_id task_id")],
    nonSensitiveFields: [...cols("weight amount_minor ngn_minor")],
    retention: { kind: "while_active", note: "Keep shares while their allocation and destination are retained." },
    deletion: { method: "participant_erase", note: "Delete destination shares at erasure and restore their value to unallocated cost." },
    legalHold: "not_applicable",
  },
  {
    table: "neo_cost_budget_limits", category: "audit",
    privacySensitiveFields: [...cols("id workspace_id participant_id scope_key task_id")],
    nonSensitiveFields: [...cols("environment capability budget_category provider period effective_at expires_at soft_ngn_minor hard_ngn_minor")],
    retention: { kind: "while_active", note: "Keep policy versions with their owner for budget decisions." },
    deletion: { method: "participant_erase", note: "Delete incompatible personal policy metadata at erasure or workspace deletion." },
    legalHold: "not_applicable",
  },
  {
    table: "neo_cost_reservations", category: "audit",
    privacySensitiveFields: [...cols("id workspace_id participant_id scope_key task_id source_operation_id attempt_id correlation_id policy_ids soft_limit_ids settled_event_id released_by_user_id")],
    nonSensitiveFields: [...cols("environment capability budget_category provider category occurred_at reserved_at reserved_ngn_minor settled_at released_at release_reason")],
    retention: { kind: "while_active", note: "Preserve unresolved holds across periods and policy versions." },
    deletion: { method: "participant_erase", note: "Delete identifiable holds at participant or workspace erasure." },
    legalHold: "not_applicable",
  },
  {
    table: "neo_cost_metering_gaps", category: "audit",
    privacySensitiveFields: [...cols("workspace_id participant_id source_operation_id correlation_id task_id resolved_by_user_id")],
    nonSensitiveFields: [...cols("source capability occurred_at recorded_at provider budget_category resolved_at resolution_reason")],
    retention: { kind: "while_active", note: "Delete the gap once the source observation succeeds." },
    deletion: { method: "participant_erase", note: "Delete identifiable gaps at participant or workspace erasure." },
    legalHold: "not_applicable",
  },
  {
    table: "neo_tasks", category: "workspace_metadata",
    privacySensitiveFields: ["id", "participant_id", "tenant_id", "owner_key", "origin_homes_participant_id", "initiated_by_user_id", "parent_id", "goal_id", "purpose", "evidence_ref", "approval_id", "actor_id", "event_key", "request_fingerprint"],
    nonSensitiveFields: ["origin_tenant_id", "origin_domain", "ordinal", "definition_version", "min_successful_children", "state", "state_version", "execution_epoch", "paused_from", "wait_reason", "deadline_at", "changed_at", "event_occurred_at", "evidence_kind", "operation", "reason_code", "actor_kind"],
    retention: { kind: "while_active", note: "Keep the task and its terminal outcome for owner history until erasure or workspace deletion." },
    deletion: { method: "participant_erase", note: "Stop personal tasks at erasure. Remove the graph and owned data unless the task inventory is under an active hold." },
    legalHold: "supported",
  },
  {
    table: "neo_task_dependencies", category: "workspace_metadata",
    privacySensitiveFields: ["owner_key", "parent_id", "task_id", "prerequisite_id"],
    nonSensitiveFields: [],
    retention: { kind: "while_active", note: "Keep with the owning task graph." },
    deletion: { method: "participant_erase", note: "Cascade with the erased task graph or deleted workspace." },
    legalHold: "supported",
  },
  {
    table: "neo_task_events", category: "audit",
    privacySensitiveFields: ["task_id", "owner_key", "actor_id", "event_key", "request_fingerprint", "evidence_ref"],
    nonSensitiveFields: ["state_version", "execution_epoch", "definition_version", "operation", "reason_code", "from_state", "to_state", "actor_kind", "occurred_at", "recorded_at", "deadline_at", "min_successful_children", "evidence_kind"],
    retention: { kind: "while_active", note: "Keep with the owning task. History contains no task text or provider payload." },
    deletion: { method: "participant_erase", note: "Cascade with the erased task graph or deleted workspace." },
    legalHold: "supported",
  },
  {
    table: "neo_task_evidence", category: "audit",
    privacySensitiveFields: ["task_id", "id", "effect_id", "unknown_fact_id", "ancestor_epochs"],
    nonSensitiveFields: ["kind", "execution_epoch", "occurred_at", "received_at", "provider_occurred_at", "wait_version", "consumed_version"],
    retention: { kind: "while_active", note: "Keep verified fact references with their task." },
    deletion: { method: "participant_erase", note: "Cascade with the erased task graph or deleted workspace." },
    legalHold: "supported",
  },
  {
    table: "neo_task_wake_rules", category: "workspace_metadata",
    privacySensitiveFields: ["id", "task_id", "rule"],
    nonSensitiveFields: ["revision", "registration_version", "effective_at", "next_index", "next_due_at", "status", "wait_version", "restore_wait"],
    retention: { kind: "while_active", note: "Keep with the owning task, including the schedule and opaque expected source in the rule. No message content." },
    deletion: { method: "participant_erase", note: "Stop at erasure and cascade with the erased task or deleted workspace. An active task hold retains the stopped rule." },
    legalHold: "supported",
  },
  {
    table: "neo_task_wake_signals", category: "audit",
    privacySensitiveFields: ["rule_id", "event_id"],
    nonSensitiveFields: ["revision", "received_at"],
    retention: { kind: "while_active", note: "Keep only the opaque event reference and receipt metadata with the task, including superseded registrations." },
    deletion: { method: "participant_erase", note: "Cascade with the owning rule. An active task hold retains the receipt without enabling consumption." },
    legalHold: "supported",
  },
  {
    table: "neo_task_wake_occurrences", category: "audit",
    privacySensitiveFields: ["id", "rule_id", "ancestor_epochs", "outbox_id"],
    nonSensitiveFields: ["occurrence_key", "revision", "task_epoch", "wait_version", "due_at", "missed_count", "kind", "status"],
    retention: { kind: "while_active", note: "Keep wake and ancestor references with the owning task. The outbox carries only the opaque occurrence ID and a local outcome." },
    deletion: { method: "participant_erase", note: "Fence outstanding wakes and scrub the outbox payload and outcome at erasure, even under hold. Cascade occurrence history with its erased rule." },
    legalHold: "supported",
  },
  {
    table: "neo_reminders", category: "workspace_metadata",
    privacySensitiveFields: ["task_id", "participant_id", "route_id", "request", "snoozed_from"],
    nonSensitiveFields: ["done_at", "created_at"],
    retention: { kind: "while_active", note: "Keep a reminder's timing with its owning task." },
    deletion: { method: "participant_erase", note: "Cascade with the erased task." },
    legalHold: "supported",
  },
  {
    table: "neo_task_erased_participants", category: "identity",
    privacySensitiveFields: ["participant_id", "privacy_request_id"],
    nonSensitiveFields: [],
    retention: { kind: "while_active", note: "Keep the execution revocation while the canonical identity row remains." },
    deletion: { method: "revoke_and_expire", note: "Keep only the opaque ID during erasure and remove it if that identity is physically deleted." },
    legalHold: "not_applicable",
  },
  {
    table: "neo_worker_checkpoints", category: "audit",
    privacySensitiveFields: [],
    nonSensitiveFields: ["instance_id", "role", "checked_at", "stopped_at", "dropped"],
    retention: { kind: "fixed_days", days: 7, note: "Periodic privacy cleanup removes expired process checkpoints." },
    deletion: { method: "operator_managed", note: "Process-only checkpoint. It has no participant or workspace binding." },
    legalHold: "not_applicable",
    participantErasure: { notPersonal: ["instance_id", "role", "checked_at", "stopped_at", "dropped"] },
  },
  {
    table: "neo_provider_attempt_minutes", category: "audit",
    privacySensitiveFields: [],
    nonSensitiveFields: ["minute", "environment", "capability", "outcome", "attempts", "elapsed_ms"],
    retention: { kind: "fixed_days", days: 7, note: "Periodic privacy cleanup removes expired minute totals." },
    deletion: { method: "operator_managed", note: "Aggregate counters without any link to a person, trace or workspace." },
    legalHold: "not_applicable",
    participantErasure: { notPersonal: ["minute", "environment", "capability", "outcome", "attempts", "elapsed_ms"] },
  },
  {
    table: "neo_opportunity_sources", category: "workspace_metadata",
    privacySensitiveFields: [],
    nonSensitiveFields: [...cols("id source_key kind endpoint_url link_hosts issuer_key issuer_name authoritative exhaustive max_requests_per_day min_interval_seconds stale_after_seconds refresh_sequence next_fetch_at consecutive_failures checkpoint")],
    retention: { kind: "while_active", note: "Registered public sources and their read state." },
    deletion: { method: "operator_managed", note: "Public source data. It has no participant or workspace binding." },
    legalHold: "not_applicable",
  },
  {
    table: "neo_opportunity_source_permissions", category: "workspace_metadata",
    privacySensitiveFields: [],
    nonSensitiveFields: [...cols("sequence source_id scope decision reason evidence_url effective_from effective_until review_at decided_at")],
    retention: { kind: "while_active", note: "Append-only rights decisions. The platform audit log holds the operator." },
    deletion: { method: "operator_managed", note: "Public source data. It has no participant or workspace binding." },
    legalHold: "not_applicable",
  },
  {
    table: "neo_opportunity_runs", category: "workspace_metadata",
    privacySensitiveFields: [],
    nonSensitiveFields: [...cols("id source_id started_at finished_at outcome reason requests bytes parsed rejected changed withdrawn")],
    retention: { kind: "while_active", note: "Request quota ledger and usage counters." },
    deletion: { method: "operator_managed", note: "Public source data. It has no participant or workspace binding." },
    legalHold: "not_applicable",
  },
  {
    table: "neo_opportunities", category: "workspace_metadata",
    privacySensitiveFields: [],
    nonSensitiveFields: [...cols("id status facts provenance conflicts deadline_at last_verified_at fresh_until permitted_until search possible_duplicate_of created_at")],
    retention: { kind: "while_active", note: "Canonical public opportunity facts." },
    deletion: { method: "operator_managed", note: "Public source data. It has no participant or workspace binding." },
    legalHold: "not_applicable",
  },
  {
    table: "neo_opportunity_listings", category: "workspace_metadata",
    privacySensitiveFields: [],
    nonSensitiveFields: [...cols("id source_id external_id opportunity_id requisition_key canonical_url duplicate_key original_url record content_hash version state missing_since first_seen_at last_verified_at last_run_id")],
    retention: { kind: "while_active", note: "Current public record from each source." },
    deletion: { method: "operator_managed", note: "Public source data. It has no participant or workspace binding." },
    legalHold: "not_applicable",
  },
  {
    table: "neo_opportunity_listing_versions", category: "workspace_metadata",
    privacySensitiveFields: [],
    nonSensitiveFields: [...cols("listing_id version change content_hash record observed_at")],
    retention: { kind: "while_active", note: "Public version history for provenance." },
    deletion: { method: "operator_managed", note: "Public source data. It has no participant or workspace binding." },
    legalHold: "not_applicable",
  },
  {
    table: "neo_opportunity_preferences", category: "workspace_metadata",
    privacySensitiveFields: [...cols("participant_id preferences confirmed_at")],
    nonSensitiveFields: [],
    retention: { kind: "while_active", note: "Confirmed job preferences last until the participant changes, deletes or erases them." },
    deletion: { method: "participant_erase", note: "The users erasure trigger deletes the participant's rows." },
    legalHold: "not_applicable",
  },
  {
    table: "neo_opportunity_marks", category: "workspace_metadata",
    privacySensitiveFields: [...cols("participant_id opportunity_id mark marked_at")],
    nonSensitiveFields: [],
    retention: { kind: "while_active", note: "Applied and dismissed opportunities prevent repeats." },
    deletion: { method: "participant_erase", note: "The users erasure trigger deletes the participant's rows." },
    legalHold: "not_applicable",
  },
  {
    table: "neo_demand_requests", category: "workspace_metadata",
    privacySensitiveFields: [...cols("participant_id fingerprint state requirements version expires_at confirmed_at created_at updated_at")],
    nonSensitiveFields: [...cols("id")],
    retention: { kind: "while_active", note: "Private product requests last, finished ones included, until the participant is erased." },
    deletion: { method: "participant_erase", note: "eraseParticipantDemandRequests deletes the participant's rows. Deleting the user cascades." },
    legalHold: "not_applicable",
  },
  {
    table: "neo_demand_reviews", category: "workspace_metadata",
    privacySensitiveFields: [...cols("tenant_id route_binding participant_id request_id expected_version action proposal status consent_epoch created_at expires_at")],
    nonSensitiveFields: [...cols("id")],
    retention: { kind: "while_active", note: "A proposal can be approved for 15 minutes and its content is cleared once used. Expired rows are deleted in bounded batches by the worker's periodic cleanup and when another review opens. No fixed deletion time is promised, and nothing is deleted while neither runs." },
    deletion: { method: "participant_erase", note: "eraseParticipantDemandRequests deletes the participant's rows. Deleting the user or request cascades." },
    legalHold: "not_applicable",
  },
  {
    table: "neo_demand_request_sources", category: "workspace_metadata",
    privacySensitiveFields: [...cols("participant_id source_key")],
    nonSensitiveFields: [...cols("request_id")],
    retention: { kind: "while_active", note: "Event keys last as long as the request they created or matched." },
    deletion: { method: "participant_erase", note: "Cascades with the erased request." },
    legalHold: "not_applicable",
  },
  {
    table: "neo_firecrawl_reads",
    category: "workspace_metadata",
    privacySensitiveFields: ["participant_user_id", "request_json", "result_json", "cursor", "source_addresses"],
    nonSensitiveFields: ["id", "workspace_id", "task_id", "request_id", "provider_id", "revision_id",
      "policy_digest", "request_digest", "operation", "state", "reason", "reserved_credits", "used_credits",
      "reserved_pages", "provider_job_id", "cached_read_id", "polls", "received_results", "crawl_errors_checked",
      "fetched_at", "deadline", "expires_at", "submitted_at", "booked_at", "cost_basis", "source_erased", "settlement_version"],
    retention: { kind: "while_active", note: "Public evidence expires in 15 minutes, settled rows in 30 days. Unresolved records keep the minimum needed to reconcile a held charge." },
    deletion: { method: "cascade_on_workspace_delete", note: "Workspace deletion cascades. The users erasure trigger clears participant ownership, source addresses, requests, results and cursors. Unknown erased rows settle only at the full held amount." },
    legalHold: "not_applicable",
  },
  {
    table: "neo_firecrawl_credit_buckets",
    category: "audit",
    privacySensitiveFields: [],
    nonSensitiveFields: ["provider_id", "workspace_id", "scope_key", "month", "credits", "pages", "cache_hits", "detached_credits"],
    retention: { kind: "while_active", note: "Monthly usage and standing hold amounts survive detail pruning for credit reconciliation." },
    deletion: { method: "cascade_on_workspace_delete", note: "Scoped amounts cascade. Provider-level amounts have no workspace, participant or source address and retain detached holds." },
    legalHold: "not_applicable",
  },
  {
    table: "neo_provider_definitions", category: "workspace_metadata",
    privacySensitiveFields: [],
    nonSensitiveFields: ["id", "provider_key"],
    retention: { kind: "while_active", note: "Platform catalogue identifiers are retained for historical provider bindings." },
    deletion: { method: "operator_managed", note: "No participant records. Retain identifiers while referenced by a target." },
    legalHold: "not_applicable",
  },
  {
    table: "neo_provider_targets", category: "workspace_metadata",
    privacySensitiveFields: ["draft_manifest"],
    nonSensitiveFields: ["id", "provider_id", "target_key", "environment", "generation", "draft_digest", "draft_source"],
    retention: { kind: "while_active", note: "Replace drafts in place. Retain target identifiers for historical revisions." },
    deletion: { method: "operator_managed", note: "No participant records. Drafts may contain an operator secret reference only." },
    legalHold: "not_applicable",
  },
  {
    table: "neo_provider_revisions", category: "workspace_metadata",
    privacySensitiveFields: ["manifest"],
    nonSensitiveFields: ["id", "target_id", "revision", "source", "schema_version", "digest", "reason", "changed_fields", "previous_revision_id", "published_at"],
    retention: { kind: "while_active", note: "Retain immutable releases for compatibility and reconciliation." },
    deletion: { method: "immutable_audit_minimize", note: "No participant records. Erasure of publication actor identifiers uses the existing platform audit log." },
    legalHold: "not_applicable",
  },
  {
    table: "neo_assistant_preferences", category: "workspace_metadata",
    privacySensitiveFields: ["participant_id", "value", "source_event_id"],
    nonSensitiveFields: ["tenant_id", "purpose", "kind", "consented_at", "expires_at"],
    retention: { kind: "fixed_days", days: 90, note: "An explicitly saved reply preference expires 90 days after the last save." },
    deletion: { method: "participant_erase", note: "Forgetting clears the choice immediately. Privacy fulfilment erases all remaining choices under its scoped hold rules." },
    legalHold: "supported",
  },
  {
    table: "neo_profile_memory", category: "workspace_metadata",
    privacySensitiveFields: ["participant_id", "value", "source_event", "consent_source_event"],
    retention: { kind: "fixed_days", days: 90, note: "Consent and choices expire 90 days after grant." },
    deletion: { method: "participant_erase", note: "Withdrawal clears the category immediately. Privacy fulfilment erases all participant rows under its scoped hold rules. Workspace deletion cascades." },
    legalHold: "supported",
  },
  {
    table: "neo_profile_memory_events", category: "audit",
    privacySensitiveFields: ["participant_id", "source_event", "supersedes_source_event"],
    retention: { kind: "fixed_days", days: 90, note: "Confirmation and replay evidence has no saved choices. It expires after 90 days." },
    deletion: { method: "participant_erase", note: "Privacy fulfilment deletes confirmation evidence under its scoped hold rules. Workspace deletion cascades." },
    legalHold: "supported",
  },
  {
    table: "neo_browser_runs", category: "workspace_metadata",
    privacySensitiveFields: ["actor_user_id", "credential_ref", "confirmation_id"],
    retention: { kind: "while_active", note: "Synthetic fixture execution metadata only. The run deadline bounds execution. No credentials, page content or browser state is retained." },
    deletion: { method: "cascade_on_workspace_delete", note: "The run is removed when its workspace is deleted. Audit and confirmation records follow their own retention rules." },
    legalHold: "not_applicable",
  },
  {
    table: "neo_application_attempts", category: "workspace_metadata",
    privacySensitiveFields: ["actor_user_id", "task_id", "opportunity_id", "opportunity_keys", "packet_binding", "dispatch_ref", "issuer_receipt"],
    nonSensitiveFields: ["run_id", "workspace_id", "origin", "receipt_checks", "dispatched_at_ms", "next_receipt_check_ms", "rejection"],
    retention: { kind: "while_active", note: "Synthetic dispatch and receipt references fence duplicate applications. Applicant answers and documents are excluded." },
    deletion: { method: "participant_erase", note: "The users erasure trigger deletes the participant's rows. Deleting the fixture run or workspace also deletes them." },
    legalHold: "not_applicable",
  },
  {
    table: "neo_procedure_versions", category: "workspace_metadata",
    privacySensitiveFields: [],
    retention: { kind: "while_active", note: "Keep published contracts for historical runs, including after deprecation." },
    deletion: { method: "cascade_on_workspace_delete", note: "Versions cascade with the workspace." },
    legalHold: "not_applicable",
  },
  {
    table: "neo_procedure_runs", category: "workspace_metadata",
    privacySensitiveFields: ["actor_user_id", "session_id", "request_key", "inputs_json", "evidence_json", "confirmation_id"],
    retention: { kind: "while_active", note: "Runs and allowlisted evidence follow the workspace and initiating participant." },
    deletion: { method: "cascade_on_workspace_delete", note: "Runs cascade with the workspace version or participant. Queue and confirmation records follow their own retention rules." },
    legalHold: "not_applicable",
  },
  {
    table: "neo_context_compactions",
    category: "workspace_metadata",
    privacySensitiveFields: ["owner_user_id", "chat_session_id", "through_message_id", "snapshot_json", "result_json"],
    retention: { kind: "while_active", note: "Keeps minimized replay evidence while the workspace, owner, conversation and anchor message exist." },
    deletion: { method: "cascade_on_workspace_delete", note: "Cascades with workspace, owner, conversation or anchor deletion, including conversation privacy fulfilment." },
    legalHold: "not_applicable",
  },
  {
    table: "neo_report_schedules",
    category: "workspace_metadata",
    privacySensitiveFields: ["recipient_user_id", "selection_json"],
    retention: { kind: "while_active", note: "Retains schedule settings and recipient until workspace or recipient deletion." },
    deletion: { method: "cascade_on_workspace_delete", note: "Cascades with workspace or recipient deletion." },
    legalHold: "not_applicable",
  },
  {
    table: "neo_report_deliveries",
    category: "workspace_metadata",
    privacySensitiveFields: ["report_json"],
    retention: { kind: "while_active", note: "Stores aggregate reports with their delivery status. Current report authorization is required to read." },
    deletion: { method: "cascade_on_workspace_delete", note: "Cascades with workspace or recipient deletion through the schedule." },
    legalHold: "not_applicable",
  },
  {
    table: "neo_external_connections", category: "workspace_metadata",
    privacySensitiveFields: ["target_ref", "credential_ciphertext"],
    retention: { kind: "while_active", note: "Connection history stays with its workspace. Revocation and failed authentication clear the encrypted credentials." },
    deletion: { method: "cascade_on_workspace_delete", note: "Workspace deletion removes the connection, its account key and the registry link. Shared registry targets contain no workspace account key." },
    legalHold: "not_applicable",
  },
  {
    table: "neo_external_webhook_keys", category: "workspace_metadata", privacySensitiveFields: ["webhook_key_digest"],
    retention: { kind: "while_active", note: "Keep all signing key digests for the connection lifetime, including through revocation, to prevent reuse." },
    deletion: { method: "cascade_on_workspace_delete", note: "Signing key digests cascade with their workspace connection." },
    legalHold: "not_applicable",
  },
  {
    table: "neo_external_commands", category: "workspace_metadata", privacySensitiveFields: ["subject_id", "idempotency_digest"],
    retention: { kind: "while_active", note: "Command history records reconciliation and prevents repeat dispatch within each connection generation." },
    deletion: { method: "cascade_on_workspace_delete", note: "Command state cascades with its workspace connection." },
    legalHold: "not_applicable",
  },
  {
    table: "neo_external_receipts", category: "audit", privacySensitiveFields: ["event_digest", "body_digest"],
    retention: { kind: "while_active", note: "Keep receipt digests and outcomes with the command to detect duplicates." },
    deletion: { method: "cascade_on_workspace_delete", note: "Receipts cascade with their command. Raw callback bodies are never stored." },
    legalHold: "not_applicable",
  },
  {
    table: "neo_workspaces",
    category: "workspace_metadata",
    privacySensitiveFields: ["address", "city", "region"],
    retention: { kind: "while_active", note: "Retained while the workspace is active or archived for operational recovery; erasure follows #105/#138." },
    deletion: { method: "cascade_on_workspace_delete", note: "Workspace deletion cascades to new Neo Core child tables; Commerce/Homes legacy tables are outside this graph." },
    legalHold: "supported",
  },
  {
    table: "neo_workspace_roles",
    category: "workspace_metadata",
    privacySensitiveFields: [],
    retention: { kind: "while_active", note: "Role templates remain while workspace exists." },
    deletion: { method: "cascade_on_workspace_delete", note: "Cascades with workspace deletion." },
    legalHold: "not_applicable",
  },
  {
    table: "neo_workspace_members",
    category: "membership",
    privacySensitiveFields: ["user_id", "invited_by_user_id"],
    retention: { kind: "while_active", note: "Membership history is retained while workspace exists; revoked rows are retained for audit until erasure." },
    deletion: { method: "cascade_on_workspace_delete", note: "Cascades with workspace deletion; participant erasure must pseudonymize or remove membership per #105." },
    legalHold: "supported",
  },
  {
    table: "neo_workspace_member_scopes",
    category: "membership",
    privacySensitiveFields: [],
    retention: { kind: "while_active", note: "Scopes follow member lifecycle." },
    deletion: { method: "cascade_on_workspace_delete", note: "Cascades with member/workspace deletion." },
    legalHold: "not_applicable",
  },
  {
    table: "neo_workspace_invitations",
    category: "invitation",
    privacySensitiveFields: ["invited_phone_number", "accepted_by_user_id"],
    retention: { kind: "fixed_days", days: 90, note: "Pending invitations expire; accepted/revoked invitation evidence is retained for up to 90 days unless a legal hold applies." },
    deletion: { method: "revoke_and_expire", note: "Tokens are hashed only; phone/status rows expire and are removed by retention/erasure workflows." },
    legalHold: "supported",
  },
  {
    table: "neo_public_access_tokens",
    category: "public_access",
    privacySensitiveFields: ["created_by_user_id", "revoked_by_user_id"],
    retention: { kind: "fixed_days", days: 90, note: "Revoked/expired tokens are retained for 90 days of audit evidence; active tokens expire within 90 days." },
    deletion: { method: "revoke_and_expire", note: "Raw tokens are never stored; token hashes are revoked/expired and removed by retention/erasure workflows." },
    legalHold: "supported",
  },
  {
    table: "neo_workspace_audit_events",
    category: "audit",
    privacySensitiveFields: ["actor_user_id"],
    retention: { kind: "legal_hold", note: "Audit events are immutable while retained; metadata is redacted/minimized and retention follows legal hold policy." },
    deletion: { method: "immutable_audit_minimize", note: "PII is excluded from metadata; pseudonymous actor references follow #105 erasure policy without mutating historical events." },
    legalHold: "supported",
  },
  {
    table: "neo_application_definition_versions",
    category: "audit",
    privacySensitiveFields: [],
    retention: { kind: "legal_hold", note: "Published version canonical JSON is immutable for historical replay." },
    deletion: { method: "immutable_audit_minimize", note: "Rows are immutable; erasure follows #105 review without rewriting published definitions." },
    legalHold: "supported",
  },
  {
    table: "neo_application_definitions",
    category: "workspace_metadata",
    privacySensitiveFields: ["name"],
    retention: { kind: "while_active", note: "Drafts remain while the workspace/definition exists; retirement preserves versions." },
    deletion: { method: "cascade_on_workspace_delete", note: "Cascades with workspace deletion subject to immutable version/audit restrictions." },
    legalHold: "supported",
  },
  {
    table: "neo_programme_capacity_changes",
    category: "audit",
    privacySensitiveFields: ["proposed_by_user_id", "decided_by_user_id"],
    retention: { kind: "while_active", note: "Capacity change decisions retained with programme." },
    deletion: { method: "cascade_on_workspace_delete", note: "Cascades with instance/workspace deletion." },
    legalHold: "not_applicable",
  },
  {
    table: "neo_programme_instances",
    category: "workspace_metadata",
    privacySensitiveFields: [],
    retention: { kind: "while_active", note: "Programme instance and version binding retained while active/archived." },
    deletion: { method: "cascade_on_workspace_delete", note: "Cascades with workspace deletion; historical versions/audit remain protected." },
    legalHold: "supported",
  },
  {
    table: "neo_programme_payment_events",
    category: "audit",
    privacySensitiveFields: ["provider_event_key"],
    retention: { kind: "while_active", note: "Deduplicated payment evidence retained with programme history." },
    deletion: { method: "cascade_on_workspace_delete", note: "Cascades with submission/workspace deletion; provider evidence erasure per #105." },
    legalHold: "supported",
  },
  {
    table: "neo_programme_submissions",
    category: "workspace_metadata",
    privacySensitiveFields: ["answers_json", "created_by_user_id"],
    retention: { kind: "while_active", note: "Submission answers retained for programme history; privacy erasure coordinated with #105." },
    deletion: { method: "cascade_on_workspace_delete", note: "Cascades with instance/workspace deletion; answer erasure follows #105 policy." },
    legalHold: "supported",
  },
  {
    table: "neo_programme_payment_intents",
    category: "workspace_metadata",
    privacySensitiveFields: ["operation_key", "provider_reference", "checkout_url"],
    retention: { kind: "while_active", note: "Payment reservations expire independently of their recorded history." },
    deletion: { method: "revoke_and_expire", note: "Remove expired reservations after reconciling provider evidence, before deleting their parent submission." },
    legalHold: "supported",
  },
  {
    table: "neo_programme_payment_receipts",
    category: "audit",
    privacySensitiveFields: ["provider_event_id", "provider_transaction_id"],
    retention: { kind: "legal_hold", note: "Verified allocations and reconciliation receipts support payment history and refund review." },
    deletion: { method: "immutable_audit_minimize", note: "Retains payment references and amounts for reconciliation without raw provider payloads." },
    legalHold: "supported",
  },
  {
    table: "neo_programme_payment_refunds",
    category: "audit",
    privacySensitiveFields: ["provider_case_reference"],
    retention: { kind: "legal_hold", note: "Signed refunds retain the amount and their allocation or reconciliation state." },
    deletion: { method: "immutable_audit_minimize", note: "Provider payment references remain restricted and raw refund payloads are not stored." },
    legalHold: "supported",
  },
  {
    table: "neo_programme_payment_refund_allocations",
    category: "audit",
    privacySensitiveFields: ["provider_case_reference"],
    retention: { kind: "legal_hold", note: "Append-only links join signed refunds to their recorded balance adjustments." },
    deletion: { method: "immutable_audit_minimize", note: "Retains scoped evidence references without storing raw provider payloads." },
    legalHold: "supported",
  },
  {
    table: "neo_records",
    category: "workspace_metadata",
    privacySensitiveFields: ["data_json", "created_by_user_id", "updated_by_user_id"],
    retention: { kind: "while_active", note: "Record data retained while the workspace/instance exists; archived records are preserved for history until erasure follows #105." },
    deletion: { method: "cascade_on_workspace_delete", note: "Record deletion cascades from instance/workspace but is blocked while append-only history exists (see neo_record_history); record PII erasure follows #105 policy." },
    legalHold: "supported",
  },
  {
    table: "neo_record_relationships",
    category: "workspace_metadata",
    privacySensitiveFields: ["created_by_user_id"],
    retention: { kind: "while_active", note: "Relationship edges retained while the owning records/instance exist." },
    deletion: { method: "cascade_on_workspace_delete", note: "Cascades with records/instance/workspace deletion; record deletion is blocked while append-only history exists." },
    legalHold: "not_applicable",
  },
  {
    table: "neo_record_history",
    category: "audit",
    privacySensitiveFields: ["actor_user_id", "before_json", "after_json"],
    retention: { kind: "legal_hold", note: "Append-only record revisions are immutable while retained; erasure follows #105 without rewriting historical revisions." },
    deletion: { method: "immutable_audit_minimize", note: "Rows are immutable via a Postgres UPDATE/DELETE trigger and the record FK is ON DELETE RESTRICT, so records/instances/workspaces with history cannot be deleted; explicit erasure is deferred to #105." },
    legalHold: "supported",
  },
  {
    table: "neo_record_imports",
    category: "workspace_metadata",
    privacySensitiveFields: ["created_by_user_id", "preview_json", "result_json"],
    retention: { kind: "while_active", note: "Import preview/result rows retained for idempotency replay while the workspace exists." },
    deletion: { method: "cascade_on_workspace_delete", note: "Cascades with instance/workspace deletion; source CSV bytes are never stored, only preview diagnostics and result record ids." },
    legalHold: "supported",
  },
  {
    table: "neo_workflow_runs",
    category: "workspace_metadata",
    privacySensitiveFields: ["answers_json"],
    retention: { kind: "while_active", note: "Prior submission snapshots are retained with their programme for review history." },
    deletion: { method: "immutable_audit_minimize", note: "Review snapshots require the programme retention and erasure process." },
    legalHold: "supported",
  },
  {
    table: "neo_workflow_tasks",
    category: "workspace_metadata",
    privacySensitiveFields: ["assigned_user_id"],
    retention: { kind: "while_active", note: "Task assignments follow the approval run." },
    deletion: { method: "immutable_audit_minimize", note: "Retained with review decision evidence." },
    legalHold: "supported",
  },
  {
    table: "neo_workflow_history",
    category: "audit",
    privacySensitiveFields: ["actor_user_id", "target_user_id", "reason"],
    retention: { kind: "legal_hold", note: "Reviewer decisions and changes are retained as approval evidence." },
    deletion: { method: "immutable_audit_minimize", note: "Reasons are restricted to scoped readers and excluded from the workspace audit chain." },
    legalHold: "supported",
  },
  {
    table: "neo_workflow_step_up",
    category: "public_access",
    privacySensitiveFields: ["secret_hash"],
    retention: { kind: "fixed_days", days: 1, note: "One-time verification expires with the decision preview and is removed after use or by the deadline worker." },
    deletion: { method: "revoke_and_expire", note: "Raw step-up secrets are never stored." },
    legalHold: "not_applicable",
  },
  {
    table: "neo_application_message_recipients", category: "membership", privacySensitiveFields: ["recipient_user_id"],
    retention: { kind: "while_active", note: "Recipient binding stays with the submission and its message history." },
    deletion: { method: "cascade_on_workspace_delete", note: "Retire message history before deleting the recipient binding." },
    legalHold: "supported",
  },
  {
    table: "neo_application_message_preferences", category: "public_access", privacySensitiveFields: ["recipient_user_id"],
    retention: { kind: "while_active", note: "Keep the recipient's current opt-in or opt-out for the workspace and purpose." },
    deletion: { method: "cascade_on_workspace_delete", note: "Workspace deletion removes recipient preferences." },
    legalHold: "supported",
  },
  {
    table: "neo_application_message_channels", category: "workspace_metadata", privacySensitiveFields: ["route_key"],
    retention: { kind: "while_active", note: "Keep the approved route and budget while the workspace uses the channel." },
    deletion: { method: "cascade_on_workspace_delete", note: "Channel configuration contains a route reference and no credentials." },
    legalHold: "not_applicable",
  },
  {
    table: "neo_application_message_templates", category: "workspace_metadata", privacySensitiveFields: ["approved_by_user_id", "body"],
    retention: { kind: "while_active", note: "Keep each approved template with its pinned application version." },
    deletion: { method: "immutable_audit_minimize", note: "Remove message references before deleting retired templates." },
    legalHold: "supported",
  },
  {
    table: "neo_application_message_handover", category: "workspace_metadata", privacySensitiveFields: [],
    retention: { kind: "while_active", note: "Keep the latest handover state for the bound submission." },
    deletion: { method: "cascade_on_workspace_delete", note: "Recipient binding deletion removes its handover state." },
    legalHold: "supported",
  },
  {
    table: "neo_application_messages", category: "workspace_metadata", privacySensitiveFields: ["recipient_user_id", "provider_reference", "occurrence_key", "rendered_body"],
    retention: { kind: "while_active", note: "Delivery state and cost support retries, history and evidence." },
    deletion: { method: "immutable_audit_minimize", note: "Retains scoped references and delivery evidence without recipient contact addresses or raw provider payloads." },
    legalHold: "supported",
  },
  {
    table: "neo_application_message_delivery_events", category: "audit", privacySensitiveFields: ["provider_reference", "provider_event_id"],
    retention: { kind: "while_active", note: "Keep verified delivery outcomes with their message history." },
    deletion: { method: "immutable_audit_minimize", note: "Normalizes provider outcomes and retains no raw provider payload." },
    legalHold: "supported",
  },
  {
    table: "neo_communication_campaigns", category: "workspace_metadata",
    privacySensitiveFields: ["created_by", "approved_by", "excluded_recipient_ids"],
    retention: { kind: "while_active", note: "Keep campaign approval and budget evidence with delivery history." },
    deletion: { method: "immutable_audit_minimize", note: "Retain only scoped references and counts in audit evidence." },
    legalHold: "supported",
  },
  {
    table: "neo_communication_campaign_targets", category: "membership",
    privacySensitiveFields: ["recipient_user_id", "submission_id"],
    retention: { kind: "while_active", note: "The approved audience supports suppression and delivery evidence." },
    deletion: { method: "cascade_on_workspace_delete", note: "Removing the campaign removes its approved audience." },
    legalHold: "supported",
  },
  {
    table: "neo_form_drafts",
    category: "workspace_metadata",
    privacySensitiveFields: ["duplicate_key"],
    retention: { kind: "while_active", note: "Draft binding and revision follow the associated programme submission." },
    deletion: { method: "cascade_on_workspace_delete", note: "Cascades with the associated programme submission; answers remain in the existing classified submission row." },
    legalHold: "supported",
  },
  {
    table: "neo_form_submission_receipts",
    category: "public_access",
    privacySensitiveFields: ["public_access_token_id"],
    retention: { kind: "while_active", note: "A retry receipt stays with its form draft and access link." },
    deletion: { method: "cascade_on_workspace_delete", note: "Cascades with the form draft or its public access link." },
    legalHold: "supported",
  },
  {
    table: "neo_scheduled_actions",
    category: "workspace_metadata",
    privacySensitiveFields: [],
    retention: { kind: "while_active", note: "Action references follow the programme instance and the linked outbox command." },
    deletion: { method: "cascade_on_workspace_delete", note: "The schedule reference cascades with its programme. Outbox and audit history follow their own retention rules." },
    legalHold: "supported",
  },
  {
    table: "neo_document_policies", category: "workspace_metadata", privacySensitiveFields: [],
    retention: { kind: "while_active", note: "The sealed policy follows its published definition." },
    deletion: { method: "cascade_on_workspace_delete", note: "Cascades with the published definition after dependent requests are removed." },
    legalHold: "supported",
  },
  {
    table: "neo_document_requests", category: "workspace_metadata", privacySensitiveFields: [],
    retention: { kind: "while_active", note: "The request follows its owning submission." },
    deletion: { method: "cascade_on_workspace_delete", note: "Cascades with the submission after file cleanup." },
    legalHold: "supported",
  },
  {
    table: "neo_document_revisions", category: "workspace_metadata", privacySensitiveFields: ["display_name", "storage_key", "content_hash", "scan_digest", "operation_key", "uploaded_by_token_id"],
    retention: { kind: "while_active", note: "The sealed policy sets the file's validity and deletion dates. The revision retains a minimal history record after removal." },
    deletion: { method: "cascade_on_workspace_delete", note: "Remove private bytes before deleting the request or workspace records." },
    legalHold: "supported",
  },
  {
    table: "neo_document_review_events", category: "audit", privacySensitiveFields: ["reviewer_user_id"],
    retention: { kind: "while_active", note: "Keep reviewer decisions with the revision history." },
    deletion: { method: "cascade_on_workspace_delete", note: "Cascades with the revision." },
    legalHold: "supported",
  },
  {
    table: "neo_document_reminders", category: "workspace_metadata", privacySensitiveFields: [],
    retention: { kind: "while_active", note: "A reminder tracks the request or revision that produced it." },
    deletion: { method: "cascade_on_workspace_delete", note: "Cascades with the request or revision." },
    legalHold: "supported",
  },
  {
    table: "neo_verification_requests",
    category: "membership",
    privacySensitiveFields: ["subject_user_id"],
    retention: { kind: "while_active", note: "Verification expires after 30 days. The request stores only minimal consent and status until erasure." },
    deletion: { method: "cascade_on_workspace_delete", note: "Authorized erasure removes the request and its attempts. Minimal audit history follows the workspace audit policy." },
    legalHold: "not_applicable",
  },
  {
    table: "neo_verification_attempts",
    category: "workspace_metadata",
    privacySensitiveFields: [],
    retention: { kind: "while_active", note: "Attempt state follows the verification request and contains no captured identifiers." },
    deletion: { method: "cascade_on_workspace_delete", note: "Deleting the associated verification request also removes its attempts." },
    legalHold: "not_applicable",
  },
  {
    table: "neo_billing_plan_versions",
    category: "workspace_metadata",
    privacySensitiveFields: [],
    retention: { kind: "while_active", note: "Immutable plan terms stay available for current subscriptions and statements." },
    deletion: { method: "immutable_audit_minimize", note: "Terms contain no customer identifiers, and accepted billing evidence retains its plan reference." },
    legalHold: "not_applicable",
  },
  {
    table: "neo_workspace_subscriptions",
    category: "workspace_metadata",
    privacySensitiveFields: [],
    retention: { kind: "while_active", note: "The current subscription is a projection of the accepted billing changes." },
    deletion: { method: "cascade_on_workspace_delete", note: "Subscription state follows the owning workspace." },
    legalHold: "not_applicable",
  },
  {
    table: "neo_billing_subscription_events",
    category: "audit",
    privacySensitiveFields: [],
    retention: { kind: "legal_hold", note: "Retains plan, billing period and state for reconciliation." },
    deletion: { method: "immutable_audit_minimize", note: "Retains scope, command and review digests without payment credentials." },
    legalHold: "supported",
  },
  {
    table: "neo_billing_usage_events",
    category: "audit",
    privacySensitiveFields: [],
    retention: { kind: "legal_hold", note: "Retains accepted usage totals and allowance decisions for reconciliation." },
    deletion: { method: "immutable_audit_minimize", note: "Uses service-generated operation identifiers. Model goal and turn keys are keyed HMAC digests of the session and request text, never the text itself. Usage events carry no message, document or prompt content." },
    legalHold: "supported",
  },
  {
    table: "neo_billing_invoices",
    category: "audit",
    privacySensitiveFields: [],
    retention: { kind: "legal_hold", note: "Invoice terms remain tied to their authorized workspace and billing period." },
    deletion: { method: "immutable_audit_minimize", note: "Contains no name, address, or account details." },
    legalHold: "supported",
  },
  {
    table: "neo_billing_invoice_receipts",
    category: "audit",
    privacySensitiveFields: [],
    retention: { kind: "legal_hold", note: "Retains verified receipt references and reconciliation decisions." },
    deletion: { method: "immutable_audit_minimize", note: "Raw provider payloads and payment credentials are excluded." },
    legalHold: "supported",
  },
  {
    table: "neo_public_registration_starts",
    category: "public_access",
    privacySensitiveFields: ["operation_digest", "form_grant_id", "status_grant_id", "whatsapp_origin_event_id"],
    retention: { kind: "while_active", note: "A start receipt follows its submission and scoped grants." },
    deletion: { method: "cascade_on_workspace_delete", note: "Deleting the draft or a referenced grant removes the receipt. Credentials are stored only as hashes in the grant store." },
    legalHold: "not_applicable",
  },
  {
    table: "neo_generated_documents",
    category: "audit",
    privacySensitiveFields: ["submission_id", "serial"],
    retention: { kind: "legal_hold", note: "Stable source and serial for generated document history." },
    deletion: { method: "immutable_audit_minimize", note: "The identity retains scoped references and carries no rendered content." },
    legalHold: "supported",
  },
  {
    table: "neo_generated_document_versions",
    category: "audit",
    privacySensitiveFields: ["html", "generated_by_user_id"],
    retention: { kind: "legal_hold", note: "Immutable copies preserve the exact issued document and its evidence." },
    deletion: { method: "immutable_audit_minimize", note: "Fixed templates omit contact details, raw answers and provider credentials." },
    legalHold: "supported",
  },
  {
    table: "neo_generated_document_grants",
    category: "public_access",
    privacySensitiveFields: ["grant_id", "version_id"],
    retention: { kind: "while_active", note: "Scope link for a one-use public download grant." },
    deletion: { method: "cascade_on_workspace_delete", note: "Deletion of the public grant removes its download scope link." },
    legalHold: "not_applicable",
  },
  {
    table: "neo_booking_notices",
    category: "workspace_metadata",
    privacySensitiveFields: ["customer_key", "subject_id", "starts_at"],
    retention: { kind: "while_active", note: "In-app booking notices follow the workspace-owned schedule." },
    deletion: { method: "cascade_on_workspace_delete", note: "Cascades through the workspace-owned schedule." },
    legalHold: "not_applicable",
  },
  {
    table: "neo_booking_schedules",
    category: "workspace_metadata",
    privacySensitiveFields: [],
    retention: { kind: "while_active", note: "Schedule rules and blackout dates follow the workspace." },
    deletion: { method: "cascade_on_workspace_delete", note: "Cascades through the workspace-owned schedule. Audit and outbox history follow their own retention rules." },
    legalHold: "supported",
  },
  {
    table: "neo_bookings",
    category: "workspace_metadata",
    privacySensitiveFields: ["customer_key", "payment_evidence_key"],
    retention: { kind: "while_active", note: "Reservation history includes an opaque customer reference and a hashed payment evidence key." },
    deletion: { method: "cascade_on_workspace_delete", note: "Cascades through the workspace-owned schedule. Audit and outbox history follow their own retention rules." },
    legalHold: "supported",
  },
  {
    table: "neo_booking_requests",
    category: "workspace_metadata",
    privacySensitiveFields: ["result_json"],
    retention: { kind: "while_active", note: "Replay snapshots contain booking state and opaque customer references." },
    deletion: { method: "cascade_on_workspace_delete", note: "Cascades through the workspace-owned schedule. Audit and outbox history follow their own retention rules." },
    legalHold: "supported",
  },
  {
    table: "neo_booking_waitlist",
    category: "workspace_metadata",
    privacySensitiveFields: ["customer_key"],
    retention: { kind: "while_active", note: "Waitlist history records an opaque customer reference." },
    deletion: { method: "cascade_on_workspace_delete", note: "Cascades through the workspace-owned schedule. Audit and outbox history follow their own retention rules." },
    legalHold: "supported",
  },
];

// Platform identity tables created from migration 172 on. They are not `neo_` tables, so
// the Neo Core ratchet does not see them; their own ratchet compares the registries with
// every table created from this migration on and requires each column to be classified.
export const PLATFORM_IDENTITY_DATA_CLASSIFICATION_MIGRATION = "172_canonical_participant.sql" as const;

export const PLATFORM_IDENTITY_DATA_CLASSIFICATION: readonly NeoCoreTableClassification[] = [
  {
    table: "canonical_participant_tenants",
    category: "identity",
    privacySensitiveFields: [],
    nonSensitiveFields: ["tenant_id"],
    retention: { kind: "while_active", note: "Deployment-owned first-party tenant eligibility. Holds tenant IDs only and no personal data." },
    deletion: { method: "operator_managed", note: "Changed only by a reviewed migration or operator action. Removing a tenant makes it ineligible for canonical resolution and deletes no participant data." },
    legalHold: "not_applicable",
  },
  {
    table: "web_checkout_identity_proofs",
    category: "identity",
    privacySensitiveFields: ["canonical_phone", "subject_id", "intent_digest", "browser_verifier_hash", "token_hash"],
    nonSensitiveFields: ["id", "tenant_id", "route_id", "intent_type", "expires_at", "verified_at", "consumed_at"],
    retention: { kind: "days_after_expiry", days: 7, note: "A short-lived, one-use checkout proof. purgeExpiredCanonicalIdentityProofs deletes it 7 days after expires_at, consumed or not (hourly worker sweep). The raw canonical phone is kept only because the consumer resolves the participant from it under the identity lock. Verifier and token are stored as hashes." },
    deletion: { method: "participant_erase", note: "Canonical account erasure (privacy-fulfilment identity handler) deletes every proof whose canonical_phone has the subject's canonical key, in the erasure transaction. Proofs are never copied to audit." },
    legalHold: "not_applicable",
  },
  {
    table: "homes_staff_authorizations",
    category: "identity",
    privacySensitiveFields: ["participant_id", "user_id", "homes_session_id", "admin_session_id", "verifier_hash", "credential_hash"],
    nonSensitiveFields: ["id", "tenant_id", "route_id", "expires_at", "approved_at", "redeemed_at", "revoked_at"],
    retention: { kind: "days_after_expiry", days: 30, note: "A short-lived, one-use staff handoff. purgeExpiredCanonicalIdentityProofs deletes it 30 days after expires_at (hourly worker sweep), which keeps a bounded window for staff-access investigation. Verifier and credential are stored as hashes." },
    deletion: { method: "revoke_and_expire", note: "Deleting the Homes or admin session cascades. Homes participant erasure deletes the participant's rows in the erasure transaction; revocation sets revoked_at and clears credential_hash, so the derived credential stops verifying." },
    legalHold: "supported",
    participantErasure: { structured: cols("id tenant_id route_id participant_id user_id homes_session_id admin_session_id verifier_hash credential_hash expires_at approved_at redeemed_at revoked_at") },
  },
  {
    table: "commerce_web_challenges",
    category: "identity",
    privacySensitiveFields: ["user_id", "phone_proof", "code_proof"],
    nonSensitiveFields: ["id", "tenant_id", "route_id", "purpose", "attempts", "expires_at", "consumed_at", "created_at"],
    retention: { kind: "days_after_expiry", days: 1, note: "A 10 minute web sign-in code. purgeExpiredCanonicalIdentityProofs deletes it 1 day after expires_at (hourly worker sweep). The number and code are stored only as keyed proofs; a number with no account has a row with no user." },
    deletion: { method: "participant_erase", note: "Canonical account erasure deletes the user's rows in the erasure transaction, and a changed number or account state deletes them by trigger. A row with no user names nobody and expires." },
    legalHold: "not_applicable",
  },
  {
    table: "commerce_web_sessions",
    category: "identity",
    privacySensitiveFields: ["user_id", "canonical_phone", "token_digest"],
    nonSensitiveFields: ["id", "tenant_id", "route_id", "purpose", "expires_at", "revoked_at", "created_at", "verified_at"],
    retention: { kind: "days_after_expiry", days: 7, note: "A 12 hour owner web session. purgeExpiredCanonicalIdentityProofs deletes it 7 days after expires_at (hourly worker sweep). The token is stored only as a digest." },
    deletion: { method: "participant_erase", note: "Canonical account erasure deletes the user's rows. Sign-out, a new sign-in in the same browser and a changed number or account state set revoked_at." },
    legalHold: "not_applicable",
  },
  {
    table: "item_interest_challenges",
    category: "identity",
    privacySensitiveFields: ["user_id", "phone_proof", "code_proof"],
    nonSensitiveFields: ["id", "tenant_id", "route_id", "purpose", "attempts", "expires_at", "consumed_at", "created_at"],
    retention: { kind: "days_after_expiry", days: 1, note: "A 10 minute web sign-in code. purgeExpiredCanonicalIdentityProofs deletes it 1 day after expires_at (hourly worker sweep). The number and code are stored only as keyed proofs; a number with no account has a row with no user." },
    deletion: { method: "participant_erase", note: "Canonical account erasure deletes the user's rows in the erasure transaction, and a changed number or account state deletes them by trigger. A row with no user names nobody and expires." },
    legalHold: "not_applicable",
  },
  {
    table: "item_interest_sessions",
    category: "identity",
    privacySensitiveFields: ["user_id", "canonical_phone", "token_digest"],
    nonSensitiveFields: ["id", "tenant_id", "route_id", "purpose", "expires_at", "revoked_at", "created_at"],
    retention: { kind: "days_after_expiry", days: 7, note: "A 12 hour interest web session. purgeExpiredCanonicalIdentityProofs deletes it 7 days after expires_at (hourly worker sweep). The token is stored only as a digest." },
    deletion: { method: "participant_erase", note: "Canonical account erasure deletes the user's rows. Sign-out, a new sign-in in the same browser and a changed number or account state set revoked_at." },
    legalHold: "not_applicable",
  },
  {
    table: "item_interests", category: "workspace_metadata",
    privacySensitiveFields: fields("buyer_id owner_id reference"),
    nonSensitiveFields: fields("id tenant_id listing_version revision state created_at expires_at closed_at"),
    retention: { kind: "days_after_expiry", days: 30, note: "Closed exchanges are removed after 30 days." },
    deletion: { method: "participant_erase", note: "Account erasure removes private exchange data and unlinks held evidence." },
    legalHold: "not_applicable",
  },
  {
    table: "item_proposals", category: "workspace_metadata",
    privacySensitiveFields: fields("exchange_id sender_id recipient_id amount_kobo"),
    nonSensitiveFields: fields("revision decision created_at decided_at"),
    retention: { kind: "while_active", note: "Proposal history follows its exchange." },
    deletion: { method: "participant_erase", note: "Account erasure removes private exchange data and unlinks held evidence." },
    legalHold: "not_applicable",
  },
  {
    table: "item_blocks", category: "workspace_metadata",
    privacySensitiveFields: fields("blocker_id blocked_id"),
    nonSensitiveFields: fields("id tenant_id"),
    retention: { kind: "while_active", note: "Until removed or erased." },
    deletion: { method: "participant_erase", note: "Account erasure removes private exchange data and unlinks held evidence." },
    legalHold: "not_applicable",
  },
  {
    table: "item_reports", category: "workspace_metadata",
    privacySensitiveFields: fields("reporter_id subject_id exchange_id evidence_id reason"),
    nonSensitiveFields: fields("id tenant_id created_at resolved_at legal_hold"),
    retention: { kind: "while_active", note: "30 days after resolution unless held. Erasure unlinks held identities." },
    deletion: { method: "participant_erase", note: "Account erasure removes private exchange data and unlinks held evidence." },
    legalHold: "supported",
  },
  {
    table: "item_outcomes", category: "workspace_metadata",
    privacySensitiveFields: fields("exchange_id actor_id outcome"),
    nonSensitiveFields: fields("revision"),
    retention: { kind: "while_active", note: "Private result follows its exchange." },
    deletion: { method: "participant_erase", note: "Account erasure removes private exchange data and unlinks held evidence." },
    legalHold: "not_applicable",
  },
  {
    table: "item_contact_proofs", category: "workspace_metadata",
    privacySensitiveFields: fields("exchange_id actor_id contact"),
    nonSensitiveFields: fields("id revision expires_at"),
    retention: { kind: "days_after_expiry", days: 1, note: "Delete on expiry, revocation or closure." },
    deletion: { method: "participant_erase", note: "Account erasure removes private exchange data and unlinks held evidence." },
    legalHold: "not_applicable",
  },
  {
    table: "item_contact_permissions", category: "workspace_metadata",
    privacySensitiveFields: fields("proof_id peer_proof_id"),
    nonSensitiveFields: fields("approved_at"),
    retention: { kind: "while_active", note: "Both decisions expire with either proof." },
    deletion: { method: "participant_erase", note: "Account erasure removes private exchange data and unlinks held evidence." },
    legalHold: "not_applicable",
  },
  {
    table: "personal_item_links", category: "workspace_metadata",
    privacySensitiveFields: fields("alias reference"),
    nonSensitiveFields: fields("tenant_id first_published_at revoked_at allow_status sold_at"),
    retention: { kind: "while_active", note: "Keep a current link through publication and at most seven days of permitted status." },
    deletion: { method: "participant_erase", note: "Revoke on pending deletion and erase with the web submission." },
    legalHold: "not_applicable",
  },
  {
    table: "personal_delivery_arrangements", category: "workspace_metadata",
    privacySensitiveFields: [...cols("tenant_id exchange_id buyer_id owner_id item_reference listing_version conversation_revision terms revision state updated_at")],
    nonSensitiveFields: [...cols("id")],
    retention: { kind: "while_active", note: "Closing clears the terms. The staging worker and local or test delivery workers close arrangements after 24 hours of inactivity." },
    deletion: { method: "participant_erase", note: "eraseParticipantDeliveries deletes both people's arrangement; the rows cascade with it." },
    legalHold: "not_applicable",
  },
  {
    table: "personal_delivery_points", category: "workspace_metadata",
    privacySensitiveFields: [...cols("arrangement_id side actor_id revision area contact address directions updated_at")],
    nonSensitiveFields: [],
    retention: { kind: "while_active", note: "Private pickup and destination details are removed on close or by the worker after 24 hours of inactivity." },
    deletion: { method: "participant_erase", note: "eraseParticipantDeliveries deletes both people's arrangement; the rows cascade with it." },
    legalHold: "not_applicable",
  },
  {
    table: "personal_delivery_decisions", category: "workspace_metadata",
    privacySensitiveFields: [...cols("arrangement_id actor_id action revision terms_digest receipt_reference review_deadline")],
    nonSensitiveFields: [],
    retention: { kind: "while_active", note: "Removed with the arrangement's addresses." },
    deletion: { method: "participant_erase", note: "eraseParticipantDeliveries deletes both people's arrangement; the rows cascade with it." },
    legalHold: "not_applicable",
  },
  {
    table: "personal_delivery_quotes", category: "workspace_metadata",
    privacySensitiveFields: [...cols("arrangement_id revision pickup_revision destination_revision courier quote_reference fee_kobo currency charges delivery_window latest_arrival arrival_proof valid_until")],
    nonSensitiveFields: [...cols("id")],
    retention: { kind: "while_active", note: "Removed with the arrangement's addresses; expired quotes are deleted by the purge." },
    deletion: { method: "participant_erase", note: "eraseParticipantDeliveries deletes both people's arrangement; the rows cascade with it." },
    legalHold: "not_applicable",
  },
  {
    table: "personal_delivery_attempts", category: "workspace_metadata",
    privacySensitiveFields: [...cols("tenant_id arrangement_id arrangement_revision exchange_id buyer_id owner_id item_reference quantity quote_id courier fee_kobo payer state tracking_status courier_reference created_at updated_at")],
    nonSensitiveFields: [...cols("reference")],
    retention: { kind: "while_active", note: "Test bookings only. Opaque ids and amounts, no address or contact. A booking the courier may still hold is kept until resolved; live use needs an approved retention period." },
    deletion: { method: "participant_erase", note: "eraseParticipantDeliveries deletes finished, refused and never-sent attempts and keeps unresolved ones." },
    legalHold: "not_applicable",
  },
  {
    table: "personal_delivery_events", category: "workspace_metadata",
    privacySensitiveFields: [...cols("courier event_id reference status received_at")],
    nonSensitiveFields: [],
    retention: { kind: "while_active", note: "Test tracking events, removed with their attempt." },
    deletion: { method: "participant_erase", note: "Rows cascade with the attempt." },
    legalHold: "not_applicable",
  },
  {
    table: "personal_web_submissions", category: "workspace_metadata",
    privacySensitiveFields: fields("user_id creation_key input_digest reference description_chunks proposed_price_kobo"),
    nonSensitiveFields: fields("id tenant_id revision draft_until created_at"),
    retention: { kind: "while_active", note: "Proof of an independent web draft; item text stays in the item. An unsent draft lapses after draft_until. proposed_price_kobo is an unpublished price, cleared when confirmed or discarded." },
    deletion: { method: "participant_erase", note: "Deleted on owner erasure, and cascades with the item." },
    legalHold: "not_applicable",
  },
  {
    table: "personal_web_media", category: "workspace_metadata",
    privacySensitiveFields: fields("source_upload_id derivative_upload_id"),
    nonSensitiveFields: fields("id submission_id revision status draft_until created_at"),
    retention: { kind: "while_active", note: "Links an original photo to its processed copy." },
    deletion: { method: "participant_erase", note: "Cascades with the submission or the upload." },
    legalHold: "not_applicable",
  },
  {
    table: "personal_web_upload_intents", category: "workspace_metadata",
    privacySensitiveFields: fields("user_id storage_key"),
    nonSensitiveFields: fields("id submission_id attempts not_before created_at"),
    retention: { kind: "while_active", note: "A photo object being written. Removed when its upload commits, or with the object after a failure." },
    deletion: { method: "participant_erase", note: "Owner erasure removes the object and then the row." },
    legalHold: "not_applicable",
  },
  {
    table: "personal_web_reviews", category: "audit",
    privacySensitiveFields: fields("digest media_ids reviewer_user_id reason"),
    nonSensitiveFields: fields("id submission_id revision policy_version decision publication_version requested_at decided_at approved_until"),
    retention: { kind: "while_active", note: "Staff decisions on one exact content digest." },
    deletion: { method: "participant_erase", note: "Cascades with the submission. An erased reviewer is detached and their reason cleared." },
    legalHold: "not_applicable",
  },
  {
    table: "personal_review_grants", category: "membership",
    privacySensitiveFields: fields("user_id"),
    nonSensitiveFields: fields("tenant_id granted_until revoked_at created_at issued_at"),
    retention: { kind: "while_active", note: "A staff member's or the named staging reviewer's permission to review one tenant's items. Nothing grants it automatically." },
    deletion: { method: "participant_erase", note: "Deleted on staff erasure." },
    legalHold: "not_applicable",
  },
  {
    table: "personal_web_decisions", category: "audit",
    privacySensitiveFields: fields("user_id reference digest"),
    nonSensitiveFields: fields("id action expected_revision outcome created_at"),
    retention: { kind: "while_active", note: "Reserved for owner confirmation outcomes." },
    deletion: { method: "participant_erase", note: "Deleted on owner erasure, and cascades with the item." },
    legalHold: "not_applicable",
  },
  {
    table: "homes_privacy_erasure_holds",
    category: "audit",
    privacySensitiveFields: ["participant_id", "retained_phone", "held_listing_text"],
    nonSensitiveFields: ["id", "tenant_id", "authority_ref", "report_id", "listing_id", "status", "release_reason", "expires_at", "created_at", "released_at"],
    retention: { kind: "days_after_expiry", days: 1, note: "A safety report that was open at erasure keeps its evidence for staff until the report is closed or expires_at (erasure + 90 days). Release clears retained_phone and held_listing_text: when staff close the report, in that transaction, or by the hourly worker sweep (releaseExpiredHomesErasureHolds) on its first run after expires_at; a release that fails is reported by hold ID and retried next run without holding up the others. The released row keeps IDs, status and the reason only; the same sweep deletes it one day after expires_at. The trigger refuses deleting an active hold." },
    deletion: { method: "participant_erase", note: "Written by Homes participant erasure for each held report. Release, never a direct write, runs the erasure deferred for the held rows and clears retained_phone and held_listing_text; a trigger refuses any other change. Only server code reads it: held_listing_text reaches the staff abuse report view only, never a participant projection, notification or audit snapshot." },
    legalHold: "supported",
    participantErasure: { erasedByStep: cols("retained_phone held_listing_text"), structured: cols("id tenant_id participant_id authority_ref report_id listing_id status release_reason expires_at created_at released_at") },
  },
];

/** Shared tables outside homes_* that hold Homes participant content. */
/**
 * Reports, such as inspection disputes, filed by a renter who booked the participant as its
 * inspection agent for that listing. A report stores only its listing and reporter, so the booking
 * pair links it to the agent.
 */
export const HOMES_REPORTS_ABOUT_AGENT_INSPECTIONS = "(listing_id, reporter_participant_id) IN (SELECT listing_id, requester_participant_id FROM homes_inspection_bookings WHERE tenant_id = $1 AND agent_id IN (SELECT id FROM homes_inspection_agents WHERE tenant_id = $1 AND participant_id = $2))";
/** What participant erasure writes in place of a whole text value. */
export const PARTICIPANT_ERASURE_TEXT_PLACEHOLDER = "[erased]" as const;
/** What participant erasure writes in place of the erased number inside staff or system text. Never matches the number pattern. */
export const PARTICIPANT_ERASURE_NUMBER_PLACEHOLDER = "[number removed]" as const;
/** What participant erasure writes in place of a whole JSON value: valid JSON, never parsed from the old value. */
export const PARTICIPANT_ERASURE_JSON_STUB = '{"privacyErased":true}' as const;

export const PARTICIPANT_ERASURE_SHARED_TABLES = ["audit_logs", "inbox_events", "outbox_aggregate_sequences", "outbox_commands", "platform_pending_confirmations"] as const;

export type ParticipantErasureTableClassification = { table: string; participantErasure: ParticipantErasureColumns };

/**
 * Every column that can hold text (anything but numbers, booleans and times) of every homes_*
 * table and of PARTICIPANT_ERASURE_SHARED_TABLES, classified for Homes participant erasure.
 * deleteHomesParticipantData replaces every redact, redactDistinct and redactJson value the
 * participant wrote whole in the rows the owner conditions select; in party rows and writtenByOthers
 * columns it replaces only a value that names the number. Tables guarded by an immutable-history
 * trigger have no such columns and are handled by the 173 routine instead.
 */
export const HOMES_PARTICIPANT_ERASURE_CLASSIFICATION: readonly ParticipantErasureTableClassification[] = [
  ...PLATFORM_IDENTITY_DATA_CLASSIFICATION.flatMap((entry) => entry.participantErasure && entry.table.startsWith("homes_")
    ? [{ table: entry.table, participantErasure: entry.participantErasure }] : []),
  { table: "audit_logs", participantErasure: { erasedByStep: cols("before_snapshot after_snapshot ip_address"), structured: cols("id actor_type actor_id action entity_type entity_id created_at") } },
  { table: "homes_access_checkout_events", participantErasure: { structured: cols("id tenant_id checkout_id provider provider_event_id_hash event_type currency occurred_at payload_digest created_at") } },
  { table: "homes_access_checkouts", participantErasure: { erasedByStep: cols("provider_checkout_url"), structured: cols("id tenant_id participant_id offer_price_id product_id currency status provider provider_reference_hash payment_evidence_id grant_id failure_code expires_at paid_at activated_at refunded_at created_at updated_at") } },
  { table: "homes_access_events", participantErasure: { erasedByStep: cols("actor_id trace_id metadata_json"), structured: cols("id tenant_id grant_id participant_id event_type source_event_id created_at") } },
  { table: "homes_access_grants", participantErasure: { structured: cols("id tenant_id participant_id product_id benefits_json source payment_evidence_id status review_digest starts_at expires_at activated_at revoked_at created_at updated_at") } },
  { table: "homes_access_offer_prices", participantErasure: { notPersonal: cols("title summary"), structured: cols("id tenant_id product_id currency status created_at updated_at") } },
  { table: "homes_access_payment_evidence", participantErasure: { erasedByStep: cols("evidence_json"), structured: cols("id tenant_id participant_id provider provider_reference_hash status currency observed_at created_at updated_at") } },
  { table: "homes_access_products", participantErasure: { notPersonal: cols("benefits_json"), structured: cols("id tenant_id code status created_at updated_at") } },
  { table: "homes_approved_testers", participantErasure: { erasedByStep: cols("phone_number note revoke_reason"), structured: cols("id tenant_id status added_by_user_id revoked_by_user_id created_at updated_at revoked_at") } },
  { table: "homes_connection_events", participantErasure: { erasedByStep: cols("actor_id trace_id metadata_json"), structured: cols("id tenant_id subject_type subject_id event_type source_event_id created_at") } },
  { table: "homes_identity_checks", participantErasure: { erasedByStep: cols("evidence_reference review_note"), structured: cols("id tenant_id participant_id level status method reviewed_by_staff_id expires_at created_at updated_at") } },
  { table: "homes_inspection_agent_ratings", participantErasure: { owner: ["requester_participant_id = $2"], party: ["agent_id IN (SELECT id FROM homes_inspection_agents WHERE tenant_id = $1 AND participant_id = $2)"], redact: cols("comment"), structured: cols("id tenant_id booking_id agent_id requester_participant_id source_event_id created_at") } },
  { table: "homes_inspection_agent_slots", participantErasure: { structured: cols("id tenant_id agent_id starts_at ends_at status created_at updated_at") } },
  { table: "homes_inspection_agents", participantErasure: { owner: ["participant_id = $2"], redact: cols("city service_area scope_summary approval_reference"), redactJson: cols("services languages"), erasedByStep: cols("display_name"), structured: cols("id tenant_id participant_id status currency fee_cadence approved_at approval_expires_at created_at updated_at") } },
  { table: "homes_inspection_applications", participantErasure: { erasedByStep: cols("display_name experience review_reference"), structured: cols("id tenant_id participant_id status reviewed_by created_at updated_at") } },
  { table: "homes_inspection_arrangements", participantErasure: { erasedByStep: cols("access_note"), structured: cols("tenant_id listing_id updated_at") } },
  { table: "homes_inspection_bank_events", participantErasure: { structured: cols("id tenant_id participant_id destination_id action source_event_id created_at") } },
  { table: "homes_inspection_bookings", participantErasure: { heldBy: "not_held", owner: ["requester_participant_id = $2"], party: ["agent_id IN (SELECT id FROM homes_inspection_agents WHERE tenant_id = $1 AND participant_id = $2)", "listing_id IN (SELECT id FROM homes_listings WHERE tenant_id = $1 AND owner_participant_id = $2)"], redact: cols("scope cancellation_reason"), structured: cols("id tenant_id request_id agent_id slot_id listing_id requester_participant_id status starts_at ends_at currency confirmed_at cancelled_at created_at updated_at") } },
  { table: "homes_inspection_events", participantErasure: { structured: cols("id tenant_id request_id booking_id listing_id actor_participant_id actor_role event_type from_status to_status source_event_id trace_id metadata_json created_at") } },
  { table: "homes_inspection_evidence", participantErasure: { heldBy: "not_held", owner: ["created_by_participant_id = $2"], party: ["request_id IN (SELECT id FROM homes_inspection_requests WHERE tenant_id = $1 AND requester_participant_id = $2)", "listing_id IN (SELECT id FROM homes_listings WHERE tenant_id = $1 AND owner_participant_id = $2)"], redact: cols("notes"), redactJson: cols("checklist_json"), structured: cols("id tenant_id request_id booking_id listing_id kind listing_media_id storage_key content_type content_sha256 visibility created_by_participant_id source_event_id created_at") } },
  { table: "homes_inspection_mutation_results", participantErasure: { erasedByStep: cols("result_json"), structured: cols("tenant_id actor_id operation source_event_id payload_hash created_at") } },
  { table: "homes_inspection_offers", participantErasure: { erasedByStep: cols("includes expense_description refund_terms"), structured: cols("id tenant_id request_id agent_id status slot_id report_due_at expires_at created_at") } },
  { table: "homes_inspection_payment_attempts", participantErasure: { structured: cols("id tenant_id booking_id charge_kind recipient_participant_id status provider_reference quote_digest capture_journal_id created_at updated_at") } },
  { table: "homes_inspection_payment_destinations", participantErasure: { erasedByStep: cols("bank_code bank_name account_number_encrypted account_last4 account_name"), structured: cols("id tenant_id participant_id status created_at updated_at") } },
  { table: "homes_inspection_photo_cleanup", participantErasure: { structured: cols("storage_key tenant_id created_at") } },
  { table: "homes_inspection_provider_preferences", participantErasure: { erasedByStep: cols("areas_json"), structured: cols("tenant_id participant_id updated_at") } },
  { table: "homes_inspection_reports", participantErasure: { heldBy: "not_held", owner: ["agent_participant_id = $2"], party: ["request_id IN (SELECT id FROM homes_inspection_requests WHERE tenant_id = $1 AND requester_participant_id = $2)", "listing_id IN (SELECT id FROM homes_listings WHERE tenant_id = $1 AND owner_participant_id = $2)"], redact: cols("summary findings"), redactJson: cols("checklist_json"), structured: cols("id tenant_id request_id booking_id listing_id agent_participant_id status submitted_at created_at updated_at") } },
  { table: "homes_inspection_requests", participantErasure: { heldBy: "not_held", owner: ["requester_participant_id = $2"], party: ["agent_id IN (SELECT id FROM homes_inspection_agents WHERE tenant_id = $1 AND participant_id = $2)", "listing_id IN (SELECT id FROM homes_listings WHERE tenant_id = $1 AND owner_participant_id = $2)"], redact: cols("scope note quote_scope"), writtenByOthers: cols("quote_scope"), structured: cols("id tenant_id listing_id requester_participant_id agent_id status currency quote_expires_at chosen_slot_id source_event_id created_at updated_at preferred_start preferred_end selected_offer_id") } },
  { table: "homes_interests", participantErasure: { structured: cols("id tenant_id match_id listing_id subscription_id seeker_participant_id status review_digest expressed_at created_at updated_at") } },
  { table: "homes_introduction_consents", participantErasure: { structured: cols("id tenant_id match_id interest_id participant_id party status match_digest consented_at source_event_id created_at updated_at") } },
  { table: "homes_introductions", participantErasure: { structured: cols("id tenant_id match_id interest_id listing_id subscription_id seeker_participant_id lister_participant_id status introduction_digest introduced_at created_at disclosure_revoked_at") } },
  { table: "homes_journey_events", participantErasure: { erasedByStep: cols("actor_id metadata_json"), structured: cols("id tenant_id participant_id subject_id event_type source_event_id created_at") } },
  { table: "homes_listing_events", participantErasure: { erasedByStep: cols("actor_id trace_id metadata_json"), structured: cols("id tenant_id listing_id owner_participant_id event_type from_status to_status source_event_id created_at") } },
  { table: "homes_listing_fees", participantErasure: { heldBy: "not_held", owner: ["owner_participant_id = $2"], redactDistinct: cols("label"), structured: cols("id tenant_id listing_id owner_participant_id currency cadence source_event_id created_at updated_at due_timing") } },
  { table: "homes_listing_media", participantErasure: { heldBy: "not_held", owner: ["owner_participant_id = $2"], redact: cols("original_name room_label"), structured: cols("id tenant_id listing_id owner_participant_id classification media_type status provider provider_media_id provider_message_id source_event_id content_type content_sha256 storage_key created_at approved_at removed_at capture_date") } },
  { table: "homes_listing_relationships", participantErasure: { notPersonal: cols("label"), structured: cols("code") } },
  { table: "homes_listing_report_evidence", participantErasure: { heldBy: { report: "report_id" }, owner: ["report_id IN (SELECT id FROM homes_listing_reports WHERE tenant_id = $1 AND reporter_participant_id = $2)"], party: ["report_id IN (SELECT id FROM homes_listing_reports WHERE tenant_id = $1 AND listing_id IN (SELECT id FROM homes_listings WHERE tenant_id = $1 AND owner_participant_id = $2))", `report_id IN (SELECT id FROM homes_listing_reports WHERE tenant_id = $1 AND ${HOMES_REPORTS_ABOUT_AGENT_INSPECTIONS})`], redactDistinct: cols("note"), structured: cols("id tenant_id report_id evidence_kind created_at") } },
  { table: "homes_listing_reports", participantErasure: { heldBy: { report: "id" }, owner: ["reporter_participant_id = $2"], party: ["listing_id IN (SELECT id FROM homes_listings WHERE tenant_id = $1 AND owner_participant_id = $2)", HOMES_REPORTS_ABOUT_AGENT_INSPECTIONS], redact: cols("reason details outcome_reason escalation_reason"), writtenByOthers: cols("outcome_reason escalation_reason"), staffText: cols("outcome_reason escalation_reason"), structured: cols("id tenant_id listing_id reporter_participant_id status source_event_id created_at updated_at reviewed_by_user_id reviewed_at escalated_by_user_id escalated_at") } },
  { table: "homes_listing_risk_signals", participantErasure: { heldBy: { listing: "listing_id" }, owner: ["listing_id IN (SELECT id FROM homes_listings WHERE tenant_id = $1 AND owner_participant_id = $2)"], redact: cols("summary review_note"), redactJson: cols("evidence_json"), writtenByOthers: cols("summary review_note"), staffText: cols("summary review_note"), structured: cols("id tenant_id listing_id kind severity evidence_hash status reviewed_by_staff_id created_at updated_at") } },
  { table: "homes_listings", participantErasure: { heldBy: "not_held", owner: ["owner_participant_id = $2"], redact: cols("apartment_type area_label"), erasedByStep: cols("conversation_identity rental_costs_json"), structured: cols("id tenant_id owner_participant_id source_route_id source_event_id status currency rent_period availability_date location_source location_provenance_event_id review_digest expires_at published_at withdrawn_at rejected_at created_at updated_at") } },
  { table: "homes_match_alerts", participantErasure: { erasedByStep: cols("conversation_identity"), structured: cols("id tenant_id match_id recipient_participant_id route_id eligibility_digest status idempotency_key outbox_command_id provider_reference_hash error_code created_at updated_at delivered_at") } },
  { table: "homes_matches", participantErasure: { structured: cols("id tenant_id listing_id subscription_id seeker_participant_id lister_participant_id status eligibility_digest reason_json distance_evidence_type travel_evidence_id created_at updated_at") } },
  { table: "homes_media_chapters", participantErasure: { structured: cols("id tenant_id media_id storage_key content_sha256 created_at") } },
  { table: "homes_media_cleanup", participantErasure: { structured: cols("storage_key tenant_id media_id created_at last_attempt_at") } },
  { table: "homes_media_dispatches", participantErasure: { structured: cols("tenant_id participant_id match_id category item_id status source_event_id created_at") } },
  { table: "homes_media_images", participantErasure: { structured: cols("tenant_id media_id storage_key content_sha256 created_at") } },
  { table: "homes_media_preference", participantErasure: { structured: cols("tenant_id participant_id mode updated_at") } },
  { table: "homes_mobile_auth_challenges", participantErasure: { erasedByStep: cols("canonical_phone"), structured: cols("id tenant_id route_id mode code_hash expires_at consumed_at created_at") } },
  { table: "homes_mobile_device_tokens", participantErasure: { erasedByStep: cols("push_token"), structured: cols("id tenant_id participant_id session_id platform token_fingerprint app_version status revoked_reason revoked_at replaced_by_token_id created_at updated_at") } },
  { table: "homes_mobile_listing_profiles", participantErasure: { heldBy: "not_held", owner: ["owner_participant_id = $2"], redact: cols("agency_name"), structured: cols("tenant_id listing_id owner_participant_id lister_role created_at updated_at") } },
  { table: "homes_mobile_notification_deliveries", participantErasure: { structured: cols("notification_id device_id token_fingerprint delivered_at provider_reference") } },
  { table: "homes_mobile_notification_preferences", participantErasure: { structured: cols("tenant_id participant_id kind updated_at") } },
  { table: "homes_mobile_notifications", participantErasure: { erasedByStep: cols("title body deep_link payload_json last_error"), structured: cols("id tenant_id participant_id kind target_type target_id idempotency_key status delivery_channel read_at delivered_at created_at updated_at") } },
  { table: "homes_mobile_privacy_settings", participantErasure: { structured: cols("tenant_id participant_id updated_at") } },
  { table: "homes_mobile_session_events", participantErasure: { erasedByStep: cols("actor_id metadata_json"), structured: cols("id tenant_id session_id participant_id event_type source_event_id created_at") } },
  { table: "homes_mobile_sessions", participantErasure: { erasedByStep: cols("canonical_phone device_label"), structured: cols("id tenant_id route_id participant_id token_hash platform expires_at revoked_at created_at last_seen_at") } },
  { table: "homes_mover_declarations", participantErasure: { structured: cols("tenant_id listing_id participant_id relationship_code status verification_reference property_identity verified_by verified_at updated_at") } },
  { table: "homes_mover_rewards", participantErasure: { notPersonal: cols("disclosure_json"), structured: cols("id tenant_id listing_id match_id introduction_id seeker_participant_id mover_participant_id property_identity policy_version currency disclosure_digest accepted_at seeker_confirmed_at mover_confirmed_at expires_at payment_status provider provider_reference checkout_url capture_journal_id reversal_journal_id payout_status payout_reference payout_journal_id created_at updated_at") } },
  { table: "homes_operations_tasks", participantErasure: { owner: ["participant_id = $2"], party: ["match_id IN (SELECT id FROM homes_matches WHERE tenant_id = $1 AND seeker_participant_id = $2)", "match_id IN (SELECT id FROM homes_matches WHERE tenant_id = $1 AND lister_participant_id = $2)"], redact: cols("question reply"), redactJson: cols("context_json"), structured: cols("id tenant_id participant_id match_id kind status owner_user_id source_event_id created_at updated_at") } },
  { table: "homes_participants", participantErasure: { erasedByStep: cols("canonical_phone"), structured: cols("id tenant_id source_channel created_at updated_at user_id erased_at") } },
  { table: "homes_privacy_requests", participantErasure: { notPersonal: cols("acknowledgement deleted_summary retained_records"), structured: cols("id tenant_id participant_id request_type subject_id status source_event_id confirmation_token created_at updated_at completed_at") } },
  { table: "homes_profile_photos", participantErasure: { structured: cols("tenant_id participant_id version storage_key content_type content_sha256 updated_at") } },
  { table: "homes_rental_cost_drafts", participantErasure: { erasedByStep: cols("input_json"), structured: cols("tenant_id listing_id owner_participant_id updated_at") } },
  { table: "homes_rental_cost_reviews", participantErasure: { heldBy: "not_held", owner: ["owner_participant_id = $2"], redactJson: cols("input_json breakdown_json previous_breakdown_json previous_legacy_json"), structured: cols("id tenant_id listing_id owner_participant_id digest request_key request_digest created_at expires_at confirmed_at") } },
  { table: "homes_rental_fee_types", participantErasure: { notPersonal: cols("display_name short_name aliases_json percentage_bases_json payment_stages_json default_payment_stage"), structured: cols("id") } },
  { table: "homes_renter_context", participantErasure: { structured: cols("tenant_id participant_id selected_match_id pending_kind pending_visit_id updated_at") } },
  { table: "homes_report_reasons", participantErasure: { notPersonal: cols("label guidance evidence_kinds"), structured: cols("id reason_code created_at") } },
  { table: "homes_reward_adjustments", participantErasure: { structured: cols("provider_reference adjustment_type provider_case_reference currency source_event_id occurred_at journal_id") } },
  { table: "homes_reward_events", participantErasure: { structured: cols("id tenant_id reward_id listing_id actor_id event_type source_event_id payload_digest created_at") } },
  { table: "homes_reward_payment_attempts", participantErasure: { structured: cols("provider_reference reward_id provider status capture_journal_id refund_journal_id created_at updated_at") } },
  { table: "homes_reward_policies", participantErasure: { notPersonal: cols("eligibility_milestone fraud_review_rules cancellation_rule reversal_rule dispute_rule payout_eligibility_rule"), structured: cols("version tenant_id environment currency effective_at settlement_policy_version") } },
  { table: "homes_reward_provider_events", participantErasure: { structured: cols("provider event_id reward_id payload_digest journal_id created_at") } },
  { table: "homes_search_events", participantErasure: { erasedByStep: cols("actor_id trace_id metadata_json"), structured: cols("id tenant_id subscription_id participant_id event_type from_status to_status source_event_id created_at") } },
  { table: "homes_search_subscriptions", participantErasure: { erasedByStep: cols("conversation_identity apartment_type area_label hard_requirements preferences"), structured: cols("id tenant_id participant_id source_route_id source_event_id status commerce_watch_step reference_location_source reference_location_event_id currency max_rent_period fee_treatment move_in_start move_in_end travel_mode notification_preference notification_consent_at notification_consent_event_id review_digest activated_at paused_at expires_at deleted_at created_at updated_at") } },
  { table: "homes_self_visits", participantErasure: { owner: ["participant_id = $2"], party: ["match_id IN (SELECT id FROM homes_matches WHERE tenant_id = $1 AND seeker_participant_id = $2)", "match_id IN (SELECT id FROM homes_matches WHERE tenant_id = $1 AND lister_participant_id = $2)"], redact: cols("access_evidence outcome charges_text meeting_details preferred_slots"), structured: cols("id tenant_id participant_id match_id status slot_at created_at updated_at") } },
  { table: "homes_shortlist", participantErasure: { owner: ["participant_id = $2"], party: ["match_id IN (SELECT id FROM homes_matches WHERE tenant_id = $1 AND seeker_participant_id = $2)", "match_id IN (SELECT id FROM homes_matches WHERE tenant_id = $1 AND lister_participant_id = $2)"], redact: cols("note"), structured: cols("tenant_id participant_id match_id updated_at") } },
  { table: "homes_staff_action_events", participantErasure: { erasedByStep: cols("metadata_json reason"), deferred: cols("outcome trace_id"), structured: cols("id tenant_id actor_user_id actor_role action_type subject_type subject_id source_event_id created_at") } },
  { table: "homes_staff_launch_controls", participantErasure: { structured: cols("tenant_id updated_by_user_id updated_at") } },
  { table: "homes_travel_evidence", participantErasure: { structured: cols("id tenant_id listing_id subscription_id evidence_type provider travel_mode observed_at fresh_until provider_reference_hash created_at") } },
  { table: "homes_verification_reviews", participantErasure: { heldBy: { listing: "listing_id" }, owner: ["listing_id IN (SELECT id FROM homes_listings WHERE tenant_id = $1 AND owner_participant_id = $2)", "inspection_report_id IN (SELECT id FROM homes_inspection_reports WHERE tenant_id = $1 AND agent_participant_id = $2)"], redact: cols("review_note"), writtenByOthers: cols("review_note"), staffText: cols("review_note"), structured: cols("id tenant_id listing_id inspection_report_id status reviewed_by_staff_id valid_from expires_at created_at updated_at") } },
  { table: "homes_visit_reminders", participantErasure: { structured: cols("id tenant_id participant_id visit_id due_at status route_id completed_by updated_at") } },
  { table: "homes_workplace_changes", participantErasure: { structured: cols("tenant_id participant_id source_event_id payload_digest created_at") } },
  { table: "homes_workplaces", participantErasure: { erasedByStep: cols("label location_source"), structured: cols("tenant_id participant_id updated_at") } },
  { table: "inbox_events", participantErasure: { erasedByStep: cols("conversation_key payload_json result_json error_message trace_id"), structured: cols("id provider event_type provider_event_id occurred_at provider_sequence payload_hash status next_attempt_at lease_owner lease_expires_at error_type completed_at created_at updated_at outcome tenant_id domain event_contract_version privacy_erased_at") } },
  { table: "outbox_aggregate_sequences", participantErasure: { erasedByStep: cols("aggregate_id"), structured: cols("aggregate_type") } },
  { table: "outbox_commands", participantErasure: { erasedByStep: cols("aggregate_id canonical_payload_json response_json error_message provider_reference trace_id"), structured: cols("id command_type aggregate_type action_id idempotency_key provider status next_attempt_at lease_owner lease_expires_at reconciliation_status error_type completed_at created_at updated_at tenant_id domain command_contract_version privacy_erased_at") } },
  { table: "platform_pending_confirmations", participantErasure: { erasedByStep: cols("actor_id session_id canonical_payload_json displayed_summary result_json idempotency_key confirmation_event_id"), structured: cols("id tenant_id domain action_type action_contract_version payload_schema_version subject_type subject_id payload_digest status expires_at confirmation_digest created_at updated_at completed_at") } },
];

/** Columns an erasure entry leaves unclassified, classifies twice, or names but the table lacks. */
export function participantErasureColumnGaps(entry: ParticipantErasureTableClassification, columns: readonly string[]): string[] {
  const listed = participantErasureLists(entry.participantErasure).flatMap(([, list]) => list);
  const counts = new Map<string, number>();
  for (const column of listed) counts.set(column, (counts.get(column) ?? 0) + 1);
  const gaps = columns.filter((column) => counts.get(column) !== 1);
  for (const column of counts.keys()) if (!columns.includes(column)) gaps.push(`${column} (not a column)`);
  return gaps.sort();
}

export function participantErasureLists(columns: ParticipantErasureColumns): Array<[keyof ParticipantErasureColumns, readonly string[]]> {
  return (["redact", "redactDistinct", "redactJson", "erasedByStep", "structured", "notPersonal", "deferred"] as const)
    .map((key) => [key, columns[key] ?? []] as [keyof ParticipantErasureColumns, readonly string[]]);
}

export function assertParticipantErasureClassificationCovers(tables: readonly string[]): void {
  assertDataClassificationCovers("Homes participant erasure", HOMES_PARTICIPANT_ERASURE_CLASSIFICATION, tables);
}

function assertDataClassificationCovers(label: string, registry: readonly { table: string }[], tables: readonly string[]): void {
  const registered = new Set(registry.map((entry) => entry.table));
  const missing = tables.filter((table) => !registered.has(table));
  const extra = [...registered].filter((table) => !tables.includes(table));
  if (missing.length > 0 || extra.length > 0) {
    throw new Error(`${label} data classification mismatch. Missing: ${missing.join(", ") || "none"}. Extra: ${extra.join(", ") || "none"}.`);
  }
}

export function assertNeoCoreDataClassificationCovers(tables: readonly string[]): void {
  assertDataClassificationCovers("Neo Core", NEO_CORE_DATA_CLASSIFICATION, tables);
}

export function assertPlatformIdentityDataClassificationCovers(tables: readonly string[]): void {
  assertDataClassificationCovers("Platform identity", PLATFORM_IDENTITY_DATA_CLASSIFICATION, tables);
}
