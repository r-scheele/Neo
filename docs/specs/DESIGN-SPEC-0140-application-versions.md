# DESIGN-SPEC-0140: Application definition lifecycle, immutable published versions and compatibility

**One-line summary:** Adds workspace-scoped draft definitions, preview/digest confirmation, immutable published version records with replay, retirement, and a deterministic compatibility analyzer covering additive, optional, rename-mapped and incompatible changes.
**Tracking issue:** #140
**Workflow path:** `design-eng-implement` (consolidated spec/plan in issue PR on programme integration branch)
**Surfaces affected:** `platform/neo-api`
**Public-claims impact:** `none`

## 1. Problem and current state
#139 supplies a pure contract-v1 definition compiler and digest. Programmes run for months while definitions change; existing submissions and running programme instances must remain readable and reproducible against the published version they started with. There is no persistence, publish confirmation, immutable versioning or compatibility analysis yet.

## 2. Scope and non-goals
### In scope
- Additive migration `121_neo_application_versions.sql`: `neo_application_definitions` (workspace-scoped key, draft canonical JSON + digest, status active/retired, current published version pointer, timestamps), `neo_application_definition_versions` (workspace/definition/version number, contract version, digest, canonical definition JSON, publisher, published timestamp, immutable) with composite FKs, uniques (definition key; version number; definition+digest idempotent publish), bounded checks and Postgres UPDATE/DELETE rejection trigger on versions.
- `src/neo-core/application-lifecycle.ts`: create/update draft through #136 tenant context and `programme.manage`; compile via #139; preview returns digest/canonical/compatibility with latest published version; explicit publish requiring matching preview digest, sequential version assignment under lock, idempotent repeat publish for same digest, immutable version row, audit events via #138; retire definition/version action; replay load verifies digest/canonical and returns stored original definition; list/get APIs.
- `analyzeNeoApplicationDefinitionCompatibility(previous, candidate, { renameMappings? })`: deterministic path-classified changes (additive, optional, compatible, rename, incompatible); rejects invalid rename mappings; incompatible changes require exact explicit acknowledgement paths at publish, otherwise fail closed.
- Tests on PostgreSQL 17 for draft edit isolation, stale digest rejection, idempotent publish, version preservation/replay after new versions, compatibility classes and acknowledgement enforcement, cross-workspace denial, audit atomicity and immutability trigger.

### Not in this spec
- Deferred: submissions/programme runtime/capacity (#141), forms/screens (#143–#146), payments (#149), rollback UI/history surfaces; no destructive rewrite of stored answers; no HTTP endpoints (#150).
- No provider/payment/deployment changes.

### Preserved behaviors
- #134–#139 APIs/schemas/tests unchanged; versions are additive; legacy Commerce/Homes untouched.

## 3. Design
### 3.1 Overview
Drafts are mutable compiled definitions keyed by workspace+key; publishing snapshots the exact previewed canonical JSON/digest as an immutable version row. Version scope chains per definition with a transactional lock; same digest returns the existing version idempotently. Compatibility compares canonical previous/candidate definitions field-by-field and blocks incompatible publish unless the caller acknowledges the exact incompatibility paths returned by preview.

```mermaid
flowchart LR
    Draft["create/update draft"] --> Compile["#139 compile/canonical digest"]
    Compile --> Preview["preview digest + compatibility"]
    Preview --> Publish["publish(expectedDigest, acknowledgements)"]
    Publish --> Version[("immutable version row")]
    Version --> Replay["replay by version id/digest"]
    Preview --> Compat["compatibility analyzer"]
```

### 3.2 Components and data
- `neo_application_definitions`: `id`, `workspace_id` FK, `key`, `name`, `status` (`active|retired`), `draft_definition_json`, `draft_digest_sha256`, `latest_version_id` nullable FK, `created_by_user_id`, `updated_by_user_id`, timestamps, unique `(workspace_id,key)`, archive/retire consistency check.
- `neo_application_definition_versions`: `id`, `workspace_id`, `definition_id`, `version_number` positive int, `contract_version`, `digest_sha256`, `definition_json`, `published_by_user_id`, `published_at`; unique `(workspace_id,definition_id,version_number)` and `(workspace_id,definition_id,digest_sha256)`; composite FK `(workspace_id,definition_id)`; immutable Postgres trigger; capped JSON size check.
- Draft create/update compiles input before write; `previewNeoApplicationDefinition` compiles current draft and analyzes against latest published version; returns `{digestSha256, canonicalJson, compatibility, incompatiblePaths}`.
- `publishNeoApplicationDefinition`: authorize `programme.manage`; lock definition row; reject retired; compile draft; compare supplied `expectedDigest` to draft digest (stale -> conflict); if latest published digest equals candidate digest return existing version idempotently; otherwise analyze compatibility; if incompatible paths exist require exact sorted `acknowledgeIncompatiblePaths` equal to incompatible paths (else `incompatible_change` with paths); allocate `max(version_number)+1`; insert immutable version; update `latest_version_id`; append legacy + #138 immutable audit event atomically.
- `retireNeoApplicationDefinition` marks the definition status retired (published versions remain immutable and replayable; version rows are never retired/mutated); audit.
- `listNeoApplicationDefinitionVersions`, `getNeoApplicationDefinitionVersion`, `replayNeoApplicationDefinitionVersion`: workspace/token context scoped; replay returns original canonical JSON/digest and recomputes #139 compile digest equality; historical version unaffected by later publishes.
- Compatibility rules: added optional field additive; added required field incompatible; removed field incompatible unless rename mapping old->new in same record same type (`rename` compatible); type change incompatible; required->optional compatible; optional->required incompatible; select options added compatible, removed incompatible; added record/form/role/stage additive; removed record/form/stage/role incompatible; rate/amount/capacity changes flagged incompatible unless identical; workflow transitions added additive, removed incompatible. Mapping validation: source/destination records exist, old field missing, new field exists same type, one-to-one; invalid -> invalid_mapping.
- Error class `NeoApplicationLifecycleError` with codes (`invalid_input`, `not_found`, `forbidden`, `conflict`, `stale_preview`, `incompatible_change`, `invalid_mapping`, `retired`, `integrity_error`).

### 3.3 Security/privacy
All operations require resolved #136 tenant context with workspace scope (`programme.manage` for mutations; `workspace.read`/`programme.read` for reads); workspace-scoped queries/composite FKs deny cross-tenant; version rows immutable at DB; replay preserves exact definition; audit snapshots carry key/version/digest not raw tokens; no arbitrary code execution; JSON bounded by #139 limits + DB size.

### 3.4 Environments
Local/test PostgreSQL 17 only; no flags/providers.

## 4. Acceptance scenarios
1. Publishing creates immutable version; editing draft after publish leaves previous version canonical/digest/row unchanged and replayable (`test/neo-core-application-lifecycle.test.ts`).
2. Publish rejects stale/missing preview digest; idempotent repeat returns same version with no duplicate audit/version (`test/neo-core-application-lifecycle.test.ts`).
3. Compatibility analyzer identifies additive/optional/rename/incompatible changes; incompatible publish fails closed unless exact acknowledgement paths supplied; invalid rename mapping rejects (`test/neo-core-application-lifecycle.test.ts`).
4. Replay historical version after newer publish returns original definition/digest; DB UPDATE/DELETE version rejected; cross-workspace read/publish denied (`test/neo-core-application-lifecycle.test.ts`).
5. Existing #134–#139 and full suite green (`npm test`).

## 5. Unknowns proved
| Assumption | How checked | Result |
|---|---|---|
| #139 compiler/digest stable | #139 spec/tests | Holds; stored canonical JSON can be recompiled/verified |
| Postgres immutable trigger pattern | migration 032/120 | Same trigger pattern applies to version table |

## 6. References
- `docs/specs/DESIGN-SPEC-0139-application-definition.md`, ADR-NC-017.
- `docs/specs/DESIGN-SPEC-0120...` (#138 audit trigger), #136 tenant context.

## 7. Alternatives
| Option | Rejected because |
|---|---|
| Mutable published rows | Breaks historical replay and audit integrity. |
| Compare raw JSON only | Key order/format noise would create false incompatibilities; canonical definitions avoid this. |
| Auto-rewrite submissions | Violates no destructive rewrite; compatibility/replay must preserve history. |

## 8. Trade-offs
- Immutable versions + mutable draft naturally duplicate current definition JSON until publish; acceptable bounded storage.
- Compatibility checks are conservative: unknown structural changes flagged incompatible rather than silently allowed.
- Acknowledging incompatible paths is explicit and auditable; no automatic migration application in this slice.

## 9. Rollout/rollback
Additive migration/module/tests/docs; no flag/route/provider. Revert app commit; additive tables inert; no production deploy.

## 10. Future work
- Submissions/programme instances bound to version + capacity — `[deferred → #141]`; HTTP/admin UIs — `[deferred → #150]`; payment/document producers — `[deferred → #148/#149]`.

## 11. Open questions
None.
