import { stagingItemAlertPermission, stagingReminderBudgetPermission, stagingReminderDelivery } from "./item-alert-budget";
import { composeItemAlerts, type ItemAlertPermission } from "./item-alerts";
import { composeReminderDelivery, type ReminderDeliveryPermission } from "./reminder-delivery";
import { notificationQueue, type NotificationRuntime } from "../shared/notifications/dispatch";
import { sweepNotificationDigests } from "../shared/notifications/store";
import { composePriceDropDelivery, stagingPriceDropQualification, type PriceDropQualification } from "./price-drop-delivery";
import { composePropertyDelivery, stagingPropertyQualification, type PropertyDeliveryQualification } from "./property-delivery";
import { createNotificationWhatsAppAdapter } from "../shared/notifications/whatsapp";
import { observeLogisticsProvider, observePaymentProvider, observePayoutProvider, observeWhatsAppProvider } from "../shared/provider-operations";
import { purgeExpiredCanonicalIdentityProofs } from "../shared/identity";
import { gzip } from "node:zlib";
import { pipeline, Readable } from "node:stream";
import { promisify } from "node:util";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

import { openDatabase, runMigrations, type AppDatabase } from "../shared/db";
import { closedBetaPolicy, closedBetaPolicyForDomain, closedBetaTesterCount, commerceWhatsAppAccessPolicy, homesClosedBetaPolicy, isClosedBetaPhoneAuthorized } from "../shared/closed-beta";
import { capabilityHealthSnapshot, type CapabilityScenarioEvidence } from "../shared/capabilities";
import { runtimeCapabilityTruth } from "../shared/capability-runtime";
import { documentationResponseForPath } from "../shared/documentation";
import { createWorkerLanes, NEO_SCHEDULED_COMMAND, runDurableWorkerOnce, type ScheduledOutboxHandler } from "../shared/durable-queue";
import { createNeoApplicationVerificationRoute, NEO_APPLICATION_VERIFICATION_PATH, type NeoApplicationVerificationReaders } from "./neo-application-verification";
import { buildNeoBookingOutboxHandler, handoffNeoBookingNotice, NEO_BOOKING_COMMAND_CONTRACT } from "../neo-core/bookings";
import { drainHomesMediaCleanup } from "../homes/homes-media-variants";
import { releaseExpiredHomesErasureHolds } from "../homes/homes-privacy";
import { withNeoMonthlyReportOutbox } from "../neo-core/programme-report-schedules";
import { createNeoInsightSelectorFromEnv } from "../neo-core/programme-insights";
import { closeNeoProgrammeFromScheduledAction } from "../neo-core/programme-runtime";
import { createNeoCoreTelemetry, operationErrorMetadata, readWorkspaceOperationTrace, type NeoCoreHttpOperation } from "../neo-core/operation-telemetry";
import { buildNeoScheduledOutboxHandler } from "../neo-core/scheduled-actions";
import { neoTaskWakeOutbox, sweepNeoTaskWakes } from "../neo-core/task-wakes";
import { sweepNeoWorkflowDeadlines } from "../neo-core/workflow-engine";
import { resolveOwnerRoute } from "../commerce/owner-session";
import { itemMatchingQueue } from "../commerce/item-matching";
import { sweepPersonalUploads } from "../commerce/owner-publication";
import { isApprovedPublication } from "../commerce/publication-approval";
import { getNeoCampaignMockAdapter, neoApplicationMessagingQueue, receiveVerifiedNeoWhatsAppMessageStatuses, type NeoApplicationMessageAdapter } from "../neo-core/application-messaging";
import { sweepNeoCommunicationCampaigns } from "../neo-core/communication-campaigns";
import { configuredDocumentScanner } from "./neo-document-scanner";
import { purgeExpiredNeoDocuments, type NeoDocumentInspection } from "../neo-core/document-collection";
import { purgeExpiredProfileMemory } from "../neo-core/profile-memory";
import { interestServes } from "./item-interest";
import { publicItemLink, servedItemSite, purgeClosedItemLinks, type PublicItemSite } from "../commerce/public-item";
import { isWhatsAppSignInReply, isWhatsAppSignInText, whatsAppSignInReply, type WhatsAppSignInSite } from "../commerce/whatsapp-sign-in";
import { stagingPersonalItems, stagingPersonalItemsOn } from "./staging-personal-items";
import { purgeAbandonedDeliveries } from "../commerce/personal-delivery";
import { runSandboxDeliveries } from "../commerce/personal-delivery-sandbox";
import { purgeExpiredDemandReviews } from "../neo-core/demand-requests";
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
import { apiUrl, applicationUrl, docsUrl, effectiveLogisticsDeliveryMode, effectivePaymentDeliveryMode, EnvError, isFullyMocked, isProductionEnv, isRemoteDeployedEnv, neoParentSiteUrl, privateHomesRoute, publicSiteUrl, readEnv, stagingReminderPermission, validateEnvironmentIsolation, type RuntimeEnv } from "../shared/env";
import { endOnFatalError } from "../shared/fatal-exit";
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
  createChatUploadStorage,
  canQueueSignInLink, createCertifiedWhatsAppProvider,
  providerCertificationGate,
  providerCertificationHealth,
  providerCertificationTargetsFromEnv,
  validProviderCertification,
} from "../shared/provider-certification";
import { createLogisticsProviderFromEnv, type LogisticsProvider } from "../shared/shipments";
import type { SellerCatalogImportProvider } from "../commerce/seller-catalog-import";
import { createRuntimeWorkerHandlers, parseVerifiedPaymentCallback, receiveLogisticsCallback, receivePaymentCallback, receivePayoutCallback, receiveWhatsAppCallback, WebhookReceiptError } from "../shared/provider-runtime";
import { consumeRateLimit, rateLimitClientAddress, type RateLimitRule } from "../shared/rate-limit";
import { createUploadStorageFromEnv, type UploadStorage } from "../shared/uploads";
import { webResponseForRequest } from "./web";
import type { WithOwnerPhoto } from "./personal-item-pages";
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
import { adminSessionContext, sessionCsrfToken } from "../commerce/admin-auth";
import { adminData, adminPage, prefersHtml, type AdminViewer } from "./admin-shell";
import { recoverStuckRefunds } from "../commerce/payment-adjustments";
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
const AUTH_RATE_LIMIT = { max: 10, name: "auth", windowMs: 60_000 };
const REGISTRATION_RATE_LIMIT = { max: 60, name: "registration", windowMs: 60_000 };
// Owner pages at /sell. A photo is read only after its owner and form proof are checked.
const OWNER_PHOTO_MAX_BYTES = 6_000_000;
const OWNER_FORM_MAX_BYTES = 64 * 1024;
const OWNER_PHOTO_READS = { perOwner: 2, total: 8 };
const NEO_UPLOAD_RATE_LIMIT = { max: 45, name: "neo-document-upload", windowMs: 60_000 };
const NEO_DOWNLOAD_RATE_LIMIT = { max: 30, name: "neo-document-download", windowMs: 60_000 };
const NEO_REVIEW_RATE_LIMIT = { max: 120, name: "neo-application-review", windowMs: 60_000 };
const WEBHOOK_RATE_LIMIT = { max: 120, name: "webhook", windowMs: 60_000 };

function isOpaqueHoldId(id: string): boolean {
  return /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id);
}

/** Stable, data-free code for a failed worker pass: a short error code when the error has one. */
/** One line per observed part, before the detail. */
function healthSummary(result: unknown): string {
  const parts = Object.entries((result ?? {}) as Record<string, unknown>)
    .flatMap(([name, part]) => part && typeof part === "object" && "status" in part ? [[name, (part as { status: unknown }).status === "ok"] as const] : []);
  return parts.length ? `<div class="seller-metrics">${parts.map(([name, ok]) => `<article><span>${name.charAt(0).toUpperCase()}${name.slice(1)} observation</span><strong>${ok ? "Received" : "Unavailable"}</strong></article>`).join("")}</div>` : "";
}

/** The browser view of /admin/operations/queues. `undefined` is a refusal, `null` a trace that was not found. */
function adminQueuePage(viewer: AdminViewer | undefined, result: unknown): string {
  return adminPage({ title: "System health", viewer, active: "queues", body: result === undefined
    ? `<h1>${viewer ? "You don't have access to this page" : "Sign in required"}</h1><p><a class="secondary button" href="${viewer ? "/admin" : "/admin/claim?next=/admin/operations/queues"}">${viewer ? "Back to overview" : "Sign in"}</a></p>`
    : `<h1>System health</h1><p class="lede">Queue and worker observations. A missing observation means the state is unknown, not healthy.</p>${healthSummary(result)}<section class="seller-panel">${result === null ? "<p>Trace not found.</p>" : adminData(result)}</section>` });
}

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

export function personalSaleEntry(db: AppDatabase, env: RuntimeEnv, session?: import("./owner-publication").OwnerSessionComposition) {
  if (!session || !env.AUTH_SESSION_SECRET) return;
  if (session.staging ? !stagingPersonalItemsOn(env) : env.APP_ENV !== "test" || !env.MOCK_WHATSAPP_PROVIDER) return;
  const url = new URL("/sell", applicationUrl(env));
  if ((session.staging ? url.protocol !== "https:" : url.hostname !== "127.0.0.1") || url.username || url.password) return;
  return async (route: { tenantId: string; routeId: string }) => {
    const owner = await resolveOwnerRoute(db, session.routes, env.APP_ENV);
    if (owner && owner.tenantId === route.tenantId && owner.routeId === route.routeId) return url.href;
  };
}

export function createAppServer(input: import("../shared/provider-runtime").PersonalShoppingRuntime & { itemAlertPermission?: ItemAlertPermission; reminderDeliveryPermission?: ReminderDeliveryPermission; propertyDeliveryQualification?: PropertyDeliveryQualification; priceDropQualification?: PriceDropQualification; db: AppDatabase; whatsAppSignIn?: WhatsAppSignInSite; publicItems?: PublicItemSite; ownerSession?: import("./owner-publication").OwnerSessionComposition; itemInterest?: import("./item-interest").InterestSite; env?: RuntimeEnv; observability?: Observability; uploadStorage?: UploadStorage; inspectNeoDocument?: NeoDocumentInspection; neoApplicationVerification?: NeoApplicationVerificationReaders; identityProvider?: IdentityProvider; ninVerificationProvider?: NinVerificationProvider; payoutProvider?: PayoutProvider; logisticsProvider?: LogisticsProvider; paymentProvider?: PaymentProvider; whatsappProvider?: WhatsAppProvider; whatsappProvidersByRouteId?: ReadonlyMap<string, WhatsAppProvider>; conversationPlanner?: ConversationPlanner; sellerCatalogImportProvider?: SellerCatalogImportProvider; supplyOrchestrator?: CommerceSupplyOrchestrator; supplyComparisonEnabled?: boolean; savedRequestsEnabled?: boolean; webLookupProvider?: WebLookupProvider; capabilityScenarioEvidence?: readonly CapabilityScenarioEvidence[]; operationalClosureEvidence?: OperationalClosureInput; neoCampaignMockAdapters?: ReadonlyMap<string, NeoApplicationMessageAdapter>; neoApplicationMockAdapters?: ReadonlyMap<string, NeoApplicationMessageAdapter>; ownerBodyTimeoutsMs?: { photo: number; form: number }; workerEnabled?: () => boolean; onWorkerStateChange?: (running: boolean) => void; neoApplicationMessageAdapters?: ReadonlyMap<string, NeoApplicationMessageAdapter> }) {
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
  const chatUploadStorage = createChatUploadStorage(db, rawUploadStorage, providerCertificationGate(env, certificationTargets.object_storage), env, betaPolicy);
  const payoutProvider = createCertifiedPayoutProvider(db, observePayoutProvider(rawPayoutProvider), providerCertificationGate(env, certificationTargets.payout));
  const logisticsProvider = createCertifiedLogisticsProvider(db, observeLogisticsProvider(rawLogisticsProvider), providerCertificationGate(env, certificationTargets.logistics), staging ? undefined : betaPolicy);
  // Open staging lifts the recipient restriction. The sender guard still excludes production numbers.
  const whatsappProvider = stageProvider(createCertifiedWhatsAppProvider(db, observeWhatsAppProvider(rawWhatsAppProvider),
    providerCertificationGate(env, certificationTargets.whatsapp), commerceAccessPolicy),
  env.META_WHATSAPP_PHONE_NUMBER_ID);
  // Open staging only: a sign-in link that the send guard is certain to refuse is not queued as a dead letter.
  const signInNumber = env.WHATSAPP_DELIVERY_MODE === "outbox" ? commerceAccessPolicy.openStaging?.signIn?.phoneNumberId : undefined;
  const canQueueLink = signInNumber ? async (tx: AppDatabase, phoneNumber: string) => {
    const queue = await canQueueSignInLink(tx, providerCertificationGate(env, certificationTargets.whatsapp), signInNumber, phoneNumber);
    if (!queue) observability.log({ event: "staging.sign_in_link_not_queued", level: "info", ...deployment });
    return queue;
  } : undefined;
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
        closedBetaPolicyForDomain(route?.domain, { commerce: commerceAccessPolicy, homes: homesBetaPolicy })
          // A registration number has no tester lane of its own. Open staging lets it answer whoever messaged it, and only that.
          ?? (route?.domain === NEO_REGISTRATION_DOMAIN && route.enabled && route.environment === "staging" && commerceAccessPolicy.openStaging
            ? { ...commerceAccessPolicy, openStaging: {} } : undefined),
        env.APP_ENV === "staging" && env.STAGING_OPEN_ACCESS_ENABLED && env.STAGING_PERSONAL_ITEMS_ENABLED
          && route?.enabled && route.domain === "commerce" && route.environment === "staging"
          ? async message => message.channelAddress?.routeId === routeId && message.channelAddress.phoneNumberId === route.addressId
            && message.channelAddress.businessAccountId === route.accountId && isWhatsAppSignInReply(db, message, {
              secret: env.AUTH_SESSION_SECRET!, origin: new URL(env.APP_URL).origin, tenantId: route.tenantId,
            }) : undefined,
      ), route?.addressId),
    ];
  }));
  const personalItems = stagingPersonalItems({
    env, routes: [...whatsappRoutesById.values()], providers: whatsappProvidersByRouteId, storage: chatUploadStorage,
    onDeliveryFailure: () => observability.log({ event: "staging.owner_code_delivery_failed", level: "warn", ...deployment }),
  });
  if (personalItems) input = { ...input, ...personalItems };
  // Advertise only the site actually served by this deployment. Staging never inherits caller-supplied links.
  const signInSite = personalItems?.whatsAppSignIn ?? (env.APP_ENV === "test" || env.APP_ENV === "local" ? input.whatsAppSignIn : undefined);
  const site = personalItems?.publicItems;
  const buyer = personalItems?.itemInterest;
  const route = buyer?.routes[0];
  const destination = site && buyer?.links && interestServes(env, buyer) && servedItemSite(site)
    && site.origin === new URL(applicationUrl(env)).origin && route?.tenantId === site.tenantId
    ? { origin: site.origin, tenantId: site.tenantId, routeId: route.routeId } : undefined;
  const fixtures = env.APP_ENV === "test" || env.APP_ENV === "local";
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
  const alertSite = staging && env.STAGING_SAVED_REQUESTS_ENABLED && destination
    && destination.routeId === input.itemAlertPermission?.routeId ? site
    : env.APP_ENV === "test" && input.savedRequestsEnabled ? input.publicItems : undefined;
  const itemAlerts = notificationsEnabled ? undefined : composeItemAlerts(db, env, alertSite,
    whatsappRoutesById, whatsappProvidersByRouteId, whatsappCertificationTargetsByRouteId, input.itemAlertPermission);
  const privateTurnsEnabled = staging ? env.STAGING_PRIVATE_TURNS_ENABLED === true
    : fixtures && env.MOCK_WHATSAPP_PROVIDER === true && input.privateTurnsEnabled === true;
  const reminders = composeReminderDelivery(db, env, whatsappRoutesById, whatsappProvidersByRouteId,
    whatsappCertificationTargetsByRouteId, staging && !privateTurnsEnabled ? undefined : input.reminderDeliveryPermission, itemAlerts);
  const baseNotifications: NotificationRuntime = itemAlerts?.runtime ?? {
    enabled: notificationsEnabled,
    environment: env.APP_ENV,
    whatsappAccountTimeZone: env.NEO_WHATSAPP_ACCOUNT_TIMEZONE,
    routes: whatsappRoutesById,
    maxTemplateAgeMs: (env.NEO_NOTIFICATION_TEMPLATE_MAX_AGE_HOURS ?? 24) * 3_600_000,
    adapters: new Map([...whatsappProvidersByRouteId].filter(([, provider]) => notificationsEnabled && provider.name === "mock")
      .map(([routeId, provider]) => [routeId, createNotificationWhatsAppAdapter(provider)])),
  };
  // Reminders add only their own notices: a narrow composition never turns general dispatch on.
  const composed: NotificationRuntime = !reminders ? baseNotifications : !notificationsEnabled ? reminders.runtime : {
    ...baseNotifications,
    sendStillFree: reminders.runtime.sendStillFree,
    hasBudget: async (tx, intents, cost, now) => intents[0]?.eventType === "reminder"
      ? await reminders.runtime.hasBudget!(tx, intents, cost, now) : cost.estimatedMinor === 0,
  };
  // Saved rental search alerts wrap what is composed above, and only where replies (and so STOP) are answered.
  const property = composePropertyDelivery(db, env, whatsappRoutesById, whatsappProvidersByRouteId,
    whatsappCertificationTargetsByRouteId, { runtime: composed, scope: notificationsEnabled ? true : reminders?.scope ?? itemAlerts?.scope ?? false },
    staging && !privateTurnsEnabled ? undefined : input.propertyDeliveryQualification, input.homesBrowseTenantId);
  const propertyScope = property?.scope ?? (notificationsEnabled ? true : reminders?.scope ?? itemAlerts?.scope ?? false);
  // Price drop notices for watched Neo variants, free-form inside the service window only.
  const priceDrops = composePriceDropDelivery(db, env, whatsappRoutesById, whatsappProvidersByRouteId,
    whatsappCertificationTargetsByRouteId, { runtime: property?.runtime ?? composed, scope: propertyScope },
    staging && !privateTurnsEnabled ? undefined : input.priceDropQualification);
  const notifications = priceDrops?.runtime ?? property?.runtime ?? composed;
  const notificationScope = priceDrops?.scope ?? propertyScope;
  let lastPriceDropSweep = 0;
  let lastNotificationSweep = 0;
  let lastPropertySweep = 0;
  const workerHandlers = createRuntimeWorkerHandlers(db, {
    domainQueueRegistrations: [
      itemMatchingQueue(isApprovedPublication, itemAlerts?.matching),
      ...(notifications.enabled ? [notificationQueue(notifications)] : []),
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
    signInPhoneNumberId: env.META_WHATSAPP_PHONE_NUMBER_ID,
    homesBrowseTenantId: input.homesBrowseTenantId,
    publicItemLink: fixtures ? input.publicItemLink : destination && site ? publicItemLink(site) : undefined,
    interestSite: fixtures ? input.interestSite : destination,
    priceAlertsAvailable: priceDrops?.available,
    itemAlertsAvailable: input.itemAlertPermission ? itemAlerts?.available
      : fixtures ? input.itemAlertsAvailable : undefined,
    privateTurnsEnabled,
    privateHomesRoute: privateHomesRoute(env),
    reminderDeliveryAvailable: reminders?.available ?? (fixtures && env.MOCK_WHATSAPP_PROVIDER ? input.reminderDeliveryAvailable : undefined),
    propertyDeliveryAvailable: property?.available ?? (fixtures && env.MOCK_WHATSAPP_PROVIDER ? input.propertyDeliveryAvailable : undefined),
    ownerEntry: personalSaleEntry(db, env, input.ownerSession),
    saleImages: input.ownerSession?.images,
    metaCatalogId: env.META_COMMERCE_CATALOG_ID,
    deliveryUrl: input.itemInterest?.testDelivery && fixtures && env.MOCK_WHATSAPP_PROVIDER
      ? new URL(applicationUrl(env)).origin : undefined,
    addressFlowId: env.META_WHATSAPP_ADDRESS_FLOW_ID,
    paymentFlowId: env.META_WHATSAPP_PAYMENT_FLOW_ID,
    buyerCheckoutFlowId: env.META_WHATSAPP_BUYER_CHECKOUT_FLOW_ID,
    buyerCheckoutFlowEnabled: env.WHATSAPP_BUYER_CHECKOUT_FLOW_ENABLED,
    sellerCatalogImportEnabled: env.SELLER_CATALOG_IMPORT_ENABLED,
    verificationFlowId: env.META_WHATSAPP_VERIFICATION_FLOW_ID,
    publishedFlows: declaredCommerceFlows(env, whatsappRoutesById.values()),
    identityHashSecret: env.AUTH_SESSION_SECRET,
    ninVerificationProvider,
    uploadStorage: chatUploadStorage,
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
    // The Lab injects its switch. Staging checks each sender again in the worker.
    savedRequestsEnabled: staging ? env.STAGING_SAVED_REQUESTS_ENABLED === true
      : (env.APP_ENV === "local" || env.APP_ENV === "test") && input.savedRequestsEnabled === true && env.MOCK_WHATSAPP_PROVIDER === true,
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
  const workerLanes = env.WORKER_LANES ?? 1;
  const openLane = createWorkerLanes(workerLanes);
  let activeLanes = 0;
  let sweeping = false;
  let homesMediaCleanupRunning = false;
  let shuttingDown = false;
  let lastHomesMediaCleanup = 0;
  let lastNeoDocumentCleanup = 0;
  let lastNeoCampaignSweep = 0;
  let lastWorkflowDeadlineSweep = 0;
  let lastTaskWakeSweep = 0;
  let lastIdentityProofPurge = 0;
  let lastPersonalUploadSweep = 0;
  const ownerBodyTimeoutsMs = input.ownerBodyTimeoutsMs ?? { photo: 120_000, form: 10_000 };
  // The admin navigation offers personal item reviews only where those pages are composed.
  const servesPersonalItems = Boolean(input.ownerSession && (input.ownerSession.staging ? stagingPersonalItemsOn(env)
    : (env.APP_ENV === "local" || env.APP_ENV === "test") && env.MOCK_WHATSAPP_PROVIDER));
  const ownerPhotoReads = new Map<string, number>();
  const checkpoint = () => {
    if (shuttingDown || input.workerEnabled?.() === false) return;
    telemetryWriter?.checkpoint(workerId, env.PROCESS_ROLE === "worker" ? "worker" : "all", new Date().toISOString());
  };
  checkpoint();
  const checkpointInterval = telemetryWriter ? setInterval(checkpoint, 5_000) : undefined;
  checkpointInterval?.unref();
  // One lane at a time runs the periodic sweeps, so none overlaps itself.
  const runSweeps = async () => {
    sweeping = true;
    try {
      if (Date.now() - lastHomesMediaCleanup >= 30_000) {
        lastHomesMediaCleanup = Date.now();
        // Slow storage must not hold the lane, and with it the next reply. One batch per process.
        if (!homesMediaCleanupRunning) {
          homesMediaCleanupRunning = true;
          void drainHomesMediaCleanup(db, uploadStorage, 3).catch(() => undefined).finally(() => {
            homesMediaCleanupRunning = false;
            if (activeLanes === 0) input.onWorkerStateChange?.(false);
          });
        }
      }
      if (!shuttingDown && input.workerEnabled?.() !== false && Date.now() - lastNeoDocumentCleanup >= 30_000) {
        lastNeoDocumentCleanup = Date.now();
        await purgeExpiredProfileMemory(db).catch((error: unknown) => {
          if (env.APP_ENV !== "test") console.error("Profile memory cleanup failed", durableWorkerFailureCode(error));
        });
        await purgeExpiredDemandReviews(db).catch((error: unknown) => {
          if (env.APP_ENV !== "test") console.error("Demand review cleanup failed", durableWorkerFailureCode(error));
        });
        if (input.publicItems && servedItemSite(input.publicItems)
          && (input.publicItems.deployed ? stagingPersonalItemsOn(env) : env.APP_ENV === "local" || env.APP_ENV === "test")) {
          await purgeClosedItemLinks(db).catch((error: unknown) => {
            if (env.APP_ENV !== "test") console.error("Item link cleanup failed", durableWorkerFailureCode(error));
          });
        }
        // Retain cleanup even if staging stops offering quotes. Never run bookings here.
        if (env.APP_ENV === "staging") {
          await purgeAbandonedDeliveries(db).catch((error: unknown) => {
            console.error("Delivery quote cleanup failed", durableWorkerFailureCode(error));
          });
        }
        if (input.itemInterest?.testDelivery && env.MOCK_WHATSAPP_PROVIDER && env.AUTH_SESSION_SECRET
          && (env.APP_ENV === "local" || env.APP_ENV === "test")) {
          await runSandboxDeliveries(db, env.AUTH_SESSION_SECRET.trim()).catch((error: unknown) => {
            if (env.APP_ENV !== "test") console.error("Test delivery pass failed", durableWorkerFailureCode(error));
          });
        }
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
        await recoverStuckRefunds(db).catch((error: unknown) => {
          if (env.APP_ENV !== "test") console.error("Stuck refund sweep failed", durableWorkerFailureCode(error));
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
      if (input.ownerSession?.images && !shuttingDown && input.workerEnabled?.() !== false && Date.now() - lastPersonalUploadSweep >= 60_000) {
        lastPersonalUploadSweep = Date.now();
        await sweepPersonalUploads(db, input.ownerSession.images.storage).catch((error: unknown) => {
          if (env.APP_ENV !== "test") console.error("Personal photo cleanup failed", durableWorkerFailureCode(error));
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
      if (env.NEO_TASK_WAKE_PRODUCTION_ENABLED && !shuttingDown && input.workerEnabled?.() !== false
        && Date.now() - lastTaskWakeSweep >= 1_000) {
        lastTaskWakeSweep = Date.now();
        await sweepNeoTaskWakes(db).then(({ failures }) => {
          if (failures && env.APP_ENV !== "test") console.error("Neo task wake sweeps failed", failures);
        }).catch((error: unknown) => {
          if (env.APP_ENV !== "test") console.error("Neo task wake sweep failed", durableWorkerFailureCode(error));
        });
      }
      if (property && !shuttingDown && input.workerEnabled?.() !== false
        && Date.now() - lastPropertySweep >= (env.APP_ENV === "test" ? 1_000 : 30_000)) {
        lastPropertySweep = Date.now();
        await property.sweep().then(({ failed }) => {
          if (failed && env.APP_ENV !== "test") console.error("Property watch people failed", failed);
        }).catch((error: unknown) => {
          if (env.APP_ENV !== "test") console.error("Property watch sweep failed", durableWorkerFailureCode(error));
        });
      }
      if (priceDrops && !shuttingDown && input.workerEnabled?.() !== false
        && Date.now() - lastPriceDropSweep >= (env.APP_ENV === "test" ? 1_000 : 30_000)) {
        lastPriceDropSweep = Date.now();
        await priceDrops.sweep().then(({ failed }) => {
          if (failed && env.APP_ENV !== "test") console.error("Price drop watches failed", failed);
        }).catch((error: unknown) => {
          if (env.APP_ENV !== "test") console.error("Price drop sweep failed", durableWorkerFailureCode(error));
        });
      }
      if ((notificationsEnabled || itemAlerts) && !shuttingDown && input.workerEnabled?.() !== false && Date.now() - lastNotificationSweep >= 1_000) {
        lastNotificationSweep = Date.now();
        await sweepNotificationDigests(db, new Date(lastNotificationSweep).toISOString(), 20, itemAlerts?.scope).catch((error: unknown) => {
          if (env.APP_ENV !== "test") console.error("Neo notification digest sweep failed", durableWorkerFailureCode(error));
        });
      }
    } finally {
      sweeping = false;
    }
  };
  const runWorker = async () => {
    if (activeLanes >= workerLanes || shuttingDown || env.PROCESS_ROLE === "web" || input.workerEnabled?.() === false) return;
    activeLanes += 1;
    if (activeLanes === 1 && !homesMediaCleanupRunning) input.onWorkerStateChange?.(true);
    const lane = openLane();
    try {
      await guardDurableWorkerPass(async () => {
        if (!sweeping) await runSweeps();
        for (let index = 0; index < 50 && !shuttingDown; index += 1) {
          if (input.workerEnabled?.() === false) break;
          const startedAt = Date.now();
          const run = () => runDurableWorkerOnce(db, { ...workerHandlers, scheduledOutbox, taskWakeOutbox: neoTaskWakeOutbox, notificationsEnabled: notificationScope }, { workerId, lane });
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
      lane.close();
      activeLanes -= 1;
      if (activeLanes === 0 && !homesMediaCleanupRunning) input.onWorkerStateChange?.(false);
    }
  };
  const workerInterval = env.PROCESS_ROLE === "web" ? undefined : setInterval(() => void runWorker(), 250);
  if (env.PROCESS_ROLE !== "worker") workerInterval?.unref();

  const streaming = new Set<ServerResponse>();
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
    const logPath = url.pathname.startsWith("/i/") ? "/i" : httpTelemetryRoute(malformedPath ? "/invalid-path" : url.pathname);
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
    const send = (status: number, contentType: string, body: string | Buffer | Readable, headers: Record<string, string> = {}) => {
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
      if (!(body instanceof Readable)) response.end(body);
      // pipeline throws when the viewer has already gone. Later it closes both sides after a drop or a failed read.
      else if (response.destroyed || shuttingDown) { body.destroy(); response.destroy(); }
      else {
        streaming.add(response);
        pipeline(body, response, (error) => {
          streaming.delete(response);
          if (error && error.code !== "ERR_STREAM_PREMATURE_CLOSE") observability.log({ event: "http.stream_failed", level: "error", path: logPath, requestId, ...operationErrorMetadata(error) });
        });
      }
    };

    if (malformedPath) {
      send(400, "application/json", JSON.stringify({ ok: false, error: "Invalid request path." }), { "Cache-Control": "private, no-store" });
      return;
    }

    try {
      let callbackBody: Promise<string> | undefined;
      const readCallbackBody = () => callbackBody ??= readBody(request);
      let programmeCallback: { rawBody: string; signature?: string } | undefined;
      if (request.method === "POST" && url.pathname === "/webhooks/neo-core/paystack") {
        if (!programmeSandboxSecret) {
          send(404, "application/json", JSON.stringify({ ok: false, error: "Programme payment callback is unavailable." }));
          return;
        }
        const rawBody = await readCallbackBody();
        const signature = headerValue(request.headers["x-paystack-signature"]);
        // Even the durable rate limiter must wait for a valid signature.
        if (!verifyPaystackSignature(rawBody, signature, programmeSandboxSecret)) {
          send(401, "application/json", JSON.stringify({ ok: false, error: "Programme payment callback could not be recorded." }));
          return;
        }
        programmeCallback = { rawBody, signature };
      }
      const callbackPath = staging && request.method === "POST" ? url.pathname : "";
      let callbackProvider = callbackPath.slice("/webhooks/".length);
      try {
        if (callbackPath === "/webhooks/whatsapp/flows") {
          if (!env.META_WHATSAPP_FLOW_PRIVATE_KEY || !env.META_APP_SECRET || !env.AUTH_SESSION_SECRET) {
            send(404, "application/json", JSON.stringify({ ok: false, error: "Not found." }));
            return;
          }
          if (!verifyWhatsAppFlowEndpointSignature(await readCallbackBody(), headerValue(request.headers["x-hub-signature-256"]), env.META_APP_SECRET)) {
            send(432, "text/plain; charset=utf-8", "");
            return;
          }
        } else if (callbackPath === "/webhooks/paystack" || callbackPath === "/webhooks/payout") {
          const rawBody = await readCallbackBody();
          const signature = headerValue(request.headers["x-paystack-signature"])
            ?? (callbackPath === "/webhooks/payout" ? headerValue(request.headers["x-neo-payout-signature"]) : undefined);
          if (callbackPath === "/webhooks/payout" || paystackEventType(rawBody).startsWith("transfer.")) {
            callbackProvider = callbackPath === "/webhooks/paystack" ? "paystack-payout" : "payout";
            if (!payoutProvider.verifyTransferCallback(rawBody, signature)) throw new WebhookReceiptError(401, "Invalid payout webhook signature.");
          } else {
            if (paymentProvider.name !== "paystack") throw new WebhookReceiptError(400, "Paystack webhook requires the Paystack payment provider.");
            parseVerifiedPaymentCallback(paymentProvider, { rawBody, signature });
          }
        } else if (callbackPath === "/webhooks/flutterwave") {
          if (paymentProvider.name !== "flutterwave") throw new WebhookReceiptError(400, "Flutterwave webhook requires the Flutterwave payment provider.");
          parseVerifiedPaymentCallback(paymentProvider, {
            rawBody: await readCallbackBody(),
            signature: headerValue(request.headers["flutterwave-signature"]),
            legacySignature: headerValue(request.headers["verif-hash"]),
          });
        } else if (callbackPath === "/webhooks/kwik" || callbackPath === "/webhooks/sendbox") {
          const name = callbackPath === "/webhooks/kwik" ? "kwik" : "sendbox";
          if (logisticsProvider.name !== name) throw new WebhookReceiptError(400, "Logistics webhook does not match the selected provider.");
          const signature = name === "kwik"
            ? headerValue(request.headers["x-kwik-signature"]) ?? headerValue(request.headers["x-kwik-webhook-signature"])
            : url.searchParams.get("token") ?? headerValue(request.headers["x-sendbox-signature"]);
          if (!logisticsProvider.verifyWebhook?.(await readCallbackBody(), signature)) {
            throw new WebhookReceiptError(401, "Invalid logistics webhook signature.");
          }
        }
      } catch (error) {
        if (error instanceof RequestBodyTooLargeError) throw error;
        const status = error instanceof WebhookReceiptError ? error.status : 400;
        recordProviderEvent({ ok: false, operation: "webhook.ingest", provider: callbackProvider, status });
        send(status, "application/json", JSON.stringify({ ok: false, error: error instanceof WebhookReceiptError ? error.message : "Malformed signed callback." }));
        return;
      }
      const rateLimit = await checkRateLimit(db, request, url, neoOperation, {
        secret: neoRateLimitSecret, trustedProxyHops: env.TRUSTED_PROXY_HOPS, resolveSession: resolveNeoSession,
      });
      if (rateLimit) {
        if (neoRequest) neoRequest.recordRateLimit(rateLimit.rule);
        else observability.log({
          event: "rate_limit.blocked",
          level: "warn",
          method: request.method ?? "UNKNOWN",
          path: logPath,
          requestId,
          rule: rateLimit.rule,
          status: 429,
        });
        send(429, "application/json", JSON.stringify({ ok: false, error: "Too many requests." }), {
          "Retry-After": String(rateLimit.retryAfterSeconds),
          ...(neoRequest && { "Cache-Control": "private, no-store" }),
        });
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
      if (destination && (url.pathname === "/interest" || url.pathname.startsWith("/interest/") || url.pathname.startsWith("/i/"))
        && (request.headers.host?.toLowerCase() !== new URL(destination.origin).host || url.origin !== destination.origin)) {
        send(404, "text/plain", "Not found.", { "Cache-Control": "private, no-store" });
        return;
      }
      // Staging owner and staff pages answer on the same canonical host as the buyer pages.
      const ownerOrigin = input.ownerSession?.staging ? new URL(applicationUrl(env)).origin : undefined;
      if (ownerOrigin && /^\/(sell|admin\/personal-items)(\/|$)/.test(url.pathname)
        && (request.headers.host?.toLowerCase() !== new URL(ownerOrigin).host || url.origin !== ownerOrigin)) {
        send(404, "text/plain", "Not found.", { "Cache-Control": "private, no-store" });
        return;
      }

      if (url.pathname.startsWith("/api/homes") || url.pathname === "/api/auth/session" || url.pathname === "/api/auth/sign-out") {
        const handled = await homesMobileRouter.handle({ req: request, res: response, url, method: request.method ?? "GET", pathname: url.pathname, db, env });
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
          closedBetaEnabled: betaPolicy.enabled && !commerceAccessPolicy.allowAnyPhone,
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
          whatsappMocked: whatsappProvider.name === "mock",
          closedBeta: {
            enabled: betaPolicy.enabled && !betaPolicy.allowAnyPhone,
            testerCount: betaPolicy.allowAnyPhone ? 0 : await closedBetaTesterCount(db, betaPolicy),
            linkEnrollment: !betaPolicy.allowAnyPhone && Boolean(betaPolicy.inviteToken && betaPolicy.whatsappPhoneNumber),
            sandboxLogistics: betaPolicy.sandboxLogisticsEnabled,
            sandboxPayouts: betaPolicy.sandboxPayoutsEnabled,
          },
          publicTesting: {
            stagingOpenAccess: env.APP_ENV === "staging" && env.STAGING_OPEN_ACCESS_ENABLED === true,
            commerce: Boolean(commerceAccessPolicy.allowAnyPhone),
            homes: Boolean(homesBetaPolicy.allowAnyPhone),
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
        const page = prefersHtml(headerValue(request.headers.accept));
        if (session?.role !== "ops_admin" && session?.role !== "super_admin") {
          if (page) { send(403, "text/html; charset=utf-8", adminQueuePage(session, undefined), headers); return; }
          send(403, "application/json", JSON.stringify({ ok: false, error: "Access denied." }), headers);
          return;
        }
        const traceId = url.searchParams.get("traceId");
        const tenantId = url.searchParams.get("tenantId") ?? "neo";
        const result = traceId === null
          ? await queueOperationsHealth(db, env.APP_ENV, undefined, [...platformTraceTenants])
          : await readQueueTrace(db, tenantId, traceId, { requireWorkspace: !platformTraceTenants.has(tenantId) });
        if (page) { send(result ? 200 : 404, "text/html; charset=utf-8", adminQueuePage({ ...session, personalItems: servesPersonalItems, csrfToken: sessionCsrfToken(session.session.id, env.AUTH_SESSION_SECRET) }, result ?? null), headers); return; }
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
            // The local mock number is accepted only while something local can answer on it.
            allowMockNotificationRoute: notificationsEnabled || (fixtures && env.MOCK_WHATSAPP_PROVIDER === true && Boolean(reminders)),
            signIn: {
              matches: isWhatsAppSignInText,
              async receive(event) {
                const route = event.channelRoute;
                const provider = whatsappProvidersByRouteId.get(route.routeId);
                if (!signInSite || !provider || !env.AUTH_SESSION_SECRET) return;
                const reply = await whatsAppSignInReply(db, {
                  secret: env.AUTH_SESSION_SECRET, environment: env.APP_ENV, site: signInSite, event,
                });
                if (!reply || reply.toPhoneNumber !== event.fromPhoneNumber) return;
                const { idempotencyKey } = reply;
                try {
                  await provider.sendMessage({
                    toPhoneNumber: reply.toPhoneNumber, messageType: "text", body: reply.text,
                    channelAddress: { businessAccountId: route.accountId, phoneNumberId: route.addressId, routeId: route.routeId },
                    commandContext: { commandId: idempotencyKey, idempotencyKey, attempt: 1, timeoutMs: 10000, traceId: randomUUID() },
                  });
                } catch {
                  // Never queue or log a private link. The customer can start again in the browser.
                }
              },
            },
            prepareSensitiveEvent: async (event) => {
              const isIdentityFlow = event.flowResponse && /^(?:seller_identity|verification)$/.test(event.flowResponse.flow_key ?? event.flowResponse.flow_type ?? "");
              if (env.COMMERCE_WHATSAPP_ENABLED === false || !isIdentityFlow) return event;
              if (betaPolicy.enabled && !await isClosedBetaPhoneAuthorized(db, betaPolicy, event.fromPhoneNumber)) return event;
              return await stageMerchantNinFlowSubmission(db, event, { encryptionSecret: requiredSecret(env.AUTH_SESSION_SECRET, "AUTH_SESSION_SECRET"), provider: ninVerificationProvider });
            },
          });
          recordProviderEvent({ ok: true, operation: "webhook.receive", provider: "whatsapp", status: 200 });
          send(200, "application/json", JSON.stringify(!result || result.event.eventType === "whatsapp_status"
            ? { ok: true, ignored: true }
            : { ok: true, duplicate: result.duplicate, inboxEventId: result.event.id }), receiptHeaders(result?.event.traceId));
          if (result && result.event.status !== "completed") queueMicrotask(() => void runWorker());
        } catch (error) {
          const status = error instanceof WebhookReceiptError ? error.status : 400;
          recordProviderEvent({ ok: false, operation: "webhook.ingest", provider: "whatsapp", status });
          send(status, "application/json", JSON.stringify({ ok: false, error: error instanceof WebhookReceiptError ? error.message : "Malformed signed WhatsApp event." }));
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
          recordProviderEvent({ ok: true, operation: "webhook.receive", provider: "payout", status: 200 });
          send(200, "application/json", JSON.stringify({ ok: true, duplicate: result.duplicate, inboxEventId: result.event.id }), receiptHeaders(result.event.traceId));
          queueMicrotask(() => void runWorker());
        } catch (error) {
          const status = error instanceof WebhookReceiptError ? error.status : 400;
          recordProviderEvent({ ok: false, operation: "webhook.ingest", provider: "payout", status });
          send(status, "application/json", JSON.stringify({ ok: false, error: error instanceof WebhookReceiptError ? error.message : "Malformed signed payout event." }));
        }
        return;
      }

      if (programmeCallback && programmeSandboxPayments) {
        try {
          const result = await receiveNeoProgrammePaymentWebhook(db, programmeSandboxPayments, programmeCallback);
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
            recordProviderEvent({ ok: true, operation: "webhook.receive", provider: "paystack-payout", status: 200 });
            send(200, "application/json", JSON.stringify({ ok: true, duplicate: result.duplicate, inboxEventId: result.event.id }), receiptHeaders(result.event.traceId));
            queueMicrotask(() => void runWorker());
            return;
          }
          const provider = paymentProvider;

          if (provider.name !== "paystack") {
            throw new Error("Paystack webhook requires the Paystack payment provider.");
          }

          const result = await receivePaymentCallback(db, { provider, payload: { rawBody, signature }, rawBody });
          recordProviderEvent({ ok: true, operation: "webhook.receive", provider: "paystack", status: 200 });
          send(200, "application/json", JSON.stringify({ ok: true, duplicate: result.duplicate, inboxEventId: result.event.id }), receiptHeaders(result.event.traceId));
          queueMicrotask(() => void runWorker());
        } catch (error) {
          const status = error instanceof WebhookReceiptError ? error.status : 400;
          recordProviderEvent({ ok: false, operation: "webhook.ingest", provider: "paystack", status });
          send(status, "application/json", JSON.stringify({ ok: false, error: error instanceof WebhookReceiptError ? error.message : "Malformed signed Paystack event." }));
        }
        return;
      }

      if (request.method === "POST" && url.pathname === "/webhooks/flutterwave") {
        const rawBody = await readCallbackBody();
        const signature = headerValue(request.headers["flutterwave-signature"]);
        const legacySignature = headerValue(request.headers["verif-hash"]);

        try {
          const provider = paymentProvider;
          if (provider.name !== "flutterwave") throw new Error("Flutterwave webhook requires the Flutterwave payment provider.");
          const result = await receivePaymentCallback(db, { provider, payload: { rawBody, signature, legacySignature }, rawBody });
          recordProviderEvent({ ok: true, operation: "webhook.receive", provider: "flutterwave", status: 200 });
          send(200, "application/json", JSON.stringify({ ok: true, duplicate: result.duplicate, inboxEventId: result.event.id }), receiptHeaders(result.event.traceId));
          queueMicrotask(() => void runWorker());
        } catch (error) {
          const status = error instanceof WebhookReceiptError ? error.status : 400;
          recordProviderEvent({ ok: false, operation: "webhook.ingest", provider: "flutterwave", status });
          send(status, "application/json", JSON.stringify({ ok: false, error: error instanceof WebhookReceiptError ? error.message : "Malformed signed Flutterwave event." }));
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
          recordProviderEvent({ ok: true, operation: "webhook.receive", provider: "kwik", status: 200 });
          send(200, "application/json", JSON.stringify({ ok: true, duplicate: result.duplicate, inboxEventId: result.event.id }), receiptHeaders(result.event.traceId));
          queueMicrotask(() => void runWorker());
        } catch (error) {
          const status = error instanceof WebhookReceiptError ? error.status : 400;
          recordProviderEvent({ ok: false, operation: "webhook.ingest", provider: "kwik", status });
          send(status, "application/json", JSON.stringify({ ok: false, error: error instanceof WebhookReceiptError ? error.message : "Malformed signed Kwik event." }));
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
          recordProviderEvent({ ok: true, operation: "webhook.receive", provider: "sendbox", status: 200 });
          send(200, "application/json", JSON.stringify({ ok: true, duplicate: result.duplicate, inboxEventId: result.event.id }), receiptHeaders(result.event.traceId));
          queueMicrotask(() => void runWorker());
        } catch (error) {
          const status = error instanceof WebhookReceiptError ? error.status : 400;
          recordProviderEvent({ ok: false, operation: "webhook.ingest", provider: "sendbox", status });
          send(status, "application/json", JSON.stringify({ ok: false, error: error instanceof WebhookReceiptError ? error.message : "Malformed signed Sendbox event." }));
        }
        return;
      }

      const contentType = headerValue(request.headers["content-type"]);
      // One binary photo per post, only where a decoder is composed. Repeated headers or a query void the form proof.
      const photo = Boolean(input.ownerSession?.images) && request.method === "POST"
        && /^\/sell\/items\/[0-9a-f-]{36}\/media$/.test(url.pathname);
      const sent = (name: string) => request.rawHeaders.filter((value, index) => index % 2 === 0 && value.toLowerCase() === name).length;
      const formProof = photo && !url.search && sent("content-type") === 1 && sent("x-neo-form-proof") === 1
        ? headerValue(request.headers["x-neo-form-proof"]) : undefined;
      const ownerForm = Boolean(input.ownerSession) && /^\/sell(\/|$)/.test(url.pathname);
      const webBody = request.method !== "POST" || photo ? undefined
        : ownerForm ? (await readBodyBuffer(request, OWNER_FORM_MAX_BYTES, ownerBodyTimeoutsMs.form)).toString("utf8")
          : await readWebBody(request, contentType);
      // Called by the owner page once it has verified who is uploading. The slot is held until the photo is stored.
      const withPhoto: WithOwnerPhoto | undefined = photo ? async (ownerId, use) => {
        const limit = await consumeRateLimit(db, `${NEO_UPLOAD_RATE_LIMIT.name}:owner-photo:${ownerId}`, NEO_UPLOAD_RATE_LIMIT);
        const mine = ownerPhotoReads.get(ownerId) ?? 0;
        const total = [...ownerPhotoReads.values()].reduce((sum, reads) => sum + reads, 0);
        if (!limit.allowed || mine >= OWNER_PHOTO_READS.perOwner || total >= OWNER_PHOTO_READS.total) {
          return { retryAfterSeconds: limit.allowed ? 5 : limit.retryAfterSeconds };
        }
        ownerPhotoReads.set(ownerId, mine + 1);
        try {
          return { value: await use(await readBodyBuffer(request, OWNER_PHOTO_MAX_BYTES, ownerBodyTimeoutsMs.photo)) };
        } finally {
          const left = ownerPhotoReads.get(ownerId)! - 1;
          if (left) ownerPhotoReads.set(ownerId, left);
          else ownerPhotoReads.delete(ownerId);
        }
      } : undefined;
      const gone = new AbortController();
      if (response.destroyed) gone.abort(); else response.once("close", () => gone.abort());
      const webResponse = await webResponseForRequest(db, env, request.method, request.url, webBody, {
        hostname,
        authorization,
        cookie,
        accept: headerValue(request.headers.accept),
        personalItems: servesPersonalItems,
        range: headerValue(request.headers.range),
        ifRange: headerValue(request.headers["if-range"]),
        signal: gone.signal,
        resolveNeoSession,
        acceptLanguage: headerValue(request.headers["accept-language"]),
        contentType,
        ownerSession: input.ownerSession,
        publicItems: input.publicItems,
        itemInterest: fixtures ? input.itemInterest : destination ? buyer : undefined,
        formProof,
        withPhoto,
        origin: headerValue(request.headers.origin),
        fetchSite: headerValue(request.headers["sec-fetch-site"]),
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
        canQueueSignInLink: canQueueLink,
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
          send(status, contentType, webResponse.stream ?? body, headers);
        }
        return;
      }

      send(200, "text/plain; charset=utf-8", "Neo is running. Check /health or /stores/{store-slug}.\n");
    } catch (error) {
      const status = error instanceof RequestBodyTooLargeError ? 413 : error instanceof RequestBodyTimeoutError ? 408 : 500;
      if (neoRequest) neoRequest.recordFailure(error);
      else observability.log({ event: "http.error", level: "error", path: logPath, requestId, status, ...operationErrorMetadata(error) });
      send(status, "application/json", JSON.stringify({ ok: false,
        error: status === 413 ? "Request body too large." : status === 408 ? "Request body timed out." : "Request failed." }),
      status === 408 ? { Connection: "close" } : {});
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
      if (activeLanes > 0 || homesMediaCleanupRunning) { setTimeout(closeWhenIdle, 5); return; }
      void stopTelemetry().then(() => {
        if (server.listening) {
          originalClose(callback);
          // A paused viewer never finishes a streamed answer, so closing would wait for them without end.
          for (const response of streaming) response.destroy();
        }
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
  let started = false;
  endOnFatalError(() => started);
  const env = readEnv();
  if (env.APP_ENV === "staging") validatedWhatsAppRouteDirectory(env);
  const port = Number.parseInt(process.env.PORT ?? "3000", 10);
  const host = process.env.HOST?.trim() || "0.0.0.0";
  const db = openDatabase(env.DATABASE_URL);
  let server: ReturnType<typeof createAppServer>;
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
    if (process.exitCode) throw new Error("The start stopped after a fatal error.");
    server = createAppServer({ db, env, reminderDeliveryPermission: stagingReminderDelivery(stagingReminderPermission(env),
    stagingReminderBudgetPermission(env, process.env.STAGING_REMINDER_BUDGET_APPROVAL)),
    itemAlertPermission: stagingItemAlertPermission(env, process.env.STAGING_ITEM_ALERT_APPROVAL),
    propertyDeliveryQualification: stagingPropertyQualification(env), priceDropQualification: stagingPriceDropQualification(env) });
  }
  catch (error) { await db.close(); throw error; }
  server.once("close", () => { void db.close(); });
  started = true;

  if (env.PROCESS_ROLE !== "web") console.log(`Neo worker lanes: ${env.WORKER_LANES ?? 1}`);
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

function readBodyBuffer(request: IncomingMessage, maxBytes = MAX_REQUEST_BODY_BYTES, timeoutMs?: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const timer = timeoutMs === undefined ? undefined : setTimeout(() => {
      request.pause();
      chunks.length = 0;
      reject(new RequestBodyTimeoutError());
    }, timeoutMs);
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
      clearTimeout(timer);
      if (tooLarge) {
        reject(new RequestBodyTooLargeError());
        return;
      }

      resolve(Buffer.concat(chunks));
    });
    request.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

class RequestBodyTimeoutError extends Error {
  constructor() {
    super("Request body timed out.");
  }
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
  neo: { secret: string | Buffer; trustedProxyHops?: number; resolveSession: NeoProgrammeSessionResolver },
): Promise<{ retryAfterSeconds: number; rule: string } | undefined> {
  const rule = rateLimitRule(request.method, url.pathname, neoOperation);

  if (!rule) {
    return undefined;
  }

  let client = request.socket.remoteAddress ?? "unknown";
  let path = url.pathname;
  if (neoOperation) {
    let session;
    if (rule === NEO_REVIEW_RATE_LIMIT || (rule === NEO_DOWNLOAD_RATE_LIMIT && request.headers.authorization === undefined)) {
      const root = url.pathname.split("/").find(Boolean)!;
      session = await neo.resolveSession(decodeURIComponent(root) === "seller");
    } else if (rule === NEO_UPLOAD_RATE_LIMIT) {
      session = await neo.resolveSession(false) ?? await neo.resolveSession(true);
    }
    const identity = session
      ? ["actor", session.actorUserId]
      : ["address", rateLimitClientAddress(request, neo.trustedProxyHops)];
    client = createHmac("sha256", neo.secret).update(JSON.stringify(["neo-core-rate-limit-v2", ...identity])).digest("hex");
    path = "/neo-core";
  }
  const key = `${rule.name}:${client}:${request.method ?? "UNKNOWN"}:${path}`;
  const decision = await consumeRateLimit(db, key, rule);
  return decision.allowed ? undefined : { retryAfterSeconds: decision.retryAfterSeconds, rule: rule.name };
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

  // Signed POST callbacks must reach durable receipt and return their signature/payload result;
  // the GET verification surface remains rate-limited against unauthenticated probing.
  if (method === "GET" && pathname === "/webhooks/whatsapp") {
    return WEBHOOK_RATE_LIMIT;
  }

  if (method === "POST" && pathname === "/webhooks/whatsapp/flows") return WEBHOOK_RATE_LIMIT;

  if (method === "POST" && (pathname === "/webhooks/paystack" || pathname === "/webhooks/neo-core/paystack")) {
    return WEBHOOK_RATE_LIMIT;
  }

  if (method === "POST" && pathname === "/webhooks/payout") return WEBHOOK_RATE_LIMIT;

  if (method === "POST" && pathname === "/webhooks/flutterwave") return WEBHOOK_RATE_LIMIT;

  if (method === "POST" && pathname === "/webhooks/kwik") return WEBHOOK_RATE_LIMIT;
  if (method === "POST" && pathname === "/webhooks/sendbox") return WEBHOOK_RATE_LIMIT;

  return undefined;
}

function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function paystackEventType(rawBody: string): string {
  const parsed = JSON.parse(rawBody) as { event?: unknown };
  if (typeof parsed.event !== "string" || !parsed.event.trim()) throw new Error("Paystack webhook event type is required.");
  return parsed.event.trim();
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
