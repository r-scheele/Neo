import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  PERSONA_EVIDENCE_SLOTS,
  PERSONA_REPORT_SCHEMA_VERSION,
  type PersonaGroup,
  type PersonaRole,
  type PersonaScenarioReport,
  type PersonaScenarioResult,
} from "./contracts";
import { redactPersonaText } from "./runtime";

export function buildPersonaScenarioReport(input: {
  manifestVersion: string;
  role: PersonaRole | "all";
  group?: PersonaGroup;
  scenarioId?: string;
  startedAt: string;
  finishedAt: string;
  scenarios: PersonaScenarioResult[];
}): PersonaScenarioReport {
  const scenarios = input.scenarios.map(redactScenarioResult);
  const passed = scenarios.filter((scenario) => scenario.status === "passed").length;
  return {
    schemaVersion: PERSONA_REPORT_SCHEMA_VERSION,
    manifestVersion: input.manifestVersion,
    role: input.role,
    ...(input.group ? { group: input.group } : {}),
    ...(input.scenarioId ? { scenarioId: input.scenarioId } : {}),
    status: passed === scenarios.length ? "passed" : "failed",
    startedAt: input.startedAt,
    finishedAt: input.finishedAt,
    durationMs: Math.max(0, Date.parse(input.finishedAt) - Date.parse(input.startedAt)),
    scenarioCount: scenarios.length,
    passed,
    failed: scenarios.length - passed,
    scenarios,
  };
}

export function writePersonaScenarioReport(directory: string, report: PersonaScenarioReport): {
  jsonPath: string;
  markdownPath: string;
} {
  mkdirSync(directory, { recursive: true });
  const suffix = report.scenarioId ?? report.group ?? report.role;
  const basename = `${report.schemaVersion}-${suffix}`;
  const jsonPath = resolve(directory, `${basename}.json`);
  const markdownPath = resolve(directory, `${basename}.md`);
  writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  writeFileSync(markdownPath, markdownReport(report), "utf8");
  return { jsonPath, markdownPath };
}

export function markdownReport(report: PersonaScenarioReport): string {
  const lines = [
    "# Neo Persona Outcome Report",
    "",
    `- Schema: \`${report.schemaVersion}\``,
    `- Manifest: \`${report.manifestVersion}\``,
    `- Selection: \`${report.scenarioId ?? report.group ?? report.role}\``,
    `- Status: **${report.status}**`,
    `- Scenarios: ${report.passed}/${report.scenarioCount} passed`,
    `- Duration: ${report.durationMs} ms`,
    "",
    "## Per-ID outcomes",
    "",
  ];
  for (const scenario of report.scenarios) {
    const uniqueEvidence = [...new Map(PERSONA_EVIDENCE_SLOTS.map((slot) => {
      const execution = scenario.evidence[slot];
      return [`${execution.file}\u0000${execution.testName}`, execution] as const;
    })).values()];
    lines.push(
      `### ${scenario.id} — ${scenario.capability}`,
      "",
      `- Status: **${scenario.status}**`,
      `- Group: \`${scenario.group}\``,
      `- Focused evidence: \`${scenario.evidence.primary.file}\` — ${scenario.evidence.primary.testName}`,
      `- Boundary evidence: \`${scenario.evidence.boundary.file}\` — ${scenario.evidence.boundary.testName}`,
      `- Evidence tests: ${uniqueEvidence.reduce((sum, item) => sum + item.passed, 0)} passed; ${uniqueEvidence.reduce((sum, item) => sum + item.failed, 0)} failed`,
      "",
      "| Contract | Result | Exact expectation |",
      "|---|---:|---|",
      ...scenario.assertions.map((assertion) =>
        `| ${assertion.family} | ${assertion.pass ? "PASS" : "FAIL"} | ${markdownCell(assertion.expectation)} Evidence: \`${scenario.evidence[assertion.evidence].file}\` — ${markdownCell(scenario.evidence[assertion.evidence].testName)}. |`),
      "",
    );
  }
  return `${lines.join("\n")}\n`;
}

function redactScenarioResult(result: PersonaScenarioResult): PersonaScenarioResult {
  const evidence = Object.fromEntries(PERSONA_EVIDENCE_SLOTS.map((slot) => {
    const execution = result.evidence[slot];
    return [slot, {
      ...execution,
      ...(execution.error ? { error: redactPersonaText(execution.error) } : {}),
    }];
  })) as PersonaScenarioResult["evidence"];
  return {
    ...structuredClone(result),
    evidence,
  };
}

function markdownCell(value: string): string {
  return redactPersonaText(value).replaceAll("|", "\\|").replaceAll("\n", " ");
}
