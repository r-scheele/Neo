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

## Personal item owner sign-in (`/sell`, local and test only)

`npm run dev` does not serve `/sell`: it supplies no delivery adapter. A composition must pass `ownerSession: { delivery, routes }` to `createAppServer`, with a mock `delivery.deliver` and one enabled Commerce WhatsApp route. See [Selling one personal item](handbook/05-commerce-workflows.md#selling-one-personal-item) for the other conditions and the refusals.

Check it against the test database (set `NEO_TEST_POSTGRES_URL` for a different one):

```bash
cd platform/neo-api
npm run db:test:ensure
APP_ENV=test MOCK_WHATSAPP_PROVIDER=true MOCK_AI_PROVIDER=true MOCK_PAYMENT_PROVIDER=true \
  node --import tsx --test test/owner-session.test.ts
```

To clean up, sign out on the page. To end every owner session and pending code in a local database:

```sql
UPDATE commerce_web_sessions SET revoked_at = now() WHERE revoked_at IS NULL;
DELETE FROM commerce_web_challenges;
```

To switch it off, stop supplying the composition. Keep the two tables and their privacy handling.

## Neo Test is open to everyone (standing direction)

Owner decision of 31 December 2026 ([#1012](https://github.com/r-scheele/Neo/issues/1012)): everyone who messages Neo Test (staging) may use customer features, with no invitation, phone enrolment, allow list or staff approval. This replaces the tester limits set for #1009 and #1010. It is for staging only.

Still required: sign-in and account ownership, staff roles and permissions, moderation, consent and STOP, spending limits, provider certification and templates, and separation from production. Real money, real courier bookings and provider writes are not opened by this.

**Staff sign-in at `/admin`.** The step-up link is not a reply, so open access does not cover it. It is sent without provider certification only when all of these hold at the moment of sending: it is the queued message (`WHATSAPP_DELIVERY_MODE=outbox`) of one unused, unexpired sign-in request; the phone is still that active admin's; the button, text and `APP_URL` link are exactly Neo's; and that phone messaged the number in `META_WHATSAPP_PHONE_NUMBER_ID` in the last 24 hours. Otherwise it needs certification like any other message. It creates no role or access. To use it, send Neo Test a message, then request the link at `/admin/claim`. Check with `node --import tsx --test test/open-staging-customers.test.ts`.

Settings, all on the staging app only:

```dotenv
STAGING_OPEN_ACCESS_ENABLED=true
STAGING_SAVED_REQUESTS_ENABLED=true
WHATSAPP_DELIVERY_MODE=outbox
STAGING_ALLOWED_RECIPIENT_PHONES=
CLOSED_BETA_PHONE_NUMBERS=
```

**These need a build that contains the #1012 change.** An earlier build (including `dce30ee43`) refuses to start with an empty `STAGING_ALLOWED_RECIPIENT_PHONES`, or with open access together with saved requests or personal items. Never set them before that build is the one being deployed. Item match alerts are not opened: keep their cost decision absent. `CLOSED_BETA_PROVIDER_WRITES_ENABLED` keeps its own requirements.

### Deploy

1. Record the running commit, release labels and image, and save a protected copy of the staging environment.
2. Choose the full commit that contains #1012 and has passed CI.
3. Apply the settings above and set `APPLICATION_RELEASE` and `APPLICATION_COMMIT` to that commit.
4. Stop the old worker and let it finish its sends, then deploy that commit to the separate staging resource. Do not change any production resource.
5. Check `https://staging-api.withneo.app/ready` and `/health` (`applicationRelease` must name the chosen commit), then `/health/providers`, `/health/queues`, startup errors and dead letters.

### Real checks after deploy

Use phones that were never on a list, with their owners' agreement and no real customer data. A green health check is not proof of delivery.

1. A new number sends a greeting and receives the reply on the phone.
2. It saves a search with no results, confirms it, then lists it again after a restart.
3. Verify that a web request cannot trigger a paid sign-in message. Test selling separately when public owner sign-in lands.
4. A second new number cannot see or change the first number's requests or items.
5. A number without a staff role is refused at `/admin`; an item is not public before staff approval.
6. STOP stops optional messages, and nothing is sent without its consent.
7. Queues drain with no new dead letters; production's release is unchanged.

Open access in Neo does not lift Meta's own limits. A Meta test sender still delivers only to its registered recipients, and templates and the 24-hour window still apply. Record any check you could not run.

### Rollback

Restore the previous commit, image and labels **together with** the saved environment, because the old build rejects the settings above. Stop the new worker first. To close access while keeping the new build, set the three `STAGING_*_ENABLED` switches above to `false` and restore both phone lists, then restart. Keep database tables, consent records, delivery history and privacy handling; do not reverse migrations.

## Personal item pages on staging

This first release opens conversations and private saves. The older template-based sign-in below is incompatible with public access. Keep Neo Test open while customer-initiated sign-in is integrated. Do not use the restricted configuration below on Neo Test.

`/sell`, `/admin/personal-items`, `/i/{alias}` and `/interest` are off on staging by default. To turn them on, set all of:

- `STAGING_PERSONAL_ITEMS_ENABLED=true`
- `STAGING_OWNER_AUTH_TEMPLATE=<name>:<language>`, a Meta-approved template in the **authentication** category with a copy-code button. Codes are never sent as free text.
- `STAGING_OPEN_ACCESS_ENABLED=false`
- `APP_URL` as the public HTTPS staging origin
- testers in `STAGING_ALLOWED_RECIPIENT_PHONES`
- exactly one enabled Commerce WhatsApp route for staging with a real (not mock) provider

The number must be certified, or each tester must also pass the closed-beta rules with `CLOSED_BETA_PROVIDER_WRITES_ENABLED=true`. If the route, template or provider is missing, the pages stay off. Photos need certified, non-mock upload storage. Without it, items are text only.

Owner and staff pages answer only on the `APP_URL` host; any other host gets "Not found" and nothing is stored. A number outside the allow list is never sent a message and no sign-in code is created for it. It sees the same code form as a listed number, including when a listed number asks again too soon. Removing a number ends its access on the next request. A sign-in code is sent once and is not queued: if sending fails, `staging.owner_code_delivery_failed` is logged and the tester asks for a new code.

Staff approval needs review access. A signed-in super admin opens `/admin/personal-items/access` and gives access to an existing super admin, who may be themself, for 8 hours. **Remove access** ends it on that reviewer's next request. Both are written to the audit log. Nothing creates a super admin or changes a role: the reviewer must already be one. To sign in at `/admin`, their number must be able to receive the step-up link: inside WhatsApp's 24-hour window and eligible to receive staging messages.

Rollback: set `STAGING_PERSONAL_ITEMS_ENABLED=false` (or unset it) and restart. Keep the tables and privacy handling. Check sign-in restrictions and the outbound sender inventory with `node --import tsx --test test/staging-personal-items.test.ts test/security-outbound-inventory.test.ts`.

## Personal item links (local and test only)

Apply migration 205. Pass `publicItems: { tenantId: "neo", origin: "http://127.0.0.1:5968" }` to the local test server, replacing the origin with the actual loopback origin. No environment setting turns it on. After owner confirmation, the stable path is `/i/{alias}` and the exact path is `/i/{alias}/v/{version}`. Never substitute a private reference. The optional matcher resolver is `publicItemLink(site)` under the caller's existing locks. Leave it unset without the page. No alert delivery is enabled here.

For local owner sharing, enable `ownerSession.links` and set `APP_URL` to the public site origin. The enabled owner route must match the site tenant. Open a published item at `/sell`, choose **Share**, then **Copy link**. Each same-origin POST checks the owner session, revision, current approval and version before returning a link. The sold or expired notice remains a separate opt-in. Run `NEO_BROWSER_FIXTURE_EVIDENCE=/tmp/neo-copy node --import tsx --test test/owner-publication.test.ts` with the same setup below to verify the clipboard and stale refusals.

For **Prepare card**, configure the local owner image processor and storage and publish a photo approved by staff. The first approved, processed photo is the only image used. The browser builds a 1080 × 1350 PNG, checks the alias and version after rendering and checks again before each download or share. Text-only items keep **Copy link**. The owner browser test above saves the preview, PNG and refusal screenshots. The same test file checks that withdrawing approval while paused keeps both old URLs and Copy link unavailable after reapproval and resume, whether the proposed price was pending, rejected or approved. It simulates a cancelled share sheet and never posts to a service.

For **Ask to connect**, set the same loopback origin in `APP_URL` and `publicItems.origin`. Configure mock WhatsApp, a session secret and `itemInterest` with mock delivery, one enabled Commerce WhatsApp route for this environment and tenant, and `links: { lookupPublicReference, resolvePublicItem }` from `commerce/public-item`. Omitting the callbacks hides the link. The buyer signs in separately at `/interest`.

The worker removes up to 100 closed links per cleanup pass, about every 30 seconds when running with the composition. Status requires `allowStatus: true` on the confirmed web submission. Access checks apply even when cleanup stops. A busy row gives a temporary refusal. No previous content is served. For rollback, omit the composition and resolver, keep the migration and erasure handling, and run `purgeClosedItemLinks` during local cleanup.

From `platform/neo-api` with Node 24, mock providers and a private PostgreSQL 17 test URL in `NEO_TEST_POSTGRES_URL`, run `NEO_BROWSER_FIXTURE_EVIDENCE=/tmp/neo-item-check node --import tsx --test test/public-item.test.ts`. This includes Chromium desktop and mobile screenshots under `public-item`.

## Personal item review (local and test only)

The `/sell` item pages and `/admin/personal-items` use the same composition as `/sell` sign-in. To add photos, it also passes `images: { processor: createPersonalImageProcessor(), storage }`. A reviewer needs a super admin session and a grant, given at `/admin/personal-items/access`. For a local test database, SQL also works:

```sql
INSERT INTO personal_review_grants (tenant_id, user_id, granted_until) VALUES ('neo', '<staff user id>', now() + interval '1 day');
UPDATE personal_review_grants SET revoked_at = now() WHERE user_id = '<staff user id>';
```

After pulling this change run `npm ci` once: it installs the `sharp` binaries for your platform. If `require("sharp")` then reports a missing libvips library, the optional download failed; run `npm ci` again. Until it loads, photo uploads are refused and nothing is stored.

```bash
cd platform/neo-api
npm run db:test:ensure
APP_ENV=test MOCK_WHATSAPP_PROVIDER=true MOCK_AI_PROVIDER=true MOCK_PAYMENT_PROVIDER=true \
  node --import tsx --test --test-concurrency=1 test/personal-web-review.test.ts test/personal-image-processor.test.ts test/personal-items.test.ts \
  test/owner-publication.test.ts
```

To check publishing by hand: send an item for review, approve it at `/admin/personal-items`, then use **Review and publish** on the item page. To see what the owner answered, without any token:

```sql
SELECT reference, action, outcome, expected_revision, created_at FROM personal_web_decisions ORDER BY created_at DESC LIMIT 20;
```

A price waiting on the owner or on staff is `personal_web_submissions.proposed_price_kobo`; use **Discard new price** to clear it rather than editing the row. Rolling back the code leaves migration 207's column unused and harmless; published items stay as they are and can be paused or withdrawn through the item service.

Two reviewers deciding each other's items at the same moment can both be told to retry. That is expected: retry only the decision that answered busy, after the other request has finished. `test/personal-web-review.test.ts` does the same, and still requires both approvals.

Failed photo uploads are cleared by the running dev server. To see any that are still waiting:

```sql
SELECT id, attempts, not_before FROM personal_web_upload_intents ORDER BY not_before;
```

A rising `attempts` means storage is refusing removal. Fix storage and leave the rows: a later pass retries them.

To switch it off, stop supplying the composition. Keep the tables, the approval check and privacy handling: removing the check would expose unapproved items.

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

## Personal delivery quotes (test only)

Migration `203_personal_delivery_quotes.sql` adds four private tables and is additive. No route, worker or
environment setting enables the feature. Check it with `NEO_TEST_POSTGRES_URL=<private database>
node --test --import tsx test/personal-delivery.test.ts` from `platform/neo-api`. To roll back, stop calling the
service; keep the tables and the erasure step. An unfinished review is replaced by the same person's next review,
so it cannot block another delivery.

## Personal delivery test booking, cancellation and tracking

Migration `210_personal_delivery_bookings.sql` adds the attempt and event tables and lets a delivery decision be a
booking approval. The code is `src/commerce/personal-delivery-booking.ts`. Only an injected sandbox courier can be
called: `src/commerce/personal-delivery-sandbox.ts`, an in-process test courier that sends nothing. It is used
only where `InterestSite.testDelivery` is set, in `local` or `test` with `MOCK_WHATSAPP_PROVIDER`. No shipped
composition sets it yet, and no environment setting turns it on. Staging and production never serve it.

### Trying a test delivery

1. Two people agree a price through `/interest`. The item must allow delivery (`delivery` or `either`). A
   connection agreed without an offer has no price: the page refuses it, and the listed price is never assumed. That
   conversation cannot be reopened with an offer for the same listing version.
2. Each signs in at `/interest` and opens `/interest/delivery?conversation=<id>`.
3. Either sets the parcel, collection window (entered and shown in Nigeria time) and payer. The item price is the agreed one, one unit.
4. Each saves their own address. Only the other person's area is shown to them.
5. Both review and confirm the details, then **Get test prices**.
6. The payer approves a price, then the other person approves it.
7. The owner presses **Book test delivery** and confirms. Either person can cancel before collection.

While the pages are composed, the worker pass runs every 30 seconds: it finishes unresolved bookings and removes
arrangements left alone for 24 hours. Every form names the arrangement it was shown for, and typed details also its
version, so a replayed or old page changes nothing newer. Only opening the page starts an arrangement: a form posted
after **Stop arranging delivery** is refused and creates none. The test courier's answers are fixed: ₦1,500 plus ₦500 per started kilogram.

The payer chooses a quote, both people approve it, and the owner confirms **Book test delivery** separately.
`runDeliveryBooking` then books once. States and what to do:

| State | Meaning | Next |
| --- | --- | --- |
| `pending` | Confirmed, courier not called | Run it. A sale, withdrawal, expired price or operations block ends it as `not_booked`. |
| `started`, `unknown` | The courier may hold it | Run it again: it only asks by the same reference. It never books again. The unit stays counted. |
| `booked` | Courier accepted | Signed events move tracking forward only. |
| `cancel_requested` | Asked, not confirmed | Run it again to ask the courier. |
| `cancelled`, `not_booked` | Proven | The unit is free for a new reviewed attempt. |

`unresolvedDeliveryBookings` lists what needs running. To stop new test bookings, supply no courier; keep the tables,
status, cancellation and erasure steps. To close the pages, leave `testDelivery` unset. Return legs, proof files,
courier events over HTTP and an outbox command are not built.

In chat, `whatsapp/neo-commerce/src/item-delivery-turn.ts` reports a booking and records a cancellation request from a
tapped control. Given a `deliveryUrl`, "Can you deliver it to me?" answers a buyer who has one agreed
conversation with that private page; without it, chat says it can't arrange delivery. Passing `deliveryUrl` and
calling the turn belong to the conversation router, which does not do either in this change.

Check with `NEO_TEST_POSTGRES_URL=<private database> node --test --import tsx test/personal-delivery-booking.test.ts
test/item-delivery-turn.test.ts test/personal-delivery-http.test.ts` from `platform/neo-api`.

## Database facts

- Migrations run automatically at server start and live in `platform/neo-api/db/migrations`.
- `100_homes_alert_priority.sql` adds `outbox_commands.priority` (default 100) so a paid
  priority-10 alert can be claimed before standard work.
- `npm run db:start` and `npm test` default to Docker container `neo-postgres-test` on
  `127.0.0.1:5432/neo_test`. Override `NEO_TEST_POSTGRES_URL` when targeting a custom local port
  (such as `127.0.0.1:5549/neo_test`) or a dedicated per-worktree database (`neo_test_<issue>`).
- CI skips the PostgreSQL and WhatsApp Lab jobs when a pull request changes only Markdown in `docs/` or
  the repository root. `Verify` still checks that content. `.github/scripts/docs-only.sh` holds the rule.
- For the sharded CI command locally, start the test database first and run
  `npm run test:postgres:sharded` in `platform/neo-api`. Set `NEO_TEST_POSTGRES_WORKERS`
  to 1–4 (local default 2). Each worker creates and drops its own test database.
  The runner also migrates one template database (`neo_test_tpl_*`). When a test calls `runMigrations`
  on an untouched `openTestDatabase()`, it gets a copy of that template instead of running every
  migration again. Plain `node --test` has no template and migrates each time.
  The Homes restart test filters `pg_locks` by database before disconnecting clients.
  Copies of the template share table IDs, so a table ID alone can match a different worker.
  CI splits the files across four machines with `NEO_TEST_POSTGRES_SHARD` (`1/4` to `4/4`).
  The check named `PostgreSQL tests` passes only when all four parts pass.
  The full suite includes the WhatsApp Lab tests, which require exclusive use of their fixed ports and databases.
  For parallel runs, PostgreSQL needs `max_locks_per_transaction` of at least 256 per worker.
  `db:start` creates its container with the CI value and `synchronous_commit=off`, so a crash can lose the last
  moments of writes to any database in it. For a container created before that, set it once and restart:
  ```sh
  docker exec neo-postgres-test psql -U neo -d neo_test -c 'ALTER SYSTEM SET max_locks_per_transaction = 1024'
  docker restart neo-postgres-test
  ```
  Run `npm run db:start` again to wait until PostgreSQL is ready.
- Test runs create a fresh `neo_test_<uuid>` schema per database handle and never write to
  `neo_homes_mobile_dev`.
- For concurrent worktrees (unique `NEO_TEST_POSTGRES_URL`, HTTP `PORT`, and Expo Metro `--port`),
  follow [the engineering workflow](ENGINEERING_WORKFLOW.md).

### Saved requests (Lab only)

Private saved requests (#976) answer in the local WhatsApp Lab only. Staging and production do not offer them.
Operator check after a Lab journey: `neo_demand_requests` holds the request with `requirements.notify` = `none`,
and `neo_notification_permissions`, `neo_notification_intents` and `buyer_saved_intents` gain no row. Expired
rows in `neo_demand_reviews` should disappear while a worker runs; `Demand review cleanup failed` in the worker log
means they are not. To roll
back, stop passing `savedRequestsEnabled` in the Lab; keep the tables, erasure step and classification entries.

Match alerts for saved requests are not offered by any running server yet: chat offers them only when `alertsAvailable` is passed, and no composition passes it. Do not pass it until the item matching queue has alert options, dispatch checks `itemMatchRelevance` and a public item link works. If `requirements.notify` is not `none` after a
buyer sent STOP, treat it as a defect. A saved search alert cancelled with `reasonCode` `no_longer_wanted` was
withdrawn after it was queued; do not requeue it. Checkout reminders are handled as before. A saved search alert with an unknown result is `reconciling`
and only WhatsApp's signed `delivered`, `read` or `failed` receipt settles it (`sent` is not enough): `queue-ops reconcile-succeeded` and `reconcile-failed`
refuse it, and `replay-outbox` returns it to `reconciling` without sending. After a failed receipt it is a
`dead_letter`, and `replay-outbox` then makes one new attempt. A dead letter from before this change is brought
back to `reconciling` with `replay-outbox`; it has no receipt token and stays there.
Rules: [turning alerts on](neo-core/PRIVATE-DEMAND-REQUESTS.md#turning-alerts-on).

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

### Private item interest service (#960)

Apply migrations 201 and 202 together before using the service. Use an isolated PostgreSQL 17
test database and mock sign-in and contact verification only. From platform/neo-api, set
NEO_TEST_POSTGRES_URL and run `node --test --import tsx test/item-interest.test.ts`.
Run `node --test --import tsx test/neo-item-matching.test.ts` to check blocking after account erasure.
The erasure test uses dedicated accounts so the shared buyer and seller remain available.
Interest sessions and owner sessions have separate credentials and share issuance limits.
Decisions expire after 15 minutes. Exchanges last at most seven days. Contact proofs last at
most 15 minutes. Run `purgeItemInterests(db)` to remove expired proofs, close stale exchanges
and purge closed exchanges and resolved reports after 30 days. Held reports are excluded.
Repeat the transaction after a failed sweep. No automatic worker is connected.

The optional `createAppServer` input `itemInterest` serves the exact path `/interest`.
Local and test use mocked WhatsApp, one Commerce route, a session secret and mock code delivery.
Staging requires HTTPS, STAGING_PERSONAL_ITEMS_ENABLED, restricted access, a session secret,
a dedicated sign-in delivery adapter and a staging recipient check. Check the allowlist when
starting, verifying and using a session. Never supply a mock contact verifier on staging.
Production is excluded. Only supply the WhatsApp handler with the origin, route and tenant
of a configured interest site. An application URL alone is insufficient.
The staging server derives both WhatsApp links from the same approved site and single Commerce
route. The private page requires the configured host. Unlisted and rate-limited numbers see the
same code form without a new message. “How much be the last price?” opens offer guidance only.
With an isolated test database, run `node --test --import tsx test/staging-personal-items.test.ts`
to check signed WhatsApp entry, private review and acceptance with captured delivery.
For a new proposal pass #968's lookupPublicReference and resolvePublicItem in `links` and open
`/interest?alias=<public alias>&version=<version>`. Without the callbacks no new approach opens.
The separate `mock` verifier is required for contact verification and disclosure. Leave these
adapters out of deployed environments. To check both people on loopback with test data, run
`NEO_BROWSER_FIXTURE_EVIDENCE=/tmp/interest-check node --test --import tsx test/item-interest-http.test.ts`
with local Playwright Chromium installed. It uses fixture link callbacks and writes screenshots.
With the same mock setup, open a permitted sold or expired notice and click **Find another**.
Buyer sign-in returns only to `/interest/find-another` with no query. Enter fresh criteria and
review, then discard or confirm. Run `NEO_BROWSER_FIXTURE_EVIDENCE=/tmp/item-check node --test --import tsx test/public-item.test.ts`
to check both notices, blank fields, cancellation, silent confirmation and repeat submissions.
Keep new approaches and disclosure disconnected during rollback. Preserve the tables and
the ability to revoke, block, report and erase records.
