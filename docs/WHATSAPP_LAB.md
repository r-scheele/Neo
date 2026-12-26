# Neo WhatsApp Lab

The Neo WhatsApp Lab is a deterministic local environment for exercising the real Commerce and separately routed Homes paths in a browser. It sends Meta-shaped, HMAC-signed inbound payloads to Neo's HTTP webhook, lets the durable inbox and worker run normally, uses the real encrypted Flow endpoint and canonical `buyer-checkout.json`, and captures outgoing messages instead of delivering them to Meta.

It is a local regression tool, not WhatsApp-client or production-provider certification.

## Run it

```bash
npm run whatsapp:lab
```

Open `http://127.0.0.1:3191`. The Neo runtime listens on `http://127.0.0.1:3190`; the browser UI is only the transport test surface.

The Lab creates and resets only a loopback PostgreSQL database named `neo_lab` (or an explicit `neo_lab_<suffix>`). It rejects every other target. It holds an exclusive, database-derived local lease before resetting, so a second Lab process cannot reset an active Lab database. Stop a running Lab before a command-line reset:

```bash
npm run whatsapp:lab:reset
```

For a local restart/resume check that preserves the existing Lab database, stop the Lab and run:

```bash
npm run whatsapp:lab:resume
```

This mode preserves only the Lab database; the in-memory renderer transcript starts fresh and is rebuilt from new activity.

Optional `NEO_LAB_DATABASE_URL`, `NEO_LAB_APP_PORT`, and `NEO_LAB_PORT` values support an isolated local copy. They must remain loopback-safe and use the Lab database name.

## Diagnostic controls

The browser toolbar is a diagnostic surface over the same Neo runtime, not a second workflow implementation. It selects either the seeded `commerce` or `homes` product, shows one product's participants and controls at a time, safely resets the validated isolated database, and filters sanitized Inspector evidence into inbound, outbound, Flow, state, lifecycle, audit, queue, or error records. Reset returns to Commerce. The Queue filter reads the actual `queues` snapshot rather than an unused singular key.

The Lab header is route-aware but uses the shared Neo web mark for both products. Its text and accent change between Neo Commerce Lab and Neo Homes Lab. Meta's separate approved provider marks remain unchanged; this local web lockup is not evidence that Meta has approved or displayed either business identity in the WhatsApp client.

It can arm one failure for the next matching real runtime action:

- `provider_timeout` raises a transport timeout, so the normal ambiguous-outcome/reconciliation boundary decides what happens next;
- `ambiguous_provider_result` exercises the same reconciliation boundary explicitly;
- `queue_retry` raises a retryable transport failure and records the durable outbox retry;
- `dead_lettered_command` returns a definitive provider rejection and records the terminal command state;
- `delivery_unavailable` makes the existing logistics quote adapter unavailable without creating a booking or order.

The Lab capture never performs a Commerce or Homes action directly. It only changes the result returned by an existing provider adapter after the normal queue/runtime reaches it. Reset pauses the local worker, waits for it to become idle, takes the Lab database lock, then reseeds the validated target; it never accepts a production, non-loopback, or non-`neo_lab*` database.

## The actual path under test

The Lab does not have a second Commerce implementation. A natural buyer message travels through the production-shaped path below; only the last network delivery is replaced.

```text
Browser input
  -> signed Meta-shaped POST /webhooks/whatsapp
  -> Meta parser and route resolution
  -> durable inbox and worker
  -> Platform + Commerce conversation runtime
  -> real outbound WhatsApp message structure
  -> capture-only Meta transport
  -> Browser UI and inspector
```

The checkout Flow follows its production encrypted endpoint:

```text
canonical buyer-checkout.json
  -> encrypted POST /webhooks/whatsapp/flows
  -> buyer-checkout runtime and response validation
  -> same canonical JSON rendered in the Lab
  -> signed Flow completion event
  -> exact Pay Now confirmation
  -> normal Paystack callback handler and seller notification
```

The other canonical assets are `address-capture.json`, `payment-method.json`, and `seller-verification.json`. They are currently compatibility or protected Flow boundaries rather than the enabled buyer-checkout route. `test:flows:local` validates every asset's versioned structure and every component the test renderer supports, so a newly used unsupported component fails loudly rather than being ignored.

## What is real in the Lab

- The existing HTTP webhook, Meta signature verification/parser, channel routing, durable inbox, worker, Platform and Commerce execution path run unchanged.
- The canonical `assets/whatsapp-flows/buyer-checkout.json` drives the test renderer. Every encrypted endpoint response is checked against the current screen schema before it is shown.
- Buyer and seller messages are separate signed inbound events. The conversation UI shows the entered text, assistant reply, interactive actions, and capture-only image previews through a display-only endpoint; the Inspector keeps its independently redacted events, sessions, lifecycle/audit events, order/payment state, and queue state.
- The seeded world has a verified `Neo Lab Footwear` seller, one published black size-42 loafer and one buyer. The Lab fixture planner only replaces the unavailable external planning model; it does not replace any Neo workflow or business action.
- The seller card exposes product-step inputs for name, category, description, price, stock, and photo. They may be sent in any order through the signed webhook. Photo review, draft review, and publication still use the actual runtime buttons and confirmation boundaries. The State inspector exposes only field completeness and photo/review state, never the entered product copy.
- Meta delivery is capture-only. Payment and logistics stay on the existing safe local adapters. The deterministic payment button sends the normal Paystack webhook route, waits for the provider command to settle, then confirms payment through the real callback worker.

The main browser path is: search `I need black loafers size 42`, select the result, open the Flow, add the item, choose checkout, supply delivery data, review in WhatsApp, tap `Pay Now`, use `Confirm latest test payment`, then have the seller review and explicitly accept the paid order. The buyer receives the updated preparation status.

The deterministic world has stable buyer and seller phone identities on separate conversations. The buyer order is delivered to the seller session after the normal payment callback, so the browser and integration suites can assert the cross-participant boundary without sending a real message. Existing Commerce fixture and persona suites cover the broader returning buyer, saved-address, pending-checkout, seller catalogue, payout, and delivery state variations.

## Regression checks

```bash
npm run test:whatsapp-lab
npm run test:e2e:whatsapp-lab
npm run test:e2e:whatsapp-lab:headed
npm run test:e2e:whatsapp-lab:debug
npm run test:flows:local
npm run test:flows:meta
```

The integration test proves duplicate receipt idempotency, the full signed buyer checkout/payment/seller-notification path, exact `Pay Now` confirmation boundary, refusal of an invalid Flow mutation, and out-of-order seller product details plus photo review. The Playwright suite additionally publishes an exact seller product, searches for and buys that same product with impatient Nigerian-English inputs, completes address/delivery/payment/review, confirms the isolated test payment, and returns the seller to the paid-order acceptance path. It also proves the separate buyer, seller-product, Homes, and diagnostic-control browser paths. CI runs the browser check in a dedicated PostgreSQL/Chromium job with no provider credentials.

Existing PostgreSQL and Flow contract tests remain the broader coverage for stale/tampered/expired Flow tokens, provider retries and confirmation-boundary recovery cases. The Lab browser tests cover scenario selection, conversation switching, the retry control, evidence filtering, and reset; focused integration tests cover the lease and durable-state consequences. The Inspector exposes errors as sanitized evidence rather than treating them as a successful demo.

Playwright uses semantic roles and minimal test IDs, waits on rendered state rather than sleeps, and saves a trace and screenshot on failure. Its browser regression is an isolated Chromium/PostgreSQL CI job. The inspection pane contains the redacted signed inbound fixture, captured outbound object, Flow exchange, session, lifecycle/audit events, queues, orders, and payments. Use the trace plus the relevant inspector entry to locate whether a failure is in the browser surface, Flow transport, runtime, persistence, or provider adapter.

The E2E command starts its own reset-on-start `neo_lab_e2e` database on local ports `4200`/`4201`; it does not reuse or mutate an interactive Lab on `3190`/`3191`.

### MCP and OAuth contract fixture

From the worktree root, run `node --test --import tsx platform/neo-api/test/fake-mcp-oauth.test.ts` with Node 24. The fixture uses an ephemeral loopback listener and separate synthetic accounts and targets. It exercises modern Streamable HTTP, the legacy handshake and optional sessions, OAuth, and failure cases without contacting an outside service.

Client integration tests can import `startFakeMcpOAuth` from `platform/neo-api/test/support/fake-mcp-oauth.ts`. Start a new instance for each test, register `t.after(fixture.close)`, and use `script` to select faults by method, target, or tool. For public HTTPS registration tests, set `advertisedOrigin` and map the approved URLs to the loopback listener in the injected test transport. Send the loopback `Host` header for those requests. Keep the production destination checks in place. For `cross-origin-redirect`, set `crossOriginRedirect` to a second fixture's loopback endpoint and assert that the second fixture received no requests.

Use the redacted `transcript()` to count requests separately from `effects()`. After a dropped, delayed, or hanging acknowledgement, use `order_status` to verify the original effect and check that the client sent only one action request. Close any open streams and wait for `pendingRequests() === 0` after aborting a request, then call `assertComplete` to catch extra requests and unused switches. The `endless-stream` fault sends 360,448 bytes of SSE comments and holds the connection open. Run PostgreSQL 17 restart and persistence checks in the consuming client or worker suite.

## Flow tooling decision

- Adopted: Playwright for the browser regression and Neo's existing Meta parser, encrypted Flow endpoint, canonical Flow assets, contract tests, and protected Meta command.
- Rejected: a third-party Flow renderer. The official [WhatsApp Flows Tools repository](https://github.com/WhatsApp/WhatsApp-Flows-Tools) provides tooling/examples, not a maintained browser renderer for Neo's dynamic endpoint contract. Adding a renderer dependency would either duplicate the contract or weaken the test boundary.
- Implemented here: a deliberately constrained WhatsApp-style local Flow preview for the component set in Neo's canonical assets. It mirrors the mobile app-bar, progress, single-column fields, choices, images, and fixed primary action while using the real current Flow data. It is not pixel-compatible proof of the official client.

`npm run test:flows:meta` is safe to include in local/CI workflows: without the required token/WABA/exact Flow ID it emits a precise `skipped` result. With credentials it delegates to the existing protected validator, which requires the exact Flow to be `DRAFT`, uploads only the canonical candidate asset, reports Meta validation errors, and does not publish. It may still fail closed if the configured target lacks Neo's required exact-target certification.

## Autonomous debugging loop

1. Run `npm run whatsapp:lab`, open the local URL, reproduce as the buyer or seller, and use the Inspector to identify the failing layer.
2. Patch the Neo runtime or canonical Flow asset—not the Lab to mask a product defect.
3. Stop the Lab, run `npm run whatsapp:lab:reset`, restart it, then repeat the same browser journey.
4. Run `npm run test:whatsapp-lab`, `npm run test:e2e:whatsapp-lab`, and the smallest relevant Flow contract tests. CI runs the browser path again on Chromium.

For Commerce product/order turns, the Lab resolves native catalogue references to the visible product title and current public product image. Internal product, variant, retailer, and order identifiers remain available only in the redacted diagnostic/binding path, never as the user-facing label.

## Certification boundary

The Lab cannot prove Meta Flow rendering on an official WhatsApp client, production templates, a deployed callback, real credentials, payment movement or courier behavior. Use the protected staging/device qualification workflow and the intentionally separate `npm run whatsapp:smoke:meta` / device qualification paths for that evidence. Real WhatsApp is required after changing Meta-visible Flow/client behavior, outbound message schema/template behavior, or a deployed webhook/credential target—not for everyday Commerce debugging.
