// One factory for every arm. Each call returns a fresh planner that remembers only its own conversation.
import "./local-only";
import type { ConversationPlanner } from "../../platform/neo-api/src/shared/commerce-conversation-contracts";
import { BASE_URL, toPlan, turn, type Choice, type Turn } from "./shared";
export const ARMS = ["neo", "native", "langgraph", "xstate", "ai-sdk", "openai-agents", "mastra", "temporal"] as const;
export type Arm = (typeof ARMS)[number];
type Chooser = { choose(t: Turn): Promise<Choice> };
const choosers: Record<Exclude<Arm, "neo">, () => Promise<Chooser>> = {
  native: async () => (await import("./arms/native")).native(), langgraph: async () => (await import("./arms/langgraph")).langgraph(),
  xstate: async () => (await import("./arms/xstate")).xstate(), "ai-sdk": async () => (await import("./arms/ai-sdk")).aiSdk(),
  "openai-agents": async () => (await import("./arms/openai-agents")).openaiAgents(), mastra: async () => (await import("./arms/mastra")).mastra(), temporal: async () => (await import("./arms/temporal")).temporal(),
};
const root = process.env.NEO_ROOT ?? new URL("../..", import.meta.url).pathname;
export async function createPlanner(arm: string): Promise<ConversationPlanner> {
  if (!(ARMS as readonly string[]).includes(arm)) throw new Error("Unknown arm " + arm);
  if (arm === "neo") {
    const { createOpenAiConversationPlanner } = await import(root + "/whatsapp/neo-commerce/src/commerce-conversation.ts");
    return createOpenAiConversationPlanner({ apiKey: "local", model: "local", baseUrl: BASE_URL, requestTimeoutMs: 120_000, maximumAttempts: 1 });
  }
  const chooser = await choosers[arm as keyof typeof choosers](); let n = 0, last: string | undefined;
  return { name: "comparison-" + arm, async plan(input) {
    const now = turn(input, String(n++), last), choice = await chooser.choose(now);
    // What "it" can mean next: the record just opened, or nothing once another task starts.
    if (choice.tool === "use_saved_record") last = now.records.includes(String(choice.args.record)) ? String(choice.args.record) : last;
    else if (choice.tool !== "talk") last = undefined;
    return toPlan(choice);
  } };
}
