/**
 * Raised when a PostgreSQL transaction's COMMIT may or may not have been applied: the
 * connection was lost while the commit was in flight, so the server outcome is unknowable
 * locally. Callers must treat this as an unknown outcome and reconcile instead of retrying
 * as a definite failure (a retry could re-run the committed work).
 */
export class TransactionOutcomeUnknownError extends Error {
  constructor(message = "The PostgreSQL transaction outcome is unknown after a connection loss during commit.", options?: { cause?: unknown }) {
    super(message, options);
    this.name = "TransactionOutcomeUnknownError";
  }
}

const CONNECTION_LOSS_CODES = new Set([
  "08000", // connection_exception
  "08001", // sqlclient_unable_to_establish_sqlconnection
  "08003", // connection_does_not_exist
  "08004", // sqlserver_rejected_establishment_of_sqlconnection
  "08006", // connection_failure
  "08007", // transaction_resolution_unknown
  "53300", // too_many_connections
  "57P01", // admin_shutdown
  "57P02", // crash_shutdown
  "57P03", // cannot_connect_now
]);

/**
 * True when the error indicates the PostgreSQL client's connection is broken, so the
 * client must not be returned to the pool for reuse. This covers the server's connection
 * exception SQLSTATE codes, pg's synthetic "Connection terminated" and "not queryable"
 * errors, and Node socket errors (ECONNRESET, EPIPE, ETIMEDOUT, ...).
 */
export function isConnectionLossError(error: unknown): boolean {
  const typed = error as { code?: string; name?: string } | null;
  if (typed?.code && CONNECTION_LOSS_CODES.has(typed.code)) return true;
  if (typed?.name === "ConnectionTerminatedError") return true;
  const message = error instanceof Error ? error.message : String(error);
  return /connection terminated|terminating connection|connection reset|connection refused|not queryable|connection error|ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|socket|network/i.test(message);
}
