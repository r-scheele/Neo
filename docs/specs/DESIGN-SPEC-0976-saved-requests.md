# DESIGN-SPEC-0976: Save a private product request in WhatsApp

**Tracking issue** [#976](https://github.com/r-scheele/Neo/issues/976), part of #953
**Workflow path** design-eng-implement
**Surfaces** whatsapp/neo-commerce and platform/neo-api
**Public claims** None. Local mocks only.

## 1. Problem

A buyer can search before a suitable item exists. At b0625dc7 the savedIntentChoice branch of
[Commerce](../../whatsapp/neo-commerce/src/commerce-conversation.ts) saves an unavailable search and
grants saved_search_match together. That flat query cannot express a strict budget or a deadline.
The new journey separates searching, keeping a request and agreeing to marketing.

## 2. Customer journey

1. “Find me a used iPhone 13, 128GB, in Tanke below ₦370k.” Show suitable results if available.
   Offer **Save request** even with no results. An ordinary search creates no saved request or consent.
   An explicit “save this” must refer to one current search. Ask which search when unclear.
2. “Used iPhone 13, 128 GB. Tanke only. Under ₦370,000. Expires [local date and time]. No alerts.”
   Present the actual expiry in Lagos time. Offer **Confirm**, **Edit** and **Discard**. Ask only for
   missing requirements. If the buyer says “around Tanke”, clarify whether they accept Tanke only,
   a wider area or anywhere. Never silently relax a constraint.
3. On confirmation, acknowledge the private request even if there are no matches. **My requests** lists
   open requests first, including paused and incomplete ones. Offer a separate **Set up alerts** action
   only when the purpose, opt-in, matching and delivery gates exist. Until then say “Saved. Alerts are off.”
4. “Change my budget to ₦350k.” Resolve the relevant request or show a choice. Ask whether exactly
   ₦350,000 is allowed when unclear. Show the proposed change before saving. Cancelling an edit leaves
   the current request intact. Pause, resume, cancel request and mark found each name the specific request
   and require confirmation. An unconditional STOP needs no review and must win over pending controls.
5. A sold item offers **Find another**. Resolve the original private request for that buyer only, recheck
   availability and exclude sold or declined items. Do not reopen a completed request. When no current
   request exists, offer a new reviewed request. A public link alone never identifies a buyer or a budget.

## 3. Storage and responsibilities

Use [#955](ENG-PLAN-0955-private-demand-requests.md) for all request records. The channel resolves the
canonical participant from a verified first-party Commerce route. Never accept a buyer ID from text, a
button or an old session. A foreign, erased, unknown or invalid reference gives the same unavailable reply.
No new role, merchant, store, purchase, contact release or outbound marketing on save.

### Requirements

- Parse product, exact variant, storage, size, condition, area, flexibility, price boundary and expiry into
  #955 fields. “Below” excludes equality, “maximum” includes it. Convert ₦370k to 37,000,000 kobo.
  No budget means explicitly unlimited only when the buyer says so. A missing value stays missing.
  Use deterministic validated fields. Treat suggested model values as proposals requiring review.
- Extend #955's typed requirements and [#959](ENG-PLAN-0959-personal-matching.md) together before accepting
  additional constraints. Keep delivery mode, item-only versus delivered budget, deadline, category,
  minimum specifications and a bounded list of buyer-approved alternatives private. An alternative can
  relax only the named attribute. Never infer an alternative from a near miss. A delivery deadline differs
  from the time to stop looking. Confirm both separately when necessary.
- Until a requirement can be evaluated, preserve it privately in the unfinished request, explain what is
  missing and block activation. Never strip unsupported fields on edit. A delivered budget requires a
  current all-in quote from #967. Missing fees, unproved arrival time, unknown size or an unverifiable
  radius cannot pass. Apply identical checks to both candidate directions and again before dispatch.
  Alternative products need candidate lookup for each approved product key, with pair deduplication.
- A photo is an optional private reference. Reuse eligible owner-only storage with erasure and retention
  checks. Never expose it in matching, another chat, logs or a seller message. Ask the buyer to confirm
  visible details. If private storage is unavailable, decline the upload explicitly and allow typed input.
  Product matches use events. Monitoring cadence for external prices belongs to the separate monitoring
  work. No paid lookup is triggered here.

### Conversation and retries

Keep #958 personal selling and #535 switching independent. Preserve the current buyer list, checkout,
seller work and saved drafts on a role switch. Use the scoped action and confirmation mechanism for
unpredictable controls bound to user, tenant, route, operation, request, version and expiry. Reject
forwarded, stale and cross-account choices. A bare number does not grant permission. Do not place
request text or a budget in control IDs, diagnostics, notification payloads or public links.

Persist only a scoped reference in conversation state. Store pending edits in an expiring private review
record separate from active requirements. Include it and photo references in classification, erasure and
cleanup. An unchanged edit must not extend expiry. Use #955 source mapping for every create, including
duplicates. On a repeated want show the existing values and offer review of any difference. Never overwrite
a lower budget, alert choice or different location flexibility by deduplication.

Commit the reviewed transition, action receipt and reply enqueue atomically. A repeated inbound event
returns its prior outcome. A stale operation reloads current state and cannot undo a later decision.
Discard cancels only that draft. Cancel edit removes only the proposal. Stop, deletion, expiry and
withdrawn consent invalidate pending alert grants. Never resume alerts by merely resuming a request.

### Consent and legacy requests

Process [#515 stop controls](../../platform/neo-api/src/shared/notifications/preferences.ts) before
the planner, prompts or feature gates. Keep existing legacy controls effective. Saving never calls
setBuyerNotificationConsent. Retire the combined save-and-alert action for new searches once the new
handler is enabled. Old pending save prompts require fresh review. Keep existing saved searches visible
as legacy records with their existing controls. Do not migrate subscriptions silently.

When a legacy query overlaps a new request, default the new request to silent. Offer an explicit switch
that names the old alert and its replacement. Require an independent current marketing opt-in and a
per-request frequency choice. Only enable the replacement when the old route can be suppressed atomically,
including any waiting delivery. If overlap cannot be ruled out or a previous send is unresolved, keep the
new alert off. Do not revoke unrelated saved searches. STOP must suppress both applicable paths and
invalidate in-progress opt-ins. Recheck before sending. Never promise a message on an unavailable route.

## 4. Delivery sequence and evidence

Require a separate engineering plan. Start with the #955 and #958 integration, review and lifecycle with
alerts off. Add extended constraints and alternatives alongside the matching evaluator. Then connect
#959 decline, sold alternatives and gated opt-in. No live sending or provider configuration.

Run signed WhatsApp Lab and isolated PostgreSQL with two buyers, one existing owner and mock providers.
Capture the actual messages and database effects after restart.

- Tanke example, below versus maximum at the boundary, missing condition, strict variant, size, delivery,
  unknown fees, radius, deadline, unsupported constraint, private photo and explicit alternative.
- Search alone, decline, confirm, repeated create after cancellation, conflicting edits, expired controls,
  stale resume, role switch, retained checkout, foreign button, pending deletion and complete erasure.
- Old search plus new request, ambiguous overlap, STOP during review, STOP while queued, no marketing on
  save, decline across duplicate requests, sold before dispatch, alternative after sale and no suitable item.
- Verify no seller-visible budget or private media, no duplicate alert or new role and no paid operation.
  Record screenshots, focused and full test results, docs checks and independent review before integration.

Roll back new entry and new alert scheduling first. Keep access, cancellation, STOP, existing obligations,
privacy processing and committed records available. Never restore a previously suppressed alert.
