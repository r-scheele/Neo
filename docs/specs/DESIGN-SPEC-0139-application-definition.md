# DESIGN-SPEC-0139: Versioned application definition schema and deterministic compiler

**One-line summary:** Adds a strict versioned JSON application-definition contract and deterministic compiler/validator covering records, forms, workflow, roles, capacity, payments, pages, capabilities and scheduled actions, with golden football/academy examples and zero code/SQL/template execution.
**Tracking issue:** #139
**Workflow path:** `design-eng-implement` (consolidated spec/plan in issue PR on programme integration branch)
**Surfaces affected:** `platform/neo-api`
**Public-claims impact:** `none`

## 1. Problem and current state
Neo has no declarative contract for registration programmes, records, forms, approvals, capacity, payments and pages. Accepting model-emitted code or unvalidated JSON would make security, versioning, replay and preview confirmation impossible. #134–#138 provide workspace, membership/scopes, tenant boundaries and audit; this issue supplies the deterministic definition compiler those runtime surfaces consume.

## 2. Scope and non-goals
### In scope
- `src/neo-core/application-definition.ts`: contract version 1 types, strict parser, bounds, reference/capability checks, cycle rejection, deterministic canonical JSON and SHA-256 digest. No eval/Function/SQL/template execution; accessor properties are rejected so caller getters cannot execute during validation.
- Generic schema sections: identity, records/fields, forms with repeatable sections and declarative conditions, roles/permissions, workflow stages/transitions, capacity limits, payment rules/instalments, capabilities, pages/components with bindings and scheduled actions.
- `src/neo-core/application-examples.ts`: built-in football competition (32 teams, 18 players/team, ₦100,000/team, organiser approval) and training academy (200 students, ₦150,000 in three ₦50,000 instalments, student IDs, max ₦30m) definitions with no engine-level domain rules.
- Golden tests for deterministic digest/key-order equivalence and rejected definitions.

### Not in this spec
- Deferred: published version lifecycle/compatibility (#140), programme/submission/capacity runtime (#141), forms rendering (#143), payments (#149), pages/component registry (#146).
- No migration, HTTP surface, provider call, real payment or deployment.

### Preserved behaviors
- Existing Commerce/Homes/Neo Core services and schemas unchanged; compiler is pure and side-effect free.

## 3. Design
### 3.1 Overview
Input is untrusted JSON. A boundary walk bounds depth/nodes/string sizes and rejects cycles, non-JSON values, forbidden executable keys and template/script markers. Strict object parsers validate allowed keys/types/enums/references; cross-reference and cycle checks then run; keyed collections are canonicalised and hashed with SHA-256 over deterministic canonical JSON.

```mermaid
flowchart LR
    Input["Untrusted JSON definition"] --> Boundary["bounded JSON boundary guard"]
    Boundary --> Parse["strict section parsers"]
    Parse --> Refs["reference + cycle validation"]
    Refs --> Canon["canonical JSON ordering"]
    Canon --> Digest["SHA-256 digest"]
```

### 3.2 Components and data
- Contract version `1`; constants expose bounds: max bytes 262144, nodes 10000, depth 24, 20 records, 40 fields/record, 20 forms, 20 sections/form, 20 roles, 20 stages, 20 transitions/stage, 20 capabilities, 20 pages, 30 components/page, 20 scheduled actions, 50 options, 24 instalments, repeat max 100, string max 2000.
- Records have unique keys/labels/typed fields: text/long_text/email/phone/date/number/select/multi_select/boolean/file_upload/reference/identifier; type-specific options/reference/identifier/upload/number/length metadata only; declarative `visibleWhen` conditions use field/op/value with no strings evaluated as code.
- Forms bind a record and sections; section field references are unique, valid and repeatable bounds bounded. References between records and between conditional fields must exist and be acyclic.
- Roles/permissions; workflow initial stage + stages/transitions with permission references to granted role permissions; capacity record/participant/amount limits; payment rules one-off or instalments with amounts summing exactly; capabilities enum; pages/components with bounded type-specific bindings to forms/records/payment rules/stages/capabilities; scheduled triggers/actions with reference checks.
- Error type exposes code (`invalid_type|invalid_value|unknown_key|unsafe_expression|out_of_bounds|duplicate_key|dead_reference|cycle|unsupported_capability`), JSON-path and actionable message.
- Bounds: maxBytes applies to canonical compiled output (raw input is indirectly bounded by node/string/array limits); raw JSON duplicate keys collapse per standard JSON.parse semantics and are documented as an input-preparation limitation; self-reference cycle paths use descriptive pseudo-paths.
- Canonical JSON sorts object keys; keyed top-level collections/records/roles/workflow stages/transitions/rules/capabilities/pages/actions are sorted by locale-independent UTF-16 code-unit comparison (never locale-sensitive `localeCompare`) so equivalent inputs produce one digest across hosts/locales.

### 3.3 Security/privacy
No model-provided code, SQL, templates or dynamic evaluation is ever executed. Forbidden keys and script/template markers fail closed; size/count/depth/cycle guards prevent resource abuse; only plain JSON values are accepted; no secrets/persistence/email/HTTP; error paths identify fields without dumping unrelated content.

### 3.4 Environments
Pure TypeScript/Node; no flags/providers/database.

## 4. Acceptance scenarios
1. Built-in football and academy definitions compile; capacities/payments derive 32 teams/18 players/₦100,000/₦3.2m and 200 students/3×₦50,000/₦30m from definition data, not engine code (`test/neo-core-application-definition.test.ts`).
2. Equivalent input (reordered keys/keyed collections) yields identical canonical JSON and digest; canonical JSON/digest are SHA-256 64-hex (`test/neo-core-application-definition.test.ts`).
3. Unknown keys, forbidden executable keys/functions/template markers, invalid types, dead references, permission/binding dead refs, record/condition cycles, repeat bounds, instalment sum mismatch and unsupported capability fail with actionable code/path (`test/neo-core-application-definition.test.ts`).
4. Compiler contains no domain-specific football/academy rules and no JavaScript/SQL/template execution; only data in examples defines domain concepts (`test/neo-core-application-definition.test.ts` + source review).
5. Existing suites remain green (`npm test`).

## 5. Unknowns proved
| Assumption | How checked | Result |
|---|---|---|
| Workspace audit/membership modules not needed for pure compiler | Source review; #139 depends only on node:crypto | Holds |
| Issuance/definition shapes cover sports teams, academy instalments and document collection generically | Schema design and built-in fixtures | Holds with generic records/forms/roles/workflow/capacity/payments/pages |

## 6. References
- `docs/neo-core/TARGET-ARCHITECTURE.md`, ADR-NC-004/ADR-NC-006 conventions.
- Issues #139/#140/#141/#143/#149.
- `src/neo-core/membership.ts` permission vocabulary used by examples.

## 7. Alternatives
| Option | Rejected because |
|---|---|
| Model emits JS/SQL/templates | Cannot safely validate/version/replay; requirement forbids execution. |
| Loose unvalidated JSON | Dead refs/cycles/oversize/ambiguous semantics compromise runtime security and preview digests. |
| Hardcode football/academy rules in compiler | Violates generic engine requirement and blocks vertical reuse. |

## 8. Trade-offs
- Strict schema rejects unknown keys to keep contract versioned; new features require contract changes.
- Instalment schedules preserve order; keyed collections canonical-sort, so display ordering for keyed records/roles is not persisted in definition order.
- Declarative condition operators are bounded (no user formula language); complex logic requires future contract version.

## 9. Rollout/rollback
Additive source/tests/docs; no migration/flag/provider. Revert commit; no persisted state/external effects.

## 10. Future work
- Version lifecycle/compatibility — `[deferred → #140]`; runtime/capacity — `[deferred → #141]`; rendering — `[deferred → #146]`; payments — `[deferred → #149]`.

## 11. Open questions
None.
