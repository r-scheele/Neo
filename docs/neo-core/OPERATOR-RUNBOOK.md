# Neo Core operator runbook

Use this runbook for local recovery with synthetic data and mock providers. The procedures are based on programme commit `a9b83fd6a764a04deee6245f562df123a4ce003a` and the #167 PostgreSQL 17 restore drill. Production and shared environments require separate authorization. Keep production credentials, data and endpoints out of the run. Do not deploy, send real messages, charge or move money, book a courier, run a real identity check, or call a paid provider.

## 1. Confirm what you are connected to

1. From a clean checkout of the intended revision, record the commit and the expected local port, database name, role and PostgreSQL cluster ID. Use a task-owned PostgreSQL 17 instance bound to loopback and a synthetic database with an explicit name. Check that the local port belongs to that instance. A loopback address alone can also reach a tunnel or another task's database.
2. Use a clean process environment from `platform/neo-api` and check that there is no `.env` in that checkout's API directory and no inherited live credential. The API reads that directory's `.env` even when the parent shell's environment is cleared. Set `APP_ENV=local` for local app checks or `APP_ENV=test` for tests, and set `APP_URL` to the local HTTP URL. For the app and queue commands set `DATABASE_URL` explicitly. For automated tests set `NEO_TEST_POSTGRES_URL` explicitly to a separate disposable test database. Clear `POSTGRES_DATABASE_URL` and `NEO_TEST_POSTGRES_SCHEMA` so a fallback or schema override cannot redirect the check. The default test helpers create and remove per-run schemas. Do not rely on the package's default port 5432.
3. Before starting Neo, running tests, or using queue tools, check the database identity over a read-only connection to the reserved endpoint. Run the identity query as the drill role where it has permission. Compare every value with the reservation and stop on a mismatch. Repeat this check after changing the target.

   ```sql
   SELECT current_database(), current_user,
          current_setting('server_version_num')::int / 10000 AS major,
          (pg_control_system()).system_identifier::text AS cluster_id;
   ```

4. Set `MOCK_WHATSAPP_PROVIDER`, `MOCK_PAYMENT_PROVIDER`, `MOCK_LOGISTICS_PROVIDER`, `MOCK_AI_PROVIDER`, `MOCK_IDENTITY_PROVIDER`, `MOCK_NIN_PROVIDER` and `MOCK_UPLOAD_PROVIDER` to `true`. Keep `RUN_LIVE_INTEGRATION_TESTS=false` and real-money and provider-write features off. A Neo Core workspace's `environment` field identifies the workspace. Runtime mode, database and provider configuration must pass their own checks. Use `local` or `test` workspaces here.

See [Runtime environment](../../platform/neo-api/src/shared/env.ts), [database helpers](../../platform/neo-api/src/shared/db.ts), [API scripts](../../platform/neo-api/package.json), [workspace environments](../../platform/neo-api/src/neo-core/workspaces.ts), and the identity check in the drill's `probe.mts`.

## 2. Check identity and sandbox behaviour

- **Neo Core.** Use synthetic users in two workspaces. Confirm that an active member can read its own submission, a user without membership is denied, and an ID from the other workspace reveals no record. Check that a denied write leaves the record and audit state unchanged. Use the service calls in the restore probe for this check. The #167 baseline found no Neo Core application route binding at the pinned revision.
- **Homes sign-in.** If checking the local app, use the mock WhatsApp provider in direct mode and a synthetic participant. Verify the challenge preview in the app, then confirm the session belongs to the same participant as the Homes conversation. An incorrect or expired code must fail, and a used code must fail on reuse. A different participant must see only their own records. Keep the code and session token out of logs and evidence.
- **Provider sandbox.** For the Homes access-pass callback, `sandbox` means `APP_ENV=local`, `MOCK_PAYMENT_PROVIDER=true` and a disposable `HOMES_ACCESS_SANDBOX_SECRET`. Use the [local callback instructions](../RUNBOOK.md#sandbox-payment-callback-local-only) with a synthetic checkout on loopback. Use the checkout's own references, amount and currency, and sign the exact body with the local sandbox secret. Check that a bad signature leaves the checkout unchanged, a valid matching callback confirms it, a repeat creates no extra payment, and activation requires the owning session. Without the local sandbox configuration the callback is unavailable. For a payout-account identity check, keep `MOCK_IDENTITY_PROVIDER=true` and use synthetic account details. Verify that the mock lookup leaves merchant verification unchanged.

See [Workspace isolation tests](../../platform/neo-api/test/neo-core-tenant-isolation.test.ts), [Homes auth router](../../platform/neo-api/src/homes/homes-mobile-router.ts), [Homes auth tests](../../platform/neo-api/test/homes-mobile-auth.test.ts), [sandbox callback handler](../../platform/neo-api/src/homes/mobile-access-passes/access-pass-http.ts), [access-pass tests](../../platform/neo-api/test/homes-mobile-access-passes.test.ts), and [identity tests](../../platform/neo-api/test/identity.test.ts). The restore drill exercised the Neo Core service checks.

## 3. Stop, restart and check the queue

1. Pause local test clients, callbacks and job producers. Record the running commit, roles, database identity, queue counts by status and the oldest outstanding inbox and outbox timestamps. For a stuck item record its synthetic ID, attempt count, next attempt time, lease expiry and trace ID. Prefer the HTTP queue summary. The `queue:ops` CLI runs migrations before `inspect`, replay, and generic reconciliation. The `close-unknown` and `close-erased` commands skip migrations. Its `show-inbox` and `show-outbox` commands can print payloads and responses. Use the CLI only against the verified synthetic database and keep raw output private.
2. Stop the exact processes you started, using the local supervisor or the foreground process. The shutdown path stops polling, waits for the active work, and tries to save a stopped checkpoint. Verify that the worker PID exited. Treat any interrupted item as unfinished until its lease and outcome have been checked.
3. Recheck the database identity. Start the HTTP app first with explicit `PROCESS_ROLE=web`, `HOST=127.0.0.1` and the reserved port using `npm run dev` from `platform/neo-api`. Web, worker and all-in-one startup run migrations. Keep other starters stopped until the first startup succeeds. Check the loopback endpoints, using the actual reserved port:

   | Endpoint | What to check |
   | --- | --- |
   | `GET /health` | HTTP 200, `ok: true`, the expected `appEnv` and `mockProvidersEnabled: true`. |
   | `GET /ready` | HTTP 200 and `ok: true`. This checks a database query. Use the identity query for the target. |
   | `GET /health/providers` | Provider configuration is mock. Check the mock flags separately for NIN and uploads. |
   | `GET /health/queues` | HTTP 200 and `ok: true` confirm database reachability. |
   | `GET /admin/operations/queues` | As a platform operations administrator, compare queue counts and age, expired leases, reconciliation age, worker checkpoints and provider outcomes. |

4. Start one `PROCESS_ROLE=worker` process with the same revision, database and mock settings. It has no HTTP listener. Confirm its work through queue status and a known eligible synthetic item. Check that it completes with one expected mock effect and a stable idempotency key. Confirm counts across two readings and resume local producers only after the results match expectations. `PROCESS_ROLE=all` combines HTTP and polling. If using it locally, stop both split-role processes before switching.

See [Server roles, health and shutdown](../../platform/neo-api/src/entry/dev-server.ts), [queue CLI](../../platform/neo-api/scripts/queue-ops.ts), and [queue snapshot and claims](../../platform/neo-api/src/shared/durable-queue.ts).

### Follow a trace

Use `tenantId` and `traceId` on the admin queue endpoint to follow the inbox,
outbox and provider result. The admin summary includes up to five oldest
outstanding and five most recently dead-lettered trace examples. Workspace
operators use `GET /workspace/operations/trace` with `workspaceId` and `traceId`
for their own workspace. Keep these links in restricted operational records.

Check each section's status and `asOf` before using its figures. The queue,
worker and provider reads can fail independently. An active checkpoint
becomes stale after 30 seconds without an update. A stopped checkpoint records
a clean exit. Provider figures cover the current and previous 59 minute
buckets. `degraded` means one or more samples were lost and counted.
`out_of_date` means checkpoint freshness could not be confirmed.
`accepted_pending` and `unknown` require checking the owning queue or
reconciliation record before replay.

### Decide whether to replay

| Queue state | Operator action |
| --- | --- |
| `pending`, `retry`, or `processing` | Let the worker handle due work. After an interrupted claim, wait for the recorded lease to expire and check the same item. Keep the original idempotency key. An external effect can have happened before Neo saved its result. |
| Inbox `dead_letter` | Fix the cause and confirm the original synthetic event is still valid. With polling stopped, use `npm run queue:ops -- replay-inbox ID --actor=OPERATOR` for that one event. |
| Outbox `dead_letter` | Confirm the cause is fixed and the mock effect is absent or proven safe to deduplicate. With polling stopped, use `npm run queue:ops -- replay-outbox ID --actor=OPERATOR` for an eligible command. Generic replay rejects payouts and refunds. |
| Outbox `reconciling` | Check matching mock provider evidence and local state first. Leave the command paused if the outcome is unknown. Generic success reconciliation requires a matching reference and evidence and can write domain records. For opted-in provider commands whose outcome cannot be verified, use the close procedure below. Payout transfers and refunds require their owning evidence-backed flow and are outside this runbook. |
| `completed` or `cancelled` | Leave the item alone. |

For an unresolved provider command, run `npm run queue:ops -- close-unknown ID` to preview the current outcome, stored reference and revision. Use `close-erased ID` for an erased case. An active operations admin can apply the same command with `--apply --actor=OPERATOR --note="REASON" --revision=REVISION`. If the preview is stale, inspect the new reference or state and preview again. An applied close records the note and releases ordering with the outcome still unknown. A later original reference can reopen the case without a resend. `npm run queue:ops -- inspect` also lists notification sends with an unknown outcome under `unknownNotifications`; close one with the same `close-unknown` command and its `outboxId`. A notification is never resent.

Use the actual operator identifier and a single known synthetic item for either replay command. Verify the existing item returns to `pending`, the original identifier is preserved and the replay is audited. Then run one mock worker and verify one terminal outcome and no duplicate effect. Stop if outcomes disagree. Keep queue rows, leases, keys and audit records intact. A replay or database rollback cannot undo a message, transfer or other effect that has already happened.

Generic queue replay stores before-and-after snapshots in the operator audit log, which can contain the raw payload and provider response. Keep those snapshots private. Programme message reconciliation records only the queue and reconciliation statuses in its snapshots. For recovery evidence, use the queue trace and the command's reconciliation audit.

See [Queue replay and reconciliation rules](../../platform/neo-api/src/shared/durable-queue.ts), [provider reconciliation](../../platform/neo-api/src/shared/provider-runtime.ts), and [lease, deduplication and ambiguity tests](../../platform/neo-api/test/durable-queue.test.ts). The restore drill retried a record archive with empty effect queues. It did not execute queue replay or restart a running worker.

## 4. Restore a synthetic backup to empty PostgreSQL 17

The #167 coordinator's `parallel/issue-167-restore/` evidence folder contains the recorded sequence in `drill.sh`, the seed and validation assertions in `probe.mts`, and the dated result in `GATES.md`. Use those steps for a repeat of this pinned drill. Preserve the original evidence. The runner is specific to its local checkout, Docker context and image, port, and database names. For an authorized repeat in that setup, copy only the two scripts to a fresh sibling evidence directory at the same depth. Review both scripts and run `bash -n` on the copied runner before execution. The runner reads the programme ref and issue from GitHub during preflight and writes its result and checkpoint locally.

1. Reserve a new, isolated local PostgreSQL 17 container and verify its ID, run label, image, loopback binding, server major and cluster ID. Verify both database names are unused before creating `neo_0167_source` and `neo_0167_restore` from `template0`. Check that each has zero extra schemas, public relations, public routines and extra extensions. Keep HTTP and workers stopped.
2. Migrate the source only. Seed two workspaces, a published definition, a submitted application and a record with create and archive history through the services. Capture the checkpoint before backup. The runner keeps the archive private inside the owned container. It uses `pg_dump --format=custom --no-owner --no-privileges` on the source and records the size, SHA-256 and duration.
3. Recheck the destination name, identity and emptiness immediately before restore. The runner uses `pg_restore --single-transaction --exit-on-error --no-owner --no-privileges` against that existing empty database. Stop on failure. Never use an in-place restore, a shared target or a populated destination. A failed restore or failed validation stays isolated.
4. Validate from a fresh process with a fresh database connection. Compare the restored migration filenames to the pinned tree before starting Neo, since startup could apply a missing migration. Compare schema and constraints, including the five enabled immutability triggers. The saved drill checked three raw SQL formatting differences against the named constraint definitions in PostgreSQL's catalog. Investigate any other schema difference before continuing.
5. Compare the published definition digest, programme/version link, submission state and history to the checkpoint. Verify both workspace audit chains and their last digests. Check all three cross-workspace denials and compare the checkpoint again. Repeat the same archive operation later and confirm the original archive time, counts and digests stay stable, with no new queued commands, payment events or notification deliveries.
6. Record UTC time, commit, server version, durations, archive and checkpoint hashes, counts, and any failure stage. Keep credentials, codes, raw answers and dump contents out of the report. Confirm cleanup of only the owned container and its disposable databases and archive.

The 2026-12-16 drill on PostgreSQL 17.10 restored an 885,586-byte archive in 3.805 seconds and reached validated recovery in 20.933 seconds from the start of restore. It matched 101 migration filenames, 17 Neo tables, five triggers, and audit chains of nine and one events. All three cross-workspace attempts were denied and the archive retry left the checkpoint unchanged. See #167 drill evidence `GATES.md` (G1–G4), `drill.log` and `checkpoint.json`.

## 5. Choose the rollback boundary

- **Application or worker version.** Stop the local processes and check in a separate synthetic copy that the previous revision works with the existing schema, stored records and queued command contracts. Only then restart that revision against the same database. Repeat the identity, health and queue checks.
- **Schema or data.** Neo applies forward migrations and records each completed file in `schema_migrations`. Earlier successful files can remain after a later file fails. Keep those records and the source database intact. If the older revision is incompatible, use a compatible forward fix or restore the matching pre-change synthetic backup into a new empty database and validate it before changing local configuration. Keep consumers paused while comparing work added after the backup and any effects already recorded outside the database. Stop if the checkpoint or effect history cannot be reconciled.

See [Migration runner](../../platform/neo-api/src/shared/db.ts), [startup](../../platform/neo-api/src/entry/dev-server.ts), and the #167 baseline and restore evidence.

The saved drill verifies synthetic PostgreSQL recovery at the pinned revision. The live restart, rollback and sandbox procedures above were checked against source. Managed backups, restore of files outside PostgreSQL, external delivery, production recovery time and acceptable data loss remain unverified. Track the remaining #167 security, privacy and observability checks separately.

## Generated web pages on slow connections

Staff programme pages, review pages and reports use the authorised workspace's
locale and timezone, with direction derived from the locale. Registration and
status pages first check the applicant's supported browser languages and then
use the workspace preference. Unsupported languages fall back to English with
a notice. An invalid timezone falls back to Africa/Lagos with a separate notice.

Use `NEO_PUBLIC_REGISTRATION_COPY` for copy overrides. Its JSON accepts
`locale`, `timeZone`, `dir` and a `messages` object. These three settings
override preferences on public registration only. Add a workspace ID to
`draftHausaWorkspaces` to enable draft Hausa for its public and staff pages,
including reviews. Without that opt-in, Hausa requests fall back to English.
Hausa pages label the draft in Hausa and English.

Existing `ui.*`, `validation.*`, `status.*` and registration data keys still
work. Staff interface keys use `web.<English label>`, for example
`web.Programme reports`. Interface overrides without a locale apply only to English
pages. For other languages, set an explicit locale. Workspace-scoped `data.*` keys
apply in every language. Staff interface overrides
with an explicit locale apply when it matches the workspace locale. Generated
titles can use `data.<workspace ID>.<instance ID>.page.<page key>.title`.
Use the definition ID in place of the instance ID for a programme preview.
On a dashboard with a status summary for the same record type, a status filter
uses the summary's `component.<component key>.summary.<stage label>` copy.
Leave template placeholders such as `{date}` and `{number}` intact. The server
escapes configured text and formats NGN minor units without rounding away kobo.

Pages work with standard links and forms. Eligible GET responses support
gzip for same-origin and direct navigations (`Sec-Fetch-Site: same-origin`
or `none`). Requests without this header receive plain HTML. Grant- and
session-bound pages use `private, no-store`. Pages containing publish
confirmation tokens are served without gzip. The pages
load no image assets. Browser document uploads use the smaller of the
configured field limit and 5 MB. Save a draft before uploading. If the
connection drops, reopen the page to check for the file or retry the same
submission. The upload reuses its receipt when replayed with the same
operation and file. A retry sends the whole file.

Staff pages read answers and files only for the rows they show. The applicant
documents page reads the applications, files and corrections of a page in one
statement each. A record table sorts the records and chooses its page before it
reads any answers. Only a search reads the answers of every record. A report
reads the permissions for each application definition once, and that single read
must contain every permission the report needs.

## Local browser fixture execution (#171)

The browser control plane is opt-in. A local or test workspace owner can start
one fixed synthetic form workflow through the server service
`createNeoBrowserFixtureRuntime`. Its optional `browserStep` handler uses the
durable worker. The existing server and worker do not enable it by default.
The service accepts one configured fixture origin on IPv4 loopback
(ports 9481–9489) and one opaque fixture vault reference. The adapter resolves
its scoped synthetic credential and routes every network request through the
runtime transport. The runtime enforces the run's origin and the fixture's
phase-specific URLs and methods. It blocks redirects and audits denied
navigation even if the adapter reports success. The test adapter is the only
browser implementation.

The service checkpoints inspection, waits for the existing actor- and
session-bound confirmation, submits once and then verifies the receipt
independently. Polling the service returns the receipt ID and bounded counts.
The adapter returns a yes/no result, without page text, network bodies,
credentials or screenshots crossing into durable state or audit. The local
test captures screenshots of the synthetic receipt alone. No model or native
desktop receives browser input or credentials.

Inspection and receipt checks each cost one local execution unit and submit
costs two. Units represent fixture work, with no external billing. Each attempt
is charged before the adapter runs, including a recovered attempt. A run needs
enough budget for both submission and verification before it can submit. The
worker commits the reservation with the queue lease before calling the adapter,
then checks the lease, run and confirmation again before saving a result.
Each adapter attempt gets an abort signal and at most four seconds, bounded by
the run deadline and the lease. The adapter must stop requests and close its
session on abort. An aborted submit is audited as `submit_uncertain` and blocks
the run if the adapter was already running. Any late result is discarded and
audited. A killable process with network access restricted to the runtime
transport must be in place and tested before enabling any real adapter.

Takeover or stop can invalidate the worker's claim while the adapter is still
running. A stop in another process can commit after the transport re-check
and before the request leaves. The site can receive that submit after Stop is
acknowledged. Stop, Takeover and final settlement refusals record
`submit_uncertain` when that request may have gone out, with no receipt until
an independent check verifies one. The same authenticated owner can inspect progress,
hand back to the worker or stop. Handback resumes from that checkpoint in a
fresh isolated browser context. No browser profile, half-filled form or
interactive desktop is transferred. After a submit reservation is committed,
a replacement worker only checks the receipt. An unavailable or absent receipt
leaves a blocked run and requires investigation before starting another run.

To reproduce the fixture check from `platform/neo-api`, install the pinned
Playwright Chromium headless shell and set `NEO_TEST_POSTGRES_URL` to a
disposable PostgreSQL 17 database. Set `NEO_BROWSER_FIXTURE_EVIDENCE` to an
existing writable folder to also exercise the local Chromium fixture on ports
9481–9482 and save screenshots at 390 and 1280 px.

```sh
npx --no-install playwright install chromium --only-shell
node --test --test-concurrency=1 --import tsx test/neo-core-browser-runtime.test.ts
```

Local headless Chromium uses the existing development dependency and only runs
during the optional fixture check. A hosted persistent desktop would require
reviewing measured usage, recovery and idle cost before selecting a provider.
Production requires separate target authorization and legal approval, a
production credential boundary, an independently reviewed isolation and
redaction mechanism, and a separately approved deployment. No production
provider, operator UI, or persistent paid infrastructure is configured here.

## Recover local task wakes

The existing worker scans saved [task wake rules](../specs/DESIGN-SPEC-0497-task-wakes.md) and hands each accepted occurrence to a `neo_task_wake` outbox command. Pending or expired claims recover on worker restart. A claimed command can resolve as fenced after an edit, pause, cancel or erasure. A refused claim delivers nothing. A fenced expiry, or a fenced timer with no later slot, is claimed again once the task can take it, unless an edit, pause or cancel has closed the slot. A lost database connection retries the local command. A dead letter leaves the current rule failed and does not block a sibling. A task with a saved rule still expires at its own hard deadline after that rule fails or is superseded. If the expiry itself is dead-lettered, the sweep queues a new one an hour later; repeated dead letters for one task need investigation. The same sweep expires a live task past its deadline that no rule will expire, such as a parent that never had one, and with it the task's steps and dependents. It waits for a timely reply or completion, and for a suspended owner or archived workspace to be restored. A reply whose command was dead-lettered is never settled and does not hold expiry open. This recovery runs only while `NEO_TASK_WAKE_PRODUCTION_ENABLED` is on. Turning it off or rolling back stops it and does not reopen expired tasks, so list overdue live tasks before enabling it for the first time: every one of them will be expired. Use the owner-bound task service to inspect the task, rule revision, next due, last outcome and deadline. On an exhausted rule, a last outcome of `skipped` or `fenced` means the wake did not run: a pause or the skip policy suppressed it, or its claim was refused. `missed_count` on an occurrence is the number of earlier due runs that went undelivered since the last delivery, including refused ones. Runs dropped by the skip policy are not counted. Queue payloads carry an opaque occurrence ID only.

Inspect queue status and the corresponding `neo_task_wake_occurrences` row by outbox ID. Leave the rule cursor and occurrence history intact. Generic queue replay refuses task wakes. If a failed rule still needs to run, review its deadline and task state, then save the owner-approved rule using its current revision. The same steps apply to an exhausted rule that did not run. An immediate, one-off, scheduled or deadline replacement can use the original time, because a fenced or failed occurrence delivered nothing. A daily, weekly or continuous rule skips past slots when saved, so it runs again only from its next future slot. A replacement cannot repeat a run that was already delivered at that time under the same rule ID.

1. Apply migration 177 and upgrade every process that consumes the outbox with `NEO_TASK_WAKE_PRODUCTION_ENABLED=false`. Verify the running build of each `worker` and `all` process sharing that database. Enable production only after every such process recognizes `neo_task_wake`. Old workers can claim commands they cannot settle. Keep production off during any mixed-version rollout.
2. Before rollback, stop the owning ingress from accepting task signals. Leave production enabled until this query returns no rows. It lists accepted replies that no worker has handed off. Migration 177 stays in place and blocks expiry for a task with a ready reply, and a build without the wake sweep cannot consume it.

   ```sql
   SELECT rule.task_id, task.state, signal.received_at
   FROM neo_task_wake_signals signal
   JOIN neo_task_wake_rules rule ON rule.id = signal.rule_id AND rule.revision = signal.revision
   JOIN neo_tasks task ON task.id = rule.task_id
   WHERE rule.status = 'active' AND NOT neo_task_terminal(task.state)
     AND NOT EXISTS (SELECT 1 FROM neo_workspaces workspace WHERE workspace.id = task.tenant_id AND workspace.status <> 'active')
     AND NOT EXISTS (SELECT 1 FROM neo_task_wake_occurrences occurrence WHERE occurrence.rule_id = rule.id
       AND occurrence.occurrence_key = 'wait:' || rule.revision AND occurrence.status = 'fenced')
   ORDER BY signal.received_at, rule.task_id;
   ```

   A listed reply stays pending while its task cannot take it, for example while paused, before the matching wait, behind a parent or prerequisite, or after its owner loses authority. Resolve each through the owner-bound task service: restore the condition and let the worker consume it, or cancel the task. Do not roll back while rows remain. The query leaves out archived workspaces: nothing can resume or cancel their tasks, and their replies stay unconsumed on either build.
3. Then set `NEO_TASK_WAKE_PRODUCTION_ENABLED=false` on all producers and restart them on the compatible build. Keep its workers running to drain existing wakes. Confirm that there are no pending, retrying, processing or reconciling `neo_task_wake` commands and no orphaned queued occurrences, and run the query again. Turning production off stops the sweep, so re-enable it on the compatible build if rows returned. Investigate existing dead letters before rolling back. Leave migration 177 in place. Keep the wake-compatible build on every process that can erase task data, including the API and fulfilment workers. A drained queue can still contain completed wake data that must be cleared when a held task is erased. If erasure cannot stay on a compatible build, keep that build with wake production off and roll forward with a fix.
4. To stop one task, use its owner-bound pause or cancel. Those actions fence existing wakes. The phase A task truncation procedure applies only before migration 177. After 177, use the owner-bound erasure procedure to remove task content and its dependent wakes. Archiving a workspace refuses its queued wakes and keeps the rules, which resume if it is reactivated. Deleting a workspace row removes its rules, replies and occurrences, clears their commands and cancels the unfinished ones. PostgreSQL refuses to delete a workspace that has audit events, which includes every workspace created through the service.

## Personal reminders

`src/neo-core/reminders.ts` stores a reminder as a personal task, one saved wake rule and a `neo_reminders` row (migration 214). A person can create, move, pause, resume, snooze, finish, cancel and list their own reminders. A reminder is one-time, daily, weekly or monthly. A monthly day that a month lacks runs on that month's last day, and returns to the chosen day afterwards. Times default to the stored time zone.

The task wake worker publishes the notice when a wake is due, so nothing is sent unless `NEO_TASK_WAKE_PRODUCTION_ENABLED=true` and notification delivery is composed for the route. A queued notice is not a delivery: the reminder reads `sending`, then `sent`, `delivered` or `unable` from the notification records.

- A wake found more than 24 hours late publishes nothing. A one-time reminder then reads `missed`; a repeating one moves to its next time.
- A notice expires 24 hours after it was due, or at the next occurrence if that is sooner.
- Changing, pausing, cancelling or finishing a reminder withdraws a notice that has not reached the provider. One already handed to the provider cannot be recalled.
- A repeat of the same confirmation returns the same reminder. The same request with a different time is refused.
- Pausing, cancelling or finishing also stops a snoozed copy. Resuming does not bring it back. A paused reminder must be resumed before it can be snoozed.
- A button belongs to one round: once the next round is due, WhatsApp rejects the earlier delivery’s buttons even if the worker is still catching up. Each round can be snoozed once.
- A person can hold 50 open reminders. A daily or weekly rule runs at most 366 times, and a monthly rule 120 times.
- Text is kept to one line of at most 240 characters.

To check locally: `node --import tsx --test --test-force-exit --test-concurrency=1 test/neo-reminders.test.ts` with `NEO_TEST_POSTGRES_URL` set to a loopback database.
