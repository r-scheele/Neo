import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  COMMERCE_CONVERSATION_WORKFLOW,
  COMMERCE_GOAL_OWNERSHIP,
  deriveCommerceGoalProgress,
} from "../src/commerce/commerce-conversation-workflow";
import { CONVERSATION_SHADOW_ROLE } from "../src/shared/conversation-shadow";
import {
  assertDomainGoalTransition,
  defineDomainWorkflowRegistration,
  deriveDomainGoalProgress,
  PlatformWorkflowError,
} from "../src/shared/platform/domain-workflow";

type ReferenceGoal = "inspect_capacity" | "operation_resources";
type ReferenceTool = "read_capacity" | "simulate_operation";
type ReferenceReference = "active_subject";
type ReferenceMemory = { reference: ReferenceReference; subjectId: string; status: "active" | "expired" };

const referenceWorkflow = defineDomainWorkflowRegistration<
  "reference",
  ReferenceGoal,
  ReferenceTool,
  ReferenceReference,
  { subjectId: string },
  ReferenceMemory
>({
  schemaVersion: "neo-domain-workflow-registration-v1",
  domain: "reference",
  workflowVersion: "reference-workflow-v1",
  goalVersion: "reference-goal-v1",
  referenceVersion: "reference-reference-v1",
  memoryVersion: "reference-memory-v1",
  goals: {
    inspect_capacity: { type: "inspect_capacity", requiredTools: ["read_capacity"], resumePolicy: "restart" },
    operation_resources: {
      type: "operation_resources",
      requiredTools: ["read_capacity", "simulate_operation"],
      resumePolicy: "resume_if_fresh_then_revalidate",
    },
  },
  normalizeStatus: (status) => status === "done" ? "completed" : "active",
  resolveReference: (_type, _message, memory) => {
    const active = [...memory].reverse().find((item) => item.status === "active");
    return active ? { subjectId: active.subjectId } : undefined;
  },
  redactMemory: (memory) => ({ ...memory }),
});

test("Core derives typed goal progress and reference memory for an arbitrary domain", () => {
  assert.deepEqual(deriveDomainGoalProgress(referenceWorkflow, {
    goalType: "operation_resources",
    requestedTools: ["read_capacity", "simulate_operation"],
    outcomes: [
      { tool: "read_capacity", status: "executed", fact: { capacity: 50_000 } },
      { tool: "simulate_operation", status: "blocked", blocker: "confirmation_required" },
    ],
  }), {
    status: "suspended",
    checkpoint: "blocked:simulate_operation",
    requiredTools: ["read_capacity", "simulate_operation"],
    completedTools: ["read_capacity"],
    missingTools: ["simulate_operation"],
    blocker: "confirmation_required",
  });
  assert.deepEqual(referenceWorkflow.resolveReference("active_subject", "use it", [
    { reference: "active_subject", subjectId: "acct-1", status: "active" },
  ]), { subjectId: "acct-1" });
});

test("Core enforces pause, resume, terminal, and escalation transitions", () => {
  assert.equal(assertDomainGoalTransition("active", "suspend"), "suspended");
  assert.equal(assertDomainGoalTransition("suspended", "resume"), "active");
  assert.equal(assertDomainGoalTransition("active", "escalate"), "escalated");
  assert.equal(assertDomainGoalTransition("escalated", "complete"), "completed");
  assert.throws(
    () => assertDomainGoalTransition("completed", "resume"),
    (error: Error) => error instanceof PlatformWorkflowError && error.code === "invalid_transition",
  );
});

test("Commerce separates execution progress from typed checkpoint memory and preserves independent authority", () => {
  assert.deepEqual(deriveCommerceGoalProgress({
    goalType: "select_product",
    requestedTools: ["get_product_details", "check_inventory"],
    outcomes: [
      { tool: "get_product_details", status: "executed", fact: { productId: "product-1" } },
      { tool: "check_inventory", status: "blocked", blocker: "out_of_stock" },
    ],
  }), {
    status: "suspended",
    checkpoint: "blocked:check_inventory",
    requiredTools: ["get_product_details", "check_inventory"],
    completedTools: ["get_product_details"],
    missingTools: ["check_inventory"],
    blocker: "out_of_stock",
  });
  assert.equal(COMMERCE_GOAL_OWNERSHIP.executionProgress, "conversation_goals");
  assert.equal(CONVERSATION_SHADOW_ROLE, "conversation_shadow_goals");
  assert.equal(COMMERCE_GOAL_OWNERSHIP.rule, "checkpoint_memory_requires_independent_action_authority");
  assert.equal(COMMERCE_CONVERSATION_WORKFLOW.normalizeStatus("abandoned"), "cancelled");
});

test("Core workflow lifecycle has no Commerce vocabulary", async () => {
  const core = await readFile(new URL("../src/shared/platform/domain-workflow.ts", import.meta.url), "utf8");
  assert.doesNotMatch(core, /product|buyer|seller|cart|checkout|order|commerce/i);
});
