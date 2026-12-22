import { AsyncLocalStorage } from "node:async_hooks";
import { currentInboxExecutionTrace } from "../request-correlation";
import { createHash, randomUUID } from "node:crypto";

import type { AppDatabase } from "../db";
import type { VersionedContractId } from "./domain-tools";

export const DOMAIN_TELEMETRY_REGISTRATION_SCHEMA_VERSION = "neo-domain-telemetry-registration-v1" as const;
export const DOMAIN_EVALUATION_REGISTRATION_SCHEMA_VERSION = "neo-domain-evaluation-registration-v1" as const;
export const PLATFORM_LIFECYCLE_EVENT_VERSION = "neo-platform-lifecycle-event-v1" as const;
export const PLATFORM_LIFECYCLE_METADATA_VERSION = "neo-platform-lifecycle-metadata-v1" as const;

export type PlatformLifecycleStage = "plan" | "goal" | "policy" | "read" | "tool" | "action" | "transition" | "response" | "persistence" | "replay" | "queue" | "provider";
export type PlatformLifecycleOutcome = "started" | "completed" | "blocked" | "failed";

export type PlatformLifecycleEvent = {
  version: typeof PLATFORM_LIFECYCLE_EVENT_VERSION;
  eventKey?: string;
  traceId: string;
  tenantId: string;
  domain: string;
  stage: PlatformLifecycleStage;
  outcome: PlatformLifecycleOutcome;
  occurredAt: string;
  durationMs?: number;
  actorId?: string;
  sessionId?: string;
  executionId?: string;
  code?: string;
  sourceType?: string;
  sourceId?: string;
  provider?: string;
  metadata?: Record<string, unknown>;
};

export type PlatformLifecycleRecorder = {
  record(input: {
    eventKey: string;
    stage: PlatformLifecycleStage;
    outcome: PlatformLifecycleOutcome;
    occurredAt: string;
    durationMs?: number;
    code?: string;
    metadata?: Record<string, unknown>;
  }): Promise<PlatformLifecycleEvent>;
};

export type PlatformLifecycleRecorderBinding = {
  traceId: string;
  tenantId: string;
  domain: string;
  sourceType: string;
  sourceId: string;
  actorId?: string;
  sessionId?: string;
  executionId?: string;
  provider?: string;
};

export type DomainTelemetryRegistration<TDomain extends string, TMetric extends string> = {
  schemaVersion: typeof DOMAIN_TELEMETRY_REGISTRATION_SCHEMA_VERSION;
  domain: TDomain;
  telemetryVersion: VersionedContractId;
  metrics: readonly TMetric[];
  metricFor(event: PlatformLifecycleEvent): TMetric | undefined;
};

export type DomainEvaluationCase<TResult> = {
  id: string;
  run(): TResult;
  passes(result: TResult): boolean;
};

export type DomainEvaluationRegistration<TDomain extends string, TResult> = {
  schemaVersion: typeof DOMAIN_EVALUATION_REGISTRATION_SCHEMA_VERSION;
  domain: TDomain;
  suiteVersion: VersionedContractId;
  cases: readonly DomainEvaluationCase<TResult>[];
};

export type DomainEvaluationDispatcher = {
  domain: string;
  suiteVersion: VersionedContractId;
  run(): { domain: string; suiteVersion: VersionedContractId; passed: number; total: number; cases: Array<{ id: string; pass: boolean }> };
};

export type DomainEvaluationDirectory = ReadonlyMap<string, DomainEvaluationDispatcher>;

export class PlatformDomainObservabilityError extends Error {
  constructor(public readonly code: "invalid_registration" | "domain_mismatch" | "duplicate_case", message: string) {
    super(message);
    this.name = "PlatformDomainObservabilityError";
  }
}

export function defineDomainTelemetryRegistration<const TDomain extends string, const TMetric extends string>(
  registration: DomainTelemetryRegistration<TDomain, TMetric>,
): DomainTelemetryRegistration<TDomain, TMetric> {
  if (!registration.domain.trim() || !isVersion(registration.telemetryVersion) || new Set(registration.metrics).size !== registration.metrics.length) {
    throw new PlatformDomainObservabilityError("invalid_registration", "Telemetry registration requires stable domain, version, and unique metrics.");
  }
  return registration;
}

export function lifecycleEvent(input: Omit<PlatformLifecycleEvent, "version">): PlatformLifecycleEvent {
  if (!input.traceId.trim() || !input.tenantId.trim() || !input.domain.trim() || !Number.isFinite(Date.parse(input.occurredAt))) {
    throw new PlatformDomainObservabilityError("invalid_registration", "Lifecycle correlation and timestamp are required.");
  }
  if (input.eventKey !== undefined && !input.eventKey.trim()) {
    throw new PlatformDomainObservabilityError("invalid_registration", "Lifecycle event key must be non-empty when supplied.");
  }
  if ((input.sourceType === undefined) !== (input.sourceId === undefined)) {
    throw new PlatformDomainObservabilityError("invalid_registration", "Lifecycle source type and source ID must be supplied together.");
  }
  if (input.durationMs !== undefined && (!Number.isFinite(input.durationMs) || input.durationMs < 0)) {
    throw new PlatformDomainObservabilityError("invalid_registration", "Lifecycle duration must be a non-negative finite number.");
  }
  return {
    version: PLATFORM_LIFECYCLE_EVENT_VERSION,
    ...input,
    ...(input.durationMs !== undefined ? { durationMs: Math.round(input.durationMs) } : {}),
    ...(input.actorId ? { actorId: redactLifecycleIdentifier(input.actorId) } : {}),
    ...(input.metadata ? { metadata: redactLifecycleMetadata(input.metadata) } : {}),
  };
}

export function domainMetric<TDomain extends string, TMetric extends string>(
  registration: DomainTelemetryRegistration<TDomain, TMetric>,
  event: PlatformLifecycleEvent,
): TMetric | undefined {
  if (registration.domain !== event.domain) throw new PlatformDomainObservabilityError("domain_mismatch", "Telemetry event belongs to another domain.");
  const metric = registration.metricFor(event);
  if (metric !== undefined && !registration.metrics.includes(metric)) {
    throw new PlatformDomainObservabilityError("invalid_registration", `Telemetry classifier returned unregistered metric ${metric}.`);
  }
  return metric;
}

export function defineDomainEvaluationRegistration<const TDomain extends string, TResult>(
  registration: DomainEvaluationRegistration<TDomain, TResult>,
): DomainEvaluationRegistration<TDomain, TResult> {
  if (!registration.domain.trim() || !isVersion(registration.suiteVersion) || registration.cases.length === 0) {
    throw new PlatformDomainObservabilityError("invalid_registration", "Evaluation registration requires stable domain, version, and cases.");
  }
  const ids = registration.cases.map((item) => item.id);
  if (new Set(ids).size !== ids.length || ids.some((id) => !id.trim())) {
    throw new PlatformDomainObservabilityError("duplicate_case", "Evaluation case identifiers must be non-empty and unique.");
  }
  return registration;
}

export function runDomainEvaluation<TDomain extends string, TResult>(
  registration: DomainEvaluationRegistration<TDomain, TResult>,
  domain: string,
): { domain: TDomain; suiteVersion: VersionedContractId; passed: number; total: number; cases: Array<{ id: string; pass: boolean }> } {
  if (registration.domain !== domain) throw new PlatformDomainObservabilityError("domain_mismatch", "Evaluation suite belongs to another domain.");
  const cases = registration.cases.map((item) => ({ id: item.id, pass: item.passes(item.run()) }));
  return { domain: registration.domain, suiteVersion: registration.suiteVersion, passed: cases.filter((item) => item.pass).length, total: cases.length, cases };
}

export function createDomainEvaluationDispatcher<TDomain extends string, TResult>(
  registration: DomainEvaluationRegistration<TDomain, TResult>,
): DomainEvaluationDispatcher {
  return { domain: registration.domain, suiteVersion: registration.suiteVersion, run: () => runDomainEvaluation(registration, registration.domain) };
}

export function createDomainEvaluationDirectory(...dispatchers: DomainEvaluationDispatcher[]): DomainEvaluationDirectory {
  const directory = new Map<string, DomainEvaluationDispatcher>();
  for (const dispatcher of dispatchers) {
    if (directory.has(dispatcher.domain)) throw new PlatformDomainObservabilityError("invalid_registration", `Evaluation domain ${dispatcher.domain} is registered more than once.`);
    directory.set(dispatcher.domain, dispatcher);
  }
  return directory;
}

export function runRegisteredDomainEvaluation(directory: DomainEvaluationDirectory, domain: string) {
  const dispatcher = directory.get(domain);
  if (!dispatcher) throw new PlatformDomainObservabilityError("domain_mismatch", `No evaluation suite is registered for ${domain}.`);
  return dispatcher.run();
}

type ConversationWrite = (sql: string, params: unknown[]) => void;
const conversationSink = new AsyncLocalStorage<ConversationWrite>();
const fallbackWriters = new WeakMap<AppDatabase, NonNullable<ReturnType<NonNullable<AppDatabase["openTelemetryPool"]>>>>();

export function withConversationLifecycleSink<T>(write: ConversationWrite, run: () => T): T {
  return conversationSink.run(write, run);
}

async function writeConversationLifecycle(db: AppDatabase, sql: string, params: unknown[]) {
  const sink = conversationSink.getStore();
  if (sink) {
    sink(sql, params);
    return;
  }
  // Non-server callers, including replay fixtures, read diagnostics immediately.
  // Use a separate connection with the same short lock and query deadlines.
  try {
    let pool = fallbackWriters.get(db);
    if (!pool) {
      pool = db.openTelemetryPool?.();
      if (!pool) return;
      pool.on("error", () => console.warn("Conversation telemetry connection failed"));
      fallbackWriters.set(db, pool);
    }
    await pool.query(sql, params);
  } catch {
    console.warn("Conversation telemetry write dropped");
  }
}

export function createPlatformLifecycleRecorder(
  db: AppDatabase,
  binding: PlatformLifecycleRecorderBinding,
): PlatformLifecycleRecorder {
  if (![binding.traceId, binding.tenantId, binding.domain, binding.sourceType, binding.sourceId].every((value) => value.trim())) {
    throw new PlatformDomainObservabilityError("invalid_registration", "Lifecycle recorder requires exact trace, tenant, domain, and source bindings.");
  }
  return {
    async record(input) {
      const event = lifecycleEvent({
        ...binding,
        ...input,
      });
      await recordPlatformLifecycleEvent(db, event);
      return event;
    },
  };
}

export async function recordPlatformLifecycleEvent(db: AppDatabase, event: PlatformLifecycleEvent): Promise<void> {
  const { version: _version, ...input } = event;
  const conversation = input.domain === "commerce" && input.code?.startsWith("conversation.");
  const traceId = conversation && input.sourceType === "inbox_event" && input.sourceId
    ? currentInboxExecutionTrace(input.tenantId, input.sourceId) ?? input.traceId : input.traceId;
  const normalized = lifecycleEvent({ ...input, traceId });
  // The Commerce caller's event key includes the raw provider event ID.
  const eventKey = conversation && normalized.sourceType === "inbox_event"
    ? `inbox:${normalized.sourceId}:${normalized.code}`
    : normalized.eventKey ?? deterministicLifecycleEventKey(normalized);
  const metadataJson = canonicalJson(normalized.metadata ?? {});
  const sql = `INSERT INTO platform_lifecycle_events (
       id, event_key, schema_version, trace_id, tenant_id, domain, stage, outcome,
       actor_id, session_id, execution_id, code, duration_ms, source_type, source_id,
       provider, metadata_schema_version, metadata_json, occurred_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)
     ON CONFLICT(tenant_id, domain, event_key) DO NOTHING`;
  const params = [randomUUID(), eventKey, normalized.version, normalized.traceId, normalized.tenantId, normalized.domain,
      normalized.stage, normalized.outcome, normalized.actorId ?? null, normalized.sessionId ?? null,
      normalized.executionId ?? null, normalized.code ?? null, normalized.durationMs ?? null,
      normalized.sourceType ?? null, normalized.sourceId ?? null, normalized.provider ?? null,
      PLATFORM_LIFECYCLE_METADATA_VERSION, metadataJson, normalized.occurredAt];
  if (conversation) await writeConversationLifecycle(db, sql, params);
  else await db.execute(sql, params);
}

export async function recordPlatformLifecycleEvents(db: AppDatabase, events: readonly PlatformLifecycleEvent[]): Promise<void> {
  for (const event of events) await recordPlatformLifecycleEvent(db, event);
}

function isVersion(value: string): value is VersionedContractId {
  return /^[a-z][a-z0-9-]*-v[1-9][0-9]*$/.test(value);
}

function deterministicLifecycleEventKey(event: PlatformLifecycleEvent): string {
  const { version: _version, eventKey: _eventKey, ...identity } = event;
  return `event:${createHash("sha256").update(canonicalJson(identity)).digest("hex")}`;
}

function redactLifecycleIdentifier(value: string): string {
  if (looksLikeEmail(value)) return `[redacted-email:${shortDigest(value)}]`;
  if (looksLikePhone(value)) return `[redacted-phone:${shortDigest(value)}]`;
  return value;
}

function redactLifecycleMetadata(value: Record<string, unknown>): Record<string, unknown> {
  return redactLifecycleValue(value, new WeakSet()) as Record<string, unknown>;
}

function redactLifecycleValue(value: unknown, seen: WeakSet<object>, key = ""): unknown {
  if (value === null || value === undefined || typeof value === "boolean" || typeof value === "number") return value;
  if (typeof value === "string") {
    if (isSensitiveLifecycleKey(key)) return `[redacted-${redactionLabel(key)}]`;
    if (looksLikeEmail(value)) return "[redacted-email]";
    if (looksLikePhone(value)) return "[redacted-phone]";
    if (/\b(?:bearer|basic)\s+[a-z0-9._~+/=-]+/i.test(value)) return "[redacted-authorization]";
    return value.length <= 300 ? value : `${value.slice(0, 297)}...`;
  }
  if (typeof value !== "object") return String(value);
  if (seen.has(value)) return "[redacted-circular]";
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => redactLifecycleValue(item, seen, key));
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([childKey, childValue]) => [
    childKey,
    isSensitiveLifecycleKey(childKey)
      ? `[redacted-${redactionLabel(childKey)}]`
      : redactLifecycleValue(childValue, seen, childKey),
  ]));
}

function isSensitiveLifecycleKey(key: string): boolean {
  return /(?:authorization|cookie|token|secret|password|phone|email|address|account|nin|bvn|body|message|media|payload|response)/i.test(key);
}

function redactionLabel(key: string): string {
  return key.replaceAll(/[^a-z0-9]+/gi, "-").replaceAll(/^-|-$/g, "").toLowerCase() || "value";
}

function looksLikeEmail(value: string): boolean {
  return /\b[^\s@]+@[^\s@]+\.[^\s@]+\b/.test(value);
}

function looksLikePhone(value: string): boolean {
  return /(?:^|\D)\+?[0-9][0-9 ()-]{8,}[0-9](?:\D|$)/.test(value.trim());
}

function shortDigest(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 12);
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(sortJson(value));
}

function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJson);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => [key, sortJson(child)]));
  }
  return value;
}
