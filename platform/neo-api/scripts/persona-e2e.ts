import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  PERSONA_GROUPS,
  PERSONA_EVIDENCE_SLOTS,
  PERSONA_ROLES,
  type PersonaGroup,
  type PersonaRole,
  type PersonaScenarioResult,
} from "../test/persona/contracts";
import {
  expectedPersonaIds,
  personaScenarioRegistry,
  validatePersonaScenarioRegistry,
} from "../test/persona/registry";
import { buildPersonaScenarioReport, writePersonaScenarioReport } from "../test/persona/report";
import { createPersonaEvidenceExecutor } from "../test/persona/runtime";

export const PERSONA_MANIFEST_VERSION = "neo-persona-e2e-v2" as const;

type PersonaSelection = {
  role: PersonaRole | "all";
  group?: PersonaGroup;
  scenarioId?: string;
};

const args = process.argv.slice(2);
const selection = parseSelection(args);
const reportDir = optionValue(args, "--report-dir");
const listOnly = args.includes("--list");
const matrixIds = validateMatrix();
const validationErrors = validatePersonaScenarioRegistry(personaScenarioRegistry, {
  matrixIds,
  checkEvidenceFiles: true,
});
if (validationErrors.length > 0) {
  throw new Error(`Invalid persona scenario registry:\n${validationErrors.join("\n")}`);
}

const selected = selectScenarios(selection);
if (selected.length === 0) {
  throw new Error(`No persona scenario matched ${selectionLabel(selection)}.`);
}

printManifest(selection, selected, listOnly);
if (listOnly) process.exit(0);

const ensure = spawnSync("npm", ["run", "db:test:ensure"], {
  cwd: process.cwd(),
  env: process.env,
  stdio: "inherit",
});
if (ensure.status !== 0) process.exit(ensure.status ?? 1);

const executeEvidence = createPersonaEvidenceExecutor();
const startedAt = new Date().toISOString();
const results: PersonaScenarioResult[] = [];
for (const scenario of selected) {
  process.stdout.write(`[${results.length + 1}/${selected.length}] ${scenario.id} ${scenario.capability} ... `);
  const result = await scenario.run({ executeEvidence });
  results.push(result);
  process.stdout.write(`${result.status.toUpperCase()} (${result.durationMs} ms)\n`);
  if (result.status === "failed") {
    for (const failed of result.assertions.filter((assertion) => !assertion.pass)) {
      console.error(`  ${failed.family}: ${failed.expectation}`);
    }
  }
}
const finishedAt = new Date().toISOString();
const report = buildPersonaScenarioReport({
  manifestVersion: PERSONA_MANIFEST_VERSION,
  ...selection,
  startedAt,
  finishedAt,
  scenarios: results,
});

if (reportDir) {
  const paths = writePersonaScenarioReport(resolve(process.cwd(), reportDir), report);
  console.log(`Persona outcome evidence: ${paths.jsonPath}`);
  console.log(`Persona outcome summary: ${paths.markdownPath}`);
}
console.log(`Persona E2E ${report.status}: ${report.passed}/${report.scenarioCount} exact scenario drivers passed.`);
process.exit(report.status === "passed" ? 0 : 1);

export function selectScenarios(selectionInput: PersonaSelection) {
  return personaScenarioRegistry.filter((scenario) =>
    (selectionInput.role === "all" || scenario.role === selectionInput.role)
    && (!selectionInput.group || scenario.group === selectionInput.group)
    && (!selectionInput.scenarioId || scenario.id === selectionInput.scenarioId));
}

function validateMatrix(): Set<string> {
  const matrixPath = resolve(process.cwd(), "../../docs/NEO_PERSONA_E2E_TEST_MATRIX.md");
  if (!existsSync(matrixPath)) throw new Error(`Persona matrix is missing: ${matrixPath}`);
  const source = readFileSync(matrixPath, "utf8");
  const ids = [...source.matchAll(/^\| ([BSX]\d{2}) \|/gm)].map((match) => match[1]!);
  const unique = new Set(ids);
  if (ids.length !== unique.size) throw new Error("Persona matrix contains duplicate capability IDs.");
  const expected = expectedPersonaIds();
  for (const id of expected) if (!unique.has(id)) throw new Error(`Persona matrix is missing capability ${id}.`);
  for (const id of unique) if (!expected.includes(id)) throw new Error(`Persona matrix contains unsupported capability ${id}.`);
  return unique;
}

function parseSelection(input: string[]): PersonaSelection {
  const positionalRole = input.find((arg) => ["buyer", "seller", "system", "all"].includes(arg));
  const role = optionValue(input, "--role") ?? positionalRole ?? "all";
  if (role !== "all" && !PERSONA_ROLES.includes(role as PersonaRole)) {
    throw new Error(`Unknown persona role: ${role}. Use buyer, seller, system, or all.`);
  }
  const group = optionValue(input, "--group");
  if (group && !PERSONA_GROUPS.includes(group as PersonaGroup)) {
    throw new Error(`Unknown persona group: ${group}.`);
  }
  const scenarioId = optionValue(input, "--id")?.toUpperCase();
  if (scenarioId && !expectedPersonaIds().includes(scenarioId)) {
    throw new Error(`Unknown persona scenario ID: ${scenarioId}.`);
  }
  return {
    role: role as PersonaRole | "all",
    ...(group ? { group: group as PersonaGroup } : {}),
    ...(scenarioId ? { scenarioId } : {}),
  };
}

function printManifest(
  selectionInput: PersonaSelection,
  scenarios: ReturnType<typeof selectScenarios>,
  includeEvidence: boolean,
): void {
  const groups = [...new Set(scenarios.map((scenario) => scenario.group))];
  console.log(
    `${PERSONA_MANIFEST_VERSION}: ${selectionLabel(selectionInput)}, groups=${groups.length}, scenarios=${scenarios.length}`,
  );
  for (const group of groups) {
    const members = scenarios.filter((scenario) => scenario.group === group);
    console.log(`- ${group}: ${members.map((scenario) => scenario.id).join(", ")}`);
    if (includeEvidence) {
      for (const scenario of members) {
        console.log(`  ${scenario.id}: ${scenario.capability}`);
        for (const slot of PERSONA_EVIDENCE_SLOTS) {
          const reference = scenario.evidence[slot];
          console.log(`    ${slot}: ${reference.file} :: ${reference.testName}`);
        }
      }
    }
  }
}

function selectionLabel(selectionInput: PersonaSelection): string {
  return [
    `role=${selectionInput.role}`,
    selectionInput.group ? `group=${selectionInput.group}` : undefined,
    selectionInput.scenarioId ? `id=${selectionInput.scenarioId}` : undefined,
  ].filter(Boolean).join(", ");
}

function optionValue(input: string[], name: string): string | undefined {
  const index = input.indexOf(name);
  if (index === -1) return undefined;
  const value = input[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`${name} requires a value.`);
  return value;
}
