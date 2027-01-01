import { readFileSync } from "node:fs";
import { conversations } from "./conversations";
import { judge } from "./rules";
// Judged again from the stored outcome, with the accepted outcomes as they are now.
const accepted = new Map(conversations().flatMap((c) => c.turns.map((t, i) => [c.id + ":" + (i + 1), t.accept] as const)));
const rows = process.argv.slice(2).flatMap((f) => readFileSync(f, "utf8").trim().split("\n").map((l) => JSON.parse(l)).map((r) => ({ ...r, ...judge(r.did, accepted.get(r.id + ":" + r.turn)!) })));
const share = (a: any[], f: (r: any) => unknown) => `${a.filter(f).length}/${a.length}`;
console.log("| arm | split | right action | right capability | right record | whole conversations | unwanted shopping | wrong change to a saved record offered | errors | median ms |\n|---|---|---|---|---|---|---|---|---|---|");
for (const arm of new Set(rows.map((r) => r.arm))) for (const split of ["tuned", "untuned"]) { const mine = rows.filter((r) => r.arm === arm && r.id.startsWith(split)); if (!mine.length) continue;
  const ids = [...new Set(mine.map((r) => r.id))], ms = mine.map((r) => r.ms).sort((a, b) => a - b);
  console.log(`| ${arm} | ${split} | ${share(mine, (r) => r.pass)} | ${share(mine, (r) => r.capability)} | ${share(mine.filter((r) => r.reference), (r) => r.pass)} | ${ids.filter((id) => mine.every((r) => r.id !== id || r.pass)).length}/${ids.length} | ${mine.filter((r) => r.shopping).length} | ${mine.filter((r) => r.wrongChange).length} | ${mine.filter((r) => r.did === "error").length} | ${ms[ms.length >> 1]} |`); }
