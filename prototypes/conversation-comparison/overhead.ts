// Scripted model that answers at once. Reports the time each arm adds per message, in memory, one conversation of 60 messages.
import "./local-only"; import type { Turn } from "./shared";
const name = process.argv[2]!; const t0 = performance.now(); const m: any = await import("./arms/" + name);
const arm = m[({ "ai-sdk": "aiSdk", "openai-agents": "openaiAgents" } as Record<string, string>)[name] ?? name](); const ms: number[] = [];
for (let i = 0; i < 60; i++) { const a = performance.now(); await arm.choose({ id: String(i), message: "Any news on the flat?", saved: "- home search: 1 bedroom in Karsana (active)", records: ["home search: 1 bedroom in Karsana"], offered: ["use_saved_record", "find_products", "talk", "ask_which"] } satisfies Turn); ms.push(performance.now() - a); if (!i) ms[0] = performance.now() - t0; }
const rest = ms.slice(10).sort((a, b) => a - b);
console.log(JSON.stringify({ arm: name, firstMessageIncludingLoadMs: Math.round(ms[0]!), medianMs: +rest[25]!.toFixed(1), p95Ms: +rest[47]!.toFixed(1), rssMB: Math.round(process.memoryUsage().rss / 1e6) })); process.exit(0);
