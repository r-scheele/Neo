export const CLOSED_BETA_LAB_PROMOTION_EVIDENCE_VERSION = "neo-closed-beta-lab-promotion-v1" as const;
export const CLOSED_BETA_LAB_PROMOTION_MAX_AGE_MS = 24 * 60 * 60 * 1_000;

const REQUIRED_JOBS = [
  {
    name: "Verify",
    steps: ["Validate environment", "Check types", "Check documentation", "Audit production dependencies"],
  },
  {
    name: "PostgreSQL tests",
    steps: ["Validate canonical WhatsApp Flow assets", "Run migrations and the full test suite"],
  },
  {
    name: "WhatsApp Lab browser regression",
    steps: ["Run browser regression"],
  },
] as const;

export type ClosedBetaLabPromotionRun = {
  id: number;
  run_attempt: number;
  name: string;
  event: string;
  head_sha: string;
  head_branch: string;
  status: string;
  conclusion: string | null;
  created_at: string;
  updated_at: string;
  repository?: { full_name?: string };
};

export type ClosedBetaLabPromotionJob = {
  name: string;
  run_attempt: number;
  status: string;
  conclusion: string | null;
  started_at: string;
  completed_at: string | null;
  steps?: Array<{
    name: string;
    status: string;
    conclusion: string | null;
  }>;
};

export type ClosedBetaLabPromotionEvidence = {
  version: typeof CLOSED_BETA_LAB_PROMOTION_EVIDENCE_VERSION;
  scope: "closed_beta";
  release: string;
  commitSha: string;
  authorizedAt: string;
  ci: {
    provider: "github-actions";
    repository: string;
    workflow: "CI";
    runId: string;
    runAttempt: number;
    ref: "refs/heads/main";
    event: "push";
    jobs: Array<{ name: string; requiredSteps: string[] }>;
  };
  constraints: {
    labIsClosedBetaReleaseGate: true;
    publicPromotionAllowed: false;
    providerActivationAllowed: false;
    realMoneyAuthorizationGranted: false;
  };
};

export class ClosedBetaLabPromotionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClosedBetaLabPromotionError";
  }
}

export function authorizeClosedBetaLabPromotion(input: {
  enabled: boolean;
  repository: string;
  release: string;
  commitSha: string;
  expectedRunId: string;
  expectedRunAttempt: number;
  run: ClosedBetaLabPromotionRun;
  jobs: ClosedBetaLabPromotionJob[];
  now?: Date;
}): ClosedBetaLabPromotionEvidence {
  if (!input.enabled) throw new ClosedBetaLabPromotionError("Closed-beta Lab promotion is disabled by the protected release control.");
  if (!/^[a-f0-9]{40}$/.test(input.commitSha)) {
    throw new ClosedBetaLabPromotionError("The closed-beta candidate must use a full lowercase 40-character Git commit SHA.");
  }
  if (input.release !== `neo-app@0.1.0-${input.commitSha}`) {
    throw new ClosedBetaLabPromotionError("The closed-beta release label does not match the exact candidate commit.");
  }
  if (!/^[1-9][0-9]*$/.test(input.expectedRunId) || !Number.isInteger(input.expectedRunAttempt) || input.expectedRunAttempt < 1) {
    throw new ClosedBetaLabPromotionError("The protected CI run and attempt must be positive integers.");
  }

  const run = input.run;
  if (
    String(run.id) !== input.expectedRunId
    || run.run_attempt !== input.expectedRunAttempt
    || run.repository?.full_name !== input.repository
    || run.name !== "CI"
    || run.event !== "push"
    || run.head_branch !== "main"
    || run.head_sha.toLowerCase() !== input.commitSha
    || run.status !== "completed"
    || run.conclusion !== "success"
  ) {
    throw new ClosedBetaLabPromotionError("The selected CI run does not match the successful exact main-branch candidate.");
  }

  const now = input.now ?? new Date();
  const completedAt = parseCanonicalDate(run.updated_at, "CI completion");
  if (completedAt.getTime() > now.getTime() + 5 * 60 * 1_000) {
    throw new ClosedBetaLabPromotionError("The selected CI run completed in the future.");
  }
  if (now.getTime() - completedAt.getTime() > CLOSED_BETA_LAB_PROMOTION_MAX_AGE_MS) {
    throw new ClosedBetaLabPromotionError("The selected CI run is older than the 24-hour closed-beta Lab promotion window.");
  }

  const checkedJobs = REQUIRED_JOBS.map((required) => {
    const job = input.jobs.find((candidate) => candidate.name === required.name && candidate.run_attempt === input.expectedRunAttempt);
    if (!job || job.status !== "completed" || job.conclusion !== "success") {
      throw new ClosedBetaLabPromotionError(`Required CI job ${required.name} did not complete successfully.`);
    }
    const successfulSteps = new Set(
      (job.steps ?? [])
        .filter((step) => step.status === "completed" && step.conclusion === "success")
        .map((step) => step.name),
    );
    for (const step of required.steps) {
      if (!successfulSteps.has(step)) {
        throw new ClosedBetaLabPromotionError(`Required CI step ${required.name} / ${step} did not complete successfully.`);
      }
    }
    return { name: required.name, requiredSteps: [...required.steps] };
  });

  return {
    version: CLOSED_BETA_LAB_PROMOTION_EVIDENCE_VERSION,
    scope: "closed_beta",
    release: input.release,
    commitSha: input.commitSha,
    authorizedAt: now.toISOString(),
    ci: {
      provider: "github-actions",
      repository: input.repository,
      workflow: "CI",
      runId: input.expectedRunId,
      runAttempt: input.expectedRunAttempt,
      ref: "refs/heads/main",
      event: "push",
      jobs: checkedJobs,
    },
    constraints: {
      labIsClosedBetaReleaseGate: true,
      publicPromotionAllowed: false,
      providerActivationAllowed: false,
      realMoneyAuthorizationGranted: false,
    },
  };
}

function parseCanonicalDate(value: string, label: string): Date {
  const parsed = new Date(value);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value) || !Number.isFinite(parsed.getTime())) {
    throw new ClosedBetaLabPromotionError(`${label} must be a canonical ISO timestamp.`);
  }
  return parsed;
}
