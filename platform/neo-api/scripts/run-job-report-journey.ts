// Prints what Neo would send for the closed-window daily job report. Fixture data, fake WhatsApp.
//   NEO_TEST_POSTGRES_URL=postgresql://neo:neo@127.0.0.1:5549/neo_test_journey \
//     node --import tsx scripts/run-job-report-journey.ts
import { jobReportText } from "../../../whatsapp/neo-commerce/src/job-report-presentation";
import { findJobReportForChoice } from "../src/neo-core/job-daily-reports";
import { fixtureJobResults, usualDay } from "./fixtures/job-results-fixture";
import { openJobReportHarness } from "./support/job-report-harness";

async function main() {
  const neo = await openJobReportHarness("2026-12-20T17:00:00.000Z");
  try {
    console.log("FIXTURE DATA. Fake WhatsApp. No job was searched or applied for.\n");
    await neo.inbound("Apply to 10 remote backend jobs a day and update me at 6 pm");
    const task = await neo.createTask("demo");
    await neo.allow();
    console.log("Customer asked, task created, job updates allowed for 18:00 Africa/Lagos. No application authority granted.");
    neo.setNow("2026-12-22T17:00:00.000Z");
    console.log("48 hours later, 18:00 in Lagos. The 24-hour window is closed.\n");
    await neo.verifyTemplates();
    await neo.report(task.id, "2026-12-22", fixtureJobResults(usualDay));
    await neo.tick();
    for (const message of neo.sent) console.log(`Would send (${message.kind} ${message.template ?? ""}):\n  ${message.text}\n`);
    neo.setNow("2026-12-22T18:00:00.000Z");
    await neo.inbound("View report");
    const found = await findJobReportForChoice(neo.db, neo.participantId, neo.sent[0]!.buttonPayload!);
    console.log(`Customer taps the button. The reply text would be:\n${jobReportText(found!.report)}`);
    console.log("\n(Not sent: the conversation does not route this button to the reply yet.)");
  } finally {
    await neo.close();
  }
}

main().catch((error: unknown) => { console.error(error); process.exitCode = 1; });
