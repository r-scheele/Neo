import { createHmac, randomUUID } from "node:crypto";

import type { AppDatabase } from "../shared/db";
import type { OutboxCommand } from "../shared/durable-queue";
import type { Observability } from "../shared/observability";

type SubmissionScope = { workspaceId: string; submissionId: string };
export type NeoCoreHttpOperation =
  | "registration" | "submission_status" | "submission_write" | "document_upload"
  | "payment_checkout" | "payment_callback" | "document_download" | "application_review" | "application_definition";

export function createNeoCoreTelemetry(observability: Observability, correlationSecret?: string) {
  function submissionTrace(scope?: SubmissionScope) {
    if (!scope || !correlationSecret || correlationSecret.length < 32) return undefined;
    return createHmac("sha256", correlationSecret)
      .update(JSON.stringify(["neo-core-submission-telemetry-v1", scope.workspaceId, scope.submissionId]))
      .digest("hex");
  }

  return {
    request(operation: NeoCoreHttpOperation, startedAt: number) {
      const requestId = `req_${randomUUID()}`;
      let scope: SubmissionScope | undefined;
      return {
        requestId,
        linkSubmission(submission: SubmissionScope) { scope = submission; },
        finish(status: number) {
          observability.log({
            event: "neo_core.operation", operation, requestId, status,
            level: status >= 500 ? "error" : status === 429 ? "warn" : "info",
            traceId: submissionTrace(scope) ?? requestId,
            outcome: status < 400 ? "completed" : status < 500 ? "blocked" : "failed",
            durationMs: Math.max(0, Date.now() - startedAt),
          });
        },
      };
    },
    async scheduledResult(db: AppDatabase, command: OutboxCommand, startedAt: number) {
      // The worker has already persisted the outcome. A telemetry read cannot change it.
      const schedule = await db.queryOne<SubmissionScope & { dueAt: string }>(
        `SELECT workspace_id AS "workspaceId", submission_id AS "submissionId", due_at AS "dueAt"
         FROM neo_scheduled_actions WHERE outbox_id = $1 AND workspace_id = $2`,
        [command.id, command.tenantId],
      ).catch(() => undefined);
      const requestId = `req_${randomUUID()}`;
      observability.log({
        event: "neo_core.operation", operation: "scheduled_action", requestId,
        level: command.status === "dead_letter" ? "error" : command.status === "retry" ? "warn" : "info",
        traceId: submissionTrace(schedule?.submissionId ? schedule : undefined) ?? command.id,
        outcome: command.status, attempt: command.attempts,
        overdueMs: schedule ? Math.max(0, startedAt - Date.parse(schedule.dueAt)) : undefined,
        durationMs: Math.max(0, Date.now() - startedAt),
      });
    },
  };
}
