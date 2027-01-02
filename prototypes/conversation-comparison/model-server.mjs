// One local model for every arm: Apple's on-device model behind the two OpenAI-shaped endpoints the arms call.
// Listens on 127.0.0.1 only, sends nothing anywhere, writes no prompt or reply to disk. GET /stats returns counts.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const port = Number(process.env.MODEL_PORT ?? 8124);
const child = spawn(fileURLToPath(new URL("./fm", import.meta.url)), { stdio: ["pipe", "pipe", "inherit"] });
child.on("exit", (code) => { console.error("The model process stopped:", code); process.exit(1); });
const waiting = [];
createInterface({ input: child.stdout }).on("line", (line) => waiting.shift()(JSON.parse(line)));
// Greedy decoding: the same request gives the same answer, so a repeat is answered from memory and counted as such.
const seen = new Map();
const fresh = () => ({ requests: 0, repeated: 0, failed: 0, ms: [] });
let stats = fresh();
const ask = (request) => {
  const key = createHash("sha256").update(JSON.stringify(request)).digest("hex");
  stats.requests++;
  if (seen.has(key)) { stats.repeated++; return seen.get(key); }
  const answer = new Promise((resolve) => { waiting.push(resolve); child.stdin.write(JSON.stringify(request) + "\n"); });
  const counted = stats;
  answer.then((a) => { counted.ms.push(a.ms); if (a.error) counted.failed++; });
  seen.set(key, answer);
  return answer;
};

// Apple's guided output has no null, no empty list of allowed values, and forgets the order of fields. Neo's planner schema needs all three, so a
// nullable object becomes a choice between the word "none" and the object, and is turned back afterwards.
const NONE = { title: "none", type: "string", enum: ["none"] };
const nullable = (s) => Array.isArray(s?.type) && s.type.includes("object") && s.type.includes("null");
const impossible = (s) => s?.enum?.length === 0 || Object.entries(s?.properties ?? {}).some(([key, value]) => s.required?.includes(key) && !nullable(value) && impossible(value));
function express(s) {
  if (!s || typeof s !== "object") return s;
  if (nullable(s)) return impossible(s) ? NONE : { anyOf: [NONE, { ...express({ ...s, type: "object" }), title: "filled" }] };
  if (s.type === "array") return s.items?.enum?.length === 0 ? { ...s, items: { type: "string" }, minItems: 0, maxItems: 0 } : { ...s, items: express(s.items) };
  return s.properties ? { ...s, "x-order": Object.keys(s.properties), properties: Object.fromEntries(Object.entries(s.properties).map(([key, value]) => [key, express(value)])) } : s;
}
function restore(s, value) {
  if (nullable(s) && value === "none") return null;
  if (s?.properties && value && typeof value === "object") return Object.fromEntries(Object.keys(s.properties).filter((key) => key in value).map((key) => [key, restore(s.properties[key], value[key])]));
  return s?.type === "array" && Array.isArray(value) ? value.map((item) => restore(s.items, item)) : value;
}

const text = (content) => typeof content === "string" ? content : (content ?? []).map((part) => part.text ?? "").join("\n");
/** System text goes to the instructions; the rest becomes one transcript, tool calls and results included. */
function split(messages) {
  const isSystem = (m) => m.role === "system" || m.role === "developer";
  const rest = messages.filter((m) => !isSystem(m) && m.type !== "reasoning");
  const line = (m) => m.role === "tool" ? `Tool result: ${text(m.content)}`
    : m.tool_calls?.length ? `Neo chose: ${m.tool_calls.map((c) => `${c.function.name} ${c.function.arguments}`).join("; ")}`
    : `${m.role === "assistant" ? "Neo" : "Customer"}: ${text(m.content)}`;
  return { system: messages.filter(isSystem).map((m) => text(m.content)).join("\n"),
    prompt: rest.length === 1 && rest[0].role === "user" ? text(rest[0].content) : rest.map(line).join("\n") };
}
function chat(body) {
  const { system, prompt } = split(body.messages);
  const max = body.max_tokens ?? body.max_completion_tokens ?? 400;
  if (!body.tools?.length) return { system, prompt, max };
  const described = body.tools.map(({ function: f }) => `- ${f.name}: ${f.description}`).join("\n");
  const call = ({ function: f }) => ({ title: f.name, type: "object", required: ["tool", ...Object.keys(f.parameters?.properties ?? {})],
    "x-order": ["tool", ...Object.keys(f.parameters?.properties ?? {})], properties: { tool: { enum: [f.name] }, ...f.parameters?.properties } });
  const options = body.tools.map(call);
  if (body.tool_choice !== "required") options.push({ title: "plain_reply", type: "object", required: ["tool", "text"], "x-order": ["tool", "text"],
    properties: { tool: { enum: ["plain_reply"] }, text: { type: "string" } } });
  return { system: `${system}\n\nTools:\n${described}${body.tool_choice !== "required" ? "\n- plain_reply: Answer in words without a tool." : ""}`, prompt, max,
    schema: { anyOf: options } };
}

createServer(async (request, response) => {
  const send = (status, value) => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(value)); };
  if (request.url === "/stats") { const now = stats; if (request.method === "DELETE") stats = fresh(); return send(200, now); }
  let raw = ""; for await (const chunk of request) raw += chunk;
  const body = JSON.parse(raw);
  const usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, input_tokens: 0, output_tokens: 0 };
  if (request.url === "/v1/responses") {
    const input = typeof body.input === "string" ? [{ role: "user", content: body.input }] : body.input;
    const schema = body.text?.format?.schema;
    const found = await ask({ ...split(input), max: body.max_output_tokens ?? 1200, schema: express(schema) });
    if (found.error) return send(500, { error: { message: found.error } });
    const answer = { text: schema ? JSON.stringify(restore(schema, JSON.parse(found.text))) : found.text };
    return send(200, { id: "local", object: "response", status: "completed", model: "local", output_text: answer.text, usage,
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: answer.text, annotations: [] }] }] });
  }
  if (request.url !== "/v1/chat/completions") return send(404, { error: { message: "not served here" } });
  const answer = await ask(chat(body));
  if (answer.error) return send(500, { error: { message: answer.error } });
  let message = { role: "assistant", content: answer.text };
  if (body.tools?.length) {
    const { tool, ...args } = JSON.parse(answer.text);
    message = tool === "plain_reply" ? { role: "assistant", content: args.text }
      : { role: "assistant", content: null, tool_calls: [{ id: "call_" + stats.requests, type: "function", function: { name: tool, arguments: JSON.stringify(args) } }] };
  }
  send(200, { id: "local", object: "chat.completion", created: 0, model: "local", usage,
    choices: [{ index: 0, message, finish_reason: message.tool_calls ? "tool_calls" : "stop" }] });
}).listen(port, "127.0.0.1", () => console.log("http://127.0.0.1:" + port));
