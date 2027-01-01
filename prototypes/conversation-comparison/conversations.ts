// Reads conversations.txt. Every message has one or more accepted outcomes, written before any arm was run on it.
import { readFileSync } from "node:fs";
export type Saved = { kind: "home_search" | "reminder" | "item_request" | "listing"; state: string; label: string };
export type Conversation = { id: string; split: "tuned" | "untuned"; title: string; saved: Saved[]; turns: { say: string; accept: string[] }[] };
const OPS = ["show", "continue", "revise", "pause", "resume", "cancel", "complete"], PLAIN = ["talk", "which", "shop", "browse", "alert", "remind", "sell", "order", "delete"];
export function conversations(file = new URL("./conversations.txt", import.meta.url)): Conversation[] {
  const sets = new Map<string, Saved[]>(), out: Conversation[] = []; let split: Conversation["split"] = "tuned";
  for (const [n, line] of readFileSync(file, "utf8").split("\n").entries()) {
    const bad = (why: string) => new Error(`Line ${n + 1}: ${why}`);
    if (!line.trim() || line.startsWith("# ")) continue;
    if (line.startsWith("@")) { const [, name, rest] = /^@(\w+) =\s*(.*)$/.exec(line) ?? (() => { throw bad("set"); })();
      sets.set(name!, rest!.split(";").map((s) => s.trim()).filter(Boolean).map((s) => { const [kind, state, ...label] = s.split(" "); return { kind, state, label: label.join(" ") } as Saved; })); continue; }
    if (line.startsWith("## ")) { split = line.slice(3) as never; continue; }
    if (line.startsWith("= ")) { const [set, title] = line.slice(2).split(" | "); const saved = sets.get(set!); if (!saved) throw bad("unknown set");
      out.push({ id: `${split}-${out.filter((c) => c.split === split).length + 1}`, split, title: title!, saved, turns: [] }); continue; }
    const at = line.lastIndexOf(" => "); const current = out.at(-1); if (at < 0 || !current) throw bad("turn");
    const accept = line.slice(at + 4).split(" / ");
    for (const a of accept) { if (PLAIN.includes(a)) continue; const [op, ...name] = a.split(" "); const word = name.join(" ");
      if (!OPS.includes(op!) || (word !== "any" && current.saved.filter((s) => s.label.includes(word)).length !== 1)) throw bad("outcome " + a); }
    current.turns.push({ say: line.slice(0, at), accept });
  }
  return out;
}
if (process.argv[1]?.endsWith("conversations.ts")) { const all = conversations(); const c = (f: (x: Conversation) => boolean) => all.filter(f);
  console.log(all.length, "conversations", c((x) => x.split === "tuned").length, "used for tuning,", c((x) => x.split === "untuned").length, "not;", all.flatMap((x) => x.turns).length, "messages;", c((x) => x.turns.length > 1).length, "with more than one"); }
