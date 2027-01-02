# Neo User Journey

Companion diagrams: [Neo User Journey Flowcharts](NEO_USER_JOURNEY_FLOWCHARTS.md).

This document is primarily the Commerce journey on the Neo Commerce WhatsApp number. Neo Homes uses an entirely separate display number and Meta `phone_number_id`; no Commerce session, action, template, Flow, credential, allowlist, confirmation, queue identity, or business record crosses between the two numbers.

## Commerce product continuity

- When a buyer or seller turn is about one selected product or one order, show that product's current public image immediately before the text/actions when an image is available. Keep non-product tasks such as address entry, provider errors, identity, payout, and private evidence focused; never add decorative or unrelated imagery.
- User-facing copy and action labels identify products and seller orders by product title. Product IDs, variant IDs, retailer IDs, SKUs, and internal order references remain hidden binding/audit/provider values; they must not replace the product title in visible chat, Flow, Lab, or web labels.
- A missing or temporarily unreachable public image must not block the task. Continue with the product title and facts, while private draft, payment-evidence, return-evidence, and identity files remain private and are never echoed as product imagery.

## Neo Homes beta journey

This journey is implemented for the dedicated Homes route. Its explicit open-conversation mode accepts public feedback testers, but it is not provider certification or a certified transactional launch.

1. A greeting, `Help` or a question about what Neo can do offers `Find an apartment` and `List an apartment` only once the owner has confirmed them in `CONFIRMED_FEATURES` (`platform/neo-api/src/shared/confirmed-features.ts`); until then Neo says it is still being tested and names no feature. A clear free-text request skips the menu. `List an apartment` covers a mover or an agent and creates or resumes one private free listing draft without registration or a role-selection detour. Neo asks for the most useful missing fact: shared/pinned location, apartment type, rent period/amount, disclosed fees, availability, safe area label, private interior/walkthrough media, and private exterior/surroundings media.
2. Typed location is secondary. Publication remains blocked until canonical WhatsApp coordinates with source provenance exist. Chat and matched surfaces never show the exact coordinates.
3. Neo shows the exact current listing review. Only its actor/owner/listing/conversation/state/version/digest-bound button publishes; corrections, return later, cancellation, withdrawal, stale input, and duplicate delivery remain safe.
4. `Find an apartment` or a natural request creates or resumes a private search draft. Neo extracts apartment type, area or private reference location, and maximum rent from the message—including Pidgin budget phrases—then asks only for the next missing initial fact: apartment type, area/location, maximum rent, move timing, and explicit notification consent. Fee treatment, distance/provider-evidenced travel, and alert speed are optional later refinements rather than mandatory onboarding questions. “I need a flat in Karsana for ₦3 million per year” fills an empty area when that request is the whole message and the area is one capitalised name, such as Karsana, Wuse 2 or Port Harcourt. “In Karsana, preferably in an estate. My budget is ₦3 million per year” saves Karsana, the preference and the budget as separate details. Only the budget phrase is taken out of a preference or must-have, so words after it (“…, budget ₦3 million per year, with a balcony”) and other amounts (“caution fee under ₦200,000”) stay. “In an estate” or “in a quiet area” describes the home and names no area. Neo then asks for the area, or keeps the saved one, unless a place follows (“in an estate in Karsana”). When the first place in a message is only where someone lives or works, or is not wanted, Neo takes the place of the home asked for (“I stay in Kubwa. I need a flat in Gwarinpa” saves Gwarinpa), but only when that place is written as a name. “Around me”, “in two weeks” and “in First Avenue” name no other area, so the first place stays. For other words (“i stay in kubwa, i need a flat in gwarinpa”) Neo asks for the area and quotes the words it was not sure about, also when it has a question about the budget. If an area is already saved, it keeps that one and says so. Browsing in the app asks too, instead of showing homes from anywhere. “In March” is a date, so a place named after a month (“May Estate”) is not read from a sentence; the customer types it when Neo asks for the area. When it cannot read an area before a ₦ amount, Neo asks if none is saved and otherwise keeps the saved one. On the Homes number and in the app, a saved area changes this way only when the message asks for a home (“I need a flat in Lekki for ₦5 million per year”). A bare “House in Kano for ₦3 million” or a new budget keeps it. On the Homes number, “Change the area to Lekki”, “Change my search to a flat in Lekki for ₦5 million per year” and “Change my move-in date to 10 May” change only those details, and Neo names the old and new values. A preference or must-have in the same message (“Change the area to Lekki, preferably in an estate”) is saved as its own detail and replaces the saved one; Neo names both. An amount inside a wish (“parking for ₦50,000 per month”, “caution fee under ₦200,000”) stays in it, and Neo says the saved limit has not changed. After the first wish, Neo uses a further part only when all of it is a wish, a home type, a budget or a move-in date. It quotes back anything it left out, such as “stop alerts” or an amount on a line of its own. An area is saved this way only when it is written as one clear name or in quotation marks. For anything else (“lekki”, “Lekki sir”, “Garki Area 11”, “an estate in Lekki”) Neo changes nothing and, when it can pick out one likely name, offers a `Use this name` button. Changing the area this way also removes a shared location pin and the distance and travel limits measured from it, because matching uses a saved pin instead of the area; Neo says so. A new move-in date replaces the whole saved window. A search saved earlier with a preference inside its area (“Karsana, preferably in an estate”) is not repaired automatically: the customer sends “Change the area to Karsana”, which keeps the preference, budget, home type, move-in date and alert consent, and confirms the review if the search was active or paused. When a message to a search in progress changes nothing, Neo says so; outside the budget step it also repeats the saved home type, area and price.
5. Only exact review activates a search. The user can pause, resume, expire, or delete it; deletion clears private criteria and suppresses derived matching work.
6. A published current listing is evaluated only against active, current, consented searches. A relevant deduplicated alert explains safe match facts, labels straight-line distance accurately, uses fresh provider travel evidence only when present, and rechecks eligibility immediately before the exact Homes-number send.
7. The searcher reviews the listing and confirms interest. Neo then delivers only the listing's approved private media through the exact Homes route and asks the person moving out for exact consent. Only current mutual consent creates one idempotent introduction and shares the two contacts. The MVP ends there.
8. Optional urgency grants are a separate default-off review flow. They may change alert timing or bounded access intensity, but cannot publish supply, paywall ordinary relevance, or make an irrelevant listing relevant.
9. Unknown, disabled, conflicting, unauthorized-by-current-access-mode, or Commerce routes create no Homes business state. Rollback disables Homes and its route without moving any conversation or reply to Commerce.

# Buyer journey

## 1. Enter Neo

- **Best response display:** Reply to a greeting with one or two short, friendly sentences in the customer's own style, with no buttons. If the buyer already asked for something clear, show the answer.
- **What the buyer sees:** A short welcome or an immediate response to their request
- **How the buyer interacts:** Type a request freely
- **Recommended writing:** **Greeting only:** a short, friendly reply that mirrors how the customer greeted (“Good evening! I’m Neo. Tell me what you need, and I’ll help you get it done.”, “How far! Na Neo be this. Wetin you need make I help you do?”). Neo introduces itself only on first contact. **Clear request:** “I’ll help you find that.”
- **Primary action:** the customer types what they need; the greeting shows no menu
- **Who gets this greeting:** everyone with nothing in progress, except a shop owner whose chat is not in buyer mode, who gets the [shop summary](#1-use-an-existing-shop) where shopping is switched on. A shop means a business record with a store. An account that only carries a seller role, or a business record without a store, is greeted like anyone else. Check it with `test/greeting-without-shop.test.ts`.
- **Asking about Neo:** “What can you do?”, “Who built you?” or “Can you book flights?” gets a plain-text answer built from the capabilities switched on for that chat at that moment (`whatsapp/neo-commerce/src/commerce-capabilities.ts`) and Neo’s own identity facts (`NEO_IDENTITY_FACTS` in `platform/neo-api/src/shared/conversation-about-neo.ts`). Neo lists every live capability when asked generally, answers only the question when asked about one thing, says plainly when something is not available here, and never names an ability whose runtime switch is off or that is not wired yet.
- **Seeing what is on Neo:** “What do you have?”, “Show me your catalogue” or “What can I buy?” lists what is actually sellable right now: product and category counts and a few products with their live prices, all read from published, in-stock records (`catalogueOverview` in `platform/neo-api/src/commerce/catalog.ts`). When nothing else is in progress the products are numbered and a reply like “2” opens that product; when an order, payment or listing is mid-way the overview is shown without numbers and that work is left exactly where it was. An empty catalogue is said plainly. Neo never answers this with a question about what they want.
- **Browsing categories:** “Browse categories” and the category menu offered after a search with no match list only the categories that have something for sale right now, largest first, each with its live item count, plus group deals. A WhatsApp list holds ten rows, so at most nine categories are listed; when the menu is asked for directly and more exist, its text invites typing any other. Tapping a row, or typing one of the built-in category names, searches that category as a new search without a “fresh search” notice; Neo only says it started a fresh search when there was an earlier search or product request to replace. With nothing listed there is no menu: an explicit request is told plainly that nothing is listed, and a no-match or clarifying reply is sent as plain text. The recorded response composition says whether an interactive recovery or plain text was sent (`browseAvailable` on a no-result composition), so replay audits preserve text vs interactive output when nothing is listed.
- **A question beside a request:** when a buying message also asks Neo something the search will not answer (“let’s buy food then. Have you been integrated with Chowdeck?”), the planner keeps the search and also marks the question; Neo searches, then answers the question in its own message after the search reply. The answer is written for the question only and passes the same two gates as any conversational reply; if it does not, only the search reply is sent. A question about web access gets Neo’s fixed web-access answer. The turn records `conversationalReply` with `alongsideTask`: whether the answer was sent and why not, not its text. A replay audit carries that recorded outcome only while the candidate plan still marks the question.
- **Questions about the person:** “Do you know who I am?” is small talk, not a question about Neo, so it gets an honest answer (Neo only knows what they have shared in the chat) rather than the capability list.
- **Off-task chat and general questions:** small talk, banter, a joke request or a general question gets a natural reply to what was actually said (never just the message repeated back: an echo such as “Hi lol” answered “Hi lol 😄” is refused and redrafted), without a stock closing line. Neo answers general questions properly, says it cannot check live information such as news, weather or scores, keeps health, legal and money answers general, and never states a product, price, link or ability that is not from records or its live capabilities. Every model-written reply (about Neo, chat or a goodbye) passes two gates before it is sent: word checks refuse money amounts, phone numbers, links, AI vendor names, unwired abilities, perks and obvious shopping facts, including their common Nigerian Pidgin forms (“your money don enter”, “e go reach you”, “I go remind you”, “na Google build me”), then a second model call (`createOpenAiConversationalReplyChecker`) judges the reply, in light of the customer’s message, against Neo’s identity facts and live capabilities and refuses any claim about Neo, its sellers, stock, orders, payments or delivery, any ability outside the live list, any other maker and any money amount, however it is phrased. Small talk may name a currency (“Nigeria’s currency is the naira”) and mention a clearly introduced calendar year (“Nigeria introduced the naira in 1973”) but never beside an amount, a rate or shopping; any other figure or number word beside a currency counts as an amount. Pidgin denials (“e no reach”, “your money no don enter”) count only after a subject, so idioms such as “no be lie” or “no dey worry” do not hide a claim beside them. A denial counts only when it comes before the claim with no “because”, “since” or “so” in between, or when the claim is what an “isn’t”, “is not” or “is something I can’t” right after it denies (“group buys aren’t something I can do”); any other denial is about something else, so “your money don enter so you no dey worry”, “don’t fret because I’ll remind you” and “a reminder that isn’t too early” are still refused. A claim carried by “it” or “they” counts too when the sentence ends there or goes on like a transaction (“yes, it went through”, “it was delivered by the rider”), so general knowledge such as “it was confirmed by scientists” or “it was approved in 1999” passes. “We get” counts as a stock claim only when shop goods follow (“we get phones”), not in ordinary sentences such as “we get rain in April”. A price stated in words (“goes for five thousand”) counts as money in every reply. A reply writer is never used without the check. A refused draft gets one redraft, told in Neo’s own words what to leave out (never shown the refused text), but only while the redraft and its check still fit in the same 10-second budget as one draft and one check; a refused redraft, a failed or slow check (4 seconds) or a provider error means the reply is not sent and Neo uses a short honest line instead, which is also the reply without a model. The refusal reason, violations and any redraft are recorded with the turn. The gates stay strict, so a few harmless answers are still refused. The reply changes no state, so an unfinished task stays where it was, and while Neo is waiting on a typed answer (a confirmation, an address, a product detail) in an active conversation the message goes to that step instead; a step left idle past the conversation timeout, or an order that only awaits payment, does not hold small talk back.
- **Wrapping up:** “Thanks”, “bye” or “I’ll let you know later” gets one short acknowledgement with no question, no suggestion and no buttons. Any unfinished task stays exactly where it was. A reply that only repeats the person’s message back is never sent, except a goodbye or a wish returned in the same words (“Merry Christmas”, “Amen”).
- **Clarifying questions:** a question the planner wrote is asked only after the same two gates, run before the turn's transaction: word checks refuse any stock, availability, seller, order, payment or delivery fact, popularity or how-fast-it-sells claim, offer to hold or order something for the customer, unwired or switched-off ability, perk, maker, link or contact detail, any number the customer did not write themselves (“20k”, “20 thousand” and “₦20,000” count as the same number), any price or amount in words they did not use, any statement that something is available, and any currency unless they named one or gave an amount; a seller may still be asked about their own price and stock; then the grounding check judges it as a clarification. A refused, failed or slow check means Neo asks its own fixed question for that task instead. Neo's fixed questions skip the model check. The same applies to a question that becomes a clarification only through low planner confidence; a question the existing shape rules would discard (too long, not one question, Pidgin wording) is replaced without a model call. The outcome is recorded with the turn as `clarificationCheck`, with the judged question, Neo's fallback question and `asked` (whether the turn actually asked a question). Replay audits ask a candidate's question only when it is the question production asked or the exact question production's frozen check approved; any other planner question has no verdict offline and fails closed to Neo's recorded fallback question, or to the default question when the turn recorded no check (Neo's own question was asked, or the recording predates the check).
- **No automatic menu:** a plain reply or clarification is plain text. Buttons appear only where a step builds them for a choice that is actually pending.
- **Menu buttons elsewhere:** where Neo still shows a general menu (support updates, order-tracking recovery, the buyer workflow reminder and the Homes entry), it offers only the features the owner has confirmed in `CONFIRMED_FEATURES` (`platform/neo-api/src/shared/confirmed-features.ts`). With none confirmed the Homes entry is plain text. Answers about what Neo can do are built from the capabilities switched on for the chat, not from that list.

## 2. Describe a need

- **Best response display:** Reply with one sentence showing what Neo understood. If one essential detail is missing, ask only that question—never open a form.
- **What the buyer sees:** A short recap of what Neo understood; one question only if essential
- **How the buyer interacts:** Confirm the recap, correct it in natural language, or answer one focused question
- **Recommended writing:** **Understood:** “You’re looking for an air fryer between ₦30,000 and ₦40,000.” **Missing detail:** “What size do you need?”
- **Primary action:** `Show options` or answer the one question

## 3. Browse results

- **Best response display:** Send one Meta multi-product list containing the best 3–5 products with catalogue images. Every opened product card must show `Sold by {seller}` at the start of its visible description; do not rely on Meta's brand field alone. Add `Show more` for the rest. Open the buyer Flow only when filters or comparison are needed. Never send several separate images before the list.
- **What the buyer sees:** Product options with image, price, seller, stock, location, and useful trust details
- **How the buyer interacts:** Scroll or open the product list, select one item or up to three to compare, or edit filters
- **Recommended writing:** **Results:** “Here are the best current matches.” **No stock:** “I couldn’t find ‘Fitbit Air’ in stock right now.” **Reviewed external fallback:** “I couldn’t find a current Neo seller option. This is a currently listed option from {provider}; you’ll complete checkout with that provider.”
- **Primary action:** `View options`, `Change filters`, or `Browse categories`

When the default-off hybrid-supply route is enabled and the native catalogue has no current match, Neo may show a separate external-provider list. It labels the provider, listing price, freshness, and only a provider-supplied delivery estimate; it never describes the result as Neo stock. Choosing it opens a provider checkout CTA with the explicit statement that Neo has not created an order, taken payment, or confirmed availability. The separately default-off comparison variant keeps `Neo sellers` and `External checkout` in different sections: only a Neo seller choice enters the Neo cart and checkout path.

## 4. Inspect an offer

- **Best response display:** Show one large image first, then name, price, seller, stock, variant, trust, and one large `Select this offer` button. Hide secondary information lower on the screen.
- **What the buyer sees:** Product image, seller/trust details, variants, price, stock, delivery note, and return-help note
- **How the buyer interacts:** Swipe/scroll through details, choose a variant, then select, compare, or return
- **Recommended writing:** “Here’s the current offer from {seller}. Choose a variant before adding it to your cart.”
- **Primary action:** `Select this offer`, `Compare`, or `Back to results`

## 5. Build the cart

- **Best response display:** Show one simple one-store cart with large quantity controls and the total fixed near the primary action. If stores are mixed, stop and show a short store-choice list.
- **What the buyer sees:** One-store cart with items, quantity controls, subtotal, and any unavailable item
- **How the buyer interacts:** Increase/decrease quantity, remove items, add another item, or choose which store to keep
- **Recommended writing:** **Ready:** “Your cart is ready to review.” **Mixed stores:** “Neo checks out one store at a time. Which store would you like to continue with?”
- **Primary action:** `Continue to delivery`, `Edit cart`, or choose a store

## 6. Checkout in one Flow

- **Best response display:** One `Checkout` CTA opens one four-step Flow containing Address, Delivery, Payment Method, and Review. A direct native-cart launch uses the technical `ADDRESS_ENTRY` screen because Meta entry screens cannot have incoming Flow routes; the ordinary in-Flow checkout step remains `ADDRESS`. Prefill the buyer's most recently confirmed address, delivery window, and payment method, but always request a fresh courier quote.
- **What the buyer sees:** One continuous mobile checkout rather than separate address, delivery, or payment tasks
- **How the buyer interacts:** Complete or review delivery details, optionally share location, continue through the quote and payment method, review the full checkout, or cancel
- **Recommended writing:** “Where should this order be delivered?” Then: “Add any landmark or delivery instruction that will help the rider.”
- **Primary action:** `Checkout`, then `Get delivery quote`, `Share location`, or `Cancel` inside the same Flow

## 7. Review delivery quote

- **Best response display:** Show one quote card with the fee largest, then timing and expiry. Put `Use this quote` first and `Change address` second.
- **What the buyer sees:** Delivery service, fee, useful timing, limitations, and expiry
- **How the buyer interacts:** Read the quote, accept it, go back to edit the address, or request help
- **Recommended writing:** **Quote:** “Delivery is ₦{fee}. This quote expires at {time}.” **Unavailable:** “Delivery isn’t available for this address right now. Your cart is still saved.”
- **Primary action:** `Use this quote`, `Change address`, or `Get help`

## 8. Choose payment

- **Best response display:** If one method is available, show it as already selected with `Continue`. Show a choice list only when at least two real methods are available.
- **What the buyer sees:** Only available payment methods and a concise safety note
- **How the buyer interacts:** Select one available method with a radio choice, then continue or go back
- **Recommended writing:** “How would you like to pay?” Then: “Never enter your PIN, OTP, card details, or bank login here.”
- **Primary action:** Select payment method or `Back`

## 9. Review checkout

- **Best response display:** Show one vertical summary in this order: items, address, delivery fee, payment method, total. Put `This does not place your order` directly above the button.
- **What the buyer sees:** Seller, products, quantities, address, delivery, payment method, and full total
- **How the buyer interacts:** Scroll through the summary, go back to edit any section, then return to WhatsApp for the final `Pay Now`, `Edit Checkout`, or `Cancel` boundary
- **Recommended writing:** “Please check everything below. Completing this review will not place your order.”
- **Primary action:** `Continue`, `Back`, or `Cancel`

## 10. Review and choose whether to pay

- **Best response display:** Return to WhatsApp with the selected product image, then one scannable final checkout summary in this order: items, delivery service/window/fee, address, payment method, total. Show exactly three buttons: `Pay Now`, `Edit Checkout`, and `Cancel`. After `Pay Now`, show the product image with the payment request—not an order-confirmed receipt. No extra menu.
- **What the buyer sees:** The current items, address, delivery quote, total, and an explicit boundary before Neo creates the payment-pending checkout
- **How the buyer interacts:** Tap `Pay Now` to create the awaiting-payment order, `Edit Checkout` to reopen the same Flow with the staged details prefilled, or `Cancel`; free text cannot create the pending checkout or reserve stock
- **Recommended writing:** **Before:** “Please check this checkout. No order, stock reservation, or payment request exists until you tap Pay Now.” **After:** “Order {reference} is awaiting payment.”
- **Primary action:** `Pay Now`, `Edit Checkout`, or `Cancel`

## 11. Important detail changed

- **Best response display:** Show a warning first, then the old and new values on consecutive lines. Disable the old `Pay Now` action and require a fresh review.
- **What the buyer sees:** The old and new price, product name, option, shop, quote, address, description, or cart detail, and the new picture. Of an option only the parts that differ. Long texts start just before the first difference; if both would still read the same, Neo says that it changed in a part that is not shown.
- **Length:** The review with its buttons always fits one WhatsApp message (1,024 characters). In a cart each change says which item it is about, or `Whole order:`. Prices are per piece and say `each` when there is more than one. When not everything fits, price and total stay, then option, name, shop, description and picture; the rest is counted with the items it is about. Every later message with that `Pay Now` button repeats the changes.
- **When Neo asks again:** Only when something the buyer was shown or pays changed, or can no longer be delivered as agreed. A different stock count does not ask again while enough is left; neither does a change to another size. Too little stock, a withdrawn product, or a paused or suspended shop stops the checkout and creates nothing.
- **How the buyer interacts:** Compare highlighted old/new values, accept the refreshed review, edit, or cancel
- **Recommended writing:** “{fact} changed from {old} to {new}. Please review the updated checkout before continuing to payment.”
- **Primary action:** `Review changes` or `Cancel`

## 12. Pay

- **Best response display:** Send one message with amount, checkout reference, and either one secure payment button or clearly grouped transfer details. Later messages show status only.
- **What the buyer sees:** Order reference, amount, secure instructions, expiry, and `Awaiting payment` state. The order exists as the single source of truth but is not described as confirmed or paid.
- **How the buyer interacts:** Open the secure provider page or use transfer details, then return to WhatsApp for status
- **Recommended writing:** **Awaiting:** “We’re waiting for your payment of ₦{amount}.” **Checking:** “We’re checking your payment. Please don’t pay again.”
- **Primary action:** `Pay securely`, `Check payment`, or `Get help`

## 13. Upload payment evidence

- **Best response display:** After upload, show one receipt message and `View payment status`. Never send the private image back into chat. Provider confirmation remains authoritative; uploaded evidence starts review and never confirms payment by itself.
- **What the buyer sees:** Acknowledgement that the file was received for review—not that payment is confirmed
- **How the buyer interacts:** Attach an image/document, preview it in WhatsApp, send once, then monitor status
- **Recommended writing:** “Your payment evidence was received securely. We’ll update you after it has been checked.”
- **Primary action:** `View payment status`

## 14. Receive confirmation and view purchases

- **Best response display:** Only after the provider confirms settlement, send one message that states `Payment confirmed` first and `Your order {reference} is now confirmed` second, followed by one order-bound `Track order` action. When asked what the buyer has purchased, show a buyer-owned list with the item name first and each current status.
- **What the buyer sees:** Provider-backed payment confirmation, order confirmation, the durable reference, and their recent purchased items with current statuses
- **How the buyer interacts:** Receive the confirmation automatically, tap `Track order`, ask “What items have I purchased?”, or choose an item from the bounded list
- **Recommended writing:** **Confirmation:** “Payment confirmed. We received ₦{amount} for checkout {reference}. Your order {reference} is now confirmed.” **History:** “Here are your purchases and their current status.”
- **Primary action:** `Track order`, choose a purchased item, or `Get help`

## 15. Follow delivery

- **Best response display:** After order confirmation, send meaningful seller and delivery milestones. An owned-item tracking request returns the item, order/payment/delivery states, tracking number, and three latest courier events directly in WhatsApp; do not simulate a live map. The protected web timeline remains optional when the buyer explicitly asks for web or needs a persistent record.
- **What the buyer sees:** Seller acceptance, preparation state, current delivery stage, last update, expected next event, and help action
- **How the buyer interacts:** Say the purchased item name, such as “Where is my Lagos glow wig?”, choose it when more than one purchase matches, refresh the native timeline, or start help. The buyer does not need to remember or type the order reference for a read-only status check.
- **Recommended writing:** **Accepted:** “{seller} accepted your order.” **Preparing:** “{seller} is preparing your order.” **Dispatched:** “Your order is on the way.” **Delayed:** “Your delivery needs attention. We’re checking it now.”
- **Primary action:** `Refresh status`, `Return help`, or `Get help`

## 16. Cancel an eligible order

- **Best response display:** Show one warning with exactly two choices: `Confirm cancellation` and `Keep order`.
- **What the buyer sees:** Whether cancellation is still available and what it will affect
- **How the buyer interacts:** Review consequences, then make a destructive confirm/keep-order choice
- **Recommended writing:** **Before action:** “Cancel order {reference}? We’ll show any refund step after cancellation is confirmed.” **Unavailable:** “This order can’t be cancelled at its current stage.”
- **Primary action:** `Confirm cancellation`, `Keep order`, or `Get help`

## 17. Request a refund

- **Best response display:** Show one refund-status card containing amount, stage, owner, and next-update time. Update the same case instead of opening another.
- **What the buyer sees:** Refund eligibility, amount, reason, current status, and next update
- **How the buyer interacts:** Choose/provide a reason, submit once, then monitor the same request
- **Recommended writing:** **Opened:** “Your refund request is open.” **Pending:** “Your refund is in progress. We’ll update you by {time}.” **Done:** “Your refund of ₦{amount} is complete.”
- **Primary action:** `Request refund` or `View status`

## 18. Return or dispute

- **Best response display:** Keep the intake in WhatsApp: show a short issue list, ask for one concise description, request one private image/document, then return the case reference and status in chat.
- **What the buyer sees:** Eligible issue types, evidence needed, case owner, status, and next update
- **How the buyer interacts:** Choose an issue, describe what happened, attach one relevant image/document, then track the case in chat. The protected web case remains available only for explicit persistent viewing or authorised operations.
- **Recommended writing:** “What went wrong with order {reference}?” Then: “Your case is open. We’ll update you by {time}.”
- **Primary action:** Choose issue, attach evidence, `Cancel return`, or `Get help`

## 19. Upload private evidence

- **Best response display:** Accept the WhatsApp image/document into private order-bound storage, never echo it back, and return only a receipt. Authorised viewing, replace/remove controls, and decision context stay on the protected evidence page.
- **What the buyer sees:** Evidence purpose, privacy note, submission receipt, case reference, and current status—not the sensitive file echoed into chat
- **How the buyer interacts:** Attach one image/document, send once, then wait for the case receipt or retry if secure retrieval fails
- **Recommended writing:** “Attach one relevant photo or document. Neo stores it privately for this case and will never echo the file into chat.”
- **Primary action:** Attach evidence or `Cancel return`

## 20. Leave a review

- **Best response display:** The delivered milestone includes native 1–5-star actions plus `Track order` and `Get help`. Selecting a rating submits it through the verified-order review path; a buyer can instead send a rating with an optional short comment.
- **What the buyer sees:** Delivery confirmation, rating choices, support access, optional comment, product/seller, and publication note
- **How the buyer interacts:** Select 1–5 stars directly from the delivered message, optionally type a comment, preview, and submit, or open support
- **Recommended writing:** “How would you rate this order from 1 to 5?” Then: “Add a short comment if you’d like.”
- **Primary action:** `Submit review` or `Not now`

## 21. Reorder

- **Best response display:** Show one message saying a new cart was created, then open the editable cart with changed/unavailable items clearly marked.
- **What the buyer sees:** Current availability, current price, unavailable items, and editable new cart
- **How the buyer interacts:** Tap reorder, inspect the newly built cart, edit quantities/items, then continue or cancel
- **Recommended writing:** “I’ve created a new cart using today’s price and stock.”
- **Primary action:** `Review new cart` or `Cancel`

## 22. Save an unavailable request

- **Best response display:** Ask one plain yes/no consent question with `Notify me` and `No thanks`.
- **What the buyer sees:** The exact product/request Neo may remember and notification purpose
- **How the buyer interacts:** Make a clear yes/no consent choice; no form is needed
- **Recommended writing:** “Would you like Neo to notify you when this becomes available?”
- **Primary action:** `Notify me` or `No thanks`

## 23. Control notifications

- **Best response display:** Use buttons for one simple choice. For several settings, use one page with labelled toggles and one `Save preferences` button.
- **What the buyer sees:** Current consent, alert types, quiet hours, and opt-out
- **How the buyer interacts:** Toggle specific alert types, adjust quiet hours, save, or turn everything off
- **Recommended writing:** “Choose which updates you want from Neo. You can change this at any time.”
- **Primary action:** Update preference or `Turn off all`

## 24. Request privacy deletion

- **Best response display:** Show one confirmation followed by a simple progress timeline. Never show `Complete` until deletion is genuinely finished.
- **What the buyer sees:** Request scope, confirmation reference, current stage, and next update
- **How the buyer interacts:** Review the scope, explicitly confirm, then track the same request; no repeated intake
- **Recommended writing:** **Received:** “We’ve received your deletion request.” **In progress:** “Your request is still in progress.” **Done:** “Your deletion request is complete.”
- **Primary action:** `Confirm request` or `View status`

## 25. Return later

- **Best response display:** Show one recap containing the task and anything that changed, with only `Continue` and `Cancel this task`.
- **What the buyer sees:** The most relevant unfinished task, anything that changed, and two choices
- **How the buyer interacts:** Read the recap, then continue the refreshed checkpoint or close only that task
- **Recommended writing:** “Welcome back. You were reviewing an order from {seller}. {changed_fact}”
- **Primary action:** `Continue` or `Cancel this task`

# Buyer Flow screen recommendations

## `FILTERS`

- **Best response display:** Use one short, single-column form. Prefill known values, show only filters with real options, and put the most useful fields first.
- **What appears:** Budget, colour, size, brand, seller location/trust, sort, and delivery preference
- **How the buyer interacts:** Enter price bounds and choose filter values, then show offers
- **Image guidance:** No image needed

## `OFFERS`

- **Best response display:** Show the best 3–5 compact text rows with price and seller visible. Add `Show more`. Do not send separate images; the large image belongs on `DETAIL`.
- **What appears:** Up to 20 offers; choose one or up to three
- **How the buyer interacts:** Select one offer for detail or up to three for comparison
- **Image guidance:** Consider thumbnails only if they do not hide price, seller, stock, and variant details

## `COMPARE`

- **Best response display:** Show two or three offers using identical labels and ordering. Make the entire offer row selectable.
- **What appears:** Two or three shortlisted offers
- **How the buyer interacts:** Compare aligned facts, select one radio option, then open its detail
- **Image guidance:** Images are optional; comparable facts come first

## `DETAIL`

- **Best response display:** Show one large image first, then price, seller, variant, stock, trust, and one large `Select this offer` button.
- **What appears:** Product image, description, variant, seller, price, trust, location, stock, delivery, and return help
- **How the buyer interacts:** Scroll the complete detail, then select the offer or go back
- **Image guidance:** **Keep image prominent here**

## `SHOP`

- **Best response display:** Show a short list with shop name, trust state, location, and matching-item count. Make the entire row selectable.
- **What appears:** Matching shops and the one-store rule
- **How the buyer interacts:** Select exactly one shop before viewing its products
- **Image guidance:** No image required; trust and matching-item count matter more

## `PRODUCTS`

- **Best response display:** Show 3–5 products with name, seller, price, and stock. Send the buyer to product detail when an image is needed for recognition.
- **What appears:** Products from the chosen shop and quantity
- **How the buyer interacts:** Select a product, enter quantity, and add it to the Flow cart
- **Image guidance:** Use compact thumbnails only when names are not enough to identify products

## `CART`

- **Best response display:** Show one cart summary with subtotal and only two choices: `Add another product` or `Continue`.
- **What appears:** Cart subtotal and add-more/checkout actions
- **How the buyer interacts:** Choose to add another product or continue to checkout
- **Image guidance:** Images are optional; total and editability come first

## `ADDRESS`

- **Best response display:** Use one single-column form with a progress label, large field labels, prefilled values, and optional fields last.
- **What appears:** Delivery form
- **How the buyer interacts:** Complete required address fields and optional instructions, then request a quote
- **Recovery:** If the seller has not confirmed a private courier handoff point or the courier cannot quote, keep the cart and entered buyer address on this screen and show the exact human-readable reason. Never replace it with a generic “Something went wrong” message.
- **Image guidance:** No image needed

## `ADDRESS_ENTRY`

- **Best response display:** Match `ADDRESS`; this is only the technical launch copy used when a saved native cart opens checkout directly because Meta entry screens cannot have incoming Flow routes.
- **What appears:** The same delivery form and prefilled values as `ADDRESS`
- **How the buyer interacts:** Complete required address fields and optional instructions, then request a quote
- **Image guidance:** No image needed

## `DELIVERY`

- **Best response display:** Show one quote card with fee first, then timing and expiry. No image.
- **What appears:** Fee, timing, expiry, and “no rider booked yet” notice
- **How the buyer interacts:** Accept the current quote or go back before it expires
- **Image guidance:** No image needed

## `PAYMENT`

- **Best response display:** With one method, show a selected-method summary and `Continue`; do not show a one-item radio list.
- **What appears:** Available payment method and safety note
- **How the buyer interacts:** Select the available method and continue to review
- **Image guidance:** No decorative provider logo needed

## `REVIEW`

- **Best response display:** Show one grouped vertical summary with the total prominent and the separate-confirmation warning immediately above the button.
- **What appears:** Shop, cart, total, address, and separate-confirmation warning
- **How the buyer interacts:** Review everything, go back if needed, then leave the Flow for separate confirmation
- **Image guidance:** In WhatsApp, send the selected product image immediately before the summary so totals and the warning remain together in the action message.

# Seller journey

## 1. Use an existing shop

- **Best response display:** One chat summary with up to three native quick actions. Never prefer the seller dashboard merely because an application URL is configured; web is an explicit persistent-workspace choice.
- **What the seller sees:** Store name, setup progress, urgent work, and one recommendation
- **How the seller interacts:** WhatsApp no longer opens shops. After a search, “I want to start selling” leaves the buyer’s results available. Personal listings are unavailable in chat. Existing owners can still use their shop. `Connect shop` opens one owner-bound protected link; it never asks for a Meta token, phone number, or catalog details in chat. A returning seller instead receives the contextual current-work summary. Persistent multi-record work opens only when the chosen task needs it.
- **Existing-shop path:** `Connect shop` → protected Meta Embedded Signup → select one catalog returned by the authorized business → review every ready, needs-review, conflict, and rejected item → confirm the exact preview → import unpublished Neo drafts. `Disconnect Meta business` opens an exact second review; confirmation revokes remote access, cancels open previews, and purges Neo's encrypted token without deleting imported drafts. Neo never silently discovers a catalog, exposes the server token to the browser, publishes imported products, or enables an implied two-way sync.
- **Merchant-system path:** A separately authorized merchant-system connection keeps the provider as the source of truth. Provider-backed catalogue, inventory, sales, unpaid-order, and low-stock reads use the existing seller read tools with source and freshness evidence. Creating a provider order or reminder starts with a read-only exact preview, then explicit confirmation and reconciliation; no live merchant-system route is available and no partner integration is planned.
- **Forwarded-product rule:** A forwarded text or photo from a known seller enters the ordinary saved-draft review path. A structured forwarded product reference (`catalog_id` plus `product_retailer_id`) may open the protected catalog path, but cannot supply a complete listing or bypass Meta authorization.
- **Recommended writing:** **Returning:** “Welcome back to {store}. You have {count} item(s) needing attention.” **Personal sale:** Explain that no shop was opened and listing is unavailable. Suggest checking condition, faults and price privately. Do not ask for photos or send a link.
- **Primary action:** `Connect shop`, `View attention`, `Add a product`, or `Continue setup`

## 2. Complete store setup

- **Best response display:** Persistent web checklist and progress; chat announces only the next incomplete step. A generated shop name exposes one `Name shop` action, never a general edit menu.
- **What the seller sees:** Business/store details, completed steps, the next missing step, a private courier handoff setup, and a clear warning that the shop name can be changed once
- **How the seller interacts:** Send the desired name as plain text, review the exact old/new names, then choose `Confirm shop name` or `Cancel`. Confirmation updates the owner-bound merchant and store atomically, records an audit event, keeps the stable store URL, and permanently consumes the one allowed name change. Duplicate confirmation is harmless; a different later name is refused.
- **Recommended writing:** **Prompt:** “Your shop is currently {generated_name}. Send the new name. You can change it only once.” **Review:** “Change your shop name from {old} to {new}? You can do this only once.” **Done:** “Your shop is now {new}. This was your one allowed name change.”
- **Primary action:** `Name shop` until used; then only the highest-priority incomplete setup action
- **Private handoff rule:** A seller does not need a public physical shop. Before delivery can be quoted, they add a private home, workspace, warehouse, agreed rider pickup point, or drop-off point. This address is never shown to buyers and never replaces that same user's buyer delivery addresses.
- **Order-bound handoff link:** When a paid order cannot be accepted because no handoff point is saved, `Add handoff point` opens a page bound to that order. The WhatsApp button signs the seller in once, within 15 minutes. The page stays valid for 30 minutes and saves once; a newer link for the same order replaces it. Tapping the button again reaches the page only in a browser still signed in to that shop, otherwise a recovery page says how to get a new link. The page still needs the signed-in shop owner, and the order is checked when it loads and again, with the order held, when it saves. After a save the browser moves to the handoff page, and the used link says it has been used. A link that is expired, replaced, altered, someone else's, or for a changed order saves nothing and says so. Saving the point never accepts the order.

## 3. Verify identity

- **Best response display:** Purpose/consent page followed by a secure provider CTA; chat displays status only, never identity input.
- **What the seller sees:** Purpose, consent, protected handoff, and submitted/checking/verified/failed state
- **How the seller interacts:** Read purpose/consent, open the secure provider step, return, and refresh the result
- **Recommended writing:** “We need to verify your identity before protected financial activity. Do not send your NIN in chat.”
- **Primary action:** `Start secure verification`, `Try again`, or `Get help`

## 4. Add payout account

- **Best response display:** Protected form followed by a resolved-name confirmation card with two buttons.
- **What the seller sees:** Bank, account-number entry, resolved account name, review state, and cooling period
- **How the seller interacts:** Select bank, enter account number, resolve the name, then explicitly confirm or reject it
- **Recommended writing:** “We found this account name: **{resolved_name}**. Is this your account?”
- **Primary action:** `Yes, confirm`, `No, change it`, or `Cancel`

## 5. Start a product draft

- **Best response display:** One prompt at a time in chat or one structured web form, with visible saved progress.
- **What the seller sees:** Saved draft progress and the next missing required field
- **How the seller interacts:** Type product details naturally, forward text/photo for extraction, review an imported Meta draft, or open the form; save after each valid answer. Clearly labelled name, category, description, price, or stock facts are saved even when supplied before the requested field, and Neo still asks only for the actual next missing field. Forwarded/imported facts remain untrusted draft input until the buyer-facing review and separate publication confirmation.
- **Recommended writing:** “Let’s add your product. First, what should buyers call it?”
- **Primary action:** Answer the field. Arbitrary text questions do not show reply buttons.

## 6. Add product details

- **Best response display:** Inline form validation or one concise chat correction; keep all valid fields visible.
- **What the seller sees:** Name, category, description, price, stock, variants, and validation messages
- **How the seller interacts:** Fill/edit fields in any safe order; inline validation keeps valid work, remembers every clearly labelled required fact supplied early, and focuses the next error
- **Recommended writing:** **Saved:** “Draft saved. Next, add {missing_field}.” **Invalid:** “Please enter the price in naira, for example ₦25,000.”
- **Primary action:** Send the requested value. Buttons appear only for a bounded decision such as review, photo choice, publication, or cancellation.

## 7. Add product images

- **Best response display:** Show one image preview with replace/remove controls; avoid sending a gallery as separate chat messages.
- **What the seller sees:** Image preview, upload progress, success/error, and current primary image
- **How the seller interacts:** Attach/select an image, preview it, replace/remove if wrong, then choose the primary image
- **Recommended writing:** **Prompt:** “Add a clear photo that shows the product. You can change it before publishing.” **Failure:** “I couldn’t verify that photo, so I did not save it. Your other draft details are unchanged.” Never expose provider, hash, storage, or metadata diagnostics to the seller.
- **Primary action:** `Add photo`, `Use this photo`, or `Remove`; after a failed upload, only `Try photo again` or `Continue without photo`

## 8. Review product

- **Best response display:** Use an image-led buyer preview with grouped price, stock, variants, and visibility.
- **What the seller sees:** Buyer-facing image, name, description, variants, price, stock, seller, and visibility
- **How the seller interacts:** Scroll the buyer preview, jump back to edit a section, then choose publish or keep draft
- **Recommended writing:** “This is what buyers will see. Check the price, stock, variants, and photos before publishing.”
- **Primary action:** `Publish`, `Edit details`, or `Keep as draft`

## 9. Publish product

- **Best response display:** Send one final summary with `Confirm publish` and `Cancel`; follow with one publication result.
- **What the seller sees:** Final publication confirmation and resulting live/failed state
- **How the seller interacts:** Use one explicit publish confirmation; a form save or uploaded photo cannot publish by itself
- **Recommended writing:** **Before:** “Publish {product} at ₦{price} with {stock} available?” **Done:** “{product} is now published.”
- **Primary action:** `Confirm publish` or `Cancel`

## 10. Maintain catalogue

- **Best response display:** Use a scannable web product grid/list with thumbnail, status badge, stock, and quick actions.
- **What the seller sees:** Product list with image, price, stock, visibility, issue, and last update
- **How the seller interacts:** Search/filter listings, open one, edit values, preview consequential visibility/stock changes, then save
- **Recommended writing:** **Low stock:** “{product} has only {count} left.” **Hidden:** “This product is hidden from buyers.”
- **Primary action:** `Edit`, `Restock`, `Hide`, or `Publish`

## 11. See work needing attention

- **Best response display:** Use one prioritised list; each row shows the issue and opens the source workflow.
- **What the seller sees:** Orders, delivery exceptions, disputes, verification, payout, and product problems in priority order
- **How the seller interacts:** Scan the prioritised list and open one source task; filters can narrow by work type
- **Recommended writing:** “Here’s what needs your attention now.”
- **Primary action:** Open the highest-priority item

## 12. Review an order

- **Best response display:** Use an order list first, then one full detail view with only valid next actions.
- **What the seller sees:** Order items, buyer-safe details, payment readiness, delivery need, timeline, and allowed actions
- **How the seller interacts:** Choose an order from the list, inspect full detail, then select one currently allowed action
- **Recommended writing:** “Review {product name} before accepting it.” Keep the internal order reference out of normal seller copy.
- **Primary action:** `Accept order`, permitted alternative, or `Get help`

## 13. Accept order

- **Best response display:** Show one exact order confirmation with the current private courier handoff point and accept/update/not-now actions.
- **What the seller sees:** Exact order, current handoff point, and effect of acceptance
- **How the seller interacts:** Confirm the current handoff point, open the protected update page, or defer. A missing, changed, stale, or free-text action cannot accept the order.
- **Recommended writing:** “Accept {product name} and start preparing it? Current courier handoff: {private_handoff}.” Keep the internal order reference in the bound action only.
- **Primary action:** `Confirm acceptance`, `Update handoff`, or `Not now`

## 14. Prepare order

- **Best response display:** Display a compact fulfilment stepper and only the next legal action.
- **What the seller sees:** Current preparation stage and next valid action
- **How the seller interacts:** Move forward one legal stage at a time; revisit detail or ask for help without changing state
- **Recommended writing:** “Order {reference} is being prepared. Mark it ready only when it is packed.”
- **Primary action:** `Mark ready` or `View order`

## 15. Review dispatch

- **Best response display:** Show one delivery/handoff summary with a protected confirmation action.
- **What the seller sees:** Delivery quote/booking, address summary, courier state, and handoff effect
- **How the seller interacts:** Review delivery facts, then explicitly confirm handoff; duplicate/stale submissions show current state
- **Recommended writing:** “Review the delivery details before dispatching order {reference}.”
- **Primary action:** `Confirm dispatch` or `Get help`

## 16. Follow delivery

- **Best response display:** Display a concise chat status and a persistent web timeline for full detail.
- **What the seller sees:** Courier timeline, last update, next event, and exception
- **How the seller interacts:** Read passive status, open timeline detail, or start help from the same order
- **Recommended writing:** **On the way:** “Order {reference} is on the way.” **Unclear:** “We’re checking this delivery. Don’t book it again.”
- **Primary action:** `View tracking` or `Get help`

## 17. View customers

- **Best response display:** Use a searchable customer list, then one customer detail view.
- **What the seller sees:** Seller-owned customers, useful purchase context, and consent state
- **How the seller interacts:** Search/select a customer, inspect permitted context, then choose an available follow-up
- **Recommended writing:** “Choose a customer to view their purchase history and available follow-up actions.”
- **Primary action:** Choose customer

## 18. Send customer follow-up

- **Best response display:** Show recipient and exact message in one preview card with confirm/edit/cancel.
- **What the seller sees:** Exact recipient, exact message, reason it is allowed, and opt-out state
- **How the seller interacts:** Review recipient and message, edit if allowed, then confirm one send or cancel
- **Recommended writing:** **Allowed:** “Review the recipient and message before sending.” **Opted out:** “This customer has opted out of follow-up messages.”
- **Primary action:** `Confirm send`, `Edit`, or `Cancel`

## 19. Understand earnings

- **Best response display:** Use separate balance cards for held, eligible, pending, paid, and reversed money.
- **What the seller sees:** Separate held, eligible, pending, paid, reversed, and disputed amounts
- **How the seller interacts:** Scan balance cards, filter/open line items, and follow the reason or next action
- **Recommended writing:** “You have ₦{eligible} available for payout and ₦{held} on hold.”
- **Primary action:** `View details`, `Resolve hold`, or `Request payout`

## 20. Confirm payout

- **Best response display:** Show one protected recipient-and-amount confirmation card; no decorative imagery.
- **What the seller sees:** Resolved recipient, masked account, amount, fees, and balance effect
- **How the seller interacts:** Review recipient and amount, then make one protected confirm/cancel choice
- **Recommended writing:** “Send ₦{amount} to {resolved_name} ••••{last4}?”
- **Primary action:** `Confirm payout` or `Cancel`

## 21. Follow payout

- **Best response display:** Use one persistent payout timeline/status card and concise WhatsApp updates.
- **What the seller sees:** Submitted/checking/paid/failed/reversed status and latest update
- **How the seller interacts:** Monitor the existing transfer; refresh/view detail or get help—never create another while checking
- **Recommended writing:** **Checking:** “We’re checking this payout. Don’t request it again.” **Paid:** “Payout completed.”
- **Primary action:** `View status` or `Get help`

## 22. Return later

- **Best response display:** Send one recap with a deep link to the exact source task and two choices.
- **What the seller sees:** Exact unfinished product, order, customer, verification, or payout task
- **How the seller interacts:** Read the refreshed recap, continue at the source task, or close only that checkpoint
- **Recommended writing:** “Welcome back. You were {task}. {changed_fact}”
- **Primary action:** `Continue` or `Close this task`

# Creator and affiliate journey

## 1. Request creator access

- **Best response display:** Protected phone-number form followed by one WhatsApp magic-link message.
- **What the creator sees:** Phone-number form, check-WhatsApp state, and secure sign-in link
- **How the creator interacts:** Enter the connected phone number, submit once, then open the one-time link in WhatsApp
- **Recommended writing:** “Enter the WhatsApp number connected to your creator profile. We’ll send you a secure link.”
- **Primary action:** `Send secure link`

## 2. Enter creator workspace

- **Best response display:** Use a web dashboard with summary cards for campaigns, links, earnings, and support.
- **What the creator sees:** Proposed home should show campaigns, links, activity, earnings, and support
- **How the creator interacts:** Scan summary cards, then open the relevant campaign, link, earnings, or support area
- **Recommended writing:** “Welcome back, {name}. Here’s your creator activity.”
- **Primary action:** `View campaigns`, `View earnings`, or `Get help`

## 3. Find a campaign

- **Best response display:** Use visual campaign cards/list with one image, terms, dates, and status per campaign.
- **What the creator sees:** Campaign image, products, commission terms, attribution window, dates, restrictions, and status
- **How the creator interacts:** Browse/filter campaign cards, open one, review terms, then join or return
- **Recommended writing:** “Review the campaign terms before creating a link.”
- **Primary action:** `View products`, `Join campaign`, or `Back`

## 4. Inspect a campaign product

- **Best response display:** Use one image-led product detail page with campaign terms beside the primary CTA.
- **What the creator sees:** Product image, current availability, seller, campaign terms, and expected commission basis
- **How the creator interacts:** Inspect the image/facts, move between eligible products, then choose one for link creation
- **Recommended writing:** “Share this product using your Neo link to receive eligible attribution.”
- **Primary action:** `Create link` or `Back`

## 5. Create and share a link

- **Best response display:** Show one link card with copy and native-share actions plus active/expired status.
- **What the creator sees:** Unique link, selected product/campaign, terms reminder, copy/share controls, and active/expired state
- **How the creator interacts:** Create once, copy or open the native share sheet, and return to manage link status
- **Recommended writing:** **Ready:** “Your link is ready to share.” **Unavailable:** “This campaign is no longer available, so a new link can’t be created.”
- **Primary action:** `Copy link`, `Share`, or `Choose another product`

## 6. See clicks and orders

- **Best response display:** Use compact metric cards and a filtered attributed-order list; do not dump analytics into chat.
- **What the creator sees:** Separate clicks, attributed orders, and qualifying-order totals
- **How the creator interacts:** Change date/campaign filters, compare summary metrics, then drill into attributed orders
- **Recommended writing:** “Your links received {clicks} clicks and {orders} qualifying order(s).”
- **Primary action:** `View orders`

## 7. Understand commission

- **Best response display:** Show the creator's held/eligible/processing/paid totals and latest transfer state in WhatsApp first; use protected web for line-item detail and payout execution.
- **What the creator sees:** Held, eligible, reversed, and paid commission with reasons
- **How the creator interacts:** Scan balance groups, open a commission line, and follow its order/reversal explanation
- **Recommended writing:** “You have ₦{eligible} available and ₦{held} on hold.” **Reversed:** “₦{amount} was reversed because {plain_reason}.”
- **Primary action:** `View earnings` or `Get help`

## 8. Complete payout verification

- **Best response display:** Protected eligibility page with one secure provider CTA and a returned-result status card.
- **What the creator sees:** Consent, provider handoff, recipient, eligibility, and current result
- **How the creator interacts:** Give consent, open secure verification, return, and refresh the provider result
- **Recommended writing:** “Complete secure verification before requesting a payout. Never send your NIN, BVN, PIN, or OTP in chat.”
- **Primary action:** `Continue securely`, `Refresh result`, or `Get help`

## 9. Confirm payout

- **Best response display:** Show one protected recipient-and-amount confirmation card.
- **What the creator sees:** Recipient, masked account, amount, balance effect, and confirmation
- **How the creator interacts:** Review recipient/amount, then make one protected confirm/cancel choice
- **Recommended writing:** “Send ₦{amount} to {resolved_name}?”
- **Primary action:** `Confirm payout` or `Cancel`

## 10. Follow payout

- **Best response display:** Send the current payout totals and latest submitted/checking/paid/failed/reversed state in WhatsApp. The protected timeline remains available for persistent detail and execution evidence.
- **What the creator sees:** Submitted/checking/paid/failed/reversed status
- **How the creator interacts:** Monitor the existing transfer in chat, refresh status, open protected detail when needed, or get help without starting another
- **Recommended writing:** “We’re checking this payout. Don’t request it again.”
- **Primary action:** `View status` or `Get help`

## 11. Resolve a problem

- **Best response display:** Use one protected case timeline with evidence upload; WhatsApp shows acknowledgement and updates.
- **What the creator sees:** Case summary, evidence needed, owner, status, and next update
- **How the creator interacts:** Open one case, reply or upload required evidence, then monitor its timeline
- **Recommended writing:** “Your case is open. {team} is reviewing {issue}. We’ll update you by {time}.”
- **Primary action:** `Upload evidence`, `View case`, or `Reply`

# Support and operations journey

## 1. Receive a case

- **Best response display:** Use a filterable queue of compact case cards; open one persistent case workspace.
- **What the operator sees:** User, journey stage, related record, redacted summary, priority, owner, and deadline
- **How the operator interacts:** Scan/filter queue cards, open one case, then accept or send it to triage
- **User-facing writing:** “We’ve opened case {reference}. {team} will update you by {time}.”
- **Operator action:** `Accept case` or `Send to triage`

## 2. Triage and assign

- **Best response display:** Show a compact triage panel with type, priority, team, owner, and SLA together.
- **What the operator sees:** Case type, risk, impact, suggested team, SLA, and unassigned warning
- **How the operator interacts:** Set type/priority/team/owner and next-update time, then assign once
- **User-facing writing:** “Your issue is with the right team. We’ll update you by {time}.”
- **Operator action:** `Assign owner`, `Change priority`, or `Escalate`

## 3. Investigate

- **Best response display:** Use one linked chronological timeline with expandable domain/provider events and notes.
- **What the operator sees:** User timeline beside the relevant records and outside-service events
- **How the operator interacts:** Navigate linked timelines, expand exact events, add notes, request evidence, or recheck a source
- **User-facing writing:** “We’re checking the records linked to your {order/payment/delivery/payout}.”
- **Operator action:** `Request evidence`, `Recheck`, or `Escalate`

## 4. Resolve payment

- **Best response display:** Show expected and observed payment states side by side with one governed reconciliation panel.
- **What the operator sees:** Amount, order/provider references, attempts, callbacks, mismatch, and allowed remedy
- **How the operator interacts:** Compare expected/observed states, recheck the provider, preview the correction, then reconcile or escalate
- **User-facing writing:** “We’re still checking this payment. Please don’t pay again.”
- **Operator action:** `Reconcile`, `Wait for result`, or `Escalate`

## 5. Resolve refund

- **Best response display:** Use one refund attempt timeline with amount, reference, provider state, and notification preview.
- **What the operator sees:** Approved amount, reason, provider attempt, checking/final state, and user notification
- **How the operator interacts:** Enter/verify approved refund details, submit once, then poll the same attempt until final
- **User-facing writing:** **Pending:** “Your refund is in progress.” **Done:** “Your refund of ₦{amount} is complete.”
- **Operator action:** `Start approved refund`, `Poll`, or `Escalate`

## 6. Resolve delivery exception

- **Best response display:** Use one courier/order timeline with the last valid state and allowed remedies.
- **What the operator sees:** Proposed view should show quote, booking, courier timeline, last valid event, mismatch, and order state
- **How the operator interacts:** Compare courier/order timelines, recheck the provider, choose a permitted remedy, then resolve or escalate
- **User-facing writing:** “We’re checking your delivery with the courier. Your order is still recorded as {state}.”
- **Operator action:** `Recheck courier`, `Resolve`, or `Escalate`

## 7. Review identity or merchant risk

- **Best response display:** Use a protected evidence panel beside reasoned decision controls and downstream-impact preview.
- **What the operator sees:** Minimum relevant evidence, reason, timeline, permitted decisions, and downstream effect
- **How the operator interacts:** Inspect only authorised evidence, enter a reason, preview downstream impact, then decide or escalate
- **User-facing writing:** **More evidence:** “We need {specific_evidence} to continue reviewing your account.” **Decision:** “We’ve completed the review. {plain_outcome}”
- **Operator action:** `Request evidence`, `Approve`, `Reject`, `Hold`, or `Escalate`

## 8. Review dispute/private evidence

- **Best response display:** Use a protected media viewer beside the case timeline and decision controls.
- **What the operator sees:** Case facts, private media, provenance, timeline, conflicts, and allowed outcomes
- **How the operator interacts:** Open protected media, compare claims/timeline, request more evidence, then record a reasoned outcome
- **User-facing writing:** “We’re reviewing the evidence for case {reference}. We’ll update you by {time}.”
- **Operator action:** `Request evidence`, `Resolve`, or `Escalate`

## 9. Review payout recipient

- **Best response display:** Show one recipient review card with masked account, evidence, cooling state, notes, and decisions.
- **What the operator sees:** Resolved account name, masked account, provider, eligibility, cooling, notes, and decision controls
- **How the operator interacts:** Review account/provider/risk facts, enter notes, then choose one governed decision
- **User-facing writing:** “Your payout account is under review.”
- **Operator action:** `Approve`, `Reject`, `Release after cooling`, or `Revoke`

## 10. Resolve payout exception

- **Best response display:** Use one correlated payout timeline with provider balance, attempt, ledger difference, and evidence.
- **What the operator sees:** Recipient, amount, attempts, provider balance/reference, ledger mismatch, and recovery evidence
- **How the operator interacts:** Poll/reconcile the existing attempt, attach evidence/notes, then resolve once or escalate
- **User-facing writing:** “We’re checking this payout. No new request is needed.”
- **Operator action:** `Poll`, `Reconcile`, `Resolve`, or `Escalate`

## 11. Fulfil privacy deletion

- **Best response display:** Use a system-by-system progress checklist; the overall completion control stays disabled until every required row is resolved.
- **What the operator sees:** Every data location/provider, progress, proof, blocker, owner, and retry
- **How the operator interacts:** Work the checklist target by target; retry/escalate failures; overall completion remains disabled until every required row proves done
- **User-facing writing:** **In progress:** “Your deletion request is still in progress.” **Hold:** “Some data must be kept temporarily because {plain_lawful_reason}.”
- **Operator action:** `Run next action`, `Retry`, `Record hold`, or `Escalate`

## 12. Review a poor conversation

- **Best response display:** Show the redacted conversation and journey summary first, with the full technical trace below.
- **What the operator sees:** Redacted conversation, journey stage, interpretation, displayed response, actions, user impact, and expected experience
- **How the operator interacts:** Replay/inspect the trace, classify the journey break, write expected behaviour, then approve a regression or assign work
- **User-facing writing:** If user follow-up is needed: “We found an issue with your Neo experience and corrected {plain_outcome}.”
- **Operator action:** `Approve regression`, `Assign issue`, or `Close review`

## 13. Notify and resume

- **Best response display:** Show the exact user-message preview, affected subject, automation scope, and safe resume checkpoint together before the final action.
- **What the operator sees:** Resolution summary, affected records, `No automation hold` / `This subject only` / `Whole conversation` scope, exact user-message preview, and safe resume point
- **How the operator interacts:** Resolve the affected subject or release a mandatory conversation hold, preview the outgoing message and checkpoint, then notify/resume together or keep the case open
- **User-facing writing:** **Subject resolved:** “{plain_resolution}. Your other Neo activity stayed available.” **Conversation resumed:** “{plain_resolution}. You can now continue from {resume_point}.”
- **Operator action:** `Resolve subject`, `Notify and resume`, `Keep open`, or `Escalate`

# Shared failure, interruption, and return states

## Duplicate action

- **Best response display:** Show the current result in one status message/card; never render a second success.
- **What the person sees:** Current result; no second success or duplicated item
- **How the person interacts:** Open the latest status; no repeat input is required.
- **Recommended writing:** “That’s already been received. Here’s the latest status.”
- **Primary action:** `View status`

## Old or expired action

- **Best response display:** Show one expiry notice followed immediately by the refreshed action or deep link.
- **What the person sees:** What expired and a fresh version of the step
- **How the person interacts:** Review the refreshed option, then continue or cancel.
- **Recommended writing:** “This option is no longer current. I’ve refreshed it for you.”
- **Primary action:** `Review updated details`

## Important fact changed

- **Best response display:** Display old and new values together, then the refreshed review and confirmation controls.
- **What the person sees:** Old and new value highlighted
- **How the person interacts:** Compare old/new values and reconfirm, edit, or cancel.
- **Recommended writing:** “{fact} changed from {old} to {new}. Please review before continuing.”
- **Primary action:** `Review changes` or `Cancel`

## Outside service is slow

- **Best response display:** Show one persistent checking state with next-update time; update that state instead of sending repeated prompts.
- **What the person sees:** What Neo is checking, whether the person should act, and the next update
- **How the person interacts:** Monitor status or open help; do not repeat the original action.
- **Recommended writing:** “We’re checking {payment/delivery/payout}. Please don’t repeat the action. We’ll update you by {time}.”
- **Primary action:** `View status` or `Get help`

## Action failed safely

- **Best response display:** Place the error beside the preserved work and its retry/help actions.
- **What the person sees:** What did not happen, what was preserved, and a retry
- **How the person interacts:** Retry from the preserved state or open help.
- **Recommended writing:** “That didn’t go through. Your {cart/draft/case} is still saved.”
- **Primary action:** `Try again` or `Get help`

## Cancel before confirmation

- **Best response display:** Show one concise cancellation receipt stating that no consequential action occurred.
- **What the person sees:** Clear confirmation that no final action occurred
- **How the person interacts:** Make one cancel/return choice before any effect occurs.
- **Recommended writing:** “Cancelled. No {order/payment/payout/message} was submitted.”
- **Primary action:** `Return` or `Start something else`

## Cancel after submission

- **Best response display:** Replace cancellation controls with current status and only the remedies still available.
- **What the person sees:** Explanation that the action was already submitted
- **How the person interacts:** Choose among the remedies still legally available.
- **Recommended writing:** “This has already been submitted. I can help you check it or start the available {refund/return/support} route.”
- **Primary action:** Available remedy

## Switch goal

- **Best response display:** Show one short goal-change recap, then render the new results or next question.
- **What the person sees:** New goal and any old details removed
- **How the person interacts:** Continue typing the new goal or use its relevant bounded choices.
- **Recommended writing:** “Okay, let’s look for {new_goal}. I’ve removed the old {irrelevant_filters}.”
- **Primary action:** Continue new goal

## Return later

- **Best response display:** Show one refreshed recap card/message with `Continue` and `Cancel this task`.
- **What the person sees:** Unfinished task, changed facts, and two choices
- **How the person interacts:** Continue the refreshed checkpoint or close only that task.
- **Recommended writing:** “Welcome back. You were {task}. {changed_fact}”
- **Primary action:** `Continue` or `Cancel this task`

## Human support opens

- **Best response display:** Show the case reference, current SLA state, affected subject, and exact automation scope. Ordinary user-requested support keeps `Continue current task`, `Support status` and tracking for the order in question; `Shop products` and general `Track order` appear once confirmed. A mandatory whole-conversation hold remains plain text and exposes no commerce controls.
- **What the person sees:** Case reference, queue state, what is paused, what remains available, and whether support is reviewing in parallel or an assigned support person must release a whole-conversation hold
- **How the person interacts:** Continue unrelated shopping, seller work, purchase-history reads, and tracking while support reviews the case; use `Support status` or an explicit support update to add information. Order-bound address, rescheduling, delay, and return subjects remain paused without freezing unrelated Neo activity. Only a risk, security, legal, system, or other explicitly mandatory whole-conversation hold blocks automation and requires an assigned support person to resume it.
- **Recommended writing:** **Ordinary support:** “Support case {reference} is open. Support is reviewing it in parallel, and you can keep using Neo.” **Order subject:** “Your {request} for order {order_reference} is with support. That request is paused; other Neo activity remains available.” **Mandatory hold:** “Support case {reference} requires review before automated commerce can resume. An assigned Neo support person will update you by {time}.”
- **Primary action:** `Continue current task`, `Support status`, or a confirmed feature when available; no automated action only during an explicit whole-conversation hold

## Work is genuinely complete

- **Best response display:** Show one final outcome card/message with the useful reference and one logical next action.
- **What the person sees:** Plain outcome, useful reference, and logical next action
- **How the person interacts:** Read the final result, open the reference if useful, then finish or take the next logical action.
- **Recommended writing:** “{Outcome} is complete.” Add only the evidence or reference useful to the person.
- **Primary action:** Contextual next step or `Done`

## Checking job matches and reports in WhatsApp (#546)

On the first-party Commerce WhatsApp route, send “Show my job matches” for up to three openings
from the existing catalogue using confirmed preferences. Uncertain eligibility is labelled.
“Show my job reports” returns dated counts from up to three tasks, with the latest report per task.
Neither command submits an application. A new customer can ask “Abeg help me find work” to see
the limits. Starting a search, confirming a CV, purchasing monitoring and scheduling submissions
are still unavailable through this conversation.

A buyer asking “Can you contact the seller?” gets a reply explaining that nobody was contacted.
This request must not open a shop for the buyer (#951).

From `platform/neo-api` with a dedicated local `NEO_TEST_POSTGRES_URL`, run
`node --import tsx --test test/neo-job-report-tap.test.ts` to check the signed messages,
two customers, eligible and uncertain openings, reports and absence of new tasks or merchants.
