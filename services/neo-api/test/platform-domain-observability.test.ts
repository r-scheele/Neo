import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  defineDomainEvaluationRegistration,
  defineDomainTelemetryRegistration,
  domainMetric,
  lifecycleEvent,
  PlatformDomainObservabilityError,
  runDomainEvaluation,
} from "../src/shared/platform/domain-observability";

const referenceTelemetry = defineDomainTelemetryRegistration({
  schemaVersion: "neo-domain-telemetry-registration-v1",
  domain: "reference",
  telemetryVersion: "reference-telemetry-v1",
  metrics: ["operation_completed", "operation_blocked"] as const,
  metricFor: (event) => event.outcome === "completed" ? "operation_completed" : event.outcome === "blocked" ? "operation_blocked" : undefined,
});

const referenceEvaluation = defineDomainEvaluationRegistration({
  schemaVersion: "neo-domain-evaluation-registration-v1",
  domain: "reference",
  suiteVersion: "reference-operation-evaluation-v1",
  cases: [
    { id: "funded", run: () => ({ capacity: 20_000, amount: 12_000 }), passes: ({ capacity, amount }) => capacity >= amount },
    { id: "confirmation-required", run: () => ({ capacity: 20_000, amount: 12_000 }), passes: ({ amount }) => amount > 0 },
  ],
});

test("generic lifecycle telemetry preserves correlation and domain-owned metrics", () => {
  const event = lifecycleEvent({
    traceId: "trace-1", tenantId: "tenant-a", domain: "reference", stage: "action", outcome: "completed",
    actorId: "user-1", sessionId: "session-1", executionId: "operation-1", occurredAt: "2026-07-18T12:00:00.000Z", durationMs: 12,
  });
  assert.equal(event.version, "neo-platform-lifecycle-event-v1");
  assert.equal(domainMetric(referenceTelemetry, event), "operation_completed");
  assert.throws(
    () => domainMetric(referenceTelemetry, { ...event, domain: "commerce" }),
    (error: Error) => error instanceof PlatformDomainObservabilityError && error.code === "domain_mismatch",
  );
});

test("arbitrary domains register deterministic evaluation suites", () => {
  assert.deepEqual(runDomainEvaluation(referenceEvaluation, "reference"), {
    domain: "reference",
    suiteVersion: "reference-operation-evaluation-v1",
    passed: 2,
    total: 2,
    cases: [{ id: "funded", pass: true }, { id: "confirmation-required", pass: true }],
  });
});

test("Core observability contains no Commerce metrics or fixtures", async () => {
  const source = await readFile(new URL("../src/shared/platform/domain-observability.ts", import.meta.url), "utf8");
  for (const term of ["commerce", "catalogue", "product", "seller", "buyer", "checkout", "order"]) {
    assert.doesNotMatch(source, new RegExp(`\\b${term}\\b`, "i"));
  }
});
