import type { AppDatabase } from "../../../platform/neo-api/src/shared/db";
import type { WhatsAppOutboundMessage, WhatsAppProvider } from "../../../platform/neo-api/src/shared/whatsapp-contracts";
import { getJobDailyReport, parseJobReportCorrelationId, type JobDailyReport } from "../../../platform/neo-api/src/neo-core/job-daily-reports";

export const JOB_REPORT_TEMPLATE_NAME = "neo_job_daily_report";
/** Approved-template wording this code expects. A fixture until Meta approves a real one. */
export const JOB_REPORT_TEMPLATE_BODY =
  "Your job report. Found: {{1}}. Prepared: {{2}}. Submitted: {{3}}. Failed: {{4}}. Need your input: {{5}}.";

const values = (report: JobDailyReport) => [report.discovered, report.prepared, report.submitted, report.failed, report.needsInput];

export function jobReportText(report: JobDailyReport) {
  const heading = `${report.taskPurpose} (${report.reportDate})`;
  if (report.outcome === "discovery_unavailable") {
    return `${heading}\nI could not check for jobs: job search was unavailable. No applications are reported.`;
  }
  if (report.discovered === 0) return `${heading}\nNo matching jobs were found. Nothing was submitted.`;
  return `${heading}\nFound: ${report.discovered}. Prepared: ${report.prepared}. Submitted: ${report.submitted}. `
    + `Failed: ${report.failed}. Need your input: ${report.needsInput}.`;
}

/**
 * Words job report notifications from the saved snapshot. The notification contract carries one
 * count, so this wraps the provider rather than changing the notification adapter: policy,
 * template approval, opt-out and retry handling all run before it.
 */
export function withJobReportPresentation(db: AppDatabase, provider: WhatsAppProvider): WhatsAppProvider {
  return {
    ...provider,
    async sendMessage(message: WhatsAppOutboundMessage) {
      const key = parseJobReportCorrelationId(message.commandContext?.traceId);
      if (!key) return await provider.sendMessage(message);
      // Scope by the addressed number, so a report can only reach its own participant.
      const owner = await db.queryOne<{ id: string }>("SELECT id FROM users WHERE phone_number = $1", [message.toPhoneNumber]);
      const report = owner && await getJobDailyReport(db, owner.id, key.taskId, key.reportDate);
      if (!report) throw new Error("Job report snapshot not found.");
      const text = jobReportText(report);
      if (!message.template) return await provider.sendMessage({ ...message, body: text });
      if (message.template.name !== JOB_REPORT_TEMPLATE_NAME) throw new Error("Unexpected job report template.");
      const components = (message.template.components as Array<Record<string, unknown>>).map((component) =>
        component.type === "body"
          ? { ...component, parameters: values(report).map((value) => ({ type: "text", text: String(value) })) }
          : component);
      return await provider.sendMessage({ ...message, body: text, template: { ...message.template, components } });
    },
  };
}
