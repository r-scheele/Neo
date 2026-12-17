# DESIGN-SPEC-0138: Workspace audit, data classification and retention boundaries

**One-line summary:** Adds an immutable workspace-scoped audit trail with digest chaining, bounded redacted metadata and owner-only read access, plus a code registry classifying every new Neo Core table by privacy category, retention and deletion behaviour.
**Tracking issue:** #138
**Workflow path:** `design-eng-implement` (consolidated spec/plan in issue PR on programme integration branch)
**Surfaces affected:** `platform/neo-api`
**Public-claims impact:** `none`

## 1. Problem and current state
#134–#137 write legacy `audit_logs` rows and introduce workspace/member/invitation/token data, but there is no tenant-scoped immutable audit view, no explicit correlation/digest chain for workspace consequential actions, no formal privacy classification/retention registry for new tables and no owner-facing audit query. Existing logs are mutable at the database layer and not scoped by workspace.

## 2. Scope and non-goals
### In scope
- Additive migration `120_neo_workspace_audit.sql`: append-only `neo_workspace_audit_events` with workspace/sequence/actor/action/subject/correlation/redacted metadata/digest/chain; Postgres triggers rejecting UPDATE/DELETE and TRUNCATE; workspace FK `ON DELETE RESTRICT`.
- `src/neo-core/workspace-audit.ts`: redacted metadata sanitizer, digest-chained append inside transaction/lock, permission-checked owner audit list, chain verification and `insertNeoCoreAuditLog` helper that writes the legacy audit row plus immutable workspace event for #134/#135/#137 and future consequential actions.
- `src/neo-core/data-classification.ts`: versioned registry classifying all new Neo Core tables by category, retention policy, deletion/pseudonymization method and legal-hold behaviour; test ratchet against migrations.
- Tests for append-only DB triggers (UPDATE/DELETE/TRUNCATE), monotonic sequence ordered digest chain and tamper detection including out-of-order timestamps, redaction of secrets/tokens/phones/address/city/region, cross-workspace audit read denial, rollback on immutable audit failure, classification coverage.

### Not in this spec
- Deferred: platform-wide privacy deletion completeness (#105), public registration/programme records (#139+), document/payment audit producers (#148/#149), external immutable log shipping.
- Separate surfaces: legacy `audit_logs` remains for existing Commerce/Homes/platform slices; new table coexists additively.
- Gates: none local; no production deployment.

### Preserved behaviors
- Existing #134–#137 tests, `audit_logs` reads/writes and Commerce/Homes behaviour unchanged.

## 3. Design
### 3.1 Overview
Consequential workspace mutations append one event with actor/workspace/action/subject/correlation/time/redacted metadata and a digest that includes the previous workspace event digest. A per-workspace monotonic `sequence_number` allocated under an advisory lock defines chain and read order independently of caller timestamps. Postgres triggers reject UPDATE/DELETE and TRUNCATE, making events immutable and truncation fail closed. Owners/admin with `workspace.view_audit` can list only their workspace's events. A versioned code registry declares privacy/retention/deletion classification for every new `neo_*` table and a test fails if a new table lacks classification.

```mermaid
flowchart LR
    Action["Consequential workspace action"] --> Append["recordNeoWorkspaceAuditEvent"]
    Append --> Chain["Hash previous digest + event"]
    Chain --> Events[("immutable audit events")]
    Owner["Owner with view_audit"] --> Read["listNeoWorkspaceAuditEvents"]
    Read --> Events
    Registry["data-classification registry"] --> Test["migration coverage ratchet"]
```

### 3.2 Components and data
- `neo_workspace_audit_events`: `id`, `workspace_id` FK (`ON DELETE RESTRICT`), `sequence_number` positive per-workspace unique, `actor_type` (`user|system|public_token`), `actor_user_id` (nullable text; opaque/user ref), `action`, `subject_type`, `subject_id`, `correlation_id`, `metadata_json`, `previous_digest` nullable, `digest_sha256` 64-hex, `created_at`; indexes on `(workspace_id, sequence_number)` and `(workspace_id, subject_type, subject_id, sequence_number)`; triggers reject UPDATE/DELETE and TRUNCATE.
- Metadata redaction redacts keys matching token/secret/password/authorization/cookie/credential/passcode/otp/nin/bvn/phone/email/address/city/region patterns and bounds depth/bytes; stored metadata must never include raw public/invitation tokens, phone numbers or workspace physical address/location fields. Workspace creation/archive snapshots therefore redact `address`/`city`/`region` while retaining non-sensitive identity metadata.
- Digest canonical JSON over workspace/sequenceNumber/action/actor/subject/correlation/createdAt/previousDigest/metadata; sequence numbers must start at 1 and increment by 1; verify chain helper detects tamper/reorder/gaps within workspace and treats an empty chain (no anchored creation event) as invalid.
- Registry entries classify each table with `category`, `retention`, `deletion`, `legalHold`; ratchet test extracts `CREATE TABLE neo_*` from migrations and requires exact registry coverage.
- Integrate #134 workspace create/archive, #135 role/invitation/member changes and #137 token issue/revoke to append immutable events in the same transaction (existing `audit_logs` writes preserved); immutable event insertion failure rolls back the whole action.

### 3.3 Security/privacy
Workspace-scoped queries only via #136 tenant context and `workspace.view_audit`; foreign workspace/missing event denied; append-only DB triggers reject UPDATE/DELETE/TRUNCATE; monotonic sequence chain independent of caller timestamps; correlation IDs bounded; metadata sanitized; no raw secrets/tokens/phones/physical addresses; privacy deletion/retention actions declared per table; audit read/export has no cross-tenant data.

### 3.4 Environments
No flags/providers; local/test PostgreSQL 17.

## 4. Acceptance scenarios
1. Recording an event stores all required fields, monotonic sequence number and chained digest; updating/deleting/truncating events at DB fails; sequence-ordered chain remains valid with out-of-order caller timestamps and detects tamper/gaps (`test/neo-core-workspace-audit.test.ts`).
2. Metadata redaction removes token/phone/secret and address/city/region keys; oversized/deep metadata rejects; immutable audit insertion failure rolls back the action atomically (`test/neo-core-workspace-audit.test.ts`).
3. Owner with view_audit lists own workspace events; other owner/foreign workspace denied; event reads return only own tenant (`test/neo-core-workspace-audit.test.ts`).
4. Classification registry covers every new Neo table and declares retention/deletion/legal-hold; missing entry fails test (`test/neo-core-workspace-audit.test.ts`).
5. Existing #134–#137/Commerce/Homes/full suite remain green (`npm test`).

## 5. Unknowns proved
| Assumption | How checked | Result |
|---|---|---|
| Postgres trigger can reject update/delete | Read migration 032 ledger triggers | Holds; same pattern usable |
| New table set known | `ls db/migrations` at base | neo_workspaces, roles, members, scopes, invitations, tokens + new events |

## 6. References
- `docs/neo-core/TARGET-ARCHITECTURE.md`, ADR-NC-002/012/013.
- `docs/specs/DESIGN-SPEC-0134..0137`.
- `src/shared/privacy.ts`, migration 032 trigger pattern.

## 7. Alternatives
| Option | Rejected because |
|---|---|
| Extend mutable `audit_logs` only | No tenant-scoped immutable view/digest chain; high legacy blast radius. |
| Delete audit events freely for retention | Conflicts with audit integrity/legal hold; retention/erasure declared via controlled policy instead. |
| Add classification only in prose | No ratchet test; new tables could silently omit privacy handling. |

## 8. Trade-offs
- Immutable audit rows mean privacy erasure must minimize/pseudonymize upstream and avoid PII in metadata rather than edit historical events; legal-hold/retention execution is coordinated with #105.
- Two audit tables coexist during transition; new workspace actions write both until a later migration unifies reporting.
- Digest chain serializes appends per workspace via advisory lock; acceptable at workspace scale.

## 9. Rollout/rollback
Additive migration/module/tests/docs; no flag/route/provider. Revert app commit; additive table remains inert; no production deployment.

## 10. Future work
- Privacy deletion fulfilment reach and legal holds — `[deferred → #105]`; application audit producers — `[deferred → #139/#148/#149]`.

## 11. Open questions
None.
