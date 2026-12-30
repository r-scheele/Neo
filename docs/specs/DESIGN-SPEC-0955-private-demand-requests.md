# DESIGN-SPEC-0955: Private product requests

**One-line summary:** Keep what a participant wants to buy, privately and before any supply exists, with a narrow read contract for matching.
**Tracking issue:** #955 (part of #953)
**Workflow path:** `design-eng-implement` (migration and account erasure)
**Surfaces affected:** `platform/neo-api`
**Public-claims impact:** `none`

## 1. Problem and current state

A participant cannot manage a lasting want for something not yet on sale. `commerce_demand_ledger_entries`
(migration 085) records searches and their outcomes for supply analysis; the participant cannot edit, pause or
match them. `buyer_saved_intents` (067) keeps a saved query or product, but has no condition, place, price
boundary, expiry or confirmation. `neo_opportunity_preferences` (188) is for jobs.

## 2. Scope and non-goals

The work stops at a domain service with no channel entry point.

### In scope

- Save, confirm, edit, pause, resume, cancel, fulfil and expire one participant's product requests.
- Product, variant, storage, size, condition, location and how flexible it is, price ceiling and whether the
  boundary itself is allowed, expiry and a notification preference.
- A read contract for matching, and account erasure.

### Not in this spec

- *Deferred:* matching and distribution of offers `[deferred → #959: matching]`.
- *Separate surface:* sending, templates and consent belong to #515. Offer grouping belongs to #581.
- *Deferred:* WhatsApp wording, natural-language parsing, declining a match, and data access export.

### Gates

- None. No provider, credential or production action.

## 3. Design

### 3.1 Overview and flow

```mermaid
flowchart LR
  P[Participant] -->|server-resolved id| S[demand-requests]
  S -->|draft, then confirmed| T[(neo_demand_requests)]
  M[Matcher] -->|listMatchableDemand| T
  M -->|lockCurrentDemand before recording or sending| T
  E[Account erasure] -->|delete| T
```

States: `draft` → `active` ⇄ `paused` → `cancelled` | `fulfilled`; an open request past its expiry is `expired`.

### 3.2 Components and interfaces

`src/neo-core/demand-requests.ts` owns the rules. Participant availability reuses `lockAvailableParticipant`, so
a pending deletion refuses reads and writes. Channels call the service later and never read the table.

### 3.3 Data model and migrations

One additive table, `neo_demand_requests` (migration 195; head on the base is 193, and 194 is claimed by two other
unmerged branches). Fields: id, participant, source event key, want fingerprint, state, requirements (JSON),
version, expiry, confirmation and timestamps. Unique on participant and source key, and on participant and
fingerprint while open. Finished rows are kept until erasure. No trigger.

### 3.4 Security, privacy and trust boundaries

- The participant id comes from the server. Another participant's request answers as not found.
- Only the matcher reads across participants. Sellers never see a requester, requirement or budget.
- Phone numbers and email addresses in text fields are refused. Audit records hold action, state and version only.
- `notify` is a preference, not consent.
- Erasure: the identity step of `privacy-fulfilment.ts` deletes the rows and its proof counts them. One entry in
  `data-classification.ts`.

### 3.5 Environments and flags

Same behaviour everywhere. No flag: nothing calls the service yet, and this spec activates nothing live.

The limits are provisional internal defaults, to be revisited before any participant can use them: 30 days of
life (at most 180), 20 open requests, and finished rows kept until erasure.

## 4. Acceptance scenarios

Owner: `test/neo-demand-requests.test.ts` unless named.

1. Given no supply, when a used iPhone 13 128GB near Tanke below ₦370,000 is confirmed, then it is still there through a new database connection.
2. Given only a product, when confirmation is asked, then it is refused and names what is missing.
3. Given `below` and `at_most`, when an offer equals the ceiling, then only `at_most` accepts it.
4. Given a redelivered or repeated want, including concurrently, then one request exists.
5. Given another participant, then read and every change answer not found.
6. Given an edit, pause, cancel or expiry, then an earlier match can no longer be locked.
7. Given a pending deletion, then the request is hidden; after erasure only that participant's rows are gone (`test/privacy-fulfilment.test.ts`).

## 5. Unknowns proved

| Assumption | How checked | Result |
| --- | --- | --- |
| New `neo_` tables must be classified | `assertNeoCoreDataClassificationCovers` and its tests | Holds |
| Migration 195 is free | Migration folders of every local worktree, 2026-12-30 | Holds; 194 is doubly claimed |

## 6. Architecture and contract references

[Notification delivery](DESIGN-SPEC-0515-notification-delivery.md): consent and sending stay there.

## 7. Alternatives considered

| Option | Rejected because |
| --- | --- |
| Extend `buyer_saved_intents` | Its lifecycle, consent and delivery rows belong to the older retention alerts. |
| Extend the demand ledger | It records searches and their outcomes per chat session, for supply analysis. |
| Database trigger for erasure | Erasure stays visible in the one fulfilment step and its proof. |

## 8. Trade-offs

- Requirements are JSON, so matching filters in code until a measured need for columns appears.
- One open request per want: a second budget for the same item means editing the first.

## 9. Rollout and rollback

- **Rollout:** design spec, then engineering plan, then implementation. Additive migration; no runtime caller.
- **Rollback:** disable new writes first, by removing any caller and making create, edit, confirm and resume
  refuse. Pause and cancel keep working. The table, the account erasure step and the classification entry stay for
  as long as rows can exist. Remove them only after a separate, reviewed migration has deleted the rows and dropped
  the table.
