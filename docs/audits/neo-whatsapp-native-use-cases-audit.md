# Neo WhatsApp Native Use-Case Audit

**Date:** 18 July 2026
**Reference:** supplied Neo WhatsApp Flows concept image
**Scope:** current repository behavior, not a claim that unpublished Meta Flow assets or uncertified provider capabilities are live

## Outcome

The image is now an accurate product-direction summary for the bounded paths implemented in Neo. The repository supports native catalogue products, quick replies, lists, signed delivery/payment/seller-identity Flows, canonical order review, Paystack transfer instructions inside WhatsApp, inbound/outbound documents, static locations, delivery instructions/windows, private payment-receipt evidence, Dojah NIN verification, and a live Paystack seller-payout adapter.

Code completion is not the same as live activation. The Meta Flow assets are not yet published from this checkout, live Dojah/Paystack/Sendbox credentials were not supplied, and exact-target certification records do not exist for the new deployment targets. Production remains fail-closed until the activation inputs in `docs/NEO_PRODUCTION_BETA_ACTIVATION.md` are supplied and the controlled live drills pass.

## Image-to-runtime matrix

| Use case | Audit status | Current source evidence | Gap and disposition |
|---|---|---|---|
| Native Flow | Code-complete; assets unpublished | `delivery_address@1`, `payment_method@1`, `seller_identity@1`, authenticated Flow tokens | Exact buyer/session/subject/expiry bindings fail before domain handling. Publishing and device evidence remain activation work. |
| Quick reply buttons | Complete | `interactiveButtons()` and Meta `button` payload rendering in `src/whatsapp.ts` | Used for bounded confirmations and next steps. Keep action-specific IDs and digest-bound order confirmation. |
| List messages | Complete | `interactiveList()` and Meta `list` payload rendering | Used for bounded recommendation/category/seller choices. |
| Product messages | Complete | Meta `product`/`product_list`, catalogue mapping, and native catalogue-order parsing | Published, active, in-stock variants remain backend-authoritative. |
| Payment approval | Code-complete; asset unpublished | Signed `payment_method@1`, buyer/session/pending-action token binding, then digest-bound `Confirm order` and `initiate_payment` | Flow submission stages `bank_transfer`; it does not create an order, call Paystack, or confirm settlement. WF-01 will generalize its lifecycle/observability. |
| Document sharing | Complete for transport and payment receipts | Meta document parse/send/download; digest, size, content and private-upload validation | A receipt remains evidence only. Dispute-specific document UX remains a later product surface, not a transport gap. |
| Location sharing | Complete | Meta static-location parse/send plus active-checkout binding | Coordinates supplement, never replace, the signed textual delivery address. |
| Delivery details | Complete for checkout | Signed Flow includes address, landmark, delivery instructions/window and optional shared coordinates | The exact live courier quote is still revalidated before confirmation and booking. |
| Review your order | Complete | `PendingPlaceOrderPayload`, `pendingOrderConfirmationMessage()`, and live price/stock/quote revalidation | Implemented as canonical quick-reply confirmation rather than a Flow screen. WF-03 may render the same snapshot in a Flow but must preserve the same digest and revalidation. |
| Payment | Code-complete for Paystack transfer; asset unpublished | `payment_method@1`, `createPaystackPaymentProvider()` direct `/charge` path, queued initialization, signed webhook processing | Payment choice and instructions stay in WhatsApp. Hosted-only provider configurations fail closed. Card capture remains unavailable without Neo's current PCI evidence and provider approval. |
| Verify seller identity | Code-complete; Dojah live activation required | Signed `seller_identity@1`; staged AES-GCM data; Dojah NIN lookup; legal-name and registered-phone match; immediate purge | No BVN is collected. Flow completion alone does not verify the seller; only the bound provider result can set `identity_verified`. |
| Additional information | Complete for delivery | Delivery instructions/window persist on the address and are sent to supported courier adapters | Free-form instructions are bounded and tied to the active checkout. |
| Seller payout | Code-complete; live activation required | Confirmed bank account, Paystack transfer recipient, operations review/cooling, funded ledger, outbox transfer, signed callback and reconciliation | An accepted Paystack transfer remains `reconciling`; only terminal evidence marks it paid. |

## Payment decision

For Nigeria, Paystack documents a direct server-side Charge API and a Pay with Transfer response containing a temporary account number, account name, bank, and expiry. It also documents `charge.success` webhook verification. Neo uses that path for WhatsApp payment because it avoids both a Neo web checkout and buyer credential capture.

The payment Flow should therefore collect only the bounded method choice and explicit approval, then let the backend create the provider charge and return verified instructions in WhatsApp. It must never accept an arbitrary beneficiary account from a buyer or seller.

Card entry is a different boundary. Paystack documents that direct Card API access requires current PCI-DSS compliance evidence and provider enablement. Until those exact conditions exist and are recorded, Neo must not collect PAN, expiry, CVV, PIN, or OTP in its own Flow. This is a current capability limit, not a permanent product prohibition.

Primary provider references:

- [Paystack payment channels and direct Charge API](https://paystack.com/docs/payments/payment-channels/)
- [Paystack Charge API](https://paystack.com/docs/api/charge/)
- [Meta document messages](https://developers.facebook.com/docs/whatsapp/cloud-api/messages/document-messages)
- [Meta interactive list messages](https://developers.facebook.com/docs/whatsapp/cloud-api/messages/interactive-list-messages)

## Identity decision

Dojah is the selected NIN adapter because its NIN lookup returns the NIMC-backed legal name and registered phone required for Neo's strict seller/WhatsApp match. BVN is not requested or needed for this check. Neo accepts NIN only through the signed seller Flow, encrypts it while the durable request is queued, passes it to the certified provider, and then removes the NIN, its last four digits, legal name, and their temporary hashes on success, rejection, or provider failure. Ordinary chat, message payloads, Flow receipts, logs, traces, and support views retain none of those inputs.

The durable record keeps consent time, provider, opaque provider reference, HMAC-bound result evidence, outcome, minimal failure code, registered-phone last four digits, purge time, and audit evidence. A provider outage purges the submitted identity fields and requires a fresh Flow rather than retaining a retryable NIN. Live activation still requires Dojah's production agreement, data-processing terms, confirmation that Neo's account is authorized for NIMC-backed production NIN checks, funded credits, credentials, privacy notice approval, and exact-target certification.

## Remaining activation order

1. Supply the named live credentials, contracts, tester identities, products, routes and funded balances in `docs/NEO_PRODUCTION_BETA_ACTIVATION.md`.
2. Run migrations and deploy with every provider delivery mode set to `outbox`.
3. Generate, validate and publish the four Meta Flow assets; register the buyer-checkout endpoint/public key and record all IDs.
4. Run and record the exact Meta, payment, identity, logistics, object-storage and payout certification evidence.
5. Execute one capped real-money buyer-to-seller canary, including delivery completion and seller payout, then reconcile every provider/internal balance before adding more testers.
