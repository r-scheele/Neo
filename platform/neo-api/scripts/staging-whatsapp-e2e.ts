import {
  constants,
  createCipheriv,
  createDecipheriv,
  createHmac,
  createPrivateKey,
  createPublicKey,
  publicEncrypt,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { createBuyerCheckoutFlowSession } from "../../../whatsapp/neo-commerce/src/buyer-checkout-flow";
import { createUser, findUserByPhoneNumber } from "../src/commerce/commerce";
import { openDatabase, type AppDatabase } from "../src/shared/db";
import { apiUrl, envSourceFromDotEnv, readEnv, type RuntimeEnv } from "../src/shared/env";
import { normalizeNigerianWhatsAppPhone } from "../src/shared/phone";
import { configuredStagingWhatsAppRoute, configuredWhatsAppCertificationTarget } from "../src/shared/whatsapp-routing";
import { providerCertificationTargetsFromEnv, providerCertificationTargetSha256, type ProviderCertificationTarget } from "../src/shared/provider-certification";
import {
  RELEASE_QUALIFICATION_RUNNER_VERSION,
  normalizeReleaseQualificationTarget,
  databaseTargetSha256,
  assertQualificationAcceptedReply,
  signManualStagingDiagnostic,
  sha256ReleaseQualificationJson,
  sha256ReleaseQualificationValue,
  signReleaseQualificationEvidence,
  type ReleaseQualificationCiTarget,
  type ReleaseQualificationProviderTarget,
} from "../src/shared/release-qualification";
import type { WhatsAppFlowEndpointRequest } from "../src/shared/whatsapp-flow-endpoint";

const FLOW_ASSET_PATH = resolve(process.cwd(), "assets/whatsapp-flows/buyer-checkout.json");
const RUNNER_SOURCE_PATH = fileURLToPath(import.meta.url);
const PRODUCTION_HOSTS = new Set([
  "withneo.app",
  "shop.withneo.app",
  "homes.withneo.app",
  "app.withneo.app",
  "api.withneo.app",
  "docs.withneo.app",
  "shopwithneo.com",
  "www.shopwithneo.com",
  "app.shopwithneo.com",
  "api.shopwithneo.com",
  "docs.shopwithneo.com",
]);
const QUIET_PERIOD_MS = 10_000;

type Options = {
  baseUrl: URL;
  qualificationRunId: string;
  expectedRelease: string;
  expectedCommitSha: string;
  expectedImageDigest: string;
  expectedDatabaseTargetSha256: string;
  query: string;
  evidencePath: string;
  attestationPrivateKey: string;
  attestationKeyId: string;
  ci: ReleaseQualificationCiTarget;
  resetTestConversation: boolean;
  productionWabaId: string;
  productionPhoneNumberId: string;
  productionFlowId: string;
};

type FlowEndpointResponse = {
  screen?: string;
  data: Record<string, unknown>;
};

type CommerceCounts = {
  carts: number;
  orders: number;
  payments: number;
  pendingActions: number;
  shipmentQuotes: number;
  shipments: number;
  inventoryReservations: number;
};

type StepEvidence = {
  action: WhatsAppFlowEndpointRequest["action"];
  requestScreen?: string;
  responseScreen?: string;
  status: number;
  durationMs: number;
  responseDataKeys: string[];
};

type FlowAsset = {
  version?: unknown;
  data_api_version?: unknown;
  screens?: Array<{
    id?: unknown;
    data?: Record<string, { type?: unknown }>;
  }>;
};

type MetaFlowDetails = {
  id?: unknown;
  name?: unknown;
  status?: unknown;
  validation_errors?: unknown;
  health_status?: { can_send_message?: unknown };
  preview?: { preview_url?: unknown; expires_at?: unknown };
};

export async function runStagingWhatsAppQualification(source = envSourceFromDotEnv(), githubSha = process.env.GITHUB_SHA): Promise<void> {
  const env = readEnv(source);
  const options = readOptions(source);
  const startedAt = new Date().toISOString();

  assertEd25519PrivateKey(options.attestationPrivateKey);
  assertStagingBoundary(env, options, githubSha);
  const certificationTargets = qualificationCertificationTargets(env);
  const providerTargets = qualificationProviderTargets(certificationTargets);
  const manual = env.LOGISTICS_PROVIDER === "manual" || env.CLOSED_BETA_SANDBOX_LOGISTICS_ENABLED === true;
  assert(providerTargets.every((target) => ["disabled", "manual", "mock", "mock-hosted"].includes(target.provider) || target.credentialVersion !== "unversioned"),
    "Every staging provider target requires a non-secret credential-version label before qualification.");
  const localFlowAsset = JSON.parse(await readFile(FLOW_ASSET_PATH, "utf8")) as FlowAsset;
  const databaseUrl = required(env.DATABASE_URL, "DATABASE_URL");
  const db = openDatabase(databaseUrl);

  try {
    const databaseFingerprint = await databaseTargetSha256(db, databaseUrl);
    assert(databaseFingerprint === options.expectedDatabaseTargetSha256, "The staging database does not match the protected qualification target.");
    const health = await checkRuntimeHealth(options, env);
    const requiredTargets = manual ? [certificationTargets.whatsapp] : [certificationTargets.whatsapp, certificationTargets.logistics];
    await assertDeployedProviderTargets(options.baseUrl, databaseFingerprint, requiredTargets);
    const meta = await checkMetaTargets(env, options, localFlowAsset);
    const challenge = await checkWebhookVerification(options.baseUrl, required(env.META_WHATSAPP_WEBHOOK_VERIFY_TOKEN, "META_WHATSAPP_WEBHOOK_VERIFY_TOKEN"));
    const ping = await exchangeFlowRequest(options.baseUrl, env, localFlowAsset, { version: "3.0", action: "ping", data: {} });
    assert(equalJson(ping.response, { data: { status: "active" } }), "The public Flow endpoint did not return the encrypted active ping response.");

    const buyerPhone = normalizeNigerianWhatsAppPhone(required(env.META_WHATSAPP_TEST_RECIPIENT_PHONE, "META_WHATSAPP_TEST_RECIPIENT_PHONE"));
    const route = configuredStagingWhatsAppRoute(env);
    assert(route.domain === "commerce", "The staging checkout runner requires a Commerce sender.");
    const { userId, sessionId } = await prepareTestConversation(db, buyerPhone, route.routeId, options);
    const target = normalizeReleaseQualificationTarget({
      release: options.expectedRelease,
      commitSha: options.expectedCommitSha,
      imageDigest: options.expectedImageDigest,
      endpointOrigin: options.baseUrl.origin,
      databaseTargetSha256: databaseFingerprint,
      providerEnvironment: health.providerEnvironment,
      runtimeEnvironment: "staging",
      sharedWabaAcknowledged: health.sharedWabaAcknowledged,
      meta: {
        wabaIdSha256: sha256ReleaseQualificationValue(required(env.META_WHATSAPP_BUSINESS_ACCOUNT_ID, "META_WHATSAPP_BUSINESS_ACCOUNT_ID")),
        phoneNumberIdSha256: sha256ReleaseQualificationValue(required(env.META_WHATSAPP_PHONE_NUMBER_ID, "META_WHATSAPP_PHONE_NUMBER_ID")),
        flowIdSha256: sha256ReleaseQualificationValue(required(env.META_WHATSAPP_BUYER_CHECKOUT_FLOW_ID, "META_WHATSAPP_BUYER_CHECKOUT_FLOW_ID")),
        flowAssetSha256: sha256ReleaseQualificationJson(localFlowAsset),
      },
      providerTargets,
      runner: {
        version: RELEASE_QUALIFICATION_RUNNER_VERSION,
        sourceSha256: sha256ReleaseQualificationValue(await readFile(RUNNER_SOURCE_PATH)),
      },
      ci: options.ci,
    });
    if (manual) {
      const before = await commerceCounts(db);
      const webhook = await postStagingMessageWebhook(options.baseUrl, env, buyerPhone, undefined);
      const delivery = await waitForSingleDeliveredReply(db, webhook.inboxEventId, sessionId, buyerPhone, false);
      await delay(QUIET_PERIOD_MS);
      assert(await countRepliesForInbox(db, webhook.inboxEventId) === 1, "Expected one Meta-accepted diagnostic reply.");
      assert(equalJson(await commerceCounts(db), before), "Manual staging diagnostics must not write commerce state.");
      await assertDeployedProviderTargets(options.baseUrl, databaseFingerprint, requiredTargets);
      const diagnostic = signManualStagingDiagnostic({
        target, qualificationRunId: options.qualificationRunId, completedAt: new Date().toISOString(),
        inboxEventIdSha256: sha256ReleaseQualificationValue(webhook.inboxEventId),
        providerMessageIdSha256: sha256ReleaseQualificationValue(delivery.providerReference),
      }, { privateKey: options.attestationPrivateKey, keyId: options.attestationKeyId });
      await mkdir(dirname(options.evidencePath), { recursive: true });
      await writeFile(options.evidencePath, `${JSON.stringify(diagnostic, null, 2)}\n`, { mode: 0o600 });
      console.log(JSON.stringify({ outcome: "diagnostic", promotionEligible: false, evidencePath: options.evidencePath }));
    } else {
      const launch = await createBuyerCheckoutFlowSession(db, {
        actorUserId: userId,
        chatSessionId: sessionId,
        query: options.query,
        tokenSecret: required(env.AUTH_SESSION_SECRET, "AUTH_SESSION_SECRET"),
      });

      const before = await commerceCounts(db);
      const journey = await driveBuyerCheckout(launch.flowToken, certificationTargets.logistics.provider,
        (request) => exchangeFlowRequest(options.baseUrl, env, localFlowAsset, request));
      const beforeCompletion = await commerceCounts(db);
      assert(equalJson(beforeCompletion, before), "The Flow data-exchange journey created commerce records before the buyer submitted review.");

      const completion = flowCompletion(journey.review.data);
      const webhook = await postStagingMessageWebhook(options.baseUrl, env, buyerPhone, completion);
      const delivery = await waitForSingleDeliveredReply(db, webhook.inboxEventId, sessionId, buyerPhone, true);
      const after = await commerceCounts(db);

      assert(after.carts === before.carts + 1, "Flow completion must stage exactly one cart.");
      assert(after.pendingActions === before.pendingActions + 1, "Flow completion must stage exactly one pending checkout action.");
      assert(after.orders === before.orders, "The staging E2E must not create an order.");
      assert(after.payments === before.payments, "The staging E2E must not create a payment.");
      assert(after.shipments === before.shipments, "The staging E2E must not create a shipment.");
      assert(after.inventoryReservations === before.inventoryReservations, "The staging E2E must not reserve inventory.");
      assert(after.shipmentQuotes === before.shipmentQuotes, "The staging E2E must not persist an accepted shipment quote.");

      await delay(QUIET_PERIOD_MS);
      const quietReplyCount = await countRepliesForInbox(db, webhook.inboxEventId);
      assert(quietReplyCount === 1, `Expected one reply after the quiet period; observed ${quietReplyCount}.`);

      await assertDeployedProviderTargets(options.baseUrl, databaseFingerprint, requiredTargets);
      const completedAt = new Date().toISOString();
      const evidence = signReleaseQualificationEvidence({
        outcome: "passed",
        qualificationRunId: options.qualificationRunId,
        startedAt,
        completedAt,
        durationMs: Date.parse(completedAt) - Date.parse(startedAt),
        target,
        assertions: {
          endpoint: {
            health: true,
            readiness: true,
            webhookVerification: challenge,
            encryptedPing: true,
          },
          meta: {
            flowName: meta.name,
            flowStatus: meta.status,
            flowHealth: meta.health,
            validationErrors: 0,
            previewAvailable: true,
            previewExpiresAt: required(meta.previewExpiresAt, "Meta preview expiry"),
            remoteAssetMatchesCandidate: true,
          },
          journey: {
            querySha256: sha256ReleaseQualificationValue(options.query),
            flowSessionIdSha256: sha256ReleaseQualificationValue(launch.session.id),
            startScreen: launch.startScreen,
            matchCount: launch.matchCount,
            sellerCount: launch.sellerCount,
            steps: [ping.evidence, ...journey.steps],
            reviewReached: true,
            quoteProvider: journey.quoteProvider,
            completionWebhookAccepted: true,
            inboxEventIdSha256: sha256ReleaseQualificationValue(webhook.inboxEventId),
            exactlyOneReply: true,
            replyBodySha256: sha256ReleaseQualificationValue(delivery.body),
            providerMessageIdSha256: sha256ReleaseQualificationValue(delivery.providerReference),
            expectedButtons: ["Pay Now", "Edit Checkout", "Cancel"],
            quietPeriodMs: QUIET_PERIOD_MS,
          },
          safeguards: {
            productionHostsRejected: true,
            productionMetaTargetsRejected: true,
            dedicatedClosedBetaRecipient: true,
            realMoneyEnabled: false,
            payoutTransfersEnabled: false,
            paymentRefundsEnabled: false,
            noOrderCreated: true,
            noPaymentCreated: true,
            noShipmentCreated: true,
            noInventoryReserved: true,
            before,
            after,
          },
        },
      }, {
        privateKey: options.attestationPrivateKey,
        keyId: options.attestationKeyId,
      });

      await mkdir(dirname(options.evidencePath), { recursive: true });
      await writeFile(options.evidencePath, `${JSON.stringify(evidence, null, 2)}\n`, { mode: 0o600 });
      console.log(JSON.stringify({
        outcome: "passed",
        evidencePath: options.evidencePath,
        release: options.expectedRelease,
        commitSha: options.expectedCommitSha,
        imageDigest: options.expectedImageDigest,
        qualificationRunId: evidence.payload.qualificationRunId,
        evidenceSha256: sha256ReleaseQualificationJson(evidence),
        keyId: evidence.keyId,
        environment: health.providerEnvironment,
        endpoint: options.baseUrl.origin,
        flowStatus: meta.status,
        exactlyOneReply: true,
        zeroMoneyMovement: true,
      }, null, 2));
    }
  } finally {
    await db.close();
  }
}

function assertStagingBoundary(env: RuntimeEnv, options: Options, githubSha: string | undefined): void {
  assert(env.APP_ENV === "staging", "Qualification requires APP_ENV=staging.");
  assert(env.RUN_LIVE_INTEGRATION_TESTS, "RUN_LIVE_INTEGRATION_TESTS=true is required.");
  assert(env.APPLICATION_RELEASE === options.expectedRelease, "APPLICATION_RELEASE must exactly match WHATSAPP_E2E_EXPECTED_RELEASE.");
  assert(options.ci.provider === "github-actions", "Release qualification must run inside protected GitHub Actions.");
  assert(options.ci.runId.length > 0 && options.ci.runAttempt > 0, "GitHub Actions run identity is required.");
  assert(options.expectedCommitSha === required(githubSha, "GITHUB_SHA").toLowerCase(),
    "WHATSAPP_E2E_EXPECTED_COMMIT_SHA must exactly match the checked-out GitHub commit.");
  assert(/^staging-/.test(required(env.PROVIDER_CERTIFICATION_ENVIRONMENT, "PROVIDER_CERTIFICATION_ENVIRONMENT")),
    "PROVIDER_CERTIFICATION_ENVIRONMENT must start with staging-.");
  assert(options.baseUrl.protocol === "https:", "The staging E2E endpoint must use HTTPS.");
  assert(!PRODUCTION_HOSTS.has(options.baseUrl.hostname.toLowerCase()), "The staging E2E runner refuses Neo production hosts.");
  assert(/(?:^|[.-])(?:staging|stage|preprod|sandbox|test)(?:[.-]|$)/i.test(options.baseUrl.hostname),
    "The staging endpoint hostname must visibly identify staging, pre-production, sandbox, or test.");
  assert(options.baseUrl.origin === new URL(apiUrl(env)).origin, "WHATSAPP_E2E_BASE_URL must exactly match the deployed API_URL origin.");
  assert([
    env.MOCK_WHATSAPP_PROVIDER,
    env.MOCK_PAYMENT_PROVIDER,
    env.MOCK_LOGISTICS_PROVIDER,
    env.MOCK_AI_PROVIDER,
    env.MOCK_IDENTITY_PROVIDER,
    env.MOCK_NIN_PROVIDER,
    env.MOCK_UPLOAD_PROVIDER,
  ].every((value) => value === false), "Every MOCK_* provider flag must be false in the production-like staging runtime.");
  assert(env.CLOSED_BETA_PROVIDER_WRITES_ENABLED === true, "Staging provider writes must stay inside the closed-beta test-phone boundary.");
  assert(env.AUTOMATED_COMMERCE_WRITES_ENABLED === true, "The real conversation worker must be enabled for the staging journey.");
  assert(env.CLOSED_BETA_REAL_MONEY_ENABLED !== true, "CLOSED_BETA_REAL_MONEY_ENABLED must be false.");
  assert(env.PAYOUT_TRANSFERS_ENABLED !== true, "PAYOUT_TRANSFERS_ENABLED must be false.");
  assert(env.PAYMENT_REFUNDS_ENABLED !== true, "PAYMENT_REFUNDS_ENABLED must be false.");
  assert(env.WHATSAPP_DELIVERY_MODE === "outbox", "WHATSAPP_DELIVERY_MODE must be outbox.");
  assert(env.PAYMENT_DELIVERY_MODE === "outbox", "PAYMENT_DELIVERY_MODE must be outbox.");
  assert(env.LOGISTICS_DELIVERY_MODE === "outbox", "LOGISTICS_DELIVERY_MODE must be outbox.");
  assert(options.resetTestConversation, "WHATSAPP_E2E_RESET_TEST_CONVERSATION=true is required for the dedicated staging identity.");

  const testPhone = normalizeNigerianWhatsAppPhone(required(env.META_WHATSAPP_TEST_RECIPIENT_PHONE, "META_WHATSAPP_TEST_RECIPIENT_PHONE"));
  assert(env.STAGING_ALLOWED_RECIPIENT_PHONES?.includes(testPhone), "The tester must be approved in STAGING_ALLOWED_RECIPIENT_PHONES.");
  assert((env.CLOSED_BETA_PHONE_NUMBERS ?? []).includes(testPhone), "The Meta test recipient must be explicitly allowlisted in CLOSED_BETA_PHONE_NUMBERS.");

  const wabaId = required(env.META_WHATSAPP_BUSINESS_ACCOUNT_ID, "META_WHATSAPP_BUSINESS_ACCOUNT_ID");
  const phoneNumberId = required(env.META_WHATSAPP_PHONE_NUMBER_ID, "META_WHATSAPP_PHONE_NUMBER_ID");
  const flowId = required(env.META_WHATSAPP_BUYER_CHECKOUT_FLOW_ID, "META_WHATSAPP_BUYER_CHECKOUT_FLOW_ID");
  if (wabaId === options.productionWabaId) {
    assert(env.STAGING_ACKNOWLEDGED_SHARED_WABA_ID === wabaId, "The shared WABA must be acknowledged by exact ID.");
  }
  assert(phoneNumberId !== options.productionPhoneNumberId, "The staging WhatsApp phone-number ID must differ from production.");
  assert(flowId !== options.productionFlowId, "The staging buyer-checkout Flow must differ from production.");
}

async function checkRuntimeHealth(options: Options, env: RuntimeEnv): Promise<{ providerEnvironment: string; sharedWabaAcknowledged: boolean }> {
  const healthResponse = await fetch(new URL("/health", options.baseUrl), { signal: AbortSignal.timeout(15_000) });
  const health = await jsonObject(healthResponse, "staging health");
  assert(healthResponse.ok && health.ok === true, `Staging /health failed with HTTP ${healthResponse.status}.`);
  assert(health.appEnv === "staging", "Staging /health must report the staging runtime.");
  assert(health.applicationRelease === options.expectedRelease, "Staging /health is not running the exact candidate release.");
  assert(health.applicationImageDigest === options.expectedImageDigest,
    "Staging /health is not running the exact immutable candidate image.");
  assert(health.providerEnvironment === env.PROVIDER_CERTIFICATION_ENVIRONMENT, "Staging /health provider environment does not match the runner.");
  assert(health.mockProvidersEnabled === false, "Staging /health reports mocked providers.");

  const readyResponse = await fetch(new URL("/ready", options.baseUrl), { signal: AbortSignal.timeout(15_000) });
  const ready = await jsonObject(readyResponse, "staging readiness");
  assert(readyResponse.ok && ready.ok === true, `Staging /ready failed with HTTP ${readyResponse.status}.`);
  const sharedWabaAcknowledged = env.META_WHATSAPP_BUSINESS_ACCOUNT_ID === options.productionWabaId;
  assert(health.sharedWabaAcknowledged === sharedWabaAcknowledged, "Staging health does not match the expected shared WABA acknowledgement.");
  return { providerEnvironment: String(health.providerEnvironment), sharedWabaAcknowledged };
}

async function assertDeployedProviderTargets(baseUrl: URL, databaseFingerprint: string, targets: ProviderCertificationTarget[]): Promise<void> {
  const response = await fetch(new URL("/health/providers", baseUrl), { redirect: "error", signal: AbortSignal.timeout(15_000) });
  const health = await jsonObject(response, "staging provider health");
  assert(health.databaseTargetSha256 === databaseFingerprint && health.certificationEnvironment === targets[0]?.environment,
    "The serving deployment does not match the protected staging database and certification environment.");
  const certification = arrayRecords(health.certification);
  for (const target of targets) {
    const deployed = certification.find((entry) => entry.capability === target.capability);
    assert(deployed?.provider === target.provider && deployed.required === true && deployed.certified === true
      && deployed.targetSha256 === providerCertificationTargetSha256(target),
    `The deployed ${target.capability} certification does not match the expected staging target.`);
  }
}

async function checkMetaTargets(
  env: RuntimeEnv,
  options: Options,
  localAsset: FlowAsset,
): Promise<{ name: string; status: "DRAFT" | "PUBLISHED"; health: string; previewExpiresAt: string }> {
  const token = required(env.META_WHATSAPP_ACCESS_TOKEN, "META_WHATSAPP_ACCESS_TOKEN");
  const version = env.META_GRAPH_API_VERSION ?? "v25.0";
  const wabaId = required(env.META_WHATSAPP_BUSINESS_ACCOUNT_ID, "META_WHATSAPP_BUSINESS_ACCOUNT_ID");
  const phoneNumberId = required(env.META_WHATSAPP_PHONE_NUMBER_ID, "META_WHATSAPP_PHONE_NUMBER_ID");
  const flowId = required(env.META_WHATSAPP_BUYER_CHECKOUT_FLOW_ID, "META_WHATSAPP_BUYER_CHECKOUT_FLOW_ID");
  const graph = async (path: string) => {
    const response = await fetch(`https://graph.facebook.com/${version}${path}`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(20_000),
    });
    return await jsonObject(response, "Meta Graph");
  };

  const phoneNumbers = await graph(`/${encodeURIComponent(wabaId)}/phone_numbers?fields=id&limit=100`);
  assert(arrayRecords(phoneNumbers.data).some((record) => record.id === phoneNumberId), "The configured staging phone does not belong to the configured staging WABA.");
  const flows = await graph(`/${encodeURIComponent(wabaId)}/flows?fields=id&limit=100`);
  assert(arrayRecords(flows.data).some((record) => record.id === flowId), "The configured staging Flow does not belong to the configured staging WABA.");

  const details = await graph(`/${encodeURIComponent(flowId)}?fields=id,name,status,validation_errors,health_status`) as MetaFlowDetails;
  const validationErrors = Array.isArray(details.validation_errors) ? details.validation_errors : [];
  assert(validationErrors.length === 0, `Meta reports ${validationErrors.length} Flow validation errors.`);
  const status = textValue(details.status);
  assert(status === "DRAFT" || status === "PUBLISHED", "Meta Flow status is neither DRAFT nor PUBLISHED.");

  const previewResult = await graph(`/${encodeURIComponent(flowId)}?fields=preview.invalidate(false)`) as MetaFlowDetails;
  const previewUrl = textValue(previewResult.preview?.preview_url);
  const previewExpiresAt = textValue(previewResult.preview?.expires_at);
  assert(Boolean(previewUrl && new URL(previewUrl).protocol === "https:"), "Meta did not return an HTTPS web preview URL.");
  assert(Boolean(previewExpiresAt && Date.parse(previewExpiresAt) > Date.now()), "Meta Flow preview is missing or expired.");

  const assets = await graph(`/${encodeURIComponent(flowId)}/assets?fields=name,asset_type,download_url`);
  const flowAsset = arrayRecords(assets.data).find((record) => record.asset_type === "FLOW_JSON");
  const downloadUrl = textValue(flowAsset?.download_url);
  assert(Boolean(downloadUrl), "Meta did not return the deployed FLOW_JSON asset.");
  const remoteResponse = await fetch(downloadUrl!, {
    headers: { authorization: `Bearer ${token}` },
    redirect: "follow",
    signal: AbortSignal.timeout(20_000),
  });
  assert(remoteResponse.ok, `Meta Flow asset download failed with HTTP ${remoteResponse.status}.`);
  const remoteAsset = JSON.parse(await remoteResponse.text()) as FlowAsset;
  assert(canonicalJson(remoteAsset) === canonicalJson(localAsset), "The Meta staging Flow asset does not match this checkout candidate.");

  return {
    name: textValue(details.name) || "Neo Commerce buyer checkout",
    status,
    health: textValue(details.health_status?.can_send_message) || "not_reported",
    previewExpiresAt: previewExpiresAt!,
  };
}

async function checkWebhookVerification(baseUrl: URL, verifyToken: string): Promise<true> {
  const challenge = `neo-staging-e2e-${randomUUID()}`;
  const url = new URL("/webhooks/whatsapp", baseUrl);
  url.searchParams.set("hub.mode", "subscribe");
  url.searchParams.set("hub.verify_token", verifyToken);
  url.searchParams.set("hub.challenge", challenge);
  const response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  assert(response.ok && await response.text() === challenge, "The public Meta webhook verification challenge failed.");
  return true;
}

async function prepareTestConversation(db: AppDatabase, phoneNumber: string, routeId: string, options: Options): Promise<{ userId: string; sessionId: string }> {
  assert(options.resetTestConversation, "Dedicated staging test state reset was not authorized.");
  const user = await findUserByPhoneNumber(db, phoneNumber)
    ?? await createUser(db, { phoneNumber, name: "Neo staging E2E buyer", roles: ["buyer"], defaultLocation: "Lagos" });
  const identity = `whatsapp:${routeId}:${phoneNumber}`;
  const existing = await db.queryOne<{ id: string }>(
    "SELECT id FROM chat_sessions WHERE conversation_identity = $1",
    [identity],
  );
  const now = new Date().toISOString();
  const sessionId = existing?.id ?? randomUUID();
  if (existing) {
    await db.execute(
      `UPDATE chat_sessions
       SET user_id = $1, phone_number = $2, role_context = 'buyer', current_intent = 'buyer_discovery',
           state = 'new', metadata_json = NULL, last_message_at = $3, state_version = state_version + 1,
           automation_status = 'active', latest_processed_event_id = NULL, latest_processed_occurred_at = NULL,
           latest_processed_sequence = NULL, latest_processed_receipt_order = NULL
       WHERE id = $4`,
      [user.id, phoneNumber, now, sessionId],
    );
  } else {
    await db.execute(
      `INSERT INTO chat_sessions (
        id, channel, user_id, phone_number, role_context, current_intent, state, metadata_json, started_at, last_message_at,
        conversation_identity, platform_conversation_id, state_version, state_schema_version, automation_status
      ) VALUES ($1, 'whatsapp', $2, $3, 'buyer', 'buyer_discovery', 'new', NULL, $4, $5, $6, $7, 0, 1, 'active')`,
      [sessionId, user.id, phoneNumber, now, now, identity, identity],
    );
  }
  return { userId: user.id, sessionId };
}

export async function driveBuyerCheckout(
  flowToken: string,
  expectedQuoteProvider: string,
  exchange: (request: WhatsAppFlowEndpointRequest) => Promise<{ response: FlowEndpointResponse; evidence: StepEvidence }>,
) {
  const steps: StepEvidence[] = [];
  let result = await exchange({
    version: "3.0",
    action: "INIT",
    flow_token: flowToken,
    data: {},
  });
  steps.push(result.evidence);

  for (let transition = 0; transition < 12 && result.response.screen !== "REVIEW"; transition += 1) {
    const screen = required(textValue(result.response.screen), "Flow response screen");
    const data = result.response.data;
    let payload: Record<string, unknown>;
    if (screen === "FILTERS") {
      payload = {};
    } else if (screen === "OFFERS") {
      payload = { offer_ids: [firstOptionId(data.offers, "offer")] };
    } else if (screen === "COMPARE") {
      payload = { offer_id: firstOptionId(data.compared_offers, "compared offer") };
    } else if (screen === "DETAIL") {
      payload = { offer_id: required(textValue(data.offer_id), "DETAIL offer_id") };
    } else if (screen === "SHOP") {
      payload = { shop_id: firstOptionId(data.shops, "shop") };
    } else if (screen === "PRODUCTS" || screen === "PRODUCTS_ENTRY") {
      const products = arrayRecords(data.products);
      payload = products.some((product) => product.id === "continue_to_cart")
        ? { product_variant_id: "continue_to_cart" }
        : { product_variant_id: required(textValue(products[0]?.id), "product option"), quantity: 1 };
    } else if (screen === "CART") {
      payload = { cart_action: "checkout" };
    } else if (screen === "ADDRESS" || screen === "ADDRESS_ENTRY") {
      payload = {
        recipient_name: "Neo Staging Buyer",
        line1: "1 Admiralty Way",
        line2: "",
        city: "Lekki",
        state: "Lagos",
        country: "Nigeria",
        landmark: "Staging test",
        delivery_instructions: "Staging quote only. Do not dispatch.",
        delivery_window: "earliest_available",
      };
    } else if (screen === "DELIVERY") {
      payload = data;
    } else if (screen === "PAYMENT") {
      payload = { ...data, payment_method: "bank_transfer" };
    } else {
      throw new Error(`The E2E runner has no transition for Flow screen ${screen}.`);
    }

    result = await exchange({
      version: "3.0",
      action: "data_exchange",
      screen,
      flow_token: flowToken,
      data: payload,
    });
    steps.push(result.evidence);
  }

  assert(result.response.screen === "REVIEW", `The buyer checkout did not reach REVIEW; stopped at ${result.response.screen ?? "no screen"}.`);
  const quoteProvider = textValue(result.response.data.quote_provider);
  assert(quoteProvider === expectedQuoteProvider, "The observed checkout quote provider does not match the certified staging target.");
  return { review: result.response, steps, quoteProvider };
}

async function exchangeFlowRequest(
  baseUrl: URL,
  env: RuntimeEnv,
  asset: FlowAsset,
  request: WhatsAppFlowEndpointRequest,
): Promise<{ response: FlowEndpointResponse; evidence: StepEvidence }> {
  const privateKey = createPrivateKey({
    key: required(env.META_WHATSAPP_FLOW_PRIVATE_KEY, "META_WHATSAPP_FLOW_PRIVATE_KEY"),
    passphrase: env.META_WHATSAPP_FLOW_PRIVATE_KEY_PASSPHRASE,
  });
  const publicKey = createPublicKey(privateKey.export({ type: "pkcs8", format: "pem" }));
  const aesKey = randomBytes(16);
  const initialVector = randomBytes(12);
  const cipher = createCipheriv("aes-128-gcm", aesKey, initialVector);
  const encryptedData = Buffer.concat([
    cipher.update(JSON.stringify(request), "utf8"),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  const rawBody = JSON.stringify({
    encrypted_aes_key: publicEncrypt({
      key: publicKey,
      padding: constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: "sha256",
    }, aesKey).toString("base64"),
    encrypted_flow_data: encryptedData.toString("base64"),
    initial_vector: initialVector.toString("base64"),
  });
  const began = performance.now();
  const response = await fetch(new URL("/webhooks/whatsapp/flows", baseUrl), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-hub-signature-256": `sha256=${createHmac("sha256", required(env.META_APP_SECRET, "META_APP_SECRET")).update(rawBody).digest("hex")}`,
    },
    body: rawBody,
    signal: AbortSignal.timeout(25_000),
  });
  const encryptedResponse = Buffer.from(await response.text(), "base64");
  assert(response.ok, `Flow endpoint returned HTTP ${response.status} for ${request.action} ${request.screen ?? ""}.`);
  assert(encryptedResponse.length > 16, "Flow endpoint returned an invalid encrypted response.");
  const responseVector = Buffer.from(initialVector.map((byte) => byte ^ 0xff));
  const decipher = createDecipheriv("aes-128-gcm", aesKey, responseVector);
  decipher.setAuthTag(encryptedResponse.subarray(-16));
  const plaintext = Buffer.concat([decipher.update(encryptedResponse.subarray(0, -16)), decipher.final()]).toString("utf8");
  const decoded = JSON.parse(plaintext) as FlowEndpointResponse;
  assertRecord(decoded.data, "Flow response data");
  validateResponseAgainstAsset(asset, decoded);
  return {
    response: decoded,
    evidence: {
      action: request.action,
      ...(request.screen ? { requestScreen: request.screen } : {}),
      ...(decoded.screen ? { responseScreen: decoded.screen } : {}),
      status: response.status,
      durationMs: Math.round(performance.now() - began),
      responseDataKeys: Object.keys(decoded.data).sort(),
    },
  };
}

function validateResponseAgainstAsset(asset: FlowAsset, response: FlowEndpointResponse): void {
  if (!response.screen) return;
  const screen = asset.screens?.find((candidate) => candidate.id === response.screen);
  assert(Boolean(screen), "Endpoint returned a screen absent from the candidate Flow asset.");
  const schema = screen?.data ?? {};
  for (const [key, value] of Object.entries(response.data)) {
    const declaration = schema[key];
    assert(Boolean(declaration), `Endpoint returned an undeclared field on ${response.screen}.`);
    const expected = textValue(declaration?.type);
    if (expected === "string") assert(typeof value === "string", `${response.screen}.${key} must be a string.`);
    if (expected === "boolean") assert(typeof value === "boolean", `${response.screen}.${key} must be a boolean.`);
    if (expected === "array") assert(Array.isArray(value), `${response.screen}.${key} must be an array.`);
    if (expected === "object") assertRecord(value, `${response.screen}.${key}`);
  }
  for (const key of Object.keys(schema)) {
    assert(Object.hasOwn(response.data, key), `Endpoint omitted declared ${response.screen}.${key}.`);
  }
}

function flowCompletion(review: Record<string, unknown>): Record<string, string> {
  const completion = Object.fromEntries(Object.entries(review).filter(([key, value]) =>
    !key.endsWith("_summary") && key !== "result_digest" && typeof value === "string")) as Record<string, string>;
  assert(completion.flow_type === "buyer_checkout", "REVIEW completion is missing buyer_checkout flow_type.");
  assert(Boolean(completion.flow_token), "REVIEW completion is missing its signed Flow token.");
  return completion;
}

async function postStagingMessageWebhook(
  baseUrl: URL,
  env: RuntimeEnv,
  buyerPhone: string,
  completion: Record<string, string> | undefined,
): Promise<{ inboxEventId: string }> {
  const phoneNumberId = required(env.META_WHATSAPP_PHONE_NUMBER_ID, "META_WHATSAPP_PHONE_NUMBER_ID");
  const digits = buyerPhone.replace(/\D/g, "");
  const rawBody = JSON.stringify({
    object: "whatsapp_business_account",
    entry: [{
      id: required(env.META_WHATSAPP_BUSINESS_ACCOUNT_ID, "META_WHATSAPP_BUSINESS_ACCOUNT_ID"),
      changes: [{
        field: "messages",
        value: {
          messaging_product: "whatsapp",
          metadata: { display_phone_number: "staging", phone_number_id: phoneNumberId },
          contacts: [{ profile: { name: "Neo staging E2E buyer" }, wa_id: digits }],
          messages: [{
            from: digits,
            id: `wamid.e2e.${randomUUID().replaceAll("-", "")}`,
            timestamp: String(Math.floor(Date.now() / 1_000)),
            ...(completion ? { type: "interactive", interactive: {
              type: "nfm_reply",
              nfm_reply: { response_json: JSON.stringify(completion) },
            } } : { type: "text", text: { body: "help" } }),
          }],
        },
      }],
    }],
  });
  const response = await fetch(new URL("/webhooks/whatsapp", baseUrl), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-hub-signature-256": `sha256=${createHmac("sha256", required(env.META_APP_SECRET, "META_APP_SECRET")).update(rawBody).digest("hex")}`,
    },
    body: rawBody,
    signal: AbortSignal.timeout(20_000),
  });
  const payload = await jsonObject(response, "Staging message webhook");
  assert(response.ok && payload.ok === true && payload.duplicate === false, `Staging message webhook failed with HTTP ${response.status}.`);
  return { inboxEventId: required(textValue(payload.inboxEventId), "Staging inbox event ID") };
}

async function waitForSingleDeliveredReply(db: AppDatabase, inboxEventId: string, sessionId: string, tester: string, checkout: boolean) {
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    const inbox = await db.queryOne<{ status: string }>(
      "SELECT status FROM inbox_events WHERE id = $1",
      [inboxEventId],
    );
    const commands = await replyCommandsForInbox(db, inboxEventId);
    if (inbox?.status === "dead_letter") throw new Error("WhatsApp inbox event dead-lettered.");
    if (commands.some((command) => command.status === "dead_letter")) {
      throw new Error("WhatsApp reply dead-lettered.");
    }
    if (inbox?.status === "completed" && commands.length === 1 && commands[0]?.status === "completed") {
      const command = commands[0]!;
      const payload = JSON.parse(command.canonical_payload_json) as {
        message?: { body?: unknown; interactive?: { buttons?: Array<{ title?: unknown }> } };
      };
      const reference = assertQualificationAcceptedReply(command, tester);
      if (!checkout) return { body: "", providerReference: reference, buttonTitles: [] };
      const body = required(textValue(payload.message?.body), "delivered WhatsApp reply body");
      assert(/Order summary/i.test(body), "The completed Flow did not produce the buyer order-review message.");
      assert(/No order, stock reservation, or payment request exists until you tap Pay Now/i.test(body),
        "The buyer review message lost its zero-write boundary.");
      const buttonTitles = payload.message?.interactive?.buttons?.map((button) => textValue(button.title)) ?? [];
      assert(equalJson(buttonTitles, ["Pay Now", "Edit Checkout", "Cancel"]), "The buyer review message has the wrong actions.");
      const outbound = await db.queryOne<{ count: number }>(
        "SELECT COUNT(*) AS count FROM message_events WHERE chat_session_id = $1 AND direction = 'outbound' AND created_at >= $2",
        [sessionId, command.created_at],
      );
      assert(Number(outbound?.count ?? 0) === 1, "The Flow completion produced more than one outbound message.");
      return { body, providerReference: reference, buttonTitles };
    }
    await delay(500);
  }
  throw new Error("Timed out waiting for the real Meta review message to be delivered.");
}

async function countRepliesForInbox(db: AppDatabase, inboxEventId: string): Promise<number> {
  return (await replyCommandsForInbox(db, inboxEventId)).length;
}

async function replyCommandsForInbox(db: AppDatabase, inboxEventId: string) {
  return await db.query<{
    status: string;
    provider: string;
    canonical_payload_json: string;
    provider_reference: string | null;
    created_at: string;
  }>(
    `SELECT status, provider, canonical_payload_json, provider_reference, created_at
     FROM outbox_commands
     WHERE command_type = 'whatsapp_send' AND idempotency_key LIKE $1
     ORDER BY ordering_sequence ASC, id ASC`,
    [`${inboxEventId}:whatsapp_response:%`],
  );
}

async function commerceCounts(db: AppDatabase): Promise<CommerceCounts> {
  const count = async (table: string, where = "") =>
    Number((await db.queryOne<{ count: number }>(`SELECT COUNT(*) AS count FROM ${table} ${where}`))?.count ?? 0);
  return {
    carts: await count("carts"),
    orders: await count("orders"),
    payments: await count("payments"),
    pendingActions: await count("pending_actions"),
    shipmentQuotes: await count("shipment_quotes"),
    shipments: await count("shipments"),
    inventoryReservations: await count("inventory_ledger", "WHERE type = 'order_reserved'"),
  };
}

function readOptions(source: Record<string, string | undefined>): Options {
  const baseUrl = new URL(required(source.WHATSAPP_E2E_BASE_URL, "WHATSAPP_E2E_BASE_URL"));
  baseUrl.pathname = "/";
  baseUrl.search = "";
  baseUrl.hash = "";
  const expectedDatabaseTargetSha256 = required(source.WHATSAPP_E2E_EXPECTED_DATABASE_TARGET_SHA256, "WHATSAPP_E2E_EXPECTED_DATABASE_TARGET_SHA256");
  assert(/^[a-f0-9]{64}$/.test(expectedDatabaseTargetSha256), "WHATSAPP_E2E_EXPECTED_DATABASE_TARGET_SHA256 must be a SHA-256 hex value.");
  return {
    baseUrl,
    expectedDatabaseTargetSha256,
    qualificationRunId: uuid(required(source.WHATSAPP_E2E_QUALIFICATION_RUN_ID, "WHATSAPP_E2E_QUALIFICATION_RUN_ID")),
    expectedRelease: safeLabel(required(source.WHATSAPP_E2E_EXPECTED_RELEASE, "WHATSAPP_E2E_EXPECTED_RELEASE")),
    expectedCommitSha: commitSha(required(source.WHATSAPP_E2E_EXPECTED_COMMIT_SHA, "WHATSAPP_E2E_EXPECTED_COMMIT_SHA")),
    expectedImageDigest: imageDigest(required(source.WHATSAPP_E2E_EXPECTED_IMAGE_DIGEST, "WHATSAPP_E2E_EXPECTED_IMAGE_DIGEST")),
    query: boundedQuery(required(source.WHATSAPP_E2E_QUERY, "WHATSAPP_E2E_QUERY")),
    evidencePath: resolve(process.cwd(), source.WHATSAPP_E2E_EVIDENCE_PATH?.trim() || "artifacts/whatsapp-staging-e2e/evidence.json"),
    attestationPrivateKey: required(source.WHATSAPP_E2E_ATTESTATION_PRIVATE_KEY, "WHATSAPP_E2E_ATTESTATION_PRIVATE_KEY"),
    attestationKeyId: safeLabel(required(source.WHATSAPP_E2E_ATTESTATION_KEY_ID, "WHATSAPP_E2E_ATTESTATION_KEY_ID")),
    ci: {
      provider: "github-actions",
      repository: required(source.GITHUB_REPOSITORY, "GITHUB_REPOSITORY"),
      workflow: required(source.GITHUB_WORKFLOW, "GITHUB_WORKFLOW"),
      runId: required(source.GITHUB_RUN_ID, "GITHUB_RUN_ID"),
      runAttempt: positiveInteger(required(source.GITHUB_RUN_ATTEMPT, "GITHUB_RUN_ATTEMPT"), "GITHUB_RUN_ATTEMPT"),
      job: required(source.GITHUB_JOB, "GITHUB_JOB"),
      ref: required(source.GITHUB_REF, "GITHUB_REF"),
    },
    resetTestConversation: source.WHATSAPP_E2E_RESET_TEST_CONVERSATION?.trim().toLowerCase() === "true",
    productionWabaId: required(source.WHATSAPP_E2E_PRODUCTION_WABA_ID, "WHATSAPP_E2E_PRODUCTION_WABA_ID"),
    productionPhoneNumberId: required(source.WHATSAPP_E2E_PRODUCTION_PHONE_NUMBER_ID, "WHATSAPP_E2E_PRODUCTION_PHONE_NUMBER_ID"),
    productionFlowId: required(source.WHATSAPP_E2E_PRODUCTION_FLOW_ID, "WHATSAPP_E2E_PRODUCTION_FLOW_ID"),
  };
}

async function jsonObject(response: Response, label: string): Promise<Record<string, unknown>> {
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new Error(`${label} returned non-JSON HTTP ${response.status}.`);
  }
  assertRecord(payload, label);
  if (!response.ok) {
    throw new Error(`${label} failed with HTTP ${response.status}.`);
  }
  return payload;
}

function firstOptionId(value: unknown, label: string): string {
  const option = arrayRecords(value).find((candidate) => candidate.id !== "show_more");
  return required(textValue(option?.id), `${label} option`);
}

function arrayRecords(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value)
    ? value.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object" && !Array.isArray(item))
    : [];
}

function assertRecord(value: unknown, label: string): asserts value is Record<string, unknown> {
  assert(Boolean(value) && typeof value === "object" && !Array.isArray(value), `${label} must be an object.`);
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function equalJson(left: unknown, right: unknown): boolean {
  return canonicalJson(left) === canonicalJson(right);
}

function qualificationCertificationTargets(env: RuntimeEnv) {
  const payout = "disabled";
  const targets = providerCertificationTargetsFromEnv(env, {
    whatsapp: "meta",
    payment: env.PAYMENT_PROVIDER ?? "paystack",
    logistics: env.CLOSED_BETA_SANDBOX_LOGISTICS_ENABLED ? "mock" : env.LOGISTICS_PROVIDER ?? "kwik",
    identity: env.NIN_PROVIDER ?? "dojah",
    payout,
  });
  targets.whatsapp = configuredWhatsAppCertificationTarget(env, targets.whatsapp);
  return targets;
}

function qualificationProviderTargets(targets: ReturnType<typeof qualificationCertificationTargets>): ReleaseQualificationProviderTarget[] {
  return Object.values(targets).map((target) => ({
    capability: target.capability,
    provider: target.provider,
    adapterVersion: target.adapterVersion,
    credentialVersion: target.credentialVersion,
    callbackUrl: target.callbackUrl ?? null,
  }));
}

function assertEd25519PrivateKey(value: string): void {
  const key = createPrivateKey(value.startsWith("base64:")
    ? Buffer.from(value.slice("base64:".length), "base64").toString("utf8")
    : value.replaceAll("\\n", "\n"));
  assert(key.asymmetricKeyType === "ed25519", "WHATSAPP_E2E_ATTESTATION_PRIVATE_KEY must be an Ed25519 private key.");
}

function textValue(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function required(value: string | undefined, label: string): string {
  const result = value?.trim();
  if (!result) throw new Error(`${label} is required.`);
  return result;
}

function safeLabel(value: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9@._:/+-]{0,119}$/.test(value)) throw new Error("WHATSAPP_E2E_EXPECTED_RELEASE is not a safe release label.");
  return value;
}

function commitSha(value: string): string {
  const normalized = value.toLowerCase();
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(normalized)) throw new Error("WHATSAPP_E2E_EXPECTED_COMMIT_SHA must be a full Git commit SHA.");
  return normalized;
}

function imageDigest(value: string): string {
  const normalized = value.toLowerCase();
  if (!/^sha256:[a-f0-9]{64}$/.test(normalized)) throw new Error("WHATSAPP_E2E_EXPECTED_IMAGE_DIGEST must be an immutable sha256 image digest.");
  return normalized;
}

function uuid(value: string): string {
  const normalized = value.toLowerCase();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(normalized)) {
    throw new Error("WHATSAPP_E2E_QUALIFICATION_RUN_ID must be a UUID generated by the protected CI coordinator.");
  }
  return normalized;
}

function positiveInteger(value: string, label: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error(`${label} must be a positive integer.`);
  return parsed;
}

function boundedQuery(value: string): string {
  const result = value.replace(/\s+/g, " ").trim();
  if (result.length < 2 || result.length > 120) throw new Error("WHATSAPP_E2E_QUERY must contain 2 to 120 characters.");
  return result;
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds));
}

if (RUNNER_SOURCE_PATH === resolve(process.argv[1] ?? "")) await runStagingWhatsAppQualification();
