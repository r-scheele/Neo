import { matchOpportunities } from "../../../platform/neo-api/src/neo-core/opportunity-matching";
import { NeoOpportunityError } from "../../../platform/neo-api/src/neo-core/opportunity-discovery";
import type { AppDatabase } from "../../../platform/neo-api/src/shared/db";
import { findJobReportForChoice, listLatestJobReports, type JobDailyReport } from "../../../platform/neo-api/src/neo-core/job-daily-reports";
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

export function jobRequest(body: string) {
  const text = body.trim().replace(/[.?!]+$/, "").replace(/\s+/g, " ");
  if (/^(?:please )?(?:show|view|check)(?: me)? my job matches$/i.test(text)) return "matches";
  if (/^(?:please )?(?:show|view|check|open)(?: me)? my (?:daily )?job reports?$/i.test(text)) return "reports";
  if (/^(?:(?:abeg|please|help me|can you) )*(?:find|look for|search for|apply (?:for|to)|i need|i want)(?: me)? (?:work$|(?:[a-z0-9+#.-]+ ){0,8}jobs?)(?:$| (?:in|that|for|near|every|and|with) )/i.test(text)) return "search";
}

export async function latestJobReportReply(db: AppDatabase, participantId: string) {
  const reports = await listLatestJobReports(db, participantId);
  if (!reports.length) return "You have no job reports yet. I can’t start a new job search or submit applications here.";
  reports.sort((a, b) => b.reportDate.localeCompare(a.reportDate));
  return reports.slice(0, 3).map(report => jobReportCopy(report).body).join("\n\n");
}

export async function jobMatchesReply(db: AppDatabase, participantId: string) {
  try {
    const { matches } = await matchOpportunities(db, participantId, { limit: 3 });
    if (!matches.length) return "I found no current openings for your saved preferences. Nothing was submitted.";
    return ["Based on your saved preferences:", ...matches.map(({ facts, verdict }) =>
      `• ${facts.title.slice(0, 100)}${facts.employer ? " at " + facts.employer.slice(0, 80) : ""}${verdict === "uncertain" ? " (eligibility unclear)" : ""}`),
      "Nothing was submitted."].join("\n");
  } catch (error) {
    if (error instanceof NeoOpportunityError && error.code === "unavailable") return "I need confirmed job preferences to show matches. I can’t set those up here yet.";
    throw error;
  }
}
