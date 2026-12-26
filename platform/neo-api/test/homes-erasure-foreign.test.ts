import assert from "node:assert/strict";
import test from "node:test";

import { createOrResumeHomesListingDraft } from "../src/homes/homes-listings";
import { deleteHomesParticipantData } from "../src/homes/homes-privacy";
import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { homesErasureAuthority } from "./homes-erasure-fixture";

const TENANT = "neo-homes";

async function seed(db: AppDatabase, phone: string, suffix: string) {
  return (await createOrResumeHomesListingDraft(db, { tenantId: TENANT, actorId: phone, phoneNumber: phone, conversationIdentity: `homes-primary:${phone}`,
    sourceRouteId: "homes-primary", sourceEventId: `wamid.${suffix}`, traceId: `trace-${suffix}` })).participant.id;
}

async function erase(db: AppDatabase, participantId: string, suffix: string) {
  await deleteHomesParticipantData(db, { tenantId: TENANT, participantId, actorId: "privacy-fulfilment", sourceEventId: `erase-${suffix}`, traceId: `erase-${suffix}`,
    authority: await homesErasureAuthority(db, TENANT, participantId) });
}

const erasedAt = async (db: AppDatabase, id: string) =>
  (await db.queryOne<{ erased_at: string | null }>("SELECT erased_at FROM homes_participants WHERE id = $1", [id]))?.erased_at;

const matches = async (db: AppDatabase, key: string, text: string) =>
  (await db.queryOne<{ found: boolean }>("SELECT $2::text ~ homes_privacy_phone_pattern(homes_privacy_phone_key($1)) AS found", [key, text]))!.found;

test("Homes erasure completes for numbers outside Nigeria", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    for (const [index, phone] of ["+14155550123", "+4560123456", "+6581234567", "+29912345", "+447700900123"].entries()) {
      const id = await seed(db, phone, `foreign-${index}`);
      await erase(db, id, `foreign-${index}`);
      assert.ok(await erasedAt(db, id), phone);
    }
  } finally { await db.close(); }
});

test("erasing a foreign number leaves the Nigerian number with the same last ten digits alone", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const nigerian = await seed(db, "+2348035550123", "ng");
    const foreign = await seed(db, "+18035550123", "us");
    const before = await db.query("SELECT * FROM homes_listing_events WHERE owner_participant_id = $1 ORDER BY id", [nigerian]);
    await erase(db, foreign, "us");
    assert.deepEqual(await db.query("SELECT * FROM homes_listing_events WHERE owner_participant_id = $1 ORDER BY id", [nigerian]), before);
    assert.equal(await erasedAt(db, nigerian), null);

    for (const text of ["call +18035550123", "1 803 555 0123", "0018035550123"]) assert.ok(await matches(db, "+18035550123", text), text);
    for (const text of ["+2348035550123", "08035550123", "118035550123"]) assert.ok(!await matches(db, "+18035550123", text), text);
    for (const text of ["+2348035550123", "08035550123"]) assert.ok(await matches(db, "+2348035550123", text), text);
    assert.ok(!await matches(db, "+2348035550123", "+18035550123"));
    assert.ok(await matches(db, "+447700900123", "447700900123"));
    assert.ok(await matches(db, "+447700900123", "+44 (0)7700 900123"));
    const cut = async (text: string) => (await db.queryOne<{ text: string }>(
      "SELECT homes_privacy_cut_number($1, homes_privacy_phone_pattern(homes_privacy_phone_key('+14155550123'))) AS text", [text]))!.text;
    for (const text of ["+14155550123", "0014155550123"]) assert.equal(await cut(text), "[number removed]", text);
  } finally { await db.close(); }
});
