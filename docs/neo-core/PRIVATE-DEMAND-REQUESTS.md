# Private product requests (#955)

A participant can ask for a product before anyone is selling it. The request is stored for them alone and
later read by server-side matching. The domain is `platform/neo-api/src/neo-core/demand-requests.ts` and the
table is `neo_demand_requests` (migration 195). No WhatsApp or web entry point calls it yet.

## What a request holds

| Field | Values |
| --- | --- |
| `product` | Required text. |
| `variant`, `size` | Optional text. |
| `storageGb` | Optional whole number. |
| `condition` | `new`, `used`, `refurbished` or `any`. |
| `location` | `area` with `flexibility`: `this_area`, `within_radius` (with `radiusKm`, 1 to 500) or `anywhere`. |
| `priceCeiling` | `amountMinor` in NGN with `boundary` `below` (strictly less) or `at_most` (equal allowed). `null` means no limit. |
| `notify` | `none` (default), `each_match` or `daily_digest`. |
| `expiresAt` | 30 days by default, at most 180. |

Absent means not asked yet. `product` is needed to save; `condition`, `location` and `priceCeiling` (which may be
`null`) are needed to confirm. Unknown keys, unclear values, and phone numbers or email addresses written into a
text field are refused.

## Life of a request

`draft` → `active` (confirm) ⇄ `paused` → `cancelled` or `fulfilled`. An open request past its expiry reads as
`expired`, stops matching and cannot be resumed; editing cannot revive it.

- Edit and every action need the version the participant was shown, so one delivered late cannot undo a later
  choice. An action whose outcome already holds succeeds without a change. On a conflict, read the request again
  and ask; do not retry automatically. Notification opt-out is separate and unconditional.
- A want already open (same product, variant, storage, size, condition and area) returns the existing request.
- Every source event is remembered in `neo_demand_request_sources` with the request it created or was answered
  with. Delivering it again returns that request, even after a cancel or an edit. A new event for a cancelled
  want creates a new draft. The keys are erased with the request.
- Listing returns up to 100 requests, open ones first, so finished history never hides an open one.
- At most 20 requests can be open per participant.
- Another participant's request answers as not found.

A request is not messaging consent. `notify` records a preference; sending still needs the consent held by
[notifications](../specs/DESIGN-SPEC-0515-notification-delivery.md), which #515 owns.

## Contract for matching (#959)

- `listMatchableDemand(db, { after, limit, now })` pages active, unexpired requests of participants who are not
  being erased: `requestId`, `participantId`, `version`, `requirements`, `expiresAt`.
- `lockCurrentDemand(tx, requestId, version, now)` must be called in the transaction that records or sends a
  match. It returns nothing if the request changed or stopped since it was read.
- `withinPriceCeiling(ceiling, priceMinor)` applies the price boundary.
- In the same transaction the matcher must also lock the listing with
  `lockCurrentPersonalItem(tx, reference, expectedVersion, excludeParticipantId)`. [Personal matching](PERSONAL-MATCHING.md)
  checks approval under that lock. Approval is not connected yet, so no live pairs or alerts are created.
- Keep one pair per request and item, recording both versions on each successful evaluation.
- A stop control must send the version the participant was shown and, on conflict, show the request again.

The matcher must exclude listings owned by `participantId`, treat unknown offer attributes as unverified, and
never show a seller any requester, requirement or budget.

## Privacy and rollback

Audit records hold the action, state and version, never the contents. A deletion request hides the participant's
rows at once, and account erasure deletes them. Finished requests are kept until then. Requests are not yet part
of a data access export.

The 30 and 180 day lives, the limit of 20 and keeping finished rows until erasure are provisional internal
defaults. Nothing is activated for live use.

Rollback: disable new writes first (remove callers; make create, edit, confirm and resume refuse). Keep the table,
the erasure step and the classification entry for as long as rows can exist.

Check: `npm test` in `platform/neo-api`, or `test/neo-demand-requests.test.ts` and
`test/privacy-fulfilment.test.ts` alone.
