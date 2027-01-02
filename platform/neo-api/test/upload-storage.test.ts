import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import test from "node:test";

import type { AppDatabase } from "../src/shared/db";
import type { RuntimeEnv } from "../src/shared/env";
import { createCertifiedUploadStorage, type ProviderCertificationGate } from "../src/shared/provider-certification";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import { createUser } from "../src/commerce/commerce";
import {
  createMinioCanaryStorageFromEnv, createPrivateUpload, createUploadStorageFromEnv, removePrivateUpload, UploadStorageTimeoutError, type UploadStorage,
} from "../src/shared/uploads";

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

const FAST_LIMITS = { totalMs: 1_500, bytesPerSecond: 1_000_000 };
const PNG = { contentType: "image/png", data: Buffer.alloc(100_000, 1) };

/** Fails with `does not answer` instead of waiting for ever. */
async function outcome(work: Promise<unknown>): Promise<string> {
  let timer!: ReturnType<typeof setTimeout>;
  const late = new Promise<string>(resolve => { timer = setTimeout(() => resolve("does not answer"), 6_000); });
  try { return await Promise.race([work.then(() => "ok", error => error instanceof UploadStorageTimeoutError ? "timeout" : `other: ${error}`), late]); }
  finally { clearTimeout(timer); }
}

/** Counts the sockets the storage client leaves open. */
function countSockets(req: IncomingMessage, open: Set<unknown>) {
  if (open.has(req.socket)) return;
  open.add(req.socket);
  req.socket.on("close", () => open.delete(req.socket));
}

test("silent storage ends every operation with one clear error and leaves no socket open", { timeout: 60_000 }, async () => {
  for (const bucketAnswers of [false, true]) {
    const open = new Set<unknown>();
    let attempts = 0;
    await withStorageServer(async (req, res) => {
      attempts += 1;
      countSockets(req, open);
      req.resume();
      if (bucketAnswers && req.method === "HEAD") res.writeHead(200).end();
    }, async env => {
      const storage = createUploadStorageFromEnv(env, FAST_LIMITS);
      const results = await Promise.all([outcome(storage.put("a.png", PNG)), outcome(storage.get("a.png")), outcome(storage.getRange!("a.png", 0, 99, PNG.data.length)), outcome(storage.remove("a.png"))]);
      assert.deepEqual(results, ["timeout", "timeout", "timeout", "timeout"]);
      // The connection of an answered bucket check may stay open for the next request.
      for (let turn = 0; open.size > Number(bucketAnswers) && turn < 100; turn++) await new Promise(resolve => setTimeout(resolve, 10));
      assert.ok(open.size <= Number(bucketAnswers), `${open.size} sockets left`);
    });
    assert.equal(attempts, bucketAnswers ? 5 : 1, "one bucket check for all four, then one request each");
  }
});

test("a file that stops halfway or only drips ends in time, and slow but working storage does not", { timeout: 60_000 }, async () => {
  const open = new Set<unknown>();
  let size = 0;
  await withStorageServer(async (req, res) => {
    countSockets(req, open);
    if (req.method === "HEAD") { res.writeHead(200).end(); return; }
    if (req.method === "PUT") {
      for await (const chunk of req) { size += chunk.length; await new Promise(resolve => setTimeout(resolve, chunk.length / 2_000)); }
      res.writeHead(200).end();
      return;
    }
    res.writeHead(200, { "content-length": "100000" });
    res.write(Buffer.alloc(1_000));
    if (req.url!.includes("drip")) {
      const drip = setInterval(() => res.write(Buffer.alloc(1)), 50);
      res.on("close", () => clearInterval(drip));
    }
  }, async env => {
    const storage = createUploadStorageFromEnv(env, FAST_LIMITS);
    // About 2 MB per second: longer than the 1.5 s that an operation without a file gets.
    const video = Buffer.alloc(4_000_000, 1);
    assert.equal(await outcome(storage.put("slow.mp4", { contentType: "video/mp4", data: video })), "ok");
    assert.equal(size, video.length);
    assert.deepEqual(await Promise.all([outcome(storage.get("half.png")), outcome(storage.get("drip.png"))]), ["timeout", "timeout"]);
    // The connection that carried the finished upload may stay open for the next request.
    for (let turn = 0; open.size > 1 && turn < 100; turn++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(open.size <= 1, `${open.size} sockets left`);
  });
});

test("sixty operations at once do not lose their time waiting for a connection", { timeout: 30_000 }, async () => {
  const waiting: ServerResponse[] = [];
  await withStorageServer(async (req, res) => {
    if (req.method === "HEAD") { res.writeHead(200).end(); return; }
    waiting.push(res);
    if (waiting.length === 60) for (const answer of waiting) answer.writeHead(200).end("file");
  }, async env => {
    const storage = createUploadStorageFromEnv(env, FAST_LIMITS);
    const results = await Promise.all(Array.from({ length: 60 }, (_, index) => outcome(storage.get(`${index}.png`))));
    assert.deepEqual(new Set(results), new Set(["ok"]));
  });
});

test("the retries of the storage client share one total limit", { timeout: 30_000 }, async () => {
  let attempts = 0;
  await withStorageServer(async (req, res) => {
    attempts += 1;
    req.resume();
    setTimeout(() => res.writeHead(503).end(), 1_000);
  }, async env => assert.equal(await outcome(createUploadStorageFromEnv(env, FAST_LIMITS).get("a.png")), "timeout"));
  assert.equal(attempts, 2, "the third attempt no longer fits");
});

test("storage works again after a failed bucket check, without a restart", async () => {
  let healthy = false;
  await withStorageServer(async (req, res) => { req.resume(); res.writeHead(healthy ? 200 : 403).end(); }, async env => {
    const storage = createUploadStorageFromEnv(env);
    await assert.rejects(storage.put("a.png", PNG));
    healthy = true;
    await storage.put("a.png", PNG);
  });
});

test("a private upload keeps its record while its file may still be in storage", async t => {
  const db = openTestDatabase();
  t.after(() => db.close());
  await runMigrations(db);
  const owner = await createUser(db, { phoneNumber: "+2348000000931", roles: ["buyer"] });
  const files = new Set<string>();
  let state: "works" | "late" | "silent" = "late";
  const storage: UploadStorage = {
    async get() { return PNG.data; },
    async put(key) { files.add(key); if (state === "late") throw new UploadStorageTimeoutError(); },
    async remove(key) { if (state === "silent") throw new UploadStorageTimeoutError(); files.delete(key); },
  };
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
  const save = () => createPrivateUpload(db, storage, {
    ownerUserId: owner.id, purpose: "payment_receipt", file: { contentType: "image/png", data: png, fileName: "receipt.png" },
  });
  const recorded = async () => (await db.query<{ storage_key: string }>("SELECT storage_key FROM private_uploads")).map(row => row.storage_key).sort();
  // The upload timed out, but the file did arrive.
  await assert.rejects(save(), UploadStorageTimeoutError);
  assert.equal(files.size, 1);
  assert.deepEqual(await recorded(), [...files], "erasure can still find the file");

  state = "works";
  const upload = await save();
  // A failed read loses the new row only when the enclosing transaction rolls back.
  const lost = new Error("Database disconnected");
  const read = t.mock.method(db, "queryOne", async () => { throw lost; });
  await assert.rejects(db.transaction(save), lost);
  assert.deepEqual(await recorded(), [...files].sort());
  await assert.rejects(save(), lost);
  read.mock.restore();
  assert.equal(files.size, 3);
  assert.deepEqual(await recorded(), [...files].sort());
  state = "silent";
  await removePrivateUpload(db, storage, upload.id);
  assert.deepEqual(await recorded(), [...files].sort(), "a file that could not be removed keeps its record");
  state = "works";
  await removePrivateUpload(db, storage, upload.id);
  assert.equal(files.has(upload.storageKey), false);
  assert.deepEqual(await recorded(), [...files].sort());
});

test("only a rolled-back upload retries a stalled delete within the original deadline", { timeout: 30_000 }, async t => {
  const db = openTestDatabase();
  t.after(() => db.close());
  await runMigrations(db);
  const owner = await createUser(db, { phoneNumber: "+2348000000932", roles: ["buyer"] });
  const files = new Set<string>();
  const deletes: string[] = [];
  let failure: "once" | "always" | "denied" = "once";
  await withStorageServer(async (req, res) => {
    const key = new URL(req.url!, "http://local").pathname.slice("/neo-private/".length);
    await body(req);
    if (req.method === "PUT") files.add(key);
    if (req.method === "DELETE") {
      deletes.push(key);
      if (failure === "denied") { res.writeHead(403).end(); return; }
      if (failure === "always" || deletes.length === 1) return;
      files.delete(key);
    }
    res.writeHead(200).end();
  }, async env => {
    const storage = createUploadStorageFromEnv(env, FAST_LIMITS);
    const save = () => createPrivateUpload(db, storage, {
      ownerUserId: owner.id, purpose: "payment_receipt",
      file: { contentType: "image/jpeg", data: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16]), fileName: "receipt.jpg" },
    });
    const good = await save();
    const lost = new Error("Database disconnected");
    const read = t.mock.method(db, "queryOne", async () => { throw lost; });
    await assert.rejects(db.transaction(save), lost);
    assert.equal(deletes.length, 2);
    assert.equal(deletes[0], deletes[1]);
    assert.deepEqual([...files], [good.storageKey]);
    failure = "always";
    const start = performance.now();
    await assert.rejects(db.transaction(save), lost);
    assert.ok(performance.now() - start < FAST_LIMITS.totalMs * 1.6);
    assert.equal(deletes.length, 4);
    failure = "denied";
    await assert.rejects(db.transaction(save), lost);
    assert.equal(deletes.length, 5);
    await assert.rejects(save(), lost);
    read.mock.restore();
    assert.equal(deletes.length, 5);
    assert.ok(!deletes.includes(good.storageKey));
    assert.ok(files.has(good.storageKey));
  });
});
