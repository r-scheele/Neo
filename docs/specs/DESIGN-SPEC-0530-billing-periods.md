# DESIGN-SPEC-0530: Billing periods and renewals

**Tracking issue:** #530
**Workflow path:** `design-eng-implement`
**Surfaces affected:** Neo billing, canonical participant erasure, Neo activity in WhatsApp
**Public claims:** No change in this PR.

## 1. Existing model and scope

Extend [#166 workspace billing](../../platform/neo-api/src/neo-core/workspace-billing.ts) and its [migration 131](../../platform/neo-api/db/migrations/131_neo_workspace_billing.sql) model. Today it keeps one current subscription per workspace, immutable plan revisions and events, workspace-scoped statements, and matching sandbox receipts. A sandbox match currently records receipt evidence. It does not grant a new service period.

#530 owns service periods, lifecycle and reviewed changes, including renewal intent and the eligibility decision for applying verified evidence. #502 owns checkout and replacement links. #503 owns authoritative evidence. #544 owns the transaction that connects evidence, invoice allocation, activation, canonical journal, receipt and the existing outbox. #707 owns payment exception reconciliation and #708 owns adjustments and refunds. #517 measures cost, #531 accounts for verified allowance usage, and #712 owns pricing configuration and experiments. #546 exercises the combined paid-monitoring flow.

## 2. One billing owner

A billing owner is either an active workspace or an active canonical person identified by `users.id`. The server resolves it from authenticated context. The person is their own beneficiary. A workspace beneficiary comes from the authorized workspace context. Payer identity and checkout recipient/account are separate, verified bindings. A different payer cannot grant access or act for the beneficiary.

Use the same plan, subscription, event, invoice and receipt tables. Preserve the workspace ID and workspace composite invoice/receipt foreign key, including the generated-document reference. Represent personal ownership with a separate nullable billing-owner key that references an opaque personal billing owner record. That record has at most one live association per canonical user. Owner-scoped rows require exactly one workspace or personal key. Each side gets its own owner-scoped uniqueness and composite references. A NULL workspace key cannot make a personal receipt or period match a workspace invoice. Existing rows keep workspace ownership, versions, dates, sequence and evidence. Existing workspace metering, documents and sandbox semantics stay compatible through the old path. Adopting lifecycle terms after the legacy period requires a reviewed, versioned offer.

**Access.** A person can view and manage their own subscription. For a workspace use the existing active-tenant and `workspace.manage_billing` checks; retain the existing workspace-owner requirement for sandbox invoices. A wrong owner, revoked role or absent record produces the same customer-visible result. Authorize before invoice or replay lookup and again in the write transaction. Background work uses a server-owned job/evidence context limited to the exact owner, invoice and operation.

**Erasure.** Canonical participant fulfilment closes personal access under the same locks as payment and change processing. Cancel immediately, invalidate open reviews and unpaid renewal/checkout authority, suppress or scrub queued actions and reminders, remove saved payment/consent bindings when present, and detach the opaque owner record from `users.id`. The same number registering later cannot inherit this history. Retain minimized issued invoices, verified receipts, amount/currency, period dates and plan revision, payment allocation/journal references and the minimal cancellation/disposition evidence needed for reconciliation, disputes, audit and applicable accounting retention or holds. Financial access remains restricted and no customer messaging is sent after erasure. Scrub derived copies and confirmation/outbox payloads through the existing fulfilment path. Phone, name, tokens, raw provider payloads and canonical user IDs stay out of new immutable financial rows. Paid or in-flight effects go to reconciliation where needed. Erasing a workspace member revokes their access and delivery eligibility while leaving the workspace's financial records with the workspace.

## 3. Plan terms and clock

Plan records supply price, currency, duration, trial and grace durations, audience, capabilities, allowances, renewal eligibility and refund policy. Extend the existing immutable terms guard. Legacy versions keep their current meaning. New terms identify one of these plan kinds and explicitly configure the relevant cadence.

| Plan kind | Period and renewal rule |
| --- | --- |
| One-off task | One bounded, scoped service period for the reviewed task. Repeat work needs a fresh purchase. |
| Weekly package | A versioned number of local calendar weeks. Renewal requires an eligible new period. |
| Monthly subscription | A versioned number of calendar months with the original anchor rule. |
| Prepaid | A versioned fixed or calendar term. A fresh approved invoice and verified payment fund each period. |
| Trial | An explicit dated window and scoped trial capabilities. Any paid conversion requires reviewed paid terms and verification. |
| Business | Versioned audience, cadence and capabilities. Apply the same owner and verification rules. |

Represent NGN amounts as bounded integer kobo paired with currency. Other currencies have no default conversion and stay unavailable for the NGN payment contract. An invoice captures the immutable version, amount, currency, duration and start rule (or an explicitly dated window), validity and owner when authorized. Replays return the original approved terms. Disabled plans block new offers according to policy and historical terms remain readable. #530 adds no proration, automatic refunds, credits, or price seeds. A downgrade takes effect at the next funded period at its quoted price. An immediate paid upgrade is a separately confirmed, full-price period that supersedes the old entitlement when verified and applied. The preview explains the full charge, the effective-date rule, the end date and what happens to remaining time. If the customer wants to keep their remaining time, they can leave the existing period in place.

Use a single injected UTC clock reading inside each locked decision. Store half-open intervals `[start,end)` as UTC instants; calculate calendar dates in the reviewed IANA zone. Persist the original local anchor date, day and wall time and compute the nth boundary from that rule, clamping to the last day of the target month. January 31 advances to February 28/29 and then March 31. Resolve a daylight-saving gap by shifting forward by the gap, and an overlap to the earlier instant. Calendar weeks advance by local dates. Explicit fixed durations are elapsed time. Contiguous renewals keep the anchor. Only a reviewed new cycle sets a new anchor. A first purchase, purchase after a lapse or approved immediate upgrade starts when verified payment is applied and runs the full reviewed duration. For calendar terms the activation date in the reviewed zone sets the original anchor. Say “starts when payment is confirmed, lasts <duration>” on the preview and invoice, and show payment validity separately. A product sold for a specific dated window may pin dates if the preview states them. Actual dates go on the service period and #544 receipt. A stale preview must be reviewed again.

## 4. Lifecycle and races

A subscription is an entitlement projection. Open invoices, failed attempts, verified receipts and payment instructions are separate facts. A pending start or upgrade leaves existing entitlement untouched. Reading status at a boundary reports the correct effective state even while the worker is catching up. A worker records the corresponding event once. Metering, statements, the funding read and `hasNeoSandboxBilling` share `effectiveBillingAccess`. It accounts for pauses, exact trial/paid cutoffs and post-period grace separately from legacy in-period grace. Legacy writers and a database guard refuse lifecycle subscriptions and lifecycle versions on the sandbox transition path.

| Event | Effective result |
| --- | --- |
| Start trial; trial ends | Trial access within its window. At trial end expire unless eligible verified paid conversion has been recorded. A pending invoice alone gives no paid access. |
| Verified start or renewal | Open the quoted period once. An eligible contiguous renewal starts at the intended boundary. The current paid term continues until then. In a prepaid renewal after a lapse, a new term starts on application as shown in the preview. |
| Renewal due, failed or unverifiable | Preserve paid access through its end. At the boundary enter configured grace, or expire with no grace configured. Grace has only the capabilities explicitly configured for grace, with newly paid work denied by default. End of grace expires access. Pending/unknown outcomes reconcile. |
| Next-period downgrade | Pin the reviewed target version for the next funded period. Keep today's plan and entitlements until that period opens. Supersede any conflicting uncommitted renewal authority. |
| Immediate upgrade | Require verified payment for the approved invoice. End the old entitlement at application, preserve its invoice and receipt, and make the new approved entitlement effective. |
| Pause now or after the period | Stop access at the reviewed instant or boundary and fence future renewal as soon as pause is confirmed. The immediate-pause preview explicitly says paid time keeps running. |
| Resume | Remove a scheduled pause before it takes effect, or restore the remaining paid time after an immediate pause. After the paid window use a fresh reviewed offer and payment. Resume grants no extension or recurring consent. |
| Cancel now or at period end | Fence future renewal immediately. Stop access now or at the reviewed end. If a future period was already paid and committed, show it in the preview and require a new review of the effect. Any unused payment goes through the defined exception/refund policy. |
| Expiry | End access at the fixed cutoff. Historical evidence remains available to its authorized reader. A new cycle requires reviewed terms. |

Use an owner-level database lock that exists before the first subscription insert, then lock the current projection, intended period and invoice in one order. Bind previews to owner, actor, operation, exact version/amount/currency, date, effect and current revision. The existing pending-action flow records explicit confirmation. Two devices confirming the same operation return the original result. Two differing previews from the same revision let only the first successful write stand. Job payloads carry the owner, period and expected renewal revision; workers recheck eligibility under lock. The database elects one worker for each renewal and activation. Same-payment replay returns the committed result; a second verified charge for an occupied invoice and a charge reused across invoices cannot open another period. #544 binds the stable charge in its environment/provider/account scope as well as unique invoice and intended period.

Cancel, pause, downgrade, expiry and erasure can race with a renewal worker, reminder delivery or verified payment. A confirmed stop or superseding change fences stale, unsent commands and invalidates obsolete invoice authority. A worker that already passed the dispatch boundary is treated as in flight: reconcile its outcome, with no blind retry. Use authoritative collection time and invoice eligibility together. A stop, supersession or competing activation still wins after collection. Apply the start rule on the invoice preview, including the lapse fallback when the invoice supports it. Billing happens once even after worker restart or an interrupted notification.

| Verified renewal collection | Eligible period result |
| --- | --- |
| Before the prior paid boundary, even if verified afterward | Contiguous from the boundary with its original anchor. |
| During configured grace | Contiguous from the boundary with its original anchor. |
| At or after expiry, outside grace, within invoice validity | New full period from application with a new activation anchor. |
| At or after invoice validity end, or on a replaced/fenced invoice | Preserve receipt evidence and route to #707 without activation. |

An explicitly dated service window that can no longer be applied goes to #707. A payment received but unable to activate is shown as “Payment received. Service has not started. We’re reviewing it.” Withhold a new payment link for that period while the case remains open.

## 5. WhatsApp and personal funding

Show the authorized plan, paid-through date or expiry, pending payment status and allowed controls in existing Neo activity. Preview each change with price and currency, date/zone and effect before asking the customer to confirm. Only use recurring when the method and recipient binding are verified, recurring is approved, and customer consent is current. Otherwise offer a fresh prepaid link through #502 for an approved invoice when eligible. #530 records one durable prepaid reminder decision per service period and atomically schedules its existing outbox intent. The sender rechecks owner, period, current action eligibility and consent, including revocation before dispatch, and uses the same durable key on retry. With no eligible route or consent, suppress delivery. No second reminder for that period.

Expose a read-only funding check to #496 and #522. Input comes from a persisted task and trusted owner context, plus the required capability and clock. Return refusal or the matching active period and immutable plan-version reference, capability and end time. Personal funding can cover only the owner's own eligible task and capabilities explicitly allowed by its verified plan. This check reserves nothing and cannot authorize model or paid steps by itself. Keep the existing personal-task restriction until those issues can enforce entitlement, allowance/reservation and budget at dispatch. #531 owns usage reservations, #517 owns cost evidence.

## 6. Acceptance for implementation

| ID | Required evidence |
| --- | --- |
| A1 | Migration 180 applies to populated migration 131/140/170 records. PostgreSQL rejects cross-owner invoices, receipts and periods. Existing workspace metering, roles, statements and generated documents keep their results. |
| A2 | Fixed-clock fixtures cover each plan kind, all transitions and exact boundaries, including leap day, January 31 through March, daylight-saving gap/overlap and a non-UTC display. |
| A3 | Separate PostgreSQL connections race two devices, two workers, stops, evidence replay/late collection and future-period activation. Verify one period, unchanged evidence on replay and reconciliation dispositions on stale payments. |
| A4 | An isolated WhatsApp sandbox shows own activity and confirmation, identical refusal for wrong/missing owner, one prepaid reminder and suppression after consent withdrawal. |
| A5 | Canonical erasure detaches and stops personal funding, preserves minimized financial evidence, fences activation/outbox and leaves workspace records available to authorized members. |
| A6 | Fake verified evidence proves the #544 and #546 contract. Task checks deny absent, wrong-scope, unpaid, stopped or expired funding and perform no reservation, charge or task dispatch. |

## 7. Owner decisions before a customer offer

- Which personal tasks may use paid or trial capabilities, and what free outcomes or allowances apply? Default to no newly eligible work and no free allowance until explicitly configured through #531 and the task owners.
- When does a new paid term begin? Chosen default: full reviewed duration from verified application for a first purchase, lapse or immediate upgrade. Contiguous renewals keep the boundary, and an explicitly dated product keeps its disclosed window.
- Which prices, durations, grace rules, reminder lead time and zones should be offered? Use synthetic fixtures now. Ship no customer offer until versioned terms are approved through #712. Default to prepaid, no grace and no reminder without configured timing and consent.
- Should customers be offered immediate full-price upgrades that end their remaining entitlement, and what refund/credit policy applies to unused paid time? Default to keeping existing access until the next funded period in self-service, with immediate upgrades available only on approved terms. Route exceptions through #707/#708.
- What accounting retention schedules and holds apply to the minimized records? Use the existing restricted finance retention policy and obtain a confirmed schedule before customer rollout. Retain disputed or held records until the applicable hold is cleared.
