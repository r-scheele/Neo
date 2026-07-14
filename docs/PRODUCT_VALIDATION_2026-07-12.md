# Neo Product Validation — 12 July 2026

## Decision

Neo is **not ready for an unrestricted public MVP test yet**.

The repository has a strong automated baseline and most of the durable commerce loop exists, but the public landing page currently implies capabilities that are partial or absent. The remaining gaps are product-truth and live-operation gaps rather than failing unit tests.

Do not start the feature-flagging round until the launch blockers below are either implemented and tested or removed from public current-tense claims.

## Evidence run in this validation

| Check | Result |
| --- | --- |
| `npm test` | 204/204 passed, including Phase 1–6 E2E tests |
| `npm run typecheck` | Passed |
| `npm run env:check` | Passed for the current local environment |
| `npm audit --omit=dev` | 0 known vulnerabilities |
| `npm run ai:smoke:openai` | 18/18 live planner scenarios passed |
| `npm run ai:eval:openai` | 341/341 live messy-input scenarios passed |
| Local browser QA at `http://localhost:3000/` | Landing route, assets, responsive width, legal links, and durable waitlist form wiring verified |

The folder has no Git metadata, so this validation uses the filesystem, runnable checks, and rendered local application as the source of truth.

## Core MVP loop

| Required outcome | Status | What is proven | Remaining gap |
| --- | --- | --- | --- |
| Seller registers through WhatsApp | Working | Persisted user, merchant, store, resumable session, idempotent repeat registration | Production Meta callback and outbound operation still need deployed live proof |
| Seller creates a catalogue item | Partial | Text/media metadata can create a reviewed draft and publish a real product, variant, and stock ledger row | No live catalogue vision/audio drafting provider; photo content is not actually analysed; seller media is referenced by provider URL rather than ingested into Neo private storage |
| Buyer finds an available product | Working for the deterministic path | Published, active, in-stock variants only; colour, explicit size, price ceiling, and verified-only filters are tested | Location and delivery-date requirements are unstructured text matches, not authoritative eligibility filters |
| Buyer compares products | Partial | Price, stock, variant attributes, seller verification state, and image URL come from persisted records | `Fastest delivery` is currently inferred from greatest stock, `Popular` is a fallback label, and ratings/review counts are not part of WhatsApp comparison ranking |
| Buyer creates and pays for an order | Working at adapter/automated-test level | Orders reserve inventory; Paystack/Flutterwave hosted checkout adapters and signed idempotent webhooks are tested | No real-money two-tester transaction was run in this validation; deployed callback configuration remains an operational gate |
| Seller receives and fulfils the order | Working | Seller ownership, valid transitions, quote confirmation, idempotent booking, tracking events, notifications, and audit logs are covered | WhatsApp-created orders still lack in-chat delivery-address capture; live courier dispatch was not exercised today |
| Buyer tracks delivery | Working for persisted status | Order-scoped buyer auth, payment/shipment milestones, WhatsApp tracking, and provider webhook idempotency are tested | Discovery-time delivery windows are not backed by structured quote/SLA data, so the landing-page ETA comparisons are not proven |
| Buyer raises an issue | Working | Private evidence, buyer ownership, structured dispute state, admin review, notifications, payout holds, and audit logs are tested | Automated refunds and PSP refund execution are absent; seller-entered dispute response is not a complete self-service flow |
| Buyer leaves a verified review | Working | Delivered/completed order owner only, one review per order, public summary/comments, CSRF and audit coverage | Moderation/removal and seller responses are absent; review data does not influence WhatsApp comparison labels |
| Seller gets paid | Partial and launch-blocking | Confirmed payments create merchant payout rows; delivery/dispute/risk rules make them eligible or held | Neo does not execute payout transfers, so “get paid in chat” overstates the current product |

## Landing-page claim audit

### 1. Natural-language product discovery — Partial

Supported now:

- Product/category keyword search.
- Colour filtering.
- Explicit `size ...` filtering.
- Price-ceiling filtering.
- Verified-seller-only filtering.
- Published/active/in-stock enforcement.
- One-question planner clarification for broad requests.

Not supported as shown:

- Geospatial distance or nearby-seller filtering.
- Structured delivery-date feasibility.
- Reliable delivery-window filtering.
- General technical specification extraction beyond stored searchable text/variant attributes.

### 2. Genuine product comparison — Partial and misleading as rendered

Persisted price, stock, attributes, seller state, and images are trustworthy. The labels are not yet trustworthy enough for the screenshots:

- `Best value` means lowest price only.
- `Fastest delivery` currently means greatest available stock after excluding the lowest-price option.
- `Popular` is the remaining fallback label, not an order/review/view popularity calculation.
- WhatsApp recommendations do not include persisted rating or review count.
- Delivery text is extracted from free-form product/store/merchant descriptions rather than a structured promise or live quote.

### 3. Verified sellers — Partial and high risk

Working controls:

- Explicit verification states.
- Admin approve/reject/suspend actions.
- Audited decisions and merchant notifications.
- Bank-account name resolution and masked seller confirmation.
- Unverified/inactive/risky merchants can have payouts held.

Missing trust definition:

- Approval is not gated by documented evidence criteria in code.
- Full BVN/NIN identity verification is absent.
- Bank verification does not automatically approve a merchant, which is correct, but the public meaning of the green badge is still undefined.

Do not market the badge as identity-verified until criteria and evidence requirements are implemented.

### 4. Group buying — Partial

Working group-deal lite:

- One product variant per deal.
- Threshold, discounted price, deadline, participant count, sharing, join idempotency, success and expiry states.
- Successful conversion creates discounted awaiting-payment orders and reserves inventory through the normal ledger.
- Buyers can discover an active deal through WhatsApp and join on the public web page.

Missing from the screenshot promise:

- No seller dashboard creation UI.
- No payment initiation or participant payment notification after success.
- No failed-group refund/cancellation handling because no funds are authorised before success.
- No referral attribution for deal sharing.
- No participant/seller lifecycle notifications.
- No automatic background expiry processing.

### 5. Multi-product and family bundles — Missing

There is no dynamic multi-item basket optimiser or predefined bundle product model. A merchant could manually create one catalogue product representing a bundle, but Neo does not assemble or validate several products against a shared size, budget, or delivery deadline.

The school-bundle screenshot must be removed/labelled as a concept or implemented as a separate slice.

### 6. Product creation from a photograph — Partial

Working:

- WhatsApp image/audio/text message types and media references are accepted.
- The seller must provide price and stock.
- A draft is shown before publishing.
- The seller can correct details.
- Publishing creates a searchable product, default variant, and stock ledger entry.

Missing:

- No live vision/audio catalogue provider.
- The mock provider does not infer material, colour, precise title, variants, pickup location, or image quality.
- The seller dashboard suggestion panel is deterministic mock guidance.
- Original media is not copied into Neo-managed catalogue storage.
- The stored AI provider metadata is always marked `mock` on the WhatsApp publish path.

### 7. Order creation and payment confirmation — Working with live-deployment proof outstanding

The durable order/payment state machine, inventory reservation, hosted checkout, signed webhooks, manual reconciliation, receipt proof, idempotency, notifications, and audit trail are implemented and tested. Actual deployed provider callbacks and a real-money test remain required before public payment claims.

### 8. Seller fulfilment actions — Working

Seller session ownership, valid current-state actions, shared dashboard/WhatsApp transition rules, explicit quote confirmation, duplicate-safe booking, buyer status updates, and audit records are covered. Missing WhatsApp address capture prevents some WhatsApp-originated orders from reaching dispatch without a web/ops step.

### 9. Delivery estimates and tracking — Tracking works; comparison ETA is partial

Kwik and Sendbox adapters, persisted quotes, authenticated callbacks, shipment state, events, and buyer tracking are implemented. The landing comparison's precise `today/tomorrow 10am–2pm` promises are not generated from structured quote/SLA data and must not be treated as proven.

### 10. Reviews and issue reporting — Mostly working

Verified-order reviews and structured private-evidence disputes work. Moderation, seller review responses, automatic refund execution, and complete merchant self-service dispute response remain beyond the current implementation.

### 11. “Secure payment” — Narrowly supported, broad protection not supported

Neo uses hosted PSP checkout, signature verification, amount/currency/reference validation, payment idempotency, authenticated proof review, dispute state, and payout holds. Neo does not currently provide escrow, guaranteed recovery, automatic refunds, or payout transfer execution. Public copy must describe the concrete hosted-payment and dispute controls rather than imply broad buyer protection.

## Launch blockers before feature flags

1. Decide whether the public pilot promises the narrow MVP or the full landing-page scenarios.
2. Replace or qualify unsupported landing visuals now, or implement their full paths:
   - multi-product bundles;
   - trustworthy comparison labels and structured delivery promises;
   - real photo/audio catalogue drafting;
   - group-deal payment/notification lifecycle;
   - defined seller-verification evidence criteria.
3. Implement payout transfer execution or change “get paid” to a precise payment-received/payout-tracking claim.
4. Run one final system E2E in a single environment; current Phase 1–6 journeys are individually green but there is no Phase 7/final-system test file.
5. Run two independent live testers through seller registration, real product publication, buyer discovery, hosted payment, seller dispatch, courier callback, tracking, dispute/review, and payout outcome without direct DB correction.
6. Complete production runtime choices: Postgres runtime adapter and shared/proxy rate limiting before multi-instance deployment. Single-instance SQLite remains the documented current boundary.

## Recommended next implementation slice

The smallest launch-focused slice is **truthful comparison and delivery promises**:

1. Add structured merchant/product delivery fields or quote-backed delivery estimates.
2. Rank `Fastest delivery` only from comparable structured estimates.
3. Calculate `Popular` from a durable signal such as completed-order count, with a deterministic tie rule.
4. Include verified review summary/count in the WhatsApp recommendation read model.
5. Add tests proving labels never claim speed/popularity without supporting records.

After that, choose between real catalogue-media drafting and payout transfer execution based on the pilot's core promise. Multi-product bundles should remain out of MVP unless the school-bundle landing scenario must stay public.
