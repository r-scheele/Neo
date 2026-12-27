import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import { UploadStorageTimeoutError, type UploadStorage } from "../src/shared/uploads";
import { getOrCreateHomesParticipant } from "../src/homes/homes-listings";
import { safePhoto } from "../src/homes/homes-media-variants";
import { drainInspectionPhotoCleanup, cancelInspectionBooking, confirmInspectionBooking, requestInspection, resolveInspectionActor, submitInspectionEvidence, readInspectionEvidencePhoto, submitInspectionReport } from "../src/homes/mobile-inspection-trust/index";
import { seedListing, seedAgent, TENANT, NOW } from "./homes-mobile-inspection-trust-fixture";

test("new inspection photos persist privately with assigned inspector authority and safe retries", async () => {
  const db = openTestDatabase();
  const objects = new Map<string, Buffer>();
  let puts = 0;
  let failRemove = false;
  const storage: UploadStorage = {
    async put(key, file) { puts++; objects.set(key, file.data); },
    async get(key) { const value = objects.get(key); if (!value) throw new Error("Missing private photo"); return value; },
    async remove(key) { if (failRemove) throw new Error("Temporary storage failure"); objects.delete(key); },
  };
  try {
    await runMigrations(db);
    const listing = await seedListing(db, "+2348000071001", "Gwarinpa, Abuja");
    const supply = await seedAgent(db, { phone: "+2348000071010", name: "Photo test inspector", city: "Abuja", serviceArea: "Abuja" });
    const participant = await getOrCreateHomesParticipant(db, { tenantId: TENANT, phoneNumber: "+2348000071011", now: NOW });
    const guest = await resolveInspectionActor(db, { tenantId: TENANT, participantId: participant.id });
    const inspector = await resolveInspectionActor(db, { tenantId: TENANT, participantId: supply.participant.id });
    const request = await requestInspection(db, guest, { listingId: listing.id, agentId: supply.agent.id, scope: "Photo test only", sourceEventId: "photo-request", traceId: "test", now: NOW });
    const { booking } = await confirmInspectionBooking(db, guest, { requestId: request.id, slotId: supply.slots[0]!.id, expectedQuoteVersion: 1, sourceEventId: "photo-confirm", traceId: "test", now: NOW });
    const source = readFileSync(new URL("../assets/lab/sample-room.jpg", import.meta.url));
    const metadata = Buffer.from("Exif\0\0PRIVATE-GPS-TEST");
    const length = Buffer.alloc(2); length.writeUInt16BE(metadata.length + 2);
    const jpeg = Buffer.concat([source.subarray(0, 2), Buffer.from([255, 225]), length, metadata, source.subarray(2)]);
    const input = { bookingId: booking.id, kind: "photo" as const, photo: { base64: jpeg.toString("base64"), contentType: "image/jpeg" }, notes: "Isolated test evidence", sourceEventId: "photo-upload", traceId: "test", now: booking.startsAt };
    await assert.rejects(() => submitInspectionEvidence(db, guest, input, storage), /inspection agent|inspector/i);
    await assert.rejects(() => submitInspectionEvidence(db, inspector, { ...input, now: NOW }, storage), /not started/i);
    await assert.rejects(() => submitInspectionEvidence(db, inspector, { ...input, photo: { base64: "not base64", contentType: "image/jpeg" } }, storage), /JPEG|PNG/i);
    await assert.rejects(() => submitInspectionEvidence(db, inspector, { ...input, photo: { base64: "AAAA", contentType: "image/jpeg" } }, storage), /photo.*read/i);
    assert.equal(puts, 0);
    const evidence = await submitInspectionEvidence(db, inspector, input, storage);
    assert.equal(evidence.listingMediaId, undefined, "new evidence is not a listing owner upload");
    assert.equal("storageKey" in evidence, false, "private key is never a DTO field");
    const row = await db.queryOne<{ storage_key: string; byte_size: number; content_sha256: string }>("SELECT storage_key,byte_size,content_sha256 FROM homes_inspection_evidence WHERE id=$1", [evidence.id]);
    assert.ok(row?.storage_key.startsWith(`homes-inspections/${TENANT}/`));
    const safe = safePhoto(jpeg, "image/jpeg");
    assert.deepEqual(objects.get(row!.storage_key), safe);
    assert.equal(safe.includes(metadata), false, "EXIF is stripped before storage");
    assert.equal(Number(row!.byte_size), safe.length);
    assert.equal(row!.content_sha256.length, 64);
    assert.deepEqual(await submitInspectionEvidence(db, inspector, input, storage), evidence);
    assert.equal(puts, 1, "retries do not write another object");
    await assert.rejects(() => submitInspectionEvidence(db, inspector, { ...input, notes: "changed payload" }, storage), /key.*different/i);
    assert.equal((await readInspectionEvidencePhoto(db, storage, guest, request.id, evidence.id)).uri, `data:image/jpeg;base64,${safe.toString("base64")}`);
    await assert.rejects(() => readInspectionEvidencePhoto(db, storage, { ...guest, tenantId: "other-tenant" }, request.id, evidence.id), /not found/i);
    const stranger = await getOrCreateHomesParticipant(db, { tenantId: TENANT, phoneNumber: "+2348000071012", now: NOW });
    const other = await resolveInspectionActor(db, { tenantId: TENANT, participantId: stranger.id });
    await assert.rejects(() => readInspectionEvidencePhoto(db, storage, other, request.id, evidence.id), /cannot see/i);
    await db.execute("UPDATE homes_inspection_agents SET status='paused' WHERE id=$1", [supply.agent.id]);
    await assert.rejects(() => readInspectionEvidencePhoto(db, storage, inspector, request.id, evidence.id), /approval.*active/i);
    await db.execute("UPDATE homes_inspection_agents SET status='active' WHERE id=$1", [supply.agent.id]);
    // Decoder failure after put must leave a recoverable intent when removal also fails.
    failRemove = true;
    const invalid = { ...input, photo: { base64: Buffer.from([255, 216, 255, 217]).toString("base64"), contentType: "image/jpeg" }, sourceEventId: "decoder-failure" };
    await assert.rejects(() => submitInspectionEvidence(db, inspector, invalid, storage), /decoded/i);
    assert.equal(objects.size, 2);
    assert.equal((await db.query("SELECT * FROM homes_inspection_photo_cleanup")).length, 1);
    failRemove = false;
    await drainInspectionPhotoCleanup(db, storage, 5, 0);
    assert.equal(objects.size, 1);
    assert.equal((await db.query("SELECT * FROM homes_inspection_photo_cleanup")).length, 0);
    const execute = db.execute.bind(db);
    db.execute = async (sql, params) => {
      if (sql.startsWith("INSERT INTO homes_inspection_mutation_results")) throw new Error("Test result-write failure");
      return await execute(sql, params);
    };
    failRemove = true;
    try { await assert.rejects(() => submitInspectionEvidence(db, inspector, { ...input, sourceEventId: "rollback-upload" }, storage), /result-write failure/); }
    finally { db.execute = execute; failRemove = false; }
    assert.equal((await db.query("SELECT * FROM homes_inspection_evidence WHERE source_event_id='rollback-upload'")).length, 0);
    assert.equal(objects.size, 2);
    await drainInspectionPhotoCleanup(db, storage, 5, 0);
    assert.equal(objects.size, 1);
    // An interrupted upload is reconciled, while uncertain commits preserve referenced bytes.
    const interrupted = `homes-inspections/${TENANT}/interrupted-test`;
    objects.set(interrupted, safe);
    await db.execute("INSERT INTO homes_inspection_photo_cleanup (storage_key,tenant_id,created_at) VALUES ($1,$2,$3),($4,$2,$3)", [interrupted, TENANT, NOW, row!.storage_key]);
    await drainInspectionPhotoCleanup(db, storage, 5, 0);
    assert.equal(objects.has(interrupted), false);
    assert.deepEqual(objects.get(row!.storage_key), safe);
    assert.equal((await db.query("SELECT * FROM homes_inspection_photo_cleanup")).length, 0);
    // An upload that times out may still arrive after the answer. Its record waits for a later cleanup.
    let late = "";
    const slow: UploadStorage = { ...storage, async put(key) { late = key; throw new UploadStorageTimeoutError(); } };
    await assert.rejects(() => submitInspectionEvidence(db, inspector, { ...input, sourceEventId: "timed-out-upload" }, slow), UploadStorageTimeoutError);
    objects.set(late, safe);
    assert.deepEqual((await db.query("SELECT storage_key FROM homes_inspection_photo_cleanup")).map(record => record.storage_key), [late]);
    await db.execute("INSERT INTO homes_inspection_photo_cleanup (storage_key,tenant_id,created_at) VALUES ('1',$1,$2),('2',$1,$2)", [TENANT, NOW]);
    let removals = 0, tried = "";
    await drainInspectionPhotoCleanup(db, { ...storage, async remove(key) { removals++; tried = key; throw new UploadStorageTimeoutError(); } }, 5, 0);
    assert.equal(removals, 1, "one unanswered removal ends the round");
    assert.notEqual((await db.queryOne<{ storage_key: string }>("SELECT storage_key FROM homes_inspection_photo_cleanup ORDER BY created_at LIMIT 1"))!.storage_key, tried, "the next round starts with another file");
    await drainInspectionPhotoCleanup(db, storage, 5, 0);
    assert.equal(objects.has(late), false);
    const beforeClosed = puts;
    await submitInspectionReport(db, inspector, { bookingId: booking.id, summary: "Fixture report", findings: "No real inspection", checklist: { condition: "Test only" }, sourceEventId: "photo-report", traceId: "test", now: booking.startsAt });
    await assert.rejects(() => submitInspectionEvidence(db, inspector, { ...input, sourceEventId: "late-upload" }, storage), /closed/i);
    assert.equal(puts, beforeClosed);
    assert.equal((await readInspectionEvidencePhoto(db, storage, guest, request.id, evidence.id)).uri.startsWith("data:image/jpeg;base64,"), true);
    const before = objects.get(row!.storage_key)!;
    objects.set(row!.storage_key, Buffer.from("tampered"));
    await assert.rejects(() => readInspectionEvidencePhoto(db, storage, guest, request.id, evidence.id), /unavailable/i);
    objects.set(row!.storage_key, before);
    const next = await requestInspection(db, guest, { listingId: listing.id, agentId: supply.agent.id, scope: "Fee boundary test", sourceEventId: "fee-request", traceId: "test", now: NOW });
    const second = await confirmInspectionBooking(db, guest, { requestId: next.id, slotId: supply.slots[1]!.id, expectedQuoteVersion: 1, sourceEventId: "fee-confirm", traceId: "test", now: NOW });
    const cutoff = new Date(Date.parse(second.booking.startsAt) - second.booking.cancellationWindowHours * 3_600_000);
    const cancel = { bookingId: second.booking.id, expectedCancellationFeeMinorUnits: 0, sourceEventId: "fee-cancel", traceId: "test", now: new Date(cutoff.getTime() + 1).toISOString() };
    await assert.rejects(() => cancelInspectionBooking(db, guest, cancel), /fee changed/i);
    assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM homes_inspection_bookings WHERE id=$1", [second.booking.id]))!.status, "confirmed");
    assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM homes_inspection_agent_slots WHERE id=$1", [supply.slots[1]!.id]))!.status, "booked");
    assert.equal((await db.query("SELECT * FROM homes_inspection_mutation_results WHERE source_event_id='fee-cancel'")).length, 0);
    const accepted = { ...cancel, expectedCancellationFeeMinorUnits: second.booking.cancellationFeeMinorUnits };
    const cancelled = await cancelInspectionBooking(db, guest, accepted);
    assert.equal(cancelled.cancellationFeeAppliedMinorUnits, second.booking.cancellationFeeMinorUnits);
    assert.deepEqual(await cancelInspectionBooking(db, guest, { ...accepted, now: second.booking.endsAt }), cancelled, "lost-response replay preserves the accepted result after time advances");

  } finally { await db.close(); }
});
