import type { AppDatabase } from "../shared/db";
import { getNotificationPreferences, setNotificationPreferences, setNotificationPurposeConsent } from "../shared/notifications/preferences";
import { getNotificationTask, publishNotificationIntent } from "../shared/notifications/store";
import { localNotificationInstant } from "../shared/notifications/time";
import { createNeoTask, type NeoTaskActor } from "./tasks";

export const JOB_REPORT_PURPOSE = "job_updates";
const CORRELATION_PREFIX = "job-report:";
const DEFAULT_TIMEZONE = "Africa/Lagos";

export type JobApplicationRecord = {
  id: string;
  state: "discovered" | "prepared" | "submitted" | "failed" | "needs_input";
  /** Required for "submitted": the evidence that the application actually left. */
  receiptRef?: string;
};

/**
 * The only way results enter a report. No job application engine exists yet, so the one
 * implementation today is a labelled fixture, which is refused in production.
 */
export type JobResultsSource = {
  provenance: "fixture" | "verified";
  collect(input: { participantId: string; taskId: string; reportDate: string; timezone: string }): Promise<
    | { status: "verified"; applications: readonly JobApplicationRecord[] }
    | { status: "discovery_unavailable" }
  >;
};

export type JobReportCounts = { discovered: number; prepared: number; submitted: number; failed: number; needsInput: number };
export type JobDailyReport = JobReportCounts & {
  taskId: string; taskPurpose: string; taskState: string; reportDate: string;
  outcome: "verified" | "discovery_unavailable"; provenance: JobResultsSource["provenance"];
};

export function countJobApplications(applications: readonly JobApplicationRecord[]): JobReportCounts {
  const ids = new Set(applications.map(({ id }) => id));
  if (ids.size !== applications.length) throw new Error("Job results contain a repeated application.");
  if (applications.some((item) => item.state === "submitted" && !item.receiptRef)) {
    throw new Error("A submitted application requires a receipt reference.");
  }
  const count = (...states: JobApplicationRecord["state"][]) => applications.filter(({ state }) => states.includes(state)).length;
  return {
    discovered: applications.length, prepared: count("prepared", "submitted", "failed"),
    submitted: count("submitted"), failed: count("failed"), needsInput: count("needs_input"),
  };
}

/** Records the customer's request as a task. It grants no authority to apply to anything. */
export function createJobReportTask(
  db: AppDatabase, actor: NeoTaskActor, input: { requestId: string; perDay: number; search: string }, now?: string,
) {
  if (!Number.isInteger(input.perDay) || input.perDay < 1 || input.perDay > 100) throw new Error("Invalid daily application target.");
  return createNeoTask(db, actor, {
    requestId: input.requestId, definition: { version: 1, completion: { kind: "verified_fact" } },
    purpose: `Apply to ${input.perDay} ${input.search.trim()} jobs a day`,
  }, now);
}

/** Records consent to be messaged and when. Application approval is a separate matter. */
export async function allowJobReportNotifications(
  db: AppDatabase, participantId: string, input: { reportMinute: number; timezone?: string },
) {
  await setNotificationPreferences(db, participantId, {
    digestMinute: input.reportMinute, timezone: input.timezone ?? DEFAULT_TIMEZONE,
  });
  await setNotificationPurposeConsent(db, participantId, JOB_REPORT_PURPOSE, true);
}

export function jobReportCorrelationId(taskId: string, reportDate: string) {
  return `${CORRELATION_PREFIX}${taskId}:${reportDate}`;
}

export function parseJobReportCorrelationId(value: string | undefined) {
  if (!value?.startsWith(CORRELATION_PREFIX)) return;
  const [taskId, reportDate, extra] = value.slice(CORRELATION_PREFIX.length).split(":");
  return taskId && reportDate && extra === undefined ? { taskId, reportDate } : undefined;
}

const reportProjection = `SELECT report.task_id AS "taskId", task.purpose AS "taskPurpose", task.state AS "taskState",
    report.report_date::text AS "reportDate", report.outcome, report.provenance, report.discovered, report.prepared,
    report.submitted, report.failed, report.needs_input AS "needsInput"
  FROM neo_job_daily_reports report JOIN neo_tasks task ON task.id = report.task_id
    AND task.participant_id = report.participant_id`;

export function getJobDailyReport(db: AppDatabase, participantId: string, taskId: string, reportDate: string) {
  return db.queryOne<JobDailyReport>(
    `${reportProjection} WHERE report.participant_id = $1 AND report.task_id = $2 AND report.report_date = $3`,
    [participantId, taskId, reportDate],
  );
}

/** The latest report of each task, or of one task. Never mixes tasks or participants. */
export function listLatestJobReports(db: AppDatabase, participantId: string, taskId?: string) {
  return db.query<JobDailyReport>(
    `SELECT DISTINCT ON (latest."taskId") latest.* FROM (
       ${reportProjection} WHERE report.participant_id = $1 AND ($2::text IS NULL OR report.task_id = $2)
     ) latest ORDER BY latest."taskId", latest."reportDate" DESC`,
    [participantId, taskId ?? null],
  );
}

/**
 * Collects one task's results for one local day and publishes a single notification for them,
 * due at the customer's saved report time. Safe to repeat: the first snapshot wins.
 */
export async function publishJobDailyReport(
  db: AppDatabase,
  input: { participantId: string; taskId: string; routeId: string; reportDate: string; environment: string },
  source: JobResultsSource, now = new Date().toISOString(),
) {
  const { participantId, taskId, reportDate } = input;
  if (source.provenance !== "verified" && input.environment === "production") {
    throw new Error("Fixture job results cannot be reported in production.");
  }
  if (!/^\d{4}-\d\d-\d\d$/.test(reportDate) || !Number.isFinite(Date.parse(reportDate))) throw new Error("Invalid report date.");
  const task = await getNotificationTask(db, participantId, taskId);
  if (!task) throw new Error("Job report task not found.");
  if (["paused", "cancelled", "expired", "completed", "failed", "compensated"].includes(task.state)) {
    return { published: false as const, reason: "task_inactive" as const };
  }
  const preferences = await getNotificationPreferences(db, participantId);
  const timezone = preferences.timezone ?? DEFAULT_TIMEZONE;
  if (!await getJobDailyReport(db, participantId, taskId, reportDate)) {
    const results = await source.collect({ participantId, taskId, reportDate, timezone });
    const counts = countJobApplications(results.status === "verified" ? results.applications : []);
    await db.execute(
      `INSERT INTO neo_job_daily_reports (participant_id, task_id, report_date, outcome, provenance,
         discovered, prepared, submitted, failed, needs_input, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) ON CONFLICT (task_id, report_date) DO NOTHING`,
      [participantId, taskId, reportDate, results.status, source.provenance, counts.discovered, counts.prepared,
        counts.submitted, counts.failed, counts.needsInput, now],
    );
  }
  const report = (await getJobDailyReport(db, participantId, taskId, reportDate))!;
  const dueAt = localNotificationInstant(Date.parse(reportDate), preferences.digestMinute, timezone);
  const unavailable = report.outcome === "discovery_unavailable";
  const noJobs = !unavailable && report.discovered === 0;
  const correlationId = jobReportCorrelationId(taskId, reportDate);
  const intent = await publishNotificationIntent(db, {
    version: 1, participantId, taskId, routeId: input.routeId, purpose: JOB_REPORT_PURPOSE,
    // The contract has no "could not check" event. "started" plus private keeps an outage out of
    // every template, so it is only ever told in an open window, in the report's own words.
    eventType: "task_progress",
    data: unavailable ? { phase: "started", count: 0 }
      : noJobs ? { phase: "no_change", count: 0 } : { phase: "completed", count: report.submitted },
    sensitivity: unavailable ? "private" : "public",
    priority: report.needsInput > 0 ? "action_required" : "normal",
    delivery: { mode: "scheduled", at: dueAt }, timezone,
    expiresAt: new Date(Date.parse(dueAt) + 24 * 60 * 60_000).toISOString(),
    deduplicationKey: correlationId, supersedeKey: "job-report", correlationId, language: "en",
    cost: { estimatedMinor: null, currency: "NGN" },
  }, now);
  return { published: true as const, intentId: intent.id, duplicate: intent.duplicate, report };
}

/**
 * Resolves a tapped report button to the report it was sent with. The payload is only a
 * lookup key: the participant comes from the server and must own the attempt.
 */
export async function findJobReportForChoice(db: AppDatabase, participantId: string, payload: string) {
  const attemptId = /^neo-notification:([0-9a-f-]{36}):\d$/.exec(payload)?.[1];
  if (!attemptId) return;
  const row = await db.queryOne<{ intentId: string; correlationId: string }>(
    `SELECT intent.id AS "intentId", intent.intent->>'correlationId' AS "correlationId"
     FROM neo_notification_attempts attempt
     JOIN neo_notification_deliveries delivery ON delivery.id = attempt.delivery_id
     JOIN neo_notification_intents intent ON intent.delivery_id = delivery.id
     WHERE attempt.id = $1 AND delivery.participant_id = $2`, [attemptId, participantId],
  );
  const key = parseJobReportCorrelationId(row?.correlationId);
  const report = key && await getJobDailyReport(db, participantId, key.taskId, key.reportDate);
  return report && { intentId: row!.intentId, report };
}
