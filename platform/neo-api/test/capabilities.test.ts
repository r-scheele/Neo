import assert from "node:assert/strict";
import test from "node:test";

import {
  CAPABILITY_REGISTRY,
  CapabilityTruthError,
  assertCapabilityTruth,
  capabilityClaimsSnapshot,
  capabilityHealthSnapshot,
  evaluateCapabilityTruth,
  type CapabilityCertificationObservation,
  type CapabilityFlag,
  type CapabilityId,
  type CapabilityScenarioEvidence,
  type CapabilityTruthInput,
} from "../src/shared/capabilities";
import type { ProviderCapability, ProviderCertificationTarget } from "../src/shared/provider-certification";

const now = "2026-07-28T12:00:00.000Z";
const release = "release-2026-07-28";

test("a complete release-bound local profile produces deterministic available and disabled claims", () => {
  const input = completeInput("local");
  const snapshot = assertCapabilityTruth(input);

  assert.equal(snapshot.valid, true);
  assert.equal(snapshot.capabilities.find((entry) => entry.id === "catalogue_discovery")?.status, "available");
  assert.equal(snapshot.capabilities.find((entry) => entry.id === "refund_execution")?.status, "disabled");
  assert.deepEqual(capabilityClaimsSnapshot(snapshot).slice(0, 2), [
    {
      id: "catalogue_discovery",
      capability: "Published catalogue discovery",
      claim: "Available",
      boundary: "Only published, active and in-stock catalogue facts are available.",
      evidenceIds: ["B02", "B05", "B06"],
    },
    {
      id: "conversation_policy",
      capability: "Deterministic conversation policy",
      claim: "Available",
      boundary: "Planner-mediated turns retain deterministic safety and recovery boundaries.",
      evidenceIds: ["B01", "B04", "X01"],
    },
  ]);
});

test("deployment and flag contradictions are rejected instead of becoming an availability claim", () => {
  const input = completeInput("local");
  input.deployment!.capabilities.refund_execution = true;
  const snapshot = evaluateCapabilityTruth(input);

  assert.equal(snapshot.valid, false);
  assert.equal(snapshot.contradictionCount, 1);
  assert.equal(snapshot.capabilities.find((entry) => entry.id === "refund_execution")?.status, "blocked");
  assert.throws(() => assertCapabilityTruth(snapshot), CapabilityTruthError);
});

test("missing flags fail closed while implemented privacy fulfilment can be truthfully enabled", () => {
  const input = completeInput("local");
  delete input.flags.RETENTION_ALERTS_ENABLED;
  input.flags.PRIVACY_FULFILMENT_EXECUTION_ENABLED = true;
  input.deployment!.capabilities.privacy_fulfilment = true;
  const snapshot = evaluateCapabilityTruth(input);

  assert.equal(snapshot.unsupportedEnabledCapabilityCount, 0);
  assert(snapshot.issues.some((candidate) =>
    candidate.code === "missing_flag" && candidate.capabilityId === "retention_alerts"));
  assert.equal(snapshot.capabilities.find((entry) => entry.id === "privacy_fulfilment")?.status, "available");
});

test("unknown profiles and missing observations use the conservative fallback", () => {
  const input = completeInput("local");
  input.profile = "production";
  input.deployment = undefined;
  const snapshot = evaluateCapabilityTruth(input);

  assert.equal(snapshot.valid, false);
  assert(snapshot.issues.some((candidate) => candidate.code === "unknown_profile"));
  assert(snapshot.capabilities.every((entry) => entry.status !== "available"));
});

test("closed-beta provider availability requires fresh exact-target certification", () => {
  const input = completeInput("closed_beta");
  enableCapability(input, "buyer_checkout_flow", ["WHATSAPP_BUYER_CHECKOUT_FLOW_ENABLED"]);
  const target = input.expectedProviderTargets.whatsapp!;
  input.certifications = [certification(target, {
    completedAt: "2026-04-01T00:00:00.000Z",
    expiresAt: "2026-12-01T00:00:00.000Z",
  })];

  const stale = evaluateCapabilityTruth(input);
  assert.equal(stale.capabilities.find((entry) => entry.id === "buyer_checkout_flow")?.certification, "invalid");
  assert(stale.issues.some((candidate) => candidate.code === "stale_certification"));

  input.certifications = [certification({ ...target, credentialVersion: "meta-rotated" })];
  const mismatched = evaluateCapabilityTruth(input);
  assert(mismatched.issues.some((candidate) => candidate.code === "missing_certification"));

  input.certifications = [certification(target)];
  const valid = evaluateCapabilityTruth(input);
  assert.equal(valid.capabilities.find((entry) => entry.id === "buyer_checkout_flow")?.status, "available");
});

test("failed, stale and wrong-release scenario evidence blocks the exact capability", () => {
  const input = completeInput("local");
  input.scenarioEvidence = input.scenarioEvidence.map((entry) =>
    entry.id === "B02" ? { ...entry, status: "failed" as const }
      : entry.id === "B05" ? { ...entry, observedAt: "2026-07-01T00:00:00.000Z" }
        : entry.id === "B06" ? { ...entry, applicationRelease: "older-release" }
          : entry);
  const snapshot = evaluateCapabilityTruth(input);
  const discovery = snapshot.capabilities.find((entry) => entry.id === "catalogue_discovery")!;

  assert.equal(discovery.status, "blocked");
  assert.deepEqual(discovery.issues.map((candidate) => candidate.code), [
    "evidence_release_mismatch",
    "failed_scenario_evidence",
    "stale_scenario_evidence",
  ]);
});

test("health output exposes decisions without certification targets or evidence payloads", () => {
  const input = completeInput("closed_beta");
  enableCapability(input, "buyer_checkout_flow", ["WHATSAPP_BUYER_CHECKOUT_FLOW_ENABLED"]);
  input.certifications = [certification(input.expectedProviderTargets.whatsapp!)];
  const health = capabilityHealthSnapshot(evaluateCapabilityTruth(input));
  const serialized = JSON.stringify(health);
  const buyerCheckout = health.capabilities.find((entry) => entry.id === "buyer_checkout_flow");

  assert.equal(buyerCheckout?.status, "available");
  assert.deepEqual(
    {
      configured: buyerCheckout?.configured,
      enabled: buyerCheckout?.enabled,
      tested: buyerCheckout?.tested,
      deployed: buyerCheckout?.deployed,
      certified: buyerCheckout?.certified,
    },
    { configured: true, enabled: true, tested: true, deployed: true, certified: true },
  );
  assert.doesNotMatch(serialized, /credentialVersion|adapterVersion|callbackUrl|scenarioEvidence|evidencePayload/i);
  assert.doesNotMatch(serialized, /meta-2026-07-a|meta-graph-v25/);
});

function completeInput(profile: CapabilityTruthInput["profile"]): MutableCapabilityInput {
  const flags = Object.fromEntries([
    "AUTOMATED_COMMERCE_WRITES_ENABLED",
    "CLOSED_BETA_PROVIDER_WRITES_ENABLED",
    "PAYOUT_TRANSFERS_ENABLED",
    "PAYMENT_REFUNDS_ENABLED",
    "ASSISTANT_DIALOGUE_POLICY_ENABLED",
    "ASSISTANT_GROUNDED_RESPONSE_ENABLED",
    "WHATSAPP_BUYER_CHECKOUT_FLOW_ENABLED",
    "SELLER_CATALOG_IMPORT_ENABLED",
    "RETENTION_SELLER_ATTENTION_ENABLED",
    "RETENTION_POST_PURCHASE_ENABLED",
    "RETENTION_REORDER_ENABLED",
    "RETENTION_SAVED_INTENTS_ENABLED",
    "RETENTION_ALERTS_ENABLED",
    "RETENTION_PERSONALIZATION_ENABLED",
    "PRIVACY_FULFILMENT_EXECUTION_ENABLED",
  ].map((flag) => [flag, flag === "ASSISTANT_DIALOGUE_POLICY_ENABLED"])) as Record<CapabilityFlag, boolean>;
  const capabilities = Object.fromEntries(CAPABILITY_REGISTRY.map((entry) => [
    entry.id,
    entry.requiredFlags.every((flag) => flags[flag]) &&
      (profile !== "closed_beta" || (entry.profileFlags?.closed_beta ?? []).every((flag) => flags[flag])),
  ])) as Record<CapabilityId, boolean>;
  const scenarioIds = [...new Set(CAPABILITY_REGISTRY.flatMap((entry) => entry.requiredScenarioIds))];
  const expectedProviderTargets = Object.fromEntries([
    target("whatsapp", "meta", "meta-graph-v25:neo-v1", "meta-2026-07-a", "https://api.neo.example/webhooks/whatsapp"),
    target("meta_catalogue", "meta", "meta-commerce-v25:neo-v1", "meta-2026-07-a"),
    target("payment", "paystack", "paystack:payments-v1", "paystack-2026-07-a", "https://api.neo.example/webhooks/paystack"),
    target("refund", "paystack", "paystack:refunds-v1", "paystack-2026-07-a", "https://api.neo.example/webhooks/paystack"),
    target("logistics", "sendbox", "sendbox:logistics-v1", "sendbox-2026-07-a", "https://api.neo.example/webhooks/logistics"),
    target("payout", "paystack", "paystack:payouts-v1", "paystack-2026-07-a", "https://api.neo.example/webhooks/payouts"),
  ].map((entry) => [entry.capability, entry])) as Partial<Record<ProviderCapability, ProviderCertificationTarget>>;
  return {
    profile,
    flags,
    deployment: {
      profile,
      environment: profile === "local" ? "local" : "production-lagos-1",
      applicationRelease: release,
      observedAt: "2026-07-28T11:00:00.000Z",
      capabilities,
    },
    scenarioEvidence: scenarioIds.map((id) => ({
      id,
      status: "passed",
      applicationRelease: release,
      observedAt: "2026-07-28T11:00:00.000Z",
    })),
    expectedProviderTargets,
    certifications: [],
    now,
  };
}

type MutableCapabilityInput = Omit<CapabilityTruthInput, "flags" | "deployment" | "scenarioEvidence" | "certifications"> & {
  flags: Partial<Record<CapabilityFlag, boolean>>;
  deployment?: {
    profile: string;
    environment: string;
    applicationRelease: string;
    observedAt: string;
    capabilities: Partial<Record<CapabilityId, boolean>>;
  };
  scenarioEvidence: CapabilityScenarioEvidence[];
  certifications: CapabilityCertificationObservation[];
};

function enableCapability(input: MutableCapabilityInput, id: CapabilityId, flags: CapabilityFlag[]): void {
  for (const flag of flags) input.flags[flag] = true;
  input.deployment!.capabilities[id] = true;
}

function target(
  capability: ProviderCapability,
  provider: string,
  adapterVersion: string,
  credentialVersion: string,
  callbackUrl?: string,
): ProviderCertificationTarget {
  return { environment: "production-lagos-1", capability, provider, adapterVersion, credentialVersion, callbackUrl };
}

function certification(
  providerTarget: ProviderCertificationTarget,
  times: { completedAt: string; expiresAt: string } = {
    completedAt: "2026-07-28T10:00:00.000Z",
    expiresAt: "2026-08-28T10:00:00.000Z",
  },
): CapabilityCertificationObservation {
  return {
    target: providerTarget,
    status: "passed",
    completedAt: times.completedAt,
    expiresAt: times.expiresAt,
  };
}
