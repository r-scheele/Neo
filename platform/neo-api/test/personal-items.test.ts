import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { openDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import { canonicalEntryFromVerifiedRoute, resolveCanonicalParticipant } from "../src/shared/identity";
import { createUser, createMerchant, createStore } from "../src/commerce/commerce";
import { createProduct, createProductVariant, publishProduct } from "../src/commerce/catalog";
import { createOrderFromVariant } from "../src/commerce/orders";
import { createPrivacyDeletionRequest, reviewPrivacyRequest } from "../src/shared/privacy";
import { confirmationWebHandoffStore } from "../src/shared/platform/web-handoff-store";
import { issueScopedWebHandoff } from "../src/shared/presentation/web-handoff";
import { personalItemSubmissionDigest, lockCurrentPersonalItem, confirmPersonalItem, getPublicPersonalItem, readPersonalItem, reviewPersonalItem, savePersonalItemDraft,
  type PersonalItemFacts } from "../src/commerce/personal-items";
import { approvePersonalItem } from "./personal-approval-fixture";

const actor = (phone: string) => canonicalEntryFromVerifiedRoute({ tenantId: "neo", domain: "commerce", routeId: "shop" }, phone)!;
const alice = actor("+2348011112222");
const bob = actor("+2348033334444");
const facts: PersonalItemFacts = {
  name: "iPhone 13", model: "iPhone 13", storageGB: 128, batteryHealthPercent: 86, variant: "Blue", condition: "used", faults: ["Scratched back"],
  description: "Contact +2348011112222 at 5 Private Road", area: "Tanke", priceKobo: 35000000, quantity: 1,
  acceptsOffers: false, fulfilment: "pickup", durationDays: 7,
};

async function setup(t: test.TestContext) {
  const schema = "neo_test_" + randomUUID().replaceAll("-", "");
  const connect = (dropSchemaOnClose = false) => openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose });
  const db = connect(true);
  t.after(() => db.close());
  await runMigrations(db);
  return { db, connect };
}

// Mock the separate web publisher. Never derive public fields from the private draft.
async function webSubmission(db: AppDatabase, reference: string, fields: PersonalItemFacts, action = "publish") {
  const viewer = (await resolveCanonicalParticipant(db, alice))!;
  const current = await readPersonalItem(db, alice, reference);
  // Staff approval of these facts is covered by personal-web-review.test.ts.
  await approvePersonalItem(db, reference, fields);
  const receipt = await issueScopedWebHandoff({
    store: confirmationWebHandoffStore(db, alice.tenantId),
    claims: {
      route: "web.personal_item", purpose: "commerce.personal_item." + action, actorId: viewer.userId,
      subjectId: reference, subjectVersion: String(current.version), goalId: personalItemSubmissionDigest(fields),
      issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 600000).toISOString(),
    },
  });
  return { receipt, facts: fields };
}

async function publishReview(db: AppDatabase, reference: string, fields = facts) {
  return reviewPersonalItem(db, alice, reference, "publish", await webSubmission(db, reference, fields));
}

async function act(db: AppDatabase, reference: string, action: Parameters<typeof reviewPersonalItem>[3], price?: number) {
  const submission = action === "publish" ? await webSubmission(db, reference, facts)
    : action === "price" ? await webSubmission(db, reference, { ...facts, priceKobo: price! }, action) : undefined;
  const { review } = await reviewPersonalItem(db, alice, reference, action, submission);
  return confirmPersonalItem(db, alice, reference, review.token);
}

test("private draft survives reconnect, requires all facts and only the canonical owner can confirm once", async t => {
  const { db, connect } = await setup(t);
  const buyer = await createUser(db, { phoneNumber: alice.phoneNumber, roles: ["buyer"] });
  const seller = await createUser(db, { phoneNumber: "+2348022222222", roles: ["merchant_owner"] });
  const merchant = await createMerchant(db, { ownerUserId: seller.id, businessName: "Ada Store", category: "fashion", whatsappNumber: seller.phoneNumber });
  const store = await createStore(db, { merchantId: merchant.id, name: "Ada Store", slug: "ada-store" });
  const product = await createProduct(db, { storeId: store.id, title: "Dress", category: "fashion", basePrice: 2500000, images: ["https://cdn.example/dress.jpg"] });
  const variant = await createProductVariant(db, { productId: product.id, sku: "DRESS", name: "Small", price: 2500000, initialStock: 5 });
  await publishProduct(db, product.id);
  await createOrderFromVariant(db, { buyerId: buyer.id, merchantId: merchant.id, storeId: store.id, productVariantId: variant.id,
    quantity: 1, actor: { actorType: "user", actorId: buyer.id } });
  const before = await db.query("SELECT * FROM orders");
  assert.equal(before.length, 1);
  const merchants = await db.query("SELECT id FROM merchants");
  await assert.rejects(savePersonalItemDraft(db, { ...alice }, facts), /Verified/);
  const draft = await savePersonalItemDraft(db, alice, { name: facts.name });
  const ref = draft.reference;
  assert.ok(draft.missing.includes("priceKobo"));
  assert.equal(await getPublicPersonalItem(db, ref), undefined);
  await assert.rejects(reviewPersonalItem(db, alice, ref, "publish"), /web submission/);
  await assert.rejects(readPersonalItem(db, bob, ref), /unavailable/);
  await assert.rejects(savePersonalItemDraft(db, bob, facts, draft), /unavailable/);
  const full = await savePersonalItemDraft(db, alice, facts, draft);
  assert.deepEqual(full.missing, []);
  await assert.rejects(savePersonalItemDraft(db, alice, facts, draft), /Stale/);
  const old = await publishReview(db, ref, { ...facts, quantity: 2 });
  await savePersonalItemDraft(db, alice, { quantity: 2 }, full, "web");
  await assert.rejects(confirmPersonalItem(db, alice, ref, old.review.token), /Stale/);
  const { review } = await publishReview(db, ref, { ...facts, quantity: 2 });
  assert.equal(await getPublicPersonalItem(db, ref), undefined);
  await assert.rejects(confirmPersonalItem(db, bob, ref, review.token), /unavailable/);
  const peer = connect();
  try {
    assert.equal((await readPersonalItem(peer, alice, ref)).facts.quantity, 2);
    const published = await confirmPersonalItem(peer, alice, ref, review.token);
    assert.equal(published.reference, ref);
    await assert.rejects(confirmPersonalItem(db, alice, ref, review.token), /Stale/);
    await assert.rejects(reviewPersonalItem(db, bob, ref, "withdraw"), /unavailable/);
    const owner = await resolveCanonicalParticipant(db, alice);
    assert.equal(await getPublicPersonalItem(db, ref, published.version, owner!.userId), undefined);
    const card = await getPublicPersonalItem(db, ref, published.version, (await resolveCanonicalParticipant(db, bob))!.userId);
    assert.equal(card?.model, "iPhone 13");
    assert.equal(card?.size, undefined);
    assert.equal(card?.storageGB, 128);
    assert.equal(card?.batteryHealthPercent, 86);
    assert.deepEqual(card?.faults, facts.faults);
    assert.equal(card?.quantity, 2);
    assert.doesNotMatch(JSON.stringify(card), /Private|234801|participant|userId|description|imageIds|token/);
    const sale = await reviewPersonalItem(db, alice, ref, "sold");
    const results = await Promise.allSettled([db, peer].map(conn => confirmPersonalItem(conn, alice, ref, sale.review.token)));
    assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
    assert.equal((await readPersonalItem(db, alice, ref)).state, "sold");
    assert.equal(await getPublicPersonalItem(db, ref), undefined);
    await assert.rejects(reviewPersonalItem(db, alice, ref, "resume"), /unavailable/);
    assert.deepEqual(await db.query("SELECT state FROM neo_personal_item_versions WHERE reference=$1 ORDER BY version", [ref]),
      ["draft", "draft", "draft", "published", "sold"].map(state => ({ state })));
    assert.deepEqual(await db.query("SELECT id FROM merchants"), merchants);
    assert.deepEqual(await db.query("SELECT * FROM orders"), before);
  } finally { await peer.close(); }
});

test("price, pause, resume, withdrawal and expiry invalidate stale alerts", async t => {
  const { db } = await setup(t);
  const { reference: ref } = await savePersonalItemDraft(db, alice, facts);
  const live = await act(db, ref, "publish");
  const changed = await act(db, ref, "price", 30000000);
  assert.equal(await getPublicPersonalItem(db, ref, live.version), undefined);
  assert.equal((await getPublicPersonalItem(db, ref, changed.version))?.priceKobo, 30000000);
  await act(db, ref, "pause");
  assert.equal(await getPublicPersonalItem(db, ref), undefined);
  const resumed = await act(db, ref, "resume");
  assert.deepEqual(resumed.expires_at, live.expires_at);
  assert.equal(await getPublicPersonalItem(db, ref, changed.version), undefined);
  await act(db, ref, "withdraw");
  assert.equal(await getPublicPersonalItem(db, ref), undefined);
  await assert.rejects(reviewPersonalItem(db, alice, ref, "resume"), /unavailable/);
  const { reference } = await savePersonalItemDraft(db, alice, facts);
  await act(db, reference, "publish");
  const { review } = await reviewPersonalItem(db, alice, reference, "sold");
  await db.execute("UPDATE neo_personal_items SET expires_at=now()-interval '1 second' WHERE reference=$1", [reference]);
  assert.equal(await getPublicPersonalItem(db, reference), undefined);
  assert.equal((await readPersonalItem(db, alice, reference)).state, "expired");
  await assert.rejects(confirmPersonalItem(db, alice, reference, review.token), /Stale/);
});

test("private data and unowned uploads cannot become public media", async t => {
  const { db } = await setup(t);
  for (const patch of [{ area: "5 Main Street" }, { name: "Call 08011112222" }, { faults: ["a@example.org"] },
    { model: "https://example.org" }, { variant: "6.52,3.44" }, { size: "08011112222" }, { priceKobo: -1 }, { quantity: 0 }, { batteryHealthPercent: 101 }, { durationDays: 0 }]) {
    await assert.rejects(savePersonalItemDraft(db, alice, patch), /Invalid/);
  }
  const user = await resolveCanonicalParticipant(db, alice);
  const image = randomUUID();
  await db.execute(`INSERT INTO private_uploads(id,owner_user_id,purpose,original_name,content_type,byte_size,storage_key,created_at)
    VALUES($1,$2,'seller_product_image','private.png','image/png',100,'secret-key',$3)`, [image, user!.userId, new Date().toISOString()]);
  const input = { ...facts, imageIds: [image] };
  await assert.rejects(savePersonalItemDraft(db, bob, input), /Ineligible/);
  const draft = await savePersonalItemDraft(db, alice, input);
  await assert.rejects(publishReview(db, draft.reference, input), /Private draft images/);
  const { reference } = await savePersonalItemDraft(db, alice, {});
  await assert.rejects(publishReview(db, reference, input), /Private draft images/);
  const fresh = randomUUID();
  await db.execute(`INSERT INTO private_uploads(id,owner_user_id,purpose,original_name,content_type,byte_size,storage_key,created_at)
    VALUES($1,$2,'seller_product_image','web.png','image/png',100,'web-key',$3)`, [fresh, user!.userId, new Date().toISOString()]);
  const { review } = await publishReview(db, reference, { ...facts, imageIds: [fresh] });
  await confirmPersonalItem(db, alice, reference, review.token);
  const card = await getPublicPersonalItem(db, reference);
  assert.equal(card?.mediaReferences.length, 1);
  assert.ok(!JSON.stringify(card).includes(fresh));
  await db.execute("DELETE FROM private_uploads WHERE id=$1", [fresh]);
  assert.equal(await getPublicPersonalItem(db, reference), undefined);
  await assert.rejects(savePersonalItemDraft(db, alice, { imageIds: [fresh] }), /Ineligible/);
});

test("pending deletion immediately hides an item, preview preserves rows and retry erases only this owner", async t => {
  const { db } = await setup(t);
  const { reference } = await savePersonalItemDraft(db, alice, facts);
  await act(db, reference, "publish");
  const other = await savePersonalItemDraft(db, bob, facts);
  const user = (await resolveCanonicalParticipant(db, alice))!;
  await db.execute(`INSERT INTO private_uploads(id,owner_user_id,purpose,original_name,content_type,byte_size,storage_key,created_at)
    VALUES($1,$2,'dispute_evidence','proof.png','image/png',100,'proof',$3)`, [randomUUID(), user.userId, new Date().toISOString()]);
  const admin = await createUser(db, { phoneNumber: "+2348099900001", roles: ["ops_admin"] });
  const opened = await createPrivacyDeletionRequest(db, { userId: user.userId, phoneNumber: user.canonicalPhone });
  assert.equal(await getPublicPersonalItem(db, reference), undefined);
  const recipient = (await resolveCanonicalParticipant(db, bob))!.userId;
  assert.equal(await db.transaction(tx => lockCurrentPersonalItem(tx, reference, 2, recipient)), undefined);
  await assert.rejects(reviewPersonalItem(db, alice, reference, "sold"), /Verified/);
  const request = { actor: { actorType: "admin", actorId: admin.id }, requestId: opened.request.id,
    status: "completed", notes: "Verify listing erasure" } as const;
  await reviewPrivacyRequest(db, { ...request, executionEnabled: false });
  assert.ok(await db.queryOne("SELECT 1 FROM neo_personal_items WHERE reference=$1", [reference]));
  const held = await reviewPrivacyRequest(db, { ...request, executionEnabled: true });
  assert.equal(held.status, "fulfilment_blocked");
  assert.ok(await db.queryOne("SELECT 1 FROM users WHERE id=$1 AND identity_state='active'", [user.userId]));
  assert.equal(await getPublicPersonalItem(db, reference), undefined);
  await assert.rejects(readPersonalItem(db, alice, reference), /Verified/);
  const uploadStorage = { async remove() {}, async put() {}, async get() { return Buffer.alloc(0); } };
  for (let i = 0; i < 2; i++) {
    const result = await reviewPrivacyRequest(db, { ...request, executionEnabled: true, uploadStorage });
    assert.equal(result.status, "completed");
  }
  assert.equal((await readPersonalItem(db, bob, other.reference)).version, 1);
  assert.equal(await db.queryOne("SELECT 1 FROM neo_personal_items WHERE reference=$1", [reference]), undefined);
  assert.equal(await getPublicPersonalItem(db, reference), undefined);
  assert.deepEqual(await db.query("SELECT version FROM neo_personal_item_versions WHERE reference=$1", [reference]), []);
});

test("replaced, expired and suspended reviews cannot execute, even after reactivation", async t => {
  const { db } = await setup(t);
  const { reference } = await savePersonalItemDraft(db, alice, { ...facts, batteryHealthPercent: 0 });
  const first = await publishReview(db, reference);
  const second = await publishReview(db, reference);
  await assert.rejects(confirmPersonalItem(db, alice, reference, first.review.token), /Stale/);
  await db.execute("UPDATE neo_personal_items SET review_until=now()-interval '1 second' WHERE reference=$1", [reference]);
  await assert.rejects(confirmPersonalItem(db, alice, reference, second.review.token), /Stale/);
  const webFacts = { ...facts, batteryHealthPercent: 0 };
  const publication = await publishReview(db, reference, webFacts);
  const live = await confirmPersonalItem(db, alice, reference, publication.review.token);
  const pending = await reviewPersonalItem(db, alice, reference, "price", await webSubmission(db, reference, { ...webFacts, priceKobo: 1000 }, "price"));
  const user = (await resolveCanonicalParticipant(db, alice))!;
  await db.execute("UPDATE users SET identity_state='suspended' WHERE id=$1", [user.userId]);
  assert.equal(await getPublicPersonalItem(db, reference), undefined);
  await assert.rejects(readPersonalItem(db, alice, reference), /Verified/);
  await db.execute("UPDATE users SET identity_state='active' WHERE id=$1", [user.userId]);
  await assert.rejects(confirmPersonalItem(db, alice, reference, pending.review.token), /Stale/);
  assert.equal(await getPublicPersonalItem(db, reference, live.version), undefined);
  // The item stays paused until a fresh staff review and a confirmed resume.
  assert.equal(await getPublicPersonalItem(db, reference), undefined);
  assert.equal((await readPersonalItem(db, alice, reference)).state, "paused");
  await assert.rejects(reviewPersonalItem(db, alice, reference, "resume"), /approval/);
});

test("publication rolls back atomically, races once and serializes final matching with withdrawal", async t => {
  const { db, connect } = await setup(t);
  const peer = connect();
  t.after(() => peer.close());
  const recipient = (await resolveCanonicalParticipant(db, bob))!.userId;
  const { reference } = await savePersonalItemDraft(db, alice, { ...facts, size: "EU 42", name: "Trainers" });
  const { review } = await publishReview(db, reference, { ...facts, size: "EU 42", name: "Trainers" });
  await assert.rejects(db.transaction(async tx => {
    await confirmPersonalItem(tx, alice, reference, review.token);
    throw new Error("abort transaction");
  }), /abort transaction/);
  assert.equal((await readPersonalItem(db, alice, reference)).version, 1);
  const results = await Promise.allSettled([db, peer].map(conn => confirmPersonalItem(conn, alice, reference, review.token)));
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  assert.equal((await db.query("SELECT id FROM audit_logs WHERE entity_id=$1 AND action='personal_item.publish'", [reference])).length, 1);
  const withdrawal = await reviewPersonalItem(db, alice, reference, "withdraw");
  let pending: Promise<unknown> | undefined;
  await db.transaction(async tx => {
    const current = await lockCurrentPersonalItem(tx, reference, 2, recipient);
    assert.equal(current?.size, "EU 42");
    await assert.rejects(peer.queryOne("SELECT reference FROM neo_personal_items WHERE reference=$1 FOR UPDATE NOWAIT", [reference]), /could not obtain lock/);
    await assert.rejects(peer.transaction(tx => lockCurrentPersonalItem(tx, reference, 2, recipient)), { code: "55P03" });
    pending = confirmPersonalItem(peer, alice, reference, withdrawal.review.token);
  });
  await pending;
  assert.equal(await db.transaction(tx => lockCurrentPersonalItem(tx, reference, 2, recipient)), undefined);
});

test("chat-only facts, substituted web terms and reused web receipts cannot publish", async t => {
  const { db } = await setup(t);
  const { reference } = await savePersonalItemDraft(db, alice, { ...facts, variant: "Private", area: "Hidden", batteryHealthPercent: 21 });
  await assert.rejects(reviewPersonalItem(db, alice, reference, "publish"), /web submission/);
  const { variant, batteryHealthPercent, ...web } = facts;
  const submission = await webSubmission(db, reference, web);
  await assert.rejects(reviewPersonalItem(db, alice, reference, "publish", { ...submission, facts: facts }), /Invalid web/);
  const { review } = await reviewPersonalItem(db, alice, reference, "publish", submission);
  await assert.rejects(reviewPersonalItem(db, alice, reference, "publish", submission), /Invalid web/);
  await confirmPersonalItem(db, alice, reference, review.token);
  const card = await getPublicPersonalItem(db, reference);
  assert.equal(card?.area, "Tanke");
  assert.equal(card?.variant, undefined);
  assert.equal(card?.batteryHealthPercent, undefined);
  await assert.rejects(reviewPersonalItem(db, alice, reference, "price"), /web submission/);
});
