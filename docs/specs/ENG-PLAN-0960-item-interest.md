# ENG-PLAN-0960: Private item introductions

**Tracking issue** [#960](https://github.com/r-scheele/Neo/issues/960)
**Implements** [DESIGN-SPEC-0960](DESIGN-SPEC-0960-item-interest.md), merged in #983
**Surface** platform/neo-api
**Public claims** None

## 1. Summary and dependencies

Ship an authenticated inbox with structured proposals before enabling contact access. All wiring is
local or test only, with mock verification. No automatic message, booking, purchase or payment.
Do not enable an introduction unless [#956](ENG-PLAN-0956-personal-items.md) and
[#975](ENG-PLAN-0975-owner-publication.md) have merged their current eligibility and approval reads.
Check the actual merged contracts first. Public navigation depends on #968. A missing dependency
means an unavailable action, never a fallback to a chat number or a Homes record.

Paths below are relative to platform/neo-api. Base 0fc9448e. Reserve migrations 201 and 202 after
198 to 200. Recheck the shared programme and local worktrees before creating either.

## 2. Phase A. Private proposals, blocking and reports

### Sign-in and routing

Use a dedicated /interest branch in src/entry/web.ts and src/entry/item-interest.ts, explicitly
injected from src/entry/dev-server.ts only alongside mock verification in local or test. Reuse
#975's bounded challenge, delivery limits, stored-owner resolution and sign-out code with an explicit
server-selected purpose, never a browser-selected table or tenant. The proposed 198 tables restrict
purpose to personal_item_owner. Keep that restriction. Migration 201_item_interest.sql adds separate
interest challenge and session records with the same expiry, current-number, erasure and revocation
rules and a fixed item_interest purpose. They reference the same canonical user. No new account.
Add a distinct stored-owner binding and resolver in src/shared/identity.ts that reads the interest
session table. Do not call canonicalOwnerFromCommerceSession, which reads commerce_web_sessions.
Apply shared send limits across purposes. Reject /sell or Homes credentials at /interest and vice versa.

Use a distinct Secure, HttpOnly, SameSite cookie restricted to /interest, no-store responses and
session-bound, operation-specific form proofs. Reject repeated fields and unexpected content types.
GET never records a choice. Never embed a session or private proposal in a public link. A forwarded
reference must pass the same current membership check. Check tenant against the approved web submission,
including on private reads. Deny missing, wrong-role, expired and foreign actions with the same reply.

### Records and service

Add src/commerce/item-interest.ts. In migration 201 use opaque IDs, tenant keys, foreign keys and
database time for these records.

| Record | Constraint and lifetime |
| --- | --- |
| item_interests | Buyer, owner, item reference, listing version, conversation revision, state and expiry. One open conversation per tenant, buyer and reference. Close stale rows under lock before a new approach. |
| item_proposals | Immutable revision per conversation, sender, recipient, optional integer NGN kobo amount, decision and time. No messages, saved budget or address. |
| item_blocks | Unique directed tenant and user pair. Either direction denies all approaches and contact reads. Only the blocker may remove it. Removing a block never reopens a conversation. |
| item_reports | Reporter, subject, conversation reference, approved reason code, restricted evidence reference and status. Index open cases by tenant and time. |
| item_outcomes | One current self-reported result per party and conversation, with revision. Never settle an order or change another person's outcome. |

Keep a conversation open for at most seven days and never beyond listing expiry. A pending decision
lasts at most 15 minutes. These are local pilot limits. Limit a buyer to one approach per item version,
20 new conversations per day and five proposals per conversation. Reject self-interest, non-positive
or unsafe amounts, offers when disabled, replies by the previous sender and proposals after closure.
A counter supersedes all pending approvals. A decline closes only this conversation. A new listing
revision requires fresh interest. Check for an existing receipt before enforcing limits on a retry.

Use src/shared/platform/domain-confirmation.ts to register typed create, respond, counter, decline,
block, report and outcome actions. Bind actor, session, tenant, reference, revision, intended recipient,
action and deadline. Keep sensitive terms in the scoped proposal, bind its digest and show the actual
terms privately. The persisted summary and result contain no contact or price. Claim and complete in
the same transaction as the mutation and audit. A retry returns the recorded status, never private data.
Keep report access available after the item is gone. Resolve the counterparty from the historical
conversation. Reporting alone does not block. A staff case needs an active tenant-scoped report grant
separate from content approval. Grant no live access. A staff restriction closes affected exchanges.

### Concurrency and integration

Resolve the actor without holding an owner-first row lock. Determine the buyer from the stored conversation
or the authenticated new request. Take the buyer's canonical advisory lock, lock the active buyer row,
then call lockCurrentPersonalItem(tx, reference, version, buyerId) and isApprovedPublication(tx, reference,
version) under that transaction. For a first approach the public projection contains no recipient. In the same locked transaction use a
private #956 service query of neo_personal_items.participant_id by reference and exact version. Require
the same owner, reference and public version on the approved #975 tenant submission. Bind this derived
recipient to the proposal before creating a confirmation. Repeat the lookup at commit and on later reads.
Reject any supplied recipient, stale mapping or mismatch with the conversation. Never extend the public
projection or trust an owner ID from a shared link.
Acquire any second user and item locks with NOWAIT as in [#959](ENG-PLAN-0959-personal-matching.md).
Recheck the actor session under lock, then blocks, conversation, proposal and decision. Never take a
blocking second participant lock. Retry the entire transaction on contention up to three times, then
ask the customer to retry without claiming success. No provider calls under locks.

Block and revoke must work even if an item is unavailable. Use the same participant order, without
requiring active publication or an active counterparty. Serialize both directions using those user rows.
Write the block before closing all exchanges for that pair. Extend #959 evaluation and dispatch to
check both directions under the same locks. Recheck on every read even if cleanup has not run.
Do not disclose the block reason or affect unrelated buyers. Keep notifications disabled until #515
has an independently reviewed purpose, consent and final check. No new sender in these phases.

## 3. Phase B. Two separate permissions

Migration 202_item_contact_permissions.sql adds item_contact_proofs and item_contact_permissions.
Bind a proof to the actor, conversation, listing and proposal versions and exact independently entered
contact. A dedicated mock adapter verifies control before approval. Never copy a login or chat number.
Store the contact in restricted private storage and reference it by opaque ID. Keep no raw verification
code or contact in a receipt, URL, log, audit or notification. No adapter means no reveal.

Register share and revoke actions. Show each person the exact contact they are offering and the recipient
reference. Under the Phase A locks check two distinct, current, unrevoked approvals for the same terms and
both contact revisions. A changed contact invalidates both decisions. Store one decision per party and
revision. An approval returns status only. Render contacts on a fresh authenticated, uncached read with
the same locked eligibility checks. A replay of a receipt cannot render a contact.

Revoke, block, sale, pause, withdrawal, expiry, moderation withdrawal or identity loss denies both parties
further access immediately. Never restore an old grant on resume or unblock. Allow owners to use #956's
separate sold confirmation. Offer #976 Find another to the buyer without reopening a stopped request.

## 4. Privacy, operations and rollback

Classify each new table and column in src/neo-core/data-classification.ts, including challenge, grant
and proof records. Extend src/shared/privacy-fulfilment.ts and its postconditions for both participants.
Reject access from a pending deletion. Remove proofs on revocation or expiry, expire stale reviews and
purge closed exchanges and outcomes after 30 days in the local pilot. Preserve blocks until removed or
erased. Keep report evidence separately for 30 days after resolution unless an authorised hold applies.
Use a dedicated cleanup pass with retry and proof of removal. Do not cascade-delete unrelated reports.
Confirm retention rules before any live rollout. No new package, production flag or external API.

Roll back by disconnecting new approaches and disclosure first. Keep revoke, block, report, erasure,
cleanup and receipt reconciliation. Leave the additive tables and older clients intact. Update
docs/handbook/05-commerce-workflows.md and docs/RUNBOOK.md in each PR.

## 5. Verification

Use isolated PostgreSQL 17, two buyers, two tenants, one owner and mock providers. Require screenshots of
both sides, actual HTTP requests, an independent seven-lens review scoring at least 9/10 and green CI per PR.

- Phase A, test/item-interest.test.ts and test/item-interest-web.test.ts. Check separate sign-in purposes,
  unknown and forwarded links, forged recipient, changed owner, tenant swap, scoped inbox, duplicate create, two counters, stale confirmation, new price,
  sold before response, disabled offers, block in both directions, report after closure, outcome isolation,
  restart and no order, outbox send or charge. Test #959 suppression for the blocked pair alone.
- Phase B, test/item-contact-permissions.test.ts. Race approval with sale, block and revocation on separate
  connections. Verify one-sided refusal, mutual access, two old URLs after each terminal event, altered
  contact, expiry, unrelated buyer, no leakage in receipts or logs, missing adapter and cleanup retries.
  Exercise test/privacy-fulfilment.test.ts and #975 owner-session regressions in both phases.
- Run npm run env:check, npm run typecheck, focused tests, npm run docs:check, npm run docs:updated
  -- origin/programme/neo-core, npm run ai:benchmark:baseline and npm audit --omit=dev. Use the shared
  full-suite slot for npm run test:postgres:sharded with an isolated NEO_TEST_POSTGRES_URL.
