# DESIGN-SPEC-0088: Canonical Neo participant identity and Homes erasure

**One-line summary:** Give a verified Neo customer one canonical identity across Homes and Commerce, revoke access on erasure, and clear Homes personal data while retaining required business history.
**Tracking issue:** [#88](https://github.com/r-scheele/Neo/issues/88)
**Workflow path:** `design-eng-implement`
**Surfaces affected:** `platform/neo-api`, `whatsapp/neo-commerce`, `whatsapp/neo-homes`, `mobile/neo-homes`, authenticated web
**Public-claims impact:** `none`

## 1. Problem and current state

Commerce identifies a customer by a globally unique `users.phone_number`. Homes identifies the same customer independently by `homes_participants(tenant_id, canonical_phone)`. Homes Mobile creates a Commerce user only when saving a profile and looks up Commerce admin roles by phone when reading a Homes session. A Homes sign-in can therefore grant staff access through a row it did not authenticate as staff.

Both Homes channels use the shared [Homes deletion service](../../platform/neo-api/src/homes/homes-privacy.ts). The mobile confirmation path also revokes push registrations, but that does not erase the registrations' stored data or cover WhatsApp-initiated deletion. The shared service pseudonymizes the Homes phone without clearing old mobile credentials or the later inspection and identity records. The assigned programme base is `4d87e1c46e348798fb8720afda84d7da44a3207c`.

## 2. Scope and non-goals

### In scope

- One canonical customer ID in `users`, with an additive link from the existing Homes participant. Use verified channel context for first contact, authenticated web and mobile, approved callbacks, and resumed work.
- Deterministic PostgreSQL backfill and isolated, reviewable exceptions. Prove preservation of existing records and active sessions in populated fixtures.
- Separate Homes participant sign-in from staff authority. Share the erasure transaction across Homes WhatsApp and mobile and use it from canonical account erasure where the verified link exists.
- Test that a Homes conversation creates zero Commerce carts, orders, and merchants. Creating a canonical user is expected.

### Out of scope

- One-number routing and the shared turn orchestrator belong to [#87](https://github.com/r-scheele/Neo/issues/87) and [#94](https://github.com/r-scheele/Neo/issues/94). Web/PWA linking UI belongs to [#122](https://github.com/r-scheele/Neo/issues/122). Exception adjudication and repair tooling belong to [#533](https://github.com/r-scheele/Neo/issues/533).
- Homes and Commerce keep their own orders, listings, searches, consent and authorization. Workspace memberships and entitlements are outside the identity merge.

### Gates

1. Merge this design on `programme/neo-core`, then review and merge a separate engineering plan before starting implementation.
2. Verify migration 172 and its backfill on PostgreSQL 17 at port 5549 using a checked-in fixture script that generates scrubbed, synthetic data for every class in section 4, scenario 1. Then apply the migration to the staging database before any production promotion.

### Preserved behaviors

An existing active Homes session retains its Homes participant ID, and a Commerce chat retains its user and session IDs. Existing authenticated seller, creator, and administrator journeys retain their own checks. Homes HTTP session fields remain compatible with current clients. Search deletion remains narrower than account-information deletion.

## 3. Design

### 3.1 Overview and flow

A customer who signs in to Homes and later contacts Commerce uses the same canonical user ID. The resolver takes the phone and route or scope already verified by the server. Commerce and Homes then authorize their own data and actions.

```mermaid
flowchart LR
    WA["Verified WhatsApp sender and route"] --> Resolve
    Login["Verified mobile or web sign-in"] --> Resolve
    Resume["Verified callback or stored job context"] --> Resolve
    Resolve["Resolve canonical participant"] --> User["Canonical users ID"]
    Resolve --> Deny["Reject unverified or out-of-scope claims"]
    User --> Commerce["Commerce authorization"]
    User --> Homes["Linked Homes participant and Homes authorization"]
    Staff["Explicit staff session"] --> Homes
```

### 3.2 Components, channels, and interfaces

- `resolveCanonicalParticipant` belongs in [shared identity](../../platform/neo-api/src/shared/identity.ts). Use the existing route and auth authorities for proof. Serialize by canonical phone in the database and use the unique phone constraint with conflict handling. Resolve and link in a single transaction, and recheck the winner after any conflict. Only verified first contact or verified sign-in can provision identity. Callback and worker resolution require the verified route, origin and previously bound owner, and cannot provision or transfer ownership.
- Scope the link to Neo's first-party customer identity. The legacy Commerce route identifies itself as `neo`, and the current first-party Homes tenant is `neo-homes`. Use those existing server-owned boundaries. Other Homes tenants keep their own domain records and gain no link or Commerce authority. Route, handoff, session and job ownership checks still use their exact tenant and verified subject. Neither a supplied ID nor knowledge of a canonical ID establishes ownership.
- Use the resolver in Commerce WhatsApp onboarding and owner re-resolution, Homes WhatsApp participant access, verified Homes Mobile challenge consumption and session checks, and verified web identity paths. An unauthenticated web form may request a challenge, but cannot obtain an existing user's protected profile, ownership or credentials. Keep distinct seller, creator and admin eligibility checks in place.
- Homes Mobile profile reads and writes use the linked identity instead of creating a Commerce user or joining by raw phone during a profile edit. Separate ordinary Homes session authorization from requests using the existing explicit admin sign-in ceremony. The staff action must also check the current privilege and the correct canonical owner and tenant. Ordinary Homes tokens remain usable for ordinary Homes activity.

### 3.3 Data model and migration

- Add a nullable `homes_participants.user_id` foreign key to `users(id)` and an index enforcing one linked Homes record per canonical user in the first-party scope. Preserve original IDs, foreign keys, domain records and timestamps. Migration 172 is the only allocated migration. Existing code can ignore the added columns.
- Link only eligible records in the first-party scope whose canonical phone has one unambiguous active owner. Compare valid E.164 values and detect aliases that could collide before linking or provisioning. Preserve Commerce-only users. Give eligible Homes-only rows a minimal canonical user under the unique phone constraint, with no staff or merchant entitlements. Link eligible overlap to the existing user ID. Leave pseudonyms, deleted or suspended owners, malformed phones, and ambiguous ownership unlinked. The live resolver must honor the same exclusion rules and must not quietly create another user for an excluded claim.
- Treat erasure and suspension as durable lifecycle state. Preserve the existing erased-phone markers and any authoritative restrictions. If the existing records lack an authoritative identity suspension state, add the minimum state to the canonical user rather than deriving it from roles or creating another identity table. Keep reviewed repair and reassignment out of automatic backfill.
- Keep one transaction for Homes revocation, PII clearance, lifecycle changes and auditing. Delete Homes mobile sessions and their dependent events, pending and consumed challenges for the scoped phone, and push registrations including revoked or replaced rows. Clear mobile delivery targets and stop pending grants, handoffs and effects before they can be reused. Delete identity-check PII and clear inspection data in applications, arrangements, destinations, offers and related records. Preserve foreign keys, required audit IDs and financial facts. Inspection destination rows referenced by immutable bank events can remain as cleared, unusable records. Preserve immutable offer status history, amounts, versions and other non-personal terms. Inspect free-text copies for PII and allow only narrowly authorized, irreversible clearing of PII fields. Never turn off the audit triggers for application deletion.
- On Homes-only deletion, unlink and pseudonymize the Homes participant while preserving distinct Commerce records. A canonical account-erasure request uses the verified link to reach both domains. Capture that link before pseudonymization. Neither request can use a matching phone to erase someone else's records. Keep legal retention and media-cleanup rules in the owning services.

### 3.4 Security, privacy, and trust boundaries

- Lock erasure and credential issuance against the same identity. Revalidate proof and current ownership at the write boundary so an in-flight verification cannot recreate an old session or grant after erasure. On subsequent requests, the old mobile Bearer token must receive `401`. Any failed erasure step rolls back the transaction.
- A signed inbound event, code or one-time link shows current possession of a number. A reported number change, disputed or recycled SIM, suspended identity, or stale handoff cannot restore an older account. Block automatic relinking in those cases and require reviewed continuity proof independent of the new SIM before restoration. An ordinary possession check cannot detect unreported reassignment. Staff, seller entitlement and sensitive recovery must continue through their explicit checks. Fresh enrolment after erasure cannot recover the prior account, old handoffs or authority.
- Signed webhook validation, confirmed sensitive actions, private media and mutual contact-sharing consent remain at their existing boundaries. Record `canonical_participant_id` in applicable auth, lifecycle and deletion events. Keep raw phones, credentials, bank data and PII out of new audit and telemetry fields.

### 3.5 Environments, feature flags, and provider boundaries

Local verification uses mock providers and isolated PostgreSQL 17 on port 5549. Preserve current environment, route and feature gates. This issue adds no real provider calls or public exposure. Staging verifies the migration, rollback compatibility and revoked access before promotion is considered.

## 4. Acceptance scenarios

1. Given Commerce-only, Homes-only, active overlap, deleted Homes and deleted or suspended Commerce fixtures, apply migration 172 and rerun its backfill. Verify exact IDs, no duplicate canonical users, and unchanged old session and business records. Include malformed, aliased and cross-tenant collision fixtures. Use real PostgreSQL.
2. Given simultaneous first contact via Homes Mobile and WhatsApp, both complete with one canonical user and a single Homes link. A later verified Commerce or web entry resolves that user. The Homes WhatsApp journey creates zero Commerce carts, orders and merchants. Use PostgreSQL and channel tests.
3. Given a verified actor with a callback or resumed job, the same route and owner still resolve. Forwarded proof, supplied owner IDs, mismatched tenant or route, changed linkage, and deleted or suspended owners grant no access and write no identity. Use request and worker-boundary tests.
4. Given a Homes session for a user with admin roles, the ordinary token can use regular Homes endpoints and cannot run staff actions. Explicit admin authentication for the same owner with current privilege succeeds. Expired, revoked or foreign staff credentials fail. Use HTTP tests.
5. Given identifiable rows and pending work across the Homes erasure inventory, either confirmed Homes entry point clears or pseudonymizes them in one transaction. The old token returns `401`, outstanding proof cannot restart the session, immutable non-PII facts and another tenant's records survive, and an induced failure leaves the prior state intact. Verify canonical erasure reaches the linked Homes records. Use PostgreSQL and HTTP tests.
6. Given synthetic data, verify auth, erasure and lifecycle records use opaque canonical IDs without including the synthetic phone or credentials in new telemetry. Run the full backend PostgreSQL checks and the existing mobile checks, including both auth `.cjs` suites.

## 5. Unknowns proved

| Assumption | Source inspection | Result |
| --- | --- | --- |
| The two identity keys have the same scope | [Commerce schema](../../platform/neo-api/db/migrations/001_identity_core.sql), [Homes schema](../../platform/neo-api/db/migrations/077_homes_supply.sql), [route resolver](../../platform/neo-api/src/shared/whatsapp-routing.ts), [Homes authentication](../../platform/neo-api/src/homes/homes-mobile-auth.ts) | Commerce phones are globally unique. Homes phones are tenant-scoped. The current first-party route keys differ. |
| A protected Homes session already requires explicit staff sign-in | [Homes session projection](../../platform/neo-api/src/homes/homes-mobile-auth.ts), [admin auth](../../platform/neo-api/src/commerce/admin-auth.ts) | Homes reads staff roles by phone. The web administrator has a separate challenge and session. |
| Inspection bank destinations can simply be deleted alongside offers | [Inspection schema](../../platform/neo-api/db/migrations/111_homes_inspection_offers.sql), [immutability rules](../../platform/neo-api/db/migrations/112_homes_inspection_offer_alerts.sql) | Bank events reference their destinations. Offer terms and bank events are protected by triggers. |
| Erasure can be fixed only in the mobile handler | [Shared Homes deletion](../../platform/neo-api/src/homes/homes-privacy.ts), [mobile confirmation](../../platform/neo-api/src/homes/mobile-privacy-notifications/privacy.ts), [canonical privacy fulfilment](../../platform/neo-api/src/shared/privacy-fulfilment.ts) | Mobile revokes push registrations. Shared and canonical paths must apply the same Homes data and credential policy. |

## 6. Architecture and contract references

- [Separation](../SEPARATION.md) keeps domains in the platform and channels at the edge.
- [Message lifecycle](../handbook/03-message-lifecycle.md) binds durable receipt to the verified route before execution.
- [Reliability and safety](../handbook/06-reliability-safety-operations.md) defines step-up and erasure boundaries.
- [Neo Core execution order](../neo-core/EXECUTION-ORDER.md) and [engineering workflow](../ENGINEERING_WORKFLOW.md) define integration and independent review.

## 7. Alternatives considered

| Option | Reason to reject |
| --- | --- |
| Merge the two domain data models | Changes domain ownership, historical IDs and foreign keys without helping resolve verified identity. |
| Look up by phone on every request | Restores the existing privilege coupling and cannot distinguish a stored link from a disputed number claim. |
| Drop inspection history during erasure | Removes financial and operational evidence and conflicts with immutable records. |

## 8. Trade-offs

First contact and erasure serialize by identity. Ambiguous records stay separated until reviewed, which may limit automatic recognition for those users. A customer with staff duties performs explicit staff sign-in in addition to ordinary Homes sign-in.

## 9. Rollout and rollback

- **Rollout.** Use the checked-in synthetic fixture on PostgreSQL 17 at port 5549 to verify migration 172, report backfill counts for every class in section 4, scenario 1, and verify existing credentials. Apply the additive migration to staging before app changes and before any production promotion. Check that old credentials fail after erasure and that retained history stays immutable.
- **Rollback.** Leave additive schema and cleared data in place. Rolling back the image must not restore credentials, removed PII or cleared grants. Pause affected entry points if the previous image would reintroduce unsafe authorization, then use a forward fix.

## 10. Success metrics

The populated fixture has one canonical ID per eligible first-party number, zero unsafe links and zero active credentials for each erased subject. Independent review and CI verify the exact candidate.

## 11. Future work

Reviewed repairs for quarantined records belong to [#533](https://github.com/r-scheele/Neo/issues/533). Unified routing and the shared turn orchestrator use this verified identity contract without changing its ownership rules.
