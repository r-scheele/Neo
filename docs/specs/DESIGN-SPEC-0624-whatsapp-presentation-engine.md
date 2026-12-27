# DESIGN-SPEC-0624: WhatsApp presentation engine

**One-line summary:** A shared, pure, deterministic engine that turns a semantic `Interaction` (choices, actions, scope, version) into a validated WhatsApp outbound payload plus a resolvable `offer`, and resolves a later reply back to a trusted choice — decoupling channel rendering from every vertical.
**Tracking issue:** #624
**Workflow path:** `spec-implement`
**Surfaces affected:** `platform/neo-api` (new pure module + tests + docs only)
**Public-claims impact:** `none`

---

## 1. Problem and current state

Homes, Commerce, and the Neo Core programmes each need to offer WhatsApp participants a set of
choices (buttons, lists, links, Flows), accept the participant's reply, and map that reply back to a
trusted action. Today that rendering and reply-matching logic is spread across the vertical
conversation code, each copy re-deriving Meta's limits and re-implementing "which id did they tap".
There is no single, tested place that:

1. picks the right WhatsApp component for a set of choices,
2. guarantees the payload will not be rejected by Meta (button/list counts, title lengths, footer 60),
3. binds every rendered control to an opaque id with no private data,
4. resolves typed replies ("3", "the first one", an exact label) without guessing, and
5. keeps consequential/financial actions resolvable only by their own control id or an exact label.

Verified today (`whatsapp-provider.ts`): `metaInteractivePayload` (L811) + `validateInteractiveMessage`
(L1066) enforce only the structural subset — 1–3 reply buttons (L1070), 1–10 list sections and 1–10
total rows (L1079) — and the media-button path additionally enforces button title ≤ 20, button id ≤ 256,
and body ≤ 1024 (L723–725). Footer is truncated to 60 by `shortText` (L823, L1127). The remaining
Meta limits (row title 24, row description 72, row id 200, list button 20, header 60) are not enforced
in code. This spec centralises all of them and adds the missing render/resolve safety.

## 2. Scope and non-goals

### In scope

- `platform/neo-api/src/shared/presentation/` — pure functions only (no I/O, no model calls, no persistence, no migrations, no new dependencies).
- Semantic `Interaction` type and one limits source of truth.
- Component selector with decision metadata.
- Renderer to `WhatsAppOutboundMessagePayload` + a serializable `offer`, with a text delivery-failure fallback.
- Reply resolver.
- Capability presentation metadata + `deriveNextInteraction`.
- A fake appointment provider acceptance fixture driven only through the metadata + engine.
- `node:test` + `tsx` tests under `platform/neo-api/test/presentation-*.test.ts`.

### Not in this spec

- `[deferred → #624: wiring into the existing Commerce/Homes/Neo Core conversation runtimes and outbox.]`
- `[deferred → #624: durable storage of the offer record — the caller stores it in existing conversation state.]`
- Flow token minting stays with the caller; the engine only renders an already-minted token when supplied.

### Gates (external decisions, credentials, or approvals)

- None. This slice performs no provider call, message send, deployment, or commit beyond the locally authorised commit.

### Preserved behaviors

None — additive module; existing files are only extended with additive optional fields and batch inbound parsing.

## 3. Design

### 3.1 Overview and flow

```mermaid
flowchart LR
    M[capability presentation metadata] --> D[deriveNextInteraction]
    D --> I[Interaction]
    I --> S[selector]
    S --> R[renderer]
    R --> P[WhatsAppOutboundMessagePayload]
    R --> O[offer record]
    P --> V[real provider validation]
    O --> RS[reply resolver]
    RS --> C[resolved trusted choice -> confirmation service]
```

The engine is **deterministic**: every function takes `now`, `offerId`, and route capabilities as
explicit inputs so the same inputs yield the same payload and offer. Nothing in the engine writes
to storage or calls a provider.

### 3.2 Components, channels, and interfaces

All code lives under `platform/neo-api/src/shared/presentation/` (canonical domain rules never import
channel rendering, and this module itself is channel-rendering-adjacent but shared infrastructure, so
it sits beside the existing `shared/` contracts). Files:

- `limits.ts` — `WHATSAPP_PRESENTATION_LIMITS` (single source of truth).
- `interaction.ts` — types + normalisation + `PresentationValidationError`.
- `selector.ts` — `selectPresentation`.
- `renderer.ts` — `renderPresentation`.
- `resolver.ts` — `resolveOfferReply`.
- `capability-presentation.ts` — metadata types + `deriveNextInteraction`.
- `index.ts` — barrel.

Core types (summarised):

```ts
type InteractionScope = { participant: string; workspace: string; goal: string };
type InteractionChoice = {
  key: string;                  // unique within the interaction; a template quick reply's `choiceKey` matches this
  label: string;
  description?: string;
  action: { id: string; args: Readonly<Record<string, unknown>> }; // trusted, server-owned
  effect: CapabilityEffect;                                       // reuses domain-capability-contract
};
type Interaction = {
  version: string;              // subject version
  purpose: string;
  body: string;
  headerText?: string;
  footer?: string;
  choices: readonly InteractionChoice[];
  trustedLink?: { url: string; buttonText: string; showsFullResults?: boolean }; // https, never minted
  publishedFlowReference?: { flowId: string; screen: string; buttonText: string; flowAction?: "navigate" | "data_exchange" };
  scope: InteractionScope;
  expiresAt?: string;           // required whenever any choice's effect is not "read"
};
```

### 3.3 Data model and migrations

**No schema change.** The `offer` record is serializable and the caller stores it in existing
conversation state. No migration is authored.

### 3.4 Security, privacy, and trust boundaries

- **Opaque control ids, no private data:** control ids are derived as
  `${offerId}.${index}.${digest}` where `offerId` is a bounded opaque caller-supplied token and the
  digest binds the subject version and action content, so an old tap cannot map to a different action.
  Participant ids, phone numbers, amounts, and other private data never appear in a wire control id.
- **Actions come from trusted sources only:** a choice's `action.id`/`action.args` come from the
  server-side capability contract or an already-validated `Interaction`; the engine never fabricates an
  action id from provider fields.
- **Resolving never authorises:** the resolver returns the selected choice's `{ id, args, effect }`
  and a `clearOffer` flag for restricted actions; the existing confirmation service remains the only
  place that authorises and executes an action, and replay protection for effects stays with that
  service.
- **Restricted resolution (`isCapabilityAction`):** `external_communication`, `consequential` and
  `financial` choices resolve only by their own control id or an exact (trim + Unicode NFC +
  case-folded) label — never by ordinal, typed number, or partial text. Restricted choices must carry an
  expiry, and must not use a generic label (`yes`, `no`, `ok`, `okay`, `sure`, `confirm`, `cancel`,
  `y`, `yes please`, …).
- **Exact label wins; bare-number ambiguity:** an exact full-label match always wins. Otherwise a bare
  typed number is `ambiguous` when that number also appears as a standalone numeric token inside any
  choice label (on any page, e.g. `1 bedroom`) and the position would pick a different choice.
- **Expiry fails closed:** a missing/unparsable `now` or an unparsable `expiresAt` is treated as
  expired.
- **Never guess:** an ambiguous or unrecognised reply is rejected, not matched by similarity.

### 3.5 Environments, feature flags, and provider boundaries

Pure module, no flags, no provider calls, no environment branching. Route support (buttons/lists/CTA
URL/Flow) is passed in by the caller as `PresentationRouteCapabilities`. Delivery eligibility is an
authoritative input supplied by the owning programme (#515) as `DeliveryEligibility`:
`{ mode: "in_session" }` renders as today, `{ mode: "template", template: {...} }` renders a `template`
payload whose quick replies carry the offer's control ids as their payloads (each quick reply's
`choiceKey` matches a choice's `key`; its URL button carries the variable URL `suffix`, not a full URL),
and `{ mode: "blocked", reasonCode }` renders nothing and returns the reason. A Flow is emitted only when a
published-flow reference and a caller-minted token are both supplied; if the Flow was the sole way
forward and cannot be rendered, the selector returns an explicit `failed` decision rather than silently
dropping it. Only a Flow message carries a `deliveryFailureFallback` (the one place `provider-runtime`
actually sends it), and that fallback must tell the customer how to continue. A tapped control id
identifies its own offer (`offerIdFromControlId`) and is not superseded by a later conversational offer;
typed replies resolve only against the current conversational offer or the offer of the quoted message
(`quotedMessageId`, carried on inbound `button` template quick replies alongside `button.payload`).

## 4. Acceptance scenarios

1. Given 0 choices, the selector returns `text` (`platform/neo-api/test/presentation-selector.test.ts`).
2. Given 1–3 short choices with no descriptions, the selector returns `buttons`.
3. Given 4+ choices or a descriptive choice, the selector returns `list`.
4. Given 11+ list-eligible choices, the renderer emits a 10-row list whose last row is `See more`, and the resolver returns `paginate` for that id or for the typed `See more`/`more`/`next`.
5. Given an over-long label, the selector falls back to numbered text (preserving descriptions and any trusted link) and never truncates a label; duplicate labels and generic labels on restricted choices are rejected at validation.
6. Given a rendered payload, `requireMessageContent` (the real provider validation) does not throw and every limit (text 4096, ids 200/256, https, no newlines, no surrogate splits) is enforced.
7. Given an expired, foreign-scope, version-changed, superseded, or unknown-id reply, the resolver rejects.
8. Given `"3"`, `"the first one"`, and an exact label, the resolver resolves the corresponding visible choice; an exact label match always wins, and a bare number that also appears inside a label (any page) is rejected as ambiguous.
9. Given a capability action (`isCapabilityAction`), only its control id or an exact label resolves it and the result asks the caller to clear the offer; `"2"` and `"the second one"` are rejected.
10. Given the appointment fixture metadata and normalised values, the full service→location→date→time→review→confirm/cancel/reschedule loop runs with zero appointment-specific WhatsApp code, deriving the next missing field instead of hand-sequencing.

## 5. Unknowns proved

| Assumption | How checked | Result |
| --- | --- | --- |
| Meta list row title = 24, description = 72, row id = 200, list button = 20, header = 60 | Meta documentation; encoded as constants, not code-enforced in repo | Holds (documented limits; only a subset is enforced in `whatsapp-provider.ts`) |
| Button 1–3, list 1–10 rows, button id 256, button title 20, body 1024, footer 60 are the code-enforced subset | `whatsapp-provider.ts` L1066–1129 | Holds |

## 6. Architecture and contract references

- `platform/neo-api/src/shared/whatsapp-contracts.ts` — `WhatsAppOutboundMessagePayload`, `WhatsAppInteractiveMessage`, `deliveryFailureFallback`.
- `platform/neo-api/src/shared/platform/domain-capability-contract.ts` — `CapabilityEffect`, `isCapabilityAction`, `ProviderCapabilityContract` / `defineProviderCapability`.
- `platform/neo-api/src/shared/conversation-response.ts` — `GroundedResponseSurface` (context; this module is the lower-level render/resolve layer beneath it).

## 7. Alternatives considered

| Option | Rejected because |
| --- | --- |
| Keep per-vertical renderers | Duplicated limits and reply-matching, no single tested boundary. |
| Render inside the model/planner | Model output must never mint actions; deterministic rendering belongs in code. |
| Truncate labels to fit | Truncating an action label breaks exact-label resolution and is unsafe for consequential actions. |

## 8. Trade-offs

- Numbered-text fallback is plainer than native buttons, but it is the only surface that preserves full labels and deterministic reply matching when native components cannot.
- List pagination caps a page at 9 content rows + `See more` (not 10 + a separate control), slightly reducing rows-per-page in exchange for a single page size and a simple resolver.

## 9. Rollout and rollback

- **Rollout:** Single PR; no runtime change until a later slice wires the engine into a conversation runtime.
- **Rollback:** `git revert`; no external effects, no migration.

## 10. Success metrics

Not applicable (no runtime change).

## 11. Future work

- Wire into Commerce/Homes/Neo Core conversation runtimes — trigger: after this slice is reviewed -> `[deferred → #624]`.
- Durable offer storage and pagination resumption — trigger: runtime wiring -> `[deferred → #624]`.

## 12. Open questions

None.

## 13. Build plan

Single phase (pure module + fixture + tests, no migration, no adapter, no wire break).

1. Add `src/shared/presentation/{limits,interaction,selector,renderer,resolver,capability-presentation,index}.ts`.
2. Add `test/presentation-limits.test.ts`, `test/presentation-selector.test.ts`, `test/presentation-renderer.test.ts`, `test/presentation-resolver.test.ts`, `test/presentation-capability.test.ts`, `test/presentation-appointment-acceptance.test.ts` (written failing-first).
3. Add `test/presentation-appointment-fixture.ts` (acceptance fixture, provider-specific code counted).
4. Verify:
   - `cd platform/neo-api && npm run typecheck`
   - `cd platform/neo-api && node --import tsx --test --test-concurrency=1 --test-reporter=spec test/presentation-*.test.ts`
5. Commit locally on `ab/feat-0624-presentation-engine` (no push, no PR).
