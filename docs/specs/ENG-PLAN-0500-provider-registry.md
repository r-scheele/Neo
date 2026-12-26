# ENG-PLAN-0500: Versioned provider registry

**Tracking issue** [#500](https://github.com/r-scheele/Neo/issues/500) · **Design** [DESIGN-SPEC-0500](DESIGN-SPEC-0500-provider-registry.md)

## Build

1. Migration 176 backfills platform provider identities and adds targets, revisions and the nullable connection foreign key. It copies no workspace account key. Provider keys and target provider, key and environment are immutable. Targets are unique by provider, environment and target key. Restrict deletes of referenced rows and block revision update, delete and truncate.
2. The strict manifest parser uses the #499 contract directory through one injected resolver for qualified `{ id, version }` ([#736](https://github.com/r-scheele/Neo/pull/736), [#748](https://github.com/r-scheele/Neo/pull/748)). Production validation fails closed until the live directory is wired. A tool registry version is outside this contract. Test with an injected directory.
3. Reuse the existing admin cookie, CSRF and publish step-up window. All operator reads and writes use server `APP_ENV`. Save and publish compare the expected generation, and publication also compares the reviewed redacted digest. Keep reason code, changed fields and prior ID in the revision. Audit publication by revision ID and keep staff identity in the platform audit log.
4. Link connects and reauthorizations through a trusted server target ID matched to provider and workspace environment. Keep #164 scope, grants and callback rules. Discovery compares server runtime environment and reads the latest publication per target. Pin by revision ID. #501 owns runtime enforcement.

## Manifest v1

| Field | Bound and meaning |
| --- | --- |
| `schemaVersion`, `sourceVersion` | Fixed schema identifier and one to three numeric source version components, at most 24 characters. |
| `providerKey`, `targetKey`, `environment` | Stable keys up to 128 characters and the deployment environment. A registry target key identifies shared configuration. |
| `adapter` | Native with a reviewed versioned ID, declarative, or MCP. |
| `regions`, `currencies` | Up to 32 known region and currency codes each. |
| `auth` | None, bearer or OAuth2, with up to 32 scopes. A credential reference is `operator-secret/{environment}/{provider}/{target}/v{n}`, with matching segments and a one- to nine-digit positive version. Environment variable names and raw values are forbidden. |
| `endpoints` | One to eight keyed HTTPS origins. Both DNS families must resolve only to public addresses. |
| `operations` | One to 32 named operations with an exact capability reference, policy version, endpoint key, up to 32 declared scopes, explicit enablement and up to 16 literal field renames. |
| `tariff`, `limits` | Unknown or a nonnegative integer minor-unit amount and supported currency. Rate and timeout are bounded integers from 1 to 60,000 requests per minute and milliseconds respectively. |

## Operator API

Use the existing admin cookie under `/admin/provider-registry`. POST requests use JSON and include `csrfToken`. Change reasons are `configuration`, `correction`, `migration`, `compatibility` or `credential_rotation`.

| Request | Result |
| --- | --- |
| `GET /` | Deployment target IDs and session CSRF token. |
| `POST /validate` | Validates `manifest` from `direct`, `import` or `ai` without saving. |
| `POST /draft` | Saves a validated manifest with source, reason and expected generation. New targets start at zero. |
| `GET /{targetId}` | Draft, added or changed origins relative to the last publication, revisions and redacted audit. |
| `POST /{targetId}/publish` | Takes the reviewed `expectedGeneration`, `expectedDigest` and reason. Stale requests return 409. |
| `GET /{targetId}/export` | Redacted draft or historical revision selected by `?revision={revisionId}`. Returns the manifest object accepted by import. |

## Verification

| Check | Test |
| --- | --- |
| Strict intake | `provider-manifest.test.ts` and `provider-registry.test.ts` cover inert JavaScript, SQL and shell fixtures through all three intakes, accepted renames, fields and public-only DNS. |
| Publication | The registry test covers two declarative providers with one injected contract, independence from `registryVersion`, retirement by disabling operations, and pinned history. It checks competing publication, missing contracts, immutable identity, fresh step-up, origin changes and audit rollback on draft and publish. |
| Legacy grants | The registry test covers a callback replay on a pre-176 connection, two workspaces on one target, wrong tenant, revoked grant and workspace deletion. |
| Redaction and erasure | The registry test scans exports, persisted audit, logs and error output. It verifies staff erasure preserves reason and field diff. The #164 ratchet permits one exact-path `provider-registry.ts` join that projects stable IDs only. `docs/PROVIDER_CERTIFICATION.md` maps the test paths. |

Run `npm run typecheck`, `npm run docs:check`, and focused tests against `neo_test_500` on port 5549. Keep the forward-only migration and historical revisions if application code is rolled back.
