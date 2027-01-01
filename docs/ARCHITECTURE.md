# Neo architecture

The canonical architecture is now the [Neo engineering handbook](handbook/README.md).

This compatibility page exists because older links and audits reference `docs/ARCHITECTURE.md`.

## Current mental model

Neo is the parent platform and brand, implemented as a TypeScript modular monolith on PostgreSQL 17. Neo Commerce is the current WhatsApp-first product. Neo Homes is a locally verified, default-off and separately branded vertical that proves the reusable boundary without making Homes deployed, reachable, or publicly available.

```mermaid
flowchart LR
    Person["Person"] --> Brand["Neo parent brand"]
    Brand --> Channel["Vertical web surface or WhatsApp number"]
    Channel --> Route["Exact tenant and vertical route"]
    Route --> Core["Platform Core"]
    Core --> Commerce["Commerce adapters"]
    Core --> Homes["Homes MV-03–MV-07 domain"]
    Commerce --> Domain["Deterministic Commerce services"]
    Commerce --> PG[("PostgreSQL")]
    Homes --> PG
    Commerce --> Outbox[("Durable outbox")]
    Homes --> Outbox
    Outbox --> Provider["External provider"]
    Provider --> Inbox[("Verified inbox")]
    Inbox --> Core
    Domain --> Response["Grounded response"]
    Response --> Person
```

The language model proposes meaning. Deterministic policy, typed tools, ownership checks, action-bound confirmation, database transactions, and provider evidence authorize and describe outcomes.

## Read the architecture in order

1. [What Neo is](handbook/01-what-neo-is.md)
2. [System architecture](handbook/02-system-architecture.md)
3. [Message lifecycle](handbook/03-message-lifecycle.md)
4. [Conversation engine](handbook/04-conversation-engine.md)
5. [Commerce workflows](handbook/05-commerce-workflows.md)
6. [Reliability, safety, and operations](handbook/06-reliability-safety-operations.md)
7. [Extending Neo](handbook/07-extending-neo.md)
8. [Capability status and roadmap](handbook/08-capability-status-and-roadmap.md)

## Durable boundaries

The physical [directory map](SEPARATION.md) separates the existing Homes mobile app, the two WhatsApp channels, the one backend, documentation and static landing pages. This directory move adds no application or deployment.

- `platform/neo-api/src/shared/platform/` owns domain-neutral conversation execution contracts.
- `platform/neo-api/src/shared/brand.ts` binds the parent, Commerce, and Homes names, approved asset paths, web entry routes, social metadata, and expected WhatsApp display names. Code may declare the expected identity; Meta approval and the actual profile remain protected external evidence.
- Exact channel routes bind a distinct display number and Meta WABA/phone number to one tenant, vertical, brand identity, contract set, operational profiles, sender credential version, and certification target before durable processing.
- Commerce registrations own business vocabulary, tools, policy, responses, replay, and provider meaning.
- Homes owns isolated listing/search/match/consent records and exact-route notifications. Its cost/intake slice stores independent rent and upfront-cash limits, unresolved budget meaning, supplier rent/fee upfront periods and itemized fee terms. `homes-costs.ts` supplies deterministic cost facts to publication reviews, eligibility and match cards; unknown charges or quantities never become a zero total. Migration `087` extends only Homes tables. This repository work is not new deployment proof.
- App browsing and direct WhatsApp search reuse the canonical matching criteria without creating alerts. The public browse endpoint exposes current published listing projections without contacts, exact coordinates or media. Help reads are public; account controls retain session checks. Automatic WhatsApp listing sends hold the existing preference lock and recheck recipient, tenant, active request, current criteria, publication, expiry and delivery history before calling the provider. App publication queues matching in its publication transaction. Refreshing a search reads published homes, their fees and the person's known matches in pages. A match is taken as it is only when it belongs to the present version of the home and the search and the person already has a queued or sent alert for that home version; the other fitting homes are saved in groups of at most 50, one transaction for each group, with the same rows as one home at a time. Before writing new matches or missing alerts, each group checks the active seeker and locks current published listings and their non-erased owners. A group never waits for a home while it holds others: a home that is being changed or sent, that somebody waits to change, or that changed after it was read, is evaluated on its own in its turn, and so is the first home of a group that failed. A failed group is logged as `homes.matching.group_failed` with only its error code. After two in a row the rest of that refresh goes one home at a time, and a lost connection or a statement timeout fails the refresh; homes already saved stay saved. A search with a travel limit evaluates each home on its own.
- Domain services own catalogue, inventory, order, payment, shipment, support, privacy, and finance state.
- PostgreSQL owns durable truth, ordering, locks, constraints, inbox, outbox, and audit evidence. A connection whose transaction or advisory lock could not begin or end is closed, so the next caller never gets a connection that PostgreSQL has ended.
- Channels render and collect interactions; they do not own commerce truth.
- A Homes match alert or rental cost notice obeys a STOP sent in any Neo chat on that number: **STOP**, **stop apartment alerts** or **stop promotions**. It is checked before the send guard runs and again right before the provider call, and a stopped match alert is saved as `suppressed` with the code `stopped`. START does not bring these alerts back: the person must agree to alerts for a search again. In WhatsApp, a saved search whose alerts were stopped says so when the person says hi, and **Turn on alerts** or **notify me** turns them back on. The button names one search and version and expires after 15 minutes. With several stopped searches, **notify me** asks which one. A Commerce property watch keeps its own permission and is not offered here. In the app, turning alerts off and on again is a new agreement; repeating an earlier request is not. A stop wins if it was sent after the agreement or in the same second. The two narrower stops also win if they were only received after it; a full STOP saves no receipt order. For an agreement in the app, a stop sent up to ten seconds before it also wins, in case the clocks differ. Migration `220` counts earlier "stop promotions" as received when it runs, so anyone whose apartment alerts are off in their notification settings must agree to Homes alerts again. Coolify overlaps versions, so follow "Homes alerts and older versions" in the runbook before alerts are ever turned on. `platform/neo-api/test/homes-alert-stop.test.ts` checks this with only the HTTP call replaced. Listing consent requests, introductions and requested photos do not check STOP.
- While a Homes alert holds its listing, its message allowance is recorded on a database connection of its own, within 10 seconds. It never waits for one of the shared connections, because the requests that hold those may be waiting for the listing.
- External capability claims require exact deployed evidence in addition to code and tests.
- WhatsApp timestamps count whole seconds. Messages from one chat with the same second are handled in the order Neo received them. A message is late, and changes nothing, when the last handled one has a newer second, or the same second and was received after it. That happens when staff restart a message Neo had given up on.

## Current open system work

SPR-00, the fail-closed privacy terminal-state guard, is complete. The open systemic programme covers full privacy fulfilment, exact journey evidence, durable lifecycle telemetry, a capability/profile truth registry, exact-target operational closure, continuous provider/financial scanners, and gradual journey-adapter extraction.

See the [systemic reliability audit](audits/neo-systemic-product-reliability-audit.md) for the dated findings and [capability status](handbook/08-capability-status-and-roadmap.md) for the conservative current boundary.

## Homes first-release direction

The 7 October Homes backlog expands planned work beyond introductions into property review, self-visits and inspection services. The local M1 candidate keeps renter details, permissioned photos and walkthrough chapters, saved homes, private questions, support and own-visit coordination inside WhatsApp. Migrations `088` and `089` add scoped journey records, exact slot revisions, native-media preferences, prepared/accepted/failed media progress, chapter records and a retried derived-file cleanup journal. One walkthrough chapter is prepared per request; the worker retries bounded cleanup after removal or an interrupted write. Backend-only signed media fetches recheck current match, recipient, listing and supplier permission, and queued media references refresh only after those checks. Staff work records exist, but staff claim/reply/resolve actions through WhatsApp remain to be built. No new renter or staff task web page is used. Paid inspection/financial lifecycles and live client/provider certification remain open; see the [118-ticket inventory](audits/neo-homes-feature-gap-map.md). Migration `090` keeps photo-only permission separate from explicitly confirmed walkthrough-video/audio permission. The developer lab renders the same outbound captions and actions, with photos and playable videos above their captions; polling preserves playback and scroll position. The loopback lab retains validated delivered media in memory (16 MB per item, 128 MB total) until reset or restart, preserving received attachments after production links expire without renewing their permissions. Supplier erasure clears both photo and video confirmation payloads. Lab evidence does not certify native WhatsApp client appearance or delivery. Original photo uploads read only a bounded, valid EXIF DateTimeOriginal date, including existing private originals during preparation. Metadata dates are unverified; missing, invalid, conflicting or future dates stay unknown, and upload/file dates are never substituted. Native delivery still strips private metadata. Preview, full costs and details use the shared conversational descriptions with complete fee terms. Saved comparisons show a concise overview and keep full details and notes behind exact-home actions. Confirmed-interest cover photos use the same native preview, supplier permission, renter preference and send-time checks; older queued videos are suppressed and walkthroughs remain request-only.

Homes chat navigation uses native reply buttons and in-chat menus. Photo and video descriptions share the same body and home-bound actions in production and the lab; next/replay actions stay bound to the requested home and media. Saved comparisons show a concise overview of up to three distinct homes with exact-home buttons. Full costs, details and private notes are available only on request through the shared home menu. Long requested costs and notes remain intact as text within the transport limit, with the preceding native menu still available. Private note menus offer separate read and edit actions and recheck owning saved-home access.
