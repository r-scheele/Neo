import { confirmFixtureRentalCosts } from "./homes-rental-cost-fixture";
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import type { UploadStorage } from "../src/shared/uploads";
import {
  addHomesListingMedia,
  createOrResumeHomesListingDraft,
  publishHomesListing,
  setHomesListingLocation,
  stageHomesListingPublication,
  updateHomesListingDetails,
} from "../src/homes/homes-listings";
import {
  confirmHomesSearchAction,
  createOrResumeHomesSearchDraft,
  stageHomesSearchAction,
  updateHomesSearch,
  type HomesSearchSubscription,
} from "../src/homes/homes-searches";
import { buildCriteriaCard, buildBudgetCard, buildAlertConsentCard, buildMatchesScreen, buildMatchExplanation, buildMatchExplanationCard, listMatchProjections, homesCanonicalSearchPlanner, unavailableHomesSearchPlanner, type HomesSearchPlanner, type HomesMatchProjection } from "../src/homes/mobile-search-agent/service";
import { homesCostBreakdown } from "../src/homes/homes-costs";
import { homesPropertyDetail } from "../src/homes/homes-renter-journey";
import { evaluateHomesSearchMatches } from "../src/homes/homes-matching";
import { getOrCreateHomesParticipant } from "../src/homes/homes-listings";
import { type HomesSearchAgentRouteOptions, createHomesSearchAgentHandler } from "../src/homes/mobile-search-agent/routes";
import {
  HOMES_GENERATIVE_ACTION_TYPES,
  HOMES_GENERATIVE_CARD_TYPES,
  type HomesGenerativeCard,
  type HomesGenerativeScreen,
  type HomesMobileSession,
} from "../src/homes/mobile-search-agent/types";

const jpeg = readFileSync(new URL("../assets/lab/sample-room.jpg", import.meta.url));
const storage: UploadStorage = { async get() { return jpeg; }, async put() {}, async remove() {} };

type Call = { handled: boolean; status: number; payload: Record<string, unknown> };

function harness(db: AppDatabase, session: HomesMobileSession | null, planner: HomesSearchPlanner = homesCanonicalSearchPlanner, refreshMatches?: HomesSearchAgentRouteOptions["refreshMatches"]) {
  const handler = createHomesSearchAgentHandler({ planner, refreshMatches });
  return async (method: string, path: string, body?: Record<string, unknown>): Promise<Call> => {
    // Ordinary calls use the version just loaded by the UI; negative cases override it.
    const searchId = /\/searches\/([^/]+)/.exec(path)?.[1];
    if (body && searchId && !Object.hasOwn(body, "expectedVersion")) {
      const row = await db.queryOne<{version:number}>("SELECT version FROM homes_search_subscriptions WHERE id=$1", [searchId]);
      body = { expectedVersion: row?.version, ...body };
    }
    let status = 200;
    let payload: Record<string, unknown> = {};
    const ctx = {
      req: {} as never,
      res: {} as never,
      url: new URL(`http://127.0.0.1${path}`),
      method,
      pathname: path,
      db,
      env: { HOMES_URGENCY_ACCESS_ENABLED: false },
      requireSession: async () => {
        if (!session) throw new Error("unauthorized");
        return session;
      },
      requireStaffSession: async () => {
        throw new Error("forbidden");
      },
      readJsonBody: async <T>() => (body ?? {}) as T,
      sendJson: (code: number, value: unknown) => {
        status = code;
        payload = (value ?? {}) as Record<string, unknown>;
      },
    };
    const handled = await handler(ctx);
    return { handled, status, payload };
  };
}

async function sessionFor(db: AppDatabase, phone: string): Promise<HomesMobileSession> {
  const participant = await getOrCreateHomesParticipant(db, { tenantId: "neo-homes", phoneNumber: phone });
  return {
    sessionId: `session-${participant.id}`,
    tenantId: "neo-homes",
    routeId: "homes-primary",
    participantId: participant.id,
    canonicalPhone: phone,
    conversationIdentity: `whatsapp:${phone}`,
    displayName: null,
    isStaff: false,
    createdAt: "2026-08-03T10:00:00.000Z",
    expiresAt: "2026-09-03T10:00:00.000Z",
  };
}

function cardsOf(screen: unknown): HomesGenerativeCard[] {
  return ((screen ?? {}) as HomesGenerativeScreen).cards ?? [];
}

function cardOf(screen: unknown, type: string): HomesGenerativeCard | undefined {
  return cardsOf(screen).find((card) => card.type === type);
}

test("MV-MOB-01 the mobile search agent captures, reviews and activates a search with durable confirmation", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-08-03T12:00:00.000Z") });
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const session = await sessionFor(db, "+2348000000191");
    const call = harness(db, session);

    const created = await call("POST", "/api/homes/search-agent/searches");
    assert.equal(created.status, 201);
    const createdScreen = created.payload.screen as HomesGenerativeScreen;
    const searchId = (cardOf(createdScreen, "search_criteria_card")?.data as { searchId: string }).searchId;
    assert.ok(searchId);
    assert.ok(cardOf(createdScreen, "search_review_confirm_card"));
    assert.ok(cardOf(createdScreen, "search_status_controls_card"));
    assert.ok(cardOf(createdScreen, "alert_consent_card"));

    const criteria = await call("POST", `/api/homes/search-agent/searches/${searchId}/criteria`, {
      apartmentType: "Two-bedroom flat",
      areaLabel: "Gwarinpa, Abuja",
      moveInStart: "2026-09-01",
      moveInEnd: "2026-09-30",
    });
    assert.equal(criteria.status, 200);
    const criteriaCard = cardOf(criteria.payload.screen, "search_criteria_card");
    assert.equal((criteriaCard?.data as { apartmentType?: string }).apartmentType, "Two-bedroom flat");
    assert.equal((criteriaCard?.data as { missingFields: string[] }).missingFields.includes("desired area or reference location"), false);

    const budget = await call("POST", `/api/homes/search-agent/searches/${searchId}/budget`, {
      maxRentMinorUnits: 4_000_000_00,
      maxRentPeriod: "annual",
      feeTreatment: "rent_plus_disclosed_fees",
    });
    assert.equal(budget.status, 200);
    const budgetCard = cardOf(budget.payload.screen, "budget_rent_fee_card");
    assert.equal((budgetCard?.data as { maxRentMinorUnits: number }).maxRentMinorUnits, 4_000_000_00);
    assert.equal((budgetCard?.data as { maxRentPeriod: string }).maxRentPeriod, "annual");
    assert.equal((budgetCard?.data as { feeTreatment: string }).feeTreatment, "rent_plus_disclosed_fees");

    const stillMissing = (cardOf(budget.payload.screen, "search_criteria_card")?.data as { missingFields: string[] }).missingFields;
    assert.deepEqual(stillMissing, ["notification consent"]);

    const alerts = await call("POST", `/api/homes/search-agent/searches/${searchId}/alerts`, { consent: true, notificationPreference: "standard" });
    assert.equal(alerts.status, 200);
    assert.equal((cardOf(alerts.payload.screen, "alert_consent_card")?.data as { consent: boolean }).consent, true);
    const complete = (cardOf(alerts.payload.screen, "search_criteria_card")?.data as { missingFields: string[] }).missingFields;
    assert.deepEqual(complete, []);

    const staged = await call("POST", `/api/homes/search-agent/searches/${searchId}/actions`, { action: "stage", target: "activate_search" });
    assert.equal(staged.status, 200);
    const reviewCard = cardOf(staged.payload.screen, "search_review_confirm_card");
    const confirmationId = (reviewCard?.data as { confirmationId?: string }).confirmationId;
    assert.ok(confirmationId);
    assert.equal(reviewCard?.requiresExplicitConfirmation, true);
    assert.match((reviewCard?.data as { summary: string }).summary, /Review search v/);

    const confirmed = await call("POST", `/api/homes/search-agent/searches/${searchId}/actions`, { action: "confirm", target: "activate_search", confirmationId });
    assert.equal(confirmed.status, 200);
    assert.equal((confirmed.payload.matching as {status:string}).status, "unavailable");
    const statusCard = cardOf(confirmed.payload.screen, "search_status_controls_card");
    assert.equal((statusCard?.data as { status: string }).status, "active");
    assert.deepEqual((statusCard?.data as { allowedActions: string[] }).allowedActions, ["pause_search", "complete_search", "delete_search"]);

    const list = await call("GET", "/api/homes/search-agent/searches");
    assert.equal(list.status, 200);
    const listScreen = list.payload.screen as HomesGenerativeScreen;
    assert.equal(listScreen.state, "ready");
    assert.equal((cardsOf(listScreen).find((card) => card.type === "search_status_controls_card")?.data as { status: string }).status, "active");

    const row = await db.queryOne<{ status: string; notification_consent: boolean }>("SELECT status, notification_consent FROM homes_search_subscriptions WHERE id = $1", [searchId]);
    assert.equal(row?.status, "active");
    assert.equal(row?.notification_consent, true);

    const replay = await call("POST", `/api/homes/search-agent/searches/${searchId}/actions`, { action: "confirm", target: "activate_search", confirmationId });
    assert.equal(replay.status, 409);
  } finally { await db.close(); }
});

test("MV-MOB-02 the mobile search agent never serves another participant and always requires a session", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const owner = await sessionFor(db, "+2348000000192");
    const other = await sessionFor(db, "+2348000000193");
    const ownerCall = harness(db, owner);
    const otherCall = harness(db, other);
    const anonymous = harness(db, null);

    assert.equal((await anonymous("GET", "/api/homes/search-agent/searches")).status, 401);

    const created = await ownerCall("POST", "/api/homes/search-agent/searches");
    const searchId = (cardOf(created.payload.screen, "search_criteria_card")?.data as { searchId: string }).searchId;
    assert.ok(searchId);

    const foreign = await otherCall("GET", `/api/homes/search-agent/searches/${searchId}`);
    assert.equal(foreign.status, 404);

    const foreignUpdate = await otherCall("POST", `/api/homes/search-agent/searches/${searchId}/criteria`, { apartmentType: "One-bedroom flat" });
    assert.equal(foreignUpdate.status, 404);

    const foreignList = await otherCall("GET", "/api/homes/search-agent/searches");
    assert.equal((foreignList.payload.screen as HomesGenerativeScreen).state, "empty");

    const unhandled = await ownerCall("GET", "/api/homes/other-lane/route");
    assert.equal(unhandled.handled, false);
  } finally { await db.close(); }
});

test("MV-MOB-03 natural-language capture fills the search and asks for a clarification when the budget is ambiguous", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const session = await sessionFor(db, "+2348000000194");
    const call = harness(db, session);
    const created = await call("POST", "/api/homes/search-agent/searches");
    const searchId = (cardOf(created.payload.screen, "search_criteria_card")?.data as { searchId: string }).searchId;

    const salary = await call("POST", "/api/homes/search-agent/capture", { text: "My salary is 90k monthly." });
    assert.equal(salary.status, 200);
    assert.deepEqual(await db.queryOne("SELECT max_rent_minor_units FROM homes_search_subscriptions WHERE id = $1", [searchId]), { max_rent_minor_units: null });

    const captured = await call("POST", "/api/homes/search-agent/capture", { text: "I need 2 bedroom around Gwarinpa, nothing pass ₦4m." });
    assert.equal(captured.status, 200);
    assert.equal(captured.payload.outcome, "capture_clarification_needed");
    assert.match(String(captured.payload.clarification), /rent limit.*Total package/i);
    const criteriaCard = cardOf(captured.payload.screen, "search_criteria_card");
    assert.equal((criteriaCard?.data as { apartmentType?: string }).apartmentType, "2 bedroom");
    assert.equal((criteriaCard?.data as { areaLabel?: string }).areaLabel, "Gwarinpa");
    const budgetRow = () => db.queryOne(
      "SELECT apartment_type, area_label, max_rent_minor_units, max_upfront_minor_units, unresolved_budget_minor_units, notification_consent FROM homes_search_subscriptions WHERE id = $1", [searchId],
    );
    const pending = {
      apartment_type: "2 bedroom", area_label: "Gwarinpa", max_rent_minor_units: null,
      max_upfront_minor_units: null, unresolved_budget_minor_units: 400_000_000, notification_consent: false,
    };
    assert.deepEqual(await budgetRow(), pending);

    for (const text of ["If I get a raise, I need 2 bedroom around Gwarinpa, nothing pass ₦3m.",
      "I need 2 bedroom around Gwarinpa, nothing pass ₦3m if I get a raise."]) {
      const conditional = await call("POST", "/api/homes/search-agent/capture", { text });
      assert.deepEqual(await budgetRow(), pending, text);
      assert.match(String(conditional.payload.clarification), /₦4m your rent limit/);
    }

    const someoneElsesBudget = await call("POST", "/api/homes/search-agent/capture", {
      text: "I need 2 bedroom around Gwarinpa, my sister’s budget is ₦3m.",
    });
    assert.match(String(someoneElsesBudget.payload.clarification), /₦4m your rent limit/);

    const budget = await call("POST", `/api/homes/search-agent/searches/${searchId}/budget`, { maxRentMinorUnits: 4_000_000_00, maxRentPeriod: "annual" });
    assert.equal(budget.status, 200);
    const budgetCard = cardOf(budget.payload.screen, "budget_rent_fee_card");
    assert.equal((budgetCard?.data as { unresolvedBudgetMinorUnits?: number }).unresolvedBudgetMinorUnits, undefined);

    const tooLong = await call("POST", "/api/homes/search-agent/capture", { text: "x".repeat(601) });
    assert.equal(tooLong.status, 422);
  } finally { await db.close(); }
});

test("MV-MOB-03B the existing budget interface persists either meaning without losing captured criteria", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    for (const [index, meaning] of (["rent_only", "rent_plus_disclosed_fees"] as const).entries()) {
      const session = await sessionFor(db, `+234800000028${index}`);
      const call = harness(db, session);
      const created = await call("POST", "/api/homes/search-agent/searches");
      const criteria = cardOf(created.payload.screen, "search_criteria_card")?.data as { searchId: string; version: number };
      const captured = await updateHomesSearch(db, {
        tenantId: session.tenantId, participantId: session.participantId, actorId: session.participantId, conversationIdentity: session.conversationIdentity,
        subscriptionId: criteria.searchId, expectedVersion: criteria.version,
        sourceEventId: `captured-budget-${index}`, traceId: `captured-budget-${index}`,
        apartmentType: "1 bedroom", areaLabel: "Jabi", preferences: "Close to FMC", unresolvedBudgetMinorUnits: 200000000,
      });
      const saved = await call("POST", `/api/homes/search-agent/searches/${captured.id}/budget`, {
        expectedVersion: captured.version, feeTreatment: meaning,
        ...(meaning === "rent_only" ? { maxRentMinorUnits: 200000000, maxRentPeriod: "annual" } : { maxUpfrontMinorUnits: 200000000 }),
      });
      assert.equal(saved.status, 200);
      const reloaded = await call("GET", `/api/homes/search-agent/searches/${captured.id}`);
      assert.equal(reloaded.status, 200);
      const budget = cardOf(reloaded.payload.screen, "budget_rent_fee_card")?.data;
      assert.equal(budget?.feeTreatment, meaning);
      assert.equal(budget?.unresolvedBudgetMinorUnits, undefined);
      assert.equal(budget?.[meaning === "rent_only" ? "maxRentMinorUnits" : "maxUpfrontMinorUnits"], 200000000);
      assert.equal(budget?.[meaning === "rent_only" ? "maxUpfrontMinorUnits" : "maxRentMinorUnits"], undefined);
      const retained = cardOf(reloaded.payload.screen, "search_criteria_card")?.data;
      assert.equal(retained?.apartmentType, "1 bedroom");
      assert.equal(retained?.areaLabel, "Jabi");
      assert.equal(retained?.preferences, "Close to FMC");
      const row = await db.queryOne<{ unresolved_budget_minor_units: number | null; fee_treatment: string }>(
        "SELECT unresolved_budget_minor_units, fee_treatment FROM homes_search_subscriptions WHERE id = $1", [captured.id],
      );
      assert.equal(row?.unresolved_budget_minor_units, null);
      assert.equal(row?.fee_treatment, meaning);
    }
  } finally { await db.close(); }
});

test("Homes capture keeps clear search wording and leaves a location-qualified budget pending", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    for (const [index, [text, apartment, amount]] of ([
      ["Please, I need 2 bedroom around Gwarinpa, nothing pass ₦3m.", "2 bedroom", 300_000_000],
      ["I need a furnished 2 bedroom around Gwarinpa, nothing pass ₦3m.", "2 bedroom", 300_000_000],
      ["I need an unfurnished 2 bedroom around Gwarinpa, nothing pass ₦3m.", "2 bedroom", 300_000_000],
      ["I need a studio in Gwarinpa once approved, nothing pass ₦3m.", "studio", 400_000_000],
      ["I need a studio in Gwarinpa pending approval, nothing pass ₦3m.", "studio", 400_000_000],
      ["I need a studio in Gwarinpa pending loan approval, nothing pass ₦3m.", "studio", 400_000_000],
      ["I need a studio in Gwarinpa pending bank approval, nothing pass ₦3m.", "studio", 400_000_000],
      ["I need a studio in Gwarinpa pending mortgage pre-approval, nothing pass ₦3m", "studio", 400_000_000],
      ["I need a studio in Gwarinpa pending my bank's final loan approval, nothing pass ₦3m", "studio", 400_000_000],
      ["I need a studio in Gwarinpa pending my bank’s final mortgage pre-approval, nothing pass ₦3m", "studio", 400_000_000],
      ["I need a studio in Gwarinpa pending my mortgage being approved, nothing pass ₦3m", "studio", 400_000_000],
      ["I need a studio in Gwarinpa pending final loan sign-off, nothing pass ₦3m", "studio", 400_000_000],
      ["I need a studio in Gwarinpa pending final, written loan approval, nothing pass ₦3m", "studio", 400_000_000],
      ["I need a studio in Gwarinpa pending a viewing but I already have bank approval. Nothing pass ₦3m", "studio", 300_000_000],
      ["I need a studio in Gwarinpa pending a viewing\nMy bank already gave approval.\nNothing pass ₦3m", "studio", 300_000_000],
      ["I need a studio in Gwarinpa; nothing pass ₦3m. My loan already has approval.", "studio", 300_000_000],
      ["I need a studio in Gwarinpa; nothing pass ₦3m. My bank has already approved my loan.", "studio", 300_000_000],
      ["I need a studio in Gwarinpa. My bank has already approved my loan. Nothing pass ₦3m.", "studio", 300_000_000],
      ["I need a studio in Gwarinpa; nothing pass ₦3m. My bank has not approved my loan.", "studio", 400_000_000],
      ["I need a studio in Gwarinpa; nothing pass ₦3m\nOnly if my mortgage goes through.", "studio", 400_000_000],
      ["I need a studio in Gwarinpa; nothing pass ₦3m. Only when my bank approves the loan.", "studio", 400_000_000],
      ["I need a studio in Gwarinpa; nothing pass ₦3m. I can only pay that if the bank approves my loan.", "studio", 400_000_000],
      ["I need a studio in Gwarinpa; nothing pass ₦3m. That would be my sister’s limit.", "studio", 400_000_000],
      ["I need a studio in Gwarinpa; nothing pass ₦3m. My sister can spend that on her own flat.", "studio", 400_000_000],
      ["I need a studio in Gwarinpa after my loan is approved, nothing pass ₦3m.", "studio", 400_000_000],
    ] as const).entries()) {
      const session = await sessionFor(db, `+23480000004${50 + index}`);
      const call = harness(db, session);
      const created = await call("POST", "/api/homes/search-agent/searches");
      const searchId = (cardOf(created.payload.screen, "search_criteria_card")?.data as { searchId: string }).searchId;
      const readBudget = () => db.queryOne("SELECT area_label, apartment_type, max_rent_minor_units, max_upfront_minor_units, unresolved_budget_minor_units, notification_consent FROM homes_search_subscriptions WHERE id = $1", [searchId]);
      await call("POST", "/api/homes/search-agent/capture", { text: "I need 2 bedroom around Gwarinpa, nothing pass ₦4m." });
      const captured = await call("POST", "/api/homes/search-agent/capture", { text });
      const pending = { area_label: "Gwarinpa", apartment_type: apartment, max_rent_minor_units: null,
        max_upfront_minor_units: null, unresolved_budget_minor_units: amount, notification_consent: false };
      assert.equal(captured.payload.outcome, "capture_clarification_needed");
      assert.deepEqual(await readBudget(), pending, text);
      const confirmed = await call("POST", "/api/homes/search-agent/capture", { text: "Total upfront" });
      assert.equal(confirmed.payload.outcome, "capture_applied");
      assert.deepEqual(await readBudget(), { ...pending, max_upfront_minor_units: amount, unresolved_budget_minor_units: null }, text);
    }
  } finally { await db.close(); }
});

test("budget subtitles and match explanations keep legacy Total package meaning", () => {
  const search: HomesSearchSubscription = { id: "legacy-package", tenantId: "neo-homes", participantId: "seeker", conversationIdentity: "homes-primary:seeker", sourceRouteId: "homes-primary", sourceEventId: "captured",
    status: "active", maxRentMinorUnits: 100000000, maxRentPeriod: "annual", feeTreatment: "rent_plus_disclosed_fees", mobilityPreferenceConfirmed: true, notificationConsent: false,
    version: 1, createdAt: "2026-08-03T12:00:00Z", updatedAt: "2026-08-03T12:00:00Z" };
  assert.equal(buildBudgetCard(search).subtitle, "₦1,000,000 Total package");
  assert.equal(buildBudgetCard({ ...search, unresolvedBudgetMinorUnits: 200000000 }).subtitle, "₦2,000,000, meaning to confirm");
  const projection: HomesMatchProjection = { id: "match", subscription_id: search.id, status: "eligible", annual_total_minor_units: 240000000, distance_km: null, distance_evidence_type: null,
    search_status: "active", max_distance_km: null, search_apartment_type: "one bedroom", search_area_label: "Gwarinpa", max_rent_minor_units: 100000000,
    max_rent_period: "annual", max_upfront_minor_units: null, fee_treatment: "rent_plus_disclosed_fees", move_in_start: null, move_in_end: null };
  const property: Awaited<ReturnType<typeof homesPropertyDetail>> = { id: "match", listingId: "listing", area: "Gwarinpa", apartmentType: "one bedroom", source: "listed", observedAt: search.createdAt,
    availableFrom: null, reasons: ["apartment type", "area"], current: true, saved: false, note: "", media: [], costs: homesCostBreakdown({ rentMinorUnits: 20000000, rentPeriod: "monthly", rentPeriodsDueUpfront: 2, feesConfirmed: true }, []) };
  for (const current of [projection, { ...projection, max_rent_minor_units: null, max_upfront_minor_units: 100000000 }]) {
    const explanation = buildMatchExplanation(current, property);
    const check = explanation.checks.find(check => check.label === "Maximum Total package");
    assert.equal(check?.met, true);
    assert.match(check?.detail ?? "", /₦400,000.*₦1,000,000/);
    assert.equal(explanation.checks.some(check => check.label === "Budget"), false);
    assert.doesNotMatch(JSON.stringify(explanation.checks), /Annual rent and disclosed fees|No rent limit/);
  }
  assert.equal(buildMatchExplanation({ ...projection, fee_treatment: "rent_only" }, property).checks.find(check => check.label === "Budget")?.met, false);
});

test("MV-MOB-04 matches explain themselves and the interest decision is owner scoped", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-08-03T12:00:00.000Z") });
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const listing = await seedListing(db, "+2348000000195", "Gwarinpa, Abuja", 9.0765, 7.3986);
    const seeker = await sessionFor(db, "+2348000000196");
    const other = await sessionFor(db, "+2348000000197");
    const search = await seedActiveSearch(db, seeker.canonicalPhone, "Gwarinpa, Abuja", 4_000_000_00);
    await evaluateHomesSearchMatches(db, {
      tenantId: "neo-homes",
      subscriptionId: search.id,
      routeId: "homes-primary",
      channelAddress: { businessAccountId: "waba-homes", phoneNumberId: "phone-homes" },
      sourceEventId: "mobile-match-eval",
      traceId: "trace-mobile-match",
      now: "2026-08-03T13:00:00.000Z",
    });

    const call = harness(db, seeker);
    const matches = await call("GET", "/api/homes/search-agent/matches");
    assert.equal(matches.status, 200);
    const matchScreen = matches.payload.screen as HomesGenerativeScreen;
    assert.equal(matchScreen.state, "ready");
    const matchCard = cardOf(matchScreen, "match_explanation_card");
    assert.ok(matchCard);
    const checks = (matchCard?.data as { checks: Array<{ label: string; met: boolean | null }> }).checks;
    assert.deepEqual(checks.map((check) => check.label), ["Apartment type", "Location", "Timing", "Maximum Total package"]);
    assert.equal(checks.find((check) => check.label === "Maximum Total package")?.met, true);
    const matchId = (matchCard?.data as { matchId: string }).matchId;
    assert.doesNotMatch(JSON.stringify(matchCard?.data), /9\.0765|7\.3986|\+2348000000195/);

    // SA-R1-003: a transient property read must fail, not become no matches.
    const faultDb = new Proxy(db, { get(target, key) {
      if (key === "query" || key === "queryOne") return async (sql: string, params?: unknown[]) => {
        if (sql.includes("homes_shortlist")) throw new Error("Temporary property read failure");
        return target[key](sql, params);
      };
      const value = Reflect.get(target, key); return typeof value === "function" ? value.bind(target) : value;
    }});
    await assert.rejects(() => buildMatchesScreen(faultDb, seeker), /Temporary property read failure/);
    // SA-R1-004: later connection states must not offer eligible-only decline.
    const projection = (await listMatchProjections(db, seeker))[0]!;
    const property = await homesPropertyDetail(db, {tenantId:seeker.tenantId,participantId:seeker.participantId}, matchId);
    for (const status of ["eligible", "interested", "introduced"]) {
      const card = buildMatchExplanationCard({...projection,status},property);
      assert.equal(card.actions?.some(action=>action.id==="decline"), status === "eligible");
    }
    const interestAction = matchCard?.actions?.find(action => action.id === "interest");
    assert.equal(interestAction?.action.actionType, "homes.ui.navigate");
    assert.equal(interestAction?.action.payload.route, `/homes/connections/interest/${matchId}`);
    assert.equal((await call("POST", `/api/homes/search-agent/matches/${matchId}/interest`, {phase:"stage"})).status, 404);
    assert.equal((await db.queryOne<{count:number}>("SELECT COUNT(*)::int AS count FROM homes_interests"))?.count, 0);

    const foreignCall = harness(db, other);
    const foreign = await foreignCall("GET", "/api/homes/search-agent/matches");
    assert.equal((foreign.payload.screen as HomesGenerativeScreen).state, "empty");
    const foreignDecline = await foreignCall("POST", `/api/homes/search-agent/matches/${matchId}/decline`);
    assert.equal(foreignDecline.status, 404);
  } finally { await db.close(); }
});

test("MV-MOB-05 every generated card stays inside the published allowlist", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-08-03T12:00:00.000Z") });
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const session = await sessionFor(db, "+2348000000198");
    const call = harness(db, session);
    await call("POST", "/api/homes/search-agent/searches");
    const screens = [
      (await call("GET", "/api/homes/search-agent/searches")).payload.screen,
      (await call("GET", "/api/homes/search-agent/matches")).payload.screen,
      (await call("GET", "/api/homes/search-agent/bootstrap")).payload.searches,
    ];
    for (const screen of screens) {
      for (const card of cardsOf(screen)) {
        assert.ok(HOMES_GENERATIVE_CARD_TYPES.includes(card.type), `unexpected card type ${card.type}`);
        for (const action of card.actions ?? []) {
          assert.ok(HOMES_GENERATIVE_ACTION_TYPES.includes(action.action.actionType as never), `unexpected action ${action.action.actionType}`);
          assert.ok(action.action.idempotencyKey.length > 0);
          assert.equal(typeof action.action.payload, "object");
        }
      }
    }
  } finally { await db.close(); }
});

async function seedListing(db: AppDatabase, phone: string, area: string, latitude: number, longitude: number) {
  const created = await createOrResumeHomesListingDraft(db, { tenantId: "neo-homes", actorId: phone, phoneNumber: phone, conversationIdentity: `homes-primary:${phone}`, sourceRouteId: "homes-primary", sourceEventId: `listing:${phone}`, traceId: `trace:listing:${phone}`, now: "2026-08-03T10:00:00.000Z" });
  const scope = { tenantId: "neo-homes", actorId: phone, ownerParticipantId: created.participant.id, listingId: created.listing.id, conversationIdentity: `homes-primary:${phone}` };
  let listing = await setHomesListingLocation(db, { ...scope, expectedVersion: 1, latitude, longitude, source: "whatsapp_shared_location", sourceEventId: `location:${phone}`, traceId: `trace:location:${phone}`, now: "2026-08-03T10:01:00.000Z" });
  listing = await updateHomesListingDetails(db, { ...scope, expectedVersion: listing.version, apartmentType: "Two-bedroom flat", rentMinorUnits: 3_500_000_00, rentPeriod: "annual", rentPeriodsDueUpfront: 1, feesConfirmed: true, availabilityDate: "2026-09-01", areaLabel: area, sourceEventId: `details:${phone}`, traceId: `trace:details:${phone}`, now: "2026-08-03T10:02:00.000Z" });
  listing = (await addHomesListingMedia(db, storage, { ...scope, expectedVersion: listing.version, classification: "interior", provider: "meta", providerMediaId: `inside:${phone}`, providerMessageId: `inside:${phone}`, sourceEventId: `inside:${phone}`, traceId: `trace:inside:${phone}`, file: { contentType: "image/jpeg", fileName: "inside.jpg", data: jpeg }, now: "2026-08-03T10:03:00.000Z" })).listing;
  listing = (await addHomesListingMedia(db, storage, { ...scope, expectedVersion: listing.version, classification: "exterior", provider: "meta", providerMediaId: `outside:${phone}`, providerMessageId: `outside:${phone}`, sourceEventId: `outside:${phone}`, traceId: `trace:outside:${phone}`, file: { contentType: "image/jpeg", fileName: "outside.jpg", data: jpeg }, now: "2026-08-03T10:04:00.000Z" })).listing;
  listing = await confirmFixtureRentalCosts(db, scope, "2026-08-03T10:04:30.000Z");
  const review = await stageHomesListingPublication(db, { ...scope, expectedVersion: listing.version, sourceEventId: `review:${phone}`, traceId: `trace:review:${phone}`, expiresAt: "2026-08-03T10:30:00.000Z", now: "2026-08-03T10:05:00.000Z" });
  return await publishHomesListing(db, { ...scope, token: review.token, confirmationEventId: `publish:${phone}`, traceId: `trace:publish:${phone}`, now: "2026-08-03T10:06:00.000Z" });
}

async function seedActiveSearch(db: AppDatabase, phone: string, area: string, maximum: number) {
  const created = await createOrResumeHomesSearchDraft(db, { tenantId: "neo-homes", actorId: phone, phoneNumber: phone, conversationIdentity: `homes-primary:${phone}`, sourceRouteId: "homes-primary", sourceEventId: `search:${phone}`, traceId: `trace:search:${phone}`, now: "2026-08-03T11:00:00.000Z" });
  const scope = { tenantId: "neo-homes", actorId: phone, participantId: created.participant.id, subscriptionId: created.subscription.id, conversationIdentity: `homes-primary:${phone}` };
  const search = await updateHomesSearch(db, {
    ...scope, expectedVersion: 1, apartmentType: "Two-bedroom flat", areaLabel: area,
    maxRentMinorUnits: maximum, maxRentPeriod: "annual", feeTreatment: "rent_plus_disclosed_fees",
    moveInStart: "2026-09-01", moveInEnd: "2026-09-30", mobilityPreferenceConfirmed: true,
    notificationPreference: "standard", notificationConsent: true, expiresAt: "2026-10-01T00:00:00.000Z",
    sourceEventId: `search-details:${phone}`, traceId: `trace:search-details:${phone}`, now: "2026-08-03T11:01:00.000Z",
  });
  const review = await stageHomesSearchAction(db, { ...scope, action: "activate_search", expectedVersion: search.version, sourceEventId: `search-review:${phone}`, traceId: `trace:search-review:${phone}`, expiresAt: "2026-08-03T11:30:00.000Z", now: "2026-08-03T11:02:00.000Z" });
  const active = await confirmHomesSearchAction(db, { ...scope, action: "activate_search", token: review.token, confirmationEventId: `search-activate:${phone}`, traceId: `trace:search-activate:${phone}`, now: "2026-08-03T11:03:00.000Z" });
  return active;
}


test("MV-MOB-06 stale, missing and malformed versions cannot mutate; review invalidates on edits", async () => {
  const db = openTestDatabase(); await runMigrations(db);
  try {
    const session = await sessionFor(db, "+2348000000201"); const call = harness(db, session);
    const created = await call("POST", "/api/homes/search-agent/searches");
    const id = String(cardOf(created.payload.screen, "search_criteria_card")!.data.searchId);
    const path = `/api/homes/search-agent/searches/${id}`;
    assert.equal((await call("POST", `${path}/criteria`, {expectedVersion: null, areaLabel:"Wuse"})).status, 400);
    assert.equal((await call("POST", `${path}/criteria`, {expectedVersion: 1, areaLabel:"Wuse"})).status, 200);
    assert.equal((await call("POST", `${path}/criteria`, {expectedVersion: 1, areaLabel:"Wrong"})).status, 409);
    const review = await call("POST", `${path}/actions`, {action:"stage", target:"delete_search"});
    const token = cardOf(review.payload.screen,"search_review_confirm_card")!.data.confirmationId;
    assert.ok(token);
    assert.equal((await call("POST", `${path}/criteria`, {areaLabel:"Gwarinpa"})).status, 200);
    assert.notEqual((await call("POST",`${path}/actions`,{action:"confirm",target:"delete_search",confirmationId:token})).status, 200);
    assert.equal((await call("POST",`${path}/actions`,{action:"anything",target:"delete_search"})).status, 400);
    assert.equal((await call("POST",`${path}/budget`,{maxRentMinorUnits:100,maxRentPeriod:"weekly"})).status,400);
    assert.equal((await call("POST",`${path}/criteria`,{moveInStart:"2026-99-99"})).status,400);
    const foreignTenant = harness(db,{...session,tenantId:"other-tenant"});
    assert.equal((await foreignTenant("GET",path)).status,404);
  } finally { await db.close(); }
});

test("MV-MOB-07 restart, pause, resume, delete and a second draft use canonical records", async context => {
  context.mock.timers.enable({apis:["Date"],now:Date.parse("2026-08-03T12:00:00Z")});
  const db=openTestDatabase();await runMigrations(db);
  try {
    const session=await sessionFor(db,"+2348000000202");let call=harness(db,session);
    const active=await seedActiveSearch(db,session.canonicalPhone,"Wuse",400000000);
    const path=`/api/homes/search-agent/searches/${active.id}`;
    for (const [target,status] of [["pause_search","paused"],["resume_search","active"],["delete_search","deleted"]]) {
      const staged=await call("POST",`${path}/actions`,{action:"stage",target});
      assert.equal(staged.status,200);
      const confirmationId=cardOf(staged.payload.screen,"search_review_confirm_card")!.data.confirmationId;
      const confirmed=await call("POST",`${path}/actions`,{action:"confirm",target,confirmationId});
      assert.equal(confirmed.status,200);
      assert.equal(cardOf(confirmed.payload.screen,"search_status_controls_card")!.data.status,status);
      call=harness(db,session);
      const row=await db.queryOne<{status:string}>("SELECT status FROM homes_search_subscriptions WHERE id=$1",[active.id]);
      assert.equal(row?.status,status);
    }
    const created=await call("POST","/api/homes/search-agent/searches");
    assert.equal(created.status,201);
    const id=String(cardOf(created.payload.screen,"search_criteria_card")!.data.searchId);
    assert.notEqual(id,active.id);
    const again=await harness(db,session)("POST","/api/homes/search-agent/searches");
    assert.equal(cardOf(again.payload.screen,"search_criteria_card")!.data.searchId,id);
    const fromWhatsApp=await import("../src/homes/homes-searches");
    const records=await fromWhatsApp.listHomesSearches(db,{tenantId:session.tenantId,participantId:session.participantId});
    assert.ok(records.some(r=>r.id===id&&r.status==="draft"));
  } finally {await db.close();}
});

test("MV-MOB-08 unavailable and throwing planners never invent data or consent",async()=>{
  const db=openTestDatabase();await runMigrations(db);
  try {
    const session=await sessionFor(db,"+2348000000203");
    const unavailable=await harness(db,session,unavailableHomesSearchPlanner)("POST","/api/homes/search-agent/capture",{text:"Two bedrooms in Wuse"});
    assert.equal(unavailable.payload.outcome,"capture_unavailable");
    const thrown=await harness(db,session,{name:"configured",async capture(){throw new Error("provider secret detail");}})("POST","/api/homes/search-agent/capture",{text:"Two bedrooms"});
    assert.equal(thrown.payload.outcome,"capture_failed");assert.doesNotMatch(JSON.stringify(thrown),/secret detail/);
    const injection=await harness(db,session,{name:"configured",async capture(){return {status:"ok",source:"configured",criteria:{apartmentType:"Flat",notificationConsent:true,status:"active"} as never};}})("POST","/api/homes/search-agent/capture",{text:"A flat"});
    assert.equal(injection.status,200);
    const status=cardOf(injection.payload.screen,"search_status_controls_card")!;
    assert.equal(status.data.status,"draft");assert.equal(status.data.notificationConsent,false);
    const invalid=await harness(db,session,{name:"bad",async capture(){return {status:"ok",source:"bad",criteria:{maxRentMinorUnits:-10}};}})("POST","/api/homes/search-agent/capture",{text:"A flat"});
    assert.equal(invalid.status,502);
  } finally {await db.close();}
});


test("MV-MOB-09 explicit matching refresh uses the configured owned port and reports failures honestly", async context => {
  context.mock.timers.enable({apis:["Date"],now:Date.parse("2026-08-03T12:00:00Z")});
  const db=openTestDatabase();await runMigrations(db);
  try {
    const session=await sessionFor(db,"+2348000000204");
    const search=await seedActiveSearch(db,session.canonicalPhone,"Wuse",400000000);
    const seen:string[]=[];
    const call=harness(db,session,unavailableHomesSearchPlanner,async input=>{assert.equal(input.session.participantId,session.participantId);seen.push(input.search.id);return {status:"ready"};});
    const refreshed=await call("POST","/api/homes/search-agent/matches/refresh");
    assert.equal(refreshed.status,200);assert.deepEqual(seen,[search.id]);
    const missing=await harness(db,session)("POST","/api/homes/search-agent/matches/refresh");
    assert.equal((missing.payload.screen as HomesGenerativeScreen).state,"unavailable");
    const failed=await harness(db,session,unavailableHomesSearchPlanner,async()=>{throw new Error("private provider failure");})("POST","/api/homes/search-agent/matches/refresh");
    assert.equal((failed.payload.screen as HomesGenerativeScreen).state,"error");
    assert.doesNotMatch(JSON.stringify(failed),/private provider/);
    const {expireHomesSearch}=await import("../src/homes/homes-searches");
    await expireHomesSearch(db,{tenantId:session.tenantId,participantId:session.participantId,actorId:session.canonicalPhone,subscriptionId:search.id,conversationIdentity:search.conversationIdentity,sourceEventId:"expire",traceId:"expire"});
    const expired=await call("GET","/api/homes/search-agent/searches");
    assert.equal(cardOf(expired.payload.screen,"search_status_controls_card")!.data.status,"expired");
  } finally {await db.close();}
});


test("SA-R1-001 planner input mutation cannot fabricate state or change authoritative scope",async()=>{
  const db=openTestDatabase();await runMigrations(db);
  try {
    const session=await sessionFor(db,"+2348000000205");const base=harness(db,session);
    const created=await base("POST","/api/homes/search-agent/searches");const id=String(cardOf(created.payload.screen,"search_criteria_card")!.data.searchId);
    const planner:HomesSearchPlanner={name:"mutating",async capture(input){
      assert.ok(input.search);Object.assign(input.search,{id:"foreign",tenantId:"other",participantId:"foreign",conversationIdentity:"foreign",status:"active",notificationConsent:true,version:999});
      input.missingFields.length=0;return {status:"ok",source:"mutating",criteria:{}};
    }};
    const result=await harness(db,session,planner)("POST","/api/homes/search-agent/capture",{text:"A flat",searchId:id,expectedVersion:1});
    assert.equal(result.status,200);
    const card=cardOf(result.payload.screen,"search_status_controls_card")!;
    assert.equal(card.data.searchId,id);assert.equal(card.data.status,"draft");assert.equal(card.data.notificationConsent,false);assert.equal(card.version,1);
    const row=await db.queryOne<{status:string;notification_consent:boolean}>("SELECT status,notification_consent FROM homes_search_subscriptions WHERE id=$1",[id]);
    assert.equal(row?.status,"draft");assert.equal(row?.notification_consent,false);
  }finally{await db.close();}
});


test("SA-L-005 terminal search cards never offer forbidden edits",()=>{
  const search={id:"test-search",tenantId:"test",participantId:"test",conversationIdentity:"test",sourceRouteId:"test",sourceEventId:"test",status:"draft",notificationConsent:false,mobilityPreferenceConfirmed:false,version:1,createdAt:"2026-10-21T00:00:00Z",updatedAt:"2026-10-21T00:00:00Z"} as const;
  for(const status of ["draft","active","paused","expired","completed","deleted"] as const){
    const current={...search,status};
    for(const card of [buildCriteriaCard(current,[]),buildBudgetCard(current),buildAlertConsentCard(current)]) {
      assert.equal((card.actions?.length??0)>0,["draft","active","paused"].includes(status),`${status} ${card.type}`);
    }
  }
});
