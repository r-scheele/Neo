import assert from "node:assert/strict";
import test from "node:test";

import {
  registeredConversationActionBinding,
  type RegisteredConversationActionAuthorization,
} from "../src/commerce/commerce-conversation-action-runtime";
import {
  defineDomainPolicyRegistration,
  evaluateDomainPolicy,
  PLATFORM_EXECUTION_BINDING_VERSION,
  PlatformPolicyError,
  validatePlatformExecutionBinding,
} from "../src/shared/platform/domain-policy";

const referencePolicy = defineDomainPolicyRegistration<
  "reference",
  "operation_eligibility",
  { capacity: number; amount: number },
  { allowed: boolean; reason: "funded" | "insufficient_capacity" }
>({
  schemaVersion: "neo-domain-policy-registration-v1",
  domain: "reference",
  policyVersion: "reference-operation-policy-v1",
  policies: {
    operation_eligibility: ({ capacity, amount }) => capacity >= amount
      ? { allowed: true, reason: "funded" }
      : { allowed: false, reason: "insufficient_capacity" },
  },
});

test("an arbitrary domain evaluates its typed registered policy without Core changes", () => {
  assert.deepEqual(
    evaluateDomainPolicy(referencePolicy, "reference", "operation_eligibility", { capacity: 50_000, amount: 12_000 }),
    { allowed: true, reason: "funded" },
  );
  assert.deepEqual(
    evaluateDomainPolicy(referencePolicy, "reference", "operation_eligibility", { capacity: 5_000, amount: 12_000 }),
    { allowed: false, reason: "insufficient_capacity" },
  );
});

test("policy evaluation and execution bindings fail closed across domains", () => {
  assert.throws(
    () => evaluateDomainPolicy(referencePolicy, "commerce", "operation_eligibility", { capacity: 50_000, amount: 12_000 }),
    (error: Error) => error instanceof PlatformPolicyError && error.code === "domain_mismatch",
  );
  assert.deepEqual(validatePlatformExecutionBinding({
    version: PLATFORM_EXECUTION_BINDING_VERSION,
    domain: "reference",
    actorId: "user-1",
    subjectId: "user-1",
    sessionId: "session-1",
    actionId: "operation-1",
    confirmationEventId: "confirm-1",
    idempotencyKey: "operation-1",
  }, {
    domain: "commerce",
    actorMustMatchSubject: true,
    sessionRequired: true,
    confirmationRequired: true,
    actionRequired: true,
    idempotencyKey: "operation-1",
  }), { allowed: false, code: "domain_mismatch" });
});

test("Core validates exact actor, subject, session, action, confirmation, and idempotency bindings", () => {
  const binding = {
    version: PLATFORM_EXECUTION_BINDING_VERSION,
    domain: "reference",
    actorId: "user-1",
    subjectId: "user-1",
    sessionId: "session-1",
    actionId: "operation-1",
    confirmationEventId: "confirm-1",
    idempotencyKey: "operation-1",
  } as const;
  const requirement = {
    domain: "reference",
    actorMustMatchSubject: true,
    sessionRequired: true,
    confirmationRequired: true,
    actionRequired: true,
    idempotencyKey: "operation-1",
  } as const;
  assert.deepEqual(validatePlatformExecutionBinding(binding, requirement), { allowed: true });
  assert.deepEqual(
    validatePlatformExecutionBinding({ ...binding, subjectId: "user-2" }, requirement),
    { allowed: false, code: "subject_mismatch" },
  );
  assert.deepEqual(
    validatePlatformExecutionBinding({ ...binding, confirmationEventId: undefined }, requirement),
    { allowed: false, code: "confirmation_missing" },
  );
  assert.deepEqual(
    validatePlatformExecutionBinding({ ...binding, idempotencyKey: "operation-2" }, requirement),
    { allowed: false, code: "idempotency_mismatch" },
  );
});

test("Commerce maps existing authorization evidence into the generic binding without shape drift", () => {
  const evidence: RegisteredConversationActionAuthorization = {
    kind: "pending_action",
    actorUserId: "buyer-1",
    idempotencyKey: "action-1",
    pendingAction: {
      id: "action-1",
      actorUserId: "buyer-1",
      status: "executing",
      confirmationEventId: "confirmation-1",
    },
  };
  assert.deepEqual(registeredConversationActionBinding(evidence), {
    version: PLATFORM_EXECUTION_BINDING_VERSION,
    domain: "commerce",
    actorId: "buyer-1",
    subjectId: "buyer-1",
    actionId: "action-1",
    confirmationEventId: "confirmation-1",
    idempotencyKey: "action-1",
  });
});
