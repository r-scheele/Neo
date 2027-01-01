import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// A preload inherited through NODE_OPTIONS could replace fetch and hide the connection from the guard. A nested
// runner must not report to this one.
const env = { ...process.env, NODE_OPTIONS: undefined, NODE_TEST_CONTEXT: undefined };
// 203.0.113.1 is reserved for documentation, so nothing is contacted even if the guard breaks.
const run = (code: string) => spawnSync(process.execPath, [
  "--import", "tsx", "--import", "./test/support/block-network.ts", "--input-type=module", "--eval", code,
], { encoding: "utf8", timeout: 30_000, env });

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

test("a hidden send by the real WhatsApp client is refused and fails the file", () => {
  // The same reserved address stands in for Meta's, so nothing is contacted even if the guard breaks.
  const result = run(`
    import { createMetaWhatsAppProvider } from "./src/shared/whatsapp-provider.ts";
    const meta = createMetaWhatsAppProvider({ appSecret: "fake", accessToken: "fake", phoneNumberId: "1", graphApiBaseUrl: "https://203.0.113.1" });
    await meta.sendMessage({ toPhoneNumber: "+2348000000000", messageType: "text", body: "hidden" }).then(() => console.log("SENT"), () => console.log("HIDDEN"));
  `);
  assert.equal(result.stdout.trim(), "HIDDEN", result.stderr);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /refused 1 connection\(s\): 203\.0\.113\.1/);
});

test("beside a clean file, a passing test that hides an outside fetch fails its own file", () => {
  const folder = mkdtempSync(join(tmpdir(), "neo-block-network-"));
  try {
    const guard = JSON.stringify(new URL("./support/block-network.ts", import.meta.url).href);
    const file = (name: string, body: string) => {
      const path = join(folder, name);
      writeFileSync(path, `import test from "node:test";\nimport ${guard};\ntest("${name.split(".")[0]} passes", async () => { ${body} });\n`);
      return path;
    };
    // The runner waits for a file's exit and output, not its error output, so the guard's last line can be lost there.
    // The file keeps its own copy of what the guard said.
    const said = join(folder, "said.txt");
    const keep = `const { appendFileSync } = await import("node:fs"); const say = console.error;
      console.error = (line) => { appendFileSync(${JSON.stringify(said)}, line + "\\n"); say(line); };`;
    const files = [file("clean.test.mjs", ""), file("hides.test.mjs", `${keep} await fetch("https://203.0.113.1/").catch(() => {});`)];
    const result = spawnSync(process.execPath, ["--test", "--import", import.meta.resolve("tsx"), "--test-reporter=tap", ...files],
      { encoding: "utf8", timeout: 60_000, env });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(readFileSync(said, "utf8"), /^Test network guard refused 1 connection\(s\): 203\.0\.113\.1$/m);
    for (const name of ["clean", "hides"]) assert.match(result.stdout, new RegExp(`^ok .*${name} passes`, "m"));
    assert.match(result.stdout, /^not ok .*hides\.test\.mjs/m);
    assert.doesNotMatch(result.stdout, /^not ok .*clean\.test\.mjs/m);
  } finally {
    rmSync(folder, { recursive: true });
  }
});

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
