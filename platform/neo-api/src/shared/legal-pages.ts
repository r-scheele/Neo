import { PUBLIC_PAGE_HEAD, PUBLIC_PAGE_STYLES } from "./public-page";

const LEGAL_PAGE_STYLES = `
    .legal { padding-block: var(--s7) var(--s8); }
    .legal h1 { font-size: clamp(2.5rem, 1.9rem + 2.6vw, 4rem); line-height: 1.08; }
    .legal .lede { max-width: 48ch; margin-top: var(--s5); font-size: 1.25rem; line-height: 1.45; }
    .legal .effective { margin-top: var(--s3); color: var(--text-muted); }
    .legal section { margin-top: var(--s7); }
    .legal h2 { font-size: 1.375rem; }
    .legal section > :not(h2) { max-width: var(--measure); margin: var(--s3) 0 0; }
    .legal section > p + p { margin-top: var(--s4); }
    .legal ul, .legal ol { padding-left: 1.4em; }
    .legal li + li { margin-top: var(--s3); }
    .legal li::marker { color: var(--text-muted); }
    .said { display: inline-block; margin-block: 0.15em; padding: 0.12em 0.6em 0.18em; border-radius: 0.7em 0.7em 0.15em 0.7em; background: var(--bubble); font-weight: 600; }
    @media (min-width: 60em) {
      .legal { padding-block: var(--s8) var(--s9); }
      .legal section { display: grid; grid-template-columns: minmax(0, 20rem) minmax(0, 1fr); column-gap: var(--s8); margin-top: var(--s8); }
      .legal h2 { grid-row: 1 / span 9; }
      .legal section > :not(h2) { grid-column: 2; }
      .legal section > h2 + * { margin-top: 0; }
    }`;

const LEGAL_LINKS = [["/privacy", "Privacy"], ["/terms", "Terms"], ["/data-deletion", "Data deletion"]] as const;

function legalPage(path: (typeof LEGAL_LINKS)[number][0], title: string, description: string, body: string, docsHref: string): string {
  const links = LEGAL_LINKS.map(([href, label]) => `<a href="${href}"${href === path ? ' aria-current="page"' : ""}>${label}</a>`).join("");
  return `<!doctype html>
<html lang="en-NG">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <title>Neo | ${title}</title>
  <meta name="description" content="${description}">
  <meta property="og:title" content="Neo | ${title}">
  <meta property="og:description" content="${description}">
  <meta property="og:image" content="/assets/brand/neo/neo-logo.png">
  ${PUBLIC_PAGE_HEAD}
  <style>${PUBLIC_PAGE_STYLES}${LEGAL_PAGE_STYLES}
  </style>
</head>
<body>
  <a class="skip" href="#main">Skip to content</a>
  <header class="site-header"><div class="wrap"><a class="brand" href="/" aria-label="Neo home"><img src="/assets/brand/neo/neo-mark.png" alt="" width="30" height="30">Neo</a></div></header>
  <main class="legal wrap" id="main">${body}</main>
  <footer class="site-footer"><div class="wrap"><p>Neo Commerce Labs Ltd</p><nav aria-label="Legal">${links}<a href="${docsHref}">Docs</a></nav></div></footer>
</body>
</html>`;
}

export function renderPrivacyPolicyPage(docsHref = "/docs"): string {
  return legalPage("/privacy", "Privacy Policy", "How Neo handles personal information.", `
      <h1>Neo Privacy Policy</h1>
      <p class="lede">This notice explains how Neo handles personal information when people use Neo Commerce and Neo Homes through WhatsApp and the web.</p>
      <p class="effective">Effective 30 December 2026</p>
      <section><h2>Information we collect</h2><ul>
        <li>Names, WhatsApp phone numbers, account roles, and seller business information.</li>
        <li>WhatsApp messages and the conversation state needed to understand and complete requests.</li>
        <li>Catalogue, order, delivery-address, payment-status, shipment, review, payout, home-search preference, property-interest, introduction, and support-case information.</li>
        <li>Receipts or dispute evidence you choose to upload. Neo does not collect or store raw card details.</li>
        <li>Security, audit, webhook, and service-health records needed to operate and protect the service.</li>
      </ul></section>
      <section><h2>How we use information</h2><p>We use this information to run accounts and shops, show useful products and homes, process orders and payments, coordinate delivery, make introductions after both sides agree, provide support, prevent abuse, keep required records, and improve Neo.</p></section>
      <section><h2>Who receives information</h2><p>We share only what is needed with the buyer or seller involved in a transaction and with service providers that run Neo, including Meta for WhatsApp messaging, OpenAI to understand and answer your messages (including photos you send, recent chat messages and details you tell Neo about yourself, such as your name), search providers that receive search terms when Neo looks something up online, Paystack for hosted payments, storage providers, hosting providers, and couriers once live delivery is available. Those providers process information under their own terms and safeguards.</p></section>
      <section><h2>Retention and security</h2><p>We retain information only as long as needed for the service, fraud prevention, disputes, accounting, and legal obligations. Access is restricted by role, sensitive uploads are private, provider callbacks are signature-checked, and important actions are audited. No internet service can guarantee absolute security.</p></section>
      <section><h2>Your choices and rights</h2><p>You may ask to access, correct, object to processing of, or delete your personal information. You may also withdraw optional marketing consent. Start a request using the instructions on our <a href="/data-deletion">data deletion page</a>. Some transaction or security records may be retained where the law requires or permits it.</p></section>
      <section><h2>Changes</h2><p>We may update this notice as Neo and its providers change. The effective date above identifies the current version.</p></section>
    `, docsHref);
}

export function renderTermsPage(docsHref = "/docs"): string {
  return legalPage("/terms", "Terms of Service", "The terms that apply when you use Neo.", `
      <h1>Neo Terms of Service</h1>
      <p class="lede">These terms apply when you use Neo Commerce or Neo Homes through WhatsApp and the web.</p>
      <p class="effective">Effective 10 July 2026</p>
      <section><h2>Marketplace roles</h2><p>Neo provides commerce software and coordinates service providers. Sellers remain responsible for their products, descriptions, prices, stock, fulfilment, required licences, and compliance with applicable law. Buyers must provide accurate order and delivery information.</p></section>
      <section><h2>Orders and payments</h2><p>An order is subject to stock and seller acceptance. Payments use hosted or provider-managed payment rails; Neo does not store raw card details. Payment confirmation must come from the payment provider or an authorised reconciliation review before fulfilment proceeds.</p></section>
      <section><h2>Delivery, returns, and disputes</h2><p>Delivery estimates are not guarantees. Product-specific return terms and applicable consumer rights still apply. Buyers should report a problem promptly through the protected order page and provide truthful evidence. Neo may hold payouts while a dispute or fraud review is open.</p></section>
      <section><h2>Home introductions</h2><p>Home preferences and listing information must be truthful. Neo only makes an introduction when both sides agree. An introduction is not a promise that a home is available, suitable, or secured.</p></section>
      <section><h2>Acceptable use</h2><p>You must not use Neo for unlawful, deceptive, infringing, abusive, or fraudulent activity; impersonate another person or business; interfere with the service; or attempt to access another user's private information.</p></section>
      <section><h2>Availability and liability</h2><p>Neo depends on third-party messaging, payment, hosting, storage, and delivery services. We work to keep the service reliable but cannot promise uninterrupted availability. Nothing in these terms removes rights or liabilities that cannot legally be excluded.</p></section>
      <section><h2>Privacy and changes</h2><p>Our <a href="/privacy">Privacy Policy</a> explains our data practices. We may update these terms as Neo changes and will identify the current version by its effective date.</p></section>
    `, docsHref);
}

export function renderDataDeletionPage(docsHref = "/docs"): string {
  return legalPage("/data-deletion", "Delete your data", "How to ask Neo to delete your personal information.", `
      <h1>Delete your Neo data</h1>
      <p class="lede">You can request deletion of personal information connected to your Neo WhatsApp number.</p>
      <section><h2>How to request deletion</h2><ol>
        <li>Open the official Neo WhatsApp conversation you used for Neo.</li>
        <li>From that same phone number, send exactly:<br><strong class="said">Delete my Neo data</strong></li>
        <li>Complete the identity or order check Neo support asks for.</li>
        <li>Keep the confirmation reference you get when your request is accepted.</li>
      </ol></section>
      <section><h2>What happens next</h2>
        <p>Once you are verified, Neo checks every kind of information it must delete or separate from your identity. Your request stays in progress, or is shown as blocked, until each one is proved done. Neo never calls a partial clean-up complete.</p>
        <p>We normally review requests within 30 days.</p>
      </section>
      <section><h2>What we may keep</h2>
        <p>We may keep limited transaction, dispute, fraud-prevention, audit, or legal records where the law requires or permits it.</p>
        <p>Meta, payment providers, sellers, and other providers hold their own information. Their own deletion processes apply to it.</p>
      </section>
      <section><h2>Other privacy requests</h2><p>Use the same verified WhatsApp conversation to ask for access or correction, object to processing, or withdraw optional marketing consent.</p></section>
    `, docsHref);
}
