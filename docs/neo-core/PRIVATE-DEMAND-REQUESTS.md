# Private product requests (#955)

A participant can ask for a product before anyone is selling it. The request is stored for them alone and
later read by server-side matching. The domain is `platform/neo-api/src/neo-core/demand-requests.ts` and the
table is `neo_demand_requests` (migration 195). A chat handler (below) is connected in the local WhatsApp Lab only. No
production or staging WhatsApp entry, and no web entry, calls it.

## What a request holds

| Field | Values |
| --- | --- |
| `product` | Required text. |
| `variant`, `size` | Optional text. |
| `storageGb` | Optional whole number. |
| `condition` | `new`, `used`, `refurbished` or `any`. |
| `location` | `area` with `flexibility`: `this_area`, `within_radius` (with `radiusKm`, 1 to 500) or `anywhere`. |
| `priceCeiling` | `amountMinor` in NGN with `boundary` `below` (strictly less) or `at_most` (equal allowed). `null` means no limit. |
| `notify` | Saved as `none`. `each_match` and `daily_digest` are set only by an approved alert choice (below), offered in chat only where `alertsAvailable` is true. |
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

## Alerts stay off

- Creating and editing always store `notify: none`. A repeated create returns the earlier request unchanged.
- Confirm, pause and resume set `none` in the same write, before matching sees the request, including a draft or a
  paused row saved before this rule. A repeated pause or
  resume changes nothing. Other requests are not touched.
- `silenceDemandRequest(db, participantId, id, inboundEventId)` turns alerts off without a version, so a late
  first delivery of "stop" wins over a newer choice. Delivering the same inbound event again changes nothing,
  even after the participant opted in again. It does not replace the purpose-wide STOP.

## Reviews

`neo_demand_reviews` (migration 200) holds a proposal for 15 minutes, bound to the participant and the route it
was shown on. There is one open review per request. `confirm` approves a draft, `replace` holds new details for a
saved request, `pause`, `resume`, `cancel` and `fulfil` hold a change of state, and `incomplete` keeps a want with a condition that cannot be
saved yet. Approval applies once, needs the version shown and keeps the expiry. Discarding a proposal about a draft
that was never saved cancels that draft, so it does not keep one of the 20 slots; a saved request stays as it was,
and declining a cancellation keeps the draft. Any change to the request supersedes its review.

Content is cleared when a review stops being open. `purgeExpiredDemandReviews` deletes expired rows, 100 at most
each time: the worker runs it in its 30-second cleanup pass and every new review runs it too. No fixed deletion
time is promised, and nothing is deleted while neither runs. Account erasure deletes all of them.

## Turning alerts on

`neo-core/demand-alerts.ts` is the only way to turn alerts on. The chat handler calls it, but only where its caller
passes `alertsAvailable`. No server composition does yet: match dispatch is not wired and public item pages answer
only locally, so customers are told alerts are not open.

1. `openDemandAlertReview` holds the frequency for one active request as a 15-minute review (action `alerts`,
   migration 208), bound to the route and the request version.
2. `approveDemandAlert` rechecks everything and applies it once. `approveDemandReview` refuses this action.

Both apply any waiting STOP first, under the participant lock, and answer without changing anything when:

| Status | Meaning |
| --- | --- |
| `unavailable` | No working public item link. |
| `opted_out` | All notifications or promotions are off. Saving or resuming never clears this. |
| `consent_required` | The separate item match alert consent is missing. The module records it only for `grantConsent`, the buyer’s tap on a disclosure. |
| `overlap` | An older saved search may already alert for this. |
| `send_in_progress` | An older alert is queued or its outcome is unknown. Wait for its delivery receipt; never resend it. |

Overlap is deliberately strict. While the buyer holds a restock, price or saved search consent, every active
product or search alert counts, because two wordings cannot be proved different. Only a single search with the
same words as the request's product can be named and replaced. It is removed in the same transaction that turns
the new alert on, so a failure keeps both as they were. Saved carts are ignored. An overlap that appears later
stops the new alert at dispatch.

### Free in-window delivery

An item alert permission with a `free` check (`ItemAlertFreeCheck` in `entry/item-alerts.ts`) delivers alerts only as
WhatsApp service messages inside the 24-hour window: `(tx, { route, phone, at }) => Promise<boolean>`, `at` in ISO time.

- No template is sent, no money is held and no paid approval is read. There is no fallback to a paid send.
- The check is asked before the send is decided and again just before transport.
- A missing or zero price estimate on the alert is accepted only with the rate and free checks below; a positive one is
  refused. No cost is recorded as actual without
  a provider receipt.
- Provider certification is still required, both to offer alerts and at send time. The check does not replace it.
- With the window closed or the check false, the alert is held. Nothing sends a held alert later.
- Rate records can only refuse (`serviceMessageUnchargeable` in `shared/notifications/cost.ts`, shared with rental
  alerts). Only Nigerian numbers qualify. A current rate that is positive, or cannot be converted to naira, is refused;
  with no current record the free check alone decides. An expired or unverified record counts as no record.
- Just before transport the listing is read again, so one sold, withdrawn or changed since the decision is held.

**No server supplies a `free` check yet**, so this changes nothing on staging. It also needs the dispatcher to pass
`sessionOnly` to the policy, call `sendStillFree` for such alerts and put the item link in the free-form message.
Check the composition with `node --import tsx --test test/neo-item-alerts-free.test.ts` from `platform/neo-api`.

Turning alerts on re-runs matching: matches already found are grouped into the daily summary, and later listings
arrive at the chosen frequency.

**Withdrawal.** STOP, stop promotions, stop item alerts, revoking consent and a provider opt-out set every
request of that buyer back to `notify=none` and drop choices waiting for approval. Starting notifications or
consenting again restores neither; each request needs a new choice.

**Older alerts.** At its final claim a queued saved search alert is cancelled without sending unless its
delivery, buyer, number, consent, template and saved search (when it has one) all still match, and STOP has not
been sent.

**The final claim is the cutoff.** The claim commits `buyer_notification_deliveries.send_started_at`, then the
provider is called outside any transaction. A STOP saved before the claim prevents the send. A STOP saved after it
cannot recall that one attempt, which may still arrive. STOP withdraws consent and prevents every later attempt,
and leaves the started command in place so its outcome is recorded.

**Unknown outcomes.** Only an explicit 4xx rejection (not 408) allows a retry. A timeout, 408, 5xx or any other
failure after the claim sets the command to `reconciling`. So does a replay or reclaimed lease of an attempt
without a proved outcome, without sending. Switching stays `send_in_progress` until `queue-ops reconcile-failed`
records that it was not delivered.

**Only a delivery receipt settles an unknown alert.** Each attempt asks WhatsApp to return a random
`neo-retention:<token>`, which carries nothing about the buyer or the search. The signed status callback settles
the alert only when the token, business account, number, environment and recipient match the original attempt, and
no other delivery or command holds the message reference. `sent` only says WhatsApp accepted the message: it binds
that reference and the alert stays unknown. `delivered` or `read` records it as delivered. `failed` records a failure and clears the attempt, so an operator may run `replay-outbox` for one new attempt;
STOP still cancels it. Anything missing, repeated, late for an earlier attempt or contradictory changes nothing. A
timeout or a typed note is never proof: `reconcile-succeeded` and `reconcile-failed` both refuse these alerts. A
receipt that arrives before the attempt has recorded its own result is answered with 503 so WhatsApp sends it again.

**An unknown alert holds only its own search.** Retention alerts queue per buyer. While a saved search alert is
unknown, a later alert for the same search waits, and the buyer's other searches and checkout reminders are still
sent. The unknown attempt is not replayed. Checkout reminders wait for each other as before and do not hold saved
search alerts. Ordering of every other command is unchanged.

The claim, receipt and recovery rules here apply to saved search, restock and price alerts. Checkout reminders
keep their earlier send, retry and `queue-ops` behaviour.

**Recovery limit.** An alert can be settled only if it was queued with its sending route
(`queueDueRetentionAlert({ route })`). One queued without a route, attempted before migration 208, or never
reported by WhatsApp stays unknown: it is never resent and that search cannot be switched. No running code queues
saved search alerts yet.

**Check it:** `test/neo-demand-notifications.test.ts`. **Roll back:** stop offering the choice and leave
STOP withdrawal and the send check running. Migration 208 (a wider check, one column and a trigger) is additive and can stay. A removed older
search is not restored.

## Chat handler (local Lab only)

`whatsapp/neo-commerce/src/saved-requests.ts` answers these turns without a model or provider. It sends no alert itself:

- `Save request: iPhone 13, 128GB, used, within 5km of Tanke, under ₦370,000`
- `my requests`, `cancel my request`, `stop request alerts`
- a tap on its own buttons, and a typed reply to an open prompt
- the sentences under “What a buyer can say”

### What a buyer can say

| Buyer says | What happens |
| --- | --- |
| “I’m looking for a fairly used iPhone 13, 128GB, under ₦370k around Tanke, Ilorin. Let me know when you find one.” (also “I need/want …”, “find me …” with “notify/alert/tell me”) | A draft under review: product, storage, used, below ₦370,000. “Around …” is quoted back and the buyer picks the area rule. A plain search without the ask is left to discovery. A condition written after the ask stops the sentence matching. |
| “Tell me when you find one.” | Saves the search on screen, or asks what to look for. |
| “Let me know immediately.” / “Send me a daily summary.” | Shows the disclosure for the one active request (a list if there are several). |
| “Track the price for me.” straight after a Neo item search with a price limit | Says Neo does not watch one item’s price, shows the item and limit, and offers “Save request”; the alert wording depends on whether alerts are open. Nothing is written until the tap, which opens the usual draft; only Confirm saves it, silent. See below. |
| “Pause my alerts.” / “Resume my alerts.” | Holds or releases all item alerts. Resume never grants consent. |
| “Don’t message me after 8pm.” | Sets the quiet-hours start for all Neo notifications (evening times only). |
| “Only notify me on weekends.” / “Notify me any day.” | Stores or clears a weekends-only limit on item alerts. It turns nothing on. |
| “Show me what you’re monitoring.” / “Stop looking for this.” | Lists the requests / asks to confirm cancelling. |
| “Change my budget to ₦400k.” | Shows the change (at most) for confirmation; alerts go off and are chosen again. With several requests, a list carries the amount: the buyer picks one, then confirms. A choice for a request that has since changed or closed does nothing. |

Asks about jobs, scholarships, refunds, help, or the status of an order, payment or delivery are never read as an item. A tap that cannot turn the alert on records no consent. While an older saved search already alerts for the same thing, the tap records no consent.

**Weekends only.** Stored per participant and purpose (`neo_notification_permissions.weekends_only`, migration 211)
and checked when a delivery is about to be sent, so a weekday match, immediate or daily summary, waits until Saturday
00:00 Africa/Lagos and then still obeys quiet hours and the daily cap. A held alert whose listing expires first, or
that stops matching, is not sent. Pause, STOP and consent withdrawal apply as before; the limit itself survives them.
Chat never says alerts are on while they are paused, and never promises delivery.

`buyerWant(text)` is the exported pure reading of such a sentence. It never sets a location.

### Alert choice in chat

With `alertsAvailable`, a confirmed request offers **Tell me at once** and **Daily summary**. Either shows what will
be sent and how to stop it, held as a 15-minute review. Only **Turn on alerts** records consent and turns the request
on. STOP, stop item alerts, stop promotions, “stop request alerts”, the “Alerts off” button and “pause my alerts” close that review, so its button then does nothing. While alerts are paused, chat says so wherever it shows a chosen alert and never says they are on. An opted-out buyer
is told to send “start alerts” and gets no button. Without `alertsAvailable` the reply says alerts are not open and
nothing is offered. A match already listed when the alert is turned on arrives in the daily summary.

### Save request after a search that finds nothing

With alerts off, a search that finds nothing keeps its usual menu and adds **Save request** (with alerts on, "Notify me"
already leads to the private path). The button belongs to that search: a newer search retires it, and typing its title,
forwarding it or tapping it from another chat saves nothing. A tap makes a draft under review, never a saved request,
and asks for no consent.

The draft is read without a model from what the buyer typed, kept apart from the search text (which drops punctuation and
may add its own "under" cap). The buyer's limit wins; a follow-up that does not name the product takes it from the search. Only these are taken out: the price limit, one storage
size, "used", "refurbished" or "brand new", and a closing "around …" or "near …". Every other word stays in the product
name, so nothing is silently widened. The limit is exclusive ("below") unless the buyer wrote "maximum", "at most",
"up to" or "not more than". The word "max" is left in the product name, because many names end in it. Where the buyer states two limits, the
lowest wins and is exclusive if either wording of it is; reply with the price to change it on the review. A minimum price cannot be saved yet. "Around Tanke" is not an area rule: Neo asks for "Tanke only", a radius or
"anywhere", and for the condition if it was not stated. With nine or more categories on the menu, the ninth makes
room for the button and can still be typed.

To check it in the Lab, send `Find me an iPhone 13, 128GB, below ₦370k around Tanke.`, tap **Save request**, reply
`used, within 5km of Tanke` and tap **Confirm**.

Buttons are Neo's bound, expiring controls. A button id that is typed, quoted, forwarded, tapped from another chat,
route or person, changed, or older than the latest offer does nothing, and a typed button word is not a tap.
Confirm, pause, resume, cancel and "Mark found" name the request and wait for Confirm: a typed or tapped cancel
changes nothing until then. A forwarded tap is refused even for a current button. The router answers STOP; it needs no review and stays in
force whatever is confirmed afterwards.

A prompt is tied to the one review it was shown with. While it is open, typed text answers it and does not reach a
model. STOP and other alert commands, support requests, greetings, checkout, order and account commands keep their
own meaning. A condition that cannot be saved withdraws the confirmation until the details are sent again or the
proposal is discarded. If the review has closed, the reply says so and no other review is used instead.

A list shows nine requests and "More", so all 20 can be opened or cancelled. An alert choice saved before alerts
were held back is shown as it is, with "Alerts off" for that request only (the title is deliberately not a STOP phrase). Chat turns an alert on only as described above.
Sending the same want again while it is still unsaved updates its details for review.

While something is still needed, the review asks for one detail at a time, in the order condition, area, price. One reply
may still carry several, separated by commas or semicolons; each must be close to the example shown. The product name kept
from a web search includes the colour and size the planner recorded.

Details are separated by commas or semicolons. Amounts need `₦`, `NGN`, `naira`, `k` or `m`. "Under" and "below"
exclude the amount; "maximum", "at most" and "up to" include it. A condition it cannot read is named and nothing
is saved or changed. The caller must resolve the participant and route, put STOP, support and safety first, and
run it in the same transaction as inbound deduplication and the reply. In
`commerce-conversation.ts` free text is read by the planner first (see `docs/turn-capabilities.md`, “Read first”); these
turns are then answered by fixed rules, never create a shop, and replace the old saved-search write
and its alert consent for the old "notify me" button. `savedRequestsEnabled` is set only by the Lab; the server also
refuses it on staging or with a real WhatsApp provider, and no environment variable sets it. A late (out of order)
message is not handled.

To try it: start the Lab (see the runbook), send the `Save request:` line above as the buyer, tap Confirm, then send
`my requests`.

To check the alert flow without a server: `test/neo-demand-notifications.test.ts`, “chat alone takes the Tanke sentence to one alert”.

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

Audit records hold the action, state and version, never the contents. Jobs and receipts must not carry review content. A deletion request hides the participant's
rows at once, and account erasure deletes them. Finished requests are kept until then. Requests are not yet part
of a data access export.

The 30 and 180 day lives, the limit of 20 and keeping finished rows until erasure are provisional internal
defaults. Nothing is activated for live use.

Rollback: disable new writes first (remove callers; make create, edit, confirm and resume refuse). Keep the table,
the erasure step and the classification entry for as long as rows can exist.

Check: `npm test` in `platform/neo-api`, or `test/neo-demand-requests.test.ts` and
`test/privacy-fulfilment.test.ts` alone, plus `whatsapp/neo-commerce/test/saved-requests.test.ts`.

## “Track the price” after a search (#961, #686)

`priceTrackOffer(body, offer, previousBody)` in `saved-requests.ts` offers the existing private request, and only when the
message is just a price-tracking ask, the customer's previous message in this chat is the offered search itself, and that
search names a Neo item with a price limit. The limit must be one naira amount in the customer's own words (₦, NGN,
“naira”, N90,000 or a `k`/`m` amount), and the search that ran must be for the same item with no other limit; nothing is
filled in from the query. A second amount anywhere in the message, or a minimum price in the search, also means no offer. Another currency, “no price limit”, a bare number, another shop or marketplace (also anything
“on” or “from” somewhere else, or a web address), a home, an order, conditions that cannot be saved, and anything after
another topic are not offered. A merchant named only with “at” and not in the known list is not recognised. With no savable search the module does
not claim the turn; with a search that is no longer the previous message it answers that it cannot track prices and that
nothing was saved.

The offer's wording depends on whether alerts are open. **Open:** Neo says it does not watch one item's price, on Neo or
at another shop, and that match alerts can be turned on after saving; they cover a listing whose name or model is exactly
the requested product and fits the terms, including one repriced into the budget. **Not open:** Neo says it cannot track
prices, that the request only keeps what the buyer wants, and that no message will follow. “Under ₦20,000” excludes
exactly ₦20,000. After an attempted alert only a lower price of that listing qualifies again, and a sold listing or
withdrawn consent suppresses a waiting one. Check the chain with
`node --import tsx --test test/neo-price-track-chain.test.ts`.

The caller must pass `previousBody`, and must check that the offer belongs to this customer, route and
chat and is recent: the module cannot. This reply itself watches nothing and adds no consent, message or spend.
On private WhatsApp turns, the router checks the active sender and session, the route, the immediately
preceding search and its delivered Save request button. A topic change or expired session prevents reuse.
On an eligible private route, a forwarded price question gets a refusal without opening orders or offering a save.
Disabling private turns disables this reply too. While a request awaits details,
a price question leaves the draft open. Send the missing details to continue to confirmation.
In an open draft, “Watch, Casio, price under ₦20,000” goes to the details check. If asked to clarify,
send “used, Tanke only, under ₦20,000” for the existing watch and review it before confirming.
Run `node --import tsx --test --test-name-pattern="immediately offered|price question during|watch details during" test/open-staging-customers.test.ts` and
`node --import tsx --test ../../whatsapp/neo-commerce/test/saved-requests.test.ts` from `platform/neo-api`.
The signed tests stop the app before closing its test database so the worker can finish.

## Watch the price after a web search (#686)

Neo does not check a shop page later, so it cannot watch the price behind a link. When Neo has just answered a shopping
search with web links and the person sends only “watch the price for me” (or “track the price”):

- If the planner named a product for that search, Neo offers **Save request** for that product, for Neo listings only.
- If it named none, including the photo **Find similar** button, Neo asks which item and shows the `Save request: …` form. Nothing is offered before that.
- **Save request** opens the ordinary private review. Neo asks for what it still needs (condition, area and price), and
  saves only after **Confirm**. No price is filled in. A saved request is not price monitoring: nothing checks that page.
- Match alerts stay a separate choice with its own consent, shown only where alerts are open.

The planner is also told that a place to stay or live in is not a product, and that a short let, hotel or hostel is
answered as a question, so such a search offers no item. Things for such a place, such as hotel bedsheets, are products. This is an instruction to the model: how often the live model follows
it is not measured, and the Native route does not read it.

Only an answer that was sent counts: one still queued, failed or replaced offers nothing. Home searches are not offered as
items. A message the planner did not understand, a forwarded one, or any later reply
from Neo leaves nothing to offer. The product comes from the planner reading already made for the search, so there is no
extra model call. It is kept as a `searched:` mark on that reply in `message_events.parsed_intent`. Which product the
live model names for a message like “cheaper ones” is not measured: the tests script the planner.

Check offline: `node --import tsx --test test/watch-price-after-search.test.ts` from `platform/neo-api`, with the test
database environment.

## Prices in another currency

An amount written as dollars, euros, pounds or another currency is not a naira price. The shared price parser
(`commerce-language.ts`) skips it, so catalogue search and saved requests get no limit from it, and a saved request says
it cannot save “a price that is not in naira” and saves nothing. Model numbers and names such as “Dollar Tree” are not
prices.

A new search that states such a price as its limit (“Find me a phone under 20k INR”, “between $300 and $500”, “for $500 or
less”) gets one reply asking for the amount
in naira. The currency codes and names come from the price parser, so both lists change together. A model name such as “Pro Max” or a “100 dollar print” is not a limit, and “pounds” with no price word before it
(“200 pounds or less”) is not taken as money, since it can be a weight. Nothing is searched, saved or looked up, and no model is called. This applies where private saved requests are
on; a mention of foreign money without a price limit is left to the usual replies. Check with
`node --import tsx --test test/foreign-price-search.test.ts` from `platform/neo-api`.
