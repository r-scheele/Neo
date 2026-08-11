import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

const workflowPath = resolve(process.cwd(), ".github/workflows/production-promotion.yml");
const workflow = readFileSync(workflowPath, "utf8");
const authorize = section("  authorize-production-promotion:", "  authorize-closed-beta-lab-promotion:");
const labAuthorize = section("  authorize-closed-beta-lab-promotion:", "  manual-promotion-hold:");
const manualHold = workflow.slice(workflow.indexOf("  manual-promotion-hold:"));

test("production promotion is manual-dispatch only and has read-only repository permissions", () => {
  assert.match(workflow, /^on:\n  workflow_dispatch:/m);
  assert.doesNotMatch(workflow, /^\s+(?:push|pull_request|workflow_run|schedule):/m);
  assert.match(workflow, /^permissions:\n  actions: read\n  contents: read$/m);
  assert.doesNotMatch(workflow, /^\s+(?:deployments|id-token|packages|statuses): write$/m);
  assert.match(workflow, /environment: production-promotion/g);
  assert.match(workflow, /cancel-in-progress: false/);
});

test("authorization consumes fixed signed backend and physical-Android artifacts through offline verifiers", () => {
  assert.match(authorize, /uses: actions\/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7\.0\.1/);
  assert.match(authorize, /uses: actions\/download-artifact@3e5f45b2cfb9172054b4087a40e8e0b5a5461e7c # v8\.0\.1/);
  assert.match(authorize, /uses: actions\/setup-node@249970729cb0ef3589644e2896645e5dc5ba9c38 # v6\.4\.0/);
  assert.match(authorize, /name: neo-whatsapp-staging-e2e-v2/);
  assert.match(authorize, /name: neo-whatsapp-device-e2e-v2/);
  assert.match(authorize, /run-id: \$\{\{ vars\.PROMOTION_QUALIFICATION_CI_RUN_ID \}\}/);
  assert.match(authorize, /github-token: \$\{\{ github\.token \}\}/);
  assert.match(authorize, /run: npm run e2e:staging:verify-evidence/);
  assert.match(authorize, /run: npm run e2e:device:verify-evidence/);
  assert.match(authorize, /WHATSAPP_E2E_ATTESTATION_PUBLIC_KEY: \$\{\{ secrets\.PROMOTION_ATTESTATION_PUBLIC_KEY \}\}/);
  assert.doesNotMatch(authorize, /ATTESTATION_PRIVATE_KEY/);
  assert.doesNotMatch(authorize, /continue-on-error|\|\|\s*true/);
});

test("the verifier receives every independently protected target and provenance input", () => {
  const requiredBindings = [
    "PROMOTION_ATTESTATION_KEY_ID",
    "PROMOTION_QUALIFICATION_RUN_UUID",
    "PROMOTION_QUALIFICATION_NOT_BEFORE",
    "PROMOTION_APPLICATION_RELEASE",
    "PROMOTION_COMMIT_SHA",
    "PROMOTION_IMAGE_DIGEST",
    "PROMOTION_STAGING_BASE_URL",
    "PROMOTION_STAGING_DATABASE_TARGET_SHA256",
    "PROMOTION_STAGING_PROVIDER_ENVIRONMENT",
    "PROMOTION_STAGING_WABA_ID",
    "PROMOTION_STAGING_PHONE_NUMBER_ID",
    "PROMOTION_STAGING_FLOW_ID",
    "PROMOTION_STAGING_PROVIDER_TARGETS_JSON",
    "PROMOTION_QUALIFICATION_CI_WORKFLOW",
    "PROMOTION_QUALIFICATION_CI_RUN_ID",
    "PROMOTION_QUALIFICATION_CI_RUN_ATTEMPT",
    "PROMOTION_QUALIFICATION_CI_JOB",
    "PROMOTION_QUALIFICATION_CI_REF",
    "PROMOTION_DEVICE_ATTESTATION_KEY_ID",
    "PROMOTION_DEVICE_QUALIFICATION_RUN_UUID",
    "PROMOTION_DEVICE_QUALIFICATION_NOT_BEFORE",
    "PROMOTION_DEVICE_CI_WORKFLOW",
    "PROMOTION_DEVICE_CI_RUN_ID",
    "PROMOTION_DEVICE_CI_RUN_ATTEMPT",
    "PROMOTION_DEVICE_CI_JOB",
    "PROMOTION_DEVICE_CI_REF",
    "PROMOTION_CONSUMPTION_ENABLED",
  ];
  for (const binding of requiredBindings) assert.match(authorize, new RegExp(`vars\\.${binding}\\b`), binding);

  assert.match(authorize, /ref: \$\{\{ vars\.PROMOTION_COMMIT_SHA \}\}/);
  assert.match(authorize, /persist-credentials: false/);
  assert.match(authorize, /sha256ReleaseQualificationJson\(flow\)/);
  assert.match(authorize, /sha256ReleaseQualificationValue\(readFileSync\("scripts\/staging-whatsapp-e2e\.ts"\)\)/);
  assert.match(authorize, /run\.head_sha\?\.toLowerCase\(\) !== process\.env\.WHATSAPP_E2E_EXPECTED_COMMIT_SHA/);
  assert.match(authorize, /run\.conclusion !== "success"/);
  assert.match(authorize, /device-qualification-run\.json/);
  assert.match(authorize, /run\.head_sha\?\.toLowerCase\(\) !== process\.env\.WHATSAPP_DEVICE_E2E_EXPECTED_COMMIT_SHA/);
  assert.match(authorize, /secrets\.PROMOTION_DEVICE_ATTESTATION_PUBLIC_KEY/);
});

test("closed-beta Lab authorization is exact-main-CI bound and cannot authorize public or provider expansion", () => {
  assert.match(workflow, /authorize-closed-beta-lab-candidate/);
  assert.match(labAuthorize, /CLOSED_BETA_LAB_PROMOTION_ENABLED: \$\{\{ vars\.CLOSED_BETA_LAB_PROMOTION_ENABLED \}\}/);
  assert.match(labAuthorize, /PROMOTION_APPLICATION_RELEASE: \$\{\{ vars\.PROMOTION_APPLICATION_RELEASE \}\}/);
  assert.match(labAuthorize, /PROMOTION_COMMIT_SHA: \$\{\{ vars\.PROMOTION_COMMIT_SHA \}\}/);
  assert.match(labAuthorize, /PROMOTION_LAB_CI_RUN_ID: \$\{\{ vars\.PROMOTION_LAB_CI_RUN_ID \}\}/);
  assert.match(labAuthorize, /PROMOTION_LAB_CI_RUN_ATTEMPT: \$\{\{ vars\.PROMOTION_LAB_CI_RUN_ATTEMPT \}\}/);
  assert.match(labAuthorize, /ref: \$\{\{ vars\.PROMOTION_COMMIT_SHA \}\}/);
  assert.match(labAuthorize, /persist-credentials: false/);
  assert.match(labAuthorize, /run: npm run release:verify:closed-beta-lab/);
  assert.match(labAuthorize, /name: neo-closed-beta-lab-promotion-v1/);
  assert.match(labAuthorize, /closed-beta only/);
  assert.match(labAuthorize, /does not authorize public promotion, provider activation, or real-money expansion/);
  assert.match(labAuthorize, /This workflow does not deploy it/);
  assert.doesNotMatch(labAuthorize, /PROMOTION_CONSUMPTION_ENABLED|verify-evidence|download-artifact|ATTESTATION_PRIVATE_KEY/);
});

test("manual hold disables consumption and can never be mistaken for authorization", () => {
  assert.match(manualHold, /inputs\.mode == 'manual-hold'/);
  assert.match(manualHold, /PROMOTION_CONSUMPTION_ENABLED.*!= "false"/s);
  assert.match(manualHold, /Staging isolation and qualification checks remain unchanged/);
  assert.match(manualHold, /no authorization was issued/);
  assert.equal((manualHold.match(/exit 1/g) ?? []).length >= 2, true);
  assert.doesNotMatch(manualHold, /verify-evidence|download-artifact|authorize-attested-candidate/);
});

test("workflow authorizes only and contains no deployment or provider execution path", () => {
  assert.match(authorize, /This workflow does not deploy it/);
  assert.doesNotMatch(workflow, /\bcurl\b|\bssh\b|coolify|kubectl|docker\s+(?:push|run)|providers:canary|whatsapp:smoke|meta:.*canary/i);
  assert.doesNotMatch(workflow, /secrets\.(?:META_|PAYSTACK_|FLUTTERWAVE_|KWIK_|SENDBOX_|DOJAH_)/);
});

function section(start: string, end: string): string {
  const startIndex = workflow.indexOf(start);
  const endIndex = workflow.indexOf(end);
  assert.notEqual(startIndex, -1, `Missing workflow section ${start}`);
  assert.notEqual(endIndex, -1, `Missing workflow section ${end}`);
  return workflow.slice(startIndex, endIndex);
}
