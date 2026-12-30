import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { CAPABILITY_REGISTRY, CAPABILITY_REGISTRY_VERSION } from "../src/shared/capabilities";
import { documentationPageBySlug } from "../src/shared/documentation";
import { validateDocumentation } from "../src/shared/documentation-validation";

const repositoryRoot = resolve(import.meta.dirname, "../../..");
const handbookDirectory = join(repositoryRoot, "docs", "handbook");
const neoCoreDirectory = join(repositoryRoot, "docs", "neo-core");
const neoCoreMarkdownFiles = existsSync(neoCoreDirectory)
  ? readdirSync(neoCoreDirectory)
      .filter((name) => extname(name) === ".md")
      .sort()
      .map((name) => `docs/neo-core/${name}`)
  : [];
const markdownFiles = [
  "README.md",
  "docs/README.md",
  "docs/ARCHITECTURE.md",
  "docs/ENGINEERING_WORKFLOW.md",
  "docs/RUNBOOK.md",
  "docs/specs/TEMPLATE-design-spec.md",
  "docs/specs/DESIGN-SPEC-0515-notification-delivery.md",
  "docs/specs/TEMPLATE-engineering-plan.md",
  "docs/NEO_HOMES_PRODUCT_STRATEGY.md",
  "docs/NEO_SPEC.md",
  "docs/NEO_USER_JOURNEY.md",
  "docs/NEO_USER_JOURNEY_FLOWCHARTS.md",
  "docs/audits/documentation-rewrite-audit.md",
  "docs/audits/neo-multi-vertical-platform-audit.md",
  "docs/history/deprecated-architecture.md",
  ...readdirSync(handbookDirectory)
    .filter((name) => extname(name) === ".md")
    .sort()
    .map((name) => `docs/handbook/${name}`),
  ...neoCoreMarkdownFiles,
];

let repositoryLinks = 0;
let repositoryDiagrams = 0;

for (const relativeFile of markdownFiles) {
  const absoluteFile = join(repositoryRoot, relativeFile);
  if (!existsSync(absoluteFile)) {
    throw new Error(`Missing canonical documentation file: ${relativeFile}`);
  }

  const markdown = readFileSync(absoluteFile, "utf8");
  let openFence: "mermaid" | "other" | null = null;

  for (const line of markdown.split("\n")) {
    if (line.startsWith("```")) {
      if (openFence === null) {
        openFence = line.trim() === "```mermaid" ? "mermaid" : "other";
        if (openFence === "mermaid") repositoryDiagrams += 1;
      } else {
        openFence = null;
      }
    }
  }

  if (openFence !== null) {
    throw new Error(`Unclosed code fence in ${relativeFile}`);
  }

  for (const match of markdown.matchAll(/!?\[[^\]]*\]\(([^)]+)\)/g)) {
    const rawTarget = match[1].trim();
    if (/^(?:https?:|mailto:|#|\/)/.test(rawTarget)) continue;

    const targetWithOptionalTitle = rawTarget.startsWith("<")
      ? rawTarget.slice(1, rawTarget.indexOf(">"))
      : rawTarget.split(/\s+["']/)[0];
    const target = decodeURIComponent(targetWithOptionalTitle.split("#")[0]);
    if (!target) continue;

    repositoryLinks += 1;
    const resolvedTarget = resolve(dirname(absoluteFile), target);
    if (!existsSync(resolvedTarget)) {
      throw new Error(`Broken repository documentation link in ${relativeFile}: ${rawTarget}`);
    }
  }
}

const result = validateDocumentation();
const capabilityPage = documentationPageBySlug("capability-status");
const capabilityMarkup = capabilityPage?.sections.map((section) => section.body).join("\n") ?? "";
if (!capabilityMarkup.includes(CAPABILITY_REGISTRY_VERSION)) {
  throw new Error("Public capability status does not identify the current capability registry.");
}
for (const capability of CAPABILITY_REGISTRY) {
  if (!capabilityMarkup.includes(`data-capability-id="${capability.id}"`) || !capabilityMarkup.includes(capability.boundary)) {
    throw new Error(`Public capability status is missing registry entry: ${capability.id}`);
  }
}
console.log(`Documentation verified: ${result.pages} public pages, ${result.topics} requested topics, ${result.diagrams} public Mermaid diagrams, ${result.internalLinks} public internal links, ${result.openApiOperations} OpenAPI operations across ${result.openApiPaths} paths; ${markdownFiles.length} canonical repository files, ${repositoryDiagrams} repository Mermaid diagrams, and ${repositoryLinks} repository links.`);
