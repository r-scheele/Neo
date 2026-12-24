import assert from "node:assert/strict";
import test from "node:test";
import { isLivingDocument, missingDocumentationUpdate } from "../src/shared/documentation-updates";

test("a change must be written up in a living document", () => {
  const code = "platform/neo-api/src/entry/web.ts";
  const check = (changed: string[], written = changed) => missingDocumentationUpdate(changed, new Set(written));

  assert.deepEqual(check([code, "docs/RUNBOOK.md"]), []);
  assert.deepEqual(check([code, "platform/neo-api/src/shared/documentation.ts"]), []);
  assert.deepEqual(check(["docs/specs/DESIGN-SPEC-0001-x.md"]), []);
  assert.deepEqual(check([]), []);

  assert.deepEqual(check([code]), [code]);
  assert.deepEqual(check([".agents/skills/x/SKILL.md"]), [".agents/skills/x/SKILL.md"], "agent instructions need documenting too");
  assert.deepEqual(check([code, "mobile/neo-homes/.agents/skills/x/README.md"]), [code, "mobile/neo-homes/.agents/skills/x/README.md"]);
  assert.deepEqual(check(["platform/neo-api/test/web.test.ts"]), ["platform/neo-api/test/web.test.ts"]);
  assert.deepEqual(check([code, "docs/specs/ENG-PLAN-0001-x.md"]), [code]);
  assert.deepEqual(check([code, "docs/RUNBOOK.md"], [code]), [code], "deleting a document is not an update");
});

test("living documents are the docs, READMEs, agent notes and the public guide", () => {
  for (const path of ["docs/README.md", "docs/handbook/02-system-architecture.md", "README.md", "AGENTS.md", "mobile/neo-homes/AGENTS.md", "platform/neo-api/src/shared/documentation.ts"]) {
    assert.equal(isLivingDocument(path), true, path);
  }
  for (const path of ["docs/history/deprecated-architecture.md", "docs/audits/a.md", "docs/design/logo.png", ".github/pull_request_template.md", "platform/neo-api/src/shared/documentation-updates.ts"]) {
    assert.equal(isLivingDocument(path), false, path);
  }
});
