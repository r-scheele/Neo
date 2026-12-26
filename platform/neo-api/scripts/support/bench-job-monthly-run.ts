// AFTER: runs the 30 days through the real notification pipeline with a fake clock and fake WhatsApp.
import { BENCH, benchOperation, type BenchOperation } from "../fixtures/bench-job-monthly";
import { fixtureApplications, fixtureJobResults } from "../fixtures/job-results-fixture";
import { openJobReportHarness } from "./job-report-harness";

export async function runBenchAfter(optOut: boolean) {
  // Lagos is UTC+1 all year: 07:00Z is 08:00 local.
  const at = (day: number, time: string) => new Date(Date.UTC(2026, 11, day, ...time.split(":").map(Number) as [number, number])).toISOString();
  const neo = await openJobReportHarness(at(1, "07:00"));
  const operations: BenchOperation[] = [];
  const held: string[] = [];
  let attempts = 0;
  let inbound = 0;
  let conversation = 0;
  try {
    const task = await neo.createTask("bench");
    await neo.allow();
    const source = fixtureJobResults((_, date) => fixtureApplications(
      { submitted: BENCH.submittedPerDay, failed: BENCH.failedPerDay }, date,
    ));
    const receive = async (day: number, body: string) => {
      await neo.inbound(body);
      inbound += 1;
      operations.push(benchOperation(day, "inbound", ++conversation, { capability: "conversation", category: "service", billable: false }));
    };
    const collect = async (day: number, kind: string, intentId: string) => {
      await neo.tick();
      const activity = (await neo.activity(intentId))!;
      if (activity.state === "accepted") {
        const sent = neo.sent.at(-1)!;
        operations.push(benchOperation(day, kind, 1, { category: sent.kind === "template" ? "utility" : "service" }));
      } else if (activity.state !== "deferred") held.push(`d${day}:${kind}:${activity.reasonCode}`);
      return activity;
    };
    for (let day = 1; day <= BENCH.days; day += 1) {
      const date = at(day, "07:00").slice(0, 10);
      neo.setNow(at(day, "08:00"));
      await neo.verifyTemplates();
      const approval = await neo.approvalBatch(task.id, date);
      await collect(day, "approval_batch", approval.id);
      if ((BENCH.inboundDays as readonly number[]).includes(day)) {
        neo.setNow(at(day, "11:00"));
        await receive(day, "Hello");
      }
      neo.setNow(at(day, "17:00"));
      await neo.verifyTemplates(day === BENCH.unavailableTemplateDay ? ["neo_job_daily_report"] : []);
      const report = await neo.report(task.id, date, source);
      if (!report.published) throw new Error("Benchmark report was not published.");
      const retry = !optOut && day === BENCH.retryDay;
      if (retry) neo.rejectNextSend(429);
      let activity = await collect(day, "daily_report", report.intentId);
      if (retry) {
        if (activity.state !== "deferred") throw new Error(`Expected a retry, got ${activity.state}.`);
        neo.setNow(at(day, "17:30"));
        activity = await collect(day, "daily_report", report.intentId);
        if (activity.state !== "accepted") throw new Error("Retry was not accepted.");
      }
      if (optOut && day === BENCH.optOutAfterDay) {
        neo.setNow(at(day, "18:00"));
        await receive(day, "STOP");
      }
    }
    attempts = (await neo.db.queryOne<{ count: number }>("SELECT count(*)::int AS count FROM neo_notification_attempts"))!.count;
    return { operations, held, attempts, inbound, sent: neo.sent };
  } finally {
    await neo.close();
  }
}
