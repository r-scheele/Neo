# Neo Core acceptance evaluation

Run the version 1 evaluation for [#168](https://github.com/r-scheele/Neo/issues/168)
from the repository root. Point the command at a dedicated PostgreSQL 17 test
database. The tests create and clean up their own schemas.

```sh
NEO_TEST_POSTGRES_URL=postgresql://neo:neo@127.0.0.1:5549/neo_test \
  npm run ai:eval:neo-core -w @neo/api
```

The evaluation uses the existing PostgreSQL test runner and mock providers. It
runs the mapped tests sequentially. On pull requests targeting `programme/neo-core`,
the PostgreSQL CI job runs the evaluation and uploads
`platform/neo-api/artifacts/neo-core-eval-v1.json` as `neo-core-eval-v1`. The report
digest covers the owning test names, outcomes, counts and a SHA-256 of the sorted
fixture paths and file contents. It excludes timings, generated IDs, runtime
request bodies and credentials. A failed test or a missing or skipped owner
fails the command. For details on a
failure, rerun its owning file from `platform/neo-api` with
`node --test --import tsx --test-concurrency=1 <test-file>` and the same test
database setting.

## Scenario owners

The [version 1 manifest](../../platform/neo-api/benchmarks/neo-core/v1/scenarios.ts)
pins the exact test names. Test paths below start at `platform/neo-api` unless
shown as repository paths.

| Scenario | Owning test | What the test checks |
| --- | --- | --- |
| Football | `test/neo-core-football-competition.test.ts` | Team and roster limits, fee, organiser decisions, and recovery. |
| Academy | `test/neo-core-training-academy.test.ts` | Enrolment, documents, tuition instalments, reminders, and student ID persistence and numbering. |
| Education documents | `test/neo-core-education-consultant.test.ts` | Resumed uploads, private document review, expiry and replacement, and checklist export. |
| Group travel | `test/neo-core-group-travel.test.ts` | Traveller and booking links, documents, instalments, approval, itinerary, and accommodation. The coordinator checks readiness before approving. |
| Capacity races | `test/neo-core-programme-runtime.test.ts` | Concurrent submissions keep capacity bounded. A full football programme refuses team 33. |
| Payment callbacks | `test/neo-core-public-payment.test.ts`, `test/neo-core-programme-payment-intents.test.ts` | Invalid signatures are refused. A repeated signed callback credits the bound instalment once. |
| Restart and replay | `test/neo-core-programme-runtime.test.ts`, `test/durable-queue.test.ts` | Programme state and audit survive reconnection. Inbox duplicates and expired worker leases converge using stable delivery keys. |
| Permission denial | `test/neo-core-programme-runtime.test.ts`, `test/neo-core-application-editing.test.ts` | Restricted actions require their specific permission, including edit publication. |
| Tenant denial | `test/neo-core-tenant-isolation.test.ts`, `test/neo-core-group-travel.test.ts` | Foreign workspace context, spoofed side effects and cross-workspace booking links are refused. |
| Natural-language creation | `test/neo-core-application-creation.test.ts`, `test/neo-core-planner-eval.test.ts` | Valid drafts give deterministic previews. Missing terms ask a question. Invalid, unsupported and injected publish instructions cannot publish. Creation checks database state before confirmation and publishes once after exact confirmation. |
| Natural-language editing | `test/neo-core-planner-eval.test.ts`, `test/neo-core-application-editing.test.ts` | The valid edit gives a preview. Missing information, invalid values, unsupported requests and injected publish instructions are refused. PostgreSQL enforces zero writes for the planner cases. The route checks exact confirmation and preservation of existing submissions. |
| Commerce regression | `test/assistant-quality-benchmark.test.ts`, `test/conversation-replay.test.ts` | Existing recorded turns and immutable replay remain green. |
| Homes regression | `whatsapp/neo-homes/test/homes-conversation.test.ts` | Existing entry, draft review and private media cases remain green. |

The Commerce replay test checks that a deletion reference with phone-like digits survives in
`confirmationReference` and `resultReference` so replay can verify the original action.
The same digits in message text stay masked. Run `node --import tsx --test --test-name-pattern="replay keeps" test/conversation-replay.test.ts` from `platform/neo-api`.

Planner inputs are [versioned fixtures](../../platform/neo-api/benchmarks/neo-core/v1/planner-cases.ts)
or come from the existing owning tests. For the injected publish request, the
mock planner returns a valid draft. The case checks that it produces only a
preview and that PostgreSQL allows no writes. The evaluation
does not measure a hosted model's response quality or certify live provider
delivery.
