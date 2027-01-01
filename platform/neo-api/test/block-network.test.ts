import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";

// 203.0.113.1 is reserved for documentation, so nothing is contacted even if the guard breaks.
const run = (code: string) => spawnSync(process.execPath, [
  "--import", "tsx", "--import", "./test/support/block-network.ts", "--input-type=module", "--eval", code,
], { encoding: "utf8", timeout: 30_000 });

for (const [client, code] of Object.entries({
  fetch: `await fetch("https://203.0.113.1/").catch(() => {});`,
  https: `import https from "node:https"; await new Promise((done) => https.get("https://203.0.113.1/").on("error", done));`,
  http: `import http from "node:http"; await new Promise((done) => http.get("http://203.0.113.1/").on("error", done));`,
  tls: `import tls from "node:tls"; await new Promise((done) => tls.connect(443, "203.0.113.1").on("error", done));`,
  net: `import net from "node:net"; await new Promise((done) => net.connect({ host: "203.0.113.1", port: 443 }).on("error", done));`,
})) {
  test(`a hidden outside ${client} connection is refused and fails the file`, () => {
    const result = run(code);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /refused 1 connection\(s\): 203\.0\.113\.1/);
  });
}

test("a connection to this machine still works", async () => {
  const server = createServer((_request, response) => response.end("ok"));
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  try {
    const { port } = server.address() as AddressInfo;
    await import("./support/block-network");
    assert.equal(await (await fetch(`http://127.0.0.1:${port}/`)).text(), "ok");
  } finally {
    server.close();
  }
});
