import { randomUUID } from "node:crypto";

import { conversationFailureLayerClusters } from "./conversation-review";
import type { AppDatabase } from "./db";

export type ConversationQualitySignal =
  | "conversation_loops"
  | "stale_constraints"
  | "no_result_recovery_failures"
  | "user_corrections"
  | "tool_provider_errors"
  | "handoff_sla_overdue"
  | "support_escalation_eligible";

export type ConversationQualityThresholds = Record<ConversationQualitySignal, number>;

export type ConversationQualityAlert = {
  signal: ConversationQualitySignal;
  severity: "warning" | "critical";
  status: "open" | "resolved";
  threshold: number;
  observed: number;
  firstTriggeredAt: string;
  lastTriggeredAt: string;
  resolvedAt?: string;
};

export type ConversationQualityDashboard = {
  generatedAt: string;
  windowStartedAt: string;
  windowHours: number;
  signals: Record<ConversationQualitySignal, number>;
  grading: {
    queued: number;
    failed: number;
    reviewed: number;
    approvedRegressionIntake: number;
  };
  failureLayers: Awaited<ReturnType<typeof conversationFailureLayerClusters>>;
  alerts: ConversationQualityAlert[];
};

export const DEFAULT_CONVERSATION_QUALITY_THRESHOLDS: ConversationQualityThresholds = {
  conversation_loops: 3,
  stale_constraints: 3,
  no_result_recovery_failures: 2,
  user_corrections: 5,
  tool_provider_errors: 3,
  handoff_sla_overdue: 1,
  support_escalation_eligible: 1,
};

export async function conversationQualityDashboard(
  db: AppDatabase,
  options: { now?: Date; windowHours?: number } = {},
): Promise<ConversationQualityDashboard> {
  const now = options.now ?? new Date();
  const windowHours = boundedInteger(options.windowHours ?? 24, 1, 24 * 30, "quality dashboard window hours");
  const generatedAt = now.toISOString();
  const windowStartedAt = new Date(now.getTime() - windowHours * 60 * 60 * 1_000).toISOString();
  const [failureCounts, noResult, processingErrors, overdue, grading, intake, escalation, failureLayers, alerts] = await Promise.all([
    db.query<{ category: string; count: number }>(
      `SELECT category, COUNT(*) AS count FROM conversation_failures
       WHERE created_at >= $1 GROUP BY category`,
      [windowStartedAt],
    ),
    db.queryOne<{ count: number }>(
      `SELECT COUNT(*) AS count FROM conversation_decisions
       WHERE created_at >= $1
         AND (response_composition_json LIKE '%"purpose":"catalogue_no_results"%'
           OR response_composition_json LIKE '%"purpose":"group_deal_no_results"%')
         AND (failure_flags_json LIKE '%"repetition"%' OR failure_flags_json LIKE '%"conversation_loop"%')`,
      [windowStartedAt],
    ),
    db.queryOne<{ count: number }>(
      `SELECT COUNT(*) AS count FROM conversation_processing_failures
       WHERE created_at >= $1 AND resolved_at IS NULL`,
      [windowStartedAt],
    ),
    db.queryOne<{ count: number }>(
      `SELECT COUNT(*) AS count FROM support_cases
       WHERE status IN ('open', 'assigned') AND sla_due_at <= $1`,
      [generatedAt],
    ),
    db.query<{ status: string; count: number }>(
      `SELECT status, COUNT(*) AS count FROM conversation_grading_jobs GROUP BY status`,
    ),
    db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM conversation_regression_intake WHERE status = 'approved_for_fixture'"),
    db.queryOne<{ count: number }>(
      `SELECT COUNT(*) AS count FROM conversation_grading_jobs
       WHERE risk_tier = 'high'
         AND status IN ('queued', 'failed')
         AND (selection_reasons_json LIKE '%"repeated_failure"%'
           OR selection_reasons_json LIKE '%"low_confidence_consequential"%'
           OR selection_reasons_json LIKE '%"support_escalation"%')`,
    ),
    conversationFailureLayerClusters(db),
    qualityAlerts(db),
  ]);
  const failureMap = new Map(failureCounts.map((row) => [row.category, Number(row.count)]));
  const gradingMap = new Map(grading.map((row) => [row.status, Number(row.count)]));
  return {
    generatedAt,
    windowStartedAt,
    windowHours,
    signals: {
      conversation_loops: (failureMap.get("conversation_loop") ?? 0) + (failureMap.get("repetition") ?? 0),
      stale_constraints: failureMap.get("state_loss") ?? 0,
      no_result_recovery_failures: Number(noResult?.count ?? 0),
      user_corrections: failureMap.get("user_correction") ?? 0,
      tool_provider_errors: (failureMap.get("tool_error") ?? 0) + Number(processingErrors?.count ?? 0),
      handoff_sla_overdue: Number(overdue?.count ?? 0),
      support_escalation_eligible: Number(escalation?.count ?? 0),
    },
    grading: {
      queued: gradingMap.get("queued") ?? 0,
      failed: gradingMap.get("failed") ?? 0,
      reviewed: gradingMap.get("reviewed") ?? 0,
      approvedRegressionIntake: Number(intake?.count ?? 0),
    },
    failureLayers,
    alerts,
  };
}

export async function evaluateConversationQualityAlerts(
  db: AppDatabase,
  options: { now?: Date; windowHours?: number; thresholds?: Partial<ConversationQualityThresholds> } = {},
): Promise<ConversationQualityDashboard> {
  const now = options.now ?? new Date();
  const dashboard = await conversationQualityDashboard(db, { now, windowHours: options.windowHours });
  const thresholds = { ...DEFAULT_CONVERSATION_QUALITY_THRESHOLDS, ...options.thresholds };
  for (const [signal, observed] of Object.entries(dashboard.signals) as Array<[ConversationQualitySignal, number]>) {
    const threshold = boundedInteger(thresholds[signal], 1, 1_000_000, `${signal} alert threshold`);
    const key = `conversation-quality:${signal}`;
    if (observed >= threshold) {
      await db.execute(
        `INSERT INTO conversation_quality_alerts (
           id, alert_key, signal, severity, status, threshold_value, observed_value,
           window_started_at, window_ended_at, details_json, first_triggered_at, last_triggered_at, resolved_at
         ) VALUES ($1, $2, $3, $4, 'open', $5, $6, $7, $8, $9, $10, $11, NULL)
         ON CONFLICT(alert_key) DO UPDATE SET
           severity = excluded.severity, status = 'open', threshold_value = excluded.threshold_value,
           observed_value = excluded.observed_value, window_started_at = excluded.window_started_at,
           window_ended_at = excluded.window_ended_at, details_json = excluded.details_json,
           last_triggered_at = excluded.last_triggered_at, resolved_at = NULL`,
        [randomUUID(), key, signal, alertSeverity(signal), threshold, observed, dashboard.windowStartedAt, dashboard.generatedAt,
          JSON.stringify({ signal, observed, threshold, windowHours: dashboard.windowHours }), now.toISOString(), now.toISOString()],
      );
    } else {
      await db.execute(
        `UPDATE conversation_quality_alerts
         SET status = 'resolved', observed_value = $1, threshold_value = $2, window_started_at = $3,
             window_ended_at = $4, details_json = $5, resolved_at = $6
         WHERE alert_key = $7 AND status = 'open'`,
        [observed, threshold, dashboard.windowStartedAt, dashboard.generatedAt,
          JSON.stringify({ signal, observed, threshold, windowHours: dashboard.windowHours }), now.toISOString(), key],
      );
    }
  }
  return await conversationQualityDashboard(db, { now, windowHours: dashboard.windowHours });
}

async function qualityAlerts(db: AppDatabase): Promise<ConversationQualityAlert[]> {
  const rows = await db.query<{
    signal: ConversationQualitySignal;
    severity: "warning" | "critical";
    status: "open" | "resolved";
    threshold_value: number;
    observed_value: number;
    first_triggered_at: string;
    last_triggered_at: string;
    resolved_at: string | null;
  }>(
    `SELECT signal, severity, status, threshold_value, observed_value, first_triggered_at, last_triggered_at, resolved_at
     FROM conversation_quality_alerts
     ORDER BY CASE status WHEN 'open' THEN 0 ELSE 1 END,
              CASE severity WHEN 'critical' THEN 0 ELSE 1 END, last_triggered_at DESC, signal ASC`,
  );
  return rows.map((row) => ({
    signal: row.signal,
    severity: row.severity,
    status: row.status,
    threshold: Number(row.threshold_value),
    observed: Number(row.observed_value),
    firstTriggeredAt: row.first_triggered_at,
    lastTriggeredAt: row.last_triggered_at,
    ...(row.resolved_at ? { resolvedAt: row.resolved_at } : {}),
  }));
}

function alertSeverity(signal: ConversationQualitySignal): "warning" | "critical" {
  return signal === "handoff_sla_overdue" || signal === "support_escalation_eligible" || signal === "tool_provider_errors" ? "critical" : "warning";
}

function boundedInteger(value: number, minimum: number, maximum: number, label: string): number {
  if (!Number.isInteger(value) || value < minimum || value > maximum) throw new Error(`${label} must be an integer from ${minimum} to ${maximum}.`);
  return value;
}
