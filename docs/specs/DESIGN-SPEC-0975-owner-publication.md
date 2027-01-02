# DESIGN-SPEC-0975: Publish a personal item on the web

**Tracking issue** [#975](https://github.com/r-scheele/Neo/issues/975), part of #953
**Workflow path** design-eng-implement
**Surfaces** Platform web pages, session and listing service
**Public claims** None. This is a proposal.

## Customer outcome

Someone who starts a sale in WhatsApp can visit Neo, sign in without opening a shop, and choose what to publish. Before confirmation only the owner can see the draft. After confirmation the owner gets a stable public link and can change the price, pause, withdraw or mark the item sold.

## Why a separate page

The [WhatsApp Business Messaging Policy](https://business.whatsapp.com/policy) prohibits sharing information from one customer's chat with another. Keep [private intake](DESIGN-SPEC-0958-personal-intake.md) separate from the public record. This narrows the earlier chat publication proposal. A confirmation button alone cannot establish that public content came from an independent source.

Use an ordinary entry address without a draft ID or credentials. Forwarding the address grants no access. Do not import chat text, photos, transcripts, inferred facts, contact information, profile fields or attachment IDs. A blank web form costs an extra step but lets the owner supply a separate public record. Only previously saved, owner-authenticated web drafts may be resumed.

## Owner and session

At revision b526b746, [resolveNeoProgrammeSession](../../platform/neo-api/src/entry/neo-programme-session.ts) returns a user and session ID. That alone cannot authorise #956. The only stored-owner binding in [canonical identity](../../platform/neo-api/src/shared/identity.ts) is a Homes mobile session. Requiring it would exclude Commerce-only customers.

### Phase A. Verify a Commerce owner independently

Extend canonical identity with a purpose-limited Commerce web session binding before building publication. Reuse the bounded challenge and session lifecycle in [mobile auth](../../platform/neo-api/src/homes/homes-mobile-auth.ts) where independent of Homes. Keep one existing user. Do not create a Homes participant or seller. Resolve the verified Commerce route and tenant on the server, confirm control of the registered number with an expiring single-use challenge and bind the session to the resulting canonical user, tenant and route. Reject ambiguous, unverified, inactive or erasing accounts. An arbitrary HTTP request cannot be a verified messaging entry.

Add only the missing session and challenge persistence via a reviewed additive migration. Store proofs rather than raw codes or bearer credentials. Enforce bounded attempts and sends, expiry, replay protection, rotation on verification, revocation, erasure and secure HTTP-only cookies. The stored-owner resolver must check the live session, user, tenant, route and current number on every access, then issue the trusted Commerce context required by #956. No identity fallback. Test both a Commerce-only owner and an existing linked user. Mock delivery only until the approved verification route is available.

### Phase B. Submit and moderate a web revision

Resolve the active participant again on reads and writes. Bind each form proof to the session, operation, reference and revision with the existing web form protections. Reject missing, duplicated or unexpected fields. Keep private responses out of caches. GET requests never publish. Expired sessions require verification and a fresh review. A foreign reference gives the same response as an unknown one.

## One listing and one review

1. Use the [personal item service](ENG-PLAN-0956-personal-items.md) for storage, validation, versioning and audit. Introduce no second item table. The trusted web handler supplies independently entered facts. Never accept a browser assertion of provenance. Preserve partial web drafts on validation errors and ask only for missing facts. Keep web draft references in an owner-scoped server record created by this route. Never resume a chat draft by accepting a reference from the browser. Save text only in #956 draft history. Its current service rejects any image previously attached to a private draft.
2. Accept fresh uploads through [private upload storage](../../platform/neo-api/src/shared/uploads.ts). Verify ownership, source, purpose, type and bounds server-side. Use #332 and #459 for redaction and moderation. Only approved derivatives without location metadata or private content may be shown. A seller image purpose alone cannot prove web origin. If provenance or moderation cannot be established, keep images private and allow the owner to explicitly review a text-only listing. Never silently drop an upload or publish an original.
3. Keep new images in private web staging linked to the owner and web revision, outside draft image IDs. Track source, approved derivative, content review, expiry and erasure in a classified record. Do not treat #332 or #459 as shipped moderation. Until a trusted review decision is available, refuse image publication. Reject stale or revoked approval. Never substitute a client-provided storage ID. Retain privately staged files under the approved retention and erasure policy.
4. Before issuing a receipt, require server-side category eligibility, content approval for all public fields and images, and an active publication policy. Unknown, prohibited, suspended or unreviewed items stay private. Recheck at confirmation, public read and matching. An approval revoked after publication must invalidate the item version and queued alerts. Extend #956 with this eligibility check before connecting #959. A missing gate must fail closed even with a valid receipt.
5. Use [issueScopedWebHandoff](../../platform/neo-api/src/shared/presentation/web-handoff.ts) and the tenant confirmation store for a short-lived single-use receipt. Bind the actor, item reference and version, route `web.personal_item`, purpose `commerce.personal_item.publish` or `commerce.personal_item.price`, and goal ID from `personalItemSubmissionDigest` over the exact validated web facts. Submit it server-side to #956 `reviewPersonalItem` together with those facts. Repricing may change only the price. Discard stale, mismatched or replayed receipts. This receipt establishes origin, not publication consent.
6. Render the exact proposed public projection including condition, faults, variant, quantity, price, approximate area, fulfilment, expiry and approved images. Keep private notes and exact addresses out. Show who can view it. Offer Edit, Cancel and Publish. Every change invalidates the review. Cancelling preserves the private draft and invalidates the pending decision.
7. On Publish, verify the same owner, session, action, revision, terms, media approvals and unexpired single-use decision in #956. Return the committed result on a retry. If the outcome is unknown, reload the owner record before offering another action. Never publish a second item or send a second alert for a retry.
8. Use the stable reference and current version for #968 and #959. Public access requires a live web publication. Recheck state, owner eligibility, moderation and expiry on every read, including image requests. Never return a private storage URL. Withhold links until their destination works. Once sold or withdrawn, stop recommendations and serve only the appropriate unavailable state. No contact release, checkout, delivery booking or direct marketing from this page.

### Review responsibility and service changes

For the initial pilot an active, independent super administrator reviews the proposed public text, category and each processed photo in a private staff queue. Use [lockSuperAdminActor](../../platform/neo-api/src/commerce/admin-auth.ts) inside the decision transaction, check active status, deny self-review and require the correct tenant. Never show the private chat or owner notes to the reviewer. Record approve, reject or revoke against the exact owner, reference, revision, public facts digest, derivative IDs and policy version. Audit the actor, time and reason. A changed submission needs fresh approval. Without a qualified reviewer the owner sees Pending review and can edit or withdraw.

The #975 implementation extends #956 before a route can publish. These are service checks, including for callers that skip the web page.

- Verify the approval record and the web staging record for every derivative at review and confirmation. Require the exact owner, item and reviewed content. A valid receipt or generic seller image purpose alone is insufficient. Bind approval to the resulting public revision in the same transaction. Public reads, media reads and matching must check that binding and current eligibility. Revoke access on a policy change or moderation withdrawal. A pause followed by resume must revalidate approval, never revive revoked content.
- Add an owner-only cancellation operation that invalidates the matching pending review atomically without removing the draft. Reject a stale cancellation targeting a later review. A concurrent Publish and Cancel have one winner.
- Store the successful decision identifier and resulting revision with the owner record, without retaining a raw token. An authenticated repeat of the identical decision returns the original acknowledgement, never another publication. A different or expired unconsumed decision fails. After a later withdrawal the acknowledgement cannot restore the public link. Include all review and staging records in classification and erasure.

## Verification and release

Use isolated PostgreSQL, two signed-in people, fake providers and local storage. Test self-review, revoked staff access, a direct service call with an unapproved photo, simultaneous cancellation and publication, a saved text draft followed by a fresh web photo, missing approval, revoked moderation, mismatched receipt, wrong tenant, a Commerce-only owner, forwarded link, wrong account, expired session, stale review, concurrent confirmation, cancellation, restart, price edit, suspension, pending deletion, erasure and sale. Seed distinct chat and web markers. Inspect the page, public response, image URLs and alert payload for leakage. Reject chat upload IDs, forged provenance and foreign images. Verify one publication and no role, shop, payment or message creation. Capture mobile and desktop screenshots of private review, confirmation and unavailable state.

Require a separate engineering plan, #956 integration, independent privacy review and passing programme checks. Keep public routes disabled pending content eligibility and privacy approval. A local simulation cannot establish live permission. Roll back by closing publication, public reads and alert eligibility, retaining authorised withdrawal, erasure, originals and audit history. Never restore chat publication.
