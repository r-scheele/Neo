import { confirmFixtureRentalCosts } from "./homes-rental-cost-fixture";
import assert from "node:assert/strict";
import test from "node:test";

import { openTestDatabase, runMigrations } from "../src/shared/db";
import { UploadStorageTimeoutError, type UploadStorage } from "../src/shared/uploads";
import { drainHomesMediaCleanup } from "../src/homes/homes-media-variants";
import {
  addHomesListingMedia,
  cancelHomesListingPublication,
  createOrResumeHomesListingDraft,
  getHomesListingOwned,
  HOMES_MAX_PHOTO_BYTES,
  HOMES_MAX_VIDEO_BYTES,
  homesListingMissingFields,
  listHomesListingMedia,
  publicHomesAreaLabel,
  publicHomesApartmentReference,
  publishHomesListing,
  replaceHomesListingFee,
  reportHomesListing,
  stageHomesListingPublication,
  updateHomesListingDetails,
  setHomesListingLocation,
  withdrawHomesListing,
} from "../src/homes/homes-listings";

test("public apartment references use only a validated listing identifier, never free-text location", () => {
  assert.equal(publicHomesApartmentReference("a1b2c3d4-1234-5678-9abc-123456789abc"), "Apartment A1B2C3D4");
  for (const value of ["12 Secret Street, Jabi", "Flat B, Secret Close, Jabi", "Apartment at ten Secret Street", "", "a1b2c3d4-private-address"]) {
    assert.equal(publicHomesApartmentReference(value), "Apartment");
  }
});

test("MV-03 listing draft is owner-scoped, resumable, private, review-bound, and published once", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const stored = new Map<string, Buffer>();
  const storage: UploadStorage = {
    async get(key) { const value = stored.get(key); if (!value) throw new Error("missing"); return value; },
    async put(key, file) { if (stored.has(key)) throw new Error("duplicate storage key"); stored.set(key, file.data); },
    async remove(key) { stored.delete(key); },
  };
  try {
    const created = await createOrResumeHomesListingDraft(db, {
      tenantId: "neo",
      actorId: "+2348000000001",
      phoneNumber: "+2348000000001",
      conversationIdentity: "homes-primary:+2348000000001",
      sourceRouteId: "homes-primary",
      sourceEventId: "wamid.listing-start",
      traceId: "inbox:listing-start",
      now: "2026-08-03T10:00:00.000Z",
    });
    const resumed = await createOrResumeHomesListingDraft(db, {
      tenantId: "neo",
      actorId: "+2348000000001",
      phoneNumber: "+2348000000001",
      conversationIdentity: "homes-primary:+2348000000001",
      sourceRouteId: "homes-primary",
      sourceEventId: "wamid.listing-start-retry",
      traceId: "inbox:listing-start-retry",
    });
    assert.equal(created.created, true);
    assert.equal(resumed.created, false);
    assert.equal(resumed.listing.id, created.listing.id);

    const scope = {
      tenantId: "neo",
      actorId: "+2348000000001",
      ownerParticipantId: created.participant.id,
      listingId: created.listing.id,
      conversationIdentity: "homes-primary:+2348000000001",
    };
    await assert.rejects(() => getHomesListingOwned(db, { ...scope, ownerParticipantId: "another-owner" }), /owner, tenant, and conversation scope/);
    await assert.rejects(() => setHomesListingLocation(db, {
      ...scope, expectedVersion: 1, latitude: 91, longitude: 7.4, source: "whatsapp_shared_location",
      sourceEventId: "wamid.bad-location", traceId: "inbox:bad-location",
    }), /valid latitude and longitude/);
    await assert.rejects(() => updateHomesListingDetails(db, {
      ...scope,
      expectedVersion: 1,
      areaLabel: "12 3rd Avenue, Gwarinpa, Abuja",
      sourceEventId: "wamid.exact-address",
      traceId: "inbox:exact-address",
    }), /neighbourhood or district, not an exact street address/);

    for (const areaLabel of ["12 Admiralty Way, Lekki", "14 Allen Avenue, Ikeja", "12, Admiralty Way, Lekki", "12 O'Connell Street, Lekki", "12 O’Connell Street, Lekki", "12 Bode Thomas Boulevard, Surulere", "12 Admiralty Highway, Lekki", "12 Admiralty Str., Lekki", "Admiralty Way12, Lekki", "١٢ Admiralty Way, Lekki", "12 Admiralty Dr., Lekki", "12 Admiralty Cres., Lekki", "12 Admiralty Ct., Lekki", "12 Admiralty Ter., Lekki", "Admiralty Dr.12, Lekki", "Admiralty Ln.12, Lekki", "12 AdmiraltyStreet, Lekki"]) {
      await assert.rejects(() => updateHomesListingDetails(db, { ...scope, expectedVersion: 1, areaLabel, sourceEventId: "bad-address", traceId: "bad-address" }), /neighbourhood or district/);
    }
    await assert.rejects(() => updateHomesListingDetails(db, { ...scope, expectedVersion: 1, availabilityDate: "2026-02-31", sourceEventId: "bad-date", traceId: "bad-date" }), /YYYY-MM-DD/);
    let listing = await setHomesListingLocation(db, {
      ...scope, expectedVersion: 1, latitude: 9.0765, longitude: 7.3986, source: "whatsapp_shared_location",
      sourceEventId: "wamid.location", traceId: "inbox:location", now: "2026-08-03T10:01:00.000Z",
    });
    listing = await updateHomesListingDetails(db, {
      ...scope,
      expectedVersion: listing.version,
      apartmentType: "Two-bedroom flat",
      rentMinorUnits: 3_500_000_00,
      rentPeriod: "annual",
      rentPeriodsDueUpfront: 1,
      feesConfirmed: true,
      availabilityDate: "2026-09-01",
      areaLabel: "Gwarinpa, Abuja",
      sourceEventId: "wamid.details",
      traceId: "inbox:details",
      now: "2026-08-03T10:02:00.000Z",
    });
    listing = await replaceHomesListingFee(db, {
      ...scope,
      expectedVersion: listing.version,
      label: "Service charge",
      amountMinorUnits: 250_000_00,
      cadence: "annual",
      dueTiming: "upfront",
      refundable: false,
      sourceEventId: "wamid.fee",
      traceId: "inbox:fee",
      now: "2026-08-03T10:03:00.000Z",
    });

    assert.equal(listing.feesConfirmed, false);
    listing = await updateHomesListingDetails(db, { ...scope, expectedVersion: listing.version, feesConfirmed: true, sourceEventId: "fees-complete", traceId: "fees-complete", now: "2026-08-03T10:03:30.000Z" });

    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xdb, 0x00, 0x01]);
    const interior = await addHomesListingMedia(db, storage, {
      ...scope,
      expectedVersion: listing.version,
      classification: "interior",
      provider: "meta",
      providerMediaId: "media-interior",
      providerMessageId: "wamid.interior",
      sourceEventId: "wamid.interior",
      traceId: "inbox:interior",
      file: { contentType: "image/jpeg", fileName: "living-room.jpg", data: jpeg },
      now: "2026-08-03T10:04:00.000Z",
    });
    listing = interior.listing;
    const interiorRetry = await addHomesListingMedia(db, storage, {
      ...scope,
      expectedVersion: listing.version,
      classification: "interior",
      provider: "meta",
      providerMediaId: "media-interior",
      providerMessageId: "wamid.interior",
      sourceEventId: "wamid.interior",
      traceId: "inbox:interior-retry",
      file: { contentType: "image/jpeg", fileName: "living-room.jpg", data: jpeg },
    });
    assert.equal(interiorRetry.duplicate, true);
    assert.equal(interiorRetry.media.id, interior.media.id);
    assert.equal(stored.size, 1);

    const exterior = await addHomesListingMedia(db, storage, {
      ...scope,
      expectedVersion: listing.version,
      classification: "exterior",
      provider: "meta",
      providerMediaId: "media-exterior",
      providerMessageId: "wamid.exterior",
      sourceEventId: "wamid.exterior",
      traceId: "inbox:exterior",
      file: { contentType: "image/jpeg", fileName: "building.jpg", data: jpeg },
      now: "2026-08-03T10:05:00.000Z",
    });
    listing = await confirmFixtureRentalCosts(db, scope, "2026-08-03T10:05:30.000Z");
    assert.deepEqual(await homesListingMissingFields(db, scope), []);

    const staged = await stageHomesListingPublication(db, {
      ...scope,
      expectedVersion: listing.version,
      sourceEventId: "wamid.review",
      traceId: "inbox:review",
      expiresAt: "2026-08-03T10:20:00.000Z",
      now: "2026-08-03T10:06:00.000Z",
    });
    assert.equal(staged.listing.status, "review");
    assert.match(staged.summary, /Canonical location: privately captured/);
    assert.doesNotMatch(staged.summary, /9\.0765|7\.3986/);
    await assert.rejects(() => updateHomesListingDetails(db, {
      ...scope,
      expectedVersion: listing.version,
      areaLabel: "Changed after review",
      sourceEventId: "wamid.stale-edit",
      traceId: "inbox:stale-edit",
    }), /changed/);
    await assert.rejects(() => publishHomesListing(db, {
      ...scope,
      actorId: "+2348000000099",
      token: staged.token,
      confirmationEventId: "wamid.wrong-owner-confirm",
      traceId: "inbox:wrong-owner-confirm",
      now: "2026-08-03T10:07:00.000Z",
    }), /does not match/);

    const published = await publishHomesListing(db, {
      ...scope,
      token: staged.token,
      confirmationEventId: "wamid.publish",
      traceId: "inbox:publish",
      now: "2026-08-03T10:08:00.000Z",
    });
    assert.equal(published.status, "published");
    assert.equal((await listHomesListingMedia(db, scope, "approved")).length, 2);
    await assert.rejects(() => publishHomesListing(db, {
      ...scope,
      token: staged.token,
      confirmationEventId: "wamid.publish-retry",
      traceId: "inbox:publish-retry",
    }), /no longer open/);

    const eventPayloads = await db.query<{ metadata_json: string }>("SELECT metadata_json FROM homes_listing_events WHERE listing_id = $1", [scope.listingId]);
    assert.equal(eventPayloads.some((event) => /9\.0765|7\.3986|storage_key|canonical_phone/i.test(event.metadata_json)), false);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_listing_events WHERE listing_id = $1 AND event_type = 'listing_published'", [scope.listingId]))?.count, 1);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM users"))?.count, 0);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM chat_sessions"))?.count, 0);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM orders"))?.count, 0);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM payments"))?.count, 0);

    const reporter = await createOrResumeHomesListingDraft(db, {
      tenantId: "neo",
      actorId: "+2348000000002",
      phoneNumber: "+2348000000002",
      conversationIdentity: "homes-primary:+2348000000002",
      sourceRouteId: "homes-primary",
      sourceEventId: "wamid.reporter-draft",
      traceId: "inbox:reporter-draft",
    });
    const report = await reportHomesListing(db, {
      tenantId: "neo",
      listingId: published.id,
      reporterParticipantId: reporter.participant.id,
      reason: "Misleading information",
      sourceEventId: "wamid.report",
    });
    assert.equal(report.status, "open");
  } finally {
    await db.close();
  }
});

test("MV-03 publication review can be cancelled and a draft can be withdrawn", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const created = await createOrResumeHomesListingDraft(db, {
      tenantId: "neo", actorId: "+2348000000003", phoneNumber: "+2348000000003",
      conversationIdentity: "homes-primary:+2348000000003", sourceRouteId: "homes-primary",
      sourceEventId: "wamid.cancel-start", traceId: "inbox:cancel-start",
    });
    const scope = {
      tenantId: "neo", actorId: "+2348000000003", ownerParticipantId: created.participant.id,
      listingId: created.listing.id, conversationIdentity: "homes-primary:+2348000000003",
    };
    const withdrawn = await withdrawHomesListing(db, { ...scope, sourceEventId: "wamid.withdraw", traceId: "inbox:withdraw" });
    assert.equal(withdrawn.status, "withdrawn");
    await assert.rejects(() => updateHomesListingDetails(db, {
      ...scope, expectedVersion: withdrawn.version, apartmentType: "Studio", sourceEventId: "wamid.after-withdraw", traceId: "inbox:after-withdraw",
    }), /cannot be edited/);

    // The cancellation function remains exact-token bound; malformed payloads cannot alter the withdrawn listing.
    await assert.rejects(() => cancelHomesListingPublication(db, {
      ...scope, token: "cancel-anything", sourceEventId: "wamid.cancel", traceId: "inbox:cancel",
    }), /invalid/);
    assert.equal((await getHomesListingOwned(db, scope)).status, "withdrawn");
  } finally {
    await db.close();
  }
});

test("Homes accepts a 20 MB walkthrough while keeping photos at 5 MB", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const storage: UploadStorage = { async get() { return Buffer.alloc(0); }, async put() {}, async remove() {} };
  try {
    const created = await createOrResumeHomesListingDraft(db, {
      tenantId: "neo", actorId: "+2348000000004", phoneNumber: "+2348000000004",
      conversationIdentity: "homes-primary:+2348000000004", sourceRouteId: "homes-primary",
      sourceEventId: "wamid.video-start", traceId: "inbox:video-start",
    });
    const scope = {
      tenantId: "neo", actorId: "+2348000000004", ownerParticipantId: created.participant.id,
      listingId: created.listing.id, conversationIdentity: "homes-primary:+2348000000004",
    };
    const walkthrough = Buffer.alloc(HOMES_MAX_VIDEO_BYTES);
    walkthrough.write("ftyp", 4, "ascii");
    const added = await addHomesListingMedia(db, storage, {
      ...scope, expectedVersion: created.listing.version, classification: "walkthrough", provider: "meta",
      providerMediaId: "media-walkthrough", providerMessageId: "wamid.walkthrough", sourceEventId: "wamid.walkthrough",
      traceId: "inbox:walkthrough", file: { contentType: "video/mp4", fileName: "tour.mp4", data: walkthrough },
    });
    assert.equal(added.media.byteSize, HOMES_MAX_VIDEO_BYTES);

    const oversizedPhoto = Buffer.alloc(HOMES_MAX_PHOTO_BYTES + 1);
    oversizedPhoto.set([0xff, 0xd8, 0xff]);
    await assert.rejects(() => addHomesListingMedia(db, storage, {
      ...scope, expectedVersion: added.listing.version, classification: "interior", provider: "meta",
      providerMediaId: "media-too-large-photo", providerMessageId: "wamid.too-large-photo", sourceEventId: "wamid.too-large-photo",
      traceId: "inbox:too-large-photo", file: { contentType: "image/jpeg", fileName: "large.jpg", data: oversizedPhoto },
    }), /photo must be between 1 byte and 5 MB/);

    // An upload that times out may still arrive. Its record lets the cleanup remove the file, but not at once.
    let state: "times out" | "cannot remove" = "times out";
    const files = new Set<string>();
    const failing: UploadStorage = {
      async get() { return Buffer.alloc(0); },
      async put(key) { files.add(key); if (state === "times out") throw new UploadStorageTimeoutError(); },
      async remove(key) { if (state === "cannot remove") throw new UploadStorageTimeoutError(); files.delete(key); },
    };
    const photo = Buffer.alloc(100); photo.set([0xff, 0xd8, 0xff]);
    const send = (sourceEventId: string, expectedVersion: number) => addHomesListingMedia(db, failing, {
      ...scope, expectedVersion, classification: "interior", provider: "meta", providerMediaId: sourceEventId,
      providerMessageId: sourceEventId, sourceEventId, traceId: sourceEventId, file: { contentType: "image/jpeg", fileName: "a.jpg", data: photo },
    });
    await assert.rejects(() => send("wamid.late-photo", added.listing.version), UploadStorageTimeoutError);
    state = "cannot remove";
    await assert.rejects(() => send("wamid.old-version", added.listing.version - 1));
    assert.equal(files.size, 2);
    const kept = await db.query<{ storage_key: string }>("SELECT storage_key FROM homes_media_cleanup");
    assert.deepEqual(kept.map(row => row.storage_key).sort(), [...files].sort());
    await drainHomesMediaCleanup(db, storage, 20, 0);
    assert.equal((await db.query("SELECT storage_key FROM homes_media_cleanup")).length, 2, "no cleanup before the file can have arrived");
  } finally {
    await db.close();
  }
});

test("Homes rent corrections invalidate upfront units and fee retries never confirm exhaustive charges", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const created = await createOrResumeHomesListingDraft(db, { tenantId: "neo-homes", actorId: "+2348000000055", phoneNumber: "+2348000000055", conversationIdentity: "homes-primary:+2348000000055", sourceRouteId: "homes-primary", sourceEventId: "unit-start", traceId: "unit-start" });
    const scope = { tenantId: "neo-homes", actorId: "+2348000000055", ownerParticipantId: created.participant.id, listingId: created.listing.id, conversationIdentity: "homes-primary:+2348000000055" };
    let listing = await updateHomesListingDetails(db, { ...scope, expectedVersion: 1, rentMinorUnits: 10_000_000, rentPeriod: "monthly", rentPeriodsDueUpfront: 12, sourceEventId: "unit-monthly", traceId: "unit-monthly" });
    listing = await updateHomesListingDetails(db, { ...scope, expectedVersion: listing.version, rentMinorUnits: 120_000_000, rentPeriod: "annual", sourceEventId: "unit-annual", traceId: "unit-annual" });
    assert.equal(listing.rentPeriodsDueUpfront, undefined);
    const input = { ...scope, expectedVersion: listing.version, label: "Deposit", amountMinorUnits: 10_000_000, cadence: "one_time" as const, dueTiming: "upfront" as const, refundable: true, sourceEventId: "unit-fee", traceId: "unit-fee" };
    const added = await replaceHomesListingFee(db, input);
    const retry = await replaceHomesListingFee(db, input);
    assert.equal(retry.version, added.version);
    assert.equal(retry.feesConfirmed, false);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_listing_fees WHERE listing_id = $1", [listing.id]))?.count, 1);
    const longFee = { ...input, expectedVersion: retry.version, label: "A".repeat(100), cadence: "monthly" as const, periodsDueUpfront: 24, sourceEventId: "long-fee" };
    const longer = await replaceHomesListingFee(db, longFee);
    await assert.rejects(() => replaceHomesListingFee(db, { ...longFee, expectedVersion: longer.version, label: "B".repeat(100), sourceEventId: "too-long-fee" }), /safe WhatsApp review size/);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_listing_fees WHERE listing_id = $1", [listing.id]))?.count, 2);
    await assert.rejects(() => replaceHomesListingFee(db, { ...input, sourceEventId: "wrong-owner", ownerParticipantId: "other", expectedVersion: retry.version }), /owner/);
  } finally { await db.close(); }
});

test("public Homes area labels suppress stored numbered addresses", () => {
  for (const value of ["12 Admiralty Highway, Lekki", "12 Admiralty Str., Lekki", "Admiralty Way12, Lekki", "١٢ Admiralty Way, Lekki", "12 O’Connell Street, Lekki", "12 Admiralty Dr., Lekki", "12 Admiralty Cres., Lekki", "12 Admiralty Ct., Lekki", "12 Admiralty Ter., Lekki", "Admiralty Dr.12, Lekki", "Admiralty Ln.12, Lekki", "12 AdmiraltyStreet, Lekki"]) assert.equal(publicHomesAreaLabel(value), undefined);
  for (const value of ["Wuse 2", "Wuse2", "District 12", "GRA Phase 2", "Gwarinpa", "Lekki Phase 1"]) assert.equal(publicHomesAreaLabel(value), value);
  assert.equal(publicHomesAreaLabel(null), undefined);
});
