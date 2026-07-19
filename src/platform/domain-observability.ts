import { randomUUID } from "node:crypto";

import type { AppDatabase } from "../db";
import type { VersionedContractId } from "./domain-tools";

export const DOMAIN_TELEMETRY_REGISTRATION_SCHEMA_VERSION = "neo-domain-telemetry-registration-v1" as const;
export const DOMAIN_EVALUATION_REGISTRATION_SCHEMA_VERSION = "neo-domain-evaluation-registration-v1" as const;
export const PLATFORM_LIFECYCLE_EVENT_VERSION = "neo-platform-lifecycle-event-v1" as const;

export type PlatformLifecycleStage = "plan" | "goal" | "policy" | "read" | "tool" | "action" | "transition" | "response" | "persistence" | "replay" | "provider";
export type PlatformLifecycleOutcome = "started" | "completed" | "blocked" | "failed";

export type PlatformLifecycleEvent = {
  version: typeof PLATFORM_LIFECYCLE_EVENT_VERSION;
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
  return { version: PLATFORM_LIFECYCLE_EVENT_VERSION, ...input };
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

export async function recordPlatformLifecycleEvent(db: AppDatabase, event: PlatformLifecycleEvent): Promise<void> {
  const { version: _version, ...input } = event;
  lifecycleEvent(input);
  await db.execute(
    `INSERT INTO platform_lifecycle_events (
       id, trace_id, tenant_id, domain, stage, outcome, actor_id, session_id, execution_id, code, duration_ms, occurred_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [randomUUID(), event.traceId, event.tenantId, event.domain, event.stage, event.outcome, event.actorId ?? null,
      event.sessionId ?? null, event.executionId ?? null, event.code ?? null, event.durationMs ?? null, event.occurredAt],
  );
}

export async function recordPlatformLifecycleEvents(db: AppDatabase, events: readonly PlatformLifecycleEvent[]): Promise<void> {
  for (const event of events) await recordPlatformLifecycleEvent(db, event);
}

function isVersion(value: string): value is VersionedContractId {
  return /^[a-z][a-z0-9-]*-v[1-9][0-9]*$/.test(value);
}
