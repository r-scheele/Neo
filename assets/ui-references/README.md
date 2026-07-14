# Neo UI References

Generated with built-in imagegen for Neo's lightweight WhatsApp-native commerce web layer.

## Files

- `neo-mobile-commerce-flow.png`: store catalogue, product detail, checkout, payment instructions / confirmation.
- `neo-order-support-flow.png`: order tracking, dispute / return intake, dispute status, seller trust / verification.
- `neo-responsive-group-deal.png`: desktop catalogue, desktop checkout, mobile group deal.
- `neo-component-states.png`: buttons, cards, badges, status pills, forms, alerts, timelines, loading and empty states.
- `neo-seller-dashboard-shell.svg`: seller dashboard shell, sidebar navigation, onboarding checklist, and setup states.
- `neo-catalogue-studio.svg`: seller catalogue studio with product list, edit form, stock controls, deterministic AI suggestions, and publish actions.
- `neo-orders-inbox.svg`: seller orders inbox with status filters, order detail, payment and shipment context, and fulfilment actions.
- `neo-payout-ledger.svg`: seller payout ledger with order-linked pending, eligible, paid, and held payout states.
- `neo-customer-crm.svg`: seller customer list with segments, order history, and WhatsApp follow-up actions.
- `neo-operations-admin.svg`: operations admin risk holds with merchant flags, payout guardrails, and monitor-only signals.
- `neo-buyer-reviews.svg`: buyer review submission, public review summaries, and trust guardrails.
- `neo-seller-waitlist.svg`: outcome-first seller acquisition copy, working value promises, WhatsApp consent, and early-access action.

## Visual Direction

- Mobile-first, practical, fast, and legible on low-end Android screens.
- Warm off-white surfaces, charcoal text, deep green trust CTAs, soft mint trust backgrounds, amber pending states, coral/red only for errors.
- Use real commerce flows, not marketplace or marketing-page patterns.
- WhatsApp is the natural continuation and support path.
- Trust is visible near decisions: verified seller, payment protected, return terms, delivery estimates, and support access.

## Page Layouts

- Store catalogue: seller identity and trust first, then product grid, then sticky WhatsApp CTA.
- Product detail: image, title, price, stock, delivery, returns, seller trust, order CTA, WhatsApp CTA.
- Checkout: buyer details, WhatsApp phone, address, pay-by-transfer option, order summary, payment-before-dispatch note.
- Payment confirmation: order reference, exact amount, bank details, payment reference, track order, WhatsApp continuation.
- Tracking: payment and shipment status, tracking number, milestone timeline, seller info, WhatsApp support.
- Dispute intake: order summary, issue chips, explanation field, evidence upload placeholder, calm submit path.
- Dispute status: case reference, current status, review timeline, evidence summary, expected response time.
- Seller trust profile: verification status, KYC level, category, return policy, support path, buyer-safe payment explanation.
- Seller dashboard shell: merchant identity, sidebar navigation, checklist progress, WhatsApp connection, catalogue state, payout setup state.
- Catalogue studio: product list, create/edit form, variant price and stock, AI suggestion panel, publish/unpublish actions.
- Orders inbox: status filters, attention-first order list, payment/shipment state, confirm stock, mark preparing/ready, and request dispatch.
- Payout ledger: order-linked payout rows, pending/eligible/paid/held totals, hold reasons, and no account edit shortcut.
- Customer CRM: buyer list, unpaid/repeat/inactive segments, order history, and WhatsApp follow-up templates.
- Operations admin: risk flags, flagged merchant rows, payout hold status, monitor-only payment signals, and admin trust metrics.
- Group deal: product summary, regular vs group price, buyer requirement, deadline, progress, share to WhatsApp.
- Buyer reviews: authenticated delivered-order review form, one-review-per-order guardrail, public rating count, and recent buyer comments.

## Reusable Components

- Primary CTA, secondary button, WhatsApp CTA, loading and disabled button states.
- Product cards with image, price, stock, rating/trust metadata.
- Trust badges for verified seller, payment protected, KYC level, return available.
- Status pills for pending payment, confirmed payment, in transit, delivered, dispute opened.
- Order timeline with completed, current, and future milestones.
- Form inputs, phone input, address textarea, segmented issue chips, evidence upload.
- Alerts for payment pending, success, error, empty state, and skeleton loading.
