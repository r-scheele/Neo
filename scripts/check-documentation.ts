import { validateDocumentation } from "../src/documentation-validation";

const result = validateDocumentation();
console.log(`Documentation verified: ${result.pages} pages, ${result.topics} requested topics, ${result.diagrams} Mermaid diagrams, ${result.internalLinks} internal links, ${result.openApiOperations} OpenAPI operations across ${result.openApiPaths} paths.`);
