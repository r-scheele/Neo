import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

const workflow = readFileSync(
  new URL("../../../.github/workflows/physical-android-whatsapp-device-qualification.yml", import.meta.url),
  "utf8",
);
const runner = readFileSync(
  resolve(process.cwd(), "scripts/physical-android-whatsapp-device-e2e.ts"),
  "utf8",
);

test("device qualification is manual, protected, and targets an owner-approved physical Android", () => {
  assert.match(workflow, /^on:\n  workflow_dispatch:$/m);
  assert.doesNotMatch(workflow, /^\s+(?:push|pull_request|workflow_run|schedule):/m);
  assert.match(workflow, /^permissions:\n  actions: read\n  contents: read$/m);
  assert.match(workflow, /environment: staging-device-qualification/);
  assert.match(workflow, /runs-on: \[self-hosted, neo-whatsapp-device\]/);
  assert.match(workflow, /ANDROID_DEVICE_SERIAL/);
  assert.match(workflow, /ANDROID_DEVICE_SIM_PHONE/);
  assert.match(workflow, /ANDROID_DEVICE_OWNER_APPROVED/);
  assert.match(workflow, /ANDROID_DEVICE_PERSONAL_DATA_PROTECTED/);
  assert.match(workflow, /owner-approved USB-connected physical Android/);
});

test("device qualification preserves the existing phone and uses only loopback Appium over USB", () => {
  assert.match(workflow, /ANDROID_DEVICE_APPIUM_SERVER_URL: http:\/\/127\.0\.0\.1:4723\/wd\/hub/);
  assert.match(workflow, /adb.*get-state/s);
  assert.match(workflow, /appium --address 127\.0\.0\.1 --port 4723 --base-path \/wd\/hub/);
  assert.match(workflow, /The phone was not reset/);
  assert.doesNotMatch(workflow, /factory.?reset|pm clear|uninstall|wipe-data/i);
});

test("physical Android runner rejects emulators and verifies the exact existing WhatsApp installation", () => {
  assert.match(runner, /getprop", "ro\.kernel\.qemu/);
  assert.match(runner, /getprop", "ro\.boot\.qemu/);
  assert.match(runner, /ranchu\|goldfish/);
  assert.match(runner, /get-devpath/);
  assert.match(runner, /\^usb:/);
  assert.match(runner, /pm", "path", options\.appPackage/);
  assert.match(runner, /dumpsys", "package", options\.appPackage/);
  assert.match(runner, /"global", "zen_mode"/);
  assert.match(runner, /"appium:noReset": true/);
  assert.doesNotMatch(runner, /factory.?reset|pm clear|uninstall|wipe-data|browserstack/i);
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
  assert.match(workflow, /name: neo-whatsapp-device-e2e-v2/);
  assert.match(workflow, /path: platform\/neo-api\/artifacts\/whatsapp-device-e2e/);
  assert.match(workflow, /if-no-files-found: error/);
  assert.match(workflow, /overwrite: false/);
  assert.match(workflow, /performs no production deployment/);
  assert.doesNotMatch(workflow, /\bssh\b|coolify|kubectl|docker\s+(?:push|run)/i);
  assert.doesNotMatch(workflow, /secrets\.(?:META_|PAYSTACK_|FLUTTERWAVE_|KWIK_|SENDBOX_|DOJAH_)/);
  assert.doesNotMatch(workflow, /browserstack/i);
});
