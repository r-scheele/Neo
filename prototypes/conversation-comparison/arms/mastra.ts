import "../local-only";
import { Agent } from "@mastra/core/agent";
import { createTool } from "@mastra/core/tools";
import { InMemoryStore, type MastraCompositeStore } from "@mastra/core/storage";
import { Memory } from "@mastra/memory";
import { ask, BASE_URL, INSTRUCTIONS, KEEP, TALK, toolset, type Choice, type Turn } from "../shared";
export function mastra(storage: MastraCompositeStore = new InMemoryStore() as never, thread = crypto.randomUUID()) {
  const memory = new Memory({ storage, options: { lastMessages: KEEP * 2, semanticRecall: false, workingMemory: { enabled: false } } });
  return { async choose(t: Turn): Promise<Choice> {
    const agent = new Agent({ id: "neo", name: "Neo", instructions: INSTRUCTIONS, model: { id: "local/local", url: BASE_URL, apiKey: "local" }, memory,
      tools: Object.fromEntries(toolset(t).map(({ name, description, input }) => [name, createTool({ id: name, description, inputSchema: input as never, execute: async () => "Neo has taken this over." })])) });
    const result = await agent.generate(ask(t), { memory: { thread, resource: "person" }, maxSteps: 1, toolChoice: "required", modelSettings: { temperature: 0, maxRetries: 0 } });
    const call = (result.toolCalls as any[])[0]; const p = call?.payload ?? call;
    return p ? { tool: p.toolName, args: p.args ?? p.input } : TALK;
  } };
}
