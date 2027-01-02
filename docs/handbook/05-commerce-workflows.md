# 5. Commerce workflows

Conversation helps a person move through a workflow. Domain services decide whether the workflow may change state.

This chapter explains the main commerce lifecycles and why their boundaries exist.

On a local, test or staging Commerce chat with no pending step, send “abeg check am” or “any update?”.
If no other reply is ready, Neo asks once what to check. After a customer list access refusal,
“ok thanks” gets a simple acknowledgment. A confused follow-up still gets help clarifying the request.
Run `node --import tsx --test test/unknown-text.test.ts` from `platform/neo-api` with isolated PostgreSQL.

## Private reminder reviews

On an enabled private test route, send “Remind me in 2 minutes to drink water.”
Check the time in the saved notification time zone (Africa/Lagos by default).
Choose **Confirm reminder**, **Change time** or **Cancel**. The current review accepts
the same words in text. Changing the time replaces the previous buttons. Reviews
expire after 15 minutes and belong to one participant, tenant and route.
After switching topics, type **Show pending reminders** to return to the open review.
**Cancel review** discards only that review. Buttons from a discarded review cannot
change a newer reminder or cancel a listing.

One confirmation saves the task and its schedule together and allows WhatsApp task updates.
“In two minutes” counts from the request. Confirming at or after the due time asks
for a new time. A second complete request tells you that it replaces the previous
unsaved reminder. Only the latest buttons work.
A prior STOP remains in effect. A delivery warning means the reminder can be saved
but messaging is unavailable for that time. A saved reminder does not prove delivery.
The worker checks permission again when it runs. If the provider times out,
**Show my reminders** and **My activity** say “delivery unconfirmed”.
When changing the time in a review, a clock reply such as “9 am” keeps the
original day and repeat schedule, including when rescheduling a saved repeat.
A later “stop task updates” takes precedence over a queued confirmation.
Snoozing and resuming do not grant notification permission.

“Remind me on Tuesday at 8pm to watch the match” runs once. If today is
Tuesday, Neo uses today’s 8pm if still ahead, otherwise next Tuesday’s.
You can also reply “Tuesday at 8pm” when Neo asks for a time.
Use a full weekday name or an ISO date such as “2027-01-12”. Neo does not
guess a date from “Tue at 8pm”, “Tuesday the 12th” or “Tuesday 12 January”.
For “12 January”, “January 12” or “12/01”, resend the reminder with a full
date such as “2027-01-12” and a time. Ending a request with “. Never mind”
leaves any earlier review unchanged and opens no new review.

“Remind me tomorrow at 8pm to check the next match” uses the time you give.
“In an hour” and “in a minute” count from when Neo receives the message.
Use “in 90 minutes” for an hour and a half.
Neo does not guess kick-off times for reminders before or after a match.

For repeats, try “Every Friday at 6pm, remind me to send my report.” If the day
is known but the time is missing, supply it in the next reply. **Show my reminders**
lists reminders. Choose one to pause, resume, reschedule, snooze, finish or cancel.
After discussing a sale or a home, “Pause that reminder”, “Change that reminder”
or “Cancel that reminder” opens the list. Choose the reminder and then the action.
“Cancel only my reminder” also opens the list, even after a restart.
A saved reminder only changes time when you confirm the new time.
**Forget this** discards the open reminder review without cancelling saved tasks.
When a question offers **Cancel**, it still works if the reminder changed while the question was open.
It closes the question and changes no reminder. **Confirm reminder** and **Change time** stay out of date.
If the reminder changes after you choose **Reschedule**, Neo says so when you send a new time, does not save it, and offers **Show my reminders**.
**My activity** includes reminders only on eligible routes. These commands do not
grant permanent profile memory or cancel unrelated searches.

With an isolated PostgreSQL test database and the reminder scheduler and notification
changes applied, run `node --import tsx --test test/task-conversation.test.ts test/activity-turn.test.ts`
from `platform/neo-api`. Use captured messages only.

## Private saved requests

In the local WhatsApp Lab a buyer can keep a private request for something nobody is selling yet: it is shown back,
saved only on confirmation (a search that finds nothing offers **Save request**), and can be edited, paused, resumed, marked found or cancelled. Pausing, resuming, marking found and cancelling
are confirmed first. Only a tap on Neo's current button acts. It grants no alert consent. It is not
available on staging or production. See [private product requests](../neo-core/PRIVATE-DEMAND-REQUESTS.md).

A buyer can say it in one sentence, such as “I’m looking for a used iPhone 13 under ₦370k around Tanke. Let me
know when you find one.”, and can pause, change the budget, set quiet hours, limit alerts to weekends or stop looking in the same plain words.

Match alerts for a saved request are a separate, per-request choice with their own consent, given by tapping **Turn on
alerts** after reading what will be sent. No running server offers them yet, so the chat says alerts are not open.
“Track the price” straight after a search with a naira limit offers to save that request; nothing watches one item’s
price. Where alerts are open, they include a matching Neo listing whose price comes down into the budget. See
[price follow-ups](../neo-core/PRIVATE-DEMAND-REQUESTS.md#track-the-price-after-a-search-961-686).
After a shopping search answered with web links, the bare ask offers to save that product, or asks which item; see
[watching after a web search](../neo-core/PRIVATE-DEMAND-REQUESTS.md#watch-the-price-after-a-web-search-686).
STOP silences every request, and consenting again restores none.
For older saved search alerts the final send claim is the cutoff: a STOP saved after it cannot recall that one
attempt, but nothing is sent again, and an unknown result is settled only by WhatsApp's signed delivery receipt, and otherwise stays unknown.
See [turning alerts on](../neo-core/PRIVATE-DEMAND-REQUESTS.md#turning-alerts-on).

## Personal items

In WhatsApp, send “I want to start selling” for private guidance. An uncaptioned photo outside an active task prompts Buy or Sell. When Sell opens the owner sign-in link, upload photos separately on the site. The original chat photo stays out of the listing. For voice notes, type the request instead. Receipts, returns and existing merchant uploads stay in their own workflows. Cancel closes the personal prompt and leaves shopping choices available. The session keeps only the prompt type for this step. Ordinary chat history still applies. No listing or photo transfer is created. A configured owner site can supply a plain sign-in link. Check this in WhatsApp Lab by sending Publish and Cancel, then selecting a result from the earlier search.

For an existing shop owner, “abeg i wan sell product now now” starts a product draft and asks for the name. Without a shop, the same message offers a private listing and opens no shop.

On enabled private routes, “Show my listings” opens your own items in chat. “I’ve sold the phone” opens the owner page when available. Select the item there and review any change. Commands such as “pause it” and “edit this item” open personal controls only on an enabled private Commerce WhatsApp route with a matching owner sign-in. Otherwise they stay in the usual conversation. “I no want again” asks which task to cancel. STOP turns off proactive notifications. If a signed STOP arrives after a newer message, the reply confirms notifications are off only once the opt-out has been applied. Other late messages still cannot change commerce records.

With private saves, a matching route and public links configured, try “Find me a fairly used iPhone 13, 128GB, under 370k around Tanke.” Neo checks up to two pages of twelve candidates and shows one eligible listing with its price and versioned public link. If more candidates remain, Neo says the check was partial. A search never authorizes alerts. “Tell me when you find one” opens a private review. “Can the owner accept 330k?” directs the buyer to the private offer page when available. The owner receives nothing from this message alone.

On staging with personal items and saved requests enabled, either the buyer or owner can ask “Can you deliver it to me?” after accepting a price. For one current delivery-eligible conversation, open the private conversation link and choose **Simulate delivery quote**. If signed out, use the sign-in link first. With multiple accepted conversations, choose one from the inbox. Chat never asks for an address or starts a booking.

On a configured local or test site the question can open a separate test delivery page. The chat never books a courier. “Test delivery status” shows a test booking when available. Only the current booking’s Cancel test delivery button can request cancellation.

“Find me a self-contained apartment around Tanke” checks only the configured public rental catalogue in the same chat. “Save request: apartment, Tanke only, under ₦500k” keeps Tanke as the neighbourhood. Without a catalogue Neo names the area and says it cannot check. With a catalogue, include the rent period to filter by price. Neither path saves a home search or shares contact details. Run `node --import tsx --test test/personal-whatsapp-entry.test.ts` from `platform/neo-api` with a private test database and mock providers.

The backend service in `platform/neo-api/src/commerce/personal-items.ts` uses the verified participant's user ID. It requires no shop or financial onboarding. No customer channel or alert sender is connected by this change.

1. Use `savePersonalItemDraft` to save supplied facts privately. Pass the previous reference and version to update a draft. `readPersonalItem` returns the owner's draft and missing fields.
2. Publication and price changes require complete, separately collected web facts and a one-use server receipt. The trusted web publisher must bind the submission digest, owner, listing, version and action. Never copy chat data or attachments into that form. The tests mock the publisher. No live publisher is connected.
3. Use `reviewPersonalItem` and show the proposed terms before calling `confirmPersonalItem` with the owner's token. A review lasts 15 minutes. A new review or draft edit invalidates the previous one.
4. Publish once. The owner can change the price, pause, resume, withdraw or mark the whole item sold. Each change creates a new version. Resuming preserves the original deadline. Expired, sold and withdrawn items cannot reopen.

Use `getPublicPersonalItem` for a current card. It excludes the owner ID, description, upload IDs and review data. Only eligible product images included in the confirmed listing receive version-specific references. Those references do not grant file access.

Matching relies on #975's staff approval of the exact published version; the server's matching queue is given `isApprovedPublication`. A web receipt alone does not establish approval. For matching and dispatch, follow #959 in one short transaction on every attempt.

1. Take the buyer's canonical participant advisory lock with `withNotificationParticipant` before any row lock.
2. Call `lockCurrentDemand` to lock the buyer's user row and check the current request.
3. Call `lockCurrentPersonalItem(tx, reference, expectedVersion, excludeParticipantId)` with the buyer's canonical user ID. Lock the listing owner, item and eligible media in that order with `NOWAIT`.
4. Call #975's `isApprovedPublication(tx, reference, version)` in the same transaction. Suppress the match if any check is missing, stale or denied. Recheck consent and eligibility. Lock the pair and notification rows last.

On PostgreSQL error `55P03`, roll back and retry the whole transaction. Suspension invalidates previous reviews and versions. A pending deletion request immediately hides the item, even before erasure starts or if final deletion is blocked.

Check with `node --import tsx --test test/personal-items.test.ts` from `platform/neo-api` using a private local `NEO_TEST_POSTGRES_URL` and mock providers.

## Catalogue and inventory

### Problem

A product page is useful only when its seller, publication state, variant, price, and stock are current.

### Neo’s solution

`src/catalog.ts` owns products, variants, public search, seller catalogue reads, publication, and inventory changes.

Discovery returns only published, active, currently available variants. Search facts are backend results, not model knowledge. Every search word must match a product. A delivery day somebody mentioned is saved, but only “today” and “tomorrow” join the search, where they rank results and exclude nothing. “Yesterday” or “by Friday” never joins it, and search does not check delivery dates. `platform/neo-api/test/search-delivery-time.test.ts` checks this.

Inventory uses an append-only ledger. Reservations, releases, dispatches, returns, and manual adjustments record deltas rather than rewriting history.

### Why append-only inventory

If a quantity is simply overwritten, Neo cannot explain why stock changed or compensate safely after cancellation. A ledger preserves cause and actor.

### Changes that arrive together

A seller edit, a checkout, a cancellation and a payment can reach the same stock or order at the same moment. Each one locks the row before it reads the value it will change, and always in this order: payment, order, product, then its variants. Orders with several items lock their stock in one fixed order. A writer that skips the lock can undo another writer's change; one that locks in another order makes deadlocks likely. The fixed order makes them rare, not impossible: Postgres then rolls one writer back completely and nothing is half saved.

### Publication boundary

A seller draft is private work. Publication is a separate action.

```mermaid
stateDiagram-v2
    [*] --> Draft
    Draft --> Review: Required fields and image ready
    Review --> Draft: Edit or keep
    Review --> PublishConfirmation: Publish
    PublishConfirmation --> Published: Confirm current product, price, and stock
    PublishConfirmation --> Draft: Cancel or stale checkpoint
    Published --> Hidden: Hide
    Hidden --> Published: Re-publish after review
```

Adding an image, saving a form, or typing “publish” outside the current confirmation cannot publish.

### Existing-shop import

WhatsApp uses existing shop permissions. A sale request or old signup button grants no merchant role and creates no merchant or store. In the mock WhatsApp Lab, search for black loafers, send “I want to start selling”, then select from the original list. Check that the buyer stays a buyer and the existing owner can still use `View orders`.

An existing owner can use `Connect shop`. The connection path deliberately crosses from WhatsApp into the protected seller workspace because authorization, catalog selection, conflict review, and hundreds of product rows are persistent multi-record work.

```mermaid
flowchart LR
    Entry["Connect shop"] --> OwnerLink["Owner-bound seller link"]
    OwnerLink --> Meta["Meta Embedded Signup"]
    Meta --> Select["Select authorized catalog"]
    Select --> Preview["Zero-write item preview"]
    Preview --> Confirm["Confirm exact preview"]
    Confirm --> Drafts["Create unpublished Neo drafts"]
    Drafts --> Publish["Separate per-product publication review"]
    Meta --> DisconnectReview["Review disconnect"]
    DisconnectReview --> Revoke["Revoke Meta access and purge token"]
```

The server exchanges the Meta authorization code and stores the resulting token encrypted. The browser and WhatsApp transcript never receive that token. Preview classifies ready items, missing-detail reviews, conflicts, and unsupported items without creating products or changing stock. A digest-bound confirmation creates drafts and initial inventory evidence once; it does not publish, enable two-way synchronization, or treat Meta as the post-import authority. Disconnect is independently session-, owner-, merchant-, connection-, state-, and version-bound. Its confirmation revokes the remote authorization before purging the local token and cancelling open previews; if Meta does not confirm revocation, the current connection remains intact for a safe retry.

A forwarded seller text/photo is only draft input. A structured referred product identifies a catalog and retailer item but is not a complete listing; it enters the protected connection path unless Neo already has authorized source data.

### Continuous merchant-system connections

A continuous merchant-system connection is different from the one-time Meta import above. No live adapter exists and no partner integration is planned. Under this contract a connected system keeps authority over its products, variants, inventory, orders, customers, and payment state. Neo stores only bounded projections, external-ID mappings, cursors, freshness, pending confirmations, idempotency mappings, and redacted evidence.

The existing registered seller catalogue, attention, and order reads can receive provider-grounded facts without adding provider-specific conversation tools. Discovery reads synchronized current projections through the normal catalogue search. A projected provider variant is rejected by Neo's native order authority; provider price, stock, customer, connection, and variant must instead be re-read through the exact provider action before confirmation. See [Merchant-system connectors](../MERCHANT_SYSTEM_CONNECTORS.md).

## Selling one personal item

A person without a shop can sign in on the web, prepare an item and send it for staff review. Staff can approve, reject or withdraw approval. The owner then publishes and manages it on the same pages. Sharing is available only with the local public site configured (see Personal item links in local tests). Chat alone cannot publish an item.

`/sell` is served only when all of these hold, and is otherwise the ordinary not-found page:

- `APP_ENV` is `local` or `test`, `MOCK_WHATSAPP_PROVIDER` is on and `AUTH_SESSION_SECRET` is set;
- the composition supplies an owner-session delivery adapter and channel routes, with exactly one enabled Commerce WhatsApp route for that environment;
- that route's tenant belongs to the canonical participant set.

On a private Commerce route with owner sign-in enabled, try “I want to sell my iPhone 13, 128GB, fairly used, for ₦350,000 around Tanke, Ilorin.” Neo shows a private preview. **Save private draft** creates a 30-day draft from the displayed fields. Before consent, the prompt points to the existing messages in this chat. No listing record exists yet. “Fairly used” maps to used, and the area includes the city. You can also start with “I want to sell my phone” and then send “iPhone 13, 128GB, used, ₦350,000”. Each fault you add before saving stays in the preview. If sign-in becomes unavailable before saving, Neo says the draft wasn’t saved.

Try “Actually make it ₦330k”, “It’s 256GB”, “The battery health is 89%” and “There’s a small crack at the back.” Check the updated preview after each message. When photo intake is enabled, select **Add photos** before sending each image. After two uploads, try “Use the second photo as the main picture.” **Review listing** opens the saved item after owner sign-in. Chat never submits for review or publishes. **Cancel listing** asks before discarding a saved draft. Old buttons cannot change a newer revision.

A preview or draft stays open for 30 minutes after Neo last showed it, whatever else the person talks about. Saving the preview, **Cancel listing**, starting another sale or the time limit closes it. Its newest buttons keep working, and typing a button’s exact label does the same as tapping it.

While another step waits for the person, such as a checkout address, the **Compare offers** form or a payment, sale buttons do not act. Neo says that something else is waiting first and that the sale is still open, and the waiting step stays as it was. If that step’s question is still being sent, it normally arrives first and the reason follows. Known limit: if WhatsApp rejects the question’s form, its text version arrives after the reason. When Neo asks which product you mean, before any checkout, sale buttons and their exact labels work as usual. Known limit: if that question has not been sent yet, the sale’s reply can replace it. The product list is kept. The **Compare offers** form takes no typed answer, so there a sale button’s typed label waits too. Everywhere else typed text, including a bare “cancel”, belongs to the waiting step: “cancel” leaves the step without asking, and the sale, any reminder and the cart stay as they were.

Otherwise, a typed change such as “make it 330k”, or a bare “cancel”, goes to the sale after a greeting, small talk or a reminder. It does not once anything else came up, such as a question Neo asked, an answer Neo looked up, a product or home search, a question about where to get something, an order, a saved request, a request for a person, or a list such as **My listings**, because it may belong to that. Using a sale button makes the sale the subject again. If a reminder is also waiting for an answer, a bare “cancel” asks which one. If a saved request is waiting for details, using the buttons of a sale that was already open leaves it waiting. Starting a new sale ends that unfinished request, and the person has to send it again. A message Neo removes because it may hold a password or PIN changes nothing, so the sale keeps waiting for the same answer. A photo or a bare “yes” answers the sale only straight after it was shown, never after the question about which one to cancel. Known limit: after an out-of-date notice, the next photo can still join a draft that was waiting for one. Check this with `test/open-sale-interruption.test.ts`.

While a preview or draft is open, the site's entry page never takes its place. A message that starts another item, such as “I want to sell my laptop”, replaces it. Known bug: “I want to sell it for 345k” does too, as a new item named “it”. A message that Neo's sale code can't read as a detail, such as “Actually, I would take 345k for it”, “Actually, I want to sell it for 345k” or “Correction: 345k”, is understood like any other message, and the item stays open with its buttons working. Known limit: Neo doesn't change the item from such a message. Send the detail as “Price 345k”. If Neo has asked a question since, or something else came up, tap a button on the item first, as described above. After Neo has answered “I want to sell” and before there is an item, those messages still get the link to enter the details on the site.

With a saved draft and nothing else in progress, “Hello” gets a plain greeting and never a prompt to add shop products.

After “I want to sell my phone”, send “iPhone 12, used, 250000, Tanke”. Neo links back to owner sign-in for review. The chat leaves any existing web draft unchanged. Tap **Cancel listing** or type “Cancel listing” to close only the chat prompt. Each button belongs to that chat and prompt for up to 30 minutes. To check the overlap, start a reminder review before selling and type “Cancel”. Neo asks which to close. **Cancel review** discards the pending reminder review, while **Cancel listing** leaves it available through “Show pending reminders”. Neither deletes a web draft.
Try “iPhone 12, tokunbo, 250k” or “used 3 bedroom furniture set, 80k” during the prompt. Both lead to private review. A year in a greeting or spending on data or airtime, like “I used 5000 naira for data yesterday”, should not trigger the seller reply. If Neo has no other answer to that change of subject, it asks what you need help with now. It does not repeat your item details.

In a loopback WhatsApp Lab test, pass a mock delivery adapter through `startWhatsAppLab({ ownerSession: { delivery } })`. Send “I want to sell my iPhone 13 for ₦350k.” The matching Commerce route offers only the ordinary `/sell` address. Sign in separately and enter the public details again. No chat text, photos, codes or account identifiers travel in the link. Without the adapter the Lab keeps the private preparation prompt. Verify with `test/owner-handoff.test.ts`.

The ordinary dev server supplies no composition, so `/sell` is absent there, in staging and in production. There is no real code delivery.

The person enters a WhatsApp number, then a 6-digit code. Signing in uses the existing Neo account and creates no account, shop, seller role or Homes participant. `src/commerce/owner-session.ts` owns the rules:

| Case | Result |
| --- | --- |
| Number with no eligible account (unknown, suspended, with an open deletion request or erased) | The same code page and limits as an eligible number. No code is delivered. |
| Second code within 60 seconds, or a sixth within 15 minutes | Refused; try again later. |
| Wrong, old, used or expired code (10 minutes), a sixth attempt, or a deletion request filed after the code was sent | One common "that code did not work" answer. |
| Cross-site, unsigned, repeated, unknown or oversized form fields | Refused before anything changes. |

#### Confirming sign-in through WhatsApp

Open staging sends no sign-in code, because any browser could ask for one and each would cost money. `/sell` and `/interest` there work like this (`src/commerce/whatsapp-sign-in.ts`):

1. The person enters their number. Nothing is sent. The page sets a browser cookie and offers a signed WhatsApp message valid for 10 minutes. Starting again in the same browser for the same number and destination keeps an unsent draft until its original expiry. After a link is issued, a new request is available after the one-minute cooldown. Opening another browser cannot use up the number’s allowance or replace an issued link.
2. The person sends it from that number. Only a matching direct message can issue a link. Selling and buying share a one-minute cooldown and five issues per 15 minutes. Neo replies once with a link that lasts up to 5 minutes. The message and the reply are not stored in chat.
3. The person opens the link in the same browser and presses **Sign in**. It needs both the cookie and the link, so a forwarded link does nothing. Opening the link alone signs nobody in.

A number with no eligible account, a forwarded message, another sender or an older attempt gets no reply. A first-time person sends Neo “hello” first. `PUBLIC_WHATSAPP_PHONE_NUMBER` must be the staging number; without it these pages stay off on open staging. Staging with a tester list keeps the code sign-in.

A session lasts 12 hours, in a cookie limited to `/sell`. It ends on sign-out, on a new sign-in in the same browser, when the account's phone number or state changes and when the account is erased. It is also refused while a deletion request is open. It grants nothing in Homes or the seller pages, and their sessions grant nothing here.

Erasure deletes both the codes and the sessions (migration 198). The identity purge removes expired codes after one day and expired sessions after seven.

### Preparing and reviewing an item

The signed-in `/sell` page lists the person's web items and adds new ones. The personal item service stores the draft. Chat cannot edit drafts started on the website. A draft saved with consent in chat can be finished on the website after sign-in.

**Listings in chat.** `whatsapp/neo-commerce/src/listing-view.ts` answers whole messages such as “Show my listings” with the sender's own drafts and listings: a native list, then one record with what is saved, its review state, what is still missing and, for a web draft, its page. Opening a listing re-checks ownership on every tap or typed “listing 2”, and hides sold, withdrawn and lapsed drafts. A number stays with its item: it is assigned by when the item was first saved, counting hidden ones, so adding or removing an item never renumbers another. Names are shortened until the message fits, the row titles also work as typed replies, and faults are always shown as a list, “none” or still needed. Opening My listings or a listing ends the previous draft’s photo and edit prompts. It leaves the saved draft unchanged. Type the full row title starting with “Listing” to select it. An unrelated numbered message stays in the conversation. Expired controls cannot change a draft. Sign-in returns the owner to the selected item if the link is still valid. Run `node --import tsx --test --test-concurrency=1 test/chat-photo.test.ts test/listing-view.test.ts` against isolated PostgreSQL. The signed test uses mock storage and delivery. It checks that photo downloads start only after a request, then opens the draft by tap and text. If the save rolls back, a separate cleanup reservation covers the uploaded file.

**Change a saved price.** After “Show me my listings”, select a listing if several are shown. For a private draft saved in chat, say “Please make the price 370k.” Check the listing number, item and old and new prices, then tap or type “Confirm price” or “Keep old price”. Nothing is published. A new turn on another topic, a changed draft or a 15-minute timeout invalidates the review. Open My listings again to check the saved price. The signed chat-photo test covers owner checks, stale buttons and multiple drafts. A tapped button ID that happens to look like a card number is kept, because `ACTION_ID` in `whatsapp-provider.ts` lists its exact shape. That is the only thing the list changes: what is hidden everywhere else, such as card digits written in groups, stays the same. Add every new kind of button ID to that list.

**Change an item in your own words.** While an item is for sale here and not listed yet, the planner sees it in `openItems` and can answer
with the purpose `change_sale`. Its `saleChange` holds only what should be different: name, full new price, condition, storage, battery,
area, or the whole list of faults. No word list reads these values. Code checks each one (`saleDetails` in `private-sale.ts`), shows the old
and new details and asks.

- **Not saved yet:** Neo shows “Price: ₦350,000.00 to ₦330,000.00” and the whole item, and offers “Save private draft” again. Until then the
  value is kept in the chat session, for that message, and in the text of Neo's reply. If the fault list makes that reply too long for
  buttons, it is sent as text and the person types one of the choices.
- **Saved private draft:** it goes through the same review as a typed price, with the same owner, number, version and 15-minute checks. A
  price alone keeps “Confirm price” and “Keep old price”; anything else gets “Confirm change” and “Keep old details”. A plain yes or no
  counts only as the very next message.
- **Which item:** only the one the planner names in `openItem`. `openItems` tells it which saved draft is open in this chat: the one opened
  last, or else the one saved last. If it names none, nothing changes and Neo asks which one. If it names a saved draft that is not the open
  one, Neo asks the person to open it first. When the open one has been listed or removed, no other draft counts as open.
- **An item that is not there:** if the planner names an item that was not among the ones for sale this turn, or says it is `not_listed`, Neo
  says it couldn't find it and changes nothing. The drafts are read again after the planner answers, so an item listed or discarded in the
  meantime is refused too. No other item takes the change, and a review that was waiting is closed.
- **No usable value:** Neo says nothing changed and shows the item as it is. If only part can be used, it shows that part and names the rest.

While an item is for sale, a written reply that says it was changed is replaced with a fixed “I haven’t changed anything” (`claimsSaleChange`).
This covers replies to messages and to photo captions. The reply has to be about the item: its name, its listing, its price or another detail.
Answers about anything else are sent as written.

Known limits: the planner can misread a message or miss a change, so the old and new values are always shown. The reply check reads the
wording of Neo's reply, so it misses an indirect claim, such as “330 it is” or “I applied the discount”. It can also replace an answer that says it changed a price or
listing in some other text. Wordings that code already read, such as “Price 330k” right after saving, still change that private
draft at once. An item not saved before it expires has to be described again. Web drafts are changed on the website. To check: run
`node --import tsx --test test/sale-change.test.ts test/sale-change-signed.test.ts` from `platform/neo-api` against isolated PostgreSQL, one file at a
time. The second sends signed callbacks through both planners. Both give the model's answer themselves, so they do not measure how well a model understands people.

| Step | Rule |
| --- | --- |
| New item | The form carries a server-issued key. Sending it again returns the same draft; sending it with other details is refused. |
| Faults | One per step, up to 20. |
| Private description | Added up to 400 characters at a time, 2000 in all. A repeat is ignored; a gap, a changed repeat or overflow is refused. |
| Photos | One binary JPEG, PNG or WebP per request, up to 5 MB and 16 million pixels, ten per item. Only where the composition supplies a decoder. |
| Removing a photo | The photo leaves the draft. Its original and processed copy stay stored until account erasure. An item keeps at most 30 photos in all, removed ones included. |
| Review | The owner sends the saved content. Without photos they must choose to continue without them. Every saved edit starts a new revision: it drops a pending request and ends any earlier approval, even if the edit is later undone. |

**Drafts saved from chat.** `src/commerce/chat-item-draft.ts` creates a private web draft from structured fields the owner confirmed in chat: name, condition, area, price, quantity, offers, handover, days, faults, model, variant, size, storage and battery. Chat text, descriptions and anything else are refused, and it never asks for review or publishes. Save only after explicit consent; the consent's id makes a repeated tap save once. Every change, including a photo, moves the draft's version, and an old version changes nothing. Chat can read, correct, reorder photos in and discard only drafts it created. A discarded draft is marked withdrawn and stays private until erasure; an unsent draft lapses after 30 days.

**Faults are an answer, not a default.** A draft, whether started in chat or on the web, has no fault list until the owner gives one, replies “No faults” in chat or presses “No faults” on the page. Chat then shows “Faults: none” and stops asking, the draft page shows “Not answered” with a “No faults” button, listings show it as still needed, and staff review is refused until it is answered. Removing the last fault makes it unanswered again. On the page, “No faults” is refused while faults are listed. Records already saved with an empty list are left as answered, including older web items that received it by default.

**Finishing a draft on the web.** A draft's page has an “Item details” form filled with what is saved. Anything never answered starts empty and can be saved that way: only the name is required, an emptied box removes that detail, and staff review still needs the complete set. Opening `/sell/items/<reference>` while signed out remembers only that reference for ten minutes and returns there after sign-in; another account sees “That item is not available”, and the remembered item is cleared. After a chat draft's 30 days its owner cannot open, list or change it, including from a form already on screen. Check with `node --import tsx --test test/chat-item-draft.test.ts test/owner-publication.test.ts`.

`/admin/personal-items` lists up to 50 waiting reviews, oldest first, and the approvals in force, newest first, 20 to a page. It shows only what buyers would see and leaves out stale, expired or superseded reviews. A reviewer needs an active super admin session and an unexpired, unrevoked row in `personal_review_grants` for the item's tenant. Nothing grants one automatically: a super admin gives it at `/admin/personal-items/access` to an existing super admin for 8 hours, or removes it, and both are audited. On staging only, one account named in the deployment settings may instead review at `/sell/review`, without an admin role, using an operator-given grant and a `/sell` sign-in verified after that grant and within the last hour ([Runbook](../RUNBOOK.md)). Nobody reviews their own item. The reviewer and the owner must both be active with no erasure under way; this is checked for the queue, each photo and each decision, and again under the decision's locks. Every approval, rejection and withdrawal that a staff member makes writes an audit log entry that keeps the earlier reviewer. Suspending an owner revokes approvals automatically: that changes the state of the review and records no staff decision entry. When two staff members review each other's items at the same moment, one is told to retry.

### Publication needs a current approval

`src/commerce/publication-approval.ts` is checked by the item service itself, so a direct service call cannot skip it. Publish, price change and resume need the newest review request to be an unexpired approval of the current revision, under the current policy, of exactly those facts and photos; the check binds it to the new version. An older approval never stands in for a newer request that is pending, rejected, expired or withdrawn, so a resume while a price is unapproved needs that price discarded or a new review. A live version also disappears when any later review is withdrawn. A staff withdrawal also withdraws every other approval and waiting request for that item. Public reads, photo references and `lockCurrentPersonalItem` (matching and dispatch) return nothing without that binding. `isApprovedPublication(tx, reference, version)` answers the same question for a caller already holding the item lock; contention raises `55P03` and the whole transaction must retry.

An approval lasts 90 days. A paused item keeps it, and an unchanged confirmed resume binds it again. Withdrawing approval or its expiry hides the item. Suspending the owner pauses published items and withdraws every approval: coming back needs a new review and a confirmed resume.

The plan asked for the check to be injected into the item service. It is a separate module imported directly instead, so there is no cycle and no caller can supply a weaker check.

### Publishing and managing

Every change is put up first and then confirmed or cancelled. Nothing changes on the first click.

| Action | From | Needs | Result |
| --- | --- | --- | --- |
| Review and publish | Draft | A current approval and a draft less than 30 days old | Listed for the chosen number of days; Neo may match it with buyers. |
| Pause, Resume | Published, paused | Resume needs a current approval | Hidden, or shown again. The expiry date does not move. |
| Mark as sold, Withdraw | Published, paused | Nothing more | Closed for good. |
| Change price | Published, paused | Staff approval of the new price, then the owner's confirmation | Until both, buyers keep the old price. **Discard new price** drops the unconfirmed one. |

The confirmation page shows what buyers would see, the approved photos and the expiry date, with **Publish** (or the action's name), **Cancel** and a link back to edit. It lasts 15 minutes. It stops working if the item, its photos, its approval or the proposed price changes. For publish and price changes the server issues the single-use receipt itself, only after approval, tied to the owner, item, version and exact facts.

The answer is stored in `personal_web_decisions` in the same transaction as the change, keyed by a digest of the confirmation token; the token itself is not stored there. Sending the same answer again, also after a restart, returns the stored result and changes nothing. When Publish and Cancel arrive together, one wins and both requests report it. A failed write leaves the item as it was. Cancelling is audited as `personal_item.cancelled`.

A published item hidden by a withdrawn or expired approval shows again only after a new staff approval, a pause and a resume. The page says so.

Only the price of a listed item can change. The proposed price is held in `personal_web_submissions.proposed_price_kobo` (migration 207), classified as sensitive in the data registry until it is published, and erased with the submission. While it waits, the staff queue shows the request with the published price beside it, and keeps the approval behind the published or paused listing so it can still be withdrawn. A paused listing does not resume after that withdrawal, even once the price is discarded, and no earlier approval takes its place.

With a matching local public site, the `links` flag enables an unticked choice at publication to let a shared link say for a limited time that the item sold or expired. It is off by default. This choice is separate from sharing. With a matching local public site and links enabled, the owner can choose **Share** on an approved, published item and then **Copy link**. Each click checks the signed-in owner and current listing again. The copied address contains only the public alias and version. Neo cannot recall copies already shared.

For an approved photo, choose **Prepare card** and check the preview or open **Card details**. **Download card** saves the picture. **Share card** appears on browsers that support file sharing. The card shows the first approved photo, advertised date, price, condition, area, faults and a link to that version. If the photo cannot load or the text will not fit, use **Copy link**. Leaving the page clears the preview. A changed or expired listing cannot be downloaded from an old preview.

### Personal item links in local tests

Confirming an independently approved publication issues a random link. Opening it does not save a request, grant permission or contact anyone. The stable link follows approved price changes and resumes. A link to a particular version shows a change notice instead of a different price. A pause hides the listing. Withdrawal, a withdrawn approval or a deletion request revokes the link.

Only an explicit choice at publication permits a sold or expired notice. That notice shows no item details and lasts at most seven days, subject to continuing approval. Open pages recheck at the earlier cutoff using elapsed time, even if the device clock is wrong. The page shows no contact, chat, raw description or upload reference. On a current listing, **Ask to connect** opens separate buyer sign-in only when the local interest service is configured for this site and tenant. Only the public alias and version travel in the link. Opening it does not contact the owner. Changed, sold and expired pages omit the link. With the same local setup, sold and expired notices offer **Find another**. Buyers sign in separately and enter a new item, condition, area and maximum price in whole naira. Nothing carries over from the listing. **Discard** cancels the draft. **Confirm** saves a private request with alerts off. Repeating a request leaves the original and its alert settings alone. General publication remains off.

### Photos and the decoder

`src/commerce/personal-image-processor.ts` uses `sharp` 0.35.6 (pinned; libvips 8.18.8). It blocks every libvips loader except JPEG, PNG and WebP for the whole process, refuses animated, damaged and oversized images, applies orientation and writes a copy without EXIF, XMP or colour profile. The original upload is kept privately and can never be published.

No application entry builds this decoder: only the test composition does. `sharp` is Apache-2.0, and its prebuilt libvips packages are LGPL-3.0-or-later. Licence and redistribution review, with notices retained, is required before any external delivery or production use.

If `sharp` or its native library cannot load, every photo is refused and nothing is stored; the server still starts and text-only items still work.

Before a photo is written, `personal_web_upload_intents` records its storage key in its own committed transaction. The upload removes the record as it commits. A failed second write or a rollback removes the objects at once. If that removal fails, the dev server retries while photos are composed, with a growing delay; if the process stops, the retry starts after 15 minutes. Account erasure removes anything still recorded. A committed upload is never removed by this cleanup.

Not built: cleanup of abandoned drafts after their 30 days, and a limit on drafts per person.

### Before real code delivery

Mock delivery is not evidence that `/sell` is safe to open to real numbers. Each of these is unmet and needs its own review first:

| Gate | What is missing |
| --- | --- |
| Response timing | An eligible number waits for delivery and others do not, so timing can reveal an account. Delivery must be queued outside the request, with comparable timing for both. |
| Throttling | Limits are per number only. Add limits per source and in total, to bound message cost and the rows a flood across many numbers creates. |
| Sibling-domain cookies | Another host under the same parent domain can plant a cookie with these names. Bind or prefix the cookies (`__Host-` requires `Path=/`) or control every sibling host, and test a planted nonce and session. |
| Failure visibility | A failed delivery is silently discarded. Record it without the number or code, alert on it and define retries, while keeping the page answer unchanged. |

## Discovery and offer selection

A normal successful search sends one current Meta product list with the best three to five matches. An explicit request for more options, comparison, or filters may open the signed buyer checkout Flow.

Before checkout, offers may span sellers. Selecting one offer locks the later cart to one store. This avoids pretending that unrelated sellers share one fulfilment and payment contract.

Unsafe or unavailable product images fall back to the Neo placeholder. Image availability never changes price, stock, or selection authority.

### After someone picks a product

A picked product stays picked until the person asks for something else. The decision comes from the plan, not from the words:

- A plan that names a product, colour, size or price starts a new search. If nothing matches, Neo says so for that product.
- A plan that names none of these does not search the catalogue at all. "Ok thanks" keeps the pick, even when an item in stock is called "OK Thanks Mug".
  Neo says which product is still chosen and asks whether to go on or look for something else.
- A message that is only a position picks again from the same list: "2", "option 1" or "the first one, please". A sentence that
  mentions one, such as "was the first one I bought refunded?", keeps the pick, and Neo says which number would switch.
  A position only the planner supplies never switches the pick.
- "That one" means the pick. Neo looks it up again, so its price and stock are current.
- Typing "add it to my cart" does not fill a cart. Neo explains how to add the chosen product. "Continue checkout" opens checkout with it where checkout is switched on.

The offline rule planner has no model to name a product. There, a request such as "find black shoes" counts as naming one, and a
bare "black shoes" after a pick gets the question instead. That rule is not used with a live model.

Two limits remain. A live plan that wrongly names a product still starts a search. An outside shop's offer is not kept this way.

Test: `platform/neo-api/test/selection-follow-up.test.ts`. It uses scripted plans, so it does not measure a live model.

### Hybrid supply fallback

Native sellers remain the default. When the current native catalogue has no result, an explicitly enabled and reviewed external adapter may return a high-confidence, time-bounded listing. The buyer sees the provider name, price, freshness, and any available delivery estimate as provider information—not Neo inventory.

```mermaid
flowchart LR
    Query["Buyer request"] --> Native["Current Neo catalogue"]
    Native -->|"In stock"| NeoCheckout["Normal Neo checkout"]
    Native -->|"No current match"| External["Reviewed external adapter"]
    External --> Ledger["Demand and provider-search ledger"]
    Ledger --> Handoff["Transparent provider checkout link"]
```

An external selection never creates a Neo cart, order, payment, reservation, shipment, or delivery promise. The handoff URL is generated from a fresh persisted offer, accepts only its approved HTTPS provider host, records the click, and expires with the offer. The default configuration has no live external adapter. The current external-supplier adapter is a non-networked fixture only; see [Hybrid supply routing](../NEO_HYBRID_SUPPLY_ROUTING.md) for the controls and approval gate.

## Adding an outside shop's item to a cart

Neo has no cart or checkout at Jumia or any other shop. When a chat that named another shop (Jumia, Konga, Jiji,
Temu, AliExpress, Amazon or SHEIN) asks to add the item to a cart, `outside-shop-turn.ts` answers from the last
24 hours of that person's own chat, without a model or a catalogue search:

- nothing has been added to any cart;
- what they asked for, quoted, with any price limit, and that Neo has the photo they sent, if this message did not end it;
- the last step they can do on the shop's site, with the quantity they gave. One Jumia address ending `.html` is
  passed on as the item page; category and search pages are not.
- for footwear with no size given, a list of sizes 38 to 45. A tap, or a typed “size 43”, is answered with the size
  and quantity to choose. Sizes are not checked against stock.

The search is used only while it is still the topic. A later message naming something the search does not
have, or a new photo, ends it; delivery questions and remarks about “it” do not. When unsure, the usual replies answer.
A typed size counts only while Neo's size question is its last message, and a question about a cart is not a request.

It only reads. A tap from another person or from an older request does nothing. A request that says “Neo”, a
forwarded message and a chat that named no other shop are left to the usual replies. No price or stock watch exists,
so none is offered.

The quantity is repeated back, whether it was said as “add two”, “quantity 2” or “two pairs”.

Neo also cannot watch a price at another shop. “Track the price” or “tell me when it gets cheaper” after such a search
is answered with that: nothing is tracked and no alert will be sent, followed by where to check it. Alone, the request
must open the message, so a new search that mentions tracking still searches; asked together with a cart request, both
are answered. A request naming another item, order tracking and stopping Neo's own alerts are left to their owners.

The same request straight after a search on Neo that named no shop is answered too: a search is not price-watched, so
nothing is tracked and no alert will be sent. Price-drop alerts for items saved on Neo are unchanged.
The exception is a search answered with web links, which offers a
[saved request](../neo-core/PRIVATE-DEMAND-REQUESTS.md#watch-the-price-after-a-web-search-686) for Neo listings instead.
Searches that start with “I need” or “show me” count too. Delivery, shipping and payment prices are not treated as
item price watches.

Straight after the cart reply, “x2”, “two please” or “make it 2” sets the quantity and keeps a size already chosen.
“43 please” answers the size question. Model names such as “Poco X6” and phrases such as “black one please” are not
counts. An item price asked together with its delivery fee is still answered.

While the cart reply is Neo's last message, naming the item again (“The black sneakers?”, “those ones”) gets the same
reply with the search, photo, quantity and size choices kept. The words must already be in that search or Neo's answer
to it; a colour or fit Neo never saw is repeated back for the person to check. Delivery and order words are left alone.

When the search answer held two to ten Jumia item pages and none is chosen, the reply numbers them and offers them as
choices. A tap, or “the second one” when all the pages came in one message, returns that one page with the quantity
kept, and then the size list for footwear. Nothing is added to a cart.

A new search, another item or a new photo retires the earlier item and size choices and follow-ups. A button ID counts
only when tapped, never when typed. A photo sent before a search counts for it only if the search points at it.

An earlier photo is used again in two cases only, and always for the same person, business and number, until 30 minutes after it was sent:

- they tap a button under it, such as **Find similar**;
- they type one short request and nothing else, such as “shoes like this on Jumia”, “how much is this” or “find similar ones”.
  `shopping-photo-reference.ts` holds that rule. Every word has to be on its short lists of request, describing
  and item words, and none of those can turn a photo down, so “never find shoes like this” or “buy different from my photo” is not a request. An item
  that is not listed counts as other words too, and they send the photo again. To support another item, add its word to `ITEMS`.

**Any other message ends the photo**, whatever it says, a caption on another photo, video or file included. Examples: “I do not want that used”, “use my photo? no, use my description”, “any cheaper
ones?”, a reminder, STOP, “listing: …”, or a button's label typed instead of tapped, such as “Identify item”. The photo is not downloaded, its reference is removed in the same transaction as the reply (`forgetPhoto`), and its old buttons stop
working. Nothing has to recognise a refusal. The cost is that “any cheaper ones?” or “do they have it in red” no longer looks at the photo,
and they have to send it again. “Find similar ones” does look at it. One exception: a typed cart reply that is a single
request, item, size, count or position, with only known cart words and the searched item, such as “please add two to my cart” or “the black
sneakers?”, keeps the photo for the next short request. “Please add two to my cart. How much is delivery?” ends it.

Of the button taps, a size or item tap keeps the photo and an out-of-date button changes nothing. **Find similar** and **Identify item** look at the
photo once and then end it. **Sell this** ends it.

No planner decides this. `shown_photo`, which let the planner pick the photo from the meaning (#1097), is switched off in
`commerce-conversation.ts`, because it could read a refusal as a request. #1121 holds the work on asking first, for when it is taken up again.
The planner also never gets the shopping photo's ID or link, on any message, including one it reads early for a rental follow-up. This is about the photo
a customer sends while shopping. A shop owner's unfinished listing is separate: the usual planner can still get its image path, and Native does not.

A short request works only while private turns are on, for a request that goes to the assistant, which gets the photo with it. If the photo
can't be downloaded, the words are answered alone and the photo can be tried again until it expires.
A caption sent with a photo is answered with that photo, as before; this rule is about earlier photos only.
To check this, run `test/shopping-photo-privacy.test.ts`, `test/shopping-photo-reference.test.ts` and `test/shopping-photo-route.test.ts`.

The router registers it through `outsideShopIntent` and `outsideShopTurn`. To check it, send “Find black shoes on
Jumia” and then “Please add two to my cart” on a test number, or run `test/outside-shop-turn.test.ts`.

## Cart and checkout

### Problem

Cart review, address entry, delivery quote, order creation, and payment are distinct steps. Combining them makes a data-entry response accidentally authorize an order.

### Neo’s solution

Neo maintains a buyer-owned, versioned, one-store cart. One `Checkout` CTA opens a single native Flow for address, a fresh delivery quote, payment method, and review. Known delivery details and preferences are prefilled from the buyer's latest confirmed checkout. Returning to WhatsApp renders the full summary with `Pay Now`, `Edit Checkout`, and `Cancel`.

```mermaid
flowchart LR
    Search --> Offer["Select offer"]
    Offer --> Cart["One-store cart"]
    Cart --> Checkout["One Checkout Flow"]
    Checkout --> Address["Address"]
    Address --> Quote["Fresh delivery quote"]
    Quote --> Method["Payment method"]
    Method --> Review["Review in WhatsApp"]
    Review --> Confirm["Pay Now"]
    Confirm --> Pending["Payment-pending order"]
```

Completing a Flow stages reviewed data. It does not confirm payment or the order.

### Final revalidation

Before creating the pending checkout, Neo re-reads:

- buyer and cart ownership;
- store and merchant status;
- product publication;
- variant price and stock;
- cart version and quantities;
- address integrity;
- delivery provider, fee, service, expiry, and quote binding;
- payment method support.

A changed fact invalidates the old review and produces a fresh one.

## Order state

The order lifecycle is explicit because payment, seller fulfilment, delivery, cancellation, and refunds have different legal transitions.

```mermaid
stateDiagram-v2
    [*] --> PaymentPending
    PaymentPending --> Paid: Verified provider payment
    PaymentPending --> Cancelled: Eligible buyer cancellation or expiry
    Paid --> Accepted: Seller confirmation
    Accepted --> Preparing
    Preparing --> ReadyForDispatch
    ReadyForDispatch --> Dispatched: Confirmed handoff
    Dispatched --> InTransit: Courier evidence
    InTransit --> Delivered: Courier evidence
    Delivered --> Completed: Completion policy
    Paid --> RefundRequested: Eligible request
    Delivered --> Disputed: Return or dispute
    RefundRequested --> Refunded: Verified provider and ledger evidence
```

Exact statuses in code remain the authority. The diagram emphasizes the main safe path rather than every recovery edge.

## Payment

### Problem

A screenshot, user statement, or provider “success” string is not enough to prove payment.

### Neo’s solution

`src/payments.ts` owns payment initiation, receipt evidence, signed callback processing, manual reconciliation, and refund provider contracts.

Provider confirmation must match:

- provider reference;
- allowed status;
- integer minor-unit amount;
- currency;
- order ID;
- order reference.

Uploaded payment evidence is private review material. It never confirms payment by itself.

When someone asks what Neo can do, it lists paying in WhatsApp only while the payment provider is certified and checkout is open to
them. The messages inside checkout do not read the certification; the payment itself is stopped by it. Asked to confirm a payment that was not made, it answers "No" and changes nothing.

The buyer receives `Payment confirmed` only after the provider evidence passes. The order is then confirmed and an order-bound tracking action is shown.

### Idempotency

Payment initialization uses a stable key tied to the order and attempt. Duplicate callbacks converge on one event and one legal state.

An order has one open checkout. Two requests at the same moment get the same one, and only a failed or expired one can be replaced.

The web order form has a key that is new on every page. The same form sent twice, by a second tap or a reload, makes one order and shows its payment again, also when it took the last item. If the provider refuses one of two taps, that tap waits for the other one, for 30 seconds at most. When neither gets a payment, a new order is cancelled. An order that had a payment before is kept, and the buyer can try again for the same order. The order is shown only under its own store. If that order is already paid or cancelled, the buyer is told so and gets a new form. A changed form or a newly opened page makes another order.

A payment request that waits in the queue is saved before the provider is asked. If the provider made the payment but its answer was lost, a later signed success still counts: it is matched by the key of that one request, and only once a worker has tried it. Flutterwave gets that key with dashes instead of colons, and its events do not name the order. So its late success must also carry the exact amount and currency. The amount must be written as a plain number of naira, such as `10000`, `10000.50` or `"10000.50"`. Nothing is rounded or converted: a part of a kobo, an exponent, a list or any other form is refused. A refused confirmation leaves the payment pending. Staff can see and replay failed events only if they reached the inbox. Some invalid currencies are rejected before storage, so staff cannot see or replay those events. A web payment that is not queued has no saved request, so a success after a lost answer is refused.

An order can be paid or cancelled while the provider is asked for its link. The buyer then gets no link for it. The provider's reference is kept, so money sent to it can be traced. `test/double-payment.test.ts` covers these rules.

A buyer can still pay an old link at the provider. If the order is unpaid, that money pays it. If another payment already paid the order, the new one is an extra payment: it is recorded as confirmed and booked as owed to the buyer, never to the seller, and the order does not change. Operations sees a critical alert under Refunds and chargebacks and decides on the refund, and the buyer is told once that the extra money is held and being checked. Nothing is refunded automatically. A refund or chargeback of an extra payment does not touch the order or the seller's payout.

Four cases need a person or have to wait:

- **The order was marked paid by hand.** If the provider then confirms another payment, that one may be the buyer's only real payment. Operations is asked to check the first payment before any refund, and the buyer is not told. If the provider confirms the first payment later, the check closes, the other payment becomes an ordinary extra payment, and the buyer is told.
- **One link was charged twice.** The provider usually names only the link in a refund or chargeback, not the charge. So one that Neo did not send, and that does not name the order's own transaction, is recorded and given to operations under Refunds and chargebacks. It does not change the order, but no payout of this payment can be asked for or sent until they choose:
  - *Count it against the order*: it was about the order's own charge. It then takes effect in the normal way.
  - *Leave the order as it is*: it was about the second charge, or is already counted. If the chargeback had opened before Neo knew of the second charge, the order and the payout return to what they were.

  Each refund or chargeback has one open question. If its result arrives before the answer, a new question replaces it, and an answer from a page that still shows the old one is refused. Later news follows the last answer, but operations is asked again when the provider then names the other charge. A chargeback that is won needs no choice, unless operations have not answered yet about an earlier loss in the same case. When a chargeback ended and opened again before the answer, *Count it against the order* counts everything from its first loss. *Close this alert* only ends the notice about the second charge itself; later refunds and chargebacks are still asked about.
- **A refund or chargeback arrives before its payment.** It is recorded and changes nothing. When the payment is confirmed, it is applied. The buyer is told only about the part that Neo still holds, and hears nothing extra when all of it already went back.
- **The payment was refunded by an earlier version before it was confirmed.** Nothing is held, and operations is asked to have the records checked.

A refund that Neo sent is counted once, whether Neo learns the result from the provider's answer, from a poll or from the provider's event. The provider sends one event for each refund, so an event without a reference that Neo knows belongs to a refund that still waits for its event. Another refund of the same payment counts with its own event. A refund that fails first and then succeeds keeps the split that operations chose, if that still fits.

Just before Neo sends a refund, it checks again what is left of the payment:

- **A chargeback on the payment is open, or a question about it, or an amount that Neo could not count.** The refund waits, and Refunds and chargebacks shows why. Neo looks again every 15 minutes. The same alerts hold the seller's payout, also when nothing of the payment was lost yet.
- **Neo cannot send it at this moment,** for example because the provider does not show its balance or answers that there are too many requests. Nothing reached the buyer, so Neo tries again every 15 minutes for two hours.
- **It repeats a refund that failed, and that one succeeded after all.** Neo does not send the repeat, and operations get a critical alert.
- **Less is left than the refund.** Neo does not send it. The same goes for too little balance, refunds that are switched off, a request that the provider refuses, and two hours without a chance to send it. The refund ends as failed, what it held is given back, and operations get a critical alert. Operations can then ask for the same or another amount again.

Neo asks the provider for one refund only once. When the answer is a clear refusal (a 4xx status other than 408, 409 and 429), no refund was made. After every other failure, such as a 5xx status, a time-out, a lost connection or a worker that stopped during the call, the provider may have made the refund. Neo then never sends it again. The refund stays open, keeps its hold, and operations get the critical alert `refund_outcome_unknown`, which closes by itself when the result is known.

Paystack can be searched: for one day Neo looks every 15 minutes for a refund with its own note, the same amount and the same currency, and takes over the result. A refund that is not in the list may still exist, so Neo does not conclude anything from that. Flutterwave's version 3 documentation promises neither a search by our note nor protection against a second refund, so there Neo waits for the provider's event. If no result comes, a person must check with the provider.

If a chargeback takes money while a refund is already at the provider, Neo records all that the buyer got. The part that was too much is not taken from the seller. It is shown as owed by the buyer, and operations get the critical alert `refund_exceeded_payment`.

An error of Neo's own database does not end a refund. Before the call, Neo sends the refund later. From the call on, it only looks for the refund. If the error cannot be saved, the next run of the worker decides from what is stored. When that goes on for two hours, operations get the critical alert `refund_stuck`, and a developer must look at it.

Once an hour, and when the worker starts, Neo takes up at most five old refunds that an earlier version left without a result and without an alert. One that was certainly never sent ends as failed, with an alert, and operations can repeat it. Any other may have been sent, so Neo looks for it like for a new one and never sends it. A refund that ended, also as failed, is no finding for the scan of operations, so the scan does not hold back a repeat. The scan only reports by default (`shadow`). Its schedule runs only when `OPERATIONS_SCAN_MODE` is set to `shadow` or `blocking`.

A search holds no lock on the payment and takes at most ten seconds, so events and operations go on meanwhile. If the refund changed during the search, that change stays.

A chargeback that is lost for a part of the amount takes only that part. When nothing else is open on the payment, the order goes back to the status it had before the chargeback, and the seller's payout becomes the recorded share that is left. If a refund by Neo was still running then, this happens when that refund fails. A chargeback that ends after all of the payment already went back gives back its reserve and changes nothing else. If it was lost, operations also get the alert `payment_adjustment_conflict`. The reserve of a loss that Neo could not count ends when the rest of the payment goes back another way. The usual checks before a payout still apply. The order stays disputed while another chargeback, a refund, a return case or a question to operations is open, or when the order was changed after the chargeback opened. When all of the payment is lost, the order becomes refunded and nothing is paid out. A payment that Neo refunded in part is different: its payout stays held.

After such a partial loss the buyer can still ask for a refund of the rest, and operations can refund it in any order status, but never more than what is left. The payout is held from the moment the refund is queued, and it stays held after the refund.

When the rest of a payment goes back while the seller prepares the order, the order becomes refunded. When a courier is already booked, the order keeps its status so that tracking goes on, but the seller cannot complete it. In both cases operations get the alert `order_lost_its_payment`. When a chargeback opens while the seller prepares the order or the courier has it, the order keeps its status, and the payout waits until the chargeback ends. While any chargeback on the payment is open, or a refund or chargeback message about it is not processed, the seller cannot go on with the order, on the web or in WhatsApp. Neo looks again in the same transaction that changes the status of the order, so a chargeback that opens at that moment comes either before the step and stops it, or after it. The seller can take the same step again when the hold is over. A message that failed for good counts too, until staff replay it.

If an order stayed disputed after such a loss, operations can release its payout under Payout execution, Stopped payouts, with a note.

When the first "opened" event of a chargeback arrives after its result, Neo records it, tells operations and holds nothing. When a chargeback that opened and ended opens again, Neo holds the seller's payout until the provider reports the new result, and tells operations. A loss after that counts as a second loss. The same loss reported again without a new opening counts once, and operations are told.

A result that Neo cannot count, such as a loss of more than is left or a win after a counted loss, raises the alert `payment_adjustment_conflict`, which names the order, the payment and the amount. If a part of the payment was lost, before or after the alert, the payout stays held while it is open. Operations have no button to close it.

The payment that paid an order is always stored as its newest one: its creation time is moved after the others when it is confirmed, and the audit log keeps the real time. Payouts, refunds and order lists rely on this.

A buyer whose data was erased gets no payment or refund message, and a late provider event does not store the payer's name or the provider's payload again. Operations still sees the alert.

## Delivery

`src/shipments.ts` owns current quotes, booking commands, shipment state, and tracking events.

Neo never derives delivery speed from catalogue copy or stock. A delivery claim requires a current provider quote with service, fee, window, and expiry.

Courier booking happens after the relevant confirmation and through the provider command boundary. Unknown outcomes reconcile rather than blindly booking again.

Right before Neo asks the courier, it looks at the payment again, under the lock that a chargeback opens under. While the payment is on hold, or while a refund or chargeback message about it is not processed, a booking in the queue waits and looks again after 10 minutes. A message that failed for good counts too, until staff replay it. This costs it no attempt. When the chargeback has ended and the order goes on, the courier is booked once, for the price that the seller confirmed, also when that price is no longer valid by then. Neo does not ask for a new price or tell the seller. When the order lost all of its money, the booking ends without a courier. A booking waits in the same way while an open operations case blocks it.

Neo stores that it asks the courier before it does so, and it stores when an attempt certainly did not ask. Without such a note, which older releases do not leave, the courier may have the booking. Only a clear refusal (a 4xx status other than 408, 409 and 429) proves that there is no booking, and after a 429 Neo tries again. After every other failure, such as a 5xx status, a time-out or a worker that stopped during the call, the courier may have the booking. It then waits for reconciliation, and Neo does not ask again by itself, also not when the seller takes a new price for the same order. When another booking of the order has saved its shipment by then, a booking ends with that shipment and Neo does not ask the courier. A booking that an older release ended blocks a new price in the same way, unless its error proves that the courier has nothing. Staff look at the courier, and then end that booking or send it again. A chargeback that opens after the courier was asked does not cancel the booking.

A queued payout transfer and a queued refund also wait while such a message is not processed. A chargeback then cancels the transfer, and the refund waits for the end of the chargeback.

Tracking does not depend on the payment. It goes on during a hold, and after the money went back the order keeps its status while the shipment moves on.

Address-change and rescheduling requests in post-purchase support are human-reviewed support subjects. They do not directly mutate a live courier booking.

## Simulated delivery quotes on staging

With staging personal items enabled, the signed-in buyer and owner can open **Simulate delivery quote**
from their accepted conversation with an agreed price and delivery available. Use fictional details.
Either person saves the parcel size, weight, payer and collection window. Each saves their own test address
and contact. Even the area stays private. Both review and confirm before either can get a simulated quote.
Changing an address or terms invalidates both approvals and the quote.

Check with 500 g and a ₦330,000 item paid by the buyer, with the buyer covering delivery. The in-process
simulation shows ₦2,000 delivery and ₦332,000 total. No courier, payment, booking or dispatch is available.
Stop arranging delivery to clear the details. Staging also removes abandoned details after 24 hours
without running the test booking worker. Production does not serve this page.

## Delivery between two people (local and test booking)

`platform/neo-api/src/commerce/personal-delivery.ts` lets the buyer and owner of a personal item agree delivery
terms, compare test prices and run a test booking (ENG-PLAN-0967). The private pages are at
`/interest/delivery?conversation=<id>`, behind the `/interest` sign-in, in local and test compositions that set
`testDelivery`; no shipped composition sets it yet. The only courier is an in-process test one: nothing is booked,
paid or sent. The chat router does not offer the page yet.

- The owner writes the pickup and the buyer writes the destination. Each sees their own details and only the other
  person's area. Addresses go to the test couriers and are not copied into receipts, audit rows or messages.
- Either person proposes quantity, item total, delivery payer, package and collection window. Both approve the
  same terms before any courier is asked. Changing a term or an address voids approvals and prices.
- A price counts only with every charge stated in NGN, a future expiry and a collection window still open. A
  guaranteed arrival counts only if it is after both now and the first pickup time. A courier that fails or does not answer
  within 10 seconds is left out and not retried. With no price the two people arrange delivery themselves.
- `checkDeliveryQuote` is the read-only check for saved requests (#976). It fails closed.
- Closing, a changed listing or conversation, account erasure and `purgeAbandonedDeliveries` (24 hours) remove the
  private details. The worker runs the purge only where the test pages are composed.
- A test booking needs the payer's choice, both people's approval of that exact price and the owner's separate
  confirmation (`personal-delivery-booking.ts`). One unit can be in only one live booking across all buyers.
- A repeated press or restart does not book twice. A lost reply stays unknown and counted until the courier answers
  for the same reference. A sale or withdrawal before dispatch books nothing.
- Either person can cancel before collection. A request is shown as unconfirmed until the courier accepts it.
  Tracking accepts signed events once and forwards only. Neither marks the item sold or moves money.
- The item price is the one agreed in the conversation, for one unit. With no agreed amount there is no delivery;
  the listed price is not assumed. A pickup-only item cannot be delivered. An old page changes nothing newer.
- Chat never takes an address or books. Return legs, proof files and an outbox command are not built.

## Seller fulfilment

Seller order work is intentionally two-stage for consequential transitions.

1. The list is read-only.
2. Order detail shows the current valid action.
3. Neo displays the exact order and effect.
4. The seller confirms the current action.
5. The service rechecks merchant ownership and order state.
6. The transition and audit evidence are written once.

Examples include accepting a paid order, dispatching, and completing fulfilment.

## Reviews, returns, and disputes

A review requires a verified buyer, an owned delivered or completed order, and the one-review rule.

A return or dispute binds one owned order, current eligibility, issue, claim, and private evidence. WhatsApp can collect a bounded issue, description, and file. The protected web surface remains the authorized viewer and operations workspace.

Sensitive media is never echoed into chat. The database stores protected metadata and ownership; the bytes remain in private storage.

## Human support

`src/support.ts` owns support cases, events, assignment, SLA metadata, transcript checkpoint, and resume state.

When a case opens:

- the case records an explicit `none`, `subject`, or `conversation` automation scope;
- an ordinary user-requested case is reviewed in parallel and does not pause commerce;
- an order-bound address, rescheduling, delay, or return request pauses only that typed subject;
- only a mandatory risk, security, legal, system, or equivalent hold pauses the whole conversation;
- explicit support updates append to the case while unrelated messages continue through their normal workflow;
- an operator owns assignment and resolution;
- only an authorized operator can release a whole-conversation hold;
- mandatory-hold acknowledgements are plain text and expose no commerce controls;
- parallel and subject-scoped acknowledgements expose only controls that remain usable;
- the relevant workflow checkpoint is preserved.

Support is a workflow boundary, not a message tag.

## Privacy

Privacy intake is confirmation-bound and idempotent. `src/privacy.ts` records requests and append-only category assessments.

The default-on fulfilment guard prevents an incomplete request from becoming `completed`. It can remain `fulfilment_blocked` with safe category reasons.

This containment is not full deletion. Cross-domain anonymisation, legal holds, provider fulfilment, and executable postconditions remain open work.

## Settlement and financial ledger

### Problem

The buyer’s total is not automatically the seller’s payout. Money may belong to the merchant, creator, courier, Neo, or provider, and later refunds can reverse the original allocation.

### Neo’s solution

`src/finance/settlement-policy.ts` owns immutable policy `platform-collected-ngn-v1`. `src/finance/ledger.ts` records balanced journal transactions.

```mermaid
flowchart LR
    Capture["Provider-confirmed capture"] --> Allocation["Versioned allocation"]
    Allocation --> Merchant["Merchant payable"]
    Allocation --> Creator["Creator payable"]
    Allocation --> Courier["Courier payable"]
    Allocation --> Neo["Neo revenue and PSP cost"]
    Merchant --> Hold["Held until completion and risk checks"]
    Creator --> Hold
    Hold --> Available["Released balance"]
    Available --> Transfer["Certified payout attempt"]
```

Every journal balances. Corrections use reversals or compensating entries rather than mutation.

### Refunds and chargebacks

Refunds, reversals, and chargebacks trace back to the original allocation. Neo can place holds, create reserves, freeze payouts, record negative balances, and offset future settlements without rewriting old journals.

Opening a refund or chargeback, or a question about one, holds the payout and cancels a transfer that has not started, in one transaction. The seller sees the payout as held, with the reason, on the web and in WhatsApp. A transfer that may have reached the provider keeps its state until the provider's result is known. If it was paid after all, the amount no longer covered becomes a negative balance for the seller.

Winning a chargeback returns the order to its earlier status only when no other chargeback, refund, or return holds it. The payout then goes through the normal checks again. Neo sends nothing until the owner asks for it again.

### Payouts

A payout requires:

- consented, provider-backed recipient verification;
- operations review and any cooling period;
- funded and released owner balance;
- no blocking reconciliation case;
- exact policy and provider bounds;
- enabled kill switch and certified target;
- terminal provider evidence before the ledger records completion.

Neo commits a marker immediately before it calls the provider. If delivery stops after that point, Neo checks the original transfer through a signed callback, provider lookup, or audited operations resolution. A restart, expired worker lease, or provider lookup that finds no transfer cannot send it again, even with the same transfer key. A new attempt is allowed only when every earlier attempt provably stopped before the provider call.

Before recording the marker, Neo locks the seller’s or creator’s debt balance and repeats the payout checks. Outstanding debt stops the transfer. A new seller hold, operations block or failed books check is saved either before the last check, which stops the transfer, or after the marker. Once Neo records the marker, a later hold cannot stop that transfer. Servers from before this change can still save a seller hold between the last check and the marker, so stop them first. If a lock that these checks need is not free, nothing is sent and Neo tries the same transfer again after about five seconds, for as long as the lock is held. After 15 minutes the payout operations page lists the payout as still waiting, and the operations scan opens a case that stays open until the payout leaves the queue. Neither stops the payout or sends an alert.

When a later sale repays a debt, only the remainder can be released. If overlapping updates leave the recorded debt too low, Neo raises it only when the payment records support the amount and the original sale has no money left. An unexplained shortage blocks payouts for review.

A confirmed payout remains visible in the owner’s Paid history if a refund or chargeback reverses the underlying payment. The reversal and any money to recover appear separately.

When a check or the kill switch stops a transfer before the marker, an operations admin can allow a new attempt on the payout operations page, with a note. That sends nothing: the payout is checked again and its owner must confirm it again. The operations scan reports any payout that is processing without an active attempt.

An implemented adapter does not mean payouts are enabled or certified.

## Retention and post-purchase

Retention capabilities remain Commerce features behind independent flags.

- Purchase history and item-name tracking are core buyer reads.
- Reorder revalidates the old order and creates only a new cart.
- Seller attention is an authoritative projection, not a second work database.
- Saved intents do not authorize purchases.
- Alerts require purpose-specific consent, quiet hours, frequency limits, approved templates, exact-target certification, opt-out, and reconciliation.
- Personalisation cannot override the current explicit request or infer sensitive traits.

Next: [Reliability, safety, and operations](06-reliability-safety-operations.md).

### Private item proposals (#960)

With a configured private site, send “Can the owner accept 330k?” with the versioned Neo
listing link or tap **Ask to connect** on the listing. Enter and confirm the price privately.
Without the link Neo asks for the listing. “My offers” opens the private inbox. Sign in,
choose the conversation, then use **Counteroffer**, **Agree to discuss** or **Decline**.
“Withdraw permission” and “Block buyer” guide you to the corresponding private controls.
A WhatsApp message alone never changes a proposal or grants permission.

A signed-in buyer can ask to connect or propose a price on an approved item that allows offers.
The private inbox checks up to 20 conversations at a time. Follow its next cursor even on an
empty page, since newer items can become unavailable. Only the signed-in parties can page through
their conversations. A failed confirmation leaves the existing review in place.
The owner may agree to discuss, decline or counter. Agreement creates no order or payment.
Only in local tests can each party verify a separate contact with a test adapter. Both must review
and approve the same pair of verified contacts before either can see the other’s detail.
Changing a contact or revoking permission removes both approvals. Someone may keep a detail
already seen. Blocking closes exchanges between the two people and suppresses their matches.
Reporting is independent of blocking. Private outcomes do not change stock.

In the local test site, open /interest and sign in separately from /sell. Choose a conversation
to reply, verify a contact or review sharing. Confirm each decision on its review page. Reopen
the conversation to see a mutually approved contact. An old conversation link still lets its
participants report, block or revoke after a sale, without showing the item or contact.
Staging sign-in is restricted to approved test participants. Contact sharing is unavailable there.

## Football fixture questions

No fixtures source is approved ([#688](https://github.com/r-scheele/Neo/issues/688)), so `fixture-turn.ts` answers a question
such as “When is the next Champions League match?” by saying so. It gives no date or kickoff time, offers no View fixtures,
Follow a team or postponement alerts, and, only where reminders work, shows how to set one with the person's own date and
time. That reminder does not move if the match does. This reply is available only on enabled private routes. A message that opens with a
reminder request stays with reminders; a later “remind me” gets this reply only when the time still depends on the fixture,
and nothing is scheduled. “Can you remind me” followed
directly by a time (“in 2 hours”, “tomorrow”, “at 8pm”) opens the ordinary reminder review, saved only on confirmation. The suggestion says times are Lagos time unless the person saved another zone. Video game and
shopping messages are not fixture questions. To check it, run
`test/fixture-turn.test.ts`.

## "What are you currently doing for me?"

`activityReply` in `whatsapp/neo-commerce/src/activity-turn.ts` answers this from stored records.
The read-only reply is available on enabled Commerce WhatsApp routes in local, test and staging when private saved requests are enabled for this sender. Asking about activity preserves an unfinished personal sale or saved request, so the next answer still belongs to that task.

Accepted messages, as the whole message, in any case: "what are you (currently) doing for me",
"what are you working on / tracking / monitoring for me", "my activity" and "show my activity".
Forwarded and non-text messages are ignored.

| Section | What is listed |
| --- | --- |
| Saved requests | Open requests: waiting for confirmation, paused, or saved with the alert choice on record. An alert choice is not proof that an alert was sent. |
| Your personal listings | Draft, paused and published items. A published item counts as live only if the public reader shows it. |
| Home searches and home listings | Unfinished, active or paused searches and draft, in review or published homes. Both disappear at their expiry time, even if the stored status has not changed. |
| Offer conversations | Counts only: waiting for your reply, waiting for the other person, agreed to discuss. Blocked and unavailable ones are left out. |

Each section names at most five records and says how many more there are. The reply says that it
does not cover orders, shop stock or support cases. The sender must be the active canonical
participant on an enabled Commerce WhatsApp route. To check it, run
`node --import tsx --test test/activity-turn.test.ts test/personal-whatsapp-entry.test.ts` from `platform/neo-api` with a test database.

## Typed secrets

A message that names a PIN, password, passcode, card code or similar, and holds a number or any word outside a short everyday list, is withheld whole: it is stored and sent on as `[REDACTED SECRET: …]`, the person is asked to send the request again without it, and nothing is done with the altered text. Questions and plain descriptions such as “my password is wrong” pass unchanged. Neo’s own button ids (property watch, reminder, notification, checkout, order acceptance and dispatch) are kept exactly, including digits that resemble a card number, only when the current reply itself carries them as its id. A reply label is never read as a button id, and a typed checkout, acceptance or dispatch id is removed. Pasted JSON fields, links and card numbers are cut precisely (`platform/neo-api/src/shared/secret-redaction.ts`).

A withheld message reaches no model: not the planner, the reply writer, the checker, the assistant or offline replay, and not later as chat history, where Neo’s reply to it is left out as well. Offline quality grading skips these turns too. An attachment sent with it is never downloaded, even when a sale draft, product, return, receipt or Homes listing is waiting for one. A button title, file name or place name is cleaned the same way before the message is stored. `platform/neo-api/test/withheld-turn.test.ts` and `chat-photo.test.ts` check this beside ordinary messages and photos. Homes uses no model and answers a withheld message itself: nothing is saved and its current question stays open (`whatsapp/neo-homes/test/homes-conversation.test.ts`).

This errs toward withholding: a product name or price beside the word “password” can be withheld too. It still misses a secret sent on its own in a later message, one named by a word the list does not cover, and one that is itself an everyday word. Photos are not read, and rows stored before this rule are not rewritten.
