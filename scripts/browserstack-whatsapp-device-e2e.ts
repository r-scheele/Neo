import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEVICE_RELEASE_RUNNER_VERSION,
  hashDeviceReleaseValue,
  normalizeDeviceReleaseTarget,
  signDeviceReleaseEvidence,
  type DeviceReleaseCoverage,
  type DeviceReleaseScenarioEvidence,
} from "../src/device-release-qualification";
import { openDatabase, type AppDatabase } from "../src/db";
import { envSourceFromDotEnv, readEnv } from "../src/env";
import { normalizeNigerianWhatsAppPhone } from "../src/phone";
import { sha256ReleaseQualificationJson } from "../src/release-qualification";

const SCENARIOS_PATH = resolve(process.cwd(), "assets/whatsapp-device-e2e/scenarios.json");
const FLOW_ASSET_PATH = resolve(process.cwd(), "assets/whatsapp-flows/buyer-checkout.json");
const RUNNER_SOURCE_PATH = fileURLToPath(import.meta.url);
const BROWSERSTACK_API_ORIGIN = "https://api-cloud.browserstack.com";
const BROWSERSTACK_WEBDRIVER_ORIGIN = "https://hub-cloud.browserstack.com";
const GENERIC_ERROR = "Something went wrong. Try again later.";
const POLL_INTERVAL_MS = 1_000;
const RESPONSE_TIMEOUT_MS = 45_000;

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

type DedicatedDevice = {
  os?: unknown;
  os_version?: unknown;
  device?: unknown;
  realMobile?: unknown;
  real_mobile?: unknown;
  sim_details?: unknown;
  state?: unknown;
  udid?: unknown;
};

type Options = {
  username: string;
  accessKey: string;
  deviceId: string;
  deviceName: string;
  osVersion: string;
  simPhone: string;
  neoPhone: string;
  appPackage: "com.whatsapp" | "com.whatsapp.w4b";
  appActivity: string;
  appVersion: string;
  appiumVersion: string;
  persistenceConfirmed: boolean;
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

type SessionDetails = {
  automation_session?: {
    hashed_id?: unknown;
    build_hashed_id?: unknown;
    build_id?: unknown;
    build_name?: unknown;
    device?: unknown;
    os_version?: unknown;
    status?: unknown;
  };
};

type CommerceCounts = {
  orders: number;
  payments: number;
  shipments: number;
  inventoryReservations: number;
};

async function main(): Promise<void> {
const source = envSourceFromDotEnv();
const env = readEnv(source);
const options = readOptions(source);
const scenariosSource = await readFile(SCENARIOS_PATH);
const scenarios = parseScenarios(JSON.parse(scenariosSource.toString("utf8")) as unknown);
const stagingEvidenceSource = await readFile(options.stagingEvidencePath);
const stagingEvidence = JSON.parse(stagingEvidenceSource.toString("utf8")) as {
  version?: unknown;
  payload?: { target?: { release?: unknown; commitSha?: unknown; imageDigest?: unknown; endpointOrigin?: unknown } };
};
const startedAt = new Date().toISOString();

assert(stagingEvidence.version === "neo-whatsapp-staging-e2e-v2", "The device gate requires the signed v2 staging artifact.");
assert(stagingEvidence.payload?.target?.release === options.expectedRelease, "The staging artifact release does not match the device candidate.");
assert(stagingEvidence.payload?.target?.commitSha === options.expectedCommitSha, "The staging artifact commit does not match the device candidate.");
assert(stagingEvidence.payload?.target?.imageDigest === options.expectedImageDigest, "The staging artifact image does not match the device candidate.");
assert(stagingEvidence.payload?.target?.endpointOrigin === options.baseUrl.origin, "The staging artifact endpoint does not match the device candidate.");
assert(options.persistenceConfirmed, "BrowserStack device persistence must be confirmed in the protected environment.");
await assertRuntimeHealth(options);

const devices = await browserStackJson<DedicatedDevice[]>(options, "/app-automate/dedicated_devices");
assert(Array.isArray(devices), "BrowserStack did not return a dedicated-device list.");
const device = devices.find((candidate) => text(candidate.udid) === options.deviceId);
assert(device, "The protected BrowserStack dedicated device is unavailable to this account.");
assert(String(device.os).toLowerCase() === "android", "The release client must be an Android Custom Device Lab device.");
assert(device.realMobile === true || device.real_mobile === true, "BrowserStack did not identify the device as real hardware.");
assert(text(device.device) === options.deviceName, "The dedicated device name does not match the protected target.");
assert(text(device.os_version) === options.osVersion, "The dedicated device OS does not match the protected target.");
assert(["available", "blocked"].includes(text(device.state).toLowerCase()), `BrowserStack device state is ${text(device.state) || "missing"}.`);
const simDetails = Array.isArray(device.sim_details)
  ? device.sim_details
  : Object.keys(record(device.sim_details)).length > 0 ? [device.sim_details] : [];
const simPhones = simDetails.map((entry) => {
  const details = record(entry);
  return text(details.phone_number) || text(details.phoneNumber) || text(details.number);
}).filter(Boolean);
assert(simPhones.some((phone) => normalizedPhone(phone) === options.simPhone), "The dedicated device does not expose the protected Nigerian SIM.");
assert(options.simPhone === normalizeNigerianWhatsAppPhone(required(env.META_WHATSAPP_TEST_RECIPIENT_PHONE, "META_WHATSAPP_TEST_RECIPIENT_PHONE")),
  "The BrowserStack SIM must be the allowlisted Meta staging recipient.");

const db = openDatabase(required(env.DATABASE_URL, "DATABASE_URL"));
let session: BrowserStackSession | null = null;
try {
  const before = await commerceCounts(db);
  session = await BrowserStackSession.start(options);
  await session.openChat(options.neoPhone, options.appPackage);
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

  await session.setStatus("passed", "All protected Neo WhatsApp device scenarios passed.");
  const sessionDetails = await browserStackJson<SessionDetails>(options, `/app-automate/sessions/${encodeURIComponent(session.id)}.json`);
  const observed = record(sessionDetails.automation_session);
  const sessionStatus = text(observed.status).toLowerCase();
  assert(["passed", "done", "running"].includes(sessionStatus), `BrowserStack session status is ${sessionStatus || "missing"}.`);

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
  const buildId = text(observed.build_hashed_id) || text(observed.build_id) || text(observed.build_name);
  assert(buildId, "BrowserStack session details did not include a build identity.");
  const evidence = signDeviceReleaseEvidence({
    outcome: "passed",
    qualificationRunId: options.qualificationRunId,
    startedAt,
    completedAt,
    durationMs: Date.parse(completedAt) - Date.parse(startedAt),
    target,
    browserStack: {
      sessionIdSha256: hashDeviceReleaseValue(session.id),
      buildIdSha256: hashDeviceReleaseValue(buildId),
      deviceIdSha256: hashDeviceReleaseValue(options.deviceId),
      deviceName: options.deviceName,
      osVersion: options.osVersion,
      realMobile: true,
      dedicatedDevice: true,
      simPhoneSha256: hashDeviceReleaseValue(options.simPhone),
      appPackage: options.appPackage,
      appVersion: options.appVersion,
      appStatePersisted: true,
      accountAuthenticated: true,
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
    sessionIdSha256: evidence.payload.browserStack.sessionIdSha256,
    scenarios: scenarioEvidence.map((scenario) => scenario.id),
  }, null, 2));
} catch (error) {
  if (session) await session.setStatus("failed", boundedError(error)).catch(() => undefined);
  throw error;
} finally {
  if (session) await session.close().catch(() => undefined);
  await db.close();
}
}

async function runScenario(
  session: BrowserStackSession,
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
  session: BrowserStackSession,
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

class BrowserStackSession {
  private constructor(
    readonly id: string,
    private readonly options: Options,
  ) {}

  static async start(options: Options): Promise<BrowserStackSession> {
    const response = await webdriverJson(options, "/wd/hub/session", {
      method: "POST",
      body: JSON.stringify({
        capabilities: {
          alwaysMatch: {
            platformName: "Android",
            "appium:deviceName": options.deviceName,
            "appium:platformVersion": options.osVersion,
            "appium:automationName": "UiAutomator2",
            "appium:app": "preinstalled.app",
            "appium:appPackage": options.appPackage,
            "appium:appActivity": options.appActivity,
            "appium:noReset": true,
            "appium:newCommandTimeout": 300,
            "bstack:options": {
              dedicatedDevice: true,
              deviceId: options.deviceId,
              appiumVersion: options.appiumVersion,
              projectName: "Neo WhatsApp release qualification",
              buildName: options.expectedRelease,
              sessionName: `device-e2e-${options.qualificationRunId}`,
              video: true,
              debug: true,
              appiumLogs: true,
              deviceLogs: true,
            },
          },
        },
      }),
    });
    const sessionId = text(response.sessionId) || text(record(response.value).sessionId);
    assert(sessionId, "BrowserStack did not create an Appium session.");
    return new BrowserStackSession(sessionId, options);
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

  async setStatus(status: "passed" | "failed", reason: string): Promise<void> {
    await this.command("/execute/sync", "POST", {
      script: `browserstack_executor: ${JSON.stringify({ action: "setSessionStatus", arguments: { status, reason: reason.slice(0, 240) } })}`,
      args: [],
    });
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
  const response = await fetch(`${BROWSERSTACK_WEBDRIVER_ORIGIN}${path}`, {
    ...init,
    headers: {
      authorization: basicAuth(options),
      "content-type": "application/json",
      ...(init.headers ?? {}),
    },
    signal: AbortSignal.timeout(120_000),
  });
  const payload = await response.json().catch(() => ({})) as Record<string, unknown>;
  const error = text(record(payload.value).error);
  if (!response.ok || error) {
    throw new Error(`BrowserStack WebDriver ${init.method ?? "GET"} ${path} failed (${response.status}): ${error || text(record(payload.value).message) || "unknown error"}`);
  }
  return payload;
}

async function browserStackJson<T>(options: Options, path: string): Promise<T> {
  const response = await fetch(`${BROWSERSTACK_API_ORIGIN}${path}`, {
    headers: { authorization: basicAuth(options) },
    signal: AbortSignal.timeout(30_000),
  });
  assert(response.ok, `BrowserStack API ${path} failed with HTTP ${response.status}.`);
  return await response.json() as T;
}

async function assertRuntimeHealth(options: Options): Promise<void> {
  const healthResponse = await fetch(new URL("/health", options.baseUrl), { signal: AbortSignal.timeout(15_000) });
  const health = await healthResponse.json() as Record<string, unknown>;
  assert(healthResponse.ok && health.ok === true, `Staging /health failed with HTTP ${healthResponse.status}.`);
  assert(health.appEnv === "production", "Staging must run the production runtime path.");
  assert(health.applicationRelease === options.expectedRelease, "Staging is not running the exact release.");
  assert(health.applicationImageDigest === options.expectedImageDigest, "Staging is not running the exact image.");
  assert(health.mockProvidersEnabled === false, "Staging reports mocked providers.");
  const ready = await fetch(new URL("/ready", options.baseUrl), { signal: AbortSignal.timeout(15_000) });
  assert(ready.ok, `Staging /ready failed with HTTP ${ready.status}.`);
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

function readOptions(source: Record<string, string | undefined>): Options {
  const baseUrl = new URL(required(source.WHATSAPP_DEVICE_E2E_BASE_URL, "WHATSAPP_DEVICE_E2E_BASE_URL"));
  baseUrl.pathname = "/";
  baseUrl.search = "";
  baseUrl.hash = "";
  assert(baseUrl.protocol === "https:" && /(?:^|[.-])(?:staging|stage|preprod|sandbox|test)(?:[.-]|$)/i.test(baseUrl.hostname),
    "The device gate requires an explicit staging HTTPS endpoint.");
  const appPackage = required(source.BROWSERSTACK_WHATSAPP_APP_PACKAGE, "BROWSERSTACK_WHATSAPP_APP_PACKAGE");
  assert(appPackage === "com.whatsapp" || appPackage === "com.whatsapp.w4b", "Use an official WhatsApp Android package.");
  const simPhone = normalizeNigerianWhatsAppPhone(required(source.BROWSERSTACK_DEVICE_SIM_PHONE, "BROWSERSTACK_DEVICE_SIM_PHONE"));
  return {
    username: required(source.BROWSERSTACK_USERNAME, "BROWSERSTACK_USERNAME"),
    accessKey: required(source.BROWSERSTACK_ACCESS_KEY, "BROWSERSTACK_ACCESS_KEY"),
    deviceId: required(source.BROWSERSTACK_DEVICE_ID, "BROWSERSTACK_DEVICE_ID"),
    deviceName: required(source.BROWSERSTACK_DEVICE_NAME, "BROWSERSTACK_DEVICE_NAME"),
    osVersion: required(source.BROWSERSTACK_DEVICE_OS_VERSION, "BROWSERSTACK_DEVICE_OS_VERSION"),
    simPhone,
    neoPhone: normalizeNigerianWhatsAppPhone(required(source.WHATSAPP_DEVICE_E2E_NEO_PHONE, "WHATSAPP_DEVICE_E2E_NEO_PHONE")),
    appPackage,
    appActivity: required(source.BROWSERSTACK_WHATSAPP_APP_ACTIVITY, "BROWSERSTACK_WHATSAPP_APP_ACTIVITY"),
    appVersion: required(source.BROWSERSTACK_WHATSAPP_APP_VERSION, "BROWSERSTACK_WHATSAPP_APP_VERSION"),
    appiumVersion: source.BROWSERSTACK_APPIUM_VERSION?.trim() || "3.3.0",
    persistenceConfirmed: source.BROWSERSTACK_DEVICE_PERSISTENCE_CONFIRMED?.trim().toLowerCase() === "true",
    baseUrl,
    qualificationRunId: uuid(required(source.WHATSAPP_DEVICE_E2E_QUALIFICATION_RUN_ID, "WHATSAPP_DEVICE_E2E_QUALIFICATION_RUN_ID")),
    expectedRelease: required(source.WHATSAPP_DEVICE_E2E_EXPECTED_RELEASE, "WHATSAPP_DEVICE_E2E_EXPECTED_RELEASE"),
    expectedCommitSha: commitSha(required(source.WHATSAPP_DEVICE_E2E_EXPECTED_COMMIT_SHA, "WHATSAPP_DEVICE_E2E_EXPECTED_COMMIT_SHA")),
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
    assert(!source.includes(blocked), `The dedicated WhatsApp client is not release-ready: ${blocked}.`);
  }
  assert(source.includes(`${appPackage}:id/entry`), "The dedicated WhatsApp account is not inside the Neo chat.");
}

function basicAuth(options: Options): string {
  return `Basic ${Buffer.from(`${options.username}:${options.accessKey}`).toString("base64")}`;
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

function commitSha(value: string): string {
  const result = value.toLowerCase();
  assert(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(result), "The device candidate requires a full Git SHA.");
  assert(result === required(process.env.GITHUB_SHA, "GITHUB_SHA").toLowerCase(), "The device candidate must equal the checked-out Git SHA.");
  return result;
}

function imageDigest(value: string): string {
  const result = value.toLowerCase();
  assert(/^sha256:[a-f0-9]{64}$/.test(result), "The device candidate requires an immutable image digest.");
  return result;
}

function normalizedPhone(value: string): string {
  try {
    return normalizeNigerianWhatsAppPhone(value);
  } catch {
    return "";
  }
}

function safeFileName(value: string): string {
  const result = value.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  assert(Boolean(result && result.length <= 120), "Screenshot/scenario name is invalid.");
  return result;
}

function boundedError(error: unknown): string {
  return (error instanceof Error ? error.message : "Unknown device E2E failure").replace(/[\r\n]+/g, " ").slice(0, 240);
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

await main();
