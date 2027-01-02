# Neo Homes product strategy

> **Document role:** authoritative product boundary for the Neo Homes MVP. It supplements the shared platform architecture and does not claim that Homes is deployed, enabled, or publicly available.

## Product in one sentence

Neo Homes is a WhatsApp-first apartment discovery and distribution network that connects apartment seekers with people moving out and agents listing real available homes.

The existing MVP captures a real apartment, finds relevant demand and introduces the two people. The Neo app contract also includes an unpaid inspection journey: request, authorised agent assignment, quote and time confirmation, private evidence, report, and staff dispute follow-up. This extends the earlier inspection non-goal. Real dispatch, payment collection and public release still require their separate operational and release gates.

## The four MVP jobs

### 1. Capture supply

A mover or agent can start with `List an apartment` or describe the listing in their own words. Both use the same simple supply path; Neo does not require role selection or registration before collecting, conversationally and resumably:

- a shared or pinned WhatsApp location from the apartment;
- apartment type, rent amount/period, explicit rent periods due upfront, fees, and availability;
- interior photos or walkthrough video;
- exterior and nearby-surroundings media;
- any missing information needed for a useful listing.

Coordinates are the canonical location. A human-readable label is secondary. Exact coordinates stay private and separate from public listing copy and general conversation analytics.

The supply path is free. It requires no user dashboard, mandatory plan, or agent-style listing fee. Neo may save an incomplete draft and ask for the next most useful missing fact instead of forcing one long form.

### 2. Capture demand

A person can tap `Find an apartment` or describe what they need naturally, including apartment type, area, budget meaning, and move timing. Rent amount/period and total upfront cash are separate limits; a total-only budget is sufficient, and an amount with unclear meaning is saved and clarified without asking for it again. Nigerian budget language such as “nothing pass ₦4m” is accepted without treating a bedroom count as the price.

Neo extracts facts already supplied, asks for only the next important missing fact, and then asks separately whether it may send relevant match alerts. Fee treatment, distance, travel mode, and alert speed remain optional refinements; they do not lengthen the first search. Neo converts the conversation into a structured, consented Homes search subscription. A user does not have to browse a large undifferentiated listing feed.

### 3. Match selectively

Each new or materially changed listing is evaluated only against active subscriptions. Matching considers:

- budget and fees;
- apartment type;
- canonical location and distance;
- availability;
- travel evidence, when the search has a travel-time limit and the configured route service supplied it.

Neo does not broadcast every listing to every user. A travel estimate must identify its evidence type and freshness; it is never inferred from straight-line distance or presented as a guarantee.

When a person refreshes or resumes a search with a travel-time limit in the app, Neo:

1. asks the route service only about homes that already pass every other rule of the search, and about all of them. A home with a fresh travel time is not asked about again. Homes that were never tried come first, then the ones tried longest ago, whether they got a travel time or not. A home that is already matched is measured again only while its alert waits to be sent, because delivery checks the travel time once more; these homes come last;
2. matches and alerts each home as soon as its travel time is known, by the same rules as every other match. This work saves the match, its alert and its message together or not at all, so a restart in between loses no alert. An alert that other work left without its message is repaired at the start of a refresh, and is still sent only once;
3. waits at most 1.5 seconds for this work, for all of the person's searches together, then answers with the matches it has. The answer says that Neo is still checking only when a home still has no travel time or no match decision. The app shows that text only after a refresh of a matches screen that is still empty;
4. goes on after the answer. A run asks nothing more after two thirds of the time for which a travel time stays fresh: 10 of the default 15 minutes, or about 540 homes at the pace of the shared public server when no other request uses it. Until the first travel time arrives the limit is 10 minutes. The next refresh goes on with the homes that are left. This work lives in the web process. After a restart or an error it is not resumed by itself; homes that were measured but not yet matched are matched at the next refresh. Refreshes of the same search that come in during a run wait for it and then share one more run, which finds homes published meanwhile.

A match does not end when its travel time expires. "Show me homes" on WhatsApp therefore lists a home that this version of the search already matched, as long as the home was not changed and still passes every other rule, and measures nothing. A home without such a match is listed only with a fresh travel time. Sending an alert always needs a fresh travel time.

At the shared public servers, requests stand in one line, 1.1 seconds apart. A page that somebody waits for (place search, travel times of a home) goes first, then a refresh that has no answer yet, then measuring after the answer. A page is refused at once when it would wait more than 8 seconds behind other pages; measuring just waits. Each web process has its own line.

A home without a travel time stays unknown and is never matched. If the service says it is busy (429) or refuses Neo (401, 403), Neo stops asking until the next refresh. It also stops after two faults in a row: no usable answer, a status of 500 or more, a 404 (a wrong address; not for openrouteservice, which uses it for a home without a road), or an error code in the answer. A home without a road is no fault. With `HOMES_MAPS_OSRM_TABLE_ENABLED=true` one bad home can make the request for its whole batch fail. That counts as one fault, and the homes of the batch are then asked about one by one under the same rules. A home that fails by itself is asked about by itself from then on, until it gets a travel time, so it cannot block a batch again. Each web process remembers for up to 7 days which homes got no travel time (10,000 at most), so two that always fail do not hold up the others. After a restart these are tried first once more, and the refresh after that goes past them. A home that is changed or withdrawn meanwhile is read again before it is asked about and before it is matched.

The route service receives the search pin, the pin of a home and the travel mode. It receives no name, number, id or address. Pins never appear in answers, alerts or logs. Check this behaviour with `test/homes-travel-search.test.ts`, which uses a local stub and calls no live service.

### 4. Connect

An interested searcher reviews the matched listing and explicitly asks to connect. Neo then obtains the required consent and introduces the person moving in to the person moving out.

Introduction remains the WhatsApp discovery handoff. The Neo app and its Homes API additionally record unpaid inspection bookings, evidence, reports and disputes. A booking records an agreed time and scope; it does not dispatch a real inspector, collect a payment or certify a property. Native verification and protected delivery are required before a release claim.

## WhatsApp-first interaction contract

Normal users should not need another application. The primary surfaces are WhatsApp text, images, video, voice notes, shared locations, buttons, lists, and narrowly scoped WhatsApp Flows where structured review is materially clearer than chat.

A greeting or `Help` offers `Find an apartment` and `List an apartment` only once the owner has confirmed them in `CONFIRMED_FEATURES` (`platform/neo-api/src/shared/confirmed-features.ts`); until then Neo names no feature. A clear free-text request bypasses that menu. `List an apartment` covers both someone moving out and an agent representing the listing; Neo asks which situation only if a later answer genuinely depends on it.

Web surfaces are reserved for protected operations or evidence that WhatsApp cannot safely handle. A web dashboard is not part of normal listing or search onboarding.

Every consequential step is reviewable and resumable. Publishing a listing, activating a paid urgency benefit, sending a targeted alert, reporting abuse, and sharing contact details require the current actor, subject, state, and versioned action boundary.

### Connected app discovery and forwarded listings

The app can browse current published apartments independently of saved requests, using the same listing records and rental budget meanings. Browsing is available to guests and never enables WhatsApp alerts. Saving a request and consenting to alerts are explicit actions. Direct WhatsApp searches can return suitable apartments before alert consent; automatic listing alerts require a current active matching request and enabled preferences at delivery time.

A forwarded listing starts privately. An unregistered sender's provisional renting-agent route is not a verified identity or account role. The sender chooses their actual relationship using the existing listing relationship records. Original descriptions and proposed fees remain in the private rental-cost draft across app handoff and retries. The existing account challenge, cost review and explicit publication confirmation still apply. Publication records the sender's declaration of permission to publish; it does not verify ownership or authority to collect fees.

The avatar opens the existing profile. The gear opens Settings, with account information, notification preferences, request consent, privacy controls, help and sign out. Inspection and other role-specific entry points remain in their existing destinations.

### Dedicated Homes number

Neo Homes must run on an entirely separate WhatsApp display number and Meta `phone_number_id` from Neo Commerce. The services may share one signed webhook endpoint and one application image, but the receiving WABA, phone-number ID, environment, tenant, vertical contracts, sender credential version, feature profile, template profile, Flow profile, metrics, and release-evidence profile form one exact route. A Commerce route can never fall through to Homes, and Homes can never borrow the Commerce sender, credential, Flow, template, session, goal, confirmation, queue identity, or certification.

The same person may contact both numbers. Neo may resolve one global user identity, but creates route-scoped conversation identities and keeps every vertical workflow and business record isolated. Unknown, conflicting, disabled, or incompletely credentialled routes fail before durable receipt or provider send. Repository defaults keep Homes disabled. Production may explicitly enable the exact dedicated Homes route in either allowlist or open-conversation mode; neither mode authorizes any Commerce fallback or separately gated provider effect.

## Location and media principles

- Ask the person to share location while physically at the apartment, but record how the location was supplied rather than claiming physical presence was proven.
- Store coordinates separately from typed descriptions, public neighbourhood labels, and provider-derived travel evidence.
- Use exact coordinates for matching, duplicate signals, and later fraud controls; disclose only the minimum location detail needed before an introduction.
- Keep original media private while a listing is a draft or under review. Public or matched surfaces use only approved listing media.
- Treat exterior and surrounding-area media as first-class listing evidence, not optional decoration after interior photos.

## Monetisation contract

Browsing and the basic matching path are not paywalled. Supply remains free. Neo monetises urgency and intensity of search, not access to the existence of apartments and not an agent-style fee.

Possible paid benefits include:

- instant rather than standard alerts;
- priority matching or earlier access;
- an active-search pass;
- more than one active search subscription.

The initial commercial unit is a time-bounded access grant, with 24-hour, 7-day, and 30-day passes as product examples rather than fixed launch commitments.

Architecture must keep these concepts separate:

| Concept | Responsibility |
| --- | --- |
| Search subscription | The user’s Homes criteria and notification consent. It exists independently of payment. |
| Access product | A versioned commercial offer describing duration and benefits. |
| Access grant | The exact user, benefit set, start, expiry, source, and status. |
| Payment evidence | Provider-owned settlement evidence that may activate a grant later. |
| Matching policy | Homes-owned relevance rules; it must not become a billing switch. |

No mandatory recurring subscription, fixed price, billing provider, renewal rule, or entitlement table should be introduced until the free supply, demand, match, and introduction loop is working and measured. When monetisation is implemented, a payment grants bounded benefits; it does not rewrite the underlying search criteria or make an irrelevant listing relevant.

## Trust without premature complexity

The first implementation needs explicit review state, source evidence, expiry, reporting, and auditability. It does not need a universal trust score.

Future mechanisms may include verified listings, location/media validation, duplicate and fraud detection, identity checks, reputation, and abuse reporting. Add them as Homes-owned evidence and policy contracts so one mechanism can be replaced without changing listing, search, or introduction identity.

## Success measures

The primary product metric is time from listing creation to the first qualified interested person.

Supporting measures are listing completion time, percentage of listings with canonical location and useful exterior media, qualified-match rate, alert-to-interest rate, introduction rate, duplicate/abuse rate, and opt-out rate. Total listings and total notification sends are diagnostic counts, not success metrics.

## Explicit non-goals

The MVP does not provide:

- a general property portal or large browse feed;
- agent, landlord, or property-management software;
- escrow, rent collection, or tenancy contracts;
- mandatory monthly subscriptions or pay-to-browse access;
- broad listing broadcasts or engagement-driven notification volume.

Inspection requests, approved agent capacity, quotes, unpaid booking confirmation, evidence, reports and staff dispute follow-up are included in the Neo app contract. An escalation keeps a dispute open and records a shared follow-up message after staff review. Internal final-decision notes remain staff-only. Real inspection payment collection, refunds, payouts and dispatch are not provided by this journey.

## Bounded delivery sequence

1. **MV-03 — Free supply capture:** Homes-owned listing drafts, canonical coordinates, private media references, missing-field recovery, exact review, and confirmed publication.
2. **MV-04 — Demand capture:** consented structured search subscriptions, reference locations, notification preferences, pause, expiry, and deletion.
3. **MV-05 — Selective match and connect:** explainable relevance, distance/travel evidence, deduplicated targeted alerts, interest, mutual-consent introduction, and terminal handoff.
4. **MV-06 — Urgency access grants:** versioned time-bounded benefits that remain separate from search subscriptions and matching relevance.
5. **MV-07 — Deployment qualification:** dedicated Homes route/profile, provider credentials where needed, exact-target evidence, rollback, monitoring, and bounded beta activation.

Facade extraction and a reusable future-vertical template follow only after this loop is stable. They are architecture work, not MVP product features.

## Current implementation boundary

MV-03 through MV-07 are locally implemented behind default-off flags.

- MV-03 owns resumable free listing drafts, canonical private location provenance, clear fees, classified private interior/walkthrough/exterior/surroundings media, exact publication review, expiry/withdrawal/rejection, append-only history, and abuse intake. Photos remain capped at 5 MB; validated Homes walkthrough videos may be up to 20 MB.
- The cost/intake slice uses integer minor units and separate rent/upfront limits. Multiple supplier fees retain cadence, due time, refundability, source event and explicit recurring periods due upfront. “No more fees” or an empty “No fees” confirms exhaustive charges. Reviews and match cards share the cost calculation. Refundable deposits count toward cash; unknown timing, recurrence or prepayment quantities keep the total incomplete and exclude an upfront-capped match. Monthly/annual rent comparisons normalize periods; explicit legacy annual rent-plus-fee limits remain supported. WhatsApp cost details are bounded to keep review and match cards within the channel limit; oversized detail is rejected before saving and publication/card bodies are checked. Fixed fee amounts are supported; percentage/basis resolution and independent verification remain unfinished NH-MAT-03 work.
- MV-04 owns the three-choice Homes entry, resumable natural-language search subscriptions, Pidgin-aware rent extraction, private reference location, the four initial search facts, optional fee/distance/travel/alert-speed refinements, explicit notification consent, review, pause/resume/expiry/deletion, and derived-state privacy deletion.
- MV-05 evaluates only current published listings against current active consented searches; records great-circle distance and can consume fresh provider travel evidence without conflating the two; queues deduplicated Homes alerts, and rechecks the published listing version and both participants before saving matches or queuing alerts, including alerts for existing matches. Mobile publication and retries lock the verified owner before the listing, in the same order as erasure. Erasing the owner withdraws the home and suppresses pending alerts. After exact seeker interest, Neo streams only approved listing media through private storage to the exact Homes WhatsApp route; rechecks before every delivery; requires exact seeker interest and lister consent; and stops at one idempotent mutual-consent introduction. Counts, rates, and completion/connection timing are Homes-owned and redact sensitive values.
- MV-06 owns versioned provider-neutral access products, evidence, and deterministic grants for bounded example durations and benefits. It is default off, requires exact activation review, has no billing mutation, and is never read by relevance matching.
- MV-07 owns independent Homes flags, mutually exclusive Homes allowlist/open access modes, exact route/environment validation, release/commit/image/WABA/phone qualification fingerprints, false-until-evidenced certification, lifecycle/queue monitoring, and a rollback that disables Homes without redirecting anything to Commerce.

Migrations `077` through `080` and `084`, `086` through `090` contain only Homes-owned business records and no Commerce foreign keys. Core supplies generic confirmations, queues, uploads, routing, and lifecycle contracts; the Homes domain lives in `platform/neo-api/src/homes`, with the app in `mobile/neo-homes`. WhatsApp listing, search, alert, interest, consent and introduction actions create no order, payment, inspection, escrow, tenancy or property-management record. The app's separate inspection actions use the same canonical identity and the Homes inspection records introduced by `096`; staff follow-up uses `099` and `104` without creating a Commerce payment.

On 9 August 2026, Meta returned a distinct Homes `phone_number_id` after SMS verification. Meta account verification approved a separate long-lived Homes token with only `whatsapp_business_management` and `whatsapp_business_messaging`; it is stored only in production's protected `WHATSAPP_ROUTE_ACCESS_TOKENS` map as `homes-meta-primary` at credential version `homes-meta-2026-08-a`. Preview has no production credential. On 11 August 2026, a protected read confirmed the Homes number as `Neo Homes`, `VERIFIED`, and `CONNECTED`. After explicit owner authorization, production enabled `homes-primary` plus the Homes feature, supply, demand, matching, and Homes beta flags; urgency access remains disabled. The later open-beta configuration removed the Homes allowlist and invite-token requirement so any valid WhatsApp sender can test the isolated Homes conversation. Commerce stayed independently enabled on its existing route. Public health reports both routes enabled and provider-bound. No order, payment, shipment, reservation, courier action, or urgency purchase was created by that activation. Open testing is not provider certification or a certified public transactional launch. Rollback disables the Homes route and feature flags without redirecting to Commerce. Official-client qualification is shared release evidence and may use an owner-approved existing Android without reset; it is not a Homes-specific prerequisite for sending or receiving.

## Route-time collection decision

Provider-collected route time is **not required for the current controlled MVP**. The current relevance path uses the consented area and great-circle distance; a requested travel preference is retained as a preference, but Neo does not manufacture a duration from distance or promise a travel time. There is no maps/geocoding/route-time client, API key, or collector in this release.

This is intentionally deferred rather than half-implemented. If real route-time ranking becomes a product requirement, add one provider-neutral, privacy-bounded adapter with a short timeout, freshness and subject checks, no exact-coordinate logging, deletion coverage, and safe fallback to the current area/distance result. Do not add a maps dependency before that decision.

## Native M1 search and coordination candidate

A walkthrough link answers byte ranges (`206`, `416`, `If-Range` and `HEAD`), because iPhone players refuse a video without them and Chrome cannot skip ahead. Every range request repeats all the access checks, and the server reads one part of at most 1 MB from storage at a time. It uses a part only when storage names exactly the bytes and the file size that were asked for, never reads more than that, and stops reading when the viewer leaves. If storage ignores ranges or answers with another part, the viewer gets the whole checked file. A request without a range still gets the whole file after its hash check. A player that asks for a part and is refused gets a 404 without text, because Safari reads the text as video data; a person who opens an ended link still sees the message.

The 7 October clarification keeps every participant task inside WhatsApp. `my options` opens a native list; a selected home offers costs, approved native photos, save/remove, private notes/questions and own-visit requests. `compare saved`, `support status` and `my visits` retrieve durable state without a link. Staff task records exist, but staff claim/reply/resolve actions through WhatsApp are pending.

Own visits retain preferred slots, proposed revisions, supplier access evidence, charges/unknowns and authorized meeting arrangements. Only exact current renter acceptance confirms a slot. Rescheduling/cancellation invalidate prior confirmations/reminders; post-visit notes do not terminate the search. Search edits pause/version before renewed review, and explicit completion stops discovery. Extra must-haves stay unconfirmed and block automatic matching while staff source options; preferences remain optional. This does not implement structured amenity scoring or claim verified ownership.

Native JPEG/PNG photos require explicit supplier permission and a current approved match. WebP photos convert to JPEG when the bounded media runtime is available; approved native walkthroughs are validated and delivered one sanitized MP4 chapter per request, across every approved clip, while originals remain privately stored. Short-lived backend media fetches and send-time checks enforce the current recipient, match, permission and preferences; delayed queued links refresh only after those checks. Derived files are removed through a retried cleanup journal when source media is removed, and deleted searches lose their media cursor. Failed media remains explicit with a staff task. No participant web session, open-link action, new real supplier send, paid inspection, payment or payout is introduced. Manual tasks and reminders require permitted WhatsApp staff actions that are still pending. Live client, provider, coverage, capacity and legal readiness remain launch gates.
