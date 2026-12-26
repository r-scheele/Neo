# Neo Core Open-Source Research

Research date: 2026-12-15 (UTC). This follows
[issue #173](https://github.com/r-scheele/Neo/issues/173) and the programme directive.
It is read-only research: no external framework dependency was added, no source code
was copied and no upstream service was contacted.

## Method and evidence limits

- Inspected Neo Platform Core source under `platform/neo-api/src/shared/platform/`
  and the related durable queue, goals, confirmations, replay and lifecycle modules
  at base commit `32286c271e70001e6b0005c838c2aaf90cce5db6`.
- Two read-only research agents inspected current upstream repositories using shallow
  clones and/or pinned raw source and official documentation. Their returned findings
  are reconciled below; every headline commit was cross-checked through the GitHub API
  where available.
- Licences were checked from each repository's `LICENSE` file (GitHub API or raw file).
  `Vercel AI SDK` and `Hermes Agent` have GitHub `NOASSERTION` detection because of
  licence-file recognition, but their `LICENSE` files contain Apache-2.0 and MIT text
  respectively.
- One inspected Hermes Agent commit reported by the research clone (`2959d4c`) no
  longer resolved through the GitHub API at verification time; current
  `NousResearch/hermes-agent` `main` was `ba3cda9` on 2026-12-15. Treat the exact
  inspected Hermes file-level lines as research notes rather than a permanently
  retrievable immutable source.
- No live model/provider call, production mutation, payment, message or deployment
  was performed.

## Source table

| Project | Official repository | Licence | Inspected Commit / Version | Decision |
|---|---|---|---|---|
| OpenClaw | [openclaw/openclaw](https://github.com/openclaw/openclaw) | MIT | `bb784a2` · v2026.12.11 | Retain Neo; borrow bounded memory/compaction and skill-packaging ideas only |
| Letta | [letta-ai/letta](https://github.com/letta-ai/letta) | Apache-2.0 | `8816d3a` (V1 source moved to archive); current work continues in `letta-ai/letta-code` @ `13eea2d` v0.34.101 | Retain Neo; no memory runtime dependency |
| Letta Agent SDK | [letta-ai/letta-agent-sdk](https://github.com/letta-ai/letta-agent-sdk) | Apache-2.0 | `7eb0aee` · v0.8.96 | Retain Neo; inspect memory/procedure ideas only |
| Hermes Agent | [NousResearch/hermes-agent](https://github.com/NousResearch/hermes-agent) | MIT (LICENSE file; API detection NOASSERTION) | Research inspected `2959d4c`; current `main` `ba3cda9` on 2026-12-15 | Retain Neo security/approval gates; borrow scheduled missed-run/retry and quota ideas as reference |
| NanoClaw | [nanocoai/nanoclaw](https://github.com/nanocoai/nanoclaw) | MIT | `b407698` · v2026.11.0 | Retain Neo; no container/agent runtime adoption |
| nanobot | [HKUDS/nanobot](https://github.com/HKUDS/nanobot) | MIT | `09f47c5` · v0.5.1 | Retain Neo; borrow usage/cost and graph/context patterns as ideas only |
| Google A2UI | [a2ui-project/a2ui](https://github.com/a2ui-project/a2ui) (`google/A2UI` redirects here) | Apache-2.0 | `3ffa7d4` · protocol v1.0 | Reuse the validated component-catalog/JSON-Schema pattern conditionally for the controlled component registry; no current dependency |
| Vercel AI SDK | [vercel/ai](https://github.com/vercel/ai) | Apache-2.0 (LICENSE file; API detection NOASSERTION) | `a3cec8f` · v7.1.5 | Retain Neo Platform Core; no framework adoption |
| Temporal | [temporalio/temporal](https://github.com/temporalio/temporal) | MIT | `e9b03a9` · ~v1.32.3 | Retain Neo durable queue/leases; reject external workflow service |
| LangGraph | [langchain-ai/langgraph](https://github.com/langchain-ai/langgraph) | MIT | `c129de8` · v1.3.3 | Retain Neo orchestration/confirmation; reject graph-runtime dependency |
| Stagehand | [browserbase/stagehand](https://github.com/browserbase/stagehand) | MIT | `8ce4654` · v4.0.0 | Conditional candidate for isolated browser/computer execution; evaluate under #171, no dependency yet |
| Restate (adjacent) | [restatedev/restate](https://github.com/restatedev/restate) | BUSL-1.1 | `main` at research date | Reject: duplicates durable execution and is not OSI open source |
| Inngest (adjacent) | [inngest/inngest](https://github.com/inngest/inngest) | SSPL-1.0 (future Apache-2.0 conversion) | `main` at research date | Reject: network copyleft/operational dependency |
| Mem0 / Zep (adjacent) | [mem0ai/mem0](https://github.com/mem0ai/mem0) · [getzep/zep](https://github.com/getzep/zep) | Apache-2.0 | `main` at research date | Reject as dependency; inspect extraction ideas only |
| CopilotKit / AG-UI (adjacent) | [CopilotKit/CopilotKit](https://github.com/CopilotKit/CopilotKit) · [ag-ui-protocol/ag-ui](https://github.com/ag-ui-protocol/ag-ui) | MIT | `main` at research date | Reject for current surfaces; optional future streaming adapter only |

Permissive MIT/Apache-2.0 code can be reused with notice/licence preservation and
Apache NOTICE handling. No copyleft dependency is needed for any recommended action.
No source code was ported in this milestone.

## Pattern comparison and decisions

The evidence from both research streams agrees with the existing Neo architecture:
Neo's safety, replay, confirmation, idempotency and typed-tool guarantees are stronger
than the general-purpose alternatives. Existing Neo Platform Core modules include
typed tool compilation and dependency checks in
[`domain-tools.ts`](../../platform/neo-api/src/shared/platform/domain-tools.ts),
runtime dispatch in
[`domain-runtime.ts`](../../platform/neo-api/src/shared/platform/domain-runtime.ts),
goal/workflow lifecycle in
[`domain-workflow.ts`](../../platform/neo-api/src/shared/platform/domain-workflow.ts),
and durable queue/lease/reconciliation in
[`durable-queue.ts`](../../platform/neo-api/src/shared/durable-queue.ts).

| Pattern | Upstream evidence inspected | Neo current position | Decision / programme mapping |
|---|---|---|---|
| Persistent agent identity | Letta Agent SDK own identity across conversations/models; OpenClaw agent auth; LangGraph bare `thread_id` | Canonical participant plus tenant/domain/actor/subject/session/version bindings | Retain Neo; workspace ownership extends in #134/#135, canonical identity in #88 |
| Durable goals/tasks | Hermes cron job persistence/missed runs; nanobot goal runtime; LangGraph checkpointer | Durable goals, checkpoints, shadow memory, workflow lifecycle | Retain Neo; add missed-run reconciliation with durable schedule in #146/#95/#174 |
| Long-term memory and consolidation | OpenClaw memory files/compaction; Letta memory blocks; nanobot context graph | Conversation goals/constraints/references exist; explicit compaction and consented long-term profile memory gap | Implement independently with replay-safe journal #174 and consented profile memory #177; reject memory framework dependency |
| Persistent task execution | Temporal event history/replay; Hermes claim/lease jobs; nanobot cron service | Durable inbox/outbox + worker leases/retries/reconciliation | Retain Neo; reject Temporal/Restate/Inngest |
| Scheduled wake-ups | Hermes scheduler claim/fire fence; OpenClaw cron active hours; Letta cron lease; nanobot cron service; Temporal Schedules | Ad-hoc scheduled notifications and scanners; no general typed scheduler contract | Reuse/extend #95 and #146 with versioned schedule contract, missed-run recovery and lease/fire fence; no new scheduler framework |
| Event-driven resumption | Temporal signals; nanobot channels/outbox; Hermes cron inbox | Verified inbox events drive durable turns; interruption/resume contract | Retain Neo |
| Tool discovery / skill registration | Neo versioned typed tool graph vs OpenClaw skill discovery/lifecycle and Letta `SKILL.md` | Typed registered tools with dependency, authorization, confirmation and idempotency metadata | Retain Neo; add reusable procedure registry #176 |
| Reusable procedures | OpenClaw skills; Letta skill loading/memory block | No first-class versioned procedure record independent of domain tools | Implement declaratively through existing tool contract in #176; no new code execution surface |
| Context compression | OpenClaw compaction watchdog/bounded context; nanobot prompt assembly | No explicit bounded compaction/journal | Implement replay-safe context consolidation in #174 |
| Multi-step planning | Vercel AI SDK agent loop/tool choice; LangGraph graphs; Neo deterministic planner/policy | Structured planner + deterministic policy + typed tool graph | Retain Neo; reject LangGraph/AI SDK as runtime |
| Background execution | OpenClaw daemon; Letta headless; Neo `web`/`worker` process roles | PostgreSQL worker/inbox/outbox | Retain Neo |
| Bounded autonomy | Hermes shared approval gates/threat patterns; AI SDK tool approvals | Authorization -> confirmation -> idempotency -> effect -> fact | Retain Neo; #171 computer use uses the same backend gates and explicit task scope |
| Recovery after interruption | Temporal replay; LangGraph checkpoints; Hermes missed runs; Neo replay/interruption/dead-letter | Strong replay isolation and resumable goals | Retain Neo; extend scheduled-action recovery in #146/#95 |
| Human intervention | Hermes human wait/approval; LangGraph interrupts; Neo digest-bound confirmations/pending actions | Existing confirmations and HITL foundations | Retain Neo; extend operator intervention in #112 and browser takeover in #171 |
| Browser / computer use | Hermes CDP/browser session; OpenClaw computer tools; Letta computers; NanoClaw containers; Stagehand `observe`/`act`/`extract` + cache/self-heal | No production browser automation | Implement only in isolated authorised #171; evaluate Stagehand as a conditional dependency behind registered tools; no paid infrastructure now |
| Dynamic interface generation | A2UI finite component catalog + JSON Schema ("data, not code"); OpenClaw boards; Hermes cards | Fixed WhatsApp Flows + hand-built server-rendered pages | Adopt A2UI-style validated catalog/JSON-Schema pattern in Neo's controlled component registry #145; no arbitrary HTML/JS and no dependency yet |
| Cross-channel continuity | Hermes/OpenClaw gateways; Letta/nanobot channels; AG-UI streaming events | Existing route registry, domains, queues and persistence across Commerce/Homes/WhatsApp/web/mobile | Retain Neo; add channels only through `channel-routing`; AG-UI only if a streaming web surface is later required |
| Cost control | nanobot usage store; OpenClaw model picker; Hermes quota hold; Stagehand cache; Neo usage/quality telemetry and provider ceilings | Cost telemetry exists; no per-goal/per-turn budget enforcement | Retain telemetry; enforce explicit budget/fallback/telemetry in #175; align #98/#166 |
| Persistent profile memory | Letta memory/Mem0/Zep extraction | No consented purpose-bound profile memory | Implement #177 with consent/provenance/correction/deletion; no framework dependency |

## Adopt / reject conclusions

- **Retain Neo** for conversation execution, identity binding, typed tools, goal and
  workflow lifecycle, confirmations, idempotency, replay, durable queues, event
  resumption, grounded responses, telemetry, human intervention and privacy controls.
- **Implement independently, with idea-level borrowing** for bounded context
  consolidation (#174), explicit model-cost budgets (#175), reusable procedure registry
  (#176) and consented long-term profile memory (#177).
- **Reuse existing programme issues** for typed scheduled actions/wake-ups (#95/#146),
  dynamic interfaces (#145), cost/routing observability (#98), platform billing (#166),
  human intervention (#112) and browser/computer execution (#171).
- **Conditional candidate only:** A2UI catalog/schema pattern for the controlled
  component registry (#145); Stagehand for browser execution (#171) if a real product
  need and isolated sandbox are approved. Neither is installed or required now.
- **Reject as dependencies:** OpenClaw, Letta/Letta Agent SDK, Hermes Agent, NanoClaw,
  nanobot, LangGraph, Vercel AI SDK, Temporal, Restate, Inngest, Mem0 and Zep. They
  either replace working Neo guarantees, add an external service/runtime, weaken
  safety semantics or add licensing/operational cost without a validated gap.
- **Reject unrestricted code/UI generation:** A2UI's data-not-code principle supports
  Neo's existing rule that models select from a vetted schema/registry rather than
  emit executable code.

## Resulting issues

Created from verified gaps:
[#174](https://github.com/r-scheele/Neo/issues/174) bounded context consolidation,
[#175](https://github.com/r-scheele/Neo/issues/175) per-goal/turn model cost budgets,
[#176](https://github.com/r-scheele/Neo/issues/176) versioned reusable procedure
registry, [#177](https://github.com/r-scheele/Neo/issues/177) consented long-term
profile memory. Existing issues updated/reused by mapping: #95, #98, #112, #145, #146,
#166, #171.

No new external dependency was introduced by this research.

## Delta: 2026-12-22

This section extends the research above for the work now being built: durable tasks,
the provider registry, MCP, web reads and document handling. The earlier conclusion
still holds: keep Neo's PostgreSQL queue, confirmations and typed tools.

**Nothing below has been adopted. No code was copied and no dependency was added.**
Commits, licences and attribution duties for every project are in the
[adoption register](OPEN-SOURCE-ADOPTION-REGISTER.md).

### How this was checked

- Third-party source was read at pinned commits. Nothing from it was installed, built or run.
- Licences were read from each repository's own licence files.
- Neo references are to `programme/neo-core` at `6f107a58`.
- "None found" means not in the files cited, not that a whole codebase was searched.
- Hosted terms, ClamAV memory figures and Survey Creator licensing came from vendor
  pages on 2026-12-22. They are not legal advice.
- No runtime memory, speed or accuracy was measured.

### Decisions at a glance

| Area | Decision |
|---|---|
| Durable tasks and schedules (#496, #497, #522) | Keep Neo's inbox/outbox; add no scheduler. Adapt ideas from pg-boss and DBOS |
| Outbound requests (#278, #500) | Build one shared guard first; port the one in the MCP TypeScript SDK |
| MCP client (#278) | Adopt the official client, pinned, behind a guard that refuses every redirect; no automatic resend of consequential calls |
| Provider manifest (#500) | Write Neo's own; take ideas from Activepieces and no code from Nango |
| OpenAPI import (#536) | Adopt `@seriousme/openapi-schema-validator`, given parsed objects only |
| Mapping (#537) | Write a small closed set of operations; add no expression language |
| Public web reads (#632, #693) | Conditional: no live call until #694 confirms commercial use of the hosted service. Then call its HTTP API through Neo's guarded client (#758), not the SDK. Do not self-host the AGPL server |
| Browser execution (#171) | Playwright, isolated from the API. Avoid Skyvern; do not adopt Browser Use or Steel now |
| Malware scanning (#643, #512) | ClamAV daemon as a separate service, if about 4 GiB of memory is available |
| OCR and extraction (#642) | Tesseract as the local baseline; add nothing heavier until fixtures show a need |

### Problems found in Neo

These came up while comparing code. None is fixed here.

1. **Remote product images in buyer checkout Flows cannot load on Node 24.**
   `whatsapp/neo-commerce/src/buyer-checkout-flow-image.ts:50` supplies a `lookup`
   hook that always returns one address. Node 24 calls the hook with `all: true` and
   expects an array. The same callback shape failed on Node 24.16.0 with
   `ERR_INVALID_IP_ADDRESS`; a hook honouring `options.all` connected. Lines 24-26
   catch the error and return the placeholder. This was reproduced with the callback
   alone, not with the whole function over HTTPS.
2. **The same file's private-address check allows what it does not recognise**
   (101-113), including NAT64, carrier NAT, multicast and most of `fe80::/10`. A host
   allowlist (42) limits the exposure. Do not reuse this check for #278 or #500.
3. **On the generic outbox path, a new command type is not protected by its lease unless
   it is added in two places** in `platform/neo-api/src/shared/durable-queue.ts`:
   `usesFencedOutboxClaim` (623-626) and the claim SQL (282-283). Otherwise a stale worker
   can settle a newer worker's claim. Scheduled actions (`neo_scheduled_action`) do not
   have this problem: they use a separate path that renews the claim before and after the
   work (659-704). #522 should first choose which path its commands use.
4. **A dead-lettered command can block later commands on the same aggregate**
   (`durable-queue.ts:268-276`). While the row is `dead_letter`, it blocks unless its
   `reconciliation_status` is `failed` or the later command is a `whatsapp_send`. A
   `reconciling` row blocks every later command. The claim looks only at the earlier row's
   **current state**, so the block can lift and return. Ways out of a dead-letter block
   include:
   - **Reconciled as failed.** The row stays `dead_letter` but no longer blocks. The row
     must be `reconciling` when this is recorded (772, 804-808).
   - **Verified late success.** The row moves to `completed`. From `dead_letter` this exists
     only for programme messages (`neo_application_message`), and needs matching local
     delivery evidence (771-783, 796-803). A `reconciling` row can also complete
     on verified success; payouts and refunds have their own flows (769-770).
   - **Operator replay.** The row returns to `pending`, due now, and runs again (727-754).
     Successful completion releases the queue. Payouts, refunds, programme messages and
     scheduled actions refuse this route, as do some registration messages.

   Replay does not guarantee that later work waits for it. If the replayed command is
   deferred, it becomes `pending` with a future time (485-493), and later commands can pass
   it (273). A transient failure sets `retry` instead (451, 464), which still blocks. If the
   replay ends in another unresolved dead letter, it blocks again.

### 1. Durable tasks and schedules

| Project | Take | Leave |
|---|---|---|
| pg-boss | Move the schedule cursor and create the job in one compare-and-set (`src/plans.ts:3796-3906`); settle only while the claim's attempt number still matches (`3318-3348`). A caller that omits the attempt number is matched by ID alone, so Neo must always require its claim token | The library: it duplicates Neo's queue |
| DBOS | Check the ownership token inside the write that records a step (`src/system_database.ts:6981-7003`); store the step name and stop if it differs on resume (`src/system_database.ts:7134-7138`, raising the error in `src/error.ts:115-126`) | The runtime and its own schema |
| Graphile Worker | Edit a job only while it is unlocked (`sql/000020.sql:167-189`) | UTC-only cron; completion without an owner check |
| Hatchet | The ranking technique only: it ranks slots by concurrency key inside one tenant and strategy (`pkg/repository/sqlcv1/concurrency.sql:597-607`). It does not show fairness between tenants | The service; its cron sends have no repeat-safe key |
| Trigger.dev | Nothing | Its schedule engine needs Redis |

Rules for Neo:

- Make `(schedule, revision, due time)` unique. Write the occurrence and its outbox row
  in one transaction. Check the revision again when the wake is dispatched.
- Check the lease owner and the task revision in the same statement or transaction as
  the write. This protects the database only: record an effect intent before any
  provider call and reconcile unknown results.
- **Neo proposal, not an upstream finding:** rank due work per tenant before `LIMIT`, so one
  tenant cannot fill the queue. Test it with two tenants, one with a large backlog.
- After downtime, send one wake for the latest missed time and report how many were
  missed. Never replay them all.
- When clocks go forward past a scheduled time, fire at the first valid moment after
  it. When a time happens twice, fire once, at the earlier one. The projects disagree
  here, so record this product choice in the #497 specification.
- Compute the next run from the stored wall-clock rule, never by adding 24 hours.

### 2. Provider registry, MCP and OpenAPI

**Outbound guard.** The MCP client contains no private-address check that we found, and
it can fetch a URL named by the remote server. `packages/client/src/client/auth.ts:1660-1672`
reads the URL and `1688-1696, 1728-1732` fetch it. The same repository's server package has a good guard
(`packages/server/src/ext/events/specialAddresses.ts:61-105`, `node.ts:66-157`). It
resolves all addresses, refuses if any is special, pins the connection and caps size and
time, but returns redirect responses instead of refusing them. Composio's guard adds Azure's
`168.63.129.16`, which looks public, and the old site-local range `fec0::/10`
(`ts/packages/core/src/utils/ssrfGuard.node.ts:168, 273`). Neo should allow HTTPS to
exact approved hosts only and follow no redirects.

**MCP client.** Version 2.6.0 brings eight direct dependencies. The two sets of
requirements below apply to the Streamable HTTP client at the pinned commit. Paths are
under `packages/client/src/client/`.

*Redirects.* `requestInit.redirect: "error"` is not enough. It covers only the POST, GET and
DELETE requests to the MCP server; under the default policy OAuth requests ignore it
(`streamableHttp.ts:198-201`). For those, the SDK asks the supplied `fetch` for a manual
redirect and then follows same-origin redirects itself. A guard that merely returns the
3xx response would therefore still be redirected.

| ID | Requirement for #278 and #758 | Test |
|---|---|---|
| MCP-R1 | The guarded `fetch` ignores the caller's `redirect` value and **throws** on 301, 302, 303, 307 and 308. It never returns the response | Call it with `redirect` unset, `"follow"` and `"manual"`: each throws and the target gets no request |
| MCP-R2 | Pass the guard as the transport's `fetch`, and set `requestInit.redirect: "error"` as a second barrier. Never set `redirectPolicy: "follow"` | Redirect the server POST, GET stream and DELETE, to the same and another origin: the target gets no request |
| MCP-R3 | OAuth runs outside the tool call (see MCP-S1), so MCP-R2 does not cover it. One Neo OAuth module makes every OAuth request and passes the guard explicitly to each helper, as listed below | See "Testing OAuth redirects" |
| MCP-R4 | Any request an auth provider makes with its own `fetch` also uses the guard. The SDK's redirect option does not reach these (`streamableHttp.ts:213-214`) | For each provider Neo ships, apply the same four checks as for OAuth |

*Wiring the guard into OAuth.* Each SDK helper uses the global `fetch` unless given another.
Neo must pass the guard in these places (`auth.ts`):

| Step | Helper | Where the guard goes |
|---|---|---|
| Protected-resource discovery | `discoverOAuthProtectedResourceMetadata` (1688) | Third argument |
| Authorization-server discovery | `discoverAuthorizationServerMetadata` (1957) | `fetchFn` option |
| Client registration | `registerClient` (2586) | `fetchFn` option |
| Code exchange | `exchangeAuthorization` (2345) | `fetchFn` option |
| Refresh | `refreshAuthorization` (2408) | `fetchFn` option |
| Other grants, if used | `fetchToken` (2484) | `fetchFn` option |

- Call these helpers directly. Do not use `auth()` or `discoverOAuthServerInfo()`: both hide
  some guard errors. They ignore a failed resource discovery unless it is a `TypeError`
  (1212-1227, 2086-2103), and `auth()` turns a failed refresh into a new authorisation
  request (1444-1460). The #758 guard's error is not a `TypeError`.
- Calling the helpers directly skips work `auth()` does. Neo must check and store the issuer
  itself and apply the SDK's metadata defaults with `resolveClientMetadata` (2612-2614).
- Give the guard its own approved host list for the authorization server. A host named by
  the MCP server is not approved until Neo's configuration says so.
- Any guard refusal ends the OAuth attempt. No step may fall back to another address.

*Testing OAuth redirects.* Test each row in the table through Neo's OAuth module, not by
calling the guard alone. Answer the first request with a 307 to the **same origin**, which
the SDK alone would follow, and then repeat with another origin. Check all four:

1. The original endpoint received exactly one request, so the step really ran.
2. The redirect target received none.
3. The guard recorded a redirect refusal, so the SDK's own rule did not hide missing wiring.
4. Neo's OAuth step failed, saved no token or registration and started no new authorisation.

Also replace the global `fetch` with one that throws, so any missed wiring fails. Apply the
same checks to the transport in MCP-R2 and to providers in MCP-R4.

*Resending.* The client has **five** ways to send a tool call again besides redirects. All
must be closed for consequential calls.

| ID | What resends | Requirement for #278 | Test: exactly one tool-call POST |
|---|---|---|---|
| MCP-S1 | A 401 (`streamableHttp.ts:1080-1104`) | Supply only a token callback, with no `onUnauthorized`. Do not pass an `OAuthClientProvider`, which the transport adapts into one that can retry | Server answers 401; the call fails closed |
| MCP-S2 | A 403 `insufficient_scope` (`1120-1131`, on by default at `409`) | Set `onInsufficientScope: "throw"` | Server answers 403 with a valid `WWW-Authenticate` challenge; no authorisation starts |
| MCP-S4 | An `input_required` result. By default the client answers it through registered handlers and sends the call again, up to 10 rounds (`client.ts:269-292`; defaults in `core-internal/src/shared/inputRequiredDriver.ts:30-36`) | Set `inputRequired: { autoFulfill: false }` on the client **and** pass `allowInputRequired: true` on each call. The first alone only throws `UnsupportedResultType` (`client.ts:817-831`), so Neo never sees the questions. The second returns them to Neo (`core-internal/src/shared/protocol.ts:155-168, 1685-1691`); wrap the schema with `withInputRequired()` if the call passes its own. Neo asks the customer, then sends `inputResponses` and `requestState` as a new, confirmed attempt | Server answers with a valid `input_required` result and a handler is registered. Neo receives the input requests, the handler is not called, and no further POST arrives until the customer confirms a new attempt |
| MCP-S5 | A header mismatch error. The client reloads the tool list and calls again (`client.ts:2679-2722`) | Pass the approved, stored definition as `toolDefinition` on every call. That turns this path off (2691) and prevents use of an unreviewed definition | Server answers with that exact protocol error; no tool list is fetched during the call |
| MCP-S6 | A DPoP nonce challenge (`middleware.ts:149-185`) | Do not use the SDK's DPoP wrappers for these calls. If a provider requires DPoP, stop and design it separately | Server answers 401 with a DPoP `use_dpop_nonce` challenge and a `DPoP-Nonce` header; the call fails closed |

**MCP-S3:** refresh or widen authorisation outside the call. A new attempt needs Neo's normal
idempotency and confirmation checks. Test that no POST follows any failure above until Neo
starts a new attempt.

In each test, finish connection setup first and count only POSTs carrying the tool call.
MCP-S4 and MCP-S5 apply to protocol `2026-07-28` connections. Stream reconnection is a
separate setting (default two retries, `streamableHttp.ts:52-57`): set it to zero for these
calls, but do not count it as covering anything above.

Neo must also:

- always store the credential issuer and refuse plain-HTTP token endpoints in production;
- treat tool annotations as untrusted, and disable a tool whose definition changes until reviewed;
- never import the `stdio` entry point.

**Manifest.** Activepieces classes each action as `READ`, `SEARCH`, `WRITE` or
`DESTRUCTIVE`, and an unclassified action is not treated as read-only
(`packages/pieces/framework/src/lib/piece-metadata.ts:61-67`). Neo should go further and
refuse to publish it. Nango shows what a declarative manifest can grow into: script
hooks, a switch to allow unverified HTTPS, and `${...}` inside hosts
(`packages/types/lib/providers/provider.ts:93-110`). Neo's manifest should hold literal
hosts, credential references and immutable revisions, and no scripts, templates or
expressions.

**Credentials.** Open them only inside the guarded sender. Use authenticated encryption
bound to tenant and connection. Activepieces uses AES-256-CBC with no integrity check
(`packages/server/api/src/app/helper/encryption.ts:14`); do not copy that.

**OpenAPI.** `@seriousme/openapi-schema-validator` supports 3.0, 3.1 and 3.2
(`index.js:18`) and resolves only references inside the document. Give it a copy of a
parsed object, never a string: it treats a one-line string as a file path and reads that
file (`index.js:90-101`). `swagger-parser` lacks 3.2 and fetches external references by
default. `@scalar/openapi-validator` is the fallback; it is pre-1.0.

**Mapping.** Allow only select, rename, safe cast, date, money, default and one bounded
list. Use JSON Pointer, not JSONPath or JSONata. Refuse `__proto__` and similar keys,
hold money as integer minor units, and validate the result against its schema.

### 3. Web reads and browser execution

**Firecrawl (#632, #693).** The server is AGPL-3.0. The JavaScript SDK is MIT
(`apps/js-sdk/firecrawl/LICENSE`).

- Self-hosting is a poor fit. The sample stack caps the API at 8 GB and the browser
  service at 4 GB, beside Redis, RabbitMQ, PostgreSQL and FoundationDB
  (`docker-compose.yaml`). Changing it and offering it over a network also brings
  source-sharing duties.
- For the hosted service, the SDK licence is not permission to use the service. The
  terms dated 2026-10-07 prohibit commercial use "except as expressly authorized"
  (5.d.1) and grant a broad licence over content posted to the service (8.d).
  **#694 should obtain written confirmation covering Neo's commercial use before any
  live call.** Send no customer data.
- **Do not use the SDK for live calls at this version. Call the HTTP API through the #758
  client instead.** The SDK can repeat a POST in three ways, and the third cannot be turned
  off:
  - After a 502, up to three attempts (`src/v2/utils/httpClient.ts:46, 91-137`).
    `maxRetries: 1` stops this.
  - When the service says processing continues, up to five more times or 20 minutes
    (`src/v2/methods/scrape.ts:62-75, 119-150`). `autoResume: false` stops this.
  - On a redirect. The SDK creates its Axios client without a redirect setting
    (`httpClient.ts:49-60`), and Axios 1.22.0 then follows redirects
    (`lib/adapters/http.js:1251-1327`). A 307 or 308 repeats the POST inside one attempt.
- Axios can refuse redirects with `maxRedirects: 0`, but the SDK gives no supported way to
  set it: the option is not in `FirecrawlClientOptions` (`src/v2/client.ts:131-148`) and the
  Axios instance is private (`httpClient.ts:36`). Changing Axios's global defaults or
  reaching into the private field would be fragile, so neither is recommended.
- **FC-1:** the direct adapter sends one POST per call and never retries by itself. Test
  **exactly one POST** in total after each of: a same-origin 307, a cross-origin 308, a 502, a
  "processing continues" response and a connection dropped after the POST is accepted. The redirect target gets no
  request or API key. After an unclear result, reconcile before starting another paid job.
- Reconsider the SDK only if a later version lets Neo supply its own HTTP client or refuse
  redirects, and it passes FC-1.
- Set `maxAge` and `storeInCache` explicitly and store the observation time, so an old
  cached price is never shown as current. Vendor documentation says zero data retention
  is an Enterprise option.
- Never set `skipTlsVerification` or a stealth proxy, and do not use a fallback to get
  round a site that refused access.

The direct adapter also avoids adding `axios`, `zod`, `zod-to-json-schema` and a nested
`firecrawl` package. Its cost is that Neo must maintain the request and response types it uses.

**Browser execution (#171).** Neo has a fixture-only runtime
(`platform/neo-api/src/neo-core/browser-runtime.ts`) and already uses Playwright in tests.

| Project | Finding | Decision |
|---|---|---|
| Playwright | Apache-2.0. Its Docker image runs as root by default with Chromium's sandbox off, and is "not recommended" for untrusted sites (`docs/src/docker.md:15, 38`). A separate user and seccomp profile are advised (62-80) | Preferred driver |
| Browser Use | MIT, Python 3.11 or later. The model writes and runs Python. Its README calls domain rules "a guard for an aligned model, not a sandbox" (line 280) | Avoid as runtime |
| Steel | Apache-2.0. Its API has no authentication and can navigate anywhere (`SECURITY.md`) | Avoid for now; possible later as an isolated worker |
| Skyvern | AGPL-3.0, Python, telemetry on by default (`README.md:588-590`) | Avoid |
| Stagehand | Assessed on 2026-12-15 | No recommendation until its retry and self-healing behaviour is read against BR-1 below |

Run the browser outside the API process, as a non-root user, and set `chromiumSandbox: true`
(it is off by default, `docs/src/api/params.md`). Give it
no database access or provider secrets. Enforce allowed hosts **at the network**, because
page scripts, frames and images also make requests. Keep submission behind Neo's
confirmation, and never replay a submit automatically.

**BR-1: one submit per confirmation.** A browser follows redirects itself, and a 307 or 308
repeats a form POST. Playwright's `page.route` handler sees only the first address
(`docs/src/api/class-page.md:3799`), so route rules alone cannot stop the second.

- Intercept the confirmed submit and send it once with `route.fetch`, using
  `maxRedirects: 0` and `maxRetries: 0`. The default is to follow 20 redirects. With `0`,
  Playwright returns the redirect response to Neo instead of following it
  (`class-route.md:516-517`; `packages/playwright-core/src/server/fetch.ts:231-232, 455`).
- Do not set `httpCredentials` on that browser context. With them, a Basic 401 makes
  `route.fetch` send the POST again (`fetch.ts:515-524`).
- After `route.fetch` has sent the POST, never call `route.continue` or `route.fallback`,
  even on an error: either could send it again. Finish the route according to the response:

  | Response | What Neo does |
  |---|---|
  | Not a redirect | Pass it to the page with `route.fulfill` |
  | 303 | Resolve `Location` and check it against the approved result pages. Abort the route either way. If it matches, open that address with a new GET, under the rule below. If it is missing, invalid or not approved, open nothing; the result is unclear and a person checks it |
  | 307, 308 or any other redirect | Abort the route. Do not pass the redirect to the page. The result is unclear; a person checks it |
  | Error or dropped connection | Abort the route. The result is unclear; a person checks it |

- The new GET must not follow redirects either: an approved page could redirect to one that
  is not approved. Intercept that GET too and send it with `route.fetch`, using
  `maxRedirects: 0` and `maxRetries: 0`. Pass a non-redirect response to the page with
  `route.fulfill`. On any redirect, abort the route and open nothing more; the result is
  unclear and a person checks it.
- Set `serviceWorkers: "block"`, because service workers can bypass interception
  (`class-page.md:3803`).
- Do not use Playwright's separate request API for submits; it also follows redirects.
- Test all of these against a local server, each with exactly one POST:
  - a normal 303: one GET reaches the approved result page, and the browser shows its
    expected content;
  - a 303 to an address that is not approved: no request reaches it;
  - a 303 to an approved page that redirects again to an unapproved page on the same host:
    one GET reaches the approved page, no request reaches the unapproved page, and the
    result is unclear;
  - a same-origin 307 and a cross-origin 308: no request reaches either target;
  - a Basic 401, and a connection dropped after the server has accepted the POST.

This design comes from reading the source. It has not been tried in Neo or run here,
including the 303 step. Until the test passes, a person must make consequential submits.

**Other clients checked for the same problem**

| Component | Can it repeat or redirect a consequential request? |
|---|---|
| MCP client | Yes: redirects and five resend paths. See MCP-R1 to R4 and MCP-S1 to S6 |
| Firecrawl SDK | Yes: three ways, one with no supported switch. See FC-1 |
| Playwright | Yes: browser redirects. See BR-1 |
| OpenAPI validator | No network use when given a parsed object |
| ClamAV daemon | Repeating a scan has no outside effect; `INSTREAM` over a private socket is not HTTP |
| Tesseract | Local program; no request to repeat |
| Scalar, Docling, PaddleOCR, SurveyJS, OpenTelemetry, promptfoo, Stagehand | Resending was outside this review. This does not change their decisions in the register; check before any of them handles a consequential or paid request |

**CL-1, for every future client:** test the full production caller of each consequential or
paid call, **even when it uses the #758 client**. That client can limit each call to one
request, but it cannot stop the code above it from calling again.

- Cases: a same-origin 307, 401, 403, 502, and a connection dropped after the server has
  accepted the request. Add anything else that makes that component retry.
- Each case must produce exactly one request, no traffic to a redirect target, and the
  expected refusal or uncertain result.

The #758 client is being built in PR #765. It is an open draft and its handling of malformed
replies is still being repaired, so nothing here should be read as saying it is finished.

### 4. Document scanning and extraction

**ClamAV (#643, #512).** It is GPL-2.0, with several bundled components under other
licences. Run the unmodified daemon as a separate service and talk to it over a socket;
do not link `libclamav` into Neo. Have the arrangement reviewed if Neo ever distributes it.

- **Memory decides this.** ClamAV's documentation gives 3 GiB as a minimum and 4 GiB as
  preferred: about 1.2 GiB for the engine and briefly twice that during the daily reload.
  Turning off `ConcurrentDatabaseReload` lowers the peak but blocks scans while it reloads.
- **Do not point `NEO_DOCUMENT_SCANNER_PATH` at `clamscan`.** Neo starts a new process
  per file with a 10-second limit (`platform/neo-api/src/entry/dev-server.ts:1041-1055`),
  and `clamscan` loads its whole database each time. Use a tiny client that streams to
  the daemon with `INSTREAM` and prints `accepted` or `rejected`.
- **The defaults can call a file clean when it was not fully scanned.** `AlertExceedsMax`
  and `AlertEncrypted` are off (`etc/clamd.conf.sample:393-396, 751-755`). Turn both on and
  keep `HeuristicAlerts` on (355-360).
- **Those settings do not catch everything.** `AlertExceedsMax` is documented for
  `MaxFileSize`, `MaxScanSize` and `MaxRecursion` only, not for `MaxFiles` or `MaxScanTime`.
  `AlertEncrypted` is documented for ZIP, 7-Zip, RAR and PDF only. Neo must therefore
  accept only file types on its own list, and treat unsupported, encrypted in another way
  or incompletely inspected files as **unresolved**: the file stays closed. An `OK` from
  the daemon alone is not proof of a full inspection.
- Neo accepts files up to 50 MB. Keep the daemon's stream limit above that.
- Any error, timeout or stale signature set must leave the file closed. Record the
  engine and signature versions with the result.
- Listen on a private socket only. A clean result means "no known signature", not "safe".

If that memory is not available, a managed scanner is the alternative #643 already lists.

**Extraction (#642).**

| Project | Runtime and cost | Decision |
|---|---|---|
| Tesseract 5.5.6 | Native binary, Apache-2.0; uses Leptonica (BSD-2-Clause). Language data is separate. Needs PDF pages turned into images first | Local baseline |
| Docling 2.159.1 | Python, MIT code. **Model licences are separate** (`README.md:155`). The base install is described as about 50 MB, before PDF, OCR and model extras | Candidate if tables fail the baseline |
| PaddleOCR | Python and PaddleX, Apache-2.0. Models need their own licence check | Benchmark only if Tesseract fails on photos |
| Apache Tika | Java 17, Apache-2.0 with a NOTICE file. Broad format support | Avoid for now: another runtime for formats Neo does not need |
| Unstructured | Python 3.11, Apache-2.0, with heavy base dependencies. **Sends analytics by default** (`README.md:275-277`) | Avoid |

- Extract only from bytes the scanner accepted, in a separate process with no network,
  a read-only file system and limits on time, memory, pages and pixels.
- Start with embedded PDF text, then OCR.
- Keep page and position for each value. Show dates, prices and grades for confirmation
  when confidence is low; return "unknown" rather than a guess.
- The API image has no OCR or Python today (`platform/neo-api/Dockerfile`). Put
  extraction in its own image.

### 5. Other projects

None changes a current decision.

| Project | Conclusion |
|---|---|
| SurveyJS | The form library is MIT and could render reviewed forms on the web. Survey Creator is commercial. Not needed for WhatsApp Flows |
| Form.io | Avoid: OSL-3.0 server that needs MongoDB |
| Novu | Avoid: MIT core plus proprietary parts, needing MongoDB and Redis. Neo's outbox already delivers notifications |
| OpenTelemetry JS | Best option if Neo adds tracing (Apache-2.0). `@opentelemetry/api` already arrives with the MCP client; the Node SDK is still 0.x. Never put message text or contact details in spans |
| Langfuse | Avoid self-hosting now: needs ClickHouse, Redis, PostgreSQL and object storage. MIT outside its `ee` folders |
| Phoenix | Avoid the server: Elastic License 2.0. Its client and OpenTelemetry packages are Apache-2.0 |
| promptfoo | Optional development-only evaluation tool, MIT. Disable telemetry and remote generation first; use synthetic data only |
| Mastra | Avoid: Apache-2.0 with `ee` folders; duplicates Neo's runtime |
| OpenAI Agents SDK | Avoid as runtime (MIT). Its `needsApproval` idea is weaker than Neo's confirmations bound to exact content |
| Pydantic AI | Avoid: MIT, but Python would add a second runtime |

### Proposed issue changes

These are proposals; no issue was edited.

- **#758** (opened since this research): one guarded outbound client and the checkout image
  repair, in progress in draft PR #765. It should meet MCP-R1.
- **#497:** record the missed-run and clock-change rules above.
- **#522:** state whether task commands use the generic outbox path or the scheduled-action
  path. On the generic path, require both fencing changes and test that a stale worker
  cannot settle. Test ordering on one aggregate: an unresolved dead letter blocks the next
  non-message command but not a `whatsapp_send`; a `reconciling` command blocks both. Then
  test each release: reconciled as `failed`; verified late success of a programme message;
  and an operator replay that completes. Also test a replay that is deferred (later commands
  can pass it), one that is waiting to retry (they cannot) and one that dead-letters again
  (it blocks again). Waits that must not block each other need different aggregates.
- **#278:** add MCP-R2 to MCP-R4 and MCP-S1 to MCP-S6 as acceptance criteria; review
  changed tool definitions.
- **#536:** pass the validator parsed objects only; test that import touches no file or network.
- **#632:** its scope says to pin the official Node SDK. Change that to a direct adapter
  through the #758 client, and add FC-1. **#694:** settle Firecrawl's commercial-use terms first.
- **#171:** add BR-1. **#633 and other new integrations:** apply CL-1 to the full
  production caller of any paid or consequential call.
- **#643:** decide on memory first; require the three ClamAV settings and treat incomplete
  inspection as unresolved.
- **#642:** start with Tesseract, and check model licences separately from code licences.


## Delta: 2026-12-23 — local bounded read path (#810)

This delta records the first implemented adoption under the open-source initiative (tracking epic [#812](https://github.com/r-scheele/Neo/issues/812)). It supersedes the 2026-12-22 "nothing adopted" note for this one dependency only.

- **Adopted dependency:** `entities@8.1.0` (BSD-2-Clause, upstream tag commit `c71f5625c6bb604c63fb62ff500736b4563c4c00`, zero runtime dependencies) for HTML entity decoding in `platform/neo-api/src/neo-core/public-read.ts` (#810). `npm audit --omit=dev --audit-level=high` in `platform/neo-api` reports 0 vulnerabilities after adoption. No source code was copied.
- **Rejected after evaluation:** Cheerio 1.2.0 (MIT) produced 9 audit vulnerabilities (8 high, 1 moderate) in its locked tree with no non-breaking fix (reproduced in `cheerio-audit-1.2.0.json`). `node-html-parser` 9.0.22 (MIT) cleared the audit but required a separate pre-parse bounds scanner whose grammar diverged from the library and whose malformed-input parser behaviour was quadratic in synchronous CPU/memory; four independent review rounds found new bypass shapes, so it was removed rather than patched further.
- **Internal bounded parsing:** HTML and RSS/Atom feed parsing now run in `public-read.ts` as strict single-pass scanners with element/depth/attribute caps enforced while scanning, fail-closed malformed markup/entities, implied head closure, HTML5 self-closing handling and no DOM library. Feed XML rejects `DOCTYPE`/entity declarations, external references, mismatched tags, over-depth documents, element/attribute floods and malformed versions/namespaces. HTML extraction ignores inert `<template>` content, rejects unterminated tags/quotes/comments/raw-text/declarations, snapshots policy limits, and keeps response bytes/text/links/JSON-LD separately capped.
- **Shared guard compatibility fix:** the #758 guarded HTTPS client now treats `304 Not Modified` as a bodyless conditional response only for `GET`/`HEAD` requests carrying a conditional validator, and never follows a `Location` header on it. This is required for #810 conditional reads; redirect refusal remains unchanged and the guard suite covers conditional, unsolicited and POST-304 cases. #758's owner should review this in the #810 PR.
- **Route decision (#693):** official feeds and bounded direct HTTPS reads are first; isolated browser rendering (#171/#529) handles JavaScript/interactive pages; hosted Firecrawl remains conditional on #694 commercial permission and is not called. Details, fixtures, costs and #633/#523 follow-up wiring are in [FIRECRAWL-READS.md](FIRECRAWL-READS.md). Evidence: `platform/neo-api/test/public-read.test.ts` and `test/guarded-https.test.ts` pass locally with synthetic TLS doubles; no live provider call, credential or customer data was used.
- **Boundary:** #810 does not add database migrations, queue commands, provider-registry publication, source-rights approval (#688) or a customer-facing route.
