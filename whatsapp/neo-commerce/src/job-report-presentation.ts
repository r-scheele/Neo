import { findJobReportForChoice, type JobDailyReport } from "../../../platform/neo-api/src/neo-core/job-daily-reports";
import { jobReportCopy } from "../../../platform/neo-api/src/shared/notifications/job-report";
import type { NotificationTapHandler } from "../../../platform/neo-api/src/shared/notifications/taps";
import { guardOutboundDisclosure } from "../../../platform/neo-api/src/shared/platform/outbound-disclosure";

/**
 * Approved-template wording this code expects. A fixture until Meta approves a real one.
 * Proactive sends are filled by the notification pipeline from the saved snapshot.
 */
export const JOB_REPORT_TEMPLATE_BODY =
  "Your job report {{1}} for {{2}}. Found: {{3}}. Prepared: {{4}}. Submitted: {{5}}. Failed: {{6}}. Need your input: {{7}}.";

/** The reply to a customer asking about their own report. Not a proactive message, so it names the task. */
export function jobReportText(report: JobDailyReport) {
  return `${report.taskPurpose}: ${jobReportCopy(report).body}`;
}

/** Answers a tap on a daily job report with that report, which only its owner can look up. */
export const jobReportTapReply: NotificationTapHandler = async (db, tap) => {
  const found = await findJobReportForChoice(db, tap.participantId, tap.payload);
  if (!found) return;
  const owner = { tenantId: tap.tenantId, subjectKey: `user:${tap.participantId}` } as const;
  // The task's name is the customer's own words, so it may hold any of their own details.
  const disclosure = await guardOutboundDisclosure(db, {
    eventId: tap.eventId, purpose: "owner_reply", recipient: owner,
    fields: (["name", "phone", "address", "exact_coordinates"] as const).map((kind) => ({ ...owner, kind })),
  });
  return disclosure.allowed ? jobReportText(found.report) : disclosure.reply;
};
