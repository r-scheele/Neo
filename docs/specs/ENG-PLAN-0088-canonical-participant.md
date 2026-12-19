# ENG-PLAN-0088: Canonical Neo participant identity and Homes erasure

**Tracking issue:** [#88](https://github.com/r-scheele/Neo/issues/88)
**Implements:** [DESIGN-SPEC-0088](DESIGN-SPEC-0088-canonical-participant.md)
**Surfaces affected:** `platform/neo-api`, `whatsapp/neo-commerce`, `whatsapp/neo-homes`, `mobile/neo-homes`, authenticated web
**Public-claims impact:** `none`

## 1. Summary

Implement the design merged at `12b572870db02ba857889615725e384f238277b9` in one release unit so the canonical link, credential checks and erasure protections ship together. The primary risks are an incorrect link in an existing database, staff access based on an ordinary Homes credential, and issuance or delivery racing with erasure.

## 2. Shape of the change

### 2.1 What changes

Add migration 172, route verified identity through the shared resolver, and centralize the Homes erasure transaction. Existing domain IDs and authorization checks continue to protect domain data.

### 2.2 Structures

- Schema migrations are additive and numbered. Add `172_canonical_participant.sql` after 171, including the indexed, nullable `homes_participants.user_id` foreign key and unique linked-owner constraint. Keep canonical user and Homes participant IDs unchanged. `users` remains the sole canonical identity model.
- Store the first-party tenant set as deployment-owned data read by both migration 172 and the resolver. Reuse an existing authoritative set if one exists. Otherwise seed a small tenant eligibility lookup in migration 172 with the verified legacy first-party entries. This lookup stores tenant eligibility only. Backfill and runtime queries join to the set instead of embedding the route pair. Adding an approved route or tenant later must not require another identity schema change. An enabled route alone does not make a tenant eligible.
- Use an authoritative active, suspended or erased state on the canonical user. The original `users` schema has no account state, and merchant suspension applies to a business. Add the minimum canonical state needed if the implementation-base inventory confirms there is no existing account state. Existing erased markers must also fail closed. Preserve the distinction between account suspension and business restrictions.
- Keep the mobile HTTP session fields, expiry and token shape. Resolve shared profile data by foreign key. Use explicit existing admin step-up proof for staff actions. The Homes sign-in path never grants staff scope, and an ordinary session must remain usable after removing its implicit staff authority.

### 2.3 Flow

1. Verify the inbound signature and resolve the receiving route, or complete existing web/mobile challenge and eligibility checks. The server establishes identity and ownership from that context. A client-supplied `participantId` or `userId` never establishes either. The callback and job paths require the original binding and run in resolve-only mode.
2. Normalize supported numbers with the existing phone rules. Share one transaction-scoped PostgreSQL advisory lock keyed by canonical phone across first contact, link updates, credential issuance and erasure. Acquire it before row locks. Re-read the relevant state under lock. Insert with the native unique constraint and `ON CONFLICT`, then check the existing row and link before returning it. Keep the existing retry limit and commit invalid-code attempt accounting even when the request returns an error.
3. Consume successful Homes proof, recheck admission and owner, and issue the session in the same transaction. Currently the router calls challenge consumption and session creation in separate transactions. Remove that gap. Challenge creation, delivery, device registration and queued effects recheck the live binding before writing or delivering. Keep provider calls outside the erasure transaction.
4. Resolve the ordinary mobile session using its token and current active participant. Staff endpoints also validate the dedicated admin step-up session, verify the current role and match the admin user to the linked canonical owner and tenant. Preserve the origin and CSRF checks on cookie-authenticated mutations. Shared linking does not grant merchant, workspace or inspector authority.
5. Confirm deletion through the existing request/confirmation boundary. Lock the same canonical phone before reading or changing credentials, close pending work, clear PII, unlink and pseudonymize the Homes participant, and record the outcome. Canonical deletion gets the Homes scope from the existing link before rewriting the Commerce user. The canonical identity handler must make the credential and anonymization changes atomic and include linked Homes in its fulfilment checks.

### 2.4 Plan coverage checks

| Check | Owners and implementation requirement |
| --- | --- |
| Architecture reuse | Extend [shared identity](../../platform/neo-api/src/shared/identity.ts), [phone normalization](../../platform/neo-api/src/shared/phone.ts), [route verification](../../platform/neo-api/src/shared/whatsapp-routing.ts), and the [database transaction API](../../platform/neo-api/src/shared/db.ts). Keep channel presentation at the edge and transaction ownership in the platform. |
| Storage consumers, Commerce | Inventory every direct reader and writer of `users` on the implementation base. Follow [Commerce user operations](../../platform/neo-api/src/commerce/commerce.ts) into [WhatsApp first contact](../../whatsapp/neo-commerce/src/commerce-conversation.ts), confirmed buyer/seller journeys, resumed chat, forwarded messages, payout planning and Flow identity checks. Follow [web entry](../../platform/neo-api/src/entry/web.ts) and buyer, seller, creator and admin challenge/session paths. Keep unverified guest forms at the existing order-bound boundary and outside canonical provisioning. Keep privileged role checks with their owning authorization services. |
| Storage consumers, Homes | Inventory direct reads, inserts and updates of `homes_participants` in listings, searches, matching, connections, visits, photos, workplaces, spend/access passes, staff and inspection services, and [WhatsApp](../../whatsapp/neo-homes/src/homes-conversation.ts). Make [participant creation](../../platform/neo-api/src/homes/homes-listings.ts) use the resolver on verified routes. Review the session and overview reads in [mobile auth](../../platform/neo-api/src/homes/homes-mobile-auth.ts), profile reads/writes and route guards in [mobile routes](../../platform/neo-api/src/homes/homes-mobile-router.ts). Domain-only ID and tenant queries may stay on the existing participant if they cannot create or rebind identity. |
| Version compatibility | Keep existing IDs, token format and response fields. Test prior mobile behavior and existing active Commerce/Homes sessions on the new server. Mixed server versions may read the additive schema. Keep old writers out of the auth/erasure cutover so they cannot bypass linkage and revocation checks. |
| Parallel-path parity | Reuse [Homes erasure](../../platform/neo-api/src/homes/homes-privacy.ts) from [mobile confirmation](../../platform/neo-api/src/homes/mobile-privacy-notifications/privacy.ts) and canonical [privacy fulfilment](../../platform/neo-api/src/shared/privacy-fulfilment.ts). Verify the WhatsApp dispatch path before implementation. The current direct call inventory shows the mobile confirmation caller only. Route verified Homes WhatsApp confirmation to the same service using its existing confirmation boundary. If there is no equivalent confirmed entry point, bring that source discrepancy to the lead before changing the interaction. |
| External effects and stop actions | Use existing delivery and media-cleanup queues. Check proof, grant, route and subject again at dispatch or worker resume. Invalidate unclaimed work during erasure. Prevent retries of erased targets and leave any already submitted or uncertain provider outcome to existing reconciliation. Provider callbacks must never restore deleted state or create an owner. |
| Approval and stop conditions | Require a confirmed subject for erasure, current scope for every staff action, and a verified owner for any callback or job. Keep legal holds, consent, digest-bound actions and existing route flags. Stop for a conflicting migration number, unclassified personal data in immutable history, or a caller that cannot supply trusted context without a new product decision. |

### 2.5 Erasure inventory

Reconcile this inventory against migrations 091–116, current read/write callers, and any later grant or handoff tables used by this issue. Record an explicit disposition for every table, including columns copied to outbox payloads, event metadata, or retained JSON. Use row ownership and tenant predicates for all changes.

| Records | Disposition |
| --- | --- |
| 091 and 097. Mobile challenges, sessions and session events, all push registrations, notification preferences, notifications and deliveries | Delete credentials and copied personal data. Respect session-event cascades and delivery dependencies. Suppress pending effects before physical cleanup. Preserve only non-identifying evidence required by retention. |
| 097. Listing report evidence, privacy settings and requests; 093 mobile listing profiles | Clear owned evidence, contact and personal listing fields. Keep report reason configuration and minimal privacy request evidence. Clear confirmation proof from completed requests. |
| 096. Inspection agents and slots, requests and bookings, events, evidence, reports, ratings, verification reviews and risk signals, identity checks, mutation results and photo cleanup | Revoke the erased actor's operational access, delete identity checks and personal evidence, enqueue owned-file cleanup, and retain non-PII history and records belonging to others. Review free text and event/result JSON. Do not delete unrelated inspections, listings or their participants. |
| 098 and 099. Access checkouts and events, approved testers and staff action events; launch controls and offer prices | Revoke access and clear verified subject data or unsafe copies while retaining required financial/audit facts. Keep policy and price records. |
| 101–103 and 110. Workplaces and changes, listing relationships, mover declarations, rewards and adjustments, payment and audit facts, rental cost drafts and reviews | Keep existing workplace and rental-draft cleanup. Clear personal data from owned narrative, evidence and contact fields. Keep non-personal policy, fee definitions and required financial evidence. |
| 111–112. Applications, provider preferences, offers, payment destinations, arrangements, payment attempts and bank events | Clear identifiable application, preference, offer and access-note fields. Remove usable bank details and preserve only a sanitized destination if its bank-event foreign key requires it. Retain quote, amount, version, history and ledger facts. Permit only fixed monotonic PII redaction on offer history when the erased scope is proven. Keep ordinary update and delete protections. |
| 116. Profile photos; existing Homes grants, pending confirmations, handoffs, and provider work | Keep durable media-cleanup instructions for owned files. Revoke grants and proof, cancel or suppress pending work, and verify all derived credentials fail closed. |

### 2.6 Acceptance checks

| Design scenario | Primary empirical check |
| --- | --- |
| 1. Populated migration | `test/canonical-participant-migration.test.ts` uses `test/canonical-participant-fixture.ts` and the existing migration runner. Apply through 171, seed the six baseline states and malformed/alias/tenant collisions, then apply 172. Record before/after counts, exact eligible links, unchanged business/session IDs and repeated backfill results. |
| 2. Concurrent channels | `test/canonical-participant.test.ts` uses independent connections to one schema with verified Homes Mobile and WhatsApp callers. Verify one canonical record and unchanged subsequent Commerce/web identity. Change `whatsapp/neo-homes/test/homes-conversation.test.ts` to assert zero Commerce carts/orders/merchants. |
| 3. Context and resumption | The canonical suite exercises verified sender, callback and resumed job with the same stored owner, and denial of forwarded, foreign, closed, or stale proof. Check refused calls produce no rows or grants. Test a synthetic changed first-party set without changing resolver code or schema. |
| 4. Staff separation | Homes mobile auth and staff HTTP tests cover ordinary session use, denial of staff mutations with an ordinary token despite admin roles, explicit current admin proof for the same owner, and expired, revoked or mismatched admin credentials. |
| 5. Erasure reach | Homes privacy and canonical fulfilment suites seed personal data, both subjects in an inspection, immutable audit facts, active/retired devices, valid and pending credentials. Race credential issuance and dispatch against erasure, inject a transaction failure, and examine retained rows. Use a protected endpoint that normally succeeds, then assert `401` with the old token. The optional session-status endpoint returns a signed-out response by contract and is not the `401` oracle. |
| 6. Audit and regression | Check redacted lifecycle and audit events against synthetic identifiers. Run complete backend CI and both mobile test formats. Capture real screenshots if staff sign-in or availability indicators visibly change. |

Use Node 24.16.0 and a fresh PostgreSQL 17 database on port 5549 dedicated to #88. Set `NEO_TEST_POSTGRES_URL` to that database before running any backend check. The package's default can start a database on port 5432 and must never be reached. Inspect package scripts before execution.

```sh
export PATH="/Users/Abdul/.local/share/mise/installs/node/24.16.0/bin:$PATH"
cd platform/neo-api
: "${NEO_TEST_POSTGRES_URL:?Set the dedicated local PostgreSQL 17 URL on port 5549}"
npm run typecheck
npm run docs:check
node --test --test-concurrency=1 --import tsx --test-reporter=spec \
  test/canonical-participant-migration.test.ts test/canonical-participant.test.ts \
  test/identity.test.ts test/commerce.test.ts test/web.test.ts \
  test/homes-mobile-auth.test.ts test/homes-mobile-auth-delivery.test.ts \
  test/homes-mobile-staff-operations-http.test.ts test/homes-mobile-staff-inspections.test.ts \
  test/homes-mobile-privacy-notifications.test.ts test/homes-mobile-inspection-trust*.test.ts \
  test/privacy-fulfilment.test.ts test/privacy-channel-adapter.test.ts \
  ../../whatsapp/neo-homes/test/homes-conversation.test.ts \
  ../../whatsapp/neo-homes/test/homes-listing-intake.test.ts \
  ../../whatsapp/neo-commerce/test/buyer-checkout-flow.test.ts
git diff --check
```

Run every added test. Use exact-head CI for full `npm test` and WhatsApp Lab coverage. Keep the added checks inside the [existing PostgreSQL CI job](../../.github/workflows/ci.yml), which normally takes about 72 minutes and has a 90-minute timeout. Apply the pre-172 migration set once for the populated fixture, and reuse that isolated schema for the before/after and repeat checks. Reuse suite fixtures for the race cases. Record new suite times and the exact-head job duration. Keep one full job run and address any material increase before merge. Run the issue's environment and baseline benchmark checks with local mock configuration, and the dependency audit without changing the lockfile. For the auth contract consumed by Homes Mobile, run `tsc --noEmit`, `expo lint`, and `node --test --test-concurrency=1 tests/homes-*.test.mjs tests/homes-*.test.cjs` from `mobile/neo-homes`, using the installed workspace binaries.

### 2.7 Security and privacy guardrails

- Bound the resolver by origin, eligible tenant, active identity, proof mode and current ownership. Existing route and provider signature validation runs before identity resolution. Canonical IDs never replace actor checks or order, listing, consent, workspace, or finance permissions.
- Preserve the existing Homes session-to-participant phone check. It already rejects a pseudonymized participant on subsequent lookups. The erasure change also removes the stored credentials and closes the in-flight issuance and dispatch gap.
- For reassignment or an account dispute, block automatic relinking and require reviewed proof independent of current SIM possession. Document the limit for unreported reassignment. A fresh identity never inherits erased records or staff authority.
- Add only opaque `canonical_participant_id` to new lifecycle evidence. Store no submitted proof, raw phone, credentials, bank data or exact coordinates in new audit fields. Preserve audit immutability and legal retention. Test deletion rollback and erasure idempotency before publication.

## 3. Environments, flags, and release gates

Use the existing mock providers in local and test environments. Preserve current Homes availability and credential-route flags. No additional provider configuration, capability claim or deploy authorization follows from this plan. Test migration and its backfill against the checked-in synthetic populated fixture on port 5549 before applying it to staging. Verify the schema change, exact application release and access revocation on staging before considering production promotion.

## 4. Risky areas

- **Schema:** Migration 172, populated backfill, canonical state, first-party eligibility data, offer history redaction and old-server compatibility.
- **Identity and sessions:** Shared resolver, both WhatsApp channels, web auth, Homes session issuance, account ownership and explicit admin proof.
- **Consequential actions and audit:** Verified privacy confirmation, transaction rollback, lawful historical retention and device/handoff revocation.
- **Money and payouts:** Preserve historical amounts, event references and ledger state. Sanitize unusable inspection payout destinations. No money movement.
- **Callbacks and queues:** Keep signature and origin checks. Revalidate owner before resume and delivery, reject stale grants, and preserve reconciliation.
- **Public capability, OpenAPI, dependency and provider changes:** None planned.

## 5. Phases

| Step | What | Depends on | Done when |
| --- | --- | --- | --- |
| A | Migration, identity wiring, staff proof and erasure in one draft implementation PR | Merged design and engineering plan on `programme/neo-core` | Targeted checks, PostgreSQL migration/erasure evidence, mobile checks, full CI and clean independent high-risk review |

**Phase A** (`ab/feat-0088-canonical-participant`)

- **Read:** Design sections 3–4, this plan's storage and erasure inventories, the newest migration and all changed callers on the confirmed programme head. Capture existing behavior before edits.
- **Change:** Build migration and fixture first. Wire verified actors and read-only callbacks. Bind issuance, staff authorization, and erasure before exposing links. Update the Homes domain-isolation test and required lifecycle documentation.
- **Done when:** Section 2.6 checks pass on the final candidate and the seven-lens review closes all blocking and must-fix findings. Use `Closes #88` in the final draft against `programme/neo-core`. Keep the validated data and evidence out of production until separately authorized.
- **Stop and ask if:** A second migration is needed, a safe existing tenant or staff proof cannot be resolved, an immutable record cannot be safely sanitized, or an approved entry point would need a new user-facing behavior.

## 6. Migration and compatibility

Keep migration forward-only. Check for conflicting ownership before inserting or linking. Only provision or link eligible Homes records with one active canonical identity. Leave Commerce-only users, deleted and suspended subjects, ambiguous aliases, and other tenants' Homes data undisturbed. Rerun the backfill insert/update statements on the same fixture and assert stable IDs and counts. Capture timing and lock observations. Run sequentially through the existing migration runner on staging with no concurrent schema migration. Keep nullable links to support a prior application image.

## 7. Documentation

Update [Homes and Commerce boundaries](../SEPARATION.md) and the [operations handbook](../handbook/06-reliability-safety-operations.md) with the implemented resolver, SIM reassignment, explicit staff sign-in and erased-data retention rules. Add the synthetic fixture to the test workflow and record results in the implementation PR. Existing public capability claims and HTTP response shapes remain unchanged.

## 8. Rollback

- Pause affected credentials and outbound dispatch through their existing gates before reverting an image that predates erasure protections. Reconcile any claimed or uncertain effects before resuming.
- Keep the additive migration and all completed erasures. Verify an old application cannot restore deleted credentials or personal data. Keep unsafe entry points paused until a forward repair passes the same checks.
