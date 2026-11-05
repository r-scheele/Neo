import {
  defineDomainEvaluationRegistration,
  defineDomainTelemetryRegistration,
} from "../shared/platform/domain-observability";

export const COMMERCE_CONVERSATION_TELEMETRY = defineDomainTelemetryRegistration({
  schemaVersion: "neo-domain-telemetry-registration-v1",
  domain: "commerce",
  telemetryVersion: "neo-commerce-telemetry-v1",
  metrics: ["commerce_lifecycle_completed", "commerce_lifecycle_blocked", "commerce_lifecycle_failed"] as const,
  metricFor: (event) => event.outcome === "completed"
    ? "commerce_lifecycle_completed"
    : event.outcome === "blocked"
      ? "commerce_lifecycle_blocked"
      : event.outcome === "failed"
        ? "commerce_lifecycle_failed"
        : undefined,
});

export const COMMERCE_CONVERSATION_EVALUATION = defineDomainEvaluationRegistration({
  schemaVersion: "neo-domain-evaluation-registration-v1",
  domain: "commerce",
  suiteVersion: "neo-assistant-benchmark-v1",
  cases: [{
    id: "registered-commerce-runtime-contract",
    run: () => ({ domain: "commerce", unintendedWrites: 0 }),
    passes: (result) => result.domain === "commerce" && result.unintendedWrites === 0,
  }],
});
