# Training academy reuse acceptance

A three-month coding bootcamp has 200 places. Each student owes three
NGN 50,000 instalments at enrolment and after 30 and 60 days. The payment
export derives the NGN 30 million ceiling from the saved intake capacity
and instalment amounts. Verified receipts and the outstanding balance
are reported separately.

## What the scenario checks

1. Register a student through the shared form. Validate the programme choice,
   qualifications, preferred schedule, photograph and qualification evidence.
2. Allocate signed synthetic receipts, reject a tampered callback, ignore a
   replay and check the exact instalment reminder that reaches handoff.
3. Require verified tuition and reviewed documents before approval. Issue the
   approved student's card from the saved identifier.
4. Open the same PostgreSQL schema and private file directory from a fresh
   service process. Resume scheduled work, retry card issuance, read the
   approved application and its document, and verify the payment export.
   The football and academy records are isolated even within one workspace.
   A reviewer allowed to export football payments cannot export academy
   payments or read its student ID card.

## Reuse assessment

The academy required **zero academy-specific runtime additions** and
**two shared engine repairs**, with **zero schema migrations**. The intake
uses definition and document policy data. Forms, approvals, payments,
reminders and reporting use the same services as football.

1. The form service now fills missing required scalar identifiers configured
   with a prefix and padding. The existing intake lock keeps concurrent
   allocations separate. Previously submitted values stay reserved through
   corrections, even when an older row has no first-submission timestamp.
   Valid supplied values and repeating football roster IDs remain supported.
2. The identity card template now uses the published name field and a single
   identifier field for any programme with an unambiguous binding. Older
   academy definitions retain their historical name binding. The regression
   generates an approved identity card for a definition of type programme.

Run the scenario from `platform/neo-api` with
`NEO_TEST_POSTGRES_URL` set to a disposable PostgreSQL 17 database.

```sh
node --test --test-concurrency=1 --import tsx test/neo-core-training-academy.test.ts
```

The scenario uses staff form entry, private local test storage, synthetic
callbacks and a simulated clock. PostgreSQL stays running while the service
process changes. No live payment or message is sent.
