# 8. Capability status and roadmap

Code presence, test coverage, deployment, enablement, certification, monitoring, and public availability are different facts.

This chapter defines the vocabulary and the conservative repository-level view. It does not independently prove current production configuration.

## Evidence vocabulary

| Term | Meaning |
| --- | --- |
| Implemented | The code path exists. |
| Runtime-wired | The intended production route calls it. |
| Deterministically verified | Focused or integrated local tests prove the contract. |
| Deployed | The exact release exists in a running environment. |
| Enabled | That environment’s configuration permits the capability. |
| Certified | Reviewed evidence exists for the exact provider target. |
| Monitored | Durable runtime signals, thresholds, ownership, and recovery are active. |
| Closed beta | Access is limited to approved testers. |
| Open conversation beta | Any valid sender can test the conversation; provider effects and public-launch certification remain separate. |
| Sandbox | The state machine runs without the claimed real-world effect. |
| Planned | The capability is not available. |

Missing or stale operational evidence must demote a claim to unproven. It must never promote one.

## Repository-level capability map

| Capability | Strongest repository evidence | Important boundary |
| --- | --- | --- |
| Product discovery and refinement | Runtime-wired and locally end-to-end verified | Live model and production outcome rates are separate evidence. |
| Hybrid supply routing | Implemented and locally verified behind two default-off controls; current external adapter is a non-networked fixture | No live external catalogue, price, inventory, checkout, attribution, or order-status integration is enabled or certified. An approved provider contract and protected rollout evidence are required first. |
| Native cart and reviewed checkout | Runtime-wired and locally end-to-end verified | One store per checkout; stale facts require renewed review. |
| Buyer checkout Flow | Implemented and locally verified; documented closed-beta activation | Current asset, flag, device, fallback, and exact-target state require protected live verification. |
| Payment initiation and confirmation | Implemented with signed callback and value checks | General real-money proof and monitoring remain exact-target gates. |
| Delivery quote, booking, and tracking | Implemented with outbox/callback recovery | Public live fulfilment needs exact provider evidence and recovery drills. |
| Order tracking, reviews, returns, support | Runtime-wired and locally verified | Private storage and operational response need exact-target/SLO evidence. |
| Seller workspace, catalogue, and fulfilment | Runtime-wired and locally verified | Production funnel and UI/device evidence remain separate. |
| Existing-shop Meta catalog import | Implemented behind a default-off flag and locally verified; dashboard configuration `1671725677268378` binds the required business, catalog, and WhatsApp-management permissions; Neo is classified as a Tech Provider and its business portfolio is verified | App Review draft `2190892204977091` remains unsubmitted pending access verification, required API test calls, screencasts, data-handling answers, and reviewer instructions. The app remains unpublished; deployed configuration, production authorization, physical-device evidence, credential rotation, and exact-target provider certification remain separate. |
| Merchant-system connector foundation | Capability-specific connection, projection, registered seller-read bridge, durable webhook, reconciliation, privacy, and deterministic adapter contracts are implemented locally. The Fisco sandbox adapter is runtime-wired for item-level catalogue/inventory reads and signed inventory webhooks. | Fisco orders, sales, customers, variants, low-stock delivery, writes, OAuth, rate limits, deployment, and exact-target certification remain unavailable or unproven. No Bumpa adapter exists. |
| Settlement and immutable ledger | Implemented and locally verified | Accounting capability does not itself move money. |
| Refund and payout execution | Implemented behind kill switches | Requires funded, enabled, certified, reconciled target; sandbox proves no real movement. |
| Privacy intake and completion guard | Registered local deletion/anonymisation, legal-hold orchestration, provider evidence gating and postconditions are implemented and locally verified | External provider fulfilment evidence and protected destructive-executor activation remain open. |
| Retention features | Implemented behind independent flags | Alerts/personalisation need privacy, consent, template, target, opt-out, and reconciliation gates. |
| Platform replay and quality loop | Runtime-wired for supported WhatsApp, privacy and queue paths, with exact persona drivers and observe-only outcome funnels | Reviewed production baselines and external alert delivery remain incomplete. |
| Multi-vertical number routing | Implemented and deterministically verified for separate display/Meta numbers, exact signed WABA/phone routes, route-scoped sessions, credentials, provider sends, profiles, health, queues, metrics and certification targets | Commerce and Homes can each open conversation testing independently; route isolation and provider-effect gates remain mandatory. |
| Neo Homes | MV-03–MV-07 implemented: free resumable supply, consented demand, selective alerts, mutual-consent introduction, privacy deletion, optional provider-neutral urgency grants, dedicated allowlist/open flags, and exact qualification/rollback contracts | The connected isolated Homes route can accept open feedback testing, but urgency purchase, payment, courier, admin, provider certification, and a certified transactional launch remain unavailable. |
| Public engineering documentation | Generated and structurally validated against the conservative capability registry | Deployment observations and exact-target certifications remain external inputs. |

## The current reliability programme

The latest systemic audit tracks SPR-00 through SPR-10. SPR-00 and the currently scoped repository work for SPR-01 through SPR-09 are complete; SPR-10 is a bounded strangler programme. The remaining direction is:

1. Configure and execute the protected SPR-04 staging issuer for one immutable non-production target.
2. Close SPR-05 exact-target drills, device evidence, approvals and owned-case snapshots one capability at a time.
3. Activate and observe the protected SPR-06 convergence schedule before promoting blocking modes.
4. Continue SPR-10 one high-change route at a time behind the shared outcome and parity contract.

These slices add enforceable proof around the current architecture. They do not replace the deterministic commerce core.

## Deferred product work

Product roadmap placement does not make a capability marketable.

### Neo Homes

The [Homes product strategy](../NEO_HOMES_PRODUCT_STRATEGY.md) narrows the MVP to free WhatsApp supply capture, consented structured demand, selective matching, and mutual-consent introduction. MV-03 through MV-07 are complete. Pay-to-browse access, mandatory subscriptions, broad broadcasts, escrow, rent collection, inspections, property management, and tenancy workflows remain excluded. Homes has its own connected number and isolated route; explicit open-conversation mode accepts any valid sender while leaving provider effects and certification gated. Official-client checks may use an owner-approved physical Android and are release evidence, not a prerequisite unique to Homes.

### Seller operations and monetisation

- richer photo/voice catalogue drafting;
- merchant teams and permissions;
- seller analytics and low-stock alerts;
- broadcasts, templates, consent, and campaign measurement;
- subscriptions, transaction fees, invoices, and statements.

### Marketplace expansion

- wishlists;
- gifts;
- negotiation;
- supplier discovery;
- geospatial discovery.

Each item needs its own outcome, authority, failure handling, evidence, promotion, and public-claim gate.

## Known documentation limitation

Capability state is still represented in several places: environment flags, certification records, health responses, AGENTS handoff prose, product contracts, and the public portal.

This rewrite removes the worst architectural contradictions by separating current concepts from dated history. The durable fix is a versioned registry that can generate status tables for each audience and validate forbidden promotions.

Until then:

- use source and tests for repository behavior;
- use protected runtime evidence for deployment state;
- state evidence level and date for live claims;
- keep public wording conservative;
- update all affected status surfaces in one change.

## Where to go next

- Product behavior: [Neo user journey](../NEO_USER_JOURNEY.md)
- Product scope: [Neo specification](../NEO_SPEC.md)
- Public wording: [Outcome messaging](../NEO_OUTCOME_MESSAGING.md)
- Production procedure: [Deployment](../DEPLOY_COOLIFY.md)
- Provider proof: [Certification runbook](../PROVIDER_CERTIFICATION.md)
- Open systemic work: [Systemic reliability audit](../audits/neo-systemic-product-reliability-audit.md)
