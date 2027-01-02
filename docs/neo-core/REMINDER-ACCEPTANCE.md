# Local reminder acceptance

From `platform/neo-api`, set `NEO_TEST_POSTGRES_URL` to a dedicated local PostgreSQL 17 test database and run

```sh
node --import tsx --test --test-concurrency=1 test/reminder-acceptance.test.ts
```

Each case uses a temporary schema, a loopback port and a capture-only WhatsApp provider. The test signs incoming messages and reuses the button IDs Neo returns. It checks the Lagos review time, confirmation, duplicate taps, edits and cancellation before and after saving.

The test stops the server, opens a fresh database pool and advances the worker to the saved due time. It checks the queued state before dispatch, then uses the mock reply to exercise Done, Snooze 15 mins and Reschedule. A closed service window, a disabled route and STOP must prevent a send. After a timeout the test advances both clocks by an hour and checks that the single attempt remains unknown and pending reconciliation. The review and save replies should warn when delivery is unavailable.

On open staging with private turns enabled and no explicit WhatsApp routes, zero-charge evidence must name the default route and match both configured Meta IDs. An explicit route list takes precedence, even when its sender is disabled.

On staging, the WhatsApp route certification must remain valid past the due time. If it expires at or before that time, review and confirmation warn that delivery is unavailable. The worker checks again before sending.

Mock provider acceptance does not establish staging access or handset delivery.

## What can you do?

Run `node --import tsx --test --test-name-pattern="signed help shows" test/open-staging-customers.test.ts` with the same local setup.
Ask “What can you do?”, “Help” and “Menu” on a number with private turns enabled. All three keep
the same shopping, returns, support and data deletion options and include
reminder management, with a warning about WhatsApp delivery. Personal listings require the owner
sign-in route. Apartment search appears only with a matching Homes mapping on staging.
Disabling private turns keeps the existing Commerce help.

## Signed follow-ups in the same chat

Run `node --import tsx --test --test-name-pattern="signed private follow-ups" test/open-staging-customers.test.ts`
against the same private test setup. After viewing activity, “Change that reminder to five minutes.”
must open a fresh review. The saved time changes only after confirmation.
Reminder details show “saved” and the activity overview shows “scheduled”. Neither promises WhatsApp delivery.
When delivery is unavailable, the review and confirmation must say so. “Show me everything I’m tracking.”
must show activity even after “Track my order”. A price request must not open order history or promise
an alert. “Stop monitoring the apartment.” on a number without a Homes route must report that nothing
changed. It does not opt the customer out of other messages.

For staging activity, check the same sender with a matching Homes mapping and then with a different
account or phone number ID. Only the matching route with private turns enabled may show the apartment
search saved through that conversation. Ask “Show me everything I’m tracking.” Check that the
customer sees Karsana once and that a draft says “saved search, no active alerts”. When more than
one search exists, “Stop monitoring the apartment” must leave both searches and notification
consent unchanged. Check that Neo explains why it could not pause a single search.

## Checking activity without changing it

With private turns enabled, send “My activity”. Only sections with records offer buttons.
Tap **Reminder times**, **Home search details** or **Request budgets**, then **Back to activity**.
You can also type these labels. Long summaries include the labels in text.
Each view reads the sender’s current records again. Opening a view leaves pending confirmations in place.
After private turns are disabled, old buttons return an out-of-date message and leave the current draft alone.

Run the signed local check from the same directory with the same database setup.

```sh
node --import tsx --test --test-name-pattern='activity buttons' test/open-staging-customers.test.ts
```
