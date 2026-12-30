# ENG-PLAN-0976: Private WhatsApp product requests

**Tracking issue** [#976](https://github.com/r-scheele/Neo/issues/976)
**Implements** [DESIGN-SPEC-0976](DESIGN-SPEC-0976-saved-requests.md), merged in #982
**Surfaces** whatsapp/neo-commerce and platform/neo-api
**Public claims** None

## 1. Summary

Start with a local signed WhatsApp journey that can keep a private request without granting marketing consent.
Add extra filters with their evaluator. Connect alert preferences only after the matching, approval and
delivery checks exist. The three PRs below depend on the merged interfaces, not branch names. At 25b409af
#955 and #958A are still in development. Reconcile their actual APIs before coding.

## 2. Storage and transaction boundaries

Paths starting with src, test and db are relative to platform/neo-api. Keep one demand service,
src/neo-core/demand-requests.ts. Do not create a second searchable request table.

- Reserve db/migrations/200_neo_demand_reviews.sql after checking the programme and active worktrees for
  collisions. Add neo_demand_reviews with opaque ID, tenant, route binding, owner, request FK with cascade,
  expected version, action, validated private proposal, creation and expiry, status and optional consent epoch.
  Index owner and expiry. Allow one pending review per owner and request. Replacing it invalidates the old ID.
  Keep outcome references in the existing action receipt mechanism. Never retain a raw confirmation token.
- A draft belongs to #955. Active edits remain in the review until approved. Expire proposals after 15 minutes
  without cancelling a request. Purge expired or consumed content and remove all reviews at account erasure.
  Register every column in src/neo-core/data-classification.ts. Extend src/shared/privacy-fulfilment.ts
  postconditions and tests. Keep private values out of telemetry, receipts and matching jobs.
- In whatsapp/neo-commerce/src/commerce-conversation.ts, resolve the verified participant before opening
  a review. Add a small saved-request handler next to the conversation. Use the existing inbound deduplication,
  scoped controls and reply outbox. The handler takes the caller transaction. Take the canonical participant
  advisory lock before row locks. Under it, lock the active user, owned request then review. Recheck route,
  actor, version, action, expiry and deletion. Confirm via the #955 API with the displayed version. Record
  receipt, result and reply together. Do not call a provider in the transaction.
- Use the durable inbound event ID as the create source key. A duplicate that resolved to an existing want
  must still resolve to it after later cancellation. A repeated action returns its recorded outcome. A first
  late action with an old version must never apply. Editing a draft invalidates its earlier confirmation.
  A review conflict reloads the current request. Revoking an alert or sending STOP never requires a current
  request version. Free-form cancellation without a unique target asks which request.

## 3. Phases

### A. Save, review and manage privately

Requires #955 and #958A. Wire the handler explicitly in the isolated Lab. Leave production entry disabled.
Keep existing orders, checkout, seller drafts, support and safety routing intact. Apply verified STOP ingress
first. A signed request control comes before interpreting a numbered product choice. A forwarded control
or an answer without the right active prompt cannot select a request. Preserve interrupted work by reference
and recheck it when returning. Never attach the pending edit to another person's session.

For new saves bypass the combined savedIntentChoice write in Commerce. For an old save button, show a fresh
review if the exact search is still available. Otherwise ask for a search. Keep old searches and their
existing management controls. Do not create a buyer_saved_intents row or call setBuyerNotificationConsent
on the private path. Mark silent requests notify=none. Show the buyer the fields that #955 actually stored,
including any earlier duplicate. Offer Edit before changing a duplicate. Confirm, pause, resume, cancel and
fulfil through changeDemandRequest. Use editDemandRequest for a reviewed replacement with the expiry preserved.
Expose list, review, discard and edit cancellation independently of matching.

Change the #955 service transition itself before connecting resume. Within the same locked write that
moves active to paused or paused to active, set requirements.notify to none, invalidate pending frequency
reviews and bump the request version once. This also covers old paused rows that retained a preference.
The #959 hook must see the silent version, with no intermediate alert-enabled state. Never restore an old
frequency from a queued edit or retry. A fresh explicit alert decision bound to the resumed version is
required even when purpose-wide consent remains valid. Do not change other requests or their consent.
Test legacy paused rows, a concurrent match, an older opt-in arriving after resume and a successful fresh
choice. Assert no intent or send for the resumed request before that new choice.

Force notify=none on new private saves and criterion edits. Never overwrite an existing request on a
duplicate create. Add an owner-locked #955 silence operation that only clears notify, invalidates a pending
grant and advances the version once if the preference changed. It requires no client version. Purpose-wide
STOP remains separate and unconditional. An already-satisfied pause or resume is a no-op. Render the
returned state and preference, never infer silence from the command name. Test duplicate resume after
fresh opt-in, criterion edits, repeated silence and unrelated requests.

Use explicit units and integer kobo. Parse decimal currency without binary floating point rounding and reject
ambiguous units. “Under” means below and “maximum” means at_most. Ask before assuming unlimited, condition or
area flexibility. Show Africa/Lagos local expiry and persist the UTC instant. Ask about ambiguous times.
Do not activate a request with unsupported qualifiers. In Phase A tell the buyer which condition cannot be
saved yet and retain the incomplete proposal privately for the review window. Never store a broader active
request. No automatic relaxation when the review expires.

### B. Hard constraints, alternatives and decline

Requires #959 Phase A. Extend #955 validation, fingerprint, duplicate comparison, display and missing-field
checks in the same change as the #959 evaluator and both candidate reads. Use versioned optional JSON fields
for category, typed minimum specifications, fulfilment, price basis, required arrival and approved alternative
product keys. Preserve the exact old fingerprint and interpretation for rows without these keys. Reject unknown units. Keep one
primary product and up to three explicit alternatives, with each allowed deviation shown separately. Merge
candidate pages by stable ID with one cursor per key. A duplicate candidate cannot create another pair.
Require an exact confirmed interpretation of every hard constraint before activation. Block older readers
from evaluating extended rows during mixed-version deployments by draining old matching workers before enabling
writes. Disable evaluation of those rows before a rollback.

Use only current approved listing facts. Do not guess a missing capability, distance or delivery time.
For delivered totals read the buyer-bound, current #967 quote for the exact item revision and destination.
Missing, expired or incomplete proof fails the check. Apply it again before sending. No provider lookup,
booking or spend from this handler. Use #959 decline across requests. Find another reuses only the buyer's
own active criteria and excludes unavailable and declined items. Recheck a result when it is selected.

For optional photos, reuse approved private upload handling only once purpose-specific retention and erasure
are available. Keep a private owner-bound reference out of candidate data, intents and public reads. Until
then explicitly refuse the upload and offer typed input. Never infer specifications from a photo.

### C. Preferences and legacy overlap

Requires #959 Phase B, #975 approval and #968 links. Keep unavailable choices hidden. Explain that pre-existing
matches on activation are grouped, even for immediate alerts on later listings. Require an explicit per-request
choice and separate #515 item_match_alerts consent. Respect global and marketing opt-outs. Never clear them
from a save or a resume. Invalidate pending grants on STOP under the participant lock, including after restart.
Suppress the old request's outstanding intents when no other eligible request for that item remains.

In src/shared/notifications/preferences.ts sync verified ingress under the canonical participant lock before
a grant, switch or dispatch. Check every active legacy saved search for that buyer. If overlap is uncertain
keep the new alert off. For a confirmed exact switch show that the chosen legacy saved search will be removed.
Use removeBuyerSavedIntent from src/shared/saved-intents.ts inside the transaction. Do not withdraw the
buyer-wide purpose to remove one search. Recheck the saved intent in src/shared/retention-notifications.ts
before scheduling and queueing. Lock the participant before the legacy intent, then the delivery. Preserve
unrelated subscriptions. If any step fails, roll back both the removal and the replacement.

A scheduled legacy delivery can be cancelled. A queued delivery already owns a whatsapp_send outbox command.
Do not treat a change to the delivery row alone as suppression. Before enabling switches, require the retention
send path to check the intent, current consent and STOP at its final claim. A cancelled unsent command must
finish without sending. A queued, started or reconciling attempt without a proved outcome blocks the switch.
Never retry an unknown send. Reconcile the original receipt first. STOP remains available during that wait.
A later START does not re-enable a stopped request without a fresh decision.

## 4. Verification and release

Run against isolated PostgreSQL 17, Node 24 and mock providers. No credentials, new packages or live actions.
Use signed inbound requests, two accounts and a restart. Record actual outbound wording, screenshots and row
counts. One implementation PR and independent seven-lens review per phase, with at least 9/10 and green CI.

| Phase | Primary test owner and required outcomes |
| --- | --- |
| A | test/whatsapp-lab.test.ts for the Tanke journey and role switching. test/neo-demand-requests.test.ts for duplicates, below versus maximum, draft expiry, stale actions, cancellation, rollback and restart. test/privacy-fulfilment.test.ts for deletion during review and complete erasure. |
| B | test/neo-item-matching.test.ts for candidate paging, alternatives, missing facts, delivery, same-area radius refusal, stale quote, sold before selection and decline. Signed Lab covers private photo refusal and no-budget disclosure to the seller. |
| C | test/neo-demand-notifications.test.ts for legacy-only, new-only, overlapping and unrelated searches, queued send, uncertain result, concurrent STOP, repeated opt-in, pause and resume, digest count and no duplicate delivery. |

Run npm run env:check, npm run typecheck, relevant node --import tsx --test --test-concurrency=1 files,
npm run test:whatsapp-lab, npm run ai:benchmark:baseline, npm run docs:check and npm run docs:updated
-- origin/programme/neo-core. Run npm test once per final candidate with the isolated NEO_TEST_POSTGRES_URL
and no concurrent full suite on the host. Update docs/neo-core/PRIVATE-DEMAND-REQUESTS.md,
docs/handbook/05-commerce-workflows.md and docs/RUNBOOK.md with actual availability and operator checks.

Rollback stops new entry, activation and enqueue first. Keep review cancellation, request access, STOP,
erasure and receipt reconciliation working. Preserve the additive schema and stored requests. Never restore
a removed legacy subscription or send a backlog on reactivation.
