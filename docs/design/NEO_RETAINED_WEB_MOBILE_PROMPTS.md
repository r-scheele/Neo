# Neo retained-web mobile concepts

These prompts define mobile layouts for the capabilities that deliberately remain on protected or public web surfaces. They use the current Neo web design system from `src/web.ts`: off-white `#fbfcf8` paper, white panels, ink `#17211c`, muted `#5d665f`, green `#176b45` trust/actions, amber `#b86b10` review states, soft green `#eef4ef`, `#dfe5dd` dividers, Inter/system typography, 8px controls, compact status pills, and a single-column mobile hierarchy.

## 1. Admin operations

Generated board: [admin-operations.png](retained-web-mobile/admin-operations.png)

```text
Use case: ui-mockup
Asset type: mobile web operations page family concept board
Primary request: shippable mobile layouts for Neo administrators covering verification, payment reconciliation, refunds, disputes, privacy fulfilment, risk, support, payout execution, and conversation-quality review
Scene/backdrop: one clean presentation board containing four tall smartphone web screens, each showing a representative Neo admin task: operations queue, evidence-and-decision detail, financial reconciliation timeline, and conversation-quality dashboard
Style/medium: realistic production UI mockup, not concept art
Composition/framing: portrait board; four complete mobile screens with clear separation; sticky compact Neo header; horizontally scrollable section pills; single-column cards; bottom safe-area spacing
Color palette: paper #fbfcf8, white panels, ink #17211c, muted #5d665f, divider #dfe5dd, trust green #176b45, review amber #b86b10, soft green #eef4ef, restrained red only for critical risk
Typography: Inter or clean system sans; large compact page title, 16px body, readable 13px metadata
Required UI: role/step-up state, queue count, search and filters, status pills, masked identities, evidence summary, append-only timeline, required notes field, preview-impact card, primary decision and secondary escalate action; never place approve and reject as visually equal accidental taps
Text examples rendered clearly: "Operations", "Needs review", "Evidence", "Decision notes", "Preview impact", "Approve", "Escalate"
Constraints: mobile-first and accessible; no desktop sidebar; no raw account numbers, identity numbers, private media, provider secrets, or fake analytics; no gradients, glassmorphism, decorative illustration, unrelated logos, or watermark
```

## 2. Protected financial and identity ceremonies

Generated board: [protected-financial-identity.png](retained-web-mobile/protected-financial-identity.png)

```text
Use case: ui-mockup
Asset type: mobile web protected-ceremony page family concept board
Primary request: shippable mobile layouts for Neo bank-account entry, resolved-name confirmation, payout-recipient verification, regulated identity handoff, and provider-hosted card or credential steps
Scene/backdrop: one clean presentation board containing four tall smartphone screens: purpose-and-consent, bank selection and account entry, masked resolved-name confirmation, and hosted-provider handoff/status
Style/medium: realistic high-trust fintech UI, restrained and practical
Composition/framing: portrait board; one-column forms with progress labels; persistent security explanation above the sensitive step; large tap targets; clear return-to-Neo state
Color palette: Neo paper #fbfcf8, white, ink #17211c, muted #5d665f, divider #dfe5dd, trust green #176b45, review amber #b86b10, soft green #eef4ef
Typography: Inter or system sans; calm, compact, highly legible
Required UI: "Protected step" label, purpose, explicit consent, bank dropdown, account number field shown only on the entry screen, resolved account name, masked last four digits, cooling/review state, provider boundary note, confirm/change/cancel controls
Text examples rendered clearly: "Protected payout setup", "We found this account name", "Yes, confirm", "No, change it", "Continue securely", "Never send your PIN or OTP"
Constraints: do not display real NIN, BVN, PAN, CVV, PIN, OTP, provider token, credential, or full bank account; no claim that verification moves money; no decorative finance imagery, gradients, glassmorphism, unrelated logos, or watermark
```

## 3. Private evidence viewer

Generated board: [private-evidence.png](retained-web-mobile/private-evidence.png)

```text
Use case: ui-mockup
Asset type: mobile web private-evidence page family concept board
Primary request: shippable mobile layouts for Neo buyers and authorised operators to upload, preview, replace, inspect, and review private payment or dispute evidence
Scene/backdrop: one clean presentation board containing four tall smartphone screens: secure upload, buyer preview before submit, protected operator viewer, and submitted receipt/status
Style/medium: realistic privacy-first product UI
Composition/framing: portrait board; single-column; large bounded media preview; explicit purpose and privacy copy; upload progress; case context; evidence metadata separated from decision controls
Color palette: Neo paper #fbfcf8, white panels, ink #17211c, muted #5d665f, divider #dfe5dd, trust green #176b45, amber #b86b10, soft green #eef4ef
Typography: Inter or system sans; strong hierarchy and accessible metadata
Required UI: authenticated order/case header, file picker, image/document preview, replace/remove, upload progress, file type and captured time, privacy notice, operator authorisation badge, append-only evidence activity, submit/cancel
Text examples rendered clearly: "Private evidence", "Only you and authorised Neo reviewers can open this file", "Replace", "Remove", "Submit evidence", "Evidence received"
Constraints: use a neutral blurred placeholder inside the media frame rather than readable private content; do not show raw storage URLs, EXIF, access tokens, full phone numbers, identity documents, or public sharing controls; no watermark
```

## 4. Public and shareable pages

Generated board: [public-shareable.png](retained-web-mobile/public-shareable.png)

```text
Use case: ui-mockup
Asset type: mobile public-web page family concept board
Primary request: shippable mobile layouts for Neo storefronts, product pages, legal pages, public documentation, and shareable group-deal pages whose primary commerce action returns to WhatsApp
Scene/backdrop: one clean presentation board containing four tall smartphone screens: storefront catalogue, image-led product detail, group-deal progress page, and readable legal/documentation article
Style/medium: realistic Nigerian commerce website UI, warm and trustworthy, not a native app mockup
Composition/framing: portrait board; compact Neo header; responsive cards; large product image; price and trust above the fold; sticky green WhatsApp commerce CTA; readable long-form article navigation
Color palette: Neo paper #fbfcf8, white panels, ink #17211c, muted #5d665f, divider #dfe5dd, trust green #176b45, amber #b86b10, soft green #eef4ef
Typography: Inter or system sans; strong product title and price, compact badges, comfortable article line height
Required UI: seller trust badge, stock, price in naira, review summary, group progress, safe location, share control, "Continue in WhatsApp" primary CTA, secondary browse/read actions, documentation contents control
Text examples rendered clearly: "Continue in WhatsApp", "Verified seller", "In stock", "Group progress", "Privacy", "Documentation"
Constraints: public information only; no protected order data, private phone, secret referral token, provider credential, admin action, or direct merchant checkout; no gradients, glassmorphism, unrelated logos, or watermark
```

## 5. Integration health and callback operations

Generated board: [integration-health.png](retained-web-mobile/integration-health.png)

```text
Use case: ui-mockup
Asset type: mobile web integration-health page family concept board
Primary request: shippable read-only mobile layouts for authorised Neo operators monitoring payment, courier, payout, Meta, and WhatsApp Flow callback health without pretending callbacks are user pages
Scene/backdrop: one clean presentation board containing four tall smartphone screens: provider health summary, signed-callback event timeline, reconciliation detail, and outage/recovery runbook checkpoint
Style/medium: realistic operational status UI, restrained and evidence-led
Composition/framing: portrait board; compact mobile header; provider cards with healthy/degraded/blocked states; correlated event timeline; retry/reconcile status; no direct secret-bearing controls
Color palette: Neo paper #fbfcf8, white panels, ink #17211c, muted #5d665f, divider #dfe5dd, trust green #176b45, amber #b86b10, soft green #eef4ef, restrained red for failed certification only
Typography: Inter or system sans; readable monospace only for shortened event/reference suffixes
Required UI: environment label, provider and capability, certification state, last verified callback, signature check, duplicate/idempotency result, inbox/outbox state, ambiguous outcome warning, owner and next check, link to detailed runbook
Text examples rendered clearly: "Provider health", "Signature verified", "Duplicate ignored", "Reconciling", "No replay while outcome is unknown", "Open runbook"
Constraints: read-only design; never display webhook secrets, full signatures, API keys, access tokens, payload PII, replay buttons for unknown financial outcomes, fake live certification, gradients, glassmorphism, unrelated logos, or watermark
```
