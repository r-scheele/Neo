# ENG-PLAN-0798: Recover payouts stopped by a chargeback, a refund or a pause

**One-line summary:** A payout that stopped before the provider was called can be sent once later; one that may have reached the provider never gets a second attempt.
**Tracking issue:** [#798](https://github.com/r-scheele/Neo/issues/798)
**Surfaces affected:** `platform/neo-api`
**Public-claims impact:** `none`. Live transfers stay off.

## 1. Problem on the base

Checked at `94dac651`.

- A chargeback or an approved refund writes `dispute_held`, which is not in `PAYOUT_STATUSES`. Every reader then throws, so the seller summary and page stop loading.
- It cancels a queued attempt but leaves the payout `processing`, with nothing left to finish it.
- A won chargeback releases the reserve but leaves the order `disputed`, so the payout stays held for good.
- The attempt is marked started before the last checks. A stop by the kill switch or a check looks like a transfer that may have been sent, and any finished attempt blocks a new one.
- A late success after a chargeback reserved the money makes the available balance negative. Every later read, and the loss itself, then throws.
- The seller page throws after a paid payout because it still expects the paid money in the payable accounts. The seller and creator pages also filter out the paid record when the original payment is refunded.

## 2. Decisions

### 2.1 Proof that the provider was never called

`started_at` is a one-time marker. After eligibility checks, recipient decryption and the operations block, the worker commits it in a top-level transaction. The update must change exactly one queued attempt with no existing marker. Only the worker that commits that fresh marker can call `createTransfer`.

A restart, transport reset or expired lease after the marker sends the attempt to reconciliation with the existing transfer key and any stored provider reference. Neo never sends a marked transfer again with the same key. A provider lookup that returns `not_found`, including one contradicted by newer evidence, cannot reopen dispatch. An unknown outcome stays in reconciliation. A signed callback, a terminal provider lookup or audited operations resolution can settle the original attempt.

An attempt is **never sent** only when all of these hold. One SQL expression in `payout-execution.ts` decides it for every caller.

- It is `failed` or `cancelled`, with no `started_at` and no provider reference.
- Its immutable events hold no `processing`, `reconciling` or `paid` row, no provider actor and no provider reference. A `cancelled` event may name a provider: that is the payment provider that reported the chargeback.
- Its evidence holds only `not_found` polls or a staff `failed` note without a reference.
- Its command holds no provider reference or response.

| Where the worker stopped | Stored state | New attempt |
| --- | --- | --- |
| Before the marker commits | No `started_at` | Allowed after the steps below |
| Between the marker and the call | `started_at` set | Never. This is uncertain, not proof |
| During or after the call, or a provider rejection | `started_at` set | Never |
| Retry or reclaim after the marker | `reconciling`, without another provider call | Never |

The old release sets `started_at` before its checks, so an attempt it stopped during those checks stays closed to a new one. That is the safe reading.

### 2.2 State changes

| Event | Result |
| --- | --- |
| Chargeback opens, or a refund is queued; attempt still queued | In one transaction: reserve, attempt `cancelled` with event and audit row, unclaimed command `cancelled`, payout `held` with amount 0. The reason text says why. |
| Same, but the attempt was started | Attempt and payout are untouched. Only provider evidence finishes them. |
| Worker already claimed the cancelled attempt's command | The queue needs the claim to settle, so the worker stops without a call and the failure hook closes the command as `cancelled`. Queuing a new attempt closes any left behind. |
| Chargeback won | Reserve released. The order returns to the status recorded when the chargeback opened, only if the payment is confirmed and no other chargeback, refund or return case is open. |
| Late success after the money was reserved or lost | The journal uses available money, then the reserve, then the existing recovery balance. |
| Kill switch or a check stops delivery before the marker | Attempt and payout `failed`, never sent. |

After a win nothing is sent. The next read runs the normal eligibility rules, and the owner must confirm the recipient and amount again. After a loss or refund, the seller and creator still see a stored confirmed transfer in Paid history, with its original amount and no new payout action.

### 2.3 New attempt

`queuePayoutTransfer` keeps every existing gate and adds two. All earlier attempts of the payout must be never sent, and their commands must be closed. The new key is `payout:{id}:transfer:v{n+1}`. Delivery checks the earlier attempts again before the marker. Success evidence is refused as a conflict when another attempt of the same payout is live or paid.

### 2.4 Staff action

`reopenPayoutTransfer` returns a payout to `held` so the normal checks can run. It needs an operations admin, a note, the CSRF token of the existing payout page, and writes an audit row. It accepts:

- a `failed` payout, or a `processing` payout with no live attempt, when every attempt is never sent;
- a `held` payout whose chargeback was won before this release, by returning the order as in 2.2.

It does not send. The approval is the owner's own confirmation, which is bound to the recipient and amount, so staff cannot choose either.

### 2.5 `dispute_held`

Nothing reads its separate meaning. The reason text already carries it, and so do the order status, reserve and evidence. New code writes `held`. `PAYOUT_STATUSES` does not change.

### 2.6 Operations scan

A payout that is `processing` with no `queued`, `processing` or `reconciling` attempt is a critical `partial_effect` finding at once, because no correct write leaves that state. It blocks transfers for that payout until it is resolved.

## 3. Locks

Order everywhere: `payment-adjustment:{payment}`, then `payout-transfer:{payout}` in ID order, then the buyer order lock, then the transaction.

| Path | Today | Change |
| --- | --- | --- |
| Buyer refund | Both, in this order | None |
| Delivery | Payment, then payout on success | None |
| Queue, callback, poll and staff resolution | Payout only or none | Payment first |
| Chargeback, refund queue, refund success | Payment only | Add payout |
| Staff reopen | New | Both |

No path takes the payment lock while it holds a payout lock, in either release, so the two cannot deadlock on them. A request for a payout being delivered now waits for that delivery.

## 4. Migration 184

`184_correct_stranded_payouts.sql` changes data only.

1. `dispute_held` becomes `held`. Amount and reason stay.
2. A `processing` payout becomes `held` with amount 0 when it has attempts and all are `cancelled` and never sent.

Each change writes an audit row. Other stranded rows are left for the scan and staff.

- **Repeat:** both statements select only rows still wrong, so a second run changes nothing.
- **Locks:** row locks on the corrected payouts and `ROW EXCLUSIVE` on `payouts` and `audit_logs`, held until the migration commits. No table rewrite, no index and no exclusive table lock. Reads continue. A write to a corrected row waits.
- **Both releases running:** the old release can write `dispute_held` again after the migration. New readers treat it as `held` permanently, and the next write corrects it. There is no `CHECK` constraint, because it would make the old release fail to record a chargeback.
- **Rollback:** keep migration 184 and its audit records. No down migration is needed.

### Rollback sequence

1. Before switching builds, set `PAYOUT_TRANSFERS_ENABLED=false` on web and worker services. Stop the queue consumers and confirm their worker processes have exited before starting the older build. Preserve the outbox, attempt markers, stable transfer keys and recorded provider evidence, including for calls that were in flight.
2. Before sending traffic to the older build, route `/admin/payout-execution` only to the newer web build or block the route. The older handler can requeue a marked command through its replay action. Keep `PAYOUT_TRANSFERS_ENABLED=false` on the older build. Run older HTTP instances only with `PROCESS_ROLE=web`. Keep older `worker` and `all` instances and any older one-off queue consumers stopped. The transfer flag alone is insufficient because an older worker can reclaim a marked command and record a failure before checking its marker.
3. Keep the newer payout callback and reconciliation path available with transfers off. Route payout receipts to the newer handler for the configured callback (`/webhooks/payout` or Paystack transfer events on `/webhooks/paystack`). Only newer workers may consume the shared queues, including signed payout receipts. Staff can use the newer page to poll the existing transfer and record an audited resolution supported by evidence.
4. If the newer reconciliation path is unavailable, leave the marked attempts and receipts intact until it is restored. An unresolved attempt stays uncertain. Restore queue consumption only on the newer build, and keep payout delivery off until every consumer runs it and the existing enablement gates are met.

## 5. Tests

New file `platform/neo-api/test/payout-stranded.test.ts`, on PostgreSQL with two connections.

| Rule | Test |
| --- | --- |
| One transfer at most, ledger balances | Chargeback opened before the claim, after the claim and during the call, each won and lost. Also a call that times out, with success arriving before and after the result. |
| Pages load | Summary and seller page read after each step and for an old `dispute_held` row. Verify the stored Paid transfer on both authenticated owner pages after a chargeback loss. |
| Uncertain attempt never repeats | Crash between marker and call, transport reset, enabled-worker reclaim, and newer signed pending evidence after a `not_found` poll. Check that the old replay form cannot reopen dispatch and terminal evidence still settles the attempt. |
| Stop, reopen, send once | Kill switch, for a seller and a creator. |
| Order of races | Chargeback against queue, claim, marker, provider call and callback, forced each way. |
| Staff | Role, note, CSRF, audit, and refusal when anything is uncertain. |
| Upgrade | Run every migration numbered below 184 present in the combined candidate, add rows as the old release writes them, then apply 184 twice. The reviewed programme inventory includes `183_neo_firecrawl_reads.sql` as the final migration before 184. |
| Scan | Finding opens, blocks and resolves. |

Each money rule is also checked by breaking it on purpose in a scratch copy and seeing a test fail.

Commands: `npm run typecheck`, `npm run docs:check`, the new file, and the payout, adjustment, ledger, order, affiliate, scan and web tests.

## 6. Risky areas

- **Schema and migrations:** `184_correct_stranded_payouts.sql`
- **Money, ledger, payments, refunds and payouts:** `payout-execution.ts`, `payout-reconciliation.ts`, `payment-adjustments.ts`, `payouts.ts`, `orders.ts`, `finance/ledger.ts`
- **Provider callbacks, inbox and outbox:** one branch in the failure hook of `provider-runtime.ts`. `durable-queue.ts` is unchanged.
- **Shared page:** `src/entry/web.ts`, only the seller, creator and staff payout pages
- **Identity, dependencies and flags:** none

## 7. Documentation

Handbook chapter 05 (payouts) and `platform/neo-api/AGENTS.md`.
