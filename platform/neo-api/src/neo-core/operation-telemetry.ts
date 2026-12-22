import { createHmac } from "node:crypto";

import type { AppDatabase } from "../shared/db";
import type { OutboxCommand } from "../shared/durable-queue";
import type { Observability } from "../shared/observability";
import { isExecutionTraceId, requestCorrelationId } from "../shared/request-correlation";
import { readQueueTrace } from "../shared/queue-observability";
import { resolveNeoCoreTenantContext } from "./tenant-isolation";

export async function readWorkspaceOperationTrace(db: AppDatabase, input: {
  actorUserId: string; workspaceId: string; traceId: string;
}) {
  const { actorUserId, workspaceId, traceId } = input;
  if (!isExecutionTraceId(traceId)) return undefined;
  const context = await resolveNeoCoreTenantContext(db, {
    actorUserId, workspaceId, permission: "workspace.view_audit", scope: { type: "workspace", ref: workspaceId },
  });
  return await readQueueTrace(db, context.tenantId, traceId);
}

type SubmissionScope = { workspaceId: string; submissionId: string };
export type NeoCoreHttpOperation =
  | "registration" | "submission_status" | "submission_write" | "document_upload"
  | "payment_checkout" | "payment_callback" | "document_download" | "application_review" | "application_definition"
  | "profile_memory" | "booking";

export function createNeoCoreTelemetry(observability: Observability, correlationSecret?: string) {
  function submissionTrace(scope?: SubmissionScope) {
    if (!scope || !correlationSecret || correlationSecret.length < 32) return undefined;
    return createHmac("sha256", correlationSecret)
      .update(JSON.stringify(["neo-core-submission-telemetry-v1", scope.workspaceId, scope.submissionId]))
      .digest("hex");
  }

  return {
    request(operation: NeoCoreHttpOperation, startedAt: number) {
      const requestId = requestCorrelationId();
      let scope: SubmissionScope | undefined;
      let failure: unknown;
      return {
        requestId,
        linkSubmission(submission: SubmissionScope) { scope = submission; },
        recordFailure(error: unknown) { failure = error; },
        finish(status: number) {
          observability.log({
            event: "neo_core.operation", operation, requestId, status,
            level: status >= 500 ? "error" : status === 429 ? "warn" : "info",
            traceId: submissionTrace(scope) ?? requestId,
            outcome: status < 400 ? "completed" : status < 500 ? "blocked" : "failed",
            durationMs: Math.max(0, Date.now() - startedAt),
            ...(status >= 500 && errorMetadata(failure)),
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
      const requestId = requestCorrelationId();
      observability.log({
        event: "neo_core.operation", operation: "scheduled_action", requestId,
        level: command.status === "dead_letter" ? "error" : command.status === "retry" ? "warn" : "info",
        traceId: submissionTrace(schedule?.submissionId ? schedule : undefined) ?? requestId,
        executionTraceId: isExecutionTraceId(command.traceId) ? command.traceId : undefined,
        outcome: command.status, attempt: command.attempts,
        overdueMs: schedule ? Math.max(0, startedAt - Date.parse(schedule.dueAt)) : undefined,
        durationMs: Math.max(0, Date.now() - startedAt),
      });
    },
  };
}

function errorMetadata(error: unknown) {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  if (matches(code, ["EPIPE", "ECONNRESET", "ETIMEDOUT", "ECONNREFUSED", "EAI_AGAIN"])) {
    return { errorClass: "SystemError", errorCode: code };
  }
  if (matches(code, ["42P01", "P0001", "40001", "40P01", "23505", "23503", "57014", "53200"])) {
    return { errorClass: "DatabaseError", errorCode: code };
  }
  return { errorClass: "Error", errorCode: "internal_error" };
}

function matches(code: unknown, known: readonly string[]): code is string {
  return typeof code === "string" && known.includes(code);
}
