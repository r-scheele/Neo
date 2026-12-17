# Neo parent landing page: the conversation-controlled city

`https://withneo.app` (and `/` on a local backend) serves `landing/landing-parent.html`. The page presents Neo as **one assistant on one WhatsApp number** with several capabilities. A model of a Nigerian city sits beside the story (above it on phones); each district stands for one thing Neo does, and the visitor can steer the city by typing what they need.

## Design direction

- **Light, warm and quiet.** The page is warm paper (`#f3eee5`) with ink text (`#272735`). Neo teal (`#126b8e`) is the only interface accent: links, selected states, focus rings. A deeper WhatsApp green (`#1b7748`) is used only for actions that open WhatsApp and for "On WhatsApp" status. There are no gradients, glows, glass effects, pills or per-feature colours.
- **One typeface.** Familjen Grotesk (SIL Open Font License, `platform/neo-api/assets/fonts/familjen-grotesk/`), subset to Latin with the naira sign, 400–700. Large headings use 400 with slightly tightened tracking, small headings and actions 600, text 400; figures use tabular numbers.
- **The city is a daylight architectural model** in late-afternoon light whose edges dissolve into the paper. Its signature is the Neo "N" monument on the central roundabout, in the three brand tones. When Neo finishes a task in a district, that district's windows light up for a moment.
- **Labels are progressive.** The map shows a small dot per district and one street-sign label (the district under the pointer or in focus). The list of places next to the map (a row above it on wide screens, below it on phones) is the keyboard and screen-reader route.
- **Copy is plain Nigerian English** with specific situations (a two-bedroom flat in Gwarinpa, teams that haven't paid, a second school-fees instalment). Sample conversations are labelled as samples. `landing/tests/content.test.mjs` rejects emoji, exclamation marks and stock marketing phrases.

Layout: the headline and the lede open the page, side by side on wide screens, and the city follows as the one picture. On wide screens the city is a framed window, with the list of places as a row above it, that stays in view on the right while the request box and the five sections scroll on the left; the conversation opens as a side sheet over that column, after the page scrolls the city into full view. Below 64em the city is a band that sticks under the header once reached, with the list of places under it, and the conversation opens as a sheet below the band. The business and question sections put their title left of the content on wide screens, the same split as the headline and the lede, and sections are separated by space rather than rules. "What works today" sits beside the final WhatsApp action.

## How the page is built

| Piece | File | Notes |
| --- | --- | --- |
| Markup, design system, copy, SEO | `landing/landing-parent.html` | Inline CSS. Placeholders are filled by `parentLandingPage()` in `platform/neo-api/src/entry/web.ts`. |
| Shared contract | `landing/city/config.js` | Districts, capabilities, availability status, menu, examples, entry messages, analytics event names, `whatsappHref()`. |
| Intent router | `landing/city/intent.js` | Deterministic. Normalises Nigerian English and Pidgin, scores weighted signals, returns `match`, `ambiguous`, `greeting`, `unsupported` or `none`, and extracts display-only slots (area, budget, counts). No network call and no model. |
| Scenarios | `landing/city/scenarios.js` | One state machine per capability. Each step names the city event, Neo's messages (a fixed message-type registry) and the visitor's choices. `validateScenarios()` checks completeness. |
| Conversation panel | `landing/city/chat.js` | Renders the registry with `textContent` only; no HTML from data. |
| City renderer | `landing/city/scene.js`, `landing/city/camera.js` | Raw WebGL2 with instanced primitives, procedural shading and shader-driven traffic. Traffic moves slowly while the city is visible; with reduced motion it draws only when something changes. Pauses off-screen and in hidden tabs, recovers from context loss and steps quality down when frames are slow. |
| Page controller | `landing/city/main.js` | Store wiring, intent flow, the map label and list of places, scroll scenes, render-mode choice, analytics. |
| Business section, builder | `landing/city/business.js`, `landing/city/builder.js` | Eight kinds of work with a sample conversation and figures each; the 32-team registration builder assembled from a bounded component set. Nothing executes generated code. |
| Posters | `landing/city/poster.jpg`, `og-neo-city.jpg` | Rendered from the same scene with `?view=3d&capture=poster` at 1400×1200 (poster) and 1200×630 (sharing image). |
| Rive status avatar | `landing/city/rive/`, `landing/city/rive-status.js`, `landing/city/vendor/rive/` | See the Rive section below. |

The backend serves every file under `landing/city/` at `/assets/landing/city/…` from a map built at start-up (`rive/src` and dotfiles are skipped). Unknown paths fall through to the normal 404.

## The intent flow

1. The visitor types a request or picks an example in the hero, picks a place from the list beside the map, taps a district, or chooses "Try this conversation" in a section.
2. `routeIntent()` chooses a capability. Ambiguous input shows two or three choices; unsupported topics say so and offer the menu.
3. The district is selected, the camera flies to it and the district's animation runs.
4. The Neo panel opens with that capability's scenario. Choices advance it; free text in the panel is routed the same way.
5. The last step shows the result. For a Beta capability it offers **Do this on WhatsApp** with that capability's entry message (for example `Hi Neo, I want to find a home.`). A preview says it is not on WhatsApp yet and offers a plain **Message Neo on WhatsApp** (`Hi Neo`) instead; `whatsappEntry()` in `config.js` makes that choice everywhere.

The visitor's words never leave the browser. The text inputs have no `name`, so even without JavaScript a submitted form cannot put them in the URL. Only the fixed entry message for the chosen capability goes into the WhatsApp link, and only when the visitor taps it. `?demo=<capabilityId>` deep-links to a scenario; there is deliberately no text parameter.

## One number

Every WhatsApp action on the parent page uses `NEO_WHATSAPP_PHONE_NUMBER` (8–15 digits after stripping formatting). It is deliberately separate from `PUBLIC_WHATSAPP_PHONE_NUMBER`, which is the Commerce sender used by Commerce pages: the parent page offers Homes and other capabilities too, so it must not send them to the Commerce conversation. Product-specific numbers are never shown here. Without a valid value the page renders `#start` links and an honest "WhatsApp chat with Neo isn't open in this environment yet" note; the previews still work.

**Routing dependency.** Today the backend routes a conversation by the exact number it arrives on (see [Brand system](NEO_BRAND_SYSTEM.md)), so no number yet handles every Beta capability. Leave `NEO_WHATSAPP_PHONE_NUMBER` unset until one does. The routing change is tracked in [issue #87](https://github.com/r-scheele/Neo/issues/87).

## Availability labels

Every capability carries one status from `STATUS` in `config.js`, shown beside each section, in the panel and in "What works today". Nothing is labelled "On WhatsApp" without "in beta".

| Capability | District | Status |
| --- | --- | --- |
| Shop for something | Central Market | On WhatsApp, in beta |
| Sell from your chat | Central Market | On WhatsApp, in beta |
| Find a home | Palm Grove Estate | On WhatsApp, in beta |
| Track a delivery | Wharf Road Depot | On WhatsApp, in beta |
| Create a registration | Unity Stadium | Preview only |
| Run a competition | Unity Stadium | Preview only |
| Collect school fees | Bright Minds Academy | Preview only |
| Plan a group trip | Lagoon Motor Park | Preview only |
| Collect payments | Marina Offices | Preview only |
| Take on new clients | Marina Offices | Preview only |
| Sell event tickets | Harmony Event Centre | Preview only |

Names, prices and figures in the conversations are sample data in a panel labelled "Sample data. Nothing is sent or charged." Change a status only when the product state changes, in `config.js`; the page and the tests follow.

## Rendering modes

- **3D view**: default when WebGL2 is available and the device is not constrained.
- **Still image**: the poster with projected district markers and the same intent box, list of places, panel and scenarios. Chosen automatically for Save-Data, 2G, low memory, no WebGL2, or a measured frame rate under 20 fps at the lowest resolution. Visitors can switch with the "Show a still image" button; the choice is stored in `localStorage` (`neo-city-view`). `?view=lite|3d` forces a mode, `?quality=low|medium|high` forces a tier.
- **Reduced motion** keeps the city still and moves the camera without animation.

Opening the conversation moves focus to the panel heading at every width, and Escape closes it. The log is updated in place, so focus stays put and screen readers hear only new messages. Map markers are pointer shortcuts and are hidden from assistive technology. Keyboard and screen-reader users reach the same eight districts through the intent box and the list of places, whose buttons also raise the district's label on the map. The story becomes `inert` while the conversation is open, because the panel covers it at every width.

## Analytics and privacy

`track()` in `main.js` keeps an allow-list of keys and only short `[\w .:-]` strings or numbers. Events go to `window.neoAnalytics` and a `neo:analytics` DOM event; nothing is sent unless `analyticsEndpoint` is added to the page config, which the backend does not do today. Event names live in `EVENTS` in `config.js`. Typed text, phone numbers and slots are never included.

## Rive

`landing/city/rive/src/` holds the RML source for a `NeoStatus` avatar (view model `NeoStatus`, number `state` 0–5, boolean `reducedMotion`), built with the Rive CLI. Publishing a `.riv` requires an authenticated `rive login`, which has not been done, so `landing/city/rive/neo-status.riv` does not exist. While it is missing, the backend sets `rive: false` in the page config and the panel shows the Neo mark. After publishing (`cd landing/city/rive/src && rive . --publish --output-dir=..`), the backend detects the file at start-up and the page loads the vendored canvas runtime (about 490 KB gzipped) only when the panel first opens. See `landing/city/rive/README.md`.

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

Measured on 17 December 2026 with Playwright Chromium against a local server, median of three runs, on an Apple M4.

| Profile | LCP | CLS | Slowest interaction | Frame rate |
| --- | --- | --- | --- | --- |
| Desktop 1440×900 | 68 ms (poster) | 0 | 72 ms | 60 fps |
| Mobile 390×844 DPR 3, CPU ×4 slowdown, throttled network | 716 ms (poster) | 0 | 104 ms | 60 fps |

Chromium's CPU slowdown does not throttle the GPU, so these numbers do not represent a low-end Android GPU. The automatic still-image fallback covers that case and has not been measured on a physical device. Transfer sizes (gzip): HTML 12 KB, page modules 60 KB, poster 232 KB (one image for every viewport), font 20 KB, Rive runtime 490 KB only when enabled.
