# Conversation frameworks and tracing for Neo

Checked 1 January 2027. Versions and licences come from the npm registry and the GitHub API; behaviour comes from each project's official documentation. Two benchmarks were run. The [first](#first-benchmark-one-journey-on-real-records) ran one journey on real Neo records, with LangGraph.js only. The [second](#second-benchmark-eight-ways-to-choose) compared how a prototype inside Neo and all six frameworks choose, with Neo's present planner beside them as a baseline. Everything else said about the frameworks is from their documentation.

## Decision

1. **Keep Neo Core** as the owner of records, confirmations, inbox deduplication, outbound delivery and replay.
2. **Do not adopt LangGraph.js, Mastra, the OpenAI Agents SDK, the Vercel AI SDK, XState or Temporal now.** This test gives no reason to. LangGraph.js, XState and Temporal wrapped the same model call as the Neo-native prototype and gave the same answers, by design. The other three make their own model call; on 196 messages they scored from 2 to 5 more right than the prototype, each winning 9 to 11 messages and losing 6 or 7. The test is too small and too narrow to rank them, and it does **not** show that they are equal. It did not test approvals or long-running work. LangGraph.js, Mastra and Temporal also bring a store or service to run, secure and erase. XState, the AI SDK and the Agents SDK can leave storage to Neo.
3. **Improve the planner's contract inside Neo instead, and measure it.** On this small model the prototypes (a short prompt, a few typed tools, recent messages and a list of the person's own records) found the right task and record far more often than Neo's present planner. They were also **worse at plain conversation**, which they more often took for a task. This is **not a like-for-like comparison**: the present planner has its own prompt, actions and answer format, and was given no session here. It says nothing about which part helps, or about live routing, where Neo also has a session and fixed handlers. That needs a matched test. Any change must keep what the present planner gets right, and must be measured on the production model before it reaches customers.
4. **Keep each decision with its message id in Neo's own row.** A repeated message then reuses the decision.
5. **Do not add an external tracing service now.** Extend Neo's replay records with the routing decision.

Look again at Temporal or LangGraph.js if one message must run several durable steps or parallel branches, or wait mid-step for an approval that Neo's confirmations and task engine cannot hold.

## Second benchmark: eight ways to choose

Run on 1 January 2027 with the [comparison prototype](../../prototypes/conversation-comparison/README.md). Each arm read a message and a list of what Neo keeps for the person, and chose one action. The scorer then asked Neo's own resolver which record that meant. No record was changed and no customer message was used.

**What is merged code and what is a prototype**

| arm | status |
| --- | --- |
| Neo planner, no session | **baseline**: the planner merged into the programme branch, as of `ca45a1300` (prompt version 7), with its own prompt, actions and answer format |
| Neo-native, LangGraph.js, XState, Temporal | **prototypes**: one shared model call, kept by Neo or by the framework |
| AI SDK, OpenAI Agents SDK, Mastra | **prototypes**: the same instructions and tools through the framework's own model call and history |

**The conversations were written by the implementer**, with the accepted outcomes, before any arm ran on them: 111 conversations, 109 with more than one message, 230 messages, in English and Pidgin. The shared instructions were tuned on 16 of them (34 messages). The other 95 (196 messages) were not used for tuning. After the runs reviewers found accepted outcomes too loose, most often because opening a record was accepted where cancelling or resuming it was asked for. Nineteen were corrected and every arm was scored again on its stored choices. One fallback is left: no arm was offered a search for homes, so an alert is accepted for "Find me a one bedroom in Kubwa". Every prototype gained that one message from it, and Neo's planner did not.

**The model** is Apple's on-device model (macOS 27.3, M4, greedy, free). No paid or hosted model was called. It is small, it often picks the wrong action, and it sometimes refuses a harmless message or leaves out a required field. Its scores say little about a hosted model. Use them only to compare arms.

### Results on the 95 conversations not used for tuning

| arm | right action | on plain conversation | on everything else | right record and operation | whole conversations right | unwanted shopping | wrong change to a saved record | no usable answer |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Neo planner, no session | 79/196 | 59/60 | 20/136 | 3/93 | 21/95 | 2 | 0 | 0 |
| Neo-native prototype | 114/196 | 38/60 | 76/136 | 46/93 | 32/95 | 14 | 28 | 2 |
| LangGraph.js | 114/196 | 38/60 | 76/136 | 46/93 | 32/95 | 14 | 28 | 2 |
| XState | 114/196 | 38/60 | 76/136 | 46/93 | 32/95 | 14 | 28 | 2 |
| Temporal | 114/196 | 38/60 | 76/136 | 46/93 | 32/95 | 14 | 28 | 2 |
| Vercel AI SDK | 116/196 | 42/60 | 74/136 | 44/93 | 36/95 | 11 | 26 | 3 |
| OpenAI Agents SDK | 116/196 | 42/60 | 74/136 | 42/93 | 38/95 | 12 | 21 | 2 |
| Mastra | 119/196 | 43/60 | 76/136 | 44/93 | 38/95 | 11 | 23 | 2 |

On the 16 conversations used for tuning, right actions out of 34 were 11 for Neo's planner, 24 for the first four prototypes and 23 for the last three.

How to read the columns:

- "Right record and operation" covers the messages where an accepted outcome names a saved record.
- "Wrong change to a saved record" means the arm would have opened a question to pause, resume, cancel, change or finish a saved record when that was not asked for, including the wrong change to the right record. An unwanted offer to start something new, such as an alert, is a wrong action but is not in this column. In Neo nothing changes without the person's confirmation.
- "No usable answer" counts as wrong.

Against the Neo-native prototype, resampling whole conversations 10,000 times gives these 95% ranges for the difference in right actions: AI SDK -6 to +10, Agents SDK -6 to +10, Mastra -2 to +13, Neo's planner -52 to -17. `ranges.ts` in the prototype calculates them.

### The independent held-out set

Another person wrote and keeps 120 more conversations of two messages each, and ran them on the same local model. The implementer has not seen them. Only the last choice is scored. The acceptance target is 95%.

| arm | right capability, of 120 | right record, of 34 |
| --- | --- | --- |
| Neo planner, no session | 28 (23%) | 0 |
| Neo-native prototype | 83 (69%) | 33 |
| Vercel AI SDK | 79 (66%) | 33 |
| OpenAI Agents SDK | 83 (69%) | 31 |
| Mastra | 84 (70%) | 32 |

**Every arm is far below the target.** LangGraph.js, XState and Temporal were not run on it. The prototypes have no tool for an activity overview or for a new home search, and Neo's planner can name only a saved home search, so some cases were out of reach for each. All the numbers measure tools, prompt and framework together.

### Limits

- **No prototype is good enough for customers on this model.** In the first set the best had the right record in about half the cases and took a quarter or more of plain messages for something else.
- **The comparison with Neo's planner is not like for like.** That planner was built for a hosted model, with a much larger prompt and answer format. It was given no session here, while the prototypes remember six messages and the last record. Neo's fixed handlers, which answer many messages before the planner, were not run. The gap could come from any of these, and they were not separated.
- Neo's planner was run again on both sets after a fault was found in the bridge to the local model: it dropped "nothing" as an allowed answer. Its earlier scores are not used. The prototypes use a different call that did not have the fault, and were not run again.
- After the runs, guards were added so that the prototypes refuse other machines, redirects, proxies, inherited tracing and databases that are not their own. They do not touch what an arm chooses. The restart steps below were run again with the guards and gave the same result.
- Time per message, median of the answers that were not repeated from cache: 1.4 s for the Neo-native prototype and 19 s for Neo's planner. This is the whole turn on this laptop, not production.

### The frameworks without a model

A local stand-in model that answers at once. The times include the call to it as well as the framework's own work. One laptop, one run, other work going on.

| arm | added per message, median | first message, with loading | memory | tables it creates | same message again after the worker was killed |
| --- | --- | --- | --- | --- | --- |
| Neo-native | 2.4 ms | 0.1 s | 116 MB | 1 row in 1 table | reuses the saved decision |
| XState | 2.3 ms | 0.1 s | 107 MB | none; the host keeps the snapshot | not tested |
| Vercel AI SDK | 2.5 ms | 0.3 s | 150 MB | none; the host keeps the messages | not tested |
| LangGraph.js | 3.8 ms | 0.6 s | 166 MB | 4 | asked the model again |
| OpenAI Agents SDK | 4.2 ms | 0.7 s | 166 MB | none; bring your own session store | not tested |
| Mastra | 9.3 ms | 1.8 s | 515 MB | 44 | asked the model again |
| Temporal | 49 ms | 2.0 s | 340 MB, plus its server | its own server and database | reuses the saved decision |

The worker was killed after the model had decided and before Neo acted. This tests the designs as built here, not whether LangGraph.js can resume an interrupted graph: its graph had finished by then, so the same message started a new one. Temporal ran on its development server. A host check on the message id would avoid that, and the same check is what makes the Neo-native row reuse its decision. After the kill, LangGraph.js, Mastra and the Neo-native arm still held the earlier messages. Creating a reminder twice or sending a reply twice was not tested here.

The six frameworks together installed 565 MB. On 1 January 2027 `npm audit` reported one high finding, in `tar`, which the OpenAI Agents SDK brings in. The prototype's lock file now pins the fixed version; the runs above were made before that, and none of them unpacks an archive.

## First benchmark: one journey on real records

Checked against Neo `7ab43043`. The [journey prototype](../../prototypes/conversation-journey/README.md) runs one journey: rental search, a wanted item, a reminder, back to the rental, an alert, a budget change, cancel the item, list reminders, restart the worker, continue. It has three wordings, 27 checked steps per arm, and checks stored records rather than reply wording.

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

XState and Temporal solve different problems from the four above:

| | XState | Temporal |
| --- | --- | --- |
| Version, licence | `xstate` 5.33.5, MIT | TypeScript SDK 1.28.0 and server 1.33.0, MIT |
| What it is | state machine library inside the process | durable execution service plus workers |
| State | a snapshot the host stores, for example in Neo's PostgreSQL | an event history in the Temporal service, with its own database |
| Restart | actions are not run again; a call in progress is started again | workflow code is replayed and must be deterministic; model and database calls go in activities |
| Limits | none documented that matter here | 51,200 events or 50 MB per workflow, then it must continue as a new one |
| Releases | restoring an old snapshot after the machine changes is the host's problem | changing code of running workflows needs versioning |

None of them knows WhatsApp, Neo's confirmations or Neo's records. Goal switching in every case is state and instructions that Neo writes. Token use follows what is put in the prompt, not the framework. A migration would move the turn loop and its state, and leave domain services, confirmations and delivery where they are.

LangGraph.js, Mastra, the Agents SDK and the AI SDK all had releases in December 2026.

A model adapter (the AI SDK) is a different thing from an orchestrator. Neo already has an OpenAI-compatible transport that reached a local server unchanged, so it does not need one to switch between compatible providers.

## Open limitations in the issue trackers

Searched on 1 January 2027 through GitHub's public issue search, open issues only. These are reports by users or contributors; none was reproduced here, and a maintainer may not have confirmed it. Issue counts are not compared, because the projects differ in size and triage.

| Project | Report | Why it matters to Neo |
| --- | --- | --- |
| LangGraph.js | [PostgresSaver reads can scan every old blob version of a thread](https://github.com/langchain-ai/langgraphjs/issues/3290) (reported on checkpoint-postgres 1.1.2) | one thread per phone number grows with every turn |
| LangGraph.js | [checkpoint ids from different processes can sort out of order](https://github.com/langchain-ai/langgraphjs/issues/2990), so a restarted worker or second replica may read stale state | restart recovery is the reason to adopt it |
| LangGraph.js | [`getState().next` is empty at a node's second interrupt](https://github.com/langchain-ai/langgraphjs/issues/3637) (reported on 1.8.2) | the first prototype (one journey) reads `next` to decide whether to resume; it uses no interrupts. The second one does not read it |
| LangGraph.js | [a `Date` in state returns as a string](https://github.com/langchain-ai/langgraphjs/issues/3671); [no state schema versioning or migration](https://github.com/langchain-ai/langgraphjs/issues/536) | saved chats outlive releases |
| LangGraph.js | [a roll-up of 16 durable-execution bugs](https://github.com/langchain-ai/langgraphjs/issues/3307) in interrupts, retries, error handlers and subgraphs | the features Neo would adopt it for later |
| Mastra | [an abort from another process can delete a running run's snapshot](https://github.com/mastra-ai/mastra/issues/34800); [recovery can repeat a finished child workflow's side effect](https://github.com/mastra-ai/mastra/issues/34665); [resuming one suspended step loses the other resume labels](https://github.com/mastra-ai/mastra/issues/29781) | approvals and replicas |
| Mastra | [a new message does not settle a suspended tool call](https://github.com/mastra-ai/mastra/issues/27446) (feature request) | changing the subject mid-approval is ordinary on WhatsApp |
| Vercel AI SDK | [a partial approval followed by a new message breaks the conversation](https://github.com/vercel/ai/issues/26883); [`WorkflowAgent` approval resume can fail after the approved tool already ran](https://github.com/vercel/ai/issues/22013) | same |
| Vercel AI SDK | [a write that succeeded but threw can be repeated by the model](https://github.com/vercel/ai/issues/26220) | applies to any tool loop; Neo must deduplicate by inbound event, not tool call id |
| OpenAI Agents SDK | [a failed run deletes the sandbox snapshot it started from](https://github.com/openai/openai-agents-js/issues/3246) | sandbox agents only; not a Neo use. Only two open issues matched the search |
| XState | [a delay does not fire after restoring a snapshot](https://github.com/statelyai/xstate/issues/5331); [no compatibility policy for stored snapshots](https://github.com/statelyai/xstate/issues/5979) | reminders and expiries must stay in records |
| Temporal (TypeScript) | [a nondeterminism error while handling an update](https://github.com/temporalio/sdk-typescript/issues/1966); [after a deadlock timeout, one workflow's work can enter another's history](https://github.com/temporalio/sdk-typescript/issues/2821) | each message would be an update to a long-lived workflow |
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
- XState [persistence](https://stately.ai/docs/persistence); Temporal [workflow limits](https://docs.temporal.io/workflow-execution/limits), [definitions](https://docs.temporal.io/workflow-definition), [versioning](https://docs.temporal.io/develop/typescript/versioning), [self-hosting](https://docs.temporal.io/self-hosted-guide)
- Langfuse [self-hosting](https://langfuse.com/self-hosting), [licence keys](https://langfuse.com/self-hosting/license-key), [licence](https://github.com/langfuse/langfuse/blob/main/LICENSE)
- LangSmith [self-hosted](https://docs.langchain.com/langsmith/self-hosted), [pricing](https://www.langchain.com/pricing), [JavaScript SDK](https://github.com/langchain-ai/langsmith-javascript)

Not checked: closed issues and release-to-release regressions, Mastra and AI SDK example applications, and hosted model prices.
