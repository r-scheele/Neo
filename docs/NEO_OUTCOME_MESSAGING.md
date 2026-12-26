# Neo Outcome-First Messaging

Public Neo marketing should describe the change in a buyer's or seller's day, not the technology behind it.

Use this order for every claim:

1. Name the problem that disappears.
2. Name the capability the user gains.
3. Explain how their day improves.
4. Write one short, concrete sentence in simple en-NG.

Avoid public acquisition copy such as "AI-powered", "LLM-based", "automation", "intelligent engine", or "commerce assistant". Technical provider names remain appropriate in internal operations, configuration, and engineering documentation.

## Claim gate

A public claim is ready only when the owner has tested the feature end to end and confirmed that it works. On 24 December 2026 none had been confirmed, so no public page or WhatsApp reply may offer the outcomes below yet; see [Only confirmed features](NEO_LANDING_CITY.md#only-confirmed-features). In chat this gates menus, not the Commerce capability answers, which list what is switched on (see [the buyer journey](NEO_USER_JOURNEY.md#1-enter-neo)).

Before the owner tests it, its complete path must be implemented, reachable, and covered by a runnable check. Partial or planned capabilities must not appear as current-tense promises.

| Outcome, once the owner confirms it | Product path to test |
| --- | --- |
| Find available products from multiple sellers | WhatsApp buyer discovery searches published, active, in-stock catalogue variants. |
| Shop with clearer seller trust | Merchant verification, KYC state, verified buyer reviews, return terms, and support paths appear on public buyer pages. |
| Know when payment is confirmed | Provider payment initiation and signed webhooks update the order and notify buyer and seller through WhatsApp; Paystack WhatsApp transfer instructions stay in the chat. |
| Stop losing customer orders | The protected seller order inbox shows order, payment, shipment, and next fulfilment actions. |
| Know what is in stock | Inventory changes use the append-only ledger and public discovery excludes unavailable products. |
| Know where an order stands | After provider-backed payment confirmation, Neo confirms the order, lists the buyer's purchased items with current statuses, and lets the buyer track a unique owned order by item name or reference from the same protected backend state. |
| Resolve returns without an argument | Buyers submit private evidence, admins review structured cases, and decisions are audited. |
| Bring customers back | Sellers see order-derived customer history and can send one-to-one WhatsApp follow-ups. |
| Let real buyers build trust | Delivered/completed buyers can leave one verified review per order. |
| Save together | Group-deal lite supports a threshold, deadline, participant progress, and discounted order conversion. |
| Grow through referrals | Creator links record click and order attribution; eligible commissions use the payout ledger. |

## Do not market as working yet

Do not advertise either open conversation beta as a certified public launch. The dedicated Commerce and Homes routes may let anyone message Neo, receive replies, and send feedback without an allowlist or invite token. That does not enable money movement, courier booking, payout execution, admin access, or any separately gated provider capability. Use “Open for testing” and ask testers to report bugs; do not use “fully launched”, “certified”, or provider-outcome claims.

Do not currently promise automatic receipt matching, nearby/geospatial seller discovery, reliable live delivery ETAs, negotiation, saved size history, automatic reordering, low-stock alerts, status/caption/poster generation, broadcast campaigns, customer notes, business insights and sales reports, expense tracking, supplier discovery, buyer-request feeds, trust scores, shared wishlists, gift purchasing, automatic post-purchase follow-up, live logistics dispatch, live payout transfer execution, or fully automatic catalogue drafting. The hybrid external-supply path is a default-off, fixture-only handoff and is not a supplier-discovery or external-order claim. These remain partial, disabled, uncertified, or unimplemented paths in the current repo.

Roadmap placement does not make a claim marketable. Payout/refund execution is implemented behind disabled Phase 3B kill switches, while live-provider certification and continuous financial reconciliation remain Phase 4 gates; assisted photo/voice catalogue drafting, low-stock alerts, seller analytics, broadcasts/templates/consent, and monetization belong to Phase 5; wishlists, gifts, negotiation, supplier discovery, and geospatial discovery belong to Phase 6. Keep each item in future-tense language until its complete path, failure handling, and end-to-end gate pass.

Closed-beta sandbox payout and courier journeys are testing surfaces only. Label them clearly as simulations, and do not use their successful execution to claim that money moved or a courier was booked. Paystack test checkout/refund activity is likewise not a live-money claim.

The designated private beta may use the real Sendbox adapter for explicitly authorized tester phones after an accepted quote is confirmed. That narrow operational test is not a public live-delivery claim: non-testers remain blocked until the exact logistics certification is recorded, and marketing must continue to list live logistics dispatch as unavailable until the public gate passes.

The seller acquisition page at `/` and `/waitlist` uses only claims from the ready list above.

### Retention programme claim boundary

The guarded implementation in `docs/NEO_RETENTION_PLAN.md` does not add a marketable public outcome by itself. Core buyer-owned purchase history and item-name tracking are no longer retention-gated; seller attention, post-purchase support controls, and cart-only reorder remain default-off closed-beta features. Saved-intent alerts and personalisation remain blocked by Phase 4 privacy fulfilment plus exact consent, template, provider-target, opt-out, and delivery-reconciliation evidence.

Do not claim that Neo automatically brings buyers back, changes courier bookings, guarantees repeat purchases, knows a buyer's preferences, or sends restock/price alerts. If a retention slice is later promoted, describe only the verified user outcome and preserve these truths: a reorder is only a revalidated cart until the normal confirmation path completes; address/rescheduling is a human-reviewed request; current buyer instructions override history; and non-transactional outreach requires purpose-specific consent.
