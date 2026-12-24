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
| Time crossed a policy boundary while preparing the send | Requeue for a fresh decision | `policy_changed` |
| A deferral would outlive all included items | Suppress | `expires_before_eligible` |
| Local daily cap is zero | Hold in activity history | `daily_cap` |
| Latest signed inbound for the exact WhatsApp route was less than 24 hours ago | Send in session | |
| Window closed and a fresh matching approved template is eligible | Send that template | |
| Window closed and the item is private or no template qualifies | Hold in activity history | `private_outside_window`, `template_unavailable` |

Marketing alert purposes each need their own explicit grant. A template must match purpose,
category, language, provider, WABA and environment. Draft catalogue entries do not open the
gate. The registry consumes an injected, account-scoped provider snapshot and makes no network
requests. The maximum verification age defaults to 24 hours and can be set with
`NEO_NOTIFICATION_TEMPLATE_MAX_AGE_HOURS`.

## Scheduling and recovery

- The policy reads the saved timezone or the intent timezone, which defaults to Africa/Lagos.
  Quiet hours default to 20:00 through 08:00. Daily and weekly digests roll pending items into
  one delivery per participant, task and purpose for the local period. Work that arrives after
  the cutoff carries forward. Schedule and timezone changes preserve already assigned items.
- Signed messages update a monotonic per-route timestamp in the inbox transaction. Missing,
  future or duplicate timestamps cannot extend the window. Whole-message STOP and stop-by-purpose
  apply immediately, including the optional signed quick-reply label. HELP and ordinary inbound
  leave consent unchanged. The settings command service returns reply text for the presentation
  layer to use.
- The existing outbox takes a fenced claim. A committed attempt marker records the offer and
  nullable estimated cost before the adapter sends. Explicit retryable rejection uses backoff.
  Possible acceptance or an expired claim after the marker enters reconciliation with
  `provider_outcome_unknown`. Its outbox command cannot be replayed. Signed, route- and
  recipient-bound receipts advance the attempt and can resolve an unknown send.
- Explicit provider rejection can lead to dead letter. Meta opt-out and frequency cap use
  `provider_opt_out` and `provider_frequency_cap`. Other rejection/failure reasons are
  `provider_rejected`, `provider_delivery_failed` and `dispatch_error`.
- Participant activity, counts, offers and seen acknowledgements use the server-resolved
  participant ID. Canonical privacy erasure deletes notification data and scrubs its outbox
  commands. The attempt record is the source for estimates. The optional outcome callback
  includes the attempt ID for idempotent cost accounting.

`NEO_NOTIFICATION_DISPATCH_ENABLED` defaults off. The server enables the loop only for the
local/test mock provider. Production qualification, customer-facing history and reply rendering,
the job-report journey, and migration of existing retention alerts are separate rollout work.

## Build plan

Add the intent, consent, window, template and history storage. Connect signed inbound and the
fenced outbox. Verify policy boundaries, concurrent sweeps, recovery and isolation on PostgreSQL
with a fake clock and adapters.
