import "../local-only";
import OpenAI from "openai";
import { Agent, MemorySession, OpenAIChatCompletionsModel, Runner, setTracingDisabled, tool } from "@openai/agents";
import { ask, BASE_URL, INSTRUCTIONS, KEEP, TALK, toolset, type Choice, type Turn } from "../shared";
setTracingDisabled(true);
export function openaiAgents() {
  const session = new MemorySession();
  const model = new OpenAIChatCompletionsModel(new OpenAI({ apiKey: "local", baseURL: BASE_URL, maxRetries: 0 }) as never, "local");
  const runner = new Runner({ tracingDisabled: true });
  return { async choose(t: Turn): Promise<Choice> {
    let choice = TALK;
    const agent = new Agent({ name: "Neo", instructions: INSTRUCTIONS, model, modelSettings: { temperature: 0, toolChoice: "required" }, toolUseBehavior: "stop_on_first_tool",
      tools: toolset(t).map(({ name, description, input }) => tool({ name, description, parameters: input as never,
        execute: async (args) => { choice = { tool: name, args: args as Choice["args"] }; return "Neo has taken this over."; } })) });
    await runner.run(agent, ask(t), { session, maxTurns: 1, sessionInputCallback: (history, next) => [...history.slice(-KEEP * 3), ...next] });
    return choice;
  } };
}
