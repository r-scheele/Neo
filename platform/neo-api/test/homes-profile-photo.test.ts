import "./support/block-network";
import { homesErasureAuthority } from "./homes-erasure-fixture";
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import { createAppServer } from "../src/entry/dev-server";
import type { RuntimeEnv } from "../src/shared/env";
import { resolveHomesMobileSession } from "../src/homes/homes-mobile-auth";
import { saveProfilePhoto } from "../src/homes/homes-profile-photo";
import { deleteHomesParticipantData } from "../src/homes/homes-privacy";
import { drainHomesMediaCleanup } from "../src/homes/homes-media-variants";
import { UploadStorageTimeoutError, type UploadStorage } from "../src/shared/uploads";

const env = { APP_ENV: "test", APP_URL: "http://localhost", PROCESS_ROLE: "web", MOCK_WHATSAPP_PROVIDER: true, MOCK_AI_PROVIDER: true, MOCK_PAYMENT_PROVIDER: true, MOCK_LOGISTICS_PROVIDER: true, MOCK_IDENTITY_PROVIDER: true, MOCK_UPLOAD_PROVIDER: true, AUTH_SESSION_SECRET: "photo-test-only-secret" } as RuntimeEnv;

test("canonical profile photo validates bytes, strips metadata, isolates owners and survives reauthentication and failures", async (t) => {
  const db = openTestDatabase();
  t.after(() => db.close());
  await runMigrations(db);
  const objects = new Map<string, Buffer>();
  let fail = false;
  let late = false;
  const storage: UploadStorage = { async get(key) { const data = objects.get(key); if (!data) throw new Error("missing object"); return data; }, async put(key, file) { if (fail) throw new Error("injected storage failure"); objects.set(key, file.data); if (late) throw new UploadStorageTimeoutError(); }, async remove(key) { objects.delete(key); } };
  const server = createAppServer({ db, env, uploadStorage: storage });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const directory = await mkdtemp(join(tmpdir(), "neo-profile-test-"));
  const send = async (path: string, body: unknown, token?: string) => fetch(base + path, { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
  const login = async (phone: string) => {
    const challenge = await (await send("/api/homes/auth/challenge", { phone })).json() as any;
    assert.ok(challenge.verificationCodePreview);
    const verified = await send("/api/homes/auth/verify", { challengeId: challenge.challengeId, code: challenge.verificationCodePreview });
    assert.equal(verified.status, 200);
    const cookie = verified.headers.get("set-cookie")!;
    const token = decodeURIComponent(cookie.split(";")[0].split("=")[1]);
    return { token, payload: await verified.json() as any };
  };
  const get = (path: string, token?: string) => fetch(base + path, { headers: token ? { authorization: `Bearer ${token}` } : {} });
  try {
    const imagePath = join(directory, "photo.jpg");
    execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-f", "lavfi", "-i", "color=c=blue:s=900x600", "-frames:v", "1", "-c:v", "mjpeg", "-y", imagePath]);
    const jpeg = await readFile(imagePath);
    const secret = Buffer.from("Exif\0\0PRIVATE_GPS_CONTACT_MARKER", "latin1");
    const segment = Buffer.alloc(4); segment[0] = 255; segment[1] = 225; segment.writeUInt16BE(secret.length + 2, 2);
    const original = Buffer.concat([jpeg.subarray(0,2), segment, secret, jpeg.subarray(2)]);
    const upload = { contentType: "image/jpeg", dataBase64: original.toString("base64") };
    const a = await login("+2348000000211"), b = await login("+2348000000212");
    assert.equal(a.payload.user.hasImage, false);
    assert.equal((await send("/api/homes/me/profile/photo", upload)).status, 401);
    assert.equal((await get("/api/homes/me/profile/photo?version=unknown")).status, 401);
    const first = await send("/api/homes/me/profile/photo", upload, a.token);
    assert.equal(first.status, 200);
    const path = (await first.json() as any).imageUrl;
    assert.match(path, /^\/api\/homes\/me\/profile\/photo\?version=/);
    const served = await get(path, a.token);
    assert.equal(served.status, 200);
    assert.match(served.headers.get("cache-control")!, /no-store/);
    const sanitized = Buffer.from(await served.arrayBuffer());
    assert.equal(sanitized.includes(secret), false);
    assert.equal(sanitized.includes(Buffer.from("Exif")), false);
    assert.equal(objects.size, 1, "only sanitized derivative is stored");
    assert.notDeepEqual(sanitized, original);
    assert.equal((await get(path, b.token)).status, 404);
    const session = await (await get("/api/homes/auth/session", a.token)).json() as any;
    assert.equal(session.user.imageUrl, path);
    assert.equal(session.user.hasImage, true);
    for (const body of [{ ...upload, contentType: "image/png" }, { ...upload, contentType: "image/svg+xml" }, { ...upload, dataBase64: "not base64" }, { ...upload, dataBase64: Buffer.from("not an image").toString("base64") }, { ...upload, dataBase64: Buffer.alloc(5_000_001).toString("base64") }]) {
      assert.equal((await send("/api/homes/me/profile/photo", body, a.token)).status, 400);
      assert.equal((await get(path, a.token)).status, 200);
    }
    assert.equal((await send("/api/homes/me/profile/photo", { ...upload, participantId: b.payload.user.id }, a.token)).status, 200);
    assert.equal((await (await get("/api/homes/auth/session", b.token)).json() as any).user.hasImage, false, "client-supplied owner cannot change another account");
    const current = (await (await get("/api/homes/auth/session", a.token)).json() as any).user.imageUrl;
    assert.equal((await get(path, a.token)).status, 404, "replaced version no longer serves");
    assert.equal(objects.size, 1, "previous derived image removed after commit");
    fail = true;
    assert.equal((await send("/api/homes/me/profile/photo", upload, a.token)).status, 500);
    assert.equal((await (await get("/api/homes/auth/session", a.token)).json() as any).user.imageUrl, current);
    assert.equal((await get(current, a.token)).status, 200);
    fail = false;
    // The store times out and the file arrives anyway: a clear answer, the old photo stays, and the cleanup finds the file.
    late = true;
    const unanswered = await send("/api/homes/me/profile/photo", upload, a.token);
    late = false;
    assert.equal(unanswered.status, 503);
    assert.equal((await unanswered.json() as any).error, "upload_storage_timeout");
    assert.equal((await get(current, a.token)).status, 200);
    assert.equal(objects.size, 2);
    await drainHomesMediaCleanup(db, storage, 20, 0);
    assert.equal(objects.size, 2, "no cleanup before the file can have arrived");
    await db.execute("UPDATE homes_media_cleanup SET created_at=$1", ["2020-01-01T00:00:00Z"]);
    await drainHomesMediaCleanup(db, storage, 20, 0);
    assert.equal(objects.size, 1);
    const authenticatedBeforeUpload = await resolveHomesMobileSession(db, { token: a.token });
    assert.ok(authenticatedBeforeUpload);
    assert.equal((await send("/api/homes/auth/sign-out", {}, a.token)).status, 200);
    await assert.rejects(() => saveProfilePhoto(db, storage, authenticatedBeforeUpload, sanitized), /account is unavailable/);
    assert.equal(objects.size, 1, "an upload finishing after revocation cannot replace or orphan a photo");
    assert.equal((await get(current, a.token)).status, 401);
    // Challenge throttling is unrelated to photo persistence; expire its test timestamp.
    await db.execute("UPDATE homes_mobile_auth_challenges SET created_at=$1 WHERE canonical_phone=$2", ["2020-01-01T00:00:00Z", "+2348000000211"]);
    const again = await login("+2348000000211");
    assert.equal(again.payload.user.id, a.payload.user.id);
    assert.equal(again.payload.user.imageUrl, current);
    assert.equal((await get(current, again.token)).status, 200);
    const audit = await db.query("SELECT id FROM audit_logs WHERE action='homes.profile_photo.saved' AND entity_id=$1", [a.payload.user.id]);
    assert.equal(audit.length, 2);
    await deleteHomesParticipantData(db, { tenantId: "neo-homes", participantId: a.payload.user.id, actorId: a.payload.user.id, sourceEventId: "profile-privacy-test", traceId: "profile-privacy-test", authority: await homesErasureAuthority(db, "neo-homes", a.payload.user.id) });
    assert.equal((await get(current, again.token)).status, 401);
    assert.equal((await db.query("SELECT version FROM homes_profile_photos WHERE participant_id=$1", [a.payload.user.id])).length, 0);
    await drainHomesMediaCleanup(db, storage, 20, 0);
    assert.equal(objects.size, 0, "existing deletion cleans up the sanitized profile image");
  } finally { await new Promise<void>((resolve,reject) => server.close(error => error ? reject(error) : resolve())); await rm(directory, { recursive:true, force:true }); }
});

test("rotate failed cleanup keys behind eligible photos without resetting their age", async (t) => {
  const db = openTestDatabase();
  t.after(() => db.close());
  await runMigrations(db);
  const old = new Date(Date.now() - 120_000).toISOString();
  const eligible = new Date(Date.now() - 90_000).toISOString();
  await db.execute(`INSERT INTO homes_media_cleanup (storage_key,tenant_id,media_id,created_at) VALUES
    ('a/1','neo-homes','1',$1), ('a/2','neo-homes','2',$1), ('a/3','neo-homes','3',$1),
    ('b/photo','neo-homes','4',$2), ('fresh','neo-homes','5',$3)`, [old, eligible, new Date().toISOString()]);
  const attempts: string[] = [];
  let offline = true;
  const storage: UploadStorage = {
    async put() {},
    async get() { throw new Error("unexpected read"); },
    async remove(key) {
      attempts.push(key);
      if (offline && key.startsWith("a/")) throw new Error("offline");
    },
  };
  assert.equal(await drainHomesMediaCleanup(db, storage, 3), 0);
  assert.equal(await drainHomesMediaCleanup(db, storage, 3), 1);
  assert.equal(attempts.length, 6);
  assert.equal(attempts[3], "b/photo");
  assert.equal((await db.query("SELECT storage_key FROM homes_media_cleanup WHERE created_at=$1", [old])).length, 3);
  offline = false;
  assert.equal(await drainHomesMediaCleanup(db, storage, 3), 3);
  assert.deepEqual(await db.query("SELECT storage_key FROM homes_media_cleanup"), [{ storage_key: "fresh" }]);
});
