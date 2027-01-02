import "../local-only";
import { assign, createActor, fromPromise, setup, waitFor, type Snapshot } from "xstate";
import { decide, KEEP, line, type Choice, type Turn } from "../shared";
const machine = setup({
  types: { context: {} as { earlier: string[]; turn?: Turn; choice?: Choice }, events: {} as { type: "message"; turn: Turn } },
  actors: { decide: fromPromise(({ input, signal }: { input: { turn: Turn; earlier: string[] }; signal: AbortSignal }) => decide(input.turn, input.earlier, signal)) },
}).createMachine({ id: "conversation", context: { earlier: [] }, initial: "waiting", states: {
  waiting: { on: { message: { target: "deciding", actions: assign({ turn: ({ event }) => event.turn, choice: undefined }) } } },
  deciding: { invoke: { src: "decide", input: ({ context }) => ({ turn: context.turn!, earlier: context.earlier }),
    onDone: { target: "waiting", actions: assign({ choice: ({ event }) => event.output,
      earlier: ({ context, event }) => [...context.earlier, line(context.turn!, event.output)].slice(-KEEP) }) }, onError: "failed" } },
  failed: { on: { message: { target: "deciding", actions: assign({ turn: ({ event }) => event.turn, choice: undefined }) } } },
} });
/** The host keeps the snapshot; XState has no store of its own. */
export function xstate(store: { load(): Promise<Snapshot<unknown> | undefined>; save(s: Snapshot<unknown>): Promise<void> } = memory()) {
  return { async choose(turn: Turn): Promise<Choice> {
    const actor = createActor(machine, { snapshot: await store.load() }).start();
    if (!(actor.getSnapshot().matches("deciding") && actor.getSnapshot().context.turn?.id === turn.id)) actor.send({ type: "message", turn });
    await store.save(actor.getPersistedSnapshot());
    const done = await waitFor(actor, (s) => !s.matches("deciding"), { timeout: 120_000 });
    await store.save(actor.getPersistedSnapshot());
    actor.stop();
    if (!done.context.choice) throw new Error("no decision");
    return done.context.choice;
  } };
}
function memory() { let kept: Snapshot<unknown> | undefined; return { load: async () => kept, save: async (s: Snapshot<unknown>) => { kept = structuredClone(s); } }; }
