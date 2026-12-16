# Neo parent landing page: the conversation-controlled city

`https://withneo.app` (and `/` on a local backend) serves `landing/landing-parent.html`. The page presents Neo as **one assistant on one WhatsApp number** with several capabilities. A miniature 3D city sits behind the story; each district stands for one thing Neo does, and the visitor can steer the city by typing what they want.

## How the page is built

| Piece | File | Notes |
| --- | --- | --- |
| Markup, design system, copy, SEO | `landing/landing-parent.html` | Inline CSS. Placeholders are filled by `parentLandingPage()` in `platform/neo-api/src/entry/web.ts`. |
| Shared contract | `landing/city/config.js` | Districts, capabilities, availability status, menu, examples, entry messages, analytics event names, `whatsappHref()`. |
| Intent router | `landing/city/intent.js` | Deterministic. Normalises Nigerian English and Pidgin, scores weighted signals, returns `match`, `ambiguous`, `greeting`, `unsupported` or `none`, and extracts display-only slots (area, budget, counts). No network call and no model. |
| Scenarios | `landing/city/scenarios.js` | One state machine per capability. Each step names the city event, Neo's messages (a fixed message-type registry) and the visitor's choices. `validateScenarios()` checks completeness. |
| Conversation panel | `landing/city/chat.js` | Renders the registry with `textContent` only; no HTML from data. |
| City renderer | `landing/city/scene.js`, `landing/city/camera.js` | Raw WebGL2 with instanced primitives, procedural shading and shader-driven traffic. Animates continuously while visible (traffic and idle drift); with reduced motion it draws only when something changes. Pauses off-screen and in hidden tabs, recovers from context loss and steps quality down when frames are slow. |
| Page controller | `landing/city/main.js` | Store wiring, intent flow, markers, scroll scenes, render-mode choice, analytics. |
| Business section, builder | `landing/city/business.js`, `landing/city/builder.js` | Eight business types; the 32-team registration builder assembled from a bounded component set. Nothing executes generated code. |
| Posters | `landing/city/poster-*.jpg`, `og-neo-city.jpg` | Rendered from the same scene with `?view=3d&capture=poster`. |
| Rive status avatar | `landing/city/rive/`, `landing/city/rive-status.js`, `landing/city/vendor/rive/` | See the Rive section below. |

The backend serves every file under `landing/city/` at `/assets/landing/city/…` from a map built at start-up (`rive/src` and dotfiles are skipped). Unknown paths fall through to the normal 404.

## The intent flow

1. The visitor types a request or picks an example in the hero (or the final section).
2. `routeIntent()` chooses a capability. Ambiguous input shows two or three choices; unsupported topics say so and offer the menu.
3. The district is selected, the camera flies to it and the district's animation runs.
4. The Neo panel opens with that capability's scenario. Choices advance it; free text in the panel is routed the same way.
5. The last step shows the result. For a Beta capability it offers **Do this on WhatsApp** with that capability's entry message (for example `Hi Neo, I want to find a home.`). An interactive preview says it is not on WhatsApp yet and offers a plain **Chat with Neo on WhatsApp** (`Hi Neo`) instead; `whatsappEntry()` in `config.js` makes that choice everywhere.

The visitor's words never leave the browser. The text inputs have no `name`, so even without JavaScript a submitted form cannot put them in the URL. Only the fixed entry message for the chosen capability goes into the WhatsApp link, and only when the visitor taps it. `?demo=<capabilityId>` deep-links to a scenario; there is deliberately no text parameter.

## One number

Every WhatsApp action on the parent page uses `NEO_WHATSAPP_PHONE_NUMBER` (8–15 digits after stripping formatting). It is deliberately separate from `PUBLIC_WHATSAPP_PHONE_NUMBER`, which is the Commerce sender used by Commerce pages: the parent page offers Homes and other capabilities too, so it must not send them to the Commerce conversation. Product-specific numbers are never shown here. Without a valid value the page renders `#start` links and an honest "WhatsApp chat with Neo isn't open in this environment yet" note; the previews still work.

**Routing dependency.** Today the backend routes a conversation by the exact number it arrives on (see [Brand system](NEO_BRAND_SYSTEM.md)), so no number yet handles every Beta capability. Leave `NEO_WHATSAPP_PHONE_NUMBER` unset until one does. The routing change is tracked in [issue #87](https://github.com/r-scheele/Neo/issues/87).

## Availability labels

Every capability carries one label from `STATUS` in `config.js`, shown on cards, in the panel and in the availability table. Nothing is labelled Available.

| Capability | District | Label |
| --- | --- | --- |
| Shop for something | Market Square | Beta |
| Sell or manage my business | Market Square | Beta |
| Find a home | Palm Grove Residences | Beta |
| Arrange a delivery | Harbour Logistics Hub | Beta |
| Create a registration | Unity Stadium | Interactive preview |
| Organise a competition | Unity Stadium | Interactive preview |
| Run a school or academy | Bright Minds Academy | Interactive preview |
| Plan a group trip | Lagoon Travel Centre | Interactive preview |
| Collect payments | Marina Office Quarter | Interactive preview |
| Onboard clients | Marina Office Quarter | Interactive preview |
| Organise an event | Eko Event Centre | Interactive preview |

Prices, names and numbers in the scenarios are sample data inside a panel labelled "Preview · nothing is sent or charged". Change a label only when the product state changes, in `config.js`; the page, the table and the tests follow.

## Rendering modes

- **3D view**: default when WebGL2 is available and the device is not constrained.
- **Light view**: the poster image with projected district markers and the same intent box, panel and scenarios. Chosen automatically for Save-Data, 2G, low memory, no WebGL2, or a measured frame rate under 20 fps at the lowest resolution. Visitors can switch with the "Use the light view" button; the choice is stored in `localStorage` (`neo-city-view`). `?view=lite|3d` forces a mode, `?quality=low|medium|high` forces a tier.
- **Reduced motion** keeps the city still and moves the camera without animation.

Opening the conversation moves focus to the panel heading at every width, and Escape closes it. The log is updated in place, so focus stays put and screen readers hear only new messages. Map markers are pointer shortcuts and are hidden from assistive technology. Keyboard and screen-reader users reach the same eight districts through the intent box and the Explore list. On single-column layouts only the focused district keeps a label, and the story becomes `inert` while the conversation sheet is open.

## Analytics and privacy

`track()` in `main.js` keeps an allow-list of keys and only short `[\w .:-]` strings or numbers. Events go to `window.neoAnalytics` and a `neo:analytics` DOM event; nothing is sent unless `analyticsEndpoint` is added to the page config, which the backend does not do today. Event names live in `EVENTS` in `config.js`. Typed text, phone numbers and slots are never included.

## Rive

`landing/city/rive/src/` holds the RML source for a `NeoStatus` avatar (view model `NeoStatus`, number `state` 0–5, boolean `reducedMotion`), built with the Rive CLI. Publishing a `.riv` requires an authenticated `rive login`, which has not been done, so `landing/city/rive/neo-status.riv` does not exist. While it is missing, the backend sets `rive: false` in the page config and the panel uses the CSS status dot. After publishing (`cd landing/city/rive/src && rive . --publish --output-dir=..`), the backend detects the file at start-up and the page loads the vendored canvas runtime (about 490 KB gzipped) only when the panel first opens. See `landing/city/rive/README.md`.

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

Measured on 16 December 2026 with Playwright Chromium against a local server, median of three runs, on an Apple M4.

| Profile | LCP | CLS | Slowest interaction | Frame rate |
| --- | --- | --- | --- | --- |
| Desktop 1440×900 | 120 ms (H1) | 0 | 88 ms | 60 fps |
| Mobile 390×844 DPR 3, CPU ×4 slowdown, throttled network | 488 ms (lede) | 0 | 136 ms | 60 fps |

Chromium's CPU slowdown does not throttle the GPU, so these numbers do not represent a low-end Android GPU. The automatic light-view fallback covers that case and has not been measured on a physical device. Transfer sizes (gzip): HTML 16 KB, page modules 58 KB, wide poster 241 KB or tall poster 154 KB (one per viewport), Rive runtime 490 KB only when enabled.
