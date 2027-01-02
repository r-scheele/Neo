import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import test from "node:test";

import { mockConversationPlanner } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { fixtureApplications, fixtureJobResults, usualDay } from "../scripts/fixtures/job-results-fixture";
import { journeyRoute, openJobReportHarness, type JobReportHarness } from "../scripts/support/job-report-harness";
import { savePreferences } from "../src/neo-core/opportunity-matching";
import { runDurableWorkerOnce } from "../src/shared/durable-queue";
import { mockLogisticsProvider } from "../src/shared/shipments";
import { mockPaymentProvider } from "../src/shared/payments";
import { createChannelRouteDirectory } from "../src/shared/platform/channel-routing";
import { createRuntimeWorkerHandlers, receiveWhatsAppCallback } from "../src/shared/provider-runtime";
import type { WhatsAppOutboundMessage } from "../src/shared/whatsapp-contracts";
import { createMetaWhatsAppProvider, mockWhatsAppProvider } from "../src/shared/whatsapp-provider";
import "./support/block-network";

const secret = "local-job-report-tap-fixture";
const meta = createMetaWhatsAppProvider({ appSecret: secret, accessToken: "fake", phoneNumberId: journeyRoute.addressId });
const date = "2026-12-22";
const sixPm = "2026-12-22T17:00:00.000Z";
const later = "2026-12-22T17:30:00.000Z";

/** A signed quick-reply tap received and processed by the real worker handlers; returns what was sent back. */
function tap(neo: JobReportHarness, payload: string, from = neo.phone) {
  return send(neo, { type: "button", button: { payload, text: "View report" } }, from);
}

async function say(neo: JobReportHarness, body: string, from = neo.phone) {
  neo.setNow(new Date(Date.parse(neo.now) + 1000).toISOString());
  return send(neo, { type: "text", text: { body } }, from);
}

async function send(neo: JobReportHarness, message: object, from: string) {
  const raw = JSON.stringify({
    object: "whatsapp_business_account", entry: [{ id: journeyRoute.accountId, changes: [{ field: "messages", value: {
      metadata: { phone_number_id: journeyRoute.addressId }, messages: [{
        from: from.slice(1), id: `wamid.${randomUUID()}`, ...message,
        timestamp: String(Math.floor(Date.parse(neo.now) / 1000)),
      }],
    } }] }],
  });
  await receiveWhatsAppCallback(neo.db, {
    provider: meta, rawBody: raw, signature: "sha256=" + createHmac("sha256", secret).update(raw).digest("hex"),
    channelRoutes: createChannelRouteDirectory(journeyRoute), environment: "test", now: neo.now,
    receiveApplicationStatuses: async () => false,
  });
  const replies: WhatsAppOutboundMessage[] = [];
  const handlers = createRuntimeWorkerHandlers(neo.db, {
    whatsappProvider: { ...mockWhatsAppProvider, sendMessage(message: WhatsAppOutboundMessage) {
      replies.push(message);
      return { providerMessageId: `wamid.${randomUUID()}` };
    } },
    paymentProvider: mockPaymentProvider, logisticsProvider: mockLogisticsProvider, conversationPlanner: mockConversationPlanner,
    whatsappDeliveryMode: "direct", paymentDeliveryMode: "outbox", logisticsDeliveryMode: "outbox", automatedCommerceWritesEnabled: false,
  } as never);
  for (let pass = 0; pass < 3; pass += 1) {
    await runDurableWorkerOnce(neo.db, { inbox: handlers.inbox, outbox: async () => undefined }, { workerId: "job-report-tap", now: neo.now });
  }
  return replies.map(({ toPhoneNumber, body }) => ({ toPhoneNumber, body }));
}

test("tapping a daily job report replies with that report, only to its owner", async () => {
  const neo = await openJobReportHarness("2026-12-20T17:00:00.000Z");
  try {
    await neo.inbound("Apply to 10 remote backend jobs a day and update me at 6 pm");
    const first = await neo.createTask("request-1");
    const second = await neo.createTask("request-2", "remote data", 5);
    await neo.allow();
    neo.setNow(sixPm);
    await neo.verifyTemplates();
    const results = fixtureJobResults((id) => id === first.id ? usualDay() : fixtureApplications({ submitted: 3, failed: 2 }, "data"));
    for (const task of [first, second]) assert.ok((await neo.report(task.id, date, results)).published);
    await neo.tick();
    assert.equal(neo.sent.length, 2);
    const button = (taskId: string) => neo.sent.find((message) => message.correlationId.includes(taskId))!.buttonPayload!;
    neo.setNow(later);
    // Drains the queued first message so only the taps are processed below.
    await neo.tick();

    const [reply, ...extra] = await tap(neo, button(second.id));
    assert.deepEqual(extra, []);
    assert.equal(reply!.toPhoneNumber, neo.phone);
    assert.match(reply!.body!, /^Apply to 5 remote data jobs a day: Job report [0-9A-F]{6}, 22 Dec 2026\.\n.*Submitted: 3\. Failed: 2\. Need your input: 0\.$/);
    assert.match((await tap(neo, button(first.id)))[0]!.body!, /^Apply to 10 remote backend jobs a day: .*\n.*Submitted: 8\./);

    const [latest] = await say(neo, "Show my job reports");
    assert.match(latest!.body!, /Submitted: 8\./);
    assert.match(latest!.body!, /Submitted: 3\./);
    assert.doesNotMatch(latest!.body!, /remote data|remote backend/);
    const [other] = await say(neo, "Show my job reports", "+2348019600088");
    assert.match(other!.body!, /no job reports/i);

    const stranger = await tap(neo, button(second.id), "+2348019600099");
    assert.doesNotMatch(JSON.stringify(stranger), /remote data|Submitted/);
    assert.match(stranger[0]!.body!, /couldn't match that button/);
    assert.deepEqual(await neo.db.query("SELECT id FROM audit_logs WHERE action = 'outbound_pii_guard_triggered'"), []);
  } finally {
    await neo.close();
  }
});

test("job requests explain the limit without starting work or offering products", async () => {
  const neo = await openJobReportHarness(sixPm);
  try {
    for (const text of [
      "Find remote backend engineering jobs that accept applicants in Nigeria. Apply to up to ten suitable jobs every day, and give me an update at 6 pm.",
      "Abeg help me find work.",
      "Find me a job",
    ]) {
      const [reply, ...extra] = await say(neo, text);
      assert.deepEqual(extra, []);
      assert.match(reply!.body!, /can’t start.*job/i);
      assert.doesNotMatch(reply!.body!, /stock|View options/);
    }
    const [preview] = await say(neo, "Show my job matches");
    assert.match(preview!.body!, /confirmed job preferences/i);
    await savePreferences(neo.db, neo.participantId, { countries: ["NG"], workplaces: ["remote"] });
    await neo.db.execute(`INSERT INTO neo_opportunities
      (id, status, facts, provenance, last_verified_at, fresh_until, permitted_until, created_at)
      SELECT id, 'open', facts, '{}', now(), now() + interval '1 day', now() + interval '1 day', now()
      FROM (VALUES ('one', '{"title":"Backend Engineer","workplace":"remote","eligibleCountries":["NG"]}'::jsonb),
                   ('two', '{"title":"Data Analyst","workplace":"remote"}'::jsonb),
                   ('three', '{"title":"Office Manager","workplace":"on_site"}'::jsonb)) AS openings(id, facts)`);
    const [matches] = await say(neo, "Show my job matches");
    assert.match(matches!.body!, /Backend Engineer/);
    assert.match(matches!.body!, /Data Analyst .*eligibility unclear/);
    assert.doesNotMatch(matches!.body!, /Office Manager/);
    const [other] = await say(neo, "Show my job matches", "+2348019600088");
    assert.match(other!.body!, /confirmed job preferences/i);
    for (const request of [
      "Can you contact the seller?",
      "Can you contact the seller for me?",
      "Can you contact the seller of these loafers?",
      "Ask the seller how much delivery costs",
      "Contact the seller and ask if size 44 is available.",
    ]) {
      const [contact, ...extra] = await say(neo, request);
      assert.deepEqual(extra, []);
      assert.match(contact!.body!, /haven’t contacted/i);
    }
    assert.deepEqual(await neo.db.query("SELECT id FROM merchants"), []);
    assert.deepEqual(await neo.db.query("SELECT id FROM neo_tasks"), []);
  } finally {
    await neo.close();
  }
});
