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
