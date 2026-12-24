import type { JobDailyReport } from "../../../platform/neo-api/src/neo-core/job-daily-reports";
import { jobReportCopy } from "../../../platform/neo-api/src/shared/notifications/job-report";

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
