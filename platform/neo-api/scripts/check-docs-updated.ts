/**
 * Every change must update the documentation (docs/ENGINEERING_WORKFLOW.md, "Documentation is mandatory").
 *
 * Compares the working tree with the point where it left the base revision and fails when files
 * changed but no living document did. Usage: npm run docs:updated [-- <base revision>]
 */
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { missingDocumentationUpdate } from "../src/shared/documentation-updates";

const root = resolve(import.meta.dirname, "../../..");
const git = (...args: string[]): string => execFileSync("git", args, { cwd: root, encoding: "utf8" });
const paths = (output: string): string[] => output.split("\0").filter(Boolean);

const base = process.argv[2] ?? "origin/main";
const start = git("merge-base", base, "HEAD").trim();
const untracked = paths(git("ls-files", "-z", "--others", "--exclude-standard"));
const changed = [...paths(git("diff", "-z", "--no-renames", "--name-only", start)), ...untracked];
const written = new Set([...paths(git("diff", "-z", "--no-renames", "--name-only", "--diff-filter=AM", start)), ...untracked]);

const undocumented = missingDocumentationUpdate(changed, written);
if (undocumented.length > 0) {
  console.error(`Documentation was not updated. ${undocumented.length} changed file(s) and no living document:`);
  for (const path of undocumented.slice(0, 20)) console.error(`  ${path}`);
  if (undocumented.length > 20) console.error(`  and ${undocumented.length - 20} more`);
  console.error("Describe what you did in the document that covers it. docs/README.md lists them.");
  process.exit(1);
}
console.log(changed.length === 0 ? "No changes to document." : "Documentation was updated with this change.");
