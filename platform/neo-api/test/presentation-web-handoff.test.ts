import assert from "node:assert/strict";
import test from "node:test";

import {
  digestScopedWebHandoff,
  issueScopedWebHandoff,
  planScopedWebHandoffSubmit,
  ScopedWebHandoffError,
  verifyScopedWebHandoff,
} from "../src/shared/presentation/web-handoff";

const SECRET = "test-secret";
const expectation = {
  actorId: "actor-1",
  goalId: "goal-1",
  subjectId: "subject-1",
  subjectVersion: "v3",
  purpose: "appointments.book",
  route: "whatsapp.homes",
};

const now = new Date("2026-12-24T13:00:00.000Z");

function mint(overrides: Record<string, unknown> = {}) {
  return issueScopedWebHandoff({
    secret: SECRET,
    claims: {
      actorId: "actor-1",
      goalId: "goal-1",
      subjectId: "subject-1",
      subjectVersion: "v3",
      purpose: "appointments.book",
      route: "whatsapp.homes",
      issuedAt: "2026-12-24T12:00:00.000Z",
      expiresAt: "2026-12-25T00:00:00.000Z",
      ...overrides,
    },
  });
}

test("issue and verify round-trip with opaque identifiers", () => {
  const token = mint();
  const claims = verifyScopedWebHandoff({ token, secret: SECRET, expected: expectation, now });
  assert.equal(claims.actorId, "actor-1");
  assert.equal(claims.goalId, "goal-1");
  assert.equal(claims.subjectVersion, "v3");
  assert.equal(claims.purpose, "appointments.book");
  assert.equal(claims.route, "whatsapp.homes");
});

test("issue rejects unknown (potentially private) claims", () => {
  assert.throws(
    () => issueScopedWebHandoff({
      secret: SECRET,
      claims: { ...expectation, issuedAt: "2026-12-24T12:00:00.000Z", expiresAt: "2026-12-25T00:00:00.000Z", phone: "+2348012345678" } as never,
    }),
    (error: unknown) => error instanceof ScopedWebHandoffError && error.code === "malformed_token",
  );
});

test("expired and not-yet-valid tokens fail closed", () => {
  const token = mint();
  assert.throws(
    () => verifyScopedWebHandoff({ token, secret: SECRET, expected: expectation, now: new Date("2026-12-25T00:00:00.000Z") }),
    (error: unknown) => error instanceof ScopedWebHandoffError && error.code === "expired_token",
  );
  assert.throws(
    () => verifyScopedWebHandoff({ token, secret: SECRET, expected: expectation, now: new Date("2026-12-24T11:00:00.000Z") }),
    (error: unknown) => error instanceof ScopedWebHandoffError && error.code === "token_not_yet_valid",
  );
});

test("a token verified with the wrong secret fails closed", () => {
  const token = mint();
  assert.throws(
    () => verifyScopedWebHandoff({ token, secret: "other-secret", expected: expectation, now }),
    (error: unknown) => error instanceof ScopedWebHandoffError && error.code === "invalid_signature",
  );
});

test("a forwarded or foreign token fails closed on every binding", () => {
  const token = mint();
  const mismatches = [
    { actorId: "actor-2" },
    { goalId: "goal-2" },
    { subjectId: "subject-2" },
    { subjectVersion: "v4" },
    { purpose: "other.purpose" },
    { route: "whatsapp.commerce" },
  ];
  for (const binding of mismatches) {
    assert.throws(
      () => verifyScopedWebHandoff({ token, secret: SECRET, expected: { ...expectation, ...binding }, now }),
      (error: unknown) => error instanceof ScopedWebHandoffError && error.code === "token_binding_mismatch",
      `binding ${JSON.stringify(binding)} should be rejected`,
    );
  }
});

test("ownership is revalidated at load and again at submit", () => {
  const token = mint();
  verifyScopedWebHandoff({ token, secret: SECRET, expected: expectation, now }); // load
  verifyScopedWebHandoff({ token, secret: SECRET, expected: expectation, now }); // submit
  assert.throws(
    () => verifyScopedWebHandoff({ token, secret: SECRET, expected: { ...expectation, actorId: "attacker" }, now }),
    (error: unknown) => error instanceof ScopedWebHandoffError && error.code === "token_binding_mismatch",
  );
});

test("a form submission plans a prepare step, never a consequential approval", () => {
  const token = mint();
  const plan = planScopedWebHandoffSubmit({ token, secret: SECRET, expected: expectation, operationKey: "op-1", isConsumed: () => false, now });
  assert.equal(plan.status, "accepted");
  if (plan.status !== "accepted") throw new Error("unreachable");
  assert.equal(plan.effect, "prepare");
  assert.equal(plan.operationKey, "op-1");
});

test("replayed submissions fail closed with zero writes", () => {
  const token = mint();
  const consumed = new Set<string>();
  const guard = (key: string) => consumed.has(key);
  const first = planScopedWebHandoffSubmit({ token, secret: SECRET, expected: expectation, operationKey: "op-1", isConsumed: guard, now });
  assert.equal(first.status, "accepted");
  consumed.add("op-1");
  assert.deepEqual(
    planScopedWebHandoffSubmit({ token, secret: SECRET, expected: expectation, operationKey: "op-1", isConsumed: guard, now }),
    { status: "rejected", reason: "replayed" },
  );
});

test("an invalid operation key or an expired token is rejected at submit", () => {
  const token = mint();
  assert.deepEqual(
    planScopedWebHandoffSubmit({ token, secret: SECRET, expected: expectation, operationKey: "  ", isConsumed: () => false, now }),
    { status: "rejected", reason: "invalid_operation" },
  );
  assert.deepEqual(
    planScopedWebHandoffSubmit({ token, secret: SECRET, expected: expectation, operationKey: "op-1", isConsumed: () => false, now: new Date("2026-12-25T00:00:00.000Z") }),
    { status: "rejected", reason: "expired_token" },
  );
});

test("digestScopedWebHandoff is a stable sha256 digest distinct per token", () => {
  const a = mint();
  const b = mint({ issuedAt: "2026-12-24T12:00:01.000Z" });
  assert.match(digestScopedWebHandoff(a), /^sha256:[0-9a-f]{64}$/);
  assert.equal(digestScopedWebHandoff(a), digestScopedWebHandoff(a));
  assert.notEqual(digestScopedWebHandoff(a), digestScopedWebHandoff(b));
});
