import "./support/block-network";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { connect, type AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";

import { createAppServer } from "../src/entry/dev-server";
import { signedUrl } from "../src/homes/homes-native-media";
import type { RuntimeEnv } from "../src/shared/env";
import { createObservability } from "../src/shared/observability";
import { createUploadStorageFromEnv, type UploadStorage } from "../src/shared/uploads";
import { distanceMoverFixture } from "./homes-distance-mover-fixture";

function deferred() { let resolve: () => void = () => undefined; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; }

const secret = "video-range-test-secret";
const video = randomBytes(3_500_000);
const etag = `"${createHash("sha256").update(video).digest("hex")}"`;

/** A real server, database and local file store, with one approved video for one matched renter. */
async function videoServer(context: TestContext) {
  const f = await distanceMoverFixture();
  const directory = await mkdtemp(join(tmpdir(), "neo-video-range-"));
  const env: RuntimeEnv = { APP_ENV: "test", APP_URL: "http://127.0.0.1:18093", HOMES_ENABLED: true, RUN_LIVE_INTEGRATION_TESTS: false, AUTH_SESSION_SECRET: secret, PRIVATE_UPLOAD_DIR: directory,
    MOCK_WHATSAPP_PROVIDER: true, MOCK_AI_PROVIDER: true, MOCK_PAYMENT_PROVIDER: true, MOCK_LOGISTICS_PROVIDER: true, MOCK_IDENTITY_PROVIDER: true, MOCK_UPLOAD_PROVIDER: true };
  const files = createUploadStorageFromEnv(env);
  const seen = { bytes: 0, reads: 0, noExactPart: false, beforeRead: async (_start: number, _signal?: AbortSignal) => undefined as void };
  const storage: UploadStorage = { ...files,
    async get(key) { const data = await files.get(key); seen.reads++; seen.bytes += data.length; return data; },
    async getRange(key, start, end, size, signal) { await seen.beforeRead(start, signal); if (seen.noExactPart) return undefined; const part = await files.getRange!(key, start, end, size); if (part) { seen.reads++; seen.bytes += part.length; } return part; } };
  const now = new Date().toISOString(), key = "homes/neo-homes/native/video.mp4", mediaId = "00000000-0000-4000-8000-000000000850", chapterId = `${mediaId}:0`;
  await files.put(key, { contentType: "video/mp4", data: video });
  await f.db.execute("UPDATE homes_listings SET matched_video_permission=TRUE WHERE id=$1", [f.listingId]);
  await f.db.execute(`INSERT INTO homes_listing_media (id,tenant_id,listing_id,owner_participant_id,classification,media_type,status,provider,provider_media_id,provider_message_id,source_event_id,original_name,content_type,byte_size,content_sha256,storage_key,created_at,approved_at)
    VALUES ($1,$2,$3,$4,'walkthrough','video','approved','mock',$1,$1,$1,'video.mp4','video/mp4',$5,$6,'original.mp4',$7,$7)`, [mediaId, f.tenantId, f.listingId, f.mover.participantId, video.length, etag.slice(1, -1), now]);
  await f.db.execute(`INSERT INTO homes_media_chapters (id,tenant_id,media_id,chapter_index,start_seconds,duration_seconds,total_duration_seconds,storage_key,byte_size,content_sha256,created_at)
    VALUES ($1,$2,$3,0,0,60,60,$4,$5,$6,$7)`, [chapterId, f.tenantId, mediaId, key, video.length, etag.slice(1, -1), now]);
  const logs: string[] = [];
  const server = createAppServer({ db: f.db, env, uploadStorage: storage, workerEnabled: () => false, observability: createObservability({ write: line => logs.push(line) }) });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  const path = (expiry = Date.now() + 60_000) => { const link = new URL(signedUrl({ baseUrl: env.APP_URL!, secret }, { ...f.seeker, matchId: f.matchId, listingId: f.listingId, mediaId, chapterId, routeId: "fixture-homes", expiry })); return link.pathname + link.search; };
  const read = async (headers: Record<string, string> = {}, method = "GET", target = path()) => {
    seen.bytes = 0; seen.reads = 0;
    const response = await fetch(`http://127.0.0.1:${port}${target}`, { method, headers });
    return { response, status: response.status, body: Buffer.from(await response.arrayBuffer()), header: (name: string) => response.headers.get(name) };
  };
  context.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await f.db.close(); await rm(directory, { recursive: true, force: true }); });
  /** Sends a range request by hand, so that the test decides when the viewer leaves. */
  const viewer = (range: string) => { const socket = connect(port, "127.0.0.1", () => socket.write(`GET ${path()} HTTP/1.1\r\nHost: x\r\nRange: ${range}\r\n\r\n`)); socket.on("error", () => undefined); return socket; };
  return { ...f, files, key, seen, path, read, viewer, server, logs };
}

test("a video player gets only the part it asks for, and only that part is read from storage", { timeout: 60_000 }, async context => {
  const { read, seen } = await videoServer(context);
  for (const [range, start, end] of [["bytes=0-1", 0, 1], ["bytes=0-", 0, video.length - 1], ["bytes=1750000-", 1_750_000, video.length - 1], ["bytes=999999-1000000", 999_999, 1_000_000],
    ["bytes=-500", video.length - 500, video.length - 1], ["bytes=-99999999999", 0, video.length - 1], ["bytes=3499999-99999999999999999999999", video.length - 1, video.length - 1]] as const) {
    const part = await read({ range });
    assert.equal(part.status, 206, range);
    assert.ok(part.body.equals(video.subarray(start, end + 1)), range);
    assert.equal(part.header("content-range"), `bytes ${start}-${end}/${video.length}`);
    assert.equal(part.header("content-length"), String(end - start + 1));
    assert.equal(part.header("content-type"), "video/mp4");
    assert.equal(part.header("cache-control"), "private, no-store");
    assert.equal(part.header("etag"), etag);
    assert.equal(seen.bytes, end - start + 1, `${range} reads nothing more from storage`);
  }
  for (const range of [`bytes=${video.length}-`, "bytes=99999999999999999999999-", "bytes=-0"]) {
    const refused = await read({ range });
    assert.equal(refused.status, 416, range);
    assert.equal(refused.header("content-range"), `bytes */${video.length}`);
    assert.equal(refused.header("cache-control"), "private, no-store");
    assert.equal(seen.reads, 0);
  }
});

test("a video request without a usable range still gets the whole checked file", { timeout: 60_000 }, async context => {
  const { read, seen, files, key } = await videoServer(context);
  const requests: Record<string, string>[] = [{}, { range: "bytes=5-2" }, { range: "bytes=-" }, { range: "bytes=0-1,5-6" }, { range: "seconds=0-1" }, { range: "bytes=0-1", "if-range": '"older"' }];
  for (const headers of requests) {
    const whole = await read(headers);
    assert.equal(whole.status, 200, JSON.stringify(headers));
    assert.ok(whole.body.equals(video));
    assert.equal(whole.header("accept-ranges"), "bytes");
    assert.equal(whole.header("cache-control"), "private, no-store");
  }
  assert.equal((await read({ range: "bytes=0-1", "if-range": etag })).status, 206);
  const head = await read({ range: "bytes=0-1" }, "HEAD");
  assert.deepEqual([head.status, head.body.length, head.header("content-length"), head.header("accept-ranges"), head.header("content-type")], [200, 0, String(video.length), "bytes", "video/mp4"]);
  assert.ok(seen.bytes <= 1, "HEAD does not read the file");
  for (const at of [100, video.length - 1]) {
    const changed = Buffer.from(video); changed[at]! ^= 1;
    await files.remove(key); await files.put(key, { contentType: "video/mp4", data: changed });
    const refused = await read();
    assert.deepEqual([refused.status, refused.body.toString()], [404, "Media unavailable."], `byte ${at} was changed: no video byte is sent before the whole file is checked`);
  }
});

test("storage that does not give the exact part still gives a player the whole checked file", { timeout: 60_000 }, async context => {
  const { read, seen, db, listingId, files, key, logs } = await videoServer(context);
  const permit = (allowed: boolean) => db.execute("UPDATE homes_listings SET matched_video_permission=$1 WHERE id=$2", [allowed, listingId]);
  seen.noExactPart = true;
  for (const range of ["bytes=0-1", "bytes=0-", "bytes=1750000-"]) {
    const whole = await read({ range });
    assert.equal(whole.status, 200, range);
    assert.ok(whole.body.equals(video), range);
    assert.equal(whole.header("content-range"), null);
    assert.equal(whole.header("cache-control"), "private, no-store");
    assert.equal(seen.reads, 1);
  }
  const head = await read({}, "HEAD");
  assert.deepEqual([head.status, head.body.length], [200, 0]);
  seen.beforeRead = async () => { await permit(false); };
  assert.equal((await read({ range: "bytes=0-" })).status, 404, "permission ended before the whole file was sent");
  await permit(true);
  // Only a later part is wrong: the answer breaks off, because the player already has the start of a part.
  seen.noExactPart = false;
  seen.beforeRead = async start => { seen.noExactPart = start === 1_000_000; };
  await assert.rejects(read({ range: "bytes=0-" }));
  assert.equal(logs.filter(line => line.includes("http.stream_failed")).length, 1);
  seen.beforeRead = async () => { seen.noExactPart = true; };
  for (const at of [100, video.length - 1]) {
    const changed = Buffer.from(video); changed[at]! ^= 1;
    await files.remove(key); await files.put(key, { contentType: "video/mp4", data: changed });
    const refused = await read({ range: "bytes=0-" });
    assert.deepEqual([refused.status, refused.body.length], [404, 0], `byte ${at} was changed: no video byte is sent before the whole file is checked`);
  }
});

test("a viewer who leaves ends the storage read that still waits for them, also the first one", { timeout: 60_000 }, async context => {
  const { read, seen, viewer, logs } = await videoServer(context);
  for (const stalled of [0, 1_000_000]) {
    const entered = deferred(), ended = deferred();
    seen.beforeRead = async (start, signal) => {
      if (start !== stalled) return;
      entered.resolve();
      await new Promise((_resolve, reject) => signal!.addEventListener("abort", () => { ended.resolve(); reject(new Error("the read was ended")); }));
    };
    const player = viewer("bytes=0-"); player.resume(); await entered.promise;
    assert.equal(await Promise.race([ended.promise.then(() => "ended"), delay(200, "waits")]), "waits", "a viewer who stays keeps their read");
    player.destroy();
    assert.equal(await Promise.race([ended.promise.then(() => "ended"), delay(5_000, "still open", { ref: false })]), "ended", `read at ${stalled}`);
  }
  seen.beforeRead = async () => undefined;
  assert.equal((await read({ range: "bytes=0-1" })).status, 206, "the server is still up");
  assert.equal(logs.filter(line => line.includes("http.stream_failed")).length, 0, "a viewer who leaves is not a failure");
});

test("every video range request is checked for access again, before and after the first read", { timeout: 60_000 }, async context => {
  const { read, seen, path, db, listingId } = await videoServer(context);
  const range = "bytes=0-1", permit = (allowed: boolean) => db.execute("UPDATE homes_listings SET matched_video_permission=$1 WHERE id=$2", [allowed, listingId]);
  assert.equal((await read({ range })).status, 206);
  const refusal = async (asked: string, target = path()) => { const { status, body, response } = await read({ range: asked }, "GET", target); return [status, body.length, response.headers.get("content-type"), response.headers.get("content-range"), response.headers.get("etag"), seen.reads]; };
  const refused = [404, 0, "text/plain; charset=utf-8", null, null, 0];
  for (const target of [`${path()}x`, path(Date.now() - 1)]) {
    assert.deepEqual(await refusal(range, target), refused, "Safari reads text as video data");
    const person = await read({}, "GET", target);
    assert.deepEqual([person.status, person.body.toString()], [404, "Media unavailable."], "a person still sees the message");
  }
  await permit(false);
  for (const asked of [range, "bytes=99999999-"]) assert.deepEqual(await refusal(asked), refused, "every refusal looks the same");
  assert.equal((await read({}, "HEAD")).status, 404);
  await permit(true);
  seen.beforeRead = async () => { await permit(false); };
  assert.equal((await read({ range })).status, 404, "permission ended while the first part was being read");
});

test("dropped viewers, missing files and many viewers at once do not hurt the server", { timeout: 60_000 }, async context => {
  const { read, seen, viewer, files, key, logs } = await videoServer(context);
  // The viewer leaves while storage is still working on the first part.
  let entered = deferred(), release = deferred();
  seen.beforeRead = async () => { entered.resolve(); await release.promise; };
  const early = viewer("bytes=0-"); await entered.promise; early.destroy(); await delay(50); release.resolve(); await delay(200);
  seen.beforeRead = async () => undefined;
  assert.equal((await read({ range: "bytes=0-1" })).status, 206, "the server is still up");
  // The viewer leaves in the middle: reading stops.
  entered = deferred(); release = deferred(); seen.reads = 0;
  seen.beforeRead = async start => { if (start === 1_000_000) { entered.resolve(); await release.promise; } };
  const middle = viewer("bytes=0-"); middle.resume(); await entered.promise; middle.destroy(); await delay(50); release.resolve(); await delay(200);
  assert.equal(seen.reads, 2, "nothing is read after the viewer has gone");
  const failures = () => logs.filter(line => line.includes("http.stream_failed")).length;
  assert.equal(failures(), 0, "a viewer who leaves is not a failure");
  seen.beforeRead = async () => undefined;
  const parts = await Promise.all(Array.from({ length: 35 }, (_, i) => read({ range: `bytes=${i * 100_000}-${i * 100_000 + 99_999}` })));
  assert.ok(Buffer.concat(parts.map(part => part.body)).equals(video), "35 parallel parts make the whole file");
  // The file goes away during playback: the answer breaks off instead of ending as if it were complete.
  seen.beforeRead = async start => { if (start === 1_000_000) await files.remove(key); };
  await assert.rejects(read({ range: "bytes=0-" }));
  assert.equal(failures(), 1, "a storage failure in the middle is logged");
  seen.beforeRead = async () => undefined;
  assert.equal((await read({ range: "bytes=0-1" })).status, 404);
  await files.put(key, { contentType: "video/mp4", data: video.subarray(1) });
  assert.equal((await read({ range: "bytes=0-1" })).status, 404, "a file of another size is not this video");
});

test("a viewer who paused a video does not keep the server from closing", { timeout: 60_000 }, async context => {
  const { seen, viewer, server } = await videoServer(context);
  const entered = deferred(), release = deferred();
  seen.beforeRead = async start => { if (start === 1_000_000) { entered.resolve(); await release.promise; } };
  const paused = viewer("bytes=0-"); await entered.promise;
  try {
    const closed = new Promise<string>(resolve => server.close(() => resolve("closed")));
    assert.equal(await Promise.race([closed, delay(5_000, "still open", { ref: false })]), "closed");
  } finally { release.resolve(); paused.destroy(); }
});
