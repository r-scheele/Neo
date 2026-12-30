# ENG-PLAN-0968: Share a personal item

**Tracking issue** [#968](https://github.com/r-scheele/Neo/issues/968), part of #953
**Design** [DESIGN-SPEC-0968](DESIGN-SPEC-0968-public-item-card.md), merged in #988
**Surface** platform/neo-api
**Public claims** None

## 1. Scope and order

Start at programme 80326bc8. Keep public routes absent outside explicit local or test composition.
No provider calls, public deployment, real uploads or automatic posting. Each phase needs its own PR,
updated handbook and runbook, independent review, CI and a fresh check against programme.
Paths below start in platform/neo-api. Reserve 205 for A and 206 for C. Check every worktree and the
programme branch again before using either number. No new runtime dependency.

## 2. A. Approved page and link contract

Require [#956](ENG-PLAN-0956-personal-items.md) and [#975](ENG-PLAN-0975-owner-publication.md)
through owner confirmation. Add src/commerce/public-item.ts and src/entry/public-item.ts. Register
through src/entry/web.ts only with a configured local origin, tenant and working approval service.
Ignore the inbound Host when constructing links. Never accept a tenant from the query string.

- Migration 205 adds personal_item_links with a random 128-bit alias, tenant and item reference,
  first publication time, revocation time and a bounded status display permission. Unique alias and
  one current alias per tenant and item. Store no snapshot of item facts. Issue on confirmed publication
  in the same transaction. Reuse on resume and price change. Revoke on withdrawal, loss of permission,
  moderation removal or deletion. A paused item has no public response beyond generic unavailability.
  Never reassign an alias. No backfill from drafts or chat.
- Serve GET /i/{alias} and /i/{alias}/v/{version}. Accept canonical aliases and positive decimal versions
  only. Resolve the mapping without a lock, then use a #956 server-only read with owner and item locked
  in write order, current eligibility, expiry and approved media checks. Call #975 isApprovedPublication
  in the same transaction. Lock and reread the alias last, checking tenant, binding and revocation.
  Writers take the same order. Return a projected view, never a private object or raw media reference.
- Implement [#959](ENG-PLAN-0959-personal-matching.md) publicItemLink(tx, reference, version) for an
  already checked item under the caller's locks. Verify the current tenant mapping and version. Return
  only the versioned URL or no link. Propagate lock contention for whole-transaction retry. Never
  start another transaction or call a provider. If the page is disabled leave the resolver unset.
  A sale before the attempt marker suppresses the alert. A later sale leaves only the status page
  when the buyer follows the link. Do not block a sale while sending.
- A changed version of an otherwise eligible item gets a changed notice and a stable link only.
  For sold or expired items use a separate locked status read, restricted to a formerly public alias,
  current owner eligibility, tenant, moderation clearance and explicit status permission valid for at
  most seven days after closure. No old details. Purge closed mappings when permission expires.
  All other refusals share the same generic 404. Contention returns a generic 503. No stale fallback.
- Use escaped server HTML, a same-origin stylesheet and script, restrictive content policy, no-store,
  no-referrer, noindex and generic social metadata on all responses including errors. Exclude routes
  from shared caches and request path logging. Hide details on pagehide and revalidate on pageshow,
  visibility return and expiry. Clear on failure. No third-party scripts, fonts or image hosts.

## 3. B. Owner controls, card and private actions

Authenticate owner controls via #975. Require the current owner, tenant, revision, same-origin POST
and session-bound action proof before preparing a share or download. Recheck before each copy.
Render in the owner's browser using a fixed 1080 by 1350 canvas and local text styles. Load only the
approved, bounded, re-encoded #975 derivative through a same-origin route with the same eligibility
check. Never accept a source URL. Contain the entire image. Format kobo exactly, wrap measured text,
and refuse overflow or failed decoding. Include the coarse area, date, availability warning and legible
versioned URL. Export PNG without source metadata. Provide an equivalent accessible text summary.

After rendering, POST the alias and expected version back for a fresh locked approval check before
enabling the download. Discard stale blobs and revoke object URLs on change, navigation or failure.
Expire the prepared PNG at the earlier of approval and item expiry. Recheck on a delayed second
gesture and discard on refusal. If browser activation lapses, request a fresh gesture only while the
checked result remains current. Do not count a cancelled share. Explain that saved copies cannot be recalled.
Keep a copy-link fallback for approved text-only items. No image fallback to a private original.

Use [#960](ENG-PLAN-0960-item-interest.md) for a separately authenticated approach to the exact
version. For sold or expired items offer [#976](ENG-PLAN-0976-saved-requests.md) with fresh criteria
and explicit confirmation. Never transport session secrets, customer details or previous criteria in
the URL. Keep unavailable integrations hidden. Use #453's private report intake with the public alias,
verified reporter and validated reason. Verify tenant and subject server-side. Do not invent a #960
conversation to file a report. Show success only after a durable receipt. Keep wider publication
disabled until reporting, redaction and moderation gates are verified.

## 4. C. Optional attribution

Migration 206 adds personal_share_grants and personal_share_events. Add src/commerce/item-attribution.ts.
Default to no tracking. After explicit agreement on the visitor's device, issue a random single-use
continuation bound to the alias, tenant and browser session for 15 minutes. Store only its digest.
Bind to the verified visitor on redemption, then expire the attribution window after seven days.
Never infer agreement from copying, opening or following a link. Declining leaves the journey unchanged.

Use the first consented eligible referral per outcome. Record only confirmed new registration, a
confirmed new request or a committed eligible match for that request in its owning transaction.
Require the same tenant and visitor. Use unique keys on tenant, event kind and canonical outcome ID
to survive retries and competing grants. For matches use the distinct request and item pair across
revisions. No event for existing sign-in, previews, saves that roll back or a repeated match.
Keep the hook absent where no authoritative outcome exists. No referral payments or seller reports.
Restrict aggregate access to authorised staff and suppress groups below ten distinct visitors.
Delete linked events and grants on withdrawal, erasure or expiry. Redemption consumes only the browser continuation. The grant may count
a request and its later match once each. Withdrawal before the match prevents that later event. No phone numbers, budgets, referrer headers or device fingerprints.

## 5. Verification and rollback

In A and C update src/neo-core/data-classification.ts and src/shared/privacy-fulfilment.ts, including
postconditions. Revoke immediately on pending deletion. Erase dependent events and grants before links.
Use private PostgreSQL 17, Node 24, isolated ports and mock providers. Add test/public-item.test.ts,
test/item-attribution.test.ts and browser coverage for the B controls. Run focused tests, typecheck,
docs:check, docs:updated and the full PostgreSQL suite in the shared test slot.

1. Race sale, pause, expiry, deletion, price change and media revocation against viewing, rendering
   and dispatch. Test a contended owner, absent approval, a reused alias, foreign owner and tenant,
   stale browser history, unsafe images and an unavailable report service.
2. Capture desktop and mobile screenshots of the page, card, changed and unavailable views, private
   continuation and keyboard controls. Inspect PNG pixels and metadata, page source, headers and logs
   for raw IDs, private facts and old content. Verify copy fallback and cancellation without sending.
3. Test competing grants, expiry, withdrawal, duplicate callbacks, isolation, erasure, reporting limits
   and no automatic request or alert. Verify disabled routes and missing links suppress delivery.

Roll back by removing the resolver and disabling new shares, card generation and attribution. Preserve
generic unavailable responses for issued links, private reports, withdrawal, cleanup and erasure.
Keep additive migrations. Reconcile attempts already handed to a provider without replaying them.
