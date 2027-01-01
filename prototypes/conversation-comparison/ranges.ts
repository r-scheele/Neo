// ranges.ts <arm to compare with> <result files>: how each other arm differs from it on the untuned conversations. Whole conversations are
// resampled 10,000 times with a fixed seed, because messages in one conversation are not independent. The range is the middle 95%.
import { readFileSync } from "node:fs";
import { conversations } from "./conversations";
import { judge } from "./rules";
const [base, ...files] = process.argv.slice(2);
const accepted = new Map(conversations().flatMap((c) => c.turns.map((t, i) => [c.id + ":" + (i + 1), t.accept] as const)));
const rows = files.flatMap((f) => readFileSync(f, "utf8").trim().split("\n").map((l) => JSON.parse(l))).filter((r) => r.id.startsWith("untuned"))
  .map((r) => ({ arm: r.arm as string, id: r.id as string, key: `${r.id}:${r.turn}`, pass: judge(r.did, accepted.get(`${r.id}:${r.turn}`)!).pass }));
const against = new Map(rows.filter((r) => r.arm === base).map((r) => [r.key, r.pass])); if (!against.size) throw new Error(`No results for ${base}`);
for (const arm of new Set(rows.map((r) => r.arm))) { if (arm === base) continue; let seed = 7; const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const mine = rows.filter((r) => r.arm === arm), difference = (r: typeof mine[number]) => Number(r.pass) - Number(against.get(r.key)), by = new Map<string, number>();
  for (const r of mine) by.set(r.id, (by.get(r.id) ?? 0) + difference(r));
  const each = [...by.values()], sums = Array.from({ length: 10_000 }, () => each.reduce((sum) => sum + each[Math.floor(random() * each.length)]!, 0)).sort((a, b) => a - b);
  console.log(`${arm} against ${base}: wins ${mine.filter((r) => difference(r) > 0).length}, loses ${mine.filter((r) => difference(r) < 0).length}, 95% range ${sums[250]} to ${sums[9_750]}`); }
