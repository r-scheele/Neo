import "./support/block-network";
import { chatPhoto } from "../src/commerce/chat-photo";
import { sweepPersonalUploads } from "../src/commerce/owner-publication";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { discardChatDraft, invalidChatDraftFields, makeChatPhotoMain, readChatDraft, saveChatDraft, updateChatDraft } from "../src/commerce/chat-item-draft";
import { addImage, createSubmission, PublicationError, readSubmission, requestReview, type PersonalImageProcessor } from "../src/commerce/owner-publication";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import { canonicalEntryFromVerifiedRoute, resolveCanonicalParticipant } from "../src/shared/identity";
import type { UploadStorage } from "../src/shared/uploads";
import { alertRoute } from "./neo-demand-receipt-fixture";

const db = openTestDatabase();
before(async () => { await runMigrations(db); });
after(async () => { await db.close(); });

const fields = { name: "iPhone 13", priceKobo: 35_000_000, condition: "used" as const, area: "Tanke Ilorin", storageGB: 128 };
const code = (expected: string) => (error: unknown) => error instanceof PublicationError && error.code === expected;

async function person(n: number) {
  const context = canonicalEntryFromVerifiedRoute(alertRoute, `+23480000052${String(n).padStart(2, "0")}`)!;
  const userId = (await resolveCanonicalParticipant(db, context))!.userId;
  const save = (creationKey: string = randomUUID(), given: object = fields) =>
    db.transaction(tx => saveChatDraft(tx, context, userId, { creationKey, fields: given }));
  const read = (reference: string) => db.transaction(tx => readChatDraft(tx, userId, reference));
  return { context, userId, save, read };
}

test("only the structured fields are accepted", () => {
  assert.deepEqual(invalidChatDraftFields(fields), []);
  assert.deepEqual(invalidChatDraftFields({ name: "iPhone 13, call 08031234567", area: "12 Allen Road", description: "chat text",
    imageIds: ["x"], priceKobo: -1 }), ["name", "area", "description", "imageIds", "priceKobo"]);
});

test("a consented draft is saved once, private and unsubmitted", async () => {
  const ada = await person(1);
  const key = randomUUID();
  const draft = await ada.save(key);
  assert.deepEqual(draft, { reference: draft.reference, version: 1, fields,
    missing: ["quantity", "acceptsOffers", "fulfilment", "durationDays", "faults"], photoCount: 0 });
  assert.deepEqual(await ada.save(key), draft);
  await assert.rejects(ada.save(key, { ...fields, priceKobo: 1 }), code("changed_key"));
  await assert.rejects(ada.save(randomUUID(), { ...fields, description: "hi" }), code("invalid"));
  await assert.rejects(ada.save(randomUUID(), { priceKobo: 100 }), code("invalid"));
  const stored = await db.queryOne<{ state: string; items: number; reviews: number }>(`SELECT min(state) AS state, count(*)::int AS items,
    (SELECT count(*)::int FROM personal_web_reviews r JOIN personal_web_submissions s ON s.id=r.submission_id WHERE s.user_id=$1) AS reviews
    FROM neo_personal_items WHERE participant_id=$1`, [ada.userId]);
  assert.deepEqual(stored, { state: "draft", items: 1, reviews: 0 });
});

test("a draft the owner made on the web is not open to chat", async () => {
  const ada = await person(6);
  const reference = await db.transaction(tx => createSubmission(tx, ada.context, ada.userId, randomUUID(), fields));
  assert.equal(await ada.read(reference), undefined);
  await assert.rejects(db.transaction(tx => discardChatDraft(tx, ada.context, ada.userId, { reference, version: 1 })), code("stale"));
});

test("a correction applies once and an old version or another person changes nothing", async () => {
  const ada = await person(2), bola = await person(3);
  const { reference, version } = await ada.save();
  const edit = (who: typeof ada, at: number, priceKobo: number) => db.transaction(tx =>
    updateChatDraft(tx, who.context, who.userId, { reference, version: at, fields: { priceKobo } }));
  const racing = await Promise.allSettled([edit(ada, version, 30_000_000), edit(ada, version, 31_000_000)]);
  assert.deepEqual(racing.map(r => r.status).sort(), ["fulfilled", "rejected"]);
  const now = (await ada.read(reference))!;
  assert.equal(now.version, version + 1);
  assert.equal(now.fields.storageGB, 128);
  await assert.rejects(edit(ada, version, 5), code("stale"));
  await assert.rejects(edit(bola, now.version, 5), code("stale"));
  assert.equal(await bola.read(reference), undefined);
  await assert.rejects(db.transaction(tx => updateChatDraft(tx, bola.context, ada.userId,
    { reference, version: now.version, fields: { priceKobo: 5 } })), code("unavailable"));
  assert.deepEqual(await ada.read(reference), now);
});

test("the chosen photo becomes the main one and drops a pending review", async () => {
  const ada = await person(4);
  const { reference } = await ada.save(randomUUID(), { ...fields, quantity: 1, acceptsOffers: false, fulfilment: "pickup", durationDays: 30, faults: [] });
  const processor: PersonalImageProcessor = { process: async ({ data }) => ({ data, contentType: "image/png" }) };
  const storage: UploadStorage = { put: async () => {}, get: async () => Buffer.alloc(0), remove: async () => {} };
  for (let i = 0; i < 2; i++) {
    const revision = (await ada.read(reference))!.version;
    assert.ok(await addImage(db, { processor, storage }, { userId: ada.userId, reference, revision,
      file: { data: Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(`photo ${i}`)]), contentType: "image/png" } }, async work => { await db.transaction(work); return true; }));
  }
  const before = (await ada.read(reference))!;
  assert.equal(before.photoCount, 2);
  const ids = (await readSubmission(db, ada.userId, reference)).imageIds;
  await db.transaction(tx => requestReview(tx, ada.userId, reference, before.version, false));
  const main = (index: number, version = before.version) => db.transaction(tx =>
    makeChatPhotoMain(tx, ada.context, ada.userId, { reference, version, index }));
  await assert.rejects(main(2), code("invalid"));
  assert.equal((await main(0)).version, before.version);
  const after = await main(1);
  assert.equal(after.version, before.version + 1);
  const shown = await readSubmission(db, ada.userId, reference);
  assert.deepEqual(shown.imageIds, [ids[1], ids[0]]);
  assert.equal(shown.review, undefined);
  await assert.rejects(main(1), code("stale"));
});

test("a discarded, lapsed or erasing owner's draft cannot be read or changed", async () => {
  const ada = await person(5);
  const key = randomUUID();
  const { reference, version } = await ada.save(key);
  const discard = (at: number) => db.transaction(tx => discardChatDraft(tx, ada.context, ada.userId, { reference, version: at }));
  await assert.rejects(discard(version + 1), code("stale"));
  await discard(version);
  assert.equal(await ada.read(reference), undefined);
  assert.equal((await readSubmission(db, ada.userId, reference)).state, "withdrawn");
  await assert.rejects(discard(version + 1), code("stale"));
  await assert.rejects(ada.save(key), code("stale"));

  const lapsed = await ada.save();
  await db.execute("UPDATE personal_web_submissions SET draft_until=now()-interval '1 second' WHERE reference=$1", [lapsed.reference]);
  assert.equal(await ada.read(lapsed.reference), undefined);

  const kept = await ada.save();
  await db.execute(`INSERT INTO privacy_requests(id,user_id,phone_number,request_type,status,confirmation_code,requested_at)
    VALUES ($1,$2,'+2348000005205','deletion','pending',$1,$3)`, [randomUUID(), ada.userId, new Date().toISOString()]);
  assert.equal(await ada.read(kept.reference), undefined);
  await assert.rejects(ada.save(), code("unavailable"));
});

test("chat photos stay private and an interrupted reply leaves recoverable upload reservations", async () => {
  const ada = await person(81);
  const draft = await ada.save();
  const keys = new Set<string>();
  let downloads = 0;
  const storage: UploadStorage = { put: async key => { keys.add(key); }, get: async () => Buffer.alloc(0),
    remove: async key => { keys.delete(key); } };
  const photo = chatPhoto(db, { processor: { process: async ({ data }) => ({ data, contentType: "image/png" }) }, storage },
    { async downloadMedia(media, options) {
      downloads++;
      assert.equal(options?.maxBytes, 5000000);
      return { data: Buffer.from("89504e470d0a1a0a1122", "hex"), contentType: "image/png", fileName: "private.png" };
    } })!;
  const input = { userId: ada.userId, reference: draft.reference, version: draft.version, media: { kind: "image" as const, id: "synthetic" } };
  assert.equal(await db.transaction(tx => photo(tx, { ...input, userId: "unrelated" })), false);
  assert.equal(downloads, 0);
  await assert.rejects(db.transaction(async tx => {
    assert.ok(await photo(tx, input));
    throw new Error("reply interrupted");
  }), /reply interrupted/);
  assert.equal((await ada.read(draft.reference))?.photoCount, 0);
  assert.equal(keys.size, 2);
  await db.execute("UPDATE personal_web_upload_intents SET not_before=clock_timestamp() WHERE user_id=$1", [ada.userId]);
  await sweepPersonalUploads(db, storage);
  assert.equal(keys.size, 0);
  assert.ok(await db.transaction(tx => photo(tx, input)));
  assert.equal(await db.transaction(tx => photo(tx, input)), false);
  assert.equal((await ada.read(draft.reference))?.photoCount, 1);
  assert.equal(downloads, 2);
});
