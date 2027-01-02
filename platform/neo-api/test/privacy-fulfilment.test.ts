import "./support/block-network";
import assert from "node:assert/strict";
import { homeReading } from "./support/home-reading";
import { mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { ingestWhatsAppWebhook } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { createUser, getUser } from "../src/commerce/commerce";
import { createDemandRequest, openDemandReview } from "../src/neo-core/demand-requests";
import { createNeoTask } from "../src/neo-core/tasks";
import { canonicalEntryFromVerifiedRoute, withCanonicalParticipantLock } from "../src/shared/identity";
import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { confirmationWebHandoffStore } from "../src/shared/platform/web-handoff-store";
import { issueScopedWebHandoff } from "../src/shared/presentation/web-handoff";
import { claimNextOutboxCommand, completeOutboxCommand, enqueueOutboxCommand, failOutboxCommand, ProviderResponseError, receiveInboxEvent, replayOutboxCommand, TransientProviderError } from "../src/shared/durable-queue";
import { createRuntimeWorkerHandlers } from "../src/shared/provider-runtime";
import { evaluateOutcomeReleaseThresholds, loadOutcomeFunnelReport } from "../src/shared/outcome-funnels";
import {
  applyPrivacyLegalHold,
  createPrivacyDeletionRequest,
  getPrivacyRequest,
  privacyRequestsForReview,
  privacyFulfilmentRegistry,
  privacyFulfilmentTasksForRequest,
  recordPrivacyProviderFulfilmentEvidence,
  releasePrivacyLegalHold,
  reviewPrivacyRequest,
} from "../src/shared/privacy";
import { SEARCH_ACTIONS } from "../src/homes/homes-searches";
import { HOMES_CHAT_QUESTIONS } from "../src/shared/privacy-fulfilment";
import { createPrivateUpload, findPrivateUpload, type UploadStorage } from "../src/shared/uploads";
import { createMockWhatsAppSignature } from "../src/shared/whatsapp-provider";

/** A home request as the chat hands it over: the words and what the planner read in them. */
const typed = (text: string) => ({ text, ...homeReading(text) });

test("privacy review loads the same latest assessments as individual reads in one query", async (t) => {
  await withPrivacyDb(async (db) => {
    const query = t.mock.method(db, "query");
    assert.deepEqual(await privacyRequestsForReview(db), []);
    assert.equal(query.mock.callCount(), 1);

    const buyer = await createUser(db, { phoneNumber: "+2348011100001", roles: ["buyer"] });
    await db.execute(
      `INSERT INTO privacy_requests (id, user_id, phone_number, request_type, status, confirmation_code, requested_at)
       VALUES ('a', $1, $2, 'deletion', 'completed', 'first', '2026-01-01'),
              ('b', $1, $2, 'deletion', 'pending', 'second', '2026-01-02'),
              ('c', $1, $2, 'deletion', 'rejected', 'third', '2026-01-01')`,
      [buyer.id, buyer.phoneNumber],
    );
    await db.execute(
      `INSERT INTO privacy_fulfilment_assessments (id, privacy_request_id, plan_version, outcome, category_results_json, assessed_at)
       VALUES ('z', 'a', 'v1', 'blocked', '[]', '2026-01-01'),
              ('x', 'a', 'v2', 'blocked', '[]', '2026-01-02'),
              ('y', 'a', 'v3', 'complete', '[{"category":"identity_profile"}]', '2026-01-02'),
              ('w', 'c', 'v1', 'review_required', '[]', '2026-01-03')`,
    );
    const expected = await Promise.all(["b", "a", "c"].map((id) => getPrivacyRequest(db, id)));
    assert.equal(expected[1].fulfilmentAssessment?.id, "y");
    query.mock.resetCalls();
    assert.deepEqual(await privacyRequestsForReview(db), expected);
    assert.equal(query.mock.callCount(), 1);
  });
});

test("privacy fulfilment registry covers every required category with versioned handlers", () => {
  assert.deepEqual(
    privacyFulfilmentRegistry.map((handler) => handler.category),
    [
      "identity_profile",
      "conversation_records",
      "private_uploads",
      "commerce_records",
      "provider_records",
      "retention_preferences",
    ],
  );
  assert.equal(new Set(privacyFulfilmentRegistry.map((handler) => handler.category)).size, privacyFulfilmentRegistry.length);
  assert.ok(privacyFulfilmentRegistry.every((handler) => /^neo-privacy-[a-z-]+-v\d+$/.test(handler.handlerVersion)));
  assert.ok(privacyFulfilmentRegistry.every((handler) =>
    ["inventory", "plan", "execute", "postcondition"].every(
      (method) => typeof handler[method as keyof typeof handler] === "function",
    ),
  ));
});

test("proof enforcement cannot be disabled and destructive execution has a separate kill switch", async () => {
  await withPrivacyDb(async (db) => {
    const buyer = await createUser(db, { phoneNumber: "+2348011100001", roles: ["buyer"], name: "Kill Switch Buyer" });
    await seedConversation(db, buyer.id, buyer.phoneNumber, "kill-switch");
    const opened = await createPrivacyDeletionRequest(db, { userId: buyer.id, phoneNumber: buyer.phoneNumber });

    const reviewed = await reviewPrivacyRequest(db, {
      actor: { actorType: "admin", actorId: (await createAdmin(db, "1")).id },
      requestId: opened.request.id,
      status: "completed",
      notes: "Evaluate without destructive execution.",
      enforceFulfilmentProof: false,
      executionEnabled: false,
    });

    assert.equal(reviewed.status, "fulfilment_blocked");
    assert.equal((await getUser(db, buyer.id)).phoneNumber, buyer.phoneNumber);
    assert.ok(await db.queryOne("SELECT id FROM chat_sessions WHERE user_id = $1", [buyer.id]));
    assert.ok((await privacyFulfilmentTasksForRequest(db, opened.request.id)).some((task) => task.status === "blocked"));
  });
});

test("deletion reaches a WhatsApp home search through who started it, never through the number alone", async () => {
  await withPrivacyDb(async (db) => {
    const { propertyWatch } = await import("../../../whatsapp/neo-commerce/src/property-watch");
    const admin = await createAdmin(db, "3");
    const saved = (id: string) => db.queryOne<{ area: string | null; phone: string }>(`SELECT s.area_label AS area, p.canonical_phone AS phone
      FROM homes_search_subscriptions s JOIN homes_participants p ON p.id=s.participant_id WHERE s.id=$1`, [id]);
    for (const [state, number, erased] of [["linked", "+2348011100011", true], ["not linked", "+2348011100012", true], ["someone else's", "+2348011100013", false]] as const) {
      let user = await createUser(db, { phoneNumber: number, roles: ["buyer"], name: state });
      await propertyWatch(db, { tenantId: "neo", homesBrowseTenantId: "neo-homes", routeId: "commerce-primary", userId: user.id, eventId: "search-" + number,
        now: "2026-07-28T00:00:00.000Z", ...typed("I’m looking for a two bedroom flat in Lekki. My budget is 900k per year.") });
      const search = (await db.queryOne<{ id: string }>("SELECT s.id FROM homes_search_subscriptions s JOIN homes_participants p ON p.id=s.participant_id WHERE p.canonical_phone=$1", [number]))!.id;
      if (state === "linked") await db.execute("UPDATE homes_participants SET user_id=$1 WHERE canonical_phone=$2", [user.id, number]);
      // The number had another holder before, who started this search.
      if (state === "someone else's") {
        await db.execute("UPDATE users SET phone_number='+2348011100014' WHERE id=$1", [user.id]);
        user = await createUser(db, { phoneNumber: number, roles: ["buyer"], name: "New holder" });
      }
      const { request } = await createPrivacyDeletionRequest(db, { userId: user.id, phoneNumber: number });
      const done = await reviewPrivacyRequest(db, { actor: { actorType: "admin", actorId: admin.id }, requestId: request.id, status: "completed",
        notes: "Delete the account.", executionEnabled: true, uploadStorage: memoryStorage() });
      assert.equal(done.status, "completed", state);
      const left = await saved(search);
      assert.deepEqual([left?.area, left?.phone === number], erased ? [null, false] : ["Lekki", true], state);
    }
    const person = (phoneNumber: string, name: string) => createUser(db, { phoneNumber, roles: ["buyer"], name });
    const review = (requestId: string) => reviewPrivacyRequest(db, { actor: { actorType: "admin", actorId: admin.id }, requestId, status: "completed",
      notes: "Delete the account.", executionEnabled: true, uploadStorage: memoryStorage() });
    const identity = async (requestId: string) => (await privacyFulfilmentTasksForRequest(db, requestId)).find(({ category }) => category === "identity_profile")!;
    const search = async (userId: string, area: string, homes = "neo-homes") => {
      await propertyWatch(db, { tenantId: "neo", homesBrowseTenantId: homes, routeId: "commerce-primary", userId, eventId: [homes, userId].join("-"),
        now: "2026-07-28T00:00:00.000Z", ...typed(`I’m looking for a two bedroom flat in ${area}. My budget is 900k per year.`) });
    };
    const remove = async (user: { id: string; phoneNumber: string }) => {
      const { request } = await createPrivacyDeletionRequest(db, { userId: user.id, phoneNumber: user.phoneNumber });
      return async () => (await review(request.id)).status;
    };
    const areas = async (number: string) => (await db.query<{ area: string }>(`SELECT s.area_label AS area FROM homes_search_subscriptions s
      JOIN homes_participants p ON p.id=s.participant_id WHERE p.canonical_phone=$1 ORDER BY 1`, [number])).map(row => row.area);
    // One search in each of two Homes catalogues. Both go in one run, with both dispatch gates held before the participant lock.
    const both = await person("+2348011100015", "Two catalogues");
    for (const homes of ["neo-homes", "second-homes"]) await search(both.id, "Lekki", homes);
    const removeBoth = await remove(both), taken: string[] = [], tryLock = db.tryWithAdvisoryLock!.bind(db), lock = db.withAdvisoryLock.bind(db);
    db.tryWithAdvisoryLock = (key, action) => { taken.push(key.split(":").slice(0, 2).join(":")); return tryLock(key, action); };
    db.withAdvisoryLock = (key, action) => { taken.push(key.split(":")[0]!); return lock(key, action); };
    assert.equal(await removeBoth(), "completed");
    Object.assign(db, { tryWithAdvisoryLock: tryLock, withAdvisoryLock: lock });
    assert.deepEqual(taken.slice(0, 3), ["homes-capability-dispatch:neo-homes", "homes-capability-dispatch:second-homes", "privacy-request"]);
    assert.deepEqual(await areas(both.phoneNumber), []);
    // Two accounts searched under one number, one after the other. Neither deletion takes the other's search, whoever the participant is
    // linked to. Each stops with a reason before the account loses its number, and finishes once staff have separated the two.
    for (const [index, link] of (["nobody", "first", "second"] as const).entries()) {
      const moved = "+234801110002" + index, own = "+234801110003" + index, first = await person(moved, "First " + link);
      await search(first.id, "Lekki");
      await db.execute("UPDATE users SET phone_number=$2 WHERE id=$1", [first.id, own]);
      const second = await person(moved, "Second " + link);
      await search(second.id, "Yaba");
      const shared = (await db.queryOne<{ id: string }>("SELECT id FROM homes_participants WHERE canonical_phone=$1", [moved]))!.id;
      if (link !== "nobody") await db.execute("UPDATE homes_participants SET user_id=$1 WHERE id=$2", [link === "first" ? first.id : second.id, shared]);
      assert.deepEqual(await areas(moved), ["Lekki", "Yaba"]);
      // This one is only theirs. It waits while the shared participant holds the account's one link, and goes in the run that finishes.
      await search(first.id, "Ikoyi", "second-homes");
      const runs = [await remove(second), await remove({ ...first, phoneNumber: own })];
      for (const run of runs) assert.equal(await run(), "fulfilment_blocked", link);
      assert.deepEqual([await areas(moved), (await getUser(db, first.id)).phoneNumber, (await getUser(db, second.id)).phoneNumber], [["Lekki", "Yaba"], own, moved], link);
      assert.deepEqual(await areas(own), link === "first" ? ["Ikoyi"] : [], link);
      const reasons = await db.query<{ reason_code: string; evidence_json: string }>("SELECT reason_code, evidence_json FROM privacy_fulfilment_tasks WHERE category='identity_profile' AND status='blocked'");
      assert.deepEqual(reasons.map(row => [row.reason_code, JSON.parse(row.evidence_json).homesParticipantIds]), [["homes_participant_shared", [shared]], ["homes_participant_shared", [shared]]], link);
      await db.execute("INSERT INTO homes_participants (id, tenant_id, canonical_phone, source_channel, created_at, updated_at) SELECT $1, tenant_id, $2, source_channel, created_at, updated_at FROM homes_participants WHERE id=$3", ["own-" + link, own, shared]);
      await db.execute("UPDATE homes_search_subscriptions SET participant_id=$1 WHERE participant_id=$2 AND area_label='Lekki'", ["own-" + link, shared]);
      if (link === "first") await db.execute("UPDATE homes_participants SET user_id=NULL WHERE id=$1", [shared]);
      assert.equal(await runs[0]!(), "completed", link);
      assert.deepEqual([await areas(moved), await areas(own)], [[], link === "first" ? ["Ikoyi", "Lekki"] : ["Lekki"]], link);
      assert.equal(await runs[1]!(), "completed", link);
      assert.deepEqual(await areas(own), [], link);
    }
    // A search left on a number its owner no longer has may be on someone else's participant by now, so staff look at that one too. A legal
    // hold on the account does not hide it. Nobody else is on this one, so staff link it to the account and run the deletion again.
    const left = "+2348011100019", mover = await person(left, "Moved on");
    await search(mover.id, "Lekki");
    await db.execute("UPDATE users SET phone_number='+2348011100040' WHERE id=$1", [mover.id]);
    const moving = (await createPrivacyDeletionRequest(db, { userId: mover.id, phoneNumber: "+2348011100040" })).request.id;
    assert.equal((await review(moving)).status, "fulfilment_blocked");
    await applyPrivacyLegalHold(db, { actor: { actorType: "admin", actorId: admin.id }, requestId: moving, category: "identity_profile", legalBasis: "court_order",
      scopeReference: (await identity(moving)).subjectReference, notes: "Keep the account record.", expiresAt: new Date(Date.now() + 86_400_000).toISOString() });
    assert.deepEqual([(await review(moving)).status, (await identity(moving)).reasonCode, await areas(left)], ["fulfilment_blocked", "homes_participant_shared", ["Lekki"]]);
    await db.execute("UPDATE homes_participants SET user_id=$1 WHERE canonical_phone=$2", [mover.id, left]);
    assert.deepEqual([(await review(moving)).status, (await identity(moving)).reasonCode, await areas(left)], ["completed", "legal_hold_applied", []]);
    // A deletion completed under an older plan left the search behind: here the participant is out of sight while it runs.
    const reused = "+2348011100018", gone = await person(reused, "Deleted before");
    await search(gone.id, "Lekki");
    const again = await remove(gone), hide = (at: string | null) => db.execute("UPDATE homes_participants SET erased_at=$1 WHERE canonical_phone=$2", [at, reused]);
    await hide("2026-07-28T00:00:00.000Z");
    assert.equal(await again(), "completed");
    await hide(null);
    const proof = async () => {
      const task = (await privacyFulfilmentTasksForRequest(db, (await db.queryOne<{ id: string }>("SELECT id FROM privacy_requests WHERE user_id=$1", [gone.id]))!.id)).find(({ category }) => category === "identity_profile")!;
      return (await privacyFulfilmentRegistry[0]!.postcondition(db, { subject: { requestId: task.requestId, userId: gone.id, phoneNumber: "deleted:" + gone.id }, task, now: "2026-07-28T00:00:00.000Z" })).fulfilled;
    };
    assert.equal(await proof(), false, "the proof sees what is left by itself");
    await db.execute(`UPDATE privacy_fulfilment_tasks SET plan_version='neo-privacy-fulfilment-v1', idempotency_key='v1:' || id WHERE privacy_request_id IN (SELECT id FROM privacy_requests WHERE user_id=$1)`, [gone.id]);
    await db.execute(`INSERT INTO privacy_fulfilment_assessments (id, privacy_request_id, plan_version, outcome, category_results_json, assessed_at)
      SELECT 'older-plan', id, 'neo-privacy-fulfilment-v1', 'complete', '[]', $2 FROM privacy_requests WHERE user_id=$1`, [gone.id, new Date().toISOString()]);
    // Run again after the number was reused, it does not take the next holder's search. The leftover goes with that holder's own deletion.
    const next = await person(reused, "Next holder");
    await search(next.id, "Yaba");
    assert.equal(await again(), "fulfilment_blocked");
    assert.deepEqual(await areas(reused), ["Lekki", "Yaba"]);
    assert.equal(await (await remove(next))(), "completed");
    assert.deepEqual([await areas(reused), await proof()], [[], true]);
    assert.equal(await again(), "completed");
  });
});

test("deletion knows every question the WhatsApp home chat can ask", () => {
  const chat = readFileSync(new URL("../../../whatsapp/neo-commerce/src/property-watch.ts", import.meta.url), "utf8");
  const types = [...chat.matchAll(/defineDomainConfirmationRegistration<"homes", ("\w+"(?: \| "\w+")*)/g)].flatMap(([, names]) => names!.match(/\w+/g)!);
  assert.ok(types.length >= 6 && chat.split("defineDomainConfirmationRegistration<").length - 1 === chat.split('defineDomainConfirmationRegistration<"homes", "').length - 1);
  for (const type of [...types, ...Object.keys(SEARCH_ACTIONS.codecs)]) assert.ok(HOMES_CHAT_QUESTIONS.includes(`'${type}'`), type);
});

test("local privacy handlers converge idempotently and prove every postcondition", async () => {
  await withPrivacyDb(async (db) => {
    const buyer = await createUser(db, { phoneNumber: "+2348011100002", email: "privacy@example.com", roles: ["buyer"], name: "Privacy Buyer", defaultLocation: "Lagos" });
    await seedConversation(db, buyer.id, buyer.phoneNumber, "local-complete", "mock");
    await db.execute(
      `INSERT INTO commerce_demand_ledger_entries (
        id, buyer_id, chat_session_id, raw_request, normalized_query, requirements_json,
        native_supply_available, external_supply_available, outcome, currency, created_at, updated_at
      ) VALUES ($1, $2, $3, 'Find private headphones', 'private headphones', '{}', 0, 0, 'unfulfilled', 'NGN', $4, $4)`,
      ["privacy-demand-local-complete", buyer.id, "privacy-session-local-complete", "2026-07-28T00:00:00.000Z"],
    );
    await db.execute(
      `INSERT INTO waitlist_leads (
        id, raw_phone_number, phone_number, source, consent_text, status, created_at, updated_at
      ) VALUES ($1, $2, $2, 'seller_waitlist', 'Contact me about Neo.', 'joined', $3, $3)`,
      ["privacy-waitlist-local-complete", buyer.phoneNumber, "2026-07-28T00:00:00.000Z"],
    );
    const { propertyWatch } = await import("../../../whatsapp/neo-commerce/src/property-watch");
    const home = { tenantId: "neo", homesBrowseTenantId: "neo-homes", routeId: "commerce-primary", userId: buyer.id, now: "2026-07-28T00:00:00.000Z" };
    await propertyWatch(db, { ...home, eventId: "privacy-property-saved", ...typed("I’m looking for a two bedroom flat in Lekki. My budget is 900k per year.") });
    await propertyWatch(db, { ...home, eventId: "privacy-property-replace", ...typed("I need a three bedroom flat in Ikeja, 2m a year") });
    await propertyWatch(db, { ...home, eventId: "privacy-property-area", text: "Yaba is better for the saved one", homeChange: { item: "saved_home", area: "Yaba" } });
    await propertyWatch(db, { ...home, eventId: "privacy-property", text: "My mum needs a place in Ibadan too", homeChange: { starts: true, area: "Ibadan" } });
    await propertyWatch(db, { ...home, eventId: "privacy-property-which", text: "Surulere, 2.5m", homeChange: { area: "Surulere", rent: 250_000_000 } });
    await propertyWatch(db, { ...home, eventId: "privacy-property-stop", text: "I’ve found a place", homeStop: {} });
    // A rent question from before this release is still erased.
    await db.execute(`INSERT INTO platform_pending_confirmations SELECT (jsonb_populate_record(NULL::platform_pending_confirmations, to_jsonb(c)
      || jsonb_build_object('id', c.id || '-rent', 'action_type', 'change_rent', 'idempotency_key', c.idempotency_key || '-rent'))).*
      FROM platform_pending_confirmations c WHERE c.actor_id=$1 AND c.action_type='change_search'`, [buyer.id]);
    const prompts = () => db.query<{ action_type: string }>("SELECT action_type FROM platform_pending_confirmations WHERE actor_id=$1 AND domain='homes' ORDER BY action_type", [buyer.id]);
    assert.deepEqual((await prompts()).map(row => row.action_type), ["change_rent", "change_search", "property_kind", "replace_search", "stop_home", "which_home"]);
    // The WhatsApp chat does not link the participant. Someone else's search stays.
    const homes = () => db.query<{ phone: string; status: string; area: string | null }>(`SELECT p.canonical_phone AS phone, s.status, s.area_label AS area
      FROM homes_participants p JOIN homes_search_subscriptions s ON s.participant_id=p.id ORDER BY s.created_at, s.id`);
    const other = await createUser(db, { phoneNumber: "+2348011100004", roles: ["buyer"], name: "Other" });
    await propertyWatch(db, { ...home, userId: other.id, now: "2026-07-28T00:00:01.000Z", eventId: "privacy-property-other", ...typed("I’m looking for a two bedroom flat in Wuse. My budget is 900k per year.") });
    assert.deepEqual(await homes(), [{ phone: buyer.phoneNumber, status: "draft", area: "Lekki" }, { phone: other.phoneNumber, status: "draft", area: "Wuse" }]);
    const enrolledFrom = await receiveInboxEvent(db, {
      provider: "meta",
      eventType: "whatsapp_message",
      providerEventId: "privacy-beta-local-complete",
      conversationKey: buyer.phoneNumber,
      payload: { from: buyer.phoneNumber, text: "Join Neo" },
      now: "2026-07-28T00:00:00.000Z",
    });
    await db.execute(
      `INSERT INTO closed_beta_enrollments (
        id, phone_number, source, invite_fingerprint, first_inbox_event_id, status, enrolled_at
      ) VALUES ($1, $2, 'whatsapp_invite_link', $3, $4, 'active', $5)`,
      [
        "privacy-beta-enrollment-local-complete",
        buyer.phoneNumber,
        "privacy-beta-fingerprint",
        enrolledFrom.event.id,
        "2026-07-28T00:00:00.000Z",
      ],
    );
    await db.execute(
      `INSERT INTO addresses (
        id, user_id, label, recipient_name, phone_number, line_1, city, state, country, landmark, latitude, longitude, created_at, updated_at
      ) VALUES ($1, $2, 'Home', 'Privacy Buyer', $3, '1 Private Street', 'Lagos', 'Lagos', 'Nigeria', 'Blue gate', 6.45, 3.39, $4, $5)`,
      ["privacy-address-local-complete", buyer.id, buyer.phoneNumber, "2026-07-28T00:00:00.000Z", "2026-07-28T00:00:00.000Z"],
    );
    const handoffs = confirmationWebHandoffStore(db, "neo");
    for (const actorId of [buyer.id, "another-account"]) {
      await issueScopedWebHandoff({ store: handoffs, claims: handoffClaims(actorId) });
    }
    const neighbour = await createUser(db, { phoneNumber: "+2348011100003", roles: ["buyer"], name: "Neighbour" });
    for (const owner of [buyer.id, neighbour.id]) {
      const { request } = await createDemandRequest(db, owner, { sourceKey: "privacy-wanted", requirements: { product: "PlayStation 5" } });
      // A review left open when deletion starts.
      await openDemandReview(db, owner, { tenantId: "neo", routeBinding: "privacy", action: "confirm", requestId: request.id, expectedVersion: request.version });
    }
    const opened = await createPrivacyDeletionRequest(db, { userId: buyer.id, phoneNumber: buyer.phoneNumber });
    const admin = await createAdmin(db, "2");
    const storage = memoryStorage();
    await createPrivateUpload(db, storage, {
      ownerUserId: buyer.id,
      purpose: "dispute_evidence",
      file: { contentType: "image/png", fileName: "evidence.png", data: minimalPng() },
    });

    const completed = await reviewPrivacyRequest(db, {
      actor: { actorType: "admin", actorId: admin.id },
      requestId: opened.request.id,
      status: "completed",
      notes: "Execute all local handlers.",
      executionEnabled: true,
      uploadStorage: storage,
    });
    const replay = await reviewPrivacyRequest(db, {
      actor: { actorType: "admin", actorId: admin.id },
      requestId: opened.request.id,
      status: "completed",
      notes: "Idempotent completion replay.",
      executionEnabled: true,
      uploadStorage: storage,
    });

    assert.equal(completed.status, "completed", JSON.stringify(await privacyFulfilmentTasksForRequest(db, opened.request.id), null, 2));
    assert.equal(replay.status, "completed");
    assert.equal(completed.fulfilmentAssessment?.outcome, "complete");
    assert.ok(completed.fulfilmentAssessment?.categoryResults.every((result) => result.outcome === "fulfilled"));
    assert.deepEqual(await prompts(), []);
    const [erased, kept] = await homes();
    assert.match(erased!.phone, /^deleted:/);
    assert.deepEqual([erased!.status, erased!.area, kept], ["deleted", null, { phone: other.phoneNumber, status: "draft", area: "Wuse" }]);
    const anonymised = await getUser(db, buyer.id);
    assert.match(anonymised.phoneNumber, /^deleted:/);
    assert.equal(anonymised.email, null);
    assert.equal(anonymised.name, null);
    assert.equal(anonymised.defaultLocation, undefined);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM chat_sessions WHERE user_id = $1 OR phone_number = $2", [buyer.id, buyer.phoneNumber]))?.count, 0);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM private_uploads WHERE owner_user_id = $1", [buyer.id]))?.count, 0);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM commerce_demand_ledger_entries WHERE buyer_id = $1", [buyer.id]))?.count, 0);
    assert.deepEqual((await db.query<{ participant_id: string }>("SELECT participant_id FROM neo_demand_requests")).map((row) => row.participant_id), [neighbour.id]);
    assert.deepEqual((await db.query<{ participant_id: string }>("SELECT participant_id FROM neo_demand_request_sources")).map((row) => row.participant_id), [neighbour.id]);
    assert.deepEqual((await db.query<{ participant_id: string }>("SELECT participant_id FROM neo_demand_reviews")).map((row) => row.participant_id), [neighbour.id]);
    assert.equal(storage.keys().length, 0);
    assert.equal(
      (await db.queryOne<{ count: number }>(
        "SELECT COUNT(*) AS count FROM waitlist_leads WHERE phone_number = $1 OR raw_phone_number = $1",
        [buyer.phoneNumber],
      ))?.count,
      0,
    );
    const lifecycle = await db.query<{
      trace_id: string;
      code: string;
      outcome: string;
      metadata_json: string;
    }>(
      `SELECT trace_id, code, outcome, metadata_json
       FROM platform_lifecycle_events
       WHERE source_type = 'privacy_request' AND source_id = $1
       ORDER BY occurred_at, id`,
      [opened.request.id],
    );
    assert.equal(lifecycle.every((event) => event.trace_id === `privacy:${opened.request.id}`), true);
    assert.equal(lifecycle.some((event) => event.code === "privacy.fulfilment.task.started"), true);
    assert.equal(lifecycle.some((event) =>
      event.code === "privacy.request.user_visible.completed" && event.outcome === "completed"), true);
    assert.equal(lifecycle.some((event) =>
      event.metadata_json.includes(buyer.phoneNumber) || event.metadata_json.includes("Privacy Buyer")), false);
    const subjectAuditLeak = await db.queryOne<{ count: number }>(
      `SELECT COUNT(*) AS count FROM audit_logs
       WHERE actor_id = $1
          OR position($2 in COALESCE(before_snapshot, '')) > 0
          OR position($2 in COALESCE(after_snapshot, '')) > 0`,
      [buyer.id, buyer.phoneNumber],
    );
    assert.equal(subjectAuditLeak?.count, 0);
    assert.equal(
      (await db.queryOne<{ count: number }>(
        "SELECT COUNT(*) AS count FROM closed_beta_enrollments WHERE phone_number = $1",
        [buyer.phoneNumber],
      ))?.count,
      0,
    );
    const redactedRequest = await db.queryOne<{ phone_number: string; confirmation_code: string }>(
      "SELECT phone_number, confirmation_code FROM privacy_requests WHERE id = $1",
      [opened.request.id],
    );
    assert.equal(redactedRequest?.phone_number, `deleted:${opened.request.id}`);
    assert.equal(redactedRequest?.confirmation_code, `deleted:${opened.request.id}`);
    assert.equal(
      (await db.queryOne<{ count: number }>(
        `SELECT COUNT(*) AS count FROM inbox_events
         WHERE conversation_key = $1 OR position($1 in payload_json) > 0
           OR position($1 in COALESCE(result_json, '')) > 0`,
        [buyer.phoneNumber],
      ))?.count,
      0,
    );
    assert.equal(
      (await db.queryOne<{ recipient_name: string; phone_number: string }>("SELECT recipient_name, phone_number FROM addresses WHERE user_id = $1", [buyer.id]))?.recipient_name,
      "Deleted user",
    );
    assert.ok((await privacyFulfilmentTasksForRequest(db, opened.request.id)).every((task) => task.status === "completed"));

    const handoffOwners = async () => (await db.query<{ actor_id: string }>(
      "SELECT actor_id FROM platform_pending_confirmations WHERE domain = 'web-handoff' ORDER BY actor_id",
    )).map((row) => row.actor_id);
    assert.deepEqual(await handoffOwners(), ["another-account"]);
    // A row that survived would leave the identity step unproven.
    const identity = privacyFulfilmentRegistry.find((handler) => handler.category === "identity_profile")!;
    const subject = { userId: buyer.id, requestId: opened.request.id, phoneNumber: buyer.phoneNumber };
    const [task] = await privacyFulfilmentTasksForRequest(db, opened.request.id);
    const proof = () => identity.postcondition(db, { subject, task: task!, now: new Date().toISOString() });
    assert.equal((await proof()).fulfilled, true);
    await db.execute(`INSERT INTO neo_demand_requests (id, participant_id, fingerprint, state, requirements, version, expires_at, created_at, updated_at)
      SELECT 'leftover', $1, fingerprint, state, requirements, version, expires_at, created_at, updated_at FROM neo_demand_requests LIMIT 1`, [buyer.id]);
    assert.equal((await proof()).fulfilled, false, "a surviving request leaves the identity step unproven");
    await db.execute("DELETE FROM neo_demand_requests WHERE id = 'leftover'");
    await issueScopedWebHandoff({ store: handoffs, claims: handoffClaims(buyer.id) });
    assert.equal((await proof()).fulfilled, false);
  });
});

function handoffClaims(actorId: string) {
  const issued = Date.now();
  return {
    actorId, goalId: `goal:${actorId}`, subjectId: `order:${actorId}`, subjectVersion: "paid:1", purpose: "commerce.seller_handoff_point",
    route: "whatsapp.commerce", issuedAt: new Date(issued).toISOString(), expiresAt: new Date(issued + 60_000).toISOString(),
  };
}

test("funnel keeps anonymous stage totals separate after upgrade and live erasure", async () => {
  const db = openTestDatabase();
  const prior = mkdtempSync(join(tmpdir(), "neo-0577-report-before-181-"));
  const from = "2026-07-28T00:00:00.000Z";
  try {
    const migrations = resolve("db/migrations");
    for (const name of readdirSync(migrations).filter((name) => name.endsWith(".sql") && name < "181_")) {
      symlinkSync(join(migrations, name), join(prior, name));
    }
    await runMigrations(db, prior);
    const live = await createUser(db, { phoneNumber: "+2348011100577", roles: ["buyer"] });
    const stages = [
      ["plan", "started", "requested"], ["policy", "completed", "validated"],
      ["tool", "completed", "executed"], ["response", "completed", "user_visible"],
    ];
    const seed = async (marker: string, phone: string) => {
      const { event } = await receiveInboxEvent(db, {
        provider: "mock", eventType: "whatsapp_message", providerEventId: marker,
        conversationKey: phone, payload: {}, now: from,
      });
      for (const [stage, outcome, code] of stages) {
        await db.execute(`INSERT INTO platform_lifecycle_events
          (id, event_key, trace_id, tenant_id, domain, stage, outcome, code, occurred_at, source_type, source_id,
           actor_id, session_id, execution_id, provider, metadata_json)
          VALUES ($1,$2,$3,'neo','commerce',$4,$5,$6,$7,'inbox_event',$8,$9,$9,$9,'mock',$10)`,
        [crypto.randomUUID(), `${marker}:${stage}`, event.traceId, stage, outcome, `conversation.${code}`, from, event.id, marker,
          JSON.stringify({ scenarioId: marker })]);
      }
      return event;
    };
    const oldEvent = await seed("private-old-577", "+2348011100578");
    const liveEvent = await seed("private-live-577", live.phoneNumber);
    const untouched = await seed("control-577", "+2348011100579");
    const report = () => loadOutcomeFunnelReport(db, { from, to: "2026-07-29T00:00:00.000Z", now: "2026-07-28T01:00:00.000Z" });
    assert.equal((await report()).completed, 3);

    const verify = async (count: number, survivingTraces: string[]) => {
      const actual = await report();
      assert.deepEqual(actual.traces.map(({ traceId }) => traceId).sort(), survivingTraces.sort());
      assert.equal(actual.traceCount, survivingTraces.length);
      assert.equal(actual.completed, survivingTraces.length);
      assert.equal(actual.abandoned, 0);
      assert.equal(actual.contractViolations, 0);
      assert.deepEqual(actual.anonymousStageTotals, { plan: count, policy: count, tool: count, response: count });
      assert.deepEqual(evaluateOutcomeReleaseThresholds(actual, {
        minimumCompletionRate: 1, minimumRecoverySuccessRate: 1, maximumInvisibleFailures: 0, maximumContractViolations: 0,
      }), { pass: true, reasons: [] });
      assert.doesNotMatch(JSON.stringify(actual), /erased:|private-old-577/);
      const anonymous = await db.query(`SELECT source_id, actor_id, session_id, execution_id, provider, metadata_json
        FROM platform_lifecycle_events WHERE trace_id LIKE 'erased:%'`);
      assert.deepEqual(anonymous, Array.from({ length: 4 * count }, () => ({
        source_id: null, actor_id: null, session_id: null, execution_id: null, provider: null, metadata_json: "{}",
      })));
      return actual;
    };
    await db.execute("UPDATE inbox_events SET conversation_key = 'deleted:previous-release:' || receipt_order WHERE id = $1", [oldEvent.id]);
    await runMigrations(db);
    await verify(1, [liveEvent.traceId, untouched.traceId]);

    const opened = await createPrivacyDeletionRequest(db, { userId: live.id, phoneNumber: live.phoneNumber });
    const admin = await createAdmin(db, "7");
    const completed = await reviewPrivacyRequest(db, {
      actor: { actorType: "admin", actorId: admin.id }, requestId: opened.request.id, status: "completed",
      notes: "Execute synthetic live erasure.", executionEnabled: true, uploadStorage: memoryStorage(),
    });
    assert.equal(completed.status, "completed");
    assert.doesNotMatch(JSON.stringify(await verify(2, [untouched.traceId])), /private-live-577/);
  } finally {
    await db.close();
    rmSync(prior, { recursive: true, force: true });
  }
});

test("privacy fulfilment resumes safely after an upload-provider failure", async () => {
  await withPrivacyDb(async (db) => {
    const buyer = await createUser(db, { phoneNumber: "+2348011100005", roles: ["buyer"], name: "Retry Buyer" });
    const opened = await createPrivacyDeletionRequest(db, { userId: buyer.id, phoneNumber: buyer.phoneNumber });
    const admin = await createAdmin(db, "5");
    const stableStorage = memoryStorage();
    await createPrivateUpload(db, stableStorage, {
      ownerUserId: buyer.id,
      purpose: "dispute_evidence",
      file: { contentType: "image/png", fileName: "retry.png", data: minimalPng() },
    });
    let fail = true;
    const retryingStorage: UploadStorage = {
      get: stableStorage.get,
      put: stableStorage.put,
      async remove(key) {
        if (fail) {
          fail = false;
          throw new Error("temporary upload provider timeout");
        }
        await stableStorage.remove(key);
      },
    };

    const blocked = await reviewPrivacyRequest(db, {
      actor: { actorType: "admin", actorId: admin.id },
      requestId: opened.request.id,
      status: "completed",
      notes: "First attempt.",
      executionEnabled: true,
      uploadStorage: retryingStorage,
    });
    const completed = await reviewPrivacyRequest(db, {
      actor: { actorType: "admin", actorId: admin.id },
      requestId: opened.request.id,
      status: "completed",
      notes: "Retry after storage recovery.",
      executionEnabled: true,
      uploadStorage: retryingStorage,
    });

    assert.equal(blocked.status, "fulfilment_blocked");
    assert.equal(completed.status, "completed");
    assert.equal(stableStorage.keys().length, 0);
    const uploadTask = (await privacyFulfilmentTasksForRequest(db, opened.request.id)).find((task) => task.category === "private_uploads");
    assert.equal(uploadTask?.status, "completed");
    assert.equal(uploadTask?.attemptCount, 2);
  });
});

for (const held of [false, true]) {
  test(`a deletion that was blocked ${held ? "keeps what a legal hold covers" : "also removes what the person added while it waited"}`, async () => {
    await withPrivacyDb(async (db) => {
      const buyer = await createUser(db, { phoneNumber: "+2348011100007", roles: ["buyer"], name: "Waiting Buyer" });
      const neighbour = await createUser(db, { phoneNumber: "+2348011100008", roles: ["buyer"], name: "Neighbour" });
      const storage = memoryStorage();
      const admin = { actorType: "admin", actorId: (await createAdmin(db, "7")).id } as const;
      const address = (id: string, userId: string, phone: string) => db.execute(
        `INSERT INTO addresses (id, user_id, recipient_name, phone_number, line_1, city, state, country, created_at, updated_at)
         VALUES ($1, $2, 'Private Name', $3, '1 Private Street', 'Lagos', 'Lagos', 'Nigeria', $4, $4)`, [id, userId, phone, "2026-07-28T00:00:00.000Z"]);
      const upload = (ownerUserId: string) => createPrivateUpload(db, storage, {
        ownerUserId, purpose: "dispute_evidence", file: { contentType: "image/png", fileName: "late.png", data: minimalPng() },
      });
      const chat = async (phone: string, suffix: string, userId: string) => {
        await seedConversation(db, userId, phone, suffix, "meta");
        await receiveInboxEvent(db, { provider: "meta", eventType: "whatsapp_message", providerEventId: `waiting-${suffix}`,
          conversationKey: phone, payload: { from: phone, text: `Chat ${suffix}` }, now: "2026-07-28T00:00:00.000Z" });
      };
      const left = async (userId: string, phone: string) => (await db.queryOne<Record<string, number>>(
        `SELECT (SELECT COUNT(*) FROM chat_sessions WHERE user_id = $1 OR phone_number = $2)::int AS sessions,
          (SELECT COUNT(*) FROM message_events m JOIN chat_sessions s ON s.id = m.chat_session_id WHERE s.user_id = $1 OR s.phone_number = $2)::int AS messages,
          (SELECT COUNT(*) FROM inbox_events WHERE conversation_key = $2 OR position($2 in payload_json) > 0)::int AS inbox,
          (SELECT COUNT(*) FROM addresses WHERE user_id = $1 AND line_1 <> 'Redacted')::int AS addresses,
          (SELECT COUNT(*) FROM private_uploads WHERE owner_user_id = $1)::int AS uploads`, [userId, phone]))!;
      const review = (requestId: string, now: string, executionEnabled = true) => reviewPrivacyRequest(db, {
        actor: admin, requestId, status: "completed", notes: "Finish the deletion.", executionEnabled, uploadStorage: storage, now });

      for (const user of [buyer, neighbour]) {
        await chat(user.phoneNumber, `before-${user.id}`, user.id);
        await address(`before-${user.id}`, user.id, user.phoneNumber);
        await upload(user.id);
      }
      const { request } = await createPrivacyDeletionRequest(db, { userId: buyer.id, phoneNumber: buyer.phoneNumber });
      const tasks = () => privacyFulfilmentTasksForRequest(db, request.id);
      const step = async (reference: string) => (await tasks()).find(task => task.subjectReference === reference)!;
      assert.equal((await review(request.id, "2026-07-28T01:00:00.000Z")).status, "fulfilment_blocked");
      const gone = { sessions: 0, messages: 0, inbox: 0, addresses: 0, uploads: 0 };
      assert.deepEqual(await left(buyer.id, buyer.phoneNumber), gone);

      // The account can still be used while Neo waits for the provider's evidence.
      await chat(buyer.phoneNumber, "waiting", buyer.id);
      await address("waiting", buyer.id, buyer.phoneNumber);
      const { id: late } = await upload(buyer.id);
      const conversation = `user:${buyer.id}`;
      const conversationStep = async () => (await tasks()).find(task => task.category === "conversation_records" && task.subjectReference === conversation)!;
      if (held) for (const [category, scopeReference] of [["conversation_records", conversation], ["private_uploads", late]] as const) {
        await applyPrivacyLegalHold(db, { actor: admin, requestId: request.id, category, legalBasis: "court_order", scopeReference, notes: "Keep it.",
          now: "2026-07-28T01:30:00.000Z" });
      }

      // While deletion is switched off, a finished step stays finished and nothing is deleted.
      assert.equal((await review(request.id, "2026-07-28T01:40:00.000Z", false)).status, "fulfilment_blocked");
      assert.deepEqual([(await conversationStep()).status, (await left(buyer.id, buyer.phoneNumber)).sessions], ["completed", 1]);

      // Still blocked: the new records go now, and a step with nothing new does not run again.
      const attempts = (await step(`meta:${buyer.id}`)).attemptCount;
      assert.equal((await review(request.id, "2026-07-28T02:00:00.000Z")).status, "fulfilment_blocked");
      const kept = held ? { ...gone, sessions: 1, messages: 1, inbox: 1, uploads: 1 } : gone;
      assert.deepEqual(await left(buyer.id, buyer.phoneNumber), kept);
      assert.equal((await step(`meta:${buyer.id}`)).attemptCount, attempts + 1);
      assert.equal((await tasks()).find(task => task.category === "retention_preferences" && task.subjectReference === conversation)!.attemptCount, 1);
      assert.deepEqual([(await conversationStep()).status, (await conversationStep()).reasonCode, (await conversationStep()).attemptCount],
        ["completed", held ? "legal_hold_applied" : "handler_complete", held ? 1 : 2]);

      const provider = await step(`meta:${buyer.id}`);
      await recordPrivacyProviderFulfilmentEvidence(db, { actor: admin, taskId: provider.id, outcome: "deleted", providerReference: "case-1", notes: "Reviewed." });
      if (!held) await chat(buyer.phoneNumber, "last", buyer.id);
      const events = async () => Number((await db.queryOne<{ count: number }>(
        "SELECT COUNT(*) AS count FROM privacy_fulfilment_task_events WHERE privacy_fulfilment_task_id = $1", [(await conversationStep()).id]))!.count);
      const before = await events();
      assert.equal((await review(request.id, "2026-07-28T03:00:00.000Z")).status, "completed");
      assert.equal(await events(), held ? before : before + 1);
      assert.deepEqual(await left(buyer.id, buyer.phoneNumber), kept);
      assert.deepEqual(await left(neighbour.id, neighbour.phoneNumber), { sessions: 1, messages: 1, inbox: 1, addresses: 1, uploads: 1 });
    });
  });
}

for (const held of [false, true]) {
  test(`the first chat and shop record added while a deletion is blocked are ${held ? "kept when held" : "deleted"}`, async () => {
    await withPrivacyDb(async (db) => {
      const buyer = await createUser(db, { phoneNumber: "+2348011100009", roles: ["buyer"], name: "New Buyer" });
      const admin = { actorType: "admin", actorId: (await createAdmin(db, "8")).id } as const;
      const storage = memoryStorage();
      await createPrivateUpload(db, storage, { ownerUserId: buyer.id, purpose: "dispute_evidence", file: { contentType: "image/png", fileName: "one.png", data: minimalPng() } });
      const { request } = await createPrivacyDeletionRequest(db, { userId: buyer.id, phoneNumber: buyer.phoneNumber });
      const review = async (uploadStorage: UploadStorage, now: string) => (await reviewPrivacyRequest(db, {
        actor: admin, requestId: request.id, status: "completed", notes: "Finish the deletion.", executionEnabled: true, uploadStorage, now })).status;

      // No chat or shop yet, so those steps complete with nothing to do. Only the upload is blocked.
      assert.equal(await review({ ...storage, remove: async () => { throw new Error("storage is down"); } }, "2026-07-28T01:00:00.000Z"), "fulfilment_blocked");
      await seedConversation(db, buyer.id, buyer.phoneNumber, "first");
      await db.execute(`INSERT INTO creators (id, user_id, display_name, handle, verification_status, payout_account_status, created_at, updated_at)
        VALUES ('waiting-creator', $1, 'Private Name', 'private-name', 'unverified', 'missing', $2, $2)`, [buyer.id, "2026-07-28T01:30:00.000Z"]);
      if (held) for (const category of ["conversation_records", "commerce_records"] as const) {
        await applyPrivacyLegalHold(db, { actor: admin, requestId: request.id, category, legalBasis: "court_order", scopeReference: `user:${buyer.id}`,
          notes: "Keep it.", now: "2026-07-28T01:30:00.000Z" });
      }

      const empty = () => db.query<{ id: string }>(`SELECT event.id FROM privacy_fulfilment_task_events event JOIN privacy_fulfilment_tasks task ON task.id = event.privacy_fulfilment_task_id
        WHERE task.privacy_request_id = $1 AND task.operation = 'verify_postcondition'`, [request.id]);
      const before = await empty();
      assert.equal(await review(storage, "2026-07-28T02:00:00.000Z"), "completed");
      assert.deepEqual(await empty(), before, "the steps that found nothing stay done");
      const left = await db.queryOne("SELECT (SELECT COUNT(*) FROM chat_sessions WHERE user_id = $1)::int AS chats, (SELECT display_name FROM creators WHERE user_id = $1) AS creator", [buyer.id]);
      assert.deepEqual({ ...left }, held ? { chats: 1, creator: "Private Name" } : { chats: 0, creator: "Deleted creator" });
    });
  });
}

test("a deletion that runs again leaves a later owner of the number and other people's messages alone, and keeps or ends each legal hold", async () => {
  await withPrivacyDb(async (db) => {
    const phone = "+2348011100010", storage = memoryStorage(), admin = { actorType: "admin", actorId: (await createAdmin(db, "9")).id } as const;
    const upload = async (ownerUserId: string) => (await createPrivateUpload(db, storage, {
      ownerUserId, purpose: "dispute_evidence", file: { contentType: "image/png", fileName: "file.png", data: minimalPng() } })).id;
    const ask = async (user: { id: string; phoneNumber: string }) => (await createPrivacyDeletionRequest(db, { userId: user.id, phoneNumber: user.phoneNumber })).request.id;
    const review = async (requestId: string, now: string, executionEnabled = true) => (await reviewPrivacyRequest(db, {
      actor: admin, requestId, status: "completed", notes: "Finish the deletion.", executionEnabled, uploadStorage: storage, now })).status;
    const hold = (requestId: string, category: Parameters<typeof applyPrivacyLegalHold>[1]["category"], scopeReference: string, expiresAt?: string) =>
      applyPrivacyLegalHold(db, { actor: admin, requestId, category, legalBasis: "court_order", scopeReference, notes: "Keep it.", expiresAt, now: "2026-07-28T00:30:00.000Z" });
    const inbox = (from: string, text: string, id: string) => receiveInboxEvent(db, { provider: "meta", eventType: "whatsapp_message", providerEventId: id,
      conversationKey: `commerce-primary:${from}`, payload: { from, text }, now: "2026-07-28T00:00:00.000Z" });
    const messages = async (from: string) => (await db.query<{ payload_json: string }>("SELECT payload_json FROM inbox_events WHERE conversation_key = $1", [`commerce-primary:${from}`])).length;
    const count = async (from: string, id: string) => Number((await db.queryOne<{ count: number }>(`SELECT COUNT(*) AS count FROM ${from} = $1`, [id]))!.count);

    // One request keeps the name under a hold, a second one erases the account, and the number goes to someone else.
    const first = await createUser(db, { phoneNumber: phone, roles: ["buyer"], name: "First Owner" });
    await seedConversation(db, first.id, phone, "first-owner");
    const one = await ask(first), held = await hold(one, "identity_profile", first.id);
    assert.equal(await review(one, "2026-07-28T01:00:00.000Z"), "completed");
    assert.equal(await review(await ask(first), "2026-07-28T02:00:00.000Z"), "completed");
    const later = await createUser(db, { phoneNumber: phone, roles: ["buyer"], name: "Later Owner" });
    await seedConversation(db, later.id, phone, "later-owner", "meta");
    await inbox(phone, "Hello Neo", "later-owner");
    await db.execute(`INSERT INTO waitlist_leads (id, raw_phone_number, phone_number, source, consent_text, status, created_at, updated_at)
      VALUES ('later-lead', $1, $1, 'seller_waitlist', 'Contact me about Neo.', 'joined', $2, $2)`, [phone, "2026-07-28T02:30:00.000Z"]);
    await releasePrivacyLegalHold(db, { actor: admin, holdId: held.id, notes: "Ended.", now: "2026-07-28T03:00:00.000Z" });
    assert.equal(await review(one, "2026-07-28T03:30:00.000Z", false), "fulfilment_blocked");
    assert.equal(await review(one, "2026-07-28T04:00:00.000Z"), "completed", "the later owner's chat adds no step");
    assert.deepEqual([await count("chat_sessions WHERE user_id", later.id), await messages(phone), await count("waitlist_leads WHERE phone_number", phone), (await getUser(db, later.id))?.name],
      [1, 1, 1, "Later Owner"]);

    // A file under a hold stays when another file is erased, until its hold ends. A name kept under a hold goes then too.
    const buyer = await createUser(db, { phoneNumber: "+2348011100011", roles: ["buyer"], name: "Buyer" });
    const neighbour = await createUser(db, { phoneNumber: "+2348011100012", roles: ["buyer"], name: "Neighbour" });
    await seedConversation(db, buyer.id, buyer.phoneNumber, "again", "meta");
    await seedConversation(db, neighbour.id, neighbour.phoneNumber, "neighbour");
    const two = await ask(buyer), file = await upload(buyer.id), until = "2026-07-29T00:00:00.000Z";
    await hold(two, "private_uploads", file, until); await hold(two, "identity_profile", buyer.id, until);
    assert.equal(await review(two, "2026-07-28T01:00:00.000Z"), "fulfilment_blocked");
    const other = await upload(buyer.id);
    // Someone else writes the number. Their message and Neo's queued reply to them stay, also when this person wrote again.
    const mention = `Call my friend on ${buyer.phoneNumber}`;
    await inbox(neighbour.phoneNumber, mention, "neighbour-mention");
    for (const [id, aggregateId, toPhoneNumber] of [["by-number", `commerce-primary:${neighbour.phoneNumber}`], ["by-chat", "privacy-session-neighbour"], ["by-recipient", "shop:buyer", neighbour.phoneNumber]]) {
      await enqueueOutboxCommand(db, { provider: "meta", orderingSequence: 1, commandType: "whatsapp.send_message", aggregateType: "conversation", aggregateId: aggregateId!,
        payload: { message: { body: mention, toPhoneNumber } }, idempotencyKey: id!, now: "2026-07-28T01:10:00.000Z" });
    }
    const conversation = async () => (await privacyFulfilmentTasksForRequest(db, two)).find(task => task.category === "conversation_records" && task.subjectReference === `user:${buyer.id}`)!;
    for (const [attempts, now] of [[1, "2026-07-28T02:00:00.000Z"], [2, "2026-07-28T03:00:00.000Z"]] as const) {
      if (attempts === 2) await inbox(buyer.phoneNumber, "Is it done?", "buyer-again");
      assert.equal(await review(two, now), "fulfilment_blocked");
      assert.deepEqual([(await conversation()).status, (await conversation()).attemptCount, await messages(buyer.phoneNumber), await messages(neighbour.phoneNumber)], ["completed", attempts, 0, 1]);
      assert.equal(await count("outbox_commands WHERE canonical_payload_json::jsonb#>>'{message,body}'", mention), 3);
    }
    assert.deepEqual([Boolean(await findPrivateUpload(db, file)), Boolean(await findPrivateUpload(db, other))], [true, false]);
    assert.equal((await getUser(db, buyer.id))?.name, "Buyer");
    const provider = (await privacyFulfilmentTasksForRequest(db, two)).find(task => task.provider === "meta")!;
    await recordPrivacyProviderFulfilmentEvidence(db, { actor: admin, taskId: provider.id, outcome: "deleted", providerReference: "case-2", notes: "Reviewed." });
    // Another file's step comes first and erases the file whose hold ended. That file is then not recorded as kept.
    await db.execute("UPDATE privacy_fulfilment_tasks SET created_at = '2026-07-31T00:00:00.000Z' WHERE subject_reference = $1", [file]);
    await upload(buyer.id);
    assert.equal(await review(two, "2026-07-30T00:00:00.000Z"), "completed");
    assert.deepEqual((await privacyFulfilmentTasksForRequest(db, two)).filter(task => task.reasonCode === "legal_hold_applied"), []);
    assert.deepEqual([await findPrivateUpload(db, file), storage.keys(), (await getUser(db, buyer.id))?.name ?? null], [undefined, [], null]);

    // Checked first while deletion is off. A chat that came and was held after that is not erased by the step that found none.
    const quiet = await createUser(db, { phoneNumber: "+2348011100013", roles: ["buyer"], name: "Quiet" }), three = await ask(quiet);
    assert.equal(await review(three, "2026-07-28T01:00:00.000Z", false), "fulfilment_blocked");
    await seedConversation(db, quiet.id, quiet.phoneNumber, "quiet");
    await hold(three, "conversation_records", `user:${quiet.id}`);
    assert.equal(await review(three, "2026-07-28T02:00:00.000Z"), "completed");
    assert.equal(await count("chat_sessions WHERE user_id", quiet.id), 1);
  });
});

for (const ended of ["released", "expired"]) {
  test(`the first deletion of a chat after its legal hold ${ended === "released" ? "was released" : "expired"} also clears the number from other people's messages`, async () => {
    await withPrivacyDb(async (db) => {
      const buyer = await createUser(db, { phoneNumber: "+2348011100014", roles: ["buyer"], name: "Held Buyer" });
      const admin = { actorType: "admin", actorId: (await createAdmin(db, "10")).id } as const;
      await seedConversation(db, buyer.id, buyer.phoneNumber, "held", "meta");
      await createNeoTask(db, { kind: "participant", context: canonicalEntryFromVerifiedRoute({ routeId: "test-commerce", tenantId: "neo", domain: "commerce" }, buyer.phoneNumber)! },
        { requestId: "held-task", purpose: "Saved task", definition: { version: 1, completion: { kind: "verified_fact" } } }, "2026-07-28T00:00:00.000Z");
      await receiveInboxEvent(db, { provider: "meta", eventType: "whatsapp_message", providerEventId: "held-mention", conversationKey: "commerce-primary:+2348011100015",
        payload: { from: "+2348011100015", text: `Call my friend on ${buyer.phoneNumber}` }, now: "2026-07-28T00:00:00.000Z" });
      const { request } = await createPrivacyDeletionRequest(db, { userId: buyer.id, phoneNumber: buyer.phoneNumber });
      const review = async (now: string) => (await reviewPrivacyRequest(db, {
        actor: admin, requestId: request.id, status: "completed", notes: "Finish the deletion.", executionEnabled: true, uploadStorage: memoryStorage(), now })).status;
      const left = async () => ({ ...await db.queryOne(`SELECT (SELECT COUNT(*) FROM chat_sessions WHERE user_id = $1)::int AS chats, (SELECT COUNT(*) FROM neo_tasks WHERE participant_id = $1)::int AS tasks,
        (SELECT COUNT(*) FROM inbox_events WHERE position($2 in payload_json) > 0)::int AS mentions`, [buyer.id, buyer.phoneNumber]) });
      const hold = await applyPrivacyLegalHold(db, { actor: admin, requestId: request.id, category: "conversation_records", legalBasis: "court_order", scopeReference: `user:${buyer.id}`,
        notes: "Keep it.", now: "2026-07-28T00:30:00.000Z", expiresAt: ended === "expired" ? "2026-07-29T00:00:00.000Z" : undefined });
      assert.equal(await review("2026-07-28T01:00:00.000Z"), "fulfilment_blocked");
      assert.deepEqual(await left(), { chats: 1, tasks: 0, mentions: 1 });

      if (ended === "released") await releasePrivacyLegalHold(db, { actor: admin, holdId: hold.id, notes: "Ended.", now: "2026-07-29T00:00:00.000Z" });
      const provider = (await privacyFulfilmentTasksForRequest(db, request.id)).find(task => task.provider === "meta")!;
      await recordPrivacyProviderFulfilmentEvidence(db, { actor: admin, taskId: provider.id, outcome: "deleted", providerReference: "case-3", notes: "Reviewed." });
      assert.equal(await review("2026-07-30T00:00:00.000Z"), "completed");
      assert.deepEqual(await left(), { chats: 0, tasks: 0, mentions: 0 });
    });
  });
}

// The account is gone while its chat is kept. `second`: another request erased it. `reused`: the number has a new owner, who writes to Neo.
for (const [ended, second, reused] of [["released", false, true], ["expired", false, true], ["released", true, true], ["released", false, false]] as const) {
  test(`a chat kept after the account was erased${second ? " by a second request" : ""} goes when its hold ${ended === "released" ? "is released" : "expired and is released"}${reused ? ", and the number’s next owner keeps theirs" : ""}`, async () => {
    await withPrivacyDb(async (db) => {
      const phone = "+2348011100016", friend = "+2348011100017", buyer = await createUser(db, { phoneNumber: phone, roles: ["buyer"], name: "Held Buyer" });
      const admin = { actorType: "admin", actorId: (await createAdmin(db, "11")).id } as const;
      await seedConversation(db, buyer.id, phone, "kept");
      const message = (from: string, text: string, now: string) => receiveInboxEvent(db, { provider: "meta", eventType: "whatsapp_message", providerEventId: text, conversationKey: `commerce-primary:${from}`, payload: { from, fromPhoneNumber: from, text }, now });
      const queue = (to: string, body: string, now: string) => enqueueOutboxCommand(db, { provider: "meta", orderingSequence: 1, commandType: "whatsapp_send", aggregateType: "conversation", aggregateId: `commerce-primary:${to}`,
        payload: { message: { body, toPhoneNumber: to } }, idempotencyKey: body, now });
      const before = "2026-07-28T00:00:00.000Z";
      await message(phone, "old own", before); await message(friend, `old mention ${phone}`, before); await queue(phone, "old reply", before); await queue(friend, `old answer ${phone}`, before);
      const { command: failed } = await queue(phone, "old failed", before), { command: retry } = await queue(phone, "old retry", before);
      await db.execute("UPDATE outbox_commands SET status = CASE id WHEN $1 THEN 'dead_letter' ELSE 'retry' END WHERE id IN ($1, $2)", [failed.id, retry.id]);
      // WhatsApp never answered about the first message of the chat. Two more are being sent while the account is deleted.
      const { command: unknown } = await queue(phone, "old unknown", before), { command: refused } = await queue(phone, "old refused", before), { command: taken } = await queue(phone, "old taken", before);
      await db.execute("UPDATE outbox_commands SET status = 'reconciling', reconciliation_status = 'pending', ordering_sequence = 0 WHERE id = $1", [unknown.id]);
      await db.execute("UPDATE outbox_commands SET status = 'processing', lease_owner = 'sender', lease_expires_at = '2026-07-28T00:01:00.000Z' WHERE id IN ($1, $2)", [refused.id, taken.id]);
      // A registration reply names only the message it answers. A payment is not a message.
      const { event: form } = await message(phone, "old form", before);
      const { command: registration } = await enqueueOutboxCommand(db, { provider: "meta", orderingSequence: 0, domain: "neo-registration", commandContractVersion: "neo-registration-provider-commands-v1", commandType: "whatsapp_send",
        aggregateType: "neo_registration_delivery", aggregateId: "form", payload: { kind: "help", sourceId: form.id }, idempotencyKey: "form", now: before });
      await enqueueOutboxCommand(db, { provider: "mock", orderingSequence: 0, commandType: "payment_initialize", aggregateType: "order", aggregateId: "order", payload: { message: { body: "old payment", toPhoneNumber: phone } }, idempotencyKey: "payment", now: before });
      const stored = async () => (await db.query<{ text: string }>(`SELECT substring(payload_json from '"text":"([a-z ]+)') AS text FROM inbox_events WHERE payload_json <> '{}'
        UNION ALL SELECT substring(canonical_payload_json from '"body":"([a-z ]+)') FROM outbox_commands WHERE command_type = 'whatsapp_send' AND canonical_payload_json ~ '"body":"(old|new) ' ORDER BY 1`)).map(row => row.text.trim());
      const old = ["old answer", "old failed", "old form", "old mention", "old own", "old refused", "old reply", "old retry", "old taken", "old unknown"], fresh = reused ? ["new mention", "new own", "new reply"] : [];
      const ask = async () => (await createPrivacyDeletionRequest(db, { userId: buyer.id, phoneNumber: phone })).request.id;
      const review = async (requestId: string, now: string) => (await reviewPrivacyRequest(db, { actor: admin, requestId, status: "completed", notes: "Finish the deletion.", executionEnabled: true, uploadStorage: memoryStorage(), now })).status;
      const hold = (requestId: string, category: "conversation_records" | "identity_profile", scopeReference: string) => applyPrivacyLegalHold(db, { actor: admin, requestId, category, legalBasis: "court_order", scopeReference, notes: "Keep it.",
        now: "2026-07-28T00:30:00.000Z", expiresAt: ended === "expired" ? "2026-07-29T00:00:00.000Z" : undefined });
      const release = async (...holds: { id: string }[]) => { for (const { id } of holds) await releasePrivacyLegalHold(db, { actor: admin, holdId: id, notes: "Ended.", now: "2026-07-30T00:00:00.000Z" }); };
      const numbers = async () => Number((await db.queryOne<{ count: number }>(`SELECT (SELECT COUNT(*) FROM privacy_fulfilment_tasks WHERE position($1 in evidence_json) > 0)
        + (SELECT COUNT(*) FROM privacy_fulfilment_task_events WHERE position($1 in evidence_json) > 0) AS count`, [phone]))!.count);

      const one = await ask(), holds = [await hold(one, "conversation_records", `user:${buyer.id}`), ...(second ? [await hold(one, "identity_profile", buyer.id)] : [])];
      assert.equal(await review(one, "2026-07-28T01:00:00.000Z"), "completed");
      const two = second ? await ask() : undefined, other = two ? [await hold(two, "conversation_records", `user:${buyer.id}`)] : [];
      if (two) assert.equal(await review(two, "2026-07-28T02:00:00.000Z"), "completed");
      assert.deepEqual([await stored(), (await getUser(db, buyer.id))?.name ?? null, await numbers()], [old, null, second ? 2 : 1]);

      if (reused) {
        const rawBody = JSON.stringify({ eventId: "next-owner", providerMessageId: "next-owner", fromPhoneNumber: phone, messageType: "text", body: "Hello" });
        const { session } = await ingestWhatsAppWebhook(db, { rawBody, signature: createMockWhatsAppSignature(rawBody) });
        assert.notEqual(session.id, "privacy-session-kept", "the next owner does not continue in the kept chat");
        const later = "2026-07-28T03:00:00.000Z";
        await message(phone, "new own", later); await message(friend, `new mention ${phone}`, later); await queue(phone, "new reply", later);
      }
      const chats = async () => (await db.query<{ id: string; messages: number }>(`SELECT s.id, COUNT(m.id)::int AS messages FROM chat_sessions s LEFT JOIN message_events m ON m.chat_session_id = s.id GROUP BY s.id`))
        .map(chat => chat.id === "privacy-session-kept" ? `kept ${chat.messages}` : "new").sort();
      assert.deepEqual(await chats(), ["kept 1", ...(reused ? ["new"] : [])]);
      // WhatsApp refuses one of the two and takes the other. The refused one is not tried again.
      assert.equal((await failOutboxCommand(db, refused, new TransientProviderError("Try later."))).status, "cancelled");
      assert.equal((await completeOutboxCommand(db, taken.id, { providerReference: "wamid" })).status, "completed");
      // No kept reply is sent any more: the number may belong to someone else. The payment, the answer to the friend and the reply to the next owner are.
      const sent: string[] = [];
      for (let next; (next = await claimNextOutboxCommand(db, "worker", { now: "2026-07-28T04:00:00.000Z" }));) sent.push((next.payload as { message?: { body: string } }).message?.body ?? "old form reply");
      for (const { id } of [failed, unknown, refused, registration]) await assert.rejects(replayOutboxCommand(db, id, admin), /^Error: (?:Only dead-letter|Outbox command is no longer)/);
      assert.deepEqual(sent.filter(body => /^(?:old|new) /.test(body)).sort(), [`old answer ${phone}`, "old payment", ...(reused ? ["new reply"] : [])].sort());

      await release(...holds);
      assert.equal(await review(one, "2026-07-30T01:00:00.000Z"), "completed");
      // The second request still has its own hold. A hold counts only for its own request today (issue #1124).
      assert.deepEqual([await stored(), await chats(), await numbers()], [fresh, reused ? ["new"] : [], two ? 1 : 0]);
      // The next owner's reply, which a worker has by now, stays open.
      assert.deepEqual(await db.query("SELECT status FROM outbox_commands WHERE position($1 in aggregate_id) > 0", [phone]), reused ? [{ status: "processing" }] : []);
      if (two) {
        // Only one request of a person can be open, so the other one is finished first.
        await db.execute("UPDATE privacy_requests SET status = 'fulfilment_blocked' WHERE id = $1", [one]);
        await assert.rejects(release(...other), /^Error: This person has another open privacy request/);
        await db.execute("UPDATE privacy_requests SET status = 'completed' WHERE id = $1", [one]);
        await release(...other);
        assert.equal(await review(two, "2026-07-30T02:00:00.000Z"), "completed");
        assert.deepEqual([await stored(), await numbers()], [fresh, 0]);
      }
    });
  });
}

test("a message that came while the deletion waited for the person's lock is theirs, and goes when the hold is released", async () => {
  await withPrivacyDb(async (db) => {
    const phone = "+2348011100018", buyer = await createUser(db, { phoneNumber: phone, roles: ["buyer"], name: "Waiting" }), admin = { actorType: "admin", actorId: (await createAdmin(db, "12")).id } as const;
    await seedConversation(db, buyer.id, phone, "waits");
    const { request } = await createPrivacyDeletionRequest(db, { userId: buyer.id, phoneNumber: phone });
    const hold = await applyPrivacyLegalHold(db, { actor: admin, requestId: request.id, category: "conversation_records", legalBasis: "court_order", scopeReference: `user:${buyer.id}`, notes: "Keep it." });
    const review = async () => (await reviewPrivacyRequest(db, { actor: admin, requestId: request.id, status: "completed", notes: "Finish the deletion.", executionEnabled: true, uploadStorage: memoryStorage() })).status;
    const messages = async () => Number((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM inbox_events WHERE position($1 in payload_json) > 0", [phone]))!.count);
    const message = (id: string) => receiveInboxEvent(db, { provider: "meta", eventType: "whatsapp_message", providerEventId: id, conversationKey: `commerce-primary:${phone}`, payload: { from: phone, text: id } });
    let finish = () => {}, turn: Promise<unknown> = Promise.resolve();
    const done = new Promise<void>(resolve => { finish = resolve; });
    await new Promise<void>(resolve => { turn = withCanonicalParticipantLock(db, phone, async () => { resolve(); await done; }); });
    const deletion = review();
    // The run has read its time once its transaction waits for the lock.
    for (let tries = 0; !await db.queryOne("SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())"); tries++) {
      assert.ok(tries < 200, "the deletion waits for the lock");
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    await message("while it waits");
    assert.equal((await getUser(db, buyer.id))?.phoneNumber, phone);
    finish(); await turn;
    assert.deepEqual([await deletion, await messages()], ["completed", 1]);
    await new Promise(resolve => setTimeout(resolve, 25));
    await message("the next owner");
    await releasePrivacyLegalHold(db, { actor: admin, holdId: hold.id, notes: "Ended." });
    assert.deepEqual([await review(), await messages()], ["completed", 1]);
    assert.ok(await db.queryOne("SELECT 1 FROM inbox_events WHERE position('the next owner' in payload_json) > 0"));
  });
});

test("a hold released while the deletion is working opens the request again, and the next run deletes what was kept", async () => {
  await withPrivacyDb(async (db) => {
    const phone = "+2348011100019", buyer = await createUser(db, { phoneNumber: phone, roles: ["buyer"], name: "Released Early" }), admin = { actorType: "admin", actorId: (await createAdmin(db, "14")).id } as const;
    await seedConversation(db, buyer.id, phone, "released");
    const storage = memoryStorage();
    await createPrivateUpload(db, storage, { ownerUserId: buyer.id, purpose: "dispute_evidence", file: { contentType: "image/png", fileName: "held.png", data: minimalPng() } });
    const { request } = await createPrivacyDeletionRequest(db, { userId: buyer.id, phoneNumber: phone });
    const hold = await applyPrivacyLegalHold(db, { actor: admin, requestId: request.id, category: "conversation_records", legalBasis: "court_order", scopeReference: `user:${buyer.id}`, notes: "Keep it." });
    let reached = () => {}, goOn = () => {};
    const working = new Promise<void>(resolve => { reached = resolve; }), gate = new Promise<void>(resolve => { goOn = resolve; });
    const review = async () => (await reviewPrivacyRequest(db, { actor: admin, requestId: request.id, status: "completed", notes: "Finish the deletion.", executionEnabled: true,
      uploadStorage: { ...storage, async remove(key) { reached(); await gate; await storage.remove(key); } } })).status;
    const kept = async () => Number((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM chat_sessions"))!.count);
    const run = review();
    await working;
    // The chat was kept by now. The release either waits for the run or is done before it.
    const released = releasePrivacyLegalHold(db, { actor: admin, holdId: hold.id, notes: "Ended." });
    await Promise.race([released, new Promise(resolve => setTimeout(resolve, 500))]);
    goOn();
    assert.equal(await run, "completed");
    await released;
    assert.equal(await kept(), 1);
    assert.deepEqual([await review(), await kept()], ["completed", 0]);
  });
});

test("a deletion without a hold leaves no message open, so the number's next owner gets replies", async () => {
  await withPrivacyDb(async (db) => {
    const phone = "+2348011100021", friend = "+2348011100022", other = "+2348011100025", buyer = await createUser(db, { phoneNumber: phone, roles: ["buyer"], name: "Gone Buyer" }), admin = { actorType: "admin", actorId: (await createAdmin(db, "15")).id } as const;
    await seedConversation(db, buyer.id, phone, "gone");
    const queue = async (to: string, body: string, status: string, now: string, chat = to) => {
      const { command } = await enqueueOutboxCommand(db, { provider: "mock", orderingSequence: 0, commandType: "whatsapp_send", aggregateType: "conversation", aggregateId: `commerce-primary:${chat}`, payload: { message: { body, toPhoneNumber: to } }, idempotencyKey: body, now });
      await db.execute("UPDATE outbox_commands SET status = $1, lease_expires_at = CASE WHEN $1 = 'processing' THEN $3 END WHERE id = $2", [status, command.id, now]);
      return command;
    };
    const before = "2026-07-28T00:00:00.000Z";
    for (const status of ["completed", "reconciling", "pending", "retry", "dead_letter"]) await queue(phone, `old ${status}`, status, before);
    const taken = await queue(phone, "old processing", "processing", before);
    await queue(friend, "for the friend", "pending", before);
    // A seller's order updates to buyers are filed under the seller's chat.
    await queue(friend, "your order is ready", "pending", before, phone);
    await queue(other, "outcome unknown", "reconciling", before, phone);
    const { request } = await createPrivacyDeletionRequest(db, { userId: buyer.id, phoneNumber: phone });
    assert.equal((await reviewPrivacyRequest(db, { actor: admin, requestId: request.id, status: "completed", notes: "Finish the deletion.", executionEnabled: true, uploadStorage: memoryStorage(), now: "2026-07-28T01:00:00.000Z" })).status, "completed");

    const messages = "SELECT status, COUNT(*)::int AS count FROM outbox_commands WHERE command_type = 'whatsapp_send' AND canonical_payload_json = '{}' GROUP BY 1 ORDER BY 1";
    assert.deepEqual(await db.query(messages), [{ status: "cancelled", count: 5 }, { status: "completed", count: 1 }]);
    assert.equal((await completeOutboxCommand(db, taken.id, { providerReference: `wamid ${phone}` })).status, "completed");
    assert.deepEqual(await db.query("SELECT id FROM outbox_commands command WHERE position($1 in command::text) > 0", [phone]), []);
    await queue(phone, "for the next owner", "pending", "2026-07-28T02:00:00.000Z");
    const sent: string[] = [];
    for (let next; (next = await claimNextOutboxCommand(db, "worker", { now: "2026-07-28T03:00:00.000Z" }));) {
      sent.push((next.payload as { message: { body: string } }).message.body);
      await completeOutboxCommand(db, next.id, {});
    }
    assert.deepEqual(sent.sort(), ["for the friend", "for the next owner", "your order is ready"]);
  });
});

test("a deletion closes a registration reply, and a message to the number without its country code", async () => {
  await withPrivacyDb(async (db) => {
    const phone = "+2348011100023", buyer = await createUser(db, { phoneNumber: phone, roles: ["buyer"], name: "Registering Buyer" }), admin = { actorType: "admin", actorId: (await createAdmin(db, "16")).id } as const;
    const { event } = await receiveInboxEvent(db, { provider: "meta", eventType: "whatsapp_message", providerEventId: "form", conversationKey: `programme:${phone}`, payload: { fromPhoneNumber: phone } });
    await enqueueOutboxCommand(db, { provider: "meta", orderingSequence: 0, domain: "neo-registration", commandContractVersion: "neo-registration-provider-commands-v1", commandType: "whatsapp_send",
      aggregateType: "neo_registration_delivery", aggregateId: "form", payload: { kind: "help", sourceId: event.id }, idempotencyKey: "form" });
    await enqueueOutboxCommand(db, { provider: "mock", orderingSequence: 0, commandType: "whatsapp_send", aggregateType: "conversation", aggregateId: "local",
      payload: { message: { toPhoneNumber: "08011100023", body: "Local" } }, idempotencyKey: "local" });
    const { request } = await createPrivacyDeletionRequest(db, { userId: buyer.id, phoneNumber: phone });
    assert.equal((await reviewPrivacyRequest(db, { actor: admin, requestId: request.id, status: "completed", notes: "Finish the deletion.", executionEnabled: true, uploadStorage: memoryStorage() })).status, "completed");
    assert.deepEqual(await db.query("SELECT aggregate_id AS id, status, error_type FROM outbox_commands WHERE command_type = 'whatsapp_send' ORDER BY 1"),
      ["form", "local"].map((id) => ({ id, status: "cancelled", error_type: "privacy_erased" })));
  });
});

for (const category of ["private_uploads", "commerce_records"] as const) {
  test(`a deletion finishes once a hold on ${category} ends after the account was erased`, async () => {
    await withPrivacyDb(async (db) => {
      const phone = "+2348011100024", buyer = await createUser(db, { phoneNumber: phone, roles: ["buyer"], name: "Held Buyer" }), admin = { actorType: "admin", actorId: (await createAdmin(db, "17")).id } as const;
      const uploadStorage = memoryStorage(), file = { contentType: "image/png", fileName: "held.png", data: minimalPng() };
      const upload = await createPrivateUpload(db, uploadStorage, { ownerUserId: buyer.id, purpose: "dispute_evidence", file });
      await db.execute(`INSERT INTO creators (id, user_id, display_name, handle, verification_status, payout_account_status, created_at, updated_at)
        VALUES ('held-creator', $1, 'Held Name', 'held-name', 'unverified', 'missing', $2, $2)`, [buyer.id, "2026-07-28T00:00:00.000Z"]);
      await seedConversation(db, buyer.id, phone, "gone");
      await enqueueOutboxCommand(db, { provider: "mock", orderingSequence: 0, commandType: "whatsapp_send", aggregateType: "conversation", aggregateId: `commerce-primary:${phone}`,
        payload: { message: { body: "Hello", toPhoneNumber: phone } }, idempotencyKey: "hello", now: "2026-07-28T00:00:00.000Z" });
      const { request } = await createPrivacyDeletionRequest(db, { userId: buyer.id, phoneNumber: phone });
      const hold = await applyPrivacyLegalHold(db, { actor: admin, requestId: request.id, category, legalBasis: "court_order", scopeReference: category === "private_uploads" ? upload.id : `user:${buyer.id}`, notes: "Keep it.", now: "2026-07-28T00:00:00.000Z" });
      const review = async (now: string) => (await reviewPrivacyRequest(db, { actor: admin, requestId: request.id, status: "completed", notes: "Finish the deletion.", executionEnabled: true, uploadStorage, now })).status;
      const held = async () => (await privacyFulfilmentTasksForRequest(db, request.id)).filter((task) => task.reasonCode === "legal_hold_applied").map((task) => task.category);
      assert.deepEqual([await review("2026-07-28T01:00:00.000Z"), await held()], ["completed", [category]]);
      assert.notEqual((await getUser(db, buyer.id))!.phoneNumber, phone);
      await releasePrivacyLegalHold(db, { actor: admin, holdId: hold.id, notes: "Ended.", now: "2026-07-28T02:00:00.000Z" });
      assert.deepEqual([await review("2026-07-28T03:00:00.000Z"), await held()], ["completed", []]);
    });
  });
}

test("a rejected message gets no stand-in once its person is deleted", async () => {
  await withPrivacyDb(async (db) => {
    const phone = "+2348011100020", handlers = createRuntimeWorkerHandlers(db, { whatsappProvider: { name: "mock" }, paymentProvider: { name: "mock" }, logisticsProvider: { name: "mock" } } as unknown as Parameters<typeof createRuntimeWorkerHandlers>[1]);
    const reject = async (key: string) => {
      const { command } = await enqueueOutboxCommand(db, { provider: "mock", orderingSequence: 0, commandType: "whatsapp_send", aggregateType: "conversation", aggregateId: key, idempotencyKey: key,
        payload: { message: { toPhoneNumber: phone, messageType: "interactive", interactive: { type: "flow", body: "Form" } }, failureFallback: { toPhoneNumber: phone, messageType: "text", body: "Form as text" } } });
      await db.execute("UPDATE outbox_commands SET status = 'dead_letter' WHERE id = $1", [command.id]);
      return { id: command.id, replace: () => handlers.afterOutboxFailure({ ...command, status: "dead_letter" }, new ProviderResponseError("Rejected", {}, 400)) };
    };
    const standIns = async () => (await db.query<{ key: string }>("SELECT idempotency_key AS key FROM outbox_commands WHERE idempotency_key LIKE '%fallback'")).map(row => row.key);
    await (await reject("kept")).replace();
    assert.deepEqual(await standIns(), ["kept:flow_failure_fallback"]);
    const deleted = await reject("deleted");
    let locked = () => {}, goOn = () => {};
    const working = new Promise<void>(resolve => { locked = resolve; }), gate = new Promise<void>(resolve => { goOn = resolve; });
    // The deletion holds the person's lock. The stand-in waits for it, and then finds that the message is gone.
    const deletion = withCanonicalParticipantLock(db, phone, async (transaction) => {
      locked();
      await gate;
      await transaction.execute("UPDATE outbox_commands SET status = 'cancelled', privacy_erased_at = $2 WHERE id = $1", [deleted.id, new Date().toISOString()]);
    });
    await working;
    const replaced = deleted.replace();
    await Promise.race([replaced, new Promise(resolve => setTimeout(resolve, 500))]);
    goOn();
    await deletion;
    await replaced;
    assert.deepEqual(await standIns(), ["kept:flow_failure_fallback"]);
  });
});

test("the number is kept only for a chat that is still under a hold, and never on a rejected request", async () => {
  await withPrivacyDb(async (db) => {
    const admin = { actorType: "admin", actorId: (await createAdmin(db, "13")).id } as const;
    for (const [n, when, held] of [[1, "before", false], [2, "before", true], [3, "after", true], [4, "both held", true], [5, "after", false]] as const) {
      const phone = `+234801110002${n}`, buyer = await createUser(db, { phoneNumber: phone, roles: ["buyer"], name: "Asks Twice" });
      await seedConversation(db, buyer.id, phone, `twice-${n}`);
      const ask = async () => (await createPrivacyDeletionRequest(db, { userId: buyer.id, phoneNumber: phone })).request.id;
      const review = (requestId: string, status: "completed" | "rejected", executionEnabled = true) => reviewPrivacyRequest(db, { actor: admin, requestId, status, notes: "Review.", executionEnabled, uploadStorage: memoryStorage() });
      const kept = async () => (await db.query<{ id: string }>("SELECT privacy_request_id AS id FROM privacy_fulfilment_tasks WHERE position($1 in evidence_json) > 0", [phone])).map(row => row.id);
      // Looked at while deletion is off, so its chat step waits.
      const one = await ask();
      await review(one, "completed", false);
      if (when === "before") await review(one, "rejected");
      // Only one request can be open, so the other one exists from before that rule.
      else await db.execute("UPDATE privacy_requests SET status = 'completed' WHERE id = $1", [one]);
      const two = await ask();
      if (held) await applyPrivacyLegalHold(db, { actor: admin, requestId: two, category: "conversation_records", legalBasis: "court_order", scopeReference: `user:${buyer.id}`, notes: "Keep it." });
      assert.equal((await review(two, "completed")).status, "completed");
      assert.deepEqual((await kept()).sort(), (!held ? [] : when === "before" ? [two] : [one, two]).sort(), `${when} ${held}`);
      if (when !== "before") await db.execute("UPDATE privacy_requests SET status = 'in_review' WHERE id = $1", [one]);
      if (when === "both held") {
        // Its own run, also under a hold, finds the account gone and leaves the kept number as it is.
        await applyPrivacyLegalHold(db, { actor: admin, requestId: one, category: "conversation_records", legalBasis: "court_order", scopeReference: `user:${buyer.id}`, notes: "Keep it." });
        assert.equal((await review(one, "completed")).status, "completed");
        assert.deepEqual((await kept()).sort(), [one, two].sort());
      }
      if (when === "after") {
        assert.equal((await review(one, "rejected")).status, "rejected");
        assert.deepEqual(await kept(), held ? [two] : []);
      }
    }
  });
});

test("historical terminal completions are re-evaluated under the current plan", async () => {
  await withPrivacyDb(async (db) => {
    const buyer = await createUser(db, { phoneNumber: "+2348011100006", roles: ["buyer"], name: "Historical Buyer" });
    const opened = await createPrivacyDeletionRequest(db, { userId: buyer.id, phoneNumber: buyer.phoneNumber });
    const admin = await createAdmin(db, "6");
    await db.execute(
      "UPDATE privacy_requests SET status = 'completed', resolved_at = $1, resolution_notes = 'Legacy completion.' WHERE id = $2",
      ["2026-01-01T00:00:00.000Z", opened.request.id],
    );
    await db.execute(
      `INSERT INTO privacy_fulfilment_assessments (
        id, privacy_request_id, plan_version, outcome, category_results_json, assessed_at
      ) VALUES ($1, $2, 'neo-privacy-fulfilment-v1', 'review_required', $3, $4)`,
      [
        "historical-assessment-test",
        opened.request.id,
        JSON.stringify([{ category: "historical_completion", outcome: "blocked", reasonCode: "historical_completion_unassessed" }]),
        "2026-01-01T00:00:00.000Z",
      ],
    );

    const remediated = await reviewPrivacyRequest(db, {
      actor: { actorType: "admin", actorId: admin.id },
      requestId: opened.request.id,
      status: "completed",
      notes: "Re-evaluate historical completion.",
      executionEnabled: true,
      uploadStorage: memoryStorage(),
      now: "2026-07-28T00:00:00.000Z",
    });

    assert.equal(remediated.status, "completed");
    assert.equal(remediated.fulfilmentAssessment?.planVersion, "neo-privacy-fulfilment-v3");
    assert.equal(remediated.fulfilmentAssessment?.outcome, "complete");
  });
});

test("external provider records block completion until reviewed evidence or a legal hold exists", async () => {
  await withPrivacyDb(async (db) => {
    const buyer = await createUser(db, { phoneNumber: "+2348011100003", roles: ["buyer"], name: "Provider Buyer" });
    await seedConversation(db, buyer.id, buyer.phoneNumber, "provider-block", "meta");
    const opened = await createPrivacyDeletionRequest(db, { userId: buyer.id, phoneNumber: buyer.phoneNumber });
    const admin = await createAdmin(db, "3");

    const blocked = await reviewPrivacyRequest(db, {
      actor: { actorType: "admin", actorId: admin.id },
      requestId: opened.request.id,
      status: "completed",
      notes: "Local records processed; provider evidence pending.",
      executionEnabled: true,
      uploadStorage: memoryStorage(),
    });
    const providerTask = (await privacyFulfilmentTasksForRequest(db, opened.request.id))
      .find((task) => task.category === "provider_records" && task.provider === "meta");

    assert.equal(blocked.status, "fulfilment_blocked");
    assert.equal(providerTask?.status, "blocked");
    assert.match(providerTask?.reasonCode ?? "", /provider_evidence_required/);

    await recordPrivacyProviderFulfilmentEvidence(db, {
      actor: { actorType: "admin", actorId: admin.id },
      taskId: providerTask!.id,
      outcome: "deleted",
      providerReference: "meta-reviewed-case-001",
      notes: "Provider dashboard reviewed; deletion or lawful provider expiry confirmed.",
    });
    const providerEvidenceReplay = await recordPrivacyProviderFulfilmentEvidence(db, {
      actor: { actorType: "admin", actorId: admin.id },
      taskId: providerTask!.id,
      outcome: "deleted",
      providerReference: "meta-reviewed-case-001",
      notes: "Provider dashboard reviewed; deletion or lawful provider expiry confirmed.",
    });
    assert.equal(providerEvidenceReplay.status, "pending");
    assert.equal(
      (await db.queryOne<{ count: number }>(
        "SELECT COUNT(*) AS count FROM audit_logs WHERE action = 'privacy_provider_fulfilment.reviewed' AND entity_id = $1",
        [providerTask!.id],
      ))?.count,
      1,
    );
    const completed = await reviewPrivacyRequest(db, {
      actor: { actorType: "admin", actorId: admin.id },
      requestId: opened.request.id,
      status: "completed",
      notes: "Re-evaluate after provider evidence.",
      executionEnabled: true,
      uploadStorage: memoryStorage(),
    });
    assert.equal(completed.status, "completed", JSON.stringify(await privacyFulfilmentTasksForRequest(db, opened.request.id), null, 2));
  });
});

test("versioned active legal holds satisfy only their exact category and can be released", async () => {
  await withPrivacyDb(async (db) => {
    const buyer = await createUser(db, { phoneNumber: "+2348011100004", roles: ["buyer"], name: "Held Provider Buyer" });
    await seedConversation(db, buyer.id, buyer.phoneNumber, "provider-hold", "meta");
    const opened = await createPrivacyDeletionRequest(db, { userId: buyer.id, phoneNumber: buyer.phoneNumber });
    const admin = await createAdmin(db, "4");
    await reviewPrivacyRequest(db, {
      actor: { actorType: "admin", actorId: admin.id },
      requestId: opened.request.id,
      status: "completed",
      notes: "Plan provider fulfilment.",
      executionEnabled: true,
      uploadStorage: memoryStorage(),
      now: "2026-07-27T00:00:00.000Z",
    });

    const hold = await applyPrivacyLegalHold(db, {
      actor: { actorType: "admin", actorId: admin.id },
      requestId: opened.request.id,
      category: "provider_records",
      legalBasis: "statutory_provider_record_retention",
      scopeReference: "meta",
      notes: "Reviewed provider retention obligation.",
      expiresAt: "2027-07-28T00:00:00.000Z",
    });
    const completed = await reviewPrivacyRequest(db, {
      actor: { actorType: "admin", actorId: admin.id },
      requestId: opened.request.id,
      status: "completed",
      notes: "Re-evaluate with scoped legal hold.",
      executionEnabled: true,
      uploadStorage: memoryStorage(),
      now: "2026-07-28T00:00:00.000Z",
    });

    assert.equal(completed.status, "completed", JSON.stringify(await privacyFulfilmentTasksForRequest(db, opened.request.id), null, 2));
    assert.ok(completed.fulfilmentAssessment?.categoryResults.some((result) => result.category === "provider_records" && result.reasonCode === "legal_hold_applied"));
    assert.equal(hold.status, "active");
    await assert.rejects(
      db.execute("DELETE FROM privacy_legal_hold_events WHERE privacy_legal_hold_id = $1", [hold.id]),
      /append-only/i,
    );
    const released = await releasePrivacyLegalHold(db, {
      actor: { actorType: "admin", actorId: admin.id },
      holdId: hold.id,
      notes: "The reviewed retention obligation ended.",
      now: "2027-01-01T00:00:00.000Z",
    });
    assert.equal(released.status, "released");
    assert.equal(
      (await db.queryOne<{ status: string }>("SELECT status FROM privacy_requests WHERE id = $1", [opened.request.id]))?.status,
      "fulfilment_blocked",
    );
    assert.equal(
      (await privacyFulfilmentTasksForRequest(db, opened.request.id))
        .find((task) => task.category === "provider_records" && task.provider === "meta")?.status,
      "pending",
    );
  });
});

async function withPrivacyDb(action: (db: AppDatabase) => Promise<void>): Promise<void> {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    await action(db);
  } finally {
    await db.close();
  }
}

async function createAdmin(db: AppDatabase, suffix: string) {
  return await createUser(db, { phoneNumber: `+234809990000${suffix}`, roles: ["ops_admin"], name: `Privacy Admin ${suffix}` });
}

async function seedConversation(
  db: AppDatabase,
  userId: string,
  phoneNumber: string,
  suffix: string,
  provider: "mock" | "meta" = "mock",
): Promise<void> {
  const now = "2026-07-28T00:00:00.000Z";
  const sessionId = `privacy-session-${suffix}`;
  const messageId = `privacy-message-${suffix}`;
  await db.execute(
    `INSERT INTO chat_sessions (
      id, channel, user_id, phone_number, role_context, current_intent, state, metadata_json,
      started_at, last_message_at, conversation_identity, state_version, state_schema_version, automation_status
    ) VALUES ($1, 'whatsapp', $2, $3, 'buyer', 'privacy_request', 'privacy_request_pending', '{}', $4, $5, $6, 1, 1, 'active')`,
    [sessionId, userId, phoneNumber, now, now, `whatsapp:${phoneNumber}`],
  );
  await db.execute(
    `INSERT INTO message_events (
      id, chat_session_id, provider, direction, provider_message_id, message_type, body, raw_payload, created_at
    ) VALUES ($1, $2, $3, 'inbound', $4, 'text', 'Delete my data', $5, $6)`,
    [messageId, sessionId, provider, `provider-message-${suffix}`, JSON.stringify({ from: phoneNumber, text: "Delete my data" }), now],
  );
  await db.execute(
    `INSERT INTO whatsapp_webhook_events (
      id, message_event_id, provider, provider_event_id, payload_json, processed_at
    ) VALUES ($1, $2, $3, $4, $5, $6)`,
    [`privacy-webhook-${suffix}`, messageId, provider, `provider-event-${suffix}`, JSON.stringify({ from: phoneNumber }), now],
  );
}

function memoryStorage(): UploadStorage & { keys(): string[] } {
  const objects = new Map<string, Buffer>();
  return {
    async get(key) {
      const value = objects.get(key);
      if (!value) throw new Error(`Missing object ${key}`);
      return value;
    },
    async put(key, file) {
      if (objects.has(key)) throw new Error(`Duplicate object ${key}`);
      objects.set(key, file.data);
    },
    async remove(key) {
      objects.delete(key);
    },
    keys() {
      return [...objects.keys()];
    },
  };
}

function minimalPng(): Buffer {
  return Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  ]);
}
