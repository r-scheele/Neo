# Conversation frameworks and tracing for Neo

Checked 1 January 2027 against Neo `7ab43043`. Versions and licences come from the npm registry and the GitHub API; behaviour comes from each project's official documentation. Only LangGraph.js was executed. Everything said about the others is from their documentation and was not run.

## Decision

1. **Keep Neo Core** as the owner of records, confirmations, inbox deduplication, outbound delivery and replay.
2. **Add goal state and bounded capability selection inside Neo.** One model call chooses from a fixed list of typed capabilities, and a short per-chat record says which goals are open and which was last discussed. The prototype does this in about 75 lines plus a state row.
3. **Do not adopt LangGraph.js or another orchestration framework now.** With scripted decisions it passed the same steps as the Neo-native router. With the model, the two arms differed in what they chose and in token counts, and one run cannot say why. Its one measured advantage is that a worker killed mid-turn does not pay for the routing call again. That does not justify a second persistence schema and the extra packages.
4. **Do not add an external tracing service now.** Extend Neo's replay records with the routing decision.

Look again at LangGraph.js if one message must run several durable steps or parallel branches, or wait mid-step for an approval that Neo's confirmations and task engine cannot hold.

## Benchmark

The [prototype](../../prototypes/conversation-journey/README.md) runs one journey: rental search, a wanted item, a reminder, back to the rental, an alert, a budget change, cancel the item, list reminders, restart the worker, continue. It has three wordings, 27 checked steps per arm, and checks stored records rather than reply wording.

- `current`: Neo as it is, with its planner and assistant on the benchmark model.
- `router`: capability selection and a state row inside Neo.
- `langgraph`: the same selection code as a LangGraph.js graph with a PostgreSQL checkpointer.

### With decisions scripted (no model)

`router` and `langgraph` each passed 27 of 27 steps and kept state across a process restart. Each also recovered from a worker killed at two points of the reminder request: after the decision, and after Neo had answered with the review but **before the customer confirmed it**. Confirming after the restart left one reminder. A worker killed after a reminder or other record is created was not tested, and neither was delivery of the reply, so this is not evidence of exactly-once behaviour.

### With one local model

Qwen3 4B Instruct (Apache-2.0, Q4_K_M) on llama.cpp `b13876`, Apple M4 16 GB, temperature 0. No paid call was made.

| arm | steps passed | journeys fully correct | model calls | input tokens | output tokens | median step | worst step |
| --- | --- | --- | --- | --- | --- | --- | --- |
| current | 9/27 | 0/3 | 35 | 72,844 | 9,159 | 31.5 s | 63.3 s |
| router | 22/27 | 1/3 | 30 | 36,341 | 806 | 5.0 s | 10.8 s |
| langgraph | 24/27 | 2/3 | 30 | 36,227 | 777 | 3.4 s | 13.5 s |

Read these carefully:

- `router` and `langgraph` differed in routing outcomes (two steps passed in one and failed in the other, and some replies differ) and in tokens. They share the selection code, but the cause was not established: the prompts include earlier replies with times in them, the model server reuses its prompt cache, and neither prompts nor decisions were recorded.
- Their failures were on budget changes and cancellations, and what follows from them. The replies suggest the model chose the wrong capability. A hosted model was not measured.
- `current` had one model request that got no answer (second wording, the alert step, 63 s). The cause was not established.
- `current` was built for a hosted model. Its planner prompt is large, it was given 120 seconds per planner call so that slowness alone would not fail it, and its latency here does not predict production.
- One laptop, one run of each. Treat the latency columns as order of magnitude.

### Failure recovery and storage

| | `router` | `langgraph` |
| --- | --- | --- |
| Worker killed after the model decided | asks the model again | resumes from the checkpoint |
| Worker killed after Neo answered with the review, before confirmation | asks the model again; Neo treats the event as a duplicate | resumes; Neo treats the event as a duplicate |
| Reminders after confirming | one | one |
| Extra code | about 15 lines | about 30 lines, plus 39 installed packages (79 MB) and a second schema |

The checkpoint tables hold message and reply text. Adopting them would add a second place that privacy erasure and retention must cover.

### What current Neo gets wrong without any model involved

With the first wording, Neo's fixed handlers produced these at `7ab43043`, with no model call on the turn. They are bugs to fix whether or not any framework is chosen:

- With a rental search and a saved shoe request, “Change my budget to 2.5m” proposes a new price for the **shoe request** instead of the rental.
- With that proposal still unconfirmed, “Cancel the shoes request” is read as one of its conditions: “I can’t save these conditions yet”, and nothing is cancelled.
- Neo offers no typed way to call its capabilities. The prototype has to turn a decision back into a sentence Neo understands, and another handler can claim that sentence: in an early run with an unsaved shopping draft open, “Please alert me when one is available” was answered by shopping, not by the rental search.

With the 4B model, some `current` replies also said Neo would set up notifications or search, and no record changed. This depends on the model; the existing guard against claimed actions did not stop a promise.

## Frameworks

| | LangGraph.js | Mastra | OpenAI Agents SDK (TS) | Vercel AI SDK |
| --- | --- | --- | --- | --- |
| Version, licence | 1.8.2, MIT | `@mastra/core` 1.91.0, Apache-2.0 except `ee/` directories under a separate licence | `@openai/agents` 0.25.0, MIT | `ai` 7.1.23, Apache-2.0 |
| Node | 18 or later | 22.13 or later | not declared | 22 or later |
| State in PostgreSQL | official `PostgresSaver` 1.3.0 | official `@mastra/pg` 1.41.1 | `Session` interface; bring your own store | none in core; durable agents need Workflow 5 (`@workflow/world-postgres` exists) |
| Multi-turn, goal switching | thread state; you define goals | memory and threads; observational memory runs extra model agents | session history; you define goals | you keep the messages |
| Approval and resume | `interrupt()`; the whole node runs again on resume, so earlier side effects must be idempotent | suspend and resume; needs storage | approvals pause the run; state serialises and resumes | approval in memory; surviving a restart needs `WorkflowAgent` |
| Replay and debugging | checkpoint history and time travel | snapshots, tracing, Studio | traces; **on by default in Node and built around OpenAI's dashboard** | telemetry integrations |
| Model providers | any, through your own node (as here) | many | OpenAI first; others through a provider interface or the AI SDK adapter | many |
| Footprint and lock-in | library; graph and checkpoint format | largest surface: 48 MB unpacked core with its own memory, storage and server ideas | agent and run-state format | smallest as a model adapter; durability ties in the Workflow runtime |

None of them knows WhatsApp, Neo's confirmations or Neo's records. Goal switching in every case is state and instructions that Neo writes. Token use follows what is put in the prompt, not the framework. A migration would move the turn loop and its state, and leave domain services, confirmations and delivery where they are.

LangGraph.js, Mastra, the Agents SDK and the AI SDK all had releases in December 2026.

A model adapter (the AI SDK) is a different thing from an orchestrator. Neo already has an OpenAI-compatible transport that reached a local server unchanged, so it does not need one to switch between compatible providers.

## Open limitations in the issue trackers

Searched on 1 January 2027 through GitHub's public issue search, open issues only. These are reports by users or contributors; none was reproduced here, and a maintainer may not have confirmed it. Issue counts are not compared, because the projects differ in size and triage.

| Project | Report | Why it matters to Neo |
| --- | --- | --- |
| LangGraph.js | [PostgresSaver reads can scan every old blob version of a thread](https://github.com/langchain-ai/langgraphjs/issues/3290) (reported on checkpoint-postgres 1.1.2) | one thread per phone number grows with every turn |
| LangGraph.js | [checkpoint ids from different processes can sort out of order](https://github.com/langchain-ai/langgraphjs/issues/2990), so a restarted worker or second replica may read stale state | restart recovery is the reason to adopt it |
| LangGraph.js | [`getState().next` is empty at a node's second interrupt](https://github.com/langchain-ai/langgraphjs/issues/3637) (reported on 1.8.2) | the prototype reads `next` to decide whether to resume; it uses no interrupts |
| LangGraph.js | [a `Date` in state returns as a string](https://github.com/langchain-ai/langgraphjs/issues/3671); [no state schema versioning or migration](https://github.com/langchain-ai/langgraphjs/issues/536) | saved chats outlive releases |
| LangGraph.js | [a roll-up of 16 durable-execution bugs](https://github.com/langchain-ai/langgraphjs/issues/3307) in interrupts, retries, error handlers and subgraphs | the features Neo would adopt it for later |
| Mastra | [an abort from another process can delete a running run's snapshot](https://github.com/mastra-ai/mastra/issues/34800); [recovery can repeat a finished child workflow's side effect](https://github.com/mastra-ai/mastra/issues/34665); [resuming one suspended step loses the other resume labels](https://github.com/mastra-ai/mastra/issues/29781) | approvals and replicas |
| Mastra | [a new message does not settle a suspended tool call](https://github.com/mastra-ai/mastra/issues/27446) (feature request) | changing the subject mid-approval is ordinary on WhatsApp |
| Vercel AI SDK | [a partial approval followed by a new message breaks the conversation](https://github.com/vercel/ai/issues/26883); [`WorkflowAgent` approval resume can fail after the approved tool already ran](https://github.com/vercel/ai/issues/22013) | same |
| Vercel AI SDK | [a write that succeeded but threw can be repeated by the model](https://github.com/vercel/ai/issues/26220) | applies to any tool loop; Neo must deduplicate by inbound event, not tool call id |
| OpenAI Agents SDK | [a failed run deletes the sandbox snapshot it started from](https://github.com/openai/openai-agents-js/issues/3246) | sandbox agents only; not a Neo use. Only two open issues matched the search |
| Langfuse | [accepted traces are lost if the worker is killed before writing them](https://github.com/langfuse/langfuse/issues/22967) | a trace store is not an audit record; keep Neo's replay records |

LangSmith's platform is proprietary and has no public issue tracker for it, so it was not reviewed this way.

## Tracing and evaluation

| | Neo today | Langfuse | LangSmith |
| --- | --- | --- | --- |
| What it is | redacted, hashed [replay records](../CONVERSATION_REPLAY_OPERATIONS.md), interval audit, structured logs | tracing, evaluation, prompt management | tracing, evaluation, debugging |
| Licence | Neo's own | MIT except `ee/` directories; server v4.108.0, `@langfuse/tracing` 6.3.0 MIT | client MIT (`langsmith` 0.16.3); platform proprietary |
| Self-hosting | already runs | free core; needs PostgreSQL, ClickHouse, Redis and S3-compatible storage | an Enterprise add-on |
| Hosted cost | none | not checked | free to 5,000 base traces a month for one seat; Plus from $39 a seat, then usage |
| Customer text leaves Neo | no | no if self-hosted | yes unless Enterprise self-hosted |

Use existing replay records to debug routing. Include the chosen capability, its arguments and token counts when comparing runs. If a trace viewer is later worth running, self-hosted Langfuse is the candidate. Sending customer conversations to any hosted tracing service needs an explicit privacy decision first.

## Minimal capability selection contract

This is what the prototype runs (`router.ts`). A test keeps the table in step with the code.

- **In:** the typed message, plus for this chat `goals` (at most one line each for `home`, `item`, `reminder`), `active` (the goal last talked about) and `recent` (the last six lines, shortened).
- **Out:** exactly one `{ name, args }` from the list below. An unknown name or unreadable arguments become `pass_to_neo`.
- **Never routed:** button and list taps go straight to Neo.
- **Writes:** the selector writes no customer record. Neo executes the capability, asks for its usual confirmation, and deduplicates by the inbound event id.
- **State:** saved after Neo answers. It is a routing hint, never the source of a price, a status or an identity.

| capability | arguments |
| --- | --- |
| `find_home` | `area: string`, `bedrooms: integer`, `max_yearly_rent_naira: integer`, `preference: string` |
| `change_home_budget` | `max_yearly_rent_naira: integer` |
| `alert_for_home_search` | none |
| `show_home_search` | none |
| `find_item` | `item: string`, `max_price_naira: integer` |
| `item_details` | `condition: string`, `area: string` |
| `cancel_item_request` | none |
| `create_reminder` | `what: string`, `when: string` |
| `list_reminders` | none |
| `pass_to_neo` | none |

Not proven by the prototype, and needed before customers use it:

- It runs a capability by writing a sentence for Neo's handlers. Production needs one typed function per name.
- It does not validate argument values. Reject a missing or impossible one and ask the customer.
- `item_details` ignores the model's arguments and passes the customer's own words, because rewriting them lost meaning.
- It keys state by phone number and handles one person's messages one at a time. Production needs tenant, channel route and participant in the key, and the same ordering Neo gives a conversation.

## Before building the router for customers

- Give each capability a typed function instead of a sentence, with the existing confirmation for every change.
- Measure on the production model with a wider set of wordings, including Pidgin and vague references. That costs money and was not done here.
- Decide how open goals expire and how erasure removes the state row.
- Keep taps and stop commands out of the model.

## Sources

- LangGraph.js [persistence](https://docs.langchain.com/oss/javascript/langgraph/persistence) and [interrupts](https://docs.langchain.com/oss/javascript/langgraph/interrupts); [source](https://github.com/langchain-ai/langgraphjs)
- Mastra [storage](https://mastra.ai/docs/storage), [suspend and resume](https://mastra.ai/docs/workflows/suspend-and-resume), [licence](https://github.com/mastra-ai/mastra/blob/main/LICENSE.md)
- OpenAI Agents SDK [human in the loop](https://openai.github.io/openai-agents-js/guides/human-in-the-loop/), [sessions](https://openai.github.io/openai-agents-js/guides/sessions/), [models](https://openai.github.io/openai-agents-js/guides/models/), [tracing](https://openai.github.io/openai-agents-js/guides/tracing/)
- Vercel AI SDK [agents](https://ai-sdk.dev/docs/agents/overview), [WorkflowAgent](https://ai-sdk.dev/docs/agents/workflow-agent)
- Langfuse [self-hosting](https://langfuse.com/self-hosting), [licence keys](https://langfuse.com/self-hosting/license-key), [licence](https://github.com/langfuse/langfuse/blob/main/LICENSE)
- LangSmith [self-hosted](https://docs.langchain.com/langsmith/self-hosted), [pricing](https://www.langchain.com/pricing), [JavaScript SDK](https://github.com/langchain-ai/langsmith-javascript)

Not checked: closed issues and release-to-release regressions, Mastra and AI SDK example applications, and hosted model prices.
