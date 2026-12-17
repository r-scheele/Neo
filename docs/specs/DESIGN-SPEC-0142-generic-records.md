# DESIGN-SPEC-0142: Generic records, relationships, search, import/export and history

**One-line summary:** Adds definition-driven workspace/instance-scoped records with validated fields and explicit many-to-many relationships, bounded filter/sort/group/bulk APIs, append-only history, duplicate detection/archiving, and previewed idempotent CSV import plus tenant-scoped CSV export.
**Tracking issue:** #142
**Workflow path:** `design-eng-implement` (consolidated spec/plan in issue PR on programme integration branch)
**Surfaces affected:** `platform/neo-api`
**Public-claims impact:** `none`

## 1. Problem and current state

#139/#140 define and publish immutable application definition versions and #141 stores programme instances/submissions, but there is no generic, tenant-isolated store for arbitrary record types (teams/players, students/courses/payments, travel groups) with relations, bounded querying, history, duplicate handling, archiving and import/export. Customers need these without a new database or arbitrary SQL per customer.

## 2. Scope and non-goals

### In scope

- Additive migration `123_neo_generic_records.sql`: `neo_records` (workspace/instance/record_type-scoped bounded JSON data, archived state, actor/timestamps, composite tenant FKs), `neo_record_relationships` (explicit reference-field edges with composite tenant FKs/uniques), `neo_record_history` (append-only revisions with a Postgres UPDATE/DELETE/TRUNCATE rejection trigger), `neo_record_imports` (preview/committed state with a unique workspace idempotency key, digest and preview/result JSON).
- `src/neo-core/generic-records.ts`: definition-driven field validation (strict allowed keys/types/required/options/bounds, with empty/whitespace-only text-like values canonicalized as absent), record create/update/get/archive/restore (restore pre-checks a duplicate-key collision under the duplicate advisory lock), duplicate detection on explicit validated fields, relationship link/unlink/traversal (required reference fields are satisfied by initial links on create and cannot have their last link unlinked), bounded filter/sort/group/pagination query (whitelisted operators, hard limits), bounded bulk archive/restore (max 100), append-only history, CSV parse/encode + preview/commit import (rejects invalid rows and duplicate keys, idempotent by key/digest; a record type with a required reference field is rejected up front as not yet supported) and tenant-scoped CSV export.
- Tests on PostgreSQL 17 covering football-like teams/players and academy-like students/courses/payments with relationships, validation, query/filter/sort/group/pagination, duplicate detection, archive default-exclusion/restore, append-only history, CSV preview/commit/export round-trip, cross-workspace denial, permission denial, audit-failure rollback and two-connection races.

### Not in this spec

- Deferred: dynamic forms — `[→ #144]`; generated/controlled interfaces — `[→ #145]`; public registration pages/status portals — `[→ #147]`; document collection/uploads — `[→ #148]`; programme payment initiation/refunds — `[→ #149]`; workflow/approval engine — `[→ #143]`; scheduled automation — `[→ #146]`; HTTP/admin endpoints — `[→ #145/#147/#150]`; privacy erasure reach — `[→ #105]`.
- Excel/XLSX binary export is **not** provided: export is CSV only. Binary spreadsheet output is out of scope for #142 and has no dedicated issue yet; the nearest future home is the reporting/scheduled-export capability `[→ #160]`.
- No provider/money/message calls or production deployment; no per-customer DDL.

### Preserved behaviors

- Existing #134–#141 tables/services/tests unchanged; new tables are additive; published definition versions remain immutable; legacy Commerce/Homes untouched.

## 3. Design

### 3.1 Overview

A record belongs to one programme instance (and therefore to one immutable definition version) and one record type defined in that version. Field validation and relationship targets come from the stored definition version loaded through the internal integrity-verified `loadNeoApplicationDefinitionVersion` loader **after** the operation is authorised. Records store bounded canonical JSON; every mutation appends a history revision; the query API filters/sorts/groups in application code over a single bounded snapshot; CSV import validates all rows into a stored preview and commits atomically/idempotently by a workspace-scoped key plus digest.

```mermaid
flowchart LR
    Version["Immutable definition version (#139/#140)"] --> Records["Generic records + relationships"]
    Records --> History["Append-only record history"]
    Records --> Query["Bounded filter/sort/group"]
    CSV["CSV import"] --> Preview["Validated preview (errors/duplicates)"] --> Commit["Idempotent commit"]
    Records --> Export["Tenant-scoped CSV export"]
```

### 3.2 Components and data

- `neo_records`: `id`, `workspace_id` FK (cascade), `instance_id`, `record_type` (lowercase key), `data_json` (bounded canonical object, max 128 KiB = 131,072 UTF-8 bytes, enforced in code with `Buffer.byteLength` and in SQL with `octet_length`), `duplicate_fields_json`, `duplicate_key` (SHA-256, nullable), `archived_at`, `created_by_user_id`, `updated_by_user_id`, timestamps; unique `(workspace_id, instance_id, id)`; composite FK to `neo_programme_instances(workspace_id, id)`; query index `(workspace_id, instance_id, record_type, archived_at, created_at, id)` for default (non-archived) queries, a second index `(workspace_id, instance_id, record_type, created_at, id)` for includeArchived queries/exports, and a partial unique index on `(workspace_id, instance_id, record_type, duplicate_fields_json, duplicate_key)` over non-archived rows. `record_type` comes from the instance's definition version record keys (service validated; no arbitrary DDL).
- `neo_record_relationships`: `id`, `workspace_id`, `instance_id`, `from_record_id`, `field_key`, `to_record_id`, `created_by_user_id`, `created_at`; unique `(workspace_id, instance_id, from_record_id, field_key, to_record_id)`; both record foreign keys include the workspace and instance; self-link rejected by check. The service validates `field_key` is a `reference` field on the from-record whose `referenceRecord` matches the to-record type in the immutable version.
- `neo_record_history`: `id`, `workspace_id`, `instance_id`, `record_id`, `revision` (positive sequential integer), `action` (`created|updated|archived|restored|relationship_added|relationship_removed|imported`), `actor_user_id`, `before_json`, `after_json`, `created_at`; unique `(workspace_id, record_id, revision)`. A Postgres trigger rejects UPDATE/DELETE/TRUNCATE, so history is append-only, and the record foreign key includes workspace and instance and uses `ON DELETE RESTRICT` so records/instances/workspaces with history cannot be deleted (the trigger and the FK are coherent). Explicit erasure follows #105.
- `neo_record_imports`: `id`, `workspace_id`, `instance_id`, `record_type`, `idempotency_key`, `source_digest_sha256`, `status` (`preview|committed|failed`), `preview_json`, `result_json`, `created_by_user_id`, timestamps; unique `(workspace_id, idempotency_key)`. The source CSV bytes are never stored — only the SHA-256 digest, preview diagnostics and committed record ids.
- Validation: `validateRecordData(definition, recordType, data)` enforces strict allowed keys, required fields, per-type validation (text length/bounds, email/phone length bounds, calendar dates bounded to 10,000 characters, number min/max, select/multi_select options, boolean, upload descriptor with allowed MIME/size, identifier prefix), excludes `reference` fields from inline data (references are explicit), canonicalizes empty/whitespace-only text-like values as absent (an optional `""` is stored as absent, a required `""` is rejected as missing), and enforces the 128 KiB (131,072 UTF-8 bytes) payload cap. Unknown record type/field fails with `validation_failed`.
- Duplicate detection: callers/imports supply `duplicateFields` (bounded, validated existing non-reference/non-upload/non-multi_select fields, non-empty). The key is normalized per field type — trim + Unicode NFC for all text-like, case-insensitive for email/identifier/text, canonical E.164 digits for phone (a leading `+` is stripped so `+2348012345678` and `2348012345678` collide), and empty string identical to absent — then a SHA-256 key is persisted on each record; duplicate detection queries the exact `(rule, key)` pair against non-archived same-instance/type records (complete and index-backed, not a 5000-row scan) plus a partial unique index as the DB backstop; duplicates reject with `duplicate`. Update re-runs the record's own rule under the same advisory lock, and restore (single and bulk) pre-checks a reactivated key under the same advisory lock so a collision throws `duplicate` rather than a retryable `conflict`.
- Query API: bounded `limit<=100`, `offset<=10000`; whitelisted filters `{field, op, value}` with ops `eq|not_eq|contains|in|gte|lte` on validated fields (no SQL from clients/models — filtering/sorting/grouping run in application code); sort by an allowlisted field or `created_at|updated_at|id`; group by one allowlisted field returning bounded groups (max 100); default excludes archived. Multi-select and upload fields support `eq`, `not_eq` and `in`. Filters normalize the values the same way as record writes and compare the contents, independent of option order or upload property order. Search, export and traversal only accept a boolean archive option. Defined field names take precedence over metadata when sorting. Missing fields stay absent even when their names match inherited object properties. The query reads one bounded snapshot (max 5000 candidate rows, exceeding it is `limit_exceeded`).
- Bulk actions: `bulkSetRecordsArchived` takes 1–100 ids, requires every id to belong to one programme instance (a mixed batch is rejected with `invalid_input` before any lock), then locks the instance and record rows sorted by id, applies the same archive or restore operation as the single-record endpoint, is idempotent (already-in-target records are skipped without a new history/audit row) and writes history/audit atomically.
- Relationships: `linkRecordRelationships` validates same workspace/instance, definition reference field target type and no self-link, is idempotent (returns the existing edge), and rejects archived records. `createGenericRecord` additionally accepts `links: Record<fieldKey, recordId[]>` to create initial reference edges in the same transaction with the same validation/locking/history/audit, and a required reference field must be satisfied by at least one initial link. `unlinkRecordRelationships` removes an edge and rejects unlinking the last remaining edge of a required reference field. `listRelatedRecords(recordId, fieldKey, {direction, limit, includeArchived})` traverses outgoing/incoming edges and, like other default views, excludes archived related records (the archived-target filter runs in SQL before the limit; `includeArchived` opts in).
- CSV: RFC4180-compatible parser/encoder with a header row, quoted commas/newlines/escaped quotes, BOM tolerance, quoted empty single-field rows, rejection of trailing text after closing quotes and blank numeric values, bounded cells (the parser accepts the largest validated value plus quoting/escaping — max text length 10 000, cell budget 21 024) and rows (max 2000 data rows, enforced in the parser at end-of-input too) and total bytes (1,000,000 bytes, measured with `Buffer.byteLength`). Import validates headers against definition fields (reference columns rejected), reports row/field errors and duplicate keys without writing, and stores a preview; a record type that has a required reference field is rejected up front with `import_invalid` (not yet supported); commit re-validates the digest/preview (including the normalized `duplicateFields`) and writes records + history + import result atomically, idempotent by workspace key. CSV contains ordinary fields only. If all fields are relationships, export fails with `validation_failed` before reading rows or logging success. Export reads batches of up to 64 rows under the instance lock, returns at most 5,000 rows and 8,000,000 UTF-8 bytes, default-excludes archived, escapes cells and neutralizes spreadsheet formula prefixes with a single bijective predicate — a text-like value (text/long_text/identifier/email/select/date) or a non-E.164 phone value is prefixed with `'` exactly when it starts with `'` or, after stripping leading Unicode whitespace, with `=`, `+`, `-` or `@`; import removes the prefix only when the remainder needs it, so data round-trips while an attacker's `'=1+1` stays neutralized. A leading `+` is preserved for valid E.164 phone numbers and a leading `-` for number fields. Export returns `{ csv, rowCount, truncated }` and sets `truncated: true` when another complete row would exceed either cap.
- Errors: `NeoGenericRecordError` codes (`invalid_input|not_found|forbidden|conflict|validation_failed|duplicate|relationship_invalid|import_invalid|limit_exceeded|integrity_error`). Postgres unique violations (`23505`), deadlocks (`40P01`) and serialization failures (`40001`) are mapped to domain errors, never leaked.

### 3.3 Security/privacy

Every operation resolves the server-side tenant context (`resolveNeoCoreTenantContext`) with a specific permission — `programme.read` for reads, `programme.manage` for create/update/archive/restore/bulk/link/unlink/import **and export** (export can exfiltrate a whole dataset) — never `workspace.read`, and never trusts client-supplied workspace/identity. All mutations use one global lock order — instance row first, then record rows sorted by id — and lock the record row before appending history, so concurrent writes serialize without deadlocks or revision collisions; bulk actions require a single instance so they take exactly one instance lock, and the duplicate-detection scope is serialized with an advisory lock plus a partial unique index over normalized keys (trim + NFC, case-insensitive email/identifier/text, canonical E.164 digits for phone with a leading `+` stripped, empty == absent); restore/bulk restore pre-check a reactivated key under that advisory lock and throw `duplicate` rather than a retryable `conflict`. `23505`, `40P01` and `40001` are mapped to domain errors. Mutations and export append #138 immutable+legacy audit in the same transaction (export audit carries counts/record type only, never row data), so an audit failure rolls back the whole write; idempotent retries write no extra audit row. Record data and history snapshots are never placed in audit metadata (only record/instance/type identifiers). Queries/exports are own-tenant only. History is append-only via a DB trigger with an `ON DELETE RESTRICT` record FK. Import row errors never leak other tenants.

### 3.4 Environments

Local/test PostgreSQL 17; no flags/providers.

## 4. Acceptance scenarios

1. Definition-driven record types/fields/relationships are validated without code changes: create football-like team/player or academy student/course/payment records, invalid field types/unknown keys/required-missing fail with field paths, and relationships reject wrong target types (`test/neo-core-generic-records.test.ts`).
2. Search/filter/sort/group/bounded pagination, duplicate detection, archive default-exclusion/restore and bounded bulk actions work within one workspace and deny cross-workspace access (`test/neo-core-generic-records.test.ts`).
3. Import preview rejects invalid rows and duplicate keys with row/field diagnostics; commit is idempotent by key and exports round-trip supported data with tenant isolation (`test/neo-core-generic-records.test.ts`).
4. Record history is append-only (DB UPDATE/DELETE rejected), readable with revision/action/actor/before-after, and archived records are excluded from default views (`test/neo-core-generic-records.test.ts`).
5. Existing #134–#141/Commerce/Homes/full suite green (`npm test`).

## 5. Unknowns proved

| Assumption | How checked | Result |
|---|---|---|
| Stored definition version supplies record/field/reference metadata | `loadNeoApplicationDefinitionVersion` replay | Holds; records validate from the replayed immutable version |
| Postgres immutable trigger pattern | migration 120/121 pattern | Holds; applied to history table |
| Two-connection duplicate/import races converge | real two-connection PostgreSQL test | Holds; instance row lock + advisory lock + `23505` mapping |
| CSV parser can be bounded without a new dependency | pure TypeScript RFC4180-style parser | Holds; no package added |

## 6. References

- `docs/specs/DESIGN-SPEC-0139..0141`, #135 permission catalog, #136 tenant context, #138 audit helper, #140 replay loader.

## 7. Alternatives

| Option | Rejected because |
|---|---|
| Per-customer tables/DDL | Violates the generic engine/no-code-changes goal and tenant-isolation review. |
| Client/model-provided SQL or expressions | Injection/safety/versioning risk; the query API is whitelisted/bounded. |
| Import without preview/idempotency | Partial writes/duplicate records on retry; acceptance requires preview and idempotent keys. |
| Blanket OWASP CSV neutralization of `+`/`-` for every field | Breaks round-trip of E.164 phones and negative numbers; neutralization is type-aware instead (preserve `+` for valid E.164 phone fields and `-` for number fields). |

## 8. Trade-offs

- JSON record storage avoids DDL per customer but filtering/grouping is bounded in application code; large datasets may later need indexed projections.
- Relationships are explicit edges (not inline answers), keeping validation/audit clean.
- Hard archive-only deletion and append-only history preserve history; privacy erasure hooks defer to #105/#138 registry.
- CSV export neutralizes spreadsheet formulas with a bijective prefix rule (a text-like or non-E.164 phone value is prefixed with `'` when it starts with `'` or, after leading Unicode whitespace, with `=`, `+`, `-`, `@`); `+` is preserved for valid E.164 phone numbers and `-` for number fields, keeping round-trip fidelity for legitimate data.

## 9. Rollout/rollback

Additive migration/module/tests/docs; no flag/provider/deploy. Revert commit; additive tables/trigger inert.

## 10. Future work

- Forms — `[→ #144]`; generated interfaces — `[→ #145]`; public pages/portals — `[→ #147]`; documents — `[→ #148]`; payments — `[→ #149]`; workflow — `[→ #143]`; Excel/XLSX binary export — `[→ #160]`; privacy erasure — `[→ #105]`.

## 11. Open questions

None.
