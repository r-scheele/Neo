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
    assert.deepEqual(await storage.getRange!("walk.mp4", 2, 4), { data: Buffer.from("234"), size: 10 });
  });
  assert.deepEqual(asked, ["bytes=2-4"]);
});
