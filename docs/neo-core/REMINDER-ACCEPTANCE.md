# Local reminder acceptance

From `platform/neo-api`, set `NEO_TEST_POSTGRES_URL` to a dedicated local PostgreSQL 17 test database and run

```sh
node --import tsx --test --test-concurrency=1 test/reminder-acceptance.test.ts
```

Each case uses a temporary schema, a loopback port and a capture-only WhatsApp provider. The test signs incoming messages and reuses the button IDs Neo returns. It checks the Lagos review time, confirmation, duplicate taps, edits and cancellation before and after saving.

The test stops the server, opens a fresh database pool and advances the worker to the saved due time. It checks the queued state before dispatch, then uses the mock reply to exercise Done, Snooze 15 mins and Reschedule. A closed service window, a disabled route and STOP must prevent a send. After a timeout the test advances both clocks by an hour and checks that the single attempt remains unknown and pending reconciliation. The review and save replies should warn when delivery is unavailable.

Mock provider acceptance does not establish staging access or handset delivery.
