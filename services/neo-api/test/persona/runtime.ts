import { spawnSync } from "node:child_process";

import type { PersonaEvidenceExecution, PersonaEvidenceReference } from "./contracts";

export function createPersonaEvidenceExecutor(options: {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
} = {}): (reference: PersonaEvidenceReference) => Promise<PersonaEvidenceExecution> {
  const cwd = options.cwd ?? process.cwd();
  const env = {
    ...process.env,
    ...options.env,
    NEO_TEST_POSTGRES_URL: options.env?.NEO_TEST_POSTGRES_URL
      ?? process.env.NEO_TEST_POSTGRES_URL
      ?? process.env.POSTGRES_DATABASE_URL
      ?? "postgresql://neo:neo@127.0.0.1:5432/neo_test",
  };
  const cache = new Map<string, PersonaEvidenceExecution>();

  return async (reference) => {
    const key = `${reference.file}\u0000${reference.testName}`;
    const cached = cache.get(key);
    if (cached) return structuredClone(cached);

    const startedAt = Date.now();
    const result = spawnSync(process.execPath, [
      "--test",
      "--test-concurrency=1",
      "--import",
      "tsx",
      "--test-reporter=tap",
      "--test-name-pattern",
      `^${escapeRegularExpression(reference.testName)}$`,
      reference.file,
    ], {
      cwd,
      env,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
    const summary = parseTapSummary(result.stdout ?? "");
    const error = result.error
      ? `${result.error.name}: ${result.error.message}`
      : result.status !== 0
        ? firstFailure(result.stderr ?? "", result.stdout ?? "")
        : undefined;
    const execution: PersonaEvidenceExecution = {
      file: reference.file,
      testName: reference.testName,
      status: result.status === 0 && summary.pass > 0 && summary.fail === 0 ? "passed" : "failed",
      tests: summary.tests,
      passed: summary.pass,
      failed: summary.fail,
      skipped: summary.skipped,
      durationMs: Date.now() - startedAt,
      ...(error ? { error: redactPersonaText(error) } : {}),
    };
    cache.set(key, execution);
    return structuredClone(execution);
  };
}

export function parseTapSummary(output: string): { tests: number; pass: number; fail: number; skipped: number } {
  const number = (label: string): number =>
    Number([...output.matchAll(new RegExp(`^# ${label} (\\d+)$`, "gm"))].at(-1)?.[1] ?? 0);
  return {
    tests: number("tests"),
    pass: number("pass"),
    fail: number("fail"),
    skipped: number("skipped"),
  };
}

export function redactPersonaText(value: string): string {
  return value
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[REDACTED_EMAIL]")
    .replace(/(?:\+?234|0)[\s()-]*[789][01][\s()-]*\d(?:[\s()-]*\d){7}\b/g, "[REDACTED_PHONE]")
    .replace(/\b(?:sk|pk|token|secret|password|authorization)[_-]?[A-Za-z0-9._-]{16,}\b/gi, "[REDACTED_SECRET]")
    .replace(/(authorization|token|secret|password)\s*[:=]\s*[^\s,;]+/gi, "$1=[REDACTED]");
}

function firstFailure(stderr: string, stdout: string): string {
  const source = `${stderr}\n${stdout}`.trim();
  const lines = source.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const failure = lines.find((line) => /(?:error|fail|not ok|assert)/i.test(line));
  return (failure ?? lines.at(-1) ?? "Focused evidence test failed.").slice(0, 500);
}

function escapeRegularExpression(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
