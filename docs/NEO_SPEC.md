# Neo Product & Engineering Specification

> **Document role:** current product and behaviour contract. For the current technical architecture and first-week onboarding path, start with the [engineering handbook](handbook/README.md).

This document is the implemented Commerce product contract. The separate [Neo Homes product strategy](NEO_HOMES_PRODUCT_STRATEGY.md) defines the narrow Homes MVP. Both products retain default-off open-conversation switches; enabling one lets public feedback testers message only that product's dedicated WhatsApp route and does not certify provider effects or a transactional launch. Commerce marketplace, order, payment, payout, delivery, retention, and seller-subscription rules must not be copied into Homes by default.

## 1. What Neo is

Neo is a WhatsApp-native AI Commerce Operating System for Africa, starting with Nigeria.

Neo is not primarily a consumer mobile app. Neo is not just a marketplace. Neo is the commerce layer that helps buyers and sellers complete trusted transactions where they already are: WhatsApp.

The first Commerce client-facing surface is one Neo Commerce WhatsApp number. Buyers use it to search, compare, ask questions, buy, pay, track orders, and resolve issues. Sellers use that same Commerce number to register, create catalogue items, update stock, check orders, receive payout updates, and get help from the merchant copilot. Neo Homes must use an entirely separate number and cannot receive Commerce sessions, tools, templates, Flows, or business state.

When WhatsApp becomes too small for a task, Neo escalates the user to a lightweight web interface. Examples include checkout, product detail pages, seller dashboards, verification, dispute evidence upload, catalogue bulk editing, analytics, affiliate campaigns, and order tracking.

The mobile app should be deferred. It is not part of the MVP. It can be built later for power sellers after the WhatsApp, backend, and web flows prove real usage.

## 2. Core strategic decision

Build in this order:

1. WhatsApp interface
2. Backend commerce core
3. Web fallback/dashboard surfaces
4. Mobile seller app later

The reason is simple: Nigerian social commerce already happens inside WhatsApp. Sellers already use WhatsApp, Instagram, Facebook, TikTok, bank transfers, dispatch riders, and manual notes. Neo should not force them to learn a new app before proving value. Neo should sit inside the flow they already understand.

## 3. Target users

### Buyer

A buyer wants to buy from trusted Nigerian sellers without stress. They may not know the right vendor, the right price, the delivery timeline, or whether the seller is genuine. They should be able to message Neo like this:

- "I need a microwave under ₦200k in Abuja."
- "Show me affordable wigs."
- "Find me a verified tailor in Gwarinpa."
- "Track my order."
- "I paid, has it confirmed?"
- "The item is not what I ordered."

Neo replies with practical options, not long chatbot essays.

### Seller

A seller wants more sales and less manual stress. The seller may be a fashion seller, beauty vendor, food vendor, gadget seller, home goods seller, tailor, skincare vendor, or small distributor. They should be able to message Neo like this:

- "Register my shop."
- "Connect my existing shop."
- "Add this product."
- "This is ₦18,000, 5 pieces available."
- "What orders do I have today?"
- "Mark this order as dispatched."
- "Create a group deal."
- "Send unpaid customers a reminder."
- "What sold best this week?"

Neo should feel like an employee that helps them sell, not like a complex SaaS admin panel.

### Creator / affiliate

A creator promotes products and earns commission from tracked sales. This should start simple: shareable links, WhatsApp share cards, coupon codes, campaign pages, attribution events, and payout status.

### Neo admin / operations

Neo operators need tools to manage merchants, review KYC, resolve disputes, inspect orders, reconcile payments, review risky behaviour, manage logistics providers, and audit system activity.

## 4. Product surfaces

### 4.1 WhatsApp

WhatsApp is the primary UX.

It handles:

- Buyer onboarding
- Seller onboarding
- Product discovery
- Product recommendations
- Catalogue creation via photo, voice note, and text
- Order creation
- Payment instructions
- Payment confirmation notifications
- Delivery updates
- Returns and disputes
- Group deal sharing
- Creator link entry points
- Merchant support
- Buyer support

WhatsApp should use:

- Widget-first interaction design: prefer buttons, lists, CTA URL buttons, and Flows over plain text whenever the next step has bounded choices or a structured action.
- Free-form messages during active service windows
- Approved templates for order updates, payment reminders, delivery events, and reactivation
- Interactive list messages where useful
- Buttons for actions such as "Order now", "Track order", "Pay by transfer", "Share deal"
- WhatsApp Flows where a structured form is better than chat, such as address capture, seller verification, checkout, or dispute evidence
- Plain text should be reserved for arbitrary input such as business names, product descriptions, pickup areas, and customer search queries.

WhatsApp does not create shops or grant owner access. The old `Sell on Neo` and `Start Fresh` buttons show an existing owner their shop summary. For someone without a shop, Neo explains that no shop was opened. Personal listing requests remain separate and unavailable. Connecting an existing shop always leaves chat through an owner-bound protected link. Meta Embedded Signup performs authorization, the seller chooses only from catalogs returned for that authorized business, and a persistent workspace shows the exact preview, missing data, conflicts and rejections before one confirmation creates unpublished Neo drafts. Disconnecting requires a second exact review; only confirmation revokes Meta access, cancels open previews, and purges the encrypted token while retaining imported Neo drafts. Neo does not silently discover catalogs, accept access tokens in chat/browser forms, publish imported items automatically, or promise continuous two-way synchronization.

Forwarded seller text or photos are extraction input for the existing draft/review path. A structured Meta product reference identifies only a catalog and retailer item; without an authorized connection it opens the protected catalog path and never becomes an automatic import or buyer-discovery request.

The approved implementation sequence and permanent Flow/web/provider-hosted boundaries are defined in [the WhatsApp Flows plan](NEO_WHATSAPP_FLOWS_PLAN.md). The plan is not an availability claim: each Flow remains unavailable until its versioned Meta asset and exact deployed target pass their stated tests and provider-certification gate.

The `buyer_checkout@1` contract keeps product discovery list-first and checkout shop-locked. A normal successful search sends one Meta multi-product list containing the best three-to-five current catalogue matches; it does not send separate image previews first. An explicit `Show more`, `Compare`, `Change filters`, or `View options` request opens the encrypted `FILTERS`, `OFFERS`, `COMPARE`, and `DETAIL` screens before `PRODUCTS` and `CART`. A valid native one-store cart instead launches that same signed Flow through technical screen `ADDRESS_ENTRY`, because a Meta entry screen cannot have an incoming Flow route. `ADDRESS` remains the normal checkout address step reached from the in-Flow cart; both address screens continue to `DELIVERY`, `PAYMENT`, and `REVIEW` as one Checkout task. Each discovery launch pre-populates the accepted conversation product/category, budget, colour, size, and seller location, while a checkout launch pre-populates the latest confirmed address and supported preferences or the exact staged values being edited. A fresh delivery quote is always required. Dynamic reads expose up to twenty current offers; buyers can shortlist at most three, and selecting one authoritative product/variant locks all later cart additions to that store. Price, stock, publication, seller verification, published-review aggregate, safe seller location, and available variant facets come from current Neo records. Delivery promises appear only after an address produces a current quote, while the current return surface is stated narrowly as return help. Allowlisted HTTPS product imagery is downloaded with DNS, type, size, timeout, and redirect protections; any unsafe or unavailable image becomes the Neo placeholder. A Flow cart is restricted to one store. Completion stages the cart, quote and pending checkout action, then WhatsApp renders the exact summary with `Pay Now`, `Edit Checkout`, and `Cancel`. Only the digest-bound `Pay Now` action may create the awaiting-payment order, reserve inventory, or initiate payment. `Edit Checkout` cancels the superseded authorization and reopens the same Flow through `ADDRESS_ENTRY`; a failed launch preserves the cart behind `Resume Checkout` and `Get Help`. Native referred-product and seller-first store-scoped handling remain compatibility fallbacks. A definitive Meta rejection preserves its structured error details and queues the exact bound fallback once; ambiguous delivery outcomes reconcile without sending a possibly duplicate fallback.

A grounded product no-stock result shows the exact executed query and carries the live category list in that same WhatsApp message: only categories that have something for sale, largest first with item counts, at most nine plus Deals. With nothing listed the result is plain text. If the separately default-off hybrid supply route has a reviewed, high-confidence external listing, it instead labels that provider and routes the buyer to the provider's checkout without creating a Neo cart, order, payment, stock reservation, shipment, or availability claim. The comparison switch remains independently default-off and separates native Neo checkout choices from external-provider choices. The buyer taps once to open the applicable current options; Neo does not send an intermediate `Browse categories` reply button.

### 4.2 Web buyer surfaces

Buyer web surfaces are not a full consumer app. They are task-specific pages opened from WhatsApp.

Required surfaces:

- Product detail page
- Catalogue page
- Checkout page
- Pay-by-transfer instruction page
- Order tracking page
- Group deal page
- Return/dispute evidence upload page
- Seller verification/trust profile page

### 4.3 Web seller surfaces

Seller web surfaces are for tasks that are too large for WhatsApp.

Required surfaces:

- Seller onboarding dashboard
- KYC and payout setup
- Catalogue studio
- Existing-shop connection, catalog selection, import preview, and draft review
- Merchant-system connection review for provider-owned catalogue, inventory, orders, customers, and payment status; Neo stores only current projections and mappings and never makes provider-owned records Neo-native truth
- Product list and inventory
- Orders inbox
- Delivery management
- Payment and payout ledger
- CRM/customers
- Broadcast/follow-up campaigns
- Creator/affiliate campaigns
- Analytics
- Dispute centre
- Settings

### 4.4 Neo admin surfaces

Required surfaces:

- Admin dashboard
- Merchant review queue
- KYC review
- Order search
- Payment reconciliation
- Shipment monitoring
- Dispute queue
- Risk alerts
- Audit logs
- Provider health
- Template/message management

## 5. MVP scope

The MVP should prove one complete loop:

A seller can register through WhatsApp, create catalogue items, receive an order, accept payment, dispatch the item, and get paid.

A buyer can message Neo, find a product, view trusted seller details, pay by transfer or checkout link, receive provider-backed payment and order confirmation, list purchased items with their statuses, track an owned order by item name, and raise an issue.

### MVP must include

- WhatsApp webhook ingestion
- Conversation state machine
- Buyer and seller identification by phone number
- Merchant registration
- Basic merchant verification state
- Store creation
- Product catalogue
- Product variants
- Inventory quantity
- AI-assisted catalogue generation
- Buyer product search
- AI product recommendation
- Cart/order creation
- Pay-by-transfer instructions
- PSP integration abstraction
- Payment webhook reconciliation
- Order status lifecycle
- Delivery quote abstraction
- Shipment creation abstraction
- Tracking events
- Seller order inbox
- Buyer order tracking
- Buyer-owned purchase history and item-name order resolution
- Dispute/return intake
- Basic admin dashboard
- Audit logs
- Event tracking
- Role-based access
- Test data/fixtures
- End-to-end test path

### MVP should not include

- Native mobile app
- Full live commerce
- Full lending
- Full wallet
- Complex escrow requiring direct custody of funds
- Complex Pinduoduo-style group-buy engine
- Multi-country support
- Advanced AI autonomy for refunds or payouts
- Full public marketplace app

## 6. Non-negotiable principles

### 6.1 WhatsApp-first

Every critical MVP action should either happen inside WhatsApp or be reachable from WhatsApp.

### 6.2 Backend is source of truth

WhatsApp is only a channel. The backend owns the durable state: users, merchants, products, orders, payments, shipments, disputes, payouts, risk events, and audit logs.

### 6.3 Web is fallback, not the main product

Use web when WhatsApp cannot handle the task well.

### 6.4 Mobile app comes later

No mobile app should be built until the core WhatsApp/backend/web system proves repeat seller and buyer usage.

### 6.5 Trust is the product

Every buyer-facing flow must show clear trust cues:

- Verified seller status
- Bank account name
- Order reference
- Payment status
- Delivery estimate
- Return/dispute terms
- Seller rating or history when available

### 6.6 Keep language Nigerian and simple

Use en-NG style. Avoid luxury, futuristic, or over-designed copy. The product should feel reliable, local, and easy.

Neo should treat a named product or category as a complete read-only discovery request even when wording is short or planner confidence is moderate. Obvious product spelling mistakes may be corrected into a grounded catalogue query; genuinely uncertain corrections should produce one specific “Did you mean …?” question. A complete product-like request must never fall back to a generic “What product should I look for?” loop. Catalogue availability, price, stock, seller trust, and delivery claims still come only from backend tools.

## 7. Core business objects

### User

Represents a person interacting with Neo.

Fields:

- id
- phone_number
- email optional
- name optional
- role flags: buyer, merchant_owner, merchant_staff, creator, admin
- default_location
- created_at
- updated_at

Roles are additive: the same user may be a seller and a buyer. Buyer delivery addresses belong to that user's checkout/order journey; `merchant.pickup_address_id` is a separate private courier handoff point for selling and must never be inferred from or overwrite a buyer address. A seller does not need a public physical storefront.

### Merchant

Represents the business seller.

Fields:

- id
- owner_user_id
- business_name
- business_type
- category
- description
- whatsapp_number
- verification_status: unverified, pending, verified, rejected, suspended
- kyc_level: none, basic, bank_verified, identity_verified, business_verified
- pickup_address_id
- return_policy_id
- status: draft, active, paused, suspended
- created_at
- updated_at

### Store

Represents a merchant storefront.

Fields:

- id
- merchant_id
- name
- slug
- description
- logo_url
- public_catalogue_url
- status
- created_at
- updated_at

### Product

Fields:

- id
- store_id
- title
- description
- category
- images
- base_price
- currency default NGN
- status: draft, published, hidden, out_of_stock
- ai_generated_fields
- moderation_status
- created_at
- updated_at

### Product variant

Fields:

- id
- product_id
- sku
- name
- attributes JSON: size, color, shade, weight, pack_size, etc.
- price
- quantity_available
- reserved_quantity
- weight_kg
- status

### Inventory ledger

Every stock change should be append-only.

Fields:

- id
- product_variant_id
- type: initial_stock, manual_adjustment, order_reserved, order_cancelled, dispatched, returned
- quantity_delta
- reason
- actor_id
- created_at

### Buyer

Can be a user profile or separate buyer profile.

Fields:

- id
- user_id
- name
- phone_number
- default_address_id
- created_at

### Address

Fields:

- id
- user_id
- label
- recipient_name
- phone_number
- line_1
- line_2
- city
- state
- country default Nigeria
- landmark
- latitude optional
- longitude optional

### Cart

Fields:

- id
- buyer_id
- merchant_id
- status: active, converted, abandoned, expired
- source_channel: whatsapp, web, affiliate
- created_at
- updated_at

### Order

Fields:

- id
- order_number
- buyer_id
- merchant_id
- store_id
- cart_id optional
- status:
  - draft
  - awaiting_stock_confirmation
  - awaiting_payment
  - payment_pending
  - paid
  - accepted
  - preparing
  - ready_for_dispatch
  - dispatched
  - in_transit
  - delivered
  - completed
  - cancelled
  - refund_requested
  - refunded
  - disputed
- subtotal
- delivery_fee
- service_fee
- discount
- total
- currency default NGN
- payment_id
- shipment_id
- attribution_id optional
- created_at
- updated_at

### Order item

Fields:

- id
- order_id
- product_id
- product_variant_id
- title_snapshot
- price_snapshot
- quantity
- image_snapshot
- return_eligible
- created_at

### Payment

Fields:

- id
- order_id
- provider: paystack, flutterwave, manual, mock
- method: bank_transfer, card, ussd, payment_link, virtual_account
- status: initiated, pending, confirmed, failed, expired, refunded, partially_refunded
- amount
- currency
- provider_reference
- neo_reference
- virtual_account_number optional
- bank_name optional
- account_name optional
- payer_name optional
- webhook_payload
- confirmed_at
- created_at

### Payout

Fields:

- id
- recipient_type: merchant, creator
- recipient_id
- payment_id optional
- order_id optional
- amount
- currency
- status: pending, eligible, processing, paid, failed, held
- reason
- scheduled_for
- paid_at
- provider_reference

### Shipment

Fields:

- id
- order_id
- provider: sendbox, kwik, manual, mock
- status: quote_requested, quoted, booked, pickup_scheduled, picked_up, in_transit, delivered, failed, returned
- pickup_address_id
- delivery_address_id
- tracking_number
- tracking_url
- quoted_fee
- promised_delivery_window
- provider_payload
- created_at
- updated_at

### Tracking event

Fields:

- id
- shipment_id
- status
- description
- location optional
- occurred_at
- raw_payload

### Return case / dispute

Fields:

- id
- order_id
- buyer_id
- merchant_id
- type: wrong_item, damaged, not_delivered, late_delivery, fake_product, missing_item, other
- status: opened, evidence_requested, under_review, merchant_response_requested, approved, rejected, refunded, replacement_pending, escalated, closed
- buyer_claim
- merchant_response
- evidence_urls
- resolution
- created_at
- updated_at

### Chat session

Fields:

- id
- channel: whatsapp, web
- user_id optional
- phone_number
- role_context: buyer, seller, unknown
- current_intent
- state
- metadata
- started_at
- last_message_at

### Message event

Fields:

- id
- chat_session_id
- direction: inbound, outbound
- provider_message_id
- message_type: text, image, audio, interactive, template, flow
- body
- media_url
- parsed_intent
- ai_response_id optional
- created_at

### Creator

Fields:

- id
- user_id
- display_name
- handle
- payout_account_id
- verification_status
- created_at

### Campaign

Fields:

- id
- merchant_id
- title
- products
- commission_type: percentage, fixed
- commission_value
- status
- starts_at
- ends_at

### Affiliate link

Fields:

- id
- campaign_id
- creator_id
- code
- url
- status
- created_at

### Attribution event

Fields:

- id
- affiliate_link_id
- buyer_id optional
- order_id optional
- event_type: click, whatsapp_open, cart_created, order_paid
- metadata
- created_at

### Audit log

Every important state transition should create an audit log.

Fields:

- id
- actor_type
- actor_id
- action
- entity_type
- entity_id
- before_snapshot
- after_snapshot
- ip_address optional
- created_at

## 8. Order lifecycle

The order lifecycle must be explicit and tested.

Recommended MVP flow:

1. draft
2. awaiting_stock_confirmation
3. awaiting_payment
4. payment_pending
5. paid
6. accepted
7. preparing
8. ready_for_dispatch
9. dispatched
10. in_transit
11. delivered
12. completed

Alternative terminal states:

- cancelled
- disputed
- refund_requested
- refunded

Rules:

- An unpaid order cannot be dispatched.
- A paid order cannot be deleted.
- A delivered order can become completed after the return window expires.
- A delivered order can enter dispute if the buyer raises an eligible issue.
- A refunded order cannot be dispatched.
- Stock should be reserved once the order reaches awaiting_payment or paid, depending on merchant policy.
- Stock should be released if payment expires or order is cancelled.
- Payment confirmation must be idempotent.
- Shipment webhook updates must be idempotent.
- Every status transition must be audited.

## 9. Payment model

The MVP should be bank-transfer-first with PSP support.

Payment options:

- Pay by transfer to virtual account
- Payment link
- Card
- USSD, if supported by provider
- Manual confirmation only as admin fallback

Payment requirements:

- Generate a unique order reference.
- Ask for payment after the buyer authorizes the reviewed checkout; do not describe the order as confirmed while payment is pending.
- Show bank name, account number, account name, amount, and expiry time.
- Confirm payment through provider webhook.
- After the provider confirms payment, confirm the payment first and the order second, then expose the order-bound tracking action.
- Do not rely on screenshot proof as the primary confirmation.
- Support payment expiry.
- Support underpayment/overpayment handling later.
- Support manual reconciliation in admin for MVP edge cases.
- Store raw webhook payloads for audit.
- Verify webhook signatures.

### 9.1 Settlement and payout model

The complete commerce loop includes money reaching an eligible seller or creator; a payout status page is not a substitute for transfer execution.

Settlement and payout requirements:

- Choose and version the provider-supported funds-flow model before moving money.
- Allocate every captured minor unit exactly once across seller proceeds, delivery charges, Neo fees, creator commissions, PSP charges, discounts, refunds, reserves, and any applicable tax treatment.
- Post captures, payables, revenue, refunds, reserves, chargebacks, transfers, and reversals to a balanced, append-only financial ledger.
- Derive merchant and creator net payouts from ledger balances; never copy the full buyer payment into a payout without applying the settlement policy.
- Require protected, consent-based, provider-backed identity/business verification and an active payout recipient before eligibility. Ordinary WhatsApp chat must not collect BVN or NIN. Seller NIN may enter only through the signed `seller_identity@1` Flow, must be matched through Dojah to the seller's legal name and WhatsApp phone, and must be purged after every terminal attempt; BVN is not collected.
- The payout verification queue reads current attempts, recipients and eligibility together in oldest-update order. Only attempts with multiple recipients need a separate lookup to preserve the previous choice.
- Execute transfers through the transactional outbox with a stable payout-attempt key, kill switch, bounded retry, and explicit ambiguous-outcome reconciliation.
- Durably ingest and verify payout callbacks before processing; duplicate, late, conflicting, and out-of-order events must converge on one legal state.
- Support full and partial refunds, provider reversals/chargebacks, payout holds, reserves, insufficient settlement balance, and recovery of already-paid losses through visible negative balances and future offsets.
- Notify sellers, creators, buyers, and operations from backend-confirmed state only.
- Reconcile provider balances, internal ledger balances, payables, reserves, and payout attempts continuously; unexplained divergence blocks payout release.

The approved first policy is immutable version `platform-collected-ngn-v1`, effective 15 July 2026:

- The PSP captures the buyer's complete order total into the Neo-controlled platform settlement flow. Split settlement and merchant subaccounts are not used by this version.
- Merchandise proceeds belong to the merchant after seller-funded discounts and creator commission. A discount cannot consume delivery or service fees, and a creator commission cannot exceed discounted merchandise proceeds.
- Creator commission belongs to the attributed creator. Percentage commission is calculated in integer minor units by rounding down; the residual minor units remain merchant proceeds.
- Delivery fees belong to the courier. Service and transaction fees belong to Neo.
- PSP charges belong to Neo and never reduce merchant, creator, or courier proceeds. If the PSP charge exceeds Neo revenue, the negative Neo result remains visible as Neo's loss.
- Refunds and chargebacks must explicitly reverse the original merchant, creator, courier, and Neo allocation. Any non-refunded PSP charge remains Neo's loss. Partial reversals fail closed without an exact component breakdown.
- Merchant and creator proceeds remain fully held until the order is `completed` with no open dispute, return/refund review, or risk hold. A hold changes availability, not ownership.
- NGN is the only supported settlement currency. Every value is an integer minor-unit amount; negative inputs and non-zero tax amounts fail closed until a reviewed tax policy exists.
- Payout execution requires the matching policy version, a reconciled allocation, recorded PSP-charge evidence, a released balance, and provider minimum/maximum bounds from the reviewed provider contract. A missing input blocks execution.
- Policy definitions are append-only code versions. Informational payout creation, reallocation, and status audits record the policy version and complete allocation snapshot.

The current seller and creator payout ledgers are backed by funded ledger balances. Confirmed captures and approved allocations post to the balanced append-only ledger; merchant and creator rows expose only released owner balances, while held ownership stays unavailable. A payout-recipient lifecycle requires owner consent, provider-backed identity/business verification, operations review, an encrypted/masked provider recipient, one active recipient, and a cooling period after replacement. Bank-name resolution alone is not payout eligibility. The Paystack adapter creates a transfer recipient from the resolved and explicitly confirmed Nigerian account. Controlled payout and refund execution creates stable attempts and outbox commands, revalidates exact funded/unheld balances before delivery, preserves provider acceptance as reconciling, and posts balanced journals only from terminal provider evidence. Signed payout, refund, reversal, and chargeback callbacks are durably received before processing. Original-owner compensating entries, reserves, payout freezes, visible negative balances, and atomic future-settlement offsets preserve already-posted history while converging order, payment, and payout state. Both money-movement kill switches default off, and production enablement is rejected until the live providers and continuous financial reconciliation are certified in Phase 4.

Neo must not claim that sellers or creators get paid through Neo until Safety Programme Phase 3B and the Phase 4 live-provider and financial reconciliation gates pass.

## 10. Logistics model

Neo should not build its own fleet in MVP.

Use a provider adapter pattern:

- local/test provider double for automated tests
- manual provider for early operations
- Sendbox adapter
- Kwik adapter
- future providers

Shipment requirements:

- Quote delivery fee
- Create shipment
- Assign tracking number
- Receive tracking webhook
- Display buyer-friendly timeline
- Notify buyer through WhatsApp
- Notify seller when action is needed
- Allow manual shipment update by admin

## 11. AI responsibilities

AI should assist but not become the source of truth.

### Buyer AI

Responsibilities:

- Understand buyer intent
- Ask concise clarifying questions
- Recommend products
- Compare options
- Explain seller trust signals
- Create carts/orders through backend tools
- Track orders
- Start support/dispute flows

Buyer AI must not:

- Invent stock
- Invent delivery promises
- Confirm payment without backend confirmation
- Promise refunds without policy/system confirmation
- Hide seller or fee information

### Seller AI

Responsibilities:

- Register seller
- Create listings from photos, text, and voice notes
- Suggest titles, descriptions, prices, variants, categories, and delivery weight
- Summarise orders
- Draft replies
- Suggest restock or pricing actions
- Start campaigns
- Explain payout status

Seller AI must not:

- Publish prohibited items
- Change payout account without verification
- Mark payment as confirmed
- Issue refund without allowed workflow
- Alter audit history

### Admin AI

Later, AI can summarise disputes, risky merchants, and reconciliation issues. Human review remains required for sensitive decisions in MVP.

### Assistant-quality architecture

The [conversation-engine handbook chapter](handbook/04-conversation-engine.md) explains the current architecture without giving the model commerce authority. New conversational work uses goal-scoped constraints with provenance/lifecycle, bounded outcome/reference memory, a validated semantic turn delta, deterministic outcome-aware policy, typed backend tools, grounded response composition, and transcript/replay evaluation. AQ0–AQ6 are complete. `neo-conversation-tools-v23` covers supported WhatsApp buyer/seller reads and actions, including group-deal participation, cart/quote/checkout, cancellation/refund/review, privacy/support, retention reads/actions, seller registration/publication/fulfilment/follow-up, and protected identity/payout handoff. `neo-conversation-candidate-adapter-v21` replays exact frozen results with zero database/provider effects; governance and buyer actions require HMAC-attested evidence, while seller actions require independently loaded durable receipts. Migration `055_conversation_quality_grading.sql`, the protected `/admin/conversation-quality` dashboard, and `npm run ai:quality:ops` provide the bounded quality loop. The 12-turn benchmark remains the zero-unintended-write contract.

## 12. Trust and risk requirements

MVP trust signals:

- Seller verification status
- Linked bank account name
- Order reference
- Payment status
- Delivery promise
- Return policy
- Support path
- Buyer evidence upload
- Merchant response path
- Audit log

Risk checks:

- Sudden spike in orders
- Many disputes
- Many cancelled paid orders
- Payout account changed recently
- Merchant not verified
- Product category requires stricter review
- Buyer reports seller
- Suspicious payment mismatch

## 13. Compliance and data protection

Build with Nigeria-first compliance assumptions.

Minimum requirements:

- Privacy policy
- Consent capture
- Data deletion process
- Role-based access control
- Sensitive field encryption where appropriate
- Audit logs
- Admin access logs
- Webhook signature verification
- Least-privilege API keys
- No hardcoded secrets
- Environment variable validation
- Clear customer support and refund processes
- Truthful product information
- Clear delivery and return terms

## 14. Authentication and access

Recommended:

- Neo should use first-party auth, not Clerk or another hosted identity UI, because the primary identity anchor is the WhatsApp phone number already tied to commerce state.
- Buyers can use phone-number identity through WhatsApp initially.
- Sellers can start through WhatsApp, then claim dashboard access through a Neo-owned OTP/magic-link flow sent to the verified WhatsApp phone number.
- Dashboard sessions should use signed, HTTP-only cookies backed by server-side session records.
- Admins must use secure first-party login with MFA or step-up verification before sensitive actions.
- Staff roles should be supported but can be minimal in MVP.

Roles:

- buyer
- merchant_owner
- merchant_staff
- creator
- support_admin
- ops_admin
- super_admin

## 15. Events and analytics

Track every important action.

Core events:

- whatsapp_message_received
- user_identified
- merchant_registration_started
- merchant_registration_completed
- kyc_submitted
- store_created
- product_draft_created
- product_published
- catalogue_shared
- buyer_search_started
- recommendation_shown
- product_viewed
- cart_created
- order_created
- payment_initiated
- payment_confirmed
- order_accepted
- shipment_created
- order_delivered
- dispute_opened
- payout_created
- payout_paid
- affiliate_link_clicked
- creator_order_attributed

MVP KPIs:

- Time to first catalogue
- Merchant activation rate
- Time to first order
- Buyer chat to order conversion
- Payment confirmation rate
- Payment reconciliation failure rate
- Dispatch SLA
- Delivery SLA
- Dispute rate
- Refund rate
- Repeat merchant usage
- Repeat buyer purchase

## 16. UX tone

Neo should feel:

- trustworthy
- practical
- local
- conversational
- merchant-friendly
- low-clutter
- warm
- not luxury
- not futuristic fantasy

Example copy:

- "Let’s set up your shop."
- "Your payout account is linked."
- "This seller is verified."
- "Pay exactly ₦18,500 to this account."
- "We’ll confirm automatically once payment lands."
- "Your order is ready for dispatch."
- "Upload a clear photo or short video so we can review this quickly."

Avoid:

- vague AI buzzwords
- excessive emoji
- American-only language
- over-polished luxury commerce tone
- long paragraphs inside WhatsApp

## 17. Required test mindset

Every feature must be testable as a small unit, as an integration, and as part of a user journey.

Use:

- unit tests for pure business rules
- integration tests for APIs, DB, services, webhooks, and adapters
- contract tests for provider adapter interfaces
- end-to-end tests for buyer/seller/admin journeys
- seeded fixtures for deterministic testing
- local/test provider doubles for WhatsApp, payments, logistics, and AI, while production provider paths remain explicit and validated
- manual QA checklists for UX and edge cases

No phase is complete until tests pass and the phase demo journey works end to end.

## 18. Delivery roadmap ownership

The completed safety and finance slice history remains in the [historical architecture audit](audits/neo-conversational-commerce-architecture-audit.md). The active cross-cutting reliability programme is in the [systemic reliability audit](audits/neo-systemic-product-reliability-audit.md). Phase 2, the bounded Phase 3 conversation/tool work, and all six guarded Phase 3B finance slices are complete. Product roadmap boundaries continue as follows:

- **Phase 3B — Financial settlement and payouts (6 slices):** money-flow policy; immutable ledger and net payouts; merchant/creator verification and recipient management; payout execution through the outbox; callback reconciliation/admin operations; refunds, chargebacks, reserves, and negative balances.
- **Phase 4 additions:** the immutable environment-scoped certification model and production provider-call gates are implemented, along with a non-default evidence-only Meta, payment/refund, courier-quote, and MinIO canary runner. The runner requires explicit deployed environment and credential-version labels before provider contact, and recording binds embedded evidence to the current exact target instead of relabelling it. Every enabled provider still needs a reviewed exact-environment drill. The Paystack payout adapter exists but remains disabled or uncertified for general funded operation. Continuous financial scanners, complete privacy fulfilment, journey evidence, lifecycle telemetry, and exact operational closure remain active systemic work.
- **Phase 5 — Seller operations and monetization (5 slices):** photo/voice catalogue drafting; merchant teams and scoped permissions; seller analytics/reports/low-stock alerts; broadcasts/templates/consent/campaign measurement; subscriptions, transaction-success fees, credits, invoices, failed billing, and merchant statements.
- **Phase 6 — Marketplace expansion backlog (5 slices):** wishlists; gifts; negotiation; supplier discovery; geospatial discovery.

Phase 4 now blocks a complete-commerce/general-production claim; Phase 3B money movement stays disabled until those live-provider and continuous-reconciliation gates pass. Phase 5 completes specified seller operating-system and commercial commitments. Phase 6 is later expansion work and remains outside public claims until each slice ships and passes its own end-to-end gate.

## 19. Retention integration boundary

The [retention integration programme](NEO_RETENTION_PLAN.md) extends existing Commerce foundations without making an engagement layer authoritative over orders, payments, inventory, shipments, refunds, or support. Migrations `066` and `067` add append-only retention evidence, typed order support subjects, buyer-owned saved intents, purpose-specific WhatsApp consent, and durable notification outcomes. `neo-conversation-tools-v23` includes verified seller-attention, owned recent-order, cart-only reorder, saved-intent, notification-consent, and native return-case contracts.

Seller attention, post-purchase controls, and reorder are default-off closed-beta capabilities. Address and rescheduling requests pause only their typed human-support subject, leave unrelated Neo activity usable, and never mutate a courier booking. Reorder revalidates the entire prior order, requires explicit choices for unavailable items or changed prices, and creates only an active cart before the normal address, fresh quote, confirmation, and payment steps.

Saved-intent alerts and personalisation remain activation-blocked by incomplete Phase 4 deletion/anonymisation and exact consent/template/provider gates. Ranking can use only the current explicit request, explicit saved preferences, verified fulfilled purchase history, and current catalogue facts, in that order. Loyalty, broad broadcasts, automatic recurring purchases, inferred refill schedules, sensitive profiling, and automatic courier changes are excluded.
