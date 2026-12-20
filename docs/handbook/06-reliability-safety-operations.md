# 6. Reliability, safety, and operations

Neo assumes that messages duplicate, networks time out, users return later, prices change, providers disagree, and workers restart. Reliability is part of the product contract.

## Durable inbox

Provider callbacks are verified and stored before asynchronous work begins.

The inbox records event type, provider identity, conversation or aggregate key, occurrence and receipt order, redacted payload, status, attempts, lease, and failure state.

Duplicate provider events converge on the existing record. A worker crash does not erase the callback.

## Transactional outbox

When a domain transaction needs an external effect, it stores an outbox command before provider delivery.

This solves the “provider succeeded, database rolled back” problem. The database contains the intent and stable key before the network call.

Outbox states distinguish:

- pending;
- processing;
- retry;
- reconciling;
- completed;
- dead letter;
- cancelled.

## Retry versus reconciliation

Not every failure is safe to retry.

| Outcome | Response |
| --- | --- |
| Definitive transient failure | Retry with bounded backoff and jitter |
| Definitive permanent failure | Dead-letter or fail with an owned recovery path |
| Unknown outcome | Reconcile by callback, status lookup, or operator evidence |
| Duplicate request | Return the current result |

A timeout after sending a courier booking may mean the courier accepted it. Blind retry could book twice. Reconciliation asks what actually happened.

## Ordering and concurrency

PostgreSQL provides:

- `FOR UPDATE SKIP LOCKED` worker claims;
- leases for crash recovery;
- per-conversation advisory locks;
- optimistic state versions;
- business-subject locks for inventory, privacy, payout, and other sensitive transitions;
- unique constraints for one-time identities and active records.

Late conversation events are preserved but write-ineligible. A fresh confirmation is required when old context may no longer be valid.

## Idempotency layers

Idempotency is not one global token. Neo binds it at the level where duplication matters:

- provider event identity for callbacks;
- event and response sequence for WhatsApp sends;
- order/payment attempt for payment initialization;
- accepted quote for courier booking;
- logical payout attempt for transfers;
- pending action and payload digest for user confirmation;
- owned subject for carts, reviews, support, and retention actions.

Each layer answers: “What real-world effect must happen at most once?”

## Authentication and authorization

### Identity anchors

WhatsApp phone identity anchors buyer and seller conversation state. Protected web access uses Neo-owned one-time challenges and signed, HTTP-only sessions.

Buyer, seller, creator, and admin sessions are scoped separately.

A verified number has one canonical Neo participant across Commerce and first-party Homes tenants.
WhatsApp routes, Homes sign-in challenges and stored sessions resolve it through
`resolveCanonicalParticipant` under the per-number advisory lock (`withCanonicalParticipantLock`).
The resolver accepts only a context built server-side from a signed channel route, a consumed
challenge or a stored session loaded by ID; a client-supplied participant or user ID never reaches
it. Aliases, suspended or erased owners and conflicting claims are refused rather than linked.

An ordinary Homes session never carries staff authority, whatever roles the linked account holds.
Staff stage a one-use handoff from their Homes session and approve it on a CSRF-protected admin page
within 15 minutes of step-up, from the admin account that owns the Homes link. The original client
then redeems it with a verifier only it holds. The short-lived proof travels in
`X-Neo-Homes-Staff-Proof` (native) or the `homes_staff_proof` cookie (web, `Path=/api/homes`), and
every staff route, including the reward inner guard, re-verifies it against the live admin session,
Homes session, link, tenant, route and role.

Homes erasure runs in one transaction under the same per-number lock. It deletes sessions on every
device, challenges for the number, push registrations, notifications, staff proof and identity
checks; it cancels and clears owned inbox and outbox rows (`privacy_erased_at`, never claimed or
replayed again), including Homes notifications that name the participant or carry the number and
every undelivered introduction for either side, and revokes introduction disclosure. Introductions
resolve both contacts from the participant records at send time and send nothing once disclosure is
revoked or either side is erased. Dispatch and erasure lock the introduction before the
participants, so an erasure waits for an in-flight send instead of deadlocking with it. A send that
settles after erasure leaves no provider response or reference on the erased row; a row cancelled
while its send was in flight records only that it completed (`privacy_erased_in_flight`), and a
late failure or deferral on an erased row is a no-op. Inbound messages are settled the same way: the
worker re-reads the claimed row under the conversation lock and never runs the handler for an erased
message, and a late completion or failure of an erased inbox row records nothing. A failed worker
pass is logged by error name and a stable code (never the message) and retried on the next tick.
Reviewed WhatsApp and app confirmations keep their outcome but lose the actor, session, payload and
summary. Bank destinations are cleared and inspection applications and offer text are redacted.

Free text and JSON are covered by one registry, `HOMES_PARTICIPANT_ERASURE_CLASSIFICATION` in
`src/neo-core/data-classification.ts`. Every text and JSON column of every `homes_*` table and of the
shared queue and confirmation tables is listed exactly once: redacted on erasure (with the SQL owner
condition that scopes it to rows the participant wrote, owns or is a party to, in the same tenant),
erased by a dedicated step, structured, never personal, or deferred. Erasure redacts every
redacted column of the owned rows from that registry, so the agent's scope summary copied onto
another person's request or booking, report findings and checklists, rating comments, dispute
reasons and listing fees are all reached. A test fails when a new text or JSON column, or a new
Homes table, is not classified. JSON columns are redacted inside keys, strings and numbers and stay
valid JSON; a value under a UNIQUE constraint gets its row id appended so two redacted values never
collide. The inspection idempotency cache keeps its replay key and payload digest, and its result
becomes `{"privacyErased":true}` through the same erasure allowance; ordinary updates still fail.

Redaction matches the national number with a `+234`, `234`, `00234`, `0` or `(0)` prefix or none,
with up to three separator characters between digits (spaces, tabs, line breaks, no-break and
zero-width spaces, dashes including en and em dashes, dots, slashes, underscores, parentheses), and
in ASCII, fullwidth or Arabic-Indic digits. It leaves longer digit runs alone and runs in linear
time. It does not recognise numbers written as words, and it over-redacts a separator-joined
longer run that contains the same ten digits (for example a `+1` number); both are declared.

Open access-pass checkouts are closed (`privacy_erased`), and a paid checkout that never became a
pass moves to `refund_review` with an audit row. A signed payment that still arrives, including one
whose paid write races the erasure, is never a pass: the paid write is guarded on the owner not
being erased, and the checkout is recorded as `refund_review` for staff, with no refund sent. A
later failure callback never clears `refund_review`. Staff do not yet have a listing of refund
reviews; that is a follow-up. The participant keeps an opaque `deleted:participant:<id>` marker
with no user link, so the same number can enrol again as a new participant. Immutable Homes history
is redacted only by `homes_privacy_redact_participant_history` inside the erasure transaction: the
event triggers admit a change only for an erased, unlinked participant that still holds the number
being redacted, with a deletion request of that participant or number. Ordinary UPDATE and DELETE
still fail, and once the marker replaces the number no scope can name it again. The application
owns the schema, so the routine's `REVOKE ... FROM PUBLIC` only keeps other roles out; the state
check is what makes a call outside erasure harmless. The routines and the history, inspection-offer
and inspection-event trigger functions pin `search_path` to their schema with `pg_temp` last, so
neither a temporary table nor a function planted earlier on the session path can fake that state. Canonical account erasure erases the linked
Homes participant first, before any fulfilment category and while queue keys still hold the number
(keys are read from `conversation_key` and `aggregate_id`, never from payloads), then deletes
checkout identity proofs and sets `identity_state = 'erased'`. Expired
proofs are purged hourly.

### Ownership

Authorization is derived from backend relationships:

- buyer to order;
- seller to merchant and store;
- creator to campaign and attribution;
- operator role to protected queue;
- actor to pending action and subject.

A URL parameter, model claim, or form field cannot establish ownership.

### Web controls

Authenticated state-changing web requests use session-bound CSRF tokens. Sensitive operations require the correct role and, where designed, step-up or protected provider ceremonies.

## Secrets and private data

- Webhook signatures use the exact raw body.
- Credentials remain environment secrets.
- Card PAN, CVV, PIN, OTP, and bank login are never collected by Neo chat.
- Ordinary chat must not collect BVN or NIN.
- Seller NIN may enter only through the signed, encrypted, specifically approved Flow and is purged after terminal processing.
- Private evidence remains in protected object storage and is never echoed into WhatsApp.
- Replay, logs, health, and public docs are redacted.

## Provider certification

An adapter proves that Neo can speak a provider’s protocol. Certification proves that one exact deployed target was deliberately tested and reviewed.

Certification binds:

- environment;
- capability;
- provider and adapter version;
- credential rotation label;
- callback URL;
- evidence time;
- required drills;
- rollback and recovery.

Expired, revoked, missing, or mismatched evidence must fail closed. A sandbox run cannot certify real money or courier movement.

Use [Provider certification](../PROVIDER_CERTIFICATION.md) for the procedure.

## Kill switches and deployment profiles

Independent flags control dialogue policy, grounded responses, buyer Flow, retention features, automated writes, refunds, payouts, and closed-beta lanes.

Flags are safety controls, but too many unowned combinations can create different products. `neo-capability-registry-v1` now defines supported capability/flag/profile/evidence relationships, and `/health` reports the conservative current decision.

For every operational claim:

- verify the exact environment values for an operational claim;
- test the changed flag-on and flag-off paths;
- keep public wording conservative;
- treat repository defaults and production configuration as different facts.

## Observability

Neo has structured logs, process-local counters, queue state, quality records, audit evidence, replay envelopes, support SLAs, provider certification, financial reconciliation records, and append-only correlated lifecycle events across WhatsApp and durable queues. A safe HTTP request ID becomes the inbox/queue lifecycle trace and remains stable through duplicate receipt, retry, and reconciliation; it is an identifier only, never customer or payload data. Outcome funnels report completion, failure, abandonment and recovery from that evidence.

The remaining operational gaps are reviewed production baselines, an external alert-delivery service, and current exact-target evidence for every enabled provider capability.

Do not interpret a green test suite as proof of production completion, abandonment, or recovery rates.

## Health surfaces

- `/health`: process liveness and conservative capability truth. Each capability reports separately whether its flags are `configured`, the implementation is `enabled`, release-bound scenarios are `tested`, deployment observation is `deployed`, and exact-target provider evidence is `certified`; `status` remains the conservative combined decision;
- `/ready`: database-backed readiness;
- `/health/queues`: durable queue counts;
- `/health/providers`: safe provider/certification and strict operational-closure view.

Health responses deliberately omit secrets, private evidence, customer data, and provider payloads.

## Testing strategy

Neo separates diagnostics from release evidence. Pure, PostgreSQL, concurrency, journey, and benchmark tests help locate regressions and prove deterministic invariants, but none can qualify a WhatsApp release by itself.

### Pure tests

Use for parsers, policy, allocation, state transitions, response composition, and validation.

### Service integration tests

Use PostgreSQL to prove ownership, constraints, transactions, idempotency, callbacks, and audits.

### Concurrency tests

Use multiple connections to prove one-time claims, locks, races, and convergence.

### Journey tests

Prove the user-visible path, domain state, effects, surface, and failure recovery together.

### Assistant benchmark

Recorded planner output runs through the real conversation runtime. It must produce the expected state/tool/response behavior and zero unintended writes.

### Real staging end to end

WhatsApp release authority has two mandatory parts. The production-like backend gate deploys the exact candidate to separate infrastructure, uses a separate Meta development app/test WABA and real sandbox/test providers, crosses public HTTPS endpoints, runs the durable worker, sends one real Meta reply, asserts a quiet period with no duplicate/delayed reply, and proves no money-moving or fulfilment effect occurred. The release-device gate then drives buyer, seller, Flow, Pidgin, unclear-grammar, and non-commerce journeys in the official client on an owner-approved USB-connected physical Android and captures signed screenshots/session evidence. Appium uses `noReset`; the phone's existing app and account state remain intact. Neither artifact can substitute for the other.

See [WhatsApp staging end-to-end release gate](../WHATSAPP_STAGING_E2E.md).

Exact-target production canaries remain operational certification. They are not the first functional test of a release.

## Diagnostic gate

```sh
npm run env:check
npm run typecheck
npm run docs:check
npm test
npm run ai:benchmark:baseline
npm audit --omit=dev
git diff --check
```

Run the smallest focused diagnostic after each meaningful change, then the complete diagnostic gate. Before production promotion, the exact immutable release must pass `npm run e2e:staging:whatsapp` and `npm run e2e:device:whatsapp`; promotion verifies both protected artifacts with `npm run e2e:staging:verify-evidence` and `npm run e2e:device:verify-evidence`. Emulators and public shared cloud devices remain diagnostic only.

## Deployment and rollback

Neo’s Docker image runs as a non-root Node 24 process. Coolify may route all four hostnames to one container.

Database migrations are forward-only. Application rollback is safe only when the older release understands the current schema and durable queue payloads.

If a release can create an external effect:

1. disable the relevant kill switch;
2. inspect ambiguous commands;
3. reconcile provider and Neo state;
4. roll back the application only after the queue/state boundary is understood.

Never point the runtime back to the historical SQLite file after PostgreSQL has accepted writes.

## Incident thinking

Start from the durable boundary closest to the symptom:

| Symptom | First evidence |
| --- | --- |
| Buyer received no reply | Inbox event, conversation lock, decision, WhatsApp outbox |
| Duplicate message | Provider event identity and WhatsApp command key |
| Payment not confirmed | Callback receipt, reference/amount/currency/order checks |
| Delivery unclear | Quote/booking command, callback, tracking events, reconciliation |
| Payout blocked | Recipient, released balance, kill switch, certification, reconciliation case |
| Wrong response | Decision trace, typed tool facts, grounded composition, replay |
| Privacy appears complete | Category assessment and executable fulfilment evidence |

The scheduled replay-quality loop is a guarded engineering workflow, not self-modifying production logic. It may reproduce a redacted finding, add a regression, fix the owning runtime, and deliver a candidate only after the complete diagnostic and exact WhatsApp release gates pass. See [Conversation replay operations](../CONVERSATION_REPLAY_OPERATIONS.md).

Next: [How to extend Neo](07-extending-neo.md).
