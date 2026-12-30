# DESIGN-SPEC-0960: Ask about a personal item

**Tracking issue** [#960](https://github.com/r-scheele/Neo/issues/960), part of #953
**Workflow path** design-eng-implement
**Surfaces** platform/neo-api, authenticated Commerce web and private notifications
**Public claims** None

## 1. Customer outcome

A buyer viewing a current item can ask the owner to connect, or propose a price when the owner accepts
offers. Both people retain control of what they share. Neither a response nor a proposed price creates
an order, payment, hold, delivery booking or reservation. A listing can still sell to someone else.

## 2. Boundaries

Use the current approved [personal listing](ENG-PLAN-0956-personal-items.md), the
[Commerce session](ENG-PLAN-0975-owner-publication.md) and #968. A shared link identifies a listing,
never a buyer or an authorised decision. A buyer does not need a saved request. A seller does not need a shop.
Check the authenticated actor, tenant, current item version, owner, identity state, deletion, expiry,
moderation and blocks before displaying a private action and again when committing it.

The #975 cookie is limited to the owner path. Before adding buyer pages, review a separate Commerce
interest purpose and a cookie restricted to /interest. Require both parties to verify independently for
that purpose. Reuse the bounded challenge machinery and canonical identity checks. Never broaden /sell,
accept its cookie as an interest session or let a shared URL carry authority. Recheck the live binding,
tenant, user and relationship on every private read and write. Return no private data without that adapter.

Use the two-party decision pattern from [Homes](../../platform/neo-api/src/homes/homes-matching.ts).
Never use Homes enrolment, contacts, records or permission as Commerce consent. #262 business participation
confers no rights here. Never copy text, numbers, media or identity details from one WhatsApp chat to another.
Keep the actual exchange on independently authenticated web pages. WhatsApp can point to Neo without carrying
a private decision, offer, budget, contact detail or access token.

## 3. Interest and response

1. On a live listing, show the price, condition, known faults, approximate area and fulfilment. The owner
   sees management actions instead of buyer controls. Show **Ask to connect** and, only if allowed,
   **Make an offer**. Show what the owner will receive. Require explicit confirmation. No free text.
2. Record one open conversation per buyer and listing. A duplicate opens its current state. Store the
   exact reviewed version and proposed NGN amount in kobo, separate from any saved budget. Never suggest
   a buyer's maximum to the owner. The owner sees only the reviewed proposal and a private reference.
3. The owner can decline, agree to discuss or counter. Only the recipient of the current proposal can
   accept its terms or counter it. Each new proposal supersedes the previous one and requires fresh review.
   A price agreement means willingness to discuss, not a sale. Either party may end the exchange.
4. Show **Share contact details** separately. Present the intended counterparty by conversation reference,
   the item, the exact contact the viewer will share and the consequence. Require each party to supply and
   verify their own web contact independently. Never use the account number as a default. If a permitted
   verification method is unavailable, keep contact sharing disabled. Mock verification only here.
5. Until both decisions match the same item and proposal revision, show only a waiting state. After both
   agree, allow only those two participants to view the approved contacts in a private, uncached page.
   No exact address, map pin, identity document, saved request or other conversation is included.
   Revocation removes future access immediately. Explain before sharing that someone may retain a detail
   already seen. Changing a contact invalidates both permissions.
6. Either participant can block or report without the other's consent. Blocking ends pending exchanges in
   both directions and suppresses future approaches, recommendations between the pair and queued alerts.
   Do not disclose who blocked whom. Reporting records a private reason and evidence reference for scoped
   staff review. Give the reporter a separate option to block. Never forward a report to the other person.
7. Capture buyer and owner outcomes independently. Only the owner can mark the item sold through #956.
   A buyer marking an item bought does not change stock or fulfil a request automatically. Ask which request
   to mark found. On stale, sold, withdrawn or expired items suppress new approaches and offer
   [Find another](DESIGN-SPEC-0976-saved-requests.md) privately to the buyer.

## 4. State and competing decisions

Persist scoped conversation, proposal history, participant decisions, contact proofs, block relationships,
reports and outcomes in classified Commerce records. Store no contact in an audit event, URL or notification.
Keep the current proposal version separate from the listing version. Use the existing confirmation and
receipt mechanism with a server-generated action ID, actor, tenant, expiry and expected versions.
A repeated action returns its recorded outcome and never grants fresh access.

Resolve the actor server-side. Lock the verified participants in a consistent order, then the listing,
approval and conversation before writing. Use nonblocking acquisition for a second participant and retry
the entire transaction on contention. Keep #959's buyer-first order for matching. Recheck blocks, both
permissions and current eligibility under the same locks. Serialize sale, withdrawal, repricing, decline,
report restrictions and revocation against disclosure. No provider call while locks are held.

For every reveal by either party, including an already mutual exchange, lock the buyer first and use
#956 lockCurrentPersonalItem with the buyer ID and expected version, then #975
isApprovedPublication(tx, reference, version). Deny on missing adapters or missing approval. Never wait
for a second participant lock. Retry the whole transaction on contention. Block, sale, withdrawal, expiry,
moderation revocation or loss of exact approval immediately deny all future reveals to both parties,
including via a repeated confirmation or old receipt. Store no contacts in the receipt. Recheck on every
page load with no-store responses. A block between two people leaves other buyers unaffected.

A new public revision closes prior actions and contact access. Pausing hides the exchange immediately.
Resuming requires fresh interest and decisions. An old link can show current availability without exposing
the previous exchange. Keep reports and owner controls accessible under their own permissions.
A pending deletion blocks reads and writes. Erasure removes private contacts and cancels pending controls,
with separately governed evidence retained only under an applicable hold.

## 5. Delivery and verification

Use an authenticated inbox first. Keep notification delivery off until #515 has a reviewed purpose,
opt-in, approved content, STOP support and a final eligibility check. Never infer permission to notify
from interest. A pending or unknown send must reconcile before another attempt. No real outreach.

A separate engineering plan must specify expiry and retention, block scope, staff review grants, transaction
order, migration ownership, action limits, verification adapter and classified cleanup. Use local PostgreSQL,
mock providers, two buyers and one owner. Verify in the browser with screenshots and after restart.

- Forward a public link, attempt self-interest and swap participants. Check that no private details appear.
- Confirm twice, counter concurrently, decline an obsolete proposal and retry after restart. Verify one current
  proposal, one receipt per decision and no order, charge, hold or dispatch.
- Check one-sided, mutual, changed and revoked consent. Race final agreement against a sale or block.
  After a successful mutual reveal, repeat each terminal
  event in isolation and check both users' old URLs and repeated confirmations. Verify another buyer still
  has access after a pair-specific block. Reject owner cookies at buyer endpoints. Check public responses, browser history, private caches, logs and notifications for contact leakage.
- Report and block independently. Check the other buyer remains unaffected. Exercise erasure during a
  pending exchange, moderation withdrawal, repricing, pause and sold alternatives.
- Verify that disabling new interest preserves revocation, blocking, reporting, erasure and reconciliation.
  Roll back by closing entry, disclosure and outbound scheduling first. Preserve existing records.
