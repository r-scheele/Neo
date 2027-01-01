// Every test file that can reach code that calls Meta must import support/block-network.ts itself. That way the
// file stays offline however it is started: alone, through npm, or in CI.
import "./support/block-network";
import assert from "node:assert/strict";
import { existsSync, globSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { testGlobs } from "../scripts/test-postgres-sharded";

const guard = resolve("test/support/block-network");
const parsed = new Map<string, { imports: string[]; guarded: boolean; callsMeta: boolean }>();

function parse(file: string) {
  let result = parsed.get(file);
  if (!result) {
    const source = readFileSync(file, "utf8");
    const paths = (pattern: RegExp, text: string) => [...text.matchAll(pattern)]
      .filter(([, name]) => /^[./]/.test(name)).map(([, name]) => resolve(dirname(file), name));
    // Types are gone at run time. Everything else counts, even an import named in a comment.
    const code = source.replace(/^(?:import|export)\s+type\s[^;]*;/gm, "");
    parsed.set(file, result = {
      imports: paths(/\b(?:from|import)\s*\(?\s*["'`]([^"'`]+)["'`]/g, code).flatMap((path) =>
        [path, `${path}.ts`, `${path}.mjs`, join(path, "index.ts"), path.replace(/\.js$/, ".ts")]
          .find((candidate) => /\.(ts|mjs)$/.test(candidate) && existsSync(candidate)) ?? []),
      guarded: paths(/^import\s+["']([^"']+)["'];?$/gm, source.replace(/\/\*[^]*?\*\//g, "")).some((path) => path.replace(/\.ts$/, "") === guard),
      callsMeta: source.includes("graph.facebook.com"),
    });
  }
  return result;
}

/** The files that can reach Meta, by their own text or through anything they import, and do not import the guard. */
function unprotected(files: string[]) {
  return files.map((file) => resolve(file)).filter((file) => {
    if (parse(file).guarded) return false;
    const reached = new Set([file]);
    for (const next of reached) {
      if (parse(next).callsMeta) return true;
      for (const imported of parse(next).imports) reached.add(imported);
    }
    return false;
  });
}

test("every test that can reach Meta refuses outside connections", () => {
  const files = globSync(testGlobs);
  assert.ok(files.length > 300, `only ${files.length} test files found`);
  assert.deepEqual(unprotected(files), [], "add an import of test/support/block-network to these files");
});

test("a new test that reaches Meta without the guard is found", () => {
  const folder = mkdtempSync(join(tmpdir(), "neo-offline-meta-"));
  const write = (name: string, source: string) => {
    const path = join(folder, name);
    writeFileSync(path, source);
    return path;
  };
  const provider = JSON.stringify(resolve("src/shared/whatsapp-provider"));
  try {
    write("helper.ts", `export { createMetaWhatsAppProvider } from ${provider};\n`);
    const caught = [
      write("direct.test.ts", `import { createMetaWhatsAppProvider } from ${provider};\n`),
      write("helper.test.ts", `import { createMetaWhatsAppProvider } from "./helper";\n`),
      write("later.test.ts", `const provider = await import("./helper");\n`),
      write("address.test.ts", `await fetch("https://graph.facebook.com/v1/me");\n`),
      write("support.test.ts", `import {} from ${JSON.stringify(resolve("scripts/support/job-report-harness"))};\n`),
      write("comment.test.ts", `import ${provider};\n// import ${JSON.stringify(guard)};\n`),
      write("block-comment.test.ts", `/*\nimport ${JSON.stringify(guard)};\n*/\nimport ${provider};\n`),
    ];
    const allowed = [
      write("guarded.test.ts", `/* A note. */\nimport ${JSON.stringify(guard)};\nimport "./helper";\n`),
      write("types.test.ts", `import type { WhatsAppProvider } from ${provider};\n`),
      write("unrelated.test.ts", `import "node:test";\n`),
    ];
    assert.deepEqual(unprotected([...caught, ...allowed]), caught);
  } finally {
    rmSync(folder, { recursive: true });
  }
});
