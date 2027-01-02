# DESIGN-SPEC-0968: Share a personal item

**Tracking issue** [#968](https://github.com/r-scheele/Neo/issues/968), part of #953
**Workflow path** design-eng-implement
**Surface** platform/neo-api
**Public claims** None. Local test pages only.

## 1. Outcome

After independent web publication, the owner can copy a link or download a picture with a price and
a link back to Neo. Anyone following the link can check current availability. The visitor can continue
privately through Neo without seeing the owner's number. Neo does not post, message a group, add a
subscriber or infer notification consent.

## 2. Authority for public content

Use the [#956 service](ENG-PLAN-0956-personal-items.md) and the
[#975 approval record](ENG-PLAN-0975-owner-publication.md). Never expose the private item object.
The current owner and matching reads need an additional server-only public read that requires no buyer
identity. Never pass a fabricated recipient to lockCurrentPersonalItem. In one short transaction lock
the active owner and item, then use #975's approval and derivative lock order. Validate the exact approved version, tenant,
state, expiry, suspension, deletion, review and current policy. Return only allowlisted public fields.
Use the same check for HTML, images, card downloads, share actions and the #959 link resolver. Reuse
existing locks when called by the matcher. Propagate lock contention to #959 for whole-transaction retry.
On public routes return a temporary refusal without old content. Recheck eligibility after rendering
and before serving a card. Discard the result if the version or approval changed.

#332, #459 and #453 are open work. Require trusted approval of independently submitted web material,
including the processed derivative, before rendering any image. Never pass a private upload ID, storage
URL, EXIF data, chat text, raw description or contact through to a page, renderer, preview or log.
An explicitly approved text-only item may have a page with no photo. Do not invent a picture. Keep
image-card downloads unavailable until a usable approved photo exists. An item that loses a required
approval becomes unavailable in full. Never silently switch to a previously approved revision.

## 3. Links and presentation

Use an opaque, random public alias unrelated to participant or storage IDs. It conveys no management
authority. The stable owner link resolves the current approved revision. A downloaded card and an alert
link also bind the advertised revision. A stale version says “This listing has changed” and offers a
fresh view. Never present a newer price as the one the visitor originally saw. Keep withdrawn, blocked
by moderation, unknown and erased references indistinguishable. For genuine sold or expired references,
show only the permitted status and **Find another**. Require a previously public alias and applicable
permission to show that status. Otherwise use the generic unavailable response. Do not resurrect old
photos or price details. Do not allow interest on a stale, unavailable or sold revision.

Show the approved name, exact NGN price, condition, known faults, relevant specifications, quantity,
coarse area, fulfilment and expiry. Delivery charges are separate unless an eligible buyer-specific quote
is available privately. Do not imply stock reservations, payment protection, verification or guaranteed
delivery. Provide accessible text and clear keyboard controls. Show **Report** on eligible pages, with
a private reason and reference sent only to authorised staff. Until the #453 path works, keep general
publication off. Do not claim that an unrecorded report was submitted.

Serve same-origin content with no-store, no third-party trackers, no referrer and generic preview metadata.
Do not embed private facts in structured data, page source, image filenames, analytics or errors. Disable
indexing and shared proxy caching. Revalidate on return from browser history, before copying or downloading,
and at the authenticated action. Avoid displaying an old page while rechecking. A downloaded image can
outlive the item. Show the advertised date and “Check availability on Neo” with the legible versioned
link on the card. Explain that Neo cannot recall copies already shared.

The owner sees **Copy link** and **Download card** only after signing in and passing the same current
eligibility checks. Render a single mobile-friendly portrait image using local assets, a contained photo,
legible price and approximate area. Never crop out a disclosed fault or silently truncate a price.
Use the device share sheet only after an explicit user action. Provide copy and download fallbacks.
Cancelling a share sheet is not a completed share. No automatic social posting.

## 4. Private continuation and attribution

**Ask to connect** goes to [#960](ENG-PLAN-0960-item-interest.md) with a public reference only.
**Find another** starts a [#976](ENG-PLAN-0976-saved-requests.md) review for the visitor. Authenticate
independently. A new visitor can enter Neo's approved onboarding when available. Never enrol a visitor
or create a request on page load. An unavailable page must ask for fresh criteria without exposing the
former buyer's preferences or seller's private facts. Hide actions with no working destination.

Default to an unattributed link. Offer an optional, clearly explained attribution choice before joining
a shared listing to a private outcome. Use an opaque listing-level share reference, never the sharer's
identity. GETs, previews, bots and downloads are not conversions. After agreement, carry a short-lived
server-side reference through the verified continuation. Count new participants only after actual new
registration, saved requests only on confirmation, and matches only on a distinct eligible pair. Sign-in
to an existing account is not registration. Do not invent a registration event if onboarding is absent.
Use a unique event key per outcome to deduplicate retries. Record no budget, phone, address, cross-site
identifier or fingerprint. Never send individual outcomes to the seller. Limit reporting to authorised
aggregate views and suppress small groups. Allow refusal without affecting access, honour withdrawal
and remove attributable links during erasure. No commissions or rewards.

## 5. Delivery and evidence

The separate plan must cover alias lifecycle and revocation, bounded rendering, report intake, attribution
expiry, event deduplication, erasure, rollback and #959's publicItemLink contract. Keep mock-only routing
until approval, report handling and access checks pass. No live pages or publication here.

Use isolated PostgreSQL, mock uploads and two owners plus a visitor. Capture mobile and desktop screenshots
of the approved item, card, changed price, unavailable state and private continuation. Inspect response
headers, downloaded pixels, metadata and HTML. Test foreign management, expiry, revoked media, pause,
sale during download, cached history, contact redaction, duplicate referral callbacks, blocked sharing,
report failure and an unrelated visitor. Confirm no provider sends, no new consent and no automatic save.
Rollback disables new links, rendering and attribution. Preserve safe unavailable replies, reporting,
withdrawal, erasure and support.
