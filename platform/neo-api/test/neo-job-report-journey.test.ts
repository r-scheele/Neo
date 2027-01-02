import assert from "node:assert/strict";
import test from "node:test";
import { createUser } from "../src/commerce/commerce";
import { jobReportText } from "../../../whatsapp/neo-commerce/src/job-report-presentation";
import { countJobApplications, findJobReportForChoice, getJobDailyReport, listLatestJobReports } from "../src/neo-core/job-daily-reports";
import { erasePersonalNeoTasks, stopPersonalNeoTasks } from "../src/neo-core/task-privacy";
import { transitionNeoTask } from "../src/neo-core/tasks";
import { getNotificationPermission, getNotificationPreferences, setNotificationPause, setNotificationPreferences, setNotificationPurposeConsent } from "../src/shared/notifications/preferences";
import { createNotificationWhatsAppAdapter } from "../src/shared/notifications/whatsapp";
import { isJobReportBody, isJobReportValue, jobReportCopy } from "../src/shared/notifications/job-report";
import { publishNotificationIntent } from "../src/shared/notifications/store";
import { createPrivacyDeletionRequest, privacyFulfilmentTasksForRequest, reviewPrivacyRequest } from "../src/shared/privacy";
import { proposeNotificationTemplate, saveNotificationTemplateSnapshot } from "../src/shared/notifications/templates";
import type { UploadStorage } from "../src/shared/uploads";
import { fixtureApplications, fixtureJobResults, usualDay } from "../scripts/fixtures/job-results-fixture";
import { journeyRoute, openJobReportHarness, type JobReportHarness } from "../scripts/support/job-report-harness";
import "./support/block-network";

const asked = "2026-12-20T17:00:00.000Z";
const sixPm = "2026-12-22T17:00:00.000Z";
const date = "2026-12-22";
const source = fixtureJobResults(usualDay);

/** A customer who asked two days ago and has been silent since. */
async function journey(action: (neo: JobReportHarness, taskId: string) => Promise<void>) {
  const neo = await openJobReportHarness(asked);
  try {
    await neo.inbound("Apply to 10 remote backend jobs a day and update me at 6 pm");
    const task = await neo.createTask("request-1");
    await neo.allow();
    neo.setNow(sixPm);
    await neo.verifyTemplates();
    await action(neo, task.id);
  } finally {
    await neo.close();
  }
}

async function publish(neo: JobReportHarness, taskId: string, from = source) {
  const result = await neo.report(taskId, date, from);
  assert.ok(result.published);
  await neo.tick();
  return { ...result, activity: (await neo.activity(result.intentId))! };
}

test("48 hours silent: one approved template at 18:00 Lagos with the exact counts", () => journey(async (neo, taskId) => {
  neo.setNow("2026-12-22T16:59:00.000Z");
  const first = await publish(neo, taskId);
  assert.equal(neo.sent.length, 0, "nothing before 18:00");
  neo.setNow(sixPm);
  await neo.tick();
  await publish(neo, taskId);
  await neo.tick();
  assert.equal(neo.sent.length, 1);
  assert.equal(neo.sent[0]!.kind, "template");
  assert.deepEqual(neo.sent[0]!.parameters.slice(1), ["22 Dec 2026", "10", "8", "8", "0", "2"]);
  assert.match(neo.sent[0]!.parameters[0]!, /^[0-9A-F]{6}$/);
  assert.equal((await neo.activity(first.intentId))!.state, "accepted");
}));

test("consent to updates is separate from the task and grants no application authority", () => journey(async (neo, taskId) => {
  assert.equal((await getNotificationPermission(neo.db, neo.participantId, "purpose", "job_updates"))!.granted, true);
  const task = await neo.db.queryOne<{ state: string; approval_id: string | null }>("SELECT state, approval_id FROM neo_tasks WHERE id = $1", [taskId]);
  assert.deepEqual(task, { state: "created", approval_id: null });
  await setNotificationPurposeConsent(neo.db, neo.participantId, "job_updates", false);
  const result = await publish(neo, taskId);
  assert.equal(result.activity.reasonCode, "consent_required");
  assert.equal(neo.sent.length, 0);
}));

test("no usable template: held in history and still readable", () => journey(async (neo, taskId) => {
  // A later verification time is needed to replace the earlier approved snapshot.
  neo.setNow("2026-12-22T17:00:01.000Z");
  await neo.verifyTemplates(["neo_job_daily_report"]);
  const result = await publish(neo, taskId);
  assert.equal(result.activity.state, "held");
  assert.equal(result.activity.reasonCode, "template_unavailable");
  assert.equal(neo.sent.length, 0);
  assert.equal((await listLatestJobReports(neo.db, neo.participantId))[0]!.submitted, 8);
}));

test("two concurrent tasks: each button and reply resolves only its own report", () => journey(async (neo, taskId) => {
  const other = await neo.createTask("request-2", "remote data", 5);
  const both = fixtureJobResults((id) => id === taskId ? usualDay() : fixtureApplications({ submitted: 3, failed: 2 }, "data"));
  await publish(neo, taskId, both);
  await publish(neo, other.id, both);
  assert.equal(neo.sent.length, 2);
  for (const message of neo.sent) {
    const found = (await findJobReportForChoice(neo.db, neo.participantId, message.buttonPayload!))!;
    assert.equal(found.report.taskId, message.correlationId.split(":")[1]);
    assert.equal(String(found.report.submitted), message.parameters[4]);
  }
  neo.setNow("2026-12-22T17:30:00.000Z");
  await neo.inbound("report");
  const reports = await listLatestJobReports(neo.db, neo.participantId);
  assert.deepEqual(reports.map(({ taskId: id, submitted, failed }) => [id === taskId, submitted, failed]).sort(),
    [[false, 3, 2], [true, 8, 0]]);
  const own = await listLatestJobReports(neo.db, neo.participantId, other.id);
  assert.equal(own.length, 1);
  assert.match(jobReportText(own[0]!), /remote data jobs.*\n.*Submitted: 3\. Failed: 2\. Need your input: 0\./);
  assert.equal(await findJobReportForChoice(neo.db, "someone-else", neo.sent[0]!.buttonPayload!), undefined);
  assert.deepEqual(await listLatestJobReports(neo.db, "someone-else", taskId), []);
}));

test("window open: the full breakdown is sent as ordinary text", () => journey(async (neo, taskId) => {
  neo.setNow("2026-12-22T16:00:00.000Z");
  await neo.inbound("hi");
  neo.setNow(sixPm);
  await publish(neo, taskId);
  assert.equal(neo.sent[0]!.kind, "text");
  assert.match(neo.sent[0]!.text, /Found: 10\. Prepared: 8\. Submitted: 8\. Failed: 0\. Need your input: 2\./);
}));

test("STOP stops the pending report", () => journey(async (neo, taskId) => {
  neo.setNow("2026-12-22T12:00:00.000Z");
  const result = await neo.report(taskId, date, source);
  assert.ok(result.published);
  await neo.inbound("STOP");
  neo.setNow(sixPm);
  await neo.tick();
  assert.equal(neo.sent.length, 0);
  assert.equal((await neo.activity(result.intentId))!.reasonCode, "opted_out");
}));

test("a notification pause holds the report back", () => journey(async (neo, taskId) => {
  await setNotificationPause(neo.db, neo.participantId, { taskId }, "2026-12-28T00:00:00.000Z");
  const result = await publish(neo, taskId);
  assert.equal(neo.sent.length, 0);
  assert.equal(result.activity.reasonCode, "expires_before_eligible");
}));

test("a paused task publishes nothing", () => journey(async (neo, taskId) => {
  await transitionNeoTask(neo.db, neo.actor, { taskId, requestId: "pause", expectedVersion: 1, action: { operation: "pause" } }, sixPm);
  assert.deepEqual(await neo.report(taskId, date, source), { published: false, reason: "task_inactive" });
}));

test("a task cancelled after publication sends nothing", () => journey(async (neo, taskId) => {
  neo.setNow("2026-12-22T12:00:00.000Z");
  const result = await neo.report(taskId, date, source);
  assert.ok(result.published);
  await transitionNeoTask(neo.db, neo.actor, { taskId, requestId: "cancel", expectedVersion: 1, action: { operation: "cancel" } }, neo.now);
  neo.setNow(sixPm);
  await neo.tick();
  assert.equal(neo.sent.length, 0);
  assert.equal((await neo.activity(result.intentId))!.reasonCode, "task_unavailable");
  assert.deepEqual(await neo.report(taskId, date, source), { published: false, reason: "task_inactive" });
}));

test("no jobs found is not sent and is reported truthfully on request", () => journey(async (neo, taskId) => {
  const result = await publish(neo, taskId, fixtureJobResults(() => []));
  assert.equal(result.activity.reasonCode, "no_change");
  assert.equal(neo.sent.length, 0);
  assert.match(jobReportText(result.report), /No matching jobs were found\. Nothing was submitted\./);
}));

test("discovery unavailable never goes out as a template and is not called 'no jobs'", () => journey(async (neo, taskId) => {
  const down = fixtureJobResults(() => "unavailable");
  const held = await publish(neo, taskId, down);
  assert.equal(held.activity.state, "held");
  assert.equal(neo.sent.length, 0);
  assert.match(jobReportText(held.report), /job search was unavailable/);
  neo.setNow("2026-12-23T16:00:00.000Z");
  await neo.inbound("hi");
  neo.setNow("2026-12-23T17:00:00.000Z");
  const next = await neo.report(taskId, "2026-12-23", down);
  assert.ok(next.published);
  await neo.tick();
  assert.equal(neo.sent[0]!.kind, "text");
  assert.match(neo.sent[0]!.text, /job search was unavailable/);
}));

test("results keep the first snapshot, need receipts and refuse fixtures in production", () => journey(async (neo, taskId) => {
  neo.runtime.environment = "production";
  await assert.rejects(neo.report(taskId, date, source), /Fixture/);
  neo.runtime.environment = "test";
  await assert.rejects(neo.report("missing-task", date, source), /not found/);
  await publish(neo, taskId);
  const again = await neo.report(taskId, date, fixtureJobResults(() => []));
  assert.ok(again.published && again.duplicate);
  assert.equal((await getJobDailyReport(neo.db, neo.participantId, taskId, date))!.submitted, 8);
  assert.throws(() => countJobApplications([{ id: "a", state: "submitted" }]), /receipt/);
  assert.throws(() => countJobApplications([{ id: "a", state: "failed" }, { id: "a", state: "failed" }]), /repeated/);
  assert.deepEqual(countJobApplications(fixtureApplications({ discovered: 2, prepared: 1, submitted: 1, failed: 1, needs_input: 1 })),
    { discovered: 6, prepared: 3, submitted: 1, failed: 1, needsInput: 1 });
}));

test("a second workflow uses the same publish API and needs marketing consent", () => journey(async (neo) => {
  const definition = {
    name: "neo_price_drop", language: "en", version: 1, purpose: "price_drop_alerts" as const, category: "marketing" as const,
    eventTypes: ["task_progress" as const], variables: [{ field: "count" as const, maxLength: 6, sensitivity: "public" as const }], quickReplies: [],
  };
  await proposeNotificationTemplate(neo.db, journeyRoute, definition);
  neo.setNow("2026-12-22T17:00:05.000Z");
  await saveNotificationTemplateSnapshot(neo.db, journeyRoute, [{
    name: definition.name, language: "en", version: 1, category: "marketing", status: "approved", bodyVariableCount: 1, quickReplyIndices: [],
  }], neo.now);
  const drop = async (key: string) => {
    const { id } = await publishNotificationIntent(neo.db, {
      version: 1, participantId: neo.participantId, routeId: journeyRoute.routeId, purpose: "price_drop_alerts",
      eventType: "task_progress", data: { phase: "completed", count: 2 }, priority: "normal", delivery: { mode: "immediate" },
      expiresAt: "2026-12-23T17:00:00.000Z", deduplicationKey: key, correlationId: key, language: "en", sensitivity: "public",
      cost: { estimatedMinor: null, currency: "NGN" },
    }, neo.now);
    await neo.tick();
    return (await neo.activity(id))!;
  };
  assert.equal((await drop("price:1")).reasonCode, "consent_required");
  assert.equal(neo.sent.length, 0);
  await setNotificationPurposeConsent(neo.db, neo.participantId, "price_drop_alerts", true);
  assert.equal((await drop("price:2")).state, "accepted");
  assert.deepEqual([neo.sent.length, neo.sent[0]!.template, neo.sent[0]!.parameters], [1, "neo_price_drop", ["2"]]);
}));

test("account erasure deletes the saved job reports", () => journey(async (neo, taskId) => {
  await publish(neo, taskId);
  const opened = await createPrivacyDeletionRequest(neo.db, { userId: neo.participantId, phoneNumber: neo.phone });
  const reviewed = await reviewPrivacyRequest(neo.db, {
    actor: { actorType: "admin", actorId: "local-admin" }, requestId: opened.request.id, status: "completed",
    notes: "Local erasure check.", executionEnabled: true,
    // The account has no uploads, so the storage is required but never called.
    uploadStorage: {} as UploadStorage,
  });
  assert.equal(reviewed.status, "completed",
    JSON.stringify((await privacyFulfilmentTasksForRequest(neo.db, opened.request.id)).filter((item) => item.status !== "completed")));
  assert.equal(await getJobDailyReport(neo.db, neo.participantId, taskId, date), undefined);
  assert.deepEqual(await neo.db.query("SELECT 1 FROM neo_job_daily_reports"), []);
}));

const attempts = (neo: JobReportHarness) => neo.db.query<{ state: string }>("SELECT state FROM neo_notification_attempts");
const generic = (neo: JobReportHarness, key: string, taskId: string, deduplicationKey = key) => publishNotificationIntent(neo.db, {
  version: 1, participantId: neo.participantId, taskId, routeId: journeyRoute.routeId, purpose: "job_updates",
  eventType: "task_progress", data: { phase: "completed", count: 3 }, priority: "normal", delivery: { mode: "immediate" },
  expiresAt: "2026-12-23T17:00:00.000Z", deduplicationKey, correlationId: key, language: "en", sensitivity: "public",
  cost: { estimatedMinor: null, currency: "NGN" },
}, neo.now);

test("a plain count can never fill the report template", () => journey(async (neo, taskId) => {
  const { id } = await generic(neo, "generic:1", taskId);
  await neo.tick();
  assert.equal(neo.sent.length, 0, JSON.stringify(neo.sent));
  assert.equal((await neo.activity(id))!.reasonCode, "template_unavailable");
}));

test("a report intent without its saved snapshot is blocked before any attempt", () => journey(async (neo, taskId) => {
  const { id } = await generic(neo, `job-report:${taskId}:${date}`, taskId);
  await neo.tick();
  assert.equal(neo.sent.length, 0);
  assert.deepEqual([(await neo.activity(id))!.state, (await neo.activity(id))!.reasonCode], ["held", "report_snapshot_missing"]);
  assert.deepEqual(await attempts(neo), []);
}));

test("the unwrapped adapter the dev server uses sends the snapshot values", () => journey(async (neo, taskId) => {
  neo.runtime.adapters = new Map([[journeyRoute.routeId, createNotificationWhatsAppAdapter(neo.provider)]]);
  await publish(neo, taskId);
  assert.deepEqual(neo.sent[0]!.parameters.slice(2), ["10", "8", "8", "0", "2"]);
}));

test("another approved job template that sorts first is not used for a report", () => journey(async (neo, taskId) => {
  const definition = {
    name: "aaa_job_generic", language: "en", version: 1, purpose: "job_updates" as const, category: "utility" as const,
    eventTypes: ["task_progress" as const], variables: [{ field: "count" as const, maxLength: 6, sensitivity: "public" as const }], quickReplies: [],
  };
  await proposeNotificationTemplate(neo.db, journeyRoute, definition);
  neo.setNow("2026-12-22T17:00:01.000Z");
  // A snapshot describes the whole account, so the report template stays listed beside it.
  await saveNotificationTemplateSnapshot(neo.db, journeyRoute, [
    { name: definition.name, language: "en", version: 1, category: "utility", status: "approved", bodyVariableCount: 1, quickReplyIndices: [] },
    { name: "neo_job_daily_report", language: "en", version: 1, category: "utility", status: "approved", bodyVariableCount: 7, quickReplyIndices: [0] },
  ], neo.now);
  const result = await publish(neo, taskId);
  assert.equal(result.activity.state, "accepted");
  assert.equal(neo.sent[0]!.template, "neo_job_daily_report");
}));

test("a task's free text is never put in a proactive message", () => journey(async (neo) => {
  const task = await neo.createTask("request-pii", "backend\nfor Ada, call 08031234567 or ada@example.com\n");
  await publish(neo, task.id);
  neo.setNow("2026-12-23T16:00:00.000Z");
  await neo.inbound("hi");
  neo.setNow("2026-12-23T17:00:00.000Z");
  await neo.report(task.id, "2026-12-23", source);
  await neo.tick();
  assert.deepEqual(neo.sent.map(({ kind }) => kind), ["template", "text"]);
  assert.doesNotMatch(JSON.stringify(neo.sent), /08031234567|ada@example\.com|for Ada/);
}));

test("two reports can be told apart by their reference and date", () => journey(async (neo, taskId) => {
  const other = await neo.createTask("request-2", "remote data", 5);
  await publish(neo, taskId);
  await publish(neo, other.id);
  const [first, second] = neo.sent;
  assert.notEqual(first!.text, second!.text);
  assert.match(first!.text, /^Your job report [0-9A-F]{6} for 22 Dec 2026\./);
}));

test("a saved fixture snapshot is refused outside local and test runtimes", () => journey(async (neo, taskId) => {
  neo.setNow("2026-12-22T12:00:00.000Z");
  await neo.report(taskId, date, source);
  const verified = { ...source, provenance: "verified" as const };
  for (const environment of ["production", "staging"]) {
    neo.runtime.environment = environment;
    await assert.rejects(neo.report(taskId, date, verified), /Fixture/);
  }
}));

test("publishing again after the report time or timezone changed is a safe repeat", () => journey(async (neo, taskId) => {
  const first = await publish(neo, taskId);
  await setNotificationPreferences(neo.db, neo.participantId, { digestMinute: 19 * 60, timezone: "Europe/London" });
  const again = await neo.report(taskId, date, source);
  assert.ok(again.published && again.duplicate);
  assert.equal(again.intentId, first.intentId);
}));

test("backfilling an older date does not supersede today's report", () => journey(async (neo, taskId) => {
  neo.setNow("2026-12-22T12:00:00.000Z");
  const today = await neo.report(taskId, date, source);
  await neo.report(taskId, "2026-12-21", source);
  neo.setNow(sixPm);
  await neo.tick();
  assert.ok(today.published);
  assert.equal((await neo.activity(today.intentId))!.state, "accepted");
}));

test("an outage becomes verified if a later check succeeds before anything is sent", () => journey(async (neo, taskId) => {
  neo.setNow("2026-12-22T12:00:00.000Z");
  const down = await neo.report(taskId, date, fixtureJobResults(() => "unavailable"));
  const up = await neo.report(taskId, date, source);
  assert.ok(down.published && up.published);
  assert.deepEqual([up.report.outcome, up.report.submitted], ["verified", 8]);
  const repeat = await neo.report(taskId, date, source);
  assert.ok(repeat.published && repeat.duplicate);
  assert.equal(repeat.intentId, up.intentId);
  neo.setNow(sixPm);
  await neo.tick();
  assert.equal(neo.sent.length, 1);
  assert.equal(neo.sent[0]!.parameters[4], "8");
  assert.equal((await neo.activity(down.intentId))!.reasonCode, "superseded");
}));

test("an outage already told to the customer stays as told", () => journey(async (neo, taskId) => {
  neo.setNow("2026-12-22T16:00:00.000Z");
  await neo.inbound("hi");
  neo.setNow(sixPm);
  await publish(neo, taskId, fixtureJobResults(() => "unavailable"));
  const later = await neo.report(taskId, date, source);
  assert.ok(later.published && later.duplicate);
  assert.equal(later.report.outcome, "discovery_unavailable");
  await neo.tick();
  assert.equal(neo.sent.length, 1);
}));

test("future and impossible local dates are rejected and saved nowhere", () => journey(async (neo, taskId) => {
  await assert.rejects(neo.report(taskId, "2026-12-23", source), /date/);
  await assert.rejects(neo.report(taskId, "2026-02-30", source), /date/);
  assert.deepEqual(await neo.db.query("SELECT 1 FROM neo_job_daily_reports"), []);
}));

test("allowing reports keeps a saved timezone", () => journey(async (neo) => {
  await setNotificationPreferences(neo.db, neo.participantId, { timezone: "Europe/London" });
  await neo.allow();
  assert.equal((await getNotificationPreferences(neo.db, neo.participantId)).timezone, "Europe/London");
}));

test("the disclosure guard accepts only the closed report wording and values", () => {
  const base = { taskId: "t", reportDate: date, discovered: 10, prepared: 8, submitted: 8, failed: 0, needsInput: 2 };
  for (const report of [
    { ...base, outcome: "verified" as const }, { ...base, outcome: "verified" as const, discovered: 0 },
    { ...base, outcome: "discovery_unavailable" as const },
  ]) {
    const { body, values } = jobReportCopy(report);
    assert.ok(isJobReportBody(body), body);
    for (const extra of [`${body} Call 08031234567.`, `Ada. ${body}`, `${body}\nada@example.com`]) assert.ok(!isJobReportBody(extra), extra);
    assert.ok([values.reportRef, values.reportDate].every(isJobReportValue));
  }
  for (const value of ["08031234567", "ada@example.com", "22 Ada 2026", "Ada"]) assert.ok(!isJobReportValue(value), value);
});

test("a template cannot repeat one value across several slots", () => journey(async (neo) => {
  await assert.rejects(proposeNotificationTemplate(neo.db, journeyRoute, {
    name: "neo_job_daily_report", language: "en", version: 1, purpose: "job_updates", category: "utility", eventTypes: ["task_progress"],
    variables: [{ field: "count", maxLength: 6, sensitivity: "public" }, { field: "count", maxLength: 6, sensitivity: "public" }], quickReplies: [],
  }), /Invalid notification template/);
}));

test("erasing tasks also deletes their saved reports", () => journey(async (neo, taskId) => {
  await publish(neo, taskId);
  const { request } = await createPrivacyDeletionRequest(neo.db, { userId: neo.participantId, phoneNumber: neo.phone });
  // The task erasure alone, without the account handler that also deletes reports.
  await neo.db.transaction(async (tx) => {
    await stopPersonalNeoTasks(tx, neo.participantId, request.id, neo.now);
    await erasePersonalNeoTasks(tx, neo.participantId);
  });
  assert.deepEqual(await neo.db.query("SELECT 1 FROM neo_job_daily_reports"), []);
}));

test("an account erased while results are collected gets no saved report", () => journey(async (neo, taskId) => {
  const slow = fixtureJobResults(usualDay);
  const collect = slow.collect;
  slow.collect = async (input) => {
    const opened = await createPrivacyDeletionRequest(neo.db, { userId: neo.participantId, phoneNumber: neo.phone });
    await reviewPrivacyRequest(neo.db, {
      actor: { actorType: "admin", actorId: "local-admin" }, requestId: opened.request.id, status: "completed",
      notes: "Local erasure check.", executionEnabled: true, uploadStorage: {} as UploadStorage,
    });
    return await collect(input);
  };
  await assert.rejects(neo.report(taskId, date, slow), /not found/);
  assert.deepEqual(await neo.db.query("SELECT 1 FROM neo_job_daily_reports"), []);
}));

test("the database refuses a report for a missing task or another person's", () => journey(async (neo, taskId) => {
  const insert = (participant: string, task: string) => neo.db.execute(`INSERT INTO neo_job_daily_reports
    (participant_id, task_id, report_date, outcome, provenance, created_at) VALUES ($1, $2, $3, 'verified', 'fixture', $4)`,
  [participant, task, date, sixPm]);
  await assert.rejects(insert(neo.participantId, "no-such-task"));
  const other = await createUser(neo.db, { phoneNumber: "+2348030000999", roles: ["buyer"] });
  await assert.rejects(insert(other.id, taskId), /owner of its task/);
}));

test("a saved outage never fills the template, and an impossible date is held", () => journey(async (neo, taskId) => {
  await neo.report(taskId, date, fixtureJobResults(() => "unavailable"));
  const outage = await generic(neo, `job-report:${taskId}:${date}`, taskId, "imitation");
  const impossible = await generic(neo, `job-report:${taskId}:2026-02-30`, taskId);
  await neo.tick();
  await neo.tick();
  assert.equal(neo.sent.length, 0, JSON.stringify(neo.sent));
  assert.equal((await neo.activity(outage.id))!.reasonCode, "template_unavailable");
  assert.equal((await neo.activity(impossible.id))!.reasonCode, "report_snapshot_missing");
}));
