# Neo landing-page copy and visual claim risks

The landing page is visually sparse, so each screenshot supplies most of the product promise. Copy review must therefore treat labels, buttons, badges, prices, delivery windows and chat replies inside each image as claims.

## Change immediately

| Current claim or visual | Risk | Required disposition | Safer current wording/action |
| --- | --- | --- | --- |
| “Your AI for buying and selling on WhatsApp.” | Broad but immediately understandable; the supporting line narrows it to implemented discovery, order and payment paths | Keep | “Your AI for buying and selling on WhatsApp.” |
| “Find products, take orders and get paid in chat.” | Concise summary of the current buyer discovery, seller order and payment paths | Keep | “Find products, take orders and get paid in chat.” |
| Hero phone ratings, verified badges and “Tomorrow by 2 PM” | Ratings are not in recommendation DTOs; verification lacks live KYC/KYB; delivery window is not quote-backed at discovery | Remove from current artwork or label preview | Replace with stock, stored price, merchant name and “Delivery estimate confirmed after address.” |
| “Best value”, “Fastest delivery”, “Popular” | Current labels are heuristics: price, stock and fallback order, not delivery SLA or popularity data | Remove/rename | Use “Lowest price” only when exact; omit other labels until evidence exists |
| “Verified seller” throughout proof screens | Badge can be manually set and does not imply BVN/NIN/business completion | Soften and define | “Seller reviewed by Neo” plus a linked explanation of checks; reserve “identity/business verified” for provider-backed checks |
| Exact next-day/Saturday/today delivery windows | Quotes happen after an order and were not live-smoked in this audit | Remove until implemented | “Delivery availability confirmed after your address” or an explicitly expiring provider estimate |
| “Secure payment” banner | Can imply escrow, buyer protection or guarantee; only hosted PSP confirmation is implemented | Change to real behaviour | “Pay through Paystack-hosted checkout; Neo confirms payment from the provider.” |
| “Get paid” | Neo calculates eligibility and validates a destination account but does not execute merchant transfers | Soften | “Track payout eligibility” or label transfer execution “coming soon” |
| Seller sends a photo and Neo drafts material/title | Production catalogue drafting is explicitly mock and no secure Meta media pipeline exists | Label coming soon or remove | “Photo-assisted listing — coming soon”; demonstrate current text-based reviewed listing instead |
| Any voice-note catalogue wording elsewhere linked from this page | Audio is not transcribed | Label coming soon | “Voice-note listing — coming soon” |
| WhatsApp group-deal Join/Share/payment lifecycle | Real group-deal lifecycle is web-only; no conversation intent or participant fan-out | Label coming soon or use a real web screenshot | “Group deals on the web — beta”; do not frame as a current WhatsApp flow |
| School bundle and grocery multi-item deal | Data model/flow targets one product variant | Remove until implemented | Replace with a single-item constrained search that current code supports |
| “From first choice to five stars.” paired with WhatsApp review buttons | Review/dispute forms exist on authenticated web pages and no delivered prompt is proactively sent | Change visual | Show an authenticated review link handoff, or label WhatsApp review “coming soon” |
| “Your verified review is now helping other buyers” inside WhatsApp | Verified review exists, but the shown WhatsApp submission/acknowledgement does not | Change to real behaviour | “Open your secure order page to leave a verified review.” |
| Hero generated text | Visible spelling/price artefacts (“loafer/leafers”, corrupted labels/prices) weaken trust and can be mistaken for real output | Remove/replace | Capture a real test flow or regenerate and verify every word/number |

## Claims that can be kept as written

- **Neo** as the only product name.
- Buyers can ask naturally for products in WhatsApp.
- Neo can return multiple in-stock catalogue options and naira prices.
- A buyer can select an option, create an order and receive a Paystack payment link/instruction.
- Sellers can receive paid-order notifications after a trusted webhook confirmation.
- Sellers can confirm/process orders, request a delivery quote, confirm booking and track shipment state.
- Sellers can update products and inventory and follow up with existing customers.
- The waitlist, Privacy, Terms and Delete my data links are real, durable routes.

These statements remain subject to normal availability language; “verified,” “guaranteed,” exact ETA, protection and payout-executed claims are excluded.

## Claims that should be softened

- “Runs sales” → “supports product discovery, ordering and seller operations.”
- “Verified seller” → “seller reviewed by Neo” until the published verification standard and live checks exist.
- “Secure payment” → “Paystack-hosted payment with provider-confirmed status.”
- “Get paid” → “track payout eligibility” until transfer execution is live.
- “Fastest delivery” → omit or use “delivery estimate available after address.”
- “Popular” → omit until measured conversion/order data drives the label.
- “End to end” → “from discovery to order tracking,” with web handoffs disclosed.

## Label “coming soon”

- Photo/vision-based catalogue drafting.
- Voice-note transcription into listings.
- Buyer image-based product search.
- Group-deal discovery, join, share, payment and notifications inside WhatsApp.
- Multi-product school/grocery bundles and group baskets.
- WhatsApp-native review and dispute submission.
- Identity/business-backed seller verification.
- Automated merchant payout transfers.
- Proactive post-delivery review/follow-up automation.

## Remove until implemented or evidenced

- Exact discovery-time delivery windows and “delivery included” unless a current quote supports them.
- Ratings/review counts from WhatsApp recommendation cards until the query joins real published reviews.
- “Buyer protection”, “payment protection”, “delivery guarantee”, “escrow” or fraud-protection language.
- BVN, NIN or business-verification claims.
- Any success state shown before signed provider confirmation.
- “Nearby” unless based on normalized addresses/geospatial logic.

## Visual integrity requirements

1. Every proof card should carry a machine-readable capability ID in `landing.html`.
2. A proof may display only states marked `live` or `beta`; `coming-soon` must be visible in the card, not hidden in footer copy.
3. Generated chat text must pass manual number/spelling review and an OCR snapshot check.
4. Meaningful hero content needs accessible text/alt; the current empty hero alt hides the product demonstration from assistive technology.
5. Buttons inside static images must not look like current interactive controls unless the corresponding flow is live.
6. Marketing screenshots should preferably be captured from deterministic product fixtures, not separately generated mock interfaces.

## Recommended replacement hero copy

> **Neo**  
> Find products, create orders and keep sellers moving—starting in WhatsApp.  
> Buyers get real in-stock options and Paystack checkout. Sellers manage catalogue, paid orders and fulfilment with Neo.

This replacement remains accurate to the current executable product while leaving image/voice search, group buying inside WhatsApp, identity verification and payout transfers for explicit beta/coming-soon surfaces.
