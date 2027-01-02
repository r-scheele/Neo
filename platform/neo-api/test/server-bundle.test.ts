import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import test, { before } from "node:test";

import { createAppServer } from "../src/entry/dev-server";
import { openDatabase, testPostgresDatabaseUrl } from "../src/shared/db";
import { readEnv } from "../src/shared/env";

const root = resolve(import.meta.dirname, "..");
// The image's own start command, so a wrong path or flag in the Dockerfile fails here and not at deploy.
const [init, separator, runtime, ...serverArgs] = JSON.parse(readFileSync(resolve(root, "Dockerfile"), "utf8").match(/^CMD (\[.*\])$/m)![1]!) as string[];
const PATHS = [
  "/", "/homes", "/docs", "/docs/openapi.json", "/assets/swagger-ui/swagger-ui.css", "/assets/landing/buyer-entry.jpg",
  "/assets/seed/catalogue/category-08/product-04.webp", "/docs/no-such-page",
];

before(() => {
  assert.deepEqual([init, separator, runtime], ["tini", "--", "node"]);
  execFileSync(process.execPath, ["scripts/build-server.mjs"], { cwd: root, stdio: "pipe" });
});

test("the production bundle migrates once, serves what the source serves and stops cleanly", { timeout: 120_000 }, async () => {
  const schema = `neo_test_bundle_${crypto.randomUUID().replaceAll("-", "")}`;
  const db = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: true });
  const source = { APP_ENV: "test", APP_URL: "http://127.0.0.1:3000", AUTH_SESSION_SECRET: "synthetic-bundle-session-key", PROCESS_ROLE: "web" };
  const databaseUrl = new URL(testPostgresDatabaseUrl());
  databaseUrl.searchParams.set("options", `-c search_path=${schema}`);
  const env = { ...source, DATABASE_URL: databaseUrl.toString(), HOST: "127.0.0.1" };
  try {
    await db.query("SELECT 1");
    const first = await startBundle(env);
    const applied = await db.query("SELECT id, applied_at FROM schema_migrations ORDER BY id");
    const local = createAppServer({ db, env: readEnv(env) }).listen(0, "127.0.0.1");
    try {
      await once(local, "listening");
      const localUrl = `http://127.0.0.1:${(local.address() as AddressInfo).port}`;
      for (const path of PATHS) assert.deepEqual(await snapshot(first.url + path), await snapshot(localUrl + path), path);
    } finally {
      await first.stop();
      local.closeAllConnections();
      await new Promise((done) => local.close(done));
    }
    await (await startBundle(env)).stop();
    assert.ok(applied.length > 100);
    assert.deepEqual(await db.query("SELECT id, applied_at FROM schema_migrations ORDER BY id"), applied);
  } finally {
    await db.close();
  }
});

test("a bundle that cannot start exits with an error that names the source file", async () => {
  const child = spawn(process.execPath, serverArgs, {
    cwd: root, env: { APP_ENV: "production" }, stdio: ["ignore", "ignore", "pipe"],
  });
  let output = "";
  child.stderr.on("data", (chunk) => { output += chunk; });
  const [code] = await once(child, "close");
  assert.equal(code, 1);
  assert.match(output, /src\/shared\/env\.ts:\d+/);
});

async function startBundle(env: Record<string, string>) {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const port = String((probe.address() as AddressInfo).port);
  await new Promise((done) => probe.close(done));
  const child = spawn(process.execPath, serverArgs, {
    cwd: root, env: { ...env, PORT: port }, stdio: ["ignore", "pipe", "inherit"],
  });
  const closed = once(child, "close");
  const url = `http://127.0.0.1:${port}`;
  await new Promise<void>((ready, failed) => {
    createInterface(child.stdout).on("line", (line) => { if (line === `Neo running at ${url}`) ready(); });
    void closed.then(([code]) => failed(new Error(`Bundle exited with ${code} before it was ready.`)));
  });
  return {
    url,
    async stop() {
      child.kill("SIGTERM");
      assert.deepEqual(await closed, [0, null]);
    },
  };
}

async function snapshot(url: string) {
  const response = await fetch(url);
  return { status: response.status, type: response.headers.get("content-type"), body: Buffer.from(await response.arrayBuffer()).toString("base64") };
}
