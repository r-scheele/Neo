# Neo brand system

## Purpose

Neo is the parent brand. It groups distinct products without making their channel identities, providers, permissions, or availability interchangeable.

The legal company remains **Neo Commerce Labs Ltd**. `withneo.app` is a domain, not a product or company name; public product copy uses Neo, Neo Commerce, or Neo Homes as appropriate.

| Brand | Product boundary | Canonical web address | WhatsApp identity | Availability |
| --- | --- | --- | --- | --- |
| Neo | Parent, shared legal, documentation, navigation, and the one-number entry page | `https://withneo.app` | The single number in `NEO_WHATSAPP_PHONE_NUMBER`, unset until it routes every capability | Public information; see [the parent landing page](NEO_LANDING_CITY.md) |
| Neo Commerce | Buying and selling workflows | `https://shop.withneo.app` | `Neo Commerce` | Open conversation testing when explicitly enabled; provider effects remain gated |
| Neo Homes | Private listing, matching, and mutual-consent introductions | `https://homes.withneo.app` | `Neo Homes` | Open testing on the dedicated Homes route; not a certified public launch |

## Approved provider assets

Use the canonical parent Neo artwork exactly as provided for Meta profiles, provider audits, and other channel-specific identity boundaries. Do not redraw or recolour it. Product identity stays explicit in the approved display name, product copy, route, and accent colour.

| Identity | Horizontal logo | Mark / square use |
| --- | --- | --- |
| Neo | `assets/brand/neo/neo-logo.png` | `assets/brand/neo/neo-mark.png` |
| Neo Commerce | `assets/brand/neo/neo-logo.png` | `assets/brand/neo/neo-mark.png` |
| Neo Homes | `assets/brand/neo/neo-logo.png` | `assets/brand/neo/neo-mark.png` |

Web pages load smaller copies of the same mark. The homepage, policy pages, docs and not-found page show it at 30 px and use `assets/brand/neo/neo-mark-128.png` (10 KB). Store pages show it at 51 px, so screens with three pixels per point get `neo-mark-256.png` (28 KB) and all others get the 128 px copy. The 512 px mark stays for provider profiles, the checkout picture and the local Lab. Make both copies again when the mark changes.

`src/brand.ts` is the executable source of truth for names, routes, provider asset URLs, theme colours, and expected WhatsApp display names. Provider-route health and the Meta audit consume that map instead of maintaining separate labels.

All Neo-owned surfaces use the same parent Neo logo and mark. The adjacent product name (`Neo Commerce` or `Neo Homes`), product accent colour, route, and WhatsApp display name distinguish the product; the logo artwork does not change. Legacy Commerce and Homes image files remain served only so older cached clients do not break, and are not selected by the executable brand map.

## Web design language

Neo has two looks: one for pages people read, and one for shops, orders and tools. Both use one type system.

### Typography

`platform/neo-api/src/shared/typography.ts` is the only place fonts and the type scale are defined. Every page puts `TYPOGRAPHY_CSS` first in its style block; the two landing files carry a `/* __NEO_TYPOGRAPHY__ */` line that the server replaces. The public registration form has a byte budget, so it takes only `NEO_FONT_SANS`.

- Font: `-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, system-ui, "Helvetica Neue", Arial, sans-serif`. Apple devices show San Francisco with its optical sizes, Windows shows Segoe UI and Android shows Roboto. Nothing is downloaded, and no Apple font file is copied or served. Code uses the system monospace face.
- Weights: 400 for text, 600 for headings, actions and emphasis.
- Sizes follow apple.com: hero 40 to 80px, page titles 36 to 56px, section headings 32 to 48px, subheadings 20 to 24px, body 17px, secondary text 14px, captions 12px.
- Letter spacing: at most -0.015em. System faces already adjust spacing by size.

To check: `node --import tsx --test test/typography.test.ts` from `platform/neo-api`. It fails if a page declares its own web font, a heavier weight or tighter spacing. A new page with a style block must be added to its list.

### Public pages

The homepage, the privacy, terms and data-deletion pages, and the docs guide share one look. `landing/landing-parent.html` holds it for the homepage. `platform/neo-api/src/shared/public-page.ts` holds the same values for `legal-pages.ts` and `documentation.ts`. Change both together. The rules are:

- white page, near-black text, and space instead of boxes, dividers, shadows or panels;
- the shared type system above, with the Neo name set in the same face beside the mark;
- no small labels above headings, no all-capitals text, no number strips, no card grids and no blue;
- one highlight: words a person would send to Neo sit in a green message bubble;
- on wide screens a legal page puts each heading beside its text; on phones they stack;
- the docs front page is a plain list of every page, and wide tables and diagrams scroll inside their own box on a phone.

The wording of the privacy policy and terms is legal text. A design change never edits it; a wording change needs the owner's approval and a new effective date.

### Shops, orders and tools

Public store, product, checkout and order pages, protected buyer, seller and operations pages, and the local WhatsApp Lab use the shared primitives in `assets/web/neo-web-system.css`. Each surface keeps its own information architecture and functional controls; the shared file owns the visual contract, which is:

- bright white and soft-grey surfaces with fine neutral borders and restrained shadows;
- the shared type system above, semibold headings, compact uppercase labels, and a clear hierarchy;
- pill navigation and actions where the control is short, with larger cards reserved for real product proof or working tools;
- Neo blue, Commerce orange, and Homes teal used as identity signals rather than full-page decoration;
- functional screenshots, conversations, state, and evidence instead of decorative mock dashboards or invented proof;
- on a store page the first four product photos load at once and the rest load as the buyer scrolls near them;
- generous whitespace and responsive layouts that remove framing before they compress content, plus visible focus and reduced-motion support;
- staggered rise-ins, slow marquee rails, proof-card clip reveals, a single bright scan, and view-based section reveals using the same restrained spring easing; reduced-motion users receive the static composition.

`assets/web/neo-scroll-motion.js` holds a scroll-scrubbed outcome sequence that no page uses today. It defines an exact start, middle, and end state, maps page scroll to continuous progress through a damped animation loop, performs one style write per rendered frame, stops outside the viewport, and falls back to the final static composition for reduced-motion users. It reuses already-sized Neo scene assets rather than shipping an oversized sprite atlas or decorative autoplay video. The interaction model is adapted from the MIT-licensed [Oil Motion](https://github.com/oil-oil/oil-motion) runtime; its copyright and permission notice are retained in the source file.

Reference sites may inform spacing, restraint, and interaction patterns, but their assets, code, copy, and distinctive compositions must not be copied. Neo's canonical marks, honest availability language, WhatsApp-first promise, and product boundaries always win.

## Hostname migration boundary

`withneo.app` is the registered Cloudflare zone for the Neo parent site and `shop.withneo.app` is the canonical Neo Commerce host. The older `shopwithneo.com` and `www.shopwithneo.com` hosts permanently redirect there (see [the older address](DEPLOY_COOLIFY.md#the-older-address)).

`homes.withneo.app` is the confirmed Neo Homes host in the same Cloudflare zone. The dedicated `+2349165853918` number is connected to the isolated `homes-primary` beta route. When `HOMES_OPEN_BETA_ENABLED=true`, any valid WhatsApp sender may test Homes without an allowlist or invite token; provider, payment, logistics, admin, and public-launch gates remain separate. Neither product has a public page: see [No product pages](NEO_LANDING_CITY.md#no-product-pages).

The parent page never shows a product-specific number: "Message Neo" there uses the one configured Neo number and is hidden without one, and that number must route every Neo capability (see [the parent landing page](NEO_LANDING_CITY.md#one-number)). `COMMERCE_OPEN_BETA_ENABLED=true` similarly removes the conversation allowlist from the dedicated Commerce route without extending private-beta provider-write authority. Open conversations are feedback surfaces, not evidence of a certified transactional launch.

## WhatsApp and Meta boundary

The code can state that a Commerce route expects `Neo Commerce` and a Homes route expects `Neo Homes`. It cannot approve a Meta name or prove that a profile renders on a real device. The separately approved, exact-route image command below can submit a profile-picture update, but its read-back is not device-rendering proof.

The sender routes are exact and non-interchangeable: Commerce uses `+2347041074812`; Homes uses `+2349165853918`. The closed-beta tester `+2349074721412` is a recipient/allowlist identity only. A WhatsApp client may show a locally saved contact name above Meta's business identity; server-side profile settings cannot rename that personal address-book entry.

The two conversations have one self-reference: **Neo**. A person sees `Neo Commerce` or `Neo Homes` where the product/display identity is relevant, while the assistant says “I’m Neo” or “Neo can help.” This keeps one conversational identity without merging the two routes, credentials, data, availability, or Meta display names.

Run this protected, read-only audit before a Meta profile change or identity-affecting release:

```sh
npm run brand:meta:audit
```

The result contains only a route ID and a SHA-256 phone-number identifier. Each row reports one of these statuses:

- `ALREADY_CORRECT`: verified name, approved profile picture, and canonical website all match the route.
- `REQUIRES_MANUAL_META_ACTION`: request/complete the exact display-name, profile-image, or website change in Meta.
- `BLOCKED_BY_PERMISSION`: the configured token cannot read the required Meta record.
- `BLOCKED_BY_MISSING_CONFIG`: no exact route, phone number, or token exists.

When the audit identifies a missing picture and the operator has explicitly approved this exact update, the image-only command is deliberately double-gated by its route and `--apply-profile-image` argument:

```sh
npm run brand:meta:profile-image -- --route=commerce-primary --apply-profile-image
```

It uploads only that route's approved square mark and reads the profile back. Meta's current response returns profile fields directly in `data[0]`; the command also accepts the older nested shape for compatibility. It emits `UPDATED_AND_ACTIVE` only when Meta returns an active profile picture; otherwise it emits `REQUIRES_MANUAL_META_ACTION` and must be confirmed in WhatsApp Manager before any retry. It does not change a display name, create a number, enable Homes, send a message, change a template, publish a Flow, or move money.

After the canonical HTTPS route is live, use the website-only command below. It refuses to replace an existing website list unless `--replace-websites` is explicit, and it never changes the display name, profile image, credentials, sender route, Flow, or availability flag:

```sh
npm run brand:meta:profile-website -- --route=commerce-primary --apply-website [--replace-websites]
```

Use `https://shop.withneo.app` for Commerce and `https://homes.withneo.app` for Homes. Run the same command for Homes only after its own configured disabled route exists and the number is verified; never use the Commerce route as a substitute.

Meta’s current profile API supports reading and updating a phone-number business profile, but changing a display name goes through WhatsApp Manager approval and the number must be re-registered after approval. Treat an API read, an approved name, a profile upload, and real-client rendering as separate evidence steps. Never use the Commerce number, profile, Flow/template profile, credential, or evidence to stand in for Homes.

To attach a freshly dedicated Nigerian Homes number and request its one-time SMS, use the separately gated operator command:

```sh
npm run brand:meta:homes:provision -- --phone=<Nigerian-number> --add-phone --request-sms
```

It first reads the configured WABA, refuses an accidental duplicate, then attaches exactly the supplied number with the requested `Neo Homes` verified name and optionally asks Meta for an SMS. Its output contains hashes only. The number owner must enter the one-time code directly in WhatsApp Manager; never paste an OTP or registration PIN into chat, source control, or a terminal command. This command neither creates a Homes route credential nor enables Homes.

## Review checklist

1. Use the right asset and name in the user-facing surface.
2. Preserve the actual product boundary: each product keeps its own WhatsApp identity; only the parent page presents the single Neo number, and only once that number routes every capability it offers.
3. Keep unavailable surfaces factual. The parent page names a capability only after the owner has confirmed that it works.
4. Confirm a configured route resolves to the intended vertical before sending a message or Flow.
5. Capture protected Meta and device evidence before claiming a display name, image, template, or activation is live.

## Deployment readiness

As of 9 August 2026, the declared staging host is reachable, but it is not a brand-release candidate: `/health` reports the legacy `neo-app@0.1.0-9fcf0a6` release with an `unversioned` image digest. Its root remains the former Commerce-only landing, and `/commerce` and `/homes` return the generic fallback instead of the branded pages. Treat that host as an unqualified legacy deployment, not staging evidence for this rollout.

The next deployment must build and deploy one immutable commit containing the brand assets and routes, publish its full commit and `sha256:` image digest in `/health`, then replace the protected staging-qualification coordinates with that exact target. It also requires the separate staging Meta WABA/phone/Flow, sandbox provider credentials, recipient, and signed device evidence described in `docs/WHATSAPP_STAGING_E2E.md`. Do not point the qualification job at production or reuse the legacy target.
