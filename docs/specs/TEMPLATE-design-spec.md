# DESIGN-SPEC-0000: [Title]

> **How to use this template.** Read [`docs/ENGINEERING_WORKFLOW.md`](../ENGINEERING_WORKFLOW.md) first. Name this file `docs/specs/DESIGN-SPEC-<NNNN>-<slug>.md` using the four-digit zero-padded tracking GitHub issue number. Keep each section to what this change needs; cut a section or write one line when it does not apply. Delete this note and every *italic prompt* when filling the spec.

**One-line summary:** *What this spec decides, in one line (<= 400 chars).*
**Tracking issue:** #N
**Workflow path:** `spec-implement` | `design-eng-implement`
**Surfaces affected:** `platform/neo-api` | `whatsapp/neo-commerce` | `whatsapp/neo-homes` | `mobile/neo-homes` | `landing`
**Public-claims impact:** `none` | `updates docs/NEO_OUTCOME_MESSAGING.md and capability registry`

---

## 1. Problem and current state

*State what is broken or missing, how bad it is, and why now. Then describe only the part of the verified target base (from source and migrations) that causes the problem. Link the rest.*

## 2. Scope and non-goals

*One sentence stating where the work stops, followed by concrete lists. Separate maintainer/external **Gates** from agent-executable **In scope** work.*

### In scope

- *Deliverable or design decision.*

### Not in this spec

- *Deferred:* `[deferred → #N: description]`
- *Separate surface:* *what belongs elsewhere and why.*

### Gates (external decisions, credentials, or approvals)

- *Action or decision outside code implementation, or "None."*

### Preserved behaviors

*Refactors only: each behavior that must survive and the existing test that holds it.*

## 3. Design

### 3.1 Overview and flow

*Plain-language overview first, followed by one Mermaid `flowchart` or `sequenceDiagram` showing the key flow.*

### 3.2 Components, channels, and interfaces

*Canonical domain services under `platform/neo-api/src/`, channel rendering under `whatsapp/neo-commerce` or `whatsapp/neo-homes`, authenticated HTTP contracts for `mobile/neo-homes`, and upstream/downstream effects. Remember: canonical domain rules never import channel rendering or state.*

### 3.3 Data model and migrations

*Design-level tables, fields, constraints, retention, and erasure behavior. Check `platform/neo-api/db/migrations/` head on the verified target base before proposing additive numbered PostgreSQL 17 migrations. State "No schema change" when untouched.*

### 3.4 Security, privacy, and trust boundaries

*Required. Cover server-resolved identity/ownership, mutual consent boundaries, private coordinates/media/evidence handling, signed webhook verification, digest-bound `pending_actions` confirmation and auditing, redaction, and zero secrets in `EXPO_PUBLIC_*` or logs.*

### 3.5 Environments, feature flags, and provider boundaries

*Describe behavior across `APP_ENV=local` (mock providers), staging, and production. Name every default-off feature flag, fail-closed boundary, and provider certification or capability-status requirement (see [`docs/NEO_OUTCOME_MESSAGING.md`](../NEO_OUTCOME_MESSAGING.md)).*

## 4. Acceptance scenarios

*Numbered Given / When / Then scenarios covering happy paths, refusals, duplicates, and failure recovery. Name the strongest Neo boundary that owns each scenario (PostgreSQL service/HTTP test, WhatsApp channel/Lab test, Flow contract test, or mobile test).*

1. *Given ..., when ..., then ...* (`platform/neo-api/test/...`)
2. *Given ..., when ..., then ...*

## 5. Unknowns proved

| Assumption | How checked | Result |
| --- | --- | --- |
| *Platform, provider, or codebase assumption* | *Live doc link (`verified YYYY-MM-DD`), source file/line, or test* | *Holds, or what changed* |

## 6. Architecture and contract references

*Link the relevant chapters of the [engineering handbook](../handbook/README.md), product contracts, or prior specs that constrain this design, with one line on how. Or: "None."*

## 7. Alternatives considered

| Option | Rejected because |
| --- | --- |
| *One-line summary* | *One clear reason* |

## 8. Trade-offs

*Real costs of this design only. A benefit is not a trade-off.*

## 9. Rollout and rollback

- **Rollout:** *Flag order, migration compatibility, and required staging/device/certification gates (or "Single PR; no runtime change").*
- **Rollback:** *Kill-switch order, outbox/reconciliation check if external effects exist, and forward-only migration safety (or `git revert`).*

## 10. Success metrics

*Optional. Observable outcome with baseline, target, and measurement source.*

## 11. Future work

- *Item* — trigger: *condition* -> `[deferred → #N: description]`

## 12. Open questions

*Delete this section once every question is resolved and folded into the body.*

1. *Question* — *who answers*

## 13. Build plan

*`spec-implement` path only. Use the **Phases** format from [`TEMPLATE-engineering-plan.md`](TEMPLATE-engineering-plan.md) with real Neo verification commands (`npm run typecheck`, `npm run docs:check`, `NEO_TEST_POSTGRES_URL=... npm test`, mobile checks). Delete this section on the `design-eng-implement` path.*
