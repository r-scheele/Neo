// Three ways to run one inbound message. "taps" always go straight to Neo in every arm.
import { Annotation, END, START, StateGraph } from "@langchain/langgraph";
import { PostgresSaver } from "@langchain/langgraph-checkpoint-postgres";
import { createOpenAiConversationPlanner } from "../../whatsapp/neo-commerce/src/commerce-conversation";
import type { AppDatabase } from "../../platform/neo-api/src/shared/db";
import { MODEL_URL } from "./model";
import { neoTurn, type NeoReply } from "./neo";
import { decide, emptyState, neoWords, remember, type Decision, type State } from "./router";

export type Inbound = { id: string; phone: string; body: string; type: "text" | "interactive" };
export type Arm = { turn(message: Inbound): Promise<NeoReply>; close(): Promise<void> };
/** Fault injection: the process dies at this point of the turn with this inbound id. */
export const crash = (point: "after_decide" | "after_act", id: string) => { if (process.env.CRASH_AT === `${point}:${id}`) process.exit(86); };

// The event id comes from the inbound message, so Neo's own inbox stops a redelivery from acting twice.
const act = (db: AppDatabase, message: Inbound, decision?: Decision) =>
  neoTurn(db, message.phone, message.id, decision ? neoWords(decision, message.body) : message.body, message.type);

/** A: Neo as it is, with its own planner and read-only assistant on the same model. */
function current(db: AppDatabase): Arm {
  const model = createOpenAiConversationPlanner({ apiKey: "local", model: "local", baseUrl: MODEL_URL,
    requestTimeoutMs: 120_000, maximumAttempts: 1 }); // A slow local model must not be what fails this arm.
  return { turn: (m) => neoTurn(db, m.phone, m.id, m.body, m.type, model), close: async () => {} };
}

/** B: Neo with a small router of its own; conversation state is one row. */
async function neoRouter(db: AppDatabase): Promise<Arm> {
  await db.execute("CREATE TABLE IF NOT EXISTS prototype_conversation (phone text PRIMARY KEY, state text NOT NULL)");
  return {
    async turn(m) {
      const row = await db.queryOne<{ state: string }>("SELECT state FROM prototype_conversation WHERE phone=$1", [m.phone]);
      const state: State = row ? JSON.parse(row.state) : emptyState();
      const decision = m.type === "text" ? await decide(state, m.body) : undefined;
      crash("after_decide", m.id);
      const reply = await act(db, m, decision);
      crash("after_act", m.id);
      await db.execute("INSERT INTO prototype_conversation VALUES ($1,$2) ON CONFLICT (phone) DO UPDATE SET state=excluded.state",
        [m.phone, JSON.stringify(remember(state, decision, m.body, reply))]);
      return reply;
    },
    close: async () => {},
  };
}

/** C: the same router as a LangGraph.js graph, checkpointed in PostgreSQL, one thread per phone. */
async function langGraph(db: AppDatabase, url: string): Promise<Arm> {
  const Turn = Annotation.Root({
    memory: Annotation<State>({ reducer: (_, next) => next, default: emptyState }),
    message: Annotation<Inbound>(),
    decision: Annotation<Decision | undefined>(),
    reply: Annotation<NeoReply | undefined>(),
  });
  const checkpointer = PostgresSaver.fromConnString(url, { schema: "prototype_langgraph" });
  await checkpointer.setup();
  const graph = new StateGraph(Turn)
    .addNode("route", async ({ memory, message }) => ({ decision: message.type === "text" ? await decide(memory, message.body) : undefined }))
    .addNode("act", async ({ memory, message, decision }) => {
      crash("after_decide", message.id);
      const reply = await act(db, message, decision);
      crash("after_act", message.id);
      return { reply, memory: remember(memory, decision, message.body, reply) };
    })
    .addEdge(START, "route").addEdge("route", "act").addEdge("act", END)
    .compile({ checkpointer });
  return {
    async turn(message) {
      const config = { configurable: { thread_id: message.phone }, durability: "sync" as const };
      const saved = await graph.getState(config);
      // A redelivered message whose run stopped part-way continues from its checkpoint instead of starting again.
      const interrupted = saved.next.length > 0 && saved.values.message?.id === message.id;
      return (await graph.invoke(interrupted ? null : { message }, config)).reply!;
    },
    close: async () => { await checkpointer.end(); },
  };
}

export const arms = { current, router: neoRouter, langgraph: langGraph };
export type ArmName = keyof typeof arms;
