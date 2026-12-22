# ENG-PLAN-0500: Versioned provider registry

**Tracking issue** [#500](https://github.com/r-scheele/Neo/issues/500) · **Design** [DESIGN-SPEC-0500](DESIGN-SPEC-0500-provider-registry.md)

## Build

1. Add migration 176 for definitions, targets and revisions. Backfill distinct provider and target identities from migration 144 data. Keep draft generation and canonical digest on the target. Block revision update, delete and truncate with PostgreSQL triggers. Classify each new table and keep personal actor identifiers in the existing privacy-managed audit table.
2. Validate strict JSON at every intake using the same manifest parser. Resolve exact qualified capability versions against trusted registrations. Check scope membership, policy, tariff, auth reference and both DNS families. Reuse Neo's canonical JSON serialization for digests.
3. Add the staff-only JSON route under `/admin/provider-registry`. Reuse admin step-up, CSRF and the current role. Storage uses a transaction for draft updates, publication and redacted audit. Recheck actor authority at the write boundary. Require the expected generation and reviewed digest at publication.
4. Read published candidates by runtime environment, region, currency and enabled versioned capability. Link existing connections using their workspace, provider and target keys. Dispatch and activation remain with #501.

## Operator API

Use the existing stepped-up admin cookie. All paths below are under `/admin/provider-registry`.

| Request | Result |
| --- | --- |
| `GET /` | Target IDs for this deployment and the session CSRF token. |
| `POST /validate` | Checks `manifest` with `source` set to `direct`, `import` or `ai`. Returns the redacted result without saving it. |
| `POST /draft` | Saves the validated manifest with its source, reason and expected generation. Use generation zero for a new target. |
| `GET /{targetId}` | Current draft, published history and redacted audit. |
| `POST /{targetId}/publish` | Requires the reviewed `expectedGeneration`, `expectedDigest` and reason. A stale request returns 409. |
| `GET /{targetId}/export` | Redacted draft. Add `?revision={revisionId}` to export a published revision. Send the returned object as the next import's `manifest`. |

POST requests use JSON and include the session token in `csrfToken`. Reasons are `configuration`, `correction`, `migration`, `compatibility` or `credential_rotation`. The response digest covers the redacted manifest. The generation binds the complete reviewed draft, including the credential reference.

## Verification

| Gate | Check |
| --- | --- |
| Strict intake and egress | `test/provider-manifest.test.ts` exercises bad nested fields, invalid references and public, mixed and unavailable DNS results. |
| Permissions and digest-bound publication | `test/provider-registry.test.ts` tests the web entry point, stale drafts, conflict, publication race and PostgreSQL immutability. |
| Redaction and replay | Inspect the redacted export and reimport, check audit contents, and run the existing #164 connection suite for callback replay. |
| Runtime and legacy mapping | Verify the migrated link, tenant denial, environment, region, currency and contract filters on PostgreSQL 17. |

Run `npm run typecheck`, `npm run docs:check`, the focused tests with the dedicated `neo_test_500` database on port 5549, and `git diff --check`. Use synthetic fixtures and DNS results. Retain the forward-only migration if reverting code.
