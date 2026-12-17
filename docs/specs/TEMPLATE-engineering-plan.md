# ENG-PLAN-0000: [Title]

> **How to use this template.** Read [`docs/ENGINEERING_WORKFLOW.md`](../ENGINEERING_WORKFLOW.md) first. Name this file `docs/specs/ENG-PLAN-<NNNN>-<slug>.md` matching the tracking issue and merged design spec. Write this plan after the design spec merges (`design-eng-implement` path). Cut a section or write one line when it does not apply. Delete this note and every *italic prompt* when filling the plan.

**One-line summary:** *Only when the issue has no design spec; otherwise delete this line.*
**Tracking issue:** #N
**Implements:** `docs/specs/DESIGN-SPEC-0000-<slug>.md` (see [`TEMPLATE-design-spec.md`](TEMPLATE-design-spec.md))
**Obsoletes:** *`ENG-PLAN-XXXX`, or delete this line*
**Surfaces affected:** `platform/neo-api` | `whatsapp/neo-commerce` | `whatsapp/neo-homes` | `mobile/neo-homes` | `landing`
**Public-claims impact:** `none` | `updates docs/NEO_OUTCOME_MESSAGING.md and capability registry`

---

## 1. Summary

*One sentence linking the merged design spec, followed by the implementation shape and top engineering risks. Do not restate the design.*

## 2. Shape of the change

### 2.1 What changes

*One or two sentences at whiteboard level.*

### 2.2 Structures

*PostgreSQL 17 tables/indexes (additive migration filename continuing from current `platform/neo-api/db/migrations/` head), domain modules, channel adapters, and mobile HTTP client types at rest.*

### 2.3 Flow

*How a request, webhook, or worker command moves through HTTP, durable inbox, domain services, PostgreSQL locks/transactions, transactional outbox, and response rendering. Include a Mermaid diagram only when it adds implementation detail beyond the design spec.*

### 2.4 Model and assistant interaction

*Planner tool schemas, deterministic policy guards, grounded response constraints, and `npm run ai:benchmark:baseline` zero-unintended-write impact. Delete if the conversation planner is untouched.*

### 2.5 Key details and plan coverage checks

*Record the load-bearing specifics and applicable Plan Coverage Checks with source evidence:*

- **Architecture reuse:** *Existing services/adapters extended vs new module justification.*
- **Storage consumers:** *Every reader, writer, validator, cleanup, and privacy-erasure path for touched tables.*
- **Version compatibility:** *Old client / new server, new client / old server, Flow/webhook payload compatibility.*
- **Parallel-path parity:** *Checks matched in sequence against existing counterpart paths.*
- **External effect lifecycle & stop actions:** *Not-sent vs failed vs unknown/reconciling states; in-flight cancellation/revocation behavior.*
- **Approval preconditions & stop conditions:** *Preconditions checked before staging/confirming; conditions that halt rollout or phase progression.*

### 2.6 Tests

*Map each acceptance scenario from the design spec to one primary test owner at the strongest real boundary (real PostgreSQL 17 via `NEO_TEST_POSTGRES_URL`, never mocked storage). Name concrete concurrency, duplicate, late-delivery, and refusal regressions.*

- Backend commands: `cd platform/neo-api && npm run env:check && npm run typecheck && npm run docs:check && NEO_TEST_POSTGRES_URL=<isolated-url> npm test`
- Targeted backend suites: `npm run test:platform`, `npm run test:homes`, `npm run test:flows:local`, `npm run test:whatsapp-lab`, `npm run ai:benchmark:baseline`
- Mobile commands (if touched): `cd mobile/neo-homes && ./node_modules/.bin/tsc --noEmit && ./node_modules/.bin/expo lint && node --test --test-concurrency=1 tests/homes-*.test.mjs`

### 2.7 Security and privacy guardrails

*Required. Concrete enforcement for each invariant engaged (ownership checks, CSRF/session scopes, webhook signatures, pending-action digest/nonce verification, redaction, erasure reach) and the test blocking regression.*

## 3. Environments, flags, and release gates

*Exact environment variables, default values, capability-registry entries, staging/device qualification requirements, and provider certification gates (see [`06-reliability-safety-operations.md`](../handbook/06-reliability-safety-operations.md)).*

## 4. Risky areas

*List files touched only in high-cost areas (one line each). Write `none` for untouched areas.*

- **Schema and migrations (`platform/neo-api/db/migrations/`):** *files, or none*
- **Identity, auth, sessions, consent, secrets:** *files, or none*
- **Consequential actions (`pending_actions`), policy, and audit:** *files, or none*
- **Money, ledger, payments, refunds, and payouts:** *files, or none*
- **Provider callbacks, inbox, and outbox:** *files, or none*
- **Public docs, OpenAPI, and capability truth:** *files, or none*
- **Dependencies (exact version pins per `docs/ENGINEERING_WORKFLOW.md` §10):** *package@exact-version, or none*

## 5. Phases

| Step | What | Depends on | Done when |
| --- | --- | --- | --- |
| 1 | *Short title* | *None* | *Exact Neo command/test green* |
| 2 | *Short title* | *Step 1* | *Exact Neo command/test green* |

```mermaid
flowchart LR
    S1["1 - first step"] --> S2["2 - second step"]
```

**Phase A: *name*** (PR `NNNNA`)
- **Read:** *Design spec sections, plan sections, existing Neo files*
- **Change:** *One line per owned area*
- **Done when:** *Exact Neo commands (`npm run typecheck`, `npm run docs:check`, focused `NEO_TEST_POSTGRES_URL=...` tests) and acceptance scenarios proved*
- **Stop and ask if:** *Conditions indicating the plan or spec assumption is wrong*

## 6. Migration and compatibility

*Forward-only PostgreSQL 17 migration safety, backfill/idempotency steps, and backward compatibility with the prior running release. Or: "No migration required" and why.*

## 7. Documentation

*Exact files to update in the same PR (`docs/README.md`, `docs/handbook/`, `platform/neo-api/AGENTS.md`, `docs/NEO_OUTCOME_MESSAGING.md`, `platform/neo-api/src/shared/documentation.ts`, OpenAPI).*

## 8. Rollback

- **Kill switches & queue safety:** *Flags to disable first, ambiguous outbox/reconciliation checks before reverting application code.*
- **Application & schema rollback:** *How each phase is undone (`git revert` / redeploy previous immutable build) and confirmation that forward-only migrations remain safe for the prior build.*
