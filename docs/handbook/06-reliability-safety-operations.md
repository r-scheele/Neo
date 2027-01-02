# 6. Reliability, safety, and operations

Neo assumes that messages duplicate, networks time out, users return later, prices change, providers disagree, and workers restart. Reliability is part of the product contract.

## Durable inbox

Provider callbacks are verified and stored before asynchronous work begins.

The inbox records event type, provider identity, conversation or aggregate key, occurrence and receipt order, redacted payload, status, attempts, lease, and failure state.

One statement looks for an earlier copy, takes the next receipt number and stores the event together with its STOP and reply-window facts, so either all of it is stored or nothing is. The number comes from one shared row that stays locked until the commit. Keep other work out of that statement, because every incoming webhook waits for it.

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

### Time limits on model and WhatsApp calls

`src/shared/whatsapp-provider.ts` gives each request 10 seconds unless its caller sets another limit. The limit covers the whole answer, not only its headers, because a provider that stalls half-way would otherwise hold a worker for five minutes.

- **Plan request:** a silent or stalled answer is not retried; the person gets the "please send your request again" reply. After a 408, 409, 429 or 5xx answer Neo tries up to three times. It waits as long as `retry-after` asks, at most 10 seconds, or else 0.5 and then 1 second. All tries and waits together get 25 seconds, because the other conversations wait meanwhile and a worker may hold a message for 30 seconds: a later try gets only the time that is left.
- **Media download:** the limit applies to each silence, not to the whole file. A large video on a slow connection may take longer than 10 seconds while data keeps arriving, up to 2 minutes in total. Size limits still apply.
- **Creating an application:** the model may write up to 6,000 tokens, so this request has 60 seconds.
- **WhatsApp send:** when WhatsApp answers but does not finish its answer, it may already have the message. Neo never sends it again by itself: an ordinary reply or a Homes notice becomes a dead letter, and later replies to that person continue. Sign-in codes, registrations, programme messages and proactive notifications go to reconciliation.

A Homes match alert stores in its queue entry that it is about to be sent. After that, only a refusal of the request itself (HTTP 4xx, except 408) says that the alert was not sent, and the usual retry and dead-letter rules apply. After a time-out, any server error, or a lost worker or database, the alert is `reconciling` and Neo does not send it again by itself. Meta's error code in a server error does not prove that the message was not taken. After HTTP 429 (WhatsApp's rate limit) a match alert waits 60 seconds longer than the usual retry time, before each new try. No other command or error waits longer. WhatsApp's signed receipt names the attempt, also when it arrives before the answer or after a retry was planned. "delivered" or "read" settles the alert as delivered, and "failed" of the latest attempt settles it as failed. "sent" only says that WhatsApp has the message: the alert is not settled and stays `reconciling`, and neither Neo, staff nor another search sends it again. Each attempt keeps its own last receipt. An attempt that was first "sent" and then "failed" did not arrive, so a planned retry still goes out. If the latest attempt failed and an earlier one is "sent", the alert stays failed, but it cannot be sent again until that earlier attempt fails too. If WhatsApp took an alert, answered 429 and its receipt does not arrive before the next try, the person can get that alert twice. An unknown send waits for verified evidence. Later alerts of the same search about other homes still go out; an alert about the same home waits, and so does every alert behind an ordinary dead letter. If WhatsApp refused an alert and its receipt says that the latest attempt failed, alerts about other homes go out too. An alert about the same home, also in a new version, still waits for staff, and so do the alerts queued after that one. A staff note cannot mark an unknown send as failed. Staff can use `replay-outbox` after a clear refusal or a verified failure if no attempt may still arrive. While an alert may have arrived, no other search of the same person sends one for the same home, also when staff send a failed alert again or the search was switched off after the send. If the other alert is only just being sent, or waits after a rate limit, this one tries again later.

## Ordering and concurrency

PostgreSQL provides:

- `FOR UPDATE SKIP LOCKED` worker claims;
- leases for crash recovery;
- per-conversation advisory locks;
- optimistic state versions;
- business-subject locks for inventory, privacy, payout, and other sensitive transitions;
- unique constraints for one-time identities and active records.

Late conversation events are preserved but write-ineligible. A fresh confirmation is required when old context may no longer be valid.

## Owner page request limits

The owner pages at `/sell` exist only in the local and test composition. A photo is read only after the owner's session and the form proof are checked, so a refused upload is never held in memory. An accepted read is bounded to 6,000,000 bytes and 120 seconds. Each owner has at most two photo reads in hand and 45 a minute, and the server at most eight; beyond that the answer is HTTP 429 with `Retry-After`. These limits are keyed by the signed-in owner, never by a shared address. Owner forms are bounded to 64 KiB and 10 seconds. A read that times out is answered with HTTP 408 and can be sent again with the same proof.

Sign-in posts have no per-address limit, because without a verified proxy setting every customer behind the proxy would share it. A code request is still limited per phone number.

`test/owner-upload-bounds.test.ts` checks these against a local server.

## Requests that are sent once

Node's `fetch` sends a request a second time by itself when a server answers HTTP 421, unless the body can be read only once. `shared/send-once.ts` sends the body that way and reports a 421 as an unknown outcome, so it is reconciled and never read as a refusal. Use it for any new provider request that sends, charges, refunds, books or pays.

| Outbound request | Sent by | What stops a second business action |
| --- | --- | --- |
| Paystack and Flutterwave checkout | `sendOnce` | One send per attempt, and a stable payment reference |
| Paystack and Flutterwave refund | `sendOnce` | One send. No provider idempotency guarantee is verified for either endpoint |
| Paystack transfer | `sendOnce` | One send, a stable transfer reference and reconciliation |
| Kwik and Sendbox booking | `sendOnce` | One send per attempt. Whether either courier refuses a repeated booking is unverified |
| WhatsApp message | `sendOnce` | One send; a queued send with an unknown outcome is reconciled. A direct send only reports the error |
| Homes notice on WhatsApp: match alert, consent request, introduction, match photo, rental cost | `sendOnce` | A mark saved before the send. See [Homes notices are sent at most once](../RUNBOOK.md#homes-notices-are-sent-at-most-once) |
| Application form submission | Browser runtime, same one-shot body | Attempt reservation in `neo_application_attempts` |
| Paystack transfer recipient, courier sign-in and quotes, WhatsApp media upload | `fetch` | Nothing is charged, booked or delivered by these |
| Meta catalogue batch and permission removal | `fetch` | Repeating it gives the same result (upsert by retailer ID, removal) |
| Model, web search, map and canary requests | `fetch` | No business action in normal operation; a repeat costs provider usage |
| Public reads and Firecrawl | `shared/guarded-https.ts` (Node `https`) | `https` does not resend |

`test/send-once.test.ts` checks that the adapters send once. `test/send-once-state.test.ts` follows a 421 through the queue for a checkout, a refund and a WhatsApp message: the command ends `reconciling`, the records stay unsettled, and nothing is sent again. Both use a local server only.

`sendOnce` cannot follow a 307, 308, 301 or 302 redirect, because the body cannot be read again. The request fails and is treated like a dropped connection.

This stops the resend inside one attempt only. Before, a 421 was resent automatically; now it needs the handling for an unknown outcome, which has known gaps:

- A refund whose outcome is unknown stays `reconciling` with no provider reference, so it cannot be polled or asked for again. Only a signed refund webhook moves it. Check the provider dashboard.
- A queued checkout whose outcome is unknown leaves the order `payment_pending` with no payment link and no message to the buyer. Staff must establish the outcome with the provider, mark the payment failed, and run `npm run queue:ops -- reconcile-failed <commandId> --note=<reason>` before a new checkout is sent.
- A queued WhatsApp message with an unknown outcome holds back later queued messages in that conversation until it is reconciled.
- A direct courier booking can be confirmed again, and recovering an unknown checkout or booking needs a stored provider response.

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
message, and a late completion or failure of an erased inbox row records nothing. A turn already
running when erasure starts re-reads its inbox row under the canonical participant lock that erasure
holds, when it resolves or enrols its participant and when it sends or queues its reply, so a
message erased mid-turn creates no participant and is never answered. A failed worker pass is logged by error name
and a stable code (never the message) and retried on the next tick. Reviewed WhatsApp, app and staff
confirmations that name the participant or one of its subjects keep their outcome but lose the actor,
session, payload and summary. Bank destinations are cleared and inspection applications and offer
text are replaced. An inspection action whose actor was resolved before erasure re-checks the
participant under a share lock inside its own transaction, so it waits for an erasure in flight and
then writes nothing. A listing's itemised cost breakdown (`rental_costs_json`), which carries the
lister's charge names, explanations and description, is cleared to NULL rather than parsed or
stubbed; counterparties then see the rent and the fee rows without the itemised breakdown.

Every 30 seconds each server running a worker can start a Homes media cleanup batch if its previous
batch has finished. The batch runs beside the worker lanes, not inside one, so replies keep moving
while storage is busy, including with the default single lane. It can use one database connection in
addition to the lanes'. Database locks keep workers from claiming the same keys. Each batch checks up
to three keys queued for at least a minute. A failed deletion or a three-second timeout leaves the key
queued for retry. The worker reports idle and finishes shutdown only after both every lane and the
cleanup batch finish. The other periodic sweeps still run inside one lane. Check it with
`test/homes-media-cleanup-worker.test.ts`.

Free text and JSON are covered by one registry, `HOMES_PARTICIPANT_ERASURE_CLASSIFICATION` in
`src/neo-core/data-classification.ts`. Every text and JSON column of every `homes_*` table and of the
shared queue, confirmation and audit tables, and every other column that can hold text (anything but
numbers, booleans and times), is listed exactly once: redacted on erasure, erased by a dedicated
step, structured, never personal, or deferred. A test fails when a new column, or a new Homes table,
is not classified, and another pins the reviewed non-redaction labels.

Erasure never edits stored text. A redacted value is replaced whole: text by `[erased]`, JSON by
`{"privacyErased":true}`, and a value under a UNIQUE constraint by `[erased] #<row id>`. Each
registry entry names owner conditions (rows the participant wrote or owns: every value it wrote is
replaced) and party conditions (rows someone else wrote about something the participant is party
to, such as a booking with its agent profile, a report on its listing, or a dispute a renter filed
about an inspection the participant did as agent). In party rows only a value that itself names the
number is replaced; the row's other values stay. Columns that only someone else writes, even inside
the participant's own rows, are listed as `writtenByOthers` and treated the same way: an agent's
quote on the participant's request, staff outcome and escalation reasons on its report, and staff
and system risk-signal summaries and verification notes on its listing. Other agents' offers on its
requests are handled the same way by the history routine. So a reported participant who erases does
not wipe the reporter's narrative or a staff safety note, unless that value names the number. Text
the participant wrote itself is never `writtenByOthers`: the inspection report and evidence it wrote
as agent are replaced whole when it erases (the renter keeps the booking, its status and times), and
risk evidence, which copies its listing's area label, becomes the stub. One copy of its own words
stays in someone else's record: the quote it gave as agent, which the renter's request and booking
keep as the terms they agreed, unless it names the number. Each condition is one indexed lookup
(migration 173 adds the missing indexes), so the number pattern only runs over rows already found
that way: at 100,000 unrelated rows per table the registry step takes about 0.1 s. Because nothing
is parsed or cast, no stored value, however deep, large, escaped, invalid or holding a NUL escape,
can make erasure fail; notification payloads are matched as text too.

The same applies to copies other people's records hold. The inspection idempotency cache keeps every
replay key and payload digest; the participant's own results, and any staff or counterparty result
that names its number or one of its subject IDs (the participant, its agent profiles, listings,
inspection requests it made or was offered, and closed-beta tester entries), become the stub. Staff
action metadata on those subjects or naming them becomes the stub. Audit snapshots of those
subjects, of reports by, on or about the participant, and of its access grants become the stub;
actor, action, subject, reason, outcome, time and IP stay (Homes never records a participant's IP,
so an IP on these rows is the staff member's). The tenant-wide cache and staff scans read the first
28 characters of every UUID-shaped token, in either case, in one pass per row, and search the text
for a subject ID only when its first 28 characters appear. Their cost does not grow with the number
of subjects (about 1 to 2 s at 100,000 rows, with or without 2,001 subjects), and a subject ID glued
to other hex text or written in capitals is still found. Text crafted to hold the first 28
characters of many subject IDs costs one search per such ID.
Both history tables admit only that exact change through the erasure allowance; ordinary updates and
deletes still fail. Staff writers now record only IDs, versions and status in metadata and audit
snapshots, never a phone number, profile, scope text or staff reason. Staff-written `reason` and
`outcome` free text on staff action events is the one declared gap.

The number pattern matches the national number with a `+234`, `234`, `00234`, `0` or `(0)` prefix or
none, with up to three separators between digits (spaces, tabs, line breaks, no-break, zero-width
spaces, non-joiner and joiner, word joiner, the direction marks LRM, RLM and ALM and the bidi
embedding, override and isolate controls, soft hyphen, dashes including en and em dashes, the minus
sign and fullwidth hyphen-minus, dots, commas, colons, semicolons, vertical bars, slashes,
underscores, parentheses, a URL-encoded space `%20`, and the JSON escapes `\n`, `\r`, `\t`, `\b`,
`\f`, `\/`), and in ASCII, fullwidth or Arabic-Indic digits. It leaves longer digit runs alone and
runs in linear time. Declared as not recognised: numbers written as words, four or more separators
in a row, Devanagari, Bengali, superscript, circled and other digit forms, letters standing for
digits, digits or separators written as JSON `\uXXXX` escapes or HTML entities, other separators
(middle dot, bullet, small hyphen-minus U+FE63, `+`, `~`, `#`, quotes and apostrophes, backslash,
brackets and braces, the ellipsis, fullwidth stops and parentheses, `%2D`, `&nbsp;`), and a `%20`
directly before the number. It selects a
separator-joined longer run, or a comma-grouped amount, that contains the same ten digits.

Open access-pass checkouts are closed (`privacy_erased`), and a paid checkout that never became a
pass moves to `refund_review` with an audit row. A signed payment that still arrives, including one
whose paid write races the erasure, is never a pass: the paid write is guarded on the owner not
being erased, and the checkout is recorded as `refund_review` for staff, with no refund sent. A
later failure callback never clears `refund_review`. Staff do not yet have a listing of refund
reviews; that is a follow-up. The participant keeps an opaque `deleted:participant:<id>` marker
with no user link, so the same number can enrol again as a new participant. Immutable Homes history
is changed only by `homes_privacy_redact_participant_history` inside the erasure transaction: the
event triggers admit a change only for an erased, unlinked participant that still holds the number
being redacted, with a deletion request of that participant or number. Ordinary UPDATE and DELETE
still fail, and once the marker replaces the number no scope can name it again. The application
owns the schema, so the routine's `REVOKE ... FROM PUBLIC` only keeps other roles out; the state
check is what makes a call outside erasure harmless. The routines and the history, inspection-offer,
inspection-event and staff-action trigger functions pin `search_path` to their schema with `pg_temp` last, so
neither a temporary table nor a function planted earlier on the session path can fake that state. Canonical account erasure erases the linked
Homes participant first. A home search started in the WhatsApp chat does not link its participant. Erasure
finds that one from the search's first event, which names the user who sent the message, and never from a
matching number alone. Erasure takes a whole participant, with everything recorded on it. So it leaves one on which another
account that is not erased also started a search, or that is linked to someone else, or that is not linked and no longer holds the
user's number. While it leaves the linked one, it also leaves the user's others, because erasure needs the one link a user can have.
The identity step then stops, also under a legal hold. The privacy request in the admin shows the reason `homes_participant_shared`.
The participant ids are only in the task's `evidence_json` in the database. The account is not anonymised, so it keeps its number,
unless an older deletion already replaced it. Until this is finished, a shared linked participant also keeps its app sessions and alerts.
To finish, staff move the search of the person who no longer holds the number to that person's own participant. When nobody else is on the
participant, they link it to the account (`user_id`). Then they run the request again. There is no screen for these steps. Linking is not
enough when the history of the participant names a number other than the request's: the run then fails with `Homes search events are immutable.`
and changes nothing, and it needs an engineer. Records written under a
phone number without an account cannot be told apart, so they go with the participant. All Homes erasure comes before any fulfilment category and while queue keys still hold the number
(keys are read from `conversation_key` and `aggregate_id`, never from payloads), then deletes
checkout identity proofs and sets `identity_state = 'erased'`. Expired
proofs are purged hourly. The same identity step deletes the account's scoped web handoff records
(`platform_pending_confirmations`, domain `web-handoff`) and what Neo asked about their home search on WhatsApp, such as “Confirm change”
(the same table, `HOMES_CHAT_QUESTIONS`). Its proof fails while one of these, or an unerased participant from their chat, remains.

A deletion can be blocked while it waits for something, usually the provider evidence for WhatsApp messages. The account can still be used
until the identity step finishes. So each run checks the steps that already completed again (`leftSinceCompleted`), and repeats one when
chat, shopping records, preferences or a provider connection came back in the meantime. Files added later get their own step. A repeated
step leaves a message in someone else's conversation alone, also when it mentions the number. Only the run that first erases the chat
clears such mentions, also when a legal hold delayed it and the request was still open. If another request already erased the account, the number may belong to someone
else by now, so the run does not use it. A message that arrives while the last run is working can still be kept; the run does not see it.

A legal hold belongs to one request and one scope. A hold on the chat (`user:<id>`), the shopping records or the identity also covers what is
added later. A hold on a file covers that file only, so a file added later needs its own hold. When a hold expires while the request is
still open, the next run deletes what it kept. When the request is already completed, nothing happens until staff release the hold and run
the request again.

A chat can stay under its hold after the account was erased. The identity step then does two things. It keeps the number and the time of
the erasure on the waiting chat step (`erasedNumber` and `erasedAt` in `evidence_json`), until that step has erased the chat. The time is
taken when the account loses its number, not when the run began, because a message can come while the run waits for the person's lock. A
request whose chat was erased keeps no number, and neither does a rejected request. And it
takes the number off the kept chat, so the number's next owner starts a new chat instead of continuing in it. When the hold is released,
the run deletes what is stored by number up to that time: incoming messages, queued replies and mentions. What came later belongs to the
next owner and stays. An account that was erased under a chat hold by an older release has no such note: its run can say completed while
messages stored by number remain, so an engineer checks that chat.

When the account loses its number, every WhatsApp message to the person that is not settled is closed: one that waits, failed, is being sent,
or has an unknown outcome. This includes replies about a registration. The messages stay in the kept chat, but nobody can send them again, no
text copy takes their place, and they no longer hold back messages to the number's next owner. A message that a worker already has can still
be sent and arrive. For an ordinary chat reply, its queue row then records that it was sent, without the WhatsApp reference; a kept chat does
store that reference. For a registration reply, a saved search alert or a payment link, the row may only show that it was closed while it was
being sent.
Messages to other people are still sent. A payment request that staff run again after the deletion can still write to the number (#1140).

A deletion that erases the chat closes these messages in the same way, before it empties them. It also takes the number out of the
conversation key of every message filed under that chat. A message to someone else in that chat, such as an order update to a buyer, keeps its
text and is still sent, unless its text names the deleted person. The conversation's counter still holds the number (#1143). A message to
another spelling of the number is closed but keeps its text.

Two limits while such a chat is kept. If the number's next owner also asks for deletion, their run deletes the held messages that are stored
by number, because a hold counts only for its own request (#1124). And a message from that chat to someone else, such as an order update to a
buyer, stays filed under the number: if WhatsApp never answers about it, replies to the number's next owner wait behind it (#1144).

Releasing a hold waits for a run of the same request that is still working, and then opens the request again. So what that run kept is deleted
by the next run. A person can have one open request at a time. If another one is open, staff finish that one before they release the hold.

Provider evidence is not asked for again: it covers what the provider held when staff reviewed it, so staff check the
provider shortly before the run that finishes the request.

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
- The secret-redaction integration test scans model requests and stored rows for synthetic secrets. Its mock delivery IDs are deterministic so a random ID cannot match a short fixture PIN.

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

Neo records one opaque execution trace through durable queue receipt, child commands, retries, and settlement. An operations admin can open `/admin/operations/queues?traceId=<trace-id>` for a platform trace. Use the registered tenant ID in the optional `tenantId` parameter for a routed trace. Workspace operators with workspace-wide audit permission can open `/workspace/operations/trace?workspaceId=<workspace-id>&traceId=<trace-id>`. Verified programme messaging receipts appear under the matching command's trace. Existing legacy lifecycle evidence and the remaining callback integrations retain their owning workflows.

The remaining operational gaps are reviewed production baselines, an external alert-delivery service, and current exact-target evidence for every enabled provider capability.

Do not interpret a green test suite as proof of production completion, abandonment, or recovery rates.

## Health surfaces

- `/health`: process liveness and conservative capability truth. Each capability reports separately whether its flags are `configured`, the implementation is `enabled`, release-bound scenarios are `tested`, deployment observation is `deployed`, and exact-target provider evidence is `certified`; `status` remains the conservative combined decision;
- `/ready`: database-backed readiness;
- `/health/queues`: public database probe;
- `/admin/operations/queues`: durable counts by queue state, oldest age, expired leases and reconciliation age. A worker is stale after 30 seconds without a successful checkpoint. Provider counts and mean call duration cover the latest 60 minute buckets. Skipped work does not count as a call. Missing observations indicate unknown availability;
- `/health/providers`: safe provider/certification and strict operational-closure view.

Each `/health` request reads all certification runs and revocations for its environment in one query and their checks in a second query when runs exist.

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
