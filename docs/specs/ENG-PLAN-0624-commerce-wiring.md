# ENG-PLAN-0624: Commerce presentation-engine wiring

**Tracking issue:** #624
**Branch:** `ab/feat-0624-commerce-wiring` (from `ab/feat-0624-presentation-engine`)
**Scope:** Incrementally move Commerce WhatsApp choice points onto the shared presentation engine
(`platform/neo-api/src/shared/presentation/`), without touching payment/order confirmation, without a
migration, and without a new model call.

## 1. What this slice moves

The **category browse list** — the deterministic, static entry choice point in the buyer food/shopping
journey — is now rendered and resolved through the shared presentation engine:

- `whatsapp/neo-commerce/src/commerce-conversation.ts`
  - `categoryBrowseInteraction` builds the six categories (`Fashion`, `Beauty`, `Food`, `Gadgets`,
    `Home`, `Deals`) as `read`-effect `InteractionChoice`s. Each choice's `action.args.reply` carries
    the value the existing parser (`selectedBuyerCategory`) already recognises, so the existing
    version-checked category-selection path remains the only authority for the write.
  - `renderCategoryBrowseOffer` calls `renderPresentation` (opaque control ids, list limits, a
    serializable `PresentationOffer`) and returns the payload plus the offer.
  - `resolveCommerceCategoryBrowseOffer` consumes the offer **before any planner/model work**: a matched
    tap or typed reply (number, ordinal, exact label) is handed back as the parser value.
  - The offer is stored only when nothing is waiting on an answer (no checkout or order step, no
    unfinished seller draft or return). Otherwise the old label-id list is sent.
  - It resolves only while the session is still `buyer_discovery_search` and the list is the latest
    outbound message, so a payment notice, notification or late-event notice retires it.
  - The offer open when a turn arrived is cleared at the end of that turn, whatever the message type.
  - The inbound message is stored as the buyer sent it; only the parsers see the resolved category.
  - A tap on a list that no longer resolves (`cbrowse-` control ids) gets an out-of-date reply and writes
    no conversation state. Concurrent redeliveries are deduplicated under a per-event advisory lock.
    The reply advances `latest_processed_*` so outbox delivery does not drop it as superseded.
  - During a support hold the offer is not resolved; the normal paused path handles the message.
- Storage is the **existing** `chat_sessions.metadata_json` `presentation` field
  (`ConversationPresentationMetadata.categoryBrowseOffer` in
  `platform/neo-api/src/shared/commerce-conversation-contracts.ts`). No migration, no new table.

Why this one first: it is a small, static, all-`read` list with no financial/consequential effect, so
typed number/ordinal/label resolution is safe and the exact-quote confirmation boundary is untouched.

## 2. Inventory of Commerce choice points (and status)

**Bound** means the outbound row or button id is swapped for an engine control id when the message is sent inside an
inbound turn (`whatsapp/neo-commerce/src/commerce-bound-choices.ts`). The offer is stored in session metadata
(`presentation.choiceOffer`) against the records the turn leaves selected. A tap resolves only for that conversation,
while those records are unchanged, before it expires (30 minutes; 24 hours for a seller's order-card buttons), and until
newer bound choices are sent. A greeting's Continue / Cancel keeps the offer before it. A typed exact label also needs the message to be the latest thing Neo said. Typed numbers and words are still
read by the existing parsers. A resolved reply is the original id, so reviews and confirmations are unchanged.

| Choice point | Status |
| --- | --- |
| Category browse list (explicit browse request) | Moved (§1) |
| Recommendation, comparison and external-supply rows; "Option 1–3" buttons | Bound |
| The list sent when a checkout Flow cannot be delivered | Bound |
| Seller order and customer lists | Bound |
| Seller order card actions; seller customer follow-up buttons | Bound |
| Mixed-cart "Continue with shop" rows | Bound |
| Return issue rows, post-purchase help rows, "Return help", "Cancel return" | Bound |
| Reorder price and availability buttons | Bound |
| Product draft publish / edit / keep; photo use / remove / continue without | Bound |
| "Notify me" / "No thanks"; "Continue" / "Cancel this task" | Bound |

Left as they are:

| Choice point | Why |
| --- | --- |
| Place order, group-deal join, order remedy and privacy confirmations; product publish, seller acceptance, dispatch and follow-up confirmations; shop-name confirmation | Already bound by their own server token or digest and checked against the current record |
| Delivery-address, payment-method and buyer-checkout Flows | Already token-bound Meta Flows |
| Native product list | Provider-owned product cards |
| Rows naming their record: "Track order …", "My order …", "Reorder …", star ratings, "Join group deal" | The id names the record and the server rechecks ownership. A later tap acts on what the row says |
| Static menus and recovery buttons (add product, view orders, shop products, get help, notification settings, retry or resume checkout, and the like) | Navigation; binding adds nothing |
| Seller attention rows | Links to a page section |
| Category menu sent as clarification or no-stock recovery | Read-only category names |
| Messages sent outside an inbound turn (payment, delivery and milestone notices) | They carry only self-naming or static ids |

## 3. Safety guarantees preserved

- **Confirmation binding unchanged.** `parsePendingActionConfirmation` / `validatePendingActionConfirmation`
  (shared/pending-actions) and the digest-bound `confirm_order:{id}:{digest}` tokens are not touched;
  payment and order confirmation keep their current binding.
- **No trap.** Typed `"rice"`, a change of mind, or a new subject retires the offer and falls through to
  the existing planner/search path; a greeting falls through to the greeting reply (no menu).
- **Expiry fails closed.** `resolveOfferReply` treats a missing/unparsable `now` or an unparsable
  `expiresAt` as expired; the stored offer carries a 15-minute TTL.
- **Changed price / expired quote.** Not in this slice's blast radius: the delivery quote and payment
  amount remain owned by `pending-actions` and `advancePendingOrderConfirmation`, which re-check current
  price/quote on confirmation.
- **Ordinary chat produces no menu.** The offer resolution only fires for a stored category offer;
  greetings/thanks route through the existing greeting path.

## 4. Delivery-address choice (why it remains)

The delivery-address choice is already a **token-bound Meta Flow** with its own mint/verify cycle
(`issueWhatsAppFlowToken` / `verifyWhatsAppFlowToken` / `validateLegacyDeliveryAddressFlowToken`) bound to
the session, user, and address checkpoint. The engine's `publishedFlowReference` would only carry a
caller-minted token and would add a second render path without replacing that verification. Moving it
now, without equal regression coverage for the address/payment binding, would risk the exact-quote
boundary, so it is left unchanged and listed as remaining work.

## 5. What remains (next slices)

1. "See more" pagination for lists that exceed the 10-row limit (Commerce caps at 3–10 rows today, so pagination is a
   product change, not a mechanical move).
2. Delivery-address and payment-method Flow migration to `publishedFlowReference` (with the token mint/verify moved
   alongside).

## Known limit: read before transaction

The reply is resolved before the handling transaction, then rechecked inside it; a prompt sent in between
raises a state conflict so the event is retried. A writer that does not lock the session can still commit
between that recheck and this turn's commit.

## 6. Test coverage

`platform/neo-api/test/commerce-presentation-wiring.test.ts`: render and stored offer; tapped category;
typed number, ordinal and label; free text and greeting; re-asking; replayed, superseded and foreign taps;
non-text turn; seller step; moved-on state; newer outbound prompt; late-event notice; original inbound
text; concurrent stale taps; prompt sent between read and transaction; outbox delivery of the stale reply;
support hold.

Not covered here: price change and quote expiry. Category browse carries no price or quote, and the
confirmation paths that do are unchanged.

## 7. Behaviour change

Old category rows used the label as the row id; new rows use opaque ids that live for 15 minutes. A late
tap now gets the out-of-date reply instead of browsing. Rows sent before this change still work.

Bound rows and buttons live for 30 minutes, order-card buttons for 24 hours, and are retired by the next set of bound
choices other than a greeting's. A later tap gets the out-of-date reply, except that an expired order card for the
selected order gets a fresh card. A second tap runs nothing; it resends the first reply only while that is still current, and keeps message ids rather than reply
text. Messages sent before this change
still carry the old ids and behave as before. Coverage: `platform/neo-api/test/commerce-bound-choices.test.ts`.
