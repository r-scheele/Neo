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
