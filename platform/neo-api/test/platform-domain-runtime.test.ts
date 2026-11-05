import assert from "node:assert/strict";
import test from "node:test";

import { COMMERCE_CONVERSATION_DOMAIN_REGISTRATION } from "../src/commerce/commerce-conversation-domain";
import {
  defineDomainRuntimeDirectory,
  defineDomainRuntimeRegistration,
  dispatchDomainAction,
  dispatchDomainRead,
  PlatformDomainRuntimeError,
  resolveDomainRuntime,
} from "../src/shared/platform/domain-runtime";
import { defineDomainToolRegistration } from "../src/shared/platform/domain-tools";

type ReferenceContracts = {
  planner: { output: "reference_decision" };
  goals: { state: "operation_goal" };
  context: { state: "operation_context" };
  workflow: { state: "operation_workflow" };
  policy: { decision: "operation_policy" };
  responses: { output: "operation_response" };
  replay: { input: "frozen_operation" };
  persistence: { execution: "reference_execution" };
  telemetry: { lifecycle: "operation_trace" };
  evaluation: { fixtures: "reference_cases" };
};

const referenceTools = defineDomainToolRegistration<
  "reference",
  "inspect_capacity" | "simulate_operation",
  "subject_owner",
  "none" | "exact_operation",
  "none" | "operation_id"
>({
  domain: "reference",
  adapterVersion: "reference-domain-v1",
  registryVersion: "reference-tools-v1",
  tools: {
    inspect_capacity: {
      kind: "read",
      authorization: "subject_owner",
      confirmation: "none",
      idempotency: "none",
      dependencies: [],
      resultSchemaVersion: "reference-results-v1",
    },
    simulate_operation: {
      kind: "action",
      authorization: "subject_owner",
      confirmation: "exact_operation",
      idempotency: "operation_id",
      dependencies: ["inspect_capacity"],
      resultSchemaVersion: "reference-results-v1",
    },
  },
});

const referenceRuntime = defineDomainRuntimeRegistration<
  "reference",
  "inspect_capacity" | "simulate_operation",
  "subject_owner",
  "none" | "exact_operation",
  "none" | "operation_id",
  ReferenceContracts,
  { subjectId: string },
  { capacity: number },
  { operationId: string; amount: number },
  { simulated: true; operationId: string }
>({
  schemaVersion: "neo-domain-runtime-registration-v1",
  domain: "reference",
  adapterVersion: "reference-runtime-v1",
  tools: referenceTools,
  capabilities: {
    planner: { version: "reference-planner-v1", contract: { output: "reference_decision" } },
    goals: { version: "reference-goals-v1", contract: { state: "operation_goal" } },
    context: { version: "reference-context-v1", contract: { state: "operation_context" } },
    workflow: { version: "reference-workflow-v1", contract: { state: "operation_workflow" } },
    policy: { version: "reference-policy-v1", contract: { decision: "operation_policy" } },
    responses: { version: "reference-responses-v1", contract: { output: "operation_response" } },
    replay: { version: "reference-replay-v1", contract: { input: "frozen_operation" } },
    persistence: { version: "reference-persistence-v1", contract: { execution: "reference_execution" } },
    telemetry: { version: "reference-telemetry-v1", contract: { lifecycle: "operation_trace" } },
    evaluation: { version: "reference-evaluation-v1", contract: { fixtures: "reference_cases" } },
  },
  reads: { execute: async ({ subjectId }) => ({ capacity: subjectId === "acct-1" ? 50_000 : 0 }) },
  actions: { execute: async ({ operationId }) => ({ simulated: true, operationId }) },
});

test("an arbitrary domain registers every versioned capability and dispatches typed reads and actions", async () => {
  assert.deepEqual(await dispatchDomainRead(referenceRuntime, "reference", { subjectId: "acct-1" }), { capacity: 50_000 });
  assert.deepEqual(
    await dispatchDomainAction(referenceRuntime, "reference", { operationId: "operation-1", amount: 12_000 }),
    { simulated: true, operationId: "operation-1" },
  );
  assert.deepEqual(Object.keys(referenceRuntime.capabilities), [
    "planner",
    "goals",
    "context",
    "workflow",
    "policy",
    "responses",
    "replay",
    "persistence",
    "telemetry",
    "evaluation",
  ]);
});

test("runtime dispatch fails closed for a cross-domain request", async () => {
  await assert.rejects(
    () => dispatchDomainRead(referenceRuntime, "commerce", { subjectId: "acct-1" }),
    (error: Error) => error instanceof PlatformDomainRuntimeError && error.code === "unknown_domain",
  );
});

test("the runtime directory rejects duplicate domains and unknown lookups", () => {
  assert.throws(
    () => defineDomainRuntimeDirectory(referenceRuntime, referenceRuntime),
    (error: Error) => error instanceof PlatformDomainRuntimeError && error.code === "duplicate_domain",
  );
  const directory = defineDomainRuntimeDirectory(referenceRuntime, COMMERCE_CONVERSATION_DOMAIN_REGISTRATION);
  assert.equal(resolveDomainRuntime(directory, "commerce").adapterVersion, "neo-commerce-conversation-domain-v1");
  assert.throws(
    () => resolveDomainRuntime(directory, "regulated"),
    (error: Error) => error instanceof PlatformDomainRuntimeError && error.code === "unknown_domain",
  );
});

test("Commerce registers every required platform capability with explicit versions", () => {
  assert.equal(COMMERCE_CONVERSATION_DOMAIN_REGISTRATION.domain, "commerce");
  assert.equal(Object.keys(COMMERCE_CONVERSATION_DOMAIN_REGISTRATION.tools.tools).length, 46);
  for (const capability of Object.values(COMMERCE_CONVERSATION_DOMAIN_REGISTRATION.capabilities)) {
    assert.match(capability.version, /^[a-z][a-z0-9-]*-v[1-9][0-9]*$/);
  }
});
