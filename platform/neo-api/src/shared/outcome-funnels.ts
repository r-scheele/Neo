import type { AppDatabase } from "./db";
import type { PlatformLifecycleOutcome, PlatformLifecycleStage } from "./platform/domain-observability";

export const OUTCOME_FUNNEL_REPORT_VERSION = "neo-outcome-funnel-v1" as const;

export type OutcomeLifecycleObservation = {
  traceId: string;
  sessionId?: string;
  stage: PlatformLifecycleStage;
  outcome: PlatformLifecycleOutcome;
  code?: string;
  occurredAt: string;
  metadata: Record<string, unknown>;
};

export type OutcomeTrace = {
  traceId: string;
  sessionId?: string;
  scenarioId?: string;
  requested: boolean;
  validated: boolean;
  executed: boolean;
  userVisible: boolean;
  outcome: "completed" | "blocked" | "failed" | "abandoned" | "incomplete";
  firstFailureLayer?: PlatformLifecycleStage;
  turnsToOutcome?: number;
  finalState?: string;
};

type AnonymousConversationStage = "plan" | "policy" | "tool" | "response";

export type OutcomeFunnelReport = {
  version: typeof OUTCOME_FUNNEL_REPORT_VERSION;
  from: string;
  to: string;
  traceCount: number;
  completed: number;
  blocked: number;
  failed: number;
  abandoned: number;
  invisibleFailures: number;
  recoveryAttempts: number;
  recoverySuccesses: number;
  recoverySuccessRate?: number;
  averageTurnsToOutcome?: number;
  supportHandoffs: number;
  noResultRecoveries: number;
  contractViolations: number;
  anonymousStageTotals: Partial<Record<AnonymousConversationStage, number>>;
  scenarioResults: Array<{ scenarioId: string; completed: number; blocked: number; failed: number; abandoned: number }>;
  traces: OutcomeTrace[];
};

export type OutcomeReleaseThresholds = {
  minimumCompletionRate: number;
  minimumRecoverySuccessRate: number;
  maximumInvisibleFailures: number;
  maximumContractViolations: number;
};

export type OutcomeReleaseEvaluation = {
  pass: boolean;
  reasons: string[];
};

export async function loadOutcomeFunnelReport(
  db: AppDatabase,
  input: { from: string; to: string; now?: string; abandonmentAfterMs?: number },
): Promise<OutcomeFunnelReport> {
  const rows = await db.query<{
    trace_id: string;
    session_id: string | null;
    stage: PlatformLifecycleStage;
    outcome: PlatformLifecycleOutcome;
    code: string | null;
    metadata_json: string;
    occurred_at: string;
  }>(
    `SELECT trace_id, session_id, stage, outcome, code, metadata_json, occurred_at
     FROM platform_lifecycle_events
     WHERE domain = 'commerce' AND occurred_at >= $1 AND occurred_at < $2
       AND code IN (
         'conversation.requested', 'conversation.validated', 'conversation.executed',
         'conversation.user_visible', 'conversation.user_visible_missing', 'conversation.failed'
       )
     ORDER BY occurred_at, id`,
    [input.from, input.to],
  );
  return buildOutcomeFunnelReport(rows.map((row) => ({
    traceId: row.trace_id,
    ...(row.session_id ? { sessionId: row.session_id } : {}),
    stage: row.stage,
    outcome: row.outcome,
    ...(row.code ? { code: row.code } : {}),
    occurredAt: row.occurred_at,
    metadata: parseMetadata(row.metadata_json),
  })), input);
}

export function buildOutcomeFunnelReport(
  observations: readonly OutcomeLifecycleObservation[],
  input: { from: string; to: string; now?: string; abandonmentAfterMs?: number },
): OutcomeFunnelReport {
  const now = input.now ?? new Date().toISOString();
  const abandonmentAfterMs = input.abandonmentAfterMs ?? 30 * 60_000;
  if (!Number.isFinite(Date.parse(input.from)) || !Number.isFinite(Date.parse(input.to))
    || !Number.isFinite(Date.parse(now)) || input.from >= input.to
    || !Number.isFinite(abandonmentAfterMs) || abandonmentAfterMs < 0) {
    throw new Error("Outcome funnel requires valid report and abandonment windows.");
  }
  const grouped = new Map<string, OutcomeLifecycleObservation[]>();
  const anonymousStageTotals: OutcomeFunnelReport["anonymousStageTotals"] = {};
  for (const observation of observations) {
    // Erasure gives each retained row an independent ID, never a shared journey ID.
    if (observation.traceId.startsWith("erased:")) {
      const stage = observation.stage;
      if (stage === "plan" || stage === "policy" || stage === "tool" || stage === "response") {
        anonymousStageTotals[stage] = (anonymousStageTotals[stage] ?? 0) + 1;
      }
      continue;
    }
    const list = grouped.get(observation.traceId) ?? [];
    list.push(observation);
    grouped.set(observation.traceId, list);
  }
  const traces: OutcomeTrace[] = [...grouped.entries()].map(([traceId, unordered]) => {
    const events = [...unordered].sort((left, right) => left.occurredAt.localeCompare(right.occurredAt));
    const response = [...events].reverse().find((event) =>
      event.code === "conversation.user_visible"
      || event.code === "conversation.user_visible_missing"
      || event.code === "conversation.failed",
    );
    const requestedAt = events.find((event) => event.code === "conversation.requested")?.occurredAt;
    const abandoned = Boolean(requestedAt && !response && Date.parse(now) - Date.parse(requestedAt) >= abandonmentAfterMs);
    const outcome: OutcomeTrace["outcome"] = response?.outcome === "completed"
      ? "completed"
      : response?.outcome === "blocked"
        ? "blocked"
        : response?.outcome === "failed"
          ? "failed"
          : abandoned
            ? "abandoned"
            : "incomplete";
    const firstFailure = events.find((event) => event.outcome === "failed" || event.outcome === "blocked");
    const scenarioId = events.map((event) => text(event.metadata.scenarioId)).find(Boolean);
    const sessionId = events.map((event) => event.sessionId).find(Boolean);
    const finalState = [...events].reverse().map((event) => text(event.metadata.state)).find(Boolean);
    return {
      traceId,
      ...(sessionId ? { sessionId } : {}),
      ...(scenarioId ? { scenarioId } : {}),
      requested: events.some((event) => event.code === "conversation.requested"),
      validated: events.some((event) => event.code === "conversation.validated" && event.outcome === "completed"),
      executed: events.some((event) => event.code === "conversation.executed" && event.outcome === "completed"),
      userVisible: response?.code === "conversation.user_visible" && response.outcome === "completed",
      outcome,
      ...(firstFailure ? { firstFailureLayer: firstFailure.stage } : {}),
      ...(finalState ? { finalState } : {}),
    };
  });

  const sessionTraces = new Map<string, OutcomeTrace[]>();
  for (const trace of traces) {
    if (!trace.sessionId) continue;
    const list = sessionTraces.get(trace.sessionId) ?? [];
    list.push(trace);
    sessionTraces.set(trace.sessionId, list);
  }
  let recoveryAttempts = 0;
  let recoverySuccesses = 0;
  let noResultRecoveries = 0;
  const turns: number[] = [];
  for (const session of sessionTraces.values()) {
    let unresolvedFailure = false;
    let turnCount = 0;
    let sawNoResult = false;
    for (const trace of session) {
      turnCount += 1;
      if (trace.outcome === "blocked" || trace.outcome === "failed" || trace.outcome === "abandoned") {
        if (!unresolvedFailure) recoveryAttempts += 1;
        unresolvedFailure = true;
      }
      if (trace.finalState && /no[_-]?(?:stock|result)/i.test(trace.finalState)) sawNoResult = true;
      if (trace.outcome === "completed") {
        trace.turnsToOutcome = turnCount;
        turns.push(turnCount);
        if (unresolvedFailure) {
          recoverySuccesses += 1;
          unresolvedFailure = false;
        }
        if (sawNoResult && trace.finalState && !/no[_-]?(?:stock|result)/i.test(trace.finalState)) {
          noResultRecoveries += 1;
          sawNoResult = false;
        }
        turnCount = 0;
      }
    }
  }
  const contractViolations = traces.filter((trace) =>
    (trace.executed && !trace.validated)
    || (trace.userVisible && (!trace.requested || !trace.validated))
    || (trace.outcome === "completed" && !trace.userVisible),
  ).length;
  const scenarioMap = new Map<string, { scenarioId: string; completed: number; blocked: number; failed: number; abandoned: number }>();
  for (const trace of traces) {
    if (!trace.scenarioId) continue;
    const row = scenarioMap.get(trace.scenarioId) ?? { scenarioId: trace.scenarioId, completed: 0, blocked: 0, failed: 0, abandoned: 0 };
    if (trace.outcome === "completed") row.completed += 1;
    if (trace.outcome === "blocked") row.blocked += 1;
    if (trace.outcome === "failed") row.failed += 1;
    if (trace.outcome === "abandoned") row.abandoned += 1;
    scenarioMap.set(trace.scenarioId, row);
  }
  return {
    version: OUTCOME_FUNNEL_REPORT_VERSION,
    from: input.from,
    to: input.to,
    traceCount: traces.length,
    completed: traces.filter((trace) => trace.outcome === "completed").length,
    blocked: traces.filter((trace) => trace.outcome === "blocked").length,
    failed: traces.filter((trace) => trace.outcome === "failed").length,
    abandoned: traces.filter((trace) => trace.outcome === "abandoned").length,
    invisibleFailures: traces.filter((trace) =>
      (trace.outcome === "failed" || trace.outcome === "blocked" || trace.outcome === "abandoned") && !trace.userVisible,
    ).length,
    recoveryAttempts,
    recoverySuccesses,
    ...(recoveryAttempts > 0 ? { recoverySuccessRate: recoverySuccesses / recoveryAttempts } : {}),
    ...(turns.length > 0 ? { averageTurnsToOutcome: turns.reduce((sum, value) => sum + value, 0) / turns.length } : {}),
    supportHandoffs: traces.filter((trace) => /support/i.test(trace.finalState ?? "")).length,
    noResultRecoveries,
    contractViolations,
    anonymousStageTotals,
    scenarioResults: [...scenarioMap.values()].sort((left, right) => left.scenarioId.localeCompare(right.scenarioId)),
    traces,
  };
}

export function evaluateOutcomeReleaseThresholds(
  report: OutcomeFunnelReport,
  thresholds: OutcomeReleaseThresholds,
): OutcomeReleaseEvaluation {
  const terminal = report.completed + report.blocked + report.failed + report.abandoned;
  const completionRate = terminal > 0 ? report.completed / terminal : 0;
  const recoveryRate = report.recoverySuccessRate ?? (report.recoveryAttempts === 0 ? 1 : 0);
  const reasons: string[] = [];
  if (completionRate < thresholds.minimumCompletionRate) reasons.push("completion_rate_below_threshold");
  if (recoveryRate < thresholds.minimumRecoverySuccessRate) reasons.push("recovery_rate_below_threshold");
  if (report.invisibleFailures > thresholds.maximumInvisibleFailures) reasons.push("invisible_failures_above_threshold");
  if (report.contractViolations > thresholds.maximumContractViolations) reasons.push("contract_violations_above_threshold");
  return { pass: reasons.length === 0, reasons };
}

function parseMetadata(value: string): Record<string, unknown> {
  const parsed = JSON.parse(value) as unknown;
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}
