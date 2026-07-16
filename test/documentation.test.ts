import assert from "node:assert/strict";
import test from "node:test";

import { DOCUMENTATION_PAGES, documentationResponseForPath } from "../src/documentation";
import { validateDocumentation } from "../src/documentation-validation";
import { readEnv } from "../src/env";

const env = readEnv({
  APP_ENV: "test",
  APP_URL: "http://localhost:3000",
  PUBLIC_SITE_URL: "http://localhost:3000",
  API_URL: "http://localhost:3000",
  DOCS_URL: "http://localhost:3000",
  DATABASE_URL: "postgresql://neo:neo@127.0.0.1:5432/neo_test",
});

test("documentation inventory, links, anchors, diagrams, and disclosure checks pass", () => {
  const result = validateDocumentation();
  assert.equal(result.pages, 24);
  assert.equal(result.topics, 37);
  assert.ok(result.diagrams >= 13);
  assert.ok(result.internalLinks > 100);
});

test("documentation renders home, every deep page, and a branded 404", () => {
  const home = documentationResponseForPath(env, "/docs", { localPrefix: true });
  assert.equal(home.status, 200);
  assert.match(home.body, /Understand the system/);
  assert.match(home.body, /src="\/assets\/neo-logo\.svg"/);
  assert.match(home.body, /window\.__NEO_DOCS_INDEX__/);

  for (const page of DOCUMENTATION_PAGES) {
    const response = documentationResponseForPath(env, `/docs/${page.slug}`, { localPrefix: true });
    assert.equal(response.status, 200, page.slug);
    assert.match(response.body, new RegExp(escapeRegExp(page.title)));
    assert.match(response.body, /class="docs-toc"/);
    assert.match(response.body, /Documentation release 2026-07-16/);
  }

  const missing = documentationResponseForPath(env, "/docs/not-real", { localPrefix: true });
  assert.equal(missing.status, 404);
  assert.match(missing.body, /Documentation page not found/);
  assert.match(missing.body, /Engineering docs/);
});

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
