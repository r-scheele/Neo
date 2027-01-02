# Replaying apartment follow-ups

From `platform/neo-api`, point `NEO_TEST_POSTGRES_URL` at an isolated local PostgreSQL test database and run
`node --import tsx --test test/apartment-context-replay.test.ts`.

Both cases use synthetic accounts, signed loopback webhooks, an empty rental catalogue and a deliberately
incorrect seller customer lookup for what the customer says after the home request, until the test switches to a correct reading. This tests resistance to a wrong suggestion.
It does not establish what a live model proposed. The fixture validates the outgoing Meta payload and
discards the send function. It contacts no WhatsApp account.

1. After 52 minutes, “Can you check?” with the wrong suggestion gets no shop instructions and changes nothing. With a correct reading it checks
   the saved Karsana search.
2. Tap **Home search details**, then request an alert one minute later. With delivery unavailable,
   Neo should preserve the search, explain the limit and support a manual check.

The log shows the effective intent, required tools and replies. Neither case should grant notification
permission, create a merchant or run a seller customer lookup.

A customer-list prediction needs a relevant request or an active customer workflow. An unrelated
prediction should lead to clarification before any merchant read. A denied lookup records the refusal
without starting a seller goal. On the next turn Neo ignores the old refusal state, including sessions
created before this fix. Explicit customer requests still require merchant authorization.

Whether “Any update?” or “Abeg check am” is about the home is the planner's decision. No word rule brings the home back after another topic. Run
`node --import tsx --test --test-concurrency=1 test/property-interest.test.ts test/unknown-text.test.ts`
with the same isolated database. In the WhatsApp payout tests, a vague money question interpreted
as a payout requires an existing shop owner. Other customers get a clarification without an order
lookup. An explicit personal debt does not open a payout summary.

The cross-number replay in `provider-runtime.test.ts` expects the unanswered second message to
receive one clarification on its original number. Both replies from the other number stay separate.
For the PostgreSQL regression checks, the monthly report test follows both report command IDs
even when earlier work is due. The Firecrawl cache test crosses a future UTC year boundary so
PostgreSQL's real expiry check can store the simulated result.
