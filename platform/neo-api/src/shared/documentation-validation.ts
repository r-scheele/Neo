import {
  DOCUMENTATION_COVERAGE,
  DOCUMENTATION_PAGES,
  documentationResponseForPath,
  type DocumentationPage,
} from "./documentation";
import { readEnv } from "./env";
import { createOpenApiDocument, validateOpenApiDocument } from "../entry/openapi";

export type DocumentationValidationResult = {
  pages: number;
  topics: number;
  diagrams: number;
  internalLinks: number;
  openApiOperations: number;
  openApiPaths: number;
};

export function validateDocumentation(): DocumentationValidationResult {
  const issues: string[] = [];
  const slugs = new Set<string>();
  let diagrams = 0;

  for (const page of DOCUMENTATION_PAGES) {
    if (slugs.has(page.slug)) issues.push(`Duplicate page slug: ${page.slug}`);
    slugs.add(page.slug);
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(page.slug)) issues.push(`Unstable page slug: ${page.slug}`);
    if (!page.title.trim() || !page.description.trim()) issues.push(`Missing page metadata: ${page.slug}`);
    if (page.sections.length < 3) issues.push(`Page has fewer than three sections: ${page.slug}`);

    const ids = new Set<string>();
    for (const section of page.sections) {
      if (ids.has(section.id)) issues.push(`Duplicate section ID on ${page.slug}: ${section.id}`);
      ids.add(section.id);
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(section.id)) issues.push(`Unstable section ID on ${page.slug}: ${section.id}`);
      if (/<(?:script|iframe|object|embed)\b/i.test(section.body)) issues.push(`Unsafe embedded element in ${page.slug}#${section.id}`);
      for (const match of section.body.matchAll(/<pre class="mermaid">([\s\S]*?)<\/pre>/g)) {
        diagrams += 1;
        const source = decodeEntities(match[1] ?? "").trim();
        if (!/^(flowchart|sequenceDiagram|stateDiagram-v2)\b/.test(source)) issues.push(`Unsupported Mermaid diagram type in ${page.slug}#${section.id}`);
        if (source.length < 40) issues.push(`Suspiciously small Mermaid diagram in ${page.slug}#${section.id}`);
      }
    }
  }

  for (const [topic, slug] of Object.entries(DOCUMENTATION_COVERAGE)) {
    if (!slugs.has(slug)) issues.push(`Coverage topic points to a missing page: ${topic} -> ${slug}`);
  }

  const env = readEnv({
    APP_ENV: "test",
    APP_URL: "http://localhost:3000",
    PUBLIC_SITE_URL: "http://localhost:3000",
    API_URL: "http://localhost:3000",
    DOCS_URL: "http://localhost:3000",
    DATABASE_URL: "postgresql://neo:neo@127.0.0.1:5432/neo_test",
  });
  let internalLinks = 0;
  for (const page of [undefined, ...DOCUMENTATION_PAGES] as Array<DocumentationPage | undefined>) {
    const pathname = page ? `/docs/${page.slug}` : "/docs";
    const response = documentationResponseForPath(env, pathname, { localPrefix: true });
    if (response.status !== 200) issues.push(`Render failed for ${pathname}`);
    if (!response.contentType.startsWith("text/html")) issues.push(`Unexpected documentation content type for ${pathname}`);
    if (!response.body.includes("<title>") || !response.body.includes("rel=\"canonical\"")) issues.push(`Missing metadata for ${pathname}`);
    if (!response.body.includes('src="/assets/brand/neo/neo-mark-128.png"')) issues.push(`Missing Neo company logo for ${pathname}`);
    if (page && !response.body.includes('class="docs-toc"')) issues.push(`Missing table of contents for ${pathname}`);
    for (const match of response.body.matchAll(/href="([^"]+)"/g)) {
      const href = decodeEntities(match[1] ?? "");
      if (!href.startsWith("/docs")) continue;
      internalLinks += 1;
      const [targetPath, anchor] = href.split("#", 2);
      const target = documentationResponseForPath(env, targetPath || "/docs", { localPrefix: true });
      if (target.status !== 200) issues.push(`Broken documentation link from ${pathname}: ${href}`);
      if (anchor && !target.body.includes(`id="${anchor}"`)) issues.push(`Broken documentation anchor from ${pathname}: ${href}`);
    }
  }

  const openApiResponse = documentationResponseForPath(env, "/docs/openapi.json", { localPrefix: true });
  if (openApiResponse.status !== 200 || !openApiResponse.contentType.startsWith("application/json")) issues.push("OpenAPI JSON route did not render correctly.");
  const openApiDocument = createOpenApiDocument(env);
  const openApi = validateOpenApiDocument(openApiDocument);
  if (JSON.stringify(openApiDocument) !== JSON.stringify(JSON.parse(openApiResponse.body))) issues.push("Rendered OpenAPI JSON differs from the validated contract.");
  const swaggerPage = documentationResponseForPath(env, "/docs/api-reference", { localPrefix: true });
  if (!swaggerPage.body.includes('id="swagger-ui"') || !swaggerPage.body.includes("swagger-ui-bundle.js")) issues.push("Swagger UI page is missing its explorer assets.");

  if (DOCUMENTATION_PAGES.length < 20) issues.push("Documentation portal must contain at least 20 deep pages.");
  if (Object.keys(DOCUMENTATION_COVERAGE).length !== 38) issues.push("Documentation coverage must map all 38 requested areas.");
  if (diagrams < 13) issues.push("Documentation portal must contain at least 13 evidence-backed Mermaid diagrams.");

  const publicText = DOCUMENTATION_PAGES.map((page) => page.sections.map((section) => section.body).join(" ")).join(" ");
  for (const forbidden of ["postgres.internal", "7,410", "sk_live_", "sk_test_", "BEGIN PRIVATE KEY", "CLOSED_BETA_INVITE_TOKEN="]) {
    if (publicText.includes(forbidden)) issues.push(`Potential private or secret-bearing public text: ${forbidden}`);
  }

  if (issues.length) throw new Error(`Documentation validation failed:\n- ${issues.join("\n- ")}`);
  return { pages: DOCUMENTATION_PAGES.length, topics: Object.keys(DOCUMENTATION_COVERAGE).length, diagrams, internalLinks, openApiOperations: openApi.operations, openApiPaths: openApi.paths };
}

function decodeEntities(value: string): string {
  return value.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&").replaceAll("&quot;", '"').replaceAll("&#39;", "'");
}
