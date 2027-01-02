import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, test } from "node:test";
import { createUser } from "../src/commerce/commerce";
import { declineMatch, itemMatchRelevance, itemMatchingQueue } from "../src/commerce/item-matching";
import { changeDemandRequest, createDemandRequest, type DemandRequirements } from "../src/neo-core/demand-requests";
import { enqueueMatch } from "../src/neo-core/item-match-jobs";
import { openDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import { AmbiguousProviderError, receiveInboxEvent, runDurableWorkerOnce } from "../src/shared/durable-queue";
import { defineChannelRoute } from "../src/shared/platform/channel-routing";
import { createDomainQueueDirectory, dispatchDomainOutbox } from "../src/shared/platform/domain-queue";
import { dispatchNotification, NotificationRejectedError, recordNotificationQueueFailure, type NotificationRuntime } from "../src/shared/notifications/dispatch";
import { applyNotificationCommand, notificationRouteBinding, parseNotificationCommand, recordNotificationIngress, setNotificationPurposeConsent } from "../src/shared/notifications/preferences";
import { publishNotificationIntent, sweepNotificationDigests } from "../src/shared/notifications/store";
import { proposeNotificationTemplate, saveNotificationTemplateSnapshot } from "../src/shared/notifications/templates";
import { createNotificationWhatsAppAdapter } from "../src/shared/notifications/whatsapp";
import { mockWhatsAppProvider } from "../src/shared/whatsapp-provider";
import type { WhatsAppOutboundMessage } from "../src/shared/whatsapp-contracts";
import type { NotificationIntent } from "../src/shared/notifications/contract";
import { approvePersonalItem } from "./personal-approval-fixture";
import "./support/block-network";

const route = defineChannelRoute({
  schemaVersion: "neo-channel-route-v1", routeId: "commerce-test", channel: "whatsapp", provider: "meta",
  accountId: "test-business", addressId: "test-number", tenantId: "neo", domain: "commerce", environment: "test",
  eventContractVersion: "neo-commerce-provider-events-v1", turnContractVersion: "neo-commerce-whatsapp-turn-v1", enabled: true,
  operationalProfile: {
    displayAddress: "+2348019000011", credentialProfileId: "fake", credentialVersion: "v1", featureProfileId: "test",
    templateProfileId: "test", flowProfileId: "test", evidenceProfileId: "test",
  },
});
const schema = "neo_test_" + randomUUID().replaceAll("-", "");
const connect = (dropSchemaOnClose = false) => openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose });
const db = connect(true);
let peer: AppDatabase;
const routes = new Map([[route.routeId, route]]);
const purpose = "item_match_alerts";
const messages: WhatsAppOutboundMessage[] = [];
const adapter = createNotificationWhatsAppAdapter({ ...mockWhatsAppProvider, sendMessage(message) {
  messages.push(message);
  return { providerMessageId: randomUUID(), rawPayload: {} };
} });
const blocked = new Set<string>();
const approved = async (_tx: AppDatabase, ref: string) => !blocked.has(ref);
const publicItemLink = async (_tx: AppDatabase, ref: string, v: number) => `https://example.invalid/i/${ref}/v/${v}`;
const options = { environment: "test", routes, publicItemLink };
let buyer: string, owner: string, now: string, runtime: NotificationRuntime;
const clock = () => now;
const later = (minutes: number) => new Date(Date.parse(now) + minutes * 60000).toISOString();
before(async () => {
  await runMigrations(db);
  peer = connect();
  owner = (await createUser(db, { phoneNumber: "+2348095910001", roles: ["buyer"] })).id;
  buyer = (await createUser(db, { phoneNumber: "+2348095910002", roles: ["buyer"] })).id;
  await proposeNotificationTemplate(db, route, { name: "fixture_match", language: "en", version: 1, purpose, category: "marketing",
    eventTypes: ["item_match"], variables: [{ field: "count", maxLength: 3, sensitivity: "public" }], quickReplies: [] });
});
after(async () => { await peer?.close(); await db.close(); });
beforeEach(async () => {
  blocked.clear();
  messages.length = 0;
  now = new Date(Date.now() + 86400000).toISOString().slice(0, 10) + "T11:00:00.000Z";
  runtime = { enabled: true, environment: "test", routes, adapters: new Map([[route.routeId, adapter]]), clock,
    hasBudget: async () => true, stillRelevant: itemMatchRelevance(approved, publicItemLink) };
  await db.execute("DELETE FROM neo_notification_ingress");
  await db.execute("DELETE FROM neo_notification_intents");
  await db.execute("DELETE FROM neo_notification_deliveries");
  await db.execute("DELETE FROM outbox_commands");
  await db.execute("DELETE FROM neo_demand_requests");
  await db.execute("DELETE FROM neo_personal_items");
  await db.execute("DELETE FROM neo_notification_preferences");
  await db.execute("DELETE FROM neo_notification_windows");
  await db.execute("INSERT INTO neo_notification_windows (participant_id, route_id, route_binding, last_inbound_at) VALUES ($1,$2,$3,$4)",
    [buyer, route.routeId, notificationRouteBinding(route), later(-10)]);
  await setNotificationPurposeConsent(db, buyer, purpose, true);
  await db.execute("UPDATE neo_notification_templates SET last_verified_at=NULL");
  await saveNotificationTemplateSnapshot(db, route, [{ name: "fixture_match", language: "en", version: 1,
    status: "approved", category: "marketing", bodyVariableCount: 1, quickReplyIndices: [] }], later(-60));
});
async function tick(queue = itemMatchingQueue(approved, options), dispatch = false, connection = db) {
  const directory = createDomainQueueDirectory(queue);
  const result = await runDurableWorkerOnce(connection, {
    notificationsEnabled: dispatch, inbox: () => assert.fail("unexpected inbox"),
    outbox: async command => {
      if (dispatch) await dispatchNotification(connection, command, runtime);
      else await dispatchDomainOutbox(connection, directory, command);
    },
    afterOutboxFailure: (command) => recordNotificationQueueFailure(connection, command, now),
  }, { workerId: randomUUID(), now, clock });
  return result.outbox;
}
const deliver = () => tick(undefined, true);
const intents = () => db.query<{ intent: NotificationIntent; suppressed_reason: string | null }>(
  "SELECT intent, suppressed_reason FROM neo_notification_intents ORDER BY ordinal");
async function request(notify: DemandRequirements["notify"] = "each_match", area = "Tanke", user = buyer) {
  const { request } = await createDemandRequest(db, user, { sourceKey: randomUUID(), requirements: {
    product: "loafers", condition: "any", location: { area, flexibility: "anywhere" }, priceCeiling: null, notify: "none",
  } });
  const active = await changeDemandRequest(db, user, request.id, "confirm", request.version);
  if (notify === "none") return active;
  await match(); // Confirmation is silent. Only this fixture models a later explicit choice.
  const version = active.version + 1;
  await db.transaction(async tx => {
    const update = await tx.execute(`UPDATE neo_demand_requests SET version=version+1,
      requirements=jsonb_set(requirements,'{notify}',to_jsonb($3::text)),updated_at=clock_timestamp()
      WHERE id=$1 AND version=$2 AND state='active' AND requirements->>'notify'='none'`, [active.id, active.version, notify]);
    assert.equal(update.changes, 1);
    await enqueueMatch(tx, { requestId: active.id, version, after: "" });
  });
  return { ...active, version };
}
async function item(priceKobo = 500000, reference: string = randomUUID(), version = 1) {
  const facts = { name: "loafers", condition: "used", area: "Tanke", quantity: 1, fulfilment: "pickup", faults: [], priceKobo };
  await db.execute(`INSERT INTO neo_personal_items(reference, participant_id, version, state, facts, web_facts, expires_at)
    VALUES ($1,$2,$3,'published','{}',$4,$5) ON CONFLICT (reference) DO UPDATE SET version=$3, web_facts=$4`,
  [reference, owner, version, JSON.stringify(facts), later(7200)]);
  // The real public read requires a staff approval bound to this exact version.
  await approvePersonalItem(db, reference, facts, "neo", version);
  await enqueueMatch(db, { reference, version, after: "" });
  return reference;
}
async function match() {
  const job = await tick();
  assert.equal(job?.status, "completed", job?.errorMessage ?? "unexpected job status");
}
async function queued() {
  await request();
  await match();
  const ref = await item();
  await match();
  assert.equal((await intents()).length, 1);
  return ref;
}

test("Verified window inside a session still uses a marketing template with one link and no private facts", async () => {
  const ref = await queued();
  assert.equal((await intents())[0].suppressed_reason, null);
  await deliver();
  assert.equal(messages.length, 1);
  assert.equal(messages[0].messageType, "template");
  assert.ok(JSON.stringify(messages[0].template).includes(await publicItemLink(db, ref, 1)));
  assert.doesNotMatch(JSON.stringify(messages), /loafers|Tanke|500000/);
});

for (const gate of ["disabled", "none", "no consent", "no route", "no link", "no approval"]) {
  test(`no intent with ${gate}`, async () => {
    await request(gate === "none" ? "none" : "each_match");
    await match();
    const ref = await item();
    if (gate === "no consent") await setNotificationPurposeConsent(db, buyer, purpose, false);
    if (gate === "no route") await db.execute("DELETE FROM neo_notification_windows");
    if (gate === "no approval") blocked.add(ref);
    const config = gate === "no link" ? { ...options, publicItemLink: async () => undefined } : options;
    const job = await tick(itemMatchingQueue(approved, gate === "disabled" ? undefined : config));
    assert.equal(job?.status, "completed");
    assert.deepEqual(await intents(), []);
  });
}

for (const gate of ["sold", "withdrawn", "expired", "repriced", "cancelled", "edited", "silenced", "approval", "hook",
  "link", "STOP", "stop promotions", "stop item alerts", "consent", "stale template", "paused template", "invalid key"]) {
  test(`dispatch checks ${gate} before any attempt`, async () => {
    const ref = await queued();
    switch (gate) {
      case "sold": case "withdrawn": await db.execute("UPDATE neo_personal_items SET version=version+1,state=$1", [gate]); break;
      case "expired": await db.execute("UPDATE neo_personal_items SET version=version+1,expires_at=now()"); break;
      case "repriced": await db.execute("UPDATE neo_personal_items SET version=version+1"); break;
      case "cancelled": await db.execute("UPDATE neo_demand_requests SET version=version+1,state='cancelled'"); break;
      case "edited": await db.execute(`UPDATE neo_demand_requests SET version=version+1,requirements=requirements || '{"product":"boots"}'`); break;
      case "silenced": await db.execute(`UPDATE neo_demand_requests SET version=version+1,requirements=requirements || '{"notify":"none"}'`); break;
      case "approval": blocked.add(ref); break;
      case "hook": delete runtime.stillRelevant; break;
      case "link": runtime.stillRelevant = itemMatchRelevance(approved, async () => undefined); break;
      case "consent": await setNotificationPurposeConsent(db, buyer, purpose, false); break;
      case "stale template": await db.execute("UPDATE neo_notification_templates SET last_verified_at=now()-interval '7 days'"); break;
      case "paused template": await db.execute("UPDATE neo_notification_templates SET status='paused'"); break;
      case "invalid key": {
        const { intent } = (await intents())[0];
        for (const key of ["bad", `item-match:${randomUUID()}:1:0`, `item-match:${ref}:0:0`]) {
          await assert.rejects(publishNotificationIntent(db, { ...intent, deduplicationKey: key }));
        }
        await db.execute(`UPDATE neo_notification_intents SET intent=intent || '{"deduplicationKey":"bad"}'`);
        break;
      }
      default: await applyNotificationCommand(db, buyer, parseNotificationCommand(gate)!, now);
    }
    assert.equal((await deliver())?.status, "completed");
    assert.equal(messages.length, 0);
    assert.equal(await db.queryOne("SELECT 1 FROM neo_notification_attempts"), undefined);
  });
}

for (const decline of [true, false]) {
  test(`three overlapping requests share one intent after ${decline ? "decline" : "one cancellation"}`, async () => {
    const first = await request();
    await match();
    await request("each_match", "Lagos");
    await match();
    await request("each_match", "Abuja");
    await match();
    await item();
    await match();
    const rows = await db.query<{ id: string }>("SELECT id FROM neo_item_matches");
    assert.equal(rows.length, 3);
    assert.equal((await intents()).length, 1);
    if (decline) await declineMatch(db, buyer, rows[0].id);
    else await changeDemandRequest(db, buyer, first.id, "cancel", first.version);
    await deliver();
    assert.equal(messages.length, decline ? 0 : 1);
  });
}

test("only a lower price after an attempt qualifies again", async () => {
  const ref = await queued();
  await deliver();
  assert.equal(messages.length, 1);
  for (const [version, price] of [[2, 600000], [3, 500000], [4, 490000]]) {
    await item(price, ref, version);
    await match();
    assert.equal((await intents()).length, version === 4 ? 2 : 1);
  }
});

test("latest version supersedes the waiting one", async () => {
  const ref = await queued();
  await item(400000, ref, 2);
  await match();
  assert.deepEqual((await intents()).map(i => i.suppressed_reason), ["superseded", null]);
  await deliver();
  await deliver();
  assert.equal(messages.length, 1);
  assert.ok(JSON.stringify(messages[0].template).includes(await publicItemLink(db, ref, 2)));
});

test("request after listings sends one digest with only the surviving count and first surviving link", async () => {
  for (let i = 0; i < 4; i++) { await item(); await match(); }
  await request();
  await match();
  const refs = (await intents()).map(({ intent }) => {
    assert.equal(intent.delivery.mode, "daily_digest");
    assert.equal(intent.eventType, "item_match");
    return intent.data.reference;
  });
  assert.equal(refs.length, 4);
  await sweepNotificationDigests(db, now);
  blocked.add(refs[0]);
  runtime.stillRelevant = itemMatchRelevance(approved, async (tx, ref, version) =>
    ref === refs[1] ? undefined : publicItemLink(tx, ref, version));
  await deliver();
  assert.equal(messages.length, 1);
  assert.deepEqual(messages[0].template?.components, [
    { type: "body", parameters: [{ type: "text", text: "2" }] },
    { type: "button", sub_type: "url", index: "0", parameters: [{ type: "text", text: await publicItemLink(db, refs[2], 1) }] },
  ]);
});

for (const attempts of [1, 4]) {
  test(`seller held for ${attempts} attempts rolls back before send`, async () => {
    await queued();
    await peer.transaction(async tx => {
      await tx.queryOne("SELECT id FROM users WHERE id=$1 FOR UPDATE", [owner]);
      for (let i = 1; i <= attempts; i++) {
        const job = await deliver();
        assert.equal(job?.status, i === 4 ? "completed" : "retry", job?.errorMessage ?? "unexpected job status");
        assert.equal(job.attempts, i);
        assert.equal((await intents())[0].suppressed_reason, i === 4 ? "match_busy" : null);
        now = later(10);
      }
    });
    assert.equal(messages.length, 0);
    if (attempts < 4) {
      await deliver();
      assert.equal(messages.length, 1);
    }
  });
}

test("a possible acceptance never retries at the same price", async () => {
  const ref = await queued();
  let calls = 0;
  runtime.adapters = new Map([[route.routeId, { prepare(input) {
    return { ...adapter.prepare(input), async send() { calls++; throw new AmbiguousProviderError("timeout"); } };
  } }]]);
  assert.equal((await deliver())?.status, "reconciling");
  await item(500000, ref, 2);
  await match();
  await deliver();
  assert.equal(calls, 1);
  assert.equal((await intents()).length, 1);
});

for (const race of ["lost claim", "another attempt"]) {
  test(`busy recovery leaves the intent unchanged after ${race}`, async () => {
    await queued();
    await db.execute("UPDATE outbox_commands SET attempts=3 WHERE id IN (SELECT outbox_id FROM neo_notification_deliveries)");
    let checked = false;
    runtime.stillRelevant = async () => {
      if (race === "lost claim") now = later(5);
      else await peer.execute(`INSERT INTO neo_notification_attempts
        (id,delivery_id,claim,provider,account_id,address_id,environment,mode,state,currency,started_at,updated_at)
        SELECT $1,id,'peer','meta','test-business','test-number','test','template','started','NGN',$2,$2
        FROM neo_notification_deliveries`, [randomUUID(), now]);
      checked = true;
      throw Object.assign(new Error("busy"), { code: "55P03" });
    };
    await deliver();
    assert.ok(checked);
    assert.equal((await intents())[0].suppressed_reason, null);
    assert.equal(messages.length, 0);
    assert.ok(await db.queryOne("SELECT 1 FROM neo_notification_deliveries WHERE state='queued'"));
  });
}

test("sweep separates purposes and busy exhaustion preserves an unrelated intent in a mixed delivery", async () => {
  await request("daily_digest");
  await match();
  await item();
  await match();
  await setNotificationPurposeConsent(db, buyer, "task_updates", true);
  const [{ intent }] = await intents();
  await publishNotificationIntent(db, {
    ...intent, purpose: "task_updates", eventType: "task_progress", data: { phase: "completed", count: 1 },
    deduplicationKey: randomUUID(), supersedeKey: randomUUID(),
  });
  await sweepNotificationDigests(db, now);
  const rows = await db.query<{ delivery_id: string }>("SELECT delivery_id FROM neo_notification_intents ORDER BY ordinal");
  assert.ok(rows[0].delivery_id && rows[1].delivery_id && rows[0].delivery_id !== rows[1].delivery_id);
  await db.execute("UPDATE neo_notification_intents SET delivery_id=$1", [rows[0].delivery_id]);
  await db.execute(`UPDATE outbox_commands SET attempts=3,priority=1 WHERE id IN
    (SELECT outbox_id FROM neo_notification_deliveries WHERE id=$1)`, [rows[0].delivery_id]);
  await peer.transaction(async tx => {
    await tx.queryOne("SELECT id FROM users WHERE id=$1 FOR UPDATE", [owner]);
    await deliver();
  });
  assert.deepEqual((await intents()).map(row => row.suppressed_reason), ["match_busy", null]);
  await deliver();
  await deliver();
  assert.equal(messages.length, 1);
  assert.equal(messages[0].messageType, "text");
});

test("concurrent workers and redelivery produce one intent", async () => {
  await request();
  await item();
  for (let i = 0; i < 2; i++) {
    if (i) await db.execute("UPDATE outbox_commands SET status='pending' WHERE domain='neo-item-matching'");
    const jobs = await Promise.all([tick(), tick(undefined, false, peer)]);
    assert.deepEqual(jobs.map(job => job?.status), ["completed", "completed"]);
    assert.equal((await intents()).length, 1);
  }
});

test("a newer verified route replaces the pending digest across routes", async () => {
  await request("daily_digest");
  await match();
  const ref = await item();
  await match();
  const next = defineChannelRoute({ ...route, routeId: "second-route" });
  await db.execute("INSERT INTO neo_notification_windows (participant_id, route_id, route_binding, last_inbound_at) VALUES ($1,$2,$3,$4)",
    [buyer, next.routeId, notificationRouteBinding(next), later(-1)]);
  await item(500000, ref, 3);
  const job = await tick(itemMatchingQueue(approved, { ...options, routes: new Map([...routes, [next.routeId, next]]) }));
  assert.equal(job?.status, "completed");
  assert.deepEqual((await intents()).map(i => [i.intent.routeId, i.suppressed_reason]),
    [[route.routeId, "superseded"], [next.routeId, null]]);
});

test("explicit rejection retries only after rechecking approval", async () => {
  const ref = await queued();
  let calls = 0;
  runtime.adapters = new Map([[route.routeId, { prepare(input) {
    return { ...adapter.prepare(input), async send() { calls++; throw new NotificationRejectedError("provider_rejected", true); } };
  } }]]);
  assert.equal((await deliver())?.status, "retry");
  blocked.add(ref);
  now = later(10);
  assert.equal((await deliver())?.status, "completed");
  assert.equal(calls, 1);
  assert.equal((await intents())[0].suppressed_reason, "match_stale");
});

for (const outside of [true, false]) {
  test(`missing template ${outside ? "outside" : "inside"} a session never prepares a send`, async () => {
    await queued();
    if (outside) await db.execute("UPDATE neo_notification_windows SET last_inbound_at=$1", [later(-1500)]);
    await db.execute("UPDATE neo_notification_templates SET status='unavailable'");
    runtime.adapters = new Map([[route.routeId, { prepare() { assert.fail("unexpected preparation"); } }]]);
    assert.equal((await deliver())?.status, "completed");
    assert.ok(await db.queryOne("SELECT 1 FROM neo_notification_deliveries WHERE reason_code='template_unavailable'"));
  });
}

test("sale after the send marker does not wait on the provider", async () => {
  await queued();
  let sold = false;
  runtime.adapters = new Map([[route.routeId, { prepare(input) {
    const prepared = adapter.prepare(input);
    return { ...prepared, async send() {
      assert.ok(await peer.queryOne("SELECT 1 FROM neo_notification_attempts WHERE state='started'"));
      await peer.transaction(async tx => {
        await tx.queryOne("SELECT reference FROM neo_personal_items FOR UPDATE NOWAIT");
        await tx.execute("UPDATE neo_personal_items SET state='sold',version=version+1");
      });
      sold = true;
      return prepared.send();
    } };
  } }]]);
  assert.equal((await deliver())?.status, "completed");
  assert.ok(sold);
  assert.equal(messages.length, 1);
});

// A verified receipt can commit while the buyer lock is held. Only its application waits.
async function receipts(count: number, stop = true, phone = "+2348095910002") {
  await peer.transaction(async tx => {
    for (let i = 1; i <= count; i++) {
      const { event } = await receiveInboxEvent(tx, {
        provider: "meta", eventType: "whatsapp_message", providerEventId: randomUUID(), conversationKey: phone,
        payload: {}, now, completed: { outcome: "processed", result: {} },
      });
      await recordNotificationIngress(tx, event, {
        phone, routeId: route.routeId, routeBinding: notificationRouteBinding(route), occurredAt: now,
        command: stop && i === count ? { kind: "stop_all" } : undefined,
      });
    }
  });
}

for (const mode of ["each_match", "daily_digest"] as const) {
  test(`STOP at receipt 101 prevents ${mode} publication`, async () => {
    await request(mode);
    await match();
    await item();
    await receipts(101);
    await deferredBatch(1);
    await match();
    assert.equal((await intents()).length, 0);
    assert.ok(await db.queryOne("SELECT 1 FROM neo_item_matches"));
  });
}

test("an ordinary backlog preserves the alert", async () => {
  await request();
  await match();
  await item();
  await receipts(101, false);
  await deferredBatch(1);
  await match();
  assert.equal((await intents()).length, 1);
  assert.equal(await db.queryOne("SELECT 1 FROM neo_notification_ingress"), undefined);
});

for (const race of ["at receipt 101", "during relevance"]) {
  test(`verified STOP ${race} leaves no attempt or send`, async () => {
    await queued();
    if (race === "at receipt 101") await receipts(101);
    else {
      const check = runtime.stillRelevant!;
      runtime.stillRelevant = async (...args) => {
        await receipts(1);
        return check(...args);
      };
    }
    await deliver();
    assert.equal(messages.length, 0);
    assert.equal(await db.queryOne("SELECT 1 FROM neo_notification_attempts"), undefined);
    now = later(1);
    await deliver();
    assert.equal(messages.length, 0);
    assert.equal(await db.queryOne("SELECT 1 FROM neo_notification_attempts"), undefined);
    assert.equal((await intents())[0].suppressed_reason, "opted_out");
  });
}

async function deferredBatch(remaining: number) {
  const job = await tick();
  assert.equal(job?.status, "pending");
  assert.equal(job.attempts, 0);
  const row = await db.queryOne<{ n: number }>("SELECT count(*)::int AS n FROM neo_notification_ingress");
  assert.equal(row?.n, remaining);
  now = later(1);
}

for (const outcome of ["ordinary", "STOP", "sale"]) {
  test(`201 receipts with ${outcome} make bounded progress even while the seller is locked`, async () => {
    await request();
    await match();
    await item();
    await receipts(201, outcome === "STOP");
    await peer.transaction(async tx => {
      await tx.queryOne("SELECT id FROM users WHERE id=$1 FOR UPDATE", [owner]);
      await deferredBatch(101);
    });
    await deferredBatch(1);
    assert.equal((await intents()).length, 0);
    if (outcome === "sale") await db.execute("UPDATE neo_personal_items SET state='sold',version=version+1");
    await match();
    assert.equal((await intents()).length, outcome === "ordinary" ? 1 : 0);
    await deliver();
    assert.equal(messages.length, outcome === "ordinary" ? 1 : 0);
  });
}

test("one buyer's backlog does not block or duplicate a later buyer's alert", async () => {
  const other = await createUser(db, { phoneNumber: "+2348095910003", roles: ["buyer"] });
  await db.execute("INSERT INTO neo_notification_windows (participant_id, route_id, route_binding, last_inbound_at) VALUES ($1,$2,$3,$4)",
    [other.id, route.routeId, notificationRouteBinding(route), later(-10)]);
  await setNotificationPurposeConsent(db, other.id, purpose, true);
  await request();
  await match();
  await request("each_match", "Tanke", other.id);
  await match();
  const [early, late] = await db.query<{ participant_id: string; phone_number: string }>(
    "SELECT participant_id,phone_number FROM neo_demand_requests r JOIN users u ON u.id=r.participant_id ORDER BY r.id");
  await item();
  await receipts(201, false, early.phone_number);
  await deferredBatch(101);
  assert.deepEqual((await intents()).map(row => row.intent.participantId), [late.participant_id]);
  await deferredBatch(1);
  await match();
  assert.deepEqual((await intents()).map(row => row.intent.participantId), [late.participant_id, early.participant_id]);
});

test("ordinary receipt during relevance defers once then sends once", async () => {
  await queued();
  const check = runtime.stillRelevant!;
  runtime.stillRelevant = async (...args) => {
    runtime.stillRelevant = check;
    await receipts(1, false);
    return check(...args);
  };
  const job = await deliver();
  assert.equal(job?.status, "pending");
  assert.equal(job.attempts, 0);
  assert.equal(await db.queryOne("SELECT 1 FROM neo_notification_attempts"), undefined);
  now = later(1);
  await deliver();
  assert.equal(messages.length, 1);
  assert.equal((await db.query("SELECT 1 FROM neo_notification_attempts")).length, 1);
  assert.equal((await db.query(`SELECT 1 FROM neo_current_cost_events c
    JOIN neo_notification_attempts a ON a.id=c.attempt_id`)).length, 1);
});

test("request-side backlog defers the page before matching existing items", async () => {
  for (let i = 0; i < 2; i++) { await item(); await match(); }
  await request();
  await receipts(201, false);
  await deferredBatch(101);
  await deferredBatch(1);
  assert.equal((await intents()).length, 0);
  await match();
  assert.deepEqual((await intents()).map(row => row.intent.delivery.mode), ["daily_digest", "daily_digest"]);
});
