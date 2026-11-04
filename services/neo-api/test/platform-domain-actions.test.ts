import assert from "node:assert/strict";
import test from "node:test";

import {
  PlatformActionExecutionError,
  defineDomainActionRuntime,
  executeDomainAction,
} from "../src/shared/platform/domain-actions";
import { defineDomainToolRegistration } from "../src/shared/platform/domain-tools";

type ReferenceTool = "inspect_record" | "commit_change";
type ReferenceAuthorization = "verified_record_owner";
type ReferenceConfirmation = "none" | "exact_action_digest";
type ReferenceIdempotency = "read_only" | "stable_action_id";
type ReferenceEvidence = {
  kind: ReferenceAuthorization;
  actorUserId: string;
  recordOwnerId: string;
  confirmationDigest: string;
  expectedConfirmationDigest: string;
  actionId: string;
};

const referenceRegistration = defineDomainToolRegistration<
  "reference",
  ReferenceTool,
  ReferenceAuthorization,
  ReferenceConfirmation,
  ReferenceIdempotency
>({
  domain: "reference",
  adapterVersion: "neo-reference-domain-v1",
  registryVersion: "neo-reference-tools-v1",
  tools: {
    inspect_record: {
      kind: "read",
      dependencies: [],
      authorization: "verified_record_owner",
      confirmation: "none",
      idempotency: "read_only",
      resultSchemaVersion: "neo-reference-record-fact-v1",
    },
    commit_change: {
      kind: "action",
      dependencies: ["inspect_record"],
      authorization: "verified_record_owner",
      confirmation: "exact_action_digest",
      idempotency: "stable_action_id",
      resultSchemaVersion: "neo-reference-committed-change-fact-v1",
    },
  },
});

test("platform owns action authorization, confirmation, idempotency, execution, and fact-capture order", async () => {
  const stages: string[] = [];
  const runtime = defineDomainActionRuntime<
    "reference",
    ReferenceTool,
    ReferenceAuthorization,
    ReferenceConfirmation,
    ReferenceIdempotency,
    ReferenceEvidence
  >({
    registration: referenceRegistration,
    authorizationPolicies: {
      verified_record_owner: ({ evidence }) => {
        stages.push("authorization");
        return evidence.actorUserId === evidence.recordOwnerId
          ? { allowed: true }
          : { allowed: false, code: "record_owner_mismatch", message: "The actor does not own the record." };
      },
    },
    confirmationPolicies: {
      none: () => ({ allowed: true }),
      exact_action_digest: ({ evidence }) => {
        stages.push("confirmation");
        return evidence.confirmationDigest === evidence.expectedConfirmationDigest
          ? { allowed: true }
          : { allowed: false, code: "confirmation_digest_mismatch", message: "The confirmation does not bind this operation." };
      },
    },
    idempotencyPolicies: {
      read_only: () => ({ allowed: true }),
      stable_action_id: ({ evidence }) => {
        stages.push("idempotency");
        return evidence.actionId.trim()
          ? { allowed: true }
          : { allowed: false, code: "action_id_required", message: "A stable action ID is required." };
      },
    },
  });

  const completed = await executeDomainAction(runtime, {
    tool: "commit_change",
    evidence: {
      kind: "verified_record_owner",
      actorUserId: "user-1",
      recordOwnerId: "user-1",
      confirmationDigest: "digest-1",
      expectedConfirmationDigest: "digest-1",
      actionId: "change-1",
    },
    execute: async () => {
      stages.push("execution");
      return { changeId: "change-1", value: 25_000 };
    },
    captureFact: (value) => {
      stages.push("fact_capture");
      return { ...value, status: "committed" as const };
    },
  });

  assert.deepEqual(stages, ["authorization", "confirmation", "idempotency", "execution", "fact_capture"]);
  assert.deepEqual(completed.fact, { changeId: "change-1", value: 25_000, status: "committed" });
  assert.deepEqual(completed.lifecycle, ["authorization", "confirmation", "idempotency", "execution", "fact_capture"]);
});

test("platform fails closed at authorization before confirmation, idempotency, or effects", async () => {
  const stages: string[] = [];
  const runtime = defineDomainActionRuntime<
    "reference",
    ReferenceTool,
    ReferenceAuthorization,
    ReferenceConfirmation,
    ReferenceIdempotency,
    ReferenceEvidence
  >({
    registration: referenceRegistration,
    authorizationPolicies: {
      verified_record_owner: () => {
        stages.push("authorization");
        return { allowed: false, code: "record_owner_mismatch", message: "The actor does not own the record." };
      },
    },
    confirmationPolicies: {
      none: () => ({ allowed: true }),
      exact_action_digest: () => {
        stages.push("confirmation");
        return { allowed: true };
      },
    },
    idempotencyPolicies: {
      read_only: () => ({ allowed: true }),
      stable_action_id: () => {
        stages.push("idempotency");
        return { allowed: true };
      },
    },
  });

  await assert.rejects(
    executeDomainAction(runtime, {
      tool: "commit_change",
      evidence: {
        kind: "verified_record_owner",
        actorUserId: "user-2",
        recordOwnerId: "user-1",
        confirmationDigest: "digest-1",
        expectedConfirmationDigest: "digest-1",
        actionId: "change-1",
      },
      execute: async () => {
        stages.push("execution");
        return { changeId: "change-1" };
      },
      captureFact: (value) => value,
    }),
    (error: unknown) => error instanceof PlatformActionExecutionError
      && error.stage === "authorization"
      && error.code === "record_owner_mismatch",
  );
  assert.deepEqual(stages, ["authorization"]);
});

test("platform refuses to execute a registered read as an action", async () => {
  const runtime = defineDomainActionRuntime<
    "reference",
    ReferenceTool,
    ReferenceAuthorization,
    ReferenceConfirmation,
    ReferenceIdempotency,
    ReferenceEvidence
  >({
    registration: referenceRegistration,
    authorizationPolicies: { verified_record_owner: () => ({ allowed: true }) },
    confirmationPolicies: { none: () => ({ allowed: true }), exact_action_digest: () => ({ allowed: true }) },
    idempotencyPolicies: { read_only: () => ({ allowed: true }), stable_action_id: () => ({ allowed: true }) },
  });

  await assert.rejects(
    executeDomainAction(runtime, {
      tool: "inspect_record",
      evidence: {
        kind: "verified_record_owner",
        actorUserId: "user-1",
        recordOwnerId: "user-1",
        confirmationDigest: "",
        expectedConfirmationDigest: "",
        actionId: "read-1",
      },
      execute: async () => ({ subjectId: "subject-1" }),
      captureFact: (value) => value,
    }),
    (error: unknown) => error instanceof PlatformActionExecutionError
      && error.stage === "registration"
      && error.code === "tool_not_action",
  );
});
