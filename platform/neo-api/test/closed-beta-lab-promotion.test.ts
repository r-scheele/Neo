import assert from "node:assert/strict";
import test from "node:test";
import {
  authorizeClosedBetaLabPromotion,
  ClosedBetaLabPromotionError,
  type ClosedBetaLabPromotionJob,
  type ClosedBetaLabPromotionRun,
} from "../src/shared/closed-beta-lab-promotion";

const commitSha = "a".repeat(40);
const completedAt = "2026-08-09T16:00:00Z";

test("authorizes an exact successful main CI run as a closed-beta-only Lab gate", () => {
  const evidence = authorizeClosedBetaLabPromotion(fixture());
  assert.equal(evidence.scope, "closed_beta");
  assert.equal(evidence.commitSha, commitSha);
  assert.equal(evidence.ci.jobs.length, 3);
  assert.equal(evidence.constraints.labIsClosedBetaReleaseGate, true);
  assert.equal(evidence.constraints.publicPromotionAllowed, false);
  assert.equal(evidence.constraints.providerActivationAllowed, false);
  assert.equal(evidence.constraints.realMoneyAuthorizationGranted, false);
});

test("fails closed when the protected Lab promotion switch is disabled", () => {
  assert.throws(
    () => authorizeClosedBetaLabPromotion({ ...fixture(), enabled: false }),
    (error) => error instanceof ClosedBetaLabPromotionError && error.message.includes("disabled"),
  );
});

test("rejects pull-request, wrong-commit, stale, and incomplete CI evidence", () => {
  const base = fixture();
  assert.throws(
    () => authorizeClosedBetaLabPromotion({ ...base, run: { ...base.run, event: "pull_request" } }),
    ClosedBetaLabPromotionError,
  );
  assert.throws(
    () => authorizeClosedBetaLabPromotion({ ...base, run: { ...base.run, head_sha: "b".repeat(40) } }),
    ClosedBetaLabPromotionError,
  );
  assert.throws(
    () => authorizeClosedBetaLabPromotion({ ...base, now: new Date("2026-08-11T16:00:00.000Z") }),
    (error) => error instanceof ClosedBetaLabPromotionError && error.message.includes("older than"),
  );
  assert.throws(
    () => authorizeClosedBetaLabPromotion({ ...base, jobs: base.jobs.filter((job) => job.name !== "WhatsApp Lab browser regression") }),
    (error) => error instanceof ClosedBetaLabPromotionError && error.message.includes("WhatsApp Lab browser regression"),
  );
});

test("rejects a required CI job whose named Lab or regression step did not pass", () => {
  const base = fixture();
  const jobs = base.jobs.map((job) => job.name === "PostgreSQL tests"
    ? { ...job, steps: job.steps?.filter((step) => step.name !== "Run migrations and the full test suite") }
    : job);
  assert.throws(
    () => authorizeClosedBetaLabPromotion({ ...base, jobs }),
    (error) => error instanceof ClosedBetaLabPromotionError && error.message.includes("full test suite"),
  );
});

function fixture(): Parameters<typeof authorizeClosedBetaLabPromotion>[0] {
  const run: ClosedBetaLabPromotionRun = {
    id: 123,
    run_attempt: 1,
    name: "CI",
    event: "push",
    head_sha: commitSha,
    head_branch: "main",
    status: "completed",
    conclusion: "success",
    created_at: "2026-08-09T15:30:00Z",
    updated_at: completedAt,
    repository: { full_name: "r-scheele/Neo" },
  };
  const jobs: ClosedBetaLabPromotionJob[] = [
    job("Verify", ["Validate environment", "Check types", "Check documentation", "Audit production dependencies"]),
    job("PostgreSQL tests", ["Validate canonical WhatsApp Flow assets", "Run migrations and the full test suite"]),
    job("WhatsApp Lab browser regression", ["Run browser regression"]),
  ];
  return {
    enabled: true,
    repository: "r-scheele/Neo",
    release: `neo-app@0.1.0-${commitSha}`,
    commitSha,
    expectedRunId: "123",
    expectedRunAttempt: 1,
    run,
    jobs,
    now: new Date("2026-08-09T16:30:00.000Z"),
  };
}

function job(name: string, steps: string[]): ClosedBetaLabPromotionJob {
  return {
    name,
    run_attempt: 1,
    status: "completed",
    conclusion: "success",
    started_at: "2026-08-09T15:30:00.000Z",
    completed_at: completedAt,
    steps: steps.map((step) => ({ name: step, status: "completed", conclusion: "success" })),
  };
}
