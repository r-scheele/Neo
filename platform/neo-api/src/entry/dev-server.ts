import { notificationQueue, type NotificationRuntime } from "../shared/notifications/dispatch";
import { sweepNotificationDigests } from "../shared/notifications/store";
import { createNotificationWhatsAppAdapter } from "../shared/notifications/whatsapp";
import { observeLogisticsProvider, observePaymentProvider, observePayoutProvider, observeWhatsAppProvider } from "../shared/provider-operations";
import { purgeExpiredCanonicalIdentityProofs } from "../shared/identity";
import { gzip } from "node:zlib";
import { promisify } from "node:util";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";

import { openDatabase, runMigrations, type AppDatabase } from "../shared/db";
import { closedBetaPolicy, closedBetaPolicyForDomain, closedBetaTesterCount, commerceWhatsAppAccessPolicy, homesClosedBetaPolicy, isClosedBetaPhoneAuthorized } from "../shared/closed-beta";
import { capabilityHealthSnapshot, type CapabilityScenarioEvidence } from "../shared/capabilities";
import { runtimeCapabilityTruth } from "../shared/capability-runtime";
import { documentationResponseForPath } from "../shared/documentation";
import { inboxEventPrivacyErased, NEO_SCHEDULED_COMMAND, runDurableWorkerOnce, type ScheduledOutboxHandler } from "../shared/durable-queue";
import { createNeoApplicationVerificationRoute, NEO_APPLICATION_VERIFICATION_PATH, type NeoApplicationVerificationReaders } from "./neo-application-verification";
import { buildNeoBookingOutboxHandler, handoffNeoBookingNotice, NEO_BOOKING_COMMAND_CONTRACT } from "../neo-core/bookings";
import { drainHomesMediaCleanup } from "../homes/homes-media-variants";
import { releaseExpiredHomesErasureHolds } from "../homes/homes-privacy";
import { withNeoMonthlyReportOutbox } from "../neo-core/programme-report-schedules";
import { createNeoInsightSelectorFromEnv } from "../neo-core/programme-insights";
import { closeNeoProgrammeFromScheduledAction } from "../neo-core/programme-runtime";
import { createNeoCoreTelemetry, operationErrorMetadata, readWorkspaceOperationTrace, type NeoCoreHttpOperation } from "../neo-core/operation-telemetry";
import { buildNeoScheduledOutboxHandler } from "../neo-core/scheduled-actions";
import { sweepNeoWorkflowDeadlines } from "../neo-core/workflow-engine";
import { getNeoCampaignMockAdapter, neoApplicationMessagingQueue, receiveVerifiedNeoWhatsAppMessageStatuses, type NeoApplicationMessageAdapter } from "../neo-core/application-messaging";
import { sweepNeoCommunicationCampaigns } from "../neo-core/communication-campaigns";
import { configuredDocumentScanner } from "./neo-document-scanner";
import { purgeExpiredNeoDocuments, type NeoDocumentInspection } from "../neo-core/document-collection";
import { purgeExpiredProfileMemory } from "../neo-core/profile-memory";
import { createNeoProgrammeSandboxPaystackProvider, NeoProgrammePaymentError, receiveNeoProgrammePaymentWebhook } from "../neo-core/programme-payment-intents";
import { handoffNeoScheduledMessage, isNeoProgrammeMessageSourceEligible, sweepNeoDocumentMessages } from "../neo-core/programme-message-sources";
import { HOMES_PRIVACY_NOTIFICATIONS_FEATURE_HANDLER } from "../homes/mobile-privacy-notifications/routes";
import { createHomesSearchAgentHandler } from "../homes/mobile-search-agent/index";
import { homesMobileMapsDetailsHandler } from "../homes/mobile-maps-details/handler";
import { homesRefreshSearchTravelEvidence } from "../homes/mobile-maps-details/distance";
import { homesMapsProviders } from "../homes/mobile-maps-details/providers/instance";
import { evaluateHomesSearchMatches, evaluateHomesListingMatches, queueHomesRentalCostChangeNotifications } from "../homes/homes-matching";
import { RentalCostError } from "../homes/homes-rental-costs";
import { createRentalCostsHandler } from "../homes/homes-rental-costs-mobile";
import { createHomesListingsRouteHandler } from "../homes/mobile-listings/index";
import { handleHomesMobileConnectionsRoute } from "../homes/mobile-connections/index";
import { handleHomesMobileAccessPassRoute } from "../homes/mobile-access-passes/index";
import { createInspectionTrustStaffPort, inspectionTrustFeatureHandler } from "../homes/mobile-inspection-trust/index";
import { createHomesStaffOperationsHandler } from "../homes/mobile-staff-operations/index";
import { createHomesMobileRouter } from "../homes/homes-mobile-router";
import { HOMES_MOBILE_DEFAULT_ROUTE_ID, HOMES_MOBILE_DEFAULT_TENANT_ID } from "../homes/homes-mobile-auth";
import { homesMobileDistanceRewardHandler } from "../homes/homes-mobile-distance-reward";
import { createHomesRewardSandboxPaymentProvider } from "../homes/homes-mover-payments";
import { apiUrl, applicationUrl, docsUrl, effectiveLogisticsDeliveryMode, effectivePaymentDeliveryMode, EnvError, isFullyMocked, isProductionEnv, isRemoteDeployedEnv, neoParentSiteUrl, publicSiteUrl, readEnv, validateEnvironmentIsolation, type RuntimeEnv } from "../shared/env";
import { createIdentityProviderFromEnv, type IdentityProvider } from "../shared/identity";
import { createNinVerificationProviderFromEnv, stageMerchantNinFlowSubmission, type NinVerificationProvider } from "../shared/nin-verification";
import { createObservability, httpTelemetryRoute, type Observability, type ProviderEventInput } from "../shared/observability";
import { type OperationalClosureInput } from "../shared/operational-closure";
import { runtimeOperationalClosure } from "../shared/operational-closure-runtime";
import { operationsConvergenceScannerSnapshot } from "../shared/operations/convergence-scanner";
import { createPaymentProviderFromEnv, verifyPaystackSignature, type PaymentProvider } from "../shared/payments";
import { createPayoutProviderFromEnv, type PayoutProvider } from "../shared/payout-provider";
import {
  assertProviderCertification,
  createCertifiedLogisticsProvider,
  createCertifiedNinProvider,
  createCertifiedPaymentProvider,
  createCertifiedPayoutProvider,
  createCertifiedUploadStorage,
  createCertifiedWhatsAppProvider,
  providerCertificationGate,
  providerCertificationHealth,
  providerCertificationTargetsFromEnv,
  validProviderCertification,
} from "../shared/provider-certification";
import { createLogisticsProviderFromEnv, type LogisticsProvider } from "../shared/shipments";
import type { SellerCatalogImportProvider } from "../commerce/seller-catalog-import";
import { createRuntimeWorkerHandlers, receiveLogisticsCallback, receivePaymentCallback, receivePayoutCallback, receiveWhatsAppCallback, WebhookReceiptError } from "../shared/provider-runtime";
import { addressBucket, consumeRateLimit, legacyProxyClientIp, proxyRanges, rateLimitDigest, resolveClientIp, socketAddress, sweepExpiredRateLimits, type RateLimitRule } from "../shared/rate-limit";
import { createWebhookBodyReader, WebhookBodyError } from "../shared/webhook-body";
import { createUploadStorageFromEnv, type UploadStorage } from "../shared/uploads";
import { webResponseForRequest } from "./web";
import { resolveNeoProgrammeSession, type NeoProgrammeSessionResolver } from "./neo-programme-session";
import { createNeoRegistrationQueue, NEO_REGISTRATION_DOMAIN, parseNeoRegistrationProgrammes } from "../../../../whatsapp/neo-registration/src/registration";
import { isNeoPublicRegistrationPath } from "./neo-public-registration";
import { processBuyerCheckoutFlowRequest, BuyerCheckoutFlowError } from "../../../../whatsapp/neo-commerce/src/buyer-checkout-flow";
import {
  decryptWhatsAppFlowRequest,
  encryptWhatsAppFlowResponse,
  parseEncryptedWhatsAppFlowRequest,
  verifyWhatsAppFlowEndpointSignature,
  whatsappFlowClientErrorNotification,
  WhatsAppFlowEndpointError,
} from "../shared/whatsapp-flow-endpoint";
import { createConversationPlannerFromEnv, mockConversationPlanner } from "../../../../whatsapp/neo-commerce/src/commerce-conversation";
import { createMetaWhatsAppProvider, createMetaWhatsAppProviderFromEnv, mockWhatsAppProvider, stagingWhatsAppDispatchGuard } from "../shared/whatsapp-provider";
import { type ConversationPlanner } from "../shared/commerce-conversation-contracts";
import { createFirecrawlSearchProvider, createSearxngSearchProvider, type WebLookupProvider } from "../shared/conversation-web-lookup";
import type { WhatsAppOutboundMessage, WhatsAppProvider } from "../shared/whatsapp-contracts";
import { lifecycleEvent, recordPlatformLifecycleEvent } from "../shared/platform/domain-observability";
import { configuredWhatsAppCertificationTarget, resolveWhatsAppRouteAccessToken, whatsappNumberRouteCertificationTarget, whatsappNumberRouteHealth, whatsappRouteDirectoryFromEnv } from "../shared/whatsapp-routing";
import { databaseTargetSha256 } from "../shared/release-qualification";
import { channelRoutesById, type ChannelRouteDirectory } from "../shared/platform/channel-routing";
import { declaredCommerceFlows } from "../shared/published-commerce-flows";
import { isExecutionTraceId, REQUEST_ID_HEADER, requestCorrelationId } from "../shared/request-correlation";
import { createQueueTelemetryWriter, queueOperationsHealth, readQueueTrace } from "../shared/queue-observability";
import { adminSessionContext } from "../commerce/admin-auth";
import { NeoTenantIsolationError } from "../neo-core/tenant-isolation";
import type { CommerceSupplyOrchestrator } from "../commerce/commerce-supply";

const gzipBody = promisify(gzip);

function acceptsGzip(header?: string): boolean {
  const codings = new Map(header?.split(",").map((coding) => {
    const [name, weight] = coding.trim().toLowerCase().split(";");
    const quality = weight === undefined ? 1 : Number(/^q=(0(?:\.[0-9]{0,3})?|1(?:\.0{0,3})?)$/.exec(weight.trim())?.[1]);
    return [name?.trim(), quality] as const;
  }));
  return (codings.get("gzip") ?? codings.get("*") ?? 0) > 0;
}

const MAX_REQUEST_BODY_BYTES = 6_000_000;
const MAX_PROVIDER_CALLBACK_BYTES = 512 * 1024;
const AUTH_RATE_LIMIT = { max: 10, name: "auth", windowMs: 60_000 };
const CREATOR_AUTH_RATE_LIMIT = { ...AUTH_RATE_LIMIT, name: "creator-auth" };
const ORDER_AUTH_RATE_LIMIT = { ...AUTH_RATE_LIMIT, name: "order-auth" };
const SELLER_WRITE_RATE_LIMIT = { max: 60, name: "seller-web", windowMs: 60_000 };
const HOMES_READ_RATE_LIMIT = { max: 120, name: "homes-api-read", windowMs: 60_000 };
const HOMES_WRITE_RATE_LIMIT = { max: 60, name: "homes-api-write", windowMs: 60_000 };
const UNRESOLVED_CLAIM_LIMIT = 600;
const REGISTRATION_RATE_LIMIT = { max: 60, name: "registration", windowMs: 60_000 };
const NEO_UPLOAD_RATE_LIMIT = { max: 45, name: "neo-document-upload", windowMs: 60_000 };
const NEO_DOWNLOAD_RATE_LIMIT = { max: 30, name: "neo-document-download", windowMs: 60_000 };
const NEO_REVIEW_RATE_LIMIT = { max: 120, name: "neo-application-review", windowMs: 60_000 };
const WEBHOOK_RATE_LIMIT = { max: 120, name: "webhook", windowMs: 60_000 };
const INVALID_SIGNATURE_LIMIT = { max: 20, name: "invalid-webhook-signature", windowMs: 60_000 };

function isOpaqueHoldId(id: string): boolean {
  return /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id);
}

/** Stable, data-free code for a failed worker pass: a short error code when the error has one. */
export function durableWorkerFailureCode(error: unknown): string {
  const code = typeof error === "object" && error !== null && "code" in error ? (error as { code: unknown }).code : undefined;
  return typeof code === "string" && ["ECONNRESET", "ECONNREFUSED", "EPIPE", "ETIMEDOUT", "40001", "40P01", "53200"].includes(code) ? code : "unclassified";
}

/**
 * Runs one worker pass. A failed pass is retried on the next tick; it must never take the process
 * down. Only the error name and a stable code are logged: messages can carry queue or personal data.
 */
export async function guardDurableWorkerPass(pass: () => Promise<void>, log?: (message: string, fields: { error: string; code: string }) => void): Promise<void> {
  try {
    await pass();
  } catch (error) {
    log?.("Durable worker pass failed", {
      error: error instanceof TypeError ? "TypeError" : error instanceof Error ? "Error" : "UnknownError",
      code: durableWorkerFailureCode(error),
    });
  }
}

export function createAppServer(input: { db: AppDatabase; env?: RuntimeEnv; observability?: Observability; uploadStorage?: UploadStorage; inspectNeoDocument?: NeoDocumentInspection; neoApplicationVerification?: NeoApplicationVerificationReaders; identityProvider?: IdentityProvider; ninVerificationProvider?: NinVerificationProvider; payoutProvider?: PayoutProvider; logisticsProvider?: LogisticsProvider; paymentProvider?: PaymentProvider; whatsappProvider?: WhatsAppProvider; whatsappProvidersByRouteId?: ReadonlyMap<string, WhatsAppProvider>; conversationPlanner?: ConversationPlanner; sellerCatalogImportProvider?: SellerCatalogImportProvider; supplyOrchestrator?: CommerceSupplyOrchestrator; supplyComparisonEnabled?: boolean; webLookupProvider?: WebLookupProvider; capabilityScenarioEvidence?: readonly CapabilityScenarioEvidence[]; operationalClosureEvidence?: OperationalClosureInput; neoCampaignMockAdapters?: ReadonlyMap<string, NeoApplicationMessageAdapter>; neoApplicationMockAdapters?: ReadonlyMap<string, NeoApplicationMessageAdapter>; rateLimitNow?: () => Date; webhookBodyReader?: ReturnType<typeof createWebhookBodyReader>; workerEnabled?: () => boolean; onWorkerStateChange?: (running: boolean) => void; neoApplicationMessageAdapters?: ReadonlyMap<string, NeoApplicationMessageAdapter> }) {
  const env = input.env ?? readEnv();
  if (input.env?.APP_ENV === "staging") {
    const violations = validateEnvironmentIsolation(env);
    if (violations.length) throw new EnvError(violations);
  }
  const staging = env.APP_ENV === "staging";
  const deployment = {
    environment: env.APP_ENV,
    certificationEnvironment: env.PROVIDER_CERTIFICATION_ENVIRONMENT ?? env.APP_ENV,
    sharedWabaAcknowledged: staging && Boolean(env.STAGING_ACKNOWLEDGED_SHARED_WABA_ID),
  };
  const suppliedDeliveryDefault = staging ? "outbox" : "direct";
  const whatsappChannelRoutes = validatedWhatsAppRouteDirectory(env);
  const whatsappRoutesById = channelRoutesById(whatsappChannelRoutes);
  const db = input.db;
  const observability = input.observability ?? createObservability({ enabled: env.APP_ENV !== "test", environment: env.APP_ENV });
  const telemetryWriter = env.PROCESS_ROLE === "web" ? undefined : createQueueTelemetryWriter(db, observability.log);
  const platformTraceTenants = new Set(["neo", HOMES_MOBILE_DEFAULT_TENANT_ID, ...[...whatsappRoutesById.values()].map((route) => route.tenantId)]);

  function stageProvider(provider: WhatsAppProvider, phoneId: string | undefined): WhatsAppProvider {
    const guard = stagingWhatsAppDispatchGuard(env, phoneId);
    if (!guard) return provider;
    async function check(message: WhatsAppOutboundMessage) {
      try {
        guard!(message);
      } catch (error) {
        observability.log({ event: "staging.whatsapp_dispatch_blocked", level: "warn", ...deployment });
        throw error;
      }
    }
    return {
      ...provider,
      async sendMessage(message) {
        await check(message);
        return await provider.sendMessage(message);
      },
      async prepareMessageSend(message) {
        await check(message);
        const send = provider.prepareMessageSend ? await provider.prepareMessageSend(message) : () => provider.sendMessage(message);
        return async () => {
          await check(message);
          return send();
        };
      },
    };
  }
  const neoCoreTelemetry = createNeoCoreTelemetry(observability, env.AUTH_SESSION_SECRET);
  const neoRateLimitSecret = env.AUTH_SESSION_SECRET && env.AUTH_SESSION_SECRET.length >= 32
    ? env.AUTH_SESSION_SECRET : randomBytes(32);
  const rateLimitNow = input.rateLimitNow ?? (() => new Date());
  let trustedProxyRanges = proxyRanges("");
  try {
    trustedProxyRanges = proxyRanges(env.TRUSTED_PROXY_CIDRS);
  } catch {
    observability.log({ event: "rate_limit.proxy_config", level: "warn",
      message: "Invalid TRUSTED_PROXY_CIDRS. Forwarding is disabled and anonymous clients may share a proxy limit." });
  }
  const legacyProxyHops = env.TRUSTED_PROXY_CIDRS === undefined ? env.TRUSTED_PROXY_HOPS ?? 0 : 0;
  if (isRemoteDeployedEnv(env) && env.TRUSTED_PROXY_CIDRS === undefined) {
    observability.log({ event: "rate_limit.proxy_config", level: "warn",
      message: "Set TRUSTED_PROXY_CIDRS to verify client addresses behind the proxy. Anonymous clients may share a proxy limit. Legacy hops only apply to private proxy peers.",
      legacyNeoCoreProxyHops: legacyProxyHops > 0 });
  }
  let warnedProxyFallback = false;
  let recordingInvalidSignature = false;
  const readWebhookBody = input.webhookBodyReader ?? createWebhookBodyReader();
  const selectInsightHighlights = createNeoInsightSelectorFromEnv(env, observability.log);
  const inspectNeoDocument = input.inspectNeoDocument ?? configuredDocumentScanner(env.NEO_DOCUMENT_SCANNER_PATH);
  const applicationVerification = input.neoApplicationVerification && createNeoApplicationVerificationRoute(db, input.neoApplicationVerification, observability);
  const rawUploadStorage = input.uploadStorage ?? createUploadStorageFromEnv(env);
  const identityProvider = input.identityProvider ?? createIdentityProviderFromEnv(env);
  const rawNinVerificationProvider = input.ninVerificationProvider ?? createNinVerificationProviderFromEnv(env);
  const rawPayoutProvider = input.payoutProvider ?? createPayoutProviderFromEnv(env);
  const rawLogisticsProvider = input.logisticsProvider ?? createLogisticsProviderFromEnv(env);
  const rawWhatsAppProvider = input.whatsappProvider ?? whatsappProviderForEnv(env) ?? mockWhatsAppProvider;
  const rawPaymentProvider = input.paymentProvider ?? createPaymentProviderFromEnv(env);
  const programmeSandboxSecret = (env.APP_ENV === "local" || env.APP_ENV === "test") && env.PAYSTACK_SECRET_KEY?.startsWith("sk_test_")
    ? env.PAYSTACK_SECRET_KEY : undefined;
  const programmeSandboxPayments = programmeSandboxSecret ? createNeoProgrammeSandboxPaystackProvider(programmeSandboxSecret) : undefined;
  const baseCertificationTargets = providerCertificationTargetsFromEnv(env, {
    whatsapp: rawWhatsAppProvider.name,
    payment: rawPaymentProvider.name,
    logistics: rawLogisticsProvider.name,
    identity: rawNinVerificationProvider.name,
    payout: rawPayoutProvider.name,
  });
  const certificationTargets = {
    ...baseCertificationTargets,
    whatsapp: configuredWhatsAppCertificationTarget(env, baseCertificationTargets.whatsapp),
  };
  const betaPolicy = closedBetaPolicy(env);
  const commerceAccessPolicy = commerceWhatsAppAccessPolicy(env);
  const homesBetaPolicy = homesClosedBetaPolicy(env);
  const uploadStorage = createCertifiedUploadStorage(db, rawUploadStorage, providerCertificationGate(env, certificationTargets.object_storage), staging ? undefined : betaPolicy);
  const payoutProvider = createCertifiedPayoutProvider(db, observePayoutProvider(rawPayoutProvider), providerCertificationGate(env, certificationTargets.payout));
  const logisticsProvider = createCertifiedLogisticsProvider(db, observeLogisticsProvider(rawLogisticsProvider), providerCertificationGate(env, certificationTargets.logistics), staging ? undefined : betaPolicy);
  // Staging WhatsApp keeps the closed-beta tester lane so allowlisted testers get replies before
  // certification. stageProvider still refuses any recipient outside STAGING_ALLOWED_RECIPIENT_PHONES
  // and any production sender before this runs. Other staging provider effects stay certification-only.
  const whatsappProvider = stageProvider(createCertifiedWhatsAppProvider(db, observeWhatsAppProvider(rawWhatsAppProvider),
    providerCertificationGate(env, certificationTargets.whatsapp), commerceAccessPolicy),
  env.META_WHATSAPP_PHONE_NUMBER_ID);
  const homesSearchHandler = createHomesSearchAgentHandler({
    refreshMatches: async ({ db: searchDb, session, search }) => {
      const route = whatsappRoutesById.get(session.routeId);
      if (!env.HOMES_MATCHING_ENABLED || !route?.enabled || route.domain !== "homes" || route.tenantId !== session.tenantId || route.environment !== env.APP_ENV) {
        return { status: "unavailable", message: "Matching needs the configured Homes channel. Your search is saved." };
      }
      const travel = await homesRefreshSearchTravelEvidence(searchDb, { tenantId: session.tenantId, participantId: session.participantId, subscriptionId: search.id }, homesMapsProviders());
      if (travel.unavailable || travel.nextListingId) return { status: "unavailable", message: "Some travel estimates are unavailable. Your search is saved." };
      const eventId = randomUUID();
      await evaluateHomesSearchMatches(searchDb, { tenantId: session.tenantId, subscriptionId: search.id, routeId: route.routeId, urgencyAccessEnabled: env.HOMES_URGENCY_ACCESS_ENABLED ?? false,
        channelAddress: { businessAccountId: route.accountId, phoneNumberId: route.addressId }, sourceEventId: eventId, traceId: eventId });
      return { status: "ready" };
    },
  });
  const rawWhatsAppProvidersByRouteId = input.whatsappProvidersByRouteId
    ?? createWhatsAppRouteProviders(env, whatsappChannelRoutes, rawWhatsAppProvider, Boolean(input.whatsappProvider));
  const whatsappCertificationTargetsByRouteId = new Map([...whatsappRoutesById.values()].map((route) => {
    const provider = rawWhatsAppProvidersByRouteId.get(route.routeId);
    return [route.routeId, whatsappNumberRouteCertificationTarget(route, {
      ...baseCertificationTargets.whatsapp,
      provider: provider?.name ?? baseCertificationTargets.whatsapp.provider,
    })];
  }));
  const whatsappProvidersByRouteId = new Map([...rawWhatsAppProvidersByRouteId.entries()].map(([routeId, provider]) => {
    const route = whatsappRoutesById.get(routeId);
    return [
      routeId,
      stageProvider(createCertifiedWhatsAppProvider(
        db,
        observeWhatsAppProvider(provider),
        providerCertificationGate(env, whatsappCertificationTargetsByRouteId.get(routeId)!),
        closedBetaPolicyForDomain(route?.domain, { commerce: commerceAccessPolicy, homes: homesBetaPolicy }),
      ), route?.addressId),
    ];
  }));
  const registrationProgrammes = parseNeoRegistrationProgrammes(env.NEO_WHATSAPP_REGISTRATION);
  const registrationRoutes = [...whatsappRoutesById.values()].filter((route) => route.enabled && route.domain === NEO_REGISTRATION_DOMAIN);
  if (registrationProgrammes.some((programme) => !registrationRoutes.some((route) => route.routeId === programme.routeId))) {
    throw new Error("WhatsApp registration programme needs an enabled registration route.");
  }
  const registrationQueue = registrationRoutes.length ? createNeoRegistrationQueue({
    programmes: registrationProgrammes, routes: whatsappRoutesById, providers: whatsappProvidersByRouteId,
    secret: env.AUTH_SESSION_SECRET ?? "", origin: applicationUrl(env),
  }) : undefined;
  const homesRoute = whatsappRoutesById.get(HOMES_MOBILE_DEFAULT_ROUTE_ID);
  const homesWhatsAppProvider = homesRoute?.enabled && homesRoute.domain === "homes"
    && homesRoute.tenantId === HOMES_MOBILE_DEFAULT_TENANT_ID && homesRoute.environment === env.APP_ENV
    ? whatsappProvidersByRouteId.get(homesRoute.routeId)
    : !whatsappChannelRoutes && (env.APP_ENV === "local" || env.APP_ENV === "test") ? whatsappProvider : undefined;
  const homesMobileRouter = createHomesMobileRouter({
    db,
    env,
    uploadStorage,
    whatsappProvider: homesWhatsAppProvider,
    whatsappRoute: homesRoute,
    async participantRetryAfter(participantId, method) {
      const rule = method === "GET" || method === "HEAD" ? HOMES_READ_RATE_LIMIT : HOMES_WRITE_RATE_LIMIT;
      const actorHash = rateLimitDigest(neoRateLimitSecret, rule.name, "actor", participantId);
      const decision = await consumeRateLimit(db, `${rule.name}:${actorHash}`, rule, rateLimitNow());
      if (decision.allowed) return undefined;
      observability.log({ event: "rate_limit.blocked", level: "warn", bucket_namespace: rule.name,
        actor_hash: actorHash, retry_after_sec: decision.retryAfterSeconds });
      return decision.retryAfterSeconds;
    },
    featureHandlers: [
      homesMobileDistanceRewardHandler({ sandboxPaymentProvider: (env.APP_ENV === "local" || env.APP_ENV === "test") && env.MOCK_PAYMENT_PROVIDER === false && env.PAYSTACK_SECRET_KEY?.startsWith("sk_test_")
        ? createHomesRewardSandboxPaymentProvider({ secretKey: env.PAYSTACK_SECRET_KEY }) : undefined }),
      createRentalCostsHandler({ onPublishedChange: async (costDb, change) => {
        const listing = await costDb.queryOne<{ source_route_id: string }>("SELECT source_route_id FROM homes_listings WHERE tenant_id=$1 AND id=$2", [change.tenantId, change.listingId]);
        const route = listing && whatsappRoutesById.get(listing.source_route_id);
        if (!env.HOMES_MATCHING_ENABLED || !route?.enabled || route.domain !== "homes" || route.tenantId !== change.tenantId || route.environment !== env.APP_ENV) throw new RentalCostError("Costs", "The Homes channel must be configured before published costs can change.", 503);
        const sourceEventId = `rental-cost-change:${change.listingId}:v${change.listingVersion}`;
        const input = { tenantId: change.tenantId, listingId: change.listingId, listingVersion: change.listingVersion, routeId: route.routeId, channelAddress: { businessAccountId: route.accountId, phoneNumberId: route.addressId }, sourceEventId, traceId: sourceEventId };
        await queueHomesRentalCostChangeNotifications(costDb, input);
        await evaluateHomesListingMatches(costDb, { ...input, urgencyAccessEnabled: env.HOMES_URGENCY_ACCESS_ENABLED ?? false });
      } }),
      handleHomesMobileConnectionsRoute,
      createHomesListingsRouteHandler({ storage: uploadStorage, onPublished: async ({ db: listingDb, tenantId, listingId }) => {
        if (!env.HOMES_MATCHING_ENABLED) return;
        const listing = await listingDb.queryOne<{ source_route_id: string; version: number }>("SELECT source_route_id,version FROM homes_listings WHERE tenant_id=$1 AND id=$2 AND status='published'", [tenantId, listingId]);
        const route = listing && whatsappRoutesById.get(listing.source_route_id);
        if (!listing || !route?.enabled || route.channel !== "whatsapp" || route.domain !== "homes" || route.tenantId !== tenantId || route.environment !== env.APP_ENV) throw new Error("The configured Homes channel is required before publication can start matching.");
        const sourceEventId = `mobile-listing-published:${listingId}:v${listing.version}`;
        await evaluateHomesListingMatches(listingDb, { tenantId, listingId, routeId: route.routeId,
          channelAddress: { businessAccountId: route.accountId, phoneNumberId: route.addressId }, sourceEventId, traceId: sourceEventId, urgencyAccessEnabled: env.HOMES_URGENCY_ACCESS_ENABLED });
      } }),
      homesMobileMapsDetailsHandler,
      homesSearchHandler,
      HOMES_PRIVACY_NOTIFICATIONS_FEATURE_HANDLER,
      handleHomesMobileAccessPassRoute,
      async (ctx) => await inspectionTrustFeatureHandler(ctx, uploadStorage),
      createHomesStaffOperationsHandler({ inspectionTrust: createInspectionTrustStaffPort(db) }),
    ],
  });
  const paymentProvider = createCertifiedPaymentProvider(db, observePaymentProvider(rawPaymentProvider), {
    payment: providerCertificationGate(env, certificationTargets.payment),
    refund: providerCertificationGate(env, certificationTargets.refund),
  }, staging ? undefined : betaPolicy);
  const ninVerificationProvider = createCertifiedNinProvider(db, rawNinVerificationProvider, providerCertificationGate(env, certificationTargets.identity), staging ? undefined : betaPolicy);
  const campaignAdapters = env.APP_ENV === "local" || env.APP_ENV === "test"
    ? new Map(input.neoCampaignMockAdapters) : undefined;
  const applicationMessageAdapters = new Map([...input.neoApplicationMessageAdapters ?? []].filter(([routeId, adapter]) => {
    const route = whatsappRoutesById.get(routeId);
    return route?.enabled && route.environment === env.APP_ENV && route.provider === "meta"
      && adapter.channel === "whatsapp" && adapter.workspaceId === route.tenantId;
  }));
  const applicationMocks = input.neoApplicationMockAdapters;
  const applicationAdapters = (env.APP_ENV === "local" || env.APP_ENV === "test") && env.MOCK_WHATSAPP_PROVIDER && applicationMocks
    ? new Map([...applicationMocks].filter(([route, adapter]) =>
      adapter.channel === "whatsapp" && getNeoCampaignMockAdapter(applicationMocks, route, adapter.workspaceId, adapter.channel)))
    : undefined;
  // Local/test mocks overlay the route-gated provider adapters for outbound sends only; verified Meta status receipts use the provider adapters.
  const applicationQueueAdapters = applicationAdapters ? new Map([...applicationMessageAdapters, ...applicationAdapters]) : applicationMessageAdapters;
  const notificationsEnabled = env.NEO_NOTIFICATION_DISPATCH_ENABLED === true
    && (env.APP_ENV === "local" || env.APP_ENV === "test") && env.MOCK_WHATSAPP_PROVIDER && whatsappProvider.name === "mock";
  const notifications: NotificationRuntime = {
    enabled: notificationsEnabled,
    environment: env.APP_ENV,
    whatsappAccountTimeZone: env.NEO_WHATSAPP_ACCOUNT_TIMEZONE,
    routes: whatsappRoutesById,
    maxTemplateAgeMs: (env.NEO_NOTIFICATION_TEMPLATE_MAX_AGE_HOURS ?? 24) * 3_600_000,
    adapters: new Map([...whatsappProvidersByRouteId].filter(([, provider]) => notificationsEnabled && provider.name === "mock")
      .map(([routeId, provider]) => [routeId, createNotificationWhatsAppAdapter(provider)])),
  };
  let lastNotificationSweep = 0;
  const workerHandlers = createRuntimeWorkerHandlers(db, {
    domainQueueRegistrations: [
      ...(notificationsEnabled ? [notificationQueue(notifications)] : []),
      neoApplicationMessagingQueue(applicationQueueAdapters, isNeoProgrammeMessageSourceEligible, campaignAdapters, staging ? {
        recipients: env.STAGING_OPEN_ACCESS_ENABLED ? undefined : new Set(env.STAGING_ALLOWED_RECIPIENT_PHONES),
        async certifyRoute(tx, routeId) {
          const target = whatsappCertificationTargetsByRouteId.get(routeId);
          if (!target) throw new Error("Staging application messaging requires a configured WhatsApp route.");
          await assertProviderCertification(tx, providerCertificationGate(env, { ...target, provider: "meta" }));
        },
      } : undefined),
      ...(registrationQueue ? [registrationQueue] : []),
    ],
    whatsappProvider,
    paymentProvider,
    logisticsProvider,
    conversationPlanner: input.conversationPlanner ?? createConversationPlannerFromEnv(env) ?? mockConversationPlanner,
    applicationRelease: env.APPLICATION_RELEASE,
    whatsappDeliveryMode: env.WHATSAPP_DELIVERY_MODE ?? suppliedDeliveryDefault,
    paymentDeliveryMode: effectivePaymentDeliveryMode(env),
    logisticsDeliveryMode: effectiveLogisticsDeliveryMode(env),
    appUrl: applicationUrl(env),
    metaCatalogId: env.META_COMMERCE_CATALOG_ID,
    addressFlowId: env.META_WHATSAPP_ADDRESS_FLOW_ID,
    paymentFlowId: env.META_WHATSAPP_PAYMENT_FLOW_ID,
    buyerCheckoutFlowId: env.META_WHATSAPP_BUYER_CHECKOUT_FLOW_ID,
    buyerCheckoutFlowEnabled: env.WHATSAPP_BUYER_CHECKOUT_FLOW_ENABLED,
    sellerCatalogImportEnabled: env.SELLER_CATALOG_IMPORT_ENABLED,
    verificationFlowId: env.META_WHATSAPP_VERIFICATION_FLOW_ID,
    publishedFlows: declaredCommerceFlows(env, whatsappRoutesById.values()),
    identityHashSecret: env.AUTH_SESSION_SECRET,
    ninVerificationProvider,
    uploadStorage,
    payoutProvider,
    payoutTransfersEnabled: env.PAYOUT_TRANSFERS_ENABLED,
    paymentRefundsEnabled: env.PAYMENT_REFUNDS_ENABLED,
    payoutEncryptionSecret: env.AUTH_SESSION_SECRET,
    stagingCommerceEnv: staging ? env : undefined,
    automatedCommerceWritesEnabled: env.AUTOMATED_COMMERCE_WRITES_ENABLED ?? !isRemoteDeployedEnv(env),
    commerceEnabled: env.COMMERCE_WHATSAPP_ENABLED ?? true,
    webLookupEnabled: env.WEB_LOOKUP_ENABLED ?? false,
    // Both stay off unless switched on. The owner approved production on 2026-12-26, ahead of the #694 review.
    assistantToolsEnabled: env.ASSISTANT_TOOLS_ENABLED ?? false,
    webLookupProvider: !env.WEB_LOOKUP_ENABLED ? undefined : input.webLookupProvider
      // A self-hosted SearXNG costs nothing per search, so it wins over the paid service when both are set.
      ?? (env.SEARXNG_URL ? createSearxngSearchProvider(input.db, { baseUrl: env.SEARXNG_URL, dailySearchesPerPerson: env.WEB_SEARCH_DAILY_LIMIT_PER_PERSON })
        : env.FIRECRAWL_API_KEY ? createFirecrawlSearchProvider(input.db, { apiKey: env.FIRECRAWL_API_KEY, dailySearchesPerPerson: env.WEB_SEARCH_DAILY_LIMIT_PER_PERSON }) : undefined),
    assistantDialoguePolicyEnabled: env.ASSISTANT_DIALOGUE_POLICY_ENABLED ?? true,
    assistantGroundedResponseEnabled: env.ASSISTANT_GROUNDED_RESPONSE_ENABLED ?? false,
    retentionSellerAttentionEnabled: env.RETENTION_SELLER_ATTENTION_ENABLED ?? false,
    retentionPostPurchaseEnabled: env.RETENTION_POST_PURCHASE_ENABLED ?? false,
    retentionReorderEnabled: env.RETENTION_REORDER_ENABLED ?? false,
    retentionSavedIntentsEnabled: env.RETENTION_SAVED_INTENTS_ENABLED ?? false,
    retentionAlertsEnabled: env.RETENTION_ALERTS_ENABLED ?? false,
    retentionPersonalizationEnabled: env.RETENTION_PERSONALIZATION_ENABLED ?? false,
    supplyOrchestrator: env.COMMERCE_EXTERNAL_SUPPLY_ROUTING_ENABLED ? input.supplyOrchestrator : undefined,
    supplyComparisonEnabled: Boolean(
      env.COMMERCE_EXTERNAL_SUPPLY_ROUTING_ENABLED
      && env.COMMERCE_EXTERNAL_SUPPLY_COMPARISON_ENABLED
      && input.supplyComparisonEnabled,
    ),
    closedBeta: commerceAccessPolicy,
    homesEnabled: env.HOMES_ENABLED ?? false,
    homesSupplyEnabled: env.HOMES_SUPPLY_ENABLED ?? false,
    homesDemandEnabled: env.HOMES_DEMAND_ENABLED ?? false,
    homesMatchingEnabled: env.HOMES_MATCHING_ENABLED ?? false,
    homesUrgencyAccessEnabled: env.HOMES_URGENCY_ACCESS_ENABLED ?? false,
    homesClosedBeta: homesBetaPolicy,
    whatsappProvidersByRouteId,
    homesMobileAuth: { env, route: homesRoute },
  });
  const programmeOutbox = withNeoMonthlyReportOutbox(buildNeoScheduledOutboxHandler({
    closeProgramme: closeNeoProgrammeFromScheduledAction, handoff: handoffNeoScheduledMessage,
  }));
  const bookingOutbox = buildNeoBookingOutboxHandler(handoffNeoBookingNotice);
  const scheduledHandler = (command: Parameters<ScheduledOutboxHandler["execute"]>[1]) =>
    command.commandContractVersion === NEO_BOOKING_COMMAND_CONTRACT ? bookingOutbox : programmeOutbox;
  const scheduledOutbox: ScheduledOutboxHandler = {
    lockScope: (db, command) => scheduledHandler(command).lockScope(db, command),
    execute: (db, command, now) => scheduledHandler(command).execute(db, command, now),
    recordFailure: (db, command, now) => scheduledHandler(command).recordFailure(db, command, now),
  };
  const workerId = randomUUID();
  let workerRunning = false;
  let shuttingDown = false;
  let lastHomesMediaCleanup = 0;
  let lastNeoDocumentCleanup = 0;
  let lastNeoCampaignSweep = 0;
  let lastWorkflowDeadlineSweep = 0;
  let lastIdentityProofPurge = 0;
  let lastRateLimitSweep = 0;
  const checkpoint = () => {
    if (shuttingDown || input.workerEnabled?.() === false) return;
    telemetryWriter?.checkpoint(workerId, env.PROCESS_ROLE === "worker" ? "worker" : "all", new Date().toISOString());
  };
  checkpoint();
  const checkpointInterval = telemetryWriter ? setInterval(checkpoint, 5_000) : undefined;
  checkpointInterval?.unref();
  const runWorker = async () => {
    if (workerRunning || shuttingDown || env.PROCESS_ROLE === "web" || input.workerEnabled?.() === false) return;
    workerRunning = true;
    input.onWorkerStateChange?.(true);
    try {
      await guardDurableWorkerPass(async () => {
        if (Date.now() - lastHomesMediaCleanup >= 30_000) {
          lastHomesMediaCleanup = Date.now();
          await drainHomesMediaCleanup(db, uploadStorage, 3).catch(() => undefined);
        }
        if (!shuttingDown && input.workerEnabled?.() !== false && Date.now() - lastNeoDocumentCleanup >= 30_000) {
          lastNeoDocumentCleanup = Date.now();
          await purgeExpiredProfileMemory(db).catch((error: unknown) => {
            if (env.APP_ENV !== "test") console.error("Profile memory cleanup failed", durableWorkerFailureCode(error));
          });
          const logCleanupFailure = (error: unknown) => {
            if (env.APP_ENV !== "test") console.error("Neo document cleanup failed", durableWorkerFailureCode(error));
          };
          await purgeExpiredNeoDocuments(db, uploadStorage, { limit: 5, onRetry: logCleanupFailure }).catch(logCleanupFailure);
          await sweepNeoDocumentMessages(db, { now: new Date().toISOString(), limit: 5 }).catch((error: unknown) => {
            if (env.APP_ENV !== "test") console.error("Neo document reminder sweep failed", durableWorkerFailureCode(error));
          });
        }
        if (!shuttingDown && input.workerEnabled?.() !== false && Date.now() - lastIdentityProofPurge >= 60 * 60_000) {
          lastIdentityProofPurge = Date.now();
          telemetryWriter?.prune(new Date(lastIdentityProofPurge).toISOString());
          await purgeExpiredCanonicalIdentityProofs(db).catch((error: unknown) => {
            if (env.APP_ENV !== "test") console.error("Identity proof purge failed", durableWorkerFailureCode(error));
          });
          // Each hold is released on its own; a failing one is named by its opaque ID only.
          await releaseExpiredHomesErasureHolds(db).then((sweep) => {
            if (env.APP_ENV === "test") return;
            if (sweep.failed.length) console.error("Homes erasure hold releases failed", sweep.failed.length,
              sweep.failed.map(({ holdId }) => holdId).filter(isOpaqueHoldId));
            // A hold past its expiry by more than a sweep interval breaks the 90-day promise: count and IDs only.
            if (sweep.overdue.count > 0) console.warn("Homes erasure holds overdue", sweep.overdue.count, sweep.overdue.holdIds.filter(isOpaqueHoldId));
          }).catch((error: unknown) => {
            if (env.APP_ENV !== "test") console.error("Homes erasure hold sweep failed", durableWorkerFailureCode(error));
          });
        }
        if (!shuttingDown && input.workerEnabled?.() !== false && Date.now() - lastWorkflowDeadlineSweep >= 30_000) {
          lastWorkflowDeadlineSweep = Date.now();
          await sweepNeoWorkflowDeadlines(db).catch((error: unknown) => {
            if (env.APP_ENV !== "test") console.error("Neo workflow deadline sweep failed", durableWorkerFailureCode(error));
          });
        }
        if (!shuttingDown && input.workerEnabled?.() !== false && Date.now() - lastNeoCampaignSweep >= 1_000) {
          lastNeoCampaignSweep = Date.now();
          await sweepNeoCommunicationCampaigns(db, { now: new Date().toISOString() }, campaignAdapters).catch((error: unknown) => {
            if (env.APP_ENV !== "test") console.error("Neo campaign sweep failed", durableWorkerFailureCode(error));
          });
        }
        if (notificationsEnabled && !shuttingDown && input.workerEnabled?.() !== false && Date.now() - lastNotificationSweep >= 1_000) {
          lastNotificationSweep = Date.now();
          await sweepNotificationDigests(db, new Date(lastNotificationSweep).toISOString()).catch((error: unknown) => {
            if (env.APP_ENV !== "test") console.error("Neo notification digest sweep failed", durableWorkerFailureCode(error));
          });
        }
        if (!shuttingDown && Date.now() - lastRateLimitSweep >= 60_000) {
          lastRateLimitSweep = Date.now();
          await sweepExpiredRateLimits(db, rateLimitNow()).catch(() => {
            observability.log({ event: "rate_limit.sweep_failed", level: "warn" });
          });
        }
        for (let index = 0; index < 50 && !shuttingDown; index += 1) {
          if (input.workerEnabled?.() === false) break;
          const startedAt = Date.now();
          const run = () => runDurableWorkerOnce(db, { ...workerHandlers, scheduledOutbox, notificationsEnabled }, { workerId });
          const result = telemetryWriter ? await telemetryWriter.observePass(env.APP_ENV, run, (pass) => pass.outbox) : await run();
          const command = result.outbox;
          if (command?.commandType === NEO_SCHEDULED_COMMAND) {
            telemetryWriter?.readAfterCommit(`SELECT action.workspace_id, action.submission_id, action.due_at
              FROM neo_scheduled_actions action JOIN outbox_commands command
                ON command.id = action.outbox_id AND command.tenant_id = action.workspace_id
              WHERE command.id = $1 AND command.tenant_id = $2 AND command.privacy_erased_at IS NULL AND command.trace_id <> '[erased]'`,
            [command.id, command.tenantId], ([row]) => {
              const scope = typeof row?.submission_id === "string" && typeof row?.workspace_id === "string"
                ? { submissionId: row.submission_id, workspaceId: row.workspace_id } : undefined;
              neoCoreTelemetry.scheduledResult({
                executionTraceId: command.traceId, scope, dueAt: typeof row?.due_at === "string" ? row.due_at : undefined,
                startedAt, status: command.status, attempt: command.attempts,
              });
            });
          }
          if (!result.inbox && !result.outbox) break;
        }
      }, env.APP_ENV === "test" ? undefined : console.error);
    } finally {
      workerRunning = false;
      input.onWorkerStateChange?.(false);
    }
  };
  const workerInterval = env.PROCESS_ROLE === "web" ? undefined : setInterval(() => void runWorker(), 250);
  if (env.PROCESS_ROLE !== "worker") workerInterval?.unref();

  const server = createServer(async (request, response) => {
    const startedAt = Date.now();
    const url = new URL(request.url ?? "/", applicationUrl(env));
    const hostname = requestHostname(request);
    const verification = NEO_APPLICATION_VERIFICATION_PATH.exec(url.pathname);
    const cookie = headerValue(request.headers.cookie);
    const authorization = headerValue(request.headers.authorization);
    const operation = neoCoreHttpOperation(request.method, url.pathname);
    const malformedPath = operation === "malformed_path";
    const neoOperation = malformedPath ? undefined : operation;
    const neoRequest = neoOperation && neoCoreTelemetry.request(neoOperation, startedAt);
    const requestId = neoRequest?.requestId ?? requestCorrelationId();
    const webLimitPath = webRateLimitPath(request.method, url.pathname);
    const logPath = malformedPath ? httpTelemetryRoute("/invalid-path")
      : webLimitPath === "/seller" ? sellerWriteLogPath(url.pathname) : webLimitPath ?? httpTelemetryRoute(url.pathname);
    const recordProviderEvent = (event: Omit<ProviderEventInput, "error" | "requestId" | "durationMs">) => {
      observability.recordProviderEvent({
        ...event, requestId, durationMs: Math.max(0, Date.now() - startedAt),
      });
    };
    const receiptHeaders = (traceId?: string): Record<string, string> =>
      isExecutionTraceId(traceId) ? { "X-Neo-Execution-Trace": traceId, "Cache-Control": "no-store" } : {};
    const neoSessions = new Map<boolean, ReturnType<NeoProgrammeSessionResolver>>();
    const resolveNeoSession: NeoProgrammeSessionResolver = (seller) => {
      const session = neoSessions.get(seller) ?? resolveNeoProgrammeSession(db, seller, cookie, env.AUTH_SESSION_SECRET);
      neoSessions.set(seller, session);
      return session;
    };
    const peer = socketAddress(request);
    const clientIp = resolveClientIp(request, trustedProxyRanges);
    if (!warnedProxyFallback && clientIp === peer && request.headers["x-forwarded-for"] !== undefined && isRemoteDeployedEnv(env)) {
      warnedProxyFallback = true;
      observability.log({ event: "rate_limit.proxy_fallback", level: "warn",
        message: "Client address could not be verified. Check TRUSTED_PROXY_CIDRS and proxy forwarding. Anonymous clients may share a proxy limit." });
    }
    const clientBucket = addressBucket(clientIp);
    const send = (status: number, contentType: string, body: string | Buffer, headers: Record<string, string> = {}) => {
      if (neoRequest) neoRequest.finish(status);
      else observability.recordHttpRequest({
        durationMs: Date.now() - startedAt,
        method: request.method ?? "UNKNOWN",
        path: logPath,
        requestId,
        status,
      });
      const nonIndexableOrigin = matchesDistinctOrigin(hostname, applicationUrl(env), publicSiteUrl(env))
        || matchesDistinctOrigin(hostname, apiUrl(env), publicSiteUrl(env));
      response.writeHead(status, { "content-type": contentType, [REQUEST_ID_HEADER]: requestId, ...(nonIndexableOrigin ? { "X-Robots-Tag": "noindex, nofollow" } : {}), ...headers });
      response.end(body);
    };

    if (malformedPath) {
      send(400, "application/json", JSON.stringify({ ok: false, error: "Invalid request path." }), { "Cache-Control": "private, no-store" });
      return;
    }

    const deny = (rule: string, actorHash: string, retryAfterSeconds: number) => {
      if (neoRequest) neoRequest.recordRateLimit(rule);
      else observability.log({
        event: "rate_limit.blocked", level: "warn", bucket_namespace: rule,
        actor_hash: actorHash, retry_after_sec: retryAfterSeconds,
      });
      send(429, "application/json", JSON.stringify({ ok: false, error: "Too many requests." }), {
        "Retry-After": String(retryAfterSeconds),
        "Cache-Control": "private, no-store",
      });
    };
    const rejectInvalidSignature = async (): Promise<boolean> => {
      // One invalid request may use the DB pool at a time. Others still fail signature verification.
      if (recordingInvalidSignature) return false;
      recordingInvalidSignature = true;
      try {
        const actorHash = rateLimitDigest(neoRateLimitSecret, INVALID_SIGNATURE_LIMIT.name, clientBucket);
        const decision = await consumeRateLimit(db, `${INVALID_SIGNATURE_LIMIT.name}:${actorHash}:${url.pathname}`, INVALID_SIGNATURE_LIMIT, rateLimitNow());
        if (decision.allowed) return false;
        deny(INVALID_SIGNATURE_LIMIT.name, actorHash, decision.retryAfterSeconds);
        return true;
      } catch {
        return false;
      } finally {
        recordingInvalidSignature = false;
      }
    };
    const callbackBucket = clientIp === peer || (isRemoteDeployedEnv(env) && !env.TRUSTED_PROXY_CIDRS)
      ? undefined : rateLimitDigest(neoRateLimitSecret, "webhook-body", clientBucket);
    const maxCallbackBytes = url.pathname === "/webhooks/whatsapp" ? MAX_REQUEST_BODY_BYTES : MAX_PROVIDER_CALLBACK_BYTES;
    const readCallbackBody = (maxBytes = maxCallbackBytes) => readWebhookBody(request, callbackBucket, maxBytes);

    try {
      const rateLimit = await checkRateLimit(db, request, url, neoOperation, {
        secret: neoRateLimitSecret,
        address: neoOperation && legacyProxyHops > 0 ? addressBucket(legacyProxyClientIp(request, legacyProxyHops)) : clientBucket,
        unresolvedProxyBucket: isRemoteDeployedEnv(env) && (clientIp === peer || !env.TRUSTED_PROXY_CIDRS)
          ? addressBucket(peer) : undefined,
        webLimitPath,
        resolveSession: resolveNeoSession, now: rateLimitNow,
      }).catch((error: unknown) => {
        neoRequest?.recordFailure(error);
        if (!neoRequest) observability.log({ event: "rate_limit.counter_unavailable", level: "warn" });
        return "unavailable" as const;
      });
      if (rateLimit === "unavailable") {
        send(503, "application/json", JSON.stringify({ ok: false, error: "Request limit could not be checked. Please retry." }), {
          "Retry-After": "1", "Cache-Control": "private, no-store",
        });
        return;
      }
      if (rateLimit) {
        deny(rateLimit.rule, rateLimit.actorHash, rateLimit.retryAfterSeconds);
        return;
      }

      if (verification) {
        if (!applicationVerification) {
          send(404, "application/json", JSON.stringify({ error: "Verification unavailable." }), { "Cache-Control": "private, no-store" });
          return;
        }
        const result = await applicationVerification({
          seller: verification[1] === "seller", instanceId: verification[2]!, submissionId: verification[3]!,
          requestId: verification[4], method: request.method, cookie: headerValue(request.headers.cookie),
          secret: env.AUTH_SESSION_SECRET, contentType: headerValue(request.headers["content-type"]), traceId: requestId,
          readBody: async () => {
            try {
              return (await readBodyBuffer(request, 8192)).toString("utf8");
            } catch (error) {
              if (error instanceof RequestBodyTooLargeError) return undefined;
              throw error;
            }
          },
        });
        send(result.status, result.contentType, result.body, result.headers);
        return;
      }

      const publicUrl = publicSiteUrl(env);

      if (url.pathname.startsWith("/api/homes") || url.pathname === "/api/auth/session" || url.pathname === "/api/auth/sign-out") {
        const handled = await homesMobileRouter.handle({ req: request, res: response, url, method: request.method ?? "GET", pathname: url.pathname, db, env,
          callback: { readBody: readCallbackBody, rejectInvalidSignature } });
        if (handled) return;
        send(404, "application/json", JSON.stringify({ ok: false, error: "homes_route_unavailable" }));
        return;
      }

      if (
        request.method === "GET"
        && !url.pathname.startsWith("/assets/")
        && matchesDistinctOrigin(hostname, docsUrl(env), publicUrl)
      ) {
        const docsResponse = documentationResponseForPath(env, url.pathname);
        send(docsResponse.status, docsResponse.contentType, docsResponse.body);
        return;
      }

      if (request.method === "GET" && url.pathname === "/") {
        if (matchesDistinctOrigin(hostname, apiUrl(env), publicUrl)) {
          send(
            200,
            "application/json",
            JSON.stringify({
              name: "Neo API",
              status: "ok",
              health: new URL("/health", apiUrl(env)).toString(),
              ready: new URL("/ready", apiUrl(env)).toString(),
              docs: docsUrl(env),
            }),
          );
          return;
        }

        const homeUrl = neoParentSiteUrl(env);
        if (matchesDistinctOrigin(hostname, applicationUrl(env), homeUrl)) {
          send(302, "text/plain; charset=utf-8", "Open Neo at its public site.\n", { Location: homeUrl });
          return;
        }
      }

      if (request.method === "GET" && url.pathname === "/health") {
        const capabilityTruth = await runtimeCapabilityTruth(db, {
          env,
          providerTargets: certificationTargets,
          closedBetaEnabled: betaPolicy.enabled && !env.COMMERCE_OPEN_BETA_ENABLED,
          scenarioEvidence: input.capabilityScenarioEvidence,
        });
        send(200, "application/json", JSON.stringify({
          ok: true,
          appEnv: env.APP_ENV,
          ...deployment,
          applicationRelease: env.APPLICATION_RELEASE ?? "unversioned",
          applicationImageDigest: env.APPLICATION_IMAGE_DIGEST ?? "unversioned",
          providerEnvironment: env.PROVIDER_CERTIFICATION_ENVIRONMENT ?? env.APP_ENV,
          mockProvidersEnabled: isFullyMocked(env),
          closedBeta: {
            enabled: betaPolicy.enabled,
            testerCount: await closedBetaTesterCount(db, betaPolicy),
            linkEnrollment: Boolean(betaPolicy.inviteToken && betaPolicy.whatsappPhoneNumber),
            sandboxLogistics: betaPolicy.sandboxLogisticsEnabled,
            sandboxPayouts: betaPolicy.sandboxPayoutsEnabled,
          },
          publicTesting: {
            commerce: Boolean(env.COMMERCE_OPEN_BETA_ENABLED),
            homes: Boolean(env.HOMES_OPEN_BETA_ENABLED),
          },
          capabilityTruth: capabilityHealthSnapshot(capabilityTruth),
        }));
        return;
      }

      if (request.method === "GET" && url.pathname === "/ready") {
        await db.queryOne("SELECT 1 AS ok");
        send(200, "application/json", JSON.stringify({ ok: true }));
        return;
      }

      if (request.method === "GET" && url.pathname === "/health/providers") {
        const operationalClosure = await runtimeOperationalClosure(db, {
          env,
          targets: certificationTargets,
          evidence: input.operationalClosureEvidence,
        });
        const whatsappRouteCertification = new Map<string, { required: boolean; certified: boolean; expiresAt?: string }>();
        for (const [routeId, target] of whatsappCertificationTargetsByRouteId) {
          const gate = providerCertificationGate(env, target);
          const certification = gate.required ? await validProviderCertification(db, target) : undefined;
          whatsappRouteCertification.set(routeId, {
            required: gate.required,
            certified: !gate.required || Boolean(certification),
            ...(certification?.expiresAt ? { expiresAt: certification.expiresAt } : {}),
          });
        }
        send(
          200,
          "application/json",
          JSON.stringify({
            ok: true,
            ...(staging ? {
              databaseTargetSha256: await databaseTargetSha256(db, env.DATABASE_URL ?? env.POSTGRES_DATABASE_URL!),
              certificationEnvironment: deployment.certificationEnvironment,
            } : {}),
            configured: providerConfiguration(env),
            whatsappRoutes: whatsappNumberRouteHealth(whatsappChannelRoutes, whatsappProvidersByRouteId, whatsappRouteCertification),
            certification: await providerCertificationHealth(db, env, certificationTargets),
            operationalClosure,
            operationsConvergence: await operationsConvergenceScannerSnapshot(db),
            observed: observability.providerHealth(),
          }),
        );
        return;
      }

      if (request.method === "GET" && url.pathname === "/health/queues") {
        await db.queryOne("SELECT 1 AS ok");
        send(200, "application/json", JSON.stringify({ ok: true }));
        return;
      }

      if (request.method === "GET" && url.pathname === "/admin/operations/queues") {
        const session = await adminSessionContext(db, cookie, env.AUTH_SESSION_SECRET);
        const headers = { "Cache-Control": "private, no-store" };
        if (session?.role !== "ops_admin" && session?.role !== "super_admin") {
          send(403, "application/json", JSON.stringify({ ok: false, error: "Access denied." }), headers);
          return;
        }
        const traceId = url.searchParams.get("traceId");
        const tenantId = url.searchParams.get("tenantId") ?? "neo";
        const result = traceId === null
          ? await queueOperationsHealth(db, env.APP_ENV, undefined, [...platformTraceTenants])
          : await readQueueTrace(db, tenantId, traceId, { requireWorkspace: !platformTraceTenants.has(tenantId) });
        send(result ? 200 : 404, "application/json", JSON.stringify(result ?? { error: "Trace not found." }), headers);
        return;
      }

      if (request.method === "GET" && url.pathname === "/workspace/operations/trace") {
        const session = await resolveNeoSession(false);
        const workspaceId = url.searchParams.get("workspaceId");
        const traceId = url.searchParams.get("traceId");
        const result = session && workspaceId && workspaceId.length <= 200 && traceId
          ? await readWorkspaceOperationTrace(db, { actorUserId: session.actorUserId, workspaceId, traceId })
            .catch((error: unknown) => { if (!(error instanceof NeoTenantIsolationError)) throw error; })
          : undefined;
        send(result ? 200 : 404, "application/json", JSON.stringify(result ?? { error: "Trace not found." }),
          { "Cache-Control": "private, no-store" });
        return;
      }

      if (request.method === "GET" && url.pathname === "/webhooks/whatsapp") {
        const mode = url.searchParams.get("hub.mode");
        const token = url.searchParams.get("hub.verify_token");
        const challenge = url.searchParams.get("hub.challenge");

        if (mode === "subscribe" && token && token === env.META_WHATSAPP_WEBHOOK_VERIFY_TOKEN && challenge) {
          recordProviderEvent({ ok: true, operation: "webhook.verify", provider: "whatsapp", status: 200 });
          send(200, "text/plain; charset=utf-8", challenge);
        } else {
          recordProviderEvent({ ok: false, operation: "webhook.verify", provider: "whatsapp", status: 403 });
          send(403, "application/json", JSON.stringify({ ok: false, error: "Invalid WhatsApp webhook verification token." }));
        }
        return;
      }

      if (request.method === "POST" && url.pathname === "/webhooks/whatsapp") {
        const rawBody = await readCallbackBody();
        const signature = headerValue(request.headers["x-hub-signature-256"]) ?? headerValue(request.headers["x-neo-whatsapp-signature"]);

        try {
          const result = await receiveWhatsAppCallback(db, {
            provider: whatsappProvider,
            rawBody,
            signature,
            channelRoutes: whatsappChannelRoutes,
            registrationProgrammes,
            environment: env.APP_ENV,
            whatsappAccountTimeZone: env.NEO_WHATSAPP_ACCOUNT_TIMEZONE,
            receiveApplicationStatuses: (receipts) => receiveVerifiedNeoWhatsAppMessageStatuses(db, receipts, whatsappChannelRoutes, env.APP_ENV, applicationMessageAdapters),
            closedBeta: betaPolicy,
            allowMockNotificationRoute: notificationsEnabled,
            prepareSensitiveEvent: async (event) => {
              const isIdentityFlow = event.flowResponse && /^(?:seller_identity|verification)$/.test(event.flowResponse.flow_key ?? event.flowResponse.flow_type ?? "");
              if (env.COMMERCE_WHATSAPP_ENABLED === false || !isIdentityFlow) return event;
              if (betaPolicy.enabled && !await isClosedBetaPhoneAuthorized(db, betaPolicy, event.fromPhoneNumber)) return event;
              return await stageMerchantNinFlowSubmission(db, event, { encryptionSecret: requiredSecret(env.AUTH_SESSION_SECRET, "AUTH_SESSION_SECRET"), provider: ninVerificationProvider });
            },
          });
          // No body comparison here: Meta can resend a message in a different batch. Its message ID deduplicates it.
          recordProviderEvent({ ok: true, operation: "webhook.receive", provider: "whatsapp", status: 200 });
          send(200, "application/json", JSON.stringify(!result || result.event.eventType === "whatsapp_status"
            ? { ok: true, ignored: true }
            : { ok: true, duplicate: result.duplicate, inboxEventId: result.event.id }), receiptHeaders(result?.event.traceId));
          if (result && result.event.status !== "completed") queueMicrotask(() => void runWorker());
        } catch (error) {
          const failure = webhookReceiptFailure(error);
          if (failure.status === 401 && await rejectInvalidSignature()) return;
          recordProviderEvent({ ok: false, operation: "webhook.ingest", provider: "whatsapp", status: failure.status });
          send(failure.status, "application/json", JSON.stringify({ ok: false, error: failure.message }));
        }
        return;
      }

      if (request.method === "POST" && url.pathname === "/webhooks/whatsapp/flows") {
        if (env.COMMERCE_WHATSAPP_ENABLED === false || !env.META_WHATSAPP_FLOW_PRIVATE_KEY
          || !env.META_APP_SECRET
          || !env.AUTH_SESSION_SECRET) {
          send(404, "application/json", JSON.stringify({ ok: false, error: "Not found." }));
          return;
        }
        const rawBody = await readCallbackBody();
        const signature = headerValue(request.headers["x-hub-signature-256"]);
        if (!verifyWhatsAppFlowEndpointSignature(rawBody, signature, env.META_APP_SECRET)) {
          if (await rejectInvalidSignature()) return;
          send(432, "text/plain; charset=utf-8", "");
          return;
        }
        let decrypted: ReturnType<typeof decryptWhatsAppFlowRequest> | undefined;
        try {
          decrypted = decryptWhatsAppFlowRequest(
            parseEncryptedWhatsAppFlowRequest(rawBody),
            env.META_WHATSAPP_FLOW_PRIVATE_KEY,
            env.META_WHATSAPP_FLOW_PRIVATE_KEY_PASSPHRASE,
          );
          const clientError = whatsappFlowClientErrorNotification(decrypted.request);
          if (clientError) {
            recordProviderEvent({
              ok: false,
              operation: "flow.client_error",
              provider: "meta",
              status: 200,
            });
          }
          const flowResponse = await processBuyerCheckoutFlowRequest(db, {
            request: decrypted.request,
            tokenSecret: env.AUTH_SESSION_SECRET,
            logisticsProvider,
            imageAllowedHosts: env.WHATSAPP_FLOW_IMAGE_ALLOWED_HOSTS,
          });
          recordProviderEvent({ ok: true, operation: "flow.endpoint", provider: "meta", status: 200 });
          send(200, "text/plain; charset=utf-8", encryptWhatsAppFlowResponse(flowResponse, decrypted.aesKey, decrypted.initialVector));
        } catch (error) {
          if (error instanceof WhatsAppFlowEndpointError) {
            recordProviderEvent({ ok: false, operation: "flow.endpoint", provider: "meta", status: error.status });
            send(error.status, "text/plain; charset=utf-8", "");
            return;
          }
          if (decrypted && error instanceof BuyerCheckoutFlowError) {
            const status = ["expired", "not_found", "not_open", "tampered"].includes(error.code) ? 427 : 400;
            recordProviderEvent({ ok: false, operation: "flow.endpoint", provider: "meta", status });
            send(status, "text/plain; charset=utf-8", encryptWhatsAppFlowResponse({ error_message: error.message }, decrypted.aesKey, decrypted.initialVector));
            return;
          }
          throw error;
        }
        return;
      }

      if (request.method === "POST" && url.pathname === "/webhooks/payout") {
        const rawBody = await readCallbackBody();
        const signature = headerValue(request.headers["x-paystack-signature"])
          ?? headerValue(request.headers["x-neo-payout-signature"]);
        try {
          const result = await receivePayoutCallback(db, { provider: payoutProvider, rawBody, signature });
          await checkCallbackReplay(db, result, rawBody);
          recordProviderEvent({ ok: true, operation: "webhook.receive", provider: "payout", status: 200 });
          send(200, "application/json", JSON.stringify({ ok: true, duplicate: result.duplicate, inboxEventId: result.event.id }), receiptHeaders(result.event.traceId));
          queueMicrotask(() => void runWorker());
        } catch (error) {
          const failure = webhookReceiptFailure(error);
          if (failure.status === 401 && await rejectInvalidSignature()) return;
          recordProviderEvent({ ok: false, operation: "webhook.ingest", provider: "payout", status: failure.status });
          send(failure.status, "application/json", JSON.stringify({ ok: false, error: failure.message }));
        }
        return;
      }

      if (request.method === "POST" && url.pathname === "/webhooks/neo-core/paystack") {
        if (!programmeSandboxSecret || !programmeSandboxPayments) {
          send(404, "application/json", JSON.stringify({ ok: false, error: "Programme payment callback is unavailable." }));
          return;
        }
        const rawBody = await readCallbackBody();
        const signature = headerValue(request.headers["x-paystack-signature"]);
        if (!verifyPaystackSignature(rawBody, signature, programmeSandboxSecret)) {
          if (await rejectInvalidSignature()) return;
          send(401, "application/json", JSON.stringify({ ok: false, error: "Programme payment callback could not be recorded." }));
          return;
        }
        try {
          const result = await receiveNeoProgrammePaymentWebhook(db, programmeSandboxPayments, { rawBody, signature });
          const scope = await db.queryOne<{ workspaceId: string; submissionId: string }>(
            'SELECT workspace_id AS "workspaceId", submission_id AS "submissionId" FROM neo_programme_payment_intents WHERE id = $1',
            [result.intentId],
          ).catch(() => undefined);
          if (scope) neoRequest?.linkSubmission(scope);
          if ("paymentTimeReview" in result && result.paymentTimeReview) {
            observability.log({ event: "programme.payment_time_review", level: "warn", reason: result.paymentTimeReview.reason });
          }
          send(200, "application/json", JSON.stringify({ ok: true, duplicate: result.duplicate }));
        } catch (error) {
          const status = error instanceof NeoProgrammePaymentError ? error.code === "invalid_signature" ? 401 : 400 : 503;
          neoRequest?.recordFailure(error);
          send(status, "application/json", JSON.stringify({ ok: false, error: "Programme payment callback could not be recorded." }));
        }
        return;
      }

      if (request.method === "POST" && url.pathname === "/webhooks/paystack") {
        const rawBody = await readCallbackBody();
        const signature = headerValue(request.headers["x-paystack-signature"]);

        try {
          const eventType = paystackEventType(rawBody);
          if (eventType.startsWith("transfer.")) {
            const result = await receivePayoutCallback(db, { provider: payoutProvider, rawBody, signature });
            await checkCallbackReplay(db, result, rawBody);
            recordProviderEvent({ ok: true, operation: "webhook.receive", provider: "paystack-payout", status: 200 });
            send(200, "application/json", JSON.stringify({ ok: true, duplicate: result.duplicate, inboxEventId: result.event.id }), receiptHeaders(result.event.traceId));
            queueMicrotask(() => void runWorker());
            return;
          }
          const provider = paymentProvider;

          if (provider.name !== "paystack") {
            throw new WebhookReceiptError(400, "Paystack webhook requires the Paystack payment provider.");
          }

          const result = await receivePaymentCallback(db, { provider, payload: { rawBody, signature }, rawBody });
          await checkCallbackReplay(db, result, rawBody);
          recordProviderEvent({ ok: true, operation: "webhook.receive", provider: "paystack", status: 200 });
          send(200, "application/json", JSON.stringify({ ok: true, duplicate: result.duplicate, inboxEventId: result.event.id }), receiptHeaders(result.event.traceId));
          queueMicrotask(() => void runWorker());
        } catch (error) {
          const failure = webhookReceiptFailure(error);
          if (failure.status === 401 && await rejectInvalidSignature()) return;
          recordProviderEvent({ ok: false, operation: "webhook.ingest", provider: "paystack", status: failure.status });
          send(failure.status, "application/json", JSON.stringify({ ok: false, error: failure.message }));
        }
        return;
      }

      if (request.method === "POST" && url.pathname === "/webhooks/flutterwave") {
        const rawBody = await readCallbackBody();
        const signature = headerValue(request.headers["flutterwave-signature"]);
        const legacySignature = headerValue(request.headers["verif-hash"]);

        try {
          const provider = paymentProvider;
          if (provider.name !== "flutterwave") throw new WebhookReceiptError(400, "Flutterwave webhook requires the Flutterwave payment provider.");
          const result = await receivePaymentCallback(db, { provider, payload: { rawBody, signature, legacySignature }, rawBody });
          await checkCallbackReplay(db, result, rawBody);
          recordProviderEvent({ ok: true, operation: "webhook.receive", provider: "flutterwave", status: 200 });
          send(200, "application/json", JSON.stringify({ ok: true, duplicate: result.duplicate, inboxEventId: result.event.id }), receiptHeaders(result.event.traceId));
          queueMicrotask(() => void runWorker());
        } catch (error) {
          const failure = webhookReceiptFailure(error);
          if (failure.status === 401 && await rejectInvalidSignature()) return;
          recordProviderEvent({ ok: false, operation: "webhook.ingest", provider: "flutterwave", status: failure.status });
          send(failure.status, "application/json", JSON.stringify({ ok: false, error: failure.message }));
        }
        return;
      }

      if (request.method === "POST" && url.pathname === "/webhooks/kwik") {
        const rawBody = await readCallbackBody();
        const signature = headerValue(request.headers["x-kwik-signature"]) ?? headerValue(request.headers["x-kwik-webhook-signature"]);
        try {
          const provider = logisticsProvider;
          if (provider.name !== "kwik") throw new WebhookReceiptError(400, "Kwik webhook requires the Kwik logistics provider.");
          const result = await receiveLogisticsCallback(db, { provider, rawBody, signature });
          await checkCallbackReplay(db, result, rawBody);
          recordProviderEvent({ ok: true, operation: "webhook.receive", provider: "kwik", status: 200 });
          send(200, "application/json", JSON.stringify({ ok: true, duplicate: result.duplicate, inboxEventId: result.event.id }), receiptHeaders(result.event.traceId));
          queueMicrotask(() => void runWorker());
        } catch (error) {
          const failure = webhookReceiptFailure(error);
          if (failure.status === 401 && await rejectInvalidSignature()) return;
          recordProviderEvent({ ok: false, operation: "webhook.ingest", provider: "kwik", status: failure.status });
          send(failure.status, "application/json", JSON.stringify({ ok: false, error: failure.message }));
        }
        return;
      }

      if (request.method === "POST" && url.pathname === "/webhooks/sendbox") {
        const rawBody = await readCallbackBody();
        const signature = url.searchParams.get("token") ?? headerValue(request.headers["x-sendbox-signature"]);
        try {
          const provider = logisticsProvider;
          if (provider.name !== "sendbox") throw new WebhookReceiptError(400, "Sendbox webhook requires the Sendbox logistics provider.");
          const result = await receiveLogisticsCallback(db, { provider, rawBody, signature });
          await checkCallbackReplay(db, result, rawBody);
          recordProviderEvent({ ok: true, operation: "webhook.receive", provider: "sendbox", status: 200 });
          send(200, "application/json", JSON.stringify({ ok: true, duplicate: result.duplicate, inboxEventId: result.event.id }), receiptHeaders(result.event.traceId));
          queueMicrotask(() => void runWorker());
        } catch (error) {
          const failure = webhookReceiptFailure(error);
          if (failure.status === 401 && await rejectInvalidSignature()) return;
          recordProviderEvent({ ok: false, operation: "webhook.ingest", provider: "sendbox", status: failure.status });
          send(failure.status, "application/json", JSON.stringify({ ok: false, error: failure.message }));
        }
        return;
      }

      const contentType = headerValue(request.headers["content-type"]);
      const webBody = request.method === "POST" ? await readWebBody(request, contentType) : undefined;
      const webResponse = await webResponseForRequest(db, env, request.method, request.url, webBody, {
        hostname,
        authorization,
        cookie,
        resolveNeoSession,
        acceptLanguage: headerValue(request.headers["accept-language"]),
        contentType,
        programmeSandboxPayments,
        linkNeoSubmission: neoRequest?.linkSubmission,
        selectInsightHighlights,
        uploadStorage,
        inspectNeoDocument,
        identityProvider,
        payoutProvider,
        paymentProvider,
        logisticsProvider,
        whatsappProvider,
        sellerCatalogImportProvider: input.sellerCatalogImportProvider,
      });

      if (webResponse) {
        if (webResponse.operationError) neoRequest?.recordFailure(webResponse.operationError);
        const { status, contentType, body, headers } = webResponse;
        if (webResponse.compress && request.method === "GET") {
          const vary = [headers?.Vary, "Accept-Encoding", "Sec-Fetch-Site"].filter(Boolean).join(", ");
          const fetchSite = headerValue(request.headers["sec-fetch-site"]);
          if ((fetchSite === "same-origin" || fetchSite === "none")
            && Buffer.byteLength(body) >= 512 && acceptsGzip(headerValue(request.headers["accept-encoding"]))) {
            const compressed = await gzipBody(body);
            if (compressed.length < Buffer.byteLength(body)) {
              send(status, contentType, compressed, { ...headers, Vary: vary, "Content-Encoding": "gzip" });
              return;
            }
          }
          send(status, contentType, body, { ...headers, Vary: vary });
        } else {
          send(status, contentType, body, headers);
        }
        return;
      }

      send(200, "text/plain; charset=utf-8", "Neo is running. Check /health or /stores/{store-slug}.\n");
    } catch (error) {
      if (error instanceof WebhookBodyError) {
        if (!response.destroyed) {
          send(error.status, "application/json", JSON.stringify({ ok: false, error: error.message }), {
            Connection: "close", ...(error.status === 503 && { "Retry-After": "1" }),
          });
        }
        return;
      }
      const status = error instanceof RequestBodyTooLargeError ? 413 : 500;
      if (neoRequest) neoRequest.recordFailure(error);
      else observability.log({ event: "http.error", level: "error", path: logPath, requestId, status, ...operationErrorMetadata(error) });
      send(status, "application/json", JSON.stringify({ ok: false, error: status === 413 ? "Request body too large." : "Request failed." }));
    }
  });

  const originalClose = server.close.bind(server);
  let telemetryShutdown: Promise<void> | undefined;
  const stopTelemetry = () => {
    if (checkpointInterval) clearInterval(checkpointInterval);
    return telemetryShutdown ??= telemetryWriter?.close().catch(() => undefined) ?? Promise.resolve();
  };
  server.close = ((callback?: (error?: Error) => void) => {
    shuttingDown = true;
    if (workerInterval) clearInterval(workerInterval);
    if (checkpointInterval) clearInterval(checkpointInterval);
    const closeWhenIdle = () => {
      if (workerRunning) { setTimeout(closeWhenIdle, 5); return; }
      void stopTelemetry().then(() => {
        if (server.listening) originalClose(callback);
        else { server.emit("close"); callback?.(); }
      });
    };
    closeWhenIdle();
    return server;
  }) as typeof server.close;

  return server;
}

function requestHostname(request: IncomingMessage): string {
  const forwardedHost = headerValue(request.headers["x-forwarded-host"]);
  const host = forwardedHost?.split(",", 1)[0]?.trim() || headerValue(request.headers.host) || "";

  try {
    return new URL(`http://${host}`).hostname.toLowerCase();
  } catch {
    return "";
  }
}

function matchesDistinctOrigin(requestHost: string, targetUrl: string, publicUrl: string): boolean {
  const targetHost = new URL(targetUrl).hostname.toLowerCase();
  const publicHost = new URL(publicUrl).hostname.toLowerCase();
  return targetHost !== publicHost && requestHost === targetHost;
}

function validatedWhatsAppRouteDirectory(env: RuntimeEnv): ChannelRouteDirectory | undefined {
  if (env.APP_ENV !== "staging") return whatsappRouteDirectoryFromEnv(env);
  try {
    return whatsappRouteDirectoryFromEnv(env);
  } catch {
    throw new EnvError(["WHATSAPP_NUMBER_ROUTES"]);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const env = readEnv();
  if (env.APP_ENV === "staging") validatedWhatsAppRouteDirectory(env);
  const port = Number.parseInt(process.env.PORT ?? "3000", 10);
  const host = process.env.HOST?.trim() || "0.0.0.0";
  const db = openDatabase(env.DATABASE_URL);
  try {
    await runMigrations(db);
    if (isRemoteDeployedEnv(env)) {
      const deployment = { environment: env.APP_ENV, certificationEnvironment: env.PROVIDER_CERTIFICATION_ENVIRONMENT,
        sharedWabaAcknowledged: env.APP_ENV === "staging" && Boolean(env.STAGING_ACKNOWLEDGED_SHARED_WABA_ID) };
      await recordPlatformLifecycleEvent(db, lifecycleEvent({
        traceId: randomUUID(), tenantId: "neo", domain: "platform", stage: "persistence",
        outcome: "completed", code: "runtime.started", occurredAt: new Date().toISOString(), metadata: deployment,
      }));
      console.log(JSON.stringify({ event: "runtime.started", ...deployment }));
    }
  }
  catch (error) { await db.close(); throw error; }
  const server = createAppServer({ db, env });
  server.once("close", () => { void db.close(); });

  if (env.PROCESS_ROLE === "worker") {
    console.log("Neo durable worker running without an HTTP listener.");
  } else {
    server.listen(port, host, () => {
      console.log(`Neo running at http://${host}:${port}`);
    });
  }

  const shutdown = (signal: string) => {
    console.log(`${signal} received; closing Neo.`);
    if (env.PROCESS_ROLE === "worker") {
      server.close();
      process.exitCode = 0;
      return;
    }
    server.close((error) => {
      if (error) {
        console.error(error);
        process.exitCode = 1;
      }
    });
  };

  process.once("SIGTERM", () => shutdown("SIGTERM"));
  process.once("SIGINT", () => shutdown("SIGINT"));
}

async function readBody(request: IncomingMessage): Promise<string> {
  return (await readBodyBuffer(request)).toString("utf8");
}

function readWebBody(request: IncomingMessage, contentType: string | undefined): Promise<string | Buffer> {
  return contentType?.toLowerCase().startsWith("multipart/form-data") ? readBodyBuffer(request) : readBody(request);
}

function readBodyBuffer(request: IncomingMessage, maxBytes = MAX_REQUEST_BODY_BYTES): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let tooLarge = false;

    request.on("data", (chunk) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      // ponytail: server-mediated uploads stay small; switch to direct-to-object uploads when larger media matters.
      bytes += buffer.byteLength;
      if (bytes > maxBytes) {
        tooLarge = true;
        return;
      }
      chunks.push(buffer);
    });
    request.on("end", () => {
      if (tooLarge) {
        reject(new RequestBodyTooLargeError());
        return;
      }

      resolve(Buffer.concat(chunks));
    });
    request.on("error", reject);
  });
}

class RequestBodyTooLargeError extends Error {
  constructor() {
    super(`Request body exceeds ${MAX_REQUEST_BODY_BYTES} bytes.`);
  }
}

async function checkRateLimit(
  db: AppDatabase,
  request: IncomingMessage,
  url: URL,
  neoOperation: NeoCoreHttpOperation | undefined,
  neo: {
    secret: string | Buffer; address: string; unresolvedProxyBucket?: string; webLimitPath?: string;
    resolveSession: NeoProgrammeSessionResolver; now: () => Date;
  },
): Promise<{ retryAfterSeconds: number; rule: string; actorHash: string } | undefined> {
  const rule = rateLimitRule(request.method, neo.webLimitPath ?? url.pathname, neoOperation);

  if (!rule) {
    return undefined;
  }

  let identity = ["address", neo.address];
  let path = neo.webLimitPath ?? url.pathname;
  let method = request.method ?? "UNKNOWN";
  let max = rule.max;
  if ((rule === CREATOR_AUTH_RATE_LIMIT || rule === ORDER_AUTH_RATE_LIMIT) && neo.unresolvedProxyBucket) {
    identity = ["address", neo.unresolvedProxyBucket];
    max = UNRESOLVED_CLAIM_LIMIT;
  }
  if (rule === SELLER_WRITE_RATE_LIMIT) {
    const session = await neo.resolveSession(true);
    if (!session) return undefined;
    identity = ["actor", session.actorUserId];
    method = "write";
  }
  if (neoOperation) {
    let session;
    if (rule === NEO_REVIEW_RATE_LIMIT || (rule === NEO_DOWNLOAD_RATE_LIMIT && request.headers.authorization === undefined)) {
      const root = url.pathname.split("/").find(Boolean)!;
      session = await neo.resolveSession(decodeURIComponent(root) === "seller");
    } else if (rule === NEO_UPLOAD_RATE_LIMIT) {
      session = await neo.resolveSession(false) ?? await neo.resolveSession(true);
    }
    if (session) identity = ["actor", session.actorUserId];
    path = "/neo-core";
  }
  const actorHash = rateLimitDigest(neo.secret, neoOperation ? "neo-core-rate-limit-v2" : rule.name, ...identity);
  const key = `${rule.name}:${actorHash}:${method}:${path}`;
  const decision = await consumeRateLimit(db, key, { ...rule, max }, neo.now());
  return decision.allowed ? undefined : { retryAfterSeconds: decision.retryAfterSeconds, rule: rule.name, actorHash };
}

function neoCoreHttpOperation(method: string | undefined, pathname: string): NeoCoreHttpOperation | "malformed_path" | undefined {
  if (pathname === "/webhooks/neo-core/paystack") return "payment_callback";
  const registration = isNeoPublicRegistrationPath(pathname);
  const parts = pathname.split("/").filter(Boolean);
  try {
    for (const [index, part] of parts.entries()) parts[index] = decodeURIComponent(part);
  } catch {
    if (registration) return "registration";
    if (parts[0] === "workspace" || parts[0] === "seller") return "malformed_path";
    return undefined;
  }
  if (registration) {
    if (parts[3] !== "draft") return "registration";
    if (method === "GET") return "submission_status";
    if (parts[5] === "upload") return "document_upload";
    if (parts[5] === "checkout") return "payment_checkout";
    return "submission_write";
  }
  if (parts[0] !== "workspace" && parts[0] !== "seller") return undefined;
  if (parts[1] === "documents") return "document_download";
  if (parts[1] === "profile-memory") return "profile_memory";
  if (parts[0] === "seller" && parts[1] === "bookings") return "booking";
  if (parts[1] === "programmes" && (
    parts[3] === "create" || parts[3] === "definitions" || (parts[0] === "seller" && parts[3] === "templates")
  )) {
    return "application_definition";
  }
  if (parts[1] === "reports" || parts[1] === "programmes" || parts[1] === "reviews" || (parts[0] === "workspace" && parts.length === 1)) {
    return "application_review";
  }
  return undefined;
}

/** Match the same decoded path components as the web dispatcher. */
function webRateLimitPath(method: string | undefined, pathname: string): string | undefined {
  let parts: string[];
  try {
    parts = pathname.split("/").filter(Boolean).map(decodeURIComponent);
  } catch {
    return undefined;
  }
  const [root, leaf, action] = parts;
  if (parts.length === 2 && (root === "creator" || root === "seller" || root === "admin")
    && ((method === "POST" && leaf === "claim") || (method === "GET" && leaf === "verify"))) {
    return `/${root}/${leaf}`;
  }
  if (root === "orders") {
    // The current claim form posts to /orders/:ref itself.
    if (method === "POST" && parts.length === 2) return "/orders/:ref/claim";
    if (method === "GET" && parts.length === 3 && action === "verify") return "/orders/:ref/verify";
  }
  if (root === "seller" && method !== "GET" && method !== "HEAD" && method !== "OPTIONS") return "/seller";
  return undefined;
}

function sellerWriteLogPath(pathname: string): string {
  // webRateLimitPath already validated the decoding before identifying a seller write.
  const page = decodeURIComponent(pathname.split("/").filter(Boolean)[1] ?? "");
  const route = httpTelemetryRoute(`/seller/${page}`);
  return route === "other" ? "/seller" : route;
}

function rateLimitRule(method: string | undefined, pathname: string, neoOperation?: NeoCoreHttpOperation): RateLimitRule | undefined {
  if (neoOperation === "document_upload") return NEO_UPLOAD_RATE_LIMIT;
  if (neoOperation === "document_download") return NEO_DOWNLOAD_RATE_LIMIT;
  if (neoOperation === "application_review" || neoOperation === "application_definition"
    || neoOperation === "profile_memory" || neoOperation === "booking") return NEO_REVIEW_RATE_LIMIT;
  if (isNeoPublicRegistrationPath(pathname)) return REGISTRATION_RATE_LIMIT;
  if (method === "POST" && (pathname === "/api/homes/auth/challenge" || pathname === "/api/homes/auth/verify")) return AUTH_RATE_LIMIT;
  if ((method === "POST" && (pathname === "/seller/claim" || pathname === "/admin/claim")) || (method === "GET" && (pathname === "/seller/verify" || pathname === "/admin/verify"))) {
    return AUTH_RATE_LIMIT;
  }

  if ((pathname === "/creator/claim" && method === "POST") || (pathname === "/creator/verify" && method === "GET")) return CREATOR_AUTH_RATE_LIMIT;
  if ((pathname === "/orders/:ref/claim" && method === "POST") || (pathname === "/orders/:ref/verify" && method === "GET")) return ORDER_AUTH_RATE_LIMIT;
  if (pathname === "/seller" && method !== "GET" && method !== "HEAD" && method !== "OPTIONS") return SELLER_WRITE_RATE_LIMIT;

  // Signed POST callbacks must reach durable receipt and return their signature/payload result;
  // the GET verification surface remains rate-limited against unauthenticated probing.
  if (method === "GET" && pathname === "/webhooks/whatsapp") {
    return WEBHOOK_RATE_LIMIT;
  }

  return undefined;
}

function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

async function checkCallbackReplay(db: AppDatabase, result: { duplicate: boolean; event: { id: string; payloadHash: string } } | undefined, rawBody: string): Promise<void> {
  if (result?.duplicate && result.event.payloadHash !== createHash("sha256").update(rawBody).digest("hex")
    && !await inboxEventPrivacyErased(db, result.event.id)) {
    throw new WebhookReceiptError(409, "Callback event ID was reused with different details.");
  }
}

function webhookReceiptFailure(error: unknown): WebhookReceiptError {
  if (error instanceof WebhookReceiptError) return error;
  if (error instanceof SyntaxError) return new WebhookReceiptError(400, "Malformed signed callback.");
  return new WebhookReceiptError(503, "Callback could not be recorded.");
}

function paystackEventType(rawBody: string): string {
  try {
    const parsed = JSON.parse(rawBody) as { event?: unknown } | null;
    return typeof parsed?.event === "string" ? parsed.event.trim() : "";
  } catch {
    return "";
  }
}

function whatsappProviderForEnv(env: RuntimeEnv) {
  return env.MOCK_WHATSAPP_PROVIDER ? undefined : createMetaWhatsAppProviderFromEnv(env);
}

export function createWhatsAppRouteProviders(
  env: RuntimeEnv,
  routes: ChannelRouteDirectory | undefined,
  defaultProvider: WhatsAppProvider,
  providerWasInjected: boolean,
): ReadonlyMap<string, WhatsAppProvider> {
  const providers = new Map<string, WhatsAppProvider>();
  if (!routes) return providers;
  if (env.MOCK_WHATSAPP_PROVIDER || providerWasInjected) {
    for (const route of routes.values()) providers.set(route.routeId, defaultProvider);
    return providers;
  }

  for (const route of routes.values()) {
    if (!route.enabled) continue;
    const usesLegacyCommerceCredential = route.domain === "commerce"
      && route.accountId === env.META_WHATSAPP_BUSINESS_ACCOUNT_ID
      && route.addressId === env.META_WHATSAPP_PHONE_NUMBER_ID;
    if (usesLegacyCommerceCredential && env.APP_ENV !== "staging") {
      providers.set(route.routeId, defaultProvider);
      continue;
    }
    const accessToken = resolveWhatsAppRouteAccessToken(route, {
      legacyBusinessAccountId: env.META_WHATSAPP_BUSINESS_ACCOUNT_ID,
      legacyPhoneNumberId: env.META_WHATSAPP_PHONE_NUMBER_ID,
      legacyAccessToken: env.META_WHATSAPP_ACCESS_TOKEN,
      legacyCredentialVersion: env.META_CREDENTIAL_VERSION,
      routeAccessTokens: env.WHATSAPP_ROUTE_ACCESS_TOKENS,
    });
    providers.set(route.routeId, createMetaWhatsAppProvider({
      appSecret: requiredSecret(env.META_APP_SECRET, "META_APP_SECRET"),
      accessToken,
      phoneNumberId: route.addressId,
      graphApiVersion: env.META_GRAPH_API_VERSION,
      beforeDispatch: stagingWhatsAppDispatchGuard(env, route.addressId),
    }));
  }
  return providers;
}

function providerConfiguration(env: RuntimeEnv) {
  return {
    ai: env.MOCK_AI_PROVIDER ? "mock" : (env.AI_DRAFT_PROVIDER ?? "openai"),
    identity: env.MOCK_IDENTITY_PROVIDER ? "mock" : (env.IDENTITY_PROVIDER ?? "paystack"),
    logistics: env.MOCK_LOGISTICS_PROVIDER ? "mock" : (env.LOGISTICS_PROVIDER ?? "kwik"),
    payment: env.MOCK_PAYMENT_PROVIDER ? "mock" : (env.PAYMENT_PROVIDER ?? "paystack"),
    whatsapp: env.MOCK_WHATSAPP_PROVIDER ? "mock" : "meta",
  };
}

function requiredSecret(value: string | undefined, label: string): string {
  if (!value?.trim()) throw new Error(`${label} is required.`);
  return value.trim();
}
