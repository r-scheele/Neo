import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import test from "node:test";

import type { AppDatabase } from "../src/shared/db";
import type { RuntimeEnv } from "../src/shared/env";
import { createCertifiedUploadStorage, type ProviderCertificationGate } from "../src/shared/provider-certification";
import { createMinioCanaryStorageFromEnv, createUploadStorageFromEnv } from "../src/shared/uploads";

async function withStorageServer(
  handle: (req: IncomingMessage, res: ServerResponse) => Promise<void>,
  run: (env: RuntimeEnv) => Promise<void>,
) {
  const server = createServer((req, res) => { void handle(req, res).catch(error => { res.destroy(error); }); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  try {
    await run({
      APP_ENV: "test", MOCK_UPLOAD_PROVIDER: false, UPLOAD_PROVIDER: "minio",
      MINIO_ENDPOINT: `http://127.0.0.1:${address.port}`, MINIO_BUCKET: "neo-private",
      MINIO_ACCESS_KEY: "local-storage-access", MINIO_SECRET_KEY: "local-storage-secret", MINIO_REGION: "af-south-1",
    } as RuntimeEnv);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}

async function body(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

test("private S3-compatible uploads preserve bucket creation, signed paths, content type and binary round trips", async () => {
  let bucketExists = false;
  const stored = new Map<string, Buffer>();
  const operations: string[] = [];
  const bytes = Buffer.from([0, 255, 137, 80, 78, 71, 13, 10]);
  await withStorageServer(async (req, res) => {
    const path = new URL(req.url!, "http://local").pathname;
    operations.push(`${req.method} ${path}`);
    assert.match(req.headers.authorization ?? "", /Credential=local-storage-access\/\d{8}\/af-south-1\/s3\/aws4_request/);
    if (path === "/neo-private/") {
      if (req.method === "HEAD") { res.writeHead(bucketExists ? 200 : 404).end(); return; }
      assert.equal(req.method, "PUT");
      assert.match((await body(req)).toString(), /<LocationConstraint>af-south-1<\/LocationConstraint>/);
      bucketExists = true;
      res.writeHead(200).end();
      return;
    }
    assert.equal(path, "/neo-private/receipts/paid%20%2B%20rent.png");
    assert.ok(bucketExists);
    if (req.method === "PUT") {
      assert.equal(req.headers["content-type"], "image/png");
      stored.set(path, await body(req));
      res.writeHead(200).end();
    } else if (req.method === "GET") {
      res.writeHead(200, { "content-type": "image/png" }).end(stored.get(path));
    } else if (req.method === "HEAD") {
      res.writeHead(stored.has(path) ? 200 : 404).end();
    } else {
      assert.equal(req.method, "DELETE");
      stored.delete(path);
      res.writeHead(204).end();
    }
  }, async env => {
    const storage = createUploadStorageFromEnv(env);
    await storage.put("receipts/paid + rent.png", { contentType: "image/png", data: bytes });
    assert.deepEqual(await storage.get("receipts/paid + rent.png"), bytes);
    const canary = createMinioCanaryStorageFromEnv(env);
    assert.equal(await canary.bucketExists(), true);
    assert.equal(await canary.objectExists("receipts/paid + rent.png"), true);
    assert.deepEqual(await canary.get("receipts/paid + rent.png"), bytes);
    await canary.put("receipts/paid + rent.png", { contentType: "image/png", data: bytes });
    assert.deepEqual(await createUploadStorageFromEnv(env).get("receipts/paid + rent.png"), bytes);
    await storage.remove("receipts/paid + rent.png");
    assert.equal(await canary.objectExists("receipts/paid + rent.png"), false);
    await canary.remove("receipts/paid + rent.png");
  });
  assert.equal(operations.filter(op => op === "PUT /neo-private/").length, 1);
  assert.equal(stored.size, 0);
});

test("storage canary distinguishes missing buckets and objects from denied credentials without creating anything", async () => {
  const methods: string[] = [];
  await withStorageServer(async (req, res) => {
    methods.push(req.method!);
    const invalid = req.headers.authorization?.includes("Credential=invalid-provider-canary-access/");
    res.writeHead(invalid ? 403 : 404).end();
  }, async env => {
    const canary = createMinioCanaryStorageFromEnv(env);
    assert.equal(await canary.bucketExists(), false);
    assert.equal(await canary.objectExists("missing.png"), false);
    const invalid = createMinioCanaryStorageFromEnv(env, "invalid");
    await assert.rejects(invalid.bucketExists(), error => (error as { $metadata?: { httpStatusCode: number } }).$metadata?.httpStatusCode === 403);
    await assert.rejects(invalid.objectExists("private.png"), error => (error as { $metadata?: { httpStatusCode: number } }).$metadata?.httpStatusCode === 403);
    await assert.rejects(invalid.get("private.png"));
    await assert.rejects(invalid.put("private.png", { contentType: "image/png", data: Buffer.from("private") }));
    await assert.rejects(invalid.remove("private.png"));
  });
  assert.deepEqual(methods, ["HEAD", "HEAD", "HEAD", "HEAD", "GET", "PUT", "DELETE"]);
});

test("private upload initialization never treats denied bucket access as a missing bucket", async () => {
  const methods: string[] = [];
  await withStorageServer(async (req, res) => {
    methods.push(req.method!);
    res.writeHead(403).end();
  }, async env => {
    const storage = createUploadStorageFromEnv(env);
    await assert.rejects(storage.put("private.png", { contentType: "image/png", data: Buffer.from("private") }));
  });
  assert.deepEqual(methods, ["HEAD"]);
});

test("reading a part of a private file asks storage for that part only, also through the certified storage", async () => {
  const bytes = Buffer.from("0123456789");
  const asked: (string | undefined)[] = [];
  await withStorageServer(async (req, res) => {
    if (req.method === "HEAD") { res.writeHead(200).end(); return; }
    asked.push(req.headers.range);
    const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? "")!;
    res.writeHead(206, { "content-range": `bytes ${start}-${end}/${bytes.length}` }).end(bytes.subarray(Number(start), Number(end) + 1));
  }, async env => {
    const storage = createCertifiedUploadStorage({} as AppDatabase, createUploadStorageFromEnv(env), {} as ProviderCertificationGate);
    assert.deepEqual(await storage.getRange!("walk.mp4", 2, 4, 10), Buffer.from("234"));
  });
  assert.deepEqual(asked, ["bytes=2-4"]);
});

test("a part from storage is used only when it is exactly the part and the file size that were asked for", { timeout: 60_000 }, async () => {
  const wrong: [string, number, Record<string, string>, string][] = [
    ["whole file, range ignored", 200, {}, "0123456789"],
    ["no range named", 206, {}, "234"],
    ["other bytes, same length", 206, { "content-range": "bytes 3-5/10" }, "345"],
    ["start of the file, same length", 206, { "content-range": "bytes 0-2/10" }, "012"],
    ["other end", 206, { "content-range": "bytes 2-5/10" }, "234"],
    ["other file size", 206, { "content-range": "bytes 2-4/11" }, "234"],
    ["unknown file size", 206, { "content-range": "bytes 2-4/*" }, "234"],
    ["no file size", 206, { "content-range": "bytes 2-4" }, "234"],
    ["not satisfied form", 206, { "content-range": "bytes */10" }, "234"],
    ["backwards", 206, { "content-range": "bytes 4-2/10" }, "234"],
    ["other unit", 206, { "content-range": "items 2-4/10" }, "234"],
    ["request form", 206, { "content-range": "bytes=2-4/10" }, "234"],
    ["more behind it", 206, { "content-range": "bytes 2-4/10, bytes 5-7/10" }, "234"],
    ["not numbers", 206, { "content-range": "bytes a-b/c" }, "234"],
    ["empty", 206, { "content-range": "" }, "234"],
    ["right name, one byte too many", 206, { "content-range": "bytes 2-4/10" }, "2345"],
    ["right name, one byte too few", 206, { "content-range": "bytes 2-4/10" }, "23"],
  ];
  for (const chunked of [false, true]) for (const [name, status, headers, body] of wrong) {
    await withStorageServer(async (req, res) => {
      if (req.method === "HEAD") { res.writeHead(200).end(); return; }
      res.writeHead(status, { ...headers, ...(chunked ? {} : { "content-length": String(body.length) }) });
      res.write(body); res.end();
    }, async env => { assert.equal(await createUploadStorageFromEnv(env).getRange!("walk.mp4", 2, 4, 10), undefined, `${name}${chunked ? ", chunked" : ""}`); });
  }
});

test("storage that sends more than the part is stopped, not read to the end", { timeout: 60_000 }, async () => {
  const size = 16_000_000, asked = 1_000_000;
  for (const [name, headers] of [["without a length", {}], ["with a larger length", { "content-length": "400000000" }]] as const) {
    let sent = 0, closed: () => void = () => undefined;
    const stopped = new Promise<string>(resolve => { closed = () => resolve("stopped"); });
    await withStorageServer(async (req, res) => {
      if (req.method === "HEAD") { res.writeHead(200).end(); return; }
      res.on("close", closed);
      res.writeHead(206, { "content-range": `bytes 0-${asked - 1}/${size}`, ...headers });
      const chunk = Buffer.alloc(65_536);
      while (!res.destroyed && sent < 400_000_000) { sent += chunk.length; if (!res.write(chunk)) await Promise.race([new Promise(resolve => res.once("drain", resolve)), stopped]); }
    }, async env => {
      assert.equal(await createUploadStorageFromEnv(env).getRange!("walk.mp4", 0, asked - 1, size), undefined, name);
      assert.equal(await Promise.race([stopped, new Promise(resolve => setTimeout(resolve, 5_000, "still sending").unref())]), "stopped", name);
    });
    // What the sockets of both sides hold comes on top of the part itself.
    assert.ok(sent < 20_000_000, `${name}: ${sent} bytes sent`);
  }
});

test("a read from storage ends when the person it is for has gone", { timeout: 60_000 }, async () => {
  for (const stall of ["before the answer", "in the middle"]) {
    let asked = 0, open = 0, entered: () => void = () => undefined;
    await withStorageServer(async (req, res) => {
      if (req.method === "HEAD") { res.writeHead(200).end(); return; }
      asked += 1; open += 1; res.on("close", () => { open -= 1; });
      if (stall === "in the middle") { res.writeHead(req.headers.range ? 206 : 200, { "content-length": "3000", ...(req.headers.range ? { "content-range": "bytes 0-2999/9000" } : {}) }); res.write(Buffer.alloc(100)); }
      entered();
    }, async env => {
      const storage = createCertifiedUploadStorage({} as AppDatabase, createUploadStorageFromEnv(env), {} as ProviderCertificationGate);
      for (const [name, read] of [["part", (signal: AbortSignal) => storage.getRange!("walk.mp4", 0, 2_999, 9_000, signal)], ["whole", (signal: AbortSignal) => storage.get("walk.mp4", signal)]] as const) {
        const gone = new AbortController(), arrived = new Promise<void>(resolve => { entered = resolve; });
        const result = read(gone.signal).then(() => "read", () => "ended");
        await arrived; await new Promise(resolve => setTimeout(resolve, 50));
        assert.equal(open, 1, `${name} ${stall}`);
        gone.abort();
        assert.equal(await Promise.race([result, new Promise(resolve => setTimeout(resolve, 1_000, "still waits").unref())]), "ended", `${name} ${stall}`);
        for (let turn = 0; open > 0 && turn < 100; turn++) await new Promise(resolve => setTimeout(resolve, 10));
        assert.equal(open, 0, `${name} ${stall}: the connection to storage is closed`);
      }
      assert.equal(asked, 2, "an ended read is not tried again");
      await assert.rejects(storage.getRange!("walk.mp4", 0, 2_999, 9_000, AbortSignal.abort()));
      assert.equal(asked, 2, "nothing is asked for someone who has already gone");
    });
  }
});
