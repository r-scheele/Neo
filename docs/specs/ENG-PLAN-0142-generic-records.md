# ENG-PLAN-0142: Generic records, relationships, search, import/export and history

**Tracking issue:** #142
**Implements:** `docs/specs/DESIGN-SPEC-0142-generic-records.md`
**Surfaces affected:** `platform/neo-api`
**Public-claims impact:** `none`

## 1. Summary

Adds additive migration 123, a generic records/relationships/history/import service and PostgreSQL tests on top of #136/#138/#140/#141 definitions/instances. Risks: schema-to-data validation, tenant isolation, append-only history trigger, bounded query semantics, CSV parser edge cases, import preview/idempotency and duplicate detection under concurrency.

## 2. Shape of change

### 2.1 What changes

- Migration `123_neo_generic_records.sql` (`neo_records`, `neo_record_relationships`, `neo_record_history`, `neo_record_imports`).
- `src/neo-core/generic-records.ts`.
- `src/neo-core/data-classification.ts` (four new entries).
- `test/neo-core-generic-records.test.ts`.
- Docs: spec/plan, ADR-NC-020, CURRENT-STATE/CURRENT-STATUS/HANDOFF/ISSUE-INDEX/issue-manifest, `platform/neo-api/AGENTS.md`.

### 2.2 Structures

- Records store bounded canonical data JSON keyed by instance/record_type with archive state and actor/timestamps; relationships link explicit reference fields; history is append-only revisions via trigger; imports store preview/result/idempotency key/digest.
- The replayed immutable definition supplies record/field/reference schemas (loaded with the internal `loadNeoApplicationDefinitionVersion` loader after authorisation); validation produces field-path errors; empty/whitespace-only text-like values canonicalize as absent and reference fields are excluded from inline data (required references are satisfied by initial links on create and cannot have their last link unlinked); duplicate fields compare through normalized keys (trim + Unicode NFC, case-insensitive email/identifier/text, canonical E.164 digits for phone with a leading `+` stripped, empty == absent); the query API supports allowlisted filters/sort/group/pagination; bulk archive/restore is capped at 100 and restricted to a single programme instance and restore pre-checks duplicate-key collisions; CSV preview/commit/export are bounded (export rejects types with no CSV columns and reports `truncated` when past the cap; a record type with a required reference field is rejected up front).
- Permissions are `programme.read` (reads) and `programme.manage` (mutations/import/export); tenant context is always server-resolved. All mutations use one global lock order (instance row, then record rows sorted by id), lock the record before appending history, write history and #138 audit atomically (export too, counts/type only), and map `23505`/`40P01`/`40001` to domain errors.

### 2.3 Plan coverage checks

- Architecture reuse: #139/#140 definition/replay, #141 instances, #136 context, #138 audit, Postgres immutable trigger pattern.
- Storage consumers: new tables only; no DDL per customer; no rewrite of existing tables.
- Version compatibility: additive migration 123; records bind to an instance whose version supplies the schema.
- External effects: none (no provider/money/messages).
- Approval preconditions: server permissions; import preview digest + idempotent commit.

### 2.4 Tests

The focused PostgreSQL suite (`test/neo-core-generic-records.test.ts`) covers strict archive options, custom fields named like metadata or inherited properties, definition-driven validation, real calendar dates and oversized date values, single-column empty rows, quoted fields and blank numbers; relationship validation/traversal (archived-target filtering before limit); required reference fields via initial links with unlink-last rejection; query filter/sort/group/pagination bounds; duplicate detection with normalization (trim/NFC/case/empty-vs-absent/leading-`+`-stripped phone); empty/whitespace-only text canonicalized as absent (API and CSV); email/phone minLength/maxLength bounds; archive/restore/single-instance bulk limits/default exclusion and restore duplicate-collision pre-check; append-only history trigger + revisions + relationship descriptors; import preview invalid/duplicate rows, required-reference up-front rejection, idempotent commit, export round-trip with the `truncated` flag and bijective formula neutralization; football + academy same-engine isolation; per-permission same-workspace denial and cross-workspace denial; idempotent-retry audit counts and audit-failure rollback; two-connection duplicate/import/bulk races; CSV parser/encoder edge cases (including the 2000-row cap at end-of-input) and max-length long-text round-trip; migration index coverage, database rejection of cross-instance links and history, and UTF-8 export truncation and audit totals.

### 2.5 Security

Tenant context + specific permissions; workspace/instance/type predicates + composite FKs; strict allowed keys/types and payload cap (131,072 UTF-8 bytes, measured with `Buffer.byteLength` and enforced by the SQL `octet_length` check); no SQL/expressions from clients; bounded query/import/export/bulk (single-instance bulk, export `truncated` flag, 1,000,000-byte CSV import cap and 8,000,000-byte export cap, both measured with `Buffer.byteLength`); bijective type-aware CSV formula neutralization (prefix `'` when the value starts with `'` or — after stripping leading Unicode whitespace — with `=`, `+`, `-`, `@`, for text-like fields and non-E.164 phones, preserving E.164 phones and negative numbers) with import-side reversal; duplicate-key normalization (trim + NFC, case-insensitive email/identifier/text, canonical E.164 digits for phone with a leading `+` stripped, empty == absent); history immutable with `ON DELETE RESTRICT` FK; audit snapshots without record payloads; concurrency serialization (global lock order + advisory lock + partial unique index) with `23505`/`40P01`/`40001` mapping and restore duplicate-collision pre-check; cross-workspace denial tests.

## 3. Environments/flags

None; local/test PostgreSQL 17.

## 4. Risky areas

- Migrations (123), identity/auth context, consequential mutations/audit/history atomicity, import/export validation and concurrency; money/providers none.

## 5. Phases

| Step | What | Depends on | Done when |
|---|---|---|---|
| 1 | Migration/records/relationships/history/query/import/export/tests | #136/#138/#140/#141 | focused tests + typecheck |
| 2 | Docs/ADR/manifest + full gate/review | Step 1 | full checks + independent review pass |

## 6. Migration/compatibility

Forward-only additive migration 123; no rewrite/backfill; definitions/versions unchanged.

## 7. Documentation

Spec/plan, ADR-NC-020, docs/neo-core current/status/handoff/manifest/index, AGENTS.

## 8. Rollback

Revert commit; additive tables/trigger inert; no external effects.
