# Neo landing-page capability audit

Audit date: 12 July 2026  
Audited surface: production `GET /`, sourced from `landing.html`  
Codebase: `/Users/Abdul/Desktop/code/neo-app`

## Can Neo currently do everything shown on the landing page?

**Partially.** Neo has a real commerce core and a meaningful WhatsApp transaction path, but the landing page composes that core with static, generated WhatsApp demonstrations that imply broader and more polished behaviour than the executable product currently provides. The most material gaps are image and voice understanding, WhatsApp-native group buying, review- and ETA-aware recommendations, automated post-delivery prompts, identity-backed seller verification, buyer protection, payout execution, and production multi-instance readiness.

The audit extracted **64 atomic capabilities**. Using `Complete = 1.0`, `Complete but fragile = 0.8`, `Partial = 0.5`, `UI only/Backend only = 0.25`, `Mocked/Hardcoded = 0.1`, and `Not implemented = 0`, current weighted coverage is **36.9 / 64 = 57.7%**. No rows were excluded as `Cannot verify`.

| Status | Count |
| --- | ---: |
| Complete | 19 |
| Complete but fragile | 9 |
| Partial | 18 |
| UI only | 0 |
| Backend only | 4 |
| Mocked | 6 |
| Hardcoded | 1 |
| Not implemented | 7 |
| Cannot verify | 0 |

The row-level source of truth is [neo-landing-page-coverage-matrix.md](./neo-landing-page-coverage-matrix.md).

## Runtime-alignment update — 13 July 2026

The buyer-discovery presentation gap that produced the reported WhatsApp screenshot is closed:

- `What can I buy?` and equivalent broad requests now open a native WhatsApp category list.
- A matched product with a public catalogue image is sent as a native WhatsApp image preview with a short caption; Neo then sends one compact native selection list for up to three results.
- Recommendation text no longer prints raw image URLs or expands every product into one long numbered bubble. If an image preview fails on a weak connection, the actionable list still sends.
- The exact buyer/seller requests represented by the current landing proofs are included in the live planner corpus; the dedicated `landing-page-promises` group passes 7/7 within the complete 440/440 evaluation.
- Seller activation is now implicit on the first seller action and reuses the WhatsApp phone. Neo assumes delivery and does not request registration, a repeated phone number, NIN, or BVN in ordinary chat.
- An unverified seller is offered optional verification after publishing without blocking the listing. Requesting it moves the shop to audited `pending`; raw NIN/BVN values sent with an identity label are redacted before the planner and database. Catalogue images, lists, payment instructions and verified group deals now show `✓` directly beside a verified shop name, matching the proof-image convention; pending/unverified shops receive no marker.

This update aligns the visible discovery interaction—images, lists, buttons and concise copy—with the landing page. It does **not** make every detail inside the generated proof images a live claim. Ratings in WhatsApp recommendations, quote-backed pre-order delivery windows, live photo-to-listing vision, multi-product bundles, provider-backed seller identity, payout transfer execution, and fully automatic delivery/review orchestration remain partial or unavailable and must remain treated as illustrative until their evidence gates pass.

## Landing-page entry point and composition

- `src/web.ts` serves `landing.html` at `GET /`; `test/web.test.ts:96` verifies the root route, asset delivery, legal links, and waitlist wiring.
- The page is a single server-served HTML document with embedded CSS and JavaScript. It has six semantic regions: navigation/hero, Buyers, Sellers, Buyer confidence, waitlist, and footer/legal.
- It uses ten visible images: the Neo logo plus nine product-proof images. There are no remote images, videos, GIFs, canvas elements, carousels, background images, or keyframe animations. Motion is limited to CSS transitions and smooth anchor scrolling.
- The nine proof images are static generated marketing composites. They are not screenshots captured from the executable WhatsApp product and their buttons are not interactive.
- Desktop and mobile production renders were captured at `artifacts/landing-audit/landing-desktop.png` and `artifacts/landing-audit/landing-mobile.png`.

## Section and visual-asset inventory

| Section | Asset | Component/use | Alt text and nearby copy | Readable interface and implied actions | Terminology finding |
| --- | --- | --- | --- | --- | --- |
| Navigation | `assets/brand/neo-logo.svg`, served as `/assets/neo-logo.svg` | `.brand`, favicon | Empty decorative alt; visible word `Neo` | Home anchor, Buyers, Sellers, End to end, Join the waitlist | Correct Neo naming |
| Hero | `assets/landing/hero-phone.avif`, fallback `hero-phone.png` | `.phone-proof` | Empty alt; “Your AI for buying and selling on WhatsApp” | Buyer asks for black leather loafers, size and delivery timing; Neo shows two verified options with prices and delivery windows, then asks which to order | Correct Neo naming and legible English; delivery windows remain illustrative rather than provider-derived discovery evidence |
| Buyers / Find the right one | `buyer-compare-mens-loafers.avif` / `.png` | `.proof-card.wide` | “Buyer asks Neo for black loafers and receives three verified options.” | Natural constraints, three in-stock options, verified sellers, Best value/Fastest delivery/Popular, ratings, Lagos locations and delivery windows | Correct Neo naming; ratings and delivery promises exceed current recommendation data |
| Buyers / Buy together | `buyer-group-buy-air-fryer.jpg` / `.png` | `.proof-card` | “Buyer joins a verified group buy for an air fryer.” | Group price, regular price, 7/10 progress, deadline, Saturday delivery, Join group, Share deal, payment only after threshold | Correct Neo naming; WhatsApp-native discovery/join/share/notification is not implemented |
| Buyers / Shop for the family | `buyer-school-bundle.jpg` / `.png` | `.proof-card` | “Parent asks Neo for a school bundle by size, budget and delivery date.” | Clarification, multi-product bundle, budget and deadline, verified seller, Choose bundle | Correct Neo naming; multi-item bundle search/order is not implemented |
| Buyers / Save on essentials | `buyer-group-buy-groceries.avif` / `.png` | `.proof-card.wide` | “Families form a verified grocery group deal in Neo.” | Family cohort, rice/oil deal, 4/5 progress, group price, Gwarinpa delivery, join action | Correct Neo naming; multi-product group baskets and WhatsApp participant lifecycle are absent |
| Sellers / List from a photo | `seller-product-upload-handbag.jpg` / `.png` | `.proof-card` | “Seller turns a handbag photo into a ready-to-publish Neo listing.” | Seller sends photo, price and stock; Neo drafts title/material/price/stock/pickup; Publish/Edit; claims buyer discoverability by colour, price, material and location | Correct Neo naming; media download/vision extraction is not implemented and catalogue AI is a deterministic mock |
| Sellers / Run every order | `seller-paid-order-delivery.avif` / `.png` | `.proof-card` | “Seller receives a paid order and acts on its delivery window.” | Paid-order alert, buyer/item/size/quantity/total/location/note, bank-transfer status, Confirm order, Send pickup details, Mark fulfilled | Correct Neo naming; core paid-order/fulfilment exists, but exact pickup-details action and delivery-window orchestration differ |
| Buyer confidence / Compare | `buyer-compare-power-banks.avif` / `.png` | `.proof-card.wide` | “Buyer compares verified power banks by price, reviews and delivery time.” | Capacity/budget/USB-C/today constraints; verified, in-stock, nearby options; ratings, review counts, ETAs; “Secure payment” banner | Correct Neo naming; reviews and quote-backed ETAs are not in WhatsApp recommendations; buyer protection is not implemented |
| Buyer confidence / Track | `buyer-tracking-review-chair.avif` / `.png` | `.proof-card.solo` | “Buyer tracks a chair delivery and leaves a verified review in Neo.” | Track order, payment/seller/delivery milestones, arrival window, delivered prompt, Rate order, Report issue, five-star reply, verified-review acknowledgement | Correct Neo naming; tracking works, but automatic prompt and WhatsApp-native review/dispute actions do not |
| Waitlist | No image | `#waitlist`, `POST /waitlist` | “Bring Neo into your next sale.” | WhatsApp-number submission, validation, durable success/error state | Correct and implemented |
| Footer | Neo wordmark | `.footer` | Privacy, Terms, Delete my data | Public legal and data-deletion routes | Correct and implemented |

Unused legacy assets in `assets/landing/` (`buyer-ask`, `buyer-chat-full`, `buyer-compare`, `buyer-pay`, `seller-flow`, `why-whatsapp`, plus unused alternate AVIFs) are not referenced by `landing.html` and therefore are not current public claims. They should be removed or clearly retained as design-source assets to avoid future accidental publication.

## End-to-end trace summary

### Buyer discovery and purchase

The live path is: signed Meta webhook → parsed inbound message and idempotent event/session persistence → OpenAI structured conversation plan when enabled → deterministic catalogue filtering/ranking → native product image previews plus one compact interactive recommendation list → selection → stock-reserving order → hosted checkout/payment record → signed webhook confirmation and duplicate-safe WhatsApp fan-out.

The chain is real, but natural-language extraction is bounded by deterministic search fields, recommendation labels are heuristics, ratings are not included, and discovery-time delivery estimates are copied from catalogue text rather than obtained from a logistics quote. Catalogue result images are now delivered as native WhatsApp image previews; buyer-supplied images are still parsed as media messages but are not downloaded, embedded, similarity-searched, or safely stored for shopping.

### Seller catalogue and operations

Seller onboarding, product drafting, publication, inventory ledger updates, order actions, customer follow-up and dashboard pages exist. However, `createConversationPlannerFromEnv` only configures intent planning; catalogue drafting still defaults to `mockCatalogueAiProvider` (`src/whatsapp.ts:487,526`) and the dashboard explicitly calls `mockCatalogueSuggestion` (`src/web.ts:2038,3926`). Product media is stored as a supplied URL, not uploaded through a secured catalogue-media pipeline. Voice notes are classified as audio but are not transcribed.

Paid order notifications and seller fulfilment states are durable. The new logistics path requests and persists a Kwik quote, requires seller confirmation, books once, verifies signed webhooks, and records duplicate events idempotently (`src/shipments.ts:216,313,352,468`; `test/shipments.test.ts:41`; `test/web.test.ts:2313`). It has not been proven against live Kwik credentials in this environment.

### Payments, payouts and trust

Paystack hosted checkout and signed confirmation are implemented. Payment state and manual reconciliation support pending, confirmed, failed, expired and refund states, but reversal handling and automated refund execution are absent. Merchant payout ledger/eligibility/holds exist, and the seller can resolve and confirm a Paystack bank destination through encrypted account storage (`src/identity.ts:60,86`; `test/identity.test.ts:12`), but no transfer execution provider pays merchants.

Merchant verification is an admin-reviewed status, not proof of BVN, NIN or business verification. Bank destination validation raises KYC only to `bank_verified` and intentionally does not mark the merchant verified. Consequently, “verified seller” is meaningful only when ops has manually changed status; the landing page does not explain that standard. There is no buyer-protection fund, escrow, delivery guarantee or automated fraud decisioning.

### Group buying, sharing and reviews

Group-deal thresholds, deadlines, participant records and successful conversion to discounted orders are implemented behind public web routes (`src/group-deals.ts:163,257`; `test/group-deals.test.ts`). Referral links and order attribution also exist (`src/affiliates.ts:179,340`). The marketing demonstration nevertheless overstates the surface: Neo cannot currently discover, join, share or manage a group deal within the WhatsApp conversation, does not automatically notify participants when a threshold is met/missed, and supports only a single product variant per group deal.

Delivered buyers can leave one verified review on the authenticated order web page, and public store/product pages display summaries (`src/reviews.ts`; `test/web.test.ts:213,239,1282`). Neo does not automatically prompt on delivery or accept the five-star review shown directly in WhatsApp.

## Architecture and production-readiness findings

- **Actual stack:** Node.js 24 + TypeScript, built-in `node:http`, server-rendered HTML, SQLite runtime, SQL migrations, Meta WhatsApp Cloud API, OpenAI Responses for intent planning, Paystack checkout/webhooks and bank resolution, Kwik logistics adapter, and MinIO-compatible private upload storage. Supabase and Clerk are not runtime dependencies.
- **Persistence:** Postgres migrations are supported, but service queries remain SQLite-specific. Production is intentionally single-instance; the in-process rate limiter and shipment booking coalescer are not distributed.
- **Security:** webhook signatures, idempotency tables, body/upload limits, secure HTTP-only sessions, CSRF, merchant scoping, role gates, encrypted payout account data, private uploads and audit logs are strong foundations.
- **Reliability:** payment and shipment webhook duplication is tested. Provider calls generally fail closed, but there is no durable outbound job queue, dead-letter handling, scheduled group-deal expiry/notification, or distributed idempotency lock around external booking.
- **AI safety:** durable actions remain in deterministic services and the planner is constrained. The catalogue and image claims are safer than they look only because they are not actually live; a future vision/drafting implementation needs schema validation, confidence gates, media scanning, prompt-injection controls and catalogue-only grounding.
- **Privacy:** data deletion intake and private evidence storage exist. Catalogue-media retention, consent and deletion rules are not defined because catalogue upload is not implemented.
- **Observability:** structured logs, provider health counters and audit logs exist; product analytics for recommendation impressions, option selections, share attribution and group conversion are incomplete.
- **Deployment:** Docker/Coolify and readiness/shutdown support exist. Multi-replica deployment is unsafe until Postgres runtime and a shared limiter/lock/job system replace in-process coordination.

## Automated mismatch prevention

The repository is small enough for a capability registry to fit without adding a framework. A typed or JSON registry should be the source for landing proof status, evidence and tests; `landing.html` should reference capability IDs on sections/cards. CI should then reject a `live` claim with no backend evidence and executable test.

Implemented during this audit: `scripts/audit-landing-assets.mjs` inventories sections, image/source assets, forms, links, videos, GIFs and canvas elements, resolves the production logo alias, and exits non-zero for a missing local asset. It currently reports five `<section>` elements, 19 image/source files (ten distinct visual subjects including the logo), one form, eight unique links, no remote images, and no missing assets.

Recommended next checks:

1. Playwright desktop/mobile crawl of all CTAs, form success/error states and public legal routes.
2. Deterministic screenshots plus visual-regression thresholds for hero and each proof card.
3. OCR extraction for proof images, compared with an approved claim registry and Neo terminology rules.
4. Static scan that rejects `mock`, fixture or hardcoded success data in production route/provider construction.
5. Environment capability validation that distinguishes configured, reachable and live-smoke-verified providers.
6. Contract suites for Meta, Paystack and Kwik payloads, signature failures, duplicates and schema drift.
7. Analytics assertions for impression → selection → order → payment → delivery → review/referral.
8. CI rule requiring a visible `beta`/`coming soon` label when a mapped capability is not `live`.

## Ten most serious mismatches

1. Static seller-photo demonstrations imply live image understanding and secure media handling; production only accepts media metadata/URLs and uses mock catalogue drafting.
2. “Verified seller” appears throughout without a live BVN/NIN/business verification provider or a published verification standard.
3. Group deals are shown as a WhatsApp-native flow, while the real implementation is a public web route with no conversation routing or participant notifications.
4. Recommendation cards show real ratings/review counts and delivery windows; WhatsApp search does not join review data or obtain quote-backed delivery estimates.
5. “Secure payment” and confidence framing can be read as buyer protection or escrow, neither of which exists.
6. The tracking visual promises automatic delivered prompts plus WhatsApp-native rating/report-issue actions; the real review/dispute forms are authenticated web pages and are not proactively sent.
7. The school-bundle proof demonstrates a multi-item bundle selected as one purchase; order creation is quantity one of one variant.
8. The seller order proof implies seamless pickup-detail exchange and realistic delivery windows; the current live Kwik integration is code-tested only and not credential-verified here.
9. “Get paid” implies payout execution; Neo only calculates and displays payout eligibility/holds and validates the destination account.
10. The hero says Neo runs the entire sales process while production remains single-instance SQLite with in-process rate limits/locks and no durable job queue for provider recovery.

## Immediate conclusion

Neo can truthfully claim that buyers can ask for products, receive in-stock options, select one, create an order and pay through WhatsApp; sellers can publish catalogue items, receive paid-order updates, process orders, request/confirm delivery, follow up with customers and use a protected dashboard. Claims about image/voice intelligence, verified merchants, group buying inside WhatsApp, review/ETA-rich recommendations, buyer protection, payout execution and automatic delivery/review orchestration must be softened or labelled as coming soon until the gaps are closed.
