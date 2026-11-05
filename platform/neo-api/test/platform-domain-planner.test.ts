import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { defineDomainPlanner, runDomainPlanner } from "../src/shared/platform/domain-planner";

const referencePlanner = defineDomainPlanner({
  schemaVersion: "neo-domain-planner-registration-v1", domain: "reference", contractVersion: "reference-planner-v1",
  promptVersion: "reference-action-prompt-v1", responseSchemaVersion: "reference-action-decision-v1",
  createRequest: (turn: { body: string }) => ({ prompt: "Extract an action value and bounded reference.", body: turn.body }),
  decode: (output: { value?: number; reference?: string }) => {
    if (!output.value || !output.reference) throw new Error("Reference planner omitted required action entities.");
    return { intent: "perform_action" as const, value: output.value, reference: output.reference };
  },
});

test("provider mechanics execute a domain-owned planner request and schema", async () => {
  const result = await runDomainPlanner(referencePlanner, {
    name: "deterministic-test-provider",
    execute: async (request) => ({ value: request.body.includes("12") ? 12 : undefined, reference: "record-main" }),
  }, { domain: "reference", turn: { body: "apply 12 to the main record" } });
  assert.deepEqual(result.decision, { intent: "perform_action", value: 12, reference: "record-main" });
  assert.equal(result.promptVersion, "reference-action-prompt-v1");
});

test("planner contracts fail closed across domains and invalid provider output", async () => {
  await assert.rejects(() => runDomainPlanner(referencePlanner, { name: "mock", execute: async () => ({}) }, { domain: "reference", turn: { body: "apply it" } }), /omitted required/);
  await assert.rejects(() => runDomainPlanner(referencePlanner, { name: "mock", execute: async () => ({ value: 1, reference: "record" }) }, { domain: "commerce", turn: { body: "apply it" } }), /cannot plan/);
});

test("Core planner mechanics contain no domain vocabulary", async () => {
  const source = await readFile(new URL("../src/shared/platform/domain-planner.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /commerce|product|buyer|seller|finance|transfer|healthcare|patient/i);
});
