import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

const workflow = readFileSync(
  resolve(process.cwd(), ".github/workflows/browserstack-whatsapp-device-qualification.yml"),
  "utf8",
);

test("device qualification is manual, protected, read-only, and targets a dedicated persistent phone", () => {
  assert.match(workflow, /^on:\n  workflow_dispatch:$/m);
  assert.doesNotMatch(workflow, /^\s+(?:push|pull_request|workflow_run|schedule):/m);
  assert.match(workflow, /^permissions:\n  actions: read\n  contents: read$/m);
  assert.match(workflow, /environment: staging-device-qualification/);
  assert.match(workflow, /BROWSERSTACK_DEVICE_ID/);
  assert.match(workflow, /BROWSERSTACK_DEVICE_SIM_PHONE/);
  assert.match(workflow, /BROWSERSTACK_DEVICE_PERSISTENCE_CONFIRMED/);
  assert.match(workflow, /must retain WhatsApp app\/account state between sessions/);
});

test("device qualification consumes the exact successful backend artifact and exact commit", () => {
  assert.match(workflow, /run\.name !== "WhatsApp Staging Qualification"/);
  assert.match(workflow, /run\.head_sha\?\.toLowerCase\(\) !== process\.env\.GITHUB_SHA\.toLowerCase\(\)/);
  assert.match(workflow, /run\.status !== "completed" \|\| run\.conclusion !== "success"/);
  assert.match(workflow, /name: neo-whatsapp-staging-e2e-v2/);
  assert.match(workflow, /run-id: \$\{\{ vars\.DEVICE_QUALIFICATION_STAGING_CI_RUN_ID \}\}/);
  assert.match(workflow, /run: npm run e2e:device:whatsapp/);
});

test("device qualification uploads fixed signed evidence and screenshots without deployment or production providers", () => {
  assert.match(workflow, /name: neo-whatsapp-device-e2e-v1/);
  assert.match(workflow, /path: artifacts\/whatsapp-device-e2e/);
  assert.match(workflow, /if-no-files-found: error/);
  assert.match(workflow, /overwrite: false/);
  assert.match(workflow, /performs no production deployment/);
  assert.doesNotMatch(workflow, /\bcurl\b|\bssh\b|coolify|kubectl|docker\s+(?:push|run)/i);
  assert.doesNotMatch(workflow, /secrets\.(?:META_|PAYSTACK_|FLUTTERWAVE_|KWIK_|SENDBOX_|DOJAH_)/);
});
