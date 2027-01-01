# Homes rental costs

Mobile entry and itemised disclosure live in `mobile/neo-homes/src/features/homes/rental-costs`.
The authoritative calculator and authenticated routes live in
`platform/neo-api/src/homes/homes-rental-costs.ts` and `homes-rental-costs-mobile.ts`.
Migration `platform/neo-api/db/migrations/110_homes_rental_costs.sql` owns the initial
versioned fee catalogue, private drafts and immutable cost reviews.

Fee names, aliases, fixed/percentage permissions, calculation bases, payment stages,
refundability requirements and active versions come from `homes_rental_fee_types`.
Clients must load this catalogue rather than invent fee options. Custom charges require
an allowed catalogue policy, a clear name and an explanation.

## Calculation contract

`homes-rental-costs-v1` stores money as safe integer kobo. Parsing accepts Naira,
commas and case-insensitive k/m/million suffixes. Decimal money uses integer arithmetic.
Percentages use integer basis points and round half up to the nearest kobo. The seeded
percentage policies use one rent period as their base. Changing rent recalculates them.

Each charge is `included`, `separate` or `unconfirmed`. Total package adds rent for the
disclosed number of rent periods and included charges only. Unknown amounts, timing,
required refundability or other mandatory charges prevent a confirmed Total package.
The entered total remains unchanged when it differs from the calculated total.

The Gwarinpa description proposes one bedroom in 6th Avenue, Gwarinpa, rent ₦3,000,000,
Service charge ₦100,000, Agreement and Legal at 25% of rent, ₦750,000, and Inspection fee
₦15,000 paid separately. Total package is ₦3,850,000. Including Inspection fee instead
makes it ₦3,865,000. Exact streets and the original description remain private; the
public area uses Gwarinpa. Extraction proposes values for explicit review and does not
perform authoritative money calculations.

Extraction first shows the entered and proposed values. It preserves the current
rent, fees and entered Total package until the lister chooses **Use extracted values**.
**Keep entered values** retains them. Applying proposals keeps unmentioned fields,
and every value remains editable before the authoritative itemised review.

## Review, persistence and access

All routes start with `/api/homes/rental-costs` and require the existing verified session:

| Method and suffix | Purpose |
| --- | --- |
| GET `/fee-types` | Active owning catalogue |
| POST `/extract` | Editable proposals, original description and a clarification when needed |
| GET `/listings/:id` | Owner's accepted costs and recoverable private input |
| PUT `/listings/:id/draft` | Save bounded private input with `expectedVersion` |
| POST `/listings/:id/preview` | Deterministic validation and calculation |
| POST `/listings/:id/review` | Itemised current/proposed costs, digest and expiry, using a stable request key |
| POST `/listings/:id/confirm` | Explicit confirmation of that review ID and digest |
| GET `/matches/:id` | Seeker-owned, current matched disclosure without original description |
| GET `/staff/:id` | Staff-authorised disclosure without original description |

Existing legacy fees are imported into the editor. The first structured review retains
their old itemised disclosure. Removing a charge is an explicit reviewed change.
Confirmed edits increment the listing version. Published edits atomically re-evaluate
matches and enqueue notifications through the existing authorised path. Both final
seeker and lister consent lock and verify the current listing disclosure. Old reviews
remain unchanged. Retries cannot confirm twice; an expired review needs a fresh receipt.

## Rental cost notices

A published change queues one WhatsApp notice for each person who expressed interest. It is sent at most once.

- The worker saves a mark in the command before it calls Meta, then reads STOP and permission a last time.
- A later worker that finds the mark does not send. The command becomes `reconciling`, also when Homes
  matching is switched off meanwhile.
- After a timeout, a 408, 421 or 5xx answer, or an answer that cannot be read, the notice may have arrived. It stays
  `reconciling` and is never sent again. So a few people may miss a notice, for example when a worker dies
  between the mark and the call.
- A 4xx answer other than 408 or 421 proves that Meta did not take it. The usual retry rules apply.
- A refused notice can be replayed. If two operators replay it at the same time, only one replay counts.
- `queue:ops` refuses `replay` and `reconcile-failed` for an unknown notice. It does not hold back later
  notices for the same home.
- Workers from before this change ignore the mark and can still send twice. Turn on `HOMES_MATCHING_ENABLED`
  only after every worker runs this version.

Check it with `test/homes-alert-stop.test.ts`. Other Homes notices do not have this protection yet.

## Search and thank-you integration

The existing `homes.search.set_budget`, `unresolvedBudgetMinorUnits`, rent fields and
`maxUpfrontMinorUnits` compatibility field remain. Visible copy says Maximum Total
package. A captured amount remains visible until its meaning is chosen; choosing rent
only clears the package limit and choosing Total package clears the rent limit.
Incomplete costs require explicit permission and remain possible matches rather than
confirmed matches within the Total package budget.

The owning `homes-mover-thank-you-v1` disclosure and its explicit acceptance belong to
the distance/reward lane. Its standalone entry/card remains outside this cost component
and Total package calculation. No thank-you amount, eligibility or payment is invented
here. Combined acceptance and native checks must run after that lane integrates.

## Verification

Backend tests are `platform/neo-api/test/homes-rental-costs*.test.ts`; mobile tests are
`mobile/neo-homes/tests/homes-rental-costs.test.mjs` and `homes-search-create-budget.test.mjs`.
Run them from their owning package with the inspected package scripts and an isolated
test database. Passing these tests does not establish native role journeys, small-screen
layout, large accessibility text, app restart or delivered-build acceptance.
