import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";

export function withNeoCoreEvaluationDigest<T extends object>(report: T, directory: string) {
  const paths = readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(directory, join(entry.parentPath, entry.name)).split(sep).join("/"))
    .sort();
  const fixtures = paths.map((path) => [
    path,
    createHash("sha256").update(readFileSync(join(directory, path))).digest("hex"),
  ]);
  const fixtureDigest = createHash("sha256").update(JSON.stringify(fixtures)).digest("hex");
  const evaluation = { ...report, fixtureDigest };
  const digest = createHash("sha256").update(JSON.stringify(evaluation)).digest("hex");
  return { ...evaluation, digest };
}
