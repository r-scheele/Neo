import { chmodSync, mkdirSync, writeFileSync } from "node:fs";

import { assistantQualityTranscriptFixtures } from "../benchmarks/assistant-quality/v1/transcripts";
import { runAssistantQualityBenchmark } from "../src/shared/assistant-quality-benchmark";

const report = await runAssistantQualityBenchmark(assistantQualityTranscriptFixtures);
mkdirSync("artifacts", { recursive: true });
writeFileSync("artifacts/assistant-quality-baseline.json", `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
chmodSync("artifacts/assistant-quality-baseline.json", 0o600);

console.log(JSON.stringify({ baseline: report.baseline, metrics: report.metrics, fixtures: report.fixtures }, null, 2));
for (const turn of report.turns.filter((item) => !item.pass)) {
  const failures = turn.assertions.filter((assertion) => !assertion.pass).map((assertion) => assertion.name);
  console.log(`BASELINE GAP ${turn.fixtureId}/${turn.turnId}: ${failures.join(", ")}`);
}
