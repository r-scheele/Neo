import { isExecutionTraceId } from "./request-correlation";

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
  durationMs?: number;
  traceId?: string;
  requestId?: string;
};

export type ProviderHealthRecord = {
  errorCount: number;
  lastError?: string;
  lastEventAt?: string;
  lastOk?: boolean;
  lastOperation?: string;
  lastStatus?: number;
  lastDurationMs?: number;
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

export function createObservability(input: { enabled?: boolean; write?: (line: string) => void; environment?: string } = {}): Observability {
  const enabled = input.enabled ?? true;
  const write = input.write ?? ((line) => console.info(line));
  const providers = new Map<string, ProviderHealthRecord>();

  function log(event: StructuredLogEvent): void {
    if (!enabled) {
      return;
    }

    try {
      write(JSON.stringify({ timestamp: new Date().toISOString(), level: "info", ...event }));
    } catch {
      // Logs are best effort and never affect request or worker settlement.
    }
  }

  return {
    log,
    providerHealth: () => [...providers.values()].sort((left, right) => left.provider.localeCompare(right.provider)),
    recordHttpRequest: (request) => {
      log({
        event: "http.request",
        durationMs: request.durationMs,
        method: bounded(request.method, HTTP_METHODS),
        path: httpTelemetryRoute(request.path),
        requestId: safeLogRequestId(request.requestId),
        status: request.status,
      });
    },
    recordProviderEvent: (event) => {
      const provider = bounded(event.provider, PROVIDERS);
      const operation = bounded(event.operation, PROVIDER_OPERATIONS);
      const status = safeStatus(event.status);
      const failure = event.ok ? undefined : status === 401 || status === 403 ? "unauthorized"
        : status === 429 ? "throttled" : status && status >= 500 ? "unavailable" : "rejected";
      const durationMs = finiteDuration(event.durationMs);
      const existing = providers.get(provider);
      const next: ProviderHealthRecord = {
        errorCount: existing?.errorCount ?? 0,
        lastError: event.ok ? existing?.lastError : failure,
        lastEventAt: new Date().toISOString(),
        lastOk: event.ok,
        lastOperation: operation,
        lastStatus: status,
        lastDurationMs: durationMs,
        operationCount: (existing?.operationCount ?? 0) + 1,
        provider,
        successCount: existing?.successCount ?? 0,
      };

      if (event.ok) {
        next.successCount += 1;
      } else {
        next.errorCount += 1;
      }

      providers.set(provider, next);
      log({
        event: "provider.event",
        error: event.ok ? undefined : next.lastError,
        ok: event.ok,
        operation,
        provider,
        status,
        durationMs,
        environment: bounded(input.environment, ENVIRONMENTS),
        requestId: safeLogRequestId(event.requestId),
        traceId: isExecutionTraceId(event.traceId) ? event.traceId : undefined,
      });
    },
  };
}

const HTTP_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"] as const;
const HTTP_ROUTES = [
  "/health", "/ready", "/health/queues", "/health/providers", "/admin/operations/queues",
  "/webhooks/whatsapp", "/webhooks/whatsapp/flows", "/webhooks/paystack", "/webhooks/flutterwave", "/webhooks/kwik",
  "/webhooks/sendbox", "/webhooks/payout", "/invalid-path", "/workspace/operations/trace",
] as const;
const PROVIDERS = ["whatsapp", "meta", "paystack", "paystack-payout", "payout", "flutterwave", "kwik", "sendbox"] as const;
const PROVIDER_OPERATIONS = ["webhook.receive", "webhook.verify", "webhook.ingest", "flow.client_error", "flow.endpoint"] as const;
const ENVIRONMENTS = ["local", "test", "staging", "production"] as const;

export function bounded<const T extends string>(value: unknown, values: readonly T[]): T | "other" {
  return values.find((allowed) => allowed === value) ?? "other";
}

export function httpTelemetryRoute(path: string) {
  return bounded(path, HTTP_ROUTES);
}

function safeStatus(status: number | undefined) {
  return Number.isInteger(status) && status! >= 100 && status! <= 599 ? status : undefined;
}

export function finiteDuration(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function safeLogRequestId(value: unknown) {
  return typeof value === "string" && /^req_[0-9a-f-]{36}$/.test(value) ? value : undefined;
}

export const QUEUE_CAPABILITIES = ["messaging", "payment", "logistics", "payout", "schedule", "browser", "procedure", "other"] as const;

export function queueCapability(commandType: string): (typeof QUEUE_CAPABILITIES)[number] {
  switch (commandType) {
    case "whatsapp_send":
    case "neo_application_message":
    case "domain_notification": return "messaging";
    case "payment_initialize":
    case "payment_refund": return "payment";
    case "logistics_quote":
    case "logistics_book": return "logistics";
    case "payout_transfer": return "payout";
    case "neo_scheduled_action": return "schedule";
    case "neo_browser_step": return "browser";
    case "neo_procedure_step": return "procedure";
    default: return "other";
  }
}

export function queueFailureClass(code: string) {
  if (code === "queue.retry_scheduled") return "retryable";
  if (code === "queue.reconciling") return "uncertain";
  return "terminal";
}
