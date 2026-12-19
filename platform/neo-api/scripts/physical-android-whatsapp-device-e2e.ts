import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEVICE_RELEASE_RUNNER_VERSION,
  hashDeviceReleaseValue,
  normalizeDeviceReleaseTarget,
  signDeviceReleaseEvidence,
  verifyStagingDeviceChat,
  type DeviceReleaseCoverage,
  type DeviceReleaseScenarioEvidence,
} from "../src/shared/device-release-qualification";
import { openDatabase, type AppDatabase } from "../src/shared/db";
import { envSourceFromDotEnv, readEnv } from "../src/shared/env";
import { normalizeNigerianWhatsAppPhone } from "../src/shared/phone";
import { databaseTargetSha256, parseReleaseQualificationEvidence, sha256ReleaseQualificationJson, sha256ReleaseQualificationValue, verifyReleaseQualificationEvidence, type ReleaseQualificationTarget } from "../src/shared/release-qualification";

const SCENARIOS_PATH = resolve(process.cwd(), "assets/whatsapp-device-e2e/scenarios.json");
const FLOW_ASSET_PATH = resolve(process.cwd(), "assets/whatsapp-flows/buyer-checkout.json");
const RUNNER_SOURCE_PATH = fileURLToPath(import.meta.url);
const GENERIC_ERROR = "Something went wrong. Try again later.";
const POLL_INTERVAL_MS = 1_000;
const RESPONSE_TIMEOUT_MS = 45_000;
const execFile = promisify(execFileCallback);

type ScenarioFile = {
  version: "neo-whatsapp-device-scenarios-v1";
  scenarios: Scenario[];
};

type Scenario = {
  id: string;
  coverage: DeviceReleaseCoverage[];
  steps: ScenarioStep[];
};

type ScenarioStep =
  | {
      action: "send";
      text: string;
      expectNewText?: string[];
      expectAnyNewText?: string[];
      expectReply?: boolean;
      forbidNewText?: string[];
    }
  | {
      action: "tap";
      text: string;
      expectNewText?: string[];
      expectAnyNewText?: string[];
      forbidNewText?: string[];
    }
  | { action: "screenshot"; name: string }
  | { action: "back" };

type Options = {
  adbPath: string;
  deviceSerial: string;
  manufacturer: string;
  deviceName: string;
  osVersion: string;
  simPhone: string;
  simOwnershipConfirmed: boolean;
  ownerApprovedDevice: boolean;
  personalDataProtected: boolean;
  neoPhone: string;
  appPackage: "com.whatsapp" | "com.whatsapp.w4b";
  appActivity: string;
  appVersion: string;
  appiumServerUrl: URL;
  baseUrl: URL;
  qualificationRunId: string;
  expectedRelease: string;
  expectedCommitSha: string;
  expectedImageDigest: string;
  stagingEvidencePath: string;
  evidencePath: string;
  artifactDir: string;
  attestationPrivateKey: string;
  attestationKeyId: string;
};

type PhysicalAndroid = {
  usbPath: string;
  manufacturer: string;
  deviceName: string;
  osVersion: string;
  appVersion: string;
};

type CommerceCounts = {
  orders: number;
  payments: number;
  shipments: number;
  inventoryReservations: number;
};

export async function runPhysicalAndroidQualification(source = envSourceFromDotEnv(), githubSha = process.env.GITHUB_SHA): Promise<void> {
const env = readEnv(source);
const options = readOptions(source, githubSha);
const scenariosSource = await readFile(SCENARIOS_PATH);
const scenarios = parseScenarios(JSON.parse(scenariosSource.toString("utf8")) as unknown);
const stagingEvidenceSource = await readFile(options.stagingEvidencePath);
const stagingEvidence = parseReleaseQualificationEvidence(JSON.parse(stagingEvidenceSource.toString("utf8")));
const stagePhoneId = required(env.META_WHATSAPP_PHONE_NUMBER_ID, "META_WHATSAPP_PHONE_NUMBER_ID");
const stageWabaId = required(env.META_WHATSAPP_BUSINESS_ACCOUNT_ID, "META_WHATSAPP_BUSINESS_ACCOUNT_ID");
const stageFlowId = required(env.META_WHATSAPP_BUYER_CHECKOUT_FLOW_ID, "META_WHATSAPP_BUYER_CHECKOUT_FLOW_ID");
const verifiedTarget = stagingEvidence.payload.target;
assert(env.APP_ENV === "staging", "Device qualification requires APP_ENV=staging.");
assert(verifiedTarget.ci.runId === required(source.STAGING_QUALIFICATION_RUN_ID, "STAGING_QUALIFICATION_RUN_ID"), "The staging evidence is from a different CI run.");
assert(verifiedTarget.meta.phoneNumberIdSha256 === sha256ReleaseQualificationValue(stagePhoneId)
  && verifiedTarget.meta.wabaIdSha256 === sha256ReleaseQualificationValue(stageWabaId)
  && verifiedTarget.meta.flowIdSha256 === sha256ReleaseQualificationValue(stageFlowId), "Staging evidence does not match the configured Meta targets.");
assert(verifiedTarget.sharedWabaAcknowledged === Boolean(env.STAGING_ACKNOWLEDGED_SHARED_WABA_ID)
  && verifiedTarget.providerEnvironment === env.PROVIDER_CERTIFICATION_ENVIRONMENT, "Staging evidence does not match the environment.");
verifyReleaseQualificationEvidence(stagingEvidence, {
  target: verifiedTarget,
  qualificationRunId: stagingEvidence.payload.qualificationRunId,
  keyId: required(source.WHATSAPP_E2E_ATTESTATION_KEY_ID, "WHATSAPP_E2E_ATTESTATION_KEY_ID"),
  publicKey: required(source.WHATSAPP_E2E_ATTESTATION_PUBLIC_KEY, "WHATSAPP_E2E_ATTESTATION_PUBLIC_KEY"),
  notBefore: new Date(Date.now() - 24 * 60 * 60 * 1000),
});
const startedAt = new Date().toISOString();

assert(stagingEvidence.version === "neo-whatsapp-staging-e2e-v2", "The device gate requires the signed v2 staging artifact.");
assert(stagingEvidence.payload?.target?.release === options.expectedRelease, "The staging artifact release does not match the device candidate.");
assert(stagingEvidence.payload?.target?.commitSha === options.expectedCommitSha, "The staging artifact commit does not match the device candidate.");
assert(stagingEvidence.payload?.target?.imageDigest === options.expectedImageDigest, "The staging artifact image does not match the device candidate.");
assert(stagingEvidence.payload?.target?.endpointOrigin === options.baseUrl.origin, "The staging artifact endpoint does not match the device candidate.");
assert(options.ownerApprovedDevice, "The owner must approve this physical Android for qualification.");
assert(options.simOwnershipConfirmed, "The owner must confirm the test SIM is installed and available.");
assert(options.personalDataProtected, "Hide notifications and prepare the active Neo chat before capturing evidence.");
const databaseUrl = required(env.DATABASE_URL, "DATABASE_URL");
const db = openDatabase(databaseUrl);
let session: PhysicalAndroidSession | null = null;
try {
  assert(await databaseTargetSha256(db, databaseUrl) === verifiedTarget.databaseTargetSha256,
    "The Android qualification database does not match the signed staging target.");
  assert(options.simPhone === normalizeNigerianWhatsAppPhone(required(env.META_WHATSAPP_TEST_RECIPIENT_PHONE, "META_WHATSAPP_TEST_RECIPIENT_PHONE"))
    && env.STAGING_ALLOWED_RECIPIENT_PHONES?.includes(options.simPhone),
  "The phone's confirmed SIM must be the allowlisted Meta staging recipient.");
  await assertRuntimeHealth(options, verifiedTarget);
  const verifiedChat = await verifyStagingDeviceChat(stagePhoneId, options.neoPhone, async (id) => {
    const version = env.META_GRAPH_API_VERSION ?? "v25.0";
    assert(/^v[0-9]+\.[0-9]+$/.test(version), "Invalid Meta Graph API version.");
    const url = new URL(`https://graph.facebook.com/${version}/${encodeURIComponent(id)}`);
    url.searchParams.set("fields", "id,display_phone_number");
    const response = await fetch(url, {
      headers: { authorization: `Bearer ${required(env.META_WHATSAPP_ACCESS_TOKEN, "META_WHATSAPP_ACCESS_TOKEN")}` },
      redirect: "error", signal: AbortSignal.timeout(15_000),
    });
    assert(response.ok, "Meta could not verify the staging phone.");
    return record(await response.json());
  });
  const device = await inspectPhysicalAndroid(options);
  const before = await commerceCounts(db);
  session = await PhysicalAndroidSession.start(options);
  await session.openChat(verifiedChat, options.appPackage);
  const initialSource = await session.source();
  assertAuthenticatedOfficialClient(initialSource, options.appPackage);

  const scenarioEvidence: DeviceReleaseScenarioEvidence[] = [];
  let genericErrorObserved = false;
  for (const scenario of scenarios.scenarios) {
    const result = await runScenario(session, options, scenario);
    genericErrorObserved ||= result.genericErrorObserved;
    scenarioEvidence.push(result.evidence);
  }
  assert(!genericErrorObserved, "A device journey displayed WhatsApp's generic error surface.");

  const after = await commerceCounts(db);
  assert(after.orders === before.orders, "The device release gate created an order.");
  assert(after.payments === before.payments, "The device release gate created a payment.");
  assert(after.shipments === before.shipments, "The device release gate created a shipment.");
  assert(after.inventoryReservations === before.inventoryReservations, "The device release gate reserved inventory.");

  const completedAt = new Date().toISOString();
  const target = normalizeDeviceReleaseTarget({
    release: options.expectedRelease,
    commitSha: options.expectedCommitSha,
    imageDigest: options.expectedImageDigest,
    endpointOrigin: options.baseUrl.origin,
    stagingQualificationEvidenceSha256: hashDeviceReleaseValue(stagingEvidenceSource),
    flowAssetSha256: sha256ReleaseQualificationJson(JSON.parse(await readFile(FLOW_ASSET_PATH, "utf8"))),
    scenariosSha256: hashDeviceReleaseValue(scenariosSource),
    runner: {
      version: DEVICE_RELEASE_RUNNER_VERSION,
      sourceSha256: hashDeviceReleaseValue(await readFile(RUNNER_SOURCE_PATH)),
    },
    ci: {
      provider: "github-actions",
      repository: required(source.GITHUB_REPOSITORY, "GITHUB_REPOSITORY"),
      workflow: required(source.GITHUB_WORKFLOW, "GITHUB_WORKFLOW"),
      runId: required(source.GITHUB_RUN_ID, "GITHUB_RUN_ID"),
      runAttempt: positiveInteger(required(source.GITHUB_RUN_ATTEMPT, "GITHUB_RUN_ATTEMPT"), "GITHUB_RUN_ATTEMPT"),
      job: required(source.GITHUB_JOB, "GITHUB_JOB"),
      ref: required(source.GITHUB_REF, "GITHUB_REF"),
    },
  });
  const evidence = signDeviceReleaseEvidence({
    outcome: "passed",
    qualificationRunId: options.qualificationRunId,
    startedAt,
    completedAt,
    durationMs: Date.parse(completedAt) - Date.parse(startedAt),
    target,
    physicalAndroid: {
      sessionIdSha256: hashDeviceReleaseValue(session.id),
      deviceSerialSha256: hashDeviceReleaseValue(options.deviceSerial),
      usbPathSha256: hashDeviceReleaseValue(device.usbPath),
      manufacturer: device.manufacturer,
      deviceName: device.deviceName,
      osVersion: device.osVersion,
      realHardware: true,
      ownerApprovedDevice: true,
      usbConnected: true,
      simPhoneSha256: hashDeviceReleaseValue(options.simPhone),
      simOwnershipConfirmed: true,
      appPackage: options.appPackage,
      appVersion: device.appVersion,
      appStatePreserved: true,
      accountAuthenticated: true,
      personalDataProtected: true,
      sessionStatus: "passed",
    },
    assertions: {
      stagingHttpsOnly: true,
      dedicatedStagingConversation: true,
      officialWhatsAppClient: true,
      noGenericError: true,
      noOrderCreated: true,
      noPaymentCreated: true,
      noShipmentCreated: true,
      noInventoryReserved: true,
      scenarios: scenarioEvidence,
    },
  }, {
    privateKey: options.attestationPrivateKey,
    keyId: options.attestationKeyId,
  });

  await mkdir(dirname(options.evidencePath), { recursive: true, mode: 0o700 });
  await writeFile(options.evidencePath, `${JSON.stringify(evidence, null, 2)}\n`, { mode: 0o600 });
  console.log(JSON.stringify({
    outcome: "passed",
    evidenceVersion: evidence.version,
    evidencePath: options.evidencePath,
    evidenceSha256: sha256ReleaseQualificationJson(evidence),
    sessionIdSha256: evidence.payload.physicalAndroid.sessionIdSha256,
    scenarios: scenarioEvidence.map((scenario) => scenario.id),
  }, null, 2));
} finally {
  if (session) await session.close().catch(() => undefined);
  await db.close();
}
}

async function runScenario(
  session: PhysicalAndroidSession,
  options: Options,
  scenario: Scenario,
): Promise<{ evidence: DeviceReleaseScenarioEvidence; genericErrorObserved: boolean }> {
  const screenshotSha256: string[] = [];
  const transcriptDigests: string[] = [];
  let genericErrorObserved = false;

  for (const [index, step] of scenario.steps.entries()) {
    const before = await session.source();
    transcriptDigests.push(hashDeviceReleaseValue(before));
    if (step.action === "send") {
      await session.sendMessage(step.text, options.appPackage);
      await waitForStepResult(session, before, step);
    } else if (step.action === "tap") {
      await session.tapText(step.text);
      await waitForStepResult(session, before, step);
    } else if (step.action === "back") {
      await session.back();
    } else {
      const screenshot = await session.screenshot();
      const safeName = `${String(index + 1).padStart(2, "0")}-${safeFileName(step.name)}.png`;
      const path = resolve(options.artifactDir, scenario.id, safeName);
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await writeFile(path, screenshot, { mode: 0o600 });
      screenshotSha256.push(hashDeviceReleaseValue(screenshot));
    }
    const after = await session.source();
    transcriptDigests.push(hashDeviceReleaseValue(after));
    genericErrorObserved ||= increasedText(before, after, GENERIC_ERROR);
  }
  assert(screenshotSha256.length > 0, `Scenario ${scenario.id} did not capture screenshot evidence.`);
  return {
    evidence: {
      id: scenario.id,
      coverage: scenario.coverage,
      stepCount: scenario.steps.length,
      screenshotSha256,
      transcriptSha256: hashDeviceReleaseValue(transcriptDigests.join(":")),
      passed: true,
    },
    genericErrorObserved,
  };
}

async function waitForStepResult(
  session: PhysicalAndroidSession,
  before: string,
  step: Extract<ScenarioStep, { action: "send" | "tap" }>,
): Promise<void> {
  const expectedAll = step.expectNewText ?? [];
  const expectedAny = step.expectAnyNewText ?? [];
  const forbidden = [...(step.forbidNewText ?? []), GENERIC_ERROR];
  const baselineMessages = messageNodeCount(before);
  const deadline = Date.now() + RESPONSE_TIMEOUT_MS;
  let lastSource = before;
  while (Date.now() < deadline) {
    await delay(POLL_INTERVAL_MS);
    lastSource = await session.source();
    for (const textValue of forbidden) {
      assert(!increasedText(before, lastSource, textValue), `The device displayed forbidden text: ${textValue}`);
    }
    const allPassed = expectedAll.every((textValue) => increasedText(before, lastSource, textValue));
    const anyPassed = expectedAny.length === 0 || expectedAny.some((textValue) => increasedText(before, lastSource, textValue));
    const replyPassed = step.action !== "send" || step.expectReply !== true
      || messageNodeCount(lastSource) >= baselineMessages + 2;
    if (allPassed && anyPassed && replyPassed) return;
  }
  throw new Error(`Timed out waiting for ${step.action} result. Expected ${[...expectedAll, ...expectedAny].join(", ") || "a new reply"}.`);
}

class PhysicalAndroidSession {
  private constructor(
    readonly id: string,
    private readonly options: Options,
  ) {}

  static async start(options: Options): Promise<PhysicalAndroidSession> {
    const response = await webdriverJson(options, "/wd/hub/session", {
      method: "POST",
      body: JSON.stringify({
        capabilities: {
          alwaysMatch: {
            platformName: "Android",
            "appium:deviceName": options.deviceName,
            "appium:platformVersion": options.osVersion,
            "appium:automationName": "UiAutomator2",
            "appium:udid": options.deviceSerial,
            "appium:appPackage": options.appPackage,
            "appium:appActivity": options.appActivity,
            "appium:noReset": true,
            "appium:skipDeviceInitialization": false,
            "appium:newCommandTimeout": 300,
          },
        },
      }),
    });
    const sessionId = text(response.sessionId) || text(record(response.value).sessionId);
    assert(sessionId, "The local Appium server did not create a physical Android session.");
    return new PhysicalAndroidSession(sessionId, options);
  }

  async openChat(phone: string, appPackage: string): Promise<void> {
    await this.command("/execute/sync", "POST", {
      script: "mobile: deepLink",
      args: [{ url: `whatsapp://send?phone=${phone.replace(/\D/g, "")}`, package: appPackage }],
    });
    await this.waitForElement("id", `${appPackage}:id/entry`, 30_000);
  }

  async sendMessage(value: string, appPackage: string): Promise<void> {
    const entry = await this.waitForElement("id", `${appPackage}:id/entry`, 15_000);
    await this.command(`/element/${encodeURIComponent(entry)}/value`, "POST", { text: value, value: Array.from(value) });
    const send = await this.waitForElement("accessibility id", "Send", 10_000);
    await this.command(`/element/${encodeURIComponent(send)}/click`, "POST", {});
  }

  async tapText(value: string): Promise<void> {
    const literal = xpathLiteral(value);
    const element = await this.waitForElement("xpath", `(//*[@text=${literal} or @content-desc=${literal}])[last()]`, 20_000);
    await this.command(`/element/${encodeURIComponent(element)}/click`, "POST", {});
  }

  async source(): Promise<string> {
    const response = await this.command("/source", "GET");
    return text(response.value);
  }

  async screenshot(): Promise<Buffer> {
    const response = await this.command("/screenshot", "GET");
    const encoded = text(response.value);
    assert(encoded && /^[A-Za-z0-9+/=]+$/.test(encoded), "Appium returned an invalid screenshot.");
    return Buffer.from(encoded, "base64");
  }

  async back(): Promise<void> {
    await this.command("/back", "POST", {});
  }

  async close(): Promise<void> {
    await this.command("", "DELETE");
  }

  private async waitForElement(using: string, value: string, timeoutMs: number): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const response = await this.command("/element", "POST", { using, value });
        const element = record(response.value);
        const id = text(element["element-6066-11e4-a52e-4f735466cecf"]) || text(element.ELEMENT);
        if (id) return id;
      } catch {
        // The UI is asynchronous; retry only until the bounded deadline.
      }
      await delay(POLL_INTERVAL_MS);
    }
    throw new Error(`Appium could not find ${using} ${value}.`);
  }

  private async command(path: string, method: string, body?: unknown): Promise<Record<string, unknown>> {
    return webdriverJson(this.options, `/wd/hub/session/${encodeURIComponent(this.id)}${path}`, {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }
}

async function webdriverJson(options: Options, path: string, init: RequestInit): Promise<Record<string, unknown>> {
  const relativePath = path.replace(/^\/wd\/hub/, "");
  const basePath = options.appiumServerUrl.pathname.replace(/\/$/, "");
  const endpoint = new URL(`${basePath}${relativePath}`, options.appiumServerUrl);
  const response = await fetch(endpoint, {
    ...init,
    headers: {
      "content-type": "application/json",
      ...(init.headers ?? {}),
    },
    signal: AbortSignal.timeout(120_000),
  });
  const payload = await response.json().catch(() => ({})) as Record<string, unknown>;
  const error = text(record(payload.value).error);
  if (!response.ok || error) {
    throw new Error(`Local Appium ${init.method ?? "GET"} ${path} failed (${response.status}): ${error || text(record(payload.value).message) || "unknown error"}`);
  }
  return payload;
}

async function assertRuntimeHealth(options: Options, target: ReleaseQualificationTarget): Promise<void> {
  const healthResponse = await fetch(new URL("/health", options.baseUrl), { signal: AbortSignal.timeout(15_000) });
  const health = await healthResponse.json() as Record<string, unknown>;
  assert(healthResponse.ok && health.ok === true, `Staging /health failed with HTTP ${healthResponse.status}.`);
  assert(health.appEnv === "staging", "Device qualification requires the staging runtime.");
  assert(health.applicationRelease === options.expectedRelease, "Staging is not running the exact release.");
  assert(health.applicationImageDigest === options.expectedImageDigest, "Staging is not running the exact image.");
  assert(health.mockProvidersEnabled === false, "Staging reports mocked providers.");
  const providerResponse = await fetch(new URL("/health/providers", options.baseUrl), { redirect: "error", signal: AbortSignal.timeout(15_000) });
  assert(providerResponse.ok, "Staging provider health is unavailable.");
  const providerHealth = record(await providerResponse.json());
  assert(providerHealth.databaseTargetSha256 === target.databaseTargetSha256
    && providerHealth.certificationEnvironment === target.providerEnvironment, "The serving deployment does not match the signed staging database and certification environment.");
  const ready = await fetch(new URL("/ready", options.baseUrl), { signal: AbortSignal.timeout(15_000) });
  assert(ready.ok, `Staging /ready failed with HTTP ${ready.status}.`);
}

async function inspectPhysicalAndroid(options: Options): Promise<PhysicalAndroid> {
  const state = await adb(options, "get-state");
  assert(state === "device", "The approved Android is not connected and authorized over ADB.");
  const observedSerial = await adb(options, "get-serialno");
  assert(observedSerial === options.deviceSerial, "ADB is controlling a different Android device.");
  const usbPath = await adb(options, "get-devpath");
  assert(/^usb:/i.test(usbPath), "The approved Android must be connected to the qualification runner by USB.");

  const [qemu, bootQemu, hardware, manufacturer, deviceName, osVersion, installedPackage, packageDetails, dndMode] = await Promise.all([
    adbShell(options, "getprop", "ro.kernel.qemu"),
    adbShell(options, "getprop", "ro.boot.qemu"),
    adbShell(options, "getprop", "ro.hardware"),
    adbShell(options, "getprop", "ro.product.manufacturer"),
    adbShell(options, "getprop", "ro.product.model"),
    adbShell(options, "getprop", "ro.build.version.release"),
    adbShell(options, "pm", "path", options.appPackage),
    adbShell(options, "dumpsys", "package", options.appPackage),
    adbShell(options, "settings", "get", "global", "zen_mode"),
  ]);
  assert(qemu !== "1" && bootQemu !== "1" && !/(?:ranchu|goldfish)/i.test(hardware),
    "Emulators cannot produce physical-device release evidence.");
  assert(Boolean(manufacturer && deviceName && osVersion), "Android did not expose its physical device identity.");
  assert(manufacturer === options.manufacturer, "The connected Android manufacturer does not match the protected target.");
  assert(deviceName === options.deviceName, "The connected Android model does not match the protected target.");
  assert(osVersion === options.osVersion, "The connected Android version does not match the protected target.");
  assert(installedPackage.startsWith("package:"), "The configured official WhatsApp package is not installed.");
  assert(["1", "2", "3"].includes(dndMode), "Enable Android Do Not Disturb before qualification to protect personal notifications.");
  const appVersion = packageDetails.match(/^\s*versionName=([^\s]+)\s*$/m)?.[1]?.trim() ?? "";
  assert(Boolean(appVersion), "Android did not expose the installed WhatsApp version.");
  assert(appVersion === options.appVersion, "The installed WhatsApp version does not match the protected target.");
  return { usbPath, manufacturer, deviceName, osVersion, appVersion };
}

async function adb(options: Options, ...args: string[]): Promise<string> {
  const result = await execFile(options.adbPath, ["-s", options.deviceSerial, ...args], {
    encoding: "utf8",
    maxBuffer: 2_000_000,
    timeout: 30_000,
  });
  return result.stdout.trim();
}

async function adbShell(options: Options, ...args: string[]): Promise<string> {
  return adb(options, "shell", ...args);
}

async function commerceCounts(db: AppDatabase): Promise<CommerceCounts> {
  const count = async (table: string, where = "") =>
    Number((await db.queryOne<{ count: number }>(`SELECT COUNT(*) AS count FROM ${table} ${where}`))?.count ?? 0);
  return {
    orders: await count("orders"),
    payments: await count("payments"),
    shipments: await count("shipments"),
    inventoryReservations: await count("inventory_ledger", "WHERE type = 'order_reserved'"),
  };
}

function parseScenarios(value: unknown): ScenarioFile {
  const root = exactRecord(value, "scenarios", ["version", "scenarios"]);
  assert(root.version === "neo-whatsapp-device-scenarios-v1", "Unsupported device scenario version.");
  assert(Array.isArray(root.scenarios) && root.scenarios.length > 0, "Device scenarios must be non-empty.");
  const scenarios = root.scenarios.map((item, index) => {
    const scenario = exactRecord(item, `scenarios[${index}]`, ["id", "coverage", "steps"]);
    const id = safeFileName(requiredText(scenario.id, `scenarios[${index}].id`));
    assert(Array.isArray(scenario.coverage) && scenario.coverage.length > 0, `Scenario ${id} requires coverage.`);
    const coverage = scenario.coverage.map((entry) => {
      const item = requiredText(entry, `Scenario ${id} coverage`);
      assert([
        "buyer", "seller", "flow", "pidgin", "unclear_grammar", "non_commerce",
      ].includes(item), `Scenario ${id} has unsupported coverage ${item}.`);
      return item as DeviceReleaseCoverage;
    });
    assert(new Set(coverage).size === coverage.length, `Scenario ${id} has duplicate coverage.`);
    assert(Array.isArray(scenario.steps) && scenario.steps.length > 0, `Scenario ${id} requires steps.`);
    const steps = scenario.steps.map((step, stepIndex) => parseScenarioStep(step, `${id}.steps[${stepIndex}]`));
    assert(steps.some((step) => step.action === "screenshot"), `Scenario ${id} requires screenshot evidence.`);
    return { id, coverage, steps };
  });
  assert(new Set(scenarios.map((scenario) => scenario.id)).size === scenarios.length, "Device scenarios require unique IDs.");
  return { version: "neo-whatsapp-device-scenarios-v1", scenarios };
}

function parseScenarioStep(value: unknown, label: string): ScenarioStep {
  const candidate = record(value);
  const action = requiredText(candidate.action, `${label}.action`);
  if (action === "screenshot") {
    exactRecord(value, label, ["action", "name"]);
    return { action, name: requiredText(candidate.name, `${label}.name`) };
  }
  if (action === "back") {
    exactRecord(value, label, ["action"]);
    return { action };
  }
  assert(action === "send" || action === "tap", `${label}.action is unsupported.`);
  const allowed = action === "send"
    ? ["action", "text", "expectNewText", "expectAnyNewText", "expectReply", "forbidNewText"]
    : ["action", "text", "expectNewText", "expectAnyNewText", "forbidNewText"];
  const step = exactRecord(value, label, allowed, ["action", "text"]);
  const result = {
    action,
    text: requiredText(step.text, `${label}.text`),
    ...optionalStringList(step.expectNewText, `${label}.expectNewText`),
    ...optionalAnyStringList(step.expectAnyNewText, `${label}.expectAnyNewText`),
    ...optionalForbiddenList(step.forbidNewText, `${label}.forbidNewText`),
  };
  if (action === "send") {
    assert(step.expectReply === undefined || typeof step.expectReply === "boolean", `${label}.expectReply must be boolean.`);
    return { ...result, action, ...(step.expectReply === undefined ? {} : { expectReply: step.expectReply }) };
  }
  return { ...result, action };
}

function optionalStringList(value: unknown, label: string): { expectNewText?: string[] } {
  return value === undefined ? {} : { expectNewText: stringList(value, label) };
}

function optionalAnyStringList(value: unknown, label: string): { expectAnyNewText?: string[] } {
  return value === undefined ? {} : { expectAnyNewText: stringList(value, label) };
}

function optionalForbiddenList(value: unknown, label: string): { forbidNewText?: string[] } {
  return value === undefined ? {} : { forbidNewText: stringList(value, label) };
}

function stringList(value: unknown, label: string): string[] {
  assert(Array.isArray(value) && value.length > 0, `${label} must be a non-empty array.`);
  const result = value.map((item, index) => requiredText(item, `${label}[${index}]`));
  assert(new Set(result).size === result.length, `${label} contains duplicates.`);
  return result;
}

function readOptions(source: Record<string, string | undefined>, githubSha: string | undefined): Options {
  const baseUrl = new URL(required(source.WHATSAPP_DEVICE_E2E_BASE_URL, "WHATSAPP_DEVICE_E2E_BASE_URL"));
  baseUrl.pathname = "/";
  baseUrl.search = "";
  baseUrl.hash = "";
  assert(baseUrl.protocol === "https:" && /(?:^|[.-])(?:staging|stage|preprod|sandbox|test)(?:[.-]|$)/i.test(baseUrl.hostname),
    "The device gate requires an explicit staging HTTPS endpoint.");
  const appiumServerUrl = new URL(source.ANDROID_DEVICE_APPIUM_SERVER_URL?.trim() || "http://127.0.0.1:4723/wd/hub");
  assert(appiumServerUrl.protocol === "http:" && ["127.0.0.1", "localhost", "::1"].includes(appiumServerUrl.hostname),
    "The physical-device gate requires a loopback Appium server.");
  const appPackage = required(source.ANDROID_DEVICE_WHATSAPP_APP_PACKAGE, "ANDROID_DEVICE_WHATSAPP_APP_PACKAGE");
  assert(appPackage === "com.whatsapp" || appPackage === "com.whatsapp.w4b", "Use an official WhatsApp Android package.");
  const simPhone = normalizeNigerianWhatsAppPhone(required(source.ANDROID_DEVICE_SIM_PHONE, "ANDROID_DEVICE_SIM_PHONE"));
  return {
    adbPath: source.ANDROID_DEVICE_ADB_PATH?.trim() || "adb",
    deviceSerial: required(source.ANDROID_DEVICE_SERIAL, "ANDROID_DEVICE_SERIAL"),
    manufacturer: required(source.ANDROID_DEVICE_MANUFACTURER, "ANDROID_DEVICE_MANUFACTURER"),
    deviceName: required(source.ANDROID_DEVICE_NAME, "ANDROID_DEVICE_NAME"),
    osVersion: required(source.ANDROID_DEVICE_OS_VERSION, "ANDROID_DEVICE_OS_VERSION"),
    simPhone,
    simOwnershipConfirmed: requiredTrue(source.ANDROID_DEVICE_SIM_OWNERSHIP_CONFIRMED, "ANDROID_DEVICE_SIM_OWNERSHIP_CONFIRMED"),
    ownerApprovedDevice: requiredTrue(source.ANDROID_DEVICE_OWNER_APPROVED, "ANDROID_DEVICE_OWNER_APPROVED"),
    personalDataProtected: requiredTrue(source.ANDROID_DEVICE_PERSONAL_DATA_PROTECTED, "ANDROID_DEVICE_PERSONAL_DATA_PROTECTED"),
    neoPhone: normalizeNigerianWhatsAppPhone(required(source.WHATSAPP_DEVICE_E2E_NEO_PHONE, "WHATSAPP_DEVICE_E2E_NEO_PHONE")),
    appPackage,
    appActivity: required(source.ANDROID_DEVICE_WHATSAPP_APP_ACTIVITY, "ANDROID_DEVICE_WHATSAPP_APP_ACTIVITY"),
    appVersion: required(source.ANDROID_DEVICE_WHATSAPP_APP_VERSION, "ANDROID_DEVICE_WHATSAPP_APP_VERSION"),
    appiumServerUrl,
    baseUrl,
    qualificationRunId: uuid(required(source.WHATSAPP_DEVICE_E2E_QUALIFICATION_RUN_ID, "WHATSAPP_DEVICE_E2E_QUALIFICATION_RUN_ID")),
    expectedRelease: required(source.WHATSAPP_DEVICE_E2E_EXPECTED_RELEASE, "WHATSAPP_DEVICE_E2E_EXPECTED_RELEASE"),
    expectedCommitSha: commitSha(required(source.WHATSAPP_DEVICE_E2E_EXPECTED_COMMIT_SHA, "WHATSAPP_DEVICE_E2E_EXPECTED_COMMIT_SHA"), githubSha),
    expectedImageDigest: imageDigest(required(source.WHATSAPP_DEVICE_E2E_EXPECTED_IMAGE_DIGEST, "WHATSAPP_DEVICE_E2E_EXPECTED_IMAGE_DIGEST")),
    stagingEvidencePath: resolve(process.cwd(), source.WHATSAPP_DEVICE_E2E_STAGING_EVIDENCE_PATH?.trim()
      || "artifacts/whatsapp-staging-e2e/evidence.json"),
    evidencePath: resolve(process.cwd(), source.WHATSAPP_DEVICE_E2E_EVIDENCE_PATH?.trim()
      || "artifacts/whatsapp-device-e2e/evidence.json"),
    artifactDir: resolve(process.cwd(), source.WHATSAPP_DEVICE_E2E_ARTIFACT_DIR?.trim()
      || "artifacts/whatsapp-device-e2e/screenshots"),
    attestationPrivateKey: required(source.WHATSAPP_DEVICE_E2E_ATTESTATION_PRIVATE_KEY, "WHATSAPP_DEVICE_E2E_ATTESTATION_PRIVATE_KEY"),
    attestationKeyId: required(source.WHATSAPP_DEVICE_E2E_ATTESTATION_KEY_ID, "WHATSAPP_DEVICE_E2E_ATTESTATION_KEY_ID"),
  };
}

function assertAuthenticatedOfficialClient(source: string, appPackage: string): void {
  assert(source.includes(`package=\"${appPackage}\"`) || source.includes(`resource-id=\"${appPackage}:id/entry\"`),
    "Appium is not controlling the configured official WhatsApp package.");
  for (const blocked of [
    "Agree and continue", "Enter your phone number", "Download official WhatsApp", "Link as companion device", "Account in review",
  ]) {
    assert(!source.includes(blocked), `The approved WhatsApp client is not release-ready: ${blocked}.`);
  }
  assert(source.includes(`${appPackage}:id/entry`), "The approved WhatsApp account is not inside the Neo chat.");
}

function messageNodeCount(source: string): number {
  return occurrences(source, ":id/message_text") + occurrences(source, ":id/caption");
}

function increasedText(before: string, after: string, value: string): boolean {
  return occurrences(after.toLocaleLowerCase(), value.toLocaleLowerCase())
    > occurrences(before.toLocaleLowerCase(), value.toLocaleLowerCase());
}

function occurrences(value: string, search: string): number {
  if (!search) return 0;
  let count = 0;
  let index = 0;
  while ((index = value.indexOf(search, index)) !== -1) {
    count += 1;
    index += search.length;
  }
  return count;
}

function xpathLiteral(value: string): string {
  if (!value.includes("'")) return `'${value}'`;
  if (!value.includes('"')) return `"${value}"`;
  return `concat(${value.split("'").map((part) => `'${part}'`).join(", \"'\", ")})`;
}

function exactRecord(
  value: unknown,
  label: string,
  keys: string[],
  requiredKeys: string[] = keys,
): Record<string, unknown> {
  assert(Boolean(value && typeof value === "object" && !Array.isArray(value)), `${label} must be an object.`);
  const result = value as Record<string, unknown>;
  const unknown = Object.keys(result).filter((key) => !keys.includes(key));
  const missing = requiredKeys.filter((key) => !Object.hasOwn(result, key));
  assert(unknown.length === 0 && missing.length === 0, `${label} has invalid fields.`);
  return result;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function requiredText(value: unknown, label: string): string {
  return required(typeof value === "string" ? value : undefined, label);
}

function required(value: string | undefined, label: string): string {
  const result = value?.trim();
  if (!result) throw new Error(`${label} is required.`);
  return result;
}

function requiredTrue(value: string | undefined, label: string): true {
  if (value?.trim().toLowerCase() !== "true") throw new Error(`${label} must be true.`);
  return true;
}

function positiveInteger(value: string, label: string): number {
  const parsed = Number(value);
  assert(Number.isSafeInteger(parsed) && parsed > 0, `${label} must be a positive integer.`);
  return parsed;
}

function uuid(value: string): string {
  const result = value.toLowerCase();
  assert(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(result), "The device qualification run ID must be a UUID.");
  return result;
}

function commitSha(value: string, githubSha: string | undefined): string {
  const result = value.toLowerCase();
  assert(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(result), "The device candidate requires a full Git SHA.");
  assert(result === required(githubSha, "GITHUB_SHA").toLowerCase(), "The device candidate must equal the checked-out Git SHA.");
  return result;
}

function imageDigest(value: string): string {
  const result = value.toLowerCase();
  assert(/^sha256:[a-f0-9]{64}$/.test(result), "The device candidate requires an immutable image digest.");
  return result;
}

function safeFileName(value: string): string {
  const result = value.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  assert(Boolean(result && result.length <= 120), "Screenshot/scenario name is invalid.");
  return result;
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

if (RUNNER_SOURCE_PATH === resolve(process.argv[1] ?? "")) await runPhysicalAndroidQualification();
