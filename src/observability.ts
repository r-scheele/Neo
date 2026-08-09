export type StructuredLogEvent = {
  event: string;
  level?: "info" | "warn" | "error";
  timestamp?: string;
  [key: string]: unknown;
};

export type ProviderEventInput = {
  error?: unknown;
  ok: boolean;
  operation: string;
  provider: string;
  status?: number;
};

export type ProviderHealthRecord = {
  errorCount: number;
  lastError?: string;
  lastEventAt?: string;
  lastOk?: boolean;
  lastOperation?: string;
  lastStatus?: number;
  operationCount: number;
  provider: string;
  successCount: number;
};

export type Observability = {
  log: (event: StructuredLogEvent) => void;
  providerHealth: () => ProviderHealthRecord[];
  recordHttpRequest: (input: { durationMs: number; method: string; path: string; requestId: string; status: number }) => void;
  recordProviderEvent: (input: ProviderEventInput) => void;
};

export function createObservability(input: { enabled?: boolean; write?: (line: string) => void } = {}): Observability {
  const enabled = input.enabled ?? true;
  const write = input.write ?? ((line) => console.info(line));
  const providers = new Map<string, ProviderHealthRecord>();

  function log(event: StructuredLogEvent): void {
    if (!enabled) {
      return;
    }

    write(JSON.stringify({ timestamp: new Date().toISOString(), level: "info", ...event }));
  }

  return {
    log,
    providerHealth: () => [...providers.values()].sort((left, right) => left.provider.localeCompare(right.provider)),
    recordHttpRequest: (request) => {
      log({
        event: "http.request",
        durationMs: request.durationMs,
        method: request.method,
        path: request.path,
        requestId: request.requestId,
        status: request.status,
      });
    },
    recordProviderEvent: (event) => {
      const existing = providers.get(event.provider);
      const next: ProviderHealthRecord = {
        errorCount: existing?.errorCount ?? 0,
        lastError: event.ok ? existing?.lastError : errorMessage(event.error),
        lastEventAt: new Date().toISOString(),
        lastOk: event.ok,
        lastOperation: event.operation,
        lastStatus: event.status,
        operationCount: (existing?.operationCount ?? 0) + 1,
        provider: event.provider,
        successCount: existing?.successCount ?? 0,
      };

      if (event.ok) {
        next.successCount += 1;
      } else {
        next.errorCount += 1;
      }

      providers.set(event.provider, next);
      log({
        event: "provider.event",
        error: event.ok ? undefined : next.lastError,
        ok: event.ok,
        operation: event.operation,
        provider: event.provider,
        status: event.status,
      });
    },
  };
}

function errorMessage(error: unknown): string | undefined {
  if (!error) {
    return undefined;
  }

  return error instanceof Error ? error.message : String(error);
}
