import "./support/block-network";
import { homesErasureAuthority } from "./homes-erasure-fixture";
import { deleteHomesParticipantData } from "../src/homes/homes-privacy";
import { evaluateHomesListingMatches } from "../src/homes/homes-matching";
import { createOrResumeHomesSearchDraft } from "../src/homes/homes-searches";
import { stageRentalCostReview, confirmRentalCostReview } from "../src/homes/homes-rental-costs";
import { processHomesSupplyConversation } from "../../../whatsapp/neo-homes/src/homes-conversation";
import { mockWhatsAppProvider } from "../src/shared/whatsapp-provider";
import assert from "node:assert/strict";
import test from "node:test";

import { openDatabase, openTestDatabase, runMigrations, testPostgresDatabaseUrl } from "../src/shared/db";
import { drainHomesMediaCleanup } from "../src/homes/homes-media-variants";
import { UploadStorageTimeoutError, type UploadStorage } from "../src/shared/uploads";
import { createOrResumeHomesListingDraft, findOpenHomesListing } from "../src/homes/homes-listings";
import {
  addHomesMobileListingMedia,
  cancelHomesMobileListingReview,
  confirmHomesMobileListingNoFees,
  getHomesMobileListingDraft,
  getHomesMobilePublishedListing,
  listHomesMobileListings,
  publishHomesMobileListing,
  removeHomesMobileListingFee,
  removeHomesMobileListingMedia,
  replaceHomesMobileListingFee,
  setHomesMobileListingLocation,
  setHomesMobileListingRole,
  stageHomesMobileListingReview,
  startHomesMobileListingDraft,
  updateHomesMobileListingDetails,
  withdrawHomesMobileListing,
  type HomesMobileListingsSession,
} from "../src/homes/mobile-listings/index";
import { HomesListingsError } from "../src/homes/mobile-listings/types";

const TENANT = "neo-homes";
const ROUTE = "homes-primary";

function sessionFor(phone: string): HomesMobileListingsSession {
  return {
    sessionId: `test-session:${phone}`,
    tenantId: TENANT,
    routeId: ROUTE,
    participantId: undefined,
    canonicalPhone: phone,
    conversationIdentity: `${ROUTE}:${phone}`,
    displayName: null,
    isStaff: false,
  };
}

function memoryStorage(): { storage: UploadStorage; stored: Map<string, Buffer> } {
  const stored = new Map<string, Buffer>();
  return {
    stored,
    storage: {
      async get(key) {
        const value = stored.get(key);
        if (!value) throw new Error("missing object");
        return value;
      },
      async put(key, file) {
        if (stored.has(key)) throw new Error("duplicate storage key");
        stored.set(key, file.data);
      },
      async remove(key) {
        stored.delete(key);
      },
    },
  };
}

async function mustDraft(
  db: Parameters<typeof getHomesMobileListingDraft>[0],
  session: HomesMobileListingsSession,
  listingId: string,
) {
  const draft = await getHomesMobileListingDraft(db, session, { listingId });
  if (!draft) throw new Error("Expected a listing draft.");
  return draft;
}

// A minimal JPEG header is enough for the domain's content sniffing.
const jpegBytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 7)]);

async function completeDraft(
  db: Parameters<typeof startHomesMobileListingDraft>[0],
  storage: UploadStorage,
  session: HomesMobileListingsSession,
) {
  const started = await startHomesMobileListingDraft(db, session);
  let draft = await mustDraft(db, session, started.listing.id);
  draft = await setHomesMobileListingRole(db, session, { listingId: draft.id, listerRole: "moving_out" });
  draft = await updateHomesMobileListingDetails(db, session, {
    listingId: draft.id,
    expectedVersion: draft.version,
    apartmentType: "2 bedroom flat",
    rentMinorUnits: 15_000_000,
    rentPeriod: "monthly",
    rentPeriodsDueUpfront: 1,
    availabilityDate: "2026-11-01",
    areaLabel: "Gwarinpa, Abuja",
  });
  draft = await confirmHomesMobileListingNoFees(db, session, { listingId: draft.id, expectedVersion: draft.version });
  const scope = { tenantId: TENANT, actorId: started.listing.ownerParticipantId, ownerParticipantId: started.listing.ownerParticipantId, listingId: draft.id, conversationIdentity: started.listing.conversationIdentity };
  const costReview = await stageRentalCostReview(db, { ...scope, expectedVersion: draft.version, requestKey: "complete-cost-review", costs: { rent: "150000", rentPeriod: "monthly", rentPeriods: 1, charges: [], otherChargesConfirmed: true, enteredTotalPackage: "150000" } });
  await confirmRentalCostReview(db, { ...scope, reviewId: costReview.id, digest: costReview.digest, confirmed: true });
  draft = await mustDraft(db, session, draft.id);
  draft = await setHomesMobileListingLocation(db, session, {
    listingId: draft.id,
    expectedVersion: draft.version,
    latitude: 9.0765,
    longitude: 7.3986,
  });
  const interior = await addHomesMobileListingMedia(db, storage, session, {
    listingId: draft.id,
    expectedVersion: draft.version,
    classification: "interior",
    clientMediaId: "complete-interior",
    file: { contentType: "image/jpeg", data: jpegBytes, fileName: "interior.jpg" },
  });
  const exterior = await addHomesMobileListingMedia(db, storage, session, {
    listingId: draft.id,
    expectedVersion: interior.view.version,
    classification: "exterior",
    clientMediaId: "complete-exterior",
    file: { contentType: "image/jpeg", data: jpegBytes, fileName: "exterior.jpg" },
  });
  return exterior.view;
}

test("MV-L1 mobile draft is resumable, owner-scoped, private and shared with the WhatsApp record", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const session = sessionFor("+2348000000091");
    const started = await startHomesMobileListingDraft(db, session);
    assert.equal(started.created, true);
    const resumed = await startHomesMobileListingDraft(db, session);
    assert.equal(resumed.created, false);
    assert.equal(resumed.listing.id, started.listing.id);

    const draft = await mustDraft(db, session, started.listing.id);
    assert.equal(draft.status, "draft");
    assert.equal(draft.missingFields.includes("apartment type"), true);
    assert.equal(draft.nextStep.id, "role");
    assert.equal(draft.media.length, 0);

    // Another participant cannot reach or change the listing.
    const other = sessionFor("+2348000000092");
    await assert.rejects(
      () => getHomesMobileListingDraft(db, other, { listingId: draft.id }),
      (error: unknown) => error instanceof HomesListingsError && error.code === "not_found",
    );
    await assert.rejects(
      () => updateHomesMobileListingDetails(db, other, { listingId: draft.id, expectedVersion: draft.version, apartmentType: "1 bedroom" }),
      (error: unknown) => error instanceof HomesListingsError && error.code === "not_found",
    );

    // The WhatsApp domain sees exactly the same canonical draft.
    const whatsappDraft = await findOpenHomesListing(db, {
      tenantId: TENANT,
      ownerParticipantId: draft.id ? (await resolveOwnerId(db, session)) : "",
      conversationIdentity: `${ROUTE}:+2348000000091`,
    });
    assert.ok(whatsappDraft);
    assert.equal(whatsappDraft.id, draft.id);
  } finally {
    await db.close();
  }
});

async function resolveOwnerId(db: Parameters<typeof startHomesMobileListingDraft>[0], session: HomesMobileListingsSession): Promise<string> {
  const row = await db.queryOne<{ owner_participant_id: string }>(
    "SELECT owner_participant_id FROM homes_listings WHERE tenant_id = $1 AND conversation_identity = $2 LIMIT 1",
    [TENANT, session.conversationIdentity],
  );
  assert.ok(row);
  return row.owner_participant_id;
}

test("MV-L2 a listing created over WhatsApp is resumable and editable from the mobile lane", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const phone = "+2348000000093";
    const whatsapp = await createOrResumeHomesListingDraft(db, {
      tenantId: TENANT,
      actorId: phone,
      phoneNumber: phone,
      conversationIdentity: `${ROUTE}:${phone}`,
      sourceRouteId: ROUTE,
      sourceEventId: "wamid.whatsapp-listing-start",
      traceId: "inbox:whatsapp-listing-start",
    });
    assert.equal(whatsapp.created, true);

    const session = sessionFor(phone);
    session.conversationIdentity = `whatsapp:${phone}`;
    const mobile = await startHomesMobileListingDraft(db, session);
    assert.equal(mobile.created, false);
    assert.equal(mobile.listing.id, whatsapp.listing.id);

    const draft = await mustDraft(db, session, whatsapp.listing.id);
    assert.equal(draft.status, "draft");
    const edited = await updateHomesMobileListingDetails(db, session, { listingId: draft.id, expectedVersion: draft.version, apartmentType: "1 bedroom flat" });
    assert.equal(edited.apartmentType, "1 bedroom flat");
  } finally {
    await db.close();
  }
});

test("MV-L3 typed details, fees, fee removal and the no-fee answer move the missing-field card", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const session = sessionFor("+2348000000094");
    const started = await startHomesMobileListingDraft(db, session);
    let draft = await mustDraft(db, session, started.listing.id);

    draft = await setHomesMobileListingRole(db, session, { listingId: draft.id, listerRole: "agent", agencyName: "Sparrow Homes" });
    draft = await updateHomesMobileListingDetails(db, session, {
      listingId: draft.id,
      expectedVersion: draft.version,
      apartmentType: "3 bedroom flat",
      rentMinorUnits: 25_000_000,
      rentPeriod: "annual",
      rentPeriodsDueUpfront: 0,
      availabilityDate: "2026-12-01",
      areaLabel: "Lekki Phase 1",
    });
    assert.equal(draft.apartmentType, "3 bedroom flat");
    assert.equal(draft.rentPeriod, "annual");
    assert.equal(draft.availabilityDate, "2026-12-01");
    assert.equal(draft.areaLabel, "Lekki Phase 1");
    assert.equal(draft.listerRole, "agent");
    assert.equal(draft.agencyName, "Sparrow Homes");
    assert.equal(draft.missingFields.includes("associated fees"), true);

    draft = await replaceHomesMobileListingFee(db, session, {
      listingId: draft.id,
      expectedVersion: draft.version,
      label: "Service charge",
      amountMinorUnits: 2_500_000,
      cadence: "annual",
      dueTiming: "upfront",
    });
    assert.equal(draft.fees.length, 1);
    assert.equal(draft.fees[0]?.label, "Service charge");
    assert.equal(draft.fees[0]?.cadence, "annual");
    assert.equal(draft.feesConfirmed, false);

    draft = await updateHomesMobileListingDetails(db, session, { listingId: draft.id, expectedVersion: draft.version, feesConfirmed: true });
    assert.equal(draft.feesConfirmed, true);
    assert.equal(draft.missingFields.includes("associated fees"), false);

    // "No fees" cannot be claimed while a fee is still attached.
    await assert.rejects(
      () => confirmHomesMobileListingNoFees(db, session, { listingId: draft.id, expectedVersion: draft.version }),
      (error: unknown) => error instanceof HomesListingsError && error.code === "invalid_request",
    );

    draft = await removeHomesMobileListingFee(db, session, { listingId: draft.id, feeId: draft.fees[0]!.id });
    assert.equal(draft.fees.length, 0);
    assert.equal(draft.feesConfirmed, false);

    draft = await confirmHomesMobileListingNoFees(db, session, { listingId: draft.id, expectedVersion: draft.version });
    assert.equal(draft.feesConfirmed, true);
    assert.equal(draft.missingFields.includes("associated fees"), false);

    // A stale version is refused.
    await assert.rejects(
      () => updateHomesMobileListingDetails(db, session, { listingId: draft.id, expectedVersion: 1, apartmentType: "1 bedroom" }),
      (error: unknown) => error instanceof HomesListingsError && error.code === "conflict",
    );

    // An exact street address is not a public area label.
    await assert.rejects(
      () => updateHomesMobileListingDetails(db, session, {
        listingId: draft.id, expectedVersion: draft.version, areaLabel: "12 3rd Avenue, Gwarinpa, Abuja",
      }),
      /neighbourhood or district, not an exact street address/,
    );
  } finally {
    await db.close();
  }
});

test("MV-L4 media upload is denied for mismatched content, stays private, and only approved media is public", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const { storage, stored } = memoryStorage();
  try {
    const session = sessionFor("+2348000000095");
    const started = await startHomesMobileListingDraft(db, session);
    let draft = await mustDraft(db, session, started.listing.id);

    // A text file declared as a photo is denied.
    await assert.rejects(
      () => addHomesMobileListingMedia(db, storage, session, {
        listingId: draft.id,
        expectedVersion: draft.version,
        classification: "interior",
        clientMediaId: "not-a-photo",
        file: { contentType: "image/jpeg", data: Buffer.from("this is not a photo"), fileName: "living.jpg" },
      }),
      /does not match its declared type/,
    );

    // An unsupported media type is denied.
    await assert.rejects(
      () => addHomesMobileListingMedia(db, storage, session, {
        listingId: draft.id,
        expectedVersion: draft.version,
        classification: "interior",
        clientMediaId: "pdf-media",
        file: { contentType: "application/pdf", data: Buffer.from("%PDF-1.4"), fileName: "living.pdf" },
      }),
      /must be a supported private photo or walkthrough video/,
    );

    const added = await addHomesMobileListingMedia(db, storage, session, {
      listingId: draft.id,
      expectedVersion: draft.version,
      classification: "interior",
      clientMediaId: "client-media-1",
      file: { contentType: "image/jpeg", data: jpegBytes, fileName: "living.jpg" },
    });
    assert.equal(added.media.status, "private_draft");
    assert.equal(added.duplicate, false);
    assert.equal(stored.size, 1);

    // The same client reference does not create a second media row.
    const repeat = await addHomesMobileListingMedia(db, storage, session, {
      listingId: draft.id,
      expectedVersion: added.view.version,
      classification: "interior",
      clientMediaId: "client-media-1",
      file: { contentType: "image/jpeg", data: jpegBytes, fileName: "living.jpg" },
    });
    assert.equal(repeat.duplicate, true);
    assert.equal(repeat.view.media.length, 1);

    // The draft listing is not public, so its private media cannot leak.
    assert.equal(await getHomesMobilePublishedListing(db, { tenantId: TENANT, listingId: draft.id }), undefined);
  } finally {
    await db.close();
  }
});

test("MV-L5 review is exact, a stale confirmation is refused, and publishing happens once", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const { storage } = memoryStorage();
  try {
    const session = sessionFor("+2348000000096");
    const started = await startHomesMobileListingDraft(db, session);
    let draft = await mustDraft(db, session, started.listing.id);

    // An incomplete listing cannot be reviewed.
    await assert.rejects(
      () => stageHomesMobileListingReview(db, session, { listingId: draft.id, expectedVersion: draft.version }),
      (error: unknown) => error instanceof HomesListingsError && error.code === "incomplete_listing",
    );

    draft = await completeDraft(db, storage, session);
    assert.equal(draft.missingFields.length, 0);
    assert.equal(draft.nextStep.id, "review");

    const review = await stageHomesMobileListingReview(db, session, { listingId: draft.id, expectedVersion: draft.version });
    assert.ok(review.reviewDigest);
    assert.ok(review.confirmationToken);
    assert.match(review.summary, /Review listing v/);

    // Changing the listing after the review invalidates the confirmation.
    draft = await mustDraft(db, session, draft.id);
    assert.equal(draft.status, "review");
    draft = await updateHomesMobileListingDetails(db, session, {
      listingId: draft.id, expectedVersion: draft.version, apartmentType: "2 bedroom flat (renovated)",
    });
    await assert.rejects(
      () => publishHomesMobileListing(db, session, { listingId: draft.id, confirmationToken: review.confirmationToken }),
      (error: unknown) => error instanceof HomesListingsError && error.code === "stale_review",
    );

    // A fresh review publishes exactly once.
    const fresh = await stageHomesMobileListingReview(db, session, { listingId: draft.id, expectedVersion: draft.version });
    const published = await publishHomesMobileListing(db, session, {
      listingId: draft.id,
      confirmationToken: fresh.confirmationToken,
    });
    assert.equal(published.status, "published");
    assert.ok(published.publishedAt);
    assert.ok(published.media.every((media) => media.status === "approved"));

    const replayed = await publishHomesMobileListing(db, session, { listingId: draft.id, confirmationToken: fresh.confirmationToken });
    assert.equal(replayed.id, published.id);
    assert.equal(replayed.status, "published");
    assert.equal(replayed.version, published.version);
    assert.equal((await db.query("SELECT id FROM homes_listing_events WHERE listing_id=$1 AND event_type='listing_published'", [draft.id])).length, 1);

    // A published listing cannot be changed behind the owner's back.
    await assert.rejects(
      () => removeHomesMobileListingMedia(db, storage, session, { listingId: draft.id, mediaId: published.media[0]!.id }),
      (error: unknown) => error instanceof HomesListingsError && error.code === "not_editable" && error.status === 409,
    );
    await assert.rejects(
      () => updateHomesMobileListingDetails(db, session, {
        listingId: draft.id, expectedVersion: published.version, apartmentType: "changed after publication",
      }),
      /published state cannot be edited/,
    );
    await assert.rejects(
      () => removeHomesMobileListingFee(db, session, { listingId: draft.id, feeId: "any-fee" }),
      (error: unknown) => error instanceof HomesListingsError && error.code === "not_editable" && error.status === 409,
    );

    const view = await getHomesMobilePublishedListing(db, { tenantId: TENANT, listingId: draft.id });
    assert.ok(view);
    const browse = await callRouteWithoutSession(db, "GET", "/api/homes/listings/browse?text=" +
      encodeURIComponent("I need a 2 bedroom flat in Gwarinpa, my salary is 90k monthly"));
    assert.equal(browse.status, 200);
    assert.ok(browse.body.listings.some((listing: { id: string }) => listing.id === draft.id));
    // A place Neo could not read never turns into homes from anywhere.
    const unread = await callRouteWithoutSession(db, "GET", "/api/homes/listings/browse?text=" + encodeURIComponent("i stay in kubwa. i need a flat in gwarinpa"));
    assert.deepEqual(unread.body.listings, []); assert.match(unread.body.clarification, /not sure “gwarinpa” is an area/);
    assert.equal(view.status, "published");
    assert.equal(view.media.length, 2);
    assert.equal("latitude" in view, false);
    assert.equal("longitude" in view, false);
    // The public view carries published media only. A private draft photo can
    // never appear here, whatever the media status is in the table.
    assert.equal(view.media.every((media) => media.status === "approved"), true);
    const mediaRows = await db.query<{ status: string }>(
      "SELECT status FROM homes_listing_media WHERE listing_id = $1 AND tenant_id = $2",
      [draft.id, TENANT],
    );
    assert.equal(mediaRows.every((row) => row.status === "approved"), true);
    const privateRows = await db.query<{ status: string }>(
      "SELECT status FROM homes_listing_media WHERE listing_id = $1 AND tenant_id = $2 AND status <> 'approved'",
      [draft.id, TENANT],
    );
    assert.equal(privateRows.length, 0);
  } finally {
    await db.close();
  }
});

test("MV-L6 keeping the listing private, removing private media and withdrawing are owned and audited", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const { storage, stored } = memoryStorage();
  try {
    const session = sessionFor("+2348000000097");
    const started = await startHomesMobileListingDraft(db, session);
    let draft = await mustDraft(db, session, started.listing.id);

    const added = await addHomesMobileListingMedia(db, storage, session, {
      listingId: draft.id,
      expectedVersion: draft.version,
      classification: "surroundings",
      clientMediaId: "around-1",
      file: { contentType: "image/jpeg", data: jpegBytes, fileName: "around.jpg" },
    });
    assert.equal(stored.size, 1);

    const other = sessionFor("+2348000000098");
    await assert.rejects(
      () => removeHomesMobileListingMedia(db, storage, other, { listingId: draft.id, mediaId: added.media.id }),
      (error: unknown) => error instanceof HomesListingsError && error.code === "not_found",
    );

    draft = await removeHomesMobileListingMedia(db, storage, session, { listingId: draft.id, mediaId: added.media.id });
    assert.equal(draft.media[0]?.status, "removed");
    assert.equal(stored.size, 0);
    assert.equal((await db.query("SELECT storage_key FROM homes_media_cleanup")).length, 0);

    // Storage that does not answer keeps no photo in the listing, and the file is removed later.
    const late = await addHomesMobileListingMedia(db, storage, session, {
      listingId: draft.id, expectedVersion: draft.version, classification: "surroundings", clientMediaId: "around-2",
      file: { contentType: "image/jpeg", data: jpegBytes, fileName: "around.jpg" },
    });
    const silent: UploadStorage = { ...storage, async remove() { throw new UploadStorageTimeoutError(); } };
    draft = await removeHomesMobileListingMedia(db, silent, session, { listingId: draft.id, mediaId: late.media.id });
    assert.ok(draft.media.every(media => media.status === "removed"));
    assert.equal(stored.size, 1);
    assert.equal(await drainHomesMediaCleanup(db, storage, 20, 0), 1);
    assert.equal(stored.size, 0);

    // A staged review can be cancelled back to a private draft.
    const complete = await completeDraft(db, storage, session);
    const review = await stageHomesMobileListingReview(db, session, { listingId: complete.id, expectedVersion: complete.version });
    const cancelled = await cancelHomesMobileListingReview(db, session, {
      listingId: complete.id,
      confirmationToken: review.confirmationToken,
    });
    assert.equal(cancelled.status, "draft");
    assert.equal(cancelled.reviewDigest, undefined);

    const withdrawn = await withdrawHomesMobileListing(db, session, { listingId: complete.id });
    assert.equal(withdrawn.status, "withdrawn");
    assert.ok(withdrawn.withdrawnAt);

    const listings = await listHomesMobileListings(db, session);
    assert.equal(listings.length, 1);
    assert.equal(listings[0]?.status, "withdrawn");

    const otherListings = await listHomesMobileListings(db, other);
    assert.equal(otherListings.length, 0);
  } finally {
    await db.close();
  }
});

test("MV-L10 the lane maps a domain failure to a stable error code", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const { storage } = memoryStorage();
  try {
    const session = sessionFor("+2348000000088");
    const other = sessionFor("+2348000000089");
    const started = await startHomesMobileListingDraft(db, session);
    let draft = await mustDraft(db, session, started.listing.id);

    // not_found: another owner cannot reach the listing.
    await assert.rejects(
      () => getHomesMobileListingDraft(db, other, { listingId: draft.id }),
      (error: unknown) => error instanceof HomesListingsError && error.code === "not_found",
    );

    // invalid_request: the area label may not be an exact street address.
    await assert.rejects(
      () => updateHomesMobileListingDetails(db, session, {
        listingId: draft.id, expectedVersion: draft.version, areaLabel: "12 3rd Avenue, Gwarinpa, Abuja",
      }),
      (error: unknown) => error instanceof HomesListingsError && error.code === "invalid_request",
    );

    // conflict: the listing changed since the version the caller held.
    await assert.rejects(
      () => updateHomesMobileListingDetails(db, session, { listingId: draft.id, expectedVersion: 99, apartmentType: "1 bedroom" }),
      (error: unknown) => error instanceof HomesListingsError && error.code === "conflict",
    );

    // upload_denied: the bytes do not match the declared media type.
    await assert.rejects(
      () => addHomesMobileListingMedia(db, storage, session, {
        listingId: draft.id, expectedVersion: draft.version, classification: "interior", clientMediaId: "bad",
        file: { contentType: "image/jpeg", data: Buffer.from("plain text"), fileName: "a.jpg" },
      }),
      (error: unknown) => error instanceof HomesListingsError && error.code === "upload_denied",
    );

    // incomplete_listing: a draft with gaps cannot be reviewed.
    await assert.rejects(
      () => stageHomesMobileListingReview(db, session, { listingId: draft.id, expectedVersion: draft.version }),
      (error: unknown) => error instanceof HomesListingsError && error.code === "incomplete_listing",
    );

    // stale_review: a confirmation that was invalidated cannot publish.
    draft = await completeDraft(db, storage, session);
    const review = await stageHomesMobileListingReview(db, session, { listingId: draft.id, expectedVersion: draft.version });
    await updateHomesMobileListingDetails(db, session, {
      listingId: draft.id, expectedVersion: (await mustDraft(db, session, draft.id)).version, apartmentType: "2 bedroom flat (updated)",
    });
    await assert.rejects(
      () => publishHomesMobileListing(db, session, { listingId: draft.id, confirmationToken: review.confirmationToken }),
      (error: unknown) => error instanceof HomesListingsError && error.code === "stale_review",
    );

    // not_authenticated: the route refuses a request without a session.
    const unauthenticated = await callRouteWithoutSession(db, "GET", "/api/homes/listings");
    assert.equal(unauthenticated.status, 401);
    assert.equal(unauthenticated.body.error, "not_authenticated");
  } finally {
    await db.close();
  }
});

async function callRouteWithoutSession(db: Parameters<typeof startHomesMobileListingDraft>[0], method: string, path: string) {
  const { createHomesListingsRouteHandler } = await import("../src/homes/mobile-listings/routes");
  const handler = createHomesListingsRouteHandler({ storage: memoryStorage().storage });
  let status = 0;
  let body: any;
  const context = {
    req: { headers: { "content-type": "application/json" } },
    res: {},
    url: new URL(`http://127.0.0.1${path}`),
    method,
    pathname: path,
    db,
    config: {},
    requireSession: async () => {
      throw new Error("not_authenticated");
    },
    readJsonBody: async () => ({}),
    sendJson: (sendStatus: number, payload: unknown) => {
      status = sendStatus;
      body = payload;
    },
  } as any;
  await handler(context);
  return { status, body };
}


test("MV-L11 role corrections invalidate review, are audited and cannot change a published listing", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const { storage } = memoryStorage();
  try {
    const session = sessionFor("+2348000000061");
    let draft = await completeDraft(db, storage, session);
    const review = await stageHomesMobileListingReview(db, session, { listingId: draft.id, expectedVersion: draft.version });
    draft = await setHomesMobileListingRole(db, session, { listingId: draft.id, listerRole: "agent", agencyName: "Authorized Homes" });
    assert.equal(draft.status, "draft");
    assert.equal(draft.reviewDigest, undefined);
    assert.equal(draft.version, review.version + 1);
    const replay = await setHomesMobileListingRole(db, session, { listingId: draft.id, listerRole: "agent", agencyName: "Authorized Homes" });
    assert.equal(replay.version, draft.version);
    await assert.rejects(() => publishHomesMobileListing(db, session, { listingId: draft.id, confirmationToken: review.confirmationToken }),
      (error: unknown) => error instanceof HomesListingsError && error.code === "stale_review");
    const fresh = await stageHomesMobileListingReview(db, session, { listingId: draft.id, expectedVersion: draft.version });
    await publishHomesMobileListing(db, session, { listingId: draft.id, confirmationToken: fresh.confirmationToken });
    await assert.rejects(() => setHomesMobileListingRole(db, session, { listingId: draft.id, listerRole: "moving_out" }),
      (error: unknown) => error instanceof HomesListingsError && error.code === "not_editable");
    const events = await db.query<{ event_type: string }>("SELECT event_type FROM homes_listing_events WHERE listing_id = $1 AND event_type = 'listing_role_updated'", [draft.id]);
    assert.equal(events.length, 2);
  } finally { await db.close(); }
});

test("MV-L12 walkthrough video uses canonical 20 MB limit and remains private until publication", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const { storage } = memoryStorage();
  try {
    const session = sessionFor("+2348000000062");
    const started = await startHomesMobileListingDraft(db, session);
    const draft = await mustDraft(db, session, started.listing.id);
    const bytes = Buffer.alloc(5_000_001);
    bytes.write("ftyp", 4, "ascii");
    const result = await addHomesMobileListingMedia(db, storage, session, {
      listingId: draft.id, expectedVersion: draft.version, classification: "walkthrough", clientMediaId: "walkthrough-video",
      file: { fileName: "walkthrough.mp4", contentType: "video/mp4", data: bytes },
    });
    assert.equal(result.media.mediaType, "video");
    assert.equal(result.media.status, "private_draft");
    assert.equal(await getHomesMobilePublishedListing(db, { tenantId: TENANT, listingId: draft.id }), undefined);
    await assert.rejects(() => addHomesMobileListingMedia(db, storage, session, {
      listingId: draft.id, expectedVersion: result.view.version, classification: "walkthrough", clientMediaId: "too-large-video",
      file: { fileName: "large.mp4", contentType: "video/mp4", data: Buffer.alloc(20_000_001) },
    }), (error: unknown) => error instanceof HomesListingsError && error.code === "upload_denied");
    await assert.rejects(() => addHomesMobileListingMedia(db, storage, session, {
      listingId: draft.id, expectedVersion: result.view.version, classification: "interior", clientMediaId: "too-large-photo",
      file: { fileName: "large.jpg", contentType: "image/jpeg", data: bytes },
    }), (error: unknown) => error instanceof HomesListingsError && error.code === "upload_denied");
  } finally { await db.close(); }
});


test("MV-L15 overlapping cancellation wins while publication waits on the listing lock", {timeout: 20_000}, async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const schema = (await db.queryOne<{ schema: string }>("SELECT current_schema() AS schema"))!.schema;
  const publisher = openDatabase(testPostgresDatabaseUrl(), {schema, dropSchemaOnClose: false});
  const observer = openDatabase(testPostgresDatabaseUrl(), {schema, dropSchemaOnClose: false});
  const {storage} = memoryStorage();
  let markEditorLocked!: () => void;
  let releaseEditor!: () => void;
  let markPublisherStarted!: (pid: number) => void;
  const editorLocked = new Promise<void>(resolve => { markEditorLocked = resolve; });
  const editorReleased = new Promise<void>(resolve => { releaseEditor = resolve; });
  const publisherStarted = new Promise<number>(resolve => { markPublisherStarted = resolve; });
  let cancelTask: Promise<unknown> | undefined;
  let publishTask: Promise<PromiseSettledResult<unknown>> | undefined;
  try {
    const session = sessionFor("+2348000000065");
    const draft = await completeDraft(db, storage, session);
    const review = await stageHomesMobileListingReview(db, session, {listingId: draft.id, expectedVersion: draft.version});
    cancelTask = db.transaction(async (transaction) => {
      await transaction.queryOne("SELECT id FROM homes_listings WHERE id = $1 FOR UPDATE", [draft.id]);
      markEditorLocked();
      await editorReleased;
      return await cancelHomesMobileListingReview(transaction, session, {listingId: draft.id, confirmationToken: review.confirmationToken});
    });
    await editorLocked;
    publishTask = publisher.transaction(async (transaction) => {
      const pid = (await transaction.queryOne<{pid: number}>("SELECT pg_backend_pid() AS pid"))!.pid;
      markPublisherStarted(pid);
      return await publishHomesMobileListing(transaction, session, {listingId: draft.id, confirmationToken: review.confirmationToken});
    }).then(value => ({status: "fulfilled" as const, value}), reason => ({status: "rejected" as const, reason}));
    const pid = await publisherStarted;
    const deadline = Date.now() + 5000;
    let blocked = false;
    while (Date.now() < deadline) {
      const activity = await observer.queryOne<{blocked: boolean}>("SELECT wait_event_type = 'Lock' AS blocked FROM pg_stat_activity WHERE pid = $1", [pid]);
      if (activity?.blocked) { blocked = true; break; }
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(blocked, true, "publication must actually overlap the held listing lock");
    releaseEditor();
    await cancelTask;
    const publication = await publishTask;
    assert.equal(publication.status, "rejected");
    if (publication.status === "rejected") {
      assert(publication.reason instanceof HomesListingsError);
      assert.equal(publication.reason.code, "stale_review");
    }
    const kept = await mustDraft(db, session, draft.id);
    assert.equal(kept.status, "draft");
    assert(kept.media.every(media => media.status === "private_draft"));
  } finally {
    releaseEditor();
    await Promise.allSettled([cancelTask, publishTask].filter(Boolean));
    await publisher.close(); await observer.close(); await db.close();
  }
});

test("MV-L16 canonical boundary rejects named street addresses and impossible dates and reviews precise kobo", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const {storage} = memoryStorage();
  try {
    const session = sessionFor("+2348000000066");
    let draft = await completeDraft(db, storage, session);
    for (const areaLabel of ["12 Admiralty Way, Lekki", "14 Allen Avenue, Ikeja"]) {
      await assert.rejects(() => updateHomesMobileListingDetails(db, session, {listingId: draft.id, expectedVersion: draft.version, areaLabel}),
        (error: unknown) => error instanceof HomesListingsError && error.code === "invalid_request");
    }
    await assert.rejects(() => updateHomesMobileListingDetails(db, session, {listingId: draft.id, expectedVersion: draft.version, availabilityDate: "2026-02-31"}),
      (error: unknown) => error instanceof HomesListingsError && error.code === "invalid_request");
    await assert.rejects(() => updateHomesMobileListingDetails(db, session, {listingId: draft.id, expectedVersion: draft.version, rentMinorUnits: 12000050, rentPeriod: "monthly"}));
    const owned = await db.queryOne<{ owner_participant_id: string; conversation_identity: string }>("SELECT owner_participant_id,conversation_identity FROM homes_listings WHERE id=$1", [draft.id]);
    const scope = {tenantId:TENANT, actorId:owned!.owner_participant_id, ownerParticipantId:owned!.owner_participant_id, listingId:draft.id, conversationIdentity:owned!.conversation_identity};
    const costs = await stageRentalCostReview(db,{...scope,expectedVersion:draft.version,requestKey:"precise-kobo",costs:{rent:"120000.50",rentPeriod:"monthly",rentPeriods:1,charges:[],otherChargesConfirmed:true,enteredTotalPackage:"120000.50"}});
    await confirmRentalCostReview(db,{...scope,reviewId:costs.id,digest:costs.digest,confirmed:true});
    draft = await mustDraft(db,session,draft.id);
    const review = await stageHomesMobileListingReview(db, session, {listingId: draft.id, expectedVersion: draft.version});
    assert.match(review.summary, /Rent: ₦120,000\.5/);
    assert.match(review.summary, /Total package: ₦120,000\.5/);
  } finally { await db.close(); }
});


test("long itemised rental reviews remain complete in the app and cannot become oversized WhatsApp confirmations", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-08-03T12:00:00.000Z") });
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const session = sessionFor("+2348000000351");
    const draft = await completeDraft(db, memoryStorage().storage, session);
    const owner = (await db.queryOne<{ owner_participant_id: string }>("SELECT owner_participant_id FROM homes_listings WHERE id=$1", [draft.id]))!.owner_participant_id;
    const conversationIdentity = `${ROUTE}:${session.canonicalPhone}`;
    const scope = { tenantId: TENANT, actorId: owner, ownerParticipantId: owner, listingId: draft.id, conversationIdentity };
    const costs = { rent: "150000", rentPeriod: "monthly" as const, rentPeriods: 1, enteredTotalPackage: "150000", otherChargesConfirmed: true,
      charges: Array.from({ length: 30 }, (_, index) => ({ feeTypeId: "other", feePolicyVersion: 1, customName: `Disclosed estate charge ${index + 1} for shared building facilities and maintenance`, explanation: "This synthetic disclosed charge is collected separately before moving in.", amount: "1000", inclusion: "separate" as const, paymentStage: "before_move_in", refundable: false })) };
    const review = await stageRentalCostReview(db, { ...scope, expectedVersion: draft.version, requestKey: "long-cost-review", costs });
    const confirmed = await confirmRentalCostReview(db, { ...scope, reviewId: review.id, digest: review.digest, confirmed: true });
    const appReview = await stageHomesMobileListingReview(db, session, { listingId: draft.id, expectedVersion: confirmed.confirmedListingVersion! });
    assert.ok(appReview.summary.length > 4000);
    assert.match(appReview.summary, /Disclosed estate charge 30/);
    assert.equal(appReview.rentalCosts.charges.length, 30);
    assert.equal(appReview.rentalCosts.totalPackageMinorUnits, 15000000);
    const phone = session.canonicalPhone;
    const whatsapp = await processHomesSupplyConversation(db, { tenantId: TENANT, conversationIdentity,
      routeId: ROUTE, sourceEventId: "long-review-resume", traceId: "long-review-resume", provider: mockWhatsAppProvider,
      event: { eventId: "long-review-resume", providerMessageId: "long-review-resume", fromPhoneNumber: phone, messageType: "text", body: "resume", rawPayload: {} } });
    assert.equal(whatsapp.outcome, "homes_listing_review_in_app");
    assert.equal(whatsapp.message.messageType, "text");
    assert.match(whatsapp.message.body!, /review every charge/);
    assert.ok(whatsapp.message.body!.length <= 1024);
    assert.equal(whatsapp.message.interactive, undefined);
  } finally { await db.close(); }
});

test("mobile publication rolls back fresh matching failure and truthfully returns a committed publication on retry", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const { storage } = memoryStorage();
  const session = sessionFor("+2348000000221");
  const { createHomesListingsRouteHandler } = await import("../src/homes/mobile-listings/routes");
  try {
    const draft = await completeDraft(db, storage, session);
    const review = await stageHomesMobileListingReview(db, session, { listingId: draft.id, expectedVersion: draft.version });
    let fail = true, calls = 0;
    const handler = createHomesListingsRouteHandler({ storage, onPublished: async ({ db: tx, listingId, tenantId }) => {
      calls++;
      const listing = await tx.queryOne<{ status: string }>("SELECT status FROM homes_listings WHERE tenant_id=$1 AND id=$2", [tenantId, listingId]);
      assert.equal(listing?.status, "published");
      if (fail) {
        await tx.execute("UPDATE homes_listings SET area_label='rollback marker' WHERE tenant_id=$1 AND id=$2", [tenantId, listingId]);
        throw new Error("injected matching failure");
      }
    } });
    const call = async (as = session) => {
      let status = 0, body: any;
      const path = `/api/homes/listings/${draft.id}/publish`;
      await handler({ req: { headers: {} }, res: {}, url: new URL(`http://localhost${path}`), method: "POST", pathname: path, db, env: {}, requireSession: async () => as, readJsonBody: async () => ({ confirmationToken: review.confirmationToken }), sendJson: (code: number, payload: unknown) => { status=code;body=payload; } } as any);
      return {status,body};
    };
    assert.equal((await call()).status, 500);
    assert.equal((await mustDraft(db, session, draft.id)).status, "review");
    fail = false;
    assert.equal((await call()).body.draft.status, "published");
    fail = true;
    const replay = await call();
    assert.equal(replay.status, 200);
    assert.equal(replay.body.draft.status, "published");
    assert.match(replay.body.matchingWarning, /published/);
    const current = await db.queryOne<{ status: string; area_label: string }>("SELECT status,area_label FROM homes_listings WHERE id=$1", [draft.id]);
    assert.equal(current?.status, "published");
    assert.equal(current?.area_label, "Gwarinpa, Abuja");
    assert.equal((await db.query("SELECT id FROM homes_listing_events WHERE listing_id=$1 AND event_type='listing_published'", [draft.id])).length, 1);
    assert.equal((await call(sessionFor("+2348000000222"))).status, 404);
    assert.equal((await call({ ...session, tenantId: "other-tenant" })).status, 404);
    assert.equal((await call({ ...session, participantId: "other-owner" })).status, 403);
    assert.equal(calls, 3);
    const transaction = db.transaction.bind(db);
    db.transaction = async action => {
      try { return await transaction(action); }
      catch { throw new Error("injected rollback database failure"); }
    };
    const databaseFailure = await call();
    assert.equal(databaseFailure.status, 500, "a different transaction error must not enter matching recovery");
    assert.equal(databaseFailure.body.matchingWarning, undefined);
    assert.equal(databaseFailure.body.draft, undefined);
    db.transaction = transaction;
    let withdrawAfterRollback = true;
    db.transaction = async action => {
      try { return await transaction(action); }
      catch (error) {
        if (withdrawAfterRollback) {
          withdrawAfterRollback = false;
          await withdrawHomesMobileListing(db, session, { listingId: draft.id, sourceEventId: "concurrent-withdrawal-after-match-rollback" });
        }
        throw error;
      }
    };
    const withdrawn = await call();
    assert.equal(withdrawn.status, 200);
    assert.equal(withdrawn.body.draft.status, "withdrawn", "rollback recovery must re-read the current owned state");
    assert.equal(withdrawn.body.matchingWarning, undefined);
    db.transaction = transaction;
    assert.equal((await call()).status, 409, "unrelated publication-state failures cannot enter matching fallback");
  } finally { await db.close(); }
});

test("mobile publish retry waits for owner erasure before locking the listing or matching", { timeout: 30_000 }, async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const { storage } = memoryStorage();
  const session = sessionFor("+2348000000223");
  const { createHomesListingsRouteHandler } = await import("../src/homes/mobile-listings/routes");
  const schema = (await db.queryOne<{ schema: string }>("SELECT current_schema() AS schema"))!.schema;
  const publisher = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
  try {
    const draft = await completeDraft(db, storage, session);
    const review = await stageHomesMobileListingReview(db, session, { listingId: draft.id, expectedVersion: draft.version });
    const token = { confirmationToken: review.confirmationToken };
    await publishHomesMobileListing(db, session, { listingId: draft.id, ...token });
    const { subscription } = await createOrResumeHomesSearchDraft(db, { tenantId: TENANT, sourceRouteId: ROUTE,
      actorId: "seeker", phoneNumber: "+2348000000224", conversationIdentity: "homes:seeker", sourceEventId: "search", traceId: "search" });
    await db.execute(`UPDATE homes_search_subscriptions SET status='active', apartment_type='2 bedroom flat', area_label='Gwarinpa, Abuja',
      max_rent_minor_units=20000000, max_rent_period='monthly', currency='NGN', fee_treatment='rent_only',
      move_in_start='2026-11-01', move_in_end='2026-11-30', notification_preference='standard', notification_consent=TRUE,
      notification_consent_at=$2, notification_consent_event_id='consent', activated_at=$2 WHERE id=$1`, [subscription.id, new Date().toISOString()]);
    const owner = (await db.queryOne<{ id: string }>("SELECT owner_participant_id AS id FROM homes_listings WHERE id=$1", [draft.id]))!.id;
    const authority = await homesErasureAuthority(db, TENANT, owner);
    let calls = 0, status = 0;
    const handler = createHomesListingsRouteHandler({ storage, onPublished: async ({ db: tx, listingId, tenantId }) => {
      calls++;
      await evaluateHomesListingMatches(tx, { tenantId, listingId, routeId: ROUTE, sourceEventId: "retry", traceId: "retry",
        channelAddress: { businessAccountId: "waba-homes", phoneNumberId: "phone-homes" } });
    } });
    const path = `/api/homes/listings/${draft.id}/publish`;
    let retry: Promise<boolean> | undefined;
    await db.transaction(async holder => {
      await holder.queryOne("SELECT id FROM homes_participants WHERE id=$1 FOR UPDATE", [owner]);
      retry = handler({ req: { headers: {} }, res: {}, url: new URL(`http://localhost${path}`), method: "POST", pathname: path,
        db: publisher, env: {}, requireSession: async () => session, readJsonBody: async () => token,
        sendJson: (code: number) => { status = code; } } as any);
      for (let i = 0; !await holder.queryOne("SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))"); i++) {
        assert.ok(i < 500, "retry must actually wait for erasure");
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      await deleteHomesParticipantData(holder, { tenantId: TENANT, participantId: owner, actorId: "homes-privacy",
        sourceEventId: "erase-owner", traceId: "erase-owner", authority });
    });
    await retry;
    assert.equal(status, 404);
    assert.equal(calls, 0);
    assert.deepEqual(await db.queryOne("SELECT status FROM homes_listings WHERE id=$1", [draft.id]), { status: "withdrawn" });
    assert.deepEqual(await db.query("SELECT id FROM homes_matches WHERE listing_id=$1", [draft.id]), []);
    assert.deepEqual(await db.query("SELECT id FROM homes_match_alerts"), []);
    assert.deepEqual(await db.query("SELECT id FROM outbox_commands WHERE aggregate_type='homes_subscription'"), []);
  } finally { await publisher.close(); await db.close(); }
});
