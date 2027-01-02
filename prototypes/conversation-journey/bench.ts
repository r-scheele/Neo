// Runs every arm over every wording, each in its own database, with a real process restart before the last step.
// Then the fault runs: the worker dies mid-turn and the same inbound message is delivered again.
// It only creates new databases and new files, and removes only the databases it created.
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_MODEL_URL, DEFAULT_SERVER, Databases, assertLocalEnvironment, choices, databaseServer, modelUrl, prefix } from "./guard";
import { judge, steps, variants } from "./journey";
import { database, records } from "./neo";
import { runMigrations } from "../../platform/neo-api/src/shared/db";

// Everything is checked before the first connection or file.
assertLocalEnvironment(process.env);
const server = databaseServer(process.env.BENCH_POSTGRES ?? DEFAULT_SERVER);
const model = modelUrl(process.env.MODEL_URL ?? DEFAULT_MODEL_URL);
const selected = choices(process.env.BENCH_ARMS ?? "current,router,langgraph", ["current", "router", "langgraph"], "BENCH_ARMS");
const wordings = [...Array(variants).keys()].map(String);
const chosen = choices(process.env.BENCH_VARIANTS ?? wordings.join(","), wordings, "BENCH_VARIANTS").map(Number);
const namespace = `${prefix(process.env.BENCH_PREFIX ?? "journey")}_${randomBytes(6).toString("hex")}`;

const here = fileURLToPath(new URL(".", import.meta.url));
const out = process.env.BENCH_OUT ?? join(mkdtempSync(join(tmpdir(), "journey-")), "results.jsonl");
const faultsOut = out.replace(/\.jsonl$/, "") + ".faults.json";
// "wx" refuses a file or link that is already there, so no earlier result is ever replaced.
writeFileSync(out, "", { flag: "wx" });
writeFileSync(faultsOut, "", { flag: "wx" });

const passed = (name: string) => process.env[name] === undefined ? {} : { [name]: process.env[name]! };
// psql and the workers get only these, never the rest of the caller's settings.
const base = { LANGSMITH_TRACING: "false", LANGCHAIN_TRACING_V2: "false", ...passed("PATH"), ...passed("HOME"), ...passed("TMPDIR"), ...passed("PGPASSWORD") };
const databases = new Databases((sql) => { execFileSync("psql", ["-X", "-v", "ON_ERROR_STOP=1", server + "/postgres", "-qc", sql], { env: base, stdio: "pipe" }); });
let stopped = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => { stopped = true; });

function run(url: string, args: (string | number)[], env: Record<string, string> = {}) {
  if (stopped) throw new Error("Stopped.");
  const child = spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), here + "run.ts", ...args.map(String)], {
    cwd: here, stdio: ["ignore", "pipe", "inherit"], encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 600_000,
    env: { ...base, APP_ENV: "test", MOCK_WHATSAPP_PROVIDER: "true", MOCK_AI_PROVIDER: "true", MOCK_PAYMENT_PROVIDER: "true",
      ...passed("SCRIPTED"), MODEL_URL: model, BENCH_DATABASE_URL: url, ...env } });
  const lines = (child.stdout ?? "").split("\n").filter((line) => line.startsWith("RESULT\t")).map((line) => line.slice(7));
  return { status: child.status, lines };
}

async function main() {
  const template = `${namespace}_template`;
  databases.create(template);
  const seed = database(`${server}/${template}`);
  try { await runMigrations(seed); } finally { await seed.close(); }
  const fresh = (name: string) => { databases.create(name, template); return `${server}/${name}`; };

  const rows: any[] = [];
  for (const variant of chosen) for (const arm of selected) {
    const url = fresh(`${namespace}_${arm}_${variant}`);
    const phone = `+23480980007${variant}0`;
    for (const [from, to] of [[1, 8], [10, 10]]) {
      const { status, lines } = run(url, [arm, variant, from!, to!, phone]);
      for (const line of lines) { appendFileSync(out, line + "\n"); rows.push(JSON.parse(line)); }
      if (status !== 0) throw new Error(`${arm}/${variant} steps ${from}-${to} exited ${status}`);
    }
    process.stderr.write(`done ${arm} wording ${variant}\n`);
  }

  const faults: any[] = [];
  for (const arm of selected.filter((a) => a !== "current")) for (const point of ["after_decide", "after_act"]) {
    const url = fresh(`${namespace}_fault_${arm}_${point}`);
    const phone = "+2348098000799";
    run(url, [arm, 0, 1, 2, phone]);
    const died = run(url, [arm, 0, 3, 3, phone], { CRASH_AT: `${point}:${phone}-3-0` });
    const recovered = run(url, [arm, 0, 3, 3, phone]);
    const last = JSON.parse(recovered.lines.at(-1) ?? "null");
    if (!last) throw new Error(`${arm}/${point} gave no result after the restart`);
    const db = database(url);
    let state;
    try { state = await records(db); } finally { await db.close(); }
    faults.push({ arm, point, died: died.status === 86, recovered: recovered.status === 0, modelCallsAfterRestart: last.modelCalls,
      reminders: state.reminders.length, failures: judge(3, state, last.transcript.at(-1) ?? ""), transcript: last.transcript });
  }
  writeFileSync(faultsOut, JSON.stringify(faults, null, 1));

  const sum = (list: any[], key: string) => list.reduce((total, row) => total + row[key], 0);
  console.log("| arm | steps passed | journeys fully correct | model calls | input tokens | output tokens | median step ms | worst step ms |\n|---|---|---|---|---|---|---|---|");
  for (const arm of selected) {
    const mine = rows.filter((r) => r.arm === arm);
    const times = mine.map((r) => r.ms).sort((a, b) => a - b);
    console.log(`| ${arm} | ${mine.filter((r) => !r.failures.length).length}/${chosen.length * steps(0).length} | ${chosen.filter((v) => mine.filter((r) => r.variant === v).every((r) => !r.failures.length)).length}/${chosen.length} | ${sum(mine, "modelCalls")} | ${sum(mine, "inputTokens")} | ${sum(mine, "outputTokens")} | ${times[Math.floor(times.length / 2)]} | ${times.at(-1)} |`);
  }
  console.log("\nFault runs:", JSON.stringify(faults.map(({ transcript, ...rest }: any) => rest)));
  console.log("\nResults: " + out);
}

try { await main(); }
catch (error) { console.error((error as Error).message); process.exitCode = 1; }
finally { databases.dropAll(); }
process.exit();
