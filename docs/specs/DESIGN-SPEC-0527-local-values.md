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
  range, and approximate phrases. Locate phone numbers and dates first. Amount
  evidence comes from a currency label, shorthand, a bound price cue, an
  attached period, or an answer to the amount field. Ignore ordinary numbers
  without that evidence, and ask which amount applies when marked values
  compete for one field. In Commerce search, an unmarked bound needs at least
  ₦100. A plain amount reply or an amount identified by a period needs at
  least ₦1,000. Bare integers from 1900 to 2099 are treated as possible years;
  use the naira sign for a fee such as ₦2,000. Preserve salary period when
  stated. Treat missing period as unresolved in salary context. Never round
  fractional kobo or infer a payment amount from a bare message. Commerce
  retains its search-only bounds, span and whole-Naira interface.
- **Which amount is the customer's Homes limit.** Neo saves an amount only on
  positive evidence: a budget or limit word that governs it, “for” or “at” with
  the amount, a clause that is only an amount and a period, or a plain answer to
  Neo's own budget question. In that answer, an amount is set aside only when
  another word labels that same amount, as in “agency fee 100k”. A fee or
  landlord named elsewhere in the sentence does not matter. Otherwise Neo keeps
  the rest of the request and asks, naming the amount: “Is ₦500,000 a year your
  limit?” The amount stays unresolved until the customer answers. A complete yes
  confirms it, a no clears it, and a new explicit limit replaces it. A qualified
  reply leaves the amount pending at either the amount or the period question.
  Browse keeps the original description and filters. It sends budget replies
  separately for both browsing and saving a draft. A no leaves the other
  results visible and asks for a new budget. When the replacement has no
  period, Neo keeps that amount pending and asks what it covers.
- **Direction.** A negative before a spending word in the same clause makes a
  cap. If the direction is unclear, set no minimum.
- **Dates.** Use the source event time to get the local calendar day in the
  configured IANA zone, defaulting to Africa/Lagos. Interpret numeric dates
  day-first with a full year. For a named date without a year, use its next
  occurrence. For “next Friday”, compare the upcoming Friday
  after the source day with Friday of the next calendar week. A bare weekday
  matching the source day can mean that day or a week later. When readings
  differ, return both candidate dates for one clarification. “Friday morning”
  on an unambiguous day asks for an exact time when one is needed. Past dates,
  missing event time, and ambiguous wall times
  give typed results. Confirm the local calendar date and any exact time
  before a consequential action.
- **Phones.** Use the existing phone seam and country rules for supported
  national and international forms. Strict user-entry parsing keeps partial
  numbers and extensions unresolved before digits are canonicalized. Existing
  WhatsApp identity callers keep their legacy normalization contract.
  Normalization only validates form. Do not log or display
  a full number outside an authorized recipient view.

Country data holds the locale, currency, unit factors, numeric date order,
IANA zone and phone rules. The parser is pure, with no migration, provider
calls, or schema changes. The search event metadata records the period Neo asked
about, so a later yes can use it.

A fee message can name several fees. Neo saves every fee with an exact amount,
and says which ones it saved or removed. It keeps each fee without one and asks
for them by name. An amount without a name is also kept, and Neo asks what it is
for. If the landlord says they are finished, warn once about the remaining unread
fees. A second explicit finish completes the fee step. A new unread fee brings
the warning back. A named fee of ₦0 removes that fee, and Neo says if it was not
on the listing. A deposit and a fee of similar name are separate charges, except
that a caution deposit is the caution fee. #97 should reuse this contract for transcript
values and supply the original event time on both delivery and replay.

## Parser inventory

| Existing parser | Decision |
| --- | --- |
| `commerce-language.ts` `parseNigerianPriceConstraint` and `parseNaira` | Migrate amount interpretation. Preserve match spans and whole-Naira search bounds. |
| `homes-language.ts` `parseNairaBudget` and `parseMoveWindow` | Replace the budget reader with one positive-evidence rule and migrate local dates. Preserve separate rent and Total package meanings and month windows. Share clarification with mobile capture, browse, and WhatsApp. |
| `catalog.ts` `productTitlePriceRepairs` | Retain the catalogue maintenance reader that compares a trailing title amount with the stored base price. |
| `homes-rental-costs.ts` `parseRentalAmount` | Migrate conversion. Preserve the structured field's exact amount, precision and zero rules. |
| `src/entry/web.ts` `parseNairaInput` | Leave with #500. Shared seller form entry is outside this issue's ownership. |
| WhatsApp `homes-conversation.ts` `parseNaira` and `parseDate` | Migrate rent and fee conversion. Forwarded listing availability clarification accepts ISO, day-first and named dates. The ordinary availability field still uses YYYY-MM-DD. |
| WhatsApp `homes-demand-conversation.ts` `parseNaira` | Remove the fallback. The same Homes demand parser handles both the first message and follow-up answers. |
| WhatsApp `buyer-checkout-flow.ts` `optionalPositiveNaira` | Leave the structured Flow wire field's integer-Naira validation in place. |
| WhatsApp `commerce-conversation.ts` `parseNairaMinor` | Leave seller entry with the owning session. Commerce search uses the shared adapter through its existing import. |
| `phone.ts` `normalizeNigerianWhatsAppPhone` | Reuse its number-formatting seam. Keep existing identity callers on their legacy contract and give scoped user-entry values strict format validation. |
| Meta transport and generic-record phone validators, structured ISO validators and stored timestamp arithmetic | Leave their wire and storage contracts in place. They handle typed values from other boundaries. |

## Acceptance checks

| Issue acceptance | Named check |
| --- | --- |
| `₦2k` is 200,000 kobo and `like 150k` is approximate with salary period unresolved | “NGN resolves in integer kobo with source and correct qualifier” in `neo-local-values.test.ts` |
| Friday quote keeps its source date after midnight, and alternatives stay unresolved | “delayed Homes turns keep their source-local date and leave ambiguous dates unset” in `neo-local-values-replay.test.ts`, plus “source-local days and times are stable through Lagos midnight” in `neo-local-values.test.ts` |
| Equivalent mobile forms converge with partial input and extensions refused | “synthetic mobile inputs normalize without turning partial input into a recipient” in `neo-local-values.test.ts` |
| Money that is not the customer's budget is never saved as a limit | “messages quoted in reviews four to six, and 150 written before this rule, read as expected” and the R6 conversation tests in `neo-money-evidence.test.ts` |
| A written amount may continue on the next line: “one hundred”, new line, “fifty thousand naira” is ₦150,000 | “a written amount may continue on the next line” in `neo-local-values.test.ts` |
| Commerce and Homes entry points retain supported existing behavior | Existing Commerce price, Homes search, cost, mobile and WhatsApp conversation tests, plus the signed isolated Lab text and synthetic transcript fixtures |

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
