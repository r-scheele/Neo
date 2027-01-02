import "./support/block-network";
import { homesErasureAuthority } from "./homes-erasure-fixture";
import assert from "node:assert/strict";
import test from "node:test";

import { openTestDatabase, runMigrations } from "../src/shared/db";
import { processHomesConversation } from "../../../whatsapp/neo-homes/src/homes-conversation";
import {
  confirmHomesSearchAction,
  createOrResumeHomesSearchDraft,
  getHomesSearchOwned,
  homesSearchMissingFields,
  searchReviewSummary,
  setHomesSearchReferenceLocation,
  stageHomesSearchAction,
  updateHomesSearch,
} from "../src/homes/homes-searches";
import { homesCanonicalSearchPlanner } from "../src/homes/mobile-search-agent/service";
import type { HomesSearchSubscription } from "../src/homes/homes-searches";
import { mockWhatsAppProvider } from "../src/shared/whatsapp-provider";
import { type WhatsAppInboundWebhookEvent } from "../src/shared/whatsapp-contracts";

test("MV-04 search subscriptions are private, consented, version-bound, pausable, resumable, and deletable", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const created = await createOrResumeHomesSearchDraft(db, {
      tenantId: "neo-homes", actorId: "+2348000000061", phoneNumber: "+2348000000061",
      conversationIdentity: "homes-primary:+2348000000061", sourceRouteId: "homes-primary",
      sourceEventId: "search-start", traceId: "trace-search-start", now: "2026-08-03T10:00:00.000Z",
    });
    const scope = { tenantId: "neo-homes", actorId: "+2348000000061", participantId: created.participant.id, subscriptionId: created.subscription.id, conversationIdentity: "homes-primary:+2348000000061" };
    assert.match(searchReviewSummary({ ...created.subscription, maxUpfrontMinorUnits: Number.MAX_SAFE_INTEGER }, "activate_search"), /Maximum Total package: ₦90,071,992,547,409\.91/);
    let search = await updateHomesSearch(db, {
      ...scope, expectedVersion: 1, apartmentType: "Two-bedroom flat", areaLabel: "Wuse 2, Abuja",
      maxRentMinorUnits: 4_000_000_00, maxRentPeriod: "annual", maxUpfrontMinorUnits: 450_000_000, feeTreatment: "rent_plus_disclosed_fees", moveInStart: "2026-09-01", moveInEnd: "2026-09-30",
      maxDistanceKm: 15, mobilityPreferenceConfirmed: true, notificationPreference: "standard", notificationConsent: true,
      expiresAt: "2026-10-03T10:00:00.000Z", sourceEventId: "search-details", traceId: "trace-search-details", now: "2026-08-03T10:01:00.000Z",
    });
    search = await setHomesSearchReferenceLocation(db, {
      ...scope, expectedVersion: search.version, latitude: 9.0579, longitude: 7.4951, source: "whatsapp_shared_location",
      sourceEventId: "search-location", traceId: "trace-search-location", now: "2026-08-03T10:02:00.000Z",
    });
    assert.deepEqual(await homesSearchMissingFields(db, scope), []);
    const staged = await stageHomesSearchAction(db, { ...scope, action: "activate_search", expectedVersion: search.version, sourceEventId: "search-review", traceId: "trace-search-review", expiresAt: "2026-08-03T10:20:00.000Z", now: "2026-08-03T10:03:00.000Z" });
    assert.doesNotMatch(staged.summary, /9\.0579|7\.4951/);
    await assert.rejects(() => confirmHomesSearchAction(db, { ...scope, actorId: "+2348000000099", action: "activate_search", token: staged.token, confirmationEventId: "wrong-owner", traceId: "trace-wrong", now: "2026-08-03T10:04:00.000Z" }), /does not match/);
    search = await confirmHomesSearchAction(db, { ...scope, action: "activate_search", token: staged.token, confirmationEventId: "activate", traceId: "trace-activate", now: "2026-08-03T10:05:00.000Z" });
    assert.equal(search.status, "active");
    await assert.rejects(() => confirmHomesSearchAction(db, { ...scope, action: "activate_search", token: staged.token, confirmationEventId: "activate-retry", traceId: "trace-retry" }), /no longer open/);

    const pause = await stageHomesSearchAction(db, { ...scope, action: "pause_search", expectedVersion: search.version, sourceEventId: "pause-review", traceId: "trace-pause", expiresAt: "2026-08-03T10:30:00.000Z", now: "2026-08-03T10:06:00.000Z" });
    search = await confirmHomesSearchAction(db, { ...scope, action: "pause_search", token: pause.token, confirmationEventId: "pause", traceId: "trace-pause-confirm", now: "2026-08-03T10:07:00.000Z" });
    assert.equal(search.status, "paused");
    const resume = await stageHomesSearchAction(db, { ...scope, action: "resume_search", expectedVersion: search.version, sourceEventId: "resume-review", traceId: "trace-resume", expiresAt: "2026-08-03T10:40:00.000Z", now: "2026-08-03T10:08:00.000Z" });
    search = await confirmHomesSearchAction(db, { ...scope, action: "resume_search", token: resume.token, confirmationEventId: "resume", traceId: "trace-resume-confirm", now: "2026-08-03T10:09:00.000Z" });
    assert.equal(search.status, "active");
    const deletion = await stageHomesSearchAction(db, { ...scope, action: "delete_search", expectedVersion: search.version, sourceEventId: "delete-review", traceId: "trace-delete", expiresAt: "2026-08-03T10:50:00.000Z", now: "2026-08-03T10:10:00.000Z" });
    search = await confirmHomesSearchAction(db, { ...scope, action: "delete_search", token: deletion.token, confirmationEventId: "delete", traceId: "trace-delete-confirm", now: "2026-08-03T10:11:00.000Z" });
    assert.equal(search.status, "deleted");
    assert.equal(search.notificationConsent, false);
    assert.equal(search.referenceLatitude, undefined);
    assert.equal(search.areaLabel, undefined);
    assert.equal(search.maxUpfrontMinorUnits, undefined);
    assert.equal(search.unresolvedBudgetMinorUnits, undefined);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_search_events WHERE subscription_id = $1", [search.id]))!.count >= 8, true);
    await assert.rejects(() => db.execute("UPDATE homes_search_events SET event_type = 'changed' WHERE subscription_id = $1", [search.id]), /immutable/);
  } finally { await db.close(); }
});

test("MV-04 natural WhatsApp demand capture activates one consented search and resumes after interruption", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  let sequence = 0;
  const turn = async (body: string, extra: Partial<WhatsAppInboundWebhookEvent> = {}) => {
    sequence += 1;
    const event: WhatsAppInboundWebhookEvent = { eventId: `demand-${sequence}`, providerMessageId: `demand-${sequence}`, fromPhoneNumber: "+2348000000062", messageType: "text", body, rawPayload: {}, ...extra };
    return await processHomesConversation(db, { tenantId: "neo-homes", conversationIdentity: "homes-primary:+2348000000062", routeId: "homes-primary", sourceEventId: event.eventId, traceId: `trace-${sequence}`, event, provider: mockWhatsAppProvider, now: new Date(Date.UTC(2026, 7, 3, 11, sequence)).toISOString() });
  };
  try {
    const started = await turn("Abeg I need 2 bedroom around Gwarinpa, nothing pass ₦4m.");
    assert.equal(started.outcome, "homes_search_clarification_needed");
    assert.match(started.message.body ?? "", /₦4m.*rent limit.*Total package/i);
    const budgetResolved = await turn("Annual rent");
    assert.match(budgetResolved.message.body ?? "", /When do you need it/i);
    assert.match((await turn("Help")).message.body ?? "", /When do you need it/i);
    const consent = await turn("This month", { messageType: "interactive" });
    assert.equal(consent.message.messageType, "interactive");
    assert.match(consent.message.body ?? "", /notify you/i);
    const review = await turn("Notify me", { messageType: "interactive" });
    assert.equal(review.outcome, "homes_search_review_ready");
    assert.equal(review.message.messageType, "interactive");
    const token = review.message.interactive?.type === "button" ? review.message.interactive.buttons[0]?.id : undefined;
    assert.ok(token);
    const kept = await turn("homes:search:keep", { messageType: "interactive" });
    assert.equal(kept.outcome, "homes_search_review_kept");
    assert.match(kept.message.body ?? "", /No change was made/i);
    const active = await turn(token!, { messageType: "interactive" });
    assert.equal(active.outcome, "homes_search_active");
    const row = await db.queryOne<{ status: string; apartment_type: string; max_rent_minor_units: number; notification_consent: boolean; notification_preference: string; desired_travel_minutes: number | null; reference_latitude: number | null; area_label: string; move_in_start: string; move_in_end: string }>("SELECT status, apartment_type, max_rent_minor_units, notification_consent, notification_preference, desired_travel_minutes, reference_latitude, area_label, move_in_start, move_in_end FROM homes_search_subscriptions");
    assert.deepEqual(row, { status: "active", apartment_type: "2 bedroom", max_rent_minor_units: 400_000_000, notification_consent: true, notification_preference: "standard", desired_travel_minutes: null, reference_latitude: null, area_label: "Gwarinpa", move_in_start: "2026-08-03", move_in_end: "2026-08-31" });
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM users"))?.count, 0);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM orders"))?.count, 0);
  } finally { await db.close(); }
});

test("MV-04 keeps every clear criterion in a follow-up and asks only about ambiguous details", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  let sequence = 0;
  const turn = async (body: string) => {
    sequence += 1;
    const event: WhatsAppInboundWebhookEvent = {
      eventId: `combined-demand-${sequence}`,
      providerMessageId: `combined-demand-${sequence}`,
      fromPhoneNumber: "+2348000000065",
      messageType: "text",
      body,
      rawPayload: {},
    };
    return await processHomesConversation(db, {
      tenantId: "neo-homes",
      conversationIdentity: "homes-primary:+2348000000065",
      routeId: "homes-primary",
      sourceEventId: event.eventId,
      traceId: `trace-combined-${sequence}`,
      event,
      provider: mockWhatsAppProvider,
      now: new Date(Date.UTC(2026, 7, 3, 13, sequence)).toISOString(),
    });
  };
  try {
    assert.match((await turn("Find an apartment")).message.body ?? "", /What type of apartment/i);
    const clarification = await turn("1 bedroom flat in Jabi. It shouldn't be more than 2m, it should be close to FMC");

    assert.equal(clarification.outcome, "homes_search_clarification_needed");
    assert.doesNotMatch(clarification.message.body ?? "", /Which area do you want/i);
    assert.match(clarification.message.body ?? "", /1 bedroom flat.*Jabi/i);
    assert.match(clarification.message.body ?? "", /₦2m.*monthly or annual/i);
    assert.match(clarification.message.body ?? "", /FMC.*share.*WhatsApp location/i);

    const saved = await db.queryOne<{ apartment_type: string | null; area_label: string | null; max_rent_minor_units: number | null }>(
      "SELECT apartment_type, area_label, max_rent_minor_units FROM homes_search_subscriptions",
    );
    assert.deepEqual(saved, { apartment_type: "1 bedroom flat", area_label: "Jabi", max_rent_minor_units: null });
  } finally { await db.close(); }
});

test("MV-04 does not treat an unexpected media caption as a search answer", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const turn = async (event: WhatsAppInboundWebhookEvent) => await processHomesConversation(db, {
    tenantId: "neo-homes",
    conversationIdentity: "homes-primary:+2348000000063",
    routeId: "homes-primary",
    sourceEventId: event.eventId,
    traceId: `trace-${event.eventId}`,
    event,
    provider: mockWhatsAppProvider,
    now: "2026-08-03T12:00:00.000Z",
  });
  try {
    await turn({ eventId: "demand-media-1", providerMessageId: "demand-media-1", fromPhoneNumber: "+2348000000063", messageType: "text", body: "I need a two-bedroom home under ₦4m", rawPayload: {} });
    const media = await turn({
      eventId: "demand-media-2",
      providerMessageId: "demand-media-2",
      fromPhoneNumber: "+2348000000063",
      messageType: "video",
      body: "interior",
      media: { id: "video-1", kind: "video", mimeType: "video/mp4" },
      rawPayload: {},
    });
    assert.equal(media.outcome, "homes_search_input_unsupported");
    assert.match(media.message.body ?? "", /Which area/i);
    const saved = await db.queryOne<{ area_label: string | null }>("SELECT area_label FROM homes_search_subscriptions");
    assert.equal(saved?.area_label, null);
  } finally { await db.close(); }
});

test("MV-04 declining match alerts keeps the captured search private and inactive", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  let sequence = 0;
  const turn = async (body: string, messageType: WhatsAppInboundWebhookEvent["messageType"] = "text") => {
    sequence += 1;
    const event: WhatsAppInboundWebhookEvent = { eventId: `no-alert-${sequence}`, providerMessageId: `no-alert-${sequence}`, fromPhoneNumber: "+2348000000064", messageType, body, rawPayload: {} };
    return await processHomesConversation(db, { tenantId: "neo-homes", conversationIdentity: "homes-primary:+2348000000064", routeId: "homes-primary", sourceEventId: event.eventId, traceId: `trace-no-alert-${sequence}`, event, provider: mockWhatsAppProvider, now: "2026-08-11T12:00:00.000Z" });
  };
  try {
    assert.equal((await turn("Hey")).message.body, "Hi, I’m Neo. I’m still being tested, so I can’t promise what I can do yet. Tell me what you need.");
    assert.match((await turn("Find an apartment", "interactive")).message.body ?? "", /what type of apartment/i);
    assert.match((await turn("Studio")).message.body ?? "", /which area/i);
    assert.match((await turn("Wuse")).message.body ?? "", /what is your budget/i);
    assert.match((await turn("#4m total upfront")).message.body ?? "", /when do you need it/i);
    const results = await turn("Immediately", "interactive");
    assert.equal(results.outcome, "homes_search_results");
    assert.equal(results.message.interactive?.type, "button");
    const declineButton = results.message.interactive.buttons.find(button => button.title === "No alerts");
    assert.ok(declineButton);
    const declined = await turn(declineButton.id, "interactive");
    assert.equal(declined.outcome, "homes_search_saved_private");
    assert.match(declined.message.body ?? "", /not active/i);
    assert.deepEqual(await db.queryOne("SELECT status, notification_consent FROM homes_search_subscriptions"), { status: "draft", notification_consent: false });
    const draft = await db.queryOne<{ max_upfront_minor_units: string }>("SELECT max_upfront_minor_units FROM homes_search_subscriptions");
    assert.equal(Number(draft?.max_upfront_minor_units), 400_000_000);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM platform_pending_confirmations"))?.count, 0);
  } finally { await db.close(); }
});

test("Homes budgets preserve meaning, reuse unresolved cash, and allow a total-only reviewed search", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  let sequence = 0;
  const turn = async (body: string) => {
    const id = `budget-${++sequence}`;
    return await processHomesConversation(db, { tenantId: "neo-homes", conversationIdentity: "homes-primary:+2348000000066", routeId: "homes-primary", sourceEventId: id, traceId: id,
      event: { eventId: id, providerMessageId: id, fromPhoneNumber: "+2348000000066", messageType: /^[0-9a-f]{32}\./.test(body) ? "interactive" : "text", body, rawPayload: {} }, provider: mockWhatsAppProvider, now: "2026-08-03T12:00:00.000Z" });
  };
  try {
    await turn("I need a two-bedroom flat in Gwarinpa, this month");
    const first = await turn("#4m");
    assert.equal(first.outcome, "homes_search_clarification_needed");
    assert.deepEqual(await db.queryOne("SELECT area_label, max_rent_minor_units, max_rent_period, max_upfront_minor_units, unresolved_budget_minor_units FROM homes_search_subscriptions"),
      { area_label: "Gwarinpa", max_rent_minor_units: null, max_rent_period: null, max_upfront_minor_units: null, unresolved_budget_minor_units: 400_000_000 });
    await turn("Help");
    const budgetRow = () => db.queryOne("SELECT area_label, max_rent_minor_units, max_rent_period, max_upfront_minor_units, unresolved_budget_minor_units, notification_consent FROM homes_search_subscriptions");
    for (const body of ["If I get a raise, I need 2 bedroom around Gwarinpa, nothing pass ₦3m.",
      "I need 2 bedroom around Gwarinpa, nothing pass ₦3m if I get a raise.",
      "I need a two-bedroom flat in Gwarinpa once approved, nothing pass ₦3m.",
      "I need a studio in Gwarinpa pending approval, nothing pass ₦3m.",
      "I need a studio in Gwarinpa pending loan approval, nothing pass ₦3m.",
      "I need a studio in Gwarinpa pending bank approval, nothing pass ₦3m.",
      "I need a studio in Gwarinpa pending mortgage pre-approval, nothing pass ₦3m",
      "I need a studio in Gwarinpa pending my bank's final loan approval, nothing pass ₦3m",
      "I need a studio in Gwarinpa pending my mortgage being approved, nothing pass ₦3m",
      "I need a studio in Gwarinpa pending final loan sign-off, nothing pass ₦3m",
      "I need a studio in Gwarinpa pending final, written loan approval, nothing pass ₦3m",
      "I need a studio in Gwarinpa; nothing pass ₦3m. Only when my bank approves the loan.",
      "I need a studio in Gwarinpa; nothing pass ₦3m. I can only pay that if the bank approves my loan.",
      "I need a studio in Gwarinpa; nothing pass ₦3m. That would be my sister’s limit.",
      "I need a studio in Gwarinpa; nothing pass ₦3m. My sister can spend that on her own flat.",
      "I need a studio in Gwarinpa after my loan is approved, nothing pass ₦3m."]) {
      const conditional = await turn(body);
      assert.deepEqual(await budgetRow(), { area_label: "Gwarinpa", max_rent_minor_units: null, max_rent_period: null, max_upfront_minor_units: null,
        unresolved_budget_minor_units: 400_000_000, notification_consent: false }, body);
      assert.match(conditional.message.body ?? "", /₦4m your rent limit/);
    }
    const consent = await turn("Total upfront");
    assert.match(consent.message.body ?? "", /notify you/i);
    assert.deepEqual(await budgetRow(),
      { area_label: "Gwarinpa", max_rent_minor_units: null, max_rent_period: null, max_upfront_minor_units: 400_000_000, unresolved_budget_minor_units: null, notification_consent: false });
    const reviewed = await turn("Notify me");
    assert.equal(reviewed.outcome, "homes_search_review_ready");
    assert.match(reviewed.message.body ?? "", /Maximum Total package: ₦4,000,000/);
    assert.doesNotMatch(reviewed.message.body ?? "", /Maximum rent/);
    const token = reviewed.message.interactive?.type === "button" ? reviewed.message.interactive.buttons[0]!.id : "";
    const correction = await turn("My entire budget is ₦2.8m");
    assert.equal(correction.outcome, "homes_search_review_ready");
    const staleTap = await turn(token);
    assert.deepEqual([staleTap.outcome, staleTap.writes], ["homes_search_offer_rejected", 0]);
    const currentToken = correction.message.interactive?.type === "button" ? correction.message.interactive.buttons[0]!.id : "";
    assert.equal((await turn(currentToken)).outcome, "homes_search_active");
    const repeatTap = await turn(currentToken);
    assert.deepEqual([repeatTap.outcome, repeatTap.writes], ["homes_search_offer_rejected", 0]);
  } finally { await db.close(); }
});

test("an area before a naira sign fills an empty search and replaces a saved area only on an explicit request", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    let sequence = 0;
    const say = async (phone: string, body: string) => {
      const id = `naira-area-${++sequence}`;
      await processHomesConversation(db, { tenantId: "neo-homes", conversationIdentity: `homes-primary:${phone}`, routeId: "homes-primary", sourceEventId: id, traceId: id,
        now: "2027-01-01T09:00:00Z", provider: mockWhatsAppProvider,
        event: { eventId: id, providerMessageId: id, fromPhoneNumber: phone, messageType: "text", body, rawPayload: {} } });
      return (await db.queryOne<{ area_label: string | null }>(
        "SELECT s.area_label FROM homes_search_subscriptions s JOIN homes_participants p ON p.id=s.participant_id WHERE p.canonical_phone=$1", [phone]))?.area_label;
    };
    assert.equal(await say("+2348000000070", "Find me a one-bedroom apartment in Karsana for ₦3 million per year."), "Karsana");
    const laters = ["House in Kano for ₦3m", "the flat in Yaba for ₦2m is a scam", "I need a flat in Lagos, Abuja for ₦3m per year", "I need a flat around March 10 for ₦3m per year", "₦5m per year"];
    for (const [index, later] of laters.entries()) {
      const phone = `+234800000008${index}`;
      assert.equal(await say(phone, "I need a 2 bedroom flat in Karsana."), "Karsana");
      assert.equal(await say(phone, later), "Karsana", later);
    }
    assert.equal(await say("+2348000000080", "I need a flat in Lekki for ₦5m per year"), "Lekki", "an explicit request changes the area");
    const capture = async (search: Partial<HomesSearchSubscription>, budgetReplies?: { budgetMeaning: string }) => (await homesCanonicalSearchPlanner.capture({ text: "House in Kano for ₦3m",
      now: "2027-01-01T09:00:00Z", search: search as HomesSearchSubscription, missingFields: [], budgetReplies })).criteria.areaLabel;
    for (const replies of [undefined, { budgetMeaning: "rent per year" }]) {
      assert.equal(await capture({}, replies), "Kano");
      assert.equal(await capture({ areaLabel: "Karsana" }, replies), undefined, "the app keeps a saved area too");
      assert.equal(await capture({ referenceLatitude: 9.1, referenceLongitude: 7.3 }, replies), undefined, "a shared pin is a saved place");
    }
  } finally { await db.close(); }
});

test("a stated preference is saved apart from the area and survives follow-ups", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    let sequence = 0;
    const say = async (phone: string, body: string) => {
      const id = `area-preference-${++sequence}`;
      const result = await processHomesConversation(db, { tenantId: "neo-homes", conversationIdentity: `homes-primary:${phone}`, routeId: "homes-primary", sourceEventId: id, traceId: id,
        now: new Date(Date.UTC(2027, 0, 1, 12, 0, sequence)).toISOString(), provider: mockWhatsAppProvider,
        event: { eventId: id, providerMessageId: id, fromPhoneNumber: phone, messageType: "text", body, rawPayload: {} } });
      const saved = await db.queryOne<Record<string, unknown>>(`SELECT s.area_label, s.preferences, s.apartment_type, s.max_rent_minor_units::float8 AS rent, s.max_rent_period, s.hard_requirements, s.move_in_start, s.status
        FROM homes_search_subscriptions s JOIN homes_participants p ON p.id=s.participant_id WHERE p.canonical_phone=$1`, [phone]);
      return { saved, reply: result.message.body ?? "" };
    };
    const first = { area_label: "Karsana", preferences: "in an estate", apartment_type: "one-bedroom apartment", rent: 300_000_000, max_rent_period: "annual", hard_requirements: null, move_in_start: null, status: "draft" };
    for (const [index, request] of ["I’m looking for a one-bedroom apartment in Karsana, preferably in an estate. My budget is ₦3 million per year.",
      "I’m looking for a one-bedroom apartment in Karsana, preferably in an estate and my budget is ₦3m per year", "I need a one-bedroom apartment, ideally in an estate, in Karsana. Budget ₦3m per year"].entries()) {
      const phone = `+234800000009${index}`;
      assert.deepEqual((await say(phone, request)).saved, first, request);
      // Each follow-up changes only what it names.
      assert.deepEqual((await say(phone, "Change my budget to ₦4m per year")).saved, { ...first, rent: 400_000_000 });
      assert.deepEqual((await say(phone, "2027-03-10")).saved, { ...first, rent: 400_000_000, move_in_start: "2027-03-10" });
      assert.deepEqual((await say(phone, "I prefer a balcony, my budget is ₦5m per year")).saved, { ...first, rent: 500_000_000, move_in_start: "2027-03-10", preferences: "a balcony" });
      await say(phone, "notify me");
      const { reply } = await say(phone, "resume");
      assert.match(reply, /Area: Karsana\n/); assert.match(reply, /Preferences: a balcony;/);
    }
    // Later replies never turn a date or a remark into a preference or an area.
    const phone = "+2348000000099", kept = { ...first, hard_requirements: "a borehole, no shared compound" };
    assert.deepEqual((await say(phone, "I need a one-bedroom apartment in Karsana, must have a borehole, budget ₦3m per year, no shared compound. Preferably in an estate")).saved, kept);
    assert.equal((await say(phone, "House in Kano, in an estate for ₦3m")).saved?.area_label, "Karsana");
    assert.deepEqual((await say(phone, "Ideally next month")).saved, { ...kept, apartment_type: "House", move_in_start: "2027-02-01" });
    assert.deepEqual((await say(phone, "Actually in Gwarinpa, preferably with a balcony, budget ₦4m per year")).saved,
      { ...kept, apartment_type: "House", move_in_start: "2027-02-01", area_label: "Gwarinpa", preferences: "with a balcony", rent: 400_000_000 });
    // A place Neo cannot read as a name never replaces the saved area, and the reply says so.
    const unread = await say(phone, "I stay in Kubwa. I need a house in karu");
    assert.equal(unread.saved?.area_label, "Gwarinpa"); assert.match(unread.reply, /I was not sure “karu” is an area, so I kept Gwarinpa\. To change it, send “Change the area to” and the name\./);
    assert.match((await homesCanonicalSearchPlanner.capture({ text: "I stay in Kubwa. I need a house in karu", now: "2027-01-01T12:00:00Z", search: { areaLabel: "Lekki" } as HomesSearchSubscription, missingFields: [] })).clarification ?? "", /“karu”/, "the app says so too");
    // The area question takes a name, not a description of the home.
    const asked = "+2348000000098";
    await say(asked, "I need a one-bedroom apartment. Budget ₦3m per year");
    const described = await say(asked, "In an estate");
    assert.equal(described.saved?.area_label, null); assert.match(described.reply, /Which area do you want\?/);
    // Nor the whole message, when Neo could not read the place in it.
    for (const [message, words] of [["I stay in Kubwa. I need accommodation in gwarinpa", /not sure “gwarinpa” is an area/], ["I don't want to live in Kubwa. I need a place in good condition", /could not tell which area/]] as const) {
      const again = await say(asked, message);
      assert.equal(again.saved?.area_label, null, message); assert.match(again.reply, words); assert.match(again.reply, /Which area do you want\?/);
    }
    // A budget question in the same reply does not hide the place Neo could not read.
    const both = await say("+2348000000191", "i stay in kubwa. i need a flat in gwarinpa, budget 5m");
    assert.equal(both.saved?.area_label, null); assert.match(both.reply, /not sure “gwarinpa” is an area.*₦5m/is);
    assert.equal((await say(asked, "Ideally Karsana")).saved?.area_label, "Karsana");
    const { criteria } = await homesCanonicalSearchPlanner.capture({ text: "I’m looking for a one-bedroom apartment in Karsana, preferably in an estate. My budget is ₦3 million per year.", now: "2027-01-01T12:00:00Z", search: {} as HomesSearchSubscription, missingFields: [] });
    assert.deepEqual([criteria.areaLabel, criteria.preferences, criteria.apartmentType, criteria.maxRentMinorUnits], ["Karsana", "in an estate", "one-bedroom apartment", 300_000_000], "the app reads it the same way");
  } finally { await db.close(); }
});

test("an explicit change to a saved search is applied and named, and anything else says nothing changed", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    let sequence = 0;
    const turn = async (phone: string, body: string, messageType: "text" | "interactive" = "text") => {
      const id = `explicit-change-${++sequence}`;
      const result = await processHomesConversation(db, { tenantId: "neo-homes", conversationIdentity: `homes-primary:${phone}`, routeId: "homes-primary", sourceEventId: id, traceId: id,
        now: new Date(Date.UTC(2027, 0, 1, 9, 0, sequence)).toISOString(), provider: mockWhatsAppProvider,
        event: { eventId: id, providerMessageId: id, fromPhoneNumber: phone, messageType, body, rawPayload: {} } });
      // Everything the customer told Neo, so a lost detail fails whichever column it is in.
      const saved = await db.query<Record<string, unknown>>(`SELECT s.apartment_type, s.area_label, s.max_rent_minor_units::float8 AS rent, s.max_rent_period, s.unresolved_budget_minor_units,
        s.max_upfront_minor_units, s.fee_treatment, s.preferences, s.hard_requirements, s.move_in_start, s.move_in_end, s.notification_consent, s.notification_preference, s.status
        FROM homes_search_subscriptions s JOIN homes_participants p ON p.id=s.participant_id WHERE p.canonical_phone=$1`, [phone]);
      assert.equal(saved.length, 1, `${body}: one search`);
      const buttons = result.message.interactive?.type === "button" ? result.message.interactive.buttons : [];
      return { saved: saved[0], reply: result.message.body ?? "", buttons, writes: result.writes };
    };
    const setup = ["I need a 2 bedroom flat in Karsana, budget ₦3m per year", "I prefer parking", "It must have a borehole", "2027-03-10", "notify me", "Activate search"];
    const steps = { date: 3, consent: 4, active: 6 } as const;
    let phones = 0;
    const open = async (step: keyof typeof steps) => {
      const phone = `+23480000${String(1000 + phones++)}0`;
      let last!: Awaited<ReturnType<typeof turn>>;
      for (const body of setup.slice(0, steps[step])) last = await turn(phone, body);
      assert.deepEqual([last.saved.area_label, last.saved.rent, last.saved.apartment_type, last.saved.status], ["Karsana", 300_000_000, "2 bedroom flat", step === "active" ? "active" : "draft"]);
      assert.match(String(last.saved.preferences), /parking/); assert.match(String(last.saved.hard_requirements), /borehole/);
      return { phone, before: last.saved };
    };
    const area = { area_label: "Lekki" }, rent = { rent: 500_000_000 };
    const applied: Array<[string, Record<string, unknown>, RegExp]> = [
      ["Change the area to Lekki", area, /I changed your area from Karsana to Lekki\./],
      ["Change my search to a flat in Lekki for ₦5m per year", { ...area, ...rent }, /area from Karsana to Lekki and rent limit from ₦3,000,000 a year to ₦5,000,000 a year\./],
      ["Change my search to a 3 bedroom flat in Lekki for ₦5m per year", { ...area, ...rent, apartment_type: "3 bedroom flat" }, /home type from 2 bedroom flat to 3 bedroom flat/],
      ["Change the area to Lekki and the budget to ₦5m per year", { ...area, ...rent }, /area from Karsana to Lekki and rent limit/],
      ["Change my budget to ₦5m per year", rent, /I changed your rent limit from ₦3,000,000 a year to ₦5,000,000 a year\. Your area is still Karsana\./],
      ["Change my move-in date to 2027-05-10", { move_in_start: "2027-05-10" }, /move-in date from 2027-03-10 to 2027-05-10/],
      ["Change the area to Lekki, preferably in an estate", { ...area, preferences: "in an estate" }, /area from Karsana to Lekki and preference from “parking” to “in an estate”\./],
      ["Change the area to Lekki\nPreferably in an estate", { ...area, preferences: "in an estate" }, /preference from “parking” to “in an estate”/],
      ["Change my search to a flat in Lekki, preferably with a balcony, for ₦5m per year", { ...area, ...rent, preferences: "with a balcony" }, /area from Karsana to Lekki, rent limit from .* to ₦5,000,000 a year, and preference from/],
      ["Change my search to a flat in Lekki for ₦5m per year, must have a gate", { ...area, ...rent, hard_requirements: "a gate" }, /must-have from “.*borehole” to “a gate”/],
      ["Change the area to “Lekki” for ₦5m per year, must have a place close to Shoprite", { ...area, ...rent, hard_requirements: "a place close to Shoprite" }, /must-have from “.*borehole” to “a place close to Shoprite”/],
      ["Change the area to Lekki, must have caution fee under ₦200k", { ...area, hard_requirements: "caution fee under ₦200k" }, /to “caution fee under ₦200k”/],
      ["Change the area to Lekki, must have parking for ₦50k per month", { ...area, hard_requirements: "parking for ₦50k per month" }, /to “parking for ₦50k per month”\. Your rent limit is still ₦3,000,000 a year\./],
      ["Change the area to Lekki, preferably in an estate. I want a 3 bedroom flat for ₦5m per year", { ...area, ...rent, preferences: "in an estate", apartment_type: "3 bedroom flat" }, /home type from 2 bedroom flat to 3 bedroom flat, rent limit/],
      ["Change the area to Lekki, preferably in an estate. Stop alerts. Must have a place close to Shoprite", { ...area, preferences: "in an estate", hard_requirements: "a place close to Shoprite" }, /I could not use “Stop alerts” in this change, so I left it out\./],
      ["Change the area to Lekki, preferably in an estate. Please stop alerts. Thanks a lot", { ...area, preferences: "in an estate" }, /I could not use “stop alerts” in this change/],
      ["Change the area to Lekki, preferably in an estate. Budget ₦5m per year and make it a 3 bedroom flat, and stop alerts", { ...area, ...rent, preferences: "in an estate", apartment_type: "3 bedroom flat" }, /I could not use “stop alerts” in this change/],
      ["Change the area to Lekki, must have parking\n₦50k per month", { ...area, hard_requirements: "parking" }, /I could not use “₦50k per month” in this change, so I left it out\. Your rent limit is still ₦3,000,000 a year\./],
      ["Change the area to Lekki\n- must have parking\n- ₦50,000 naira per month only", { ...area, hard_requirements: "parking" }, /I could not use “₦50,000 naira per month only”/],
      ["Change the area to Lekki, preferably in an estate. Budget ₦5m per year for a 3 bedroom flat", { ...area, ...rent, preferences: "in an estate", apartment_type: "3 bedroom flat" }, /home type from 2 bedroom flat to 3 bedroom flat, rent limit/],
      ["Change the area to Lekki, preferably in an estate. Budget ₦5m per year or Yaba", { ...area, preferences: "in an estate" }, /I could not use “Budget ₦5m per year or Yaba” in this change, so I left it out\. Your rent limit is still ₦3,000,000 a year\./],
      ["Change the area to Lekki\nMust have parking\nand a borehole", { ...area, hard_requirements: "parking, and a borehole" }, /to “parking, and a borehole”/],
      ["Change the area to Lekki, preferably in an estate, for ₦5m per year, must have a gate", { ...area, ...rent, preferences: "in an estate", hard_requirements: "a gate" }, /rent limit from .* to ₦5,000,000 a year/],
      ["Change the area to Lekki, preferably in an estate. Make it a 3 bedroom flat", { ...area, preferences: "in an estate", apartment_type: "3 bedroom flat" }, /home type from 2 bedroom flat to 3 bedroom flat/],
      ["Change the area to Lekki and I prefer a place close to Shoprite", { ...area, preferences: "a place close to Shoprite" }, /area from Karsana to Lekki and preference from/],
    ];
    for (const step of ["date", "consent", "active"] as const) {
      for (const [body, change, says] of applied) {
        const { phone, before } = await open(step);
        const { saved, reply } = await turn(phone, body);
        // Changing an active search still pauses it for review, as before; consent and every other detail stay.
        assert.deepEqual(saved, { ...before, ...change, ...(step === "active" ? { status: "paused" } : {}) }, `${step}: ${body}`);
        if (step === "active") assert.ok(reply.includes(`Area: ${(saved as Record<string, unknown>).area_label}\n`), body);
        else if (!(step === "date" && "move_in_start" in change)) assert.match(reply, says, `${step}: ${body}`);
      }
      for (const body of ["Change the area", "Change the area to somewhere cheaper", "Change the area to March 10", "Change the area to Lagos or Abuja", "Change the area to Lagos or Abuja for ₦5m per year",
        "Change my area from Yaba to Lekki", "Change the area to Lekki, my friend lives there", "Change my search to a flat in Lagos or Abuja for ₦5m per year", "Change my move-in date to whenever",
        "change area to lekki o", "Abeg change the area to Lekki abi Yaba", "Change the area to Lekki 2 bedroom flat", "Change the area to immediately", "Change the area to Lekki instead of Karsana", "Change the area to Lekki max 5m", "CHANGE THE AREA TO LEKKI NOW", "Change my search to Lekki",
        "Change the area to Lekki, I prefer it", "Change the area to Lekki, we must be quick", "Change the area to Anywhere", "Change the area to Whatever", "Change the area to Lekki, I must be out by 10 March", "Change my search to a flat in Lekki, preferably in an estate. I want a duplex",
        "Change the area to Lekki but I would prefer Gwarinpa", "Change the area to somewhere quiet, preferably in an estate", "Change my search to a flat in Lekki for ₦5m per year, preferably in an estate, budget ₦6m per year"]) {
        const { phone, before } = await open(step);
        const { saved, reply } = await turn(phone, body);
        assert.deepEqual(saved, before, `${step}: ${body}`);
        assert.match(reply, /I did not change your search\. It is still: 2 bedroom flat in Karsana up to ₦3,000,000 a year\./, `${step}: ${body}`);
      }
    }
    // A name Neo is not sure of is offered as one tap, and only that tap (or the same words in quotation marks) saves it.
    for (const step of ["date", "consent", "active"] as const) {
      for (const [body, offered, change] of [["change area to lekki", "lekki", {}], ["Change the area to Lekki sir", "Lekki", {}], ["Change the area to Garki Area 11", "Garki Area 11", {}], ["Change the area to an estate in Lekki", "Lekki", {}], ["Change my search to a flat in new karu for ₦5m per year", "new karu", rent]] as const) {
        const { phone, before } = await open(step);
        const asked = await turn(phone, body);
        assert.deepEqual(asked.saved, before, `${step}: ${body}`);
        assert.ok(asked.reply.includes(`called “${offered}”, tap Use this name.`), `${step}: ${asked.reply}`);
        // “Yes” turns alerts on while Neo waits for consent, so that question must stay in view.
        if (step === "consent") assert.match(asked.reply, /Should Neo notify you/);
        const use = asked.buttons.find(button => button.title === "Use this name");
        assert.ok(use, `${step}: ${body}`);
        const { saved, reply } = await turn(phone, use.id, "interactive");
        assert.deepEqual(saved, { ...before, ...change, area_label: offered, ...(step === "active" ? { status: "paused" } : {}) }, `${step}: ${use.id}`);
        assert.ok(reply.includes(`area from Karsana to ${offered}`), reply);
      }
      for (const body of ["Change my area to Karsana", "change the area to karsana", "Change my search to a flat in Karsana for ₦3m per year", "Change my move-in date to 2027-03-10"]) {
        if (step === "date" && body.includes("move-in")) continue;
        const { phone, before } = await open(step);
        const { saved, reply } = await turn(phone, body);
        assert.deepEqual(saved, before, `${step}: ${body}`);
        assert.match(reply, /Your search is already set to that: 2 bedroom flat in Karsana up to ₦3,000,000 a year\./, `${step}: ${body}`);
      }
    }
    for (const [type, kept] of [["an apartment", "2 bedroom flat"], ["a house", "2 bedroom house"], ["3 bedroom", "3 bedroom flat"], ["a studio", "studio"]]) {
      const { phone } = await open("date");
      const { saved } = await turn(phone, `Change my search to ${type} in Lekki`);
      assert.deepEqual([saved.apartment_type, saved.area_label], [kept, "Lekki"], type);
    }
    const fresh = async (...messages: string[]) => { const phone = `+23480000${String(1000 + phones++)}0`; for (const body of messages) await turn(phone, body); return phone; };
    let first = await turn(await fresh("I need a 2 bedroom flat in Karsana, budget ₦3m per year"), "Change the area to Lekki, preferably in an estate");
    assert.match(first.reply, /area from Karsana to Lekki\. I saved the preference “in an estate”\./);
    first = await turn(await fresh("I need a 2 bedroom flat in Karsana"), "Change the area to Lekki, preferably in an estate, for ₦5m per year");
    assert.match(first.reply, /I saved the rent limit ₦5,000,000 a year and the preference “in an estate”\./);
    first = await turn(await fresh("I need a studio in Karsana, budget ₦3m per year"), "Change my search to 3 bedroom in Lekki");
    assert.equal(first.saved.apartment_type, "3 bedroom");
    first = await turn(await fresh("I need a 2 bedroom flat", "change the area to lekki"), "Use this name please");
    assert.equal(first.saved.area_label, null); assert.match(first.reply, /Which area do you want\?/);
    const long = (word: string) => `I prefer ${`${word} `.repeat(40).trim()}`;
    const { phone: wordy } = await open("active");
    await turn(wordy, `Change my budget to ₦4m per year. ${long("quiet")}`);
    first = await turn(wordy, `Change my budget to ₦5m per year. ${long("green")}`);
    assert.match(first.reply, /preference from “quiet [^”]*…” to “green [^”]*…”/); assert.ok(first.buttons.length, "the review keeps its buttons");
    first = await turn(wordy, `Change the area to Lekki. ${long("lively")}. Must have ${"light ".repeat(39).trim()}. Stop alerts`);
    assert.match(first.reply, /^I changed your search\. This review shows its new details\. I could not use “Stop alerts”/); assert.ok(first.buttons.length);
    // A search saved before the area and the preference were read apart is repaired by naming the area again.
    for (const step of ["date", "consent", "active"] as const) {
      const { phone, before } = await open(step);
      await db.execute("UPDATE homes_search_subscriptions SET area_label=$2 WHERE participant_id=(SELECT id FROM homes_participants WHERE canonical_phone=$1)", [phone, "Karsana, preferably in an estate"]);
      const { saved, reply } = await turn(phone, "Change the area to Karsana");
      assert.deepEqual(saved, { ...before, ...(step === "active" ? { status: "paused" } : {}) }, `${step}: only the area is repaired`);
      assert.match(reply, /area from Karsana, preferably in an estate to Karsana\./);
      if (step === "active") assert.equal((await turn(phone, "Confirm resume")).saved.status, "active");
    }
    // “This month” also saves an end date, which matching uses first.
    let moved = await turn(await fresh(setup[0], "This month"), "Change my move-in date to 2027-05-10");
    assert.deepEqual([moved.saved.move_in_start, moved.saved.move_in_end], ["2027-05-10", null]);
    assert.match(moved.reply, /move-in date from 2027-01-01 \(until 2027-01-31\) to 2027-05-10/);
    // A budget question still open must not hide the change.
    moved = await turn(await fresh("I need a 2 bedroom flat in Karsana, budget ₦3m"), "Change the area to Lekki");
    assert.deepEqual([moved.saved.area_label, moved.writes], ["Lekki", 1]);
    assert.match(moved.reply, /area from Karsana to Lekki\.\n\nIs ₦3m your rent limit/);
    moved = await turn(await fresh("I need a 2 bedroom flat in Karsana, total package ₦5m"), "Change my budget to ₦6m total package");
    assert.match(moved.reply, /budget from ₦5,000,000 Total package to ₦6,000,000 Total package/);
    moved = await turn(await fresh("I need a 2 bedroom flat in Karsana"), "I want Lekki instead");
    assert.equal(moved.saved.area_label, "Karsana");
    assert.match(moved.reply, /so nothing changed/);
    for (const body of ["Lekki", "I want Lekki instead", "Don't change the area to Lekki", "Should I change the area to Lekki?"]) {
      const { phone, before } = await open("date");
      const { saved, reply } = await turn(phone, body);
      assert.deepEqual(saved, before, body);
      assert.match(reply, /I did not change your search\.[\s\S]*When do you need it/, body);
    }
    // Matching ignores the named area while a pin is saved.
    for (const [first, body, says, pinned] of [
      ["I need a 2 bedroom flat in Karsana, budget ₦3m per year", "Change the area to Lekki", /area from Karsana to Lekki\. I removed the location pin you shared, so I now search by area\./, false],
      ["I need a 2 bedroom flat, budget ₦3m per year", "Change the area to Lekki", /Your area is now Lekki\. I removed the location pin/, false],
      ["I need a 2 bedroom flat in Karsana, budget ₦3m per year", "I need a 2 bedroom flat in Lekki.", /area from Karsana to Lekki\. I still search around the location pin you shared\./, true],
      ["I need a 2 bedroom flat in Karsana, budget ₦3m per year", "Change my budget to ₦5m per year", /rent limit from ₦3,000,000 a year to ₦5,000,000 a year\. Your area is still Karsana\.\n/, true],
    ] as const) {
      const phone = `+23480000${String(1000 + phones++)}0`;
      await turn(phone, first);
      const id = `explicit-pin-${phone}`;
      await processHomesConversation(db, { tenantId: "neo-homes", conversationIdentity: `homes-primary:${phone}`, routeId: "homes-primary", sourceEventId: id, traceId: id, provider: mockWhatsAppProvider,
        now: new Date(Date.UTC(2027, 0, 1, 9, 0, ++sequence)).toISOString(), event: { eventId: id, providerMessageId: id, fromPhoneNumber: phone, messageType: "location", location: { latitude: 9.1, longitude: 7.3 }, rawPayload: {} } });
      const pin = async () => (await db.queryOne<{ pinned: boolean }>("SELECT (reference_latitude IS NOT NULL AND reference_longitude IS NOT NULL) AS pinned FROM homes_search_subscriptions s JOIN homes_participants p ON p.id=s.participant_id WHERE p.canonical_phone=$1", [phone]))?.pinned;
      assert.equal(await pin(), true);
      assert.match((await turn(phone, body)).reply, says, body);
      assert.equal(await pin(), pinned, body);
    }
    // An active search shows its review, and the removed pin and its limits are named there too.
    {
      const { phone } = await open("active");
      await db.execute(`UPDATE homes_search_subscriptions SET reference_latitude=9.1, reference_longitude=7.3, reference_location_source='whatsapp_shared_location', reference_location_event_id='pin', max_distance_km=5, desired_travel_minutes=30, travel_mode='driving'
        WHERE participant_id=(SELECT id FROM homes_participants WHERE canonical_phone=$1)`, [phone]);
      const { reply } = await turn(phone, "Change the area to Lekki");
      assert.match(reply, /area from Karsana to Lekki\. I removed the location pin you shared and the distance or travel limit measured from it/);
      assert.match(reply, /Area: Lekki/); assert.doesNotMatch(reply, /Maximum distance|Travel preference/);
      assert.deepEqual(await db.queryOne("SELECT max_distance_km, desired_travel_minutes, travel_mode, reference_latitude FROM homes_search_subscriptions s JOIN homes_participants p ON p.id=s.participant_id WHERE p.canonical_phone=$1", [phone]),
        { max_distance_km: null, desired_travel_minutes: null, travel_mode: null, reference_latitude: null });
    }
    const { phone } = await open("date");
    assert.doesNotMatch((await turn(phone, "thanks")).reply, /did not change/, "a plain thank you is not a failed change");
  } finally { await db.close(); }
});

test("Both Homes deletion paths erase cash caps and unresolved budgets", async () => {
  const { deleteHomesParticipantData } = await import("../src/homes/homes-privacy");
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    for (const [index, mode] of ["search", "participant"].entries()) {
      const phone = `+234800000006${7 + index}`;
      const conversationIdentity = `homes-primary:${phone}`;
      const created = await createOrResumeHomesSearchDraft(db, { tenantId: "neo-homes", actorId: phone, phoneNumber: phone, conversationIdentity, sourceRouteId: "homes-primary", sourceEventId: `delete-${mode}`, traceId: mode });
      const scope = { tenantId: "neo-homes", actorId: phone, participantId: created.participant.id, subscriptionId: created.subscription.id, conversationIdentity };
      const search = await updateHomesSearch(db, { ...scope, expectedVersion: 1, maxUpfrontMinorUnits: 300_000_000, unresolvedBudgetMinorUnits: 250_000_000, sourceEventId: `budget-${mode}`, traceId: mode });
      if (mode === "search") {
        const review = await stageHomesSearchAction(db, { ...scope, action: "delete_search", expectedVersion: search.version, sourceEventId: "delete-review-fields", traceId: mode, now: "2026-08-03T12:00:00.000Z", expiresAt: "2026-08-03T12:15:00.000Z" });
        await confirmHomesSearchAction(db, { ...scope, action: "delete_search", token: review.token, confirmationEventId: "delete-fields", traceId: mode, now: "2026-08-03T12:01:00.000Z" });
      } else await deleteHomesParticipantData(db, { tenantId: scope.tenantId, participantId: scope.participantId, actorId: phone, sourceEventId: "delete-participant-fields", traceId: mode, authority: await homesErasureAuthority(db, scope.tenantId, scope.participantId) });
      assert.deepEqual(await db.queryOne("SELECT max_upfront_minor_units, unresolved_budget_minor_units FROM homes_search_subscriptions WHERE id = $1", [search.id]), { max_upfront_minor_units: null, unresolved_budget_minor_units: null });
    }
  } finally { await db.close(); }
});
