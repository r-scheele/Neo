import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { COMMERCE_DEFAULT_ROUTE_ID, COMMERCE_DEFAULT_TENANT_ID, COMMERCE_WHATSAPP_CONTRACT, HOMES_MOBILE_DEFAULT_TENANT_ID } from "./first-party-routes";
import { isTimezone } from "./notifications/contract";
import { configuredWhatsAppRouteCredential, parseWhatsAppNumberRoutes, parseWhatsAppRouteAccessTokens } from "./whatsapp-route-config";

export type AppEnv = "local" | "test" | "staging" | "production";

export function isRemoteDeployedEnv(env: AppEnv | Pick<RuntimeEnv, "APP_ENV">): boolean {
  const value = typeof env === "string" ? env : env.APP_ENV;
  return value === "staging" || value === "production";
}

export function isProductionEnv(env: AppEnv | Pick<RuntimeEnv, "APP_ENV">): boolean {
  return (typeof env === "string" ? env : env.APP_ENV) === "production";
}
export type ProcessRole = "all" | "web" | "worker";
export type ProviderDeliveryMode = "direct" | "outbox";

export type RuntimeEnv = {
  APP_ENV: AppEnv;
  APPLICATION_RELEASE?: string;
  APPLICATION_COMMIT?: string;
  APPLICATION_IMAGE_DIGEST?: string;
  APP_URL: string;
  PUBLIC_SITE_URL?: string;
  API_URL?: string;
  DOCS_URL?: string;
  NEO_PARENT_SITE_URL?: string;
  NEO_COMMERCE_SITE_URL?: string;
  NEO_HOMES_SITE_URL?: string;
  NEO_LEGACY_COMMERCE_SITE_URL?: string;
  DATABASE_URL?: string;
  POSTGRES_DATABASE_URL?: string;
  RUN_LIVE_INTEGRATION_TESTS: boolean;
  AUTOMATED_COMMERCE_WRITES_ENABLED?: boolean;
  COMMERCE_WHATSAPP_ENABLED?: boolean;
  WEB_LOOKUP_ENABLED?: boolean;
  ASSISTANT_TOOLS_ENABLED?: boolean;
  SEARXNG_URL?: string;
  WEB_SEARCH_DAILY_LIMIT_PER_PERSON?: number;
  FIRECRAWL_API_KEY?: string;
  CLOSED_BETA_PROVIDER_WRITES_ENABLED?: boolean;
  COMMERCE_OPEN_BETA_ENABLED?: boolean;
  CLOSED_BETA_PHONE_NUMBERS?: string[];
  CLOSED_BETA_INVITE_TOKEN?: string;
  PUBLIC_WHATSAPP_PHONE_NUMBER?: string;
  /** The single public Neo number used by the parent landing page. Leave unset until it routes every capability (issue #87). */
  NEO_WHATSAPP_PHONE_NUMBER?: string;
  CLOSED_BETA_SANDBOX_LOGISTICS_ENABLED?: boolean;
  CLOSED_BETA_SANDBOX_PAYOUTS_ENABLED?: boolean;
  CLOSED_BETA_REAL_MONEY_ENABLED?: boolean;
  PAYOUT_TRANSFERS_ENABLED?: boolean;
  PAYMENT_REFUNDS_ENABLED?: boolean;
  ASSISTANT_DIALOGUE_POLICY_ENABLED?: boolean;
  ASSISTANT_GROUNDED_RESPONSE_ENABLED?: boolean;
  WHATSAPP_BUYER_CHECKOUT_FLOW_ENABLED?: boolean;
  SELLER_CATALOG_IMPORT_ENABLED?: boolean;
  COMMERCE_EXTERNAL_SUPPLY_ROUTING_ENABLED?: boolean;
  COMMERCE_EXTERNAL_SUPPLY_COMPARISON_ENABLED?: boolean;
  HOMES_ENABLED?: boolean;
  HOMES_SUPPLY_ENABLED?: boolean;
  HOMES_DEMAND_ENABLED?: boolean;
  HOMES_MATCHING_ENABLED?: boolean;
  HOMES_URGENCY_ACCESS_ENABLED?: boolean;
  HOMES_CLOSED_BETA_ENABLED?: boolean;
  HOMES_OPEN_BETA_ENABLED?: boolean;
  HOMES_CLOSED_BETA_PHONE_NUMBERS?: string[];
  WHATSAPP_FLOW_IMAGE_ALLOWED_HOSTS?: string[];
  RETENTION_SELLER_ATTENTION_ENABLED?: boolean;
  RETENTION_POST_PURCHASE_ENABLED?: boolean;
  RETENTION_REORDER_ENABLED?: boolean;
  RETENTION_SAVED_INTENTS_ENABLED?: boolean;
  RETENTION_ALERTS_ENABLED?: boolean;
  RETENTION_PERSONALIZATION_ENABLED?: boolean;
  PRIVACY_FULFILMENT_V2_ENFORCED?: boolean;
  PRIVACY_FULFILMENT_EXECUTION_ENABLED?: boolean;
  PROVIDER_CERTIFICATION_ENVIRONMENT?: string;
  META_CREDENTIAL_VERSION?: string;
  PAYMENT_CREDENTIAL_VERSION?: string;
  LOGISTICS_CREDENTIAL_VERSION?: string;
  UPLOAD_CREDENTIAL_VERSION?: string;
  PAYOUT_CREDENTIAL_VERSION?: string;
  IDENTITY_CREDENTIAL_VERSION?: string;
  PROCESS_ROLE?: ProcessRole;
  WORKER_LANES?: number;
  NEO_TASK_WAKE_PRODUCTION_ENABLED?: boolean;
  NEO_NOTIFICATION_DISPATCH_ENABLED?: boolean;
  NEO_NOTIFICATION_TEMPLATE_MAX_AGE_HOURS?: number;
  NEO_WHATSAPP_ACCOUNT_TIMEZONE?: string;
  WHATSAPP_DELIVERY_MODE?: ProviderDeliveryMode;
  PAYMENT_DELIVERY_MODE?: ProviderDeliveryMode;
  LOGISTICS_DELIVERY_MODE?: ProviderDeliveryMode;
  MOCK_WHATSAPP_PROVIDER: boolean;
  MOCK_PAYMENT_PROVIDER: boolean;
  MOCK_PAYMENT_PROVIDER_EXPLICIT?: boolean;
  MOCK_LOGISTICS_PROVIDER: boolean;
  MOCK_AI_PROVIDER: boolean;
  MOCK_IDENTITY_PROVIDER: boolean;
  MOCK_NIN_PROVIDER?: boolean;
  MOCK_UPLOAD_PROVIDER: boolean;
  NEO_DOCUMENT_SCANNER_PATH?: string;
  NEO_PUBLIC_REGISTRATION_COPY?: string;
  UPLOAD_PROVIDER?: string;
  PAYMENT_PROVIDER?: string;
  IDENTITY_PROVIDER?: string;
  NIN_PROVIDER?: string;
  PAYOUT_PROVIDER?: string;
  LOGISTICS_PROVIDER?: string;
  AUTH_SESSION_SECRET?: string;
  HOMES_ACCESS_SANDBOX_SECRET?: string;
  HOMES_INSPECTION_SANDBOX_SECRET?: string;
  STAGING_ALLOWED_RECIPIENT_PHONES?: string[];
  STAGING_OPEN_ACCESS_ENABLED?: boolean;
  STAGING_SAVED_REQUESTS_ENABLED?: boolean;
  STAGING_NATIVE_PLANNER_ENABLED?: boolean;
  STAGING_PRIVATE_TURNS_ENABLED?: boolean;
  STAGING_PRIVATE_HOMES_ROUTE?: string;
  STAGING_REMINDER_ZERO_CHARGE?: string;
  STAGING_PROPERTY_ALERT_ZERO_CHARGE?: string;
  STAGING_PRICE_DROP_ZERO_CHARGE?: string;
  /** Owner sign-in, review and item pages on staging. */
  STAGING_PERSONAL_ITEMS_ENABLED?: boolean;
  /** Staging only: the one account that may review personal items without being a super admin. */
  STAGING_PERSONAL_REVIEWER_USER_ID?: string;
  /** Staging only: the one account that may approve the one-time paid reminder test from its own session. */
  STAGING_REMINDER_TEST_OWNER_USER_ID?: string;
  /** Staging only: the exact kobo the operator expects that approval to hold. Any other price is refused. */
  STAGING_REMINDER_TEST_CAP_KOBO?: string;
  /** An approved WhatsApp authentication template, as name:language. */
  STAGING_OWNER_AUTH_TEMPLATE?: string;
  STAGING_ACKNOWLEDGED_SHARED_WABA_ID?: string;
  PRODUCTION_FORBIDDEN_WABA_IDS?: string[];
  PRODUCTION_FORBIDDEN_PHONE_NUMBER_IDS?: string[];
  PRODUCTION_FORBIDDEN_HOSTS?: string[];
  PRODUCTION_FORBIDDEN_DB_HOSTS?: string[];
  PRODUCTION_FORBIDDEN_STORAGE_BUCKETS?: string[];
  TRUSTED_PROXY_HOPS?: number;
  AUTH_OTP_PEPPER?: string;
  META_APP_ID?: string;
  META_APP_SECRET?: string;
  META_BUSINESS_ID?: string;
  META_GRAPH_API_VERSION?: string;
  META_WHATSAPP_ACCESS_TOKEN?: string;
  META_WHATSAPP_BUSINESS_ACCOUNT_ID?: string;
  META_WHATSAPP_PHONE_NUMBER_ID?: string;
  META_WHATSAPP_DISPLAY_PHONE_NUMBER?: string;
  WHATSAPP_NUMBER_ROUTES?: string;
  NEO_WHATSAPP_REGISTRATION?: string;
  WHATSAPP_ROUTE_ACCESS_TOKENS?: string;
  META_WHATSAPP_TEST_RECIPIENT_PHONE?: string;
  META_WHATSAPP_WEBHOOK_VERIFY_TOKEN?: string;
  META_COMMERCE_CATALOG_ID?: string;
  META_EMBEDDED_SIGNUP_CONFIG_ID?: string;
  META_WHATSAPP_ADDRESS_FLOW_ID?: string;
  META_WHATSAPP_PAYMENT_FLOW_ID?: string;
  META_WHATSAPP_VERIFICATION_FLOW_ID?: string;
  META_WHATSAPP_BUYER_CHECKOUT_FLOW_ID?: string;
  META_WHATSAPP_FLOW_PRIVATE_KEY?: string;
  META_WHATSAPP_FLOW_PRIVATE_KEY_PASSPHRASE?: string;
  DOJAH_APP_ID?: string;
  DOJAH_PRIVATE_KEY?: string;
  DOJAH_API_BASE_URL?: string;
  PAYSTACK_SECRET_KEY?: string;
  PAYSTACK_WEBHOOK_SECRET?: string;
  FLUTTERWAVE_SECRET_KEY?: string;
  FLUTTERWAVE_WEBHOOK_SECRET?: string;
  SENDBOX_API_KEY?: string;
  SENDBOX_WEBHOOK_SECRET?: string;
  SENDBOX_API_BASE_URL?: string;
  KWIK_CLIENT_ID?: string;
  KWIK_CLIENT_SECRET?: string;
  KWIK_WEBHOOK_SECRET?: string;
  KWIK_API_BASE_URL?: string;
  MINIO_ENDPOINT?: string;
  MINIO_ACCESS_KEY?: string;
  MINIO_SECRET_KEY?: string;
  MINIO_BUCKET?: string;
  MINIO_REGION?: string;
  PRIVATE_UPLOAD_DIR?: string;
  AI_DRAFT_PROVIDER?: string;
  AI_DRAFT_API_KEY?: string;
  AI_DRAFT_BASE_URL?: string;
  AI_DRAFT_MODEL?: string;
  NEO_MODEL_BUDGET?: string;
  OPENAI_API_KEY?: string;
  DEEPSEEK_API_KEY?: string;
};

type EnvSource = Record<string, string | undefined>;

const APP_ENVS = new Set<AppEnv>(["local", "test", "staging", "production"]);
const BOOLEAN_FIELDS = [
  "MOCK_WHATSAPP_PROVIDER",
  "MOCK_PAYMENT_PROVIDER",
  "MOCK_LOGISTICS_PROVIDER",
  "MOCK_AI_PROVIDER",
  "MOCK_IDENTITY_PROVIDER",
  "MOCK_NIN_PROVIDER",
  "MOCK_UPLOAD_PROVIDER",
] as const;

type BooleanField = (typeof BOOLEAN_FIELDS)[number];

const ISOLATION_LIST_FIELDS = [
  "STAGING_ALLOWED_RECIPIENT_PHONES",
  "PRODUCTION_FORBIDDEN_WABA_IDS",
  "PRODUCTION_FORBIDDEN_PHONE_NUMBER_IDS",
  "PRODUCTION_FORBIDDEN_HOSTS",
  "PRODUCTION_FORBIDDEN_DB_HOSTS",
  "PRODUCTION_FORBIDDEN_STORAGE_BUCKETS",
] as const;

const OPTIONAL_STRING_FIELDS = [
  "HOMES_ACCESS_SANDBOX_SECRET",
  "HOMES_INSPECTION_SANDBOX_SECRET",
  "STAGING_ACKNOWLEDGED_SHARED_WABA_ID",
  "STAGING_PRIVATE_HOMES_ROUTE",
  "STAGING_REMINDER_ZERO_CHARGE",
  "STAGING_PROPERTY_ALERT_ZERO_CHARGE",
  "STAGING_PRICE_DROP_ZERO_CHARGE",
  "STAGING_OWNER_AUTH_TEMPLATE",
  "STAGING_PERSONAL_REVIEWER_USER_ID",
  "STAGING_REMINDER_TEST_OWNER_USER_ID",
  "STAGING_REMINDER_TEST_CAP_KOBO",
  "NEO_DOCUMENT_SCANNER_PATH",
  "NEO_PUBLIC_REGISTRATION_COPY",
  "UPLOAD_PROVIDER",
  "APPLICATION_RELEASE",
  "APPLICATION_COMMIT",
  "APPLICATION_IMAGE_DIGEST",
  "AUTH_SESSION_SECRET",
  "AUTH_OTP_PEPPER",
  "PAYMENT_PROVIDER",
  "IDENTITY_PROVIDER",
  "NIN_PROVIDER",
  "PAYOUT_PROVIDER",
  "LOGISTICS_PROVIDER",
  "PROVIDER_CERTIFICATION_ENVIRONMENT",
  "META_CREDENTIAL_VERSION",
  "PAYMENT_CREDENTIAL_VERSION",
  "LOGISTICS_CREDENTIAL_VERSION",
  "UPLOAD_CREDENTIAL_VERSION",
  "PAYOUT_CREDENTIAL_VERSION",
  "IDENTITY_CREDENTIAL_VERSION",
  "CLOSED_BETA_INVITE_TOKEN",
  "PUBLIC_WHATSAPP_PHONE_NUMBER",
  "NEO_WHATSAPP_PHONE_NUMBER",
  "META_APP_ID",
  "META_APP_SECRET",
  "META_BUSINESS_ID",
  "META_GRAPH_API_VERSION",
  "META_WHATSAPP_ACCESS_TOKEN",
  "META_WHATSAPP_BUSINESS_ACCOUNT_ID",
  "META_WHATSAPP_PHONE_NUMBER_ID",
  "META_WHATSAPP_DISPLAY_PHONE_NUMBER",
  "WHATSAPP_NUMBER_ROUTES",
  "NEO_WHATSAPP_REGISTRATION",
  "WHATSAPP_ROUTE_ACCESS_TOKENS",
  "META_WHATSAPP_TEST_RECIPIENT_PHONE",
  "META_WHATSAPP_WEBHOOK_VERIFY_TOKEN",
  "META_COMMERCE_CATALOG_ID",
  "META_EMBEDDED_SIGNUP_CONFIG_ID",
  "META_WHATSAPP_ADDRESS_FLOW_ID",
  "META_WHATSAPP_PAYMENT_FLOW_ID",
  "META_WHATSAPP_VERIFICATION_FLOW_ID",
  "META_WHATSAPP_BUYER_CHECKOUT_FLOW_ID",
  "META_WHATSAPP_FLOW_PRIVATE_KEY",
  "META_WHATSAPP_FLOW_PRIVATE_KEY_PASSPHRASE",
  "DOJAH_APP_ID",
  "DOJAH_PRIVATE_KEY",
  "PAYSTACK_SECRET_KEY",
  "PAYSTACK_WEBHOOK_SECRET",
  "FLUTTERWAVE_SECRET_KEY",
  "FLUTTERWAVE_WEBHOOK_SECRET",
  "SENDBOX_API_KEY",
  "SENDBOX_WEBHOOK_SECRET",
  "KWIK_CLIENT_ID",
  "KWIK_CLIENT_SECRET",
  "KWIK_WEBHOOK_SECRET",
  "MINIO_ACCESS_KEY",
  "MINIO_SECRET_KEY",
  "MINIO_BUCKET",
  "MINIO_REGION",
  "PRIVATE_UPLOAD_DIR",
  "AI_DRAFT_PROVIDER",
  "AI_DRAFT_API_KEY",
  "AI_DRAFT_MODEL",
  "NEO_MODEL_BUDGET",
  "OPENAI_API_KEY",
  "DEEPSEEK_API_KEY",
] as const;

const OPTIONAL_URL_FIELDS = [
  "PUBLIC_SITE_URL",
  "API_URL",
  "DOCS_URL",
  "NEO_PARENT_SITE_URL",
  "NEO_COMMERCE_SITE_URL",
  "NEO_HOMES_SITE_URL",
  "NEO_LEGACY_COMMERCE_SITE_URL",
  "POSTGRES_DATABASE_URL",
  "AI_DRAFT_BASE_URL",
  "MINIO_ENDPOINT",
  "SENDBOX_API_BASE_URL",
  "KWIK_API_BASE_URL",
  "DOJAH_API_BASE_URL",
] as const;

export const LIVE_INTEGRATION_SECRET_FIELDS = [
  "META_APP_SECRET",
  "META_WHATSAPP_ACCESS_TOKEN",
  "META_WHATSAPP_BUSINESS_ACCOUNT_ID",
  "META_WHATSAPP_PHONE_NUMBER_ID",
  "META_WHATSAPP_WEBHOOK_VERIFY_TOKEN",
  "OPENAI_API_KEY",
  "DOJAH_PRIVATE_KEY",
] as const;

type OptionalStringField = (typeof OPTIONAL_STRING_FIELDS)[number];
type OptionalUrlField = (typeof OPTIONAL_URL_FIELDS)[number];
export type LiveIntegrationSecretField = (typeof LIVE_INTEGRATION_SECRET_FIELDS)[number];

export class EnvError extends Error {
  constructor(readonly issues: string[]) {
    super(`Invalid environment:\n- ${issues.join("\n- ")}`);
    this.name = "EnvError";
  }
}

export function readEnv(source: EnvSource = envSourceFromDotEnv()): RuntimeEnv {
  const issues: string[] = [];
  const appEnv = readAppEnv(source.APP_ENV, issues);
  if (appEnv !== "staging" && hasStagingEnvironmentMarkers(source)) {
    issues.push("APP_ENV must be explicitly set to staging when staging settings are present.");
  }
  const appUrl = readUrl(source.APP_URL, appEnv, issues);
  const mockFlags = readMockFlags(source, appEnv, issues);
  const runLiveIntegrationTests = readBoolean(source.RUN_LIVE_INTEGRATION_TESTS, false, "RUN_LIVE_INTEGRATION_TESTS", issues);
  const automatedCommerceWritesEnabled = readBoolean(
    source.AUTOMATED_COMMERCE_WRITES_ENABLED,
    !isRemoteDeployedEnv(appEnv),
    "AUTOMATED_COMMERCE_WRITES_ENABLED",
    issues,
  );
  const commerceWhatsAppEnabled = readBoolean(
    source.COMMERCE_WHATSAPP_ENABLED,
    true,
    "COMMERCE_WHATSAPP_ENABLED",
    issues,
  );
  const webLookupEnabled = readBoolean(
    source.WEB_LOOKUP_ENABLED,
    false,
    "WEB_LOOKUP_ENABLED",
    issues,
  );
  const assistantToolsEnabled = readBoolean(
    source.ASSISTANT_TOOLS_ENABLED,
    false,
    "ASSISTANT_TOOLS_ENABLED",
    issues,
  );
  const webSearchDailyLimit = Number(source.WEB_SEARCH_DAILY_LIMIT_PER_PERSON?.trim() || 20);
  if (!Number.isSafeInteger(webSearchDailyLimit) || webSearchDailyLimit < 1) {
    issues.push("WEB_SEARCH_DAILY_LIMIT_PER_PERSON must be a whole number above zero.");
  }
  const searxngUrl = source.SEARXNG_URL?.trim() || undefined;
  if (searxngUrl && !/^https?:$/.test(URL.parse(searxngUrl)?.protocol ?? "")) {
    issues.push("SEARXNG_URL must be an http or https address.");
  }
  const closedBetaProviderWritesEnabled = readBoolean(
    source.CLOSED_BETA_PROVIDER_WRITES_ENABLED,
    false,
    "CLOSED_BETA_PROVIDER_WRITES_ENABLED",
    issues,
  );
  const stagingOpenAccessEnabled = readBoolean(source.STAGING_OPEN_ACCESS_ENABLED, false, "STAGING_OPEN_ACCESS_ENABLED", issues);
  const stagingPersonalItemsEnabled = readBoolean(source.STAGING_PERSONAL_ITEMS_ENABLED, false, "STAGING_PERSONAL_ITEMS_ENABLED", issues);
  const commerceOpenBetaEnabled = readBoolean(source.COMMERCE_OPEN_BETA_ENABLED, false, "COMMERCE_OPEN_BETA_ENABLED", issues);
  const closedBetaPhoneNumbers = readClosedBetaPhoneNumbers(source.CLOSED_BETA_PHONE_NUMBERS, issues);
  const closedBetaSandboxLogisticsEnabled = readBoolean(source.CLOSED_BETA_SANDBOX_LOGISTICS_ENABLED, false, "CLOSED_BETA_SANDBOX_LOGISTICS_ENABLED", issues);
  const closedBetaSandboxPayoutsEnabled = readBoolean(source.CLOSED_BETA_SANDBOX_PAYOUTS_ENABLED, false, "CLOSED_BETA_SANDBOX_PAYOUTS_ENABLED", issues);
  const payoutTransfersEnabled = readBoolean(source.PAYOUT_TRANSFERS_ENABLED, false, "PAYOUT_TRANSFERS_ENABLED", issues);
  const closedBetaRealMoneyEnabled = readBoolean(source.CLOSED_BETA_REAL_MONEY_ENABLED, false, "CLOSED_BETA_REAL_MONEY_ENABLED", issues);
  const paymentRefundsEnabled = readBoolean(source.PAYMENT_REFUNDS_ENABLED, false, "PAYMENT_REFUNDS_ENABLED", issues);
  const assistantDialoguePolicyEnabled = readBoolean(source.ASSISTANT_DIALOGUE_POLICY_ENABLED, true, "ASSISTANT_DIALOGUE_POLICY_ENABLED", issues);
  const assistantGroundedResponseEnabled = readBoolean(source.ASSISTANT_GROUNDED_RESPONSE_ENABLED, false, "ASSISTANT_GROUNDED_RESPONSE_ENABLED", issues);
  const whatsappBuyerCheckoutFlowEnabled = readBoolean(source.WHATSAPP_BUYER_CHECKOUT_FLOW_ENABLED, false, "WHATSAPP_BUYER_CHECKOUT_FLOW_ENABLED", issues);
  const sellerCatalogImportEnabled = readBoolean(source.SELLER_CATALOG_IMPORT_ENABLED, false, "SELLER_CATALOG_IMPORT_ENABLED", issues);
  const commerceExternalSupplyRoutingEnabled = readBoolean(source.COMMERCE_EXTERNAL_SUPPLY_ROUTING_ENABLED, false, "COMMERCE_EXTERNAL_SUPPLY_ROUTING_ENABLED", issues);
  const commerceExternalSupplyComparisonEnabled = readBoolean(source.COMMERCE_EXTERNAL_SUPPLY_COMPARISON_ENABLED, false, "COMMERCE_EXTERNAL_SUPPLY_COMPARISON_ENABLED", issues);
  const homesEnabled = readBoolean(source.HOMES_ENABLED, false, "HOMES_ENABLED", issues);
  const homesSupplyEnabled = readBoolean(source.HOMES_SUPPLY_ENABLED, false, "HOMES_SUPPLY_ENABLED", issues);
  const homesDemandEnabled = readBoolean(source.HOMES_DEMAND_ENABLED, false, "HOMES_DEMAND_ENABLED", issues);
  const homesMatchingEnabled = readBoolean(source.HOMES_MATCHING_ENABLED, false, "HOMES_MATCHING_ENABLED", issues);
  const homesUrgencyAccessEnabled = readBoolean(source.HOMES_URGENCY_ACCESS_ENABLED, false, "HOMES_URGENCY_ACCESS_ENABLED", issues);
  const homesClosedBetaEnabled = readBoolean(source.HOMES_CLOSED_BETA_ENABLED, false, "HOMES_CLOSED_BETA_ENABLED", issues);
  const homesOpenBetaEnabled = readBoolean(source.HOMES_OPEN_BETA_ENABLED, false, "HOMES_OPEN_BETA_ENABLED", issues);
  const homesClosedBetaPhoneNumbers = readClosedBetaPhoneNumbers(source.HOMES_CLOSED_BETA_PHONE_NUMBERS, issues, "HOMES_CLOSED_BETA_PHONE_NUMBERS");
  const whatsappFlowImageAllowedHosts = readAllowedHostnames(source.WHATSAPP_FLOW_IMAGE_ALLOWED_HOSTS, "WHATSAPP_FLOW_IMAGE_ALLOWED_HOSTS", issues);
  const retentionSellerAttentionEnabled = readBoolean(source.RETENTION_SELLER_ATTENTION_ENABLED, false, "RETENTION_SELLER_ATTENTION_ENABLED", issues);
  const retentionPostPurchaseEnabled = readBoolean(source.RETENTION_POST_PURCHASE_ENABLED, false, "RETENTION_POST_PURCHASE_ENABLED", issues);
  const retentionReorderEnabled = readBoolean(source.RETENTION_REORDER_ENABLED, false, "RETENTION_REORDER_ENABLED", issues);
  const retentionSavedIntentsEnabled = readBoolean(source.RETENTION_SAVED_INTENTS_ENABLED, false, "RETENTION_SAVED_INTENTS_ENABLED", issues);
  const retentionAlertsEnabled = readBoolean(source.RETENTION_ALERTS_ENABLED, false, "RETENTION_ALERTS_ENABLED", issues);
  const retentionPersonalizationEnabled = readBoolean(source.RETENTION_PERSONALIZATION_ENABLED, false, "RETENTION_PERSONALIZATION_ENABLED", issues);
  const privacyFulfilmentV2Enforced = readBoolean(source.PRIVACY_FULFILMENT_V2_ENFORCED, true, "PRIVACY_FULFILMENT_V2_ENFORCED", issues);
  const privacyFulfilmentExecutionEnabled = readBoolean(
    source.PRIVACY_FULFILMENT_EXECUTION_ENABLED,
    false,
    "PRIVACY_FULFILMENT_EXECUTION_ENABLED",
    issues,
  );
  if (!privacyFulfilmentV2Enforced) {
    issues.push("PRIVACY_FULFILMENT_V2_ENFORCED cannot be disabled; terminal privacy completion always requires proved postconditions.");
  }
  const processRole = readEnum(source.PROCESS_ROLE, "all", ["all", "web", "worker"] as const, "PROCESS_ROLE", issues);
  const workerLanes = Number(blankToUndefined(source.WORKER_LANES) ?? "1");
  if (!Number.isInteger(workerLanes) || workerLanes < 1 || workerLanes > 4) {
    issues.push("WORKER_LANES must be a whole number between 1 and 4.");
  }
  const neoTaskWakeProductionEnabled = readBoolean(source.NEO_TASK_WAKE_PRODUCTION_ENABLED, false, "NEO_TASK_WAKE_PRODUCTION_ENABLED", issues);
  const defaultDeliveryMode: ProviderDeliveryMode = isRemoteDeployedEnv(appEnv) ? "outbox" : "direct";
  const notificationDispatch = readBoolean(source.NEO_NOTIFICATION_DISPATCH_ENABLED, false, "NEO_NOTIFICATION_DISPATCH_ENABLED", issues);
  const maxTemplateAgeHours = Number(source.NEO_NOTIFICATION_TEMPLATE_MAX_AGE_HOURS ?? "24");
  if (!Number.isInteger(maxTemplateAgeHours) || maxTemplateAgeHours < 1 || maxTemplateAgeHours > 168) {
    issues.push("NEO_NOTIFICATION_TEMPLATE_MAX_AGE_HOURS must be between 1 and 168.");
  }
  const accountTimeZone = source.NEO_WHATSAPP_ACCOUNT_TIMEZONE?.trim() || undefined;
  if (accountTimeZone && !isTimezone(accountTimeZone)) issues.push("NEO_WHATSAPP_ACCOUNT_TIMEZONE must be an IANA time zone.");
  if (notificationDispatch && appEnv !== "local" && appEnv !== "test") {
    issues.push("NEO_NOTIFICATION_DISPATCH_ENABLED requires local or test mode until provider qualification.");
  }
  const whatsappDeliveryMode = readEnum(source.WHATSAPP_DELIVERY_MODE, defaultDeliveryMode, ["direct", "outbox"] as const, "WHATSAPP_DELIVERY_MODE", issues);
  const paymentDeliveryMode = readEnum(source.PAYMENT_DELIVERY_MODE, defaultDeliveryMode, ["direct", "outbox"] as const, "PAYMENT_DELIVERY_MODE", issues);
  const logisticsDeliveryMode = readEnum(source.LOGISTICS_DELIVERY_MODE, defaultDeliveryMode, ["direct", "outbox"] as const, "LOGISTICS_DELIVERY_MODE", issues);
  const databaseUrl = blankToUndefined(source.DATABASE_URL) ?? blankToUndefined(source.POSTGRES_DATABASE_URL);
  const proxyHops = blankToUndefined(source.TRUSTED_PROXY_HOPS);
  const trustedProxyHops = proxyHops === undefined ? 0 : Number(proxyHops);
  if (proxyHops !== undefined && (!/^\d+$/.test(proxyHops) || !Number.isSafeInteger(trustedProxyHops))) {
    issues.push("TRUSTED_PROXY_HOPS must be a non-negative integer.");
  }
  const optionalStrings = readOptionalStrings(source);
  if (optionalStrings.META_WHATSAPP_FLOW_PRIVATE_KEY) {
    optionalStrings.META_WHATSAPP_FLOW_PRIVATE_KEY = readFlowPrivateKey(optionalStrings.META_WHATSAPP_FLOW_PRIVATE_KEY, issues);
  }
  if (optionalStrings.META_WHATSAPP_DISPLAY_PHONE_NUMBER && !/^\+[1-9]\d{7,14}$/.test(optionalStrings.META_WHATSAPP_DISPLAY_PHONE_NUMBER)) {
    issues.push("META_WHATSAPP_DISPLAY_PHONE_NUMBER must be an E.164 phone number such as +2348012345678.");
  }
  if (optionalStrings.WHATSAPP_ROUTE_ACCESS_TOKENS) {
    validateRouteAccessTokenMap(optionalStrings.WHATSAPP_ROUTE_ACCESS_TOKENS, issues);
  }
  const optionalUrls = readOptionalUrls(source, issues);
  const env: RuntimeEnv = {
    APP_ENV: appEnv,
    APP_URL: appUrl,
    PUBLIC_SITE_URL: optionalUrls.PUBLIC_SITE_URL ?? appUrl,
    API_URL: optionalUrls.API_URL ?? appUrl,
    DOCS_URL: optionalUrls.DOCS_URL ?? appUrl,
    DATABASE_URL: databaseUrl,
    TRUSTED_PROXY_HOPS: trustedProxyHops,
    RUN_LIVE_INTEGRATION_TESTS: runLiveIntegrationTests,
    AUTOMATED_COMMERCE_WRITES_ENABLED: automatedCommerceWritesEnabled,
    COMMERCE_WHATSAPP_ENABLED: commerceWhatsAppEnabled,
    WEB_LOOKUP_ENABLED: webLookupEnabled,
    ASSISTANT_TOOLS_ENABLED: assistantToolsEnabled,
    SEARXNG_URL: searxngUrl,
    WEB_SEARCH_DAILY_LIMIT_PER_PERSON: webSearchDailyLimit,
    FIRECRAWL_API_KEY: source.FIRECRAWL_API_KEY?.trim() || undefined,
    CLOSED_BETA_PROVIDER_WRITES_ENABLED: closedBetaProviderWritesEnabled,
    STAGING_OPEN_ACCESS_ENABLED: stagingOpenAccessEnabled,
    STAGING_SAVED_REQUESTS_ENABLED: readBoolean(source.STAGING_SAVED_REQUESTS_ENABLED, false, "STAGING_SAVED_REQUESTS_ENABLED", issues),
    STAGING_NATIVE_PLANNER_ENABLED: readBoolean(source.STAGING_NATIVE_PLANNER_ENABLED, false, "STAGING_NATIVE_PLANNER_ENABLED", issues),
    STAGING_PRIVATE_TURNS_ENABLED: readBoolean(source.STAGING_PRIVATE_TURNS_ENABLED, false, "STAGING_PRIVATE_TURNS_ENABLED", issues),
    STAGING_PERSONAL_ITEMS_ENABLED: stagingPersonalItemsEnabled,
    COMMERCE_OPEN_BETA_ENABLED: commerceOpenBetaEnabled,
    CLOSED_BETA_PHONE_NUMBERS: closedBetaPhoneNumbers,
    CLOSED_BETA_SANDBOX_LOGISTICS_ENABLED: closedBetaSandboxLogisticsEnabled,
    CLOSED_BETA_SANDBOX_PAYOUTS_ENABLED: closedBetaSandboxPayoutsEnabled,
    PAYOUT_TRANSFERS_ENABLED: payoutTransfersEnabled,
    CLOSED_BETA_REAL_MONEY_ENABLED: closedBetaRealMoneyEnabled,
    PAYMENT_REFUNDS_ENABLED: paymentRefundsEnabled,
    ASSISTANT_DIALOGUE_POLICY_ENABLED: assistantDialoguePolicyEnabled,
    ASSISTANT_GROUNDED_RESPONSE_ENABLED: assistantGroundedResponseEnabled,
    WHATSAPP_BUYER_CHECKOUT_FLOW_ENABLED: whatsappBuyerCheckoutFlowEnabled,
    SELLER_CATALOG_IMPORT_ENABLED: sellerCatalogImportEnabled,
    COMMERCE_EXTERNAL_SUPPLY_ROUTING_ENABLED: commerceExternalSupplyRoutingEnabled,
    COMMERCE_EXTERNAL_SUPPLY_COMPARISON_ENABLED: commerceExternalSupplyComparisonEnabled,
    HOMES_ENABLED: homesEnabled,
    HOMES_SUPPLY_ENABLED: homesSupplyEnabled,
    HOMES_DEMAND_ENABLED: homesDemandEnabled,
    HOMES_MATCHING_ENABLED: homesMatchingEnabled,
    HOMES_URGENCY_ACCESS_ENABLED: homesUrgencyAccessEnabled,
    HOMES_CLOSED_BETA_ENABLED: homesClosedBetaEnabled,
    HOMES_OPEN_BETA_ENABLED: homesOpenBetaEnabled,
    HOMES_CLOSED_BETA_PHONE_NUMBERS: homesClosedBetaPhoneNumbers,
    WHATSAPP_FLOW_IMAGE_ALLOWED_HOSTS: whatsappFlowImageAllowedHosts,
    RETENTION_SELLER_ATTENTION_ENABLED: retentionSellerAttentionEnabled,
    RETENTION_POST_PURCHASE_ENABLED: retentionPostPurchaseEnabled,
    RETENTION_REORDER_ENABLED: retentionReorderEnabled,
    RETENTION_SAVED_INTENTS_ENABLED: retentionSavedIntentsEnabled,
    RETENTION_ALERTS_ENABLED: retentionAlertsEnabled,
    RETENTION_PERSONALIZATION_ENABLED: retentionPersonalizationEnabled,
    PRIVACY_FULFILMENT_V2_ENFORCED: privacyFulfilmentV2Enforced,
    PRIVACY_FULFILMENT_EXECUTION_ENABLED: privacyFulfilmentExecutionEnabled,
    PROCESS_ROLE: processRole,
    WORKER_LANES: workerLanes,
    NEO_TASK_WAKE_PRODUCTION_ENABLED: neoTaskWakeProductionEnabled,
    NEO_NOTIFICATION_DISPATCH_ENABLED: notificationDispatch,
    NEO_NOTIFICATION_TEMPLATE_MAX_AGE_HOURS: maxTemplateAgeHours,
    NEO_WHATSAPP_ACCOUNT_TIMEZONE: accountTimeZone,
    WHATSAPP_DELIVERY_MODE: whatsappDeliveryMode,
    PAYMENT_DELIVERY_MODE: paymentDeliveryMode,
    LOGISTICS_DELIVERY_MODE: logisticsDeliveryMode,
    ...Object.fromEntries(ISOLATION_LIST_FIELDS.flatMap((field) => source[field] === undefined
      ? [] : [[field, source[field].split(",").map((part) => part.trim()).filter(Boolean)]])),
    ...mockFlags,
    MOCK_PAYMENT_PROVIDER_EXPLICIT: Boolean(blankToUndefined(source.MOCK_PAYMENT_PROVIDER)) && mockFlags.MOCK_PAYMENT_PROVIDER,
    ...optionalStrings,
    ...optionalUrls,
  };

  if (!databaseUrl) {
    issues.push("DATABASE_URL is required and must point to Postgres.");
  }

  if (databaseUrl && !isSupportedRuntimeDatabaseUrl(databaseUrl)) {
    issues.push("DATABASE_URL must use postgres:// or postgresql://; SQLite is accepted only by the historical migration-source importer.");
  }

  if (isRemoteDeployedEnv(appEnv) && (env.AUTH_SESSION_SECRET?.length ?? 0) < 32) {
    issues.push(`AUTH_SESSION_SECRET must be at least 32 characters when APP_ENV=${appEnv}.`);
  }

  if (env.META_WHATSAPP_ADDRESS_FLOW_ID && !env.AUTH_SESSION_SECRET) {
    issues.push("META_WHATSAPP_ADDRESS_FLOW_ID requires AUTH_SESSION_SECRET so delivery-address Flow tokens are authenticated.");
  }

  if (env.META_WHATSAPP_PAYMENT_FLOW_ID && !env.AUTH_SESSION_SECRET) {
    issues.push("META_WHATSAPP_PAYMENT_FLOW_ID requires AUTH_SESSION_SECRET so payment-method Flow tokens are authenticated.");
  }
  if (env.META_WHATSAPP_VERIFICATION_FLOW_ID && !env.AUTH_SESSION_SECRET) {
    issues.push("META_WHATSAPP_VERIFICATION_FLOW_ID requires AUTH_SESSION_SECRET so seller-identity Flow tokens are authenticated.");
  }
  if (env.META_WHATSAPP_BUYER_CHECKOUT_FLOW_ID && !env.AUTH_SESSION_SECRET) {
    issues.push("META_WHATSAPP_BUYER_CHECKOUT_FLOW_ID requires AUTH_SESSION_SECRET so buyer-checkout Flow tokens are authenticated.");
  }
  if (env.WHATSAPP_BUYER_CHECKOUT_FLOW_ENABLED) {
    if (!env.META_WHATSAPP_BUYER_CHECKOUT_FLOW_ID) issues.push("WHATSAPP_BUYER_CHECKOUT_FLOW_ENABLED requires META_WHATSAPP_BUYER_CHECKOUT_FLOW_ID.");
    if (!env.META_WHATSAPP_FLOW_PRIVATE_KEY) issues.push("WHATSAPP_BUYER_CHECKOUT_FLOW_ENABLED requires META_WHATSAPP_FLOW_PRIVATE_KEY.");
    if (!env.META_APP_SECRET) issues.push("WHATSAPP_BUYER_CHECKOUT_FLOW_ENABLED requires META_APP_SECRET for endpoint signature verification.");
    if (!env.AUTH_SESSION_SECRET) issues.push("WHATSAPP_BUYER_CHECKOUT_FLOW_ENABLED requires AUTH_SESSION_SECRET.");
  }
  if (env.SELLER_CATALOG_IMPORT_ENABLED) {
    if (!env.META_APP_ID) issues.push("SELLER_CATALOG_IMPORT_ENABLED requires META_APP_ID.");
    if (!env.META_APP_SECRET) issues.push("SELLER_CATALOG_IMPORT_ENABLED requires META_APP_SECRET.");
    if (!env.META_EMBEDDED_SIGNUP_CONFIG_ID) issues.push("SELLER_CATALOG_IMPORT_ENABLED requires META_EMBEDDED_SIGNUP_CONFIG_ID.");
    if (!env.AUTH_SESSION_SECRET) issues.push("SELLER_CATALOG_IMPORT_ENABLED requires AUTH_SESSION_SECRET.");
  }
  if (env.COMMERCE_EXTERNAL_SUPPLY_COMPARISON_ENABLED && !env.COMMERCE_EXTERNAL_SUPPLY_ROUTING_ENABLED) {
    issues.push("COMMERCE_EXTERNAL_SUPPLY_COMPARISON_ENABLED requires COMMERCE_EXTERNAL_SUPPLY_ROUTING_ENABLED.");
  }

  validateHomesEnvironment(env, issues);

  if (env.NEO_WHATSAPP_PHONE_NUMBER && !/^\+?\d{8,15}$/.test(env.NEO_WHATSAPP_PHONE_NUMBER.replace(/[\s-]/g, ""))) {
    issues.push("NEO_WHATSAPP_PHONE_NUMBER must be an international phone number with 8 to 15 digits.");
  }
  if (isRemoteDeployedEnv(appEnv) && env.COMMERCE_OPEN_BETA_ENABLED && !env.PUBLIC_WHATSAPP_PHONE_NUMBER) {
    issues.push("COMMERCE_OPEN_BETA_ENABLED requires PUBLIC_WHATSAPP_PHONE_NUMBER so public testers reach the exact Commerce route.");
  }

  if (isRemoteDeployedEnv(appEnv) && env.AUTOMATED_COMMERCE_WRITES_ENABLED
    && [env.WHATSAPP_DELIVERY_MODE, env.PAYMENT_DELIVERY_MODE, env.LOGISTICS_DELIVERY_MODE].some((mode) => mode !== "outbox")) {
    issues.push("AUTOMATED_COMMERCE_WRITES_ENABLED requires outbox delivery for WhatsApp, payments, and logistics in production.");
  }

  if (isRemoteDeployedEnv(appEnv) && env.CLOSED_BETA_PROVIDER_WRITES_ENABLED) {
    if (!env.AUTOMATED_COMMERCE_WRITES_ENABLED) {
      issues.push("CLOSED_BETA_PROVIDER_WRITES_ENABLED requires AUTOMATED_COMMERCE_WRITES_ENABLED=true.");
    }
    const linkEnrollmentConfigured = Boolean(env.CLOSED_BETA_INVITE_TOKEN && env.PUBLIC_WHATSAPP_PHONE_NUMBER);
    if (!(appEnv === "staging" && stagingOpenAccessEnabled) && !env.CLOSED_BETA_PHONE_NUMBERS?.length && !linkEnrollmentConfigured) {
      issues.push("CLOSED_BETA_PROVIDER_WRITES_ENABLED requires a canonical CLOSED_BETA_PHONE_NUMBERS entry or both CLOSED_BETA_INVITE_TOKEN and PUBLIC_WHATSAPP_PHONE_NUMBER.");
    }
    if (env.CLOSED_BETA_INVITE_TOKEN && !/^[A-Za-z0-9_-]{24,128}$/.test(env.CLOSED_BETA_INVITE_TOKEN)) {
      issues.push("CLOSED_BETA_INVITE_TOKEN must be a 24-128 character URL-safe secret.");
    }
    if (env.PUBLIC_WHATSAPP_PHONE_NUMBER && !/^\+234[789]\d{9}$/.test(env.PUBLIC_WHATSAPP_PHONE_NUMBER)) {
      issues.push("PUBLIC_WHATSAPP_PHONE_NUMBER must be Neo's canonical Nigerian WhatsApp number, such as +2348012345678.");
    }
    if (env.CLOSED_BETA_INVITE_TOKEN && !env.PUBLIC_WHATSAPP_PHONE_NUMBER) {
      issues.push("CLOSED_BETA_INVITE_TOKEN requires PUBLIC_WHATSAPP_PHONE_NUMBER.");
    }
    if ((env.PAYMENT_PROVIDER ?? "paystack") !== "paystack") {
      issues.push("CLOSED_BETA_PROVIDER_WRITES_ENABLED requires PAYMENT_PROVIDER=paystack.");
    } else if (env.CLOSED_BETA_REAL_MONEY_ENABLED ? !env.PAYSTACK_SECRET_KEY?.startsWith("sk_live_") : !env.PAYSTACK_SECRET_KEY?.startsWith("sk_test_")) {
      issues.push(env.CLOSED_BETA_REAL_MONEY_ENABLED
        ? "CLOSED_BETA_REAL_MONEY_ENABLED requires a Paystack live secret key."
        : "Closed beta requires a Paystack test key unless CLOSED_BETA_REAL_MONEY_ENABLED=true.");
    }
    if (env.CLOSED_BETA_SANDBOX_LOGISTICS_ENABLED && env.LOGISTICS_PROVIDER !== "manual") {
      issues.push("CLOSED_BETA_SANDBOX_LOGISTICS_ENABLED requires LOGISTICS_PROVIDER=manual so a real courier cannot be contacted accidentally.");
    }
    if (env.CLOSED_BETA_REAL_MONEY_ENABLED && (env.CLOSED_BETA_SANDBOX_LOGISTICS_ENABLED || env.CLOSED_BETA_SANDBOX_PAYOUTS_ENABLED)) {
      issues.push("Real-money beta cannot enable sandbox logistics or sandbox payouts.");
    }
    if (env.PAYOUT_TRANSFERS_ENABLED && !env.CLOSED_BETA_REAL_MONEY_ENABLED && !env.CLOSED_BETA_SANDBOX_PAYOUTS_ENABLED) {
      issues.push("Closed-beta payout transfers require either CLOSED_BETA_REAL_MONEY_ENABLED=true or CLOSED_BETA_SANDBOX_PAYOUTS_ENABLED=true.");
    }
  }

  if (isRemoteDeployedEnv(appEnv) && env.PAYOUT_TRANSFERS_ENABLED
    && !(env.CLOSED_BETA_PROVIDER_WRITES_ENABLED && (env.CLOSED_BETA_SANDBOX_PAYOUTS_ENABLED || env.CLOSED_BETA_REAL_MONEY_ENABLED))) {
    issues.push("PAYOUT_TRANSFERS_ENABLED requires the closed-beta provider boundary and an explicit sandbox or real-money mode.");
  }
  if (isProductionEnv(appEnv) && env.PAYOUT_TRANSFERS_ENABLED && env.CLOSED_BETA_REAL_MONEY_ENABLED
    && ((env.PAYOUT_PROVIDER ?? "paystack") !== "paystack" || !env.PAYSTACK_SECRET_KEY?.startsWith("sk_live_"))) {
    issues.push("Real payout transfers require PAYOUT_PROVIDER=paystack and a Paystack live secret key.");
  }
  if (isRemoteDeployedEnv(appEnv) && (env.CLOSED_BETA_SANDBOX_LOGISTICS_ENABLED || env.CLOSED_BETA_SANDBOX_PAYOUTS_ENABLED)
    && !env.CLOSED_BETA_PROVIDER_WRITES_ENABLED) {
    issues.push("Closed-beta sandbox providers require CLOSED_BETA_PROVIDER_WRITES_ENABLED=true.");
  }
  if (isRemoteDeployedEnv(appEnv) && !env.PROVIDER_CERTIFICATION_ENVIRONMENT) {
    issues.push("PROVIDER_CERTIFICATION_ENVIRONMENT is required in production so live evidence is scoped to the deployed environment.");
  }
  if (env.PROVIDER_CERTIFICATION_ENVIRONMENT && !/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(env.PROVIDER_CERTIFICATION_ENVIRONMENT)) {
    issues.push("PROVIDER_CERTIFICATION_ENVIRONMENT must be a non-secret deployment label.");
  }
  if (env.APPLICATION_RELEASE && (!/^[A-Za-z0-9][A-Za-z0-9@._:/+-]*$/.test(env.APPLICATION_RELEASE) || env.APPLICATION_RELEASE.length > 120)) {
    issues.push("APPLICATION_RELEASE must be a non-secret immutable build or commit label.");
  }
  if (env.APPLICATION_COMMIT && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(env.APPLICATION_COMMIT)) {
    issues.push("APPLICATION_COMMIT must be a full lowercase 40- or 64-character commit hash.");
  }
  if (env.APPLICATION_IMAGE_DIGEST && !/^sha256:[a-f0-9]{64}$/.test(env.APPLICATION_IMAGE_DIGEST)) {
    issues.push("APPLICATION_IMAGE_DIGEST must be an immutable lowercase sha256 container-image digest.");
  }

  if (!env.MOCK_WHATSAPP_PROVIDER) {
    for (const field of META_WHATSAPP_SECRET_FIELDS) {
      if (!env[field]) {
        issues.push(`MOCK_WHATSAPP_PROVIDER=false requires ${field}.`);
      }
    }
  }

  if (!env.MOCK_PAYMENT_PROVIDER) {
    const paymentProvider = env.PAYMENT_PROVIDER ?? "paystack";

    if (paymentProvider === "paystack") {
      if (!env.PAYSTACK_SECRET_KEY) issues.push("PAYMENT_PROVIDER=paystack requires PAYSTACK_SECRET_KEY.");
    } else if (paymentProvider === "flutterwave") {
      if (!env.FLUTTERWAVE_SECRET_KEY) issues.push("PAYMENT_PROVIDER=flutterwave requires FLUTTERWAVE_SECRET_KEY.");
      if (!env.FLUTTERWAVE_WEBHOOK_SECRET) issues.push("PAYMENT_PROVIDER=flutterwave requires FLUTTERWAVE_WEBHOOK_SECRET.");
    } else {
      issues.push(`PAYMENT_PROVIDER must be paystack or flutterwave.`);
    }
  }

  if (!env.MOCK_IDENTITY_PROVIDER) {
    if ((env.IDENTITY_PROVIDER ?? "paystack") !== "paystack") {
      issues.push(`IDENTITY_PROVIDER must be paystack.`);
    } else if (!env.PAYSTACK_SECRET_KEY) {
      issues.push("MOCK_IDENTITY_PROVIDER=false requires PAYSTACK_SECRET_KEY.");
    }
  }

  if (!env.MOCK_NIN_PROVIDER) {
    const ninProvider = env.NIN_PROVIDER ?? "dojah";
    if (ninProvider === "disabled") {
      if (env.META_WHATSAPP_VERIFICATION_FLOW_ID) {
        issues.push("NIN_PROVIDER=disabled cannot expose META_WHATSAPP_VERIFICATION_FLOW_ID.");
      }
    } else if (ninProvider === "dojah") {
      if (!env.DOJAH_APP_ID) issues.push("NIN_PROVIDER=dojah requires DOJAH_APP_ID.");
      if (!env.DOJAH_PRIVATE_KEY) issues.push("NIN_PROVIDER=dojah requires DOJAH_PRIVATE_KEY.");
    } else {
      issues.push(`NIN_PROVIDER must be dojah or disabled.`);
    }
  }

  if (!env.MOCK_LOGISTICS_PROVIDER) {
    const logisticsProvider = env.LOGISTICS_PROVIDER ?? "kwik";
    if (logisticsProvider === "kwik") {
      for (const field of KWIK_SECRET_FIELDS) {
        if (!env[field]) issues.push(`LOGISTICS_PROVIDER=kwik requires ${field}.`);
      }
    } else if (logisticsProvider === "sendbox") {
      for (const field of SENDBOX_SECRET_FIELDS) {
        if (!env[field]) issues.push(`LOGISTICS_PROVIDER=sendbox requires ${field}.`);
      }
    } else if (logisticsProvider === "manual") {
      // Production-safe disabled boundary: no automated quote or booking calls.
    } else {
      issues.push(`LOGISTICS_PROVIDER must be kwik, sendbox, or manual.`);
    }
  }

  if (!env.MOCK_AI_PROVIDER) {
    const aiProvider = env.AI_DRAFT_PROVIDER ?? "openai";

    if (aiProvider === "openai" && !(env.OPENAI_API_KEY || env.AI_DRAFT_API_KEY || env.DEEPSEEK_API_KEY)) {
      issues.push("AI_DRAFT_PROVIDER=openai requires OPENAI_API_KEY, AI_DRAFT_API_KEY or DEEPSEEK_API_KEY.");
    } else if (aiProvider !== "openai") {
      issues.push(`AI_DRAFT_PROVIDER must be openai.`);
    }
  }

  if (env.UPLOAD_PROVIDER !== undefined && env.UPLOAD_PROVIDER !== "minio" && env.UPLOAD_PROVIDER !== "local") {
    issues.push(`UPLOAD_PROVIDER must be minio or local.`);
  }
  if (!env.MOCK_UPLOAD_PROVIDER && (env.UPLOAD_PROVIDER ?? "minio") !== "local") {
    for (const field of MINIO_SECRET_FIELDS) {
      if (!env[field]) {
        issues.push(`MOCK_UPLOAD_PROVIDER=false requires ${field}.`);
      }
    }
  }

  if (isProductionEnv(appEnv)) {
    requireCredentialVersion(env.META_CREDENTIAL_VERSION, "META_CREDENTIAL_VERSION", issues);
    requireCredentialVersion(env.PAYMENT_CREDENTIAL_VERSION, "PAYMENT_CREDENTIAL_VERSION", issues);
    if ((env.LOGISTICS_PROVIDER ?? "kwik") !== "manual") {
      requireCredentialVersion(env.LOGISTICS_CREDENTIAL_VERSION, "LOGISTICS_CREDENTIAL_VERSION", issues);
    }
    requireCredentialVersion(env.UPLOAD_CREDENTIAL_VERSION, "UPLOAD_CREDENTIAL_VERSION", issues);
    if ((env.NIN_PROVIDER ?? "dojah") !== "disabled") {
      requireCredentialVersion(env.IDENTITY_CREDENTIAL_VERSION, "IDENTITY_CREDENTIAL_VERSION", issues);
    }
    if (env.PAYOUT_TRANSFERS_ENABLED) requireCredentialVersion(env.PAYOUT_CREDENTIAL_VERSION, "PAYOUT_CREDENTIAL_VERSION", issues);
    if (!env.MOCK_WHATSAPP_PROVIDER) {
      if (!env.META_WHATSAPP_ADDRESS_FLOW_ID) issues.push("Production WhatsApp checkout requires META_WHATSAPP_ADDRESS_FLOW_ID.");
      if (!env.META_WHATSAPP_PAYMENT_FLOW_ID) issues.push("Production WhatsApp checkout requires META_WHATSAPP_PAYMENT_FLOW_ID.");
      if ((env.NIN_PROVIDER ?? "dojah") !== "disabled" && !env.META_WHATSAPP_VERIFICATION_FLOW_ID) {
        issues.push("Production seller verification requires META_WHATSAPP_VERIFICATION_FLOW_ID.");
      }
    }
  }
  if (appEnv === "staging") {
    if (!env.MOCK_WHATSAPP_PROVIDER) requireCredentialVersion(env.META_CREDENTIAL_VERSION, "META_CREDENTIAL_VERSION", issues);
    if (!env.MOCK_PAYMENT_PROVIDER) requireCredentialVersion(env.PAYMENT_CREDENTIAL_VERSION, "PAYMENT_CREDENTIAL_VERSION", issues);
    if (!env.MOCK_LOGISTICS_PROVIDER && env.LOGISTICS_PROVIDER !== "manual" && !env.CLOSED_BETA_SANDBOX_LOGISTICS_ENABLED) {
      requireCredentialVersion(env.LOGISTICS_CREDENTIAL_VERSION, "LOGISTICS_CREDENTIAL_VERSION", issues);
    }
    if (!env.MOCK_UPLOAD_PROVIDER && env.UPLOAD_PROVIDER !== "local") requireCredentialVersion(env.UPLOAD_CREDENTIAL_VERSION, "UPLOAD_CREDENTIAL_VERSION", issues);
    if (!env.MOCK_NIN_PROVIDER && env.NIN_PROVIDER !== "disabled") requireCredentialVersion(env.IDENTITY_CREDENTIAL_VERSION, "IDENTITY_CREDENTIAL_VERSION", issues);
  }

  if (runLiveIntegrationTests && appEnv !== "staging") {
    for (const field of missingLiveIntegrationSecretNames(env)) {
      issues.push(`RUN_LIVE_INTEGRATION_TESTS=true requires ${field}.`);
    }
  }

  if (appEnv !== "local" && appEnv !== "test") {
    issues.push(...validateEnvironmentIsolation(env));
  }
  if (issues.length > 0) {
    throw new EnvError([...new Set(issues)]);
  }

  return env;
}

export function hasStagingEnvironmentMarkers(source: EnvSource): boolean {
  if (source.PROVIDER_CERTIFICATION_ENVIRONMENT?.trim().toLowerCase().startsWith("staging")
    || source.STAGING_ALLOWED_RECIPIENT_PHONES?.trim()
    || source.STAGING_ACKNOWLEDGED_SHARED_WABA_ID?.trim()
    || source.STAGING_SAVED_REQUESTS_ENABLED?.trim().toLowerCase() === "true"
    || readBoolean(source.STAGING_NATIVE_PLANNER_ENABLED, false, "STAGING_NATIVE_PLANNER_ENABLED", [])
    || readBoolean(source.STAGING_PRIVATE_TURNS_ENABLED, false, "STAGING_PRIVATE_TURNS_ENABLED", [])
    || source.STAGING_OPEN_ACCESS_ENABLED?.trim().toLowerCase() === "true"
    || source.STAGING_PERSONAL_ITEMS_ENABLED?.trim().toLowerCase() === "true"
    || source.STAGING_PRIVATE_HOMES_ROUTE?.trim()
    || source.STAGING_REMINDER_ZERO_CHARGE?.trim()
    || source.STAGING_PROPERTY_ALERT_ZERO_CHARGE?.trim()
    || source.STAGING_PRICE_DROP_ZERO_CHARGE?.trim()
    || source.STAGING_OWNER_AUTH_TEMPLATE?.trim()
    || source.STAGING_PERSONAL_REVIEWER_USER_ID?.trim()
    || source.STAGING_REMINDER_TEST_OWNER_USER_ID?.trim()
    || source.STAGING_REMINDER_TEST_CAP_KOBO?.trim()) return true;
  try {
    const routes: unknown = JSON.parse(source.WHATSAPP_NUMBER_ROUTES ?? "null");
    return Array.isArray(routes) && routes.some((route) => route?.environment === "staging");
  } catch {
    return false;
  }
}

function privateStagingRoutes(env: RuntimeEnv, routeId: unknown) {
  if (env.APP_ENV !== "staging" || !env.STAGING_PRIVATE_TURNS_ENABLED) return;
  const routes = parseWhatsAppNumberRoutes(env.WHATSAPP_NUMBER_ROUTES);
  const commerce = routes?.find(r => r.enabled && r.environment === "staging" && r.domain === "commerce"
    && r.routeId === routeId && r.businessAccountId === env.META_WHATSAPP_BUSINESS_ACCOUNT_ID
    && r.phoneNumberId === env.META_WHATSAPP_PHONE_NUMBER_ID);
  if (commerce && routes) return { commerce, routes };
}

export function privateHomesRoute(env: RuntimeEnv) {
  if (!env.STAGING_PRIVATE_HOMES_ROUTE) return;
  try {
    const binding = JSON.parse(env.STAGING_PRIVATE_HOMES_ROUTE);
    if (binding?.catalogue === "local") {
      // Reuse the catalogue already browsed on public Commerce. This grants no Homes transport.
      if (Object.keys(binding).length !== 6 || env.APP_ENV !== "staging" || !env.STAGING_PRIVATE_TURNS_ENABLED
        || !env.STAGING_OPEN_ACCESS_ENABLED || !env.STAGING_SAVED_REQUESTS_ENABLED
        || env.HOMES_ENABLED || binding.homesTenantId !== HOMES_MOBILE_DEFAULT_TENANT_ID
        || binding.tenantId !== COMMERCE_DEFAULT_TENANT_ID) return;
      const accountId = env.META_WHATSAPP_BUSINESS_ACCOUNT_ID;
      const addressId = env.META_WHATSAPP_PHONE_NUMBER_ID;
      if (!accountId || !addressId || binding.accountId !== accountId || binding.addressId !== addressId) return;
      const routes = parseWhatsAppNumberRoutes(env.WHATSAPP_NUMBER_ROUTES);
      const route = routes?.[0];
      if (routes && (routes.length !== 1 || !route?.enabled || route.domain !== "commerce" || route.environment !== "staging"
        || route.tenantId !== binding.tenantId || route.businessAccountId !== accountId || route.phoneNumberId !== addressId
        || route.eventContractVersion !== COMMERCE_WHATSAPP_CONTRACT.eventContractVersion
        || route.turnContractVersion !== COMMERCE_WHATSAPP_CONTRACT.turnContractVersion)) return;
      const routeId = route?.routeId ?? COMMERCE_DEFAULT_ROUTE_ID;
      if (routeId !== binding.routeId) return;
      return { routeId, tenantId: COMMERCE_DEFAULT_TENANT_ID, homesTenantId: HOMES_MOBILE_DEFAULT_TENANT_ID,
        provider: "meta" as const, accountId, addressId };
    }
    if (!binding || Object.keys(binding).length !== 5) return;
    const pair = privateStagingRoutes(env, binding.routeId);
    if (!pair || pair.commerce.tenantId !== binding.tenantId || pair.commerce.businessAccountId !== binding.accountId
      || pair.commerce.phoneNumberId !== binding.addressId) return;
    const homes = pair.routes.find(r => r.enabled && r.environment === "staging" && r.domain === "homes" && r.tenantId === binding.homesTenantId);
    if (homes) return { routeId: pair.commerce.routeId, tenantId: pair.commerce.tenantId, homesTenantId: homes.tenantId,
      provider: "meta" as const, accountId: pair.commerce.businessAccountId, addressId: pair.commerce.phoneNumberId };
  } catch { return undefined; }
}

function isUtcTimestamp(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value))
    && new Date(value).toISOString() === value.replace(/(T\d{2}:\d{2}:\d{2})Z$/, "$1.000Z");
}

export function stagingReminderPermission(env: RuntimeEnv) {
  if (!env.STAGING_REMINDER_ZERO_CHARGE) return;
  try {
    const evidence = JSON.parse(env.STAGING_REMINDER_ZERO_CHARGE);
    if (!evidence || Object.keys(evidence).length !== 5) return;
    // Open staging also receives private turns on the default sender without a route list.
    const route = !env.WHATSAPP_NUMBER_ROUTES?.trim() && env.APP_ENV === "staging" && env.STAGING_OPEN_ACCESS_ENABLED
      && env.STAGING_PRIVATE_TURNS_ENABLED && evidence.routeId === COMMERCE_DEFAULT_ROUTE_ID
      && env.META_WHATSAPP_BUSINESS_ACCOUNT_ID && env.META_WHATSAPP_PHONE_NUMBER_ID
      ? { routeId: COMMERCE_DEFAULT_ROUTE_ID, businessAccountId: env.META_WHATSAPP_BUSINESS_ACCOUNT_ID, phoneNumberId: env.META_WHATSAPP_PHONE_NUMBER_ID }
      : privateStagingRoutes(env, evidence.routeId)?.commerce;
    const { verifiedAt, expiresAt } = evidence;
    if (!route || route.businessAccountId !== evidence.accountId || route.phoneNumberId !== evidence.phoneNumberId
      || !isUtcTimestamp(verifiedAt) || !isUtcTimestamp(expiresAt) || Date.parse(verifiedAt) >= Date.parse(expiresAt)) return;
    // Expiry and the maximum lifetime are enforced at delivery, so expiry cannot take the server down.
    return { routeId: route.routeId, zeroCharge: {
      use: "due_reminder_service_message" as const, routeId: route.routeId, addressId: route.phoneNumberId,
      accountId: route.businessAccountId, verifiedAt, expiresAt,
    } };
  } catch { return undefined; }
}

/**
 * Zero-charge evidence for saved rental search alerts only. It names the exact private Commerce route, account,
 * number and Homes tenant of STAGING_PRIVATE_HOMES_ROUTE, and permits no reminder or item alert.
 */
export function stagingPropertyAlertEvidence(env: RuntimeEnv) {
  if (!env.STAGING_PROPERTY_ALERT_ZERO_CHARGE) return;
  try {
    const evidence = JSON.parse(env.STAGING_PROPERTY_ALERT_ZERO_CHARGE);
    if (!evidence || Object.keys(evidence).length !== 6) return;
    const mapping = privateHomesRoute(env);
    const { verifiedAt, expiresAt } = evidence;
    if (!mapping || mapping.routeId !== evidence.routeId || mapping.accountId !== evidence.accountId
      || mapping.addressId !== evidence.phoneNumberId || mapping.homesTenantId !== evidence.homesTenantId
      || !isUtcTimestamp(verifiedAt) || !isUtcTimestamp(expiresAt) || Date.parse(verifiedAt) >= Date.parse(expiresAt)
      // A verification is good for at most a week. A longer one is a mistake, so startup says so.
      || Date.parse(expiresAt) - Date.parse(verifiedAt) > 7 * 24 * 60 * 60 * 1000) return;
    // Expiry is enforced at delivery, so it cannot take the server down.
    return { routeId: mapping.routeId, accountId: mapping.accountId, addressId: mapping.addressId,
      homesTenantId: mapping.homesTenantId, verifiedAt, expiresAt };
  } catch { return undefined; }
}

export function stagingPriceDropAlertEvidence(env: RuntimeEnv) {
  if (!env.STAGING_PRICE_DROP_ZERO_CHARGE) return;
  try {
    const evidence = JSON.parse(env.STAGING_PRICE_DROP_ZERO_CHARGE);
    if (!evidence || Object.keys(evidence).length !== 5) return;
    const { routeId, accountId, phoneNumberId, verifiedAt, expiresAt } = evidence;
    if (typeof routeId !== "string" || !routeId || accountId !== env.META_WHATSAPP_BUSINESS_ACCOUNT_ID
      || phoneNumberId !== env.META_WHATSAPP_PHONE_NUMBER_ID || !accountId || !phoneNumberId
      || !isUtcTimestamp(verifiedAt) || !isUtcTimestamp(expiresAt) || Date.parse(verifiedAt) >= Date.parse(expiresAt)
      // A verification is good for at most a week. A longer one is a mistake, so startup says so.
      || Date.parse(expiresAt) - Date.parse(verifiedAt) > 7 * 24 * 60 * 60 * 1000) return;
    // Expiry is enforced at delivery, so it cannot take the server down.
    return { routeId, accountId: accountId as string, addressId: phoneNumberId as string, verifiedAt: verifiedAt as string,
      expiresAt: expiresAt as string };
  } catch { return undefined; }
}

/** The configured staging certification name, when startup accepts it. Provider evidence is recorded under it. */
export function stagingCertificationEnvironment(env: RuntimeEnv) {
  const name = env.PROVIDER_CERTIFICATION_ENVIRONMENT;
  return name && /^staging-[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(name) ? name : undefined;
}

export function validateEnvironmentIsolation(env: RuntimeEnv): string[] {
  const issues = new Set<string>();
  if (env.STAGING_REMINDER_ZERO_CHARGE && !stagingReminderPermission(env)) issues.add("STAGING_REMINDER_ZERO_CHARGE");
  if (env.STAGING_PRIVATE_HOMES_ROUTE && !privateHomesRoute(env)) issues.add("STAGING_PRIVATE_HOMES_ROUTE");
  if (env.STAGING_PROPERTY_ALERT_ZERO_CHARGE && !stagingPropertyAlertEvidence(env)) issues.add("STAGING_PROPERTY_ALERT_ZERO_CHARGE");
  if (env.STAGING_PRICE_DROP_ZERO_CHARGE && !stagingPriceDropAlertEvidence(env)) issues.add("STAGING_PRICE_DROP_ZERO_CHARGE");
  if (env.APP_ENV !== "staging") {
    if (env.STAGING_ALLOWED_RECIPIENT_PHONES?.length) issues.add("STAGING_ALLOWED_RECIPIENT_PHONES");
    if (env.STAGING_ACKNOWLEDGED_SHARED_WABA_ID) issues.add("STAGING_ACKNOWLEDGED_SHARED_WABA_ID");
    if (env.STAGING_SAVED_REQUESTS_ENABLED) issues.add("STAGING_SAVED_REQUESTS_ENABLED");
    if (env.STAGING_NATIVE_PLANNER_ENABLED) issues.add("STAGING_NATIVE_PLANNER_ENABLED");
    if (env.STAGING_PRIVATE_TURNS_ENABLED) issues.add("STAGING_PRIVATE_TURNS_ENABLED");
    if (env.STAGING_OPEN_ACCESS_ENABLED) issues.add("STAGING_OPEN_ACCESS_ENABLED");
    if (env.STAGING_PERSONAL_ITEMS_ENABLED) issues.add("STAGING_PERSONAL_ITEMS_ENABLED");
    if (env.STAGING_OWNER_AUTH_TEMPLATE) issues.add("STAGING_OWNER_AUTH_TEMPLATE");
    if (env.STAGING_PERSONAL_REVIEWER_USER_ID) issues.add("STAGING_PERSONAL_REVIEWER_USER_ID");
    if (env.STAGING_REMINDER_TEST_OWNER_USER_ID) issues.add("STAGING_REMINDER_TEST_OWNER_USER_ID");
    if (env.STAGING_REMINDER_TEST_CAP_KOBO) issues.add("STAGING_REMINDER_TEST_CAP_KOBO");
    if (isProductionEnv(env)) {
      for (const field of BOOLEAN_FIELDS) if (env[field]) issues.add(field);
      if (env.HOMES_ACCESS_SANDBOX_SECRET) issues.add("HOMES_ACCESS_SANDBOX_SECRET");
      if (env.PROVIDER_CERTIFICATION_ENVIRONMENT?.toLowerCase().startsWith("staging")) {
        issues.add("PROVIDER_CERTIFICATION_ENVIRONMENT");
      }
    }
    return [...issues];
  }

  if (!stagingCertificationEnvironment(env)) {
    issues.add("PROVIDER_CERTIFICATION_ENVIRONMENT");
  }
  if (env.META_GRAPH_API_VERSION && !/^v[0-9]+\.[0-9]+$/.test(env.META_GRAPH_API_VERSION)) issues.add("META_GRAPH_API_VERSION");
  if (!env.STAGING_OPEN_ACCESS_ENABLED
    && !env.CLOSED_BETA_PHONE_NUMBERS?.some(phone => env.STAGING_ALLOWED_RECIPIENT_PHONES?.includes(phone))) {
    if (env.STAGING_SAVED_REQUESTS_ENABLED) issues.add("STAGING_SAVED_REQUESTS_ENABLED");
    if (env.STAGING_NATIVE_PLANNER_ENABLED) issues.add("STAGING_NATIVE_PLANNER_ENABLED");
    if (env.STAGING_PRIVATE_TURNS_ENABLED) issues.add("STAGING_PRIVATE_TURNS_ENABLED");
  }
  if ((!env.STAGING_OPEN_ACCESS_ENABLED && !env.STAGING_ALLOWED_RECIPIENT_PHONES?.length)
    || env.STAGING_ALLOWED_RECIPIENT_PHONES?.some((phone) => !/^\+[1-9]\d{7,14}$/.test(phone))) {
    issues.add("STAGING_ALLOWED_RECIPIENT_PHONES");
  }
  if ((env.AUTH_SESSION_SECRET?.length ?? 0) < 32) issues.add("AUTH_SESSION_SECRET");
  if (env.STAGING_OPEN_ACCESS_ENABLED && env.WHATSAPP_DELIVERY_MODE === "direct") issues.add("WHATSAPP_DELIVERY_MODE");
  if (env.STAGING_PERSONAL_ITEMS_ENABLED) {
    if (env.STAGING_OPEN_ACCESS_ENABLED) {
      if (!/^\+[1-9]\d{7,14}$/.test(env.PUBLIC_WHATSAPP_PHONE_NUMBER ?? "")) issues.add("PUBLIC_WHATSAPP_PHONE_NUMBER");
    } else if (!/^[a-z0-9_]{1,512}:[a-z]{2,3}(_[A-Z]{2})?$/.test(env.STAGING_OWNER_AUTH_TEMPLATE ?? "")) issues.add("STAGING_OWNER_AUTH_TEMPLATE");
  }
  if (!env.PRODUCTION_FORBIDDEN_HOSTS?.length) issues.add("PRODUCTION_FORBIDDEN_HOSTS");
  if (!env.PRODUCTION_FORBIDDEN_DB_HOSTS?.length) issues.add("PRODUCTION_FORBIDDEN_DB_HOSTS");
  const forbiddenHosts = new Set(env.PRODUCTION_FORBIDDEN_HOSTS?.map(normalizedIsolationHost));
  const forbiddenDbHosts = new Set([...forbiddenHosts, ...(env.PRODUCTION_FORBIDDEN_DB_HOSTS ?? []).map(normalizedIsolationHost)]);
  const dbField = env.DATABASE_URL ? "DATABASE_URL" : "POSTGRES_DATABASE_URL";
  if (!env[dbField]) issues.add("DATABASE_URL");
  for (const field of ["DATABASE_URL", "POSTGRES_DATABASE_URL"] as const) {
    if (!env[field]) continue;
    const url = isolationUrl(env[field]);
    if (!url || !["postgres:", "postgresql:"].includes(url.protocol) || !url.hostname
      || url.hostname.includes(",") || forbiddenDbHosts.has(normalizedIsolationHost(url.hostname))
      || [...url.searchParams.keys()].some((key) => /^(?:host|hostaddr|socket|connectionstring)$/i.test(key))) issues.add(field);
  }
  for (const field of ["APP_URL", "PUBLIC_SITE_URL", "API_URL", "DOCS_URL", "NEO_PARENT_SITE_URL",
    "NEO_COMMERCE_SITE_URL", "NEO_HOMES_SITE_URL", "NEO_LEGACY_COMMERCE_SITE_URL", "MINIO_ENDPOINT"] as const) {
    if (!env[field] && field !== "APP_URL") continue;
    const url = isolationUrl(env[field]);
    if (!url || url.protocol !== "https:" || forbiddenHosts.has(normalizedIsolationHost(url.hostname))) issues.add(field);
  }
  if ((!env.MOCK_UPLOAD_PROVIDER && env.UPLOAD_PROVIDER !== "local") || env.MINIO_BUCKET || env.MINIO_ENDPOINT) {
    if (!env.PRODUCTION_FORBIDDEN_STORAGE_BUCKETS?.length) issues.add("PRODUCTION_FORBIDDEN_STORAGE_BUCKETS");
    if (env.MINIO_BUCKET && env.PRODUCTION_FORBIDDEN_STORAGE_BUCKETS?.some((bucket) =>
      bucket.toLowerCase() === env.MINIO_BUCKET?.trim().toLowerCase())) issues.add("MINIO_BUCKET");
  }

  const deniedPhones = env.PRODUCTION_FORBIDDEN_PHONE_NUMBER_IDS ?? [];
  const deniedAccounts = env.PRODUCTION_FORBIDDEN_WABA_IDS ?? [];
  const metaId = /^[1-9]\d*$/;
  if (deniedPhones.some((id) => !metaId.test(id))) issues.add("PRODUCTION_FORBIDDEN_PHONE_NUMBER_IDS");
  if (deniedAccounts.some((id) => !metaId.test(id))) issues.add("PRODUCTION_FORBIDDEN_WABA_IDS");
  const acknowledged = env.STAGING_ACKNOWLEDGED_SHARED_WABA_ID;
  let seenAcknowledgedAccount = false;
  function checkAddress(account: string | undefined, phone: string | undefined, accountField: string, phoneField: string) {
    if (!account && !phone && env.MOCK_WHATSAPP_PROVIDER) return;
    if (!deniedAccounts.length) issues.add("PRODUCTION_FORBIDDEN_WABA_IDS");
    if (!deniedPhones.length) issues.add("PRODUCTION_FORBIDDEN_PHONE_NUMBER_IDS");
    if (!account || !metaId.test(account) || (deniedAccounts.includes(account) && account !== acknowledged)) issues.add(accountField);
    if (!phone || !metaId.test(phone) || deniedPhones.includes(phone)) issues.add(phoneField);
    if (account && account === acknowledged && deniedAccounts.includes(account)) seenAcknowledgedAccount = true;
    if (account && deniedAccounts.includes(account) && account !== acknowledged && acknowledged) {
      issues.add("STAGING_ACKNOWLEDGED_SHARED_WABA_ID");
    }
  }
  checkAddress(env.META_WHATSAPP_BUSINESS_ACCOUNT_ID, env.META_WHATSAPP_PHONE_NUMBER_ID,
    "META_WHATSAPP_BUSINESS_ACCOUNT_ID", "META_WHATSAPP_PHONE_NUMBER_ID");
  let routes: ReturnType<typeof parseWhatsAppNumberRoutes>;
  try {
    routes = parseWhatsAppNumberRoutes(env.WHATSAPP_NUMBER_ROUTES);
    for (const route of routes ?? []) {
      if (route.environment !== "staging") issues.add("WHATSAPP_NUMBER_ROUTES");
      checkAddress(route.businessAccountId, route.phoneNumberId, "WHATSAPP_NUMBER_ROUTES", "WHATSAPP_NUMBER_ROUTES");
    }
  } catch {
    issues.add("WHATSAPP_NUMBER_ROUTES");
  }
  try {
    parseWhatsAppRouteAccessTokens(env.WHATSAPP_ROUTE_ACCESS_TOKENS);
    if (!env.MOCK_WHATSAPP_PROVIDER && routes?.length) {
      if (!routes.some((route) => route.enabled && route.domain === "commerce" && route.businessAccountId === env.META_WHATSAPP_BUSINESS_ACCOUNT_ID
        && route.phoneNumberId === env.META_WHATSAPP_PHONE_NUMBER_ID)) issues.add("WHATSAPP_NUMBER_ROUTES");
      for (const route of routes.filter((candidate) => candidate.enabled)) {
        if (!isStagingCredentialVersion(route.credentialVersion)) issues.add("WHATSAPP_NUMBER_ROUTES");
        const credential = configuredWhatsAppRouteCredential(route, env);
        if (!credential) issues.add("WHATSAPP_ROUTE_ACCESS_TOKENS");
        else if (credential.credentialVersion !== route.credentialVersion) {
          issues.add("WHATSAPP_NUMBER_ROUTES");
          issues.add("META_CREDENTIAL_VERSION");
        }
      }
    }
  } catch {
    issues.add("WHATSAPP_ROUTE_ACCESS_TOKENS");
  }
  if (!env.MOCK_WHATSAPP_PROVIDER) {
    if (!isStagingCredentialVersion(env.META_CREDENTIAL_VERSION)) issues.add("META_CREDENTIAL_VERSION");
    if (!env.META_WHATSAPP_ACCESS_TOKEN?.trim()) issues.add("META_WHATSAPP_ACCESS_TOKEN");
  }
  if (acknowledged && !seenAcknowledgedAccount) issues.add("STAGING_ACKNOWLEDGED_SHARED_WABA_ID");

  const paystackTest = /^sk_test_\S+$/.test(env.PAYSTACK_SECRET_KEY ?? "");
  const flutterwaveTest = /^FLWSECK_TEST-\S+$/.test(env.FLUTTERWAVE_SECRET_KEY ?? "");
  if (env.PAYSTACK_SECRET_KEY && !paystackTest) issues.add("PAYSTACK_SECRET_KEY");
  if (env.FLUTTERWAVE_SECRET_KEY && !flutterwaveTest) issues.add("FLUTTERWAVE_SECRET_KEY");
  if (!env.MOCK_LOGISTICS_PROVIDER && env.LOGISTICS_PROVIDER !== "manual") {
    if ((env.LOGISTICS_PROVIDER ?? "kwik") === "kwik" || env.KWIK_API_BASE_URL) issues.add("KWIK_API_BASE_URL");
    if ((env.LOGISTICS_PROVIDER === "sendbox" || env.SENDBOX_API_BASE_URL)
      && !isSandboxOrigin(env.SENDBOX_API_BASE_URL, "https://sandbox.staging.sendbox.co")) issues.add("SENDBOX_API_BASE_URL");
  }
  if (!env.MOCK_NIN_PROVIDER && env.NIN_PROVIDER !== "disabled"
    && !isSandboxOrigin(env.DOJAH_API_BASE_URL, "https://sandbox.dojah.io")) issues.add("DOJAH_API_BASE_URL");
  if (env.CLOSED_BETA_REAL_MONEY_ENABLED) issues.add("CLOSED_BETA_REAL_MONEY_ENABLED");
  if (env.PAYOUT_TRANSFERS_ENABLED && (!env.CLOSED_BETA_PROVIDER_WRITES_ENABLED || !env.CLOSED_BETA_SANDBOX_PAYOUTS_ENABLED)) {
    issues.add("PAYOUT_TRANSFERS_ENABLED");
  }
  if (env.PAYMENT_REFUNDS_ENABLED && (!env.CLOSED_BETA_PROVIDER_WRITES_ENABLED
    || (!(env.PAYMENT_PROVIDER === "flutterwave" ? flutterwaveTest : paystackTest) && !env.MOCK_PAYMENT_PROVIDER))) {
    issues.add("PAYMENT_REFUNDS_ENABLED");
  }
  if (env.AUTOMATED_COMMERCE_WRITES_ENABLED) {
    for (const field of ["WHATSAPP_DELIVERY_MODE", "PAYMENT_DELIVERY_MODE", "LOGISTICS_DELIVERY_MODE"] as const) {
      if (env[field] === "direct") issues.add(field);
    }
  }
  if (env.SELLER_CATALOG_IMPORT_ENABLED) issues.add("SELLER_CATALOG_IMPORT_ENABLED");
  return [...issues];
}

function isolationUrl(value: string | undefined): URL | undefined {
  return value ? URL.canParse(value) ? new URL(value) : undefined : undefined;
}

function normalizedIsolationHost(host: string): string {
  const bare = host.trim().toLowerCase().replace(/\.$/, "");
  return isolationUrl(`http://${bare}`)?.hostname ?? bare;
}

function isSandboxOrigin(value: string | undefined, origin: string): boolean {
  const url = isolationUrl(value);
  return url?.origin === origin && !url.username && !url.password
    && !url.search && !url.hash && url.pathname === "/";
}

function readClosedBetaPhoneNumbers(value: string | undefined, issues: string[], label = "CLOSED_BETA_PHONE_NUMBERS"): string[] {
  if (!value?.trim()) return [];
  const values = Array.from(new Set(value.split(",").map((item) => item.trim()).filter(Boolean)));
  if (values.length > 20) issues.push(`${label} supports at most 20 testers.`);
  for (const phoneNumber of values) {
    if (!/^\+(?:234[789]\d{9}|(?!234)[1-9]\d{7,14})$/.test(phoneNumber)) {
      issues.push(`${label} must contain WhatsApp numbers with their country code, such as +2348012345678.`);
      break;
    }
  }
  return values;
}

type HomesEnvironmentRoute = {
  routeId?: unknown;
  businessAccountId?: unknown;
  phoneNumberId?: unknown;
  displayPhoneNumber?: unknown;
  domain?: unknown;
  environment?: unknown;
  credentialProfileId?: unknown;
  eventContractVersion?: unknown;
  turnContractVersion?: unknown;
  enabled?: unknown;
};

function validateHomesEnvironment(env: RuntimeEnv, issues: string[]): void {
  const featureFlags = [
    env.HOMES_SUPPLY_ENABLED,
    env.HOMES_DEMAND_ENABLED,
    env.HOMES_MATCHING_ENABLED,
    env.HOMES_URGENCY_ACCESS_ENABLED,
    env.HOMES_CLOSED_BETA_ENABLED,
    env.HOMES_OPEN_BETA_ENABLED,
  ];
  if (featureFlags.some(Boolean) && !env.HOMES_ENABLED) {
    issues.push("Every Homes feature flag requires HOMES_ENABLED=true.");
  }
  if (env.HOMES_MATCHING_ENABLED && (!env.HOMES_SUPPLY_ENABLED || !env.HOMES_DEMAND_ENABLED)) {
    issues.push("HOMES_MATCHING_ENABLED requires both HOMES_SUPPLY_ENABLED=true and HOMES_DEMAND_ENABLED=true.");
  }
  if (!env.HOMES_ENABLED) return;
  if (!env.HOMES_CLOSED_BETA_ENABLED) {
    issues.push("HOMES_ENABLED requires HOMES_CLOSED_BETA_ENABLED=true.");
  }
  if (!env.HOMES_OPEN_BETA_ENABLED && (env.HOMES_CLOSED_BETA_PHONE_NUMBERS ?? []).length === 0) {
    issues.push("HOMES_ENABLED requires either HOMES_OPEN_BETA_ENABLED=true or a non-empty Homes-specific HOMES_CLOSED_BETA_PHONE_NUMBERS allowlist.");
  }
  if (env.HOMES_OPEN_BETA_ENABLED && (env.HOMES_CLOSED_BETA_PHONE_NUMBERS ?? []).length > 0) {
    issues.push("HOMES_OPEN_BETA_ENABLED requires an empty HOMES_CLOSED_BETA_PHONE_NUMBERS allowlist.");
  }
  if (!env.WHATSAPP_NUMBER_ROUTES) {
    issues.push("HOMES_ENABLED requires explicit WHATSAPP_NUMBER_ROUTES; the legacy Commerce route can never activate Homes.");
    return;
  }
  let routes: HomesEnvironmentRoute[];
  try {
    const parsed = JSON.parse(env.WHATSAPP_NUMBER_ROUTES) as unknown;
    if (!Array.isArray(parsed)) throw new Error();
    routes = parsed as HomesEnvironmentRoute[];
  } catch {
    issues.push("HOMES_ENABLED requires WHATSAPP_NUMBER_ROUTES to be a valid JSON array.");
    return;
  }
  const homesRoutes = routes.filter((route) => route.domain === "homes" && route.enabled === true);
  const commerceRoutes = routes.filter((route) => route.domain === "commerce" && route.enabled === true);
  if (homesRoutes.length !== 1) issues.push("HOMES_ENABLED requires exactly one enabled Homes WhatsApp route.");
  if (commerceRoutes.length === 0) issues.push("HOMES_ENABLED requires an enabled Commerce route so the separate-number boundary can be proved.");
  const homes = homesRoutes[0];
  if (!homes) return;
  if (homes.environment !== env.APP_ENV) issues.push("The enabled Homes WhatsApp route must target the exact APP_ENV.");
  if (homes.eventContractVersion !== "neo-homes-provider-events-v1" || homes.turnContractVersion !== "neo-homes-whatsapp-turn-v1") {
    issues.push("The enabled Homes route must use the registered Homes event and turn contracts.");
  }
  if (typeof homes.credentialProfileId !== "string" || !homes.credentialProfileId.startsWith("homes-")) {
    issues.push("The enabled Homes route must use a Homes-owned credential profile.");
  }
  for (const commerce of commerceRoutes) {
    if (homes.phoneNumberId === commerce.phoneNumberId || homes.displayPhoneNumber === commerce.displayPhoneNumber) {
      issues.push("Homes must use a display number and Meta phone_number_id entirely separate from Commerce.");
      break;
    }
  }
  if (isRemoteDeployedEnv(env)) {
    if (env.WHATSAPP_DELIVERY_MODE !== "outbox") issues.push("Production Homes requires WHATSAPP_DELIVERY_MODE=outbox.");
    if (!env.APPLICATION_RELEASE) issues.push("Production Homes requires APPLICATION_RELEASE.");
    if (!env.APPLICATION_COMMIT) issues.push("Production Homes requires APPLICATION_COMMIT.");
    if (!env.APPLICATION_IMAGE_DIGEST) issues.push("Production Homes requires APPLICATION_IMAGE_DIGEST.");
  }
}

function readAllowedHostnames(value: string | undefined, label: string, issues: string[]): string[] {
  if (!value?.trim()) return [];
  const values = Array.from(new Set(value.split(",").map((item) => item.trim().toLowerCase()).filter(Boolean)));
  if (values.length > 20) issues.push(`${label} supports at most 20 hosts.`);
  for (const hostname of values) {
    if (hostname.length > 253 || !/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(hostname)) {
      issues.push(`${label} must contain hostnames only, without schemes, paths, ports, or wildcards.`);
      break;
    }
  }
  return values;
}

function validateRouteAccessTokenMap(value: string, issues: string[]): void {
  try {
    parseWhatsAppRouteAccessTokens(value);
  } catch {
    issues.push("WHATSAPP_ROUTE_ACCESS_TOKENS must be a non-empty JSON object of stable credential profile IDs to secret values.");
  }
}

/** A deployed server always books the courier through the queue. A direct booking leaves no record that Neo asked, so another process, or a repeat after a lost answer, asks the courier again. */
export function effectiveLogisticsDeliveryMode(env: RuntimeEnv): ProviderDeliveryMode {
  return isRemoteDeployedEnv(env) ? "outbox" : env.LOGISTICS_DELIVERY_MODE ?? "direct";
}

export function effectivePaymentDeliveryMode(env: RuntimeEnv): ProviderDeliveryMode {
  return env.APP_ENV === "staging" ? "outbox" : env.PAYMENT_DELIVERY_MODE ?? "direct";
}

export function isFullyMocked(env: RuntimeEnv): boolean {
  return BOOLEAN_FIELDS.every((field) => env[field]);
}

export function publicSiteUrl(env: RuntimeEnv): string {
  return env.PUBLIC_SITE_URL ?? env.APP_URL;
}

export function neoParentSiteUrl(env: RuntimeEnv): string {
  return env.NEO_PARENT_SITE_URL ?? publicSiteUrl(env);
}

/** Where a link to the Neo homepage goes. Local work without a parent site stays on its own origin. */
export function neoHomeHref(env: RuntimeEnv): string {
  return env.NEO_PARENT_SITE_URL || env.APP_ENV === "production" ? neoParentSiteUrl(env).replace(/\/$/, "") : "/";
}

export function neoCommerceSiteUrl(env: RuntimeEnv): string {
  return env.NEO_COMMERCE_SITE_URL ?? publicSiteUrl(env);
}

export function neoHomesSiteUrl(env: RuntimeEnv): string {
  return env.NEO_HOMES_SITE_URL ?? neoParentSiteUrl(env);
}

export function neoLegacyCommerceSiteUrl(env: RuntimeEnv): string | undefined {
  return env.NEO_LEGACY_COMMERCE_SITE_URL;
}

export function applicationUrl(env: RuntimeEnv): string {
  return specializedProductionUrl(env, env.APP_URL, "app");
}

export function apiUrl(env: RuntimeEnv): string {
  return specializedProductionUrl(env, env.API_URL ?? env.APP_URL, "api");
}

export function docsUrl(env: RuntimeEnv): string {
  return specializedProductionUrl(env, env.DOCS_URL ?? env.APP_URL, "docs");
}

function specializedProductionUrl(env: RuntimeEnv, configuredUrl: string, subdomain: "app" | "api" | "docs"): string {
  const publicUrl = publicSiteUrl(env);
  if (!isProductionEnv(env) || configuredUrl !== publicUrl) return configuredUrl;

  const derived = new URL(publicUrl);
  const rootHostname = derived.hostname.replace(/^www\./i, "");
  if (rootHostname === "localhost" || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(rootHostname) || rootHostname.includes(":")) return configuredUrl;
  derived.hostname = `${subdomain}.${rootHostname}`;
  return derived.toString().replace(/\/$/, "");
}

export function missingLiveIntegrationSecretNames(env: Partial<Record<LiveIntegrationSecretField, string | undefined>>): LiveIntegrationSecretField[] {
  return LIVE_INTEGRATION_SECRET_FIELDS.filter((field) => !blankToUndefined(env[field]));
}

const META_WHATSAPP_SECRET_FIELDS = [
  "META_APP_SECRET",
  "META_WHATSAPP_ACCESS_TOKEN",
  "META_WHATSAPP_BUSINESS_ACCOUNT_ID",
  "META_WHATSAPP_PHONE_NUMBER_ID",
  "META_WHATSAPP_WEBHOOK_VERIFY_TOKEN",
] as const;

const MINIO_SECRET_FIELDS = ["MINIO_ENDPOINT", "MINIO_ACCESS_KEY", "MINIO_SECRET_KEY", "MINIO_BUCKET"] as const;
const KWIK_SECRET_FIELDS = ["KWIK_API_BASE_URL", "KWIK_CLIENT_ID", "KWIK_CLIENT_SECRET", "KWIK_WEBHOOK_SECRET"] as const;
const SENDBOX_SECRET_FIELDS = ["SENDBOX_API_BASE_URL", "SENDBOX_API_KEY", "SENDBOX_WEBHOOK_SECRET"] as const;

export function envSourceFromDotEnv(envFilePath = resolve(process.cwd(), ".env"), source: EnvSource = process.env): EnvSource {
  const fileEnv = existsSync(envFilePath) ? parseDotEnv(readFileSync(envFilePath, "utf8")) : {};
  return { ...fileEnv, ...source };
}

export function parseDotEnv(contents: string): EnvSource {
  const source: EnvSource = {};

  for (const line of contents.split(/\r?\n/)) {
    const trimmed = line.trim();

    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }

    const withoutExport = trimmed.startsWith("export ") ? trimmed.slice("export ".length).trimStart() : trimmed;
    const equalsIndex = withoutExport.indexOf("=");

    if (equalsIndex <= 0) {
      continue;
    }

    const key = withoutExport.slice(0, equalsIndex).trim();

    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      continue;
    }

    source[key] = parseDotEnvValue(withoutExport.slice(equalsIndex + 1));
  }

  return source;
}

function readAppEnv(value: string | undefined, issues: string[]): AppEnv {
  const appEnv = blankToUndefined(value) ?? "local";

  if (!APP_ENVS.has(appEnv as AppEnv)) {
    issues.push(`APP_ENV must be one of: ${Array.from(APP_ENVS).join(", ")}.`);
    return "local";
  }

  return appEnv as AppEnv;
}

function readUrl(value: string | undefined, appEnv: AppEnv, issues: string[]): string {
  const appUrl = blankToUndefined(value) ?? (isRemoteDeployedEnv(appEnv) ? undefined : "http://localhost:3000");

  if (!appUrl) {
    issues.push(`APP_URL is required when APP_ENV=${appEnv}.`);
    return "";
  }

  try {
    const parsed = new URL(appUrl);
    if (requiresHttps(parsed)) {
      issues.push("APP_URL must use HTTPS for a .app hostname.");
    }
    return parsed.toString().replace(/\/$/, "");
  } catch {
    issues.push("APP_URL must be a valid URL.");
    return "";
  }
}

function readMockFlags(source: EnvSource, appEnv: AppEnv, issues: string[]): Pick<RuntimeEnv, BooleanField> {
  const defaultsToMock = !isRemoteDeployedEnv(appEnv);
  const flags = {} as Pick<RuntimeEnv, BooleanField>;

  for (const field of BOOLEAN_FIELDS) {
    const value = readBoolean(source[field], defaultsToMock, field, issues);

    if (isProductionEnv(appEnv) && value) {
      issues.push(`${field} must be false when APP_ENV=production.`);
    }

    flags[field] = value;
  }

  return flags;
}

function readOptionalStrings(source: EnvSource): Partial<Pick<RuntimeEnv, OptionalStringField>> {
  const values = {} as Partial<Pick<RuntimeEnv, OptionalStringField>>;

  for (const field of OPTIONAL_STRING_FIELDS) {
    const value = blankToUndefined(source[field]);

    if (value) {
      values[field] = value;
    }
  }

  return values;
}

function readFlowPrivateKey(value: string, issues: string[]): string {
  if (!value.startsWith("base64:")) return value;
  const encoded = value.slice("base64:".length);
  if (!encoded || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) || encoded.length % 4 !== 0) {
    issues.push("META_WHATSAPP_FLOW_PRIVATE_KEY base64 value is invalid.");
    return value;
  }
  const decoded = Buffer.from(encoded, "base64").toString("utf8");
  if (!/^-----BEGIN (?:RSA )?PRIVATE KEY-----\n[\s\S]+\n-----END (?:RSA )?PRIVATE KEY-----\n?$/.test(decoded)) {
    issues.push("META_WHATSAPP_FLOW_PRIVATE_KEY base64 value must decode to a PEM private key.");
    return value;
  }
  return decoded;
}

function readOptionalUrls(source: EnvSource, issues: string[]): Partial<Pick<RuntimeEnv, OptionalUrlField>> {
  const values = {} as Partial<Pick<RuntimeEnv, OptionalUrlField>>;

  for (const field of OPTIONAL_URL_FIELDS) {
    const value = blankToUndefined(source[field]);

    if (!value) {
      continue;
    }

    try {
      const parsed = new URL(value);
      if (requiresHttps(parsed)) {
        issues.push(`${field} must use HTTPS for a .app hostname.`);
      }
      values[field] = parsed.toString().replace(/\/$/, "");
    } catch {
      issues.push(`${field} must be a valid URL when set.`);
    }
  }

  return values;
}

function requiresHttps(url: URL): boolean {
  return url.hostname.toLowerCase().endsWith(".app") && url.protocol !== "https:";
}

function readBoolean(value: string | undefined, defaultValue: boolean, field: string, issues: string[]): boolean {
  const normalized = blankToUndefined(value)?.toLowerCase();

  if (!normalized) {
    return defaultValue;
  }

  if (["true", "1", "yes"].includes(normalized)) {
    return true;
  }

  if (["false", "0", "no"].includes(normalized)) {
    return false;
  }

  issues.push(`${field} must be true or false.`);
  return defaultValue;
}

function readEnum<const T extends readonly string[]>(value: string | undefined, defaultValue: T[number], allowed: T, field: string, issues: string[]): T[number] {
  const normalized = blankToUndefined(value)?.toLowerCase();
  if (!normalized) return defaultValue;
  if (allowed.includes(normalized)) return normalized as T[number];
  issues.push(`${field} must be one of: ${allowed.join(", ")}.`);
  return defaultValue;
}

function parseDotEnvValue(rawValue: string): string {
  const trimmed = rawValue.trim();
  const quote = trimmed[0];

  if ((quote === `"` || quote === `'`) && trimmed.endsWith(quote)) {
    const inner = trimmed.slice(1, -1);
    return quote === `"` ? inner.replace(/\\n/g, "\n").replace(/\\"/g, `"`).replace(/\\\\/g, "\\") : inner;
  }

  return trimmed.replace(/\s+#.*$/, "").trim();
}

function blankToUndefined(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function requireCredentialVersion(value: string | undefined, field: string, issues: string[]): void {
  const version = blankToUndefined(value);
  if (!version) {
    issues.push(`${field} is required in production and must identify the deployed credential rotation without containing the credential.`);
  } else if (!isCredentialVersionLabel(version)) {
    issues.push(`${field} must be a non-secret version label using letters, numbers, dots, colons, slashes, underscores, or hyphens.`);
  }
}

function isStagingCredentialVersion(value: string | undefined): boolean {
  const version = blankToUndefined(value);
  return Boolean(version && isCredentialVersionLabel(version) && !/(?:^|-)unversioned$/i.test(version));
}

function isCredentialVersionLabel(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(value) && value.length <= 80
    && !(/^Bearer\b|^sk_(?:live|test)|^FLWSECK|^EA[A-Za-z0-9]{20,}/i.test(value));
}

function isSupportedRuntimeDatabaseUrl(databaseUrl: string): boolean {
  return /^postgres(?:ql)?:\/\//i.test(databaseUrl);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const env = readEnv();
  console.log(`Environment OK for ${env.APP_ENV}. Local/test provider fallbacks: ${isFullyMocked(env) ? "enabled" : "partially disabled"}.`);
  console.log(`Live integration tests: ${env.RUN_LIVE_INTEGRATION_TESTS ? "enabled" : "disabled"}.`);

  const missingLiveSecrets = missingLiveIntegrationSecretNames(env);

  if (missingLiveSecrets.length === 0) {
    console.log("Live integration secret names required by this app: present.");
  } else {
    console.log(`Live integration secret names missing locally: ${missingLiveSecrets.join(", ")}.`);
  }
}
