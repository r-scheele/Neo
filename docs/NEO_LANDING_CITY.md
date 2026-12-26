# Neo parent landing page

`https://withneo.app` (and `/` on a local backend) serves `landing/landing-parent.html`. The page says what Neo is: one assistant you message on WhatsApp. It has a headline, the WhatsApp button, two questions and the footer, and loads no JavaScript. (An earlier version was built around a 3D city; it was removed on 22 December 2026. The `landing/city/` folder, its asset path and this file keep their names.)

## Only confirmed features

**The page names a feature only after the owner has confirmed that it works.** On 24 December 2026 none had been confirmed, so the feature sections, the request box, the business examples, the sample chats and the questions about them were taken off the page. A test in `landing/tests/content.test.mjs` fails if a feature word or a script comes back.

The public guide follows the same rule: its overview lists built features as "Being tested" until they are confirmed.

The WhatsApp assistants follow the same rule from their own list, `CONFIRMED_FEATURES` in `platform/neo-api/src/shared/confirmed-features.ts`. That list gates the menu buttons and the Homes entry only. The Commerce chat's answers about what Neo can do, and the questions the planner writes that pass the reply checks, follow the capabilities switched on for the chat instead.

To add a confirmed feature, bring back only its own section and wording, set its status in `config.js`, and allow its words in that test. The earlier page is `landing/landing-parent.html` at commit `05d240f2`. Its menu, examples and business tabs list every feature, so trim them before loading `main.js` again.

## No product pages

Neo Commerce and Neo Homes have no public page. Both described features nobody had confirmed, so they were removed on 24 December 2026 along with every link to them, including on the documentation site.

Old links still work: `/commerce`, `/homes`, and the root of `shop.withneo.app` and `homes.withneo.app` send people to the Neo homepage with a temporary (302) redirect. Everything else on those hosts is unchanged, including shops, products, checkout, legal pages, and home photos and videos. The removed pages are `landing/landing.html` and `landing/landing-homes.html` at commit `05d240f2`.

The order for bringing anything back: finish the infrastructure, let the owner test each feature, then add only what they confirm.

## Design direction

Quality here means: *reads like a text from a capable friend, understood at arm's length on a cheap phone in Lagos sunlight, with one thumb and no explaining.*

The page is deliberately minimal: white, one accent, one main action, no pictures.

- **The words are the picture.** The headline is the only large thing in the opening.
- **One idea.** "on WhatsApp." sits in the visitor's pale green message bubble. Use it once per page; do not add other highlights.
- **Two lines.** From 64em everything hangs from the left edge and the middle of the page: titles on the left, what to do about them on the right.
- **Space separates, lines do not.** No section background, side stripe or divider. Lines are kept for underlined links.
- **Green means WhatsApp.** The green action colour appears only on things that open WhatsApp. Every other control is ink.
- **Two typefaces.** Ojuju (display), drawn by the Nigerian type designer Chisaokwu Joboson, gives the page a voice from here; its heavy horizontals only work large, so nothing below 1.5rem uses it. Source Sans 3 (body) stays clear at small sizes. Both are SIL Open Font License and self-hosted in `platform/neo-api/assets/fonts/`; `SourceSans3-Naira.woff2` adds only ₦ for the parked chats (bring back its `@font-face` with them) and is named "Neo Naira" inside, because the licence reserves the name "Source". Weights are 400 and 700. An Arial fallback is narrowed to the same width so text hardly moves when the fonts arrive.
- **Left out on purpose.** Dots between words, small labels above headings, gradients, glow, decorative numbers. `landing/tests/content.test.mjs` checks the ones that can be read from the source.
- **Very few words.** A section is a title of two or three words and one short line. Cut a sentence before adding one.
- **Plain English.** `landing/tests/content.test.mjs` rejects emoji, exclamation marks and stock marketing phrases.

### Colours

Contrast is calculated against the background each colour is used on. The minimum is 4.5:1 for text and 3:1 for control edges and focus rings.

| Token | Value | Job | Contrast |
| --- | --- | --- | --- |
| `--bg` | `#ffffff` | Page | – |
| `--surface` | `#edf3f3` | Scrollbar track | – |
| `--text` | `#13201d` | Text, focus ring | 16.77 on white, 13.53 on bubble |
| `--text-muted` | `#4b5a57` | Secondary text | 7.24 on white |
| `--accent` | `#17633f` | Opens WhatsApp | 7.26 with white |
| `--accent-hover` | `#104a2f` | The same, hovered | 10.28 with white |
| `--action-hover` | `#32423e` | Ink button on the 404 page, hovered | 10.58 with white |
| `--bubble` | `#cdefd9` | The headline highlight | 13.53 under text |
| `--field` | `#6f7e7b` | Scrollbar | 4.25 on white |

Order: the opening, questions, footer.

## How the page is built

| Piece | File | Notes |
| --- | --- | --- |
| Markup, design system, copy, SEO | `landing/landing-parent.html` | Inline CSS. Placeholders are filled by `parentLandingPage()` in `platform/neo-api/src/entry/web.ts`. |
| Page not found | `landing/landing-404.html` | Sent with status 404 for unknown pages on the parent hostname. Inline CSS with the same values. |
| Sharing image | `landing/city/og-neo-city.jpg` | 1200×630: the Neo mark and the headline on white, with the bubble. |

The backend serves allowlisted asset types (`.js`, `.wasm`, `.riv`, `.jpg`, `.png`, `.webp`, `.avif`) under `landing/city/` at `/assets/landing/city/…` from a map built at start-up (`rive/src`, dotfiles and non-allowlisted files such as `README.md` are skipped). An unknown asset path answers a plain-text 404.

## The parked sample chats

The page does not load these files. They stay in `landing/city/`, still tested, for when a feature is confirmed: `config.js` (features, statuses, WhatsApp links), `intent.js` (matches a typed request to a feature), `scenarios.js` (the sample chats), `chat.js` (the dialog), `business.js` (the business tabs), `main.js` (page wiring and analytics), `store.js`, and the unpublished Rive avatar in `rive/`, `rive-status.js` and `vendor/rive/`. The statuses in `config.js` describe the parked chats; they are not a confirmation that a feature works.

The backend adds a content hash (`?v=<hash>`) to the modules' relative imports and serves matching requests with immutable caching. A page that loads `main.js` again must put the same hash on its script address.

## One number

"Message Neo" uses `NEO_WHATSAPP_PHONE_NUMBER` (8–15 digits after stripping formatting). It is deliberately separate from `PUBLIC_WHATSAPP_PHONE_NUMBER`, which is the Commerce sender used by Commerce pages. Product-specific numbers are never shown here. Without a valid value the button is hidden and the page says "You can't message Neo from this page yet."

**Routing dependency.** Today the backend routes a conversation by the exact number it arrives on (see [Brand system](NEO_BRAND_SYSTEM.md)), so no number yet handles every Beta capability. Leave `NEO_WHATSAPP_PHONE_NUMBER` unset until one does. The routing change is tracked in [issue #87](https://github.com/r-scheele/Neo/issues/87).

## Hover and press

Hover styles apply only where a pointer can hover. Every link and question fades to 60% while pressed, from one rule. Do not shrink or move controls on press: the edge moves away from the finger and the tap is lost.

## Preview and test locally

```bash
# backend on :9090 (see RUNBOOK.md for the env); the page is at http://127.0.0.1:9090/
cd platform/neo-api && npm run dev

# page content and the parked sample chats (from the repository root)
npm run test:landing

# parent page rendering and asset serving
cd platform/neo-api
NEO_TEST_POSTGRES_URL=postgresql://neo:neo@127.0.0.1:5549/neo_test \
  node --test --import tsx --test-name-pattern="parent" test/web.test.ts
```

Set `NEO_WHATSAPP_PHONE_NUMBER` locally to a test number to see the button. Opening it only opens WhatsApp; nothing is sent until a person presses send.
