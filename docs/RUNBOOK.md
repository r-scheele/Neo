# Local runbook

## Backend (port 9090)

Run from `platform/neo-api`. Neo uses PostgreSQL 17 locally (user `neo`, password `neo`):

- **Default Docker container (`127.0.0.1:5432`):** `npm run db:start` starts `neo-postgres-test`
  on `127.0.0.1:5432` with `neo_test` (disposable per-run test schemas) and `neo`. Running
  `npm test` with `NEO_TEST_POSTGRES_URL` and `POSTGRES_DATABASE_URL` unset uses
  `postgresql://neo:neo@127.0.0.1:5432/neo_test` (setting either variable overrides that default).
  Because `npm run db:start` does not create `neo_homes_mobile_dev`, create your local dev database
  once before running `npm run dev` (or create one per concurrent worktree, e.g., `neo_dev_0090`,
  and point `DATABASE_URL` at it):
  ```bash
  docker exec neo-postgres-test createdb -U neo neo_homes_mobile_dev
  ```
- **Custom local PostgreSQL port (for example `127.0.0.1:5549`):** Set the
  PostgreSQL port in the development command below and give tests an explicit
  `NEO_TEST_POSTGRES_URL` for the dedicated test database.

The three assignments below are single-worktree defaults. For concurrent work,
set them to the ports and development database allocated to this checkout. For
example, use API port `9091`, PostgreSQL port `5549` and database
`neo_dev_0090`. Confirm the local database exists and the API port is free before
starting the server. The launch constructs the database URL from those settings
on loopback.

```bash
cd platform/neo-api
neo_api_port=9090
neo_postgres_port=5432
neo_dev_database=neo_homes_mobile_dev
APP_ENV=local PROCESS_ROLE=web PORT="${neo_api_port}" HOST=127.0.0.1 \
DATABASE_URL="postgresql://neo:neo@127.0.0.1:${neo_postgres_port}/${neo_dev_database}" \
MOCK_WHATSAPP_PROVIDER=true MOCK_AI_PROVIDER=true MOCK_PAYMENT_PROVIDER=true \
MOCK_IDENTITY_PROVIDER=true MOCK_LOGISTICS_PROVIDER=true \
HOMES_ENABLED=true HOMES_SUPPLY_ENABLED=true HOMES_DEMAND_ENABLED=true \
HOMES_MATCHING_ENABLED=true HOMES_URGENCY_ACCESS_ENABLED=true \
HOMES_CLOSED_BETA_ENABLED=true HOMES_OPEN_BETA_ENABLED=true \
HOMES_ACCESS_SANDBOX_SECRET=local-sandbox-secret \
WHATSAPP_NUMBER_ROUTES='[{"routeId":"commerce-primary","businessAccountId":"waba-commerce","phoneNumberId":"phone-commerce","displayPhoneNumber":"+2348012345678","tenantId":"neo","domain":"commerce","environment":"local","eventContractVersion":"neo-commerce-provider-events-v1","turnContractVersion":"neo-commerce-whatsapp-turn-v1","credentialProfileId":"commerce-meta-primary","credentialVersion":"commerce-meta-2026-08-a","featureProfileId":"commerce-whatsapp-primary","templateProfileId":"commerce-templates-primary","flowProfileId":"commerce-flows-primary","evidenceProfileId":"commerce-release-primary","enabled":true},{"routeId":"homes-primary","businessAccountId":"waba-homes","phoneNumberId":"phone-homes","displayPhoneNumber":"+2348098765432","tenantId":"neo-homes","domain":"homes","environment":"local","eventContractVersion":"neo-homes-provider-events-v1","turnContractVersion":"neo-homes-whatsapp-turn-v1","credentialProfileId":"homes-meta-primary","credentialVersion":"homes-meta-2026-10-a","featureProfileId":"homes-whatsapp-primary","templateProfileId":"homes-templates-primary","flowProfileId":"homes-flows-primary","evidenceProfileId":"homes-release-primary","enabled":true}]' \
npm run dev
```

`HOMES_ACCESS_SANDBOX_SECRET` only takes effect when `APP_ENV=local` and
`MOCK_PAYMENT_PROVIDER=true`. Without a provider the checkout stays pending with
`provider_unavailable` and the app says so; it never fakes a purchase.

## Mobile app (Metro on 8090)

```bash
cd mobile/neo-homes
EXPO_PUBLIC_HOMES_API_URL=http://127.0.0.1:9090 \
EXPO_PUBLIC_LOCAL_API_URL=http://127.0.0.1:9090 \
npx expo start --port 8090 --host lan
```

Open `exp://127.0.0.1:8090` in Expo Go on the iPhone simulator.
`EXPO_PUBLIC_HOMES_API_URL` must point at the backend, not at Metro.

## Sign-in for local QA

The mock WhatsApp provider returns the verification code in the challenge
response, and the sign-in screen fills it automatically. Use a canonical number
that exists in the database; the local demo participant is `0800 000 0071`.

## Sandbox payment callback (local only)

The sandbox provider signs callbacks with `HOMES_ACCESS_SANDBOX_SECRET` over the
JSON body. A local callback is:

```bash
CID=<checkout id>
BODY='{"eventId":"sandbox-'"$CID"'","type":"payment_confirmed","checkoutReference":"'"$CID"'","providerReference":"sandbox_'"${CID//-/}"'","amountMinorUnits":150000,"currency":"NGN","occurredAt":"2026-10-26T10:05:00.000Z"}'
SIG=$(printf %s "$BODY" | openssl dgst -sha256 -hmac local-sandbox-secret -hex | sed 's/^.* //')
curl -s -X POST http://127.0.0.1:9090/api/homes/access-passes/webhook \
  -H "content-type: application/json" -H "x-homes-access-signature: $SIG" -d "$BODY"
```

Then refresh the checkout screen in the app and tap Activate.

## Database facts

- Migrations run automatically at server start and live in `platform/neo-api/db/migrations`.
- `100_homes_alert_priority.sql` adds `outbox_commands.priority` (default 100) so a paid
  priority-10 alert can be claimed before standard work.
- `npm run db:start` and `npm test` default to Docker container `neo-postgres-test` on
  `127.0.0.1:5432/neo_test`. Override `NEO_TEST_POSTGRES_URL` when targeting a custom local port
  (such as `127.0.0.1:5549/neo_test`) or a dedicated per-worktree database (`neo_test_<issue>`).
- For the sharded CI command locally, start the test database first and run
  `npm run test:postgres:sharded` in `platform/neo-api`. Set `NEO_TEST_POSTGRES_WORKERS`
  to 1–4 (local default 2). Each worker creates and drops its own test database.
  The full suite includes the WhatsApp Lab tests, which require exclusive use of their fixed ports and databases.
  For parallel runs, PostgreSQL needs `max_locks_per_transaction` of at least 256 per worker.
  For the disposable `db:start` container, set the CI value once and restart it:
  ```sh
  docker exec neo-postgres-test psql -U neo -d neo_test -c 'ALTER SYSTEM SET max_locks_per_transaction = 1024'
  docker restart neo-postgres-test
  ```
  Run `npm run db:start` again to wait until PostgreSQL is ready.
- Test runs create a fresh `neo_test_<uuid>` schema per database handle and never write to
  `neo_homes_mobile_dev`.
- For concurrent worktrees (unique `NEO_TEST_POSTGRES_URL`, HTTP `PORT`, and Expo Metro `--port`),
  follow [the engineering workflow](ENGINEERING_WORKFLOW.md).

## Canonical participant cutover (migrations 172 and 173)

Migrations run at server start, each in its own transaction. 172 is inert. 173 links Homes
participants to canonical users, coordinates duplicate open privacy requests, backfills verified
request scope and installs the restricted erasure redaction. Apply both with writers paused:

1. Stop every API and worker instance of the old release, so no sign-in, WhatsApp, privacy or
   Homes write runs during the migration. Inbound webhooks are retried by the provider.
2. Bound lock waits for the migration connection: `ALTER DATABASE <db> SET lock_timeout = '5s';`
   (new sessions only). A lock that cannot be taken fails the migration transaction, which rolls
   back without a partial link.
3. Start one instance of the new release and let it apply 172 and 173. Check
   `SELECT id FROM schema_migrations WHERE id IN ('172_canonical_participant.sql', '173_participant_erasure.sql')`
   returns two rows and `SELECT count(*) FROM users WHERE phone_number LIKE 'deleted:%' AND identity_state <> 'erased'` returns 0.
4. `ALTER DATABASE <db> RESET lock_timeout;`, then start the remaining instances.

Measured locally (PostgreSQL 17, synthetic population, `time-cutover.mts` in the 88B evidence):

| Users / Homes participants / inbox events | 172 | 173 |
| --- | --- | --- |
| 50,000 / 50,000 / 50,000 | 0.26 s | 2.8 s |
| 200,000 / 200,000 / 200,000 | 0.59 s | 10.7 s |

173 grows roughly linearly; most of the time is the participant backfill. It runs `ANALYZE` on the
tables it reads first, because 172's expression indexes have no statistics until then and the
backfill would otherwise plan as nested loops. Migrations are forward-only: do not roll back to a
release older than 172 once 173 has linked participants.

## Release and rollback of the chargeback holds (#906)

The release before #906 cannot process a first chargeback on an order that the seller prepares or
the courier has. The message ends in `dead_letter`, nothing is held, nobody is told, and the
provider's redelivery counts as a duplicate. That release also does not know the holds, and it does
not store that it asked the courier. So old and new processes must not run at the same time, also
not for a short while. A rolling deployment does that when the platform starts the new container
before it stops the old one. The controls are the ones of #866 in `DEPLOY_COOLIFY.md`. When both go
out together, one pause is enough.

Three rules protect the money and the couriers, also when a step below is forgotten:

- While a refund or chargeback message about a payment is not processed, also one in `dead_letter`,
  Neo does not send its payout or refund, books no courier for its order, and the seller cannot go
  on with the order, on the web or in WhatsApp.
- A booking that was taken before and is not finished is asked again only when Neo stored that it
  did not ask. An unfinished booking of the older release ends in `reconciling` and waits for staff.
- A booking that the older release ended stays in `dead_letter`. When the courier may have it, no
  other booking of its order goes out, also not for a new price, until staff end it.

The queries are in `platform/neo-api/scripts` and only read. Each line ends with the next step:
`chargeback-messages.sql`, `courier-bookings.sql`, `direct-bookings.sql` and, for a rollback,
`rollback-check.sql`.

**Before the pause, while Neo still runs**

1. Run `chargeback-messages.sql`, `courier-bookings.sql` and, with #866, its record check. Keep the
   output as the list of known rows. Look up each case at the provider and each unclear booking at
   the courier now, so that the pause is short.
2. List everything that writes to this database: every web and worker application, scheduled task
   and script. Keep Coolify's raw push auto-deploy disabled throughout and afterwards. Have the
   release owner record the previous value of `PRODUCTION_AUTOMATIC_DEPLOY_ENABLED` in GitHub's
   `production-promotion` environment and set it to `false`. Freeze other deployments. Wait for all
   queued and running production workflows and Coolify deployments to finish before stopping writers.
   If you cannot confirm this, postpone the release.
   Look at `LOGISTICS_DELIVERY_MODE` of each application too, now and in the past, but do not change it
   yet. With `direct`, read "Direct bookings" below before you go on.

**The pause**

3. Press **Stop** on every application in that list, and stop the scripts. Do not press Deploy, Start
   or Restart yet. While all are off, webhooks are not stored, and whether they come again depends
   on the provider. If the web runs apart from the worker, stop the worker first and the web last.
4. Run this from your own database client until it returns no rows. A process that was stopped by
   force can leave a session behind that still waits for a lock, holds one, or writes. If a row does
   not go away, stay offline and ask the person who runs the database. Behind a connection pooler,
   look at the sessions in the pooler too.

   ```sql
   -- session check
   SELECT pid, usename, application_name, client_addr, backend_start, state, wait_event_type, left(query, 80) AS query
   FROM pg_stat_activity
   WHERE datname = current_database() AND backend_type = 'client backend' AND pid <> pg_backend_pid()
   ORDER BY backend_start;
   ```

5. Run the queries of step 1 again and compare them with the known rows. A new or changed row in the
   record check: do not start either version, and follow "When a row appears" of #866. A new line in
   the other two is the fault that #906 repairs: look it up as in step 1.
   Then do the direct check, unless you can show that no application ever ran with `direct`.
6. For each line of `chargeback-messages.sql` whose next step says so, run
   `npm run queue:ops -- replay-inbox <inbox_event_id> --actor=<ops-admin-id>`. An opening comes before
   the result of the same case. This only puts the message back in the queue; nothing processes it
   during the pause. The applications are off, so start a one-off container of the image that is on
   the server, with the environment of the application and this command. The command also applies the
   migrations of its own image, so take the old image. It ends by itself. Then repeat step 4.
   `courier-bookings.sql` needs no command during the pause: the old image cannot end a booking that
   is in `dead_letter`.

**Open again**

7. Only when each line of the direct check is closed: deploy the exact authorized release, one
   application at a time. Never run both versions. The first container starts on the queued work within a
   second, before anyone can check. At least one application must have `PROCESS_ROLE=all` or `worker`:
   `web` alone never runs the queue, and bookings, refunds and messages would wait.
8. When `/ready` answers, wait one minute: a message or a booking that an old worker had in its hands
   comes after its lease of 30 seconds. Then run the queries of step 1 again and compare them with
   the known rows. Only these changes are right:
   - `chargeback-messages.sql`: the lines that you replayed are gone.
   - `courier-bookings.sql`: a line with `may have it` that was `pending`, `retry` or `processing` is
     now `reconciling`, or gone because its shipment was saved. A line with `not asked` is gone, waits,
     or ended in `dead_letter` because its order lost its money. A booking that a seller made after the
     start is normal work.

   If a query fails, or any other row is new or changed, also a replayed message that failed again:
   stop all writers immediately, keep automatic deployments disabled, repeat step 4 and find out why
   before anything starts again. Do not edit records to make a row go away.
   Then run this. `/ready` answers without a worker too, so it does not prove one. `workers` must be the
   number of containers with `all` or `worker`, at least 1, and `overdue_bookings` must be 0. If not,
   Neo is not open yet: repair the worker, and do not go on with step 9.

   ```sql
   -- worker check
   SELECT (SELECT COUNT(*) FROM neo_worker_checkpoints
           WHERE stopped_at IS NULL AND checked_at > now() - INTERVAL '30 seconds') AS workers,
          (SELECT COUNT(*) FROM outbox_commands WHERE command_type = 'logistics_book' AND status IN ('pending', 'retry')
             AND next_attempt_at::timestamptz < now() - INTERVAL '1 minute') AS overdue_bookings;
   ```

9. Compare the provider's refunds and chargebacks of the pause with Neo.
10. Only after all applications pass their release checks, the comparison is clean and no other
    deployment is pending may the release owner restore the previous GitHub setting and lift the
    freeze. Keep Coolify's raw push auto-deploy disabled.

**Direct bookings.** An older release accepts `LOGISTICS_DELIVERY_MODE=direct` in production while
automated writes are off. It then asks the courier and stores nothing until the answer is there. If the
answer was lost, Neo does not know that booking. When the seller confirmed again and that went into the
queue, also for a new price, `courier-bookings.sql` calls it `not asked`, and the first worker of
either release books a second courier. This release itself always uses the queue.

- **Do not change the setting while Neo runs.** The restart can cut off a booking, and the seller's
  repeat then goes into the queue, where a worker sends it within a second. In step 5, while everything is
  off, set it to `outbox` on every application, also on the rollback target.
- **The direct check** is `direct-bookings.sql`. Run it once before the pause to see how much there is to
  look up. A line with `DANGER` cannot wait: a worker can send it at any time, so begin the pause. Only
  the run in step 5 counts, after all sessions are gone.
- **A WhatsApp confirmation can be tried again without the seller.** When a stop or a lost answer cut it
  off, its message can still be in the inbox, and a worker of either release may book with it while its
  price is valid. The line then starts with `DANGER`, also when `queued_bookings` is empty. Do everything
  else that the line says too. A line without this warning may have reached the courier too: a message
  whose price is over or whose attempts ran out books nothing by itself, but may have asked before. An older
  release with `direct` that still runs can ask again after a time-out, so look at the courier for two
  bookings of one `order_number`.
- Look for each line at the courier by its `order_number`, the reference of a direct booking. A booking
  under one of the `queued_references` belongs to the table below. Neo cannot know which orders were
  asked, so lines that nobody booked are in the list too. Write down the result, and close each line:

| What the courier says about `order_number` | What to do while everything is off |
| --- | --- |
| It is not there | The line is closed. A queued booking may go out. |
| It is there, and can be cancelled | Cancel it there and wait until the courier confirms that. Then the line is closed. |
| It is there, and must stay | Stay offline. A developer must save it as the shipment of this order. Then the line is gone, and a queued booking ends with that shipment and asks nobody. |
| No clear answer | Stay offline. The line is open. |

- **While a line is open, start neither release**, also not to give up the release and go back, and no
  worker "for a moment". No command stops a booking that waits: `reconcile-failed` and `replay-outbox`
  refuse it. Do not edit the record. A line of an order that is over does not block the start.
- Compare the courier's own list for the time with `direct` with the saved shipments too. A booking under an
  `order_number` whose tracking number is not the one of the saved shipment is a duplicate that already
  happened, and Neo does not show it. Cancel it at the courier.

**Bookings that the courier may have.** This can be done after the release. Look at the courier for the
`idempotency_key` of each line with `may have it`, and then use `npm run queue:ops --` with one of these
and `--actor=<ops-admin-id>`:

| What the courier says | `reconciling` | `dead_letter` |
| --- | --- | --- |
| It is there, and the line names the answer | `reconcile-succeeded <id> --note=<reason>` | Does not happen |
| It is there, and Neo has no answer | Leave it. A developer must help. | Leave it. A developer must help. |
| It is not there, and should go out | `replay-outbox <id>` | `replay-outbox <id>` |
| It is not there, and should not go out | `reconcile-failed <id> --note=<reason>` | `reconcile-failed <id> --note=<reason>` |

- `reconcile-failed` sends nothing. A new price of the same order that waited for it goes out at its
  next look, within 10 minutes. With `replay-outbox` the old one goes out, and the new one ends
  with the same shipment. A replay after a wrong look books a second courier.
- No command can enter a tracking number that Neo did not store. Until a developer helps, Neo books
  no courier for this order.
- A `dead_letter` line with `not asked` blocks nothing. The seller's pages offer no new price once one
  is confirmed, so that booking goes out only after `replay-outbox`.

What a replay of a message does, and what it cannot do:

| The case now | A replay |
| --- | --- |
| Open, payout not sent | Cancels a queued payout, puts the money on hold and tells operations. A win releases it, a loss takes its part. |
| Open, payout sent | Opens the case and tells operations. The money is gone; a loss becomes a debt of the seller. |
| Won or lost since, or on hold already | Holds nothing more and changes no amount. The payment is no longer blocked by this message. |

- A replay never sends, returns or collects money. A courier that was booked meanwhile stays booked.
- Neo knows only what the provider sent. If a result was lost as well, the case looks open here, and
  the money stays on hold until the provider sends the result again.
- Nobody is told when a message ends in `dead_letter`. Run the first query again after some days.
- No command drops a message without processing it.

**The price of a booking that waited.** A price of the courier is valid for 15 minutes, and only the
seller's confirmation checks that. A booking that waited goes out for the price that the seller
confirmed, however old it is. `price_valid_until` in the second query shows it. When the courier then
asks another price, Sendbox bookings end in `reconciling` and need staff. No command cancels a
booking that waits.

**Rollback**

The older release does not know a hold on an order that goes on. Its seller pages and WhatsApp let the
seller prepare the order, complete it, and send a courier, while the chargeback is open. It also asks
the courier again for a booking that is not clear, or for a new price beside it. No setting
prevents that, so `rollback-check.sql` decides:

- **No line:** the older release may start, if the direct check is closed too. This query does not know
  direct bookings, and it leaves out a queued booking that no worker had yet.
- **Any line:** it may not. Do the next step of each line with this release, and check again. An open
  chargeback can take weeks, and nothing ends it but its result. Until then a rollback is not
  possible: repair the fault with a new release.

1. Run it before the pause. A line of work in progress goes away by itself. With any other line, do not
   begin.
2. Do steps 1 to 4 above. The rollback target is then the exact authorized release. While everything is
   off, set its `LOGISTICS_DELIVERY_MODE` to `outbox`. With `direct` it asks without a record again.
3. Run it again, the record check of #866, and the direct check. With a line of `rollback-check.sql`
   now, start this release again, not the older one. With a new or changed row in the record check, or an
   open line in the direct check, start neither. A line that you closed before stays closed, and an order
   whose `first_price_at` is after the start of this release has no direct booking.
4. Do steps 7 to 10 above with the rollback target, also the worker check. A target from before
   `neo_worker_checkpoints` writes no heartbeat, so `workers` stays 0. Then look at `PROCESS_ROLE` in the
   running container instead, and `overdue_bookings` must still be 0. In step 8,
   `rollback-check.sql` must have no line whose `created_at` is before the start. If it has one: stop all
   writers immediately, keep automatic deployments disabled, repeat step 4 of the release and start this
   release again.
5. From then on the older release loses new first chargebacks again. Run `chargeback-messages.sql` every
   day, and have a person look at the order and the payout of each line. The next release needs all
   steps of this section again.

There is no migration to undo.

## Neo Core model budgets

Set `NEO_MODEL_BUDGET` to a JSON object to enable model calls for workspace
application previews and Programme insights. The workspace also needs an active
plan with an `ai_units` allowance. Each AI unit is one input or output token.
An absent or invalid policy or an inactive plan leaves the deterministic paths
available. Mock mode uses the deterministic application preview path and meters
mock insight selections against the same limits as provider selections.

- `version` is a versioned name such as `neo-model-budget-v1`.
- `turn` and `goal` each have integer `tokens` and `costNanos` ceilings.
  One US dollar equals 1,000,000,000 nanos.
- `softPercent` is the percent of the two ceilings available to the primary
  model. The cheaper configured route may use the remaining hard allowance.
- `primary` and optional `fallback` each specify a qualified Responses model
  using `model`, `maximumInputTokens`, `maximumOutputTokens`,
  `inputNanosPerToken`, `outputNanosPerToken`, and optional
  `cachedInputNanosPerToken`. Set rates from the provider's current terms.
  Fallback requires a lower estimated cost for the same input.

Application creation uses the signed-in workspace session as the goal and the
normalized description as the turn. A replay reports that the turn was already
attempted. Neo does not store the description or model output for replay.

Programme insights groups model turns by signed-in workspace actor, UTC day, selected
programmes, metrics and reporting months, so the `goal` ceiling is a daily allowance
per report. Each fresh selection attempt is a turn. Only a cache miss can reserve AI
units, and each turn reserves at most 128 output tokens whatever the policy's
`maximumOutputTokens`. The insight selector uses the policy's `primary` or
`fallback` model; `AI_DRAFT_MODEL` does not choose it. If the budget or plan
allowance cannot cover the call, the report shows the ordered recorded highlights and
logs `insight_planner.fallback` with reason `budget_unavailable` or `plan_limit`.
A reader without workspace-wide programme management permission logs `not_permitted`.

The immutable workspace usage ledger keeps the reservation and settles against
reported usage in the original plan period. A timeout, unknown usage, or a
crash before settlement keeps the estimate charged against the budget. If a
provider reports usage above the reserved bounds, Neo records that usage,
discards the model result, and uses the resulting balance for future checks.
