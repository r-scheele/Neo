# Conversation framework comparison

An isolated benchmark for one question: with the same model, messages, instructions and tools, does a framework choose better than a few lines inside Neo? Neo's present planner is run beside them as a baseline. It is **not** a like-for-like comparison: it has its own prompt, actions and answer format, and gets no session here. The findings are in [the framework comparison](../../docs/research/NEO_CONVERSATION_FRAMEWORKS.md). The [earlier prototype](../conversation-journey/README.md) ran one journey against real Neo records; this one scores choices only.

It is not a workspace, is not imported by any Neo code and changes no runtime dependency. It reads and writes no Neo record.

## The arms

| arm | what it is |
| --- | --- |
| `neo` | baseline: the planner of the Neo source you have checked out, without a session |
| `native` | prototype: one model call and a list of the last six messages |
| `langgraph`, `xstate`, `temporal` | prototype: the same call as `native`, run by the framework |
| `ai-sdk`, `openai-agents`, `mastra` | prototype: the same instructions and tools, with the framework's own model call and message history |

`shared.ts` holds the instructions and the twelve typed tools. `index.ts` exports `createPlanner(arm)`, which returns Neo's own `ConversationPlanner` interface, so another test set can use any arm.

`conversations.txt` holds 111 conversations with the accepted outcomes beside each message. The implementer wrote them. The first 16 were used for tuning. They are not the held-out set, which another person keeps and which is not in this repository. Its totals are in the findings.

## Run it

Needs Node 22 or later, the repository's dependencies, and about 700 MB for the frameworks. Only setting up uses the network: `npm ci`, and installing the [Temporal CLI](https://docs.temporal.io/cli) if you want that arm.

The model bridge needs macOS 26 or later with Apple Intelligence on. Another server on `127.0.0.1` can take its place (`MODEL_URL`) if it has `/v1/chat/completions`, `/v1/responses` and `/stats`: `DELETE /stats` resets the counters and `GET /stats` returns them as JSON.

```bash
cd prototypes/conversation-comparison && npm ci --ignore-scripts
swiftc -parse-as-library -O fm.swift -o fm && node model-server.mjs &   # 127.0.0.1:8124
cd ../../platform/neo-api
P=../../prototypes/conversation-comparison

# Tests, no model. Without FW_TEST_SERVER (a PostgreSQL URL on 127.0.0.1 that may create databases) the database test is skipped.
FW_TEST_SERVER=postgres://user:password@127.0.0.1:5432/postgres node --import tsx --test $P/*.test.ts

# Two arms. The file must not exist yet.
node --import tsx $P/run.ts native,ai-sdk all /tmp/two-arms.jsonl
node --import tsx $P/score.ts /tmp/two-arms.jsonl
node --import tsx $P/ranges.ts native /tmp/two-arms.jsonl            # wins, losses and a 95% range against one arm

# All eight arms. Temporal needs its server running first, in another terminal.
TEMPORAL_CLI=$(which temporal) node --import tsx $P/temporal/server.ts
node --import tsx $P/run.ts neo,native,langgraph,xstate,ai-sdk,openai-agents,mastra,temporal all /tmp/eight-arms.jsonl
```

### The frameworks without a model

Start `node $P/stub-model.mjs` and `export MODEL_URL=http://127.0.0.1:8126/v1`. `overhead.ts <arm>` measures the time an arm adds.

`durable.ts <arm> <step>` is the restart test for `native`, `langgraph`, `mastra` and `temporal`. Each step is a new process that kills itself on purpose: step 1 answers a message, step 2 decides a second message and dies, step 3 sends the second message again. Read the `calls` of `curl http://127.0.0.1:8126/stats` before and after step 3: no new call means the saved decision was reused.

```bash
# A new, empty database for each arm, on the same server as the three steps
export PG=postgres://user:password@127.0.0.1:5432
createdb --maintenance-db=$PG/postgres bench_native
for step in 1 2 3; do FW_DB=$PG/bench_native node --import tsx $P/durable.ts native $step; done

# Temporal: one new name shared by its three steps
export THREAD=run-$(date +%s)
for step in 1 2 3; do node --import tsx $P/durable.ts temporal $step; done
```

### How a choice is judged

`run.ts` keeps each whole plan beside the choice it led to. `rules.ts` judges a choice, and `score.ts` applies it again to stored results, so a changed rule needs no new model call.

The rules for an accepted outcome are at the top of `conversations.txt`. "Wrong change to a saved record" counts only an offer to change, pause, resume, finish or cancel a saved record. An unwanted offer to start something new, such as an alert, is a wrong action but is not in that column.

The scorer is not Neo's live turn. It takes what a planner returned, applies the turn loop's conditions for a purpose, and finds the record with Neo's own `resolveBoundTarget`. It gives the planner no session and turns "go back to the saved home" into opening that record. It does not run Neo's fixed handlers, which answer many messages before any planner does.

## What keeps it on this machine

- `local-only.ts` replaces the process's `fetch`, which every arm uses for its model call. It refuses any other host and any redirect, does not start through a proxy, and switches off LangSmith tracing and Mastra's usage reporting.
- `temporal/server.ts` starts only a CLI you name, keeps everything in memory and downloads nothing. The Temporal address must be on `127.0.0.1`.
- `benchmark-database.ts` lets the restart test write only to a database it found empty, for one arm, one step at a time. Later steps need exactly the tables step 1 left.
