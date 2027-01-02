import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { Worker } from "node:worker_threads";

import { dispatchHomesMatchAlert, evaluateHomesListingMatches, evaluateHomesSearchMatches, type HomesMatchAlertCommandPayload } from "../src/homes/homes-matching";
import { createOrResumeHomesListingDraft } from "../src/homes/homes-listings";
import { deleteHomesParticipantData } from "../src/homes/homes-privacy";
import { createOrResumeHomesSearchDraft } from "../src/homes/homes-searches";
import { createHomesAccessProduct } from "../src/homes/homes-access";
import { homesAccessAlertDeliveryPlan } from "../src/homes/mobile-access-passes/access-pass-entitlements";
import { getOutboxCommand } from "../src/shared/durable-queue";
import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { homesErasureAuthority } from "./homes-erasure-fixture";

const tenantId = "neo-homes";
const now = "2026-08-03T13:00:00.000Z";
const publish = (db: AppDatabase, listingId: string, subscriptionId?: string) => evaluateHomesListingMatches(db, {
  tenantId, listingId, subscriptionId, routeId: "homes-primary", channelAddress: { businessAccountId: "waba-homes", phoneNumberId: "phone-homes" },
  sourceEventId: `publish:${listingId}`, traceId: `publish:${listingId}`, now,
});

test("publishing a listing to many matching searches", { timeout: 180_000 }, async (context) => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    await marketplace(db, 60, 15);

    await context.test("takes the same number of database trips for two matches as for sixty", async (context) => {
      await activeSearches(db, 2);
      const few = await trips(context, () => publish(db, "l-1"));
      await activeSearches(db, 60);
      const many = await trips(context, () => publish(db, "l-2"));
      assert.deepEqual([few.result.eligible.length, few.result.queuedAlerts, many.result.eligible.length, many.result.queuedAlerts], [2, 2, 60, 60]);
      assert.equal(many.count, few.count);
      assert.ok(many.count <= 24, `${many.count} trips`);
      assert.deepEqual(many.result.eligible.map((match) => match.subscriptionId), Array.from({ length: 60 }, (_, index) => `s-${String(index + 1).padStart(2, "0")}`), "matches keep search order");
      assert.deepEqual(await db.query(`SELECT c.aggregate_id, c.ordering_sequence, c.priority, c.next_attempt_at, c.status, a.status AS alert, c.canonical_payload_json::jsonb ->> 'toPhoneNumber' = p.canonical_phone AS own_phone
        FROM outbox_commands c JOIN homes_match_alerts a ON a.outbox_command_id = c.id JOIN homes_participants p ON p.id = a.recipient_participant_id WHERE c.aggregate_id IN ('s-01', 's-60') ORDER BY 1, 2`), [
        { aggregate_id: "s-01", ordering_sequence: 0, priority: 100, next_attempt_at: now, status: "pending", alert: "pending", own_phone: true },
        { aggregate_id: "s-01", ordering_sequence: 1, priority: 100, next_attempt_at: now, status: "pending", alert: "pending", own_phone: true },
        { aggregate_id: "s-60", ordering_sequence: 0, priority: 100, next_attempt_at: now, status: "pending", alert: "pending", own_phone: true },
      ]);
      const again = await publish(db, "l-2");
      assert.deepEqual([again.eligible.length, again.queuedAlerts], [60, 0], "a second run queues nothing new");
      assert.deepEqual(await written(db, "l-2"), { matches: 60, alerts: 60, commands: 60, events: 60 });
    });

    await context.test("sends a person one alert per listing, on the first matching search, and none after opting out", async () => {
      await activeSearches(db, 4);
      await db.execute("UPDATE homes_search_subscriptions SET participant_id = 'p-02' WHERE id = 's-03'");
      await db.execute("INSERT INTO homes_mobile_notification_preferences (tenant_id, participant_id, kind, enabled, updated_at) VALUES ($1, 'p-04', 'match_alert', FALSE, $2)", [tenantId, now]);
      const { eligible, queuedAlerts } = await publish(db, "l-3");
      assert.deepEqual([eligible.length, queuedAlerts], [4, 2]);
      assert.deepEqual((await db.query<{ id: string }>("SELECT m.subscription_id AS id FROM homes_match_alerts a JOIN homes_matches m ON m.id = a.match_id WHERE m.listing_id = 'l-3' ORDER BY 1")).map((row) => row.id), ["s-01", "s-02"]);
      await db.execute("UPDATE homes_search_subscriptions SET participant_id = 'p-03' WHERE id = 's-03'");
      await db.execute("DELETE FROM homes_mobile_notification_preferences");
    });

    await context.test("leaves nothing behind when one search in the middle fails, and a retry completes", async () => {
      await activeSearches(db, 5);
      await db.execute("CREATE FUNCTION fail_one_search() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.aggregate_id = 's-03' THEN RAISE EXCEPTION 'one search failed'; END IF; RETURN NEW; END $$");
      await db.execute("CREATE TRIGGER fail_one_search BEFORE INSERT ON outbox_commands FOR EACH ROW EXECUTE FUNCTION fail_one_search()");
      const events = await eventCount(db);
      await assert.rejects(publish(db, "l-4"), /one search failed/);
      assert.deepEqual(await written(db, "l-4"), { matches: 0, alerts: 0, commands: 0, events: 0 });
      assert.equal(await eventCount(db), events);
      await db.execute("DROP FUNCTION fail_one_search() CASCADE");
      assert.equal((await publish(db, "l-4")).queuedAlerts, 5);
      assert.deepEqual(await written(db, "l-4"), { matches: 5, alerts: 5, commands: 5, events: 5 });
    });

    await context.test("waits for a person being erased instead of deadlocking on their search", async () => {
      await activeSearches(db, 3);
      // Erasure locks the person first and their searches afterwards.
      const result = await whileHolding(db, (holder) => holder.query("SELECT id FROM homes_participants WHERE id = 'p-02' FOR UPDATE"), () => publish(db, "l-5"),
        (erasure) => erasure.query("SELECT id FROM homes_search_subscriptions WHERE participant_id = 'p-02' FOR UPDATE NOWAIT"));
      assert.equal(result.queuedAlerts, 3);
    });

    await context.test("a search activated while the listing is published again waits before writing, so neither deadlocks", async () => {
      await activeSearches(db, 3);
      const activated = await whileHolding(db, (holder) => holder.query("SELECT id FROM homes_listings WHERE id = 'l-8' FOR UPDATE"), () => publish(db, "l-8", "s-02"),
        async (publication) => assert.equal((await publish(publication, "l-8")).queuedAlerts, 3));
      assert.deepEqual([activated.eligible.length, activated.queuedAlerts], [1, 0]);
      assert.deepEqual(await written(db, "l-8"), { matches: 3, alerts: 3, commands: 3, events: 3 });
    });

    await context.test("a person whose two searches are refreshed together gets one alert", async () => {
      await activeSearches(db, 4);
      await db.execute("UPDATE homes_search_subscriptions SET participant_id = 'p-03' WHERE id = 's-04'");
      const second = await whileHolding(db, (holder) => publish(holder, "l-9", "s-03"), () => publish(db, "l-9", "s-04"), async () => undefined);
      assert.deepEqual([second.eligible.length, second.queuedAlerts], [1, 0]);
      assert.deepEqual(await written(db, "l-9"), { matches: 2, alerts: 1, commands: 1, events: 1 });
      await db.execute("UPDATE homes_search_subscriptions SET participant_id = 'p-04' WHERE id = 's-04'");
    });

    await context.test("refreshes finish while an alert for the same listing is being sent, even with more of them than connections", async (context) => {
      await activeSearches(db, 14);
      assert.equal((await publish(db, "l-10")).queuedAlerts, 14);
      // One person's alert is still to be queued: that writes, but adds no match, so it must not wait either.
      await db.execute("UPDATE homes_match_alerts SET status = 'failed', outbox_command_id = NULL WHERE recipient_participant_id = 'p-14' AND match_id IN (SELECT id FROM homes_matches WHERE listing_id = 'l-10')");
      const { id } = (await db.queryOne<{ id: string }>("SELECT a.outbox_command_id AS id FROM homes_match_alerts a JOIN homes_matches m ON m.id = a.match_id WHERE m.listing_id = 'l-10' AND a.recipient_participant_id = 'p-01'"))!;
      const command = await getOutboxCommand<HomesMatchAlertCommandPayload>(db, id);
      context.mock.timers.enable({ apis: ["Date"], now: Date.parse(command.nextAttemptAt) });
      let started!: () => void, finish!: () => void;
      const sending = new Promise<void>((resolve) => { started = resolve; });
      const finished = new Promise<void>((resolve) => { finish = resolve; });
      const sent = dispatchHomesMatchAlert(db, command, async () => async () => { started(); await finished; return { providerMessageId: "sent", rawPayload: {} }; });
      let waiting: NodeJS.Timeout | undefined;
      try {
        await Promise.race([sending, sent.then(() => { throw new Error("the alert was not sent"); })]);
        const refreshes = Promise.all(Array.from({ length: 13 }, (_, index) => publish(db, "l-10", `s-${String(index + 2).padStart(2, "0")}`)));
        refreshes.catch(() => undefined);
        const results = await Promise.race([refreshes, new Promise<undefined>((resolve) => { waiting = setTimeout(() => resolve(undefined), 15_000); })]);
        assert.ok(results, "refreshes waited for the alert being sent");
        assert.deepEqual(results.map(({ eligible, queuedAlerts }) => [eligible.length, queuedAlerts]), [...Array(12).fill([1, 0]), [1, 1]]);
      } finally { clearTimeout(waiting); finish(); }
      assert.equal((await sent).providerReference, "sent");
    });

    await context.test("alerts everyone once, in order, when two listings are published together and one of them twice", async () => {
      await activeSearches(db, 20);
      const next = () => db.query<{ id: string; next: number }>("SELECT aggregate_id AS id, next_value::int AS next FROM outbox_aggregate_sequences WHERE aggregate_type = 'homes_subscription' AND aggregate_id <= 's-20' ORDER BY 1");
      const before = await next();
      const results = await Promise.all(["l-6", "l-7", "l-6"].map((id) => db.transaction((transaction) => publish(transaction, id))));
      assert.equal(results.reduce((sum, result) => sum + result.queuedAlerts, 0), 40);
      for (const id of ["l-6", "l-7"]) assert.deepEqual(await written(db, id), { matches: 20, alerts: 20, commands: 20, events: 20 });
      assert.deepEqual(await next(), before.map((row) => ({ ...row, next: row.next + 2 })));
      assert.equal(await db.queryOne("SELECT 1 AS repeated FROM outbox_commands GROUP BY aggregate_type, aggregate_id, ordering_sequence HAVING count(*) > 1 LIMIT 1"), undefined);
    });

    // Last, because an erased person stays erased.
    await context.test("a listing withdrawn after the search read cannot receive a new match", async () => {
      const result = await whileHolding(db,
        (holder) => holder.execute("UPDATE homes_listings SET status = 'withdrawn' WHERE id = 'l-11'"),
        () => publish(db, "l-11", "s-01"), async () => undefined);
      assert.deepEqual(result, { eligible: [], queuedAlerts: 0 });
      assert.deepEqual(await written(db, "l-11"), { matches: 0, alerts: 0, commands: 0, events: 0 });
    });

    await context.test("saves nothing for a person erased while the listing is being published, and alerts everyone else", async () => {
      await activeSearches(db, 4);
      // The matches of l-13 are saved without alerts, so publishing it again only queues alerts.
      await db.execute("INSERT INTO homes_mobile_notification_preferences (tenant_id, participant_id, kind, enabled, updated_at) SELECT $1, participant_id, 'match_alert', FALSE, $2 FROM homes_search_subscriptions WHERE status = 'active'", [tenantId, now]);
      assert.equal((await publish(db, "l-13")).queuedAlerts, 0);
      await db.execute("DELETE FROM homes_mobile_notification_preferences");
      for (const [listingId, erased, others] of [["l-12", "p-02", ["s-01", "s-03", "s-04"]], ["l-13", "p-03", ["s-01", "s-04"]]] as const) {
        const phone = (await db.queryOne<{ canonical_phone: string }>("SELECT canonical_phone FROM homes_participants WHERE id = $1", [erased]))!.canonical_phone;
        const erase = await erasureOf(db, erased);
        const result = await whileHolding(db, erase, () => publish(db, listingId), async () => undefined);
        assert.deepEqual([result.eligible.map((match) => match.subscriptionId), result.queuedAlerts], [others, others.length], listingId);
        assert.deepEqual((await db.query<{ id: string }>("SELECT m.subscription_id AS id FROM homes_match_alerts a JOIN homes_matches m ON m.id = a.match_id JOIN outbox_commands c ON c.id = a.outbox_command_id WHERE m.listing_id = $1 AND a.status = 'pending' ORDER BY 1", [listingId])).map((row) => row.id), others, listingId);
        assert.equal((await erase(db)).alreadyErased, true);
        assert.deepEqual(await db.query("SELECT id FROM homes_match_alerts WHERE recipient_participant_id = $1 AND conversation_identity <> 'erased:' || $1", [erased]), [], "no old conversation identity");
        assert.deepEqual(await db.query("SELECT id FROM outbox_commands WHERE canonical_payload_json LIKE '%' || $1 || '%'", [phone.slice(-10)]), [], "no number in a message");
      }
      assert.deepEqual(await db.query("SELECT id FROM homes_matches WHERE listing_id = 'l-12' AND seeker_participant_id = 'p-02'"), [], "no match");
    });

    await context.test("saves nothing and does not fail when the only matching person is erased while the listing is being published", async () => {
      // l-14 has a new match to save. The match of l-15 is saved, and only its alert is missing.
      for (const [listingId, number, matches] of [["l-14", "05", 0], ["l-15", "06", 1]] as const) {
        await db.execute("UPDATE homes_search_subscriptions SET status = 'paused' WHERE status = 'active'");
        await db.execute("UPDATE homes_search_subscriptions SET status = 'active' WHERE id = $1", [`s-${number}`]);
        if (matches) {
          await db.execute("INSERT INTO homes_mobile_notification_preferences (tenant_id, participant_id, kind, enabled, updated_at) VALUES ($1, $2, 'match_alert', FALSE, $3)", [tenantId, `p-${number}`, now]);
          assert.equal((await publish(db, listingId)).eligible.length, 1);
          await db.execute("DELETE FROM homes_mobile_notification_preferences");
        }
        const { eligible, queuedAlerts } = await whileHolding(db, await erasureOf(db, `p-${number}`), () => publish(db, listingId), async () => undefined);
        assert.deepEqual([eligible, queuedAlerts], [[], 0], listingId);
        assert.deepEqual(await written(db, listingId), { matches, alerts: 0, commands: 0, events: 0 }, listingId);
      }
    });
  } finally { await db.close(); }
});

const refresh = (db: AppDatabase, subscriptionId: string, urgencyAccessEnabled = false) => evaluateHomesSearchMatches(db, {
  tenantId, subscriptionId, urgencyAccessEnabled, routeId: "homes-primary", channelAddress: { businessAccountId: "waba-homes", phoneNumberId: "phone-homes" },
  sourceEventId: `refresh:${subscriptionId}`, traceId: `refresh:${subscriptionId}`, now,
});

test("refreshing a search that has many new listings", { timeout: 180_000 }, async (context) => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    await marketplace(db, 19, 250);
    await activeSearches(db, 19);
    const ids = (await db.query<{ id: string }>("SELECT id FROM homes_listings WHERE status = 'published' ORDER BY id")).map((row) => row.id);
    const alerted = async (subscriptionId: string) => (await db.query<{ id: string }>("SELECT m.listing_id AS id FROM homes_matches m JOIN homes_match_alerts a ON a.match_id = m.id JOIN outbox_commands c ON c.id = a.outbox_command_id WHERE m.subscription_id = $1 ORDER BY c.ordering_sequence", [subscriptionId])).map((row) => row.id);
    const matched = async (subscriptionId: string) => (await db.query<{ id: string; version: number; search: number }>("SELECT listing_id AS id, listing_version AS version, subscription_version AS search FROM homes_matches WHERE subscription_id = $1 ORDER BY listing_id", [subscriptionId]));

    await context.test("saves them in groups of 50 and queues one alert each, in listing order", async (context) => {
      const { result, count } = await trips(context, () => refresh(db, "s-01"));
      assert.deepEqual(result.eligible.map((match) => match.listingId), ids);
      assert.equal(result.queuedAlerts, 250);
      assert.ok(count <= 130, `${count} trips`);
      assert.deepEqual(await alerted("s-01"), ids);
      assert.deepEqual(await db.queryOne("SELECT min(ordering_sequence) AS first, max(ordering_sequence) AS last FROM outbox_commands WHERE aggregate_id = 's-01'"), { first: 0, last: 249 });
      assert.equal((await db.query("SELECT 1 FROM homes_matches WHERE subscription_id = 's-01' GROUP BY xmin::text")).length, 5, "transactions");
    });

    await context.test("waits for a listing that is in use without holding any other, and keeps its place in the order", async () => {
      const result = await whileHolding(db, (holder) => holder.query("SELECT id FROM homes_listings WHERE id = $1 FOR UPDATE", [ids[120]]), () => refresh(db, "s-02"), async (holder) => {
        assert.equal((await holder.query("SELECT id FROM homes_listings WHERE status = 'published' FOR UPDATE NOWAIT")).length, 250);
        await holder.query("SELECT id FROM homes_search_subscriptions WHERE id = 's-02' FOR UPDATE NOWAIT");
      });
      assert.deepEqual(result.eligible.map((match) => match.listingId), ids);
      assert.deepEqual(await alerted("s-02"), ids);
    });

    await context.test("waits for a lister who is being changed without holding the other listings or the search", async () => {
      const result = await whileHolding(db, (holder) => holder.query("SELECT id FROM homes_participants WHERE id = (SELECT owner_participant_id FROM homes_listings WHERE id = $1) FOR UPDATE", [ids[0]]), () => refresh(db, "s-03"),
        async (holder) => {
          await holder.query("SELECT id FROM homes_listings WHERE id = ANY($1::text[]) FOR UPDATE NOWAIT", [ids.slice(1)]);
          // Delivery holds a listing and waits for the search, and erasing the lister waits for that listing.
          await holder.query("SELECT id FROM homes_search_subscriptions WHERE id = 's-03' FOR UPDATE NOWAIT");
        });
      assert.equal(result.queuedAlerts, 250);
    });

    await context.test("waits for the person before it takes their search, as erasure and search changes do", async () => {
      const result = await whileHolding(db, (holder) => holder.query("SELECT id FROM homes_participants WHERE id = 'p-04' FOR UPDATE"), () => refresh(db, "s-04"),
        (holder) => holder.query("SELECT id FROM homes_search_subscriptions WHERE id = 's-04' FOR UPDATE NOWAIT"));
      assert.equal(result.queuedAlerts, 250);
    });

    await context.test("saves nothing for what changed after it was read", async () => {
      await refresh(beforeTransaction(db, () => db.execute("UPDATE homes_listings SET version = version + 1 WHERE id = $1", [ids[3]])), "s-05");
      const saved = await matched("s-05");
      assert.deepEqual(saved.map((row) => row.id), ids);
      const { version } = (await db.queryOne<{ version: number }>("SELECT version FROM homes_listings WHERE id = $1", [ids[3]]))!;
      assert.equal(saved.find((row) => row.id === ids[3])?.version, version);
      await refresh(beforeTransaction(db, () => db.execute("UPDATE homes_listings SET status = 'withdrawn' WHERE id = $1", [ids[5]])), "s-13");
      assert.deepEqual((await matched("s-13")).map((row) => row.id), ids.filter((id) => id !== ids[5]));
      await db.execute("UPDATE homes_listings SET status = 'published' WHERE id = $1", [ids[5]]);

      const { version: before } = (await db.queryOne<{ version: number }>("SELECT version FROM homes_search_subscriptions WHERE id = 's-06'"))!;
      await refresh(beforeTransaction(db, () => db.execute("UPDATE homes_search_subscriptions SET version = version + 1 WHERE id = 's-06'")), "s-06");
      assert.deepEqual([...new Set((await matched("s-06")).map((row) => row.search))], [before + 1]);
      for (const [id, change] of [["s-07", "status = 'paused'"], ["s-08", "notification_consent = FALSE, notification_consent_at = NULL, notification_consent_event_id = NULL"]] as const) {
        assert.deepEqual(await refresh(beforeTransaction(db, () => db.execute(`UPDATE homes_search_subscriptions SET ${change} WHERE id = $1`, [id])), id), { eligible: [], queuedAlerts: 0 });
        assert.deepEqual(await matched(id), [], change);
      }
    });

    await context.test("keeps the timing and priority of the person's pass", async () => {
      const product = await createHomesAccessProduct(db, { tenantId, code: "pass", version: 1, durationHours: 24, benefits: ["instant_alerts", "priority_processing"], status: "active", now });
      await db.execute(`INSERT INTO homes_access_grants (id, tenant_id, participant_id, product_id, product_version, benefits_json, source, status, review_digest, starts_at, expires_at, created_at, updated_at)
        VALUES ('pass', $1, 'p-14', $2, 1, '["instant_alerts","priority_processing"]', 'promotion', 'active', 'pass', $3, '2026-08-04T12:00:00.000Z', $3, $3)`, [tenantId, product.id, now]);
      const seen = [];
      for (const [person, id] of [["p-14", "s-14"], ["p-12", "s-12"]] as const) {
        const plan = await homesAccessAlertDeliveryPlan(db, { tenantId, participantId: person, listedAt: now, now });
        await refresh(db, id, true);
        assert.deepEqual(await db.query("SELECT priority, next_attempt_at AS after, count(*)::int AS count FROM outbox_commands WHERE aggregate_id = $1 GROUP BY 1, 2", [id]), [{ priority: plan.priority, after: plan.deliverAfter, count: 250 }]);
        seen.push(plan.priority, plan.deliverAfter);
      }
      assert.equal(new Set(seen).size, 4, "a pass changes both");
    });

    await context.test("one listing that cannot be saved fails the refresh there, after those before it were saved", async () => {
      await db.execute(`CREATE FUNCTION fail_one_listing() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.listing_id = '${ids[102]}' THEN RAISE EXCEPTION 'one listing failed'; END IF; RETURN NEW; END $$`);
      await db.execute("CREATE TRIGGER fail_one_listing BEFORE INSERT ON homes_matches FOR EACH ROW EXECUTE FUNCTION fail_one_listing()");
      await assert.rejects(refresh(db, "s-09"), /one listing failed/);
      assert.deepEqual(await alerted("s-09"), ids.slice(0, 102));
      await db.execute("DROP FUNCTION fail_one_listing() CASCADE");
      assert.equal((await refresh(db, "s-09")).queuedAlerts, 148);
      assert.deepEqual(await alerted("s-09"), ids);
    });

    await context.test("leaves a listing that somebody waits for out of the group", async () => {
      // One refresh still holds the listing, so its owner waits. Joining that lock would keep the owner waiting for this group too.
      let held!: () => void, finish!: () => void;
      const holding = new Promise<void>((resolve) => { held = resolve; }), finished = new Promise<void>((resolve) => { finish = resolve; });
      const first = db.transaction(async (transaction) => { await transaction.query("SELECT id FROM homes_listings WHERE id = $1 FOR KEY SHARE", [ids[20]]); held(); await finished; });
      await holding;
      const owner = db.transaction((transaction) => transaction.query("SELECT id FROM homes_listings WHERE id = $1 FOR UPDATE", [ids[20]]));
      try {
        for (let tries = 0; !(await db.queryOne("SELECT 1 AS waiting FROM pg_locks WHERE locktype = 'tuple' AND relation = 'homes_listings'::regclass")); tries++) { assert.ok(tries < 500, "the owner never waited"); await new Promise((resolve) => setTimeout(resolve, 20)); }
        assert.equal((await refresh(db, "s-15")).queuedAlerts, 250);
      } finally { finish(); await Promise.all([first, owner]); }
      assert.deepEqual(await alerted("s-15"), ids);
      const together = await db.queryOne("SELECT count(*)::int AS count FROM homes_matches WHERE subscription_id = 's-15' AND xmin = (SELECT xmin FROM homes_matches WHERE subscription_id = 's-15' AND listing_id = $1)", [ids[20]]);
      assert.deepEqual(together, { count: 1 });
    });

    await context.test("logs a group that fails, and stops grouping after two in a row", async (context) => {
      const log = context.mock.method(console, "error", () => undefined);
      const always = failingGroups(db, () => new TypeError("Cannot read properties of undefined (reading 'connection')"));
      assert.equal((await refresh(always.db, "s-16")).queuedAlerts, 250);
      assert.equal(always.attempts(), 2);
      assert.deepEqual(log.mock.calls.map((call) => call.arguments), Array(2).fill(["homes.matching.group_failed", "TypeError"]));
      assert.deepEqual(await alerted("s-16"), ids);

      const sometimes = failingGroups(db, (attempt) => attempt % 2 ? Object.assign(new Error("deadlock detected"), { code: "40P01" }) : undefined);
      assert.equal((await refresh(sometimes.db, "s-17")).queuedAlerts, 250);
      assert.ok(sometimes.attempts() > 5, `${sometimes.attempts()} groups`);
      assert.deepEqual(log.mock.calls.at(-1)?.arguments, ["homes.matching.group_failed", "40P01"]);
      assert.deepEqual(await alerted("s-17"), ids);
    });

    await context.test("does not go on one by one when the database or the connection failed", async (context) => {
      const log = context.mock.method(console, "error", () => undefined);
      for (const failure of [Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" }), new Error("Connection terminated unexpectedly")]) {
        const second = failingGroups(db, (attempt) => attempt === 2 ? failure : undefined);
        await assert.rejects(refresh(second.db, "s-18"), failure);
        assert.equal(second.attempts(), 2);
      }
      assert.deepEqual(log.mock.calls.map((call) => call.arguments[1]), ["57014", "Error"]);
      assert.deepEqual(await alerted("s-18"), ids.slice(0, 100));
      assert.equal((await refresh(db, "s-18")).queuedAlerts, 150);
      assert.deepEqual(await alerted("s-18"), ids);
    });

    await context.test("a person whose two searches are refreshed together gets one alert for each listing", async () => {
      await db.execute("UPDATE homes_search_subscriptions SET participant_id = 'p-10' WHERE id = 's-11'");
      const second = await whileHolding(db, (holder) => refresh(holder, "s-10"), () => refresh(db, "s-11"), async () => undefined);
      assert.deepEqual([second.eligible.length, second.queuedAlerts, (await alerted("s-10")).length, (await alerted("s-11")).length], [250, 0, 250, 0]);
    });

    await context.test("does not wait for an alert that is being sent when there is no new match, also when an alert is missing", async () => {
      await refresh(db, "s-12");
      await db.execute("UPDATE homes_match_alerts SET status = 'failed', outbox_command_id = NULL WHERE match_id = (SELECT id FROM homes_matches WHERE subscription_id = 's-12' AND listing_id = $1)", [ids[7]]);
      // Delivery holds the listing and the search for as long as the send takes.
      let locked!: () => void, finish!: () => void, waiting: NodeJS.Timeout | undefined;
      const holding = new Promise<void>((resolve) => { locked = resolve; });
      const finished = new Promise<void>((resolve) => { finish = resolve; });
      const sending = db.transaction(async (transaction) => {
        await transaction.query("SELECT id FROM homes_listings WHERE id = $1 FOR SHARE", [ids[7]]);
        await transaction.query("SELECT id FROM homes_search_subscriptions WHERE id = 's-12' FOR UPDATE");
        locked(); await finished;
      });
      try {
        await holding;
        const result = await Promise.race([refresh(db, "s-12"), new Promise<undefined>((resolve) => { waiting = setTimeout(() => resolve(undefined), 10_000); })]);
        assert.ok(result, "the refresh waited for the alert being sent");
        assert.deepEqual([result.eligible.length, result.queuedAlerts], [250, 1]);
      } finally { clearTimeout(waiting); finish(); await sending; }
    });

    await context.test("queues no missing alert, and logs no failed group, for a person who is erased meanwhile", async (context) => {
      // Every match of s-12 is saved by now, so the group only has an alert to queue.
      const log = context.mock.method(console, "error", () => undefined);
      await db.execute("UPDATE homes_match_alerts SET status = 'failed', outbox_command_id = NULL WHERE match_id = (SELECT id FROM homes_matches WHERE subscription_id = 's-12' AND listing_id = $1)", [ids[7]]);
      const erase = await erasureOf(db, "p-12");
      assert.equal((await refresh(beforeTransaction(db, () => erase(db)), "s-12")).queuedAlerts, 0);
      assert.deepEqual(log.mock.calls.map((call) => call.arguments), []);
      assert.deepEqual(await db.query("SELECT id FROM homes_match_alerts WHERE recipient_participant_id = 'p-12' AND (status = 'pending' OR conversation_identity <> 'erased:p-12')"), []);
    });

    await context.test("stays with one by one on the next pages after two failed groups", async (context) => {
      context.mock.method(console, "error", () => undefined);
      await db.execute("INSERT INTO homes_listings SELECT r.* FROM homes_listings l, generate_series(1, 260) n, jsonb_populate_record(l, jsonb_build_object('id', 'more-' || n, 'source_event_id', 'more-' || n)) r WHERE l.id = $1", [ids[0]]);
      const always = failingGroups(db, () => new TypeError("a mistake in the group code"));
      assert.equal((await refresh(always.db, "s-19")).queuedAlerts, 510);
      assert.equal(always.attempts(), 2);
    });
  } finally { await db.close(); }
});

/** The published listings of one lister, and `searches` people with one matching search each. */
async function marketplace(db: AppDatabase, searches: number, listings = 11): Promise<void> {
  const draft = { tenantId, sourceRouteId: "homes-primary", now: "2026-08-03T10:00:00.000Z" };
  const { listing } = await createOrResumeHomesListingDraft(db, { ...draft, actorId: "lister", phoneNumber: "+2348000000001", conversationIdentity: "homes:lister", sourceEventId: "listing", traceId: "listing" });
  const { subscription, participant } = await createOrResumeHomesSearchDraft(db, { ...draft, actorId: "seeker", phoneNumber: "+2348000000002", conversationIdentity: "homes:seeker", sourceEventId: "search", traceId: "search" });
  await db.execute(`INSERT INTO homes_listings SELECT r.* FROM homes_listings l, generate_series(1, $3::int) n, jsonb_populate_record(l, jsonb_build_object('id', 'l-' || n, 'source_event_id', 'listing-' || n, 'status', 'published', 'apartment_type', 'Two-bedroom flat',
    'area_label', 'Yaba, Lagos', 'rent_minor_units', 350000000, 'rent_period', 'annual', 'rent_periods_due_upfront', 1, 'currency', 'NGN', 'fees_confirmed', TRUE, 'availability_date', '2026-09-01', 'published_at', $2::text)) r WHERE l.id = $1`, [listing.id, now, listings]);
  await db.execute("INSERT INTO homes_participants SELECT r.* FROM homes_participants p, generate_series(1, $2::int) n, jsonb_populate_record(p, jsonb_build_object('id', 'p-' || lpad(n::text, 2, '0'), 'user_id', NULL, 'canonical_phone', '+23481' || lpad(n::text, 8, '0'))) r WHERE p.id = $1", [participant.id, searches]);
  await db.execute(`INSERT INTO homes_search_subscriptions SELECT r.* FROM homes_search_subscriptions s, generate_series(1, $2::int) n, jsonb_populate_record(s, jsonb_build_object('id', 's-' || lpad(n::text, 2, '0'), 'participant_id', 'p-' || lpad(n::text, 2, '0'),
    'conversation_identity', 'homes:' || n, 'source_event_id', 'search-' || n, 'status', 'paused', 'apartment_type', 'Two-bedroom flat', 'area_label', 'Yaba, Lagos', 'max_rent_minor_units', 400000000, 'max_rent_period', 'annual', 'currency', 'NGN', 'fee_treatment', 'rent_only',
    'move_in_start', '2026-09-01', 'move_in_end', '2026-09-30', 'notification_preference', 'standard', 'notification_consent', TRUE, 'notification_consent_at', $3::text, 'notification_consent_event_id', 'consent-' || n, 'activated_at', $3::text)) r WHERE s.id = $1`, [subscription.id, searches, now]);
}

async function trips<T>(context: TestContext, action: () => Promise<T>): Promise<{ result: T; count: number }> {
  const post = context.mock.method(Worker.prototype, "postMessage");
  const result = await action();
  const count = post.mock.callCount();
  post.mock.restore();
  return { result, count };
}

/** Runs `hold` in a transaction, starts `action` outside it, waits until that is blocked, then runs `next` in the same transaction. */
async function whileHolding<T>(db: AppDatabase, hold: (holder: AppDatabase) => Promise<unknown>, action: () => Promise<T>, next: (holder: AppDatabase) => Promise<unknown>): Promise<T> {
  let locked!: (pid: number) => void, release!: () => void;
  const holding = new Promise<number>((resolve) => { locked = resolve; });
  const released = new Promise<void>((resolve) => { release = resolve; });
  const holder = db.transaction(async (transaction) => {
    await hold(transaction);
    locked((await transaction.queryOne<{ pid: number }>("SELECT pg_backend_pid() AS pid"))!.pid);
    await released;
    await next(transaction);
  });
  const pid = await holding;
  const waiting = action();
  try {
    for (let tries = 0; !(await db.queryOne("SELECT 1 AS blocked FROM pg_locks WHERE NOT granted AND $1 = ANY(pg_blocking_pids(pid))", [pid])); tries++) {
      assert.ok(tries < 500, "the action never waited for the lock");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  } finally { release(); }
  return (await Promise.all([waiting, holder]))[0];
}

/** The erasure of one person, ready to run in any transaction. Running it again changes nothing. */
async function erasureOf(db: AppDatabase, participantId: string) {
  const authority = await homesErasureAuthority(db, tenantId, participantId);
  return (erasure: AppDatabase) => deleteHomesParticipantData(erasure, { tenantId, participantId, actorId: "homes-privacy", sourceEventId: `erase:${participantId}`, traceId: `erase:${participantId}`, authority });
}

/** Runs `change` once, just before the first transaction begins: everything was read, and nothing is locked yet. */
function beforeTransaction(db: AppDatabase, change: () => Promise<unknown>): AppDatabase {
  let waiting: typeof change | undefined = change;
  return new Proxy(db, { get(target, key) {
    const value = Reflect.get(target, key);
    if (key === "transaction") return async (...args: Parameters<AppDatabase["transaction"]>) => {
      const run = waiting; waiting = undefined; await run?.();
      return await target.transaction(...args);
    };
    return typeof value === "function" ? value.bind(target) : value;
  } });
}

/** Every group asks `failure` with its number, from 1, before it locks its listings. */
function failingGroups(db: AppDatabase, failure: (attempt: number) => Error | undefined): { db: AppDatabase; attempts: () => number } {
  let attempts = 0;
  const watched = (target: AppDatabase): AppDatabase => new Proxy(target, { get(inner, key) {
    const value = Reflect.get(inner, key);
    if (key === "transaction") return (action: (transaction: AppDatabase) => unknown) => inner.transaction((transaction) => action(watched(transaction)));
    if (key === "query") return async (sql: string, params?: unknown[]) => {
      const error = sql.includes("SKIP LOCKED") ? failure(++attempts) : undefined;
      if (error) throw error;
      return await inner.query(sql, params);
    };
    return typeof value === "function" ? value.bind(inner) : value;
  } });
  return { db: watched(db), attempts: () => attempts };
}

async function activeSearches(db: AppDatabase, count: number): Promise<void> {
  await db.execute("UPDATE homes_search_subscriptions SET status = CASE WHEN id <= 's-' || lpad($1::text, 2, '0') THEN 'active' ELSE 'paused' END WHERE id LIKE 's-%'", [String(count)]);
}

async function eventCount(db: AppDatabase): Promise<number> {
  return (await db.queryOne<{ count: number }>("SELECT count(*)::int AS count FROM homes_connection_events"))!.count;
}

async function written(db: AppDatabase, listingId: string) {
  return await db.queryOne(`SELECT count(DISTINCT m.id)::int AS matches, count(DISTINCT a.id)::int AS alerts, count(DISTINCT c.id)::int AS commands, count(DISTINCT e.id)::int AS events
    FROM homes_matches m LEFT JOIN homes_match_alerts a ON a.match_id = m.id LEFT JOIN outbox_commands c ON c.id = a.outbox_command_id
      LEFT JOIN homes_connection_events e ON e.subject_id = a.id AND e.event_type = 'match_alert_queued' WHERE m.listing_id = $1`, [listingId]);
}

for (const saved of [false, true]) test(`owner erasure during refresh blocks a late ${saved ? "alert for a saved match" : "match and alert"}`, { timeout: 30_000 }, async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    await marketplace(db, 1);
    await activeSearches(db, 1);
    const owner = (await db.queryOne<{ id: string }>("SELECT owner_participant_id AS id FROM homes_listings WHERE id = 'l-1'"))!.id;
    const authority = await homesErasureAuthority(db, tenantId, owner);
    // An alert queued before erasure must be suppressed, even if the worker runs later.
    assert.equal((await publish(db, "l-2")).queuedAlerts, 1);
    if (saved) {
      await db.execute("INSERT INTO homes_mobile_notification_preferences (tenant_id, participant_id, kind, enabled, updated_at) VALUES ($1, 'p-01', 'match_alert', FALSE, $2)", [tenantId, now]);
      assert.equal((await publish(db, "l-1")).queuedAlerts, 0);
      await db.execute("DELETE FROM homes_mobile_notification_preferences WHERE participant_id = 'p-01'");
    }
    const refreshed = await whileHolding(db,
      (holder) => deleteHomesParticipantData(holder, { tenantId, participantId: owner, actorId: "homes-privacy", sourceEventId: "erase-owner", traceId: "erase-owner", authority }),
      () => publish(db, "l-1", "s-01"), async () => undefined);
    assert.deepEqual(refreshed, { eligible: [], queuedAlerts: 0 });
    assert.deepEqual(await written(db, "l-1"), { matches: Number(saved), alerts: 0, commands: 0, events: 0 });
    assert.deepEqual(await db.query("SELECT id FROM homes_matches WHERE status = 'eligible'"), []);
    const alert = await db.queryOne<{ status: string; id: string }>("SELECT status, outbox_command_id AS id FROM homes_match_alerts");
    assert.equal(alert?.status, "suppressed");
    const command = await getOutboxCommand<HomesMatchAlertCommandPayload>(db, alert!.id);
    await dispatchHomesMatchAlert(db, command, async () => assert.fail("withdrawn listing was sent"));
  } finally { await db.close(); }
});

for (const saved of [false, true]) test(`group refresh skips an erased owner and preserves order for ${saved ? "saved" : "new"} matches`, { timeout: 30_000 }, async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    await marketplace(db, 2, 3);
    await activeSearches(db, 1);
    await db.execute("UPDATE homes_listings SET owner_participant_id = 'p-02' WHERE id = 'l-2'");
    if (saved) {
      await db.execute("INSERT INTO homes_mobile_notification_preferences (tenant_id, participant_id, kind, enabled, updated_at) VALUES ($1, 'p-01', 'match_alert', FALSE, $2)", [tenantId, now]);
      assert.equal((await refresh(db, "s-01")).eligible.length, 3);
      await db.execute("DELETE FROM homes_mobile_notification_preferences WHERE participant_id = 'p-01'");
    }
    const result = await whileHolding(db, await erasureOf(db, "p-02"), () => refresh(db, "s-01"), async () => undefined);
    assert.deepEqual(result.eligible.map(match => match.listingId), ["l-1", "l-3"]);
    assert.equal(result.queuedAlerts, 2);
    assert.deepEqual(await written(db, "l-2"), { matches: Number(saved), alerts: 0, commands: 0, events: 0 });
    assert.deepEqual(await db.query(`SELECT m.listing_id FROM homes_matches m JOIN homes_match_alerts a ON a.match_id=m.id
      JOIN outbox_commands c ON c.id=a.outbox_command_id ORDER BY c.ordering_sequence`), [{ listing_id: "l-1" }, { listing_id: "l-3" }]);
  } finally { await db.close(); }
});
