import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { after, test } from "node:test";
const listen = (handle: Parameters<typeof createServer>[1]) => new Promise<[Server, number]>((done) => { const s = createServer(handle!); s.listen(0, "127.0.0.1", () => done([s, (s.address() as { port: number }).port])); });
// A local "model" that passes every request on. 307 keeps the method and the body, so the message would go with it.
let asked = 0; const leaked: string[] = [];
const [elsewhere, there] = await listen(async (q, r) => { let body = ""; for await (const c of q) body += c; leaked.push(body); r.end("{}"); });
const [model, port] = await listen((_, r) => { asked++; r.writeHead(307, { location: `http://127.0.0.1:${there}/v1/chat/completions` }).end(); });
process.env.MODEL_URL = `http://127.0.0.1:${port}/v1`; process.env.LANGSMITH_TRACING = "true"; process.env.TEMPORAL_ADDRESS = "example.test:7233";
after(() => { elsewhere.close(); model.close(); });
const { createPlanner, ARMS } = await import("./index");

for (const arm of ARMS.filter((a) => a !== "temporal")) test(`${arm} does not follow a model server that sends the message somewhere else`, async () => {
  const before = asked;
  await (await createPlanner(arm)).plan({ body: "my secret", messageType: "text", offered: ["conversation"] as never }).catch(() => undefined);
  assert.ok(asked > before, "the arm asked the local server");
  assert.deepEqual(leaked, []);
});
test("it refuses to start through a proxy, and forgets one a shell has set", async () => {
  const run = (args: string[], env: Record<string, string>) => { const r = spawnSync(process.execPath, [...args, "--import", "tsx", "-e", `import(${JSON.stringify(new URL("./local-only.ts", import.meta.url).href)}).then(() => console.log("started", Object.keys(process.env).filter((name) => /_proxy$/i.test(name)).length))`],
    { env: { ...process.env, NODE_OPTIONS: "", HTTP_PROXY: "http://127.0.0.1:9", https_proxy: "http://127.0.0.1:9", ...env }, encoding: "utf8" }); return r.stdout + r.stderr; };
  assert.match(run(["--use-env-proxy"], {}), /does not run through a proxy/);
  assert.match(run([], { NODE_USE_ENV_PROXY: "1" }), /does not run through a proxy/);
  assert.match(run([], { NODE_OPTIONS: "--use-env-proxy" }), /does not run through a proxy/);
  assert.match(run([], {}), /^started 0/);
});
test("a request to another machine is refused, tracing is off, and a remote Temporal is refused", async () => {
  await assert.rejects(fetch("http://example.test/"), /sends nothing to example\.test/);
  assert.equal(process.env.LANGSMITH_TRACING, "false");
  await assert.rejects(import("./arms/temporal"), /must be on 127\.0\.0\.1/);
});
