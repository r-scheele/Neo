import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import test from "node:test";

import { mockConversationPlanner } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { fixtureApplications, fixtureJobResults, usualDay } from "../scripts/fixtures/job-results-fixture";
import { journeyRoute, openJobReportHarness, type JobReportHarness } from "../scripts/support/job-report-harness";
import { runDurableWorkerOnce } from "../src/shared/durable-queue";
import { mockLogisticsProvider } from "../src/shared/shipments";
import { mockPaymentProvider } from "../src/shared/payments";
import { createChannelRouteDirectory } from "../src/shared/platform/channel-routing";
import { createRuntimeWorkerHandlers, receiveWhatsAppCallback } from "../src/shared/provider-runtime";
import type { WhatsAppOutboundMessage } from "../src/shared/whatsapp-contracts";
import { createMetaWhatsAppProvider, mockWhatsAppProvider } from "../src/shared/whatsapp-provider";

const secret = "local-job-report-tap-fixture";
const meta = createMetaWhatsAppProvider({ appSecret: secret, accessToken: "fake", phoneNumberId: journeyRoute.addressId });
const date = "2026-12-22";
const sixPm = "2026-12-22T17:00:00.000Z";
const later = "2026-12-22T17:30:00.000Z";

/** A signed quick-reply tap received and processed by the real worker handlers; returns what was sent back. */
async function tap(neo: JobReportHarness, payload: string, from = neo.phone) {
  const raw = JSON.stringify({
    object: "whatsapp_business_account", entry: [{ id: journeyRoute.accountId, changes: [{ field: "messages", value: {
      metadata: { phone_number_id: journeyRoute.addressId }, messages: [{
        from: from.slice(1), id: `wamid.${randomUUID()}`, type: "button", button: { payload, text: "View report" },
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

    const stranger = await tap(neo, button(second.id), "+2348019600099");
    assert.doesNotMatch(JSON.stringify(stranger), /remote data|Submitted/);
    assert.match(stranger[0]!.body!, /couldn't match that button/);
    assert.deepEqual(await neo.db.query("SELECT id FROM audit_logs WHERE action = 'outbound_pii_guard_triggered'"), []);
  } finally {
    await neo.close();
  }
});
