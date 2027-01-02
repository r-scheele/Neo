# Local runbook

## Backend (port 9090)

When checking concurrent queue activity, refresh the PostgreSQL statistics snapshot inside the test transaction before reading it again.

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

Making listing photos smaller needs the native module in `expo-image-manipulator`. Expo Go has it. An installed
build gets it only when it is built again; until then it sends the original photo, as before. The app has no
over-the-air updates. If `expo-updates` is added, set `runtimeVersion` to the `fingerprint` policy, so that an
update only reaches builds with the same native code.

## Sign-in for local QA

The mock WhatsApp provider returns the verification code in the challenge
response, and the sign-in screen fills it automatically. Use a canonical number
that exists in the database; the local demo participant is `0800 000 0071`.

## Database requests after close

When the PostgreSQL worker exits, unanswered requests and new requests fail with
"Postgres database is closed." A missing reply does not prove a write rolled back.
Check the saved state before retrying a write. Calling close again after shutdown
returns immediately. From `platform/neo-api`, run
`node --import tsx --test test/postgres-reserved-connection.test.ts`.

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

Still required: sign-in and account ownership, staff roles and permissions, moderation, consent and STOP, spending limits, provider certification and templates, and separation from production. Public staging allows replies tied to incoming WhatsApp messages even when checkout is off. Sandbox checkout requires both `CLOSED_BETA_PROVIDER_WRITES_ENABLED` and `AUTOMATED_COMMERCE_WRITES_ENABLED`. Payment and shipment callbacks do not count as customer messages. Keep real money and real courier bookings off.

**Web sign-in links** (`/admin/claim`, `/seller/claim`, `/creator/claim` and the order page's tracking link). These are not replies, so open access does not cover them. One is sent without provider certification only when all of these hold at the moment of sending: it is the queued message (`WHATSAPP_DELIVERY_MODE=outbox`) of one unused, unexpired sign-in request; the phone still belongs to that active admin, shop owner, creator or order buyer; the button, text and `APP_URL` link are exactly Neo's (an order link may carry only the dispute continuation); and that phone messaged the number in `META_WHATSAPP_PHONE_NUMBER_ID` in the last 24 hours. Templates and any other message still need certification. No role or access is created. To use one, send Neo Test a message, then request the link. Asking again within two minutes for the same order or creator link sends nothing while the first is queued or sent; a failed send does not block another try, and earlier links stay usable until they expire. A link to a phone that has not messaged in the last 24 hours is not queued (unless the sender is certified), so it leaves no dead letter; the claim page answers as usual, the server logs `staging.sign_in_link_not_queued` without the phone, and asking again after a message works. Provider failures on queued links still dead-letter. This is a resend window, not a daily limit. Check with `node --import tsx --test test/open-staging-customers.test.ts`.

A reply's own copies are covered too: a Flow's fallback and the [plain text copy of a rejected reply](handbook/03-message-lifecycle.md#when-a-reply-is-rejected), with the same recipient and 24-hour checks.

**Answers from other queues (#1012).** A registration reply and the photo of a Homes match are also sent without provider certification in open staging, only when stored ids lead back to the signed message that asked: same tenant, route and number, within 24 hours. For a registration it is the message the queued reply names; for a photo it is the message that confirmed that seeker's interest in that match. Templates, proactive alerts and other queued notices still need certification. In open staging an enabled staging registration number takes the same access rule, for these replies only; its confirmation notice and its templates still need certification. Closed staging and other environments are unchanged.

**Files sent in chat (#1012).** While staging is open, the WhatsApp worker stores what customers send without object-storage certification, only on staging's own disk or a bucket absent from `PRODUCTION_FORBIDDEN_STORAGE_BUCKETS`, with provider writes enabled. The same rule covers the photos a signed-in owner adds to their own listing on `/sell`: sign-in, ownership, type, size and count limits are unchanged, and until staff approve the item only the owner and a reviewer with review access can open them. Those photos need real storage (`MOCK_UPLOAD_PROVIDER=false`); local disk must be on a volume that survives a redeploy. When a required storage certification is missing or no longer valid, an upload answers 503 “Photos cannot be added right now”, stores nothing and leaves the item unchanged; it is not a fault in the seller’s photo. Other web and staff uploads still need certification. Check with `node --import tsx --test --test-force-exit --test-name-pattern="listing photo" test/staging-personal-items.test.ts`.

That covers the files the worker itself keeps, such as a shop owner's product photo. A personal seller who sends a photo and chooses to sell has nothing fetched or kept from the chat: they add photos on `/sell`, under the rule above. Check both through the signed webhook, with a mocked Meta download and temporary disk storage, with `node --import tsx --test test/open-staging-chat-photo.test.ts`.

Settings, all on the staging app only:

```dotenv
STAGING_OPEN_ACCESS_ENABLED=true
STAGING_SAVED_REQUESTS_ENABLED=true
STAGING_PERSONAL_ITEMS_ENABLED=true
PUBLIC_WHATSAPP_PHONE_NUMBER=<Neo Test number with country code and leading +>
WHATSAPP_DELIVERY_MODE=outbox
STAGING_ALLOWED_RECIPIENT_PHONES=
CLOSED_BETA_PHONE_NUMBERS=
```

Use a build with customer-initiated sign-in. The first public replies build (#1013) supports private saves but rejects open personal pages. An older build may also reject empty recipient lists. The provider-writes flag controls other effects independently of conversational replies. Public access grants no budget for match alerts.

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
3. Verify that a web request cannot trigger a paid sign-in message. Open /sell, message Neo Test using the sign-in button, then open the reply in the same browser and confirm. Verify a second browser cannot finish the sign-in.
4. A second new number cannot see or change the first number's requests or items.
5. A number without a staff role is refused at `/admin`; an item is not public before staff approval.
6. STOP stops optional messages, and nothing is sent without its consent.
7. Queues drain with no new dead letters; production's release is unchanged.

Open access in Neo does not lift Meta's own limits. A Meta test sender still delivers only to its registered recipients, and templates and the 24-hour window still apply. Record any check you could not run.

### Rollback

Stop the new worker first. Restore the previous public staging commit, image and release labels with their matching environment. Keep public access on and both tester lists empty. To roll back only the private conversation features, unset `STAGING_PRIVATE_HOMES_ROUTE`, `STAGING_PROPERTY_ALERT_ZERO_CHARGE` and `STAGING_REMINDER_ZERO_CHARGE` together with setting `STAGING_PRIVATE_TURNS_ENABLED=false` before restarting. Leaving either dependent setting populated prevents startup. Keep the database tables, consent records, delivery history and privacy handling. Do not reverse migrations.

**Replayed or reclaimed Homes codes.** Once a send has started, a command with no saved receipt returns to `reconciling` on every later attempt, including after the code has expired or a setting has changed. It is never sent again and is not reported as skipped. A command that never started a send is still skipped. Check with `node --import tsx --test test/homes-mobile-auth-delivery.test.ts`.

**Homes app sign-in codes** (`neo_homes_auth_v1`). Open staging does not exempt them: without current WhatsApp certification the worker sends nothing and marks the command `dead_letter` with "WhatsApp verification was not sent." The app still says a code is on its way, so do not offer app sign-in as working on open staging. Allowing this paid template without certification needs, first:

- a recorded spending decision and limit for authentication messages, with an imported Meta rate and an owner for the spend (a new app customer has no workspace or participant yet);
- recorded Meta approval of the template on the staging sender.

With certification in place the code is sent as before, to any number that asks, and no spending limit is checked beyond the per-number request limits. Check the refusal with `node --import tsx --test test/homes-open-staging-signin.test.ts test/homes-mobile-auth-delivery.test.ts`.

## Personal item pages on staging

Use the public settings above with HTTPS, a private session secret and one enabled staging Commerce route with a real WhatsApp provider. Check that the public phone number belongs to that route. A missing route or provider keeps these pages unavailable. Certified storage is needed for photos.

On `/sell` and `/interest`, start in the browser and send the prepared message from the account's own WhatsApp. The private reply contains a one-use link. Open it in the browser that started the request and press **Sign in**. If WhatsApp uses a different browser, reopen the link in the original browser. A visit alone cannot sign anyone in. Never put links or challenge text in logs or screenshots. Start again if delivery fails or the link expires.

Open staging never sends a paid authentication code in response to a web form. The older template setting applies only to restricted configurations and is unnecessary on Neo Test. The public and private pages still require the configured host. A new customer can message Neo Test without visiting a web page.

Staff approval needs review access. A signed-in super admin opens `/admin/personal-items/access` and gives access to an existing super admin, who may be themself, for 8 hours. **Remove access** ends it on that reviewer's next request. Both are written to the audit log. Nothing creates a super admin or changes a role: the reviewer must already be one. To sign in at `/admin`, their number must be able to receive the step-up link: inside WhatsApp's 24-hour window and eligible to receive staging messages.

### Named staging reviewer

One account may review personal items on staging without being a super admin. It gets the review queue, photos, approve, reject and withdraw at `/sell/review`, for the route's tenant only. It gets no admin session, no `/admin` page and no way to give access. It cannot review its own item.

It needs open staging with WhatsApp sign-in (`STAGING_OPEN_ACCESS_ENABLED=true` and `PUBLIC_WHATSAPP_PHONE_NUMBER`), and the account must already exist. Without open access, sign-in is by template code and works the same way.

1. Apply migration 218.
2. In the staging API settings, set `STAGING_PERSONAL_REVIEWER_USER_ID` to the account's user id and restart. Read the id from the staging database. Do not put it in a ticket, a commit or a chat. Production, local and test refuse this setting.
3. Inside the staging API environment, from `platform/neo-api`: `node --import tsx scripts/staging-reviewer.ts grant`. It gives 8 hours and writes the audit log. It prints no account detail.
4. The reviewer then signs in at `/sell` and opens `/sell/review`. If they were already signed in, they must **Sign out** and sign in again: only a sign-in verified after the grant counts, for 1 hour.

`node --import tsx scripts/staging-reviewer.ts revoke` ends it on the next request. Giving access again does not revive an earlier sign-in; any change to a grant row issues it again. To remove the reviewer, revoke and unset the setting.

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

## Admin console

`/admin` is one console for staff. Every page takes its layout, navigation and components from
`platform/neo-api/src/entry/admin-shell.ts`; add a page there rather than writing another document shell.

- **Navigation follows the role.** Support staff see Overview, Support and Order disputes. Operations staff
  also see privacy, payments and payouts, shops and system pages. Super admins also see personal item
  reviews, reviewer access (only where this server composes those pages) and the provider registry. A new
  route needs its gate and its navigation entry to name the same roles.
- **Consequential actions are reviewed first.** Shop, payment, receipt, dispute, privacy, payout, refund and
  case-closing decisions show what will happen and change nothing until the review form is confirmed. The
  confirmation is signed with `AUTH_SESSION_SECRET` for that admin session, the exact fields shown and the
  record's state, and lasts 10 minutes. A changed, expired or already used one shows the review again.
  Service checks still run on the confirmed request.
- **Sign in from WhatsApp.** A staff member can message `admin login` (or `admin sign in`) to the default Neo number
  and receives their own single-use link, the same one the sign-in page sends. It must be the whole message, typed
  by them and under 10 minutes old. Anyone who is not staff gets an ordinary Neo reply.
- **Staff links can be copied.** Both ways of asking send the link as plain text, not a button, so it can be
  pressed, held, copied and opened in any browser. Opening it uses it up, so link previews stay off.
- **Errors keep what was typed**, and a finished action redirects with a `done` code from a fixed list.
- **Sign-in** returns to the page that was asked for when the WhatsApp link opens in the same browser.
  The link itself is unchanged, because delivery accepts only the exact link it issued. **Sign out** ends the
  session.
- **Phone numbers are masked** in lists. Support and privacy cards can show the full number, because staff
  need it to confirm who is asking.
- `/admin/operations/queues` and `/admin/provider-registry` show a page to a browser and keep their JSON for
  API clients.

Check it with `node --import tsx --test test/admin-console.test.ts`; set `NEO_BROWSER_FIXTURE_EVIDENCE` to a
directory to add the Chromium check of every page at 320 to 1920 pixels, with screenshots.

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

The quote and booking privacy tests check complete fixture phone numbers, contact labels, addresses and
directions. A delivery ID can contain `0800` without containing a phone number.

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

## Due reminders

A reminder confirmed in WhatsApp is delivered through the notification records, as a `reminder` notice
(`platform/neo-api/src/shared/notifications`). The scheduler publishes it when due; the composition in
`platform/neo-api/src/entry/reminder-delivery.ts` decides whether this server can send it. Without that composition,
nothing is sent. It does not switch `NEO_NOTIFICATION_DISPATCH_ENABLED` on.

Who can be sent to is decided by each person's own records, not by a tester list (#1012): the permission given by
confirming the reminder, no later STOP, an account, the route and the no-charge record. The reminder and item match
alert compositions do not read `STAGING_ALLOWED_RECIPIENT_PHONES` or `CLOSED_BETA_PHONE_NUMBERS`, and open access does
not turn them off. A composition without its approval (`reminderDeliveryPermission` or `itemAlertPermission`) still
sends nothing. Item match alerts are still limited to the recipients named in their spending approval (below), so
opening access does not make anyone else eligible for a paid alert. Startup checks and the staging provider's own
recipient guard are separate: see [`WHATSAPP_STAGING_E2E.md`](WHATSAPP_STAGING_E2E.md).

What is sent:

- Inside 24 hours of the person's last message: `Reminder: <their words>` with the buttons Done, Snooze 15 mins and
  Reschedule.
- Later than that: only an approved utility template that carries none of the words. Otherwise the notice is held as
  `template_unavailable`. A deployment currently never uses a template for reminders.

Quiet hours, the daily count, weekends-only and summary preferences do not delay a reminder, because the person chose the
time. STOP, permission (given by confirming the reminder), a pause, the route and the no-charge check still apply.

Permission is granted with `grantReminderPermission`, naming the turn that carried the confirmation. A STOP, or a
stop of task updates, received after that turn wins, even if a START follows (migration 217 keeps the stop's receipt
order). After a stop, only a later stored confirmation can restore permission. If the confirmation is missing
or predates the stop, the grant returns false and the reply must not promise delivery.
A stop arriving during the write stays queued for the next permission check before dispatch. Run the
“committed between” cases in `test/neo-reminder-delivery.test.ts` to check both forms of STOP.
If a message arrives after this check but before the send attempt is recorded, the worker defers the reminder
until it processes the new message. The “just before the reminder attempt” cases verify that a STOP then blocks the send.

### STOP just before a send

Every notice sent by `dispatchNotification` checks STOP, consent, pauses and a cancelled task in one last read, after the
send guard and right before the provider call. To check it, with the test database running, from `platform/neo-api`:

```bash
NEO_TEST_POSTGRES_URL=postgresql://neo:neo@127.0.0.1:5432/neo_test \
node --test --import tsx test/neo-notification-stop-before-send.test.ts test/block-network.test.ts
```

Each STOP case prints when the STOP was saved and how many provider calls followed. A STOP saved while the guard reads
must show 0. A notice held as `send_refused` was refused by the send guard, usually because the provider certification
has lapsed: nothing was sent and no money stays held. It is not retried.

Test files that build a notification sender import `test/support/block-network.ts`. It refuses a connection to
any host name or address other than this machine, in CI and locally, and fails the file even when the code under test
hides the error. Import it in a new test that uses a real provider client. It does not cover DNS lookups on their own,
UDP, worker threads, separate processes such as a browser, or a custom lookup that points `localhost` elsewhere. Run
the tests without another network blocker in `NODE_OPTIONS`: it can hide a call from this one.

Homes alerts have their own sender and the same rule. Check it with `test/homes-alert-stop.test.ts`.

#### Before Homes alerts are turned on

Keep `HOMES_MATCHING_ENABLED=false` on every Neo application until all of these are true:

- Every running application has the version that obeys a stop (#1073). Older versions send Homes alerts after a STOP.
- A separate change lets someone who stopped agree again, and the Homes chat and app show when alerts are stopped. Until
  then, anyone who ever sent **STOP**, **stop apartment alerts** or **stop promotions** gets no Homes alert, even after
  START or a new agreement, and Neo does not tell them why.
- Every running worker has the version that sends each Homes notice at most once. Older ones ignore the mark described
  below and can send a notice twice after a crash or a timeout.
- The owner approves turning alerts on.

With the setting off, a worker finishes a queued Homes notice without sending it. The stop check needs no migration and
no step for a deploy or rollback: it reads what older versions already save, so a stop they handled counts.

#### Homes notices are sent at most once

This covers match alerts, lister consent requests, introductions, match photos and rental cost notices.

- The worker uses the message allowance, passes the send guard and saves a mark in the command. Then it calls Meta. For
  match alerts and rental cost notices, STOP is read once more between the mark and the call.
- The mark is saved on its own connection. Match alerts and introductions are sent inside a transaction, and the mark
  stays when that transaction is lost.
- A later worker that finds the mark does not send. The command becomes `reconciling`, also when Homes matching is
  switched off meanwhile or the later worker itself runs into an error. It uses no second allowance.
- Saving the mark has a time limit of 10 seconds. After that nothing is sent and the usual retry rules apply.
- After a timeout, a 408, 421 or 5xx answer, an answer that cannot be read, or a failure to save the delivery, the notice
  may have arrived. It stays `reconciling` and is never sent again. So a few people may miss a notice, for example when
  a worker dies between the mark and the call.
- A 4xx answer other than 408 or 421 proves that Meta did not take it. The usual retry rules apply.
- The record of an unknown match alert stays `pending`, not `delivered`. The same person gets no other alert for that
  version of the home, also not from another search or after an edit.
- When only the command was left to finish, because the alert was already saved as `delivered`, it is completed.
- `queue:ops` refuses `replay` and `reconcile-failed` for an unknown notice. A refused one can be replayed. If two
  operators replay it at the same time, only one replay counts.
- An unknown notice does not hold back later ones. For example, an introduction still goes out after an unknown consent request.

Check it with `test/homes-alert-stop.test.ts`. It uses the real worker and replaces only the HTTP call.

To see what happened to one occurrence use `reminderDeliveryStatus`. `accepted` means the provider took the message,
not that the phone received it. `unknown` (a timeout) is never resent.

Local and test: give the server a `reminderDeliveryPermission` with the route; the mock provider sends.

Staging needs all of the following, and sends nothing if any is missing:

1. Enable `STAGING_PRIVATE_TURNS_ENABLED` for customer conversations. Neo Test accepts new WhatsApp senders
   without a tester list. Each customer must still confirm their own reminder.
2. The configured Meta number and business account, with a current provider certification.
   Staging records that certification under `PROVIDER_CERTIFICATION_ENVIRONMENT`, a name such as `staging-lagos-1`.
   Reminder and item alert delivery are composed only for that exact name; a certification recorded under another
   name, including plain `staging`, does not count. Check with `test/neo-staging-certification-name.test.ts`.
3. Choose a verified delivery path for this route. For paid service messages, follow
   [paid reminder spending approval](#paid-reminder-spending-approval-517). No paid approval is currently recorded.
   For free delivery, verify the business account and sending number incur no charge and set
   `STAGING_REMINDER_ZERO_CHARGE` as described in [staging checks](WHATSAPP_STAGING_E2E.md).
   The confirmation lasts at most seven days. The service rate for the recipient’s market must be zero
   at the due time and at dispatch. The [recorded Nigerian service rate](neo-core/0517-provider-pricing.md)
   is positive. Never enter a zero rate to represent unused allowance. Verify the actual account and
   message category before importing any replacement rate.
4. `NEO_TASK_WAKE_PRODUCTION_ENABLED` so that due times wake.

## WhatsApp pricing evidence

Meta can attach a `pricing` block to a delivery receipt. For a signed receipt on a registered number, Neo
keeps it as a completed `inbox_events` row with conversation key `<route>:pricing`, apart from the receipt's
own row. Each entry holds a SHA-256 of the message reference, the receipt status, its time, and Meta's
`billable`, `pricing_model`, `category`, `type` and `subtype`. Text values are limited to 40 letters,
underscores and hyphens, and anything else is dropped. Meta documents `pricing` on the sent receipt and on one
of delivered or read, so not every receipt has it, and says `billable` will be removed in a later version. A block without a usable `category` is ignored. No raw payload, phone number
or message reference is stored.
The reference hash is pseudonymous: anyone holding the original reference can match it. Account erasure
matches phone numbers, so it leaves these rows in place.

The rows are not an amount or an invoice. They decide only whether a notification cost line and its budget hold
are charged, free or still open (see [notification cost accounting](specs/DESIGN-SPEC-0515-notification-delivery.md#cost-accounting)
and [ordinary reply costs](#ordinary-reply-costs)).
They do not feed `STAGING_REMINDER_ZERO_CHARGE`, and a past receipt says nothing about the next message. The same message
appears once for each receipt that carried pricing, so count distinct references, not rows. Capture starts
when this build runs; earlier pricing blocks were not kept. If a write fails, receipt handling carries on
and the log shows `whatsapp.pricing_evidence.unrecorded`.

To check, on the target database:

```sql
SELECT item->>'category' AS category, item->>'type' AS type, item->>'billable' AS billable,
  count(DISTINCT item->>'providerReferenceSha256') AS messages
FROM inbox_events, jsonb_array_elements(payload_json::jsonb->'receipts') item
WHERE event_type = 'whatsapp_status' AND conversation_key LIKE '%:pricing'
GROUP BY 1, 2, 3;
```

Locally, run `node --import tsx --test test/whatsapp-pricing-evidence.test.ts` in `platform/neo-api`.

## Ordinary reply costs

Each accepted free-form reply sent through the `whatsapp_send` outbox adds one `conversation` line in
`neo_cost_events` (category `service`, state `pending`). It names the customer only when the recipient sent the
signed message being answered; any other reply is overhead. The line holds a SHA-256 of the message reference,
never the reference, phone number or text. It has no workspace, so it holds no budget and cannot pause one.

Meta's signed pricing settles it: free at zero, charged at the recorded rate once a delivery or read receipt
states it and `NEO_WHATSAPP_ACCOUNT_TIMEZONE` is set. Without that, it stays `pending`. A notification never
gets a reply line.

Not measured: templates, sends that bypass the outbox (sign-in codes, registration and other direct sends),
replies whose source is not a signed WhatsApp message (payment and delivery callbacks), and sends with no
provider answer. A failed write logs `whatsapp.reply_cost.unrecorded` or `whatsapp.reply_cost.unsettled`; the
message is not sent again.

The workspace cost report does not include these lines. To read them per customer on the target database:

```sql
SELECT participant_id, state, count(*) AS replies, sum(ngn_minor) AS kobo
FROM neo_current_cost_events WHERE environment = '<environment>' AND capability = 'conversation'
GROUP BY 1, 2;
```

Locally, run `node --import tsx --test test/whatsapp-reply-costs.test.ts` in `platform/neo-api`.

## Database facts

- Migrations run automatically at server start and live in `platform/neo-api/db/migrations`.
- `100_homes_alert_priority.sql` adds `outbox_commands.priority` (default 100) so a paid
  priority-10 alert can be claimed before standard work.
  An answer to somebody who just wrote is queued at 50, unless an older message to the same person is
  waiting. Every fifth claim gives replies no head start, so standard work still goes out when replies are constant.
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

On staging, the server passes item alert availability to chat only when the route has a spending permission
and the alert service is available. Verify the public item link and matching queue before enabling delivery.
A permission limited to free in-window messages is described under
[free in-window delivery](neo-core/PRIVATE-DEMAND-REQUESTS.md#free-in-window-delivery).
If `requirements.notify` is not `none` after a
buyer sent STOP, treat it as a defect. A saved search alert cancelled with `reasonCode` `no_longer_wanted` was
withdrawn after it was queued; do not requeue it. Checkout reminders are handled as before. A saved search alert with an unknown result is `reconciling`
and only WhatsApp's signed `delivered`, `read` or `failed` receipt settles it (`sent` is not enough): `queue-ops reconcile-succeeded` and `reconcile-failed`
refuse it, and `replay-outbox` returns it to `reconciling` without sending. After a failed receipt it is a
`dead_letter`, and `replay-outbox` then makes one new attempt. A dead letter from before this change is brought
back to `reconciling` with `replay-outbox`; it has no receipt token and stays there.
Rules: [turning alerts on](neo-core/PRIVATE-DEMAND-REQUESTS.md#turning-alerts-on).

### One-time staging reminder test approval (#517)

Staging only, and off unless `STAGING_REMINDER_TEST_OWNER_USER_ID` names one account. Production, local and
test refuse the setting. It needs the personal item pages (`STAGING_PERSONAL_ITEMS_ENABLED`), the imported
WhatsApp price and a current USD quote.

1. Read the account's user id from the staging database. Set `STAGING_REMINDER_TEST_OWNER_USER_ID` to it and
   `STAGING_REMINDER_TEST_CAP_KOBO` to the expected price of one message in kobo (926 at USD 0.0067 and
   NGN 1,381.51), then restart. Any other computed price is refused. Do not put the id in a ticket, a commit or a chat.
2. That person opens `/sell` with their existing sign-in. A new sign-in makes Neo send a message, which counts
   against the test budget, so do not start one without deciding that.
3. They open `/sell/reminder-test` and press **Approve one reminder**. This creates one empty staging
   workspace that they own and records one [one-time reminder approval](#paid-reminder-spending-approval-517)
   in their name: one send, capped at one message's estimate (never above US$0.05), for at most two hours
   inside one UTC day and the quote's life. The approval records the amount and expiry the page showed; a page
   left open never extends them, and a changed price or setting refuses the press (reload to see current terms). No other account's page exists, nobody's role changes, and only
   one approval can ever be recorded here.
4. The page shows the approval. The operator sets it as `STAGING_REMINDER_BUDGET_APPROVAL` with
   `NEO_WHATSAPP_ACCOUNT_TIMEZONE` and restarts. Confirm exactly one reminder afterwards. The page is headed "Staging test" and shows the same UTC minute that the operator and signed approval use. The cutoff rounds down before signing.

**Withdraw approval** on the same page records a zero limit. Afterwards unset these settings. Check with
`node --import tsx --test test/staging-reminder-test-approval.test.ts` from `platform/neo-api`. No approval is offered
in the last 15 minutes of a UTC day. The test passes at any hour and on any date; it skips the page's own walk-through in the last 20 minutes.

### Paid reminder spending approval (#517)

A reminder with a price can only be sent inside a recorded approval (`ReminderBudget` in
`platform/neo-api/src/entry/item-alert-budget.ts`). **None has been approved or recorded.** It follows the item alert
rules below (billing manager, audit, cap, emergency stop, holds) with three differences: the billing category is
`service` only, it names no recipient and so covers anyone who confirmed a reminder on the route, and its limit rows use
the budget category `reminder_service_messages` with audit actions `reminder_budget.recorded` / `.revoked`.

Record it with `recordReminderBudget(db, approval)` and stop it with `revokeReminderBudget(db, approval, userId)`; there
is no command line for either. The staging server takes the recorded approval from `STAGING_REMINDER_BUDGET_APPROVAL`:
one JSON object with `reference`, `approvedByUserId`, `payerWorkspaceId`, `environment` (`staging`), `routeId`,
`routeBinding`, `categories` (`["service"]`), `period`, `capMinor`, `effectiveAt` and `expiresAt`. A `recipients` field
is rejected. Unset or unreadable means no paid permission; an unreadable value logs `neo.reminders.approval_unreadable`.
With open access off, a number must also be on both tester lists before money is offered or held. If a zero-charge
confirmation names another route, the approval is left out. This setting only supplies the permission: the reminder
composition decides whether and how to use it. Test with `test/neo-reminder-budget.test.ts`.

**One-time reminder approval.** Add `"once": {"recipient": "+234…"}` to a reminder approval to narrow it to a single send attempt. Money is held only when that account has exactly one one-time reminder on the route confirmed after `effectiveAt` (cancelled ones count, snoozed and repeating ones do not) and it is the one falling due. Two or more are ambiguous: nothing is held until a new approval with a later `effectiveAt`. Chat can still offer a second reminder after the first is confirmed, and confirming it voids both, so confirm exactly one. Any hold uses the approval up, including one later released or with an unknown outcome. So if the last cost read fails three times in a row, the released hold has used the approval and that reminder is held. A new approval with a later `effectiveAt` allows one more attempt, so count each approval against the spending the owner allowed. While it is configured the zero-charge proof is ignored. Set `capMinor` to one message's estimate. It does not meter replies or certification messages, and it does not turn off item or property alerts: leave their approval and zero-charge variables unset. It does not replace the customer's consent either: confirming a reminder still grants ongoing task updates. Check with `node --import tsx --test test/neo-reminder-budget.test.ts`.

The paid path also needs these on web and worker, then a restart:

- `NEO_WHATSAPP_ACCOUNT_TIMEZONE`: the IANA time zone of the Meta account's billing month, as the account shows it.
  While it is empty the paid approval is ignored without an error.
- `NEO_TASK_WAKE_PRODUCTION_ENABLED=true`: without it no due reminder is picked up. The staging template leaves it
  `false`. This setting starts all task wake sweeps. Check overdue tasks and upgrade every outbox consumer first.
  Follow [the task wake rollout and rollback steps](neo-core/OPERATOR-RUNBOOK.md#recover-local-task-wakes)
  to stop new work and drain pending commands before rolling back.

Neither setting approves spending. A delivered reminder keeps its hold until Meta's signed receipt states the price:
a free receipt settles it at zero, a charged one at the rate, and without either it stays held against the cap. Check
with `node --import tsx --test --test-name-pattern="receipt settles" test/neo-reminder-delivery.test.ts`.

### Item match alert spending limit (#959)

Item match alerts spend only inside a recorded approval (`ItemAlertBudget` in `platform/neo-api/src/entry/item-alert-budget.ts`):
an approval reference code, the approving user, the paying workspace, environment, WhatsApp route and its binding
(`notificationRouteBinding`: provider, account, number), approved recipients, billing categories (`service`, `marketing`), period (`day` or `month`, UTC), a hard cap in whole kobo, and effective and expiry times. Nothing has a default,
and **no amount has been approved**, so item alerts stay off outside fixtures.

Recording and revoking need `workspace.manage_billing` on the paying workspace (the permission that releases held costs),
in the workspace's own environment, and each writes an `audit_logs` row (`item_alert_budget.recorded` / `.revoked`) against
the limit row. The recorded row keeps a digest of the whole decision, with recipients as account ids inside the digest; no
phone number is written. Changing any field, the approver included, stops the approval matching: record a new one with a
later effective time. A limit row inserted by hand approves nothing. If an approved recipient or the approver is erased, the
whole approval stops matching and a new one is needed; what was already spent or held stays counted. Permission is checked
when the decision is recorded, not on every send: to end a departed manager's approval, revoke it.

`recordItemAlertBudget` writes the cap as a `neo_cost_budget_limits` row (capability `notifications`, budget category
`item_match_alerts`, provider `meta`). `itemAlertBudgetPermission(approval)` is the `itemAlertPermission` to pass to the server;
staging refuses a permission that cannot reserve. The staging server takes it from `STAGING_ITEM_ALERT_APPROVAL`: one JSON
object with exactly the recorded approval's fields (`reference`, `approvedByUserId`, `payerWorkspaceId`, `environment`
set to `staging`, `routeId`, `routeBinding`, `recipients`, `categories`, `period`, `capMinor`, `effectiveAt`,
`expiresAt`). It holds phone numbers, so keep it in the server's protected settings. Setting it approves nothing: the
approval must already be recorded with `recordItemAlertBudget`, and there is no command line for that yet. Unset or
unreadable, no alert permission is composed (an unreadable value logs `neo.item_alerts.approval_unreadable`). With
open access off, a number must also be on both `STAGING_ALLOWED_RECIPIENT_PHONES` and `CLOSED_BETA_PHONE_NUMBERS`
before money is offered or held; with open access on, only the approval's own recipients limit who is paid for. Alerts
also still need private saves and personal items on, a certified route, an approved marketing template and a known rate.
If web and worker processes run separately, give both the same protected staging setting so the
availability check and delivery use the same approval. Keep it out of production. To turn alerts off,
unset it on both and restart both. Test with `test/neo-staging-item-alert-approval.test.ts`.
A send needs all of: the stored limit still equal to the approval, a live
approval, an approved recipient, route and category, a verified rate, and room under the cap.

| Outcome | Effect on the cap |
| --- | --- |
| Accepted, not yet delivered | Estimate stays held |
| Delivery with Meta pricing | Settled: at the recorded rate when charged, at zero when Meta says free |
| Delivery without pricing, template | Settled at the recorded rate (`neo_cost_events`, under the paying workspace) |
| Delivery without pricing, service message | Stays held until a later receipt carries pricing |
| Unclear or contradicting pricing | Stays held |
| Refused or failed | Settled at no charge |
| Never sent (lease lost, policy changed) | Released, `release_reason = 'not_sent'` |
| Unknown | Stays held, in every period, until a signed receipt settles it. `releaseOperatingReservation` would release it, but no command or screen calls it yet |

A line with no price pauses further priced work under the same hard limit. No command releases it yet.
A charged service message is priced only when `NEO_WHATSAPP_ACCOUNT_TIMEZONE` names the Meta account billing
time zone; without it the line stays unpriced. Read the zone from the Meta account, never assume it, and hold
rollout of paid service sends until it is confirmed. A template that Meta bills under another category than Neo
recorded also stays unpriced.

**Emergency stop:** pass the approval exactly as recorded (reference, period, cap, times). Only `true` means this call
stopped it; `false` changed nothing (no such approval, expired, or already replaced by a later limit of that period), so
check what is live before assuming alerts are off. A reference is used for one approval per paying workspace. Stop each
approval separately, including one recorded to begin later. A stop's zero limit also blocks priced item alerts of that
payer in the other period until the stopped approval would have expired. `revokeItemAlertBudget(db, approval, userId)` adds a zero limit from now. Recording the same approval again does not
undo it; a new approval needs a later effective time. A message already past reservation may still be sent. Deliveries show
`budget_unavailable` when the limit refused them; `SELECT * FROM neo_cost_reservations WHERE settled_at IS NULL` lists open holds.
**Erasure.** Holds and cost lines for these alerts name the paying workspace only: no recipient, task or correlation id. So
erasing a recipient deletes their notifications and identity but never returns spending capacity. What remains is amounts, times,
the route's provider and market, and random send ids that no remaining record resolves. An unknown send of an erased recipient
can no longer get a receipt, and neither can one Meta accepted but had not yet confirmed delivered: the record a receipt
matches is gone. Both stay held at their estimate, in every period, until `releaseOperatingReservation` (reason code, billing
manager), which no command or screen calls yet. Releasing gives that room back although Meta may still bill the message, so check the Meta invoice first.
Consequences: cost reports attribute item alerts to the workspace, not the recipient, and a recipient-scoped
`neo_cost_budget_limits` row does not apply to them.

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
Staging uses the [personal item sign-in](#personal-item-pages-on-staging) above. Never supply a mock contact verifier on staging.
Production is excluded. Only supply the WhatsApp handler with the origin, route and tenant
of a configured interest site. An application URL alone is insufficient.
The staging server derives both WhatsApp links from the same approved site and single Commerce
route. The private page requires the configured host. Web requests alone never send a sign-in message on Neo Test. “How much be the last price?” opens offer guidance only.
With an isolated test database, run `node --test --import tsx test/staging-personal-items.test.ts`
to check signed WhatsApp entry, private review and acceptance with captured delivery.
For a new proposal pass #968's lookupPublicReference and resolvePublicItem in `links` and open
`/interest?alias=<public alias>&version=<version>`. Without the callbacks no new approach opens.
The separate `mock` verifier is required for contact verification and disclosure. Leave these
adapters out of deployed environments. To check both people on loopback with test data, run
`NEO_BROWSER_FIXTURE_EVIDENCE=/tmp/interest-check node --test --import tsx test/item-interest-http.test.ts`
with local Playwright Chromium installed. It uses fixture link callbacks and writes screenshots.
The WhatsApp privacy check ignores only the local test server’s exact origin at the start of a link.
It still checks the path, query and surrounding text, including when the test port is 33067.
With the same mock setup, open a permitted sold or expired notice and click **Find another**.
Buyer sign-in returns only to `/interest/find-another` with no query. Enter fresh criteria and
review, then discard or confirm. Run `NEO_BROWSER_FIXTURE_EVIDENCE=/tmp/item-check node --test --import tsx test/public-item.test.ts`
to check both notices, blank fields, cancellation, silent confirmation and repeat submissions.
Keep new approaches and disclosure disconnected during rollback. Preserve the tables and
the ability to revoke, block, report and erase records.

## Property watch sweep and alerts

`whatsapp/neo-commerce/src/property-watch-sweep.ts` runs the property watch pass for one page of registered people (20 by default, at most 100). Without `deliver` it runs only on an enabled `test` route, records `commerce_watch_simulated` events and publishes nothing. A watch registered under another account, address or tenant is left out of the page, the counts and the cursor; one call can then read every registration on the route, so `limit` bounds the people served, not the rows read. A person whose pass fails is counted in `failed`, does not hold back the others and is tried again next round.

`platform/neo-api/src/entry/property-delivery.ts` turns that pass into WhatsApp alerts. The server composes it only when `createAppServer` receives `propertyDeliveryQualification`: `{ routeId, homesTenantId, freeServiceMessage(tx, { route, phone, at }) }`. The staging entry point builds one from `STAGING_PROPERTY_ALERT_ZERO_CHARGE` (below). It composes only on an enabled Commerce Meta route whose environment is `APP_ENV`: in test and local with the mock provider, or in staging with the real provider, the configured phone number and account, and private turns on. Production is never composed.

When composed, the worker sweeps one page every 30 seconds (every second in test) and publishes a `property_match` notification for each new match. It also offers the watch registration to private turns when the person's alert is covered.

An alert is sent only when all of these hold. Each is read again when the attempt is reserved, and consent, STOP, pause, availability and the free-message check once more just before transport:

- the person allowed apartment alerts, has not stopped or paused them, and the Homes match alert preference is not off;
- the watch still stands on this route and the home is still available;
- the 24-hour window since their last message is open (never a template);
- the route has a passed, unexpired, unrevoked WhatsApp provider certification for its exact target;
- the number is Nigerian, and there is either no service rate record or the record comes to zero. A positive rate, or one that cannot be converted, is never sent;
- `freeServiceMessage` returns true from verified evidence that this message is not charged. An unfunded or unverified account is not evidence. No cost is claimed without a receipt.

The same three checks run before a watch is offered. `homesTenantId` must be the tenant in `STAGING_PRIVATE_HOMES_ROUTE`, on the same route, account and number (in test and local without a mapping, the tenant private turns search). A marketing opt out blocks the offer and, checked again just before transport, the send of any marketing notice.

The message is fixed text: “A home matching your saved search is available. Reply “Any updates on the apartment?” to see it.” It carries no address, price or contact. Quiet hours and the daily limit apply. A person gets one alert per home. If the person edits the search, or the listing changes, before the alert is sent, that alert is dropped as `match_stale`. When the home still matches, the next sweep queues one alert for the new match. An alert that was sent, held, stopped or has an unknown result is never repeated for that home. No alert is sent for a home the person already acted on through any of their searches: they showed interest (even if they withdrew later), declined it, asked about it or for its photos or video, asked for a visit or an inspection, or reported it. This is read when the alert is queued, when it is prepared and just before it is sent. Saving a home or opening its details does not count, and neither does the staff task Neo makes by itself when a photo fails as the person opens a home. Deleting a search also deletes its photo and video requests, so a request made only through that search no longer counts. It also clears the words of that staff task, so the task then counts as an answer and the home stays quiet.

Limits: a match found while the window is closed, or while any of the three checks above fails for that person, is not captured and is tried again on a later sweep. Coverage that is lost in the moments between publishing and sending still holds that notice, and it is not sent again for that home. An edit that lands after the alert is prepared and before that last check has the same effect.

### Staging settings for apartment alerts

`STAGING_PROPERTY_ALERT_ZERO_CHARGE` is empty by default, so nothing is composed. Set it only after verifying that this business account and number are not charged for these messages. It is one JSON object with exactly `routeId`, `accountId`, `phoneNumberId`, `homesTenantId`, `verifiedAt` and `expiresAt` (UTC, ending `Z`; a span over 7 days fails startup). The first four must equal the route, account, number and Homes tenant of `STAGING_PRIVATE_HOMES_ROUTE`, or startup fails. It covers property matches only, never reminders or item alerts.

Staging also needs private turns on, a passed certification for the route and a current service rate of exactly zero. On staging a missing, unreadable or positive rate sends nothing. The [recorded Nigerian service rate](neo-core/0517-provider-pricing.md) is positive: never enter a zero rate to stand for unused allowance. So with today's recorded pricing these alerts stay off.

Set the same value on web and worker and restart both. Evidence that expires stops offers and sends without stopping the server. To roll back, empty the setting; do so before removing `STAGING_PRIVATE_HOMES_ROUTE`, or startup fails. Check with `node --import tsx --test test/proactive-rental-acceptance.test.ts test/staging-env.test.ts`.

## Price drop notices for a watched item

`platform/neo-api/src/entry/price-drop-delivery.ts` sends the notices described in the
[retention plan](NEO_RETENTION_PLAN.md#price-drop-notices-for-a-watched-neo-item-686). They are **disabled by default**.

`STAGING_PRICE_DROP_ZERO_CHARGE` is empty by default, so nothing is composed, offered or sent. Set it only after
verifying that this business account and number are not charged for these messages. It is one JSON object with exactly
`routeId`, `accountId`, `phoneNumberId`, `verifiedAt` and `expiresAt` (UTC, ending `Z`; a span over 7 days fails
startup). The account and number must equal the configured Meta account and number. It covers price drop notices only.

Staging also needs private turns on, an enabled Commerce Meta route, a passed WhatsApp certification for it and a
current service rate of exactly zero. The [recorded Nigerian service rate](neo-core/0517-provider-pricing.md) is
positive, so with today's recorded pricing these notices stay off. Never enter a zero rate to stand for unused
allowance. Production is never composed.

Set the same value on web and worker and restart both. The dates are checked again at the moment of sending, so a
notice is not sent after the evidence runs out. To roll back, empty the setting; saved watches and consent stay, and
nothing is sent.


A free-form item alert (no template button) now carries its public item link in the message text.

Check it with `node --import tsx --test --test-concurrency=1 test/property-watch-sweep.test.ts` from `platform/neo-api`.
