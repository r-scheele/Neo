import "./support/block-network";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, test } from "node:test";
import { createUser } from "../src/commerce/commerce";
import { approveDemandAlert, openDemandAlertReview } from "../src/neo-core/demand-alerts";
import { changeDemandRequest, createDemandRequest, getDemandRequest } from "../src/neo-core/demand-requests";
import { openDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import {
  claimNextOutboxCommand, ProviderResponseError, replayOutboxCommand, runDurableWorkerOnce,
} from "../src/shared/durable-queue";
import { applyNotificationCommand, parseNotificationCommand, setNotificationPurposeConsent } from "../src/shared/notifications/preferences";
import { deliverWhatsAppOutboxCommand, reconcileProviderCommandSucceeded } from "../src/shared/provider-runtime";
import { queueDueRetentionAlert } from "../src/shared/retention-notifications";
import { saveBuyerIntent, setBuyerNotificationConsent } from "../src/shared/saved-intents";
import type { WhatsAppOutboundMessage } from "../src/shared/whatsapp-contracts";
import { mockWhatsAppProvider } from "../src/shared/whatsapp-provider";
import { alertRoute, receipt } from "./neo-demand-receipt-fixture";

/*
 * STOP racing the two commit points of #976C. Order is forced, not timed: a holder locks a row the first actor
 * needs after it has taken the participant lock, and the second actor starts only once the first is stuck there.
 */
const schema = "neo_test_" + randomUUID().replaceAll("-", "");
const connect = (dropSchemaOnClose = false) => openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose });
const db = connect(true);
let holder: AppDatabase, first: AppDatabase, second: AppDatabase, buyer: string;
const binding = "review-route";

before(async () => {
  await runMigrations(db);
  holder = connect();
  first = connect();
  second = connect();
  buyer = (await createUser(db, { phoneNumber: "+2348095930002", roles: ["buyer"] })).id;
});
after(async () => { await holder?.close(); await first?.close(); await second?.close(); await db.close(); });
beforeEach(async () => {
  for (const table of ["outbox_commands", "buyer_saved_intents", "buyer_notification_consents", "neo_demand_requests",
    "neo_notification_preferences", "neo_notification_permissions"]) await db.execute(`DELETE FROM ${table}`);
});

const stop = (connection: AppDatabase) =>
  applyNotificationCommand(connection, buyer, parseNotificationCommand("stop")!, new Date().toISOString());
const settled = <T>(work: Promise<T>) => work.then(value => ({ value }), (error: Error) => ({ error }));

async function until(sql: string, params: unknown[], what: string) {
  for (let i = 0; i < 400; i++) {
    const found = await db.queryOne<{ pid: number }>(sql, params);
    if (found) return found.pid;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.fail(what);
}
const blockedBy = (pid: number, what: string) =>
  until("SELECT pid FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))", [pid], what);

/** Starts `one`, stuck on the held row, then `two`, stuck behind `one`; then lets both run. */
async function inOrder<A, B>(lockRow: string, params: unknown[], one: () => Promise<A>, two: () => Promise<B>) {
  let a!: ReturnType<typeof settled<A>>, b!: ReturnType<typeof settled<B>>;
  await holder.transaction(async tx => {
    assert.ok(await tx.queryOne(lockRow, params), "nothing to hold");
    const pid = (await tx.queryOne<{ pid: number }>("SELECT pg_backend_pid() AS pid"))!.pid;
    a = settled(one());
    const stuck = await blockedBy(pid, "the first actor never reached the held row");
    b = settled(two());
    await blockedBy(stuck, "the second actor never waited for the first");
  });
  return [await a, await b] as const;
}

async function waitingChoice() {
  await setNotificationPurposeConsent(db, buyer, "item_match_alerts", true);
  const { request } = await createDemandRequest(db, buyer, { sourceKey: randomUUID(), requirements: {
    product: "iPhone 13", condition: "any", location: { area: "Tanke", flexibility: "anywhere" }, priceCeiling: null,
  } });
  const active = await changeDemandRequest(db, buyer, request.id, "confirm", request.version);
  const opened = await openDemandAlertReview(db, buyer, { tenantId: "neo", routeBinding: binding, requestId: active.id,
    expectedVersion: active.version, frequency: "each_match", available: true });
  assert.equal(opened.status, "review");
  return { request: active.id, review: (opened as Extract<typeof opened, { status: "review" }>).review.id };
}
const approve = (connection: AppDatabase, review: string) =>
  approveDemandAlert(connection, buyer, review, binding, { available: true });
const notify = async (id: string) => (await getDemandRequest(db, buyer, id)).requirements.notify;
const holdReview = "SELECT id FROM neo_demand_reviews WHERE id=$1 FOR UPDATE";

test("STOP ahead of an approval: the approval waits, then is refused and nothing is turned on", async () => {
  const { request, review } = await waitingChoice();
  const [stopped, approval] = await inOrder(holdReview, [review], () => stop(first), () => approve(second, review));
  assert.ok("value" in stopped);
  assert.ok("error" in approval && /no longer open/.test(approval.error.message), JSON.stringify(approval));
  assert.equal(await notify(request), "none");
});

test("an approval ahead of STOP: it commits, then STOP turns the alert off again", async () => {
  const { request, review } = await waitingChoice();
  const [approval, stopped] = await inOrder(holdReview, [review], () => approve(first, review), () => stop(second));
  assert.ok("value" in approval && approval.value.status === "on", JSON.stringify(approval));
  assert.ok("value" in stopped);
  assert.equal(await notify(request), "none");
  assert.equal(await db.queryOne("SELECT 1 FROM neo_demand_reviews WHERE status='pending'"), undefined);
});

async function claimedLegacyAlert(claimNow = true, buyerId = buyer) {
  const intent = await saveBuyerIntent(db, { buyerId, intentType: "search", query: "iPhone 13" });
  const consent = await setBuyerNotificationConsent(db, { buyerId, purpose: "saved_search_match", granted: true,
    templateName: "fixture_search", templateVersion: "1" });
  const id = randomUUID(), at = new Date().toISOString();
  await db.execute(`INSERT INTO buyer_notification_deliveries (id, buyer_id, saved_intent_id, consent_id, trigger_type,
      trigger_reference, idempotency_key, channel, template_name, template_version, status, scheduled_for, outcome_json, created_at, updated_at)
    VALUES ($1,$2,$3,$4,'seller_added_item',$1,$1,'whatsapp','fixture_search','1','scheduled',$5,'{}',$5,$5)`,
  [id, buyerId, intent.id, consent.id, at]);
  await queueDueRetentionAlert(db, { deliveryId: id, provider: "meta", route: alertRoute, activation: {
    alertsEnabled: true, privacyFulfilmentComplete: true, templateApproved: true, exactTargetCertified: true } });
  const claimed = claimNow ? await claimNextOutboxCommand(db, "race", { now: new Date(Date.now() + 1000).toISOString() }) : undefined;
  const job = claimed?.id ?? (await db.queryOne<{ id: string }>(
    "SELECT outbox_command_id AS id FROM buyer_notification_deliveries WHERE id=$1", [id]))!.id;
  return { delivery: id, consent: consent.id, job, claimed: claimed! };
}
const recording = (sent: unknown[], answer: () => Promise<void> = async () => undefined) => ({ ...mockWhatsAppProvider, name: "meta" as const,
  sendMessage: async (message: WhatsAppOutboundMessage) => {
    sent.push(message);
    await answer();
    return { providerMessageId: randomUUID(), rawPayload: {} };
  } });
/** A day later, after every retry and lease has come due. */
async function laterWork(sent: unknown[]) {
  return await runDurableWorkerOnce(db, { inbox: () => assert.fail("unexpected inbox"),
    outbox: async job => deliverWhatsAppOutboxCommand(db, job as never, recording(sent)),
  }, { workerId: randomUUID(), now: new Date(Date.now() + 86_400_000).toISOString() });
}
const commandStatus = async (id: string) =>
  (await db.queryOne<{ status: string }>("SELECT status FROM outbox_commands WHERE id=$1", [id]))!.status;

test("STOP ahead of the final claim: the claim waits, then nothing is ever sent", async () => {
  const { consent, claimed: job } = await claimedLegacyAlert();
  const sent: unknown[] = [];
  const [stopped, delivered] = await inOrder("SELECT id FROM buyer_notification_consents WHERE id=$1 FOR UPDATE", [consent],
    () => stop(first), () => deliverWhatsAppOutboxCommand(second, job as never, recording(sent)));
  assert.ok("value" in stopped);
  assert.ok("value" in delivered && delivered.value.providerReference === `cancelled:${job.id}`, JSON.stringify(delivered));
  await laterWork(sent);
  assert.equal(sent.length, 0);
  assert.equal(await commandStatus(job.id), "cancelled");
});

const operator = { actorType: "admin" as const, actorId: "fixture" };
const grants = () => db.query<{ status: string }>("SELECT status FROM buyer_notification_consents");

/*
 * The claim is the commit point: the provider is called outside the transaction, so an attempt claimed before
 * STOP can still reach it after STOP has committed. That one attempt is the limit. Nothing follows it.
 */
for (const [name, status, afterWorker, outcome] of [["an explicit rejection", 400, "dead_letter", "failed"],
  ["an unknown result later delivered", 500, "reconciling", "delivered"],
  ["an unknown result later failed", 500, "reconciling", "failed"]] as const) {
  test(`the final claim ahead of STOP with ${name}: the outcome is recorded and nothing follows`, async () => {
    const { delivery, job } = await claimedLegacyAlert(false);
    const sent: unknown[] = [];
    let stopCommitted!: () => void;
    const committed = new Promise<void>(resolve => { stopCommitted = resolve; });
    const [worked, stopped] = await inOrder("SELECT id FROM buyer_notification_deliveries WHERE id=$1 FOR UPDATE", [delivery],
      () => runDurableWorkerOnce(first, { inbox: () => assert.fail("unexpected inbox"),
        outbox: async command => deliverWhatsAppOutboxCommand(first, command as never, recording(sent, async () => {
          await committed;
          throw new ProviderResponseError("fixture", {}, status);
        })),
      }, { workerId: randomUUID(), now: new Date(Date.now() + 1000).toISOString() }),
      async () => { await stop(second); stopCommitted(); });
    assert.ok("value" in stopped);
    assert.ok("value" in worked && worked.value.outbox?.status === afterWorker, JSON.stringify(worked));
    assert.equal(sent.length, 1);
    assert.deepEqual(await grants(), [{ status: "withdrawn" }]);

    await replayOutboxCommand(db, job, operator);
    await laterWork(sent);
    assert.equal(sent.length, 1);
    // Proved rejected: the replay is cancelled. Unknown: it stays for reconciliation.
    assert.equal(await commandStatus(job), status === 400 ? "cancelled" : "reconciling");
    assert.deepEqual(await grants(), [{ status: "withdrawn" }]);
    if (status === 500) {
      await assert.rejects(reconcileProviderCommandSucceeded(db, job, { providerReference: "wamid.made-up", note: "fixture claim", actor: operator }),
        /only from a verified provider receipt/);
      assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM buyer_notification_deliveries WHERE id=$1", [delivery]))!.status, "reconciling");
      assert.deepEqual(await grants(), [{ status: "withdrawn" }]);
      // Either verified outcome is recorded after STOP, without reviving consent or sending.
      await receipt(db, sent[0] as WhatsAppOutboundMessage, { status: outcome });
      assert.equal(await commandStatus(job), outcome === "failed" ? "dead_letter" : "completed");
      if (outcome === "failed") {
        await replayOutboxCommand(db, job, operator);
        await laterWork(sent);
        assert.equal(await commandStatus(job), "cancelled");
      }
      assert.equal(sent.length, 1);
      assert.deepEqual(await grants(), [{ status: "withdrawn" }]);
    }
  });
}

/** A saved search alert whose result is unknown, so only a receipt can settle it. */
async function unknownAlert(sent: WhatsAppOutboundMessage[], buyerId = buyer) {
  const alert = await claimedLegacyAlert(false, buyerId);
  await runDurableWorkerOnce(db, { inbox: () => assert.fail("unexpected inbox"),
    outbox: async command => deliverWhatsAppOutboxCommand(db, command as never, recording(sent as unknown[], async () => {
      throw new ProviderResponseError("fixture", {}, 500);
    })),
  }, { workerId: randomUUID(), now: new Date(Date.now() + 1000).toISOString() });
  assert.equal(await commandStatus(alert.job), "reconciling");
  return alert;
}

for (const [name, token] of [["replaced by a newer attempt", () => randomUUID()], ["released", () => null]] as const) {
  test(`a receipt waiting on the command cannot settle an attempt that was ${name} meanwhile`, async () => {
    const sent: WhatsAppOutboundMessage[] = [];
    const { delivery, job } = await unknownAlert(sent);
    let received!: ReturnType<typeof settled>;
    await holder.transaction(async tx => {
      await tx.queryOne("SELECT id FROM outbox_commands WHERE id=$1 FOR UPDATE", [job]);
      const pid = (await tx.queryOne<{ pid: number }>("SELECT pg_backend_pid() AS pid"))!.pid;
      // It has already found the delivery by its token, and now waits for the command.
      received = settled(receipt(first, sent[0], { status: "failed" }));
      await blockedBy(pid, "the receipt never reached the command");
      await tx.execute("UPDATE buyer_notification_deliveries SET send_token=$2 WHERE id=$1", [delivery, token()]);
    });
    const result = await received;
    assert.ok(!("error" in result), JSON.stringify(result));
    assert.equal(await commandStatus(job), "reconciling");
    assert.ok((await db.queryOne<{ started: string | null }>(
      "SELECT send_started_at AS started FROM buyer_notification_deliveries WHERE id=$1", [delivery]))!.started);
  });
}

test("two receipts competing for one message reference settle only one attempt", async () => {
  const sent: WhatsAppOutboundMessage[] = [];
  const one = await unknownAlert(sent);
  // One buyer's unknown alert holds that conversation's queue, so the competitor belongs to another buyer.
  const other = (await createUser(db, { phoneNumber: "+2348095930003", roles: ["buyer"] })).id;
  const two = await unknownAlert(sent, other);
  const [a, b] = await inOrder("SELECT id FROM outbox_commands WHERE id=$1 FOR UPDATE", [one.job],
    () => receipt(first, sent[0]), () => receipt(second, sent[1]));
  assert.ok(!("error" in a) && !("error" in b), JSON.stringify([a, b]));
  assert.equal(await commandStatus(one.job), "completed");
  assert.equal(await commandStatus(two.job), "reconciling");
});
