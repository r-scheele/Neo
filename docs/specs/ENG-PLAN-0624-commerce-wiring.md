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

| Choice point | Location (commerce-conversation.ts) | Effect | Status |
| --- | --- | --- | --- |
| Category browse list (explicit browse request) | `categoryBrowseInteraction` | read | **Moved** |
| Same list sent as clarification, buyer-flow browse or no-stock recovery | `categoryBrowseMessage` call sites | read | Remains (label ids; typed number is read by the planner as before) |
| Recommendation list "View options" (≤5) | `buyerRecommendationListMessage`, `sendBuyerRecommendationMessages`, `sendGroundedBuyerRecommendationMessages` | read | Remains (planner `route.selectionIndex` + `buyerSelectionIndex`) |
| Comparison list | `supplyComparisonMessage` | read | Remains |
| External supply list | `externalSupplyRecommendationsMessage` | read | Remains |
| Vendor/shop list (mixed-cart recovery) | `sellerFirstCartRecoveryMessage` (`continue_shop:{storeId}`) | read/prepare | Remains |
| Native Meta product list | `product_list` in `sendBuyerRecommendationMessages` / `sendGroundedBuyerRecommendationMessages` | read | Remains (provider-owned product cards) |
| Rating list (1–5) | rating list in `sellerOrderReadReply` (~L3122) | read | Remains |
| Delivery-address Flow | `deliveryAddressFlowToken`, `validateInboundDeliveryAddressFlow`, `addressFlowFailureFallbackMessage` | consequential | Remains (token-bound Flow; see §4) |
| Payment-method Flow | `paymentMethodFlowToken`, `validateInboundPaymentMethodFlow` | financial | Remains |
| Buyer checkout Flow | `sendBuyerCheckoutFlowLaunch`, `checkoutFlowFailureFallbackMessage` | consequential | Remains |
| Seller order/customer/purchase lists | `sellerOrderListReply`…, `advanceSellerCustomers`…, `interactiveList` sites (L12571–12807) | read | Remains |
| Product publish/review confirmations | `productDraftConfirmationMessage`, `productPublicationConfirmationMessage` | consequential | Remains (exact confirm kept) |
| Order/payment confirmation | `stagePendingPlaceOrderAction`, `advancePendingOrderConfirmation`, `pendingOrderConfirmationMessage` | financial | **Unchanged by design** |

The seller "follow-up" and general `interactiveButtons` call sites (≈68) are the remaining "low-risk
follow-ups"; they are rendered by the planner/grounded-response path and remain un-migrated this slice.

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

1. Recommendation list + vendor list resolution through the engine (needs the planner's
   `route.selectionIndex` to be replaced by engine resolution, and an offer store keyed to the
   `buyer_discovery` results step).
2. "See more" pagination for lists that exceed the 10-row limit today (Commerce caps at 3–5, so
   pagination is a product change, not a mechanical move).
3. Delivery-address and payment-method Flow migration to `publishedFlowReference` (with the token
   mint/verify moved alongside).
4. Seller order/customer/purchase lists and the low-risk follow-up buttons.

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
