import assert from "node:assert/strict";
import test from "node:test";
import type { IncomingMessage, ServerResponse } from "node:http";

import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { findHomesRequestedListings } from "../src/homes/homes-matching";
import { getHomesMobilePublishedListing, listHomesMobileBrowseCards } from "../src/homes/mobile-listings/service";
import type { UploadStorage } from "../src/shared/uploads";
import {
  createHomesListingsRouteHandler,
  toListingsError,
  homesListingDraftReviewCard,
  homesListingMissingFieldsCard,
  type HomesMobileListingsRouteContext,
  type HomesMobileListingsSession,
} from "../src/homes/mobile-listings/index";

const TENANT = "neo-homes";
const ROUTE = "homes-primary";

function sessionFor(phone: string): HomesMobileListingsSession {
  return {
    sessionId: `route-session:${phone}`,
    tenantId: TENANT,
    routeId: ROUTE,
    participantId: undefined,
    canonicalPhone: phone,
    conversationIdentity: `${ROUTE}:${phone}`,
    displayName: null,
    isStaff: false,
  };
}

function memoryStorage(): UploadStorage {
  const stored = new Map<string, Buffer>();
  return {
    async get(key) {
      const value = stored.get(key);
      if (!value) throw new Error("missing object");
      return value;
    },
    async put(key, file) {
      stored.set(key, file.data);
    },
    async remove(key) {
      stored.delete(key);
    },
  };
}

type RouteResult = { handled: boolean; status: number; body: any };

async function callRoute(
  ctx: Partial<HomesMobileListingsRouteContext> & { method: string; path: string; body?: unknown },
  options: { session?: HomesMobileListingsSession | null } = {},
): Promise<RouteResult> {
  const handler = createHomesListingsRouteHandler({ storage: memoryStorage() });
  let status = 0;
  let body: unknown;
  const context = {
    req: { headers: { "content-type": "application/json" } } as unknown as IncomingMessage,
    res: {} as ServerResponse,
    url: new URL(`http://127.0.0.1${ctx.path}`),
    method: ctx.method,
    pathname: ctx.path,
    db: ctx.db,
    env: {},
    requireSession: async () => {
      if (options.session === null) throw new Error("not_authenticated");
      if (!options.session) throw new Error("session missing");
      return options.session;
    },
    readJsonBody: async <T,>() => (ctx.body ?? {}) as T,
    sendJson: (sendStatus: number, payload: unknown) => {
      status = sendStatus;
      body = payload;
    },
  } as unknown as HomesMobileListingsRouteContext;
  const handled = await handler(context);
  return { handled, status, body };
}

test("MV-L7 the listing registrar only answers its own paths and requires a session", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const other = await callRoute({ db, method: "GET", path: "/api/homes/search-agent/anything" }, { session: sessionFor("+2348000000071") });
    assert.equal(other.handled, false);
    assert.equal(other.status, 0);

    const unauthenticated = await callRoute({ db, method: "GET", path: "/api/homes/listings" }, { session: null });
    assert.equal(unauthenticated.handled, true);
    assert.equal(unauthenticated.status, 401);
    assert.equal(unauthenticated.body.error, "not_authenticated");

    const mine = await callRoute({ db, method: "GET", path: "/api/homes/listings" }, { session: sessionFor("+2348000000071") });
    assert.equal(mine.handled, true);
    assert.equal(mine.status, 200);
    assert.deepEqual(mine.body.listings, []);
  } finally {
    await db.close();
  }
});

test("MV-L8 the listing route creates a draft, reports missing fields and refuses an unconfirmed publish", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const session = sessionFor("+2348000000072");
    const created = await callRoute({ db, method: "POST", path: "/api/homes/listings/draft", body: {} }, { session });
    assert.equal(created.status, 201);
    assert.equal(created.body.created, true);
    const listingId = created.body.draft.id as string;
    assert.equal(created.body.draft.missingFields.length > 0, true);

    const draft = await callRoute({ db, method: "GET", path: `/api/homes/listings/draft/${listingId}` }, { session });
    assert.equal(draft.status, 200);
    assert.equal(draft.body.draft.id, listingId);

    const other = await callRoute({ db, method: "GET", path: `/api/homes/listings/draft/${listingId}` }, { session: sessionFor("+2348000000073") });
    assert.equal(other.status, 404);
    assert.equal(other.body.error, "not_found");

    const publishWithoutToken = await callRoute({ db, method: "POST", path: `/api/homes/listings/${listingId}/publish`, body: {} }, { session });
    assert.equal(publishWithoutToken.status, 400);
    assert.equal(publishWithoutToken.body.error, "invalid_request");

    const publishWithWrongToken = await callRoute(
      { db, method: "POST", path: `/api/homes/listings/${listingId}/publish`, body: { confirmationToken: "not-a-real-token" } },
      { session },
    );
    assert.equal(publishWithWrongToken.status, 409);
    assert.equal(publishWithWrongToken.body.error, "stale_review");
  } finally {
    await db.close();
  }
});

test("MV-L9 the review card and the missing-field card carry typed payloads and stable idempotency keys", async () => {
  const draft = {
    id: "listing-1",
    status: "draft" as const,
    version: 3,
    listerRole: "moving_out" as const,
    apartmentType: "2 bedroom flat",
    rentMinorUnits: 15_000_000,
    currency: "NGN" as const,
    rentPeriod: "monthly" as const,
    rentPeriodsDueUpfront: 1,
    feesConfirmed: true,
    availabilityDate: "2026-11-01",
    areaLabel: "Gwarinpa, Abuja",
    hasExactLocation: true,
    reviewDigest: "a".repeat(64),
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    fees: [{ id: "fee-1", label: "Service charge", amountMinorUnits: 500_000, currency: "NGN" as const, cadence: "monthly" as const, dueTiming: "upfront" as const }],
    media: [{ id: "media-1", classification: "interior" as const, mediaType: "photo" as const, status: "private_draft" as const, originalName: "a.jpg", contentType: "image/jpeg", byteSize: 10, createdAt: "2026-10-01T00:00:00.000Z" }],
    missingFields: ["safe area label"],
    steps: [],
    nextStep: { id: "area" as const, title: "Public area", prompt: "Give the neighbourhood or district guests will see.", complete: false, missingField: "safe area label" },
  };

  const missing = homesListingMissingFieldsCard(draft);
  assert.equal(missing.type, "listing_missing_fields_card");
  assert.equal(missing.data.missingFields[0], "safe area label");
  assert.equal(missing.actions?.[0]?.action.idempotencyKey, "listing-draft-continue:listing-1:v3:area");
  assert.equal(missing.actions?.[0]?.action.subjectId, "listing-1");

  const review = homesListingDraftReviewCard({ ...draft, status: "review", missingFields: [] }, { summary: "Review listing v3", confirmationToken: "token-1" });
  assert.equal(review.type, "listing_draft_review_card");
  assert.equal(review.requiresExplicitConfirmation, true);
  assert.equal(review.data.summary, "Review listing v3");
  assert.equal(review.data.mediaCounts.interior, 1);
  assert.equal(review.data.fees[0]?.label, "Service charge");
  assert.equal(review.actions?.[0]?.action.actionType, "listing_publish");
  assert.equal(review.actions?.[0]?.action.confirmationId, "token-1");
  assert.equal(review.actions?.[0]?.action.idempotencyKey, "listing-publish:listing-1:v3");
  assert.equal(review.actions?.[1]?.action.actionType, "listing_keep_private");
  assert.equal(review.actions?.[1]?.action.payload.confirmationToken, "token-1");
  assert.deepEqual(homesListingDraftReviewCard(draft).actions, []);
});


test("MV-L13 unexpected failures do not expose private database or storage details", () => {
  const failure = toListingsError(new Error("database failed at /private/storage/account-secret"));
  assert.equal(failure.status, 500);
  assert.equal(failure.code, "server_error");
  assert.equal(failure.message.includes("account-secret"), false);
});


test("MV-L14 invalid rent periods are validation failures, never photo upload failures", () => {
  const failure = toListingsError(new Error("Homes upfront rent periods must be between 0 and 24; zero means unknown."));
  assert.equal(failure.code, "invalid_request");
  assert.equal(failure.status, 400);
});

/** Published listings written straight to the table, newest first by index. A null pin means the area label alone decides a match. */
async function publishRows(db: AppDatabase, rows: Array<{ id: string; area: string; type?: string; costs?: string; minutes: number }>, pinned: boolean) {
  await db.execute(`INSERT INTO homes_participants (id,tenant_id,canonical_phone,source_channel,created_at,updated_at)
    VALUES ('browse-owner',$1,'+2348000000799','whatsapp','2026-08-01','2026-08-01') ON CONFLICT DO NOTHING`, [TENANT]);
  await db.execute(`INSERT INTO homes_listings (id,tenant_id,owner_participant_id,conversation_identity,source_route_id,source_event_id,status,apartment_type,rent_minor_units,currency,
      rent_period,rent_periods_due_upfront,fees_confirmed,availability_date,latitude,longitude,location_source,location_provenance_event_id,area_label,published_at,created_at,updated_at,rental_costs_json)
    SELECT id,$1,'browse-owner','c-'||id,'r','e-'||id,'published',COALESCE(type,'2 bedroom flat'),150000000,'NGN','annual',1,TRUE,'2026-08-01',
      CASE WHEN $3 THEN 6.512345 END,CASE WHEN $3 THEN 3.398765 END,CASE WHEN $3 THEN 'whatsapp_pinned_location' END,CASE WHEN $3 THEN 'pin' END,area,
      to_char(TIMESTAMP '2026-08-01' - minutes * INTERVAL '1 minute','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'2026-08-01','2026-08-01',costs
    FROM jsonb_to_recordset($2::jsonb) x(id TEXT, area TEXT, type TEXT, costs TEXT, minutes INT)`, [TENANT, JSON.stringify(rows), pinned]);
}

test("MV-L18 browse reads a fixed number of statements and shows exactly the public projection", async context => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const costs = JSON.stringify({ rentMinorUnits: 150_000_000, rentPeriod: "annual", rentPeriods: 1, rentTotalMinorUnits: 150_000_000, charges: [], calculatedTotalPackageMinorUnits: 150_000_000,
      totalPackageMinorUnits: 150_000_000, complete: true, unknowns: [], errors: [], originalDescription: "private words from the lister" });
    // Every pair shares a publish time, so the id breaks the tie. The Yaba homes are the oldest.
    await publishRows(db, Array.from({ length: 620 }, (_, index) => ({ id: `home-${String(index).padStart(4, "0")}`, area: index < 615 ? "Wuse, Abuja" : "Yaba, Lagos", minutes: index >> 1, ...(index % 3 === 0 ? { costs } : {}) })), true);
    await db.execute(`INSERT INTO homes_listing_fees (id,tenant_id,listing_id,owner_participant_id,label,amount_minor_units,currency,cadence,due_timing,refundable,upfront_periods,source_event_id,created_at,updated_at)
      SELECT 'fee-'||k||id,tenant_id,id,owner_participant_id,(ARRAY['service charge','Agency fee','caution'])[k],1000000*k,'NGN',CASE k WHEN 1 THEN 'monthly' ELSE 'one_time' END,'upfront',CASE WHEN k=3 THEN TRUE END,CASE WHEN k=1 THEN 2 END,'f'||k,created_at,created_at
      FROM homes_listings CROSS JOIN generate_series(1,3) k`);
    await db.execute(`INSERT INTO homes_listing_media (id,tenant_id,listing_id,owner_participant_id,classification,media_type,status,provider,provider_media_id,provider_message_id,source_event_id,original_name,content_type,byte_size,content_sha256,storage_key,created_at,approved_at)
      SELECT 'm-'||id,tenant_id,id,owner_participant_id,'interior','photo','approved','mock','pm-'||id,'msg-'||id,'media','room.jpg','image/jpeg',1,repeat('a',64),'key-'||id,created_at,created_at FROM homes_listings WHERE id < 'home-0040'`);
    const query = context.mock.method(db, "query", db.query.bind(db));
    const browse = async (search: string) => {
      const before = query.mock.callCount();
      const { status, body } = await callRoute({ db, method: "GET", path: `/api/homes/listings/browse?${search}` }, { session: null });
      assert.equal(status, 200);
      return { ids: body.listings.map((listing: { id: string }) => listing.id), listings: body.listings, statements: query.mock.callCount() - before };
    };

    const first = await browse("text=&sort=newest");
    assert.deepEqual(first.ids, Array.from({ length: 30 }, (_, index) => `home-${String(index).padStart(4, "0")}`));
    assert.equal(first.statements, 4);
    const single = [];
    for (const listingId of first.ids) single.push({ ...await getHomesMobilePublishedListing(db, { tenantId: TENANT, listingId }), media: [] });
    assert.equal(JSON.stringify(first.listings), JSON.stringify(single));
    assert.doesNotMatch(JSON.stringify(first.listings), /private words|6\.51|3\.39|2348000000799|browse-owner|room\.jpg/);

    const older = await browse("text=Yaba&sort=newest");
    assert.deepEqual(older.ids, ["home-0615", "home-0616", "home-0617", "home-0618", "home-0619"]);
    assert.equal(older.statements, 4);
    const none = await browse("text=2+bedroom+in+Banana+Island&sort=rent_asc");
    assert.deepEqual([none.ids, none.statements], [[], 1]);
    const noType = await browse("text=studio");
    assert.deepEqual([noType.ids, noType.statements], [[], 3]);
    for (const impossible of ["must+have+parking", "%E6%97%A5%E6%9C%AC"]) {
      const { ids, statements } = await browse(`text=${impossible}`);
      assert.deepEqual([ids, statements], [[], 0], impossible);
    }
    const pageSizes = query.mock.calls.flatMap((call) => /AS browse_sort FROM homes_listings[\s\S]*LIMIT (\d+)$/.exec(String(call.arguments[0]))?.[1] ?? []).map(Number);
    assert.equal(Math.max(...pageSizes), 400);

    const nearPin = await findHomesRequestedListings(db, { tenantId: TENANT, limit: 1000, criteria: { areaLabel: "Yaba", referenceLatitude: 6.512345, referenceLongitude: 3.398765, maxDistanceKm: 5 } });
    assert.equal(nearPin.length, 620, "a pinned search also accepts homes labelled with another area");

    await db.execute("UPDATE homes_listings SET status = 'withdrawn' WHERE id = 'home-0000'");
    await db.execute("UPDATE homes_listings SET expires_at = '2026-08-01T00:00:00.000Z' WHERE id = 'home-0001'");
    const cards = async (tenantId: string) => (await listHomesMobileBrowseCards(db, { tenantId, listingIds: ["home-0002", "home-0001", "home-0000"] })).map((card) => card.id);
    assert.deepEqual(await cards(TENANT), ["home-0002"]);
    assert.deepEqual(await cards("another-tenant"), []);
  } finally { await db.close(); }
});

test("MV-L19 the area filter never drops a listing the exact matcher accepts", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    let state = 850;
    const next = (size: number) => { state = (state * 1_103_515_245 + 12_345) % 2_147_483_648; return Math.floor(state / 65_536) % size; };
    const pick = <T,>(values: T[]) => values[next(values.length)]!;
    // U+212A and U+0130 are the only other characters JavaScript lower-cases into a-z.
    const words = ["Yaba", "Lekki", "Phase", "1", "GRA", "Kubwa", "\u212aubwa", "Ikeja", "\u0130keja", "Ìkẹjà", "O'Connell", "O’Connell", "100%", "%", "_", "a_b", "\\", "日本", "Ｙａｂａ", "k", "i"];
    const area = () => { let label = pick(words); for (let more = next(3); more > 0; more--) label += pick([" ", "  ", "-", "/", "\\", "\u00a0", "%"]) + pick(words); return label + pick(["", ", Lagos", ",, abuja ", " , \u212aano"]); };
    const change = (label: string) => pick([label, label.toUpperCase(), label.toLowerCase(), label.split(",")[0]!, `${label.split(",")[0]}, Lagos`, label.replace(/[^\p{L}\p{N},]+/gu, " "), ` ${label}!`]);
    const labels = Array.from({ length: 300 }, () => pick([area, () => change(area())])());
    await publishRows(db, labels.map((label, index) => ({ id: `area-${index}`, area: label, minutes: next(40) })), false);
    let found = 0;
    for (let round = 0; round < 250; round++) {
      const criteria = { areaLabel: next(5) ? change(pick(labels)) : area() };
      const input = { tenantId: TENANT, now: "2026-08-03T12:00:00.000Z", limit: 300, sort: pick(["newest", "rent_asc"] as const) };
      const filtered = await findHomesRequestedListings(db, { ...input, criteria });
      // A reference pin turns the SQL filter off, and these listings have no pin, so the same exact matcher judges every row.
      assert.deepEqual(filtered, await findHomesRequestedListings(db, { ...input, criteria: { ...criteria, referenceLatitude: 6.5, referenceLongitude: 3.4 } }), JSON.stringify(criteria));
      found += filtered.length;
    }
    assert.ok(found > 500, `only ${found} matches were compared`);
  } finally { await db.close(); }
});
