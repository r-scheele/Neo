import "../local-only";
import { Annotation, END, MemorySaver, START, StateGraph, type BaseCheckpointSaver } from "@langchain/langgraph";
import { decide, KEEP, line, type Choice, type Turn } from "../shared";
export function langgraph(checkpointer: BaseCheckpointSaver = new MemorySaver(), thread = crypto.randomUUID()) {
  const State = Annotation.Root({ turn: Annotation<Turn>(), choice: Annotation<Choice | undefined>(),
    earlier: Annotation<string[]>({ reducer: (old, next) => [...old, ...next].slice(-KEEP), default: () => [] }) });
  const graph = new StateGraph(State)
    .addNode("decide", async ({ turn, earlier }) => ({ choice: await decide(turn, earlier) }))
    .addNode("remember", ({ turn, choice }) => ({ earlier: [line(turn, choice!)] }))
    .addEdge(START, "decide").addEdge("decide", "remember").addEdge("remember", END).compile({ checkpointer });
  return { choose: async (turn: Turn) => (await graph.invoke({ turn, choice: undefined }, { configurable: { thread_id: thread }, durability: "sync" })).choice! };
}
