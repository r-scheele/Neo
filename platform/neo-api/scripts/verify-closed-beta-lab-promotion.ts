import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  authorizeClosedBetaLabPromotion,
  type ClosedBetaLabPromotionJob,
  type ClosedBetaLabPromotionRun,
} from "../src/shared/closed-beta-lab-promotion";

const repository = required("GITHUB_REPOSITORY");
const runId = required("PROMOTION_LAB_CI_RUN_ID");
const runAttempt = positiveInteger(required("PROMOTION_LAB_CI_RUN_ATTEMPT"), "PROMOTION_LAB_CI_RUN_ATTEMPT");
const token = required("GITHUB_TOKEN");
const outputPath = process.env.CLOSED_BETA_LAB_PROMOTION_EVIDENCE_PATH
  ?? "artifacts/closed-beta-lab-promotion/evidence.json";

const run = await githubJson<ClosedBetaLabPromotionRun>(
  `https://api.github.com/repos/${repository}/actions/runs/${runId}`,
  token,
);
const jobs = await githubJson<{ jobs: ClosedBetaLabPromotionJob[] }>(
  `https://api.github.com/repos/${repository}/actions/runs/${runId}/jobs?filter=latest&per_page=100`,
  token,
);

const evidence = authorizeClosedBetaLabPromotion({
  enabled: required("CLOSED_BETA_LAB_PROMOTION_ENABLED") === "true",
  repository,
  release: required("PROMOTION_APPLICATION_RELEASE"),
  commitSha: required("PROMOTION_COMMIT_SHA"),
  expectedRunId: runId,
  expectedRunAttempt: runAttempt,
  run,
  jobs: jobs.jobs,
});

await mkdir(dirname(outputPath), { recursive: true, mode: 0o700 });
await writeFile(outputPath, `${JSON.stringify(evidence, null, 2)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
console.log(JSON.stringify({
  authorized: true,
  version: evidence.version,
  scope: evidence.scope,
  release: evidence.release,
  commitSha: evidence.commitSha,
  ciRunId: evidence.ci.runId,
  checkedJobs: evidence.ci.jobs.map((job) => job.name),
}));

async function githubJson<T>(url: string, bearerToken: string): Promise<T> {
  const response = await fetch(url, {
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${bearerToken}`,
      "X-GitHub-Api-Version": "2022-11-28",
    },
  });
  if (!response.ok) throw new Error(`GitHub API returned ${response.status} for the protected CI evidence request.`);
  return await response.json() as T;
}

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required.`);
  return value;
}

function positiveInteger(value: string, name: string): number {
  if (!/^[1-9][0-9]*$/.test(value)) throw new Error(`${name} must be a positive integer.`);
  return Number(value);
}
