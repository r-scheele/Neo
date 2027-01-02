# Conversation journey benchmark

An isolated benchmark for one question: does a conversation framework make Neo handle several goals in one chat better than Neo can by itself? The findings are in [the framework comparison](../../docs/research/NEO_CONVERSATION_FRAMEWORKS.md).

It is not a workspace, is not imported by any Neo code and changes no runtime dependency.

## The three arms

| arm | what handles a typed message |
| --- | --- |
| `current` | Neo as it is, with its own planner and assistant pointed at the benchmark model |
| `router` | one model call chooses a capability (`router.ts`); state is one database row; Neo does the rest |
| `langgraph` | the same `router.ts`, run as a LangGraph.js graph with a PostgreSQL checkpointer |

Taps on buttons go straight to Neo in every arm. Every read and write of a customer record goes through Neo's own webhook handler, and the checks in `journey.ts` read the stored records.

## Run it

Needs Node 24, `psql`, a PostgreSQL server you may create databases on, and the repository's dependencies installed.

```bash
cd prototypes/conversation-journey && npm ci
cd ../../platform/neo-api
export APP_ENV=test MOCK_WHATSAPP_PROVIDER=true MOCK_AI_PROVIDER=true MOCK_PAYMENT_PROVIDER=true
export BENCH_POSTGRES=postgresql://neo:neo@127.0.0.1:5549

# The safety rules. No PostgreSQL or model needed.
node --import tsx --test ../../prototypes/conversation-journey/guard.test.ts

# No model: routing decisions are scripted, so only orchestration is tested.
node --import tsx --test ../../prototypes/conversation-journey/journey.test.ts

# With a model. Any OpenAI-compatible server with /v1/chat/completions and /v1/responses on localhost.
llama-server -m Qwen3-4B-Q4_K_M.gguf --host 127.0.0.1 --port 8123 --jinja -c 16384 -np 1 --reasoning off
node --import tsx ../../prototypes/conversation-journey/bench.ts
```

`BENCH_ARMS` and `BENCH_VARIANTS` narrow a run. Results go to a new temporary directory and the path is printed; `BENCH_OUT` names another file.

## What it will and will not touch

`guard.ts` holds these rules, and `guard.test.ts` checks them with a stand-in `psql`, so running it cannot reach a real database.

- The database server and `MODEL_URL` must be `127.0.0.1` with a port. Host names, query strings and redirects are refused, as are inherited settings such as `PGHOSTADDR`, `PGSERVICE` or a remote `DATABASE_URL`.
- Each run names its databases `<prefix>_<12 random hex characters>_*`. It only creates new ones, and drops only those it created, also when it fails. A run killed outright (`kill -9`) leaves them behind.
- It never replaces or deletes a file: an existing `BENCH_OUT` or its `.faults.json` stops the run. If only the companion file exists, the new output file will be empty.
- Tracing settings (`LANGSMITH_*`, `LANGCHAIN_*`, `LANGFUSE_*`, `OTEL_*`) are refused, and workers are started with LangChain tracing set to `false`.
- The model check covers `fetch`, which is what Neo's model client uses. It is not a network sandbox.

## What it does not show

- The model is a free 4B model on a laptop. Its routing mistakes and latency say little about a hosted model. No paid model was called.
- Three wordings of one journey are a smoke test of goal switching, not a measure of language coverage.
- The router turns a decision into a sentence Neo already understands. Neo has no typed way to call these capabilities, so a production version needs one.
- The journey runs on a test route with no published rentals and with alert delivery closed, so an alert is answered truthfully but never set.
