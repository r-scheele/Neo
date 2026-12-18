# Workspace billing

Sandbox billing uses the plan version assigned to a workspace. Configure display names,
limits and optional prices in `neo_billing_plan_versions`. Add a version to change terms.
A workspace owner or administrator with the workspace-wide billing permission reviews the
change before confirming its digest. If the terms or subscription have changed, review again.

Trials allow usage until their trial deadline. Active periods allow usage until the
period ends. During grace, the overdue subscription still allows usage until the
earlier of its grace deadline and period end. At that point new usage is refused.
Cancellation takes effect at the period end. Existing records and usage evidence remain.

Messages, AI units and automation runs use the current billing period. Storage and active
seats carry over. An active seat includes the owner. Seats are added on invitation acceptance
and reactivation, and released on suspension or revocation. A document reserves its bytes
after inspection and before writing a private object. A retried upload reuses that reservation.
If storage or finalization fails, the reservation lasts until the upload succeeds or the
cleanup worker removes the object and releases the bytes. Replaced documents keep their
reservation through retention. When billing first starts, opening entries account for capacity
already occupied. Migration 170 also adopts capacity for existing sandbox subscriptions.

Existing web, WhatsApp and worker paths share the workspace meter. AI application creation
uses the same reservation and settlement that enforce its goal and turn budgets. A workspace
limit can stop a provider request before it starts. Replaying an accepted operation does
not record a second charge or count. The workspace audit trail and immutable billing ledger
retain accepted decisions with no message or file content.

The billing service reads current or historical statements and can render them using the
shared document templates. Invoices use the existing generated-document service. Sandbox
invoices use the configured price and currency when issued, with one immutable invoice per
period. Verified sandbox receipts are matched to that invoice. Mid-period plan changes do
not prorate the invoice. Cancellation and plan changes issue no refunds. Billing document
delivery, commercial proration, refunds and production billing remain outside this slice.

## Issue #166 acceptance evidence

| Criterion | Owning code and checks |
| --- | --- |
| Web, WhatsApp and workers enforce quotas | Registration upload and cleanup, membership and the application planner call the workspace meter. `neo-core-billing-entitlements.test.ts` exercises public upload, cleanup, web automation and WhatsApp delivery. The membership and application creation route tests check seat and AI limits. |
| Usage is tenant scoped, auditable and replay safe | The workspace meter stores one accepted event per workspace, source and operation. Billing, membership and model-budget tests cover separate workspaces, concurrent reservations, retries and rollback. |
| Plan changes, trial and cancellation have deterministic evidence | The billing test covers explicit review, rejected stale confirmation, owner and administrator permissions, trial, grace, overdue, renewal and cancellation. |
| Sandbox checks make no live billing claim | The billing and generated-document tests verify sandbox receipt mismatch, replay, reconciliation and preserved invoice terms with fixture adapters. |
