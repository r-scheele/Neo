import assert from "node:assert/strict";
import test from "node:test";

import { DOCUMENTATION_PAGES, documentationResponseForPath } from "../src/shared/documentation";
import { validateDocumentation } from "../src/shared/documentation-validation";
import { readEnv } from "../src/shared/env";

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
  assert.equal(result.pages, 25);
  assert.equal(result.topics, 38);
  assert.ok(result.diagrams >= 13);
  assert.ok(result.internalLinks > 100);
  assert.equal(result.openApiOperations, 13);
  assert.equal(result.openApiPaths, 12);
});

test("documentation renders home, every deep page, and a branded 404", () => {
  const home = documentationResponseForPath(env, "/docs", { localPrefix: true });
  assert.equal(home.status, 200);
  assert.match(home.body, /Learn how Neo works/);
  assert.match(home.body, /One step at a time/);
  assert.match(home.body, /src="\/assets\/brand\/neo\/neo-mark-128\.png"/);
  assert.doesNotMatch(home.body, /neo-web-system\.css|class="eyebrow"|126b8e|data-toggle-nav aria/);
  for (const page of DOCUMENTATION_PAGES) assert.ok(home.body.includes(`href="/docs/${page.slug}"`), `the front page lists ${page.slug}`);
  assert.match(home.body, /window\.__NEO_DOCS_INDEX__/);
  assert.match(home.contentType, /^text\/html/);

  for (const page of DOCUMENTATION_PAGES) {
    const response = documentationResponseForPath(env, `/docs/${page.slug}`, { localPrefix: true });
    assert.equal(response.status, 200, page.slug);
    assert.match(response.body, new RegExp(escapeRegExp(page.title)));
    assert.match(response.body, /class="docs-toc"/);
    assert.match(response.body, /Documentation release 2026-12-24/);
  }

  const overview = documentationResponseForPath(env, "/docs/overview", { localPrefix: true });
  assert.match(overview.body, /Neo helps people buy and sell products through WhatsApp/);
  assert.match(overview.body, /A buyer's journey/);
  assert.match(overview.body, /A seller's journey/);
  // The guide calls a feature working only after the owner confirms it.
  assert.match(overview.body, /Being tested<\/span> Finding products/);
  assert.doesNotMatch(overview.body, />Working<\/span>/);
  assert.doesNotMatch(overview.body, /WhatsApp-first commerce service|primary interaction surface|task-specific fallback/);

  const runtime = documentationResponseForPath(env, "/docs/runtime-topology", { localPrefix: true });
  assert.match(runtime.body, /cdn\.jsdelivr\.net\/npm\/mermaid/);
  // Diagram labels are measured with the same face the page uses, or the browser cuts them off.
  assert.match(runtime.body, /fontFamily:"-apple-system, BlinkMacSystemFont,/);
  // Shrinking a wide diagram to fit makes its text unreadable, so wide ones scroll in their frame instead.
  for (const kind of ["flowchart", "sequence", "state"]) assert.ok(runtime.body.includes(`${kind}:{useMaxWidth:false}`));
  assert.match(runtime.body, /<div class="table-scroll" tabindex="0"[^>]*><table>/);
  assert.doesNotMatch(overview.body, /cdn\.jsdelivr\.net/);

  const repository = documentationResponseForPath(env, "/docs/repository", { localPrefix: true });
  assert.match(repository.body, /The app itself/);
  assert.match(repository.body, /Start with the question you have/);
  assert.doesNotMatch(repository.body, /HTTP runtime, web rendering, domain services|schema history and invariants/);

  const architecture = documentationResponseForPath(env, "/docs/system-architecture", { localPrefix: true });
  assert.match(architecture.body, /Neo is one app with more than one entrance/);
  assert.match(architecture.body, /Technical words used later/);
  assert.doesNotMatch(architecture.body, /multiple logical surfaces|durable source of truth|exact-target certification gates/);

  const writingGuide = documentationResponseForPath(env, "/docs/glossary-contributing", { localPrefix: true });
  assert.match(writingGuide.body, /Assume the reader knows nothing about Neo/);
  assert.match(writingGuide.body, /Tell the story in the order it happens/);
  assert.match(writingGuide.body, /Use everyday words before technical words/);

  const apiReference = documentationResponseForPath(env, "/docs/api-reference", { localPrefix: true });
  assert.match(apiReference.body, /id="swagger-ui"/);
  assert.match(apiReference.body, /<div class="swagger-shell" tabindex="0"/);
  assert.match(apiReference.body, /\.swagger-shell \{ overflow-x: auto; \}/);
  assert.match(apiReference.body, /swagger-ui-bundle\.js/);
  assert.match(apiReference.body, /\/docs\/openapi\.json/);

  const openApi = documentationResponseForPath(env, "/docs/openapi.json", { localPrefix: true });
  assert.equal(openApi.status, 200);
  assert.match(openApi.contentType, /^application\/json/);
  assert.equal(JSON.parse(openApi.body).openapi, "3.1.0");

  const missing = documentationResponseForPath(env, "/docs/not-real", { localPrefix: true });
  assert.equal(missing.status, 404);
  assert.match(missing.body, /Documentation page not found/);
  assert.match(missing.body, /<small>Docs<\/small>/);
  assert.doesNotMatch(missing.body, /aria-label="Page navigation"/);
});

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
