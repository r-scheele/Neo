import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

const workflow = readFileSync(
  resolve(process.cwd(), ".github/workflows/operations-convergence.yml"),
  "utf8",
);

test("operations convergence runs continuously and can be invoked manually", () => {
  assert.match(workflow, /^on:\n  schedule:\n    - cron: "7,22,37,52 \* \* \* \*"\n  workflow_dispatch:$/m);
  assert.match(workflow, /environment: operations-convergence/);
  assert.match(workflow, /cancel-in-progress: false/);
  assert.match(workflow, /^permissions:\n  contents: read$/m);
});

test("operations convergence uses protected ownership, target, and explicit mode", () => {
  assert.match(workflow, /DATABASE_URL: \$\{\{ secrets\.OPERATIONS_DATABASE_URL \}\}/);
  assert.match(workflow, /OPERATIONS_OWNER_ADMIN_ID: \$\{\{ vars\.OPERATIONS_OWNER_ADMIN_ID \}\}/);
  assert.match(workflow, /OPERATIONS_SCAN_MODE: \$\{\{ vars\.OPERATIONS_SCAN_MODE \}\}/);
  assert.match(workflow, /\["shadow", "blocking"\]\.includes\(process\.env\.OPERATIONS_SCAN_MODE\)/);
  assert.doesNotMatch(workflow, /OPERATIONS_SCAN_MODE:\s*blocking/);
});

test("operations convergence invokes one idempotent registered scan without provider or deployment commands", () => {
  assert.match(workflow, /uses: actions\/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7\.0\.1/);
  assert.match(workflow, /uses: actions\/setup-node@249970729cb0ef3589644e2896645e5dc5ba9c38 # v6\.4\.0/);
  assert.match(workflow, /npm run operations:convergence:scan --/);
  assert.match(workflow, /--key=github:\$\{GITHUB_RUN_ID\}:\$\{GITHUB_RUN_ATTEMPT\}/);
  assert.doesNotMatch(workflow, /\bcurl\b|\bssh\b|coolify|kubectl|providers:canary|meta:.*canary/i);
});
