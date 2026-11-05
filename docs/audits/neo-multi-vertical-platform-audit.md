# Neo multi-vertical platform audit

Date: 3 August 2026
Status: architecture assessment complete; MV-01 through MV-07 completed locally; real Homes route, protected qualification evidence, certification, deployment, and activation remain absent
Scope: repository source, migrations, tests, local configuration, deployment model, the supplied multi-vertical brief, and the [Neo Homes product strategy](../NEO_HOMES_PRODUCT_STRATEGY.md)

## 1. Executive decision

Neo should remain a TypeScript modular monolith in one repository for now.

The existing `src/platform/` extraction is real and should be extended, not replaced. It already provides versioned domain contracts, typed tools, policy, state, confirmations, persistence, queues, replay, responses, telemetry, and a composition root. Commerce is already wrapped as the first registered domain.

At the start of the audit, the missing boundary was earlier in the request lifecycle: the WhatsApp transport discarded the receiving WhatsApp Business Account and phone-number ID, and durable receipt defaulted every message to `commerce`. The implemented local boundary now selects Commerce or Homes from the exact signed receiving route and fails closed before durable receipt when that route is unknown, conflicting, disabled, or incomplete.

The first safe change was therefore:

1. Preserve the receiving WABA and phone-number ID during webhook normalization.
2. Resolve that exact address through a configuration-driven route registry before durable receipt.
3. Bind the selected tenant, domain, environment, and versioned contracts to the inbox event.
4. Keep the existing Commerce route as the backwards-compatible default configuration.
5. Add a Homes registration, then grow it through isolated MV-03–MV-07 business slices without adding Homes rules to Core or Commerce.

This is smaller and safer than reorganising 67,000 lines into packages before the runtime boundary is real.

## 2. Audit method and evidence limits

The audit used current source and tests as authority. The existing Graphify index was used only for broad orientation because its own reflection record marks current conversation and provider paths as stale. Exact findings below come from direct source, import, migration, and test inspection.

Pre-edit baseline:

- `npm run typecheck`: passed.
- Platform control-plane and provider-runtime tests: 15/15 passed.
- Repository inventory: 140 TypeScript source files, 100 test files, and 61 forward migrations.
- TypeScript source size: 67,467 lines.
- Existing untracked `.idea/`, DOCX, and `tmp/` files were present before this audit and are outside scope.

No provider call, deployment, WhatsApp message, commerce action, courier action, or money movement was run.

Post-edit local gate:

- environment validation, typecheck, documentation validation, and diff integrity passed;
- all 849 PostgreSQL tests passed with zero failures or skips;
- the deterministic assistant baseline passed 12/12 with zero unintended writes;
- the production dependency audit found zero vulnerabilities;
- no live model, Meta, payment, logistics, identity, storage, deployment, or money path ran.

## 3. Pre-change architecture assessment

### Entry points and runtime

| Concern | Current implementation | Assessment |
| --- | --- | --- |
| HTTP and process composition | `src/dev-server.ts` | One web/worker/all binary is appropriate at the current scale. |
| WhatsApp webhook | `POST /webhooks/whatsapp` in `src/dev-server.ts` | Signature verification and durable receipt are correct, but vertical selection is absent. |
| Durable worker | `src/durable-queue.ts` and `src/provider-runtime.ts` | Domain-bound inbox/outbox dispatch already exists and fails closed. |
| Platform composition | `src/platform/domain-module.ts` | Registered modules, duplicate rejection, unknown-domain rejection, and exact turn-version checks already exist. |
| Commerce registration | `src/commerce-conversation-domain.ts` | Commerce is already the first typed domain runtime. Do not wrap it again. |
| Persistence | PostgreSQL 17 through `src/db.ts` | One database remains the correct operational choice. |
| Deployment | One Node.js container with `web`, `worker`, or `all` roles | Supports later profile-based vertical deployments without adding services now. |

### Message and tool lifecycle

The current happy path is:

```text
Meta webhook
  -> HTTP signature verification
  -> WhatsApp payload normalization
  -> durable inbox receipt
  -> domain queue lookup
  -> Platform turn envelope
  -> Commerce module
  -> planner proposal
  -> deterministic policy and registered tools
  -> Commerce authorities and PostgreSQL
  -> durable outbox
  -> Meta response
```

Strong boundaries worth preserving:

- Structured planner output is normalized and unknown intents, tools, state paths, and semantic values are rejected.
- The model proposes meaning but cannot register or select arbitrary tools.
- Consequential actions use authorization, confirmation, idempotency, database, and provider-evidence boundaries.
- Queue events already carry tenant, domain, and contract versions.
- Platform Core boundary tests reject Commerce vocabulary and implementation imports.
- Replay, lifecycle telemetry, redaction, and evaluation contracts are versioned.

### Current coupling and maintainability risks

| Priority | Finding | Evidence | Decision |
| --- | --- | --- | --- |
| Critical | Receiving number identity is lost before durable receipt. | `WhatsAppInboundWebhookEvent` has no WABA/phone-number address; `receiveWhatsAppCallback` uses queue defaults. | Add exact channel-address routing before receipt. |
| High | Every inbound WhatsApp event defaults to Commerce. | `receiveInboxEvent` defaults `domain` to `commerce`; the runtime worker creates only the Commerce turn module. | Bind the resolved domain and contracts explicitly. |
| High | Same user phone would share one conversation ordering key across verticals. | Current `conversationKey` is only `fromPhoneNumber`. | Namespace the key by route identity. |
| High | `src/whatsapp.ts` is 14,609 lines and `src/web.ts` is 6,541 lines. | Direct line-count audit. | Continue one-route-at-a-time strangler extraction; do not rewrite either facade. |
| High | The conversation stack contains one 17-file import cycle. | Direct TypeScript import SCC audit. | Do not move files mechanically. New Homes code must not enter this cycle. |
| Medium | `src/finance/` means Commerce settlement, not the future Neo Finance product. | Current ledger/payment imports and handbook ownership map. | Treat it as Commerce-owned; relocate later only behind compatibility imports. |
| Medium | The runtime has one Meta provider configuration. | `META_WHATSAPP_PHONE_NUMBER_ID` selects the outbound Graph endpoint. | Route replies through the inbound phone ID; keep credentials deployment-scoped. |
| Low | Four source import cycles exist, including DB migration and identity/WhatsApp cycles. | Direct SCC audit. | Record and reduce only when a bounded change naturally reaches them. |

No evidence was found of an unvalidated model output directly invoking an arbitrary tool, or of weak duplicate protection in the existing Commerce provider path. Those are not reasons to rewrite working infrastructure.

## 4. Recommended repository strategy

### Decision

Use a modular monolith in the existing repository, with independently registered vertical modules and deployment profiles.

Do not create separate repositories or network services now.

### Options considered

| Option | Benefit | Cost | Decision now |
| --- | --- | --- | --- |
| Modular monolith in this repository | Keeps transactions, migrations, tests, and one operational model while enforcing code boundaries. | Requires import and contract discipline. | Recommended. |
| Multiple applications in a monorepo | Clear deploy entry points and vertical commands. | Premature while only Commerce is operational and Homes is a skeleton. | Add profiles later without moving all source now. |
| Shared packages plus separate services | Independent release cadence and scaling. | Network failure, version skew, distributed tracing, and duplicated operations. | Revisit after measured ownership or scaling pressure. |
| Fully separate repositories | Maximum Git isolation. | Harder atomic Core changes, contract testing, discovery, and coordinated releases. | Reject at current scale. |
| Hybrid | Core packages plus selected services. | Useful only after a real independently operated boundary appears. | Future option for regulated or differently scaled verticals. |

### What would change this decision

Move a vertical to a separate deployable service only when at least one is true:

- it has a separate team and release cadence;
- it needs materially different scaling or availability;
- regulation requires a separate data or network boundary;
- provider credentials or incident ownership must be isolated;
- the cost of coordinated monolith releases exceeds the cost of operating a service.

File size alone is not enough.

## 5. Target architecture

```mermaid
flowchart LR
    Meta["Meta WhatsApp webhook"] --> Verify["Shared signature and payload adapter"]
    Verify --> Address["WABA plus phone-number address"]
    Address --> Routes["Versioned channel route registry"]
    Routes --> Inbox[("Domain-bound durable inbox")]
    Inbox --> Root["Platform composition root"]

    Root --> Commerce["Commerce registration"]
    Root --> Homes["Homes registration"]
    Root --> Finance["Future Finance registration"]
    Root --> Health["Future Health registration"]

    Commerce --> CommerceData[("Commerce-owned data")]
    Homes --> HomesData[("Homes-owned data")]
    Finance --> FinanceData[("Finance-owned data")]
    Health --> HealthData[("Health-owned data")]

    Commerce --> Outbox[("Domain-bound outbox")]
    Homes --> Outbox
    Outbox --> RoutedSend["Reply through receiving number"]
    RoutedSend --> Meta
```

Dependency direction:

```text
host/channel -> Platform contracts <- vertical registration -> vertical authority
                                               |
                                               -> domain-owned persistence/provider meaning
```

Core must never import a vertical. The host composition root may import and register both.

## 6. Proposed folder structure

The target is incremental. Existing flat Commerce files stay where they are until a bounded route or authority is already changing.

```text
src/
  platform/
    channel-routing.ts
    domain-*.ts
  channels/
    whatsapp/                 # future strangler destination
  verticals/
    commerce/                 # future destination for current Commerce adapters
    homes/
      manifest.ts
      conversation.ts
      policy.ts
      tools.ts
      state.ts
      evaluation.ts
    finance/                  # boundary only when a product is defined
    health/                   # boundary only when a product is defined
  applications/
    runtime.ts                # future composition/profile entry point
  whatsapp.ts                 # retained compatibility facade
  provider-runtime.ts         # retained host/runtime composition
  commerce-conversation-*.ts  # retained during strangler migration
db/
  migrations/
test/
  platform-*.test.ts
  homes-*.test.ts
  cross-vertical-*.test.ts
```

Do not create a shared-utils package. A module moves to Platform only when its contract is stable and domain-neutral.

## 7. Core versus vertical responsibility matrix

| Capability | Platform Core or channel host | Vertical owner |
| --- | --- | --- |
| Signature verification and Meta envelope parsing | Shared channel adapter | None |
| WABA/number routing | Versioned route registry | Supplies registered domain and contracts |
| Inbox/outbox, retry, leases, idempotent dispatch | Platform | Defines event/command meaning |
| Sessions, goals, references, confirmations, replay | Platform contracts and generic lifecycle | State schemas, goals, codecs, policies |
| Model provider and structured-output boundary | Platform provider contract | Prompt, intents, entities, result schema |
| Tool registry and execution order | Platform | Tool definitions, authorization, handler logic |
| WhatsApp rendering primitives | Shared channel renderer | Response purposes and domain components |
| Products, carts, orders, payments, delivery | None | Commerce |
| Listings, preferences, matches, introductions, urgency access grants | None | Homes |
| Transaction products and risk rules | None | Future Finance |
| Clinical, consent, escalation, emergency rules | None | Future Health |

## 8. Data ownership matrix

| Data | Owner | Initial physical placement | Later split trigger |
| --- | --- | --- | --- |
| Channel route metadata, message envelopes, platform execution records, traces | Platform | Existing PostgreSQL database; platform tables | Independent gateway ownership or scale |
| Global person and phone identity | Platform identity boundary | Existing identity/user tables with tenant/domain bindings | Legal or tenancy isolation requirement |
| Commerce catalogue, cart, order, payment, shipment, payout | Commerce | Existing public-schema tables during migration | Move behind a Commerce schema/service only with a proved migration |
| Homes listings, coordinates, media references, search subscriptions, matches, introductions, access products and grants | Homes | Homes-owned PostgreSQL tables from migrations `077`–`080` | Separate database for scale, ownership, or regulation |
| Future Neo Finance product records | Finance | No tables yet | Define only with an approved product contract |
| Future Neo Health records | Health | No tables yet | Prefer a separate database before sensitive clinical data exists |
| Truly cross-platform consent | Platform, with purpose and domain scope | Platform schema | Split if regulation requires separate consent authority |

Recommendation: one PostgreSQL cluster and application database now, with logical schemas for new vertical-owned data. Keep current Commerce tables in place during the strangler migration. Do not create a universal nullable entity table. Health should default to a separate database before clinical records are introduced; Finance should be reconsidered when actual products and regulatory obligations exist.

Coordinates and human-readable Homes locations must be separate fields. Exact coordinates are sensitive and must not be copied into general conversation logs, public listing text, or broad analytics.

## 9. Important interfaces and contracts

The existing `DomainModuleRegistration` and `DomainRuntimeRegistration` remain the vertical contracts. Add a narrower channel route contract rather than another overlapping `NeoVertical` abstraction.

```ts
type ChannelRoute = {
  routeId: string;
  channel: "whatsapp";
  provider: "meta";
  accountId: string;
  addressId: string;
  tenantId: string;
  domain: string;
  environment: string;
  eventContractVersion: VersionedContractId;
  turnContractVersion: VersionedContractId;
  enabled: boolean;
};
```

Resolution must be exact and fail closed for unknown, disabled, duplicate, or environment-mismatched routes. A route decision must be recorded on the durable event; the model never selects a vertical.

The vertical contract remains composed from existing explicit registrations:

- domain module and turn contract;
- runtime capabilities and tool registry;
- planner/prompt/schema versions;
- state and workflow contracts;
- policy and confirmation contracts;
- response and renderer registrations;
- persistence and replay codecs;
- queue event/command registrations;
- telemetry and evaluation suites.

This is more useful than one broad interface whose methods return unbounded objects.

## 10. Request, tool, prompt, and state lifecycle

### Request lifecycle

1. Verify the webhook signature once.
2. Extract WABA and receiving phone-number ID from the signed payload.
3. Resolve an enabled route for the current environment.
4. Persist tenant, domain, route identity, and event contract with the inbox event.
5. Dispatch through the domain queue and Platform composition root.
6. Send any response through the same receiving phone-number ID.

### Tool lifecycle

1. The vertical planner proposes a typed goal and tool set.
2. Core validates that every tool is registered for that domain.
3. Vertical policy supplies authorization, dependencies, confirmation, and idempotency rules.
4. Core runs reads or one staged action in the registered order.
5. The vertical authority revalidates ownership and current state before writes.
6. Durable provider effects use the domain-bound outbox and reconciliation contract.

### Prompt lifecycle

Prompt modules are vertical-owned and versioned. Model-provider selection and output validation are shared. Commerce prompts must never include Homes examples by default; Finance and Health prompts must not exist until their product contracts do.

### State lifecycle

Platform conversation identity may be global, but active domain state is tenant/domain/version bound. Commerce state, Homes state, Finance state, and Health state are never placed in one nullable session object. Cross-domain interruption uses the existing versioned context mechanism and cannot transfer action authority.

## 11. Neo Homes product and proving scope

The [Neo Homes product strategy](../NEO_HOMES_PRODUCT_STRATEGY.md) is authoritative for product decisions. MV-03 through MV-07 extend the proving registration with isolated Homes-owned persistence, workflows, privacy, metrics, and deployment qualification; Core remains domain-neutral and Commerce does not import Homes.

Homes is not a general property marketplace. The MVP does exactly four jobs: capture free supply from someone moving out, capture consented demand from someone looking, match only relevant subscriptions, and make a mutual-consent introduction. The introduction is terminal. Rent collection, escrow, inspections, property management, tenancy workflows, large browse feeds, agent-style charges, and mandatory subscriptions remain outside scope.

Implemented moving-out workflow:

1. Recognise a moving-out/listing goal.
2. Ask the user to share the property’s WhatsApp location while at the property.
3. Store exact coordinates separately from a display label.
4. Collect apartment type, rent, fees, availability date, and missing facts.
5. Collect private interior media and at least one exterior/surroundings image.
6. Show an exact listing review.
7. Publish only after an exact review and current action-bound confirmation.
8. Expire, report, or de-duplicate through Homes-owned policy.

Implemented looking-for-home workflow:

1. Parse apartment, budget, date, and location preferences.
2. Ask only for missing constraints.
3. Accept an optional reference location.
4. Store a consented Homes-owned search subscription that exists independently of payment.
5. Match current moving-out listings.
6. Label distance as straight-line, road, driving-time, or walking-time evidence.
7. Notify through a consented, idempotent Homes outbox command.
8. Capture interest and confirm a contact introduction.
9. Stop transaction management after introduction except safety, reporting, consent, and subscription operations.

Supply remains free and ordinary discovery is not paywalled. Default-off monetisation foundations model bounded urgency benefits such as faster alerts, priority or earlier access, active-search passes, and multiple active searches as versioned products and time-bounded grants, separate from search subscriptions and relevance policy. The 24-hour, 7-day, and 30-day passes are examples, not fixed pricing or launch commitments. No billing provider call or money movement exists.

Coordinates are canonical for matching and later duplicate/fraud signals. Typed addresses and public neighbourhood labels are secondary and separate. Exact coordinates and original draft media stay private; exterior and surrounding-area media are first-class listing evidence. The primary metric is time from listing creation to the first qualified interested person, not total listings or notification volume.

## 12. Deployment strategy

Keep one container image and support deployment profiles:

- `gateway+commerce`: current production profile;
- `gateway+homes`: future Homes phone and Homes workers;
- `all`: local/test profile with all registered domains;
- `worker:<domain>`: later only if independent scaling is needed.

One shared gateway may register multiple exact routes, but Commerce and Homes must use different display numbers and different Meta `phone_number_id` values. Every outbound reply uses the sender provider bound to the inbound route. Route JSON stores only non-secret credential/profile/version labels; tokens remain in the separate secret `WHATSAPP_ROUTE_ACCESS_TOKENS` map. Homes never falls back to the legacy Commerce token.

Each route owns its feature, template, Flow, evidence, and credential-version profile. Provider certification derives a non-secret fingerprint from the exact route and cannot be reused by another number. `/health/providers` reports each route and certification state with WABA, phone-number ID, and display number represented only as SHA-256 hashes. Homes also binds the full source commit, immutable release/image, exact route, candidate flags, and Homes-only allowlist hash. Certification stays false without protected evidence. The code contains a disabled Homes placeholder only; no real Homes number, token, provider asset, deployment, or qualification evidence exists.

Independent deployment does not require independent repositories. A release still runs Core contract tests for every registered vertical. Production activation remains separately gated by exact target, credential, callback, device, retry, rollback, and operational evidence.

## 13. Testing and rollback strategy

Implemented tests for the first slices:

- route definitions reject invalid, duplicate, unknown, disabled, and wrong-environment entries;
- Meta parsing preserves WABA and phone-number ID;
- exact phone number selects Commerce or Homes;
- unknown number creates no durable event;
- conversation ordering keys are route scoped;
- Commerce receipt and worker behavior remain unchanged;
- Commerce intent cannot invoke a Homes tool and vice versa;
- the Homes domain imports no Commerce authority and writes no Commerce business state;
- duplicate webhooks remain idempotent within a route;
- outbound replies retain the inbound phone-number ID;
- Commerce and Homes reject duplicate display numbers or `phone_number_id` values even across WABAs;
- one global user contacting both numbers receives isolated route-scoped sessions and replies from the correct sender;
- a Homes sender retry cannot block the same user's Commerce queue or borrow the Commerce sender;
- Commerce credentials and certification evidence cannot authorize Homes;
- route configuration is validated at startup.

Rollback is configuration-first:

1. Disable the new route.
2. Keep the existing single Commerce route enabled.
3. Disable every Homes capability flag and stop Homes domain-notification delivery.
4. Reconcile pending Homes commands without redirecting any command, sender, token, or conversation to Commerce.
5. Do not delete Homes audit/privacy evidence or rewrite existing Commerce rows.

MV-01 required no schema change because inbox events already store tenant, domain, and contract version. Additive migrations `077` through `080` now own the Homes supply, demand, matching/connection, and access-grant records with no Commerce foreign keys.

## 14. Migration plan as small pull requests

| Slice | Scope | Acceptance gate |
| --- | --- | --- |
| MV-00 | This audit and target decision | All twelve requested design deliverables are explicit. |
| MV-01 | Channel route contract, Meta address parsing, config, exact durable routing, route-scoped ordering | Existing Commerce tests pass; unknown/disabled routes are zero-write. |
| MV-02 | Homes manifest/module skeleton and isolation tests | Second module dispatches through Core with zero Commerce imports or business writes. |
| MV-03 | Free supply capture: Homes schema, listing draft, canonical coordinate provenance, private interior/exterior media, missing-field recovery, exact review and confirmation | Moving-out draft is conversational, resumable, private, idempotent, free, and Homes-owned. |
| MV-04 | Demand capture: structured search subscriptions, reference location, consent, notification preference, pause, expiry and deletion | Search state is Homes-owned, useful without payment, and cannot leak into Commerce. |
| MV-05 | Selective match and connect: explainable relevance, distance/travel evidence, deduplicated targeted alerts, interest and mutual-consent introduction | Irrelevant users receive nothing; introduction is terminal and no transaction-management record is created. |
| MV-06 | Optional urgency access: versioned offers and time-bounded access grants, initially provider-neutral | Paid status can grant bounded urgency benefits but cannot alter criteria, relevance, free supply, or ordinary discovery. |
| MV-07 | Deployment profiles, route-specific provider credentials if needed, exact-target qualification | Commerce and Homes can deploy independently without copying the webhook. |
| MV-08 | Incremental Commerce/Homes facade extraction | One route at a time passes parity and rollback tests; no facade rewrite. |
| MV-09 | Future vertical template and contract generator | Adds a neutral vertical without Core edits and without invented domain products. |

## 15. Developer workflow

The current npm toolchain remains authoritative. Add narrow scripts only when the corresponding suite exists:

```sh
npm run dev
npm run test:platform
npm run test:homes
npm run typecheck
npm run docs:check
npm test
```

A later deployment-profile slice may add `dev:commerce` and `dev:homes`. Adding empty commands before a runnable application profile would be misleading.

## 16. Open questions and assumptions

- Assumption: one Meta access token may initially be authorized for the configured Neo phone numbers. If tokens must differ, add a secret-backed provider registry in MV-07; do not place tokens in route JSON.
- Assumption: Homes starts non-regulated relative to Health, but exact coordinates and contact introductions are still sensitive and need explicit consent/retention rules.
- Open question: whether a person has one global Neo identity or vertical-specific identities. The safe default is global phone identity plus domain-scoped profiles and consent.
- Decision: Homes search subscriptions are structured demand and exist independently of payment. Free supply and ordinary discovery remain available; paid urgency is a separate time-bounded access grant.
- Open question: exact urgency benefits, pass durations, prices, payment provider, refunds, and renewal behavior. Do not create billing tables until the free match-and-connect loop is working and these decisions are approved.
- Open question: whether the same WABA can host every vertical number in each environment. Routing supports either shared or separate WABAs.
- Constraint: `src/finance/` remains Commerce settlement code. It is not evidence that a Neo Finance vertical exists.
- Constraint: no Neo Health or Neo Finance business workflow, table, prompt, or public claim should be created by these slices.

## 17. Acceptance classification against the supplied brief

| Requirement group | Pre-change state | Result after MV-01/MV-02 |
| --- | --- | --- |
| Shared Core contracts | Complete | Reused unchanged. |
| Commerce registration | Complete | Preserved behind the existing registration. |
| Number-to-vertical routing | Complete locally | Exact fail-closed route registry implemented. |
| WABA/phone/environment traceability | Complete locally | Bound to the durable event and outbound reply. |
| Domain-isolated durable event | Complete locally | Tenant, domain, route, event/turn contracts, ordering, and duplicate identity are route scoped. |
| Neo Homes workflows | Complete locally through MV-07 | Free supply, consented demand, selective matching, alerts, interest, mutual-consent introduction, privacy deletion, optional urgency grants, flags, qualification, and rollback are implemented behind default-off activation. |
| Neo Finance boundary | Generic Core can host it; product absent | Kept absent. |
| Neo Health boundary | Generic Core can host it; product absent | Kept absent. |
| Independent vertical tests | Complete for the local MVP boundary | Homes workflows, private media/location, consent, exact confirmations, relevance, access neutrality, privacy, route, retry, reconciliation, rollback, and zero cross-domain writes are covered. |
| Independent deployment | Local profile and evidence contract complete | The separate-number profile, Homes-only flags/allowlist, secret-provider registry, health, rollback, and exact release/commit/image/route/WABA/phone target are local. Real assets, credentials, protected evidence, certification, deployment, and activation remain external. |

The architecture is not successful merely because these interfaces compile. Success requires Commerce parity, a routed Homes journey, isolated state and tools, and deployment evidence appropriate to each enabled target.
