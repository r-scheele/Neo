# Neo parent landing page

`https://withneo.app` (and `/` on a local backend) serves `landing/landing-parent.html`. The page presents Neo as **one assistant on one WhatsApp number** with several capabilities. Visitors can type what they need, or press "Try it", to see a sample conversation. (An earlier version was built around a 3D city; it was removed on 22 December 2026. The `landing/city/` folder, its asset path and this file keep their names.)

## Design direction

Quality here means: *reads like a text from a capable friend, understood at arm's length on a cheap phone in Lagos sunlight, with one thumb and no explaining.*

The page is deliberately minimal: white, one accent, one main action, no pictures.

- **The words are the picture.** The headline is the only large thing in the opening.
- **One idea.** "on WhatsApp." sits in the visitor's pale green message bubble, the same bubble used in the conversations. Use it once per page; do not add other highlights.
- **Two lines.** From 64em everything hangs from the left edge and the middle of the page: titles on the left, what to do about them on the right.
- **Space separates, lines do not.** No section background, side stripe or divider. Lines are kept for form fields, choices and product cards, the selected business tab, underlined links and the rows of a list of figures.
- **Green means WhatsApp.** The green action colour appears only on things that open WhatsApp. Every other control is ink. Status labels are grey words.
- **Two typefaces.** Ojuju (display), drawn by the Nigerian type designer Chisaokwu Joboson, gives the page a voice from here; its heavy horizontals only work large, so nothing below 1.5rem uses it. Source Sans 3 (body) stays clear at small sizes and is already used by the Homes and Commerce pages. Both are SIL Open Font License and self-hosted in `platform/neo-api/assets/fonts/`; `SourceSans3-Naira.woff2` adds only ₦ and is named "Neo Naira" inside, because the licence reserves the name "Source". Weights are 400 and 700. An Arial fallback is narrowed to the same width so text hardly moves when the fonts arrive.
- **Left out on purpose.** Dots between words, small labels above headings, gradients, glow, decorative numbers. `landing/tests/content.test.mjs` checks the ones that can be read from the source.
- **Details wait until they are needed.** Example requests and the privacy note appear when the request box has focus; the examples give way to the answer. Sample conversations open from "Try it" instead of being printed on the page.
- **Very few words.** The opening has 20 words outside the menu on a 1440×900 first screen and the whole page about 125. Of 131 large tech homepages measured the same way on 22 December 2026, the typical first screen had about 35 words and the typical page about 470; nine in ten had more than about 150. A section is a title of two or three words and one short line. Cut a sentence before adding one, but keep the word that makes it true ("Neo order", "sample", "in beta").
- **Plain English.** Sample conversations are labelled as samples. `landing/tests/content.test.mjs` rejects emoji, exclamation marks and stock marketing phrases.

### Colours

Contrast is calculated against the background each colour is used on. The minimum is 4.5:1 for text and 3:1 for control edges and focus rings.

| Token | Value | Job | Contrast |
| --- | --- | --- | --- |
| `--bg` | `#ffffff` | Page and cards | – |
| `--surface` | `#edf3f3` | Conversation background, examples | – |
| `--text` | `#13201d` | Text, focus ring, buttons that stay on the page | 16.77 on white, 14.95 on surface, 13.53 on bubble |
| `--text-muted` | `#4b5a57` | Secondary text | 7.24 on white, 6.46 on surface |
| `--accent` | `#17633f` | Opens WhatsApp | 7.26 with white |
| `--accent-hover` | `#104a2f` | The same, hovered | 10.28 with white |
| `--action-hover` | `#32423e` | Ink button, hovered | 10.58 with white |
| `--bubble` | `#cdefd9` | The visitor's message and the headline highlight | 13.53 under text |
| `--field` | `#6f7e7b` | Edge of fields and choices | 4.25 on white, 3.78 on surface |
| `--line` | `#d3dddb` | Rows in a list of figures, edge of product cards that cannot be pressed | Decorative |

Order: the opening with the request box, one row for each thing that works today, the business section with tabs for eight kinds of work (one question and its figures each), questions and the final WhatsApp action. The conversation is a modal `<dialog>`: a card on the right from 48em wide and taller than 32em, a sheet from the bottom on smaller screens, and the whole screen on narrow viewports up to 32em tall (such as phones held sideways). When text is enlarged in a short window, the dialog itself scrolls so the composer and WhatsApp action stay reachable.

## How the page is built

| Piece | File | Notes |
| --- | --- | --- |
| Markup, design system, copy, SEO | `landing/landing-parent.html` | Inline CSS. Placeholders are filled by `parentLandingPage()` in `platform/neo-api/src/entry/web.ts`. |
| Page not found | `landing/landing-404.html` | Sent with status 404 for unknown pages on the parent hostname. Inline CSS with the same values. |
| Shared contract | `landing/city/config.js` | Capabilities, availability status, menu, examples, entry messages, analytics event names, `whatsappHref()`. |
| Intent router | `landing/city/intent.js` | Deterministic. Normalises Nigerian English and Pidgin, scores weighted signals, returns `match`, `ambiguous`, `greeting`, `unsupported` or `none`, and extracts display-only slots (area, budget, counts). No network call and no model. |
| Scenarios | `landing/city/scenarios.js` | One state machine per capability. Each step holds Neo's messages (a fixed message-type registry) and the visitor's choices. `validateScenarios()` checks completeness. |
| Conversation | `landing/city/chat.js` | Opens and closes the dialog and renders the registry with `textContent` only; no HTML from data. |
| Page controller | `landing/city/main.js` | Store wiring, intent flow, business tabs, WhatsApp links, analytics. |
| Business section | `landing/city/business.js` | Eight kinds of work with a sample question and its figures each. |
| Sharing image | `landing/city/og-neo-city.jpg` | 1200×630: the Neo mark and the headline on white, with the bubble. |
| Rive status avatar | `landing/city/rive/`, `landing/city/rive-status.js`, `landing/city/vendor/rive/` | See the Rive section below. |

The backend serves allowlisted asset types (`.js`, `.wasm`, `.riv`, `.jpg`, `.png`, `.webp`, `.avif`) under `landing/city/` at `/assets/landing/city/…` from a map built at start-up (`rive/src`, dotfiles and non-allowlisted files such as `README.md` are skipped). An unknown asset path answers a plain-text 404. At start-up the backend also computes a short content hash over the page's JavaScript modules (excluding `vendor/`), appends `?v=<hash>` to the `main.js` script/preload URLs and their relative `./*.js` imports, and serves matching versioned module requests with immutable caching so returning visitors do not mix old and new scripts across deploys.

## The intent flow

1. The visitor types a request or picks one of the examples that appear with the request box, or chooses "Try it" in a section.
2. `routeIntent()` chooses a capability. Ambiguous input shows two or three choices; unsupported topics say so and offer the menu.
3. The conversation opens with that capability's scenario. Choices advance it; free text in it is routed the same way.
4. The last step shows the result. For a Beta capability it offers **Do this on WhatsApp** with that capability's entry message (for example `Hi Neo, I want to find a home.`). A preview says it is not on WhatsApp yet and offers a plain **Message Neo on WhatsApp** (`Hi Neo`) instead; `whatsappEntry()` in `config.js` makes that choice everywhere.

The visitor's words never leave the browser. The text inputs have no `name`, so even without JavaScript a submitted form cannot put them in the URL. Only the fixed entry message for the chosen capability goes into the WhatsApp link, and only when the visitor taps it. `?demo=<capabilityId>` deep-links to a scenario; there is deliberately no text parameter.

## One number

Every WhatsApp action on the parent page uses `NEO_WHATSAPP_PHONE_NUMBER` (8–15 digits after stripping formatting). It is deliberately separate from `PUBLIC_WHATSAPP_PHONE_NUMBER`, which is the Commerce sender used by Commerce pages: the parent page offers Homes and other capabilities too, so it must not send them to the Commerce conversation. Product-specific numbers are never shown here. Without a valid value the page renders `#start` links and an honest "WhatsApp chat with Neo isn't open in this environment yet" note; the previews still work.

**Routing dependency.** Today the backend routes a conversation by the exact number it arrives on (see [Brand system](NEO_BRAND_SYSTEM.md)), so no number yet handles every Beta capability. Leave `NEO_WHATSAPP_PHONE_NUMBER` unset until one does. The routing change is tracked in [issue #87](https://github.com/r-scheele/Neo/issues/87).

## Availability labels

Every capability carries one status from `STATUS` in `config.js`, shown beside each section, ask-box clarification choice, business tab (short label) and in the conversation (full label). The question "What works today?" sums it up. Nothing is labelled "On WhatsApp" without "in beta".

| Capability | Status |
| --- | --- |
| Shop for something | On WhatsApp, in beta |
| Sell from your chat | On WhatsApp, in beta |
| Find a home | On WhatsApp, in beta |
| Track a delivery | On WhatsApp, in beta |
| Create a registration | Preview only |
| Run a competition | Preview only |
| Collect school fees | Preview only |
| Plan a group trip | Preview only |
| Collect payments | Preview only |
| Take on new clients | Preview only |
| Sell event tickets | Preview only |

Names, prices and figures in the conversations are sample data in a dialog labelled "Sample data. Nothing is sent or charged." Change a status only when the product state changes, in `config.js`; all JavaScript-rendered badges and menus follow automatically, and `landing/tests/content.test.mjs` also checks the static no-JS `[data-status-for]` fallback spans and visible/structured FAQ answers in `landing/landing-parent.html` against drift.

## Hover and press

Hover styles apply only where a pointer can hover. Every link, button and question fades to 60% while pressed, from one rule. Do not shrink or move controls on press: the edge moves away from the finger and the tap is lost.

## Keyboard and screen readers

Opening the conversation moves focus to its heading. Because it is a modal `<dialog>`, the browser keeps focus inside it, puts the page behind out of reach and closes it on Escape or the Android back gesture; pressing the dimmed page closes it too. Focus then returns to the control that opened it. Within a conversation, unchanged messages stay in place when new ones arrive, even when older messages drop out of the log. With reduced motion nothing slides or fades. Without JavaScript the request box and "Try it" buttons are hidden, and the text and WhatsApp links still work.

## Analytics and privacy

`track()` in `main.js` keeps an allow-list of keys and only short `[\w .:-]` strings or numbers. Events go to `window.neoAnalytics` and a `neo:analytics` DOM event; nothing is sent unless `analyticsEndpoint` is added to the page config, which the backend does not do today. Event names live in `EVENTS` in `config.js`. Typed text, phone numbers and slots are never included.

## Rive

`landing/city/rive/src/` holds the RML source for a `NeoStatus` avatar (view model `NeoStatus`, number `state` 0–5, boolean `reducedMotion`), built with the Rive CLI. Publishing a `.riv` requires an authenticated `rive login`, which has not been done, so `landing/city/rive/neo-status.riv` does not exist. While it is missing, the backend sets `rive: false` in the page config and the conversation shows the Neo mark. After publishing (`cd landing/city/rive/src && rive . --publish --output-dir=..`), the backend detects the file at start-up and the page loads the vendored canvas runtime (about 490 KB gzipped) only when the conversation first opens. See `landing/city/rive/README.md`.

## Preview and test locally

```bash
# backend on :9090 (see RUNBOOK.md for the env); the page is at http://127.0.0.1:9090/
cd platform/neo-api && npm run dev

# landing logic: router, scenarios, content consistency (from the repository root)
npm run test:landing

# parent page rendering and asset serving
cd platform/neo-api
NEO_TEST_POSTGRES_URL=postgresql://neo:neo@127.0.0.1:5549/neo_test \
  node --test --import tsx --test-name-pattern="parent" test/web.test.ts
```

Set `NEO_WHATSAPP_PHONE_NUMBER` locally to a test number to see the WhatsApp links. Opening a link only opens WhatsApp; nothing is sent until a person presses send.

## Measured performance

Measured on 24 December 2026 with Playwright Chromium against a local server, median of three runs, on an Apple M4.

| Profile | LCP | CLS | Slowest interaction |
| --- | --- | --- | --- |
| Desktop 1440×900 | 20 ms (headline) | 0 | not remeasured |
| Mobile 390×844 DPR 3, CPU ×4 slowdown, 1.6 Mbps with 150 ms latency | 432 ms (headline) | 0.003 | not remeasured |

Not measured on a physical phone. Transfer sizes (gzip): HTML 9 KB, page modules 27 KB, fonts 71 KB (Ojuju 41, Source Sans 3 29, ₦ 1.5), Rive runtime 490 KB only when enabled.
