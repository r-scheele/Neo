import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

import type { AppDatabase } from "./db";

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

const executionTrace = new AsyncLocalStorage<{ kind: "inbox" | "outbox"; tenantId: string; id: string; traceId: string }>();

export function withExecutionTrace<T>(
  kind: "inbox" | "outbox", source: { tenantId: string; id: string; traceId: string }, run: () => T,
): T {
  return executionTrace.run({ kind, tenantId: source.tenantId, id: source.id, traceId: source.traceId }, run);
}

export function currentInboxExecutionTrace(tenantId: string, id: string) {
  const source = executionTrace.getStore();
  return source?.kind === "inbox" && source.tenantId === tenantId && source.id === id ? source.traceId : undefined;
}

export function currentOutboxExecutionId() {
  const source = executionTrace.getStore();
  return source?.kind === "outbox" ? source.id : undefined;
}

export function storedExecutionTraceId(traceId: string, rowId: string): string {
  return traceId || `trace_${rowId}`;
}

/** The trace of the event or command being handled, for work it queues in the same tenant. */
export async function parentExecutionTraceId(db: AppDatabase, tenantId: string): Promise<string | undefined> {
  const parent = executionTrace.getStore();
  if (!parent || parent.tenantId !== tenantId) return undefined;
  const table = parent.kind === "inbox" ? "inbox_events" : "outbox_commands";
  const stored = await db.queryOne<{ trace_id: string }>(
    `SELECT trace_id FROM ${table} WHERE id = $1 AND tenant_id = $2
      AND privacy_erased_at IS NULL AND trace_id <> '[erased]'`, [parent.id, tenantId],
  );
  return stored && storedExecutionTraceId(stored.trace_id, parent.id);
}

export async function queuedExecutionTraceId(db: AppDatabase, tenantId: string): Promise<string> {
  return await parentExecutionTraceId(db, tenantId) ?? newExecutionTraceId();
}
