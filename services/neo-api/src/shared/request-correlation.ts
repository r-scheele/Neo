import { randomUUID } from "node:crypto";

export const REQUEST_ID_HEADER = "x-request-id";

// A correlation ID is operational metadata, never caller content. Keep the
// accepted form deliberately narrow so it is safe in logs and durable events.
const SAFE_REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{7,95}$/;

export function safeRequestId(value: unknown): string | undefined {
  return typeof value === "string" && SAFE_REQUEST_ID.test(value) ? value : undefined;
}

export function requestCorrelationId(value: unknown): string {
  return safeRequestId(value) ?? `req_${randomUUID()}`;
}
