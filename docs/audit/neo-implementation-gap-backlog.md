# Neo landing-page implementation gap backlog

This backlog closes gaps in the order of customer harm and transaction criticality. It preserves Neo’s single TypeScript application and service-module boundaries; it does not propose microservices or a new frontend framework.

## P0 — public claims Neo cannot safely fulfil

### P0.1 Publish a defensible merchant-verification standard

- **Product requirement:** “Verified seller” must mean completed, auditable checks rather than a manually selected badge.
- **Current gap:** `merchants.verification_status` can be changed by ops; Paystack bank-name resolution only raises `kyc_level` to `bank_verified` and intentionally does not prove identity or business ownership.
- **Affected files:** `src/commerce.ts`, `src/identity.ts`, `src/web.ts`, `src/risk.ts`, `db/migrations/001_identity_core.sql`, new migration, `test/identity.test.ts`, `test/phase5.e2e.test.ts`.
- **Proposed architecture:** extend the existing `IdentityProvider` with consented individual/business checks, provider-reference records, review state and webhook/poll reconciliation; keep the merchant aggregate authoritative.
- **Backend/frontend/database/integration:** add submit/status/review commands; seller consent and ops evidence UI; `verification_checks` table with encrypted/minimized provider data; integrate a compliant Nigerian KYC/KYB provider.
- **Tests/analytics:** provider contract, duplicate callback, mismatch, timeout and suspension E2E; emit `verification.started/completed/failed/reviewed`.
- **Dependencies/security:** legal basis, consent copy, retention schedule, least-privilege provider secret, encrypted PII, role-gated readback.
- **Acceptance criteria:** badge is impossible before required checks pass; status expiry/suspension removes it; every transition is audited; buyer-facing standard is linked.
- **Complexity:** XL.

### P0.2 Make payment truth complete, including reversals and refunds

- **Product requirement:** Neo must never show paid/secure after a failed, reversed or refunded transaction and must safely unwind fulfilment/payout state.
- **Current gap:** signed Paystack confirmation and refund statuses exist, but there is no explicit reversal event/state or automated refund execution.
- **Affected files:** `src/domain.ts`, `src/payments.ts`, `src/orders.ts`, `src/payouts.ts`, `src/whatsapp.ts`, `src/web.ts`, migration, payment/security/E2E tests.
- **Proposed architecture:** extend the payment state machine and add idempotent provider commands plus an outbox for downstream notifications/state changes.
- **Backend/frontend/database/integration:** handle reversal/refund webhooks; add refund request/execution records; show pending/reversed/refunded states; use Paystack refund API and reconciliation callbacks.
- **Tests/analytics:** duplicate/out-of-order webhook, partial refund, post-payout reversal and provider timeout; emit `payment.reversed`, `refund.requested/executed/failed`.
- **Dependencies/security:** provider sandbox, ops approval thresholds, immutable audit, no client-declared success.
- **Acceptance criteria:** only provider-confirmed money moves an order to paid; reversals hold payouts and notify both parties exactly once; refund retries are idempotent.
- **Complexity:** L.

### P0.3 Add durable provider outbox and shared idempotency

- **Product requirement:** payment, delivery and review prompts must recover after process failure without duplicate external actions.
- **Current gap:** outbound WhatsApp sends and concurrent shipment booking rely partly on request-time execution and process-local coordination.
- **Affected files:** `src/db.ts`, `src/dev-server.ts`, `src/whatsapp.ts`, `src/shipments.ts`, `src/payments.ts`, new `src/jobs.ts`, migrations, deployment docs/tests.
- **Proposed architecture:** transactional outbox table, leased workers, provider idempotency keys, dead-letter state; database lock around booking/payment side effects.
- **Backend/frontend/database/integration:** write events inside state transactions; worker sends Meta/provider actions; admin retry/dead-letter visibility; no new customer UI; all external adapters receive stable keys.
- **Tests/analytics:** crash between commit/send, duplicate worker, timeout and poison event; queue depth/age/failure metrics.
- **Dependencies/security:** Postgres runtime adapter, bounded payload retention, secrets outside jobs.
- **Acceptance criteria:** restart resumes unsent work; two app instances cannot double-book or double-notify; failures are observable and retryable.
- **Complexity:** XL.

### P0.4 Complete Postgres runtime and distributed rate limiting

- **Product requirement:** production must safely run more than one instance and survive a single process/disk loss.
- **Current gap:** migrations can target Postgres but runtime service SQL uses SQLite; rate limits and booking coalescing are in process.
- **Affected files:** `src/db.ts`, every service query module, `src/dev-server.ts`, `src/migrate-postgres.ts`, deployment docs, full test suite.
- **Proposed architecture:** thin query adapter compatible with current service boundaries, Postgres transactions/advisory locks, shared rate-limit store; no ORM unless it materially reduces dual-SQL risk.
- **Backend/frontend/database/integration:** port queries incrementally behind service contract tests; no UI change; validate migration parity and rollback; configure managed Postgres/shared limiter.
- **Tests/analytics:** run all E2E against Postgres, multi-instance webhook/load test, migration rollback rehearsal; DB pool/lock/latency metrics.
- **Dependencies/security:** backups, TLS, scoped DB role, connection limits.
- **Acceptance criteria:** full suite passes on Postgres; two replicas process duplicates once; deploy/rollback is documented and rehearsed.
- **Complexity:** XL.

### P0.5 Ground discovery-time delivery promises

- **Product requirement:** any displayed delivery window must be serviceable and provider-backed, or clearly labelled as an estimate.
- **Current gap:** catalogue/recommendation delivery cues are text; Kwik quotes happen only after order creation and were not live-smoked here.
- **Affected files:** `src/catalog.ts`, `src/shipments.ts`, `src/whatsapp.ts`, `src/web.ts`, migration, shipment/catalogue/E2E tests.
- **Proposed architecture:** address/service-zone normalization plus short-lived pre-order quote or merchant SLA policy; persist selected promise separately from later tracking estimates.
- **Backend/frontend/database/integration:** quote candidate seller/buyer route; render estimate source/expiry; store promised window; integrate Kwik sandbox/live serviceability.
- **Tests/analytics:** invalid address, unsupported zone, quote expiry, provider timeout and changed fee; `delivery.quote_requested/shown/selected/failed`.
- **Dependencies/security:** buyer consent to address use, minimize provider payload/logs.
- **Acceptance criteria:** exact windows are never fabricated; unavailable zones block checkout; quote expiry forces refresh; displayed fee matches booked fee or requires reconfirmation.
- **Complexity:** L.

### P0.6 Implement secure seller media and grounded catalogue drafting

- **Product requirement:** “List from a photo” must download the authentic Meta asset, inspect it safely, generate structured fields and require seller approval.
- **Current gap:** image/audio events expose metadata/URLs; WhatsApp and dashboard catalogue drafting explicitly use mocks.
- **Affected files:** `src/whatsapp.ts`, `src/catalog.ts`, `src/uploads.ts`, `src/env.ts`, `src/web.ts`, migration, catalogue/WhatsApp/security tests.
- **Proposed architecture:** private catalogue-media store, content sniffing/scan, media hash, schema-constrained AI adapter grounded only in seller message/image, confidence per field.
- **Backend/frontend/database/integration:** fetch Meta media with authenticated request; quarantine then draft; review/edit UI; metadata/media tables; OpenAI vision (or selected provider) and object storage.
- **Tests/analytics:** oversized/unsupported/malicious file, expired media URL, low confidence, model timeout, duplicate image and prompt injection; `catalogue.media_received/draft_generated/field_edited/published`.
- **Dependencies/security:** malware scanning, signed URLs, retention/deletion, prompt isolation, cost limits.
- **Acceptance criteria:** no public URL is trusted blindly; low-confidence fields are blank/questioned; seller approval is mandatory; product is grounded in stored media and merchant data.
- **Complexity:** XL.

### P0.7 Align buyer-protection and payout claims with executable policy

- **Product requirement:** “Secure payment”, “Get paid” and dispute language must describe actual PSP security, payout timing and remedies.
- **Current gap:** payout eligibility/holds and dispute review exist, but merchant transfer execution, protection fund/escrow and automated remedy execution do not.
- **Affected files:** landing copy/assets, `src/payouts.ts`, `src/disputes.ts`, `src/payments.ts`, `src/web.ts`, policy docs, migration/tests.
- **Proposed architecture:** first fix copy; then add idempotent transfer/refund adapters and an explicit protection-policy state machine only if the business adopts one.
- **Backend/frontend/database/integration:** beneficiary/transfer commands and reconciliation; payout/refund status UI; execution references; Paystack Transfers/refunds or chosen providers.
- **Tests/analytics:** transfer duplicate/failure/reversal, dispute hold, refund after payout; payout age/failure and resolution-time events.
- **Dependencies/security:** finance/legal policy, four-eyes approvals, account-change cooling period, fraud limits.
- **Acceptance criteria:** no guarantee is published without funded policy; eligible is not labelled paid; transfers and remedies require trusted provider confirmation.
- **Complexity:** XL.

## P1 — required for the main transaction loop

### P1.1 Typed buyer intent, clarification and conversation-memory limits

- **Product requirement:** reliably handle budget, size, colour, location, timing, follow-ups, rapid messages and product switches.
- **Current gap:** planner output is constrained, but search parsing/session JSON are shallow and no long-thread/rapid-message serialization exists.
- **Affected files:** `src/whatsapp.ts`, `src/catalog.ts`, `src/domain.ts`, migration, WhatsApp/catalogue E2E tests.
- **Proposed architecture:** versioned `BuyerSearchIntent`, confidence/unknown fields, bounded summary and per-session sequencing.
- **Backend/frontend/database/integration:** normalize/merge constraints; ask one targeted question; display active constraints; store versioned state; retain OpenAI planner behind deterministic validation.
- **Tests/analytics:** long conversation, burst messages, switch product, contradictory constraints, stale selection; clarification/search-zero/result-selection events.
- **Dependencies/security:** PII minimization and expiry.
- **Acceptance criteria:** no stale item is ordered after switch; simultaneous messages serialize; unsupported constraints are clarified, not invented.
- **Complexity:** L.

### P1.2 Review- and trust-aware recommendation cards

- **Product requirement:** recommendation ratings/counts and badges must come from verified review and verification records.
- **Current gap:** review aggregates exist on public web pages but are absent from search DTOs; “Popular/Fastest” labels are heuristics.
- **Affected files:** `src/catalog.ts`, `src/reviews.ts`, `src/whatsapp.ts`, tests.
- **Proposed architecture:** enrich catalogue result with review summary, verification basis and delivery estimate source; compute labels only when inputs exist.
- **Backend/frontend/database/integration:** joins/aggregation; compact cards and details link; optional indexed summary later; none beyond existing providers.
- **Tests/analytics:** no-review, hidden review, suspended seller, equal-price ranking; recommendation impression/selection.
- **Dependencies/security:** P0.1 and P0.5 for strong claims.
- **Acceptance criteria:** displayed counts equal published verified reviews; missing evidence removes label; suspended merchants never appear.
- **Complexity:** M.

### P1.3 WhatsApp-native group-deal lifecycle

- **Product requirement:** discover, join, share, pay and receive threshold/expiry updates through WhatsApp.
- **Current gap:** durable group deals are web-only and single-variant; no participant fan-out.
- **Affected files:** `src/whatsapp.ts`, `src/group-deals.ts`, `src/web.ts`, `src/affiliates.ts`, outbox migration/tests.
- **Proposed architecture:** group-deal planner intent and tools, signed join/address handoff, outbox events on threshold/expiry, attributed share token.
- **Backend/frontend/database/integration:** deal search/join/payment-init commands; interactive cards/buttons; participant notification records; Meta sends and Web Share/deep links.
- **Tests/analytics:** duplicate join, threshold race, expiry, stock loss, recipient share conversion; deal viewed/joined/shared/succeeded/expired/paid.
- **Dependencies/security:** P0.3, address auth, abuse/rate controls.
- **Acceptance criteria:** threshold completes once; every participant receives one actionable result; no payment before success; stock/order totals reconcile.
- **Complexity:** L.

### P1.4 Automatic shipment milestones and post-delivery actions

- **Product requirement:** buyers and sellers receive tracking updates, a delivered prompt, review CTA and issue CTA.
- **Current gap:** Kwik events persist and update state but do not trigger durable message fan-out.
- **Affected files:** `src/shipments.ts`, `src/whatsapp.ts`, `src/reviews.ts`, `src/disputes.ts`, `src/web.ts`, outbox migration/tests.
- **Proposed architecture:** state-transition events feed outbox; signed short-lived review/dispute links or authenticated conversation states.
- **Backend/frontend/database/integration:** deduplicated milestone notifications; interactive message buttons; prompt delivery record; Meta/Kwik.
- **Tests/analytics:** duplicate/out-of-order event, failed delivery, cancellation, return, expired magic link; milestone notification and review/dispute conversion events.
- **Dependencies/security:** P0.3, order-phone match, private media path.
- **Acceptance criteria:** each milestone sends at most once; delivered creates valid CTAs; unauthorised phone cannot review/report.
- **Complexity:** L.

### P1.5 Complete cancellation, seller-unavailable and out-of-stock recovery

- **Product requirement:** recover safely when inventory or seller availability changes before/after payment.
- **Current gap:** state transitions and stock ledger exist, but post-payment rejection is not coupled to refund execution and guided alternatives.
- **Affected files:** `src/orders.ts`, `src/seller-orders.ts`, `src/payments.ts`, `src/catalog.ts`, `src/whatsapp.ts`, tests.
- **Proposed architecture:** explicit cancellation command with compensation plan; lock/recheck stock at selection/payment; alternative recommendation handoff.
- **Backend/frontend/database/integration:** reasoned cancellation/refund workflow; clear buyer/seller states; compensation/outbox rows; PSP refund.
- **Tests/analytics:** out of stock, seller timeout, cancellation before/after payment, refund failure, retry after partial failure; cancellation/refund reasons.
- **Dependencies/security:** P0.2/P0.3.
- **Acceptance criteria:** inventory is released exactly once; paid cancellation cannot close without refund/review state; both parties get accurate status.
- **Complexity:** L.

### P1.6 Production contract and live-provider smoke suite

- **Product requirement:** prove Meta, Paystack, Kwik, OpenAI, MinIO and identity boundaries without charging or dispatching unexpectedly.
- **Current gap:** adapters have strong local doubles; this audit could not run live Kwik or Paystack bank-resolution smoke because local live settings were absent/disabled.
- **Affected files:** `test/live-*`, package scripts, `.env.example`, CI/deployment docs.
- **Proposed architecture:** opt-in non-destructive smoke suite plus recorded contract fixtures; provider capability health exposed separately from configuration.
- **Backend/frontend/database/integration:** no feature work; operator results page/log; isolated smoke records; provider sandboxes/test recipients.
- **Tests/analytics:** schema drift, auth failure, timeout and rate limit; provider latency/outcome counters.
- **Dependencies/security:** dedicated test accounts, allowlisted recipient/address, explicit `RUN_LIVE_INTEGRATION_TESTS`.
- **Acceptance criteria:** CI contract fixtures always pass; operator smoke cannot charge/dispatch; production deploy blocks on missing required config.
- **Complexity:** M.

## P2 — secondary demonstrations

### P2.1 Image-based buyer search

- **Requirement/gap:** buyer image media must produce grounded catalogue matches; no embedding/visual-search path exists.
- **Files/architecture/work:** reuse P0.6 secure media; extract typed visual attributes plus embedding, query only sellable catalogue items, combine with text; add low-confidence refinement UI, vector/attribute index, vision provider and E2E.
- **Analytics/security/dependencies:** query/match/refine events; signed media, deletion and prompt-injection controls; depends on P0.6.
- **Acceptance criteria:** never fabricates products; unsupported/low-confidence images get refinement; text constraints narrow image matches.
- **Complexity:** XL.

### P2.2 Voice-note catalogue creation

- **Requirement/gap:** real transcription and structured draft are absent.
- **Files/architecture/work:** `src/whatsapp.ts` media pipeline → transcription adapter → P0.6 draft schema; seller transcript/draft review; media/transcript retention table; speech provider; audio type/language/noise/timeout tests.
- **Analytics/security/dependencies:** transcription confidence/edit events; consent, retention, cost caps; depends on P0.6.
- **Acceptance criteria:** low-confidence transcript is shown for correction; no publish without approval.
- **Complexity:** L.

### P2.3 Bundles and multi-item group buying

- **Requirement/gap:** screenshots show coordinated bundles and grocery baskets; flows create one variant per order/deal.
- **Files/architecture/work:** `src/orders.ts`, `src/group-deals.ts`, catalogue/search, new bundle/deal-item tables, multi-item review card and atomic reservation tests.
- **Analytics/security/dependencies:** bundle view/selection/substitution; enforce merchant/price/stock ownership; depends on P1.1/P1.3.
- **Acceptance criteria:** all lines reserve atomically; totals/discounts are exact; unavailable line yields explicit substitution/cancel choice.
- **Complexity:** XL.

### P2.4 Consent-aware follow-up automation and growth analytics

- **Requirement/gap:** manual follow-up and referral attribution exist; schedules, opt-out and unified funnel do not.
- **Files/architecture/work:** `src/customers.ts`, `src/affiliates.ts`, outbox/jobs, consent/schedule tables, seller scheduling UI, analytics registry, Meta template policy and timing tests.
- **Analytics/security/dependencies:** this task defines the funnel; enforce consent, quiet hours, opt-out and tenant isolation; depends on P0.3.
- **Acceptance criteria:** opted-out buyers are never sent marketing; every automated send is attributable and rate bounded.
- **Complexity:** L.

## P3 — polish and prevention

### P3.1 Marketing capability registry and CI claim gate

- **Requirement/gap:** static proof assets drift independently of runtime capability.
- **Files/architecture/work:** add `neo-capabilities.json` or typed registry, landing section/asset IDs, a Node audit script and CI test that rejects unmapped/live claims without evidence.
- **Tests/analytics/dependencies/security:** registry schema and broken CTA/asset tests; no PII; owners review status changes.
- **Acceptance criteria:** every proof/claim maps to capability status, evidence and tests; `coming-soon` is rendered automatically where required.
- **Complexity:** M.

### P3.2 Landing visual and accessibility cleanup

- **Requirement/gap:** hero artwork contains generated spelling/price artefacts; hero alt is empty despite meaningful product content; proof screenshots can imply unsupported buttons.
- **Files/architecture/work:** `landing.html`, `assets/landing/*`, visual regression/axe tests; replace misleading images, add useful accessible descriptions, preserve responsive layout.
- **Tests/analytics/dependencies/security:** desktop/mobile snapshots, keyboard/contrast/alt checks; no security dependency.
- **Acceptance criteria:** no corrupted text, unsupported state or unlabeled meaningful image reaches production; CTAs and legal routes work at both breakpoints.
- **Complexity:** M.
