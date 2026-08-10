# Neo brand system

## Purpose

Neo is the parent brand. It groups distinct products without making their channel identities, providers, permissions, or availability interchangeable.

The legal company remains **Neo Commerce Labs Ltd**. `withneo.app` is a domain, not a product or company name; public product copy uses Neo, Neo Commerce, or Neo Homes as appropriate.

| Brand | Product boundary | Canonical web address | WhatsApp identity | Availability |
| --- | --- | --- | --- | --- |
| Neo | Parent, shared legal, documentation, and navigation | `https://withneo.app` | None | Public information only |
| Neo Commerce | Buying and selling workflows | `https://shop.withneo.app` | `Neo Commerce` | Controlled/invite-only; exact runtime evidence governs claims |
| Neo Homes | Private listing, matching, and mutual-consent introductions | `https://homes.withneo.app` | `Neo Homes` | Controlled qualification; no verified or active public number or product activation |

## Approved provider assets

Use the supplied vertical assets exactly as provided for Meta profiles, provider audits, and other channel-specific identity boundaries. Do not redraw, recolour, combine, or reuse one vertical's provider mark on another product.

| Identity | Horizontal logo | Mark / square use |
| --- | --- | --- |
| Neo | `assets/brand/neo/neo-logo.png` | `assets/brand/neo/neo-mark.png` |
| Neo Commerce | `assets/brand/commerce/neo-commerce-logo.png` | `assets/brand/commerce/neo-commerce-mark.png` |
| Neo Homes | `assets/brand/homes/neo-homes-logo.png` | `assets/brand/homes/neo-homes-mark.png` |

`src/brand.ts` is the executable source of truth for names, routes, provider asset URLs, theme colours, and expected WhatsApp display names. Provider-route health and the Meta audit consume that map instead of maintaining separate labels.

Neo-owned web surfaces use one separate web lockup: `assets/brand/neo/neo-mark.png` beside the text `Neo`, `Neo Commerce`, `Neo Homes`, `Neo Docs`, or `Neo Lab`. The product name carries the accent colour; the mark, mark size, and wordmark construction do not change. This web-only rule removes unrelated bag/house silhouettes from site navigation without changing any approved Meta profile asset.

## Web design language

Every Neo-owned HTML surface uses the shared primitives in `assets/web/neo-web-system.css`. This includes the Neo parent page, Neo Commerce, Neo Homes, public documentation, protected buyer/seller/operations pages, legal pages, and the local WhatsApp Lab. Each surface keeps its own information architecture and functional controls; the shared file owns the cross-product visual contract.

The contract is:

- bright white and soft-grey surfaces with fine neutral borders and restrained shadows;
- self-hosted Geist Sans and Geist Mono under the SIL Open Font License, medium-weight headings, compact uppercase labels, and a clear hierarchy;
- pill navigation and actions where the control is short, with larger cards reserved for real product proof or working tools;
- Neo blue, Commerce orange, and Homes teal used as identity signals rather than full-page decoration;
- functional screenshots, conversations, state, and evidence instead of decorative mock dashboards or invented proof;
- generous whitespace and responsive layouts that remove framing before they compress content, plus visible focus and reduced-motion support;
- staggered rise-ins, slow marquee rails, proof-card clip reveals, a single bright scan, and view-based section reveals using the same restrained spring easing; reduced-motion users receive the static composition.

The three marketing pages also use one scroll-scrubbed outcome sequence in `assets/web/neo-scroll-motion.js`. It defines an exact start, middle, and end state, maps page scroll to continuous progress through a damped animation loop, performs one style write per rendered frame, stops outside the viewport, and falls back to the final static composition for reduced-motion users. It reuses already-sized Neo scene assets rather than shipping an oversized sprite atlas or decorative autoplay video. The interaction model is adapted from the MIT-licensed [Oil Motion](https://github.com/oil-oil/oil-motion) runtime; its copyright and permission notice are retained in the source file.

Reference sites may inform spacing, restraint, and interaction patterns, but their assets, code, copy, and distinctive compositions must not be copied. Neo's canonical marks, honest availability language, WhatsApp-first promise, and product boundaries always win.

## Hostname migration boundary

`withneo.app` is the registered Cloudflare zone for the Neo parent site and `shop.withneo.app` is the canonical Neo Commerce host. The legacy `shopwithneo.com` host may issue a permanent redirect only after the replacement container, DNS record, and certificate are healthy.

`homes.withneo.app` is the confirmed Neo Homes host in the same Cloudflare zone. It serves only the controlled-qualification information page until the separate Homes number, credential, route, certificate, and device evidence qualify. Existing `/homes` routing remains a compatibility path and is not a Homes public launch.

## WhatsApp and Meta boundary

The code can state that a Commerce route expects `Neo Commerce` and a Homes route expects `Neo Homes`. It cannot approve a Meta name or prove that a profile renders on a real device. The separately approved, exact-route image command below can submit a profile-picture update, but its read-back is not device-rendering proof.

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
2. Preserve the actual product boundary: parent content never suggests a shared WhatsApp identity.
3. Keep unavailable surfaces factual. Homes has no public WhatsApp CTA.
4. Confirm a configured route resolves to the intended vertical before sending a message or Flow.
5. Capture protected Meta and device evidence before claiming a display name, image, template, or activation is live.

## Deployment readiness

As of 9 August 2026, the declared staging host is reachable, but it is not a brand-release candidate: `/health` reports the legacy `neo-app@0.1.0-9fcf0a6` release with an `unversioned` image digest. Its root remains the former Commerce-only landing, and `/commerce` and `/homes` return the generic fallback instead of the branded pages. Treat that host as an unqualified legacy deployment, not staging evidence for this rollout.

The next deployment must build and deploy one immutable commit containing the brand assets and routes, publish its full commit and `sha256:` image digest in `/health`, then replace the protected staging-qualification coordinates with that exact target. It also requires the separate staging Meta WABA/phone/Flow, sandbox provider credentials, recipient, and signed device evidence described in `docs/WHATSAPP_STAGING_E2E.md`. Do not point the qualification job at production or reuse the legacy target.
