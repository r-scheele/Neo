import assert from "node:assert/strict";
import test from "node:test";

import {
  defineDomainReadRuntime,
  executeDomainReadPlan,
} from "../src/shared/platform/domain-reads";
import { defineDomainToolRegistration } from "../src/shared/platform/domain-tools";

type ReferenceTool = "get_subject" | "get_capacity" | "simulate_operation";
type ReferenceContext = {
  actorUserId: string;
  subjectOwnerUserId: string;
  subjectId: string;
  capacity: number;
  visited: string[];
};

const registration = defineDomainToolRegistration<
  "reference",
  ReferenceTool,
  "verified_subject_owner",
  "none" | "exact_action_digest",
  "read_only" | "stable_action_id"
>({
  domain: "reference",
  adapterVersion: "neo-reference-domain-v1",
  registryVersion: "neo-reference-tools-v1",
  tools: {
    get_subject: {
      kind: "read",
      dependencies: [],
      authorization: "verified_subject_owner",
      confirmation: "none",
      idempotency: "read_only",
      resultSchemaVersion: "neo-reference-subject-fact-v1",
    },
    get_capacity: {
      kind: "read",
      dependencies: ["get_subject"],
      authorization: "verified_subject_owner",
      confirmation: "none",
      idempotency: "read_only",
      resultSchemaVersion: "neo-reference-capacity-fact-v1",
    },
    simulate_operation: {
      kind: "action",
      dependencies: ["get_capacity"],
      authorization: "verified_subject_owner",
      confirmation: "exact_action_digest",
      idempotency: "stable_action_id",
      resultSchemaVersion: "neo-reference-operation-fact-v1",
    },
  },
});

const runtime = defineDomainReadRuntime<
  "reference",
  ReferenceTool,
  "verified_subject_owner",
  "none" | "exact_action_digest",
  "read_only" | "stable_action_id",
  ReferenceContext,
  { subjectId: string } | { subjectId: string; capacity: number }
>({
  registration,
  authorizationPolicies: {
    verified_subject_owner: ({ context }) => context.actorUserId === context.subjectOwnerUserId
      ? { allowed: true }
      : { allowed: false, blocker: "subject_not_owned" },
  },
  handlers: {
    get_subject: async ({ context }) => {
      context.visited.push("get_subject");
      return { status: "executed", fact: { subjectId: context.subjectId } };
    },
    get_capacity: async ({ context }) => {
      context.visited.push("get_capacity");
      return { status: "executed", fact: { subjectId: context.subjectId, capacity: context.capacity } };
    },
  },
});

test("platform executes registered reads in dependency order and defers actions", async () => {
  const context: ReferenceContext = {
    actorUserId: "user-1",
    subjectOwnerUserId: "user-1",
    subjectId: "subject-1",
    capacity: 50_000,
    visited: [],
  };
  const completed = await executeDomainReadPlan(runtime, {
    requiredTools: ["simulate_operation"],
    context,
  });

  assert.deepEqual(context.visited, ["get_subject", "get_capacity"]);
  assert.deepEqual(completed.executions.map((execution) => [execution.tool, execution.status]), [
    ["get_subject", "executed"],
    ["get_capacity", "executed"],
    ["simulate_operation", "deferred_action"],
  ]);
  assert.equal(completed.executions.at(-1)?.blocker, "requires_confirmed_action_path");
});

test("platform read authorization fails closed and blocks dependent reads", async () => {
  const context: ReferenceContext = {
    actorUserId: "user-2",
    subjectOwnerUserId: "user-1",
    subjectId: "subject-1",
    capacity: 50_000,
    visited: [],
  };
  const completed = await executeDomainReadPlan(runtime, {
    requiredTools: ["get_capacity"],
    context,
  });

  assert.deepEqual(context.visited, []);
  assert.deepEqual(completed.executions, [
    { tool: "get_subject", status: "blocked", blocker: "subject_not_owned" },
    { tool: "get_capacity", status: "blocked", blocker: "dependency_failed:get_subject" },
  ]);
});
