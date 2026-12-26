import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const workflow = readFileSync(
  new URL("../../../.github/workflows/staging-whatsapp-qualification.yml", import.meta.url),
  "utf8",
);

test("staging qualification is manual, protected, and read-only", () => {
  assert.match(workflow, /^on:\n  workflow_dispatch:$/m);
  assert.doesNotMatch(workflow, /^\s+(?:push|pull_request|workflow_run|schedule):/m);
  assert.match(workflow, /^permissions:\n  contents: read$/m);
  assert.match(workflow, /environment: staging-qualification/);
  assert.match(workflow, /cancel-in-progress: false/);
  assert.doesNotMatch(workflow, /^\s+(?:actions|deployments|id-token|packages|statuses): write$/m);
});

test("staging qualification binds a protected ref, commit, release, image, database, and run UUID", () => {
  for (const binding of [
    "QUALIFICATION_ALLOWED_REF",
    "QUALIFICATION_COMMIT_SHA",
    "QUALIFICATION_STAGING_BASE_URL",
    "QUALIFICATION_RUN_UUID",
    "QUALIFICATION_APPLICATION_RELEASE",
    "QUALIFICATION_IMAGE_DIGEST",
    "QUALIFICATION_STAGING_DATABASE_TARGET_SHA256",
    "QUALIFICATION_PRODUCT_QUERY",
    "QUALIFICATION_ATTESTATION_KEY_ID",
  ]) {
    assert.match(workflow, new RegExp(`vars\\.${binding}\\b`), binding);
  }
  assert.match(workflow, /process\.env\.GITHUB_REF !== process\.env\.QUALIFICATION_ALLOWED_REF/);
  assert.match(workflow, /process\.env\.GITHUB_SHA\.toLowerCase\(\) !== process\.env\.QUALIFICATION_COMMIT_SHA\.toLowerCase\(\)/);
  assert.match(workflow, /WHATSAPP_E2E_EXPECTED_COMMIT_SHA: \$\{\{ github\.sha \}\}/);
  assert.match(workflow, /STAGING_QUALIFICATION_ENV_FILE: \$\{\{ secrets\.STAGING_QUALIFICATION_ENV_FILE \}\}/);
  assert.match(workflow, /WHATSAPP_E2E_ATTESTATION_PRIVATE_KEY: \$\{\{ secrets\.QUALIFICATION_ATTESTATION_PRIVATE_KEY \}\}/);
});

test("staging qualification runs the real gate and uploads only its fixed signed artifact", () => {
  assert.match(workflow, /uses: actions\/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7\.0\.1/);
  assert.match(workflow, /uses: actions\/setup-node@820762786026740c76f36085b0efc47a31fe5020 # v7\.0\.1/);
  assert.match(workflow, /run: npm run e2e:staging:whatsapp/);
  assert.match(workflow, /uses: actions\/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a # v7\.0\.1/);
  assert.match(workflow, /name: neo-whatsapp-staging-e2e-v2/);
  assert.match(workflow, /path: platform\/neo-api\/artifacts\/whatsapp-staging-e2e\/evidence\.json/);
  assert.match(workflow, /if-no-files-found: error/);
  assert.match(workflow, /overwrite: false/);
  assert.doesNotMatch(workflow, /\bcurl\b|\bssh\b|coolify|kubectl|docker\s+(?:push|run)/i);
});

test("staging qualification cannot target production or move money", () => {
  assert.match(workflow, /PRODUCTION_WABA_ID/);
  assert.match(workflow, /PRODUCTION_PHONE_NUMBER_ID/);
  assert.match(workflow, /PRODUCTION_BUYER_CHECKOUT_FLOW_ID/);
  assert.match(workflow, /explicit staging HTTPS endpoint/);
  assert.match(workflow, /performs no production deployment/);
  assert.doesNotMatch(workflow, /CLOSED_BETA_REAL_MONEY_ENABLED:\s*true|PAYOUT_TRANSFERS_ENABLED:\s*true|PAYMENT_REFUNDS_ENABLED:\s*true/);
});
