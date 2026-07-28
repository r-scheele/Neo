# Neo documentation

This directory has four kinds of documents. Keeping them separate is part of the architecture.

## 1. Learn the current system

The [engineering handbook](handbook/README.md) is the canonical explanation of how Neo works today. Read it in order when joining the project or before changing a cross-cutting workflow.

The handbook explains concepts first and implementation second. It is deliberately smaller than the source tree and more current than historical audit prose.

## 2. Follow product contracts

These documents define what a person should experience:

- [User journeys](NEO_USER_JOURNEY.md): buyer, seller, creator, and operations interaction contracts.
- [Product specification](NEO_SPEC.md): personas, product boundaries, and business rules.
- [Outcome messaging](NEO_OUTCOME_MESSAGING.md): what Neo may claim publicly.
- [Retention contract](NEO_RETENTION_PLAN.md): guarded post-purchase, reorder, saved-intent, and personalisation rules.

When source and a product contract disagree, do not quietly choose one. Verify the intended behavior, fix the mismatch, and update the contract in the same change.

## 3. Operate Neo

Runbooks describe procedures, not architecture:

- [Local development and deployment](DEPLOY_COOLIFY.md)
- [WhatsApp staging end-to-end release gate](WHATSAPP_STAGING_E2E.md)
- [Provider certification](PROVIDER_CERTIFICATION.md)
- [Production beta activation](NEO_PRODUCTION_BETA_ACTIVATION.md)
- [Persona and journey verification](NEO_PERSONA_E2E_TEST_MATRIX.md)

Operational status is time-sensitive. Repository prose cannot prove the current state of a deployment, provider dashboard, credential, Flow asset, or production database. Use protected runtime evidence for those facts.

## 4. Understand decisions and remaining work

- [Documentation audit](audits/documentation-rewrite-audit.md): contradictions found, missing coverage, and the remediation applied by this rewrite.
- [Deprecated architecture](history/deprecated-architecture.md): why older designs existed, why they changed, and what replaced them.
- [Systemic reliability audit](audits/neo-systemic-product-reliability-audit.md): the latest broad reliability investigation and open SPR programme.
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
