import { createHmac } from "node:crypto";

import type { AppDatabase } from "../shared/db";
import type { Observability } from "../shared/observability";
import { isExecutionTraceId, requestCorrelationId } from "../shared/request-correlation";
import { readQueueTrace, validQueueTraceLookup } from "../shared/queue-observability";
import { resolveNeoCoreTenantContext } from "./tenant-isolation";

export async function readWorkspaceOperationTrace(db: AppDatabase, input: {
  actorUserId: string; workspaceId: string; traceId: string;
}) {
  const { actorUserId, workspaceId, traceId } = input;
  if (!validQueueTraceLookup(traceId)) return undefined;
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
      let rateLimitRule: string | undefined;
      return {
        requestId,
        linkSubmission(submission: SubmissionScope) { scope = submission; },
        recordFailure(error: unknown) { failure = error; },
        recordRateLimit(rule: string) { rateLimitRule = rule; },
        finish(status: number) {
          observability.log({
            event: "neo_core.operation", operation, requestId, status,
            level: status >= 500 ? "error" : status === 429 ? "warn" : "info",
            traceId: submissionTrace(scope) ?? requestId,
            outcome: status < 400 ? "completed" : status < 500 ? "blocked" : "failed",
            durationMs: Math.max(0, Date.now() - startedAt),
            ...(status >= 500 && operationErrorMetadata(failure)),
            ...(status === 429 && rateLimitRule ? { rule: rateLimitRule } : {}),
          });
        },
      };
    },
    scheduledResult(input: {
      executionTraceId: string; scope?: SubmissionScope; dueAt?: string; startedAt: number; status: string; attempt: number;
    }) {
      const requestId = requestCorrelationId();
      observability.log({
        event: "neo_core.operation", operation: "scheduled_action", requestId,
        traceId: submissionTrace(input.scope) ?? requestId,
        executionTraceId: isExecutionTraceId(input.executionTraceId) ? input.executionTraceId : undefined,
        outcome: input.status, attempt: input.attempt,
        overdueMs: input.dueAt ? Math.max(0, input.startedAt - Date.parse(input.dueAt)) : undefined,
        durationMs: Math.max(0, Date.now() - input.startedAt),
      });
    },
  };
}

export function operationErrorMetadata(error: unknown) {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  if (matches(code, ["EPIPE", "ECONNRESET", "ETIMEDOUT", "ECONNREFUSED", "EAI_AGAIN"])) {
    return { errorClass: "SystemError", errorCode: code };
  }
  if (matches(code, ["42P01", "P0001", "40001", "40P01", "23505", "23503", "57014", "53200"])) {
    return { errorClass: "DatabaseError", errorCode: code };
  }
  if (error instanceof Error && error.constructor.name.startsWith("Neo") && matches(code, [
    "invalid_input", "not_found", "forbidden", "conflict", "unavailable", "blocked", "invalid_signature",
    "invalid_token", "invalid_transition", "integrity_error", "tenant_mismatch", "workspace_inactive",
    "instance_closed", "capacity_full", "participant_limit", "payment_mismatch", "invalid_payload",
    "stale_preview", "incompatible_change", "confirmation_required", "invalid_mapping", "retired",
  ])) return { errorClass: "NeoError", errorCode: code };
  return { errorClass: error instanceof TypeError ? "TypeError" : "Error", errorCode: "internal_error" };
}

function matches(code: unknown, known: readonly string[]): code is string {
  return typeof code === "string" && known.includes(code);
}
