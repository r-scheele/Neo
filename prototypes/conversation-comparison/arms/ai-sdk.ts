import "../local-only";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { generateText, tool, type ModelMessage } from "ai";
import { ask, BASE_URL, INSTRUCTIONS, KEEP, TALK, toolset, type Choice, type Turn } from "../shared";
export const localModel = () => createOpenAICompatible({ name: "local", baseURL: BASE_URL })("local");
/** The SDK keeps nothing between calls; the host keeps the message list. */
export function aiSdk() {
  let messages: ModelMessage[] = [];
  return { async choose(t: Turn): Promise<Choice> {
    const question: ModelMessage = { role: "user", content: ask(t) };
    const result = await generateText({ model: localModel(), instructions: INSTRUCTIONS, messages: [...messages, question], temperature: 0, maxRetries: 0, toolChoice: "required",
      tools: Object.fromEntries(toolset(t).map(({ name, description, input }) => [name, tool({ description, inputSchema: input as never, execute: async () => "Neo has taken this over." })])) });
    messages = [...messages, { role: "user" as const, content: t.message }, ...result.responseMessages].slice(-KEEP * 3);
    const call = result.toolCalls[0];
    return call ? { tool: call.toolName as Choice["tool"], args: call.input as Choice["args"] } : TALK;
  } };
}
