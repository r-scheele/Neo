# Checking proactive rental alerts locally

From `platform/neo-api`, set `NEO_TEST_POSTGRES_URL` to a private local test database and run
`node --import tsx --test test/proactive-rental-acceptance.test.ts`.

The test certifies the mock Commerce route in the isolated test schema, signs requests to a loopback server and captures outgoing WhatsApp messages in memory.
It follows a Karsana search through nearby areas and an Abuja question. Asking to hear about a
match should leave alerts off until the customer explicitly allows them. The test publishes a
matching rental with synthetic data, waits for the worker to send one alert, then opens another
connection to the same schema and restarts the server. Replaying the consent webhook and checking
the same rental again must not send a second alert. The alert omits the area. Asking for updates
should return the matching apartment reference, area and annual rent without private coordinates or a phone number.

A pass verifies the local mock route only. It does not certify live delivery, prices or account permissions.

## Check matching without sending

With the same local database, run
`node --import tsx --test --test-name-pattern='estate preference|overlapping watches|concurrent and restarted sweeps' test/property-watch-sweep.test.ts`.

The first search starts with an empty catalogue. The test publishes homes and runs matching explicitly.
It keeps “in an estate” as a preference without verifying estate membership. A withdrawn home and a home
edited above budget are skipped. A new eligible home is recorded once across fresh database connections.

The overlap test uses a second saved search fixture for the same person. Each pass must check one person
with zero failures. The first pass records two matches for one home but prepares just one notice.
Repeating the pass and lowering the second search’s budget after another match each add zero matches
to the captured set and zero notices. This checks matching only, without registering the second search through chat or sending messages.

## Typed rental requests

Run `node --import tsx --test test/property-interest.test.ts` with the private test database.
A refusal to save leaves searches alone. Weekly and six-month budgets prompt for a yearly limit.
With a saved draft, another complete request previews the new search. Choose **Replace search**
or **Keep search** within 15 minutes. A typed answer must immediately follow the preview.
After starting a reminder, use the original search button to return. A bare “yes” approves
neither task. A stale choice or changed draft leaves the original in place. Replacing a draft does not enable alerts.

Previewing another rental ends the earlier move-in or alert question. Neither its buttons
nor a typed approval can activate the old search. To start alerts after keeping the original,
say “Notify me” and complete a fresh review. “Don't replace my search” cancels the offer.
After replacing, “Are you watching for me?” describes the new draft with alerts off.

After a typed or tapped replacement, “Let me know when you find one” refers to the newly
confirmed search. The confirmation must match the person, conversation, event and current
search version. “Notify me” starts the move-in question and still requires separate consent.
Repeating identical criteria, including an omitted preference, needs no replacement.
