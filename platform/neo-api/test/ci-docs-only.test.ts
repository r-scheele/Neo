import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../../../.github/scripts/docs-only.sh", import.meta.url));
const skipsTests = (...paths: string[]) => spawnSync("bash", [script], { input: paths.join("\n") }).status === 0;

test("CI skips the PostgreSQL and browser jobs only for prose that Verify checks", () => {
  assert.equal(skipsTests("docs/RUNBOOK.md", "docs/neo-core/HANDOFF.md", "README.md"), true);
  for (const path of [
    "platform/neo-api/src/shared/db.ts", "platform/neo-api/AGENTS.md", "mobile/neo-homes/README.md", ".github/workflows/ci.yml",
    "docs/diagram.png", "docs/PROVIDER_CERTIFICATION.md", "package.json", "landing/landing.html",
  ]) {
    assert.equal(skipsTests("docs/RUNBOOK.md", path), false, path);
    assert.equal(skipsTests(path, "docs/RUNBOOK.md"), false, path);
  }
  assert.equal(skipsTests(), false, "an empty change list must run everything");
});
