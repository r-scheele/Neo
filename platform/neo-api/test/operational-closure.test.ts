import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { requiredCertificationChecks, type ProviderCapability } from "../src/shared/provider-certification";
import {
  OPERATIONAL_CLOSURE_CASE_SOURCES,
  OPERATIONAL_CLOSURE_DEVICE_PLATFORMS,
  OPERATIONAL_CLOSURE_DEVICE_REQUIREMENTS,
  OPERATIONAL_CLOSURE_INPUT_VERSION,
  OperationalClosureSchemaError,
  evaluateOperationalClosure,
  operationalClosureTargetSha256,
  type OperationalClosureBlockerCode,
  type OperationalClosureCertification,
  type OperationalClosureInput,
  type OperationalClosureTarget,
} from "../src/shared/operational-closure";

const now = new Date("2026-07-28T12:00:00.000Z");

test("qualifies one exact allowlisted payment target with current complete evidence", () => {
  const input = closureInput("payment");
  const snapshot = evaluateOperationalClosure(input, { now });

  assert.equal(snapshot.qualified, true);
  assert.equal(snapshot.enabledCapabilityCount, 1);
  assert.equal(snapshot.qualifiedCapabilityCount, 1);
  assert.deepEqual(snapshot.blockers, []);
  assert.deepEqual(targetSnapshot(snapshot, "payment").blockers, []);
  assert.equal(targetSnapshot(snapshot, "payment").targetSha256, operationalClosureTargetSha256(input.targets[0]!.target));

  const publicSnapshot = JSON.stringify(snapshot);
  assert.doesNotMatch(publicSnapshot, /paystack-production-2026-07/);
  assert.doesNotMatch(publicSnapshot, /webhooks\/paystack/);
});

test("uses the exact applicable eight-check matrix for identity", () => {
  const input = closureInput("identity");
  const certification = input.targets[0]!.certification!;
  assert.equal(certification.checks.length, 8);
  assert.equal(evaluateOperationalClosure(input, { now }).qualified, true);

  certification.checks.push({
    name: "callback_routing",
    status: "passed",
    observedAt: certification.completedAt,
  });
  assertBlocker(input, "certification_unexpected_check");
});

test("missing, wrong-target, stale, partial, failed, expired, and revoked certification evidence blocks", async (t) => {
  const cases: Array<[string, OperationalClosureBlockerCode, (input: OperationalClosureInput) => void]> = [
    ["missing", "missing_certification", (input) => { input.targets[0]!.certification = null; }],
    ["wrong target", "certification_target_mismatch", (input) => {
      input.targets[0]!.certification!.target.credentialVersion = "paystack-old-credential";
    }],
    ["stale", "certification_stale", (input) => {
      const certification = input.targets[0]!.certification!;
      certification.startedAt = "2026-06-01T10:00:00.000Z";
      certification.completedAt = "2026-06-01T10:10:00.000Z";
      for (const check of certification.checks) check.observedAt = "2026-06-01T10:05:00.000Z";
    }],
    ["partial", "certification_missing_check", (input) => {
      input.targets[0]!.certification!.checks =
        input.targets[0]!.certification!.checks.filter((check) => check.name !== "ambiguous_outcome");
    }],
    ["failed run", "certification_failed", (input) => { input.targets[0]!.certification!.status = "failed"; }],
    ["failed drill", "certification_failed_check", (input) => {
      input.targets[0]!.certification!.checks.find((check) => check.name === "recovery")!.status = "failed";
    }],
    ["expired", "certification_expired", (input) => {
      input.targets[0]!.certification!.expiresAt = "2026-07-28T11:59:59.999Z";
    }],
    ["revoked", "certification_revoked", (input) => {
      input.targets[0]!.certification!.revokedAt = "2026-07-28T11:30:00.000Z";
    }],
    ["duplicate check", "certification_duplicate_check", (input) => {
      input.targets[0]!.certification!.checks.push(clone(input.targets[0]!.certification!.checks[0]!));
    }],
    ["observation outside run", "certification_check_outside_run", (input) => {
      input.targets[0]!.certification!.checks[0]!.observedAt = "2026-07-28T10:59:59.000Z";
    }],
  ];

  for (const [name, blocker, mutate] of cases) {
    await t.test(name, () => {
      const input = closureInput("payment");
      mutate(input);
      assertBlocker(input, blocker);
    });
  }
});

test("missing, wrong-target, expired, future, and revoked closed-beta approval blocks", async (t) => {
  const cases: Array<[string, OperationalClosureBlockerCode, (input: OperationalClosureInput) => void]> = [
    ["missing", "missing_allowlist", (input) => { input.targets[0]!.allowlist = null; }],
    ["wrong target", "allowlist_target_mismatch", (input) => {
      input.targets[0]!.allowlist!.targetSha256 = digest("other-target");
    }],
    ["expired", "allowlist_expired", (input) => {
      input.targets[0]!.allowlist!.expiresAt = "2026-07-28T11:59:59.999Z";
    }],
    ["future", "allowlist_not_yet_valid", (input) => {
      input.targets[0]!.allowlist!.approvedAt = "2026-07-28T12:06:00.000Z";
    }],
    ["revoked", "allowlist_revoked", (input) => {
      input.targets[0]!.allowlist!.revokedAt = "2026-07-28T11:30:00.000Z";
    }],
  ];

  for (const [name, blocker, mutate] of cases) {
    await t.test(name, () => {
      const input = closureInput("payment");
      mutate(input);
      assertBlocker(input, blocker);
    });
  }
});

test("case coverage is mandatory, fresh, exact-environment, and clear of critical cases", async (t) => {
  const cases: Array<[string, OperationalClosureBlockerCode, (input: OperationalClosureInput) => void]> = [
    ["missing snapshot", "missing_case_snapshot", (input) => { input.caseSnapshot = null; }],
    ["stale snapshot", "case_snapshot_stale", (input) => {
      input.caseSnapshot!.observedAt = "2026-07-28T11:44:59.999Z";
    }],
    ["future snapshot", "case_snapshot_not_yet_valid", (input) => {
      input.caseSnapshot!.observedAt = "2026-07-28T12:06:00.000Z";
    }],
    ["wrong environment", "case_snapshot_environment_mismatch", (input) => {
      input.caseSnapshot!.environment = "production-abuja-1";
    }],
    ["missing source", "case_snapshot_incomplete", (input) => {
      input.caseSnapshot!.sources = ["operations-convergence"];
    }],
    ["critical capability case", "unresolved_critical_case", (input) => {
      input.caseSnapshot!.unresolvedCriticalCases.push(criticalCase("payment"));
    }],
    ["global critical case", "unresolved_critical_case", (input) => {
      input.caseSnapshot!.unresolvedCriticalCases.push(criticalCase(null));
    }],
  ];

  for (const [name, blocker, mutate] of cases) {
    await t.test(name, () => {
      const input = closureInput("payment");
      mutate(input);
      assertBlocker(input, blocker);
    });
  }
});

test("WhatsApp and Meta catalogue require current exact Android and iOS physical-device evidence", () => {
  for (const capability of ["whatsapp", "meta_catalogue"] as const) {
    const input = closureInput(capability);
    addDeviceEvidence(input);
    assert.equal(evaluateOperationalClosure(input, { now }).qualified, true);
  }
});

test("device evidence cannot be omitted, copied across targets/subjects, failed, stale, expired, or revoked", async (t) => {
  const cases: Array<[string, OperationalClosureBlockerCode, (input: OperationalClosureInput) => void]> = [
    ["missing subject", "missing_device_subject", (input) => { input.targets[0]!.deviceSubjects.shift(); }],
    ["missing platform", "missing_device_evidence", (input) => {
      input.targets[0]!.deviceEvidence = input.targets[0]!.deviceEvidence.filter((evidence) =>
        !(evidence.requirement === "buyer_checkout_flow_rendering" && evidence.platform === "ios"));
    }],
    ["wrong target", "device_target_mismatch", (input) => {
      input.targets[0]!.deviceEvidence[0]!.targetSha256 = digest("old-target");
    }],
    ["wrong subject", "device_subject_mismatch", (input) => {
      input.targets[0]!.deviceEvidence[0]!.subjectSha256 = digest("old-flow-asset");
    }],
    ["failed", "device_evidence_failed", (input) => { input.targets[0]!.deviceEvidence[0]!.status = "failed"; }],
    ["stale", "device_evidence_stale", (input) => {
      input.targets[0]!.deviceEvidence[0]!.observedAt = "2026-06-01T10:00:00.000Z";
    }],
    ["expired", "device_evidence_expired", (input) => {
      input.targets[0]!.deviceEvidence[0]!.expiresAt = "2026-07-28T11:59:59.999Z";
    }],
    ["revoked", "device_evidence_revoked", (input) => {
      input.targets[0]!.deviceEvidence[0]!.revokedAt = "2026-07-28T11:30:00.000Z";
    }],
  ];

  for (const [name, blocker, mutate] of cases) {
    await t.test(name, () => {
      const input = closureInput("whatsapp");
      addDeviceEvidence(input);
      mutate(input);
      assertBlocker(input, blocker);
    });
  }
});

test("unsafe, unversioned, cross-environment, duplicate, and vacuous target sets cannot qualify", () => {
  const unsafe = closureInput("payment");
  setTargetProvider(unsafe, "disabled");
  assertBlocker(unsafe, "unsafe_enabled_provider");

  const unversioned = closureInput("payment");
  setCredentialVersion(unversioned, "unversioned");
  assertBlocker(unversioned, "unversioned_credential");

  const wrongEnvironment = closureInput("payment");
  wrongEnvironment.targets[0]!.target.environment = "production-abuja-1";
  assertBlocker(wrongEnvironment, "environment_mismatch");

  const duplicate = closureInput("payment");
  duplicate.targets.push(clone(duplicate.targets[0]!));
  assertBlocker(duplicate, "duplicate_capability");

  const incomplete = closureInput("payment");
  incomplete.targets = incomplete.targets.filter((entry) => entry.target.capability !== "refund");
  assertBlocker(incomplete, "missing_capability");

  const none = closureInput("payment");
  none.targets[0]!.enabled = false;
  assertBlocker(none, "no_enabled_capability");
});

test("strict schema rejects unknown fields, unknown evidence sources, and non-HTTPS callbacks", () => {
  const unknown = clone(closureInput("payment")) as OperationalClosureInput & { waived?: boolean };
  unknown.waived = true;
  assert.throws(() => evaluateOperationalClosure(unknown, { now }), OperationalClosureSchemaError);

  const source = clone(closureInput("payment")) as unknown as {
    caseSnapshot: { sources: string[] };
  };
  source.caseSnapshot.sources = ["operations-convergence", "spreadsheet"];
  assert.throws(() => evaluateOperationalClosure(source, { now }), OperationalClosureSchemaError);

  const callback = closureInput("payment");
  callback.targets[0]!.target.callbackUrl = "http://api.withneo.app/webhooks/paystack";
  assert.throws(() => evaluateOperationalClosure(callback, { now }), OperationalClosureSchemaError);
});

function closureInput(capability: ProviderCapability): OperationalClosureInput {
  const target = targetFixture(capability);
  const targetSha256 = operationalClosureTargetSha256(target);
  const enabledTarget: OperationalClosureInput["targets"][number] = {
    enabled: true,
    target,
    allowlist: {
      mode: "closed_beta",
      targetSha256,
      scopeSha256: digest("closed-beta-phone-scope"),
      approvedAt: "2026-07-27T12:00:00.000Z",
      expiresAt: "2026-08-27T12:00:00.000Z",
      revokedAt: null,
      approvedBy: "release-owner@example.com",
      sourceReference: "closed-beta-approval-2026-07",
    },
    certification: certificationFixture(target),
    deviceSubjects: OPERATIONAL_CLOSURE_DEVICE_REQUIREMENTS[capability].map((requirement) => ({
      requirement,
      subjectSha256: digest(`${capability}:${requirement}:current-subject`),
    })),
    deviceEvidence: [],
  };
  return {
    version: OPERATIONAL_CLOSURE_INPUT_VERSION,
    environment: target.environment,
    caseSnapshot: {
      complete: true,
      environment: target.environment,
      observedAt: "2026-07-28T11:59:00.000Z",
      sources: [...OPERATIONAL_CLOSURE_CASE_SOURCES],
      sourceReference: "operations-snapshot-2026-07-28T1159Z",
      unresolvedCriticalCases: [],
    },
    targets: [
      enabledTarget,
      ...(["whatsapp", "meta_catalogue", "payment", "refund", "logistics", "object_storage", "identity", "payout"] as const)
        .filter((candidate) => candidate !== capability)
        .map((candidate) => ({
          enabled: false,
          target: targetFixture(candidate),
          allowlist: null,
          certification: null,
          deviceSubjects: [],
          deviceEvidence: [],
        })),
    ],
  };
}

function targetFixture(capability: ProviderCapability): OperationalClosureTarget {
  const callbackCapabilities = new Set<ProviderCapability>(["whatsapp", "payment", "refund", "logistics", "payout"]);
  const provider = {
    whatsapp: "meta",
    meta_catalogue: "meta",
    payment: "paystack",
    refund: "paystack",
    logistics: "kwik",
    object_storage: "minio",
    identity: "dojah",
    payout: "paystack",
  }[capability];
  return {
    environment: "production-lagos-1",
    capability,
    provider,
    adapterVersion: `${provider}:${capability}-v1`,
    credentialVersion: `${provider}-production-2026-07`,
    callbackUrl: callbackCapabilities.has(capability)
      ? `https://api.withneo.app/webhooks/${provider}`
      : null,
  };
}

function certificationFixture(target: OperationalClosureTarget): OperationalClosureCertification {
  return {
    id: `certification-${target.capability}-2026-07`,
    target: clone(target),
    status: "passed",
    startedAt: "2026-07-28T11:00:00.000Z",
    completedAt: "2026-07-28T11:10:00.000Z",
    expiresAt: "2026-08-20T11:10:00.000Z",
    revokedAt: null,
    reviewedBy: "operations-owner@example.com",
    sourceReference: `reviewed-${target.capability}-drill-2026-07`,
    checks: requiredCertificationChecks(target.capability).map((name, index) => ({
      name,
      status: "passed",
      observedAt: new Date(Date.parse("2026-07-28T11:01:00.000Z") + index * 30_000).toISOString(),
    })),
  };
}

function addDeviceEvidence(input: OperationalClosureInput): void {
  const entry = input.targets[0]!;
  const targetSha256 = operationalClosureTargetSha256(entry.target);
  for (const subject of entry.deviceSubjects) {
    for (const platform of OPERATIONAL_CLOSURE_DEVICE_PLATFORMS) {
      entry.deviceEvidence.push({
        id: `device-${subject.requirement}-${platform}`,
        requirement: subject.requirement,
        platform,
        targetSha256,
        subjectSha256: subject.subjectSha256,
        status: "passed",
        observedAt: "2026-07-28T11:20:00.000Z",
        expiresAt: "2026-08-20T11:20:00.000Z",
        revokedAt: null,
        clientVersion: `${platform}-client-2.26.14`,
        osVersion: `${platform}-18.5`,
        deviceModelSha256: digest(`${platform}-device-model`),
        reviewedBy: "device-reviewer@example.com",
        sourceReference: `physical-device-${subject.requirement}-${platform}-2026-07`,
      });
    }
  }
}

function criticalCase(capability: ProviderCapability | null) {
  return {
    id: `critical-${capability ?? "global"}-1`,
    source: "operations-convergence" as const,
    environment: "production-lagos-1",
    capability,
    targetSha256: null,
    provider: capability ? targetFixture(capability).provider : null,
    severity: "critical" as const,
    status: "open" as const,
    lastSeenAt: "2026-07-28T11:58:00.000Z",
  };
}

function setTargetProvider(input: OperationalClosureInput, provider: string): void {
  const entry = input.targets[0]!;
  entry.target.provider = provider;
  entry.certification!.target.provider = provider;
  entry.allowlist!.targetSha256 = operationalClosureTargetSha256(entry.target);
}

function setCredentialVersion(input: OperationalClosureInput, credentialVersion: string): void {
  const entry = input.targets[0]!;
  entry.target.credentialVersion = credentialVersion;
  entry.certification!.target.credentialVersion = credentialVersion;
  entry.allowlist!.targetSha256 = operationalClosureTargetSha256(entry.target);
}

function assertBlocker(input: OperationalClosureInput, code: OperationalClosureBlockerCode): void {
  const snapshot = evaluateOperationalClosure(input, { now });
  assert.equal(snapshot.qualified, false);
  assert.equal(
    [...snapshot.blockers, ...snapshot.targets.flatMap((target) => target.blockers)].some((blocker) => blocker.code === code),
    true,
    `Expected ${code}; received ${JSON.stringify(snapshot, null, 2)}`,
  );
}

function targetSnapshot(
  snapshot: ReturnType<typeof evaluateOperationalClosure>,
  capability: ProviderCapability,
) {
  return snapshot.targets.find((target) => target.capability === capability)!;
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function clone<T>(value: T): T {
  return structuredClone(value);
}
