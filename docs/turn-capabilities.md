# What Neo can do on one turn

Neo is one assistant. Shopping, running a shop, renting a home and reminders are capabilities it offers, not identities it
takes on. Before the planner is called, the backend decides which capabilities this person may use on this turn. The planner
can only answer with those.

Source: `platform/neo-api/src/shared/turn-capabilities.ts`. Test: `platform/neo-api/test/turn-capabilities.test.ts`, which
also fails when this table and the code differ.

## Rules

- Eligibility comes from records and switches: who owns a shop, who has a creator profile, whether Commerce is on. It never
  comes from how a message is worded.
- The planner's instructions, its allowed answers and its list of tools are all built from the same offered list. Someone
  without a shop is never shown shop orders, customers or payouts.
- If the planner still names something that was not offered, the turn becomes ordinary conversation. Nothing is read, no role
  is given and the message is answered.
- Code does not overrule the planner because a sentence contains "customer", "order", "business" or "payout". Exact button
  labels and safety rules (payment claims, data deletion) remain.
- Talking to Neo or searching gives nobody a stored role. Someone becomes a buyer once they have a cart, an order, a saved
  item or a place in a group deal. Only owning a shop makes someone a seller. A search that finds nothing leaves no label.
- Owning a shop is not asking about it. One rule covers shop orders, customers, payouts, shop status and the product list. They
  open for an exact command, or for a plan that names the read as its goal, or as both its decision and its tool. An intent alone
  is not enough, even right after the same read, and the wording is never the reason. A typed order number, a saved reference such
  as "continue my order work" and a choice from that shop's list on screen also count. Otherwise the owner gets an ordinary answer.
- An open confirmation (accept an order, confirm a courier, send a customer message) takes its own buttons, by tap or typed label, and
  the order choices above. Anything else goes by the same rule, and the confirmation stays open. A typed label never confirms by itself.
- Setting up a shop, verifying it and adding a product are actions, and the planner is told to give no goal for those. Setup answers an
  owner with their shop's status, so for an owner the plan must name setup or verification as its decision. The setup intent
  alone, or with the general "shop action" decision, is not enough. Two cases still show an owner that status on an unrelated message:
  a plan that wrongly names setup twice, as intent and as decision, and a wrong setup plan while a setup step is unfinished.
- A typed order number such as NEO-20260710-ABCD is looked up even when the planner read the message as talk or as shopping. The shop that
  sold it sees the order. Anyone else gets the buyer lookup, which refuses an order that is not theirs.
- The list of what Neo can do includes "Build a cart, check out and pay" only when a payment by this person would be let through: the payment provider is
  certified and works inside WhatsApp, and checkout is open to them. It asks the same check that guards the payment itself
  (`acceptsPayment` in `provider-certification.ts`), which starts no payment. If the check cannot be read, Neo leaves
  that line out. Carts and checkout themselves work as before, and the planner is still offered them. This covers the list and
  the replies written from it. The messages inside checkout have their own wording, which does not read the certification.
- Asked to confirm a payment or order that did not happen, or whether it would, Neo answers "No" in fixed words, in the reply
  language the person saved or else the one they wrote in (English or Nigerian Pidgin). The planner names this with the purpose
  `unproven_payment`, so it does not depend on the wording. No other model writes the answer and nothing is changed. Someone who says they
  paid and wants it checked goes to their order or pending payment as before. If they typed an order number, that order is looked up instead of saying "No",
  even when the planner also read the message as a goodbye. This holds while shopping is available and no order is waiting for
  payment or for a typed step, such as the delivery address; those come first. A forwarded message is not read as the person's own question.
- **The planner decides what a message about a home means.** No rule looks for words inside a sentence. Only a button, a whole message that
  is one of Neo's commands (“Notify me”, “Edit search”, “Pause apartment alerts”, “Cancel property watch”, STOP) and a bare answer that Neo's open question
  offers (“Yes”, “Rent”, “Confirm change”) skip it. `propertyWatchIntent` in `property-watch.ts` is the whole list. The planner reads a message that
  names a home, or comes while a home is open, before any other rule can take it, and the turn uses that one reading.
  If the planner cannot tell, Neo asks its question. If the planner fails, Neo says “I couldn’t read that just now, so nothing changed”
  and repeats its open question about the home. It never falls back to guessing from the words. With no home question open, a message that only holds a word
  such as “house” and asks for no home keeps its ordinary answer. A sale, a saved request or a price watch that
  only mentions a home word, such as a bed frame for sale, then keeps its own rules, as without that word.
  Once the planner read a message as one about a home, the words of other rules do not take it: “My landlord won’t refund my deposit” is not about an order.
  A message that the planner also reads as one about an order keeps the order rules. Support, STOP, privacy requests and identity numbers still come first.
  The text of a saved request can therefore reach the planner. The owner decided this on 2 January 2027.
- The fixed reader in `homes-language.ts` only checks the planner. A home is saved at once, as a draft without alerts, only when the person typed
  a whole home as a plain request: the reader finds exactly the same area, kind and rent as the planner, and the message holds nothing else but the usual words
  of a request (`isPlainRequest` in `property-watch.ts`). “Preferably an estate” is one of them. Any other wish is shown first. Otherwise Neo shows the home and saves it after a yes: when the two differ, or when any word is left
  over, because it may be a question, a price, another period (“150k pm”), a second home or a wish. An unknown word can only lead to that question.
- Only the planner reads whether someone wants a home saved: `saveHome` is `no`, `yes` or empty, with any purpose. No list of words decides it. A refusal that the
  planner missed is a leftover word, so Neo asks before it saves. A home that takes several messages is saved without a yes only while each of them was plain and nothing came in between: the question
  keeps the message it answers (`plain`), and `allPlain` in `property-watch.ts` checks that it was the last one. A no stays with that home, also when the message is mostly about something else, until they say yes.
  It never moves to another home: a wish about the saved search (`openItem`) leaves the home Neo is asking about alone, and the other way round.
  Once the home is complete, Neo shows what it found, says “Nothing was saved.” and ends the question. A later yes to that home saves nothing either.
  For a day after a refusal, no home is saved without a yes, also not the same one typed again: Neo asks “Should I look for this: …?”. The same holds after a message about a home
  that the planner could not read or understand, because it may have held a refusal. The confirmation `ask_before_saving` keeps that, without details or words of the person. A yes to a home
  ends it, and an erasure deletes it.
  A no also ends the offer to replace or change the saved search, and the search stays as it is. About the saved search itself, Neo asks whether to stop looking.
  “Yes, save it” right after “Should I look for this: …?” is a yes.
- “Rent”, “Buy” and “Short stay” answer Neo's question only right after it. Later the planner reads them like any other message.
- Without a model, local runs and tests use `offline-home-reading.ts` as a stand-in. Live planners never use it.
- Leaving a home search for another time is not returning to it. The planner names it with the purpose `leave_home`, also when it
  read the message as a goodbye. Neo says the search is still saved, says so when its alerts are still on, shows no buttons and
  changes nothing. It names the search only when there is exactly one it can mean, and not while Neo is asking about another home.
  This covers home searches only.
- Wanting a home to rent has the purpose `start_home`, whatever the wording and with or without details: “I want to move out of my
  parents’ house by March, maybe a one bedroom in Yaba”. The planner
  gives the area, size and yearly rent as it does for `change_home`. Neo asks for what is missing, then shows the whole home: “Should I
  look for this: …?”. It is saved after a yes. “Ok thanks” may only be polite, so it is not a yes. “Yes, 900k” changes the home
  on offer, and Neo shows it again with that rent. “I’m looking for an apartment” alone is asked “rent, buy or a short stay?” first. A saved search stays as it is until the person chooses “Replace search”.
  The open home the plan names in `openItem` gets the new details and keeps its others, also when the planner calls it a start: “Yaba
  would be better”. Without one it is another home, such as one for their mother. Neo holds the details of one unsaved home at a time,
  so another home takes nothing from the first one and is only offered: a no keeps the first home, a yes starts the other one instead.
  “To rent please, my lease is ending” also answers the question “rent, buy or a short stay?”, and what they gave before stays.
  When the message also asks for something Neo cannot use here, such as a move-in date, a lowest rent or a fridge, Neo still takes the
  home and says that it left the rest out, without naming it.
- Changing an open home search, or answering Neo's question about a home, has the purpose `change_home`, whatever the wording: “Lekki is
  too far from my office, try Yaba”. It applies when a home is open. The planner
  gives what the person now wants (`extractedEntities`: `location`, `size`, the yearly `maximumPriceNaira`, `otherWishes` for anything
  else, and `saveHome`) and which open home they mean (`openItem`). `changeHome` in `property-watch.ts` checks them, shows the result and asks.
  A saved search changes only after “Confirm change”, or a plain yes right after that question. A plain no keeps it. The same holds for “Replace search” and “Keep search”.
  A new home with a detail that only the planner read is shown complete before it is saved.
  There are at most two homes: the saved search, and another home that Neo is asking about or that may replace the saved search. A saved
  search gets “Confirm change” and “Keep old search”; the other home gets its next question, or “Should I look for this: …?” when it is
  complete, and a no keeps what was given before. A second change, such as “and we can go up to 1.5m”, adds to the one that still waits.
  “Keep old search” ends every waiting change.
  When both homes are open and the planner did not say which, Neo asks “Which home do you mean”, with the buttons “The new one” and “My
  saved search”. The change waits with that question for 15 minutes. A typed answer counts only right after the question, so “The new one”
  after another topic goes to the planner. A button counts for the full 15 minutes, while the home it names is as the question showed it.
  Neo checks one area at a time, cannot search by street address, does not know every kind of home and cannot take other wishes here, such
  as a balcony. It leaves these out and says so, and a saved preference stays. A wrong reading by the planner is possible. The person sees it
  before anything changes.
- No longer wanting Neo to look for a home has the purpose `stop_home`, whatever the wording or reason: “I’ve found a place, thanks” or
  “my landlord renewed my rent”. It also covers no longer wanting messages about that home. It applies when a home is open.
  `stopLookingFor` in `property-watch.ts` names the home and asks. Nothing stops before the answer. “Stop looking” deletes the saved
  search, as “Cancel property watch” does, or drops a home that is not saved yet. While alerts are on, “Pause alerts” keeps the search.
  With a saved search and another home open, and no sign which one they mean, one question offers “Stop both”, “Only the new one” and “Only my saved one”.
  A typed answer, including yes or no, counts only right after the question. “Ok thanks” is not taken as a yes. A button counts for 15
  minutes, or until the offer to replace the saved search ends, while the homes are as the question showed them. After “Keep looking” Neo
  shows the question about the other home again. When only the saved search is stopped, Neo goes on with the
  home that was to replace it.
  Other open questions, such as the move-in date, stay open but are not shown again. The exact
  commands “Cancel property watch” and “Stop looking for the apartment”, and STOP, still act at once. A wrong reading by the planner costs
  one question. A message it reads as something else gets an ordinary answer, and nothing stops.
- Asking to hear about a home, in any words, has the purpose `request_home_alert`, and asking for news has `resume_home`. Both show the one saved
  search and its alerts, also after another topic. They never press a button: alerts start only after “Notify me”, a move-in date and “Allow alerts”.
  With nothing saved yet, or when they mean the home Neo is asking about, asking for news repeats Neo's open question about that home.
- Checkout, a payment claim and the shop attention list are offered only when they can be used: checkout is available, an
  order is waiting for payment, or the attention list is switched on.
- Exact shop commands such as "View orders" go straight to their handler without a model call. The handler refuses anyone who
  does not own the shop. The pages for a used or expired courier handoff link suggest "View orders" for that reason.
- A message withheld because it may hold a password, PIN or code reaches no model: not the planner, the reply writer, the
  checker, the assistant or offline replay. A photo sent with it is not downloaded. Test: `platform/neo-api/test/withheld-turn.test.ts`.
- A chat that an older release left in a seller state keeps its history. The seller state is dropped on the person's next
  message of any kind. Two things still reach the old step once: a bare answer such as "yes", which is then explained, and a
  submitted WhatsApp form, which its own handler checks.

## Capabilities

| Name | What it does | Offered when | Who may use it | Confirmation | Returns | If it fails |
| --- | --- | --- | --- | --- | --- | --- |
| `conversation` | Talk, answer a question, give advice, or explain Neo itself. | Always | Anyone. | None. It changes nothing. | A reply. | Say plainly that it could not answer. |
| `human_support` | Hand over to a person on the Neo team. | Always | The verified sender, for their own conversation. | None. | An open support case. | Say the request was not sent. |
| `privacy` | Take a request to delete the person's Neo data. | Always | The verified sender, for their own data. | A separate explicit confirmation. | A recorded request, never a claim that deletion is complete. | Say nothing was deleted. |
| `homes` | Look for a home to rent, return to a rental search they already have, change it, stop it, leave it for later, or be told when one turns up. | This number can search rentals | The verified sender, for their own searches. | Saving a search, changing it, stopping it and turning alerts on are each confirmed. | Published listings that match, or that there are none. | Keep the search and say what is missing. |
| `reminders` | Remind the person of something at a time. | Private turns are on for this number | The verified sender, for their own reminders. | The reminder is shown and confirmed before it is saved. | A saved reminder and whether it can be delivered. | Say nothing was saved and ask for the missing part. |
| `activities` | Show or change something Neo is already keeping or doing for them. | Private turns are on for this number | The verified sender, for their own activities. | Each change is confirmed by the activity it belongs to. | The activities that exist, or one short question when two fit. | Say nothing changed. |
| `shopping` | Find and compare products to buy, and keep a cart. | Commerce is on | Anyone may search. A cart belongs to the verified sender. | None to search or change a cart. Ordering is its own step. | Products that are listed now, with their real price and stock. | Say nothing matched and keep the request. |
| `shown_photo` | Look again at the photo they sent a little earlier, to find, compare or price what it shows. | Commerce is on and they sent a photo on this number that can still be looked at | The verified sender, for their own recent photo on this number. | None. It changes nothing. | An answer that has looked at the photo. | Answer the words alone. |
| `checkout` | Place and pay for an order from their cart. | Commerce is on and this sender can complete checkout here | The owner of that cart. | The exact order and total are confirmed before anything is placed. | The order and how to pay. | Say no order was placed and keep the cart. |
| `pending_payment` | Check a payment they say they made for the order waiting for it. | An order of theirs is waiting for payment in this chat | The buyer of that order. | None. Saying it was paid never marks it paid. | What the payment provider has recorded. | Say the payment is not confirmed yet. |
| `saved_items` | Keep an item or search to come back to, and choose whether to be told about it. | Saved items are on | The verified sender, for their own saved items. | Turning messages on is confirmed. | The saved items. | Say nothing was saved. |
| `orders` | Track, cancel, return, rate or get a refund for something they bought on Neo. | Commerce is on | The buyer of that order. | Cancelling, a refund and an address change are confirmed. | The recorded order status. | Say the order could not be found for this account. |
| `reorder` | Buy something again from an earlier order. | Reordering is on | The buyer of that order. | The new cart is reviewed before checkout. | A cart checked against current prices and stock. | Say which items are no longer available. |
| `sell_item` | Help someone sell something of their own. | Commerce is on | The verified sender, for their own item. It never makes them a shop owner. | Saving and listing are confirmed. | How to list the item here, or that listing is not open yet. | Say nothing was listed. |
| `shop` | Run the shop they own on Neo: its stock, orders, customers, payouts and verification. | Commerce is on and they own a shop | The owner of that shop, checked again when the record is read. | Publishing, dispatching and messaging a customer are confirmed. | The shop's own records. | Say access could not be verified. The person's role does not change. |
| `shop_attention` | List what needs attention in the shop they own. | They own a shop and the attention list is on | The owner of that shop, checked again when the record is read. | None. It changes nothing. | The shop work that is waiting, or that nothing is. | Say access could not be verified. |
| `creator_payouts` | Show what they have earned as a creator. | Commerce is on and they have a creator profile | The creator, for their own earnings. | Payout setup happens on a protected page. | Recorded earnings. | Say no payout was requested. |
| `shopping_closed` | Recognise a request for shopping or selling while it is switched off, so Neo can say so. | Commerce is off | Anyone. | None. It changes nothing. | That shopping and selling are not available here. | The same answer. |

`shown_photo` is switched off for now, so it is never offered to either planner. See “Any other message ends the photo” in
`handbook/05-commerce-workflows.md`.

Offering a capability is not permission to act. Each handler checks ownership, version and confirmation again when it runs.

## From a message to the reply

1. `provider-runtime.ts` takes a verified inbox event and calls `ingestWhatsAppWebhook` in `commerce-conversation.ts`.
2. It loads the chat session, resolves a tapped button against what was offered, and looks up whether the sender owns a shop.
3. `capabilitiesForTurn` builds the offered list. Exact controls and saved activities are handled before any model call.
4. Otherwise the planner is called once. `plannerInstructions` writes the prompt and `offeredVocabulary` limits the answer.
5. `withinCapabilities` and the remaining rules check the answer.
6. An ordinary question is answered by the assistant turn, which has read-only tools.
7. One transaction reads the session again, saves the inbound message, runs the handler, saves the reply and the decision, and
   updates the session. A `seller` label is not saved for someone without a shop.

The planner also gets `openItems`: what this person has open with Neo on this number, read from their own records, and what Neo is
waiting for. For now that is the home search they saved in this chat, and each question about a home while Neo still takes its answer.
A search made only in the app is not listed.

- **Written from the home's own fields** (type, area, rent limit). Neo's messages are not copied, because they can hold a lister's words
  or the person's preferences. Labels are redacted, long numbers are hidden, and there are no database ids.
- **Data only.** It is never a request or a confirmation.
- **Not stored.** The replay record leaves it out, so a replayed turn is planned without it. The planner can still repeat part of it
  in its own `reason` and `responsePlan`, which are stored.
- **Read only when a plan is about to be asked for**, once in a turn. PostgreSQL stops any of its queries after 1 second, and no query starts after 1.5 seconds. If it cannot be read, the
  planner works without it and `whatsapp.open_items.unread` is logged, with no content.

Code: `openItemsFor` in `private-turn.ts` and `openHomes` in `property-watch.ts`.

## When Neo does not understand

The planner answers `understood` before it chooses anything. It is told to read the meaning of the whole message, and to answer
`false` when the message could mean two things that would be handled differently, points at something it cannot identify, or would
need a guess. That sets `unclear` on the plan.

An unclear plan only asks. `withinCapabilities` removes its intent, values, tools, changes and purpose, so nothing is searched,
saved or changed, and whatever was already open stays open. A half-finished sale waits, so that a bare “yes” answers Neo’s
question and not the sale; its buttons still work. The reply is the planner's one question if it passes the usual question
checks (one question mark, 140 characters, the reply check), and otherwise "I’m not sure what you mean. Can you say it another way,
or tell me what you want me to do?"

The next reading within 30 minutes gets that question as `neoAsked`, so a short answer can be understood. Only the question Neo
asked is sent, not the chat, and only while it is still Neo's latest message.

What this does not cover:

- Exact commands, taps, a step waiting for a typed answer, support and protected requests never depend on `understood`.
- A photo with a caption is not held back: the assistant can see the photo, and the planner cannot.
- The next reading gets Neo's question, not the message that was not understood.
- Fixed wording rules that claim a message before the planner still run first. A message they claim is not checked for meaning.
- A planner that failed or was too slow is not "unclear"; the failure path is unchanged.
- The model can be confident and wrong. The tests script the planner, so how often the real model says it did not understand, or
  should have, is not measured.

### What the model reads from earlier messages

Before an earlier message goes back to a model, links become `[link]` and long numbers (six digits or more, however they are spaced)
become `[number]`. That hides phone, account, card, BVN, NIN and order numbers and codes.

One kind of number stays, so Neo can use a budget somebody stated or corrected: an amount of at most nine digits with ₦, $, £ or € joined
to its front, as in `₦150,000`. It must end there. In `₦803,123 4567` or `₦150,000 128GB` everything is hidden, because the digits after it
could be part of the same number. Every other way of writing money is hidden too: `₦ 150,000`, `NGN 150,000`, "150,000 naira", `N150,000`
and "my budget is 150000". The rule is `maskLongNumbers` in `platform/neo-api/src/shared/conversation-about-neo.ts`.

## Places to stay are not products

The shopping instructions tell the planner that a place to stay or live in is not a product, that a short let, hotel or
hostel is answered as a question, and that things for such a place are still products (#686). They sit with shopping, so they apply where Homes is not offered too. Homes' own rule for yearly rentals is
unchanged. Not measured on the live model. Native does not read these instructions.

## What assumed commerce before

This is the state at `9146ba973`, in `whatsapp/neo-commerce/src/commerce-conversation.ts` unless another file is named.

| Where | What it did | Now |
| --- | --- | --- |
| 12862 | With Commerce on, the prompt opened with "conversation planner for buying and selling in Nigeria" | Neo first, then the offered capabilities |
| 12707, 12872 | Every seller intent was allowed for everyone | Only offered intents |
| `commerce-capabilities.ts` 29 | Everyone was told Neo could show "your shop's orders" and "your customers" | Shop owners only |
| 11596 | "I own a business" started shop registration | Removed |
| 11668, 11692 | A chat labelled seller sent "customers" and order numbers to the shop | Removed |
| 11680 | "Add" or "list" with a price and a count started a product | Removed |
| 11704 | "Message" or "remind" with "customer" opened the shop's customer list | Removed |
| 11716, 11740 | "Show my payout" and "show orders deliver" opened shop records | Removed |
| 11644, 11728 | Two exact phrases had their own routes | Removed |
| 945, 1029, 1031 | Three later checks corrected some wrong seller guesses | One check on the plan itself, not the wording |
| 1469, 1479 | "Business status" or "verify a business" opened shop work even in ordinary talk | Exact commands, or the same evidence as any other shop read |
| 9207 | A new contact whose role was unknown, and anyone who searched, became a buyer | No role until there is a cart, order, saved item or group deal |
| 654 | The planner was given a saved seller label as if a shop task were open | Role is sent only with an open task |

## Known limits

If the planner reads a request to confirm an unmade payment as an ordinary question, the normal reply checks still stop a false
confirmation, but the person may get the list of what Neo can do instead of "No". The opposite mistake tells someone who did pay
"No" too, so that answer also says how to get the payment checked. While an order waits for payment, a message that contains "I paid"
gets that order's payment reply instead, and while a step such as the delivery address waits, the message belongs to that step. How often the staging model does this has not
been measured.

A planner answer that is wrong but complete still shows an owner their own shop's records. That means naming the same shop read in
every part, or naming shop setup as both intent and decision, which shows the shop's status. It gives no role, changes nothing and never shows another shop's records. How often a model does this has not been
measured: the tests use scripted plans.

## Check it

```bash
cd platform/neo-api
npm run test:postgres:sharded -- test/turn-capabilities.test.ts
# Asking instead of guessing
npm run test:postgres:sharded -- test/understand-or-ask.test.ts
# The "No" to an unmade payment, and the payment offer before and after certification
npm run test:postgres:sharded -- test/neutral-entry-boundary.test.ts test/reply-preferences-live.test.ts
```

## Native planner on WhatsApp staging

Set `STAGING_NATIVE_PLANNER_ENABLED=true` on the isolated staging API and worker and restart both.
Leave the existing model, credentials, route and consent settings unchanged. Unset it or set it to
`false` and restart to restore the previous planner. Mock AI still skips hosted planning.

A typed message is first decided by one tool call (`whatsapp/neo-commerce/src/native-router.ts`). The
tools are: use a saved record, show everything saved, set a home alert, set a reminder, find or browse
products, track an order, sell an item, see shop orders or customers, change or verify their shop,
delete data, ask which, and talk. Only tools for
capabilities offered to that person are listed. The request holds the instructions, up to six short
lines of this chat’s earlier choices (redacted message and tool), the saved records, the one last
opened and the latest message. It does not include Neo’s replies. Its wording and layout are the
measured ones: change them only with a new measurement and a new prompt version. The choice lines are
kept with the chat session and are left out of replay records.

A second request is made only to read home details: for a home alert, or for a change to the one saved
home. It fills in area, size, rent and the open item, and never changes what the first call decided. A
change with no new detail opens the home card instead.

A turn where Neo is already waiting for an answer, a photo follow-up, a non-text message and a message
that may start a home search (it asks for a home, or names one while no search is saved) use one
routing request over every offered capability, with its arguments. The tool list has no choice for
those. When Native cannot tell what the person means, Neo asks one question and reads the answer with
it within 30 minutes. The server checks every decision against the capabilities offered. It keeps the
original message and passes the decision to the existing handlers. Explicit buttons, confirmations,
delivery and permissions still belong to those handlers. Native does not activate alerts or send
reminders by itself.

### Saved records

With private turns on, a typed message can point at something the person saved: a home search, a
reminder, an item request (when saved requests are on) or their own listing. `saved-record-turn.ts`
reads them from the live records, at most ten of a kind.

- The model sees each record’s kind, redacted label and state. It never sees a database id. The record
  list carries no reminder text: every reminder reads “a reminder”, and the person’s own word for one
  is matched on the server. The home-details and routing requests read the last six chat messages,
  which can contain what Neo said about a reminder. The earlier
  choice lines repeat the person’s own messages, including ones that set a reminder.
- Item and listing names are sent to the model provider.
- Records are offered only on a typed turn that could open one. A pending payment or a step waiting
  for typed words keeps the message.
- A record that was not listed on that turn is refused, never swapped for another record.
- Asking what Neo keeps shows the same overview as “show my activity”. Asking for reminders alone
  lists the reminders.
- When Neo can’t tell which reminder is meant, it lists them to choose from.
- Opening a record shows its existing card, and any change keeps that card’s button and confirmation:
  the reminder card, the saved request card (pause, resume, cancel and found ask to confirm) or the
  listing detail. A home search is shown with the
  same buttons as its activity card. “I no longer need the flat” also opens that card; the “come back
  to it later” replies are not reached.
- “That one” is the record the decision was told it means: the last one it picked. For a reminder Neo
  always lists them to choose from, because its own lists and deliveries show reminders too. Records shown by other
  replies are not remembered yet. Choice lines are used for three days.
- When it cannot tell which record is meant, Neo asks “Which one do you mean?” in its own words.
- Forwarded messages are not remembered as choice lines.
- While a new reminder is unsaved, Neo does not open or list others over it.
- Your answer to “Which one do you mean?” goes back to the decision, which can then open it. Two
  records with exactly the same name cannot be told apart by name.
- If the home-details request fails, the first decision stands without the details. The two requests
  share one request’s time limit.
- Saved records and the choice are left out of replay records.

Check for `neo-native-router-v3` and `neo-native-decision-v2` in planner records. Run
`node --import tsx --test test/native-*.test.ts` from the API with an isolated test database.
These tests simulate the model and WhatsApp. They establish routing and state handling only. Keep
the flag off until Native reaches the agreed accuracy on cases it was not built against. On the 120
development cases, the decision request measured the same as the prototype on a local on-device model
(83 capabilities and 33 of 34 records), before the overview and shop settings tools were added.
