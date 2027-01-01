// No model. Answers at once with a fixed choice, so only the framework's own work is measured. Counts calls.
import { createServer } from "node:http";
let calls = 0;
createServer(async (q, r) => { let raw = ""; for await (const c of q) raw += c; r.setHeader("content-type", "application/json");
  if (q.url === "/stats") { if (q.method === "DELETE") calls = 0; return r.end(JSON.stringify({ calls })); }
  calls++; await new Promise((d) => setTimeout(d, Number(process.env.DELAY ?? 0)));
  r.end(JSON.stringify({ id: "s", object: "chat.completion", created: 0, model: "local", usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    choices: [{ index: 0, finish_reason: "tool_calls", message: { role: "assistant", content: null, tool_calls: [{ id: "c" + calls, type: "function", function: { name: "talk", arguments: "{}" } }] } }] }));
}).listen(Number(process.env.PORT ?? 8126), "127.0.0.1", () => console.log("stub ready"));
