import { createHash } from "node:crypto";
import type { AppDatabase } from "../db";
import type { NotificationIntent } from "./contract";

// The only wording and template values a job report may use. All of it is built from the saved
// snapshot's numbers and date plus a short reference, never from text a customer typed.
export const JOB_REPORT_TEMPLATE_NAME = "neo_job_daily_report";
/** Template variables that resolve from a saved snapshot and from nothing else. */
export const JOB_REPORT_FIELDS = [
  "reportRef", "reportDate", "reportDiscovered", "reportPrepared", "reportSubmitted", "reportFailed", "reportNeedsInput",
] as const;

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const REF = "[0-9A-F]{6}";
const DATE = `\\d{1,2} (?:${MONTHS.join("|")}) \\d{4}`;
const UNAVAILABLE = "I could not check for jobs: job search was unavailable. No applications are reported.";
const NO_JOBS = "No matching jobs were found. Nothing was submitted.";
const COUNTS = ["Found", "Prepared", "Submitted", "Failed", "Need your input"];
const counts = (values: readonly (string | number)[]) => COUNTS.map((label, index) => `${label}: ${values[index]}.`).join(" ");

const BODY = new RegExp(`^Job report ${REF}, ${DATE}\\.\\n(?:${UNAVAILABLE.replaceAll(".", "\\.")}|${NO_JOBS.replaceAll(".", "\\.")}|`
  + `${counts(COUNTS.map(() => "\\d{1,6}")).replace(/\.(?= |$)/g, "\\.")})$`);
const VALUE = new RegExp(`^(?:${REF}|${DATE})$`);

export const isJobReportBody = (body: string) => BODY.test(body);
export const isJobReportValue = (value: string) => VALUE.test(value);

export type JobReportSnapshot = {
  taskId: string; reportDate: string; outcome: "verified" | "discovery_unavailable";
  discovered: number; prepared: number; submitted: number; failed: number; needsInput: number;
};
export type JobReportCopy = { body: string; outage: boolean; values: Record<typeof JOB_REPORT_FIELDS[number], string> };

export function jobReportCopy(report: JobReportSnapshot): JobReportCopy {
  const [year, month, day] = report.reportDate.split("-").map(Number);
  const values = {
    reportRef: createHash("sha256").update(report.taskId).digest("hex").slice(0, 6).toUpperCase(),
    reportDate: `${day} ${MONTHS[month! - 1]} ${year}`,
    reportDiscovered: String(report.discovered), reportPrepared: String(report.prepared),
    reportSubmitted: String(report.submitted), reportFailed: String(report.failed), reportNeedsInput: String(report.needsInput),
  };
  const detail = report.outcome === "discovery_unavailable" ? UNAVAILABLE
    : report.discovered === 0 ? NO_JOBS
    : counts([report.discovered, report.prepared, report.submitted, report.failed, report.needsInput]);
  return { body: `Job report ${values.reportRef}, ${values.reportDate}.\n${detail}`, outage: report.outcome === "discovery_unavailable", values };
}

const CORRELATION_PREFIX = "job-report:";

export function jobReportCorrelationId(taskId: string, reportDate: string) {
  return `${CORRELATION_PREFIX}${taskId}:${reportDate}`;
}

export function parseJobReportCorrelationId(value: string | undefined) {
  if (!value?.startsWith(CORRELATION_PREFIX)) return;
  const [taskId, reportDate, extra] = value.slice(CORRELATION_PREFIX.length).split(":");
  return taskId && reportDate && extra === undefined ? { taskId, reportDate } : undefined;
}

/** Fixture results may only ever be reported by a local or test runtime. */
export function jobResultsAllowed(provenance: string, environment: string) {
  return provenance === "verified" || environment === "local" || environment === "test";
}

/**
 * The saved report behind an intent: undefined when the intent is not a job report, null when it
 * claims to be one and has no usable snapshot, so it must not be sent.
 */
export async function loadJobReportCopy(db: AppDatabase, intent: NotificationIntent, environment: string) {
  const key = intent.purpose === "job_updates" && intent.eventType === "task_progress"
    ? parseJobReportCorrelationId(intent.correlationId) : undefined;
  if (!key) return undefined;
  const day = Date.parse(key.reportDate);
  if (key.taskId !== intent.taskId || !/^\d{4}-\d\d-\d\d$/.test(key.reportDate) || !Number.isFinite(day)
    || new Date(day).toISOString().slice(0, 10) !== key.reportDate) return null;
  const report = await db.queryOne<JobReportSnapshot & { provenance: string }>(
    `SELECT task_id AS "taskId", report_date::text AS "reportDate", outcome, provenance, discovered, prepared,
       submitted, failed, needs_input AS "needsInput"
     FROM neo_job_daily_reports WHERE participant_id = $1 AND task_id = $2 AND report_date = $3`,
    [intent.participantId, key.taskId, key.reportDate],
  );
  return report && jobResultsAllowed(report.provenance, environment) ? jobReportCopy(report) : null;
}
