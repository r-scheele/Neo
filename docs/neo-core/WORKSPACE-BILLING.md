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
reservation through retention. Generated document versions, including stored invoice and
programme statement HTML, reserve their UTF-8 bytes in the transaction that stores each
version. Immutable versions retain their reservation. When billing first starts, opening
entries adopt occupied capacity. Migration 170 does the same for existing sandbox subscriptions.

Workspace registration uploads, generated documents, membership, scheduled automation
and verified WhatsApp message delivery use the shared meter. AI application creation uses
the same reservation and settlement that enforce its goal and turn budgets. A workspace
limit can stop a provider request before it starts. Replaying an accepted operation does
not record a second charge or count. Sandbox workspaces without a subscription follow
their existing behavior for messages, storage, seats and automation. Those paths do not
enforce plan limits before a subscription exists. Application planning can still use its
deterministic path, while model calls require an active subscription and an AI allowance.

The storage quota covers uploaded registration document bytes and saved generated HTML.
Homes listing media, profile photos, derived media and inspection evidence belong to Homes
participants, listings or bookings.
Commerce payment receipts, dispute evidence and seller product images belong to Commerce
users, orders or catalogues. A channel tenant ID alone does not make these files workspace
assets. These product uploads remain outside this quota.

The billing service reads current or historical statements and can render them using the
shared document templates. Rendering a billing usage statement does not save a copy.
Invoices use the existing generated-document service. Sandbox
invoices use the configured price and currency when issued, with one immutable invoice per
period. Verified sandbox receipts are matched to that invoice. Mid-period plan changes do
not prorate the invoice. Cancellation and plan changes issue no refunds. Billing document
delivery, commercial proration, refunds and production billing remain outside this slice.

Plan review and confirmation are service methods. A future billing HTTP route must
require CSRF protection and a server-keyed review token bound to the actor, workspace
and exact billing change. The current service digest is not an HTTP authorization token.

## Issue #166 acceptance evidence

| Criterion | Owning code and checks |
| --- | --- |
| Metered workspace entry points enforce quotas | `neo-core-billing-entitlements.test.ts` exercises registration upload and cleanup, web automation and WhatsApp delivery. The generated-document, membership and application creation route tests check HTML storage, seat and AI limits. |
| Usage is tenant scoped, auditable and replay safe | The workspace meter stores one accepted event per workspace, source and operation. Billing, membership and model-budget tests cover separate workspaces, concurrent reservations, retries and rollback. |
| Plan changes, trial and cancellation have deterministic evidence | The billing test covers explicit review, rejected stale confirmation, owner and administrator permissions, trial, grace, overdue, renewal and cancellation. |
| Sandbox checks make no live billing claim | The billing and generated-document tests verify sandbox receipt mismatch, replay, reconciliation and preserved invoice terms with fixture adapters. |
