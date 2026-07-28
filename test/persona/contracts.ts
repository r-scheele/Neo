export const PERSONA_SCENARIO_SCHEMA_VERSION = "neo-persona-scenario-v1" as const;
export const PERSONA_RESULT_SCHEMA_VERSION = "neo-persona-scenario-result-v1" as const;
export const PERSONA_REPORT_SCHEMA_VERSION = "neo-persona-outcome-report-v1" as const;

export const PERSONA_ROLES = ["buyer", "seller", "system"] as const;
export type PersonaRole = (typeof PERSONA_ROLES)[number];

export const PERSONA_GROUPS = [
  "buyer-discovery",
  "buyer-checkout",
  "buyer-post-purchase",
  "buyer-retention",
  "seller-onboarding-catalogue",
  "seller-operations",
  "seller-money-customers",
  "provider-admin",
] as const;
export type PersonaGroup = (typeof PERSONA_GROUPS)[number];

export const PERSONA_FAILURE_VARIANTS = [
  "duplicateReplay",
  "deniedOwnership",
  "staleState",
  "providerFailure",
] as const;
export type PersonaFailureVariant = (typeof PERSONA_FAILURE_VARIANTS)[number];
export const PERSONA_EVIDENCE_SLOTS = [
  "primary",
  "boundary",
  ...PERSONA_FAILURE_VARIANTS,
] as const;
export type PersonaEvidenceSlot = (typeof PERSONA_EVIDENCE_SLOTS)[number];

export type PersonaEvidenceReference = {
  file: string;
  testName: string;
};

export type PersonaAssertionContract = {
  expectation: string;
  evidence: PersonaEvidenceSlot;
};

export type PersonaScenarioContracts = {
  state: PersonaAssertionContract;
  effects: PersonaAssertionContract & { maximumUnexpectedWrites: number };
  surface: PersonaAssertionContract;
  provider: PersonaAssertionContract & { maximumUnexpectedCalls: number };
  failures: Record<PersonaFailureVariant, PersonaAssertionContract>;
};

export type PersonaEvidenceExecution = {
  file: string;
  testName: string;
  status: "passed" | "failed";
  tests: number;
  passed: number;
  failed: number;
  skipped: number;
  durationMs: number;
  error?: string;
};

export type PersonaContractResult = {
  family: "state" | "effects" | "surface" | "provider" | PersonaFailureVariant;
  expectation: string;
  evidence: PersonaEvidenceSlot;
  pass: boolean;
};

export type PersonaScenarioResult = {
  schemaVersion: typeof PERSONA_RESULT_SCHEMA_VERSION;
  id: string;
  role: PersonaRole;
  group: PersonaGroup;
  capability: string;
  status: "passed" | "failed";
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  evidence: Record<PersonaEvidenceSlot, PersonaEvidenceExecution>;
  assertions: PersonaContractResult[];
};

export type PersonaScenarioContext = {
  executeEvidence(reference: PersonaEvidenceReference): Promise<PersonaEvidenceExecution>;
  now?(): Date;
};

export type PersonaScenario = {
  schemaVersion: typeof PERSONA_SCENARIO_SCHEMA_VERSION;
  id: string;
  role: PersonaRole;
  group: PersonaGroup;
  capability: string;
  contracts: PersonaScenarioContracts;
  evidence: Record<PersonaEvidenceSlot, PersonaEvidenceReference>;
  run(context: PersonaScenarioContext): Promise<PersonaScenarioResult>;
};

export type PersonaScenarioReport = {
  schemaVersion: typeof PERSONA_REPORT_SCHEMA_VERSION;
  manifestVersion: string;
  role: PersonaRole | "all";
  group?: PersonaGroup;
  scenarioId?: string;
  status: "passed" | "failed";
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  scenarioCount: number;
  passed: number;
  failed: number;
  scenarios: PersonaScenarioResult[];
};

export async function executePersonaScenario(
  scenario: Omit<PersonaScenario, "run">,
  context: PersonaScenarioContext,
): Promise<PersonaScenarioResult> {
  const startedAt = (context.now?.() ?? new Date()).toISOString();
  const startedMs = Date.parse(startedAt);
  const executions = new Map<string, PersonaEvidenceExecution>();
  const evidence = {} as Record<PersonaEvidenceSlot, PersonaEvidenceExecution>;
  for (const slot of PERSONA_EVIDENCE_SLOTS) {
    const reference = scenario.evidence[slot];
    const key = `${reference.file}\u0000${reference.testName}`;
    let execution = executions.get(key);
    if (!execution) {
      execution = await context.executeEvidence(reference);
      executions.set(key, execution);
    }
    evidence[slot] = structuredClone(execution);
  }
  const evidencePass = Object.fromEntries(PERSONA_EVIDENCE_SLOTS.map((slot) =>
    [slot, evidence[slot].status === "passed"])) as Record<PersonaEvidenceSlot, boolean>;
  const assertions: PersonaContractResult[] = [
    contractResult("state", scenario.contracts.state, evidencePass),
    contractResult("effects", scenario.contracts.effects, evidencePass),
    contractResult("surface", scenario.contracts.surface, evidencePass),
    contractResult("provider", scenario.contracts.provider, evidencePass),
    ...PERSONA_FAILURE_VARIANTS.map((variant) =>
      contractResult(variant, scenario.contracts.failures[variant], evidencePass)),
  ];
  const finishedAt = (context.now?.() ?? new Date()).toISOString();
  return {
    schemaVersion: PERSONA_RESULT_SCHEMA_VERSION,
    id: scenario.id,
    role: scenario.role,
    group: scenario.group,
    capability: scenario.capability,
    status: assertions.every((assertion) => assertion.pass) ? "passed" : "failed",
    startedAt,
    finishedAt,
    durationMs: Math.max(0, Date.parse(finishedAt) - startedMs),
    evidence,
    assertions,
  };
}

function contractResult(
  family: PersonaContractResult["family"],
  contract: PersonaAssertionContract,
  evidencePass: Record<PersonaEvidenceSlot, boolean>,
): PersonaContractResult {
  return {
    family,
    expectation: contract.expectation,
    evidence: contract.evidence,
    pass: evidencePass[contract.evidence],
  };
}
