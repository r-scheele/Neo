# ENG-PLAN-0530: Billing periods and renewals

**Tracking issue:** #530

**Implements:** [DESIGN-SPEC-0530](DESIGN-SPEC-0530-billing-periods.md), stacked for review.

**Surfaces affected:** Neo billing, participant erasure, Neo activity in WhatsApp.

## 1. Build order and ownership

Stop at design and plan review. Once approved, branch `ab/feat-0530-billing-periods` from the approved plan. Use only migration 180. Keep the checkout, provider evidence, ledger allocation and shared-file composition with their owners.

| Step | Change | Gate |
| --- | --- | --- |
| 1 | Add migration `180_neo_billing_periods.sql`, classification and old-row compatibility coverage. | A1 and the erasure schema portion of A5 on populated PostgreSQL 17. |
| 2 | Extend `platform/neo-api/src/neo-core/workspace-billing.ts` with owner-scoped status, review/confirm, period calculation, renewal eligibility, verified-evidence application and funding read. | A2, A3 and A6. |
| 3 | Wire canonical erasure in `platform/neo-api/src/shared/privacy-fulfilment.ts` and billing-owned activity rendering/handlers and reminder eligibility. Use existing pending actions and outbox. | A4 and A5, including revocation at dispatch. |
| 4 | Give #544 the transaction seam and #546 the status/funding contract. Hand off the minimal shared WhatsApp routing and worker registration patches to the owners of those files. | Both paths exercised with fake evidence and an isolated WhatsApp sandbox before claiming complete. |

Do not edit the shared entrypoints, durable queue, package files, shared WhatsApp router/tests, or shared handoff docs listed in the round brief. Establish the activity route and reminder handler integration with their owners. If the normal entry point still cannot call the service, record the precise blocked seam and keep A4 open.

## 2. Migration and storage contracts

- **Plan versions.** Add validated versioned lifecycle terms (kind, eligible audience, calendar/fixed duration, anchor/zone rules, trial/grace, capabilities and renewal/refund policy). Reuse the existing price/currency and limits, keep the legacy shape valid, and add the new terms to the immutable projection. Nullable terms mean legacy mode. Use synthetic fixtures, including zero-charge trial terms with explicit currency where an amount is represented.
- **Personal owner mapping.** Add `neo_billing_personal_owners` with opaque primary key, nullable unique `user_id` FK to canonical users, and terminal erasure timestamp. Serialize initial creation under the locked active user row. Store provider-specific customer bindings with their owning checkout work. Detachment is one-way. Reuse the active identity row predicate and lock order in fulfilment.
- **Same subscriptions and events.** Preserve the workspace FK and use a full unique constraint on `workspace_id` for the existing `ON CONFLICT (workspace_id)` path when dropping its primary-key requirement. Add personal-owner uniqueness and exclusive ownership checks. For subscription events retain `recorded_sequence` and workspace/operation uniqueness, add personal-owner/operation uniqueness, and keep the no-update/delete/truncate guards. Add a lifecycle revision, scheduled change and associated dates without rewriting prior snapshots. Scope pending-action payloads to the actor and owner; append decision events with opaque references and no customer contact data.
- **Service periods.** Add `neo_billing_service_periods` for a stable owner-scoped intended slot, pinned dates/anchor and the outcome of activation. It stores the predecessor and period purpose (start, renewal or upgrade), accepted invoice and effective stop when applicable. Use composite same-owner FKs for predecessors and invoices and exclusive owner/parent checks. A unique owner/predecessor renewal key elects one successor. One accepted invoice can activate at most one period, and a slot can be activated only once. A staged period has no entitlement. Under the projection lock check that effective entitlements never overlap, including a future paid period, and reject a concurrent conflicting change or put the payment into reconciliation.
- **Invoices and receipts.** Keep `UNIQUE (workspace_id,id)` and the existing receipt and generated-document composite FKs. Add `UNIQUE (personal_owner_id,id)` and a matching receipt FK. With exactly one non-null owner key, exactly one owner-specific invoice FK applies. Retain workspace/start uniqueness for legacy invoices. Mark lifecycle invoices with an intended slot and an issue revision, keep one eligible invoice per slot in mutable period state, and unique immutable issue revisions for replaced invoices. #502 owns reissuing an expired *checkout* against a still eligible invoice; change to invoice terms needs a new review and immutable invoice. No updates to issued dates, amount, version, evidence or previously accepted charges. Keep legacy receipt event uniqueness and one matched receipt per invoice; #544 adds or reuses the provider/environment/account/charge allocation key for verified evidence before invoking activation.
- **Reminder marker.** Reuse the immutable event table with an operation key derived from the period ID and reminder purpose. Insert the decision and the existing outbox intent in one transaction, or record suppression. Schedule from the approved lead time. No new notification queue.
- **Classification and release.** Extend `data-classification.ts` for owner mapping, periods and the added fields in existing tables. Classify contact/actor bindings, mutable outbox payloads and restricted retained evidence. Verify legal-hold and deletion reach in the catalogue and fulfilment tests. Keep historical IDs, null/default meaning, exact invoice and receipt values, old event order and workspace usage. Isolate legacy invoice lookups from lifecycle rows and leave workspace metering's historical keys and migration 170 capacity logic intact. Exercise original generated-document and statement reads and distinguish invoice terms from the effective access projection.

## 3. Service flow

1. Resolve actor and owner, validate selected plan and capabilities, compute reviewed price and cutoff, and use the existing pending-action confirmation. A digest covers the operation, revision, dates, currency and amount, outcome, owner and actor, including any already-funded successor. On confirm, lock the canonical owner then projection, slot and invoice, reload permissions and review terms, and append the decision or return the original accepted snapshot. A clock-relative preview has a concrete expiry and pins quoted dates, so ordinary confirmation latency cannot regenerate its digest.
2. Reuse the workspace lock order in `lockBillingWorkspace` and the canonical user lock order in erasure. Sort same-level row locks by key if a command touches multiple periods. Database locks and unique indexes are authoritative across processes. Review, issuer and sender fence stale work using the locked generation. Renewal due may enter grace/expiry without closing a still-eligible payment window solely because a job ran late. Payment after the quoted service window, a superseding review, cancel/pause or erasure fails activation and remains traceable.
3. In the caller's transaction expose `applyVerifiedServicePeriod` (proposed name) to #544. Accept a trusted verified-event reference and resolve its persisted owner, invoice and stable charge. Check environment/account/recipient, exact integer amount and currency, intended slot, authoritative collection time, invoice validity, current fenced state and service dates under lock. Return activated (with period ID and dates), replay (same result), or reconcile (typed reason). #544 owns commit-or-rollback of charge allocation, receipt, journal and receipt intent around this call. The old sandbox matcher is evidence-only, and client submissions or raw provider payloads have no route to activation.
4. Under the same locks, expiry and cancellation fence undispatched work. For a claimed reminder or renewal, revalidate revision, owner, paid/paused/cancelled state, eligibility, consent and the exact recipient immediately before dispatch. Once an effect has crossed the dispatch boundary, classify it in flight or unknown and reconcile through the existing outbox and #707. Verify this on both personal and workspace paths. Disable recurring until #502/#503 and the provider approval/consent gates are in place.
5. A funding read takes a trusted task context, requested capability and time. Return a typed refusal or scoped period ID, plan revision and effective cutoff. At A6 verify no writes. #496/#522 must separately authorize and reserve budget before dispatch. #531 owns reservations and counters. #546 can consume the same status with fake evidence before its paid-monitoring integration.

## 4. Verification plan

Use Node 24, disposable PostgreSQL 17 on port 5549 and synthetic accounts/values. The existing test harness already opens peer connections against the same schema. Migrate the schema first, then open the peer connections. Coordinate races with transaction barriers rather than sleeps. Test release, replay and restart using committed records and row counts.

| Acceptance | Primary proof |
| --- | --- |
| A1 | Extend `test/neo-core-workspace-billing.test.ts` with a populated pre-180 fixture including 131 invoice/event/receipt, 140 document, and 170 usage/capacity. Run migrations twice. Compare values and order, force cross-owner SQL inserts to fail, and exercise workspace statement/role and usage checks. Include `test/neo-core-documents.test.ts` and catalogue coverage in `test/neo-core-workspace-audit.test.ts`. |
| A2 | Same billing suite plus fixed-clock calendar cases. Assert actual period/date, active and pending projection at one tick before, at and after cutoffs. Cover each plan type, month-end/leap year, DST gap/overlap, trial/grace, pause/resume, cancellation and expiry, full-price upgrade and next-period downgrade. |
| A3 | Peer connections contend on the same owner and on separate owners. Cover same/different approvals, two renewal workers, early and expired payments, duplicate event/same charge, extra charge, crossed invoice/env/currency/amount, cancel/pause/erase vs queue claim or verification, delayed on-time evidence, and rollback before commit. Count activated periods and reminders after retry. |
| A4 | Focused channel and outbox tests through the authorized activity entry point, then isolated WhatsApp sandbox walkthrough. View expiry, review exact price/date/effect, confirm, display a prepaid option with fake checkout plumbing, advance the clock, and observe one eligible reminder. Withdraw consent before dispatch and observe suppression. Use the same refusal for wrong and missing subscriptions. Save redacted evidence. |
| A5 | Extend `test/privacy-fulfilment.test.ts` to run the canonical privacy workflow with settled and pending invoices, queued work and another active workspace membership. Verify detachment, no re-access by number reuse, no stale activation or send, and ability for restricted finance to reconcile minimized amounts/receipts. Exercise an in-flight payment and a second erasure run. |
| A6 | Transactional fake evidence tests assert all matching fields and refusal causes, no second period on replay, and rollback of activation if the caller transaction fails. Probe task funding for each opt-in/denial and assert unchanged rows and no external effect. #544 adds journal and receipt-intent atomicity tests. |

From `platform/neo-api`:

```bash
npm run typecheck
npm run docs:check
NEO_TEST_POSTGRES_URL=postgresql://neo:neo@127.0.0.1:5549/neo_test_530 \
  node --test --test-concurrency=1 --import tsx --test-reporter=spec \
  test/neo-core-workspace-billing.test.ts \
  test/neo-core-documents.test.ts \
  test/neo-core-workspace-audit.test.ts
git diff --check
```

Run the focused activity and privacy regressions on the same isolated database as those paths land. Full CI runs remotely. Save commands, raw outputs, sandbox observations, exact heads and the seven-lens independent review in `round-06/530`. Review before activating any customer path. The plan and design drafts carry no runtime change.

## 5. Rollout and recovery

First release schema and compatible readers with new lifecycle offers and provider dispatch disabled. Verify populated-data compatibility and privacy coverage. Then open only the approved sandbox paths with synthetic terms and the internal verified-evidence seam. Keep recurring unavailable without its separate capability approval. If an attempt becomes ambiguous, stop new sends first, fence or reconcile in-flight work, and retain all committed financial evidence. Leave migration 180 applied. Revert application code only to a build that can read any newly written lifecycle state and uphold the erasure/dispatch fences. If new state exists and the previous build cannot handle it, use a forward repair with dispatch disabled.
