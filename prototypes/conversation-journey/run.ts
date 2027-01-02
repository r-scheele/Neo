// One worker process: runs steps [from, to] of one journey for one arm, and prints one line per step. It writes no file.
import { writeSync } from "node:fs";
import { arms, type ArmName, type Inbound } from "./arms";
import { assertLocalEnvironment, choices, runDatabase } from "./guard";
import { judge, steps, variants } from "./journey";
import { usage } from "./model";
import { database, records } from "./neo";

assertLocalEnvironment(process.env);
const [armArg, variant, from, to, phone] = process.argv.slice(2) as [string, string, string, string, string];
const armName = choices(armArg, Object.keys(arms) as ArmName[], "arm")[0]!;
if (![...Array(variants).keys()].map(String).includes(variant) || ![from, to].every((n) => /^([1-9]|10)$/.test(n)) || !/^\+234\d{10}$/.test(phone))
  throw new Error("Invalid wording, step range or test phone number.");
const url = runDatabase(process.env.BENCH_DATABASE_URL ?? "");
const db = database(url);
const arm = await arms[armName](db, url);
let n = 0;
for (const step of steps(Number(variant)).filter((s) => s.n >= Number(from) && s.n <= Number(to))) {
  const before = usage.length;
  const started = performance.now();
  const transcript: string[] = [];
  let reply = { body: "", controls: [] as { id: string; title: string }[] };
  let error: string | undefined;
  const send = async (body: string, type: Inbound["type"], shown = body) => {
    reply = await arm.turn({ id: `${phone}-${step.n}-${n++}`, phone, body, type });
    transcript.push(`them: ${shown}`, `neo: ${reply.body || "(no reply)"}${reply.controls.length ? " [" + reply.controls.map((c) => c.title).join(" | ") + "]" : ""}`);
  };
  try {
    for (const [index, words] of step.say.entries()) {
      // The follow-up answer is sent only if Neo asked for it.
      if (index && !/condition/i.test(reply.body)) break;
      await send(words, "text");
    }
    for (const wanted of step.taps ?? []) {
      const control = reply.controls.find((c) => wanted.test(c.title));
      if (control) await send(control.id, "interactive", `(taps ${control.title})`);
    }
  } catch (caught) { error = (caught as Error).message.slice(0, 300); }
  const state = await records(db);
  const failures = [...(error ? [`error: ${error}`] : []), ...judge(step.n, state, transcript.filter((t) => t.startsWith("neo:")).at(-1) ?? "")];
  const calls = usage.slice(before);
  writeSync(1, "RESULT\t" + JSON.stringify({ arm: armName, variant: Number(variant), step: step.n, pid: process.pid, ms: Math.round(performance.now() - started),
    modelCalls: calls.length, unanswered: calls.filter((c) => c.path.includes("no answer")).length, inputTokens: calls.reduce((a, c) => a + c.input, 0), outputTokens: calls.reduce((a, c) => a + c.output, 0),
    modelMs: Math.round(calls.reduce((a, c) => a + c.ms, 0)), failures, transcript }) + "\n");
}
await arm.close();
await db.close();
process.exit(0);
