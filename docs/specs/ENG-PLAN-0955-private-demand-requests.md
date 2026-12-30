# ENG-PLAN-0955: Private product requests

**Tracking issue:** #955
**Implements:** `docs/specs/DESIGN-SPEC-0955-private-demand-requests.md`
**Surfaces affected:** `platform/neo-api`
**Public-claims impact:** `none`

---

## 1. Summary

Implements [DESIGN-SPEC-0955](DESIGN-SPEC-0955-private-demand-requests.md) as one table and one domain module in a
single PR. The main risks are a match acting on a request that changed, a stale action undoing a later
choice, requests surviving erasure, and the classification file that #956 also edits.

## 2. Shape of the change

### 2.1 What changes

A participant-scoped service stores requests and their lifecycle. Account erasure removes them. Matching (#959)
gets a read and a lock. No channel, worker or provider calls it.

### 2.2 Structures

`platform/neo-api/db/migrations/195_neo_demand_requests.sql` (additive; base head is 193, 196 is taken by #956,
and migrations are recorded by file name, so either merge order applies both).

| Object | Purpose |
| --- | --- |
| `neo_demand_requests` | id, participant (FK `users`, cascade), want fingerprint, state, requirements JSONB, version, expiry, timestamps. |
| `neo_demand_request_sources`, key `(participant_id, source_key)`, FK to the request with cascade | Every create event, deduplicated ones included. Delivered again, it creates nothing, even after a cancel or edit. |
| Unique `(participant_id, fingerprint)` where open | One open request per want. |
| Index on `id` where `state = 'active'` | Paging for matching. |

New module `src/neo-core/demand-requests.ts`: `createDemandRequest`, `editDemandRequest`, `changeDemandRequest`,
`getDemandRequest`, `listDemandRequests`, `listMatchableDemand`, `lockCurrentDemand`, `withinPriceCeiling`,
`eraseParticipantDemandRequests`.

### 2.3 Flow and locking

Every write and single read runs in one transaction that first locks the owner's `users` row
(`lockAvailableParticipant`, `FOR NO KEY UPDATE`), which refuses an erased participant or a pending deletion. Writes
then lock the request (`FOR UPDATE`). The lock order is always user, then request.

- Writes by one participant are therefore serial, so the duplicate and open-limit checks cannot race.
- Edit and every lifecycle action compare the version (below).
- `lockCurrentDemand` takes the same user lock, then requires the given version to be active and unexpired. A
  change waits until the caller commits.
- A deletion request filed after that lock is taken does not wait for it. Dispatch must check again, and account
  erasure removes the rows.

#### Version guard on lifecycle actions

Without it, pause, resume, then the first pause delivered again would pause the request a second time, and a late
cancel could end a request the participant had since resumed.

`changeDemandRequest(db, participantId, id, action, expectedVersion)`, checked after locking the user and request:

1. The request is already in the state the action leads to: success, nothing changes.
2. The action is not allowed from the current state: conflict.
3. `expectedVersion` is not the current version: conflict, nothing changes.
4. Otherwise it applies at once and the version advances.

A version is never reused, so an action issued before a later change cannot apply. A fresh stop carries the current
version. A caller that receives a conflict reads the request again and lets the participant decide; it must not
retry with the new version by itself. Edit uses the same version check. No event history is stored and no send times
are compared.

This guards one request. Opting out of notifications stays unconditional in the existing notification service, which
this work neither calls nor gates.

### 2.5 Key details and plan coverage checks

- **Architecture reuse:** `lockAvailableParticipant`, `insertAuditLogAsync` and the existing privacy identity step.
  `buyer_saved_intents` and the demand ledger are not extended (spec section 7).
- **Storage consumers:** the new module; the identity handler in `src/shared/privacy-fulfilment.ts` (delete, plus a
  count in its inventory and proof); `src/neo-core/data-classification.ts`. No export, retention job or channel.
- **Version compatibility:** no HTTP, Flow or webhook contract.
- **Parallel-path parity:** availability matches job preferences.
- **Shared with #956:** only `src/neo-core/data-classification.ts`, where each change adds its own table entries.
  Listing erasure is #956's own trigger on `users.identity_state` in migration 196. It is not in that file or in
  `privacy-fulfilment.ts`, and this work neither changes nor relies on it. Request erasure stays an explicit step.
- **External effects:** none.
- **Stop conditions:** stop if another branch claims 195, or if the classification changes cannot be merged by keeping
  both sets of entries.

### 2.6 Tests

| Spec scenario | Owner | Regression |
| --- | --- | --- |
| 1 saved before supply, survives restart | `test/neo-demand-requests.test.ts` | Second database connection; no notification rows. |
| 2 missing details | same | Confirm refused; a confirmed request cannot lose one. |
| 3 price boundary | same | `below`, `at_most`, no limit, not asked. |
| 4 duplicates | same | Three concurrent creates give one row; edit into a twin refused. |
| 5 other participant | same | Read and all five actions answer not found. |
| 6 stale match | same | Edit, pause, cancel and expiry; a concurrent pause waits for a held lock. Lock refused after expiry. |
| 6 stale action | same | Pause, resume, then the old pause and an old cancel are refused and it stays active; repeated same-state actions succeed unchanged; a fresh pause and cancel apply. |
| 7 deletion and erasure | `test/privacy-fulfilment.test.ts` | Neighbour's row remains; a leftover row fails the proof. |

Commands: `cd platform/neo-api && npm run typecheck && npm run docs:check && npm run docs:updated &&
NEO_TEST_POSTGRES_URL=<isolated-url> npm test`. `npm run env:check` applies unchanged; no variable is added.

### 2.7 Security and privacy guardrails

| Invariant | Enforcement | Test |
| --- | --- | --- |
| Server-resolved ownership | Every query filters by the participant given by the server. | 5 |
| Private requirements and budgets | Only the matching functions read across participants. | 5; #959 owns what it shows. |
| No contact details | Phone numbers and email addresses refused in text fields. | refusal test |
| No implied consent | No notification table is written. | 1 |
| Audit without contents | Action, state and version only. | audit test |
| Erasure reach | Identity step deletes and proves. | 7 |

## 3. Environments, flags, and release gates

No variable, flag, capability entry or provider gate. Nothing is activated. The limits are provisional internal
defaults: 30 days of life (at most 180), 20 open requests, finished rows kept until erasure.

## 4. Risky areas

- **Schema and migrations:** `195_neo_demand_requests.sql`.
- **Identity, consent, erasure:** `privacy-fulfilment.ts`, `data-classification.ts`.
- **Consequential actions, policy, audit:** audit rows only; no `pending_actions`. A channel must confirm with the
  participant before calling confirm or edit.
- **Money, callbacks, inbox, outbox, public docs, dependencies:** none.

## 5. Phases

**Phase A: stored requests** (PR `0955`)

- **Read:** the spec, this plan, `opportunity-matching.ts`, the identity handler.
- **Change:** migration, module, erasure step, classification entry, tests, `docs/neo-core/PRIVATE-DEMAND-REQUESTS.md`.
- **Done when:** the commands in 2.6 pass on the current `programme/neo-core`, and an independent review passes.
- **Stop and ask if:** a stop condition in 2.5 applies.

An implementation draft exists, uncommitted, written before approval. It includes the version guard. It is revised
to match the approved plan.

### Integration with #959 (matching)

| Need | Provided here | Still needed, owned by #959 or #956 |
| --- | --- | --- |
| Item arrives, find requests | `listMatchableDemand` pages every active request. | Filtering in SQL and its index, once query cost is measured. |
| Request arrives, find items | Active requests to sweep. | A way to list published items: #956 offers only `getPublicPersonalItem` by reference. No event is emitted on confirm. |
| Dispatch | `lockCurrentDemand(tx, requestId, version)`, and #956's `lockCurrentPersonalItem(tx, reference, expectedVersion, excludeParticipantId)` so a listing cannot change between the check and the commit. | The item lock is #956's contract and is not on `programme/neo-core` yet; matching cannot dispatch without it. #959 owns the final lock order and revalidation in one transaction. |
| Price | `withinPriceCeiling(ceiling, item.priceKobo)`; both are kobo. | |
| Item facts | `storageGb`, `variant`, `condition` (`any` accepts all), `product`. | The item calls them `storageGB` and `name`. Items have no size, so a requested size is unverified. |
| Place | `area` and flexibility. | Items hold a coarse area and no coordinates, so `within_radius` cannot be verified. |
| Consent and repeats | Request id and version, to be deduplicated together with item reference and version. | #515 permission at dispatch; match records that are erased with the request (cascade). |

## 6. Migration and compatibility

One new table, no backfill. The previous release ignores it. It does not depend on migration 196.

## 7. Documentation

`docs/neo-core/PRIVATE-DEMAND-REQUESTS.md` (new).

## 8. Rollback

- **Kill switches and queues:** there is no flag and no queue. Disable new writes by removing callers and making
  create, edit, confirm and resume refuse; pause and cancel keep working.
- **Application and schema:** keep the table, the erasure step and the classification entry while rows can exist.
  Removing them needs a separate reviewed migration that deletes the rows first.
