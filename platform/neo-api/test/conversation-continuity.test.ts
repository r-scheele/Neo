import "./support/block-network";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { propertyWatch, reviewHomeFocus } from "../../../whatsapp/neo-commerce/src/property-watch";
import { loadTurnContext, recordTurnOutcome, referenceableReminder, resolveTurnTarget } from "../../../whatsapp/neo-commerce/src/turn-continuity";
import {
  boundContinuity, recordBoundOutcome, resolveBoundTarget, type TurnCandidate, type TurnGoal,
} from "../src/shared/conversation-continuity";
import { openDatabase, runMigrations, testPostgresDatabaseUrl } from "../src/shared/db";
import { saveChatDraft } from "../src/commerce/chat-item-draft";
import { createMerchant, createStore } from "../src/commerce/commerce";
import { createProduct, createProductVariant, publishProduct, publishedCatalogueVariant } from "../src/commerce/catalog";
import { canonicalEntryFromVerifiedRoute, resolveCanonicalParticipant } from "../src/shared/identity";
import { cancelReminder, createReminder, listReminders } from "../src/neo-core/reminders";
import { insertFixtureHomesParticipant, insertFixtureUser } from "./canonical-participant-fixture";
import { alertRoute } from "./neo-demand-receipt-fixture";
import { homeReading } from "./support/home-reading";

const binding = { sessionId: "chat", actorUserId: "person", tenantId: "tenant", routeId: "route", now: "2027-01-01T10:00:00Z" };
const home = { kind: "home_search", id: "home", revision: 1, label: "Apartment in Karsana", state: "saved", updatedAt: "2026-12-31T10:00:00Z" } satisfies TurnCandidate;
const reminder = { kind: "reminder", id: "reminder", revision: 4, label: "Call Mum", state: "scheduled" } satisfies TurnCandidate;
const listing = { kind: "listing", id: "listing", revision: 3, label: "iPhone 13", state: "draft" } satisfies TurnCandidate;
const shoes = ["Black shoes", "Canvas shoes", "Trail shoes"].map((label, index): TurnCandidate =>
  ({ kind: "product_variant", id: "shoe-" + index, revision: 1, label, state: "available" }));
const candidates = [home, reminder, listing, ...shoes];
const saved = recordBoundOutcome(binding, undefined, { capability: "housing", outcome: "shown", target: home, messageId: "home-card" });
const results = recordBoundOutcome(binding, saved, { capability: "shopping", outcome: "shown", targets: shoes, messageId: "photo-results" });
const switched = recordBoundOutcome(binding, results, { capability: "selling", outcome: "switched", target: listing });
const target = ({ kind, id, revision }: TurnCandidate) => ({ status: "resolved", target: { kind, id, revision } });

test("a sending reminder can be selected for cancellation but not pause", () => {
  assert.equal(referenceableReminder("sending", "cancel"), true);
  assert.equal(referenceableReminder("sending", "pause"), false);
});

test("a saved focus survives an unrelated conversation and the serialization boundary", () => {
  const later = { ...binding, now: "2027-01-01T10:52:00Z" };
  const state = recordBoundOutcome(later, JSON.parse(JSON.stringify(saved)), { capability: "chat", outcome: "unrelated" });
  assert.deepEqual(resolveBoundTarget({ goal: { operation: "continue", reference: { type: "focus" } }, state, candidates }), target(home));
});

test("quoting the search skips current focus and still requires the domain to enable alerts", () => {
  const goal = { operation: "revise", reference: { type: "quoted" } } satisfies TurnGoal;
  assert.deepEqual(resolveBoundTarget({ goal, state: switched, candidates, quotedMessageId: "home-card" }), target(home));
  assert.deepEqual(resolveBoundTarget({ goal, state: switched, candidates, quotedMessageId: "outside" }), { status: "stale" });
});

test("resume and cancellation select only the named activity; ambiguity needs a choice", () => {
  const resume = { operation: "resume", reference: { type: "named", kind: "reminder", hint: "CALL mum" } } satisfies TurnGoal;
  assert.deepEqual(resolveBoundTarget({ goal: resume, state: switched, candidates }), target(reminder));
  const cancel = { operation: "cancel", reference: { type: "none", kind: "reminder" } } satisfies TurnGoal;
  assert.deepEqual(resolveBoundTarget({ goal: cancel, state: switched, candidates }), target(reminder));
  const another = { ...reminder, id: "other", label: "Walk home" };
  assert.deepEqual(resolveBoundTarget({ goal: cancel, state: switched, candidates: [...candidates, another] }),
    { status: "ambiguous", options: ["Call Mum", "Walk home"] });
});

test("stale selected control never substitutes the same or another record", () => {
  const goal = { operation: "cancel", reference: { type: "selected", target: { ...reminder, revision: 3 } } } satisfies TurnGoal;
  assert.deepEqual(resolveBoundTarget({ goal, state: switched, candidates }), { status: "stale" });
});

test("a cart action with no compatible focus cannot choose an unrelated activity", () => {
  const goal = { operation: "revise", reference: { type: "focus", kind: "product_variant" } } satisfies TurnGoal;
  assert.deepEqual(resolveBoundTarget({ goal, state: saved, candidates }), { status: "stale" });
  assert.deepEqual(resolveBoundTarget({ goal: { ...goal, reference: { type: "none", kind: "product_variant" } },
    state: results, candidates: [shoes[2]!] }), { status: "none" });
});

test("a quoted record and an explicit name must agree before choosing a task", () => {
  const goal = { operation: "cancel", reference: { type: "named", hint: "Call Mum" } } satisfies TurnGoal;
  assert.deepEqual(resolveBoundTarget({ goal, state: switched, candidates, quotedMessageId: "home-card" }), { status: "stale" });
  assert.deepEqual(resolveBoundTarget({ goal: { ...goal, reference: { type: "named", kind: "home_search", hint: "Karsana" } },
    state: switched, candidates, quotedMessageId: "home-card" }), target(home));
});

test("an undated reminder cannot be silently rejected in favour of a dated home search", () => {
  const goal = { operation: "cancel", reference: { type: "recent",
    from: "2026-12-31T00:00:00Z", to: "2027-01-01T00:00:00Z" } } satisfies TurnGoal;
  assert.deepEqual(resolveBoundTarget({ goal, state: saved, candidates: [home, reminder] }),
    { status: "ambiguous", options: ["Apartment in Karsana", "Call Mum"] });
});

test("ordinal in a quoted photo result uses original order after changing topics", () => {
  const goal = { operation: "show", reference: { type: "ordinal", ordinal: 2 } } satisfies TurnGoal;
  const input = { goal, state: switched, candidates, quotedMessageId: "photo-results" };
  assert.deepEqual(resolveBoundTarget(input), target(shoes[1]!));
  assert.deepEqual(resolveBoundTarget({ ...input, candidates: candidates.filter(value => value !== shoes[1]) }), { status: "stale" });
  const afterClose = recordBoundOutcome(binding, results, { capability: "shopping", outcome: "closed", target: shoes[0] });
  assert.deepEqual(resolveBoundTarget({ goal, state: afterClose, candidates: candidates.filter(value => value !== shoes[0]) }),
    target(shoes[1]!));
});

test("return to a saved search from yesterday and reject state copied to another owner, tenant, route or session", () => {
  const goal = { operation: "continue", reference: { type: "recent", kind: "home_search",
    from: "2026-12-30T23:00:00Z", to: "2026-12-31T23:00:00Z" } } satisfies TurnGoal;
  assert.deepEqual(resolveBoundTarget({ goal, state: switched, candidates }), target(home));
  for (const key of ["sessionId", "actorUserId", "tenantId", "routeId"] as const) {
    const state = boundContinuity({ ...binding, [key]: "different" }, switched);
    assert.equal(state.focus, undefined);
    assert.deepEqual(state.recent, []);
  }
  assert.deepEqual(boundContinuity({ ...binding, now: "2027-01-04T10:00:00Z" }, switched).recent, []);
});

test("after a same-id replacement, an old rental quote and yesterday's rental both go stale", () => {
  const yesterday = "2026-12-31T10:00:00Z";
  const old = recordBoundOutcome({ ...binding, now: yesterday }, undefined,
    { capability: "housing", outcome: "shown", target: home, messageId: "old-home-card" });
  const state = recordBoundOutcome(binding, old, { capability: "selling", outcome: "switched", target: listing });
  const changed = { ...home, label: "Apartment in Jabi", revision: 2, updatedAt: binding.now };
  const earlier = { operation: "continue", reference: { type: "recent", kind: "home_search",
    from: "2026-12-30T23:00:00Z", to: "2026-12-31T23:00:00Z" } } satisfies TurnGoal;
  assert.deepEqual(resolveBoundTarget({ goal: earlier, state, candidates: [home, listing] }), target(home));
  assert.deepEqual(resolveBoundTarget({ goal: earlier, state, candidates: [changed, listing] }), { status: "stale" });
  assert.deepEqual(resolveBoundTarget({ goal: { operation: "continue", reference: { type: "quoted" } },
    state, candidates: [changed, listing], quotedMessageId: "old-home-card" }), { status: "stale" });
});

test("yesterday's rental resolves to the latest revision shown that day", () => {
  const first = recordBoundOutcome({ ...binding, now: "2026-12-31T10:00:00Z" }, undefined,
    { capability: "housing", outcome: "shown", target: home, messageId: "first-home-card" });
  const changed = { ...home, revision: 2, updatedAt: "2026-12-31T11:00:00Z" };
  const latest = recordBoundOutcome({ ...binding, now: changed.updatedAt }, first,
    { capability: "housing", outcome: "changed", target: changed, messageId: "updated-home-card" });
  const state = recordBoundOutcome(binding, latest, { capability: "selling", outcome: "switched", target: listing });
  const earlier = { operation: "continue", reference: { type: "recent", kind: "home_search",
    from: "2026-12-30T23:00:00Z", to: "2026-12-31T23:00:00Z" } } satisfies TurnGoal;
  assert.deepEqual(resolveBoundTarget({ goal: earlier, state, candidates: [changed, listing] }), target(changed));
  assert.deepEqual(resolveBoundTarget({ goal: { operation: "continue", reference: { type: "quoted" } },
    state, candidates: [changed, listing], quotedMessageId: "first-home-card" }), { status: "stale" });
});

test("saved searches and reminders are resolved and rechecked against PostgreSQL ownership and versions", async t => {
  const db = openDatabase(testPostgresDatabaseUrl(), { schema: "neo_test_" + randomUUID().replaceAll("-", ""), dropSchemaOnClose: true });
  t.after(() => db.close());
  await runMigrations(db);
  const phone = "+2348000000401";
  const other = "+2348000000402";
  await insertFixtureUser(db, "person", phone);
  await insertFixtureUser(db, "other", other);
  const homesTenantId = "neo-homes";
  const now = new Date().toISOString();
  const unknown = "+2348000000403";
  const unknownContext = canonicalEntryFromVerifiedRoute(alertRoute, unknown)!;
  assert.equal(await loadTurnContext(db, { context: unknownContext, now }), undefined);
  assert.equal(await db.queryOne("SELECT 1 FROM users WHERE phone_number=$1", [unknown]), undefined);
  const normal = await resolveCanonicalParticipant(db, unknownContext);
  assert.ok(normal?.userId);
  const homeContext = canonicalEntryFromVerifiedRoute({ ...alertRoute, domain: "homes", tenantId: homesTenantId }, unknown)!;
  await insertFixtureHomesParticipant(db, "unlinked", unknown);
  assert.equal(await resolveCanonicalParticipant(db, homeContext, { existingOnly: true }), undefined);
  assert.equal((await db.queryOne<{ user_id: string | null }>("SELECT user_id FROM homes_participants WHERE id='unlinked'"))?.user_id, null);
  assert.equal((await resolveCanonicalParticipant(db, homeContext))?.participantId, "unlinked");
  assert.equal((await resolveCanonicalParticipant(db, homeContext, { existingOnly: true }))?.userId, normal.userId);
  const wrongTenant = canonicalEntryFromVerifiedRoute({ ...alertRoute, tenantId: "outside" }, unknown)!;
  assert.equal(await resolveCanonicalParticipant(db, wrongTenant, { existingOnly: true }), undefined);
  await db.execute("UPDATE users SET identity_state='erased' WHERE id=$1", [normal.userId]);
  assert.equal(await loadTurnContext(db, { context: unknownContext, now }), undefined);
  const firstTurn = await db.transaction(tx => propertyWatch(tx, {
    tenantId: alertRoute.tenantId, routeId: alertRoute.routeId, homesBrowseTenantId: homesTenantId,
    userId: "person", eventId: randomUUID(), now, text: "I’m looking for a one-bedroom apartment in Karsana under ₦3 million per year.",
    ...homeReading("I’m looking for a one-bedroom apartment in Karsana under ₦3 million per year."),
  }));
  assert.match(firstTurn?.body ?? "", /saved your search/i);
  await db.execute(`INSERT INTO chat_sessions(id,channel,user_id,phone_number,role_context,state,started_at,last_message_at,conversation_identity)
    VALUES ('chat','whatsapp','person',$1,'unknown','new',$2,$2,$3)`, [phone, now, `whatsapp:${alertRoute.routeId}:${phone}`]);
  const context = canonicalEntryFromVerifiedRoute(alertRoute, phone)!;
  const scope = { context, chatSessionId: "chat", actorUserId: "person", homesTenantId, now };
  const reminderActor = { context, routeId: context.routeId, now };
  const savedReminder = await createReminder(db, reminderActor, { requestId: randomUUID(), text: "Call Mum on +2348000000491",
    when: { kind: "once", at: new Date(Date.parse(now) + 120_000).toISOString() } });
  const draft = await saveChatDraft(db, context, "person", { creationKey: randomUUID(), fields: { name: "iPhone 13" } });
  const published = await saveChatDraft(db, context, "person", { creationKey: randomUUID(), fields: { name: "Desk fan" } });
  await db.execute(`UPDATE neo_personal_items SET state='published', version=version+1, web_facts=facts, expires_at=$2 WHERE reference=$1`,
    [published.reference, new Date(Date.parse(now) + 3 * 86_400_000).toISOString()]);
  const listingControl: TurnGoal = { operation: "show", reference: { type: "selected",
    target: { kind: "listing", id: draft.reference, revision: draft.version } } };
  assert.deepEqual(await resolveTurnTarget(db, scope, listingControl),
    { status: "resolved", target: { kind: "listing", id: draft.reference, revision: draft.version } });
  assert.equal((await resolveTurnTarget(db, scope, { operation: "cancel", reference: { type: "none", kind: "listing" } })).status, "ambiguous");
  assert.deepEqual(await resolveTurnTarget(db, scope, { operation: "pause", reference: { type: "selected",
    target: { kind: "listing", id: published.reference, revision: published.version } } }), { status: "stale" });
  const prompt = await loadTurnContext(db, scope);
  assert.match(JSON.stringify(prompt), /Karsana.*Reminder/);
  assert.doesNotMatch(JSON.stringify(prompt), /Call Mum|2348000000491/);
  assert.deepEqual(await loadTurnContext(db, { ...scope, context: canonicalEntryFromVerifiedRoute(alertRoute, other)! }), undefined);
  assert.deepEqual(await loadTurnContext(db, { ...scope, context: canonicalEntryFromVerifiedRoute({ ...alertRoute, routeId: "other" }, phone)! }), undefined);

  const search = await resolveTurnTarget(db, scope, { operation: "show", reference: { type: "named", kind: "home_search", hint: "Karsana" } });
  assert.equal(search.status, "resolved");
  if (search.status !== "resolved") return;
  const state = recordTurnOutcome(scope, undefined, { capability: "housing", outcome: "shown", target: search.target, messageId: "search-card" });
  await db.execute("UPDATE chat_sessions SET metadata_json=$1 WHERE id='chat'", [JSON.stringify(state)]);
  const row = await db.queryOne<{ metadata_json: string }>("SELECT metadata_json FROM chat_sessions WHERE id='chat'");
  const stored = { ...scope, state: JSON.parse(row!.metadata_json), quotedMessageId: "search-card" };
  assert.deepEqual(await resolveTurnTarget(db, stored, { operation: "continue", reference: { type: "quoted" } }), search);
  await db.execute(`UPDATE homes_participants SET user_id='person' WHERE id=(
    SELECT participant_id FROM homes_search_subscriptions WHERE id=$1)`, [search.target.id]);
  await db.execute(`INSERT INTO homes_search_subscriptions
    (id,tenant_id,participant_id,conversation_identity,source_route_id,source_event_id,status,
      apartment_type,area_label,created_at,updated_at)
    SELECT 'app-search',tenant_id,participant_id,'app-search','homes-primary','app-request','draft',
      apartment_type,'Gwarinpa',$2,$2 FROM homes_search_subscriptions WHERE id=$1`, [search.target.id, now]);
  assert.deepEqual(await resolveTurnTarget(db, scope,
    { operation: "continue", reference: { type: "named", kind: "home_search", hint: "Gwarinpa" } }), { status: "none" });
  assert.equal((await resolveTurnTarget(db, scope,
    { operation: "continue", reference: { type: "none", kind: "home_search" } })).status, "ambiguous");
  assert.deepEqual(await resolveTurnTarget(db, stored, { operation: "continue", reference: { type: "quoted" } }), search);

  const tomorrow = new Date(Date.parse(now) + 26 * 3_600_000).toISOString();
  await db.execute(`INSERT INTO homes_search_subscriptions
    (id,tenant_id,participant_id,conversation_identity,source_route_id,source_event_id,status,
      apartment_type,area_label,commerce_watch_step,created_at,updated_at)
    SELECT 'other-search',tenant_id,participant_id,conversation_identity,source_route_id,'other-request','paused',
      apartment_type,'Wuse','watching',$2,$2 FROM homes_search_subscriptions WHERE id=$1`, [search.target.id, tomorrow]);
  const since = new Date(Date.parse(now) - 1000).toISOString();
  const until = new Date(Date.parse(now) + 1000).toISOString();
  const nextDay = await resolveTurnTarget(db, { ...scope, now: tomorrow, state: stored.state }, {
    operation: "continue", reference: { type: "recent", kind: "home_search", from: since, to: until },
  });
  assert.deepEqual(nextDay, search);
  const merchant = await createMerchant(db, { ownerUserId: "other", businessName: "Fixture Footwear", category: "general",
    whatsappNumber: other, status: "active" });
  const store = await createStore(db, { merchantId: merchant.id, name: "Fixture Footwear", slug: "fixture-footwear", status: "active" });
  const product = await createProduct(db, { storeId: store.id, title: "Canvas sneakers", category: "general", basePrice: 812_000 });
  const variant = await createProductVariant(db, { productId: product.id, sku: "SNEAKERS-42", name: "Size 42", price: 812_000, initialStock: 1 });
  await publishProduct(db, product.id);
  const catalogue = await publishedCatalogueVariant(db, variant.id, tomorrow);
  assert.ok(catalogue);
  const productTarget = { kind: "product_variant" as const, id: variant.id, revision: catalogue.variant.updatedAt };
  const purchased = recordTurnOutcome(scope, stored.state, { capability: "shopping", outcome: "shown", target: productTarget });
  const focusedHome = recordTurnOutcome({ ...scope, now: tomorrow }, purchased, { capability: "housing", outcome: "switched", target: search.target });
  assert.deepEqual(await resolveTurnTarget(db, { ...scope, now: tomorrow, state: focusedHome },
    { operation: "continue", reference: { type: "recent", kind: "product_variant", from: since, to: until } }),
  { status: "resolved", target: productTarget });
  const watch = { ...alertRoute, userId: "person", phone, homesBrowseTenantId: homesTenantId, now: tomorrow,
    focus: { sessionId: "chat" } };
  const rental = { id: search.target.id, version: Number(search.target.revision), check: true };
  assert.match((await reviewHomeFocus(db, watch, "resume_home", false, rental)).body, /Karsana/);
  assert.match((await reviewHomeFocus(db, watch, "resume_home", false)).body, /Which home search/);
  assert.match((await reviewHomeFocus(db, watch, "resume_home", false, { ...rental, version: rental.version + 1 })).body, /Which home search/);
  assert.match((await reviewHomeFocus(db, { ...watch, userId: "other", phone: other }, "resume_home", false, rental)).body, /Which home search/);
  assert.match((await reviewHomeFocus(db, watch, "request_home_alert", true, rental)).body, /Which home search/);

  const goal = { operation: "cancel", reference: { type: "none", kind: "reminder" } } satisfies TurnGoal;
  const cancel = await resolveTurnTarget(db, scope, goal);
  assert.deepEqual(cancel, { status: "resolved", target: { kind: "reminder", id: savedReminder.id, revision: savedReminder.version } });
  await cancelReminder(db, reminderActor, { reminderId: savedReminder.id, expectedVersion: savedReminder.version, requestId: randomUUID() });
  assert.equal((await listReminders(db, reminderActor))[0]?.state, "cancelled");
  assert.deepEqual(await resolveTurnTarget(db, stored, { operation: "continue", reference: { type: "quoted" } }), search);
  assert.equal((await resolveTurnTarget(db, scope, listingControl)).status, "resolved");
  if (cancel.status === "resolved") {
    assert.deepEqual(await resolveTurnTarget(db, scope, { operation: "cancel", reference: { type: "selected", target: cancel.target } }),
      { status: "stale" });
  }
  await db.execute("UPDATE homes_search_subscriptions SET version=version+1, area_label='Jabi', updated_at=$2 WHERE id=$1",
    [search.target.id, tomorrow]);
  assert.deepEqual(await resolveTurnTarget(db, { ...stored, now: tomorrow },
    { operation: "continue", reference: { type: "quoted" } }), { status: "stale" });
  assert.deepEqual(await resolveTurnTarget(db, { ...scope, now: tomorrow, state: stored.state }, {
    operation: "continue", reference: { type: "recent", kind: "home_search", from: since, to: until },
  }), { status: "stale" });
  assert.match((await reviewHomeFocus(db, watch, "resume_home", false, rental)).body, /Which home search/);
});
