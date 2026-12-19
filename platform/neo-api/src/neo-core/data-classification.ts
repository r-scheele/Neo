export const NEO_CORE_DATA_CLASSIFICATION_VERSION = "neo-core-data-classification-v1" as const;

export type NeoCoreDataRetention = {
  kind: "while_active" | "fixed_days" | "days_after_expiry" | "legal_hold";
  days?: number;
  note: string;
};

export type NeoCoreDataDeletion = {
  method: "cascade_on_workspace_delete" | "revoke_and_expire" | "immutable_audit_minimize" | "participant_erase" | "operator_managed";
  note: string;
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
};

export const NEO_CORE_DATA_CLASSIFICATION: readonly NeoCoreTableClassification[] = [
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
    deletion: { method: "cascade_on_workspace_delete", note: "Workspace deletion removes the connection and its binding." },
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
    table: "neo_document_revisions", category: "workspace_metadata", privacySensitiveFields: ["display_name", "storage_key", "content_hash", "operation_key", "uploaded_by_token_id"],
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
  },
];

function assertDataClassificationCovers(label: string, registry: readonly NeoCoreTableClassification[], tables: readonly string[]): void {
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
