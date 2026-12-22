import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

export const REQUEST_ID_HEADER = "x-request-id";

export function requestCorrelationId(): string {
  return `req_${randomUUID()}`;
}

// A request can be acknowledged more than once. The queue owns the execution ID.
const EXECUTION_TRACE_ID = /^trace_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function newExecutionTraceId(): string {
  return `trace_${randomUUID()}`;
}

export function isExecutionTraceId(value: unknown): value is string {
  return typeof value === "string" && EXECUTION_TRACE_ID.test(value);
}

const executionTrace = new AsyncLocalStorage<{ tenantId: string; traceId: string }>();

export function withExecutionTrace<T>(source: { tenantId: string; traceId: string }, run: () => T): T {
  return executionTrace.run({ tenantId: source.tenantId, traceId: source.traceId }, run);
}

export function queuedExecutionTraceId(tenantId: string, supplied?: string): string {
  const active = executionTrace.getStore();
  if (active) {
    return active.tenantId === tenantId && isExecutionTraceId(active.traceId) ? active.traceId : newExecutionTraceId();
  }
  return isExecutionTraceId(supplied) ? supplied : newExecutionTraceId();
}
