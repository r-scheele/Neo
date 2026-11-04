# Neo WhatsApp-native and web boundary audit

**Date:** 22 July 2026
**Scope:** User-facing web integrations, web fallbacks, provider callbacks, and the five WhatsApp-native gaps identified in the buyer, seller, and creator journeys.

## Decision rule

Neo keeps a task in WhatsApp when it is a short read, bounded choice, resumable chat intake, private inbound media submission, or action whose existing confirmation can be expressed safely with native messages. Neo retains web when the task needs persistent multi-record context, privileged roles, CSRF, protected evidence viewing, provider-hosted regulated input, public/shareable navigation, or direct HTTP callback handling.

## Deliberate web and backend boundaries

| Boundary | Why it remains outside ordinary WhatsApp chat | Mobile concept |
|---|---|---|
| Admin operations: verification, reconciliation, refunds, disputes, privacy fulfilment, risk, support, payout execution, and conversation-quality review | Requires role/step-up enforcement, multiple correlated records, private evidence, append-only notes, consequence previews, CSRF, and audited decisions. WhatsApp may notify or deep-link but must not reproduce the control plane. | [Admin operations](../design/retained-web-mobile/admin-operations.png) |
| Bank-account entry, payout-recipient verification, regulated identity/provider ceremonies, card details, PINs, OTPs, and provider credentials | Secret or regulated input must remain in signed Flow or provider-hosted/protected ceremonies. Chat never collects bank credentials, card secrets, NIN/BVN outside the certified identity Flow, PINs, or OTPs. | [Protected financial and identity](../design/retained-web-mobile/protected-financial-identity.png) |
| Private evidence viewing | WhatsApp can accept an owned image/document into private storage and return a receipt, but it never echoes the file. Only authorised protected viewers can inspect evidence with case context and audit controls. | [Private evidence](../design/retained-web-mobile/private-evidence.png) |
| Public storefronts, product pages, legal pages, documentation, and shareable deal pages | These are persistent, indexable, shareable reading surfaces. Their primary commerce action returns the person to Neo on WhatsApp; they are not protected checkout replacements. | [Public and shareable](../design/retained-web-mobile/public-shareable.png) |
| Payment, courier, payout, Meta, and Flow HTTP callbacks | These are signed machine-to-machine integration boundaries handled by the HTTP service and durable inbox/outbox. They are not user-facing fallback pages. | [Integration health](../design/retained-web-mobile/integration-health.png) |

The reusable generation prompts for every concept board are in [NEO_RETAINED_WEB_MOBILE_PROMPTS.md](../design/NEO_RETAINED_WEB_MOBILE_PROMPTS.md).

## Gaps closed

| Previous behavior | Current WhatsApp-native behavior | Retained web role |
|---|---|---|
| Return issue selection ended at a protected evidence-form CTA. | A buyer chooses an issue, sends a concise claim, attaches one private image/document, and receives one case reference/status. Ownership, eligibility, purpose-bound storage, legal order transition, duplicate receipt, and upload rollback remain enforced. | Authorised evidence viewing and operational case resolution. |
| Tracking showed only a compact chat status and automatically minted a protected-web auth challenge when an HTTPS app origin existed. | Item-name or reference lookup executes the verified buyer read and returns item, order/payment/delivery status, tracking number, and up to three recent courier events with native refresh/help actions. No web-auth challenge is created. | Optional persistent timeline when explicitly requested. |
| Seller entry preferred a dashboard URL whenever `appUrl` existed. | Seller entry always renders the current native quick actions (`View attention`, `Add product`, or `Continue setup`). | Explicit persistent multi-record workspace. |
| The legacy selected-product fallback opened public web checkout. | The fallback keeps the product selected in WhatsApp and instructs the buyer to use the native catalogue cart; Flow failure still offers native retry. | Public product reading only; never the automatic checkout fallback. |
| Creator payout requests disclosed no useful state before the protected page. | WhatsApp now shows commission totals, eligibility reason, and latest transfer state before offering protected verification or payout review. | Recipient verification, masked-account confirmation, transfer execution, and persistent evidence. |

## Source boundaries

- `src/whatsapp.ts` owns native orchestration, bounded return state, private media intake, tracking presentation, seller entry, checkout fallback, and creator payout summaries.
- `src/commerce-conversation-buyer-reads.ts` owns the verified buyer order fact and bounded courier-event projection.
- `src/disputes.ts` owns return eligibility, private-upload validation, audited case creation, and the legal order transition.
- `src/web.ts` owns the protected admin, seller, creator, buyer-order, evidence, and public/shareable surfaces.
- `src/dev-server.ts` owns callback ingress and host routing; provider callbacks never become chat or browser fallback pages.

## Verification contract

- No owned order facts are disclosed without the registered verified-buyer read.
- Return evidence is order-, owner-, and purpose-bound; its path and bytes are never sent back into WhatsApp.
- A duplicate inbound evidence event cannot create a second case or upload.
- Seller entry and legacy checkout do not contain an automatic web CTA when an application origin exists.
- Creator chat reads cannot queue a payout, contact a provider, or move money.
- Public pages, admin operations, protected financial/identity ceremonies, evidence viewing, and callback boundaries remain available and unchanged in authority.
