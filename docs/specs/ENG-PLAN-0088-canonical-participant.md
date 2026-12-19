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
- Keep the ordinary mobile HTTP session fields, expiry and token shape. Resolve shared profile data by foreign key. Migration 172 also supplies the scoped short-lived checkout proof, Homes staff handoff/grant storage and introduction disclosure revocation described below. These records refer to existing identities, sessions and introductions.

### 2.3 Flow

1. Verify the inbound signature and resolve the receiving route, or complete existing web/mobile challenge and eligibility checks. The server establishes identity and ownership from that context. A client-supplied `participantId` or `userId` never establishes either. The callback and job paths require the original binding and run in resolve-only mode.
2. Use the phone eligibility rules in section 6 in SQL and runtime. Share one transaction-scoped PostgreSQL advisory lock keyed by canonical phone across first contact, link updates, credential issuance and erasure. Acquire it before row locks. Re-read the relevant state under lock. Insert with the native unique constraint and `ON CONFLICT`, then check the existing row and link before returning it. Keep the existing retry limit and commit invalid-code attempt accounting even when the request returns an error.
3. Consume successful Homes proof, recheck admission and owner, and issue the session in the same transaction. Currently the router calls challenge consumption and session creation in separate transactions. Remove that gap. Challenge creation, delivery, device registration and queued effects recheck the live binding before writing or delivering. Keep provider calls outside the erasure transaction.
4. Validate dedicated staff proof as described below. Ordinary Homes authentication continues to authorize ordinary actions.
5. Confirm deletion through the exact request and subject binding described below. Lock the same canonical phone before reading or changing credentials, close pending work, clear PII, unlink and pseudonymize the Homes participant, and record the outcome. Canonical deletion gets the Homes scope from the existing link before rewriting the Commerce user. The canonical identity handler must make the credential and anonymization changes atomic and include linked Homes in its fulfilment checks.

### 2.4 Identity entry points

Each server-issued binding includes its tenant and channel or route. Existing owner checks remain in the owning domain. Scenario names below are acceptance cases in the named files.

| Entry point | Trusted input and creation | Domain-only work | Test owner and case |
| --- | --- | --- | --- |
| Public web `submitCheckout`, mock and direct service path | One-time verified checkout proof as defined below. May provision or grant buyer capability only after proof. | Address, cart, product, order and payment checks stay in Commerce. | `test/web.test.ts`, **unverified mock checkout cannot read, create or change a canonical buyer**. |
| Public web `submitCheckoutForEnv`, provider/outbox path | The same proof, consumed once against the same intent before any lookup or write. May provision only after verification. | Existing provider and payment gating remain after the verified order transition. | `test/web.test.ts`, **unverified checkout cannot read or write a buyer or queue payment**. |
| Public web `submitGroupDealJoin` | The same proof protocol scoped to group-deal join and the exact deal. May provision only after verification. | Deal eligibility, address and joining stay in Commerce. | `test/web.test.ts`, **unverified deal join cannot read or write a buyer or join a deal**. |
| Commerce WhatsApp first contact, confirmed buyer/seller entry and resumed chat | Verified current sender, tenant, route and conversation. First contact may provision. Existing chat revalidates its stored user and route without provisioning. Forwarded proof never establishes an owner. | Seller onboarding, buyer-role change, payout, cart and order eligibility remain Commerce decisions. | `test/canonical-participant.test.ts`, **Commerce first contact and resume agree on the canonical owner**. |
| Commerce delivery-address and payment Flow submissions | Provider-verified Flow bound to the stored Flow session, chat, user, tenant, route and action. Resolve that user read-only and reject any changed binding before address write or payment initialization. | Existing Flow digest, version, cart and confirmation rules stay in Commerce. | `../../whatsapp/neo-commerce/test/buyer-checkout-flow.test.ts`, **address and payment require the original actor and route**. |
| Seller identity worker and provider completion | Persist the original actor user ID, merchant ID, tenant and route from the verified Flow. Resolve that active user by ID and verify current merchant ownership before the provider call and completion write. Resolve-only. Legacy pending work without that binding goes to existing reconciliation. | Merchant verification, evidence and retry remain Commerce/provider concerns. | `test/nin-verification.test.ts`, **seller verification stops when the stored owner or route no longer matches**. |
| Merchant-system customer projection | Authenticated connector, merchant and external customer ID. External phone is contact data. Stop phone-only assignment of `neo_user_id`. Existing phone-derived associations are cleared and never authorize access. No identity creation or lookup. | Keep external orders/customers and contact digests in their merchant projection. | `test/merchant-system-connectors.test.ts`, **matching external phone never establishes a Neo owner**. |
| Existing buyer-order, seller, creator and admin web sign-in | Consumed challenge provides its stored user and exact scope. Check active owner under lock and reject changed scope. Resolve-only. | Existing order, merchant, creator and admin checks remain on those sessions. | `test/web.test.ts`, **verified web sessions retain their original owner and scope**. |
| Programme web session from Homes cookie or seller cookie | Revalidate the issued session and active link. For Homes, obtain the user ID only through the validated participant FK. Resolve-only. No inferred workspace role. | Programme authorization still verifies membership and permission. | `test/neo-programme-review-answers.test.ts`, **programme session rejects absent, foreign and erased Homes links**. |
| [Homes WhatsApp supply and draft routing](../../whatsapp/neo-homes/src/homes-conversation.ts) | Verify incoming sender and route once at dispatch, then pass the resolved scope to supply and draft routing. Create only on a first verified intake that would have created a participant. Resume drafts using stored participant ID, tenant and conversation binding. | Listing drafts, publication and eligibility stay in Homes. | `../../whatsapp/neo-homes/test/homes-conversation.test.ts`, **verified supply resumes its bound draft and creates zero Commerce carts, orders or merchants**. |
| [Homes WhatsApp demand](../../whatsapp/neo-homes/src/homes-demand-conversation.ts) | Use the dispatcher proof and existing participant binding. Create only when a first verified search is started. No second phone lookup in demand. | Search drafts and their narrower pause, deletion and completion stay in Homes. | `../../whatsapp/neo-homes/test/homes-conversation.test.ts`, **demand reuses the bound Homes participant**. |
| [Homes WhatsApp connection](../../whatsapp/neo-homes/src/homes-connection-conversation.ts) | Use the dispatcher proof plus stored match/consent/participant and route binding. Resolve-only. | Match, consent and introduction authorizations stay in Homes. | `../../whatsapp/neo-homes/test/homes-conversation.test.ts`, **connection rejects changed participant or route**. |
| [Homes WhatsApp renter](../../whatsapp/neo-homes/src/homes-renter-conversation.ts) | Use the dispatcher proof and current participant. The dispatcher may provision on the existing verified first-contact support/human and private property check/inspect intents. Saved homes, media, visits and other existing-account actions are resolve-only. | Create the support or private property-check request under the new Homes participant. Keep staff work and renter records in Homes. | `../../whatsapp/neo-homes/test/homes-conversation.test.ts`, **first verified support request creates a participant and queues support**, **first verified private property check creates a participant and queues review**, and **renter actions cannot resolve another participant**. |
| Homes Mobile challenge, profile and overview | Consumed challenge plus server-owned route can provision and issue a session in the same transaction. Active sessions resolve only their bound participant and user FK. A live legacy session with an unlinked participant stays domain-only while that participant is active, with no shared profile write or staff access. | Existing Homes admission, profile write limits and overview filters still apply. | `test/homes-mobile-auth.test.ts`, **verified mobile sign-in provisions once and existing linked and unlinked sessions cannot change owner**. |
| Homes Mobile listing-owner helper | Require session participant ID and tenant first, load that active participant by ID, then compare the stored phone and route. Reject missing or mismatched scope before any participant creation or lookup by submitted phone. Resolve-only. | Listing owner and draft selection stay in Homes. | `test/homes-mobile-listings.test.ts`, **missing or mismatched listing session binding creates no participant**. |
| Homes staff routes and mover rewards | Ordinary session plus explicit staff proof for its linked user, participant, tenant and route as below. Resolve-only. | Staff moderation and reward operations retain their own roles and scope. | `test/homes-mobile-staff-operations-http.test.ts`, **staff routes reject wrong admin owner**, **staff routes reject wrong Homes tenant**, and **staff credential transport, expiry and revocation**. `test/homes-distance-reward-api.test.ts`, **mover reward inner guard rejects wrong admin owner** and **mover reward inner guard rejects wrong Homes tenant**. |

**Guest checkout.** The current order-access challenge assumes an existing order. Reuse its verified WhatsApp delivery and one-time challenge pattern for a pre-order intent. The first public submission may stage a bounded pending intent and request proof, without querying `users`. Bind the proof to the browser, first-party Commerce route, verified phone, exact action and immutable product variant or deal and reviewed input digest. The proof is short-lived and consumed once under the identity lock. Only then call the resolver and continue through the original domain rules. All three service paths require this server-generated proof, including direct and mock callers. Verify that no query of `users`, user mutation, order, address, payment or join occurs before proof. Keep the order-access challenge order-scoped.

**Homes staff transport.** Staff begin from an ordinary Homes session, which stages a short-lived, one-use handoff bound to its participant, user, tenant, route and session. Open the existing admin step-up flow in a browser. Approve the staged handoff on a CSRF-protected `/admin` POST after recent successful step-up. Read the live admin session from the path-scoped cookie and require `admin_sessions.user_id` to equal the user's ID in the handoff and the current Homes link before approving. Return no admin cookie or credential through links. The original Homes client redeems server-side approval once with its Homes session and a one-time verifier retained by that client. On redemption, reload the approved admin session by its stored ID and require the same user equality plus the exact live Homes tenant, route and session. Native sends the resulting short-lived staff credential in `X-Neo-Homes-Staff-Proof` alongside its Homes Bearer token. Web receives a separate HttpOnly, Secure, SameSite cookie scoped to Homes API routes. Store only the staff credential hash and the originating admin session ID and expiry. At the write boundary, both `requireStaffSession` and `requireRewardStaff` use the same verifier. Require the live `admin_sessions.user_id`, the approved handoff user and the current Homes FK to be equal. Also require the exact Homes tenant, route and session, current role, and unexpired, unrevoked admin and Homes credentials. Erasure or revocation invalidates the handoff and derived proof. Test transport in the actual native client and browser, and test wrong owner at both approval and redemption in addition to the four separate guard cases above.

**Mover reward inner guard tests.** Start each case with valid route proof and verify the outer `requireStaffSession` succeeds. At the server-only handoff between route transport and the real mover reward domain call, change only the verified proof's stored admin owner in one case and only its stored Homes tenant in the other. Keep the request and staff scope tenant aligned so the wrapper's tenant check passes. Record that the real `requireRewardStaff` verifier was reached and refused each case before the protected reward lookup or any mutation. Compare reward rows, events and journal entries against the pre-call snapshot and use unchanged proof as the successful control.

### 2.5 Plan coverage checks

| Check | Owners and implementation requirement |
| --- | --- |
| Architecture reuse | Extend [shared identity](../../platform/neo-api/src/shared/identity.ts), [phone normalization](../../platform/neo-api/src/shared/phone.ts), [route verification](../../platform/neo-api/src/shared/whatsapp-routing.ts), and the [database transaction API](../../platform/neo-api/src/shared/db.ts). Keep channel presentation at the edge and transaction ownership in the platform. |
| Storage consumers | Apply the named decisions in section 2.4. Direct Homes queries for matching, connections, visits, photos, workplaces, access passes and inspections can keep operating on their verified tenant-scoped domain IDs. They may not create or rebind an identity as a side effect. |
| Version compatibility | Keep existing IDs and ordinary session token format and fields. Test prior mobile behavior and existing active Commerce/Homes sessions on the new server. Guest checkout now requires proof, and staff actions require the additional credential. Do not run old identity writers during cutover. |
| Parallel-path parity | Mobile and WhatsApp confirm through their own channel proof and invoke the same [Homes erasure service](../../platform/neo-api/src/homes/homes-privacy.ts). Canonical [privacy fulfilment](../../platform/neo-api/src/shared/privacy-fulfilment.ts) obtains the stable Homes link under the same lock. |
| External effects and stop actions | Use existing delivery and media-cleanup queues. Check proof, grant, route and subject again at dispatch or worker resume. Invalidate unclaimed work during erasure. Prevent retries of erased targets and leave any already submitted or uncertain provider outcome to existing reconciliation. Provider callbacks must never restore deleted state or create an owner. |
| Approval and stop conditions | Require a confirmed subject for erasure, current scope for every staff action, and a verified owner for any callback or job. Keep legal holds, consent, digest-bound actions and existing route flags. Stop for a conflicting migration number, unclassified personal data in immutable history, or a caller that cannot supply trusted context without a new product decision. |

### 2.6 Erasure inventory

**WhatsApp confirmation.** Add an explicit Homes account-information deletion branch in [the Homes dispatcher](../../whatsapp/neo-homes/src/homes-conversation.ts) ahead of general listing and search routing. A verified sender with an existing bound participant can open a Homes privacy request. Use the confirmation service to bind an expiring, one-time action to its exact tenant, route, conversation, participant and request digest. Show the scope and retained facts before confirmation. Only the same verified actor can confirm. Consume the proof, erase and set the completed result in one transaction. Duplicate, expired, stale or foreign proof must not erase anything or provision a participant. The existing delete-search action remains on the subscription confirmation path and never invokes account erasure. Test these as **confirmed Homes account erasure**, **stale or foreign account-erasure proof**, **channel rollback keeps proof and records consistent**, and **search deletion leaves the account intact** in `../../whatsapp/neo-homes/test/homes-conversation.test.ts`.

**Repeat erasure.** Set the Homes tombstone once to `deleted:participant:<existing Homes participant ID>`. The participant primary key makes this unique per account and stable on retry. The marker contains no phone or phone hash, and a new account for the same verified number receives a distinct marker on erasure. Continue treating all legacy `deleted:` markers as erased, including the former tenant/phone hashes, without rewriting them.

**Introductions.** Keep completed introduction and match facts for audit. Add a disclosure revocation timestamp for the introduction in migration 172. In erasure, mark both directions unavailable, expire both consent grants using the existing consent status, and sanitize legacy introduction outbox payloads containing either phone, including sent/reconciling records and copied response fields subject to retention. Cancel pending/retry work in the same transaction while retaining command IDs, attempt history and reconciliation state. New introduction jobs store introduction and recipient IDs plus route, without contact values. For already claimed work, reload the current command and both participant/consent bindings before dispatch. Serialize provider admission with erasure under the same introduction lock, taken after any identity locks or as a sole lock. If cancellation encounters a send already in flight, retain the existing attempt state for reconciliation without retrying disclosure.

**Late introduction settlement.** Keep a non-personal introduction discriminator on the durable command after erasure. At the settlement write boundary, classify using the stored command and allowlist only non-personal delivery fields for success, failure and reconciliation. Retain status, timestamps and an opaque receipt reference or digest where required. Do not store raw provider bodies, reflected contact or location, message text or free-form provider errors in `response_json`, error details or lifecycle records. Recheck revocation before retry and never resend a revoked introduction. In `test/durable-queue.test.ts`, **late introduction success cannot restore erased phone** and **late introduction failure cannot restore erased phone** admit a send with a deferred mock provider, commit erasure while it is in flight, then release a response or error containing the synthetic phone. Verify the newly settled outbox and its events retain allowed delivery facts, contain no synthetic phone and do not retry delivery.

Replace the WhatsApp introduction notification text with a neutral prompt to open the private connection. Resolve only the recipient telephone as transport routing data at send time. Push and WhatsApp notification content and their links carry no contacts or exact coordinates. An authenticated connection view may disclose the permitted contact only while both active participants remain consented for that introduction, the owner has left sharing enabled, and disclosure is unrevoked. Apply that check to the WhatsApp connection retrieval and the mobile connection/listing views. Public projections never expose contacts or exact coordinates. A previously delivered message cannot be recalled by erasure. Test **mutual consent gates private contact**, **erasure before dispatch suppresses both jobs**, and **notification and public projections contain no contact or exact coordinates** in `test/homes-matching.test.ts` and `test/homes-mobile-connections.test.ts`.

Reconcile this inventory against migrations 091–116, current read/write callers, and any later grant or handoff tables used by this issue. Record an explicit disposition for every table, including columns copied to outbox payloads, event metadata, or retained JSON. Use row ownership and tenant predicates for all changes.

| Records | Disposition |
| --- | --- |
| 091 and 097. Mobile challenges, sessions and session events, all push registrations, notification preferences, notifications and deliveries | Delete credentials and copied personal data. Respect session-event cascades and delivery dependencies. Suppress pending effects before physical cleanup. Preserve only non-identifying evidence required by retention. |
| 097. Listing report evidence, privacy settings and requests; 093 mobile listing profiles | Clear owned evidence, contact and personal listing fields. Keep report reason configuration and minimal privacy request evidence. Clear confirmation proof from completed requests. |
| 077 and 078. `homes_listings.conversation_identity` and `homes_search_subscriptions.conversation_identity` | Replace the phone-bearing conversation key on all retained rows owned by the erased participant in the verified tenant, including rows already withdrawn or deleted. Use an opaque per-row marker derived from the existing row ID. Retain row IDs and related business or audit facts. In `test/homes-mobile-privacy-notifications.test.ts`, **erased phone disappears from retained listing and search conversation keys** seeds a synthetic `routeId:phone` on active and terminal rows, verifies both fields lose the phone, checks unchanged row IDs and related audit records, and compares unrelated same-tenant and other-tenant rows to their original values. |
| 096. Inspection agents and slots, requests and bookings, events, evidence, reports, ratings, verification reviews and risk signals, identity checks, mutation results and photo cleanup | Revoke the erased actor's operational access, delete identity checks and personal evidence, enqueue owned-file cleanup, and retain non-PII history and records belonging to others. Review free text and event/result JSON. Do not delete unrelated inspections, listings or their participants. |
| 098 and 099. Access checkouts and events, approved testers and staff action events; launch controls and offer prices | Revoke access and clear verified subject data or unsafe copies while retaining required financial/audit facts. Keep policy and price records. |
| 101–103 and 110. Workplaces and changes, listing relationships, mover declarations, rewards and adjustments, payment and audit facts, rental cost drafts and reviews | Keep existing workplace and rental-draft cleanup. Clear personal data from owned narrative, evidence and contact fields. Keep non-personal policy, fee definitions and required financial evidence. |
| 111–112. Applications, provider preferences, offers, payment destinations, arrangements, payment attempts and bank events | Clear identifiable application, preference, offer and access-note fields. Remove usable bank details and preserve only a sanitized destination if its bank-event foreign key requires it. Retain quote, amount, version, history and ledger facts. Permit only fixed monotonic PII redaction on offer history when the erased scope is proven. Keep ordinary update and delete protections. |
| 116. Profile photos; existing Homes grants, pending confirmations, handoffs, and provider work | Keep durable media-cleanup instructions for owned files. Revoke grants and proof, cancel or suppress pending work, and verify all derived credentials fail closed. |

### 2.7 Acceptance checks

| Design scenario | Primary empirical check |
| --- | --- |
| 1. Populated migration | **Populated backfill preserves stable IDs, rejects unsafe rows, and converges when repeated**, in `test/canonical-participant-migration.test.ts` using `test/canonical-participant-fixture.ts`. Apply through 171, seed all six baseline states and malformed, alias and tenant collision cases, then apply 172. Record measured counts and ID equality for users, participants, business data and old sessions. Run the same backfill statements twice, then check that a second migration-runner invocation is a no-op. |
| 2. Concurrent channels | `test/canonical-participant.test.ts` uses independent connections to one schema with verified Homes Mobile and WhatsApp callers. Verify one canonical record and unchanged subsequent Commerce/web identity. Change `whatsapp/neo-homes/test/homes-conversation.test.ts` to assert zero Commerce carts/orders/merchants. |
| 3. Context and resumption | The canonical suite exercises verified sender, callback and resumed job with the same stored owner, and denial of forwarded, foreign, closed, or stale proof. Check refused calls produce no rows or grants. Test a synthetic changed first-party set without changing resolver code or schema. |
| 4. Staff separation | Homes mobile auth and staff HTTP tests cover ordinary session use, denial of staff mutations with an ordinary token despite admin roles, explicit current admin proof for the same owner, and expired, revoked or mismatched admin credentials. |
| 5. Erasure reach | Homes privacy and canonical fulfilment suites seed personal data, both subjects in an inspection, immutable audit facts, active/retired devices, valid and pending credentials. Race credential issuance and dispatch against erasure, inject a transaction failure, and examine retained rows. Use a protected endpoint that normally succeeds, then assert `401` with the old token. The optional session-status endpoint returns a signed-out response by contract and is not the `401` oracle. In `test/homes-mobile-privacy-notifications.test.ts`, **erase, re-enrol the same verified number, and erase again** asserts two different stable markers, no restored linkage or old grants, and `401` for both former tokens after their respective erasures. Include a separate fixture proving a legacy marker remains erased and untouched. |
| 6. Audit and regression | Check redacted lifecycle and audit events against synthetic identifiers. Run complete backend CI and both mobile test formats. Capture real screenshots if staff sign-in or availability indicators visibly change. |

Use Node 24.16.0 and a fresh disposable PostgreSQL 17 database named `neo_test_0088` on loopback port 5549. Create it on that isolated instance before using the commands below. Set `NEO_TEST_POSTGRES_URL` using the local test credentials without logging them. The migration CLI reads `POSTGRES_DATABASE_URL` first, then `DATABASE_URL`, so pass the validated URL explicitly for that command. Inspect package scripts before execution.

```sh
set -eu
cd platform/neo-api
: "${NEO_TEST_POSTGRES_URL:?Set the URL for neo_test_0088 on loopback port 5549}"
export NEO_TEST_POSTGRES_URL
node -e '
  if (process.versions.node !== "24.16.0") process.exit(1);
  const url = new URL(process.env.NEO_TEST_POSTGRES_URL);
  if (!["postgres:", "postgresql:"].includes(url.protocol) ||
      url.hostname !== "127.0.0.1" || url.port !== "5549" ||
      url.pathname !== "/neo_test_0088" || url.search || url.hash) process.exit(1);
'
test "$(psql "$NEO_TEST_POSTGRES_URL" -X -At -v ON_ERROR_STOP=1 \
  -c "SELECT current_database() || '|' || (current_setting('server_version_num')::int / 10000)")" = "neo_test_0088|17"
# CLI smoke test on the disposable database. The populated fixture uses a separate test schema.
POSTGRES_DATABASE_URL="$NEO_TEST_POSTGRES_URL" DATABASE_URL="$NEO_TEST_POSTGRES_URL" \
  npm run db:migrate:postgres
npm run typecheck
npm run docs:check
node --test --test-concurrency=1 --import tsx --test-reporter=spec \
  test/canonical-participant-migration.test.ts test/canonical-participant.test.ts \
  test/identity.test.ts test/commerce.test.ts test/web.test.ts test/nin-verification.test.ts \
  test/merchant-system-connectors.test.ts test/neo-programme-review-answers.test.ts \
  test/durable-queue.test.ts test/homes-distance-reward-api.test.ts \
  test/homes-mobile-auth.test.ts test/homes-mobile-auth-delivery.test.ts \
  test/homes-mobile-staff-operations-http.test.ts test/homes-mobile-staff-inspections.test.ts \
  test/homes-mobile-listings.test.ts test/homes-matching.test.ts test/homes-mobile-connections.test.ts \
  test/homes-mobile-privacy-notifications.test.ts test/homes-mobile-inspection-trust*.test.ts \
  test/privacy-fulfilment.test.ts test/privacy-channel-adapter.test.ts \
  ../../whatsapp/neo-homes/test/homes-conversation.test.ts \
  ../../whatsapp/neo-homes/test/homes-listing-intake.test.ts \
  ../../whatsapp/neo-commerce/test/buyer-checkout-flow.test.ts
git diff --check
```

Run every added test. Use exact-head CI for full `npm test` and WhatsApp Lab coverage. Keep the added checks inside the [existing PostgreSQL CI job](../../.github/workflows/ci.yml), which normally takes about 72 minutes and has a 90-minute timeout. Apply the pre-172 migration set once for the populated fixture, and reuse that isolated schema for the before/after and repeat checks. Reuse suite fixtures for the race cases. Record new suite times and the exact-head job duration. Keep one full job run and address any material increase before merge. Run the issue's environment and baseline benchmark checks with local mock configuration, and the dependency audit without changing the lockfile. For the auth contract consumed by Homes Mobile, run `tsc --noEmit`, `expo lint`, and `node --test --test-concurrency=1 tests/homes-*.test.mjs tests/homes-*.test.cjs` from `mobile/neo-homes`, using the installed workspace binaries.

### 2.8 Security and privacy guardrails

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
- **Public capability, dependencies and providers:** No new claims, dependencies or providers. Document the verified checkout step and staff proof in the affected route contracts.

## 5. Phases

| Step | What | Depends on | Done when |
| --- | --- | --- | --- |
| A | Migration, identity wiring, staff proof and erasure in one draft implementation PR | Merged design and engineering plan on `programme/neo-core` | Targeted checks, PostgreSQL migration/erasure evidence, mobile checks, full CI and clean independent high-risk review |

**Phase A** (`ab/feat-0088-canonical-participant`)

- **Read:** Design sections 3–4, this plan's storage and erasure inventories, the newest migration and all changed callers on the confirmed programme head. Capture existing behavior before edits.
- **Change:** Build migration and fixture first. Wire verified actors and read-only callbacks. Bind issuance, staff authorization, and erasure before exposing links. Update the Homes domain-isolation test and required lifecycle documentation.
- **Done when:** Section 2.7 checks pass on the final candidate and the seven-lens review closes all blocking and must-fix findings. Use `Closes #88` in the final draft against `programme/neo-core`. Keep the validated data and evidence out of production until separately authorized.
- **Stop and ask if:** A second migration is needed, the trusted bindings described here cannot be established, an immutable record cannot be safely sanitized, or the implementation needs a user-facing change beyond this plan.

## 6. Migration and compatibility

**Eligibility shared by SQL and runtime**

1. An exact stored canonical candidate must match strict E.164 syntax `^\+[1-9][0-9]{1,14}$`. Homes additionally requires `+234` followed by `[789][0-9]{9}`, matching its supported numbering rule. Accept verified incoming Nigerian local and international presentation forms only after explicit lexical validation and normalization. Recognize legacy aliases for collision detection by removing only ASCII spaces, parentheses and hyphens and recognizing the local, trunk-zero, bare country-code or `+234` spellings. Do not silently strip letters, extensions or punctuation from malformed data. SQL and TypeScript run the same fixture table of input, canonical value and eligibility decisions.
2. Read the explicit first-party eligibility set, seeded for the approved `neo` and `neo-homes` boundaries. Exclude records marked inactive, suspended or erased. Exclude `deleted:` markers before parsing, including Homes hashed markers and Commerce privacy-request markers. A known conflicting claim or prior disputed ownership blocks automatic resolution. An old tombstone with no provable link does not identify a current phone holder. A newly verified holder can gain a fresh identity only when no active binding or known conflict exists.
3. For exactly one eligible Homes row and exactly one active user with the same exact canonical phone and no competing alias or contradictory binding, fill only the null foreign key. If the single eligible Homes row has no canonical user, alias, inactive owner or conflicting link, provision one minimal active user with no staff or merchant role and link it. Commerce-only rows remain as they are. An alias-only user, a canonical value with any competing alias, duplicate first-party Homes candidates, and malformed or out-of-scope rows stay unlinked. Do not rewrite raw phones, select a winner by age, or let the live resolver create a parallel record for these exclusions. Existing unrelated tenants keep their domain ownership and gain no canonical link. Repeat checks must return the same links and IDs.

**Cutover sequence**

1. Validate the fixture, take the rollout evidence snapshot, pause old identity/auth writers, and drain in-flight writes. Include Commerce WhatsApp onboarding and resume, Homes WhatsApp and Mobile sign-in/profile/listing entry, Commerce guest checkout and authenticated web issuance, privacy handlers, Flow/callback and seller-identity workers, and Homes introduction and credential-delivery workers. Keep authenticated read paths open only when they cannot grant new exposure.
2. Apply additive migration 172 and run its backfill once through the existing PostgreSQL runner. Keep the paused paths out while verifying exact eligible counts, retained IDs and existing session compatibility. Do not combine with another schema migration.
3. Deploy and verify the new resolvers, staff scope, credential revocation and dispatch checks before resuming those paths. Only the new writers resume. Keep nullable links for previous binaries and leave the migration in place on image rollback.

## 7. Documentation

Update [Homes and Commerce boundaries](../SEPARATION.md) and the [operations handbook](../handbook/06-reliability-safety-operations.md) with the resolver, SIM reassignment, verified public checkout, explicit staff sign-in and erased-data retention rules. Document any new scoped credential endpoints and update the affected help text. Use existing public capability claims and ordinary session fields. Add the synthetic fixture to the existing test workflow and record results in the implementation PR.

## 8. Rollback

- Before reverting the image, pause all writers and workers named in section 6. Keep guest checkout/join, Homes staff and mover-reward operations, linked profile writes, Homes and canonical account erasure, and contact-bearing introduction delivery or projections paused on the old image. Keep Flow, seller identity verification, auth and resume paths paused wherever the old image cannot enforce the stored owner and route. Reconcile claimed or uncertain effects without resending them.
- Retain migration 172 and all completed erasures. Verify the previous image against the fixture with these paths disabled. Resume a paused path only on a release that passes the identity, erasure and disclosure checks.
