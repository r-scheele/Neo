import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  PERSONA_FAILURE_VARIANTS,
  PERSONA_REPORT_SCHEMA_VERSION,
  type PersonaEvidenceExecution,
  type PersonaScenario,
  type PersonaScenarioContext,
} from "./persona/contracts";
import {
  expectedPersonaIds,
  personaScenarioRegistry,
  validatePersonaScenarioRegistry,
} from "./persona/registry";
import {
  buildPersonaScenarioReport,
  markdownReport,
  writePersonaScenarioReport,
} from "./persona/report";
import { parseTapSummary, redactPersonaText } from "./persona/runtime";

test("persona registry provides one validated executable contract for every matrix ID", () => {
  const errors = validatePersonaScenarioRegistry(personaScenarioRegistry, { checkEvidenceFiles: true });
  assert.deepEqual(errors, []);
  assert.equal(personaScenarioRegistry.length, 62);
  assert.deepEqual(personaScenarioRegistry.map((scenario) => scenario.id), expectedPersonaIds());
  assert.equal(new Set(personaScenarioRegistry.map((scenario) => scenario.run)).size, 62);
  assert.deepEqual(
    personaScenarioRegistry.map((scenario) => scenario.run.name),
    expectedPersonaIds().map((id) => `runPersona${id}`),
  );

  for (const scenario of personaScenarioRegistry) {
    assert.ok(scenario.contracts.state.expectation);
    assert.ok(scenario.contracts.effects.expectation);
    assert.equal(scenario.contracts.effects.maximumUnexpectedWrites, 0);
    assert.ok(scenario.contracts.surface.expectation);
    assert.ok(scenario.contracts.provider.expectation);
    assert.equal(scenario.contracts.provider.maximumUnexpectedCalls, 0);
    assert.deepEqual(Object.keys(scenario.contracts.failures), [...PERSONA_FAILURE_VARIANTS]);
  }
});

test("persona registry validation rejects duplicate drivers and incomplete outcome contracts", () => {
  const original = personaScenarioRegistry[0]!;
  const duplicateRun = {
    ...personaScenarioRegistry[1]!,
    id: original.id,
    run: original.run,
  };
  const missingFailure = {
    ...original,
    id: "B02",
    run: async (context: PersonaScenarioContext) => await original.run(context),
    contracts: {
      ...original.contracts,
      failures: {
        ...original.contracts.failures,
        providerFailure: undefined,
      },
    },
  } as unknown as PersonaScenario;
  const errors = validatePersonaScenarioRegistry([original, duplicateRun, missingFailure]);

  assert.ok(errors.some((error) => /duplicate scenario ID/.test(error)));
  assert.ok(errors.some((error) => /run function must be unique/.test(error)));
  assert.ok(errors.some((error) => /missing providerFailure failure contract/.test(error)));
  assert.ok(errors.some((error) => /missing executable scenario/.test(error)));
});

test("each scenario run returns per-contract evidence instead of aggregate file counts", async () => {
  const scenario = personaScenarioRegistry[0]!;
  const calls: string[] = [];
  const timestamps = [
    new Date("2026-07-28T10:00:00.000Z"),
    new Date("2026-07-28T10:00:01.250Z"),
  ];
  const result = await scenario.run({
    executeEvidence: async (reference) => {
      calls.push(`${reference.file}::${reference.testName}`);
      return passedEvidence(reference.file, reference.testName);
    },
    now: () => timestamps.shift()!,
  });

  assert.equal(result.id, "B01");
  assert.equal(result.status, "passed");
  assert.equal(result.durationMs, 1_250);
  assert.equal(result.assertions.length, 8);
  assert.deepEqual(result.assertions.map((assertion) => assertion.family), [
    "state",
    "effects",
    "surface",
    "provider",
    "duplicateReplay",
    "deniedOwnership",
    "staleState",
    "providerFailure",
  ]);
  assert.equal(calls.length, 5);
  assert.equal(new Set(calls).size, 5);
  assert.ok(result.assertions.every((assertion) => assertion.pass));
});

test("persona reports preserve every ID and redact errors in JSON and Markdown", async () => {
  const scenario = personaScenarioRegistry[0]!;
  const timestamps = [
    new Date("2026-07-28T10:00:00.000Z"),
    new Date("2026-07-28T10:00:00.500Z"),
  ];
  const result = await scenario.run({
    executeEvidence: async (reference) => ({
      ...passedEvidence(reference.file, reference.testName),
      status: "failed",
      passed: 0,
      failed: 1,
      error: "buyer +2348012345678 email ada@example.com authorization=token_abcdefghijklmnopqrstuvwxyz",
    }),
    now: () => timestamps.shift()!,
  });
  const report = buildPersonaScenarioReport({
    manifestVersion: "neo-persona-e2e-v2",
    role: "buyer",
    scenarioId: "B01",
    startedAt: "2026-07-28T10:00:00.000Z",
    finishedAt: "2026-07-28T10:00:00.500Z",
    scenarios: [result],
  });

  assert.equal(report.schemaVersion, PERSONA_REPORT_SCHEMA_VERSION);
  assert.equal(report.scenarioCount, 1);
  assert.equal(report.failed, 1);
  const serialized = JSON.stringify(report);
  assert.doesNotMatch(serialized, /2348012345678|ada@example\.com|token_abcdefghijklmnopqrstuvwxyz/);
  assert.match(serialized, /\[REDACTED_PHONE\]|\[REDACTED_EMAIL\]|\[REDACTED\]/);
  const markdown = markdownReport(report);
  assert.match(markdown, /### B01/);
  assert.match(markdown, /duplicateReplay/);

  const directory = mkdtempSync(join(tmpdir(), "neo-persona-report-"));
  try {
    const paths = writePersonaScenarioReport(directory, report);
    assert.equal(JSON.parse(readFileSync(paths.jsonPath, "utf8")).scenarios[0].id, "B01");
    assert.match(readFileSync(paths.markdownPath, "utf8"), /Per-ID outcomes/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("persona TAP parsing and redaction are deterministic", () => {
  assert.deepEqual(parseTapSummary("# tests 9\n# pass 2\n# fail 1\n# skipped 6\n"), {
    tests: 9,
    pass: 2,
    fail: 1,
    skipped: 6,
  });
  assert.equal(
    redactPersonaText("contact 08012345678 at ada@example.com token=secret-value"),
    "contact [REDACTED_PHONE] at [REDACTED_EMAIL] token=[REDACTED]",
  );
});

function passedEvidence(file: string, testName: string): PersonaEvidenceExecution {
  return {
    file,
    testName,
    status: "passed",
    tests: 1,
    passed: 1,
    failed: 0,
    skipped: 0,
    durationMs: 25,
  };
}
