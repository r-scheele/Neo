import "./support/block-network";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import test from "node:test";

import { adminSessionCookie, createAdminAuthChallenge, verifyAdminAuthChallenge } from "../src/commerce/admin-auth";
import { createUser } from "../src/commerce/commerce";
import {
  addDescriptionChunk, addImage, changeFaults, createSubmission, decideReview, isApprovedPublication, proposedFacts,
  APPROVED_PAGE, canReviewPhoto, PublicationError, readSubmission, removeImage, requestReview, sweepPersonalUploads, reviewQueue, type PersonalImageProcessor,
} from "../src/commerce/owner-publication";
import sharp from "sharp";

import { createPersonalImageProcessor } from "../src/commerce/personal-image-processor";
import {
  confirmPersonalItem, getPublicPersonalItem, lockCurrentPersonalItem, readPersonalItem, reviewPersonalItem,
  savePersonalItemDraft, type PersonalItemFacts,
} from "../src/commerce/personal-items";
import { createAppServer } from "../src/entry/dev-server";
import { approvePersonalItem } from "./personal-approval-fixture";
import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import type { RuntimeEnv } from "../src/shared/env";
import { canonicalEntryFromVerifiedRoute, resolveCanonicalParticipant } from "../src/shared/identity";
import { createPrivacyDeletionRequest, reviewPrivacyRequest } from "../src/shared/privacy";
import type { ChannelRoute } from "../src/shared/platform/channel-routing";
import { removePrivateUpload, type UploadStorage } from "../src/shared/uploads";

const SECRET = "personal-web-review-secret";
const OWNER = "+2348000000601";
const OTHER = "+2348000000602";
const actor = (phone: string) => canonicalEntryFromVerifiedRoute({ tenantId: "neo", domain: "commerce", routeId: "commerce-primary" }, phone)!;
const basics: Partial<PersonalItemFacts> = {
  name: "Trainers", condition: "used", area: "Tanke", priceKobo: 2500000, quantity: 1, acceptsOffers: false,
  fulfilment: "pickup", durationDays: 30, faults: [],
};
const code = (expected: PublicationError["code"]) => (error: unknown) => error instanceof PublicationError && error.code === expected;
const PHOTO = Buffer.from("89504e470d0a1a0a-original-with-location", "utf8");
const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), PHOTO]);

// Stands in for a qualified decoder: it proves wiring and provenance, not decoding or metadata removal.
const processor: PersonalImageProcessor = {
  process: async ({ contentType }) => ({ data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]), contentType: contentType as "image/png" }),
};
function memoryStorage() {
  const objects = new Map<string, Buffer>();
  const storage: UploadStorage = {
    put: async (key, object) => { objects.set(key, object.data); },
    get: async key => objects.get(key)!,
    remove: async key => { objects.delete(key); },
  } as UploadStorage;
  return { objects, storage };
}

async function open(t: test.TestContext) {
  const db = openTestDatabase();
  t.after(() => db.close());
  await runMigrations(db);
  await createUser(db, { phoneNumber: OWNER, roles: ["buyer"] });
  await createUser(db, { phoneNumber: OTHER, roles: ["buyer"] });
  return db;
}
const userId = async (db: AppDatabase, phone: string) => (await resolveCanonicalParticipant(db, actor(phone)))!.userId;

async function staff(db: AppDatabase, phone: string, grant = true) {
  const user = await createUser(db, { phoneNumber: phone, roles: ["super_admin"] });
  const session = await verifyAdminAuthChallenge(db, (await createAdminAuthChallenge(db, phone)).token);
  if (grant) await db.execute("INSERT INTO personal_review_grants(tenant_id,user_id,granted_until) VALUES ('neo',$1,now()+interval '1 day')", [user.id]);
  return { id: user.id, operator: { cookie: adminSessionCookie(session, SECRET).split(";")[0]!, secret: SECRET } };
}

async function submit(db: AppDatabase, phone = OWNER, key = "key-1", facts = basics) {
  const user = await userId(db, phone);
  const reference = await db.transaction(tx => createSubmission(tx, actor(phone), user, key, facts));
  return { user, reference, read: () => readSubmission(db, user, reference) };
}
async function upload(db: AppDatabase, item: Awaited<ReturnType<typeof submit>>, images: Parameters<typeof addImage>[1],
  file = { data: png, contentType: "image/png" }, transact: Parameters<typeof addImage>[3] =
    async work => { await db.transaction(work); return true; }) {
  const { revision } = await item.read();
  return addImage(db, images, { userId: item.user, reference: item.reference, revision, file }, transact);
}
async function ask(db: AppDatabase, item: Awaited<ReturnType<typeof submit>>) {
  await requestReview(db, item.user, item.reference, (await item.read()).revision, true);
  return (await item.read()).review!.id;
}
// Owner confirmation is Phase C; this issues the receipt the way it will, after approval.
async function publish(db: AppDatabase, item: Awaited<ReturnType<typeof submit>>) {
  const { confirmationWebHandoffStore } = await import("../src/shared/platform/web-handoff-store");
  const { issueScopedWebHandoff } = await import("../src/shared/presentation/web-handoff");
  const facts = proposedFacts(await item.read());
  const current = await readPersonalItem(db, actor(OWNER), item.reference);
  const { personalItemSubmissionDigest } = await import("../src/commerce/personal-items");
  const receipt = await issueScopedWebHandoff({ store: confirmationWebHandoffStore(db, "neo"), claims: {
    route: "web.personal_item", purpose: "commerce.personal_item.publish", actorId: item.user, subjectId: item.reference,
    subjectVersion: String(current.version), goalId: personalItemSubmissionDigest(facts),
    issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 600_000).toISOString(),
  } });
  const { review } = await reviewPersonalItem(db, actor(OWNER), item.reference, "publish", { receipt, facts });
  return confirmPersonalItem(db, actor(OWNER), item.reference, review.token);
}
const act = async (db: AppDatabase, reference: string, action: "pause" | "resume") => {
  const { review } = await reviewPersonalItem(db, actor(OWNER), reference, action);
  return confirmPersonalItem(db, actor(OWNER), reference, review.token);
};
const approved = (db: AppDatabase, reference: string, version: number) => db.transaction(tx => isApprovedPublication(tx, reference, version));

test("a web draft is created once, keeps its channel and takes long input in small steps", async t => {
  const db = await open(t);
  const item = await submit(db);
  assert.equal((await submit(db)).reference, item.reference);
  await assert.rejects(submit(db, OWNER, "key-1", { ...basics, priceKobo: 1 }), code("changed_key"));
  await assert.rejects(savePersonalItemDraft(db, actor(OWNER), { quantity: 2 }, { reference: item.reference, version: 1 }), /Stale/);
  const chat = await savePersonalItemDraft(db, actor(OWNER), basics);
  await assert.rejects(savePersonalItemDraft(db, actor(OWNER), { quantity: 2 }, chat, "web"), /Stale/);
  await assert.rejects(readSubmission(db, await userId(db, OTHER), item.reference), code("unavailable"));

  const fault = "é".repeat(80);
  for (let count = 0; count < 20; count += 1) {
    const { revision } = await item.read();
    await db.transaction(tx => changeFaults(tx, actor(OWNER), item.user, item.reference, revision, { add: fault }));
  }
  assert.deepEqual((await item.read()).facts.faults, Array(20).fill(fault));

  const chunk = (index: number, text: string) => item.read().then(({ revision }) =>
    db.transaction(tx => addDescriptionChunk(tx, actor(OWNER), item.user, item.reference, revision, index, text)));
  await chunk(0, "a".repeat(400));
  await chunk(0, "a".repeat(400));
  await assert.rejects(chunk(0, "b"), code("invalid"));
  await assert.rejects(chunk(2, "b"), code("invalid"));
  await assert.rejects(chunk(1, "b".repeat(401)), code("invalid"));
  for (let index = 1; index < 5; index += 1) await chunk(index, "a".repeat(400));
  await assert.rejects(chunk(5, "a"), code("too_long"));
  assert.equal((await item.read()).facts.description?.length, 2000);
  await assert.rejects(db.transaction(tx => changeFaults(tx, actor(OWNER), item.user, item.reference, 1, { add: "Old form" })), code("stale"));
});

test("an approval of an earlier revision or policy, or older than a withdrawal, never comes back", async t => {
  const db = await open(t);
  const item = await submit(db);
  const reviewer = await staff(db, "+2348000000614");
  const approve = async () => {
    const reviewId = await ask(db, item);
    await decideReview(db, reviewer.operator, { reviewId, decision: "approved" });
    return reviewId;
  };
  const fault = async (change: { add: string } | { remove: number } | { none: true }) => {
    const { revision } = await item.read();
    await db.transaction(tx => changeFaults(tx, actor(OWNER), item.user, item.reference, revision, change));
  };

  // Changed and changed back through the web forms: the same facts, a later revision.
  await approve();
  const facts = (await item.read()).facts;
  await fault({ add: "Loose sole" });
  await fault({ remove: 0 });
  assert.equal((await item.read()).facts.faults, undefined);
  await fault({ none: true });
  assert.deepEqual((await item.read()).facts, facts);
  assert.equal((await item.read()).review?.current, false);
  await assert.rejects(publish(db, item), /approval/);

  // The same through the item service itself.
  await approve();
  for (const quantity of [2, 1]) {
    const draft = await readPersonalItem(db, actor(OWNER), item.reference);
    await savePersonalItemDraft(db, actor(OWNER), { quantity }, draft, "web");
  }
  assert.equal((await item.read()).review?.current, false);
  await assert.rejects(publish(db, item), /approval/);

  const reviewId = await approve();
  await db.execute("UPDATE personal_web_reviews SET policy_version='superseded' WHERE id=$1", [reviewId]);
  await assert.rejects(publish(db, item), /approval/);

  // Two approvals of the same content: withdrawing the newer one leaves nothing to fall back to.
  const older = await approve();
  await db.execute("UPDATE personal_web_reviews SET approved_until=now()-interval '1 second' WHERE id=$1", [older]);
  const newer = await approve();
  assert.notEqual(newer, older);
  const published = await publish(db, item);
  assert.ok(await approved(db, item.reference, published.version));
  await db.execute("UPDATE personal_web_reviews SET approved_until=now()+interval '1 day' WHERE id=$1", [older]);
  await decideReview(db, reviewer.operator, { reviewId: newer, decision: "revoked" });
  assert.equal(await approved(db, item.reference, published.version), false);
  assert.equal(await getPublicPersonalItem(db, item.reference, published.version), undefined);
  await act(db, item.reference, "pause");
  await assert.rejects(act(db, item.reference, "resume"), /approval/);
  // Even an older approval bound to the live version cannot outlast the later withdrawal.
  const { version } = await readPersonalItem(db, actor(OWNER), item.reference);
  await db.execute("UPDATE neo_personal_items SET state='published' WHERE reference=$1", [item.reference]);
  await db.execute("UPDATE personal_web_reviews SET publication_version=$2 WHERE id=$1", [older, version]);
  assert.equal(await approved(db, item.reference, version), false);
});

test("only a granted reviewer of another person's item can approve, and publication needs that approval", async t => {
  const db = await open(t);
  const item = await submit(db);
  await assert.rejects(publish(db, item), /approval/);
  const reviewId = await ask(db, item);
  const outsider = await staff(db, "+2348000000611", false);
  const reviewer = await staff(db, "+2348000000612");
  assert.deepEqual(await reviewQueue(db, outsider.operator), []);
  await assert.rejects(decideReview(db, outsider.operator, { reviewId, decision: "approved" }), code("denied"));
  assert.equal((await reviewQueue(db, reviewer.operator))?.length, 1);

  await db.execute("UPDATE users SET roles_json = '[\"super_admin\"]' WHERE id = $1", [item.user]);
  const self = await verifyAdminAuthChallenge(db, (await createAdminAuthChallenge(db, OWNER)).token);
  await db.execute("INSERT INTO personal_review_grants(tenant_id,user_id,granted_until) VALUES ('neo',$1,now()+interval '1 day')", [item.user]);
  const own = { cookie: adminSessionCookie(self, SECRET).split(";")[0]!, secret: SECRET };
  assert.deepEqual(await reviewQueue(db, own), []);
  await assert.rejects(decideReview(db, own, { reviewId, decision: "approved" }), code("denied"));

  await db.execute("UPDATE personal_review_grants SET revoked_at = now() WHERE user_id = $1", [reviewer.id]);
  await assert.rejects(decideReview(db, reviewer.operator, { reviewId, decision: "approved" }), code("denied"));
  await db.execute("UPDATE personal_review_grants SET revoked_at = NULL WHERE user_id = $1", [reviewer.id]);
  await decideReview(db, reviewer.operator, { reviewId, decision: "approved" });
  await assert.rejects(decideReview(db, reviewer.operator, { reviewId, decision: "rejected" }), code("stale"));

  const live = await publish(db, item);
  assert.equal(await approved(db, item.reference, live.version), true);
  assert.equal((await getPublicPersonalItem(db, item.reference))?.name, "Trainers");

  // A decision in flight holds the approval row: matching gets a retry, never a stale answer.
  const buyer = await userId(db, OTHER);
  let held!: () => void;
  let release!: () => void;
  const holding = new Promise<void>(resolve => { held = resolve; });
  const done = new Promise<void>(resolve => { release = resolve; });
  const deciding = db.transaction(async tx => {
    await tx.query("SELECT id FROM personal_web_reviews WHERE id=$1 FOR UPDATE", [reviewId]);
    held();
    await done;
  });
  await holding;
  try {
    await assert.rejects(db.transaction(tx => lockCurrentPersonalItem(tx, item.reference, live.version, buyer)), { code: "55P03" });
  } finally {
    release();
    await deciding;
  }
  assert.ok(await db.transaction(tx => lockCurrentPersonalItem(tx, item.reference, live.version, buyer)));

  const paused = await act(db, item.reference, "pause");
  assert.equal(await approved(db, item.reference, paused.version), false);
  const resumed = await act(db, item.reference, "resume");
  assert.equal(await approved(db, item.reference, resumed.version), true, "unchanged facts keep the approval");

  await db.execute("UPDATE personal_web_reviews SET approved_until = now() - interval '1 second'");
  assert.equal(await approved(db, item.reference, resumed.version), false);
  assert.equal(await getPublicPersonalItem(db, item.reference), undefined);
  await db.execute("UPDATE personal_web_reviews SET approved_until = now() + interval '1 day'");
  await decideReview(db, reviewer.operator, { reviewId, decision: "revoked" });
  assert.equal(await approved(db, item.reference, resumed.version), false);
  assert.equal(await db.transaction(async tx => lockCurrentPersonalItem(tx, item.reference, resumed.version, await userId(db, OTHER))), undefined);
  await act(db, item.reference, "pause");
  await assert.rejects(reviewPersonalItem(db, actor(OWNER), item.reference, "resume"), /approval/);
});

test("a suspension needs a fresh review and a confirmed resume", async t => {
  const db = await open(t);
  const item = await submit(db);
  const reviewer = await staff(db, "+2348000000612");
  await decideReview(db, reviewer.operator, { reviewId: await ask(db, item), decision: "approved" });
  const live = await publish(db, item);
  await db.execute("UPDATE users SET identity_state = 'suspended' WHERE id = $1", [item.user]);
  await db.execute("UPDATE users SET identity_state = 'active' WHERE id = $1", [item.user]);
  assert.equal(await approved(db, item.reference, live.version), false);
  assert.equal(await getPublicPersonalItem(db, item.reference), undefined);
  assert.equal((await item.read()).state, "paused");
  await assert.rejects(reviewPersonalItem(db, actor(OWNER), item.reference, "resume"), /approval/);
  const again = await ask(db, item);
  await assert.rejects(reviewPersonalItem(db, actor(OWNER), item.reference, "resume"), /approval/);
  await decideReview(db, reviewer.operator, { reviewId: again, decision: "approved" });
  assert.equal(await getPublicPersonalItem(db, item.reference), undefined, "approval alone publishes nothing");
  const resumed = await act(db, item.reference, "resume");
  assert.equal(await approved(db, item.reference, resumed.version), true);
});

test("staff reviewing each other's items get an answer without a deadlock", async t => {
  const db = await open(t);
  const first = await submit(db, OWNER, "a");
  const second = await submit(db, OTHER, "b");
  const reviews = [await ask(db, first), await ask(db, second)];
  const operators: Parameters<typeof decideReview>[1][] = [];
  for (const [index, phone] of [OWNER, OTHER].entries()) {
    await db.execute("UPDATE users SET roles_json = '[\"super_admin\"]' WHERE phone_number = $1", [phone]);
    const session = await verifyAdminAuthChallenge(db, (await createAdminAuthChallenge(db, phone)).token);
    await db.execute("INSERT INTO personal_review_grants(tenant_id,user_id,granted_until) VALUES ('neo',$1,now()+interval '1 day')",
      [index ? second.user : first.user]);
    operators.push({ cookie: adminSessionCookie(session, SECRET).split(";")[0]!, secret: SECRET });
  }
  const approve = (index: number) =>
    decideReview(db, operators[index]!, { reviewId: reviews[1 - index]!, decision: "approved" });
  const results = await Promise.allSettled([approve(0), approve(1)]);
  // Both reviewers can meet a busy row. Retry only unfinished reviews after the competing locks are released.
  for (const [index, result] of results.entries()) {
    if (result.status === "fulfilled") continue;
    assert.ok(code("busy")(result.reason), String(result.reason));
    await approve(index);
  }
  assert.equal((await db.queryOne<{ count: number }>("SELECT count(*)::int AS count FROM personal_web_reviews WHERE decision='approved'"))?.count, 2);
});

test("removing a photo keeps both stored files through a rollback and until erasure", async t => {
  const db = await open(t);
  const item = await submit(db);
  const { objects, storage } = memoryStorage();
  await upload(db, item, { processor, storage });
  const counts = () => db.queryOne<{ uploads: number; ready: number }>(`SELECT (SELECT count(*)::int FROM private_uploads) AS uploads,
    (SELECT count(*)::int FROM personal_web_media WHERE status='ready') AS ready`);
  const remove = async (tx: AppDatabase) => removeImage(tx, item.user, item.reference, (await item.read()).revision, 0);

  await assert.rejects(db.transaction(async tx => { await remove(tx); throw new Error("commit lost"); }), /commit lost/);
  assert.deepEqual(await counts(), { uploads: 2, ready: 1 });
  assert.equal((await item.read()).imageIds.length, 1);
  assert.equal(objects.size, 2);

  await db.transaction(remove);
  assert.deepEqual((await item.read()).imageIds, []);
  assert.deepEqual(await counts(), { uploads: 2, ready: 0 });
  assert.equal(objects.size, 2);
  await assert.rejects(db.transaction(remove), code("unavailable"));

  const admin = await createUser(db, { phoneNumber: "+2348000000619", roles: ["ops_admin"] });
  const opened = await createPrivacyDeletionRequest(db, { userId: item.user, phoneNumber: OWNER });
  const result = await reviewPrivacyRequest(db, { actor: { actorType: "admin", actorId: admin.id }, requestId: opened.request.id,
    status: "completed", notes: "Removed photo erasure", executionEnabled: true, uploadStorage: storage });
  assert.equal(result.status, "completed");
  assert.equal(objects.size, 0);
});

test("photos keep provenance, originals stay private and erasure removes every row", async t => {
  const db = await open(t);
  const item = await submit(db);
  const { objects, storage } = memoryStorage();
  const add = async (contentType = "image/png", data = png) => {
    await upload(db, item, { processor, storage }, { data, contentType });
  };
  await assert.rejects(add("image/gif"), code("image"));
  await assert.rejects(add("image/png", Buffer.alloc(5_000_001)), code("image"));
  // A decoder that cannot load refuses the photo before anything is stored.
  const absent = createPersonalImageProcessor(async () => { throw new Error("Could not load the sharp module"); });
  await assert.rejects(upload(db, item, { processor: absent, storage }), code("image"));
  assert.equal(objects.size, 0);
  await assert.rejects(requestReview(db, item.user, item.reference, (await item.read()).revision, false), code("image"));
  await add();
  const [imageId] = (await item.read()).imageIds;
  const media = await db.queryOne<{ source_upload_id: string }>("SELECT source_upload_id FROM personal_web_media");
  assert.notEqual(media!.source_upload_id, imageId);
  assert.equal(objects.size, 2);
  const reviewer = await staff(db, "+2348000000612");
  await requestReview(db, item.user, item.reference, (await item.read()).revision, false);
  await decideReview(db, reviewer.operator, { reviewId: (await item.read()).review!.id, decision: "approved" });
  const live = await publish(db, item);
  assert.equal((await getPublicPersonalItem(db, item.reference))?.mediaReferences.length, 1);
  await db.execute("UPDATE personal_web_media SET status = 'removed'");
  assert.equal(await approved(db, item.reference, live.version), false);

  const admin = await createUser(db, { phoneNumber: "+2348000000699", roles: ["ops_admin"] });
  const opened = await createPrivacyDeletionRequest(db, { userId: item.user, phoneNumber: OWNER });
  const request = { actor: { actorType: "admin" as const, actorId: admin.id }, requestId: opened.request.id,
    status: "completed" as const, notes: "erase", executionEnabled: true, uploadStorage: storage };
  await reviewPrivacyRequest(db, request);
  assert.equal((await reviewPrivacyRequest(db, request)).status, "completed");
  for (const table of ["personal_web_submissions", "personal_web_media", "personal_web_reviews", "neo_personal_items"]) {
    assert.equal((await db.queryOne<{ count: number }>(`SELECT count(*)::int AS count FROM ${table}`))?.count, 0, table);
  }
  assert.equal(objects.size, 0);
});

test("real HTTP pages: create, limits, photo upload, staff approval and refusals", async t => {
  const db = await open(t);
  const { objects, storage } = memoryStorage();
  const codes: string[] = [];
  const composition = {
    delivery: { deliver: async (message: { code: string }) => { codes.push(message.code); } },
    routes: [{ routeId: "commerce-primary", tenantId: "neo", domain: "commerce", channel: "whatsapp", environment: "test", enabled: true }] as ChannelRoute[],
    images: { processor: createPersonalImageProcessor(), storage },
  };
  const env: RuntimeEnv = {
    APP_ENV: "test", APP_URL: "http://127.0.0.1:3000", DATABASE_URL: "postgresql://neo:neo@127.0.0.1:5549/neo_test",
    PROCESS_ROLE: "web", RUN_LIVE_INTEGRATION_TESTS: false, MOCK_WHATSAPP_PROVIDER: true, MOCK_PAYMENT_PROVIDER: true,
    MOCK_LOGISTICS_PROVIDER: true, MOCK_AI_PROVIDER: true, MOCK_IDENTITY_PROVIDER: true, MOCK_UPLOAD_PROVIDER: true,
    AUTH_SESSION_SECRET: SECRET,
  };
  const serve = async (ownerSession: typeof composition | Omit<typeof composition, "images">) => {
    const server: Server = createAppServer({ db, env, ownerSession, uploadStorage: storage });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    t.after(() => { server.closeAllConnections(); server.close(); });
    const address = server.address() as { port: number };
    env.APP_URL = `http://127.0.0.1:${address.port}`;
    return env.APP_URL;
  };
  const png = await sharp({ create: { width: 64, height: 48, channels: 3, background: "#336699" } }).png().toBuffer();
  const base = await serve(composition);
  const jar = new Map<string, string>();
  const send = async (path: string, init: { method?: string; body?: URLSearchParams | Buffer; headers?: Record<string, string> } = {}) => {
    const response = await fetch(base + path, { redirect: "manual", method: init.method ?? (init.body ? "POST" : "GET"),
      body: init.body as never, headers: { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "), ...init.headers } });
    for (const header of response.headers.getSetCookie()) {
      const [pair] = header.split(";"); const at = pair!.indexOf("=");
      jar.set(pair!.slice(0, at), pair!.slice(at + 1));
    }
    return { status: response.status, location: response.headers.get("location"), headers: response.headers, body: await response.text() };
  };
  const value = (html: string, name: string) => new RegExp(`name="${name}" value="([^"]*)"`).exec(html)![1]!;
  const formFor = (html: string, action: string) => new RegExp(`action="${action}">[\\s\\S]*?</form>`).exec(html)![0];
  const post = async (page: string, action: string, fields: Record<string, string>, keep: string[] = []) => {
    const form = formFor(page, action);
    const body = new URLSearchParams({ csrf: value(form, "csrf"), ...Object.fromEntries(keep.map(name => [name, value(form, name)])), ...fields });
    return send(action, { body });
  };

  assert.equal((await send("/sell/items", { body: new URLSearchParams({ name: "x" }) })).status, 403);
  const start = await post((await send("/sell")).body, "/sell/start", { phoneNumber: OWNER });
  await post(start.body, "/sell/verify", { code: codes.at(-1)! }, ["challengeId"]);
  const home = (await send("/sell")).body;
  const fields = { name: "Trainers", condition: "used", area: "Tanke", price: "25000", quantity: "1", offers: "no",
    fulfilment: "pickup", days: "30" };
  const created = await post(home, "/sell/items", fields, ["creationKey"]);
  assert.equal(created.status, 303);
  assert.equal((await post(home, "/sell/items", fields, ["creationKey"])).location, created.location);
  assert.match((await post(home, "/sell/items", { ...fields, price: "1" }, ["creationKey"])).body, /already used/);
  assert.equal((await post(home, "/sell/items", { ...fields, extra: "1" }, ["creationKey"])).status, 403);
  const item = created.location!;

  let page = (await send(item)).body;
  const oldFaults = page;
  assert.equal((await post(page, `${item}/faults`, { fault: "Scratched back" }, ["revision"])).status, 303);
  assert.equal((await post(oldFaults, `${item}/faults`, { fault: "Stale" }, ["revision"])).status, 400);
  page = (await send(item)).body;
  assert.match((await post(page, `${item}/faults`, { fault: "Call 08011112222" }, ["revision"])).body, /no phone numbers/);
  assert.equal((await post(page, `${item}/faults`, { fault: "x".repeat(9000) }, ["revision"])).status, 403);

  const proof = () => /"x-neo-form-proof": "([^"]+)"/.exec(page)![1]!;
  const upload = (headers: Record<string, string>, path = `${item}/media`, body = png) => send(path, { body, headers });
  assert.equal((await upload({ "content-type": "image/png" })).status, 403);
  assert.equal((await upload({ "content-type": "image/png", "x-neo-form-proof": proof() }, `${item}/media?extra=1`)).status, 403);
  assert.equal((await upload({ "content-type": "image/png", "x-neo-form-proof": proof(), "sec-fetch-site": "cross-site" })).status, 403);
  assert.equal((await upload({ "content-type": "multipart/form-data; boundary=x", "x-neo-form-proof": proof() })).status, 400);
  assert.equal((await upload({ "content-type": "image/png", "x-neo-form-proof": proof() }, `${item}/media`, Buffer.alloc(6_100_000))).status >= 400, true);
  assert.equal(objects.size, 0);
  assert.equal((await upload({ "content-type": "image/png", "x-neo-form-proof": proof() })).status, 204);
  assert.equal((await upload({ "content-type": "image/png", "x-neo-form-proof": proof() })).status, 403, "the slot is used");
  assert.equal((await send(`${item}/photo/0`)).headers.get("content-type"), "image/png");

  page = (await send(item)).body;
  assert.equal((await post(page, `${item}/review`, {}, ["revision"])).status, 303);
  assert.match((await send(item)).body, /Waiting for staff review/);
  assert.equal((await send("/admin/personal-items")).status, 403);

  await staff(db, "+2348000000612");
  const session = await verifyAdminAuthChallenge(db, (await createAdminAuthChallenge(db, "+2348000000612")).token);
  const [adminName, adminValue] = adminSessionCookie(session, SECRET).split(";")[0]!.split("=");
  jar.set(adminName!, adminValue!);
  const queue = (await send("/admin/personal-items")).body;
  assert.match(queue, /Scratched back/);
  assert.doesNotMatch(queue, /8000000601/);
  const imageId = /personal-items\/media\/([0-9a-f-]{36})/.exec(queue)![1]!;
  assert.equal((await send(`/admin/personal-items/media/${imageId}`)).status, 200);
  const decide = (decision: string, csrf = value(queue, "csrf")) => send("/admin/personal-items",
    { body: new URLSearchParams({ csrf, reviewId: value(queue, "reviewId"), decision, reason: "" }) });
  assert.equal((await decide("approved", "0".repeat(64))).status, 403);
  assert.equal((await decide("approved")).status, 303);
  assert.equal((await decide("approved")).status, 409);
  assert.match((await send(item)).body, /Staff approved this/);
  assert.equal(await getPublicPersonalItem(db, item.split("/").at(-1)!), undefined);

  // Without a decoder there is no photo route or control.
  const bare = await serve({ delivery: composition.delivery, routes: composition.routes });
  const cookie = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
  const without = await fetch(bare + item, { headers: { cookie } });
  assert.match(await without.text(), /Photos cannot be added yet/);
});

const uploadState = async (db: AppDatabase, objects: Map<string, Buffer>) => ({
  ...await db.queryOne<{ uploads: number; intents: number }>(`SELECT (SELECT count(*)::int FROM private_uploads) AS uploads,
    (SELECT count(*)::int FROM personal_web_upload_intents) AS intents`), objects: objects.size,
});
const due = (db: AppDatabase) => db.execute("UPDATE personal_web_upload_intents SET not_before=now()-interval '1 second'");

test("a failed or rolled back upload leaves no object, and a failed removal is retried", async t => {
  const db = await open(t);
  const item = await submit(db);
  const { objects, storage } = memoryStorage();
  const images = { processor, storage };
  await upload(db, item, images);
  const committed = { uploads: 2, intents: 0, objects: 2 };
  assert.deepEqual(await uploadState(db, objects), committed);

  let writes = 0;
  const secondFails = { ...storage, put: async (key: string, file: { contentType: string; data: Buffer }) => {
    if (++writes === 2) throw new Error("storage down");
    await storage.put(key, file);
  } };
  await assert.rejects(upload(db, item, { processor, storage: secondFails }), /storage down/);
  assert.deepEqual(await uploadState(db, objects), committed);

  const lost: Parameters<typeof addImage>[3] = async work => {
    await db.transaction(async tx => { await work(tx); throw new Error("commit lost"); });
    return true;
  };
  await assert.rejects(upload(db, item, images, undefined, lost), /commit lost/);
  assert.deepEqual(await uploadState(db, objects), committed);
  // The owner's session ended between the reservation and the write.
  assert.equal(await upload(db, item, images, undefined, async () => false), false);
  assert.deepEqual(await uploadState(db, objects), committed);

  const stuck = { ...storage, remove: async () => { throw new Error("removal down"); } };
  await assert.rejects(upload(db, item, { processor, storage: stuck }, undefined, lost), /commit lost/);
  assert.deepEqual(await uploadState(db, objects), { uploads: 2, intents: 2, objects: 4 });
  assert.deepEqual(await db.query("SELECT DISTINCT attempts FROM personal_web_upload_intents"), [{ attempts: 1 }]);
  assert.deepEqual(await sweepPersonalUploads(db, storage), { removed: 0, failed: 0 });
  await due(db);
  assert.deepEqual(await sweepPersonalUploads(db, stuck), { removed: 0, failed: 2 });
  await due(db);
  assert.deepEqual(await sweepPersonalUploads(db, storage), { removed: 2, failed: 0 });
  assert.deepEqual(await uploadState(db, objects), committed);
});

test("the sweep skips an upload in progress, and erasure clears what never committed", async t => {
  const db = await open(t);
  const item = await submit(db);
  const { objects, storage } = memoryStorage();
  let release!: () => void, reached!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const written = new Promise<void>(resolve => { reached = resolve; });
  const running = upload(db, item, { processor, storage }, undefined, async work => {
    await due(db);
    await db.transaction(async tx => { await work(tx); reached(); await gate; });
    return true;
  });
  await written;
  assert.deepEqual(await sweepPersonalUploads(db, storage), { removed: 0, failed: 0 });
  assert.equal(objects.size, 2);
  release();
  assert.equal(await running, true);
  assert.deepEqual(await uploadState(db, objects), { uploads: 2, intents: 0, objects: 2 });

  const stuck = { ...storage, remove: async () => { throw new Error("removal down"); } };
  await assert.rejects(upload(db, item, { processor, storage: stuck }, undefined, async () => { throw new Error("process stopped"); }));
  const second = { ...storage, put: async (key: string, file: { contentType: string; data: Buffer }) => {
    await storage.put(key, file);
    throw new Error("reply lost");
  } };
  await assert.rejects(upload(db, item, { processor, storage: { ...second, remove: stuck.remove } }), /reply lost/);
  assert.equal(objects.size, 3);
  // Only unclaimed objects are left: erasure must still find them.
  for (const { id } of await db.query<{ id: string }>("SELECT id FROM private_uploads")) await removePrivateUpload(db, storage, id);
  assert.deepEqual(await uploadState(db, objects), { uploads: 0, intents: 4, objects: 1 });

  const admin = await createUser(db, { phoneNumber: "+2348000000620", roles: ["ops_admin"] });
  const opened = await createPrivacyDeletionRequest(db, { userId: item.user, phoneNumber: OWNER });
  const result = await reviewPrivacyRequest(db, { actor: { actorType: "admin", actorId: admin.id }, requestId: opened.request.id,
    status: "completed", notes: "Unclaimed photo erasure", executionEnabled: true, uploadStorage: storage });
  assert.equal(result.status, "completed");
  assert.deepEqual(await uploadState(db, objects), { uploads: 0, intents: 0, objects: 0 });
});

test("stored photos of one item are bounded, removed ones included", async t => {
  const db = await open(t);
  const item = await submit(db);
  const { objects, storage } = memoryStorage();
  const images = { processor, storage };
  for (let count = 0; count < 30; count += 1) {
    await upload(db, item, images);
    const { revision } = await item.read();
    await db.transaction(tx => removeImage(tx, item.user, item.reference, revision, 0));
  }
  await assert.rejects(upload(db, item, images), code("photo_limit"));
  assert.deepEqual(await uploadState(db, objects), { uploads: 60, intents: 0, objects: 60 });
});

test("only an active reviewer sees or decides, only for an eligible owner, and each decision is audited", async t => {
  const db = await open(t);
  const item = await submit(db);
  const { storage } = memoryStorage();
  await upload(db, item, { processor, storage });
  await requestReview(db, item.user, item.reference, (await item.read()).revision, false);
  const reviewId = (await item.read()).review!.id;
  const [photo] = (await item.read()).imageIds;
  const first = await staff(db, "+2348000000621");
  const second = await staff(db, "+2348000000622");
  const visible = async (operator: Parameters<typeof reviewQueue>[1]) =>
    [(await reviewQueue(db, operator))?.length, await canReviewPhoto(db, operator, photo!)];
  const refused = async (operator: Parameters<typeof reviewQueue>[1], expected: PublicationError["code"]) => {
    for (const decision of ["approved", "rejected"] as const) {
      await assert.rejects(decideReview(db, operator, { reviewId, decision }), code(expected));
    }
  };
  assert.deepEqual(await visible(first.operator), [1, true]);

  await db.execute("UPDATE users SET identity_state='suspended' WHERE id=$1", [second.id]);
  assert.deepEqual(await visible(second.operator), [undefined, false]);
  await refused(second.operator, "denied");
  await db.execute("UPDATE users SET identity_state='active' WHERE id=$1", [second.id]);
  await createPrivacyDeletionRequest(db, { userId: second.id, phoneNumber: "+2348000000622" });
  assert.deepEqual(await visible(second.operator), [undefined, false]);
  await refused(second.operator, "denied");

  await decideReview(db, first.operator, { reviewId, decision: "approved" });
  const third = await staff(db, "+2348000000623");
  await decideReview(db, third.operator, { reviewId, decision: "revoked" });
  const audit = await db.query<{ action: string; actor_id: string; before_snapshot: string }>(
    "SELECT action, actor_id, before_snapshot FROM audit_logs WHERE entity_type='personal_review' AND entity_id=$1 ORDER BY id", [reviewId]);
  assert.deepEqual(audit.map(row => [row.action, row.actor_id]),
    [["personal_review.approved", first.id], ["personal_review.revoked", third.id]]);
  assert.equal(JSON.parse(audit[1]!.before_snapshot).reviewerUserId, first.id);

  await requestReview(db, item.user, item.reference, (await item.read()).revision, false);
  const next = (await item.read()).review!.id;
  await createPrivacyDeletionRequest(db, { userId: item.user, phoneNumber: OWNER });
  assert.deepEqual(await visible(first.operator), [0, false]);
  await assert.rejects(decideReview(db, first.operator, { reviewId: next, decision: "approved" }), code("unavailable"));
});

test("stale approvals never hide waiting reviews, and current ones are paged", async t => {
  const db = await open(t);
  const reviewer = await staff(db, "+2348000000624");
  const facts = { ...basics, faults: [] } as PersonalItemFacts;
  const seed = async () => {
    const item = await savePersonalItemDraft(db, actor(OTHER), facts);
    await approvePersonalItem(db, item.reference, facts);
  };
  for (let count = 0; count < 60; count += 1) await seed();
  // Decided later than anything current, so an unfiltered page would be all stale.
  await db.execute("UPDATE personal_web_reviews SET approved_until=now()-interval '1 second', decided_at=now()+interval '1 hour'");
  const item = await submit(db);
  const waiting = await ask(db, item);
  assert.deepEqual((await reviewQueue(db, reviewer.operator))?.map(entry => entry.id), [waiting]);

  for (let count = 0; count < APPROVED_PAGE + 5; count += 1) await seed();
  const pages = await Promise.all([1, 2, 3].map(page => reviewQueue(db, reviewer.operator, page)));
  assert.deepEqual(pages.map(entries => entries!.filter(entry => entry.decision === "approved").length), [APPROVED_PAGE, 5, 0]);
  assert.ok(pages.every(entries => entries![0]?.id === waiting));
  assert.equal(new Set(pages.flatMap(entries => entries!.map(entry => entry.id))).size, APPROVED_PAGE + 6);
});
