# Neo documentation

This directory has five kinds of documents. Keeping them separate is part of the architecture.

Unless a command names another directory, run backend commands from `platform/neo-api`. See [the directory map](SEPARATION.md) and [local runbook](RUNBOOK.md).

## 1. Learn the current system

The [engineering handbook](handbook/README.md) is the canonical explanation of how Neo works today. Read it in order when joining the project or before changing a cross-cutting workflow.

The handbook explains concepts first and implementation second. It is deliberately smaller than the source tree and more current than historical audit prose.

## 2. Follow product contracts

These documents define what a person should experience:

- [User journeys](NEO_USER_JOURNEY.md): buyer, seller, creator, and operations interaction contracts.
- [Product specification](NEO_SPEC.md): personas, product boundaries, and business rules.
- [Neo Homes product strategy](NEO_HOMES_PRODUCT_STRATEGY.md): the four-job Homes MVP, WhatsApp/location/media rules, urgency-based monetisation, metrics, and explicit non-goals.
- [What Neo can do on one turn](turn-capabilities.md): how capabilities are offered, who may use them, and how a message becomes a reply.
- [Outcome messaging](NEO_OUTCOME_MESSAGING.md): what Neo may claim publicly.
- [Retention contract](NEO_RETENTION_PLAN.md): guarded post-purchase, reorder, saved-intent, and personalisation rules.
- [Hybrid supply routing](NEO_HYBRID_SUPPLY_ROUTING.md): native-first discovery, the explicitly limited external-provider handoff, demand evidence, and provider-approval boundary.
- [Brand system](NEO_BRAND_SYSTEM.md): parent/product identity map, approved assets, Meta account boundary, and review checklist.
- [Parent landing page](NEO_LANDING_CITY.md): the one-number page, the rule that it names only confirmed features, its design rules and the parked sample chats.
- [Merchant-system connectors](MERCHANT_SYSTEM_CONNECTORS.md): authority, projection, synchronization, and action-safety contracts.

When source and a product contract disagree, do not quietly choose one. Verify the intended behavior, fix the mismatch, and update the contract in the same change.

## 3. Operate Neo

Runbooks describe procedures, not architecture:

- [Engineering execution workflow](ENGINEERING_WORKFLOW.md): DoR/DoD, proportional paths, risk-scaled review, branch/commit/PR naming, multi-agent worktree isolation, handoff format, and dependency pinning
- [Design spec template](specs/TEMPLATE-design-spec.md) and [engineering plan template](specs/TEMPLATE-engineering-plan.md)
- [Local development and deployment](DEPLOY_COOLIFY.md)
- [Closed-beta Lab release gate](CLOSED_BETA_LAB_RELEASE.md)
- [Sanitized environment setup](ENVIRONMENT_SETUP.md)
- [WhatsApp staging end-to-end release gate](WHATSAPP_STAGING_E2E.md)
- [Provider certification](PROVIDER_CERTIFICATION.md)
- [Production beta activation](NEO_PRODUCTION_BETA_ACTIVATION.md)
- [Persona and journey verification](NEO_PERSONA_E2E_TEST_MATRIX.md)
- [Conversation replay operations](CONVERSATION_REPLAY_OPERATIONS.md)

Operational status is time-sensitive. Repository prose cannot prove the current state of a deployment, provider dashboard, credential, Flow asset, or production database. Use protected runtime evidence for those facts.

## 4. Neo Core programme

The accepted Neo Core programme has durable records under [`docs/neo-core/`](neo-core/MASTER-ROADMAP.md):

- [Master roadmap](neo-core/MASTER-ROADMAP.md): milestones, accepted direction and integration rules.
- [Current state](neo-core/CURRENT-STATE.md): verified baseline, evidence and current constraints.
- [Target architecture](neo-core/TARGET-ARCHITECTURE.md) and [architecture decisions](neo-core/ARCHITECTURE-DECISIONS.md): workspace tenancy, application engine, shared capabilities and preserved Platform Core boundaries.
- [Requirements traceability](neo-core/REQUIREMENTS-TRACEABILITY.md), [issue index](neo-core/ISSUE-INDEX.md), [issue manifest](neo-core/issue-manifest.json) and [execution order](neo-core/EXECUTION-ORDER.md): mapping from requirements to real GitHub work.
- [Open-source research](neo-core/OPEN-SOURCE-RESEARCH.md), [adoption register](neo-core/OPEN-SOURCE-ADOPTION-REGISTER.md), [current status](neo-core/CURRENT-STATUS.md) and [handoff](neo-core/HANDOFF.md): research decisions and the exact resumable programme checkpoint.

## 5. Understand decisions and remaining work

- [Documentation audit](audits/documentation-rewrite-audit.md): contradictions found, missing coverage, and the remediation applied by this rewrite.
- [Deprecated architecture](history/deprecated-architecture.md): why older designs existed, why they changed, and what replaced them.
- [Systemic reliability audit](audits/neo-systemic-product-reliability-audit.md): the latest broad reliability investigation and open SPR programme.
- [Multi-vertical platform audit](audits/neo-multi-vertical-platform-audit.md): current Core reuse, number-routing gap, Homes proving boundary, repository strategy, and migration slices.
- [System audit, 8 August 2026](audits/neo-system-audit-2026-08-08.md): browser, Flow, provider, configuration, failure-boundary, and remediation evidence from the local end-to-end audit.
- [Conversational commerce audit](audits/neo-conversational-commerce-architecture-audit.md): dated historical findings and their remediation record.

Completed programme plans are decision records, not descriptions of the current runtime. Current architecture belongs in the handbook.

## Source-of-truth order

Use this order when evidence disagrees:

1. Current executable source and database constraints.
2. Current focused and integrated tests.
3. The engineering handbook and product contracts.
4. Protected deployed configuration, certification, and provider evidence for operational claims.
5. Audits and historical plans as dated context.
6. Generated dependency graphs as navigation aids only.

The first two tell you what the repository does. The fourth tells you whether a deployed capability is actually enabled and proven. No single document can replace both.
