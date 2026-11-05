import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import {
  DEVICE_RELEASE_RUNNER_VERSION,
  DeviceReleaseQualificationError,
  hashDeviceReleaseValue,
  normalizeDeviceReleaseTarget,
  verifyDeviceReleaseEvidence,
} from "../src/shared/device-release-qualification";
import { sha256ReleaseQualificationJson } from "../src/shared/release-qualification";

try {
  const evidencePath = resolve(process.cwd(), process.env.WHATSAPP_DEVICE_E2E_EVIDENCE_PATH?.trim()
    || "artifacts/whatsapp-device-e2e/evidence.json");
  const stagingEvidencePath = resolve(process.cwd(), process.env.WHATSAPP_DEVICE_E2E_STAGING_EVIDENCE_PATH?.trim()
    || "artifacts/whatsapp-staging-e2e/evidence.json");
  const scenariosPath = resolve(process.cwd(), "assets/whatsapp-device-e2e/scenarios.json");
  const flowPath = resolve(process.cwd(), "assets/whatsapp-flows/buyer-checkout.json");
  const runnerPath = resolve(process.cwd(), "scripts/physical-android-whatsapp-device-e2e.ts");

  const evidence = JSON.parse(await readFile(evidencePath, "utf8")) as unknown;
  const stagingEvidence = await readFile(stagingEvidencePath);
  const scenarios = await readFile(scenariosPath);
  const flow = JSON.parse(await readFile(flowPath, "utf8")) as unknown;
  const runner = await readFile(runnerPath);
  const target = normalizeDeviceReleaseTarget({
    release: required(process.env.APPLICATION_RELEASE, "APPLICATION_RELEASE"),
    commitSha: required(process.env.WHATSAPP_DEVICE_E2E_EXPECTED_COMMIT_SHA, "WHATSAPP_DEVICE_E2E_EXPECTED_COMMIT_SHA"),
    imageDigest: required(process.env.WHATSAPP_DEVICE_E2E_EXPECTED_IMAGE_DIGEST, "WHATSAPP_DEVICE_E2E_EXPECTED_IMAGE_DIGEST"),
    endpointOrigin: normalizedOrigin(required(process.env.WHATSAPP_DEVICE_E2E_EXPECTED_BASE_URL, "WHATSAPP_DEVICE_E2E_EXPECTED_BASE_URL")),
    stagingQualificationEvidenceSha256: hashDeviceReleaseValue(stagingEvidence),
    flowAssetSha256: sha256ReleaseQualificationJson(flow),
    scenariosSha256: hashDeviceReleaseValue(scenarios),
    runner: {
      version: DEVICE_RELEASE_RUNNER_VERSION,
      sourceSha256: hashDeviceReleaseValue(runner),
    },
    ci: {
      provider: "github-actions",
      repository: required(process.env.WHATSAPP_DEVICE_E2E_EXPECTED_CI_REPOSITORY, "WHATSAPP_DEVICE_E2E_EXPECTED_CI_REPOSITORY"),
      workflow: required(process.env.WHATSAPP_DEVICE_E2E_EXPECTED_CI_WORKFLOW, "WHATSAPP_DEVICE_E2E_EXPECTED_CI_WORKFLOW"),
      runId: required(process.env.WHATSAPP_DEVICE_E2E_EXPECTED_CI_RUN_ID, "WHATSAPP_DEVICE_E2E_EXPECTED_CI_RUN_ID"),
      runAttempt: positiveInteger(required(process.env.WHATSAPP_DEVICE_E2E_EXPECTED_CI_RUN_ATTEMPT, "WHATSAPP_DEVICE_E2E_EXPECTED_CI_RUN_ATTEMPT")),
      job: required(process.env.WHATSAPP_DEVICE_E2E_EXPECTED_CI_JOB, "WHATSAPP_DEVICE_E2E_EXPECTED_CI_JOB"),
      ref: required(process.env.WHATSAPP_DEVICE_E2E_EXPECTED_CI_REF, "WHATSAPP_DEVICE_E2E_EXPECTED_CI_REF"),
    },
  });
  const accepted = verifyDeviceReleaseEvidence(evidence, {
    qualificationRunId: required(process.env.WHATSAPP_DEVICE_E2E_EXPECTED_QUALIFICATION_RUN_ID, "WHATSAPP_DEVICE_E2E_EXPECTED_QUALIFICATION_RUN_ID"),
    target,
    publicKey: required(process.env.WHATSAPP_DEVICE_E2E_ATTESTATION_PUBLIC_KEY, "WHATSAPP_DEVICE_E2E_ATTESTATION_PUBLIC_KEY"),
    keyId: required(process.env.WHATSAPP_DEVICE_E2E_ATTESTATION_KEY_ID, "WHATSAPP_DEVICE_E2E_ATTESTATION_KEY_ID"),
    notBefore: timestamp(required(process.env.WHATSAPP_DEVICE_E2E_EXPECTED_NOT_BEFORE, "WHATSAPP_DEVICE_E2E_EXPECTED_NOT_BEFORE")),
  });

  console.log(JSON.stringify({
    outcome: "accepted",
    evidenceVersion: accepted.version,
    qualificationRunId: accepted.payload.qualificationRunId,
    release: accepted.payload.target.release,
    commitSha: accepted.payload.target.commitSha,
    imageDigest: accepted.payload.target.imageDigest,
    completedAt: accepted.payload.completedAt,
    scenarios: accepted.payload.assertions.scenarios.map((scenario) => scenario.id),
    evidenceSha256: sha256ReleaseQualificationJson(accepted),
  }, null, 2));
} catch (error) {
  const reason = error instanceof DeviceReleaseQualificationError ? error.code : "invalid_verifier_input";
  const message = error instanceof Error ? error.message : "Unknown device evidence verification error.";
  console.error(JSON.stringify({ outcome: "rejected", reason, message }));
  process.exitCode = 1;
}

function normalizedOrigin(value: string): string {
  const url = new URL(value);
  url.pathname = "/";
  url.search = "";
  url.hash = "";
  return url.origin;
}

function required(value: string | undefined, label: string): string {
  const result = value?.trim();
  if (!result) throw new Error(`${label} is required.`);
  return result;
}

function positiveInteger(value: string): number {
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result < 1) throw new Error("CI run attempt must be a positive integer.");
  return result;
}

function timestamp(value: string): Date {
  const result = new Date(value);
  if (!Number.isFinite(result.getTime()) || result.toISOString() !== value) {
    throw new Error("Device evidence not-before time must be canonical ISO.");
  }
  return result;
}
