import assert from "node:assert/strict";
import test from "node:test";
import type { IncomingMessage, ServerResponse } from "node:http";

import { openTestDatabase, runMigrations } from "../src/shared/db";
import type { UploadStorage } from "../src/shared/uploads";
import { HOMES_MAX_PHOTO_BYTES, HOMES_MAX_VIDEO_BYTES } from "../src/homes/homes-listings";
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

test("the listing route takes a photo and a video up to the size limit and refuses broken base64", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const session = sessionFor("+2348000000074");
    const created = await callRoute({ db, method: "POST", path: "/api/homes/listings/draft", body: {} }, { session });
    let draft = created.body.draft as { id: string; version: number };
    const upload = async (clientMediaId: string, contentType: string, dataBase64: string) => await callRoute({
      db, method: "POST", path: `/api/homes/listings/draft/${draft.id}/media`,
      body: { expectedVersion: draft.version, classification: contentType.startsWith("video/") ? "walkthrough" : "interior", clientMediaId, contentType, fileName: clientMediaId, dataBase64 },
    }, { session });
    const file = (head: Buffer, size: number) => Buffer.concat([head, Buffer.alloc(size - head.length, 7)]).toString("base64");
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
    const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom")]);

    for (const [id, contentType, data] of [
      ["largest-photo", "image/jpeg", file(jpeg, HOMES_MAX_PHOTO_BYTES)],
      ["largest-video", "video/mp4", file(mp4, HOMES_MAX_VIDEO_BYTES)],
    ] as const) {
      const added = await upload(id, contentType, data);
      assert.equal(added.status, 201, `${id}: ${JSON.stringify(added.body).slice(0, 200)}`);
      draft = added.body.draft;
    }

    const small = file(jpeg, 68);
    for (const broken of [small.slice(0, -1), `${small.slice(0, -4)}A-_A`, `${small.slice(0, -4)}A=AA`, `${small.slice(0, -4)}A===`, `${small.slice(0, 40)}\n${small.slice(41)}`]) {
      const refused = await upload("broken", "image/jpeg", broken);
      assert.deepEqual([refused.status, refused.body.error], [413, "upload_denied"]);
    }
    const tooLarge = await upload("too-large", "video/mp4", file(mp4, HOMES_MAX_VIDEO_BYTES + 3));
    assert.deepEqual([tooLarge.status, tooLarge.body.error], [413, "upload_denied"]);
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
