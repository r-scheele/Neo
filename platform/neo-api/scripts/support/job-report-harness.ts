// Local harness for the #545 journey: real PostgreSQL pipeline, controlled clock, fake WhatsApp.
// Nothing here contacts a provider or applies for a job.
import { createHmac, randomUUID } from "node:crypto";
import { JOB_REPORT_TEMPLATE_BODY } from "../../../../whatsapp/neo-commerce/src/job-report-presentation";
import { allowJobReportNotifications, createJobReportTask, publishJobDailyReport, type JobResultsSource } from "../../src/neo-core/job-daily-reports";
import { openDatabase, runMigrations, testPostgresDatabaseUrl } from "../../src/shared/db";
import { ProviderResponseError, runDurableWorkerOnce } from "../../src/shared/durable-queue";
import { canonicalEntryFromVerifiedRoute, resolveCanonicalParticipant } from "../../src/shared/identity";
import { JOB_REPORT_FIELDS, JOB_REPORT_TEMPLATE_NAME } from "../../src/shared/notifications/job-report";
import { dispatchNotification, recordNotificationQueueFailure, type NotificationRuntime } from "../../src/shared/notifications/dispatch";
import { getNotificationActivity, publishNotificationIntent } from "../../src/shared/notifications/store";
import { proposeNotificationTemplate, saveNotificationTemplateSnapshot } from "../../src/shared/notifications/templates";
import { createNotificationWhatsAppAdapter } from "../../src/shared/notifications/whatsapp";
import { createChannelRouteDirectory, defineChannelRoute } from "../../src/shared/platform/channel-routing";
import { receiveWhatsAppCallback } from "../../src/shared/provider-runtime";
import type { WhatsAppOutboundMessage } from "../../src/shared/whatsapp-contracts";
import { createMetaWhatsAppProvider } from "../../src/shared/whatsapp-provider";

export const APPROVAL_TEMPLATE_NAME = "neo_job_approval_batch";
export const APPROVAL_TEMPLATE_BODY = "Applications are waiting for your approval.";

export const journeyRoute = defineChannelRoute({
  schemaVersion: "neo-channel-route-v1", routeId: "commerce-test", channel: "whatsapp", provider: "meta",
  accountId: "test-business", addressId: "test-number", tenantId: "neo", domain: "commerce", environment: "test",
  eventContractVersion: "neo-commerce-provider-events-v1", turnContractVersion: "neo-commerce-whatsapp-turn-v1", enabled: true,
  operationalProfile: {
    displayAddress: "+2348019000011", credentialProfileId: "fake", credentialVersion: "v1", featureProfileId: "test",
    templateProfileId: "test", flowProfileId: "test", evidenceProfileId: "test",
  },
});

export type SentMessage = {
  at: string; to: string; kind: "template" | "text"; template?: string; text: string;
  parameters: string[]; buttonPayload?: string; correlationId: string;
};

const SECRET = "local-job-journey-signature-fixture";

export async function openJobReportHarness(start: string, phone = "+2348019600021") {
  const db = openDatabase(testPostgresDatabaseUrl(), { schema: `neo_test_${randomUUID().replaceAll("-", "")}`, dropSchemaOnClose: true });
  await runMigrations(db).catch(async (error: unknown) => {
    await db.close();
    throw error;
  });
  let now = start;
  const sent: SentMessage[] = [];
  const rejections: number[] = [];
  const meta = createMetaWhatsAppProvider({ appSecret: SECRET, accessToken: "fake", phoneNumberId: journeyRoute.addressId });
  const fake = {
    ...meta,
    prepareMessageSend: undefined,
    async sendMessage(message: WhatsAppOutboundMessage) {
      const status = rejections.shift();
      if (status) throw new ProviderResponseError("Fake rejection", {}, status);
      const components = (message.template?.components ?? []) as Array<{ type: string; parameters: Array<{ text?: string; payload?: string }> }>;
      const parameters = components.find(({ type }) => type === "body")?.parameters.map(({ text }) => text!) ?? [];
      const body = message.template?.name === JOB_REPORT_TEMPLATE_NAME ? JOB_REPORT_TEMPLATE_BODY : APPROVAL_TEMPLATE_BODY;
      sent.push({
        at: now, to: message.toPhoneNumber, kind: message.template ? "template" : "text", template: message.template?.name,
        text: message.template ? body.replace(/\{\{(\d)\}\}/g, (_, index) => parameters[Number(index) - 1]) : message.body ?? "",
        parameters, buttonPayload: components.find(({ type }) => type === "button")?.parameters[0]?.payload,
        correlationId: message.commandContext!.traceId!,
      });
      return { ...message, providerMessageId: `wamid.${randomUUID()}`, status: "sent" as const };
    },
  };
  const adapter = createNotificationWhatsAppAdapter(fake as unknown as typeof meta);
  const runtime: NotificationRuntime = {
    enabled: true, environment: "test", clock: () => now,
    routes: new Map([[journeyRoute.routeId, journeyRoute]]), adapters: new Map([[journeyRoute.routeId, adapter]]),
    // Fake budget. No real cost or budget service is wired yet.
    hasBudget: async () => true,
  };
  const context = canonicalEntryFromVerifiedRoute(journeyRoute, phone)!;
  const actor = { kind: "participant" as const, context };
  const participantId = (await resolveCanonicalParticipant(db, context))!.userId;

  async function tick() {
    // One command per pass; a few passes drain everything due at the current time.
    for (let pass = 0; pass < 5; pass += 1) {
      await runDurableWorkerOnce(db, {
        inbox: () => ({}), notificationsEnabled: true, outbox: (command) => dispatchNotification(db, command, runtime),
        afterOutboxFailure: (command) => recordNotificationQueueFailure(db, command, now),
      }, { workerId: "job-journey", now, clock: () => now });
    }
  }

  async function inbound(body = "Hello") {
    const raw = JSON.stringify({
      object: "whatsapp_business_account", entry: [{ id: journeyRoute.accountId, changes: [{ field: "messages", value: {
        metadata: { phone_number_id: journeyRoute.addressId }, messages: [{
          from: phone.slice(1), id: `wamid.${randomUUID()}`, type: "text",
          timestamp: String(Math.floor(Date.parse(now) / 1000)), text: { body },
        }],
      } }] }],
    });
    await receiveWhatsAppCallback(db, {
      provider: meta, rawBody: raw, signature: "sha256=" + createHmac("sha256", SECRET).update(raw).digest("hex"),
      channelRoutes: createChannelRouteDirectory(journeyRoute), environment: "test", now,
      receiveApplicationStatuses: async () => false,
    });
  }

  const definitions = [
    {
      name: JOB_REPORT_TEMPLATE_NAME, eventTypes: ["task_progress"] as const,
      // Filled by dispatch from the saved snapshot; no intent data can fill them.
      variables: JOB_REPORT_FIELDS.map((field) => ({ field, maxLength: 11, sensitivity: "public" as const })),
      quickReplies: [{ index: 0, choiceKey: "view_report" }],
    },
    { name: APPROVAL_TEMPLATE_NAME, eventTypes: ["task_action_required"] as const, variables: [], quickReplies: [] },
  ];

  /** A fake account snapshot. Call again after moving the clock: verification goes stale in 24 hours. */
  async function verifyTemplates(unavailable: readonly string[] = []) {
    for (const definition of definitions) {
      await proposeNotificationTemplate(db, journeyRoute, {
        ...definition, language: "en", version: 1, purpose: "job_updates", category: "utility",
      });
    }
    await saveNotificationTemplateSnapshot(db, journeyRoute, definitions.map((definition) => ({
      name: definition.name, language: "en", version: 1, category: "utility" as const,
      status: unavailable.includes(definition.name) ? "paused" as const : "approved" as const,
      bodyVariableCount: definition.variables.length, quickReplyIndices: definition.quickReplies.map(({ index }) => index),
    })), now);
  }

  return {
    db, actor, participantId, phone, sent, tick, inbound, verifyTemplates, runtime, provider: fake as unknown as typeof meta,
    get now() { return now; },
    setNow(value: string) { now = value; },
    rejectNextSend(status: number) { rejections.push(status); },
    createTask: (requestId: string, search = "remote backend", perDay = 10) =>
      createJobReportTask(db, actor, { requestId, search, perDay }, now),
    allow: (reportMinute = 18 * 60) => allowJobReportNotifications(db, participantId, { reportMinute }),
    report: (taskId: string, reportDate: string, source: JobResultsSource) => publishJobDailyReport(
      db, runtime, { participantId, taskId, routeId: journeyRoute.routeId, reportDate }, source, now,
    ),
    /** One approval request for a whole day's batch. The review page it asks for does not exist. */
    approvalBatch: (taskId: string, reportDate: string) => publishNotificationIntent(db, {
      version: 1, participantId, taskId, routeId: journeyRoute.routeId, purpose: "job_updates",
      eventType: "task_action_required", data: { action: "review" }, priority: "action_required",
      delivery: { mode: "immediate" }, expiresAt: new Date(Date.parse(now) + 12 * 60 * 60_000).toISOString(),
      deduplicationKey: `job-approval:${taskId}:${reportDate}`, correlationId: `job-approval:${taskId}:${reportDate}`,
      language: "en", sensitivity: "public", cost: { estimatedMinor: null, currency: "NGN" },
    }, now),
    activity: (intentId: string) => getNotificationActivity(db, participantId, intentId),
    close: () => db.close(),
  };
}

export type JobReportHarness = Awaited<ReturnType<typeof openJobReportHarness>>;
