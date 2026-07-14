# Neo Phased Implementation & Testing Plan

## How Codex should work

For every phase, Codex must follow this sequence:

1. Read `NEO_SPEC.md`.
2. Read this phasing document.
3. Inspect the existing repository before changing code.
4. Produce an implementation plan first.
5. Wait for approval if the user asks for approval mode; otherwise implement the plan.
6. Implement the smallest complete micro-phase.
7. Add or update tests.
8. Run the relevant test commands.
9. Report what changed, how it was tested, and what remains.

Do not start by building the mobile app. The mobile app is intentionally deferred.

## Testing layers

### Unit tests

Use for:

- order status transitions
- payment status transitions
- inventory reservation/release
- payout eligibility
- dispute eligibility
- role permissions
- pricing calculations
- delivery fee calculations
- AI guardrail helper functions
- message intent parsing helpers

### Integration tests

Use for:

- API endpoints
- database writes and reads
- webhook handlers
- service-to-service calls
- adapter calls against production-ready provider contracts, using local/test doubles only in automated tests or unfinished live-provider slices
- auth and RBAC
- event emission
- audit logs

### Contract tests

Use for:

- WhatsApp provider adapter
- payment provider adapter
- logistics provider adapter
- AI provider adapter

The test should prove that each provider implements the same internal interface even if the external provider changes.

### End-to-end tests

Use for full user journeys:

- seller registers through WhatsApp
- seller creates product
- buyer searches through WhatsApp
- buyer creates order
- buyer pays
- payment webhook confirms order
- seller dispatches
- logistics webhook updates tracking
- buyer receives delivery update
- buyer raises dispute
- admin resolves dispute

### Manual QA

Use for:

- WhatsApp message clarity
- Nigerian copy tone
- edge-case UX
- admin workflows
- mobile responsiveness
- low-end Android usability
- checkout trust cues

## Phase 0 — Repository foundation

Goal: Prepare the codebase so future work is safe, testable, and consistent.

### Micro-phase 0.1 — Project audit and architecture decision

Tasks:

- Inspect current stack.
- Identify frontend, backend, database, test runner, linting, formatting, env management.
- Locate existing auth, API, DB schema, and deployment setup.
- Write or update `docs/ARCHITECTURE.md`.
- Confirm where Neo-specific docs live.

Testing:

- No functional test required.
- Run existing test suite.
- Run lint/typecheck if available.
- Document failing baseline tests without fixing unrelated failures.

Acceptance criteria:

- Codex knows the repo layout.
- Architecture notes exist.
- Baseline commands are documented.

### Micro-phase 0.2 — Environment and configuration guardrails

Tasks:

- Add typed env validation.
- Document required env vars.
- Add explicit local/test provider fallback flags for development, with production rejecting those fallbacks.
- Ensure secrets are not committed.
- Add `.env.example`.

Testing:

- Unit test env validation.
- Verify app fails clearly when required env is missing.
- Verify local provider fallbacks start explicitly.

Acceptance criteria:

- New developers can boot the app with local/test provider fallbacks without live credentials.
- Missing configuration errors are clear.

### Micro-phase 0.3 — Shared domain conventions

Tasks:

- Add shared enums/constants for roles, order statuses, payment statuses, shipment statuses, dispute statuses.
- Add money/currency helpers.
- Add ID/reference generation helper for order numbers.
- Add timestamp/audit helper.

Testing:

- Unit tests for enum validation.
- Unit tests for money formatting and order reference generation.

Acceptance criteria:

- No hardcoded status strings scattered across the codebase.

## Phase 1 — Commerce core backend

Goal: Build the durable source of truth for Neo.

### Micro-phase 1.1 — Users, merchants, stores

Tasks:

- Add user, merchant, store, address models/tables.
- Add CRUD/service layer.
- Add role support.
- Add merchant verification state fields.
- Add audit logs for merchant status changes.

Testing:

- Unit tests for role and verification rules.
- Integration tests for merchant/store creation.
- Integration tests for audit logs.

Acceptance criteria:

- A phone number can become a user.
- A user can own a merchant.
- A merchant can own a store.
- Verification status is explicit.

### Micro-phase 1.2 — Catalogue and inventory

Tasks:

- Add products, variants, images, inventory ledger.
- Add product status lifecycle.
- Add inventory reservation and release functions.
- Add catalogue publish/unpublish logic.

Testing:

- Unit tests for inventory ledger math.
- Unit tests for product status transitions.
- Integration tests for product and variant creation.
- Integration tests for stock reservation/release.

Acceptance criteria:

- Merchant can create and publish products.
- Stock is append-only through inventory ledger.
- Out-of-stock products cannot be sold.

### Micro-phase 1.3 — Orders

Tasks:

- Add cart/order/order_item models.
- Add order status transition service.
- Add order creation from selected product/variant.
- Add order totals calculation.
- Add audit logs for order transitions.

Testing:

- Unit tests for allowed/blocked status transitions.
- Unit tests for totals.
- Integration tests for order creation.
- Integration tests for audit logs.

Acceptance criteria:

- Buyer can create an order.
- Invalid status jumps are blocked.
- Every order transition is audited.

### Micro-phase 1.4 — Payments abstraction

Tasks:

- Add payment model.
- Add provider interface.
- Add local/test payment provider double behind the same provider contract.
- Add payment initiation service.
- Add webhook handler structure.
- Add idempotency handling.

Testing:

- Unit tests for payment transitions.
- Contract test for payment provider interface.
- Integration test for test-provider payment initiation.
- Integration test for webhook idempotency.

Acceptance criteria:

- Order can move from awaiting_payment to paid through a test-provider webhook.
- Duplicate payment webhooks do not duplicate side effects.

### Micro-phase 1.5 — Logistics abstraction

Tasks:

- Add shipment and tracking_event models.
- Add provider interface.
- Add local/test logistics provider double behind the same provider contract.
- Add shipment quote and create shipment services.
- Add tracking webhook structure.

Testing:

- Contract test for logistics provider.
- Integration test for quote/create shipment.
- Integration test for tracking webhook idempotency.

Acceptance criteria:

- Paid order can receive shipment quote.
- Shipment can be created.
- Tracking events update order/shipment state.

### Phase 1 phase-level test

Run a backend integration test that proves:

1. Create buyer
2. Create merchant/store
3. Create product/variant with stock
4. Create order
5. Initiate payment
6. Confirm payment via test-provider webhook
7. Create shipment
8. Receive tracking update
9. Complete order

Phase 1 is not complete until this passes.

## Phase 2 — WhatsApp channel and conversation engine

Goal: Make WhatsApp the primary client-facing interface.

### Micro-phase 2.1 — WhatsApp adapter

Tasks:

- Add WhatsApp provider interface.
- Add local/test WhatsApp provider double behind the same provider contract.
- Support outbound interactive messages for bounded-choice steps: reply buttons, list messages, and CTA URL buttons.
- Add webhook endpoint for inbound messages.
- Add message send service.
- Store inbound/outbound message events.
- Verify webhook signatures where applicable.

Testing:

- Contract test for WhatsApp provider.
- Integration test for inbound webhook.
- Integration test for outbound message creation.
- Security test for invalid signatures.

Acceptance criteria:

- Inbound WhatsApp messages are persisted.
- Outbound text and interactive messages are sent through adapter.
- Mock provider works in tests.

### Micro-phase 2.2 — User identification and session state

Tasks:

- Identify user by phone number.
- Create chat session.
- Track role context: unknown, buyer, seller.
- Track current intent and state.
- Add basic intent router.

Testing:

- Unit tests for session state transitions.
- Integration tests for unknown user -> identified user.
- Integration tests for role context changes.

Acceptance criteria:

- Same phone number resumes same session/user.
- The system can tell buyer and seller flows apart.

### Micro-phase 2.3 — Seller registration through WhatsApp

Tasks:

- Implement seller onboarding conversation.
- Collect business name, category, pickup area, payout intent.
- Use list/buttons for category and payout choices; keep free text only for arbitrary values like business name and pickup area.
- Create merchant/store.
- Send link to web dashboard if needed.
- Add incomplete onboarding recovery.

Testing:

- E2E test with the local/test WhatsApp provider: seller says "register my shop" and completes onboarding.
- Integration tests for partial onboarding.
- Unit tests for validation.

Acceptance criteria:

- Seller can register without opening mobile app.
- Merchant/store is created from WhatsApp flow.

### Micro-phase 2.4 — Product creation through WhatsApp

Tasks:

- Seller sends product text/photo/audio metadata.
- System creates product draft.
- AI catalogue generation adapter can be mocked.
- Seller confirms title, price, stock, and publish with interactive buttons.
- Product becomes published.

Testing:

- E2E test: seller creates product from WhatsApp.
- Integration test with the local/test AI provider.
- Unit tests for product validation.

Acceptance criteria:

- Seller can publish a product through WhatsApp.
- Product appears in catalogue.

### Micro-phase 2.5 — Buyer discovery through WhatsApp

Tasks:

- Buyer sends search query.
- System searches catalogue.
- Ranking returns top 3 options.
- WhatsApp reply shows best value, fastest delivery, and popular option in an interactive list where possible.
- Buyer can select item.

Testing:

- E2E test: buyer asks for a product and receives recommendations.
- Unit tests for ranking fallback.
- Integration test for search endpoint/service.

Acceptance criteria:

- Buyer can discover products without app download.
- Recommendations never include unpublished or out-of-stock products.

### Micro-phase 2.6 — WhatsApp order creation and payment instruction

Tasks:

- Buyer selects product.
- System creates order.
- System sends payment instructions.
- Buyer receives order reference and payment expiry.
- Payment confirmation notification is sent after webhook.

Testing:

- E2E test: buyer selects item, order created, payment confirmed via test-provider webhook, WhatsApp confirmation sent.
- Integration tests for order/payment linkage.

Acceptance criteria:

- Buyer can create order from WhatsApp.
- Payment confirmation updates both backend and WhatsApp thread.

### Phase 2 phase-level test

Full WhatsApp E2E:

1. Seller registers via WhatsApp.
2. Seller publishes product via WhatsApp.
3. Buyer searches via WhatsApp.
4. Buyer selects product.
5. Order is created.
6. Payment instructions are sent.
7. Mock payment webhook confirms.
8. Buyer and seller receive WhatsApp updates.

Phase 2 is not complete until this passes.

## Phase 3 — Web buyer surfaces

Goal: Add web fallback pages for tasks too structured for WhatsApp.

### Micro-phase 3.1 — Public catalogue and product pages

Tasks:

- Build store catalogue page.
- Build product detail page.
- Show seller trust signals.
- Show price, stock, delivery estimate, return terms.
- Add "Continue in WhatsApp" and "Order now".

Testing:

- Component tests.
- Integration tests for product page data.
- E2E web test for viewing product from shared link.
- Responsive manual QA.

Acceptance criteria:

- Buyer can open product link from WhatsApp.
- Page is mobile-first and trust-focused.

### Micro-phase 3.2 — Checkout page

Tasks:

- Build checkout page.
- Capture delivery address.
- Show order summary.
- Show payment options.
- Create/confirm order.
- Redirect back to WhatsApp or tracking page.

Testing:

- E2E checkout test.
- Integration tests for address/order/payment.
- Accessibility checks.

Acceptance criteria:

- Buyer can complete structured checkout on web.

### Micro-phase 3.3 — Order tracking page

Tasks:

- Build tracking page.
- Show payment status.
- Show shipment milestones.
- Show support/issue button.
- Send buyer back to WhatsApp for support if needed.

Testing:

- E2E order tracking test.
- Integration test for shipment events.
- Manual QA for copy clarity.

Acceptance criteria:

- Buyer can see clear delivery status without asking support.

### Micro-phase 3.4 — Dispute/return page

Tasks:

- Build return/dispute intake.
- Allow issue type selection.
- Allow photo/video upload placeholder or real upload depending stack.
- Create return_case.
- Notify seller/admin.

Testing:

- E2E dispute creation test.
- Integration test for return_case.
- Permission test to prevent wrong buyer access.

Acceptance criteria:

- Buyer can raise issue against their own order only.
- Evidence is linked to case.

### Phase 3 phase-level test

Buyer web fallback E2E:

1. Buyer opens product link.
2. Buyer checks out.
3. Test payment provider confirms.
4. Buyer opens tracking page.
5. Test logistics provider updates.
6. Buyer opens dispute page and submits evidence.

Phase 3 is not complete until this passes.

## Phase 4 — Seller web dashboard

Goal: Give sellers a power interface without making it mandatory for MVP usage.

### Micro-phase 4.1 — Seller dashboard shell

Tasks:

- Add seller dashboard routes/layout.
- Add first-party auth guard using Neo sessions, not Clerk.
- Let sellers claim dashboard access through OTP/magic link to the WhatsApp phone already linked to their merchant.
- Add sidebar/nav.
- Add onboarding checklist.
- Show merchant verification state.
- Show WhatsApp connection state.
- Show payout setup state.

Testing:

- Component tests.
- Auth/permission integration tests.
- E2E seller dashboard access test.

Acceptance criteria:

- Seller sees only their merchant data.
- Dashboard reflects onboarding progress.

### Micro-phase 4.2 — Catalogue studio

Tasks:

- Product list
- Create/edit product
- Variant and stock management
- AI suggestion panel using the AI provider contract, with a deterministic local/test provider until live AI is wired
- Publish/unpublish actions

Testing:

- E2E product create/edit/publish.
- Unit tests for validation.
- Integration tests for inventory ledger updates.

Acceptance criteria:

- Seller can manage catalogue faster than chat for bulk tasks.

### Micro-phase 4.3 — Orders inbox

Tasks:

- Orders table
- Status filters
- Order detail
- Confirm stock
- Mark preparing/ready
- Request dispatch
- View payment and shipment status

Testing:

- E2E seller processes paid order.
- Integration tests for status transitions and permissions.

Acceptance criteria:

- Seller can operate daily orders from dashboard.

### Micro-phase 4.4 — Payout ledger

Tasks:

- Show pending/eligible/paid payouts.
- Show order linkage.
- Show held payouts and reasons.
- No payout account change without verification workflow.

Testing:

- Integration tests for payout visibility.
- Permission tests.

Acceptance criteria:

- Seller understands what will be paid and why.

### Micro-phase 4.5 — CRM and follow-ups

Tasks:

- Customer list
- Order history
- Segments: unpaid, repeat buyers, inactive buyers
- Draft WhatsApp follow-up templates
- Send through the configured WhatsApp provider; automated tests use a local/test provider double

Testing:

- Integration tests for customer segmentation.
- E2E send follow-up through the provider contract with a local/test provider double.

Acceptance criteria:

- Seller can follow up with buyers from Neo.

### Phase 4 phase-level test

Seller dashboard E2E:

1. Seller logs in.
2. Completes onboarding checklist.
3. Creates product.
4. Processes order.
5. Views payout.
6. Sends follow-up.

Phase 4 is not complete until this passes.

## Phase 5 — Admin, trust, and operations

Goal: Make Neo operationally safe.

### Micro-phase 5.1 — Admin dashboard and RBAC

Tasks:

- First-party admin login guard with MFA or step-up verification.
- Admin roles.
- Merchant list.
- Order search.
- Payment search.
- Shipment search.
- Audit log viewer.

Testing:

- Permission tests for admin roles.
- E2E admin search test.

Acceptance criteria:

- Admin can inspect core system state safely.

### Micro-phase 5.2 — Merchant verification queue

Tasks:

- Review pending merchants.
- Approve/reject/suspend.
- Add notes.
- Record audit logs.
- Notify merchant.

Testing:

- Integration tests for verification transitions.
- E2E approve/reject merchant.

Acceptance criteria:

- Verification decisions are auditable.

### Micro-phase 5.3 — Payment reconciliation admin

Tasks:

- View payment mismatches.
- Manual mark confirmed/failed with reason.
- Prevent unsafe changes.
- Audit every action.

Testing:

- Unit tests for allowed reconciliation actions.
- Integration tests for manual reconciliation.
- E2E admin resolves payment issue.

Acceptance criteria:

- Payment edge cases can be handled without DB edits.

### Micro-phase 5.4 — Dispute centre

Tasks:

- Dispute queue.
- Case detail.
- Buyer evidence.
- Merchant response.
- Resolution action.
- Notification to parties.

Testing:

- E2E admin resolves dispute.
- Integration tests for dispute status transitions.
- Permission tests.

Acceptance criteria:

- Disputes are structured and auditable.

### Micro-phase 5.5 — Risk flags

Tasks:

- Add basic rules engine.
- Flag suspicious merchant/order/payment patterns.
- Show risk flags in admin and seller/buyer flows where needed.
- Hold payouts when required.

Testing:

- Unit tests for risk rules.
- Integration tests for payout hold.
- E2E risky merchant flow.

Acceptance criteria:

- The system can slow down risky activity without blocking normal merchants.

### Phase 5 phase-level test

Operations E2E:

1. Admin verifies merchant.
2. Payment webhook creates mismatch.
3. Admin resolves payment.
4. Buyer raises dispute.
5. Merchant responds.
6. Admin resolves case.
7. Payout is released or held based on outcome.

Phase 5 is not complete until this passes.

## Phase 6 — Creator/affiliate and group-deal lite

Goal: Add Meesho/Pinduoduo/TikTok-style growth loops carefully.

### Micro-phase 6.1 — Creator profiles and payout accounts

Tasks:

- Add creator profile.
- Link user.
- Add payout state.
- Add verification state.

Testing:

- Integration tests for creator creation.
- Permission tests.

Acceptance criteria:

- Creator can exist separately from merchant.

### Micro-phase 6.2 — Campaigns and affiliate links

Tasks:

- Merchant creates campaign.
- Set commission.
- Select products.
- Generate affiliate link/code.
- Track click/open/order events.

Testing:

- Unit tests for commission rules.
- Integration tests for attribution.
- E2E creator link -> order attribution.

Acceptance criteria:

- Attributed sales can be tracked and paid.

### Micro-phase 6.3 — Creator payout calculations

Tasks:

- Calculate commission after successful order.
- Hold commission during dispute/return window.
- Mark eligible after completion.
- Create payout record.

Testing:

- Unit tests for commission calculation.
- Integration tests for dispute impact.
- E2E creator payout eligibility.

Acceptance criteria:

- Creator payouts are correct and auditable.

### Micro-phase 6.4 — Group-deal lite

Tasks:

- Create group deal for product.
- Set threshold, discounted price, deadline.
- Generate share card/link.
- Track participants.
- Complete or expire group.
- Convert successful group to orders.

Testing:

- Unit tests for threshold/deadline logic.
- Integration tests for group state.
- E2E group deal success and expiry.

Acceptance criteria:

- Group deals work for simple cases without complex marketplace mechanics.

### Phase 6 phase-level test

Growth loop E2E:

1. Merchant creates campaign.
2. Creator shares link.
3. Buyer opens link and pays.
4. Order is attributed.
5. Commission is created.
6. Merchant creates group deal.
7. Buyers join.
8. Deal completes or expires correctly.

Phase 6 is not complete until this passes.

## Phase 7 — Hardening, observability, and launch readiness

Goal: Prepare for real users.

### Micro-phase 7.1 — Observability

Tasks:

- Structured logs.
- Error reporting.
- Provider request logs.
- Webhook processing metrics.
- Event tracking.
- Admin provider health page.

Testing:

- Integration tests for logs/events where practical.
- Manual provider failure simulation.

Acceptance criteria:

- Failures can be diagnosed without guessing.

### Micro-phase 7.2 — Security pass

Tasks:

- Review secrets.
- Webhook signature verification.
- RBAC checks.
- Rate limiting.
- Upload validation.
- Audit sensitive admin actions.
- Data access boundaries.

Testing:

- Security-focused integration tests.
- Permission tests.
- Manual abuse cases.

Acceptance criteria:

- Obvious data and payment risks are closed.

### Micro-phase 7.3 — Performance and reliability

Tasks:

- Add indexes.
- Test webhook retries.
- Test idempotency.
- Test common slow queries.
- Add background job retry strategy.

Testing:

- Integration retry tests.
- Load smoke test for webhook endpoint if tooling exists.
- DB query plan review for hot paths.

Acceptance criteria:

- Payment and WhatsApp webhooks are reliable.

### Micro-phase 7.4 — Full system QA

Tasks:

- Run all unit tests.
- Run all integration tests.
- Run all E2E tests.
- Run manual QA checklist.
- Fix only launch-blocking issues.
- Document known limitations.

Testing:

- Full test suite.
- Manual QA.

Acceptance criteria:

- A complete buyer/seller/admin flow works in one environment.
- Known limitations are documented.
- No mobile app dependency exists.

## Final system test

The complete system test should run this story:

1. A seller messages Neo on WhatsApp.
2. Seller registers shop.
3. Seller creates product from text/photo.
4. Product is published.
5. Buyer messages Neo.
6. Buyer searches for product.
7. Neo recommends three options.
8. Buyer opens product page.
9. Buyer checks out.
10. Buyer pays through the configured PSP contract.
11. Payment webhook confirms.
12. Seller receives order.
13. Seller dispatches.
14. Test logistics provider updates tracking.
15. Buyer sees tracking.
16. Buyer raises dispute.
17. Admin reviews dispute.
18. Merchant responds.
19. Admin resolves.
20. Payout/hold state is updated.
21. Audit logs show all critical actions.

The app is not MVP-complete until this works.
