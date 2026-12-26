/** The public guide's text lives in code, so editing it counts as updating the documentation. */
const PUBLIC_GUIDE = "platform/neo-api/src/shared/documentation.ts";

/** Specs, audits and history record a past decision. They are not where current behaviour is described. */
const RECORDS = /^docs\/(?:specs|audits|history)\//;

/** Tool folders such as .agents/ hold instructions and vendored files, not this project's documentation. */
const TOOL_FOLDER = /(?:^|\/)\.[^/]+\//;

export function isLivingDocument(path: string): boolean {
  if (path === PUBLIC_GUIDE) return true;
  if (RECORDS.test(path) || TOOL_FOLDER.test(path)) return false;
  return /^docs\/.+\.md$/.test(path) || /(?:^|\/)(?:README|AGENTS)\.md$/.test(path);
}

/**
 * The changed files that still need a documentation update, or none when a living document was
 * written in the same change. Deleting a document does not count as writing one. A change made only
 * of documents, including a spec on its own, needs nothing more.
 */
export function missingDocumentationUpdate(changed: readonly string[], written: ReadonlySet<string>): string[] {
  if ([...written].some(isLivingDocument)) return [];
  return changed.filter((path) => !isLivingDocument(path) && !(RECORDS.test(path) && path.endsWith(".md")));
}
