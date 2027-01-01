# WhatsApp Surface Research for Neo #624

Research date: 2026-12-24 (UTC). Read-only against Meta's current official documentation
(`developers.facebook.com/documentation/business-messaging/whatsapp/...`, which redirects from
the older `/docs/whatsapp/cloud-api/...` URLs). No live WhatsApp call, message, Flow or template
was created. Items not confirmed by an official page are marked **UNVERIFIED**.

## Bottom line for the presentation engine

Callers should describe the interaction and its data; deterministic code should pick from a
**closed control catalog**, check the 24-hour window and channel prerequisites, then validate the
provider payload. Meta exposes no generic "render this UI" endpoint: each control has its own
limits and gate.

1. **Window decides the surface.** Reply buttons, list, CTA URL, products, product list, Flow
   interactive messages, location request, interactive product carousel and media headers are
   free-form service messages inside the customer service window. Outside the window only
   pre-approved templates can be sent. Meta documents no automatic downgrade to plain text. [R14][R15]
2. **Do not silently truncate or re-type.** The current Meta provider falls through to `cta_url`
   for any interactive type it does not explicitly handle, requires `screen` even for
   `data_exchange` Flows, and only checks selected counts. Enforce every control limit in the
   presentation layer before enqueueing. [P1][P2]
3. **Not all controls fit every channel path.** List, location request, interactive Flow and
   interactive product carousel have no equivalent inside a template. Outside the window the
   deterministic fallback must choose an approved template or defer until the user replies.
   **A plain-text/numbered fallback is itself a service message and is legal only while the
   window is open**; it does not bypass the 24-hour rule. [R14][R15]
4. **Several useful limits are easy to miss:** list body is 4096 characters (not 1024); reply
   button labels are 20; template quick-reply labels are 40; Flow CTA is advised <= 30; a Flow
   needs a published Flow asset; products need a connected catalogue; carousels are 2-10 cards;
   template messages disappear from WhatsApp desktop when they have 4+ buttons or mix quick
   replies with other buttons. A list page with `See more` must fit 9 content rows + 1 control
   row within the 10-row total. [R1][R3][R4][R7][R10][R19][R20][R21]

## Control matrix

`H/F` = header/footer support. `Runtime` means the interactive message is composed and sent
without template approval, subject to the customer service window. Template/Flow/catalogue
prerequisites are stated separately.

| Control | Text and count limits | H/F | Runtime gate | 24-hour rule and fallback | Sources |
|---|---|---|---|---|---|
| **Reply buttons** (`type: button`) | 1-3 buttons; label <= 20 and unique; button id <= 256; body <= 1024; footer <= 60 | Optional header: text, image, video or document; optional footer <= 60 | Runtime; no template approval or catalogue. Webhook returns `interactive.button_reply` id/title | Inside window only. Outside, use an approved template with quick-reply/URL buttons. No automatic fallback | [R1][R2] |
| **List** (`type: list`) | 1-10 sections; 1-10 rows total across all sections; section title <= 24; row title <= 24; row id <= 200; description <= 72; button <= 20; body <= 4096; footer <= 60 | Optional **text-only** header <= 60; optional footer <= 60; no media header | Runtime; no template approval or catalogue. Webhook returns `interactive.list_reply` | Inside window only. No list template exists; outside use an approved template with quick replies/URLs. No automatic fallback | [R3] |
| **CTA URL** (`type: cta_url`) | Body <= 1024; button label <= 20; URL required; footer <= 60 | Optional header: text <= 60 or image/video/document; optional footer <= 60 | Runtime; no approval/catalogue. Opens the device browser; Meta documents no click webhook | Inside window only. Outside use an approved URL button template (template label <= 40). No automatic fallback | [R4][R10] |
| **Product** (`type: product`) | One catalogue product; `catalog_id` + `product_retailer_id`; body optional; footer optional. Product page does not print body/footer caps; treat any cap beyond provider validation as **UNVERIFIED** | Header forbidden; optional body and footer | Requires connected catalogue with matching inventory; no template pre-approval; existing chat thread only, not a notification | Inside window; outside use an approved single-product template. Missing product returns an error; outdated client fails with webhook; no automatic fallback | [R2][R5] |
| **Product list** (`type: product_list`) | Up to 30 products; required text header; required body; optional footer. Interactive page does not state a section cap (**UNVERIFIED**; 10 sections is stated for the template button and enforced by Neo) | Required **text** header; optional footer; no media header | Requires catalogue; no template pre-approval; existing chat thread only, not a notification | Inside window; outside use a multi-product template. All-unmatched is an error; partial matches are sent with unmatched items dropped; no automatic fallback | [R6][R10][R2] |
| **Flow: navigate** (`type: flow`, `flow_action: navigate`) | Flow message version `3`; CTA text advised <= 30, no emoji. Body/header/footer are supported by the message, but their character caps are not printed on the Flow guide (**UNVERIFIED**; common 1024/60/60). `flow_action_payload.screen` defaults to `FIRST_ENTRY_SCREEN`; optional static `data` | Text header and footer shown in the Flow example; media header not shown | Flow must exist; real users need a **published** Flow. Draft is test-only (with a banner). Endpoint-free navigate works without a Data Endpoint. Flow JSON <= 10 MB and routing <= 10 branches | Inside window as an interactive message. Outside use an approved Flow template (button label <= 25; `flow_action` navigate or data_exchange). No automatic fallback; blocked/throttled Flows cannot be sent/opened | [R7][R8][R22][R23][R24] |
| **Flow: data_exchange** (`type: flow`, `flow_action: data_exchange`) | Same message limits. Omit `flow_action_payload`. Requires Flow endpoint and `data_api_version` 3.0; endpoint receives `INIT`/`BACK`/`data_exchange` and returns encrypted next screen/data or completion | Same as navigate: text header/footer shown; no media header shown | Published Flow; business verification and high message quality; publishing checks; connected Meta app; HTTPS `endpoint_uri`; uploaded business public key; request signature verification; endpoint health monitoring. Throttled = 10 sends/hour; Blocked = cannot send/open | Same 24-hour and template fallback as navigate. Endpoint failures can throttle/block the Flow; no automatic text fallback | [R7][R8][R9][R22] |
| **Location request** (`type: location_request_message`) | Body <= 1024; action `send_location`; only body is documented | No header or footer documented; only body shown | Runtime; no approval or catalogue; user taps to open the location-sharing screen and returns a `location` webhook | Inside window. No template location-request counterpart is documented; outside use an approved template (e.g. URL/Flow) or ask for an address. No automatic fallback | [R11] |
| **Media headers** | One interactive header: `text`, `image`, `video` or `document` (no audio header). Text <= 60. Image JPEG/PNG/WebP <= 5 MB, 8-bit RGB/RGBA, > 4096 px edge rejected; video MP4/3GP <= 16 MB, H.264/AAC; document listed formats <= 100 MB. Prefer uploaded media `id`; media ids expire after 30 days; URL media cached 10 minutes | Header is the media container; footer is separate <= 60 and not supported on every type. Product forbids header; product list requires text header; list text-only | Runtime media header inside window; upload media first or use hosted link. Template media headers need a Resumable Upload asset handle and template approval | Inside window for free-form headers; outside requires an approved template with media header. Invalid/expired media, unsupported codec or oversize is rejected; no automatic downgrade | [R2][R12][R13] |
| **Templates / quick replies** | Body required <= 1024; text header <= 60; footer <= 60 and no variables; up to 10 buttons total. Quick reply label <= 40, max 10; URL label <= 40, URL <= 2000, max 2; phone max 1. Quick replies must be grouped; > 3 buttons collapse to 2 + "See all options"; 4+ buttons or quick reply + another type are not viewable on WhatsApp desktop | 1 optional header (text/image/video/gif/document/location; media via upload handle), 1 body, 1 optional footer | Template creation + **APPROVED** status; review can take up to 24 h. Only type allowed outside the window. Opt-in required; templates can be paused/disabled by quality. Cap 250 (unverified portfolio) / 6000 (verified portfolio); max 100 creations/hour | Can be sent inside or outside window. Marketing templates have per-user limits and are currently not delivered to US phone numbers. Quick-reply webhook is top-level `button` with payload/text, **not** `interactive.button_reply`. No automatic fallback; use another approved template | [R10][R15][R16][R17][R18] |
| **Carousel: interactive product** (`type: carousel`) | 2-10 product cards (indices 0-9); all cards use the same `catalog_id`; body required <= 1024; no header, footer or buttons | None allowed | Runtime; requires connected catalogue; no template pre-approval. Page does not state "existing thread only" (**UNVERIFIED**; single/multi-product say that) | Free-form inside window; outside use a product card carousel template. No automatic fallback. Neo's provider does not support `carousel` yet | [R21][P1] |
| **Carousel: media card template** | Marketing template only; 2-10 cards, fixed at approval; each card: image/video header, optional body (counted against 160-char card body limit), up to 2 buttons (quick reply/phone/URL; label <= 25, URL <= 2000); all cards share components; main body <= 1024 | Message-level header/footer not shown on the carousel page (**UNVERIFIED**) | Create template and get **APPROVED**; only marketing templates | Can be sent inside/outside window. URL buttons leave WhatsApp and trigger no order webhook. No automatic fallback | [R19] |
| **Carousel: product card template** | Marketing template only; up to 10 product cards; create with exactly 2 cards, approved template may send up to 10; each card: product header from catalogue + single View or URL button; main body <= 1024 | Message-level header/footer not shown (**UNVERIFIED**) | Create template and get **APPROVED**; connected e-commerce catalogue | Can be sent inside/outside window. View-button orders trigger order webhooks; URL-button orders do not. No automatic fallback | [R20] |

## Cross-cutting 24-hour, business-initiated and fallback rules

- A user message or call starts/resets a 24-hour customer service window. While open, any service
  message type listed above can be sent; when closed, only pre-approved templates can be sent.
  This is a platform rule, not a guarantee of delivery. [R14][R15]
- **Direct Send (newer optional path, not used by Neo):** eligible utility accounts (generally a
  100,000+ messaging limit, confirmed in WhatsApp Manager) can send without pre-creating a
  template by adding `"category": "utility"` to the Messages API request. Current docs limit it
  to text, CTA URL, reply buttons, mixed CTA/reply (up to 10 buttons, max 2 CTA), image/video/
  document headers and a standalone voice-call button; list, location, Flows, products and
  carousels are not listed. Meta auto-generates templates and falls back to onboarding templates
  when no match exists. Neo sends no `category` field and defaults to Graph `v25.0`; account
  eligibility and `v25.0` support are **UNVERIFIED**. Do not treat Direct Send as available
  without an explicit qualification gate. [R25][R26][R27]
- **Fallback is caller/engine policy, not a Meta feature.** Outside the window a free-form
  message fails with an error; Meta does not replace it with text. A numbered-text fallback is
  still a service message and is blocked outside the window, so the engine must gate it by window
  state and use an approved template (or defer) when closed. Missing products/catalogue entries,
  Flow throttling/blocking, template pause and invalid media fail the send or delivery and are
  reported via API/webhook errors. OTP has a documented copy-code fallback, but none of the
  controls in this brief has a general automatic fallback. [R5][R6][R8][R14][R15]
- **Template reply format differs from free-form replies.** Free-form reply buttons/lists return
  `interactive.button_reply` / `interactive.list_reply`; template quick replies return top-level
  `type: "button"` with `button.payload` and `button.text`. Normalize both before routing. [R1][R3][R18]

## Graph API version and current provider gaps

- **Repo version:** default `v25.0` in
  `platform/neo-api/src/shared/whatsapp-provider.ts:19`; optional override
  `env.META_GRAPH_API_VERSION` (`platform/neo-api/src/shared/env.ts:111`) is accepted only as
  `vN.N` (`env.ts:695`) and passed through at `whatsapp-provider.ts:132`. Current Meta pages
  above use `v27.0` examples. Compatibility of newer shapes (interactive product carousel,
  Direct Send, newer Flow fields) with `v25.0` is **UNVERIFIED**.
- **Supported outbound shapes:** `WhatsAppInteractiveMessage` covers `button`, `list`,
  `cta_url`, `product`, `product_list`, `flow` only
  (`platform/neo-api/src/shared/whatsapp-contracts.ts:31-81`). There is no
  `location_request_message`, `carousel` or `catalog_message`, and no general media-header
  field: `headerText` only, plus a special image/video + reply-button path that injects a media
  header (`whatsapp-provider.ts:719-733`).
- **Validation gaps:** interactive validation enforces only button count 1-3, list 1-10
  sections/total rows, product list 1-30 products/10 sections and required ids; it does not
  enforce label/title/description/body caps or button-label uniqueness
  (`whatsapp-provider.ts:1066-1106`). Footer is silently truncated to 60
  (`whatsapp-provider.ts:822-824`). Flow validation requires a screen even for `data_exchange`
  (`whatsapp-provider.ts:1098-1102`), whereas Meta says to omit `flow_action_payload` for
  `data_exchange` and defaults navigate screen to `FIRST_ENTRY_SCREEN` [R7].
- **Fallthrough risk:** if a new interactive type is added to the union without a matching
  branch, `metaInteractivePayload` ends by emitting `name: "cta_url"`
  (`whatsapp-provider.ts:883-890`). Use an exhaustive switch/assertion in the presentation
  layer.
- **Inbound template quick replies are not parsed:** `MESSAGE_TYPES` omits `button`
  (`whatsapp-provider.ts:31`) and `assertMessageType` throws on unknown types
  (`whatsapp-provider.ts:429-430, 1050-1053`). Interactive `button_reply`/`list_reply`/`nfm_reply`
  are parsed (`whatsapp-provider.ts:606-612`), but a template quick-reply webhook (top-level
  `button`) would be rejected before routing. Fix before relying on template quick replies. [R18]
- No customer-service-window check was found in the provider or WhatsApp source; the caller/
  renderer must derive window state from verified inbound activity and reject free-form surfaces
  when closed.

## Open-source comparison for native WhatsApp

Existing findings already cover this ground: issue [#812](https://github.com/r-scheele/Neo/issues/812)
is the open-source coordination epic, PR [#757](https://github.com/r-scheele/Neo/pull/757) added
the dated research and adoption register, and the register says A2UI is **idea only** until a
component record exists. Reused decisions: A2UI catalog/schema pattern = idea only (#145);
Vercel AI SDK = reject as runtime; AG-UI = reject for current surfaces; SurveyJS = idea only and
not needed for WhatsApp Flows. [Local research](OPEN-SOURCE-RESEARCH.md), [adoption register](OPEN-SOURCE-ADOPTION-REGISTER.md).
No dependency, code or register change is made by this brief.

**One idea worth adopting overall:** validate every rendered interaction against a **finite,
versioned control catalog** and render it natively per channel ("data, not code"). This is A2UI's
core discipline, reinforced by JSON Forms' split between data schema and UI schema; it matches
Neo's deterministic picker and keeps callers from emitting arbitrary UI or executable payloads.

| Candidate | Licence (checked) | Relevant idea for native WhatsApp | Decision |
|---|---|---|---|
| **A2UI** | Apache-2.0 ([repo](https://github.com/a2ui-project/a2ui), [README](https://github.com/a2ui-project/a2ui)) | Schema-validated component catalog; callers emit data, host renders native widgets | **Adopt idea only**; reject framework/dependency. Its renderers target web/mobile widgets, not WhatsApp's fixed API controls. Existing decision stands |
| **Adaptive Cards** | MIT ([repo](https://github.com/microsoft/AdaptiveCards)) | Host owns rendering/capability negotiation and fallback; card JSON is not portable to WhatsApp | **Reject format/dependency**; keep host-owned rendering, which the channel adapter already is. Do not ship card JSON to Meta |
| **Vercel AI SDK generative UI** | Apache-2.0 (`LICENSE`; GitHub API reports NOASSERTION) ([repo](https://github.com/vercel/ai), [docs](https://ai-sdk.dev/docs/ai-sdk-ui/generative-user-interfaces)) | Tool results can drive typed UI parts, but here the binding is React components | **Reject**; typed tool results already exist in Neo and the deterministic renderer must not become React/SSE generative UI. No dependency |
| **AG-UI** | MIT ([repo](https://github.com/ag-ui-protocol/ag-ui)) | Typed event stream between agent and app; potential future web streaming adapter | **Reject for WhatsApp/current surfaces**; no streaming UI protocol is needed and it does not map to WhatsApp buttons/lists/Flows. Existing decision stands |
| **MCP Apps** | Apache-2.0 transition (new code/spec), MIT for unrelicensed prior contributions, docs CC-BY-4.0 ([repo](https://github.com/modelcontextprotocol/ext-apps), [SEP-1865](https://modelcontextprotocol.io/seps/1865-mcp-apps-interactive-user-interfaces-for-mcp)) | Tool declares a UI resource and a capable host renders it; capability negotiation before offering UI | **Reject**; WhatsApp cannot run HTML/iframe UI and Neo does not need MCP UI resources. At most take "host-rendered UI" as an idea already captured above |
| **JSON Forms** | MIT ([repo](https://github.com/eclipsesource/jsonforms), [docs](https://jsonforms.io/docs/)) | Separate data schema from UI schema; multiple renderer sets over one core | **Adopt schema separation idea only**; reject React/Angular/Vue renderer dependency. The deterministic picker is the WhatsApp renderer set |

No new package, code copy or upstream change is proposed. Licences are permissive (MIT/Apache-2.0),
but no code is needed for the adopted idea; if code were ever copied, preserve the relevant
licence/NOTICE and record it in the adoption register.

## Sources

Official Meta pages (all fetched text-only on 2026-12-24; `.md` URLs are the readable forms):

- [R1] Reply buttons: https://developers.facebook.com/documentation/business-messaging/whatsapp/messages/interactive-reply-buttons-messages
- [R2] Messages API reference (interactive objects): https://developers.facebook.com/documentation/business-messaging/whatsapp/reference/whatsapp-business-phone-number/message-api
- [R3] List messages: https://developers.facebook.com/documentation/business-messaging/whatsapp/messages/interactive-list-messages
- [R4] CTA URL buttons: https://developers.facebook.com/documentation/business-messaging/whatsapp/messages/interactive-cta-url-messages
- [R5] Single-product messages: https://developers.facebook.com/documentation/business-messaging/whatsapp/catalogs/single-product-messages
- [R6] Multi-product messages: https://developers.facebook.com/documentation/business-messaging/whatsapp/catalogs/multi-product-messages
- [R7] Send a Flow message: https://developers.facebook.com/documentation/business-messaging/whatsapp/flows/guides/sendingaflow
- [R8] Flow lifecycle: https://developers.facebook.com/documentation/business-messaging/whatsapp/flows/guides/lifecycle
- [R9] Flow endpoints: https://developers.facebook.com/documentation/business-messaging/whatsapp/flows/guides/implementingyourflowendpoint
- [R10] Template components: https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/components
- [R11] Location request messages: https://developers.facebook.com/documentation/business-messaging/whatsapp/messages/location-request-messages
- [R12] Media / supported media types: https://developers.facebook.com/documentation/business-messaging/whatsapp/business-phone-numbers/media
- [R13] Video messages / media limits: https://developers.facebook.com/documentation/business-messaging/whatsapp/messages/video-messages
- [R14] Service messages / customer service windows: https://developers.facebook.com/documentation/business-messaging/whatsapp/messages/send-messages
- [R15] Template fundamentals: https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/overview
- [R16] Utility templates: https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/utility-templates/utility-templates
- [R17] Per-user marketing limits: https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/marketing-templates/per-user-limits
- [R18] Template quick-reply webhook: https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/messages/button
- [R19] Media card carousel templates: https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/marketing-templates/media-card-carousel-templates
- [R20] Product card carousel templates: https://developers.facebook.com/documentation/business-messaging/whatsapp/catalogs/product-card-carousel-template-messages
- [R21] Interactive product carousel messages: https://developers.facebook.com/documentation/business-messaging/whatsapp/catalogs/interactive-product-carousel-messages
- [R22] Flows API / publishing: https://developers.facebook.com/documentation/business-messaging/whatsapp/flows/guides/flowsapi
- [R23] Flow testing: https://developers.facebook.com/documentation/business-messaging/whatsapp/flows/guides/testingdebugging
- [R24] Flow JSON actions/limits: https://developers.facebook.com/documentation/business-messaging/whatsapp/flows/guides/flowjson
- [R25] Direct Send: https://developers.facebook.com/documentation/business-messaging/whatsapp/direct-send
- [R26] Direct Send features/limits: https://developers.facebook.com/documentation/business-messaging/whatsapp/direct-send/supported-features-and-limits
- [R27] Direct Send message types: https://developers.facebook.com/documentation/business-messaging/whatsapp/direct-send/supported-message-types

Repo evidence:

- [P1] `platform/neo-api/src/shared/whatsapp-contracts.ts:31-81` (outbound interactive union)
- [P2] `platform/neo-api/src/shared/whatsapp-provider.ts:19,132,811-890,1066-1106` (Graph default, payload mapping, validation and fallthrough)
- [P3] `platform/neo-api/src/shared/whatsapp-provider.ts:31,429-430,1050-1053` (message-type assertion; template `button` webhook rejected)
- [P4] `platform/neo-api/src/shared/whatsapp-provider.ts:719-733` (media header only for image/video reply buttons)
- [P5] `platform/neo-api/src/shared/env.ts:111,695` (`META_GRAPH_API_VERSION` override and validation)

## Private Commerce routing and interaction coverage, 31 December 2026

The assistant's read-only tools and web lookup return prose. Passing that prose to
`textInputPrompt` cannot create a validated callback. The Commerce router therefore
checks the verified route, sender and workflow before planning. A claimed turn bypasses
the model. Only the owning handler may load the relevant records, ask for missing
details, offer an action or change state. The router checks the canonical participant
again inside the inbox transaction. A typed control ID is not a selection.

Enable `privateTurnsEnabled` on a local or test Commerce WhatsApp route. In staging
also require `STAGING_PRIVATE_TURNS_ENABLED`. With `STAGING_OPEN_ACCESS_ENABLED`,
any valid WhatsApp sender can use these turns without enrollment. Closed staging
still requires both sender lists. Check both modes in `private-turn.test.ts`.
Production is excluded. Staging property writes require an explicit privateHomesRoute matching both Commerce tenant and route. The read-only catalogue default cannot authorize them. Reminder delivery is
checked with the actual due time and transaction on review and confirmation. Saving a
reminder does not prove that a message can be delivered. Property watch registration is simulated only on a test route with a stored mock
WhatsApp message, a matching Meta route, a mapped Homes tenant and a positive
`propertyDeliveryAvailable` check for the verified sender. “Allow alerts” records
the watch once. STOP overrides a pending review. Local and staging chats do not
offer these alerts. From `platform/neo-api`, run
`node --import tsx --test test/private-watch-registration.test.ts` with mock
providers and a test database. The signed Karsana test publishes a matching
listing and runs the sweep directly. It expects one simulated match, no duplicate
on a fresh database connection and no further capture for a second matching
listing after STOP. It checks that no property notification was queued or sent.

| Customer intent | Expected and implemented surface | Operation and fallback | Check |
| --- | --- | --- | --- |
| Fact or web lookup | Text, no invented controls | Read-only answer or clarification | Ordinary assistant path, private-presentation.test.ts |
| Create or change a reminder | Local time and three review buttons | Tap or type Confirm reminder, Change time or Cancel. If WhatsApp rejects the buttons, Neo lists those replies for a current review or directs the sender to Show pending reminders for an expired review. Unavailable delivery is disclosed | private-turn.test.ts, interactive-reply-fallback.test.ts |
| Manage reminders | Described list, then management choices | Load own reminders and resolve current selection. Type Reminder 1 or ask again after expiry | private-turn.test.ts |
| Check activity | Text summary, no cross-domain management menu | Read current activity. Ask for reminders to manage them | activity-turn.ts |
| Find an apartment | Rent, Buy, Short stay | Continue the same search. Explain unsupported tenures | private-turn.test.ts |
| No matching home | Edit search, Nearby areas, Notify me only when enabled | Update the search or explain unavailable alerts | homes-matching.test.ts, private-turn.test.ts |
| Uncaptioned item photo | Buy and Sell buttons or typed reply | Ask for an item name or open private listing guidance. No automatic listing or photo transfer | private-turn.test.ts |
| Another shop’s cart | Text explaining that nothing was added, with a size list for supported footwear requests | Read the sender’s recent search only on an enabled private route. Tap a size or type it. Old or foreign size taps ask the sender to try again without searching the catalogue, even after private shopping is switched off. No external cart or order writes. During another pending step, ignore size taps without replacing the pending reply or searching for the control ID | outside-shop-route.test.ts |
| Orders, payments and saved requests | Existing bound controls and reviews | Keep owning workflow checks and reject stale selections | commerce-bound-choices.test.ts |

The private presenter uses the shared selector and existing limits. It preserves
workflow IDs and uses a list for descriptions. Duplicate or invalid choices fall back
to the original text. See [Meta reply buttons](https://developers.facebook.com/documentation/business-messaging/whatsapp/messages/interactive-reply-buttons-messages)
and R3 above. This path does not publish templates or Flows.

Subscribe locally to `neo.whatsapp.private-turn` for workflow and event only.
Compare eligible turns, buttons or lists prepared, fallback reasons, selections,
expired replies, cancellation and completion where reported by the handler.
These are application events, not delivery receipts or a count of unique users.
Run the named tests with the reminder, property and delivery modules installed,
mock providers and an isolated test database.

### Due reminder actions

Tap Done, Snooze 15 mins or Reschedule. To use text, type “Show my reminders”,
then select the matching number (for example, “Reminder 1”) and type the action.
For Reschedule, send the new time and type “Confirm reminder”. The signed tests
in `reminder-acceptance.test.ts` check both paths and replay all three old buttons
after each completed change. Old buttons must leave the reminder unchanged.

If WhatsApp rejects a reminder menu as unsupported, Neo sends the choices you
can type, such as “Reminder 1” and then “Pause reminder”. Neo checks the owner,
route, review and reminder versions before including any private details.
“Stop everything” still says “Nothing stopped yet” before listing reminders.
An outdated menu asks you to reopen your reminders. This fallback only applies
to conversation replies. An uncertain send or a due notification gets no second
message. Check with `interactive-reply-fallback.test.ts`.

### Photo follow-up

With image download and assistant tools available, a photo without a caption offers
Find similar, Sell this and Identify item. Only an explicit search or identification
choice can fetch the image. With web lookup enabled, Find similar can use the
same text search as a captioned photo. The search receives a product query, never
the image. Identify item has no web search tool. The prompt retains a media ID scoped to the current user,
tenant and route for at most 30 minutes of use. It expires even if another private
turn keeps the chat active. The next ordinary turn clears the reference, and account
erasure removes the chat. No image bytes are added to the prompt. Sell this follows
the private listing guidance without uploading the image. Test with
`private-photo.test.ts` and a mock media provider.

### Private sender checks

Staging property writes also require the queued Meta account and phone number ID
to match the approved current route. A sender rotation invalidates the previous
binding even if the route name stays the same. Check `private-turn.test.ts`.

With assistant tools off, “What’s my name?” gets a short text answer from the
verified participant's own active profile. An absent or unusable name gets
“I don’t know your name yet.” No other chat, recipient or contact is consulted.
Check `private-name.test.ts`.

On enabled private routes, typed football schedule questions get a text reply
before the assistant can guess a kickoff time. Neo suggests a manual reminder
only if delivery is available for that sender now. The reminder request still
checks its actual due time. Check the football case in `private-turn.test.ts`.
