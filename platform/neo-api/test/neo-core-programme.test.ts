import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";

const repositoryRoot = resolve(import.meta.dirname, "../../..");
const neoCoreDirectory = join(repositoryRoot, "docs", "neo-core");

function readProgrammeFile(name: string): string {
  const path = join(neoCoreDirectory, name);
  assert.ok(existsSync(path), `Missing Neo Core programme file: docs/neo-core/${name}`);
  return readFileSync(path, "utf8");
}

type ManifestIssue = {
  programmeId: string;
  githubIssueNumber: number;
  githubIssueUrl: string;
  title: string;
  parentEpic: number | null;
  milestone: string | null;
  state: string;
  priority: string | null;
  status: string;
  labels: string[];
  dependencies: number[];
  branch: string | null;
  worktree: string | null;
  baseCommit: string;
  implementationCommit: string | null;
  pullRequest: string | null;
  acceptanceCriteria: string[];
  verificationEvidence: string[];
  reviewFindings: unknown[];
  externalBlockers: string[];
  nextAction: string | null;
};

const manifest = JSON.parse(readProgrammeFile("issue-manifest.json")) as {
  schemaVersion: string;
  programme: string;
  masterIssue: number;
  baseCommit: string;
  issues: ManifestIssue[];
};

const requiredFiles = [
  "MASTER-ROADMAP.md",
  "CURRENT-STATE.md",
  "TARGET-ARCHITECTURE.md",
  "OPEN-SOURCE-RESEARCH.md",
  "ARCHITECTURE-DECISIONS.md",
  "REQUIREMENTS-TRACEABILITY.md",
  "ISSUE-INDEX.md",
  "EXECUTION-ORDER.md",
  "CURRENT-STATUS.md",
  "HANDOFF.md",
  "issue-manifest.json",
];

test("Neo Core programme records exist and the issue manifest is structurally valid", () => {
  for (const file of requiredFiles) readProgrammeFile(file);
  assert.equal(manifest.schemaVersion, "neo-core-issue-manifest-v1");
  assert.equal(manifest.programme, "Neo Core Programme");
  assert.equal(manifest.masterIssue, 128);
  assert.match(manifest.baseCommit, /^[a-f0-9]{40}$/);
  assert.equal(manifest.baseCommit, "32286c271e70001e6b0005c838c2aaf90cce5db6");
  assert.ok(manifest.issues.length >= 92);

  const numbers = new Set<number>();
  for (const issue of manifest.issues) {
    assert.ok(Number.isInteger(issue.githubIssueNumber), "Issue number must be an integer");
    assert.ok(!numbers.has(issue.githubIssueNumber), `Duplicate issue #${issue.githubIssueNumber}`);
    numbers.add(issue.githubIssueNumber);
    assert.equal(issue.programmeId, `NC-${issue.githubIssueNumber}`);
    assert.equal(issue.githubIssueUrl, `https://github.com/r-scheele/Neo/issues/${issue.githubIssueNumber}`);
    assert.ok(issue.title.trim().length > 10, `Issue #${issue.githubIssueNumber} title is too short`);
    assert.ok(issue.state === "OPEN" || issue.state === "CLOSED");
    assert.ok(issue.status === "ready" || issue.status === "blocked" || issue.status === "in_progress" || issue.status === "open" || issue.status === "complete");
    assert.match(issue.baseCommit, /^[a-f0-9]{40}$/);
    assert.ok(Array.isArray(issue.dependencies));
    assert.ok(Array.isArray(issue.acceptanceCriteria) && issue.acceptanceCriteria.length > 0, `Issue #${issue.githubIssueNumber} lacks acceptance criteria`);
    assert.ok(Array.isArray(issue.verificationEvidence));
    assert.ok(Array.isArray(issue.reviewFindings));
    assert.ok(Array.isArray(issue.externalBlockers));
  }

  for (let number = 128; number <= 177; number += 1) {
    assert.ok(numbers.has(number), `Programme issue #${number} is missing from the manifest`);
  }

  for (const issue of manifest.issues) {
    if (issue.parentEpic !== null) {
      assert.ok(numbers.has(issue.parentEpic), `Issue #${issue.githubIssueNumber} parent epic #${issue.parentEpic} is missing`);
    }
    for (const dependency of issue.dependencies) {
      assert.ok(numbers.has(dependency), `Issue #${issue.githubIssueNumber} dependency #${dependency} is missing`);
    }
  }

  const activeIssues = manifest.issues.filter((issue) => issue.status === "in_progress");
  assert.ok(activeIssues.length > 0, "At least one in-progress issue must be recorded");
  for (const active of activeIssues) {
    assert.ok(active.branch && active.branch.trim(), `Active issue #${active.githubIssueNumber} lacks a branch`);
    assert.ok(active.worktree && active.worktree.trim(), `Active issue #${active.githubIssueNumber} lacks a worktree`);
  }
});

test("Neo Core requirements, architecture and research records cover the accepted programme", () => {
  const traceability = readProgrammeFile("REQUIREMENTS-TRACEABILITY.md");
  for (let area = 1; area <= 45; area += 1) {
    assert.match(traceability, new RegExp(`^\\| ${area} \\|`, "m"), `Requirement area ${area} is missing`);
  }
  const capabilities = [
    "Dynamic forms",
    "Records and databases",
    "Document collection",
    "Approval workflows",
    "Messaging",
    "Permissions",
    "Dynamic interfaces",
    "Payment management",
    "Reporting",
    "Scheduling",
    "Automation",
    "Identity and verification",
    "Document generation",
    "Communication campaigns",
    "External integrations",
    "Data intelligence",
  ];
  for (const capability of capabilities) {
    assert.ok(traceability.includes(capability), `Capability ${capability} is missing from traceability`);
  }
  for (const scenario of ["Football competition", "Training academy", "Education-consultant documents", "Group travel"]) {
    assert.ok(traceability.includes(scenario), `Acceptance scenario ${scenario} is missing from traceability`);
  }

  const architecture = readProgrammeFile("TARGET-ARCHITECTURE.md");
  for (const term of ["modular monolith", "workspace", "Application definition", "component registry", "PostgreSQL", "WhatsApp", "verified provider evidence", "Commerce and Homes"]) {
    assert.ok(architecture.includes(term), `Target architecture is missing required term: ${term}`);
  }

  const decisions = readProgrammeFile("ARCHITECTURE-DECISIONS.md");
  for (let adr = 1; adr <= 11; adr += 1) {
    assert.ok(decisions.includes(`ADR-NC-${String(adr).padStart(3, "0")}`), `Architecture decision ${adr} is missing`);
  }

  const research = readProgrammeFile("OPEN-SOURCE-RESEARCH.md");
  for (const project of ["OpenClaw", "Letta", "Hermes Agent", "NanoClaw", "nanobot", "A2UI", "Vercel AI SDK", "Temporal", "LangGraph", "Stagehand"]) {
    assert.ok(research.includes(project), `Open-source research is missing ${project}`);
  }
  for (const field of ["Licence", "Commit", "Decision"]) {
    assert.ok(research.includes(field), `Open-source research is missing ${field}`);
  }

  const currentState = readProgrammeFile("CURRENT-STATE.md");
  assert.ok(currentState.includes(manifest.baseCommit), "Current state does not record the base commit");
  assert.ok(currentState.includes("NEO_TEST_POSTGRES_URL"), "Current state does not record the database test environment");
  assert.ok(currentState.includes("full-test.log"), "Current state does not reference baseline suite evidence");

  const handoff = readProgrammeFile("HANDOFF.md");
  const active = manifest.issues.find((issue) => issue.status === "in_progress");
  assert.ok(active, "No active issue is recorded in the manifest");
  assert.ok(active?.branch && handoff.includes(active.branch), "Handoff does not record the current branch");
  assert.ok(active?.worktree && handoff.includes(active.worktree), "Handoff does not record the current worktree");
  assert.ok(handoff.includes("issue-manifest.json"), "Handoff does not point to the issue manifest");
  assert.ok(handoff.includes("programme integration"), "Handoff does not explain integration branch policy");

  const issueIndex = readProgrammeFile("ISSUE-INDEX.md");
  for (const issue of manifest.issues) {
    assert.ok(issueIndex.includes(`https://github.com/r-scheele/Neo/issues/${issue.githubIssueNumber}`), `Issue index is missing #${issue.githubIssueNumber}`);
  }
});
