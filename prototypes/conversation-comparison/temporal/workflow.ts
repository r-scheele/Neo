import { condition, defineUpdate, proxyActivities, setHandler, continueAsNew, workflowInfo, allHandlersFinished } from "@temporalio/workflow";
import type { Choice, Turn } from "../shared";
const { decide } = proxyActivities<{ decide(t: Turn, earlier: string[]): Promise<Choice> }>({ startToCloseTimeout: "2 minutes", retry: { maximumAttempts: 1 } });
export const message = defineUpdate<Choice, [Turn]>("message");
// Same words as line() in shared.ts, which a workflow bundle cannot import because it reads the environment.
const line = (t: Turn, { tool, args }: Choice) => `- ${t.message.slice(0, 200)} (${tool}${tool === "use_saved_record" ? `: ${args.operation} ${args.record}` : ""})`;
export async function conversation(earlier: string[] = []): Promise<void> {
  let queue: Promise<unknown> = Promise.resolve();
  setHandler(message, (t) => { const mine = queue.then(async () => { const choice = await decide(t, earlier); earlier = [...earlier, line(t, choice)].slice(-6); return choice; });
    queue = mine.catch(() => undefined); return mine; });
  await condition(() => workflowInfo().continueAsNewSuggested && allHandlersFinished());
  await continueAsNew<typeof conversation>(earlier);
}
