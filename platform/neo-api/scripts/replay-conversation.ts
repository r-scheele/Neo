import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

import {
  diffConversationReplayTraces,
  loadConversationReplayTrace,
  replayConversationTrace,
  type ConversationReplayTrace,
} from "../src/shared/conversation-replay";
import { captureConversationCandidatePlans } from "../src/shared/conversation-candidate-capture";
import { reexecuteConversationReplayTrace, type ConversationCandidatePlanBundle } from "../src/shared/conversation-replay-runtime";
import { openDatabase } from "../src/shared/db";
import { envSourceFromDotEnv } from "../src/shared/env";
import { createOpenAiConversationPlanner } from "../../../whatsapp/neo-commerce/src/commerce-conversation";

const args = parseArgs(process.argv.slice(2));

if (args.session) {
  if (!args.out) throw new Error("--out is required when exporting a database conversation.");
  const env = envSourceFromDotEnv();
  const databaseUrl = env.DATABASE_URL?.trim() || env.POSTGRES_DATABASE_URL?.trim();
  if (!databaseUrl) throw new Error("DATABASE_URL or POSTGRES_DATABASE_URL is required for export.");
  const db = openDatabase(databaseUrl);
  try {
    const trace = await loadConversationReplayTrace(db, args.session);
    writePrivateJson(args.out, trace);
    console.log(JSON.stringify({ mode: "query-only-export", sessionId: trace.chatSessionId, turns: trace.turns.length, out: resolve(args.out) }));
  } finally {
    await db.close();
  }
} else if (args.input) {
  const production = replayConversationTrace(readTrace(args.input));
  if (args.captureCandidatePlans) {
    if (!args.out) throw new Error("--out is required for candidate-plan capture.");
    if (!args.candidateRelease) throw new Error("--candidate-release is required for candidate-plan capture.");
    if (!args.maximumProviderCalls) throw new Error("--max-provider-calls is required for candidate-plan capture.");
    const env = envSourceFromDotEnv();
    const provider = env.AI_DRAFT_PROVIDER?.trim() || "openai";
    if (provider !== "openai") throw new Error(`Unsupported candidate planner provider: ${provider}.`);
    const apiKey = env.OPENAI_API_KEY?.trim() || env.AI_DRAFT_API_KEY?.trim();
    if (!apiKey) throw new Error("OPENAI_API_KEY or AI_DRAFT_API_KEY is required for candidate-plan capture.");
    const captured = await captureConversationCandidatePlans(production, {
      applicationRelease: args.candidateRelease,
      maximumProviderCalls: parseMaximumProviderCalls(args.maximumProviderCalls),
      actionBindingVerificationKey: env.AUTH_SESSION_SECRET,
      planner: createOpenAiConversationPlanner({
        apiKey,
        baseUrl: env.AI_DRAFT_BASE_URL,
        model: env.AI_DRAFT_MODEL,
        requestTimeoutMs: 30_000,
        maximumAttempts: 1,
      }),
    });
    writePrivateJson(args.out, captured.bundle);
    console.log(JSON.stringify({
      mode: "live-candidate-plan-capture",
      sessionId: production.chatSessionId,
      out: resolve(args.out),
      planner: captured.bundle.planner,
      coverage: captured.coverage,
    }, null, 2));
  } else if (args.candidateRelease || args.candidatePlans) {
    if (!args.out) throw new Error("--out is required for candidate-runtime re-execution.");
    const env = envSourceFromDotEnv();
    const candidatePlans = args.candidatePlans ? readCandidatePlans(args.candidatePlans) : undefined;
    const candidate = reexecuteConversationReplayTrace(production, {
      ...(args.candidateRelease ? { applicationRelease: args.candidateRelease } : {}),
      ...(candidatePlans ? { candidatePlans } : {}),
      actionBindingVerificationKey: env.AUTH_SESSION_SECRET,
    });
    writePrivateJson(args.out, candidate.trace);
    if (args.diffOut) writePrivateJson(args.diffOut, candidate.diff);
    console.log(JSON.stringify({
      mode: "offline-candidate-runtime",
      sessionId: candidate.trace.chatSessionId,
      out: resolve(args.out),
      diffOut: args.diffOut ? resolve(args.diffOut) : undefined,
      diff: candidate.diff,
      coverage: candidate.coverage,
    }, null, 2));
  } else if (args.candidate) {
    const diff = diffConversationReplayTraces(production, readTrace(args.candidate));
    if (args.out) writePrivateJson(args.out, diff);
    console.log(JSON.stringify(diff, null, 2));
    if (!diff.equal) process.exitCode = 2;
  } else {
    if (args.out) writePrivateJson(args.out, production);
    console.log(JSON.stringify({ mode: "offline-integrity-replay", sessionId: production.chatSessionId, turns: production.turns.length }));
  }
} else {
  throw new Error("Use --session <id> --out <file>, or --input <trace.json> [--capture-candidate-plans --candidate-release <label> --max-provider-calls <count> --out <bundle.json> | (--candidate-release <label> [--candidate-plans <bundle.json>] | --candidate-plans <bundle.json>) --out <trace.json> [--diff-out <diff.json>] | --candidate <trace.json>] [--out <file>].");
}

function readTrace(path: string): ConversationReplayTrace {
  return JSON.parse(readFileSync(resolve(path), "utf8")) as ConversationReplayTrace;
}

function readCandidatePlans(path: string): ConversationCandidatePlanBundle {
  return JSON.parse(readFileSync(resolve(path), "utf8")) as ConversationCandidatePlanBundle;
}

function writePrivateJson(path: string, value: unknown): void {
  const absolutePath = resolve(path);
  mkdirSync(dirname(absolutePath), { recursive: true });
  writeFileSync(absolutePath, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  chmodSync(absolutePath, 0o600);
}

function parseArgs(values: string[]): { session?: string; input?: string; candidate?: string; candidateRelease?: string; candidatePlans?: string; captureCandidatePlans?: boolean; maximumProviderCalls?: string; diffOut?: string; out?: string } {
  const parsed: { session?: string; input?: string; candidate?: string; candidateRelease?: string; candidatePlans?: string; captureCandidatePlans?: boolean; maximumProviderCalls?: string; diffOut?: string; out?: string } = {};
  for (let index = 0; index < values.length; index += 1) {
    const key = values[index];
    if (key === "--capture-candidate-plans") {
      if (parsed.captureCandidatePlans) throw new Error("--capture-candidate-plans may be provided only once.");
      parsed.captureCandidatePlans = true;
      continue;
    }
    if (!["--session", "--input", "--candidate", "--candidate-release", "--candidate-plans", "--max-provider-calls", "--diff-out", "--out"].includes(key ?? "")) throw new Error(`Unknown argument: ${key}`);
    const value = values[index + 1]?.trim();
    if (!value || value.startsWith("--")) throw new Error(`${key} requires a value.`);
    if (key === "--session") parsed.session = value;
    if (key === "--input") parsed.input = value;
    if (key === "--candidate") parsed.candidate = value;
    if (key === "--candidate-release") parsed.candidateRelease = value;
    if (key === "--candidate-plans") parsed.candidatePlans = value;
    if (key === "--max-provider-calls") parsed.maximumProviderCalls = value;
    if (key === "--diff-out") parsed.diffOut = value;
    if (key === "--out") parsed.out = value;
    index += 1;
  }
  if (parsed.session && parsed.input) throw new Error("Choose either --session or --input.");
  if (parsed.candidate && !parsed.input) throw new Error("--candidate requires --input.");
  if (parsed.candidateRelease && !parsed.input) throw new Error("--candidate-release requires --input.");
  if (parsed.candidatePlans && !parsed.input) throw new Error("--candidate-plans requires --input.");
  if (parsed.captureCandidatePlans && !parsed.input) throw new Error("--capture-candidate-plans requires --input.");
  if (parsed.candidate && (parsed.candidateRelease || parsed.candidatePlans)) throw new Error("Choose either --candidate or candidate-runtime re-execution.");
  if (parsed.captureCandidatePlans && (parsed.candidate || parsed.candidatePlans || parsed.diffOut)) {
    throw new Error("Candidate-plan capture cannot be combined with --candidate, --candidate-plans, or --diff-out.");
  }
  if (parsed.maximumProviderCalls && !parsed.captureCandidatePlans) throw new Error("--max-provider-calls requires --capture-candidate-plans.");
  if (parsed.diffOut && !parsed.candidateRelease && !parsed.candidatePlans) throw new Error("--diff-out requires --candidate-release or --candidate-plans.");
  return parsed;
}

function parseMaximumProviderCalls(value: string): number {
  if (!/^[1-9][0-9]*$/.test(value)) throw new Error("--max-provider-calls must be a positive integer.");
  return Number(value);
}
