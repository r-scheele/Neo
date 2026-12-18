export const CONTEXT_COMPACTION_VERSION = "neo-context-compaction-v1";
export const MAX_CONTEXT_HISTORY = 256;
export const MAX_CONTEXT_REQUIRED = 128;
export const DEFAULT_CONTEXT_BUDGET = { maxBytes: 16_384, maxTokens: 8_192 };
const MAX_BUDGET = 65_536;

export type ContextBudget = { maxBytes: number; maxTokens: number };
export type ContextEntry = {
  source: "session" | "goal" | "shadow_goal" | "goal_constraint" | "reference" | "pending_action" | "confirmation" | "message";
  sourceId: string;
  kind: "constraint" | "goal" | "blocker" | "confirmation" | "evidence" | "history";
  code: string;
  value?: number;
  redacted?: true;
};

export type FrozenContext = {
  budget: ContextBudget;
  required: ContextEntry[];
  history: ContextEntry[];
  olderHistoryOmitted: boolean;
};

export class ContextCompactionError extends Error {
  constructor(public readonly code: "invalid_input" | "missing_source" | "required_overflow" | "conflict" | "invalid_journal") {
    super(`Context compaction: ${code}`);
    this.name = "ContextCompactionError";
  }
}

export function contextBudget({ maxBytes, maxTokens }: ContextBudget): ContextBudget {
  if (![maxBytes, maxTokens].every((limit) => Number.isSafeInteger(limit) && limit > 0 && limit <= MAX_BUDGET)) {
    throw new ContextCompactionError("invalid_input");
  }
  return { maxBytes, maxTokens };
}

export function compactFrozenContext({ budget, required, history, olderHistoryOmitted }: FrozenContext) {
  const { maxBytes, maxTokens } = contextBudget(budget);
  if (required.length > MAX_CONTEXT_REQUIRED || history.length > MAX_CONTEXT_HISTORY) {
    throw new ContextCompactionError("required_overflow");
  }

  const summary = { version: CONTEXT_COMPACTION_VERSION, entries: [...required] };
  // UTF-8 byte count is the conservative token bound for byte-based tokenization.
  const limit = Math.min(maxBytes, maxTokens);
  let bytes = Buffer.byteLength(JSON.stringify(summary));
  if (bytes > limit) throw new ContextCompactionError("required_overflow");

  const decisions = required.map((entry) => decision(entry, "required"));
  let dropped = 0;
  for (const entry of history) {
    const size = Buffer.byteLength(JSON.stringify(entry)) + (summary.entries.length ? 1 : 0);
    if (bytes + size > limit) {
      dropped += 1;
      decisions.push(decision(entry, "budget"));
      continue;
    }
    summary.entries.push(entry);
    bytes += size;
    decisions.push(decision(entry, "recent_history"));
  }

  return {
    summary,
    decisions,
    olderHistoryOmitted,
    metrics: {
      summaryBytes: bytes,
      tokenUpperBound: bytes,
      retained: summary.entries.length,
      droppedWithinWindow: dropped,
      redacted: summary.entries.filter((entry) => entry.redacted).length,
      providerCalls: 0,
      providerCostUsd: 0,
    },
  };
}

export type ContextCompaction = ReturnType<typeof compactFrozenContext>;

function decision(entry: ContextEntry, reason: "required" | "recent_history" | "budget") {
  const { source, sourceId, kind, code } = entry;
  return { source, sourceId, kind, code, retained: reason !== "budget", reason, privateFieldsOmitted: entry.redacted === true };
}
