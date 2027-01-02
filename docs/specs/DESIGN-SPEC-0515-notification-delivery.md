# #515 Neo proactive notification delivery

Trusted services publish version-1 intents in their own PostgreSQL transaction. Canonical
participant and task ownership are checked before publication. The per-participant deduplication
key reuses an identical intent and rejects a changed payload. The contract accepts typed
counts and enums. It carries no message copy, phone number, payment data or private free text.

## Decision table

The worker evaluates the current facts just before starting each send attempt.

| Condition | Outcome | Reason code |
| --- | --- | --- |
| Recipient or workspace is no longer eligible | Suppress | `destination_unavailable` |
| Global STOP or absent/withdrawn purpose grant | Suppress | `opted_out`, `consent_required` |
| Cancelled, expired or unavailable task, or required entitlement is missing | Suppress | `task_unavailable`, `entitlement_required` |
| Expired, superseded, already seen or a no-change report the customer did not request | Suppress | `expired`, `superseded`, `already_seen`, `no_change` |
| Duplicate work or all items are ineligible | Suppress | `duplicate`, `no_eligible_items` |
| On-demand or action-required-only preference excludes this update | Hold in activity history | `delivery_preference` |
| Route/adapter or budget unavailable | Hold in activity history | `provider_unavailable`, `budget_unavailable` |
| Temporary pause, local quiet hours, or local cap reached | Defer to the relevant time | `paused`, `quiet_hours`, `daily_cap` |
| The task is paused and the message is not about that pause | Hold, look again each minute, release on resume | `task_paused` |
| A value or the composed content fails the outbound disclosure guard | Suppress before the provider call | `disclosure_blocked` |
| Time crossed a policy boundary while preparing the send | Requeue for a fresh decision | `policy_changed` |
| A deferral would outlive all included items | Keep required actions in history. Suppress normal updates. | `expires_before_eligible` |
| Signed inbox processing has more work before a fresh decision | Defer | `inbox_pending` |
| Local daily cap is zero | Hold in activity history | `daily_cap` |
| Latest signed inbound for the exact WhatsApp route was less than 24 hours ago | Send in session | |
| Window closed and a fresh matching approved template is eligible | Send that template | |
| Window closed and the item is private or no template qualifies | Hold in activity history | `private_outside_window`, `template_unavailable` |

Marketing alert purposes each need their own explicit grant. A template must match purpose,
category, event type, language, provider, WABA and environment. Draft catalogue entries do not open the
gate. The registry consumes an injected, account-scoped provider snapshot and makes no network
requests. The maximum verification age defaults to 24 hours and can be set with
`NEO_NOTIFICATION_TEMPLATE_MAX_AGE_HOURS`.

## Scheduling and recovery

- The policy reads the saved timezone or the intent timezone, which defaults to Africa/Lagos.
  Quiet hours default to 20:00 through 08:00. Daily and weekly digests roll pending items into
  one delivery per participant, task, purpose and language for the local period. An indexed due
  time keeps idle groups out of the sweep. Work that arrives after the cutoff carries forward.
  A new summary time also moves the next boundary of each summary group, so moving it earlier applies
  to today's pending summary. Timezone changes keep the saved boundary and already assigned items
  keep their delivery. A group whose participant cannot receive is looked at again a day later, so
  it does not hold up other groups.
- A publisher marks an immediate or scheduled action-required task message with `aboutPause` when
  its subject is the task's pause. Other messages for a paused task wait. An item that would expire
  during the wait follows `expires_before_eligible`.
- One statement in `receiveInboxEvent` finds an earlier copy, takes the next `receipt_order`, stores the
  signed message and stores its window and command facts, so they commit together or not at all. Meta gets
  a 200 only after that commit. Every receipt takes its number from the same row, which stays locked until
  the commit: numbers become visible in order, and other webhooks wait for one database trip.
  The facts wait in `neo_notification_ingress`, outside the message payload, and a row is deleted once applied.
  Ingress never waits for the participant lock. It applies the facts when the lock is free, and the
  worker hook, the next send and the next explicit choice apply any that are left, in receipt order.
  Ingress does not provision an identity. Missing, future or duplicate timestamps cannot extend the
  window.
- Each message in a batch stands alone. A message for an unregistered number is dropped while the
  others are stored, and an empty batch is acknowledged. Any other failure is raised after the rest
  are stored, so redelivery retries it and deduplicates the others. Staging still refuses a whole
  envelope that names an unregistered number.
- Whole-message STOP accepts common punctuation, polite wording and recognised quick-reply labels,
  including "stop alerts", "stop all alerts" and "opt-out". Global STOP also cancels pending legacy
  retention notifications. "Stop promotions" turns off the marketing alert purposes and keeps task
  and job updates. Replies name what was turned off. HELP and ordinary inbound leave consent
  unchanged. Only an explicit new marketing grant from the customer clears a provider marketing
  opt-out recorded here. Meta may still refuse the message.
- A whole-message "start notifications", "start alerts", "turn on notifications", "subscribe" or
  "opt in" lifts a global STOP, but only if it is dated after that STOP. It restores no purpose grant,
  so nothing is sent until the customer chooses updates again. STOP also withdraws legacy retention
  alert consent. A bare "start" does not count. It leaves a provider marketing opt-out in place.
  Full Meta envelope batching and native button normalisation require the optional #624 parser.
  The settings command service returns reply text for presentation, including quiet-hours conflicts.
- Content is checked twice by the outbound disclosure guard: typed values before the outbox command
  is queued, and the exact body and template parameters before the attempt is recorded. Only the
  fixed notification copy and typed values pass. Anything else is unclassified and blocked.
- The existing outbox takes a fenced claim. A committed attempt marker records the offer and
  nullable estimated cost before the adapter sends. No database lock is held across transport.
- **The last check before a send.** After the marker is saved, the adapter's `ready()` runs the send
  guard, including its certification reads. Any price or approval check follows. Then one statement
  looks for a waiting or applied STOP, withdrawn consent, a marketing opt-out, a pause, a cancelled or
  expired task, and a notice that was withdrawn. The lease, expiry and service window are compared with the clock after it.
  No database read, network call or timer follows before `send()` starts the provider call; only local
  steps do, such as the staging recipient check and preparing the body. If something changed, nothing is
  sent, the unused marker and any hold are released, and the notice is decided again.
  This covers every notice sent by `dispatchNotification`: reminders, task updates, summaries, item
  alerts and property alerts.
  A STOP saved before that statement runs prevents the send. One saved after it is too late, even in the
  moment before the HTTP call opens: that message is not recalled, and the STOP applies to the next one.
  If `ready()` fails, nothing was sent. A refusal holds the notice as `send_refused`. A dropped or busy
  database puts it back as `check_unavailable`. Both release the hold.
  Whether the notice was seen, was replaced by a newer one, or lost its workspace access or entitlement
  is decided when the attempt is prepared and is not read again here. A new adapter must
  do its slow work in `ready()`, never in `send()`.
  `test/neo-notification-stop-before-send.test.ts` runs the whole path with only the HTTP call replaced.
- **The handover.** `neo_notification_attempts.handoff` (migration 220) records whether an attempt may
  have reached the provider. It is saved as `pending`. The last check above is one `UPDATE` that turns
  it into `sending`, and only while this worker still holds an unexpired claim on the command. `send()` is called
  only after that update reports its row.

  | `handoff` of a `started` attempt | Meaning | What the next worker does |
  | --- | --- | --- |
  | `pending` | Saved, never handed over | Takes it back: releases the hold, waits 30 seconds, then runs every check again |
  | `sending` | May have gone out | Marks it unknown. Never resent, hold kept |
  | empty | Written by a version without this column | Marks it unknown. Never resent, hold kept |

  Taking back changes the same row and needs it to be `pending`, so either the handover or the
  take-back happens, never both. This also covers a slow first worker that wakes up later. If the
  reply to the handover is lost, nothing is sent, but one that was saved counts as `sending`. A
  notice with no tries left fails as `dispatch_error` and holds no money. When a worker fails, the command,
  the attempt and the hold are saved in one transaction. If that is lost too, the claim runs out and
  the next worker recovers the notice, even after the last try. Privacy erasure also releases the hold of
  every `pending` attempt before it deletes it, and keeps any other. It stops every send whose handover
  is not saved yet. A send whose handover was saved first can still go out once, because the provider is
  called with no lock held. A signed receipt that arrives while
  a failure is being recorded decides the outcome. The column has no default
  and must never be backfilled. Older workers ignore it and mark such attempts unknown, as before.
  An unknown attempt that is still `pending` was never sent. It is not resent, not even by the worker
  that saved it or after a clear refusal from the provider, but its hold is released
  when an operator closes it or the person is erased. Any other unknown attempt keeps its hold then.
  Run migration 220 before starting workers with this code. Check it with the handover tests in
  `test/neo-reminder-delivery.test.ts`.
  Explicit retryable rejection and transient database errors before the send use backoff. Possible acceptance
  or a lost claim after the handover enters reconciliation with `provider_outcome_unknown`. A worker
  that knows it never started transport can retire its own unused reservation. `queue:ops inspect`
  lists unknown notification outcomes. An active operations administrator can close one with
  `queue:ops close-unknown`, which records `provider_outcome_unresolved`. Signed, route- and recipient-bound
  receipts can resolve it later. The outbox command cannot be replayed.
- Explicit provider rejection can lead to dead letter. Meta opt-out and frequency cap use
  `provider_opt_out` and `provider_frequency_cap`. A signed Meta 131050 receipt also blocks
  marketing while leaving utility consent intact. Other rejection/failure reasons are
  `provider_rejected`, `provider_delivery_failed` and `dispatch_error`.
- Participant activity, counts, offers and seen acknowledgements use the server-resolved
  participant ID. Canonical privacy erasure deletes notification data and scrubs its outbox
  commands. The attempt record is the source for estimates. Cost lines are written by the
  dispatcher and receipt handler as described below. The optional outcome callback is for other
  integrations.

## Cost accounting

`shared/notifications/cost.ts` keeps one #517 cost line for each attempted send, keyed by delivery
and attempt. A retry after an explicit rejection is a second line marked `retry`. A reservation that
never reached the transport has no line.

| Attempt state | Line |
| --- | --- |
| `accepted`, `unknown` | Pending. No amount. |
| `delivered`, `read`, Meta says charged | One message priced from the versioned rate record, past any free allowance. No rate leaves it `missing`. |
| `delivered`, `read`, Meta says free | Not charged: zero. |
| `delivered`, `read`, nothing stated, template | Priced as charged. |
| `delivered`, `read`, nothing stated, service | Pending. No amount, and any budget held for the send stays held. |
| `delivered`, `read`, pricing unclear | Pending, budget held. |
| `rejected`, `failed` | Not charged: zero, outcome `failure`. |

Free-form messages use the `service` category. Templates use `utility` or
`marketing` from the purpose. The market is `NG` for `+234` recipients and `unknown` otherwise.
Delivery does not say whether Meta charged a service message: the monthly allowance is shared with
ordinary replies, which Neo does not count here. Neo reads Meta's `pricing` from the evidence stored for
the same registered number, matched by the SHA-256 of the message reference. `regular` is charged and the
`free_*` types are free; without a type, `billable` decides. The charge is unclear when receipts disagree,
a type is unknown, or a charged category differs from the line's, whose rate would then be wrong. A later
receipt settles a line that is still pending. A settled line is not changed by later pricing; correct it
with `adjustCost`. In particular a template is priced on delivery if Meta has stated nothing yet. A line first recorded with an
unknown outcome takes the receipt's outcome when it is priced; until then it still reads unknown. While a line
stays unpriced it counts as unknown spend, so a hard limit on the same owner pauses further priced work.
`releaseOperatingReservation` closes it, but no command or screen calls it yet.
A charged service message also needs `NEO_WHATSAPP_ACCOUNT_TIMEZONE`, which places it in the Meta
billing month. Service volume is counted per business phone number. Template volume tiers are counted per WhatsApp business account, which is
narrower than Meta's portfolio-level count when a portfolio has several accounts.

Lines carry the participant, the task or else the intent workspace, the `notifications` capability
and the correlation ID. They carry no phone number or message text. Notification tasks are personal,
so a task notification is attributed to the participant and task even if the intent names a
workspace. Participant erasure removes the lines.

A failed cost write is rolled back to a savepoint, so it cannot fail, retry or repeat the send. With
a workspace it leaves a `notification_send` metering gap, cleared by the next successful write.
Without one, the gap table cannot hold it, so the audit log records `notification.cost_unrecorded`.
A delivery report after a failure report is marked the same way for invoice reconciliation.

When a publisher gives no estimate and the currency is NGN, the estimate is the current rate
record's upper bound rounded up to whole kobo. With no usable rate or FX it stays unknown.
Publisher estimates are unchanged.

Not covered: free entry point windows (receipts do not identify them here, so such a delivery is
priced as charged), receipts that never arrive (the line stays pending), and attempts made before
this change.

`NEO_NOTIFICATION_DISPATCH_ENABLED` defaults off. The server enables the loop only for the
local/test mock provider. Production qualification, customer-facing history and reply rendering,
the job-report journey, and migration of existing retention alerts are separate rollout work.

## Build plan

Add the intent, consent, window, template and history storage. Connect signed inbound and the
fenced outbox. Verify policy boundaries, concurrent sweeps, recovery and isolation on PostgreSQL
with a fake clock and adapters.

Quick-reply taps on these notifications (#624) are answered by `platform/neo-api/src/shared/notifications/taps.ts`; a tap never approves a consequential action.
