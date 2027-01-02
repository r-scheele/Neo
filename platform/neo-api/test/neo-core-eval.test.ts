import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { withNeoCoreEvaluationDigest } from "../scripts/neo-core-eval-digest";

test("the Neo Core evaluation digest binds sorted fixture paths and contents", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "neo-core-fixtures-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const nested = join(directory, "nested");
  const first = join(directory, "scenarios.ts");
  const second = join(nested, "planner.ts");
  mkdirSync(nested);
  writeFileSync(first, "scenarios");
  writeFileSync(second, "planner");
  const digest = () => withNeoCoreEvaluationDigest({ success: true }, directory).digest;
  const original = digest();

  rmSync(first);
  writeFileSync(first, "scenarios");
  assert.equal(digest(), original);

  writeFileSync(second, "weakened planner");
  assert.notEqual(digest(), original);
  writeFileSync(second, "planner");
  renameSync(second, join(nested, "renamed.ts"));
  assert.notEqual(digest(), original);
});

test("programme pull requests evaluate Neo Core with mock providers and upload its report", () => {
  const workflow = readFileSync(new URL("../../../.github/workflows/ci.yml", import.meta.url), "utf8");
  const postgresJob = workflow.split(/^  (?=\S)/m).find((section) => section.startsWith("postgres-tests:\n")) ?? "";
  assert.match(workflow, /^on:\n  pull_request:/m);
  assert.ok(postgresJob.includes("run: bash ../../.github/scripts/start-ci-postgres.sh"));
  const postgresStartup = readFileSync(new URL("../../../.github/scripts/start-ci-postgres.sh", import.meta.url), "utf8");
  assert.match(postgresStartup, /public\.ecr\.aws\/docker\/library\/postgres:17-alpine/);
  assert.match(postgresStartup, /docker\.io\/library\/postgres:17-alpine/);
  for (const provider of ["WHATSAPP", "PAYMENT", "LOGISTICS", "AI", "IDENTITY", "UPLOAD"]) {
    assert.ok(postgresJob.includes(`MOCK_${provider}_PROVIDER: "true"`), provider);
  }
  assert.doesNotMatch(postgresJob, /\bsecrets\./);
  assert.ok(postgresJob.includes([
    "        id: neo-core-eval",
    "        if: ${{ matrix.shard == 1 && github.event_name == 'pull_request' && github.base_ref == 'programme/neo-core' }}",
    "        env:",
    "          NEO_TEST_POSTGRES_URL: ${{ env.POSTGRES_DATABASE_URL }}",
    "        run: npm run ai:eval:neo-core",
  ].join("\n")), "The evaluation must use the job database and run only on programme pull requests");
  assert.match(postgresJob, /uses: actions\/upload-artifact@[a-f0-9]{40}/);
  assert.ok(postgresJob.includes([
    "          name: neo-core-eval-v1",
    "          path: platform/neo-api/artifacts/neo-core-eval-v1.json",
    "          if-no-files-found: error",
  ].join("\n")), "CI must upload the expected report and fail on a missing file");
});
