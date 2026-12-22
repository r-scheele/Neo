# Design spec 0527 · Nigerian local values

**Tracking issue:** #527
**Workflow path:** `spec-implement`

## Decisions

Neo will share one versioned interpretation contract for user-entered
money, calendar dates, times, and Nigerian mobile numbers. Parsers accept
a scoped value or phrase from the caller and return original text, a typed
value, or a reason for clarification. Location resolution belongs to #526,
intent separation and corrections to #96, voice transcription to #97, and
recipient verification to #103.

- **Money.** Use exact integer kobo and NGN. Recognise currency labels, digit
  groups and decimals, k/m and written thousand/million, and exact, cap, floor,
  range, and approximate phrases. A bare small number needs an explicit unit
  unless the input field already declares Naira. Preserve salary period when
  stated. Treat missing period as unresolved in salary context. Never round
  fractional kobo or infer a payment amount from a bare message. Commerce
  retains its search-only bounds, span and whole-Naira interface.
- **Dates.** Use the source event time to get the local calendar day in the
  configured IANA zone, defaulting to Africa/Lagos. Interpret numeric dates
  day-first with a full year. Treat “next Friday” as Friday of the next
  calendar week, and “Friday” as the first Friday on or after the source
  day. “Friday morning” resolves the day and asks for an exact time when
  one is needed. Past dates, missing event time, and ambiguous wall times
  give typed results. Confirm the local calendar date and any exact time
  before a consequential action.
- **Phones.** Use the existing phone seam and country rules for supported
  national and international forms. Keep partial numbers and extensions
  unresolved. Normalization only validates form. Do not log or display
  a full number outside an authorized recipient view.

Country data holds the locale, currency, unit factors, numeric date order,
IANA zone and phone rules. The parser is pure, with no migration, provider
calls, or storage changes. #97 should reuse this contract for transcript
values and supply the original event time on both delivery and replay.

## Build plan

1. Add typed parser fixtures for NGN shorthand and written units, ambiguous
   values, currency precision and overflow, source-local dates across
   midnight, alternate zones, and equivalent and invalid phone forms.
2. Route Commerce search, Homes demand and structured rental amounts through
   the shared parser where their contracts allow. Run their focused
   regression tests, type checking, documentation checks, and inspect the
   diff. Verify delayed replay using the issue test database and review
   text and fake-voice equivalents through the available Lab seam.

Rollback is a revert of the implementation. Existing persisted records need
no conversion.

Sources: [NCC national numbering plan](https://ncc.gov.ng/operators/national-numbering-plan)
and [CLDR number patterns](https://cldr.unicode.org/translation/number-currency-formats/number-and-currency-patterns).
