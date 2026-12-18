import { createHmac, randomUUID } from "node:crypto";

import type { AppDatabase } from "../shared/db";
import type { OutboxCommand } from "../shared/durable-queue";
import type { Observability } from "../shared/observability";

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
      const requestId = `req_${randomUUID()}`;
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

function errorMetadata(error: unknown) {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  if (typeof code === "string" && error instanceof Error && "syscall" in error && typeof error.syscall === "string") {
    return { errorClass: "SystemError", errorCode: /^E[A-Z0-9]{1,47}$/.test(code) ? code : "internal_error" };
  }
  // PostgreSQL worker errors cross the message boundary as plain Error objects.
  if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) {
    return { errorClass: "DatabaseError", errorCode: code };
  }
  const name = error instanceof Error ? error.constructor.name : "";
  const errorClass = /^[A-Za-z][A-Za-z0-9]{0,47}$/.test(name) ? name : "Error";
  const errorCode = typeof code === "string" && /^Neo[A-Z][A-Za-z0-9]*Error$/.test(errorClass) && /^[a-z][a-z0-9_]{0,47}$/.test(code)
    ? code : "internal_error";
  return { errorClass, errorCode };
}
