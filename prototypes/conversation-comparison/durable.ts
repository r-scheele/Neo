// durable.ts <arm> <step>: one process per step, so nothing survives in memory. Each framework uses its own PostgreSQL store; native uses one row.
// step 1: a message, answered. step 2: a second message, decided, then the process dies before the host acts. step 3: the same second message again.
import { claim } from "./benchmark-database";
import { decide, KEEP, line, type Choice, type Turn } from "./shared";
const [name = "", step = ""] = process.argv.slice(2), thread = "person-1", url = process.env.FW_DB ?? "";
if (!["native", "langgraph", "mastra", "temporal"].includes(name) || !["1", "2", "3"].includes(step)) throw new Error("durable.ts <native|langgraph|mastra|temporal> <1|2|3>");
// Temporal keeps its own state, so the three steps find each other by this name.
if (name === "temporal" && !process.env.THREAD) throw new Error("THREAD must be the same new name for all three Temporal steps.");
const own = name === "temporal" ? undefined : await claim(url, name, step), db = own?.db!;
const turnOf = (id: string, message: string): Turn => ({ id, message, saved: "- nothing", records: [], offered: ["talk", "ask_which"] });
let choose: (t: Turn) => Promise<Choice>, remembered: () => Promise<number>;
if (name === "native") { await db.query("CREATE TABLE IF NOT EXISTS turns (chat text PRIMARY KEY, state jsonb)");
  const load = async () => (await db.query("SELECT state FROM turns WHERE chat=$1", [thread])).rows[0]?.state ?? { earlier: [] }; remembered = async () => (await load()).earlier.length;
  choose = async (t) => { const s = await load(); if (s.id === t.id) return s.choice; const choice = await decide(t, s.earlier);
    await db.query("INSERT INTO turns VALUES ($1,$2) ON CONFLICT (chat) DO UPDATE SET state=EXCLUDED.state", [thread, { id: t.id, choice, earlier: [...s.earlier, line(t, choice)].slice(-KEEP) }]); return choice; };
} else if (name === "langgraph") { const { PostgresSaver } = await import("@langchain/langgraph-checkpoint-postgres"); const saver = PostgresSaver.fromConnString(url); await saver.setup();
  const arm = (await import("./arms/langgraph")).langgraph(saver, thread); choose = arm.choose; remembered = async () => ((await saver.getTuple({ configurable: { thread_id: thread } }))?.checkpoint.channel_values as any)?.earlier?.length ?? 0;
} else if (name === "mastra") { const { PostgresStore } = await import("@mastra/pg"); const store = new PostgresStore({ id: "neo", connectionString: url }); await store.init();
  choose = (await import("./arms/mastra")).mastra(store as never, thread).choose; remembered = async () => Number((await db.query("SELECT count(*) FROM mastra_messages")).rows[0].count);
} else { choose = (await import("./arms/temporal")).temporal(process.env.THREAD!).choose; remembered = async () => NaN; }
const before = await remembered(); const a = performance.now();
await choose(step === "1" ? turnOf("m1", "hello") : turnOf("m2", "and again"));
console.log(JSON.stringify({ arm: name, step, rememberedBefore: before, ms: Math.round(performance.now() - a) }));
if (step === "1") await own?.seal();
process.kill(process.pid, "SIGKILL");
