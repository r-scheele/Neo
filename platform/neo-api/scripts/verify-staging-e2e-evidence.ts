import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import {
  RELEASE_QUALIFICATION_RUNNER_VERSION,
  ReleaseQualificationError,
  normalizeReleaseQualificationTarget,
  parseReleaseQualificationProviderTargetsJson,
  sha256ReleaseQualificationJson,
  sha256ReleaseQualificationValue,
  verifyReleaseQualificationEvidence,
} from "../src/shared/release-qualification";

try {
  const path = resolve(
    process.cwd(),
    process.env.WHATSAPP_E2E_EVIDENCE_PATH?.trim() || "artifacts/whatsapp-staging-e2e/evidence.json",
  );
  const evidence = JSON.parse(await readFile(path, "utf8")) as unknown;
  const publicKey = required(process.env.WHATSAPP_E2E_ATTESTATION_PUBLIC_KEY, "WHATSAPP_E2E_ATTESTATION_PUBLIC_KEY");
  const keyId = required(process.env.WHATSAPP_E2E_ATTESTATION_KEY_ID, "WHATSAPP_E2E_ATTESTATION_KEY_ID");
  const qualificationRunId = required(
    process.env.WHATSAPP_E2E_EXPECTED_QUALIFICATION_RUN_ID,
    "WHATSAPP_E2E_EXPECTED_QUALIFICATION_RUN_ID",
  );
  const notBefore = timestamp(
    required(process.env.WHATSAPP_E2E_EXPECTED_NOT_BEFORE, "WHATSAPP_E2E_EXPECTED_NOT_BEFORE"),
    "WHATSAPP_E2E_EXPECTED_NOT_BEFORE",
  );

  const expectedWaba = required(process.env.WHATSAPP_E2E_EXPECTED_WABA_ID, "WHATSAPP_E2E_EXPECTED_WABA_ID");
  const expectedPhone = required(process.env.WHATSAPP_E2E_EXPECTED_PHONE_NUMBER_ID, "WHATSAPP_E2E_EXPECTED_PHONE_NUMBER_ID");
  const expectedFlow = required(process.env.WHATSAPP_E2E_EXPECTED_FLOW_ID, "WHATSAPP_E2E_EXPECTED_FLOW_ID");
  const sharedWabaAcknowledged = expectedWaba === required(process.env.WHATSAPP_E2E_PRODUCTION_WABA_ID, "WHATSAPP_E2E_PRODUCTION_WABA_ID");
  if (expectedPhone === required(process.env.WHATSAPP_E2E_PRODUCTION_PHONE_NUMBER_ID, "WHATSAPP_E2E_PRODUCTION_PHONE_NUMBER_ID")
    || expectedFlow === required(process.env.WHATSAPP_E2E_PRODUCTION_FLOW_ID, "WHATSAPP_E2E_PRODUCTION_FLOW_ID")) {
    throw new Error("Promotion verification requires staging phone and Flow IDs distinct from production.");
  }
  const target = normalizeReleaseQualificationTarget({
    release: required(process.env.APPLICATION_RELEASE, "APPLICATION_RELEASE"),
    commitSha: required(process.env.WHATSAPP_E2E_EXPECTED_COMMIT_SHA, "WHATSAPP_E2E_EXPECTED_COMMIT_SHA"),
    imageDigest: required(process.env.WHATSAPP_E2E_EXPECTED_IMAGE_DIGEST, "WHATSAPP_E2E_EXPECTED_IMAGE_DIGEST"),
    endpointOrigin: normalizedOrigin(required(process.env.WHATSAPP_E2E_EXPECTED_BASE_URL, "WHATSAPP_E2E_EXPECTED_BASE_URL")),
    databaseTargetSha256: required(
      process.env.WHATSAPP_E2E_EXPECTED_DATABASE_TARGET_SHA256,
      "WHATSAPP_E2E_EXPECTED_DATABASE_TARGET_SHA256",
    ),
    providerEnvironment: required(
      process.env.WHATSAPP_E2E_EXPECTED_PROVIDER_ENVIRONMENT,
      "WHATSAPP_E2E_EXPECTED_PROVIDER_ENVIRONMENT",
    ),
    runtimeEnvironment: "staging",
    sharedWabaAcknowledged,
    meta: {
      wabaIdSha256: sha256ReleaseQualificationValue(expectedWaba),
      phoneNumberIdSha256: sha256ReleaseQualificationValue(expectedPhone),
      flowIdSha256: sha256ReleaseQualificationValue(expectedFlow),
      flowAssetSha256: required(
        process.env.WHATSAPP_E2E_EXPECTED_FLOW_ASSET_SHA256,
        "WHATSAPP_E2E_EXPECTED_FLOW_ASSET_SHA256",
      ),
    },
    providerTargets: parseReleaseQualificationProviderTargetsJson(
      required(process.env.WHATSAPP_E2E_EXPECTED_PROVIDER_TARGETS_JSON, "WHATSAPP_E2E_EXPECTED_PROVIDER_TARGETS_JSON"),
    ),
    runner: {
      version: RELEASE_QUALIFICATION_RUNNER_VERSION,
      sourceSha256: required(
        process.env.WHATSAPP_E2E_EXPECTED_RUNNER_SOURCE_SHA256,
        "WHATSAPP_E2E_EXPECTED_RUNNER_SOURCE_SHA256",
      ),
    },
    ci: {
      provider: "github-actions",
      repository: required(process.env.WHATSAPP_E2E_EXPECTED_CI_REPOSITORY, "WHATSAPP_E2E_EXPECTED_CI_REPOSITORY"),
      workflow: required(process.env.WHATSAPP_E2E_EXPECTED_CI_WORKFLOW, "WHATSAPP_E2E_EXPECTED_CI_WORKFLOW"),
      runId: required(process.env.WHATSAPP_E2E_EXPECTED_CI_RUN_ID, "WHATSAPP_E2E_EXPECTED_CI_RUN_ID"),
      runAttempt: positiveInteger(
        required(process.env.WHATSAPP_E2E_EXPECTED_CI_RUN_ATTEMPT, "WHATSAPP_E2E_EXPECTED_CI_RUN_ATTEMPT"),
        "WHATSAPP_E2E_EXPECTED_CI_RUN_ATTEMPT",
      ),
      job: required(process.env.WHATSAPP_E2E_EXPECTED_CI_JOB, "WHATSAPP_E2E_EXPECTED_CI_JOB"),
      ref: required(process.env.WHATSAPP_E2E_EXPECTED_CI_REF, "WHATSAPP_E2E_EXPECTED_CI_REF"),
    },
  });

  const accepted = verifyReleaseQualificationEvidence(evidence, {
    qualificationRunId,
    target,
    publicKey,
    keyId,
    notBefore,
  });

  console.log(JSON.stringify({
    outcome: "accepted",
    evidenceVersion: accepted.version,
    qualificationRunId: accepted.payload.qualificationRunId,
    release: accepted.payload.target.release,
    commitSha: accepted.payload.target.commitSha,
    imageDigest: accepted.payload.target.imageDigest,
    completedAt: accepted.payload.completedAt,
    keyId: accepted.keyId,
    evidenceSha256: sha256ReleaseQualificationJson(accepted),
    targetSha256: sha256ReleaseQualificationJson(accepted.payload.target),
  }, null, 2));
} catch (error) {
  const reason = error instanceof ReleaseQualificationError ? error.code : "invalid_verifier_input";
  const message = error instanceof Error ? error.message : "Unknown release qualification verification error.";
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

function positiveInteger(value: string, label: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error(`${label} must be a positive integer.`);
  return parsed;
}

function timestamp(value: string, label: string): Date {
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString() !== value) {
    throw new Error(`${label} must be a canonical ISO timestamp.`);
  }
  return parsed;
}
