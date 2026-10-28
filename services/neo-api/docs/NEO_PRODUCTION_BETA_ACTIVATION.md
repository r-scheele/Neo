# Neo Production Beta Activation

**Status:** Buyer checkout Flow `1566653258396261` is published and enabled for the closed beta from the exact unified native-cart asset in commit `0d62d6c`; published Flow `1580494026781035` is the immediate asset rollback. Seller-catalog Embedded Signup configuration `1671725677268378` was created on 25 July 2026 with the required business, catalog, and WhatsApp-management permissions. Neo is classified as a Meta Tech Provider and business portfolio `976338521976067` is verified. App Review draft `2190892204977091` is not submitted because access verification, permission descriptions, required API test calls, end-to-end screencasts, data-handling answers, and reviewer instructions remain incomplete; the Meta app remains unpublished. The protected seller-import implementation is deployed and healthy, but `SELLER_CATALOG_IMPORT_ENABLED` is unset and therefore remains default-off; the versioned production target still reports `meta_catalogue/meta` as uncertified. The full real-money beta remains blocked on App Review, deployed authorization, physical-device evidence, funded balances and exact live certification evidence.
**Date:** 21 July 2026
**Scope:** A capped real-money, real-product beta that proves seller onboarding, NIN verification, catalogue, order, payment, delivery, completion, refund controls and seller payout end to end.

Do not paste secrets into chat, tickets, screenshots or this repository. Put them in the production secret manager/Coolify environment, give the operator access to the provider dashboards, and supply only non-secret account/asset IDs in the activation record.

## What the owner must provide

### 1. Meta WhatsApp

- A Meta Business portfolio and WABA that have completed the business/phone review needed for production messaging.
- Publish the Neo Meta app only after App Review/Advanced Access approves `business_management`, `catalog_management`, `whatsapp_business_management`, and any separately required messaging permission. Configuration `1671725677268378` is the prepared seller-import configuration; put that exact non-secret ID in `META_EMBEDDED_SIGNUP_CONFIG_ID` only after review and deployed-target verification.
- `META_APP_ID`, `META_APP_SECRET`, a long-lived system-user `META_WHATSAPP_ACCESS_TOKEN`, `META_WHATSAPP_BUSINESS_ACCOUNT_ID`, `META_WHATSAPP_PHONE_NUMBER_ID` and `META_WHATSAPP_WEBHOOK_VERIFY_TOKEN`.
- Permission for Neo to create/update and publish the four assets with `npm run meta:commerce:setup -- --publish`.
- The resulting published IDs for `META_WHATSAPP_ADDRESS_FLOW_ID`, `META_WHATSAPP_PAYMENT_FLOW_ID`, `META_WHATSAPP_VERIFICATION_FLOW_ID`, and `META_WHATSAPP_BUYER_CHECKOUT_FLOW_ID`.
- A generated Flow endpoint RSA key pair: register only its public key with Meta, store `META_WHATSAPP_FLOW_PRIVATE_KEY` and any `META_WHATSAPP_FLOW_PRIVATE_KEY_PASSPHRASE` in the production secret manager, and certify encrypted exchange plus key rotation against the candidate `https://api.withneo.app/webhooks/whatsapp/flows`. Do not change the live Meta endpoint until the new hostname resolves, its certificate is valid, and the verification handshake passes.
- One approved canary recipient in `META_WHATSAPP_TEST_RECIPIENT_PHONE`, the exact tester phone allowlist, and any approved templates required outside the 24-hour customer-service window.
- A non-secret `META_CREDENTIAL_VERSION` rotation label.

### 2. NIN verification through Dojah

- A signed Dojah production agreement and data-processing terms.
- Written confirmation that the Neo production account is authorized for the NIMC-backed NIN lookup used by `/api/v1/kyc/nin`; NIMC's enterprise rules require verification through an authorized platform/license boundary.
- Funded production verification credits plus `DOJAH_APP_ID` and `DOJAH_PRIVATE_KEY`.
- An approved seller privacy notice describing purpose, Dojah disclosure, the legal basis/consent, immediate terminal purge, retained outcome evidence, access/deletion rights and support contact.
- A non-secret `IDENTITY_CREDENTIAL_VERSION` label.
- No BVN. Neo's contract does not accept it.

Until every item above is complete, production must use `NIN_PROVIDER=disabled` and omit the seller verification Flow ID and Dojah credential fields. The disabled adapter always fails closed and is not a verification substitute.

Dojah's documented lookup returns NIN identity fields including legal name and registered phone. Neo requires both the submitted legal name and the NIN registered phone to match the seller's verified WhatsApp identity. The raw NIN and legal name exist only as encrypted queued input and are removed after success, rejection or provider failure.

References: [Dojah NIN lookup](https://docs.dojah.io/docs/nigeria/lookup-nin), [NIMC enterprise verification guide](https://wiki.nimc.gov.ng/docs/mws_enterprise_ug_1.0.1.pdf).

### 3. Buyer payments, refunds and seller payouts through Paystack

- A Paystack **registered business** with Transfers enabled. Paystack does not permit Starter businesses to use Transfers.
- A live `PAYSTACK_SECRET_KEY`, the Paystack production webhook set to the candidate `https://api.withneo.app/webhooks/paystack` (Neo routes signed charge and transfer events from that one endpoint), and a funded Paystack NGN balance. Do not change the live endpoint before DNS, certificate, and callback verification complete. `/webhooks/payout` remains a compatible transfer-only callback endpoint for providers that support a separate URL.
- Paystack Dashboard transfer confirmation disabled for automated single transfers, or a separate engineering change to implement OTP/finalization or URL approval. The current adapter intentionally does not accept an OTP in WhatsApp or Neo Flow.
- A balance cap covering the maximum simultaneous buyer collections, provider fees, approved refunds and seller payouts. Provide the permitted per-order amount, per-tester daily amount, total beta exposure, refund reserve and payout ceiling.
- A non-secret `PAYMENT_CREDENTIAL_VERSION` and separate `PAYOUT_CREDENTIAL_VERSION`.
- `PAYOUT_PROVIDER=paystack`, `PAYMENT_PROVIDER=paystack`, `PAYMENT_REFUNDS_ENABLED=true` only after their exact certifications, and `PAYOUT_TRANSFERS_ENABLED=true` only for the funded payout drill/rollout.

Neo's buyer Flow selects Pay with Transfer; it never collects card PAN, CVV, PIN or OTP. Paystack returns the temporary account instructions inside WhatsApp. A signed Paystack event remains payment authority. For payouts, a recipient is created from Neo's Paystack-resolved and seller-confirmed bank account; provider acceptance remains reconciling until terminal evidence.

References: [Paystack Pay with Transfer](https://paystack.com/docs/payments/payment-channels/), [Paystack transfer recipients](https://paystack.com/docs/transfers/creating-transfer-recipients/), [Paystack single transfers](https://paystack.com/docs/transfers/single-transfers/), [Paystack transfer checks](https://paystack.com/docs/transfers/how-transfers-work/).

### 4. Live delivery

- A live Sendbox business account, funded wallet/credit and the approved API product for quote, booking and tracking.
- `SENDBOX_API_KEY`, `SENDBOX_WEBHOOK_SECRET`, the confirmed production API base URL and a non-secret `LOGISTICS_CREDENTIAL_VERSION`.
- At least one real seller pickup address and one real buyer delivery address inside the exact service area, with contact names, Nigerian phones, parcel weight/dimensions/value and permitted delivery window.
- A documented provider cancellation/failed-pickup/refund procedure and an operator with dashboard access during the drill.
- Confirmation that the seller has the physical product, packaging and handoff availability before the buyer is allowed to pay.

### 5. Private evidence storage and runtime

- PostgreSQL 17 production connectivity and migration authority.
- MinIO/S3-compatible private bucket credentials: `MINIO_ENDPOINT`, `MINIO_ACCESS_KEY`, `MINIO_SECRET_KEY`, `MINIO_BUCKET`, region and lifecycle/backup policy.
- A non-secret `UPLOAD_CREDENTIAL_VERSION`.
- `AUTH_SESSION_SECRET`, `AUTH_OTP_PEPPER`, `APPLICATION_RELEASE`, the public/app/API/docs origins, OpenAI key/model, deployed webhook routes and worker process.
- Monitoring/alert ownership for provider callbacks, dead letters, payment/payout reconciliation, private-upload failures, identity-provider failures and logistics exceptions.

### 6. Beta people, goods and money

- Named seller and buyer testers with canonical WhatsApp phones, roles and signed consent to a real-money operational test.
- One or more real products with seller, SKU, current price, stock, weight, pickup location, return rules and replacement/refund responsibility.
- Buyer delivery details, permitted delivery instructions/window and consent before using a shared static location.
- The exact test budget and source of funds. Funding users is an operations action outside Neo; record who funds each purchase, whether funds are a grant or reimbursable, and who bears PSP/courier/refund loss.
- An operations admin, finance/reconciliation admin and incident owner available throughout the canary.

## Required production switches

For the first real-money beta deployment:

```dotenv
APP_ENV=production
AUTOMATED_COMMERCE_WRITES_ENABLED=true
CLOSED_BETA_PROVIDER_WRITES_ENABLED=true
CLOSED_BETA_REAL_MONEY_ENABLED=true
CLOSED_BETA_PHONE_NUMBERS=+234...
CLOSED_BETA_SANDBOX_LOGISTICS_ENABLED=false
CLOSED_BETA_SANDBOX_PAYOUTS_ENABLED=false
PAYOUT_TRANSFERS_ENABLED=false
PAYMENT_REFUNDS_ENABLED=false
WHATSAPP_DELIVERY_MODE=outbox
PAYMENT_DELIVERY_MODE=outbox
LOGISTICS_DELIVERY_MODE=outbox
MOCK_WHATSAPP_PROVIDER=false
MOCK_PAYMENT_PROVIDER=false
MOCK_LOGISTICS_PROVIDER=false
MOCK_IDENTITY_PROVIDER=false
MOCK_NIN_PROVIDER=false
MOCK_UPLOAD_PROVIDER=false
PAYMENT_PROVIDER=paystack
PAYOUT_PROVIDER=paystack
IDENTITY_PROVIDER=paystack
NIN_PROVIDER=dojah
LOGISTICS_PROVIDER=sendbox
META_WHATSAPP_ADDRESS_FLOW_ID=<published-id>
META_WHATSAPP_PAYMENT_FLOW_ID=<published-id>
META_WHATSAPP_VERIFICATION_FLOW_ID=<published-id>
META_WHATSAPP_BUYER_CHECKOUT_FLOW_ID=<published-id>
WHATSAPP_FLOW_IMAGE_ALLOWED_HOSTS=<comma-separated-exact-product-image-hostnames>
META_WHATSAPP_FLOW_PRIVATE_KEY=<secret-pem-or-base64:encoded-pem>
WHATSAPP_BUYER_CHECKOUT_FLOW_ENABLED=false
```

Keep `PAYOUT_TRANSFERS_ENABLED=false` and `PAYMENT_REFUNDS_ENABLED=false` until their exact live certification records are present. Enable each only for its scheduled drill and leave the closed-beta phone boundary in place.

## Activation sequence

1. Load secrets, run `npm run env:check`, deploy migrations and verify `/health/providers` is fail-closed for every uncertified live target.
2. Run the safe provider canaries for Meta, payment, identity, logistics and object storage. Merge reviewed callback/timeout/rotation/outage/recovery evidence and record exact certifications.
3. Create the Meta buyer-checkout draft and store its exact ID, then run `npm run meta:buyer-checkout:validate` to upload and inspect only that configured draft. This command refuses Flow creation, publication, endpoint changes, and catalogue sync. With the deployed checkout flag still off, send one draft-device CTA only through `npm run meta:buyer-checkout:canary -- --confirm-flow-id=<id> --confirm-recipient=<configured-test-phone> --query=<catalogue-query>`; the command requires the exact configured Flow and allowlisted recipient, a bound idle buyer session, `DRAFT` status, zero validation errors, and unchanged commerce-write counts. After the reviewed device evidence and explicit publication approval, run `npm run meta:buyer-checkout:publish`; it uploads, binds, validates, and publishes only that configured DRAFT Flow and refuses Flow creation, other Flow changes, and catalogue sync. Configure only exact audited product-image hostnames, redeploy with the checkout flag still off, and complete each required recovery drill. Enable buyer checkout only after its filter, offer, compare, detail, seller-lock, image-placeholder, encrypted endpoint, fallback, expiry, replay, and no-write-before-confirmation drills pass.
4. Seller creates a workspace/product, completes NIN verification in Flow, resolves and explicitly confirms the payout account, and passes operations payout-recipient review.
5. Buyer discovers the real product, sends static location if desired, completes delivery details and payment method, reviews the exact order and confirms once.
6. Buyer pays the exact Paystack temporary account. Verify the signed webhook, captured ledger allocation and order state before booking delivery.
7. Book the quoted real courier only after the existing quote confirmation; observe pickup, tracking callbacks and delivered/completed state.
8. Verify payment/courier/internal balances and absence of critical reconciliation cases. Then enable and execute the capped seller payout once.
9. Verify the signed payout callback or terminal status read, balanced payout journal, seller notification and final provider/internal balances.
10. Run one controlled refund/cancellation scenario separately. Do not combine failure drills with the first successful end-to-end order.

The beta is complete only when every step has immutable evidence and no unmatched callback, reconciling transfer, dead-lettered consequential command, private-upload leak, unresolved critical balance difference or uncertified provider target remains.
