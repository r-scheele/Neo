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

/** Raised when a query was abandoned because it exceeded its client-side time budget. */
export class PostgresQueryTimeoutError extends Error {
  constructor(message = "The PostgreSQL query exceeded its time budget.") {
    super(message);
    this.name = "PostgresQueryTimeoutError";
  }
}

const databaseErrors = new WeakSet<Error>();

/** Records that an error came from the database, not from a provider. */
export function databaseError<T extends Error>(error: T): T {
  databaseErrors.add(error);
  return error;
}

/**
 * A database error says nothing about whether a provider was already called, so it must never
 * be classified as a retryable send failure.
 */
export function isDatabaseError(error: unknown): boolean {
  return error instanceof TransactionOutcomeUnknownError || error instanceof Error && databaseErrors.has(error);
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
 * Connection-loss messages. Deliberately narrow: an ordinary SQL error that happens to mention
 * "socket" or "network" (for example `column "socket_id" does not exist` or a constraint named
 * `network_fk`) must not be misclassified as a broken connection.
 */
const CONNECTION_LOSS_MESSAGE = /connection terminated|terminating connection|connection reset|connection refused|not queryable|connection error|socket hang up|network is unreachable|ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT/i;

/**
 * True when the error indicates the PostgreSQL client's connection is broken, so the
 * client must not be returned to the pool for reuse. This covers the server's connection
 * exception SQLSTATE codes, pg's synthetic "Connection terminated" and "not queryable"
 * errors, a client-side query time budget, and Node socket errors (ECONNRESET, EPIPE, ...).
 */
export function isConnectionLossError(error: unknown): boolean {
  const typed = error as { code?: string; name?: string } | null;
  if (typed?.code && CONNECTION_LOSS_CODES.has(typed.code)) return true;
  if (typed?.name === "ConnectionTerminatedError" || typed?.name === "PostgresQueryTimeoutError") return true;
  const message = error instanceof Error ? error.message : String(error);
  return CONNECTION_LOSS_MESSAGE.test(message);
}

/**
 * True when a failed COMMIT leaves the transaction outcome genuinely unknowable. This is the
 * narrow companion to {@link isConnectionLossError} used by the transaction wrapper: a commit
 * that pg already knew could not be sent (the client reports the connection is "not queryable")
 * is a definite rollback, not an unknown outcome, and must retry rather than reconcile.
 */
export function isCommitOutcomeUnknown(error: unknown): boolean {
  if (error instanceof Error && /not queryable/i.test(error.message)) return false;
  return isConnectionLossError(error);
}
