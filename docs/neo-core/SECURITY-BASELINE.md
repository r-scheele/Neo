# Neo Core security and reliability baseline

This matrix covers [#167](https://github.com/r-scheele/Neo/issues/167) against
programme base `daca5e2de9fc59a47011f196ac1281cf90056aea` and its baseline changes.
Verification uses PostgreSQL 17.10, synthetic data and mock providers.

| #167 acceptance criterion | Programme base | Baseline changes and evidence |
| --- | --- | --- |
| PostgreSQL 17 security, privacy and reliability matrix passes with negative cases | Partial. Existing tests covered tenant boundaries, token use, compiler refusals and recovery. Public registration used a shared limit. Neo Core request logs used raw paths and the generic error logger. | The focused matrix below covers the HTTP boundaries, redacted lifecycle signals, worker replay and local restore. The full PostgreSQL suite and independent review are programme gates. |
| No high or critical dependency advisory on production paths. No secrets in config or output. | Partial. [CI](../../.github/workflows/ci.yml#L60) audits production dependencies, and the earlier baseline checked environment output. The request logger accepted raw Neo Core paths and caller request IDs. | The API package audit on 2026-12-18 reported zero advisories. The tracked config pattern check and synthetic environment/log checks passed. Neo Core HTTP and scheduled-action telemetry construct fields from a fixed set. |
| Every new application table has an explicit privacy classification and deletion policy | Met for present tables. The [registry](../../platform/neo-api/src/neo-core/data-classification.ts#L23) had policies. Workspace audit scanned SQL declarations, and [programme reporting](../../platform/neo-api/test/neo-core-programme-reporting.test.ts#L106) already compared the registry with the migrated catalogue. | The [test](../../platform/neo-api/test/neo-core-workspace-audit.test.ts#L203) checks all 64 current `neo_` tables in the migrated PostgreSQL catalogue and includes ordinary and partitioned tables. It checks privacy, retention and deletion fields and proves that adding a quoted, unregistered table fails. Migration 172's platform identity tables are in a separate [registry](../../platform/neo-api/src/neo-core/data-classification.ts#L561). Its [ratchet](../../platform/neo-api/test/neo-core-workspace-audit.test.ts#L230) compares that registry with every table migration 172 adds to the catalogue. It also requires every phone, hash, digest, user, participant and session column to be classified, and requires an expiry index wherever retention runs from `expires_at`. |
| Runbook documents local/test/sandbox boundaries, rollback and operator recovery | Met. The [operator runbook](OPERATOR-RUNBOOK.md) covers the required boundaries and an isolated restore. | The current restore drill uses the same local safeguards and checks the restored application, three pending scheduled actions and replay. |

## Threat and regression matrix

| Boundary | Control and direct evidence |
| --- | --- |
| Untrusted definitions and AI proposals | The [compiler tests](../../platform/neo-api/test/neo-core-application-definition.test.ts#L101) reject unsupported fields, expressions and references. The [creation route test](../../platform/neo-api/test/neo-core-application-creation-route.test.ts#L12) requires the exact reviewed publication action from a manager. |
| Tenant isolation and capability escalation | [Tenant tests](../../platform/neo-api/test/neo-core-tenant-isolation.test.ts#L40) deny access without membership and permission, and reject conflicting scope on storage, jobs and payments. [Workflow tests](../../platform/neo-api/test/neo-core-workflow-engine.test.ts#L224) bind reviews to the current reviewer, session and revision. [Generated pages](../../platform/neo-api/test/neo-core-generated-pages.test.ts#L46) check session, workspace, role and projected data. |
| Public links, status, CSRF and rendered content | [Token tests](../../platform/neo-api/test/neo-core-public-access.test.ts#L139) cover expiry, revocation, wrong scope and bounded use. The [registration test](../../platform/neo-api/test/neo-core-public-registration.test.ts#L116) covers CSRF refusals, replay and escaping of displayed definition text. |
| Uploads, document download and retention | The [upload test](../../platform/neo-api/test/neo-core-public-document-upload.test.ts#L50) covers scoped grants, content and scanner refusals, replacement, replay and removal of expired private files. [Document cleanup](../../platform/neo-api/src/neo-core/document-collection.ts#L823) works from recorded retention dates. |
| Request abuse on public surfaces | The [HTTP limit tests](../../platform/neo-api/test/neo-core-security-baseline.test.ts) cover registration status, uploads, downloads, organiser isolation, trusted proxy handling and the 429 response. [Dispatch](../../platform/neo-api/src/entry/dev-server.ts#L370) applies limits before body parsing or route work. |
| Payment and closed-loop scheduling | The [sandbox HTTP test](../../platform/neo-api/test/neo-core-public-payment.test.ts#L30) rejects invalid payment evidence, replays one verified capture, and joins the authorised portal, payment receipt and settled scheduled action under one trace. The [scheduled-action tests](../../platform/neo-api/test/neo-core-scheduled-actions.test.ts#L91) check stale claims and concurrent workers. |
| Export, audit and restart | [Workspace export checks](../../platform/neo-api/test/neo-core-tenant-isolation.test.ts#L193) restrict exports to their workspace. [CSV checks](../../platform/neo-api/test/neo-core-generic-records.test.ts#L538) cover formula neutralisation. [Operator reliability tests](../../platform/neo-api/test/neo-core-operator-reliability.test.ts#L38) check failure rollback, restart, duplicate delivery, and redaction of synthetic answers and provider content. |

## Signals and limits

The [structured operation event](../../platform/neo-api/src/neo-core/operation-telemetry.ts#L13)
records an operation, outcome and duration. Count events by operation and outcome
to measure throughput and failures. For an availability target in a reporting
window, divide failed requests by completed plus failed requests and compare that
rate with the allowed error rate. Track blocked requests separately. Scheduled work
adds the attempt, queue status
and overdue time for a scheduled action with a saved deadline. The existing
[queue snapshot](../../platform/neo-api/src/shared/durable-queue.ts#L752) gives
queue counts and oldest pending work. Sandbox billing exposes
[workspace usage totals](../../platform/neo-api/src/neo-core/workspace-billing.ts#L119)
and [allowance checks](../../platform/neo-api/src/neo-core/workspace-billing.ts#L211).

HTTP request IDs are server-generated. Once a submission has been resolved through a
valid grant or verified payment receipt, the event can join the related scheduled
work with a workspace-bound keyed digest. Logs omit raw workspace/submission IDs,
request paths, address, credentials, error text, provider payloads and application
answers. Malformed percent-encoding under `/seller` or `/workspace` returns HTTP
400 and logs a fixed path. HTTP 5xx events carry a bounded error class and code,
such as a SQLSTATE, Neo error code, or system error code. Treat the digest as
restricted operational data. It changes when the
session secret rotates. Scheduled completion measures the durable worker result,
including work that settles without a provider handoff.

Queued operation traces use a server-owned ID and an exact tenant match.
Workspace lookup requires an active operator permission, and the global queue
view requires a platform operations administrator. Trace records contain fixed
stages, outcomes, times and attempt counts. Provider summaries use only the
runtime environment, capability and outcome as dimensions. HTTP 429 events
include the fixed rate-limit rule. Erasure sweep warnings include only a count
and opaque hold IDs.

Erasure retires queue traces and removes their queue telemetry. Linked
lifecycle evidence outside the queue is kept with its source, identity,
provider, trace links and metadata removed. This also applies to the previous
Commerce release's deleted-key updates and in-flight lifecycle inserts.

| Surface | Limit per minute, per caller and method |
| --- | ---: |
| Registration, resume and status or checkout | 60 |
| Applicant upload | 45 |
| Document download | 30 |
| Session-protected programme creation, editing, reports, review, organiser task review, profile memory and booking routes | 120 |
| Creator and order claim and verify | 10 per address and operation |
| Homes signed-in reads and writes | 120 reads and 60 writes per participant |
| Seller writes outside existing programme rules | 60 per verified seller |

The new review, definition, document download and upload buckets use a keyed
digest of the verified session user ID when a session applies. Requests without
a verified session use separate address buckets. Registration and rejected callback signatures use address buckets. Verified
callback requests bypass address limits. IPv6 addresses share a bucket within each
`/64` prefix. IPv4-mapped IPv6 uses the plain IPv4 bucket. Path and query values
do not affect the key.

Set `TRUSTED_PROXY_CIDRS` for the Coolify forwarding proxies before relying on
per-address limits. Neo starts with the socket peer and walks the forwarded chain
from the right while each hop matches a configured range. With no setting Neo
trusts only loopback and warns that anonymous traffic can share a proxy bucket.
Existing Neo Core-only `TRUSTED_PROXY_HOPS` continues for private proxy peers
when CIDRs are unset.

When deployment cannot resolve a client address, creator and order claims use a
shared limit of 600 per minute per operation. Homes sign-out remains available
during a quota refusal or counter outage. The
[actor limit tests](../../platform/neo-api/test/rate-limit-actors.test.ts) check
these limits and the `Retry-After` response with synthetic providers on PostgreSQL.

The WhatsApp paid-work guard can record 10 AI turns or 5 speech jobs per
participant per minute, with one cooldown notice. Retries reuse the inbox
decision. The cooldown notice sends fixed text back to the participant through
the verified inbound route. The outbound inventory tracks its queue and send
calls. The queue assigns the notice its trace and removes it on erasure along
with the decision. Commerce AI and speech callers still need to invoke the guard
before paid work.

Staging and production require an `AUTH_SESSION_SECRET` of at least 32 characters.

## Recovery and remaining operational evidence

Follow the [operator runbook](OPERATOR-RUNBOOK.md#4-restore-a-synthetic-backup-to-empty-postgresql-17)
for backup, restore, replay and rollback. The earlier exercise restored programme
commit `a9b83fd6`, and the current exercise repeated the checks with the current
migrations. It matched 117 migration filenames, PostgreSQL relation and constraint
catalogues, triggers, the published definition digest, the submission and both audit
chains. It preserved three pending scheduled actions. Requests across workspaces
were denied, and repeating the archive action left the checkpoint unchanged.
PostgreSQL restored the archive in 2.201 seconds and completed validation in
5.918 seconds from the start of restore.

Production alert delivery, error-budget thresholds, logging retention, managed backup
and object-storage recovery, and live provider cost remain unverified. A classification
entry describes a policy. End-to-end participant erasure through retained record history
and exported copies remains open under [#105](https://github.com/r-scheele/Neo/issues/105).

The current API dependency check ran `npm audit --workspaces=false --omit=dev
--audit-level=high --json` from `platform/neo-api`. The registry reported zero
advisories at 2026-12-18 13:32 UTC. The config pattern scan checked nine tracked
environment examples and operational files. A synthetic credential matched the
scanner's positive control. Synthetic secret and database URL markers were absent
from the environment check output.
