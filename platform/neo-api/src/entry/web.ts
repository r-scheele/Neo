import { TYPOGRAPHY_CSS } from "../shared/typography";
import { FIND_ANOTHER, findAnotherResponse } from "./find-another";
import { publicItemResponse } from "./public-item";
import { stagingPersonalItemsOn } from "./staging-personal-items";
import type { PublicItemSite } from "../commerce/public-item";
import { neoProviderRegistryResponse } from "./neo-provider-registry";
import { approveHomesStaffHandoff, HomesStaffAuthorizationError } from "../homes/homes-staff-authorization";
import { homesPhotoResponse } from "../homes/homes-photos";
import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { neoDocumentDownloadResponse } from "./neo-document-download";
import { neoBookingResponse } from "./neo-bookings";
import { neoProgrammeReportResponse } from "./neo-programme-reports";
import { costAdminGate, neoCostAdminResponse } from "./neo-cost-admin";
import { neoProfileMemoryResponse } from "./neo-profile-memory";
import type { NeoApplicationCreationPlanner } from "../neo-core/application-creation";
import { neoIndustryTemplateResponse } from "./neo-industry-templates";
import { neoApplicationCreationResponse } from "./neo-application-creation";
import { neoApplicationEditingResponse } from "./neo-application-editing";
import { neoProgrammePageResponse, type NeoProgrammePageExport } from "./neo-programme-pages";
import { resolveNeoProgrammeSession, type NeoProgrammeSessionResolver } from "./neo-programme-session";
import { neoProgrammeReviewResponse } from "./neo-programme-reviews";
import { interestResponse, interestServes, type InterestSite } from "./item-interest";
import { DELIVERY_PATH, deliveryResponse } from "./personal-delivery";
import { ownerSessionResponse, type OwnerSessionComposition } from "./owner-publication";
import { isNeoPublicRegistrationPath, neoPublicRegistrationResponse } from "./neo-public-registration";
import type { NeoDocumentInspection } from "../neo-core/document-collection";
import { abujaFootballRosterExport } from "../neo-core/football-competition";

import {
  adminDisputeCentrePage,
  adminPaymentReconciliationPage,
  adminRiskPage,
  adminVerificationQueuePage,
  adminDashboardPage,
  applyMerchantVerificationDecision,
  merchantVerificationNotificationBody,
  type AdminAuditRow,
  type AdminDashboardPage,
  type AdminDisputeCentrePage,
  type AdminDisputeRow,
  type AdminMerchantRow,
  type AdminOrderRow,
  type AdminPaymentRow,
  type AdminPaymentReconciliationPage,
  type AdminPaymentReconciliationRow,
  type AdminRiskMerchantRow,
  type AdminRiskPage,
  type AdminShipmentRow,
  type AdminVerificationMerchantRow,
  type AdminVerificationQueuePage,
  type MerchantVerificationDecision,
} from "../commerce/admin";
import { affiliateLinkByCode, affiliateLinkTargetByCode, attributeOrderToAffiliateLink, recordAffiliateClick } from "../commerce/affiliates";
import {
  adminReturnCookie,
  adminReturnPath,
  adminSessionContext,
  adminSessionCookie,
  adminSignOutCookie,
  adminVerifyPath,
  revokeAdminSession,
  sessionCsrfToken,
  ADMIN_STEP_UP_CTA,
  createAdminAuthChallenge,
  verifyAdminAuthChallenge,
  type AdminSessionContext,
} from "../commerce/admin-auth";
import { adminData, adminDoneMessage, adminPage, prefersHtml, adminReviewPage, maskPhone, refillForm, type AdminReview, type AdminViewer } from "./admin-shell";
import {
  buyerOrderSessionContext,
  buyerOrderSessionCookie,
  buyerOrderVerifyPath,
  createBuyerOrderAuthChallenge,
  buyerOrderSignInCta,
  hasRecentBuyerOrderAuthChallenge,
  recentBuyerOrderAuthChallengeIds,
  verifyBuyerOrderAuthChallenge,
} from "../commerce/buyer-auth";
import {
  catalogueSummaryForStore,
  createProduct,
  createProductVariant,
  getOrderedProductPage,
  getPublicProductPage,
  getPublicStorefront,
  hideProductForStore,
  publishProductForStore,
  sellerCatalogueForStore,
  setVariantStockForStore,
  type CatalogueSearchResult,
  type ProductVariantRecord,
  type PublicProductPage,
  type PublicStorefront,
  type SellerCatalogueItem,
  type StoreCatalogueSummary,
  updateProductForStore,
  updateProductVariantForStore,
} from "../commerce/catalog";
import { addUserRole, addressForUser, createAddress, createUser, findUserByPhoneNumber, getMerchant, getStore, getUser, setMerchantPickupAddress, storeForMerchant, type AddressRecord, type MerchantRecord, type StoreRecord, type UserRecord } from "../commerce/commerce";
import {
  sellerCustomerForMerchant,
  sellerCustomersForMerchant,
  sellerCustomerSegmentCounts,
  sellerFollowUpBody,
  sellerFollowUpPermission,
  type SellerCustomerRecord,
  type SellerCustomerSegment,
  type SellerFollowUpTemplate,
} from "../commerce/customers";
import { externalCheckoutDestination } from "../commerce/commerce-supply";
import { insertAuditLogAsync } from "../shared/audit";
import type { AppDatabase } from "../shared/db";
import { documentationPath, documentationResponseForPath } from "../shared/documentation";
import { renderDataDeletionPage, renderPrivacyPolicyPage, renderTermsPage } from "../shared/legal-pages";
import { isLegacyCommerceHostname, neoBrand, neoBrandForHostname, type NeoBrandHostnames } from "../shared/brand";
import { DISPUTE_TYPES, isDisputeStatus, isDisputeType, isOrderStatus, isPaymentMethod, type DisputeStatus, type DisputeType, type OrderStatus, type PaymentMethod, type UserRole } from "../shared/domain";
import { canTransitionReturnCaseStatus, latestReturnCaseForOrder, openReturnCase, resolveReturnCase, type ReturnCaseRecord } from "../commerce/disputes";
import { apiUrl, applicationUrl, docsUrl, effectiveLogisticsDeliveryMode, effectivePaymentDeliveryMode, isProductionEnv, isRemoteDeployedEnv, neoCommerceSiteUrl, neoHomeHref, neoHomesSiteUrl, neoLegacyCommerceSiteUrl, neoParentSiteUrl, publicSiteUrl, type RuntimeEnv } from "../shared/env";
import { assertStagingCommerceWrite } from "../commerce/staging-writes";
import { assertClosedBetaPhoneAllowed } from "../shared/closed-beta";
import { groupDealPageByCode, joinGroupDeal, type GroupDealJoinResult, type GroupDealPage } from "../commerce/group-deals";
import {
  activePayoutAccountForMerchant,
  confirmMerchantPayoutAccount,
  createIdentityProviderFromEnv,
  payoutAccountsForMerchant,
  submitMerchantPayoutAccount,
  type BankOption,
  type IdentityProvider,
  type MerchantPayoutAccount,
} from "../shared/identity";
import { normalizeNigerianWhatsAppPhone } from "../shared/phone";
import { createOutboxWhatsAppProvider } from "../shared/provider-runtime";
import { decideChargedTwice, type ChargedTwiceDecision, type AlertFacts } from "../commerce/payment-adjustments";
import { parseWhatsAppNumberRoutes } from "../shared/whatsapp-routing";
import { privacyRequestsForReview, reviewPrivacyRequest, type PrivacyRequestRecord } from "../shared/privacy";
import {
  createOrderFromVariant,
  getMerchantOrderByNumber,
  getOrder,
  getOrderByNumber,
  lockOrder,
  ordersForMerchant,
  transitionOrderStatus,
  type OrderRecord,
} from "../commerce/orders";
import {
  createPaymentProviderFromEnv,
  initiatePayment,
  initiatePaymentAsync,
  queuePaymentInitialization,
  latestPaymentReceiptForPayment,
  openPaymentForOrder,
  paymentForOrder,
  reconcilePaymentManually,
  reviewPaymentReceipt,
  submitPaymentReceipt,
  type ManualPaymentReconciliationDecision,
  type PaymentProvider,
  type PaymentRecord,
  type PaymentReceiptRecord,
} from "../shared/payments";
import { paymentAdjustmentOperationsPage, pollPaymentAdjustmentAttempt, queuePaymentRefund, type PaymentAdjustmentAttempt } from "../commerce/payment-adjustments";
import { recipientSettlementBalance, settlementNegativeBalance, type SettlementNegativeBalance } from "../shared/finance/ledger";
import {
  acknowledgeFinancialReconciliationCase,
  financialReconciliationOperationsPage,
  resolveFinancialReconciliationCase,
  type FinancialReconciliationCase,
  type FinancialReconciliationCaseEvent,
  type FinancialReconciliationPeriod,
} from "../shared/finance/reconciliation";
import { creatorPayoutsForCreator, payoutLedgerForMerchant, type PayoutLedger, type PayoutLedgerItem, type PayoutRecord } from "../commerce/payouts";
import { payoutTransferAttemptsForOwner, queuePayoutTransfer, type PayoutTransferAttempt } from "../shared/payout-execution";
import { payoutReconciliationOperationsPage, pollPayoutTransferAttempt, refreshPayoutProviderBalance, reopenPayoutTransfer, resolvePayoutTransferManually } from "../shared/payout-reconciliation";
import { disabledPayoutProvider, type PayoutProvider } from "../shared/payout-provider";
import {
  activePayoutRecipientForOwner,
  latestPayoutVerificationAttemptForOwner,
  payoutEligibilityForOwner,
  payoutVerificationQueue,
  refreshPayoutVerification,
  releasePayoutRecipientCooling,
  reviewPayoutVerification,
  startPayoutVerification,
  type PayoutEligibilityRecord,
  type PayoutRecipientRecord,
  type PayoutVerificationAttempt,
} from "../shared/payout-verification";
import { riskFlagsForMerchant, type RiskFlag } from "../shared/risk";
import { createOrderReview, reviewForOrder, type PublicReview, type ReviewRecord, type ReviewSummary } from "../commerce/reviews";
import { SELLER_SIGN_IN_CTA, createSellerAuthChallenge, sellerAuthChallengeMerchantId, sellerSessionContext, sellerSessionCookie, sellerVerifyPath, verifySellerAuthChallenge, type SellerSessionContext } from "../commerce/seller-auth";
import { SELLER_HANDOFF_LINK_PATH, sellerHandoffAccess, sellerHandoffSubject, submitSellerHandoff } from "../commerce/seller-handoff-link";
import { ScopedWebHandoffError, verifyScopedWebHandoff, type ScopedWebHandoffErrorCode } from "../shared/presentation/web-handoff";
import { CREATOR_SIGN_IN_CTA, createCreatorAuthChallenge, recentCreatorAuthChallengeIds, creatorSessionContext, creatorSessionCookie, creatorVerifyPath, verifyCreatorAuthChallenge } from "../shared/creator-auth";
import type { CreatorRecord } from "../commerce/creators";
import { applySellerOrderAction, nextSellerOrderAction, sellerOrderNoActionCopy } from "../commerce/seller-orders";
import {
  authorizeSellerCatalogConnection,
  cancelSellerCatalogImport,
  confirmSellerCatalogImport,
  createMetaSellerCatalogImportProviderFromEnv,
  latestSellerCatalogImport,
  previewSellerCatalogImport,
  revokeSellerCatalogConnection,
  sellerCatalogConnectionForMerchant,
  type SellerCatalogConnection,
  type SellerCatalogImport,
  type SellerCatalogImportProvider,
} from "../commerce/seller-catalog-import";
import { queueSellerCustomerFollowUpAction } from "../commerce/seller-conversation-actions";
import { getSellerAttentionSummary, type SellerAttentionSummary } from "../commerce/seller-attention";
import { createLogisticsProviderFromEnv, latestPendingShipmentQuote, shipmentBookingStateForQuote, shipmentForOrder, shipmentQuoteAddresses, trackingEventsForShipment, type LogisticsAddress, type LogisticsProvider, type ShipmentQuoteRecord, type ShipmentRecord, type TrackingEventRecord } from "../shared/shipments";
import { assignSupportCase, resumeSupportCase, supportQueueItems, type SupportQueueItem } from "../shared/support";
import { conversationShadowTrace, type ConversationShadowTrace } from "../shared/conversation-shadow";
import { conversationQualityDashboard, type ConversationQualityDashboard } from "../shared/conversation-quality-operations";
import { createPrivateUpload, createUploadStorageFromEnv, findPrivateUpload, privateUploadIdFromPath, privateUploadPath, productImageIdFromPath, productImagePath, removePrivateUpload, type IncomingUploadFile, type UploadStorage } from "../shared/uploads";
import { joinSellerWaitlist } from "../commerce/waitlist";
import { createMetaWhatsAppProviderFromEnv, mockWhatsAppProvider } from "../shared/whatsapp-provider";
import { sendWhatsAppMessage } from "../../../../whatsapp/neo-commerce/src/commerce-conversation";
import { type WhatsAppProvider } from "../shared/whatsapp-contracts";

type WebRequestBody = string | Buffer;

type BuyerOrderContinuation = {
  page: "dispute";
  issue?: DisputeType;
};

type WebRequestContext = {
  resolveProviderCapability?: import("../neo-core/provider-manifest").ProviderManifestRules["resolveCapability"];
  acceptLanguage?: string;
  hostname?: string;
  authorization?: string;
  contentType?: string;
  cookie?: string;
  uploadStorage?: UploadStorage;
  inspectNeoDocument?: NeoDocumentInspection;
  identityProvider?: IdentityProvider;
  payoutProvider?: PayoutProvider;
  paymentProvider?: import("../shared/payments").PaymentProvider;
  programmeSandboxPayments?: import("../shared/payments").PaymentProvider;
  logisticsProvider?: LogisticsProvider;
  whatsappProvider?: WhatsAppProvider;
  /** Open staging only. False when a sign-in link to this phone would be refused at send time. */
  /** True when this server serves the personal item review pages. */
  personalItems?: boolean;
  /** The request's Accept header. */
  accept?: string;
  canQueueSignInLink?: (db: AppDatabase, phoneNumber: string) => Promise<boolean>;
  sellerCatalogImportProvider?: SellerCatalogImportProvider;
  selectInsightHighlights?: import("../neo-core/programme-insights").NeoInsightSelector;
  neoApplicationCreationPlanner?: NeoApplicationCreationPlanner;
  linkNeoSubmission?: (scope: { workspaceId: string; submissionId: string }) => void;
  resolveNeoSession?: NeoProgrammeSessionResolver;
  /** Local and test only: owner sign-in with a mock code delivery. Absent means /sell does not exist. */
  ownerSession?: OwnerSessionComposition;
  publicItems?: PublicItemSite;
  itemInterest?: InterestSite;
  origin?: string;
  fetchSite?: string;
  formProof?: string;
  withPhoto?: import("./personal-item-pages").WithOwnerPhoto;
};

export type WebResponse = {
  status: number;
  contentType: string;
  body: string | Buffer;
  compress?: boolean;
  headers?: Record<string, string>;
  operationError?: Error;
};

export type CheckoutResult = {
  buyer: UserRecord;
  deliveryAddressId: string;
  order: OrderRecord;
  payment: PaymentRecord;
};

type CheckoutInput = {
  buyerName: string;
  phoneNumber: string;
  line1: string;
  city: string;
  state: string;
  quantity?: number;
  paymentMethod: PaymentMethod;
  affiliateCode?: string;
  /** New on every page Neo shows, so the same form sent twice can be told from a second order. */
  checkoutKey?: string;
};

type DisputeInput = {
  buyerPhoneNumber: string;
  type: DisputeType;
  buyerClaim: string;
  evidenceUrls: string[];
};

type DisputeFormInput = Omit<DisputeInput, "evidenceUrls"> & {
  evidenceFile: IncomingUploadFile;
};

type ReviewInput = {
  comment?: string;
  rating: number;
};

type GroupDealJoinInput = {
  buyerName: string;
  phoneNumber: string;
  line1: string;
  city: string;
  state: string;
};

type SellerWaitlistInput = {
  phoneNumber: string;
  consent: boolean;
  source?: string;
};

const OPS_ADMIN_ROLES: UserRole[] = ["ops_admin", "super_admin"];
const PROGRAMME_PAGE_EXPORTS: readonly NeoProgrammePageExport[] = [abujaFootballRosterExport];
const CSRF_FIELD_NAME = "csrfToken";
/** The landing pages are plain files, so the server puts the shared type system into them. */
function landingPage(name: string): string {
  return readFileSync(new URL(`../../../../landing/${name}`, import.meta.url), "utf8").replace("/* __NEO_TYPOGRAPHY__ */", TYPOGRAPHY_CSS);
}
const NEO_LANDING_PAGE = landingPage("landing-parent.html");
const NEO_NOT_FOUND_PAGE = landingPage("landing-404.html");
const SEED_CATALOGUE_ASSET_ROOT = resolve(fileURLToPath(new URL("../../assets/seed/catalogue/", import.meta.url)));
const LANDING_CITY_ROOT = resolve(fileURLToPath(new URL("../../../../landing/city/", import.meta.url)));
const LANDING_CITY_CONTENT_TYPES: Record<string, string> = {
  ".js": "text/javascript; charset=utf-8",
  ".wasm": "application/wasm",
  ".riv": "application/octet-stream",
  ".jpg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".avif": "image/avif",
};
/** Every servable file of the Neo city landing page, read once at start-up. Sources and notes are not served. */
const { assets: LANDING_CITY_ASSETS, version: LANDING_CITY_ASSET_VERSION } = loadLandingCityAssets();
const PUBLIC_ASSETS = new Map<string, { body: Buffer; contentType: string }>([
  ["/assets/web/neo-web-system.css", { body: readFileSync(new URL("../../assets/web/neo-web-system.css", import.meta.url)), contentType: "text/css; charset=utf-8" }],
  ["/assets/web/neo-scroll-motion.js", { body: readFileSync(new URL("../../assets/web/neo-scroll-motion.js", import.meta.url)), contentType: "text/javascript; charset=utf-8" }],
  ["/assets/brand/neo/neo-logo.png", { body: readFileSync(new URL("../../assets/brand/neo/neo-logo.png", import.meta.url)), contentType: "image/png" }],
  ["/assets/brand/neo/neo-mark.png", { body: readFileSync(new URL("../../assets/brand/neo/neo-mark.png", import.meta.url)), contentType: "image/png" }],
  ["/assets/brand/commerce/neo-commerce-logo.png", { body: readFileSync(new URL("../../assets/brand/commerce/neo-commerce-logo.png", import.meta.url)), contentType: "image/png" }],
  ["/assets/brand/commerce/neo-commerce-mark.png", { body: readFileSync(new URL("../../assets/brand/commerce/neo-commerce-mark.png", import.meta.url)), contentType: "image/png" }],
  ["/assets/brand/homes/neo-homes-logo.png", { body: readFileSync(new URL("../../assets/brand/homes/neo-homes-logo.png", import.meta.url)), contentType: "image/png" }],
  ["/assets/brand/homes/neo-homes-mark.png", { body: readFileSync(new URL("../../assets/brand/homes/neo-homes-mark.png", import.meta.url)), contentType: "image/png" }],
  ["/assets/swagger-ui/swagger-ui.css", { body: readFileSync(new URL("../../node_modules/swagger-ui-dist/swagger-ui.css", import.meta.url)), contentType: "text/css; charset=utf-8" }],
  ["/assets/swagger-ui/swagger-ui-bundle.js", { body: readFileSync(new URL("../../node_modules/swagger-ui-dist/swagger-ui-bundle.js", import.meta.url)), contentType: "text/javascript; charset=utf-8" }],
  ["/assets/landing/buyer-entry.jpg", { body: readFileSync(new URL("../../../../landing/assets/buyer-entry.jpg", import.meta.url)), contentType: "image/jpeg" }],
  ["/assets/landing/buyer-entry.png", { body: readFileSync(new URL("../../../../landing/assets/buyer-entry.png", import.meta.url)), contentType: "image/png" }],
  ["/assets/landing/seller-entry.jpg", { body: readFileSync(new URL("../../../../landing/assets/seller-entry.jpg", import.meta.url)), contentType: "image/jpeg" }],
  ["/assets/landing/seller-entry.png", { body: readFileSync(new URL("../../../../landing/assets/seller-entry.png", import.meta.url)), contentType: "image/png" }],
  ["/assets/landing/neo-conversation-hero-v3.jpg", { body: readFileSync(new URL("../../../../landing/assets/neo-conversation-hero-v3.jpg", import.meta.url)), contentType: "image/jpeg" }],
  ["/assets/landing/neo-conversation-hero-v3-800.jpg", { body: readFileSync(new URL("../../../../landing/assets/neo-conversation-hero-v3-800.jpg", import.meta.url)), contentType: "image/jpeg" }],
  ["/assets/landing/neo-main-street.avif", { body: readFileSync(new URL("../../../../landing/assets/neo-main-street.avif", import.meta.url)), contentType: "image/avif" }],
  ["/assets/landing/neo-main-street-768.avif", { body: readFileSync(new URL("../../../../landing/assets/neo-main-street-768.avif", import.meta.url)), contentType: "image/avif" }],
  ["/assets/landing/neo-main-street.jpg", { body: readFileSync(new URL("../../../../landing/assets/neo-main-street.jpg", import.meta.url)), contentType: "image/jpeg" }],
  ["/assets/landing/neo-commerce-conversation-v2.jpg", { body: readFileSync(new URL("../../../../landing/assets/neo-commerce-conversation-v2.jpg", import.meta.url)), contentType: "image/jpeg" }],
  ["/assets/landing/neo-commerce-conversation-v2-800.jpg", { body: readFileSync(new URL("../../../../landing/assets/neo-commerce-conversation-v2-800.jpg", import.meta.url)), contentType: "image/jpeg" }],
  ["/assets/landing/neo-homes-conversation-v2.jpg", { body: readFileSync(new URL("../../../../landing/assets/neo-homes-conversation-v2.jpg", import.meta.url)), contentType: "image/jpeg" }],
  ["/assets/landing/neo-homes-conversation-v2-800.jpg", { body: readFileSync(new URL("../../../../landing/assets/neo-homes-conversation-v2-800.jpg", import.meta.url)), contentType: "image/jpeg" }],
]);

export type OrderTrackingPage = {
  order: OrderRecord;
  merchant: MerchantRecord;
  store: StoreRecord;
  payment?: PaymentRecord;
  paymentReceipt?: PaymentReceiptRecord;
  review?: ReviewRecord;
  shipment?: ShipmentRecord;
  trackingEvents: TrackingEventRecord[];
};

export type OrderDisputePage = OrderTrackingPage & {
  returnCase?: ReturnCaseRecord;
};

export type SellerDashboardPage = {
  catalogue: StoreCatalogueSummary;
  merchant: MerchantRecord;
  pickupAddress?: AddressRecord;
  store?: StoreRecord;
  user: UserRecord;
  payoutAccount?: MerchantPayoutAccount;
  attention?: SellerAttentionSummary;
};

export type SellerAttentionPage = SellerDashboardPage & { attention: SellerAttentionSummary };

export type SellerPayoutAccountPage = SellerDashboardPage & {
  accounts: MerchantPayoutAccount[];
  banks: BankOption[];
};

export type SellerCataloguePage = SellerDashboardPage & {
  items: SellerCatalogueItem[];
};

export type SellerCatalogConnectionPage = SellerDashboardPage & {
  connection?: SellerCatalogConnection;
  latestImport?: SellerCatalogImport;
  metaAppId: string;
  embeddedSignupConfigId: string;
};

export type SellerOrderListItem = {
  buyer: UserRecord;
  order: OrderRecord;
  payment?: PaymentRecord;
  shipment?: ShipmentRecord;
};

export type SellerOrdersPage = SellerDashboardPage & {
  filterStatus?: OrderStatus;
  orders: SellerOrderListItem[];
  statusCounts: Partial<Record<OrderStatus, number>>;
};

export type SellerOrderDetailPage = SellerDashboardPage &
  SellerOrderListItem & {
    orderStore: StoreRecord;
    trackingEvents: TrackingEventRecord[];
    pendingQuote?: ShipmentQuoteRecord;
    dispatchAddresses?: { pickup: LogisticsAddress; delivery: LogisticsAddress };
    dispatchBookingState?: Awaited<ReturnType<typeof shipmentBookingStateForQuote>>;
  };

export type SellerPayoutsPage = SellerDashboardPage & {
  ledger: PayoutLedger;
  balances: SellerEarningsBalances;
  balanceFilter?: SellerEarningsFilter;
  riskFlags: RiskFlag[];
  eligibility?: PayoutEligibilityRecord;
  recipient?: PayoutRecipientRecord;
  attempts: PayoutTransferAttempt[];
  transfersEnabled: boolean;
  negativeBalance: SettlementNegativeBalance;
  sandboxPayouts?: boolean;
};

export type SellerEarningsFilter = "held" | "eligible" | "pending" | "paid" | "reversed" | "disputed";

export type SellerEarningsBalances = {
  currency: "NGN";
  held: number;
  eligible: number;
  pending: number;
  paid: number;
  reversed: number;
  disputed: number;
};

export type SellerPayoutReview = {
  payoutId: string;
  confirmationToken: string;
};

export type CreatorPayoutsPage = {
  creator: CreatorRecord;
  payouts: PayoutRecord[];
  eligibility?: PayoutEligibilityRecord;
  recipient?: PayoutRecipientRecord;
  attempts: PayoutTransferAttempt[];
  transfersEnabled: boolean;
  negativeBalance: SettlementNegativeBalance;
  sandboxPayouts?: boolean;
};

export type SellerCustomersPage = SellerDashboardPage & {
  counts: Record<"all" | SellerCustomerSegment, number>;
  customers: SellerCustomerRecord[];
  segment?: SellerCustomerSegment;
};

export type SellerFollowUpReview = {
  buyerId: string;
  template: SellerFollowUpTemplate;
  recipient: string;
  message: string;
  reason: string;
  token: string;
};

export async function webResponseForRequest(
  db: AppDatabase,
  env: RuntimeEnv,
  method: string | undefined,
  requestUrl: string | undefined,
  rawBody?: WebRequestBody,
  request?: WebRequestContext,
): Promise<WebResponse | undefined> {
  const url = new URL(requestUrl ?? "/", applicationUrl(env));
  if (url.pathname.startsWith("/i/") || (request?.publicItems && url.pathname === FIND_ANOTHER)) {
    if (!request?.publicItems || !(request.publicItems.deployed ? stagingPersonalItemsOn(env) : ["local", "test"].includes(env.APP_ENV))) return undefined;
    const interest = request.itemInterest && interestServes(env, request.itemInterest)
      && request.publicItems.origin === new URL(applicationUrl(env)).origin ? request.itemInterest : undefined;
    if (url.pathname === FIND_ANOTHER) {
      if (!interest || url.search || (method !== "GET" && method !== "POST")) return undefined;
      return findAnotherResponse(db, env, request.publicItems, interest, method, {
        body: bodyText(rawBody), contentType: request.contentType, cookie: request.cookie,
        origin: request.origin, fetchSite: request.fetchSite,
      }, personalShell);
    }
    return publicItemResponse(db, request.publicItems, method ?? "", url.pathname, interest, env.APP_ENV);
  }
  const resolveNeoSession: NeoProgrammeSessionResolver = request?.resolveNeoSession
    ?? ((seller) => resolveNeoProgrammeSession(db, seller, request?.cookie, env.AUTH_SESSION_SECRET));
  const document = /^\/(workspace|seller)\/documents\/([A-Za-z0-9_-]{1,200})\/([A-Za-z0-9_-]{1,200})$/.exec(url.pathname);
  if (document) {
    return await neoDocumentDownloadResponse(db, {
      method: method ?? "", workspaceId: document[2]!, versionId: document[3]!, seller: document[1] === "seller",
      resolveSession: resolveNeoSession, authorization: request?.authorization,
    });
  }
  const registration = isNeoPublicRegistrationPath(url.pathname);
  if (method !== "GET" && method !== "POST") {
    return registration
      ? { status: 405, contentType: "text/plain; charset=utf-8", body: "Method not allowed.", headers: { Allow: "GET, POST" } }
      : undefined;
  }

  const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  if (registration) {
    return await neoPublicRegistrationResponse(db, env, method, parts, url.searchParams, {
      body: rawBody, cookie: request?.cookie, contentType: request?.contentType, acceptLanguage: request?.acceptLanguage,
      storage: request?.uploadStorage, inspect: request?.inspectNeoDocument,
      programmeSandboxPayments: request?.programmeSandboxPayments, linkSubmission: request?.linkNeoSubmission,
    });
  }
  const textBody = bodyText(rawBody);
  if (request?.itemInterest && url.pathname === DELIVERY_PATH && interestServes(env, request.itemInterest)) {
    const response = await deliveryResponse(db, env, method, url.searchParams, request.itemInterest, {
      body: textBody, contentType: request.contentType, cookie: request.cookie, origin: request.origin, fetchSite: request.fetchSite,
    }, personalShell, new URL(applicationUrl(env)).origin);
    if (response) return response;
  }
  if (request?.itemInterest && (url.pathname === "/interest" || url.pathname === "/interest/continue")) {
    const response = await interestResponse(db, env, method, url.searchParams, request.itemInterest, {
      body: textBody, contentType: request.contentType, cookie: request.cookie, origin: request.origin, fetchSite: request.fetchSite,
    }, personalShell, new URL(applicationUrl(env)).origin, undefined, url.pathname === "/interest/continue" || undefined);
    if (response) return response;
  }
  if (request?.ownerSession && /^\/(sell|admin\/personal-items)(\/|$)/.test(url.pathname)) {
    const owner = await ownerSessionResponse(db, env, new URL(applicationUrl(env)).origin, method, url.pathname, request.ownerSession, {
      body: textBody, contentType: request.contentType, cookie: request.cookie, origin: request.origin, fetchSite: request.fetchSite,
      formProof: request.formProof, withPhoto: request.withPhoto,
    }, personalShell, request.publicItems);
    if (owner) return owner;
  }
  const brandHosts = neoBrandHostnames(env);
  const requestHostname = request?.hostname ?? url.hostname;

  // A legacy host that is also configured as a current host must not redirect, or it would loop.
  if (method === "GET" && !neoBrandForHostname(requestHostname, brandHosts) && isLegacyCommerceHostname(requestHostname, brandHosts)) {
    return redirectResponse(new URL(`${url.pathname}${url.search}`, neoCommerceSiteUrl(env)).toString(), { "X-Robots-Tag": "noindex" }, 308);
  }

  if (method === "GET" && url.pathname === "/robots.txt") return textResponse(robotsText(env, requestHostname, brandHosts));
  if (method === "GET" && url.pathname === "/sitemap.xml") return xmlResponse(sitemapXml(env, requestHostname, brandHosts));

  const publicAsset = method === "GET" ? PUBLIC_ASSETS.get(url.pathname) : undefined;
  if (publicAsset) {
    return {
      status: 200,
      contentType: publicAsset.contentType,
      body: publicAsset.body,
      headers: { "Cache-Control": "public, max-age=86400" },
    };
  }

  const cityAsset = method === "GET" ? LANDING_CITY_ASSETS.get(url.pathname) : undefined;
  if (cityAsset) {
    const immutable = cityAsset.versioned && url.searchParams.get("v") === LANDING_CITY_ASSET_VERSION;
    return {
      status: 200,
      contentType: cityAsset.contentType,
      body: cityAsset.body,
      headers: {
        "Cache-Control": immutable ? "public, max-age=31536000, immutable" : cityAsset.cacheControl,
        "X-Content-Type-Options": "nosniff",
      },
    };
  }

  if (method === "GET" && url.pathname.startsWith("/assets/seed/catalogue/")) {
    const asset = seedCatalogueAsset(url.pathname);
    if (asset) return asset;
  }

  if (method === "GET" && url.pathname.startsWith("/assets/")) {
    return { status: 404, contentType: "text/plain; charset=utf-8", body: "Not found.\n" };
  }

  if (parts.length === 0 && method === "GET") {
    const brandId = neoBrandForHostname(requestHostname, brandHosts);
    if (brandId === "commerce" || brandId === "homes") return redirectResponse(neoParentSiteUrl(env), { "X-Robots-Tag": "noindex" }, 302);
    return htmlResponse(parentLandingPage(env));
  }

  // Commerce and Homes have no public page. Old links to them open the Neo homepage.
  if (method === "GET" && parts.length === 1 && (parts[0] === "commerce" || parts[0] === "homes")) {
    return redirectResponse(neoHomeHref(env), { "X-Robots-Tag": "noindex" }, 302);
  }

  if (method === "GET" && parts[0] === "docs") {
    const response = documentationResponseForPath(env, url.pathname, { localPrefix: true });
    return { status: response.status, contentType: response.contentType, body: response.body };
  }

  if (method === "GET" && parts.length === 1) {
    if (parts[0] === "privacy") return htmlResponse(renderPrivacyPolicyPage(escapeAttr(documentationPath(env))));
    if (parts[0] === "terms") return htmlResponse(renderTermsPage(escapeAttr(documentationPath(env))));
    if (parts[0] === "data-deletion") return htmlResponse(renderDataDeletionPage(escapeAttr(documentationPath(env))));
  }

  if (method === "GET" && parts[0] === "homes" && (parts[1] === "photos" || parts[1] === "videos") && parts.length === 3) return await homesPhotoResponse(db,env,url,request?.uploadStorage);


  if (parts[0] === "admin" && parts[1] === "provider-registry") {
    const registry = await neoProviderRegistryResponse(db, env, {
      method, parts: parts.slice(2), search: url.searchParams, rawBody: textBody,
      resolveCapability: request?.resolveProviderCapability,
      contentType: request?.contentType, cookie: request?.cookie,
      csrfToken: (id) => csrfTokenForSession(id, env.AUTH_SESSION_SECRET),
      validCsrf: (token, id) => validCsrfToken(token, id, env.AUTH_SESSION_SECRET),
    });
    // A browser gets a page; API clients keep the JSON contract.
    if (method !== "GET" || parts.length !== 2 || !prefersHtml(request?.accept)) return registry;
    const viewer = await adminViewer(db, env, request);
    const { csrfToken: _token, ...listed } = JSON.parse(String(registry.body)) as { csrfToken?: string };
    return htmlResponseWithStatus(registry.status, adminPage({ title: "Provider registry", viewer, active: "providers", body: registry.status === 200
      ? `<h1>Provider registry</h1><p class="lede">Reviewed provider settings. Changes are made through the registry API.</p><section class="seller-panel">${adminData(listed)}</section>`
      : `<h1>You don't have access to this page</h1><p class="error" role="alert">A current super admin session is required.</p><p><a class="secondary button" href="${viewer ? "/admin" : "/admin/claim?next=/admin/provider-registry"}">${viewer ? "Back to overview" : "Sign in"}</a></p>` }));
  }

  if (parts[0] === "admin") {
    return adminWebResponse(db, env, method, parts, url, textBody, request);
  }

  if ((parts[0] === "workspace" || parts[0] === "seller") && parts[1] === "reports") {
    return await neoProgrammeReportResponse(db, method, parts, url.searchParams, {
      resolveSession: resolveNeoSession, secret: env.AUTH_SESSION_SECRET, body: textBody, contentType: request?.contentType,
      selectInsightHighlights: request?.selectInsightHighlights, copyConfig: env.NEO_PUBLIC_REGISTRATION_COPY,
    });
  }

  if ((parts[0] === "workspace" || parts[0] === "seller") && parts[1] === "profile-memory") {
    return await neoProfileMemoryResponse(db, method, parts, {
      resolveSession: resolveNeoSession, secret: env.AUTH_SESSION_SECRET, body: textBody, contentType: request?.contentType,
    });
  }

  if (parts[0] === "seller" && parts[1] === "bookings") {
    return await neoBookingResponse(db, method, parts, {
      resolveSession: resolveNeoSession, body: textBody, contentType: request?.contentType,
    });
  }

  if ((parts[0] === "workspace" || parts[0] === "seller") && parts[1] === "reviews") {
    return await neoProgrammeReviewResponse(db, method, parts, url.searchParams, {
      resolveSession: resolveNeoSession, secret: env.AUTH_SESSION_SECRET, body: textBody, contentType: request?.contentType,
      copyConfig: env.NEO_PUBLIC_REGISTRATION_COPY,
    });
  }

  if (parts[0] === "workspace" && (parts.length === 1 || parts[1] === "programmes")) {
    return await neoProgrammePageResponse(db, method, parts, url.searchParams, resolveNeoSession, PROGRAMME_PAGE_EXPORTS, env.NEO_PUBLIC_REGISTRATION_COPY,
      { secret: env.AUTH_SESSION_SECRET, body: textBody, contentType: request?.contentType });
  }

  if (parts[0] === "seller") {
    if (parts[1] === "programmes" && parts[3] === "templates" && (method === "GET" ? parts.length === 4 : parts.length === 5)) {
      return await neoIndustryTemplateResponse(db, {
        workspaceId: parts[2]!, method, step: parts[4], body: textBody, contentType: request?.contentType,
        secret: env.AUTH_SESSION_SECRET, resolveSession: resolveNeoSession,
      });
    }
    if (parts[1] === "programmes" && parts[3] === "create" && (method === "GET" ? parts.length === 4 : parts.length === 5)) {
      return await neoApplicationCreationResponse(db, env, {
        workspaceId: parts[2]!, method, step: parts[4], body: textBody, resolveSession: resolveNeoSession, contentType: request?.contentType,
      }, request?.neoApplicationCreationPlanner);
    }
    if (parts[1] === "programmes" && parts[3] === "definitions" && (
      method === "GET" ? parts.length === 6 && (parts[5] === "edit" || parts[5] === "payments")
        : parts.length === 7 && parts[5] === "edit"
    )) {
      return await neoApplicationEditingResponse(db, env.AUTH_SESSION_SECRET, {
        workspaceId: parts[2]!, definitionId: parts[4]!, method, step: parts[6], versionId: url.searchParams.get("version") ?? undefined,
        report: parts[5] === "payments", copyConfig: env.NEO_PUBLIC_REGISTRATION_COPY, offset: url.searchParams.get("offset") ?? undefined,
        body: textBody, resolveSession: resolveNeoSession, contentType: request?.contentType,
      });
    }
    if (parts[1] === "programmes") {
      return await neoProgrammePageResponse(db, method, parts, url.searchParams, resolveNeoSession, PROGRAMME_PAGE_EXPORTS, env.NEO_PUBLIC_REGISTRATION_COPY,
        { secret: env.AUTH_SESSION_SECRET, body: textBody, contentType: request?.contentType });
    }
    return sellerWebResponse(db, env, method, parts, url, rawBody ?? "", request?.cookie, request?.identityProvider, request?.payoutProvider, request?.logisticsProvider, request?.whatsappProvider, request?.uploadStorage, request?.contentType, request?.sellerCatalogImportProvider, request);
  }

  if (parts.length === 2 && parts[0] === "product-images" && method === "GET") {
    return publishedProductImageResponse(db, requestUploadStorage(env, request), parts[1] ?? "");
  }

  if (parts[0] === "creator") {
    return creatorWebResponse(db, env, method, parts, url, textBody, request);
  }

  if (parts[0] === "r" && parts[1] === "external" && parts.length === 3 && method === "GET") {
    const destination = await externalCheckoutDestination(db, parts[2] ?? "");
    return destination
      ? redirectResponse(destination, { "X-Robots-Tag": "noindex, nofollow", "Cache-Control": "no-store" })
      : notFoundResponse("That external checkout link is no longer current. Return to Neo to search again.");
  }

  if (parts[0] === "r" && parts.length === 2 && method === "GET") {
    const target = await affiliateLinkTargetByCode(db, parts[1] ?? "");

    if (!target) {
      return notFoundResponse("We could not find that creator link.");
    }

    await recordAffiliateClick(db, target.link.code, { path: url.pathname });
    return redirectResponse(`/stores/${encodeURIComponent(target.storeSlug)}/products/${encodeURIComponent(target.productId)}?ref=${encodeURIComponent(target.link.code)}`);
  }

  if (parts[0] === "deals" && parts.length === 2) {
    const page = await groupDealPageByCode(db, parts[1] ?? "");

    if (!page) {
      return notFoundResponse("We could not find that group deal.");
    }

    if (method === "GET") {
      return htmlResponse(renderGroupDealPage(page));
    }

    try {
      const groupDealInput = parseGroupDealJoinForm(textBody);
      if (env.APP_ENV !== "staging") await assertClosedBetaPhoneAllowed(db, env, groupDealInput.phoneNumber);
      const result = await submitGroupDealJoin(db, page, groupDealInput, env);
      return {
        status: 201,
        contentType: "text/html; charset=utf-8",
        body: renderGroupDealPage(result.page, undefined, groupDealJoinNotice(result)),
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Group deal join failed.";
      return { status: 400, contentType: "text/html; charset=utf-8", body: renderGroupDealPage(await groupDealPageByCode(db, page.deal.code) ?? page, message) };
    }
  }

  if (parts[0] === "orders") {
    return buyerOrderWebResponse(db, env, method, parts, url, rawBody ?? "", request);
  }

  if (parts[0] === "waitlist" && parts.length === 1) {
    if (method === "GET") {
      return htmlResponse(renderSellerWaitlistPage());
    }

    try {
      const result = await joinSellerWaitlist(db, parseSellerWaitlistForm(textBody));
      const notice = result.duplicate ? "You are already on the seller waitlist. We will use this WhatsApp number for updates." : "You are on the seller waitlist. We will send early access updates on WhatsApp.";

      return { status: result.duplicate ? 200 : 201, contentType: "text/html; charset=utf-8", body: renderSellerWaitlistPage(undefined, notice) };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Waitlist signup failed.";
      return { status: 400, contentType: "text/html; charset=utf-8", body: renderSellerWaitlistPage(message) };
    }
  }

  if (parts[0] !== "stores") {
    if (method === "GET" && neoBrandForHostname(requestHostname, brandHosts) === "neo") {
      return { status: 404, contentType: "text/html; charset=utf-8", body: NEO_NOT_FOUND_PAGE };
    }
    return undefined;
  }

  if (parts.length === 2) {
    const storefront = await getPublicStorefront(db, parts[1] ?? "");
    return storefront ? htmlResponse(renderStoreCataloguePage(storefront, env.PUBLIC_WHATSAPP_PHONE_NUMBER)) : notFoundResponse("We could not find that store yet.");
  }

  if (parts.length === 4 && parts[2] === "products") {
    const productPage = await getPublicProductPage(db, parts[1] ?? "", parts[3] ?? "");
    return productPage ? htmlResponse(renderProductDetailPage(productPage, url.searchParams.get("ref") ?? undefined, env.PUBLIC_WHATSAPP_PHONE_NUMBER)) : notFoundResponse("We could not find that product yet.");
  }

  if (parts.length === 5 && parts[2] === "products" && parts[4] === "checkout") {
    const listedPage = await getPublicProductPage(db, parts[1] ?? "", parts[3] ?? "");
    const affiliateCode = optionalText(url.searchParams.get("ref") ?? undefined);
    // Looked up after the listed page: the form's own order may have just taken the last item.
    const productPage = (method === "GET" ? undefined : await pageOrderedWithSameForm(db, parts[1] ?? "", parts[3] ?? "", textBody, affiliateCode)) ?? listedPage;

    if (!productPage) {
      return notFoundResponse("We could not find that product for checkout.");
    }

    if (method === "GET") {
      return htmlResponse(renderCheckoutPage(productPage, undefined, url.searchParams.get("ref") ?? undefined));
    }

    try {
      const input = parseCheckoutForm(textBody);
      if (env.APP_ENV !== "staging") await assertClosedBetaPhoneAllowed(db, env, input.phoneNumber);
      const checkout = await submitCheckoutForEnv(db, env, productPage, {
        ...input,
        affiliateCode: input.affiliateCode ?? affiliateCode,
      }, request?.paymentProvider);
      return { status: 201, contentType: "text/html; charset=utf-8", body: renderCheckoutConfirmationPage(productPage, checkout, env.PUBLIC_WHATSAPP_PHONE_NUMBER) };
    } catch (error) {
      if (error instanceof CheckoutAlreadySentError && !listedPage) return notFoundResponse(error.message);
      if (error instanceof CheckoutWithoutPaymentError) return checkoutTryAgainResponse(productPage, error.message, affiliateCode, new URLSearchParams(textBody));
      const message = error instanceof CheckoutAlreadySentError ? `${error.message} Press "Create order" only if you want to order again.` : error instanceof Error ? error.message : "Checkout failed.";
      return { status: 400, contentType: "text/html; charset=utf-8", body: renderCheckoutPage(listedPage ?? productPage, message, url.searchParams.get("ref") ?? undefined) };
    }
  }

  return notFoundResponse("That Neo page does not exist yet.");
}

function loadLandingCityAssets(): {
  assets: Map<string, { body: Buffer; contentType: string; cacheControl: string; versioned: boolean }>;
  version: string;
} {
  const assets = new Map<string, { body: Buffer; contentType: string; cacheControl: string; versioned: boolean }>();
  if (!existsSync(LANDING_CITY_ROOT)) return { assets, version: "0" };
  const rawFiles: Array<{ urlPath: string; prefix: string; extension: string; body: Buffer; contentType: string }> = [];
  const walk = (directory: string, prefix: string) => {
    for (const name of readdirSync(directory).sort()) {
      if (name.startsWith(".") || name === "src") continue;
      const path = resolve(directory, name);
      if (statSync(path).isDirectory()) {
        walk(path, `${prefix}${name}/`);
        continue;
      }
      const extension = name.slice(name.lastIndexOf(".")).toLowerCase();
      const contentType = LANDING_CITY_CONTENT_TYPES[extension];
      if (!contentType) continue;
      rawFiles.push({
        urlPath: `/assets/landing/city/${prefix}${name}`,
        prefix,
        extension,
        body: readFileSync(path),
        contentType,
      });
    }
  };
  walk(LANDING_CITY_ROOT, "");
  const hash = createHash("sha256");
  for (const file of rawFiles) {
    if (file.extension === ".js" && !file.prefix.startsWith("vendor/")) {
      hash.update(file.urlPath).update("\0").update(file.body).update("\0");
    }
  }
  const version = hash.digest("hex").slice(0, 10);
  for (const file of rawFiles) {
    const versioned = file.extension === ".js" && !file.prefix.startsWith("vendor/");
    const body = versioned
      ? Buffer.from(
          file.body
            .toString("utf8")
            .replace(/(from\s*["']|import\(\s*["'])(\.\/[\w.-]+\.js)(["'])/g, `$1$2?v=${version}$3`),
          "utf8",
        )
      : file.body;
    // Versioned module URLs receive immutable caching; unversioned .js URLs revalidate quickly.
    const cacheControl = file.extension === ".js" ? "public, max-age=60, must-revalidate" : "public, max-age=86400";
    assets.set(file.urlPath, { body, contentType: file.contentType, cacheControl, versioned });
  }
  return { assets, version };
}

function seedCatalogueAsset(pathname: string): WebResponse | undefined {
  const relativePath = decodeURIComponent(pathname.slice("/assets/seed/catalogue/".length));
  const assetPath = resolve(SEED_CATALOGUE_ASSET_ROOT, relativePath);

  if (!assetPath.startsWith(`${SEED_CATALOGUE_ASSET_ROOT}${sep}`) || !assetPath.endsWith(".webp")) return undefined;

  try {
    return {
      status: 200,
      contentType: "image/webp",
      body: readFileSync(assetPath),
      headers: { "Cache-Control": "public, max-age=31536000, immutable" },
    };
  } catch {
    return undefined;
  }
}

async function buyerOrderWebResponse(
  db: AppDatabase,
  env: RuntimeEnv,
  method: string,
  parts: string[],
  url: URL,
  rawBody: WebRequestBody,
  request: WebRequestContext | undefined,
): Promise<WebResponse> {
  const orderNumber = parts[1] ?? "";
  const textBody = bodyText(rawBody);
  const uploadStorage = requestUploadStorage(env, request);

  if (parts.length === 3 && parts[2] === "verify" && method === "GET") {
    if (!env.AUTH_SESSION_SECRET) {
      return serverErrorResponse("Buyer order sessions are not configured.");
    }

    try {
      const verifiedSession = await verifyBuyerOrderAuthChallenge(db, url.searchParams.get("token") ?? "");
      const order = await getOrder(db, verifiedSession.orderId);
      const continuation = buyerOrderContinuation(url);
      return redirectResponse(continuation?.page === "dispute" ? orderDisputePath(order, continuation.issue) : orderTrackingPath(order), {
        "Set-Cookie": buyerOrderSessionCookie(verifiedSession, env.AUTH_SESSION_SECRET, { secure: isRemoteDeployedEnv(env) }),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Order link failed.";
      return { status: 400, contentType: "text/html; charset=utf-8", body: renderBuyerOrderClaimPage(orderNumber, message) };
    }
  }

  if (parts.length === 4 && parts[2] === "uploads" && method === "GET") {
    const order = await getOrderByNumber(db, orderNumber);
    if (!order) {
      return notFoundResponse("We could not find that order yet.");
    }
    const session = await buyerOrderSessionContext(db, request?.cookie, env.AUTH_SESSION_SECRET, orderNumber);
    if (!session) {
      return forbiddenResponse("Verify this order before opening proof files.");
    }
    return privateUploadResponse(db, uploadStorage, parts[3] ?? "", { orderId: order.id });
  }

  if (parts.length !== 2 && !(parts.length === 3 && (parts[2] === "dispute" || parts[2] === "receipt" || parts[2] === "review"))) {
    return notFoundResponse("That order page does not exist yet.");
  }

  if (!await getOrderByNumber(db, orderNumber)) {
    return notFoundResponse("We could not find that order yet.");
  }

  const session = await buyerOrderSessionContext(db, request?.cookie, env.AUTH_SESSION_SECRET, orderNumber);

  if (parts.length === 2) {
    if (method === "POST") {
      if (!env.AUTH_SESSION_SECRET) {
        return serverErrorResponse("Buyer order sessions are not configured.");
      }

      try {
        const form = parseBuyerOrderClaimForm(textBody);
        const continuation = buyerOrderContinuation(url);
        const alreadySent = await withSignInQueue(db, env, form.phoneNumber, async (tx, guard) => {
          const pending = guard
            ? await signInLinkOnItsWay(tx, "buyer-order-challenge", await recentBuyerOrderAuthChallengeIds(tx, orderNumber, form.phoneNumber),
                continuation ? new URLSearchParams({ next: continuation.page, ...(continuation.issue ? { issue: continuation.issue } : {}) }).toString() : "")
            : !continuation && await hasRecentBuyerOrderAuthChallenge(tx, orderNumber, form.phoneNumber);
          if (pending) return true;
          const challenge = await createBuyerOrderAuthChallenge(tx, orderNumber, form.phoneNumber);
          if (await signInLinkCanBeSent(tx, challenge.phoneNumber, request)) await sendBuyerOrderMagicLink(tx, env, challenge.phoneNumber, orderNumber, buyerOrderVerifyPathForContinuation(challenge, continuation), challenge.id, request?.whatsappProvider);
          return false;
        });
        const notice = alreadySent ? "A secure link was already sent. Check the latest Neo message in WhatsApp." : "Check WhatsApp for your secure order link.";
        return { status: 202, contentType: "text/html; charset=utf-8", body: renderBuyerOrderClaimPage(orderNumber, undefined, notice) };
      } catch (error) {
        const message = error instanceof Error ? error.message : "Order access failed.";
        if (message.includes("does not match")) {
          return { status: 202, contentType: "text/html; charset=utf-8", body: renderBuyerOrderClaimPage(orderNumber, undefined, "If the details match, we will send a secure order link on WhatsApp.") };
        }
        return { status: 400, contentType: "text/html; charset=utf-8", body: renderBuyerOrderClaimPage(orderNumber, message) };
      }
    }

    if (session) {
      const trackingPage = await getOrderTrackingPage(db, orderNumber);
      if (trackingPage) {
        return htmlResponse(renderOrderTrackingPage(trackingPage, undefined, csrfTokenForSession(session.session.id, env.AUTH_SESSION_SECRET), env.PUBLIC_WHATSAPP_PHONE_NUMBER));
      }
    }

    return htmlResponse(renderBuyerOrderClaimPage(orderNumber));
  }

  if (!session) {
    const action = parts[2] === "receipt" ? "submitting payment proof" : parts[2] === "review" ? "leaving a review" : "opening a case";
    const continuation = parts[2] === "dispute" ? { page: "dispute" as const, issue: disputeTypeFromUrl(url) } : undefined;
    return method === "GET" ? htmlResponse(renderBuyerOrderClaimPage(orderNumber, undefined, `Verify this order before ${action}.`, continuation)) : forbiddenResponse(`Verify this order before ${action}.`);
  }

  if (parts[2] === "receipt") {
    if (method !== "POST") {
      return notFoundResponse("That order page does not exist yet.");
    }

    const csrfError = csrfFailureResponse(rawBody, session, env.AUTH_SESSION_SECRET, request?.contentType);
    if (csrfError) return csrfError;

    const trackingPage = await getOrderTrackingPage(db, orderNumber);

    if (!trackingPage?.payment) {
      return notFoundResponse("We could not find a payment for this order.");
    }

    try {
      const form = parsePaymentReceiptForm(rawBody, request?.contentType);
      const upload = await createPrivateUpload(db, uploadStorage, {
        file: form.receiptFile,
        orderId: session.order.id,
        ownerUserId: session.user.id,
        purpose: "payment_receipt",
      });
      try {
        await submitPaymentReceipt(db, {
          buyerId: session.user.id,
          paymentId: trackingPage.payment.id,
          receiptUrl: privateUploadPath(upload),
        });
      } catch (error) {
        await removePrivateUpload(db, uploadStorage, upload.id);
        throw error;
      }
      return redirectResponse(orderTrackingPath(session.order));
    } catch (error) {
      const message = error instanceof Error ? error.message : "Payment proof upload failed.";
      return {
        status: 400,
        contentType: "text/html; charset=utf-8",
        body: renderOrderTrackingPage((await getOrderTrackingPage(db, orderNumber)) ?? trackingPage, message, csrfTokenForSession(session.session.id, env.AUTH_SESSION_SECRET), env.PUBLIC_WHATSAPP_PHONE_NUMBER),
      };
    }
  }

  if (parts[2] === "review") {
    if (method !== "POST") {
      return notFoundResponse("That order page does not exist yet.");
    }

    const csrfError = csrfFailureResponse(rawBody, session, env.AUTH_SESSION_SECRET, request?.contentType);
    if (csrfError) return csrfError;

    try {
      const form = parseReviewForm(textBody);
      await createOrderReview(db, {
        buyerId: session.user.id,
        orderId: session.order.id,
        rating: form.rating,
        comment: form.comment,
      });
      return redirectResponse(orderTrackingPath(session.order));
    } catch (error) {
      const message = error instanceof Error ? error.message : "Review failed.";
      const trackingPage = await getOrderTrackingPage(db, orderNumber);
      return trackingPage
        ? { status: 400, contentType: "text/html; charset=utf-8", body: renderOrderTrackingPage(trackingPage, message, csrfTokenForSession(session.session.id, env.AUTH_SESSION_SECRET), env.PUBLIC_WHATSAPP_PHONE_NUMBER) }
        : notFoundResponse("We could not find that order for review.");
    }
  }

  const disputePage = await getOrderDisputePage(db, orderNumber);

  if (!disputePage) {
    return notFoundResponse("We could not find that order for a return case.");
  }

  if (method === "GET") {
    return htmlResponse(disputePage.returnCase ? renderReturnCaseStatusPage(disputePage, env.PUBLIC_WHATSAPP_PHONE_NUMBER) : renderDisputeIntakePage(disputePage, undefined, disputeTypeFromUrl(url)));
  }

  try {
    const form = parseDisputeForm(rawBody, request?.contentType);
    const upload = await createPrivateUpload(db, uploadStorage, {
      file: form.evidenceFile,
      orderId: session.order.id,
      ownerUserId: session.user.id,
      purpose: "dispute_evidence",
    });
    let returnCase: ReturnCaseRecord;
    try {
      returnCase = await submitOrderDispute(db, disputePage, { ...form, evidenceUrls: [privateUploadPath(upload)] });
    } catch (error) {
      await removePrivateUpload(db, uploadStorage, upload.id);
      throw error;
    }
    await sendReturnCaseReceipt(db, env, session.user.phoneNumber, disputePage.order, returnCase, request?.whatsappProvider);
    const updatedPage = await getOrderDisputePage(db, disputePage.order.orderNumber);
    return {
      status: 201,
      contentType: "text/html; charset=utf-8",
      body: renderReturnCaseStatusPage(updatedPage ? { ...updatedPage, returnCase } : { ...disputePage, returnCase }, env.PUBLIC_WHATSAPP_PHONE_NUMBER),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Return case failed.";
    return { status: 400, contentType: "text/html; charset=utf-8", body: renderDisputeIntakePage(disputePage, message) };
  }
}

async function adminViewer(db: AppDatabase, env: RuntimeEnv, request: WebRequestContext | undefined): Promise<AdminViewer | undefined> {
  const session = await adminSessionContext(db, request?.cookie, env.AUTH_SESSION_SECRET);
  if (!session) return undefined;
  return { ...session, csrfToken: csrfTokenForSession(session.session.id, env.AUTH_SESSION_SECRET),
    personalItems: request?.personalItems };
}

/** What every admin response shares: success notes, refusals inside the shell, typed input kept on errors. */
async function adminWebResponse(
  db: AppDatabase,
  env: RuntimeEnv,
  method: string,
  parts: string[],
  url: URL,
  rawBody: string,
  request: WebRequestContext | undefined,
): Promise<WebResponse> {
  const response = await adminRoute(db, env, method, parts, url, rawBody, request);
  const headers = { "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex", ...response.headers };
  if (!response.contentType.startsWith("text/html") || typeof response.body !== "string" || response.status === 303) return { ...response, headers };
  let body = response.body;
  if (response.status === 403 || response.status === 404) {
    const viewer = await adminViewer(db, env, request);
    const message = /<p class="(?:error|empty)"[^>]*>([\s\S]*?)<\/p>/.exec(body)?.[1];
    if (message !== undefined && !body.includes("<body class=\"neo-admin")) {
      const heading = response.status === 404 ? "Page not found" : viewer ? "You can't do that here" : "Sign in required";
      body = adminPage({ title: heading, viewer, body: `<h1>${heading}</h1><p class="error" role="alert">${message}</p><p><a class="secondary button" href="/admin">${viewer ? "Back to overview" : "Sign in"}</a></p>` });
    }
  }
  if (method === "GET" && response.status === 200) {
    const notice = adminDoneMessage(url.searchParams.get("done"));
    if (notice) body = body.replace('<main id="content">', (main) => main + notice);
  }
  if (method === "POST" && response.status === 400) body = refillForm(body, new URLSearchParams(rawBody));
  // A signed-out visitor returns to the page they asked for.
  const wanted = url.pathname === "/admin/claim" ? url.searchParams.get("next") ?? "" : `${url.pathname}${url.search}`;
  body = body.replace('<input type="hidden" name="next" value="">', () => `<input type="hidden" name="next" value="${escapeAttr(wanted)}">`);
  return { ...response, body, headers };
}

const REVIEW_TTL_MS = 10 * 60_000;

/** Signs what was reviewed: this session, these exact fields, and the record as it stood. */
function reviewSignature(secret: string | undefined, sessionId: string, fields: URLSearchParams, state: string, expires: number): string {
  const reviewed = [...fields].filter(([name]) => name !== CSRF_FIELD_NAME && name !== "confirmation").sort();
  return createHmac("sha256", required(secret, "AUTH_SESSION_SECRET")).update(JSON.stringify(["admin-review", sessionId, expires, state, reviewed])).digest("base64url");
}

/**
 * The review step: returns the confirmation page for a consequential action. The action runs only with a
 * confirmation that still matches, so a replayed or outdated one shows the review again.
 */
function adminReviewStep(db: AppDatabase, env: RuntimeEnv, viewer: AdminViewer | undefined, parts: string[], rawBody: string): () => Promise<WebResponse | undefined> {
  return async () => {
    const fields = new URLSearchParams(rawBody);
    const active = parts[1] ?? "";
    if (!viewer) return undefined;
    const spec = await adminReviewSpec(db, env, active, fields);
    if (!spec) return undefined;
    const { state, ...page } = spec;
    const sign = (expires: number) => reviewSignature(env.AUTH_SESSION_SECRET, viewer.session.id, fields, state, expires);
    const sent = fields.get("confirmation");
    const [expiry, signature] = (sent ?? "").split(".");
    if (signature && Number(expiry) > Date.now() && safeEqual(signature, sign(Number(expiry)))) return undefined;
    const expires = Date.now() + REVIEW_TTL_MS;
    return htmlResponse(adminReviewPage({ viewer, active, action: `/admin/${active}`, fields, ...page,
      confirmation: `${expires}.${sign(expires)}`, outdated: sent !== null }));
  };
}

async function adminRoute(
  db: AppDatabase,
  env: RuntimeEnv,
  method: string,
  parts: string[],
  url: URL,
  rawBody: string,
  request: WebRequestContext | undefined,
): Promise<WebResponse> {
  const session = await adminViewer(db, env, request);
  const csrfToken = session?.csrfToken;
  const review = adminReviewStep(db, env, session, parts, rawBody);

  if (parts.length === 2 && parts[1] === "sign-out" && method === "POST") {
    if (!session) return redirectResponse("/admin");
    const csrfError = csrfFailureResponse(rawBody, session, env.AUTH_SESSION_SECRET);
    if (csrfError) return csrfError;
    await revokeAdminSession(db, session.session.id);
    return redirectResponse("/admin", { "Set-Cookie": adminSignOutCookie({ secure: isRemoteDeployedEnv(env) }) });
  }

  if (parts.length === 3 && parts[1] === "uploads" && method === "GET") {
    if (!session) {
      return forbiddenResponse("Sign in to Neo admin to open proof files.");
    }
    return privateUploadResponse(db, requestUploadStorage(env, request), parts[2] ?? "");
  }

  if (parts.length === 1 && method === "GET") {
    return session ? htmlResponse(renderAdminDashboardPage(await adminDashboardPage(db, url.searchParams.get("q") ?? ""), session, url.searchParams.get("show") ?? "")) : htmlResponse(renderAdminClaimPage());
  }

  if (parts.length === 3 && parts[1] === "homes-staff") {
    if (!session) return method === "GET" ? htmlResponse(renderAdminClaimPage()) : forbiddenResponse("Sign in to Neo admin to approve Homes staff access.");
    const handoffId = parts[2] ?? "";
    const page = (message: string, form = false) => adminPage({ title: "Approve staff sign-in", viewer: session, body: `<h1>Approve staff sign-in</h1><section class="checkout-panel"><p>${escapeHtml(message)}</p>${form
      ? `<form class="checkout-form" method="post" action="/admin/homes-staff/${encodeURIComponent(handoffId)}"><input type="hidden" name="${CSRF_FIELD_NAME}" value="${escapeHtml(csrfToken ?? "")}"><button class="primary" type="submit">Approve staff sign-in for this Neo Homes app session</button></form>`
      : ""}</section><p><a href="/admin">Back to overview</a></p>` });
    if (method === "GET") return htmlResponse(page("Approve only a request you just started from your own Neo Homes app. The app will then finish staff sign-in.", true));
    const csrfError = csrfFailureResponse(rawBody, session, env.AUTH_SESSION_SECRET);
    if (csrfError) return csrfError;
    try {
      await approveHomesStaffHandoff(db, { handoffId, adminSessionId: session.session.id });
      return htmlResponse(page("Approved. Return to the Neo Homes app to finish staff sign-in."));
    } catch (error) {
      if (!(error instanceof HomesStaffAuthorizationError)) throw error;
      return { status: error.status, contentType: "text/html; charset=utf-8", body: page(error.message) };
    }
  }

  if (parts.length === 2 && parts[1] === "conversation-traces" && method === "GET") {
    if (!session) return htmlResponse(renderAdminClaimPage());
    if (!adminHasRole(session, OPS_ADMIN_ROLES)) return forbiddenResponse("This page needs operations access.");
    const chatSessionId = url.searchParams.get("sessionId")?.trim() ?? "";
    const trace = chatSessionId ? await conversationShadowTrace(db, chatSessionId) : undefined;
    return htmlResponse(renderAdminConversationTracePage({ chatSessionId, trace }, session));
  }

  if (parts.length === 2 && parts[1] === "conversation-quality" && method === "GET") {
    if (!session) return htmlResponse(renderAdminClaimPage());
    if (!adminHasRole(session, OPS_ADMIN_ROLES)) return forbiddenResponse("This page needs operations access.");
    return htmlResponse(renderAdminConversationQualityPage(await conversationQualityDashboard(db), session));
  }

  if (parts.length === 2 && parts[1] === "payout-verification") {
    if (!session) return method === "GET" ? htmlResponse(renderAdminClaimPage()) : forbiddenResponse("Sign in to Neo admin to review payout recipients.");
    if (!adminHasRole(session, OPS_ADMIN_ROLES)) return forbiddenResponse("This page needs operations access.");
    const queuePage = async () => payoutVerificationQueue(db);
    if (method === "GET") return htmlResponse(renderAdminPayoutVerificationPage(await queuePage(), session, undefined, csrfToken));
    const csrfError = csrfFailureResponse(rawBody, session, env.AUTH_SESSION_SECRET);
    if (csrfError) return csrfError;
    const form = new URLSearchParams(rawBody);
    try {
      const ownerType = form.get("ownerType") === "creator" ? "creator" as const : "merchant" as const;
      const ownerId = required(form.get("ownerId") ?? undefined, "Payout owner");
      const decision = required(form.get("decision") ?? undefined, "Decision");
      const notes = required(form.get("notes") ?? undefined, "Review notes");
      const pending = await review();
      if (pending) return pending;
      if (decision === "release_cooling") {
        await releasePayoutRecipientCooling(db, { actor: { actorType: "admin", actorId: session.user.id }, notes, ownerId, ownerType });
      } else if (decision === "approve" || decision === "reject" || decision === "revoke") {
        await reviewPayoutVerification(db, { actor: { actorType: "admin", actorId: session.user.id }, attemptId: form.get("attemptId") ?? "", decision, notes, ownerId, ownerType });
      } else {
        throw new Error("Choose a supported payout verification decision.");
      }
      return redirectResponse("/admin/payout-verification?done=payout-account");
    } catch (error) {
      return { status: 400, contentType: "text/html; charset=utf-8", body: renderAdminPayoutVerificationPage(await queuePage(), session, error instanceof Error ? error.message : "Payout verification review failed.", csrfToken) };
    }
  }

  if (parts.length === 2 && parts[1] === "payout-execution") {
    if (!session) return method === "GET" ? htmlResponse(renderAdminClaimPage()) : forbiddenResponse("Sign in to Neo admin to reconcile payout transfers.");
    if (!adminHasRole(session, OPS_ADMIN_ROLES)) return forbiddenResponse("This page needs operations access.");
    const page = async () => payoutReconciliationOperationsPage(db);
    if (method === "GET") return htmlResponse(renderAdminPayoutExecutionPage(await page(), session, undefined, csrfToken));
    const csrfError = csrfFailureResponse(rawBody, session, env.AUTH_SESSION_SECRET);
    if (csrfError) return csrfError;
    const form = new URLSearchParams(rawBody);
    const actor = { actorType: "admin" as const, actorId: session.user.id };
    const provider = request?.payoutProvider ?? disabledPayoutProvider;
    try {
      const action = required(form.get("action") ?? undefined, "Payout operation");
      const note = form.get("note") ?? "";
      const attemptId = form.get("attemptId") ?? "";
      const pending = await review();
      if (pending) return pending;
      if (action === "poll") await pollPayoutTransferAttempt(db, { actor, provider, attemptId, note });
      else if (action === "reopen") await reopenPayoutTransfer(db, { actor, payoutId: form.get("payoutId") ?? "", note });
      else if (action === "resolve_paid") await resolvePayoutTransferManually(db, { actor, attemptId, outcome: "paid", note, providerReference: form.get("providerReference") ?? undefined, manualException: form.get("manualException") === "true" });
      else if (action === "resolve_failed") await resolvePayoutTransferManually(db, { actor, attemptId, outcome: "failed", note, providerReference: form.get("providerReference") ?? undefined });
      else if (action === "refresh_balance") await refreshPayoutProviderBalance(db, { actor, provider });
      else throw new Error("Choose a supported payout reconciliation action.");
      return redirectResponse(`/admin/payout-execution?done=${({ poll: "transfer-poll", reopen: "transfer-reopen", resolve_paid: "transfer-paid", resolve_failed: "transfer-failed", refresh_balance: "balance" } as Record<string, string>)[action]}`);
    } catch (error) {
      return { status: 400, contentType: "text/html; charset=utf-8", body: renderAdminPayoutExecutionPage(await page(), session, error instanceof Error ? error.message : "Payout reconciliation failed.", csrfToken) };
    }
  }

  if (parts.length === 2 && parts[1] === "financial-reconciliation") {
    if (!session) return method === "GET" ? htmlResponse(renderAdminClaimPage()) : forbiddenResponse("Sign in to Neo admin to manage financial reconciliation cases.");
    if (!adminHasRole(session, OPS_ADMIN_ROLES)) return forbiddenResponse("This page needs operations access.");
    const page = async () => await financialReconciliationOperationsPage(db);
    if (method === "GET") return htmlResponse(renderAdminFinancialReconciliationPage(await page(), session, undefined, csrfToken));
    const csrfError = csrfFailureResponse(rawBody, session, env.AUTH_SESSION_SECRET);
    if (csrfError) return csrfError;
    const form = new URLSearchParams(rawBody);
    const actor = { actorType: "admin" as const, actorId: session.user.id };
    try {
      const action = required(form.get("action") ?? undefined, "Financial reconciliation action");
      const caseId = required(form.get("caseId") ?? undefined, "Financial reconciliation case");
      const note = required(form.get("note") ?? undefined, "Operations note");
      const pending = await review();
      if (pending) return pending;
      if (action === "acknowledge") {
        await acknowledgeFinancialReconciliationCase(db, { actor, caseId, note });
      } else if (action === "resolve") {
        await resolveFinancialReconciliationCase(db, {
          actor,
          caseId,
          recoveryPeriodId: required(form.get("recoveryPeriodId") ?? undefined, "Balanced recovery period"),
          note,
        });
      } else {
        throw new Error("Choose a supported financial reconciliation action.");
      }
      return redirectResponse(`/admin/financial-reconciliation?done=case-${action}`);
    } catch (error) {
      return { status: 400, contentType: "text/html; charset=utf-8", body: renderAdminFinancialReconciliationPage(await page(), session, error instanceof Error ? error.message : "Financial reconciliation action failed.", csrfToken) };
    }
  }

  if (parts.length === 2 && parts[1] === "payment-adjustments") {
    if (!session) return method === "GET" ? htmlResponse(renderAdminClaimPage()) : forbiddenResponse("Sign in to Neo admin to manage refunds and chargebacks.");
    if (!adminHasRole(session, OPS_ADMIN_ROLES)) return forbiddenResponse("This page needs operations access.");
    const page = async () => await paymentAdjustmentOperationsPage(db);
    if (method === "GET") return htmlResponse(renderAdminPaymentAdjustmentsPage(await page(), session, undefined, csrfToken));
    const csrfError = csrfFailureResponse(rawBody, session, env.AUTH_SESSION_SECRET);
    if (csrfError) return csrfError;
    const form = new URLSearchParams(rawBody);
    const notificationProvider = request?.whatsappProvider?.name ?? (env.MOCK_WHATSAPP_PROVIDER ? "mock" : "meta");
    try {
      if (form.get("action") === "decide") {
        const decision = form.get("decision") ?? "";
        if (!["count", "leave", "close"].includes(decision)) throw new Error("Choose what to do with this alert.");
        await decideChargedTwice(db, { actor: { actorType: "admin", actorId: session.user.id }, alertId: required(form.get("alertId") ?? undefined, "Alert"), decision: decision as ChargedTwiceDecision,
          note: form.get("note") ?? "", left: form.has("left") ? Number(form.get("left")) : undefined, notificationProvider });
        return redirectResponse("/admin/payment-adjustments");
      }
      const provider = request?.paymentProvider ?? createPaymentProviderFromEnv(env);
      if (form.get("action") === "poll") {
        await pollPaymentAdjustmentAttempt(db, { actor: { actorType: "admin", actorId: session.user.id }, attemptId: required(form.get("attemptId") ?? undefined, "Refund attempt"), provider, note: required(form.get("note") ?? undefined, "Polling note") });
        return redirectResponse("/admin/payment-adjustments?done=refund-poll");
      }
      const pending = await review();
      if (pending) return pending;
      const ownerValues = ["merchant", "creator", "courier", "neo"].map((owner) => form.get(`${owner}Amount`)?.trim() ?? "");
      const owners = ownerValues.some(Boolean) ? {
        merchant: ownerValues[0] ? parseNairaInput(ownerValues[0], "Merchant reversal") : 0,
        creator: ownerValues[1] ? parseNairaInput(ownerValues[1], "Creator reversal") : 0,
        courier: ownerValues[2] ? parseNairaInput(ownerValues[2], "Courier reversal") : 0,
        neo: ownerValues[3] ? parseNairaInput(ownerValues[3], "Neo reversal") : 0,
      } : undefined;
      const amountValue = form.get("amount")?.trim();
      await queuePaymentRefund(db, {
        actor: { actorType: "admin", actorId: session.user.id },
        paymentId: required(form.get("paymentId") ?? undefined, "Payment id"),
        provider,
        amount: amountValue ? parseNairaInput(amountValue, "Refund amount") : undefined,
        owners,
        reason: required(form.get("reason") ?? undefined, "Refund reason"),
        callbackUrl: new URL(`/webhooks/${provider.name}`, applicationUrl(env)).toString(),
        notificationProvider,
        traceId: `admin-refund:${session.session.id}`,
        refundsEnabled: env.PAYMENT_REFUNDS_ENABLED ?? false,
      });
      return redirectResponse("/admin/payment-adjustments?done=refund-queued");
    } catch (error) {
      return { status: 400, contentType: "text/html; charset=utf-8", body: renderAdminPaymentAdjustmentsPage(await page(), session, error instanceof Error ? error.message : "Payment adjustment failed.", csrfToken) };
    }
  }

  if (parts.length === 2 && parts[1] === "verification") {
    if (!session) {
      return method === "GET" ? htmlResponse(renderAdminClaimPage()) : forbiddenResponse("Sign in to Neo admin to review merchants.");
    }
    if (!adminHasRole(session, OPS_ADMIN_ROLES)) {
      return forbiddenResponse("This page needs operations access.");
    }

    if (method === "GET") {
      return htmlResponse(renderAdminVerificationQueuePage(await adminVerificationQueuePage(db), session, undefined, csrfToken));
    }

    const csrfError = csrfFailureResponse(rawBody, session, env.AUTH_SESSION_SECRET);
    if (csrfError) return csrfError;

    try {
      const pending = await review();
      if (pending) return pending;
      await submitAdminVerificationDecision(db, env, session, rawBody, request?.whatsappProvider);
      return redirectResponse(`/admin/verification?done=shop-${new URLSearchParams(rawBody).get("decision")}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Merchant verification update failed.";
      return { status: 400, contentType: "text/html; charset=utf-8", body: renderAdminVerificationQueuePage(await adminVerificationQueuePage(db), session, message, csrfToken) };
    }
  }

  if (parts.length === 2 && parts[1] === "reconciliation") {
    if (!session) {
      return method === "GET" ? htmlResponse(renderAdminClaimPage()) : forbiddenResponse("Sign in to Neo admin to reconcile payments.");
    }
    if (!adminHasRole(session, OPS_ADMIN_ROLES)) {
      return forbiddenResponse("This page needs operations access.");
    }

    if (method === "GET") {
      return htmlResponse(renderAdminPaymentReconciliationPage(await adminPaymentReconciliationPage(db), session, undefined, csrfToken));
    }

    const csrfError = csrfFailureResponse(rawBody, session, env.AUTH_SESSION_SECRET);
    if (csrfError) return csrfError;

    try {
      const pending = await review();
      if (pending) return pending;
      await submitAdminPaymentReconciliation(db, session, rawBody);
      return redirectResponse("/admin/reconciliation?done=payment");
    } catch (error) {
      const message = error instanceof Error ? error.message : "Payment reconciliation failed.";
      return { status: 400, contentType: "text/html; charset=utf-8", body: renderAdminPaymentReconciliationPage(await adminPaymentReconciliationPage(db), session, message, csrfToken) };
    }
  }

  if (parts.length === 2 && parts[1] === "disputes") {
    if (!session) {
      return method === "GET" ? htmlResponse(renderAdminClaimPage()) : forbiddenResponse("Sign in to Neo admin to review disputes.");
    }

    if (method === "GET") {
      return htmlResponse(renderAdminDisputeCentrePage(await adminDisputeCentrePage(db), session, undefined, csrfToken));
    }

    const csrfError = csrfFailureResponse(rawBody, session, env.AUTH_SESSION_SECRET);
    if (csrfError) return csrfError;

    try {
      const pending = await review();
      if (pending) return pending;
      await submitAdminDisputeDecision(db, env, session, rawBody, request?.whatsappProvider);
      return redirectResponse("/admin/disputes?done=dispute");
    } catch (error) {
      const message = error instanceof Error ? error.message : "Dispute update failed.";
      return { status: 400, contentType: "text/html; charset=utf-8", body: renderAdminDisputeCentrePage(await adminDisputeCentrePage(db), session, message, csrfToken) };
    }
  }

  if (parts.length === 2 && parts[1] === "privacy") {
    if (!session) {
      return method === "GET" ? htmlResponse(renderAdminClaimPage()) : forbiddenResponse("Sign in to Neo admin to review privacy requests.");
    }
    if (!adminHasRole(session, OPS_ADMIN_ROLES)) {
      return forbiddenResponse("This page needs operations access.");
    }

    if (method === "GET") {
      return htmlResponse(renderAdminPrivacyRequestsPage(await privacyRequestsForReview(db), session, undefined, csrfToken));
    }

    const csrfError = csrfFailureResponse(rawBody, session, env.AUTH_SESSION_SECRET);
    if (csrfError) return csrfError;

    try {
      const pending = await review();
      if (pending) return pending;
      await submitAdminPrivacyReview(db, env, session, rawBody, request?.uploadStorage);
      return redirectResponse("/admin/privacy?done=privacy");
    } catch (error) {
      const message = error instanceof Error ? error.message : "Privacy request review failed.";
      return { status: 400, contentType: "text/html; charset=utf-8", body: renderAdminPrivacyRequestsPage(await privacyRequestsForReview(db), session, message, csrfToken) };
    }
  }

  if (parts.length === 2 && parts[1] === "support") {
    if (!session) {
      return method === "GET" ? htmlResponse(renderAdminClaimPage()) : forbiddenResponse("Sign in to Neo admin to manage support cases.");
    }
    if (method === "GET") {
      return htmlResponse(renderAdminSupportQueuePage(await supportQueueItems(db), session, undefined, csrfToken));
    }
    const csrfError = csrfFailureResponse(rawBody, session, env.AUTH_SESSION_SECRET);
    if (csrfError) return csrfError;
    try {
      const pending = await review();
      if (pending) return pending;
      await submitAdminSupportAction(db, session, rawBody);
      return redirectResponse(`/admin/support?done=support-${new URLSearchParams(rawBody).get("intent")}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Support case update failed.";
      return { status: 400, contentType: "text/html; charset=utf-8", body: renderAdminSupportQueuePage(await supportQueueItems(db), session, message, csrfToken) };
    }
  }

  if (parts.length === 2 && parts[1] === "risk" && method === "GET") {
    if (!session) {
      return htmlResponse(renderAdminClaimPage());
    }
    if (!adminHasRole(session, OPS_ADMIN_ROLES)) {
      return forbiddenResponse("This page needs operations access.");
    }

    return htmlResponse(renderAdminRiskPage(await adminRiskPage(db), session));
  }

  if (parts.length === 2 && parts[1] === "claim") {
    if (method === "GET") {
      return htmlResponse(renderAdminClaimPage());
    }

    try {
      const challenge = await createAdminAuthChallenge(db, parseAdminClaimForm(rawBody).phoneNumber);
      if (await signInLinkCanBeSent(db, challenge.phoneNumber, request)) await sendAdminStepUpLink(db, env, challenge.phoneNumber, adminVerifyPath(challenge), challenge.id, request?.whatsappProvider);
      return { status: 202, contentType: "text/html; charset=utf-8", body: renderAdminStepUpSentPage(env, challenge.phoneNumber, adminVerifyPath(challenge)),
        headers: { "Set-Cookie": adminReturnCookie(new URLSearchParams(rawBody).get("next"), { secure: isRemoteDeployedEnv(env) }) } };
    } catch (error) {
      if (isUnlinkedClaimError(error)) {
        return { status: 202, contentType: "text/html; charset=utf-8", body: renderAdminStepUpSentPage(env, "", ""),
          headers: { "Set-Cookie": adminReturnCookie(new URLSearchParams(rawBody).get("next"), { secure: isRemoteDeployedEnv(env) }) } };
      }
      const message = error instanceof Error ? error.message : "Admin sign-in failed.";
      return { status: 400, contentType: "text/html; charset=utf-8", body: renderAdminClaimPage(message, new URLSearchParams(rawBody).get("phoneNumber") ?? "") };
    }
  }

  if (parts.length === 2 && parts[1] === "verify" && method === "GET") {
    if (!env.AUTH_SESSION_SECRET) {
      return serverErrorResponse("Admin sessions are not configured.");
    }

    try {
      const verifiedSession = await verifyAdminAuthChallenge(db, url.searchParams.get("token") ?? "");
      return redirectResponse(adminReturnPath(request?.cookie), {
        "Set-Cookie": adminSessionCookie(verifiedSession, env.AUTH_SESSION_SECRET, { secure: isRemoteDeployedEnv(env) }),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Admin step-up failed.";
      return { status: 400, contentType: "text/html; charset=utf-8", body: renderAdminClaimPage(message) };
    }
  }

  if (parts.length === 2 && parts[1] === "operating-costs") {
    const gate = costAdminGate(session?.role);
    if (gate === "claim") return htmlResponse(renderAdminClaimPage());
    if (gate === "forbidden") return forbiddenResponse("This page needs operations access.");
    return await neoCostAdminResponse(db, { method, search: url.searchParams, actorUserId: session!.user.id, viewer: session! });
  }

  return notFoundResponse("That admin page does not exist yet.");
}

export function renderStoreCataloguePage(storefront: PublicStorefront, neoWhatsAppPhoneNumber?: string): string {
  const title = `${storefront.store.name} on Neo`;
  const products = storefront.products.length
    ? storefront.products.map((product) => productCard(storefront, product)).join("")
    : `<p class="empty">No in-stock products are public yet. Continue in WhatsApp to ask the seller what is available.</p>`;

  return pageShell(
    title,
    `
      <main>
        <section class="store-head">
          <p class="eyebrow">${escapeHtml(storefront.merchant.category)}</p>
          <h1>${escapeHtml(storefront.store.name)}</h1>
          <p class="lede">${escapeHtml(storefront.store.description ?? `${storefront.merchant.businessName} sells through Neo with payment and order updates handled in WhatsApp.`)}</p>
          <div class="badges">
            ${trustBadges(storefront)}
          </div>
          <div class="actions">
            <a class="primary" href="${escapeAttr(neoWhatsAppLink(neoWhatsAppPhoneNumber, `I want to shop from ${storefront.store.name} on Neo`))}">Continue in WhatsApp</a>
          </div>
        </section>
        <section class="section-head">
          <h2>Available now</h2>
          <p>${storefront.products.length} in-stock ${storefront.products.length === 1 ? "item" : "items"}</p>
        </section>
        <section class="product-grid">${products}</section>
        ${reviewHighlights("Buyer reviews", storefront.reviewSummary, storefront.recentReviews)}
      </main>
    `,
  );
}

export function renderProductDetailPage(page: PublicProductPage, affiliateCode?: string, neoWhatsAppPhoneNumber?: string): string {
  const product = page.selected.product;
  const variant = page.selected.variant;
  const image = safeImageUrl(product.images[0]);
  const checkoutHref = checkoutPath(page, affiliateCode);

  return pageShell(
    `${product.title} from ${page.store.name}`,
    `
      <main>
        <nav class="crumb"><a href="/stores/${escapeAttr(page.store.slug)}">Back to ${escapeHtml(page.store.name)}</a></nav>
        <section class="product-detail">
          ${image ? `<img class="hero-image" src="${escapeAttr(image)}" alt="${escapeAttr(product.title)}">` : `<div class="image-fallback">${escapeHtml(product.category)}</div>`}
          <div class="detail-copy">
            <p class="eyebrow">${escapeHtml(product.category)}</p>
            <h1>${escapeHtml(product.title)}</h1>
            <p class="price">${formatPrice(variant.price, product.currency)}</p>
            <p class="stock">${variant.availableForSale} available from ${escapeHtml(page.store.name)}</p>
            <div class="badges">${trustBadges(page)}</div>
            <div class="actions">
              <a class="primary" href="${escapeAttr(checkoutHref)}">Order now</a>
              <a class="secondary" href="${escapeAttr(neoWhatsAppLink(neoWhatsAppPhoneNumber, `I have a question about ${product.title}`))}">Continue in WhatsApp</a>
            </div>
          </div>
        </section>
        <section class="info-grid">
          <article>
            <h2>Details</h2>
            <p>${escapeHtml(product.description ?? `${product.title} from ${page.merchant.businessName}.`)}</p>
          </article>
          <article>
            <h2>Delivery estimate</h2>
            <p>Dispatch estimate is 1-3 days after payment confirmation. Final delivery timing is confirmed in WhatsApp.</p>
          </article>
          <article>
            <h2>Return terms</h2>
            <p>Check the item on arrival. If something is wrong, message Neo in WhatsApp so the issue can be reviewed with the seller.</p>
          </article>
          <article>
            <h2>Buyer reviews</h2>
            <p>${escapeHtml(reviewSummaryCopy(page.productReviewSummary))}</p>
          </article>
        </section>
        ${reviewHighlights(`Reviews for ${product.title}`, page.productReviewSummary, page.productRecentReviews)}
      </main>
    `,
  );
}

export function renderGroupDealPage(page: GroupDealPage, error?: string, notice?: string): string {
  const image = safeImageUrl(page.product.images[0]);
  const progress = Math.min(100, Math.round((page.joinedCount / page.deal.threshold) * 100));
  const remainingCopy =
    page.remainingToSuccess === 0
      ? "Threshold reached"
      : `${page.remainingToSuccess} more ${page.remainingToSuccess === 1 ? "buyer" : "buyers"} needed`;
  const dealHref = groupDealPath(page);
  const shareText = `Join this Neo group deal for ${page.product.title}: ${formatPrice(page.deal.discountedPrice, page.deal.currency)}. Open ${dealHref}`;

  return pageShell(
    `${page.product.title} group deal`,
    `
      <main>
        <nav class="crumb"><a href="/stores/${escapeAttr(page.store.slug)}">Back to ${escapeHtml(page.store.name)}</a></nav>
        <section class="product-detail deal-detail">
          ${image ? `<img class="hero-image" src="${escapeAttr(image)}" alt="${escapeAttr(page.product.title)}">` : `<div class="image-fallback">${escapeHtml(page.product.category)}</div>`}
          <div class="detail-copy">
            <p class="eyebrow">Group deal</p>
            <h1>${escapeHtml(page.deal.title)}</h1>
            <p class="lede">${escapeHtml(page.product.description ?? `${page.product.title} from ${page.store.name}.`)}</p>
            <div class="price-row">
              <span><small>Regular</small><s>${formatPrice(page.deal.regularPrice, page.deal.currency)}</s></span>
              <strong><small>Group price</small>${formatPrice(page.deal.discountedPrice, page.deal.currency)}</strong>
            </div>
            <div class="badges">
              <span>${escapeHtml(titleCase(page.deal.status))}</span>
              <span>${escapeHtml(page.store.name)}</span>
              <span>${escapeHtml(groupDealTrustCopy(page))}</span>
            </div>
            <div class="actions">
              <a class="primary" href="${escapeAttr(whatsappShareLink(shareText))}">Share to WhatsApp</a>
              <a class="secondary" href="${escapeAttr(dealHref)}">Copy deal link</a>
            </div>
          </div>
        </section>
        <section class="deal-layout">
          <article class="summary">
            <h2>Group progress</h2>
            <div class="deal-progress" aria-label="${escapeAttr(`${progress}% complete`)}"><span style="width: ${progress}%"></span></div>
            <p class="price">${page.joinedCount} / ${page.deal.threshold} joined</p>
            <p class="muted">${escapeHtml(remainingCopy)} · Deadline ${escapeHtml(formatDateTime(page.deal.deadlineAt))}</p>
            <p class="muted">${page.product.availableForSale} currently available from ${escapeHtml(page.store.name)}.</p>
          </article>
          <article class="summary">
            <h2>${escapeHtml(groupDealPanelTitle(page))}</h2>
            ${notice ? `<p class="success" role="status">${escapeHtml(notice)}</p>` : ""}
            ${error ? `<p class="error" role="alert">${escapeHtml(error)}</p>` : ""}
            ${groupDealJoinPanel(page)}
          </article>
        </section>
      </main>
    `,
  );
}

export function renderSellerWaitlistPage(error?: string, notice?: string): string {
  return pageShell(
    "Sell more with Neo",
    `
      <main>
        <section class="seller-auth">
          <div>
            <p class="eyebrow">Built for sellers on WhatsApp</p>
            <h1>Sell more without spending all day on WhatsApp.</h1>
            <p class="lede">Keep products, orders, payments, stock, and customer follow-ups in one place, so you can focus on selling.</p>
            <div class="badges">
              <span>Know what needs action</span>
              <span>Know when you get paid</span>
              <span>Keep buyers informed</span>
            </div>
          </div>
          <form class="checkout-form" method="post" action="/waitlist">
            <h2>Get seller early access</h2>
            ${notice ? `<p class="success" role="status">${escapeHtml(notice)}</p>` : ""}
            ${error ? `<p class="error" role="alert">${escapeHtml(error)}</p>` : ""}
            <label>WhatsApp number <input name="phoneNumber" autocomplete="tel" inputmode="tel" placeholder="08012345678" required></label>
            <input type="hidden" name="source" value="seller_waitlist">
            <label class="chip consent"><input name="consent" type="checkbox" value="yes" required> Your number is safe with us. Send me Neo early access updates on WhatsApp.</label>
            <button class="primary submit" type="submit">Get early access</button>
          </form>
        </section>
        <section class="section-head">
          <h2>What gets easier with Neo</h2>
          <p>Practical help for the work sellers already do every day.</p>
        </section>
        <section class="info-grid">
          <article>
            <h2>Never lose track of an order</h2>
            <p>See paid orders, what needs attention, and what is ready for dispatch.</p>
          </article>
          <article>
            <h2>Know when payment lands</h2>
            <p>Give buyers clear payment confirmation and keep the order moving.</p>
          </article>
          <article>
            <h2>Stay ahead of stock</h2>
            <p>Know what is available before promising an item to a buyer.</p>
          </article>
          <article>
            <h2>Bring customers back</h2>
            <p>See order history and follow up with customers on WhatsApp.</p>
          </article>
          <article>
            <h2>Build trust before checkout</h2>
            <p>Show verification, real buyer reviews, payment status, and clear issue support.</p>
          </article>
          <article>
            <h2>Spend less time on admin</h2>
            <p>Manage products, fulfilment, payouts, and customer follow-ups from one clear workspace.</p>
          </article>
        </section>
      </main>
    `,
  );
}

export function renderCheckoutPage(page: PublicProductPage, error?: string, affiliateCode?: string): string {
  const product = page.selected.product;
  const variant = page.selected.variant;
  const hiddenAffiliateCode = affiliateCode ? `<input type="hidden" name="affiliateCode" value="${escapeAttr(affiliateCode)}">` : "";

  return pageShell(
    `Checkout ${product.title}`,
    `
      <main>
        <nav class="crumb"><a href="${escapeAttr(productPath(page, affiliateCode))}">Back to product</a></nav>
        <section class="checkout-layout">
          <form class="checkout-form" method="post" action="${escapeAttr(checkoutPath(page, affiliateCode))}">
            ${hiddenAffiliateCode}
            <input type="hidden" name="checkoutKey" value="${randomUUID()}">
            <p class="eyebrow">Checkout</p>
            <h1>${escapeHtml(product.title)}</h1>
            ${error ? `<p class="error" role="alert">${escapeHtml(error)}</p>` : ""}
            <fieldset>
              <legend>Quantity</legend>
              <label>How many <input name="quantity" type="number" inputmode="numeric" min="1" max="${variant.availableForSale}" value="1" required></label>
            </fieldset>
            <fieldset>
              <legend>Delivery address</legend>
              <label>Full name <input name="buyerName" autocomplete="name" required></label>
              <label>WhatsApp phone <input name="phoneNumber" autocomplete="tel" inputmode="tel" required></label>
              <label>Street address <input name="line1" autocomplete="street-address" required></label>
              <div class="field-row">
                <label>City <input name="city" autocomplete="address-level2" required></label>
                <label>State <input name="state" autocomplete="address-level1" required></label>
              </div>
            </fieldset>
            <fieldset>
              <legend>Payment option</legend>
              <label>Method
                <select name="paymentMethod">
                  <option value="bank_transfer">Pay by transfer</option>
                </select>
              </label>
            </fieldset>
            <button class="primary submit" type="submit">Create order</button>
          </form>
          <aside class="summary">
            <h2>Order summary</h2>
            <p>${escapeHtml(product.title)}</p>
            <p>${variant.availableForSale} available</p>
            <p class="price">${formatPrice(variant.price, product.currency)} each</p>
            <p class="muted">Payment is confirmed before dispatch. Delivery timing is confirmed in WhatsApp.</p>
          </aside>
        </section>
      </main>
    `,
  );
}

/** Sends exactly the same form again. It holds the buyer's name, phone and address, so no cache may keep it. */
function checkoutTryAgainResponse(page: PublicProductPage, message: string, affiliateCode: string | undefined, form: URLSearchParams): WebResponse {
  const fields = [...form].map(([name, value]) => `<input type="hidden" name="${escapeAttr(name)}" value="${escapeAttr(value)}">`).join("");
  const body = pageShell(`Checkout ${page.selected.product.title}`, `
      <main>
        <nav class="crumb"><a href="${escapeAttr(productPath(page, affiliateCode))}">Back to product</a></nav>
        <form class="checkout-form" method="post" action="${escapeAttr(checkoutPath(page, affiliateCode))}">
          ${fields}
          <h1>${escapeHtml(page.selected.product.title)}</h1>
          <p class="error" role="alert">${escapeHtml(message)}</p>
          <button class="primary submit" type="submit">Try again</button>
        </form>
      </main>
    `);
  return { status: 400, contentType: "text/html; charset=utf-8", body, headers: { "Cache-Control": "private, no-store" } };
}

export function renderCheckoutConfirmationPage(page: PublicProductPage, checkout: CheckoutResult, neoWhatsAppPhoneNumber?: string): string {
  const trackingHref = orderTrackingPath(checkout.order);
  const paymentArticle = checkout.payment.checkoutUrl
    ? `
          <article>
            <h2>Secure checkout</h2>
            <p>Use Neo's hosted payment link to complete this order. Payment confirmation updates this page and WhatsApp.</p>
          </article>`
    : `
          <article>
            <h2>Bank transfer</h2>
            <p>${escapeHtml(checkout.payment.bankName ?? "Neo collections")}<br>${escapeHtml(checkout.payment.virtualAccountNumber ?? checkout.payment.providerReference)}<br>${escapeHtml(checkout.payment.accountName ?? "Neo")}</p>
          </article>`;
  const paymentAction = checkout.payment.checkoutUrl ? `<a class="primary" href="${escapeAttr(checkout.payment.checkoutUrl)}">Open secure checkout</a>` : "";

  return pageShell(
    `Order ${checkout.order.orderNumber}`,
    `
      <main>
        <section class="store-head">
          <p class="eyebrow">Order created</p>
          <h1>${escapeHtml(checkout.order.orderNumber)}</h1>
          <p class="lede">${checkout.payment.checkoutUrl ? "Complete payment securely to reserve" : "Pay by transfer to reserve"} ${escapeHtml(page.selected.product.title)} from ${escapeHtml(page.store.name)}.</p>
          <div class="badges">${trustBadges(page)}</div>
        </section>
        <section class="info-grid">
          <article>
            <h2>Amount</h2>
            <p class="price">${formatPrice(checkout.payment.amount, checkout.payment.currency)}</p>
          </article>
          ${paymentArticle}
          <article>
            <h2>Reference</h2>
            <p>${escapeHtml(checkout.payment.neoReference)}</p>
          </article>
        </section>
        <div class="actions">
          ${paymentAction}
          <a class="${checkout.payment.checkoutUrl ? "secondary" : "primary"}" href="${escapeAttr(trackingHref)}">Track order</a>
          <a class="secondary" href="${escapeAttr(neoWhatsAppLink(neoWhatsAppPhoneNumber, `Track my Neo order ${checkout.order.orderNumber}`))}">Return to Neo WhatsApp</a>
          <a class="secondary" href="/stores/${escapeAttr(page.store.slug)}/products/${escapeAttr(page.selected.product.id)}">Back to product</a>
        </div>
      </main>
    `,
  );
}

function sellerPickupAddressForm(rawBody: WebRequestBody, contentType: string | undefined, session: SellerSessionContext) {
  const form = parseIncomingForm(rawBody, contentType);
  return {
    actorUserId: session.user.id,
    merchantId: session.merchant.id,
    recipientName: required(form.get("recipientName") ?? undefined, "Handoff contact name"),
    phoneNumber: requiredPhone(form.get("phoneNumber") ?? undefined),
    line1: required(form.get("line1") ?? undefined, "Street or pickup point"),
    line2: form.get("line2") ?? undefined,
    city: required(form.get("city") ?? undefined, "City or area"),
    state: required(form.get("state") ?? undefined, "State"),
    country: "Nigeria",
    landmark: form.get("landmark") ?? undefined,
    deliveryInstructions: form.get("deliveryInstructions") ?? undefined,
  };
}

/** The handoff page opened from a WhatsApp order: bound to that order and usable for one save. */
async function sellerHandoffLinkResponse(
  db: AppDatabase,
  env: RuntimeEnv,
  method: string,
  token: string,
  session: SellerSessionContext,
  csrfToken: string | undefined,
  rawBody: WebRequestBody,
  contentType: string | undefined,
): Promise<WebResponse> {
  const viewer = { userId: session.user.id, merchantId: session.merchant.id };
  const unusable = (reason?: ScopedWebHandoffErrorCode): WebResponse => ({
    status: 410,
    contentType: "text/html; charset=utf-8",
    body: renderSellerHandoffUnusablePage(env.PUBLIC_WHATSAPP_PHONE_NUMBER, reason === "replayed"),
  });
  let orderId: string;
  try {
    orderId = (await verifyScopedWebHandoff(sellerHandoffAccess(db, token, viewer))).subjectId;
  } catch (error) {
    if (error instanceof ScopedWebHandoffError) return unusable(error.code);
    throw error;
  }
  const subject = await sellerHandoffSubject(db, viewer.merchantId, orderId);
  if (!subject) return unusable();
  const context = { action: `/seller/handoff/${token}`, orderNumber: subject.orderNumber };
  const page = async () => await getSellerDashboardPage(db, session);
  if (method === "GET") return htmlResponse(renderSellerHandoffPage(await page(), undefined, csrfToken, undefined, context));

  try {
    const address = sellerPickupAddressForm(rawBody, contentType, session);
    // A save that fails leaves the link unused.
    const plan = await submitSellerHandoff(db, { token, viewer, orderId, save: (tx) => setMerchantPickupAddress(tx, address) });
    if (plan.status === "rejected") return unusable(plan.reason);
  } catch (error) {
    const message = error instanceof Error ? error.message : "The private courier handoff point could not be saved.";
    return { status: 400, contentType: "text/html; charset=utf-8", body: renderSellerHandoffPage(await page(), message, csrfToken, undefined, context) };
  }
  // Redirect so a refresh shows the saved point and does not post again.
  return redirectResponse("/seller/handoff?saved=order");
}

async function sellerWebResponse(
  db: AppDatabase,
  env: RuntimeEnv,
  method: string,
  parts: string[],
  url: URL,
  rawBody: WebRequestBody,
  cookieHeader: string | undefined,
  injectedIdentityProvider?: IdentityProvider,
  injectedPayoutProvider?: PayoutProvider,
  injectedLogisticsProvider?: LogisticsProvider,
  injectedWhatsAppProvider?: WhatsAppProvider,
  injectedUploadStorage?: UploadStorage,
  contentType?: string,
  injectedSellerCatalogImportProvider?: SellerCatalogImportProvider,
  request?: WebRequestContext,
): Promise<WebResponse> {
  const textBody = bodyText(rawBody);
  const session = await sellerSessionContext(db, cookieHeader, env.AUTH_SESSION_SECRET);
  const csrfToken = session ? csrfTokenForSession(session.session.id, env.AUTH_SESSION_SECRET) : undefined;

  if (parts.length === 1 && method === "GET") {
    return session ? htmlResponse(renderSellerDashboardPage(await getSellerDashboardPage(db, session, { includeAttention: env.RETENTION_SELLER_ATTENTION_ENABLED === true }), env.PUBLIC_WHATSAPP_PHONE_NUMBER)) : htmlResponse(renderSellerClaimPage());
  }

  if (parts.length === 2 && parts[1] === "claim") {
    if (method === "GET") {
      return htmlResponse(renderSellerClaimPage());
    }

    try {
      const challenge = await createSellerAuthChallenge(db, parseSellerClaimForm(textBody).phoneNumber);
      if (await signInLinkCanBeSent(db, challenge.phoneNumber, request)) await sendSellerMagicLink(db, env, challenge.phoneNumber, sellerVerifyPath(challenge), challenge.id, injectedWhatsAppProvider);
      return { status: 202, contentType: "text/html; charset=utf-8", body: renderSellerMagicLinkSentPage(env, challenge.phoneNumber, sellerVerifyPath(challenge)) };
    } catch (error) {
      if (isUnlinkedClaimError(error)) {
        return { status: 202, contentType: "text/html; charset=utf-8", body: renderSellerMagicLinkSentPage(env, "", "") };
      }
      const message = error instanceof Error ? error.message : "Seller claim failed.";
      return { status: 400, contentType: "text/html; charset=utf-8", body: renderSellerClaimPage(message) };
    }
  }

  if (parts.length === 2 && parts[1] === "verify" && method === "GET") {
    if (!env.AUTH_SESSION_SECRET) {
      return serverErrorResponse("Seller dashboard sessions are not configured.");
    }

    const token = url.searchParams.get("token") ?? "";
    const requestedReturn = url.searchParams.get("returnTo");
    const handoffReturn = requestedReturn === "/seller/handoff" || SELLER_HANDOFF_LINK_PATH.test(requestedReturn ?? "");
    const returnTo = requestedReturn === "/seller/catalogue/connect" || handoffReturn ? requestedReturn! : "/seller";

    try {
      const verifiedSession = await verifySellerAuthChallenge(db, token);
      return redirectResponse(returnTo, {
        "Set-Cookie": sellerSessionCookie(verifiedSession, env.AUTH_SESSION_SECRET, { secure: isRemoteDeployedEnv(env) }),
      });
    } catch (error) {
      // A used or expired link signs nobody in. A browser already signed in to the shop it was
      // issued for goes on to the handoff page, which makes its own checks.
      if (handoffReturn && session && await sellerAuthChallengeMerchantId(db, token) === session.merchant.id) {
        return redirectResponse(returnTo);
      }
      const message = handoffReturn
        ? "This sign-in link has already been used or has expired. To get a new one in WhatsApp, send “View orders” and open your order, or send “Update handoff”."
        : error instanceof Error ? error.message : "Magic link failed.";
      return { status: 400, contentType: "text/html; charset=utf-8", body: renderSellerClaimPage(message) };
    }
  }

  if (parts.length === 4 && parts[1] === "catalogue" && parts[2] === "images" && method === "GET") {
    if (!session) return forbiddenResponse("Sign in as a seller to view draft product photos.");
    return privateUploadResponse(db, requestUploadStorage(env, { uploadStorage: injectedUploadStorage }), parts[3] ?? "", {
      ownerUserId: session.user.id,
      purpose: "seller_product_image",
    });
  }

  if (parts.length === 2 && parts[1] === "handoff") {
    if (!session) return method === "GET" ? htmlResponse(renderSellerClaimPage()) : forbiddenResponse("Sign in as the shop owner to manage the courier handoff point.");
    const page = async () => await getSellerDashboardPage(db, session);
    if (method === "GET") {
      const saved = url.searchParams.get("saved");
      const notice = saved === "1" ? "Private courier handoff point saved."
        : saved === "order" ? "Private courier handoff point saved. Saving does not accept an order: return to WhatsApp and choose Accept order."
        : undefined;
      return htmlResponse(renderSellerHandoffPage(await page(), undefined, csrfToken, notice));
    }
    const csrfError = csrfFailureResponse(rawBody, session, env.AUTH_SESSION_SECRET, contentType);
    if (csrfError) return csrfError;
    try {
      await setMerchantPickupAddress(db, sellerPickupAddressForm(rawBody, contentType, session));
      return redirectResponse("/seller/handoff?saved=1");
    } catch (error) {
      return { status: 400, contentType: "text/html; charset=utf-8", body: renderSellerHandoffPage(await page(), error instanceof Error ? error.message : "The private courier handoff point could not be saved.", csrfToken) };
    }
  }

  if (parts.length === 3 && parts[1] === "handoff") {
    if (!session) return method === "GET" ? htmlResponse(renderSellerClaimPage()) : forbiddenResponse("Sign in as the shop owner to manage the courier handoff point.");
    if (method === "POST") {
      const csrfError = csrfFailureResponse(rawBody, session, env.AUTH_SESSION_SECRET, contentType);
      if (csrfError) return csrfError;
    }
    return await sellerHandoffLinkResponse(db, env, method, parts[2] ?? "", session, csrfToken, rawBody, contentType);
  }

  if (parts.length >= 2 && parts[1] === "orders") {
    if (!session) {
      return method === "GET" ? htmlResponse(renderSellerClaimPage()) : forbiddenResponse("Sign in as a seller to manage orders.");
    }

    if (parts.length === 2 && method === "GET") {
      const filterStatus = parseOrderStatusFilter(url.searchParams.get("status"));
      return htmlResponse(renderSellerOrdersPage(await getSellerOrdersPage(db, session, { filterStatus }), undefined, csrfToken));
    }

    if (parts.length === 3) {
      const orderNumber = parts[2] ?? "";

      if (method === "POST") {
        const csrfError = csrfFailureResponse(rawBody, session, env.AUTH_SESSION_SECRET);
        if (csrfError) return csrfError;
      }

      const detailPage = await getSellerOrderDetailPage(db, session, orderNumber);

      if (!detailPage) {
        return notFoundResponse("We could not find that seller order.");
      }

      if (method === "GET") {
        const dispatchToken = !detailPage.dispatchBookingState && nextSellerOrderAction(detailPage.order, detailPage.pendingQuote)?.intent === "confirm_dispatch"
          ? sellerOrderDispatchToken(detailPage, session.session.id, required(env.AUTH_SESSION_SECRET, "AUTH_SESSION_SECRET"))
          : undefined;
        return htmlResponse(renderSellerOrderDetailPage(detailPage, undefined, csrfToken, undefined, dispatchToken));
      }

      try {
        const form = new URLSearchParams(textBody);
        const authSecret = required(env.AUTH_SESSION_SECRET, "AUTH_SESSION_SECRET");
        if (form.get("intent") === "accept_order") {
          const token = sellerOrderAcceptanceToken(detailPage, session.session.id, authSecret);
          return htmlResponse(renderSellerOrderDetailPage(detailPage, undefined, csrfToken, token));
        }
        await submitSellerOrderAction(
          db,
          detailPage,
          textBody,
          providerForWebSideEffect(env, injectedLogisticsProvider, () => createLogisticsProviderFromEnv(env), "logistics"),
          effectiveLogisticsDeliveryMode(env),
          `web:${session.session.id}:${detailPage.order.id}`,
          { sessionId: session.session.id, secret: authSecret },
          env,
        );
        return redirectResponse(`/seller/orders/${encodeURIComponent(orderNumber)}`);
      } catch (error) {
        const message = error instanceof Error ? error.message : "Order update failed.";
        const currentPage = (await getSellerOrderDetailPage(db, session, orderNumber)) ?? detailPage;
        const dispatchToken = !currentPage.dispatchBookingState && nextSellerOrderAction(currentPage.order, currentPage.pendingQuote)?.intent === "confirm_dispatch"
          ? sellerOrderDispatchToken(currentPage, session.session.id, required(env.AUTH_SESSION_SECRET, "AUTH_SESSION_SECRET"))
          : undefined;
        return { status: 400, contentType: "text/html; charset=utf-8", body: renderSellerOrderDetailPage(currentPage, message, csrfToken, undefined, dispatchToken) };
      }
    }
  }

  if (parts.length === 2 && parts[1] === "payouts") {
    if (!session) return method === "GET" ? htmlResponse(renderSellerClaimPage()) : forbiddenResponse("Sign in as a seller to manage payouts.");
    const page = async () => getSellerPayoutsPage(db, session, {
      transfersEnabled: env.PAYOUT_TRANSFERS_ENABLED ?? false,
      sandboxPayouts: env.CLOSED_BETA_SANDBOX_PAYOUTS_ENABLED,
      balanceFilter: method === "GET" ? parseSellerEarningsFilter(url.searchParams.get("status")) : undefined,
    });
    if (method === "GET") return htmlResponse(renderSellerPayoutsPage(await page(), undefined, csrfToken, undefined, env.PUBLIC_WHATSAPP_PHONE_NUMBER));
    const csrfError = csrfFailureResponse(rawBody, session, env.AUTH_SESSION_SECRET, contentType);
    if (csrfError) return csrfError;
    try {
      const form = new URLSearchParams(textBody);
      const intent = form.get("intent");
      if (intent === "cancel_payout") return redirectResponse("/seller/payouts");
      const currentPage = await page();
      if (intent === "review_payout") {
        const payoutId = required(form.get("payoutId") ?? undefined, "Payout");
        const review: SellerPayoutReview = {
          payoutId,
          confirmationToken: sellerPayoutConfirmationToken(currentPage, payoutId, session.session.id, required(env.AUTH_SESSION_SECRET, "AUTH_SESSION_SECRET")),
        };
        return htmlResponse(renderSellerPayoutsPage(currentPage, undefined, csrfToken, review, env.PUBLIC_WHATSAPP_PHONE_NUMBER));
      }
      if (intent !== "confirm_payout") throw new Error("Review the exact recipient and amount, then use Confirm payout.");
      const payoutId = required(form.get("payoutId") ?? undefined, "Payout");
      if (!isValidSellerPayoutConfirmationToken(
        currentPage,
        payoutId,
        session.session.id,
        required(env.AUTH_SESSION_SECRET, "AUTH_SESSION_SECRET"),
        form.get("payoutConfirmationToken") ?? "",
      )) throw new Error("Review the exact recipient and amount, then use Confirm payout.");
      await queuePayoutTransfer(db, {
        actor: { actorType: "user", actorId: session.user.id },
        payoutId,
        provider: injectedPayoutProvider ?? disabledPayoutProvider,
        transfersEnabled: env.PAYOUT_TRANSFERS_ENABLED ?? false,
        notificationProvider: injectedWhatsAppProvider?.name ?? (env.MOCK_WHATSAPP_PROVIDER ? "mock" : "meta"),
        traceId: `seller-web:${session.session.id}`,
      });
      return redirectResponse("/seller/payouts");
    } catch (error) {
      return { status: 400, contentType: "text/html; charset=utf-8", body: renderSellerPayoutsPage(await page(), error instanceof Error ? error.message : "Payout transfer failed.", csrfToken, undefined, env.PUBLIC_WHATSAPP_PHONE_NUMBER) };
    }
  }

  if (parts.length === 2 && parts[1] === "payout-verification") {
    if (!session) return method === "GET" ? htmlResponse(renderSellerClaimPage()) : forbiddenResponse("Sign in as a seller to manage payout verification.");
    if (!env.AUTH_SESSION_SECRET) return serverErrorResponse("Payout verification encryption is not configured.");
    const provider = injectedPayoutProvider ?? disabledPayoutProvider;
    const page = async () => ({
      merchant: session.merchant,
      attempt: await latestPayoutVerificationAttemptForOwner(db, "merchant", session.merchant.id),
      eligibility: await payoutEligibilityForOwner(db, "merchant", session.merchant.id),
      recipient: await activePayoutRecipientForOwner(db, "merchant", session.merchant.id),
      sandboxPayouts: env.CLOSED_BETA_SANDBOX_PAYOUTS_ENABLED,
    });
    if (method === "GET") return htmlResponse(renderSellerPayoutVerificationPage(await page(), undefined, csrfToken));
    const csrfError = csrfFailureResponse(rawBody, session, env.AUTH_SESSION_SECRET);
    if (csrfError) return csrfError;
    const form = new URLSearchParams(textBody);
    try {
      const intent = required(form.get("intent") ?? undefined, "Verification action");
      if (intent === "start") {
        const started = await startPayoutVerification(db, {
          actor: { actorType: "user", actorId: session.user.id },
          callbackUrl: new URL("/seller/payout-verification", applicationUrl(env)).toString(),
          consent: form.get("consent") === "yes",
          encryptionSecret: env.AUTH_SESSION_SECRET,
          ownerId: session.merchant.id,
          ownerType: "merchant",
          provider,
          source: "web",
        });
        return redirectResponse(started.hostedUrl);
      }
      if (intent === "refresh") {
        await refreshPayoutVerification(db, {
          actor: { actorType: "user", actorId: session.user.id },
          attemptId: form.get("attemptId") ?? "",
          encryptionSecret: env.AUTH_SESSION_SECRET,
          ownerId: session.merchant.id,
          ownerType: "merchant",
          provider,
        });
        return redirectResponse("/seller/payout-verification");
      }
      throw new Error("Choose a supported verification action.");
    } catch (error) {
      return { status: 400, contentType: "text/html; charset=utf-8", body: renderSellerPayoutVerificationPage(await page(), error instanceof Error ? error.message : "Payout verification failed.", csrfToken) };
    }
  }

  if (parts.length === 2 && parts[1] === "payout-account") {
    if (!session) return method === "GET" ? htmlResponse(renderSellerClaimPage()) : forbiddenResponse("Sign in as a seller to manage payout details.");
    if (!env.AUTH_SESSION_SECRET) return serverErrorResponse("Seller payout encryption is not configured.");
    const provider = injectedIdentityProvider ?? createIdentityProviderFromEnv(env);
    const page = async (): Promise<SellerPayoutAccountPage> => ({
      ...await getSellerDashboardPage(db, session),
      accounts: await payoutAccountsForMerchant(db, session.merchant.id),
      banks: await provider.listBanks(),
    });

    if (method === "GET") {
      try {
        return htmlResponse(renderSellerPayoutAccountPage(await page(), undefined, csrfToken));
      } catch (error) {
        return { status: 503, contentType: "text/html; charset=utf-8", body: renderSellerPayoutAccountPage({ ...await getSellerDashboardPage(db, session), accounts: await payoutAccountsForMerchant(db, session.merchant.id), banks: [] }, error instanceof Error ? error.message : "Bank list unavailable.", csrfToken) };
      }
    }

    const csrfError = csrfFailureResponse(rawBody, session, env.AUTH_SESSION_SECRET);
    if (csrfError) return csrfError;
    const form = new URLSearchParams(textBody);
    try {
      const intent = required(form.get("intent") ?? undefined, "Payout action");
      if (intent === "resolve") {
        await submitMerchantPayoutAccount(db, { merchantId: session.merchant.id, bankCode: form.get("bankCode") ?? "", accountNumber: form.get("accountNumber") ?? "", encryptionSecret: env.AUTH_SESSION_SECRET, provider, actor: { actorType: "user", actorId: session.user.id } });
      } else if (intent === "confirm" || intent === "decline") {
        await confirmMerchantPayoutAccount(db, { merchantId: session.merchant.id, payoutAccountId: form.get("payoutAccountId") ?? "", confirm: intent === "confirm", actor: { actorType: "user", actorId: session.user.id } });
      } else {
        throw new Error("Choose a supported payout action.");
      }
      return redirectResponse("/seller/payout-account");
    } catch (error) {
      return { status: 400, contentType: "text/html; charset=utf-8", body: renderSellerPayoutAccountPage(await page(), error instanceof Error ? error.message : "Payout account update failed.", csrfToken) };
    }
  }

  if (parts.length === 2 && parts[1] === "customers") {
    if (!session) {
      return method === "GET" ? htmlResponse(renderSellerClaimPage()) : forbiddenResponse("Sign in as a seller to manage customers.");
    }

    const segment = parseCustomerSegment(url.searchParams.get("segment"));

    if (method === "GET") {
      return htmlResponse(renderSellerCustomersPage(await getSellerCustomersPage(db, session, { segment }), undefined, csrfToken));
    }

    const csrfError = csrfFailureResponse(rawBody, session, env.AUTH_SESSION_SECRET);
    if (csrfError) return csrfError;

    try {
      const page = await getSellerCustomersPage(db, session, { segment });
      const form = new URLSearchParams(textBody);
      const intent = required(form.get("intent") ?? undefined, "Follow-up action");
      const authSecret = required(env.AUTH_SESSION_SECRET, "AUTH_SESSION_SECRET");
      if (intent === "review_follow_up") {
        const buyerId = required(form.get("buyerId") ?? undefined, "Buyer");
        const template = parseFollowUpTemplate(form.get("template"));
        const customer = await sellerCustomerForMerchant(db, page.merchant.id, buyerId);
        if (!customer) throw new Error("Customer is not linked to this seller.");
        const permission = await sellerFollowUpPermission(db, customer, template);
        if (!permission.allowed) throw new Error(permission.reason);
        const review: SellerFollowUpReview = {
          buyerId,
          template,
          recipient: customer.buyer.name ? `${customer.buyer.name} (${customer.buyer.phoneNumber})` : customer.buyer.phoneNumber,
          message: sellerFollowUpBody(page.merchant, customer, template),
          reason: permission.reason,
          token: sellerFollowUpConfirmationToken(page, customer, template, session.session.id, authSecret),
        };
        return htmlResponse(renderSellerCustomersPage(page, undefined, csrfToken, review));
      }
      if (intent !== "confirm_follow_up") throw new Error("Choose a supported follow-up action.");
      const sourceId = `seller-follow-up:${session.session.id}:${randomUUID()}`;
      await submitSellerCustomerFollowUp(db, page, textBody,
        notificationWhatsAppProvider(db, env, sourceId, session.merchant.id, injectedWhatsAppProvider),
        { sessionId: session.session.id, secret: authSecret });
      return redirectResponse(segment ? `/seller/customers?segment=${encodeURIComponent(segment)}` : "/seller/customers");
    } catch (error) {
      const message = error instanceof Error ? error.message : "Follow-up failed.";
      return { status: 400, contentType: "text/html; charset=utf-8", body: renderSellerCustomersPage(await getSellerCustomersPage(db, session, { segment }), message, csrfToken) };
    }
  }

  if (parts.length === 2 && parts[1] === "attention" && method === "GET") {
    if (!session) return htmlResponse(renderSellerClaimPage());
    if (env.RETENTION_SELLER_ATTENTION_ENABLED !== true) return notFoundResponse("Seller attention is not enabled for this rollout.");
    const dashboard = await getSellerDashboardPage(db, session, { includeAttention: true });
    return htmlResponse(renderSellerAttentionPage({ ...dashboard, attention: dashboard.attention! }));
  }

  if (parts.length === 3 && parts[1] === "catalogue" && parts[2] === "connect") {
    if (!session) {
      return method === "GET" ? htmlResponse(renderSellerClaimPage()) : forbiddenResponse("Sign in as the merchant owner to connect an existing shop.");
    }
    if (env.SELLER_CATALOG_IMPORT_ENABLED !== true) {
      return notFoundResponse("Existing-shop connection is not enabled for this rollout.");
    }

    const page = async (): Promise<SellerCatalogConnectionPage> => {
      const dashboard = await getSellerDashboardPage(db, session);
      if (!dashboard.store) throw new Error("Create the Neo shop before importing an existing catalog.");
      return {
        ...dashboard,
        connection: await sellerCatalogConnectionForMerchant(db, session.merchant.id, session.user.id),
        latestImport: await latestSellerCatalogImport(db, session.merchant.id, session.user.id),
        metaAppId: required(env.META_APP_ID, "META_APP_ID"),
        embeddedSignupConfigId: required(env.META_EMBEDDED_SIGNUP_CONFIG_ID, "META_EMBEDDED_SIGNUP_CONFIG_ID"),
      };
    };

    if (method === "GET") {
      try {
        return htmlResponse(renderSellerCatalogConnectionPage(await page(), undefined, csrfToken, sellerCatalogNotice(url.searchParams.get("notice"))));
      } catch (error) {
        return serverErrorResponse(error instanceof Error ? error.message : "Existing-shop connection is not configured.");
      }
    }

    const csrfError = csrfFailureResponse(rawBody, session, env.AUTH_SESSION_SECRET, contentType);
    if (csrfError) return csrfError;

    try {
      const form = parseIncomingForm(rawBody, contentType);
      const intent = required(form.get("intent") ?? undefined, "Catalog connection action");
      const provider = injectedSellerCatalogImportProvider ?? createMetaSellerCatalogImportProviderFromEnv(env);
      const encryptionSecret = required(env.AUTH_SESSION_SECRET, "AUTH_SESSION_SECRET");
      const dashboard = await getSellerDashboardPage(db, session);
      if (!dashboard.store) throw new Error("Create the Neo shop before importing an existing catalog.");

      if (intent === "authorize_meta") {
        await authorizeSellerCatalogConnection(db, {
          actorUserId: session.user.id,
          merchantId: session.merchant.id,
          authorizationCode: required(form.get("authorizationCode") ?? undefined, "Meta authorization code"),
          businessId: required(form.get("businessId") ?? undefined, "Meta business id"),
          whatsappBusinessAccountId: required(form.get("whatsappBusinessAccountId") ?? undefined, "Meta WhatsApp Business Account id"),
          encryptionSecret,
          provider,
        });
        return redirectResponse("/seller/catalogue/connect?notice=authorized");
      }
      if (intent === "preview_import") {
        await previewSellerCatalogImport(db, {
          actorUserId: session.user.id,
          merchantId: session.merchant.id,
          storeId: dashboard.store.id,
          catalogId: required(form.get("catalogId") ?? undefined, "Meta catalog"),
          defaultCategory: session.merchant.category,
          encryptionSecret,
          provider,
        });
        return redirectResponse("/seller/catalogue/connect?notice=preview");
      }
      if (intent === "confirm_import") {
        await confirmSellerCatalogImport(db, {
          actorUserId: session.user.id,
          importId: required(form.get("importId") ?? undefined, "Catalog import"),
          previewDigest: required(form.get("previewDigest") ?? undefined, "Catalog preview"),
        });
        return redirectResponse("/seller/catalogue/connect?notice=imported");
      }
      if (intent === "cancel_import") {
        await cancelSellerCatalogImport(db, {
          actorUserId: session.user.id,
          importId: required(form.get("importId") ?? undefined, "Catalog import"),
        });
        return redirectResponse("/seller/catalogue/connect?notice=cancelled");
      }
      if (intent === "review_disconnect_meta") {
        const currentPage = await page();
        return htmlResponse(renderSellerCatalogConnectionPage(
          currentPage,
          undefined,
          csrfToken,
          undefined,
          sellerCatalogDisconnectToken(currentPage, session.session.id, encryptionSecret),
        ));
      }
      if (intent === "disconnect_meta") {
        const currentPage = await page();
        if (!isValidSellerCatalogDisconnectToken(
          currentPage,
          session.session.id,
          encryptionSecret,
          form.get("disconnectToken") ?? "",
        )) {
          throw new Error("The Meta disconnect review is stale. Review the current connection again.");
        }
        await revokeSellerCatalogConnection(db, {
          actorUserId: session.user.id,
          merchantId: session.merchant.id,
          encryptionSecret,
          provider,
        });
        return redirectResponse("/seller/catalogue/connect?notice=disconnected");
      }
      throw new Error("Choose a supported catalog connection action.");
    } catch (error) {
      const message = error instanceof Error ? error.message : "Existing-shop connection failed.";
      return { status: 400, contentType: "text/html; charset=utf-8", body: renderSellerCatalogConnectionPage(await page(), message, csrfToken) };
    }
  }

  if (parts.length === 2 && parts[1] === "catalogue") {
    if (!session) {
      return method === "GET" ? htmlResponse(renderSellerClaimPage()) : forbiddenResponse("Sign in as a seller to manage catalogue.");
    }

    if (method === "GET") {
      return htmlResponse(renderSellerCataloguePage(
        await getSellerCataloguePage(db, session),
        undefined,
        csrfToken,
        undefined,
        sellerCatalogueNotice(url.searchParams.get("notice")),
      ));
    }

    const csrfError = csrfFailureResponse(rawBody, session, env.AUTH_SESSION_SECRET, contentType);
    if (csrfError) return csrfError;

    try {
      const page = await getSellerCataloguePage(db, session);
      const form = parseIncomingForm(rawBody, contentType);
      const authSecret = required(env.AUTH_SESSION_SECRET, "AUTH_SESSION_SECRET");
      if (form.get("intent") === "review_publish") {
        const productId = required(form.get("productId") ?? undefined, "Product id");
        const token = sellerProductPublicationToken(page, productId, session.session.id, authSecret);
        return htmlResponse(renderSellerCataloguePage(page, undefined, csrfToken, { productId, token }));
      }
      if (form.get("intent") === "review_hide") {
        const productId = required(form.get("productId") ?? undefined, "Product id");
        const token = sellerProductVisibilityToken(page, productId, session.session.id, authSecret);
        return htmlResponse(renderSellerCataloguePage(page, undefined, csrfToken, undefined, undefined, { productId, token }));
      }
      if (form.get("intent") === "review_stock") {
        const productId = required(form.get("productId") ?? undefined, "Product id");
        const variantId = required(form.get("variantId") ?? undefined, "Variant id");
        const stock = parseWholeNumberInput(form.get("stock") ?? undefined, "Stock");
        const token = sellerProductStockToken(page, productId, variantId, stock, session.session.id, authSecret);
        return htmlResponse(renderSellerCataloguePage(page, undefined, csrfToken, undefined, undefined, undefined, { productId, variantId, stock, token }));
      }
      const result = await submitSellerCatalogueAction(db, page, rawBody, {
        sessionId: session.session.id,
        secret: authSecret,
        contentType,
        uploadStorage: requestUploadStorage(env, { uploadStorage: injectedUploadStorage }),
      });
      return redirectResponse(result.notice ? `/seller/catalogue?notice=${encodeURIComponent(result.notice)}` : "/seller/catalogue");
    } catch (error) {
      const message = error instanceof Error ? error.message : "Catalogue update failed.";
      return { status: 400, contentType: "text/html; charset=utf-8", body: renderSellerCataloguePage(await getSellerCataloguePage(db, session), message, csrfToken) };
    }
  }

  return notFoundResponse("That seller dashboard page does not exist yet.");
}

async function creatorWebResponse(db: AppDatabase, env: RuntimeEnv, method: string, parts: string[], url: URL, rawBody: string, request?: WebRequestContext): Promise<WebResponse> {
  const session = await creatorSessionContext(db, request?.cookie, env.AUTH_SESSION_SECRET);
  const csrfToken = session ? csrfTokenForSession(session.session.id, env.AUTH_SESSION_SECRET) : undefined;
  if (parts.length === 1 && method === "GET") return session ? redirectResponse("/creator/payouts") : htmlResponse(renderCreatorClaimPage());
  if (parts.length === 2 && parts[1] === "claim") {
    if (method === "GET") return htmlResponse(renderCreatorClaimPage());
    try {
      const phoneNumber = requiredPhone(new URLSearchParams(rawBody).get("phoneNumber") ?? undefined);
      await withSignInQueue(db, env, phoneNumber, async (tx, guard) => {
        if (guard && await signInLinkOnItsWay(tx, "creator-challenge", await recentCreatorAuthChallengeIds(tx, phoneNumber), "")) return;
        const challenge = await createCreatorAuthChallenge(tx, phoneNumber);
        if (await signInLinkCanBeSent(tx, challenge.phoneNumber, request)) await sendCreatorMagicLink(tx, env, challenge.phoneNumber, creatorVerifyPath(challenge), challenge.id, request?.whatsappProvider);
      });
      return { status: 202, contentType: "text/html; charset=utf-8", body: renderCreatorClaimAcceptedPage() };
    } catch (error) {
      if (isUnlinkedClaimError(error)) {
        return { status: 202, contentType: "text/html; charset=utf-8", body: renderCreatorClaimAcceptedPage() };
      }
      return { status: 400, contentType: "text/html; charset=utf-8", body: renderCreatorClaimPage(error instanceof Error ? error.message : "Creator claim failed.") };
    }
  }
  if (parts.length === 2 && parts[1] === "verify" && method === "GET") {
    if (!env.AUTH_SESSION_SECRET) return serverErrorResponse("Creator sessions are not configured.");
    try {
      const verified = await verifyCreatorAuthChallenge(db, url.searchParams.get("token") ?? "");
      return redirectResponse("/creator/payouts", { "Set-Cookie": creatorSessionCookie(verified, env.AUTH_SESSION_SECRET, { secure: isRemoteDeployedEnv(env) }) });
    } catch (error) {
      return { status: 400, contentType: "text/html; charset=utf-8", body: renderCreatorClaimPage(error instanceof Error ? error.message : "Magic link failed.") };
    }
  }
  if (parts.length === 2 && parts[1] === "payout-verification") {
    if (!session) return method === "GET" ? htmlResponse(renderCreatorClaimPage()) : forbiddenResponse("Sign in as the creator to manage payout verification.");
    if (!env.AUTH_SESSION_SECRET) return serverErrorResponse("Payout verification encryption is not configured.");
    const provider = request?.payoutProvider ?? disabledPayoutProvider;
    const page = async () => ({
      creator: session.creator,
      attempt: await latestPayoutVerificationAttemptForOwner(db, "creator", session.creator.id),
      eligibility: await payoutEligibilityForOwner(db, "creator", session.creator.id),
      recipient: await activePayoutRecipientForOwner(db, "creator", session.creator.id),
      sandboxPayouts: env.CLOSED_BETA_SANDBOX_PAYOUTS_ENABLED,
    });
    if (method === "GET") return htmlResponse(renderCreatorPayoutVerificationPage(await page(), undefined, csrfToken));
    const csrfError = csrfFailureResponse(rawBody, session, env.AUTH_SESSION_SECRET);
    if (csrfError) return csrfError;
    const form = new URLSearchParams(rawBody);
    try {
      const intent = required(form.get("intent") ?? undefined, "Verification action");
      if (intent === "start") {
        const started = await startPayoutVerification(db, { actor: { actorType: "user", actorId: session.user.id }, callbackUrl: new URL("/creator/payout-verification", applicationUrl(env)).toString(), consent: form.get("consent") === "yes", encryptionSecret: env.AUTH_SESSION_SECRET, ownerId: session.creator.id, ownerType: "creator", provider, source: "web" });
        return redirectResponse(started.hostedUrl);
      }
      if (intent === "refresh") {
        await refreshPayoutVerification(db, { actor: { actorType: "user", actorId: session.user.id }, attemptId: form.get("attemptId") ?? "", encryptionSecret: env.AUTH_SESSION_SECRET, ownerId: session.creator.id, ownerType: "creator", provider });
        return redirectResponse("/creator/payout-verification");
      }
      throw new Error("Choose a supported verification action.");
    } catch (error) {
      return { status: 400, contentType: "text/html; charset=utf-8", body: renderCreatorPayoutVerificationPage(await page(), error instanceof Error ? error.message : "Payout verification failed.", csrfToken) };
    }
  }
  if (parts.length === 2 && parts[1] === "payouts") {
    if (!session) return method === "GET" ? htmlResponse(renderCreatorClaimPage()) : forbiddenResponse("Sign in as the creator to manage payouts.");
    const page = async (): Promise<CreatorPayoutsPage> => ({
      creator: session.creator,
      payouts: await creatorPayoutsForCreator(db, session.creator.id),
      eligibility: await payoutEligibilityForOwner(db, "creator", session.creator.id),
      recipient: await activePayoutRecipientForOwner(db, "creator", session.creator.id),
      attempts: await payoutTransferAttemptsForOwner(db, "creator", session.creator.id),
      transfersEnabled: env.PAYOUT_TRANSFERS_ENABLED ?? false,
      negativeBalance: await settlementNegativeBalance(db, { ownerType: "creator", ownerId: session.creator.id, currency: "NGN" }),
      sandboxPayouts: env.CLOSED_BETA_SANDBOX_PAYOUTS_ENABLED,
    });
    if (method === "GET") return htmlResponse(renderCreatorPayoutsPage(await page(), undefined, csrfToken));
    const csrfError = csrfFailureResponse(rawBody, session, env.AUTH_SESSION_SECRET);
    if (csrfError) return csrfError;
    try {
      await queuePayoutTransfer(db, {
        actor: { actorType: "user", actorId: session.user.id },
        payoutId: new URLSearchParams(rawBody).get("payoutId") ?? "",
        provider: request?.payoutProvider ?? disabledPayoutProvider,
        transfersEnabled: env.PAYOUT_TRANSFERS_ENABLED ?? false,
        notificationProvider: request?.whatsappProvider?.name ?? (env.MOCK_WHATSAPP_PROVIDER ? "mock" : "meta"),
        traceId: `creator-web:${session.session.id}`,
      });
      return redirectResponse("/creator/payouts");
    } catch (error) {
      return { status: 400, contentType: "text/html; charset=utf-8", body: renderCreatorPayoutsPage(await page(), error instanceof Error ? error.message : "Creator payout transfer failed.", csrfToken) };
    }
  }
  return notFoundResponse("That creator page does not exist yet.");
}

export async function getSellerDashboardPage(
  db: AppDatabase,
  session: { merchant: MerchantRecord; user: UserRecord },
  options: { includeAttention?: boolean } = {},
): Promise<SellerDashboardPage> {
  const store = await storeForMerchant(db, session.merchant.id);

  return {
    merchant: session.merchant,
    pickupAddress: session.merchant.pickupAddressId ? await addressForUser(db, session.merchant.pickupAddressId, session.user.id) : undefined,
    store,
    user: session.user,
    payoutAccount: await activePayoutAccountForMerchant(db, session.merchant.id),
    catalogue: store ? await catalogueSummaryForStore(db, store.id) : { totalProducts: 0, publishedProducts: 0, activeVariants: 0, availableForSale: 0 },
    ...(options.includeAttention ? { attention: await getSellerAttentionSummary(db, { merchantId: session.merchant.id, actorUserId: session.user.id }) } : {}),
  };
}

export function renderSellerPayoutAccountPage(page: SellerPayoutAccountPage, error?: string, csrfToken?: string): string {
  const pending = page.accounts.find((account) => account.status === "pending_confirmation");
  return pageShell(
    `${page.merchant.businessName} payout account`,
    `<main class="seller-shell">
      ${sellerSidebar("payout-account")}
      <section class="seller-main">
        <div class="seller-topline"><div><p class="eyebrow">Payout setup</p><h1>Confirm where Neo should pay you</h1><p class="lede">Neo resolves the bank account name first. Confirm only if the displayed name is yours.</p></div></div>
        ${error ? `<p class="form-error" role="alert">${escapeHtml(error)}</p>` : ""}
        ${pending ? `<section class="seller-panel"><h2>Confirm resolved account</h2><p>We found this account name: <strong>${escapeHtml(pending.resolvedAccountName)}</strong>. Is this your account?</p><p>${escapeHtml(pending.bankName)} · account ending ${escapeHtml(pending.accountNumberLast4)}</p><p class="muted">Confirming the name starts the protected review state. Any required cooling period appears in payout verification before money can move.</p><form class="inline-actions" method="post" action="/seller/payout-account">${csrfInput(csrfToken)}<input type="hidden" name="payoutAccountId" value="${escapeAttr(pending.id)}"><button class="primary" name="intent" value="confirm" type="submit">Yes, confirm</button><button class="secondary" name="intent" value="decline" type="submit">No, change it</button><a class="secondary" href="/seller">Cancel</a></form></section>` : ""}
        ${page.payoutAccount ? `<section class="seller-panel"><h2>Active payout account</h2><p><strong>${escapeHtml(page.payoutAccount.resolvedAccountName)}</strong><br>${escapeHtml(page.payoutAccount.bankName)} · ending ${escapeHtml(page.payoutAccount.accountNumberLast4)}</p><span class="badge">Bank verified</span></section>` : ""}
        <form class="seller-panel catalogue-form" method="post" action="/seller/payout-account">
          ${csrfInput(csrfToken)}<input type="hidden" name="intent" value="resolve"><h2>${page.payoutAccount ? "Replace payout account" : "Add payout account"}</h2>
          <label>Bank <select name="bankCode" required><option value="">Choose bank</option>${page.banks.map((bank) => `<option value="${escapeAttr(bank.code)}">${escapeHtml(bank.name)}</option>`).join("")}</select></label>
          <label>10-digit account number <input name="accountNumber" inputmode="numeric" autocomplete="off" pattern="[0-9]{10}" maxlength="10" required></label>
          <button class="primary submit" type="submit" ${page.banks.length ? "" : "disabled"}>Resolve account name</button>
        </form>
      </section>
    </main>`,
  );
}

function renderSellerPayoutVerificationPage(page: { merchant: MerchantRecord; attempt?: PayoutVerificationAttempt; eligibility?: PayoutEligibilityRecord; recipient?: PayoutRecipientRecord; sandboxPayouts?: boolean }, error?: string, csrfToken?: string): string {
  const attempt = page.attempt;
  const eligibility = page.eligibility;
  const canRefresh = attempt?.status === "awaiting_provider";
  return pageShell(
    `${page.merchant.businessName} payout verification`,
    `<main class="seller-shell">
      ${sellerSidebar("payout-verification")}
      <section class="seller-main">
        <div class="seller-topline"><div><p class="eyebrow">Protected payout setup</p><h1>Verify who can receive payouts</h1><p class="lede">We need to verify your identity before protected financial activity. Do not send your NIN in chat. Read the purpose and consent below, then continue only in the secure provider step.</p></div></div>
        ${page.sandboxPayouts ? `<p class="form-error" role="status"><strong>Closed-beta simulation:</strong> this verifies the workflow only. No money will move.</p>` : ""}
        ${error ? `<p class="form-error" role="alert">${escapeHtml(error)}</p>` : ""}
        <section class="seller-panel"><h2>Current eligibility</h2><p><strong>${escapeHtml(titleCase(eligibility?.status ?? "not started"))}</strong></p><p class="muted">${escapeHtml(eligibility?.reason ?? "A confirmed bank name alone does not make this account payout eligible.")}</p>${eligibility?.coolingUntil ? `<p>Cooling until ${escapeHtml(formatDateTime(eligibility.coolingUntil))}.</p>` : ""}</section>
        ${page.recipient ? `<section class="seller-panel"><h2>Active provider recipient</h2><p><strong>${escapeHtml(page.recipient.accountName)}</strong><br>${escapeHtml(page.recipient.bankName)} · ending ${escapeHtml(page.recipient.accountNumberLast4)}</p><span class="badge">${escapeHtml(titleCase(page.recipient.status))}</span></section>` : ""}
        ${canRefresh ? `<form class="seller-panel" method="post" action="/seller/payout-verification">${csrfInput(csrfToken)}<input type="hidden" name="intent" value="refresh"><input type="hidden" name="attemptId" value="${escapeAttr(attempt.id)}"><h2>Finished at the provider?</h2><p>Return here after the hosted check and ask Neo to refresh the result.</p><button class="primary" type="submit">Refresh verification result</button></form>` : ""}
        ${attempt?.status === "pending_review" ? `<section class="seller-panel"><h2>Operations review pending</h2><p>The provider check passed. Neo operations must review the recipient before it can become eligible.</p></section>` : ""}
        ${!attempt || ["approved", "rejected", "provider_failed", "expired", "cancelled"].includes(attempt.status) ? `<form class="seller-panel catalogue-form" method="post" action="/seller/payout-verification">${csrfInput(csrfToken)}<input type="hidden" name="intent" value="start"><h2>${page.recipient ? "Replace payout recipient" : "Start protected verification"}</h2><p>Purpose: confirm the protected recipient is authorised for seller financial activity. Verification alone does not move money.</p><label class="check"><input type="checkbox" name="consent" value="yes" required> I consent to the hosted provider checking identity/business details for payout eligibility under the current policy.</label><div class="inline-actions"><button class="primary submit" type="submit">${attempt && ["rejected", "provider_failed", "expired", "cancelled"].includes(attempt.status) ? "Try again" : "Start secure verification"}</button><a class="secondary" href="${escapeAttr(neoWhatsAppLink(undefined, "I need help with secure seller verification"))}">Get help</a></div></form>` : ""}
        <section class="seller-panel"><h2>Money movement</h2><p>${page.sandboxPayouts ? "Sandbox transfers are enabled for workflow testing, but they do not send money." : "Transfer execution is not enabled. Verification and recipient approval do not send money."}</p></section>
      </section>
    </main>`,
  );
}

function renderCreatorClaimPage(error?: string): string {
  return pageShell("Creator payout access", `<main><p class="eyebrow">Creator access</p><h1>Open creator payout setup</h1><p class="lede">We send a one-time link to the WhatsApp number already tied to the creator profile.</p>${error ? `<p class="form-error" role="alert">${escapeHtml(error)}</p>` : ""}<form class="checkout-form" method="post" action="/creator/claim"><label>WhatsApp number <input name="phoneNumber" autocomplete="tel" required></label><button class="primary" type="submit">Send secure link</button></form></main>`);
}

function renderCreatorClaimAcceptedPage(): string {
  return pageShell("Check WhatsApp", `<main><p class="eyebrow">Creator access</p><h1>Check WhatsApp</h1><p>If that phone is linked to a creator profile, a short-lived payout setup link will arrive in WhatsApp.</p></main>`);
}

function renderCreatorPayoutVerificationPage(page: { creator: CreatorRecord; attempt?: PayoutVerificationAttempt; eligibility?: PayoutEligibilityRecord; recipient?: PayoutRecipientRecord; sandboxPayouts?: boolean }, error?: string, csrfToken?: string): string {
  const attempt = page.attempt;
  return pageShell(`${page.creator.displayName} payout verification`, `<main><p class="eyebrow">Creator payouts</p><h1>Protected payout verification</h1><p class="lede">Identity details stay in the hosted provider flow. Never send BVN or NIN in WhatsApp or this page.</p>${page.sandboxPayouts ? `<p class="form-error" role="status"><strong>Closed-beta simulation:</strong> this verifies the workflow only. No money will move.</p>` : ""}${error ? `<p class="form-error" role="alert">${escapeHtml(error)}</p>` : ""}<section><h2>Current eligibility</h2><p><strong>${escapeHtml(titleCase(page.eligibility?.status ?? "not started"))}</strong></p><p>${escapeHtml(page.eligibility?.reason ?? "Creator verification and an active provider recipient are required.")}</p></section>${page.recipient ? `<section><h2>Active recipient</h2><p>${escapeHtml(page.recipient.accountName)} · ${escapeHtml(page.recipient.bankName)} · ending ${escapeHtml(page.recipient.accountNumberLast4)}</p></section>` : ""}${attempt?.status === "awaiting_provider" ? `<form class="checkout-form" method="post" action="/creator/payout-verification">${csrfInput(csrfToken)}<input type="hidden" name="intent" value="refresh"><input type="hidden" name="attemptId" value="${escapeAttr(attempt.id)}"><button class="primary" type="submit">Refresh provider result</button></form>` : ""}${!attempt || ["approved", "rejected", "provider_failed", "expired", "cancelled"].includes(attempt.status) ? `<form class="checkout-form" method="post" action="/creator/payout-verification">${csrfInput(csrfToken)}<input type="hidden" name="intent" value="start"><label class="check"><input type="checkbox" name="consent" value="yes" required> I consent to hosted identity/business verification for payout eligibility.</label><button class="primary" type="submit">Continue to secure provider</button></form>` : ""}<section><h2>Money movement</h2><p>${page.sandboxPayouts ? "Sandbox transfers are enabled for workflow testing, but they do not send money." : "Transfers are not enabled. Verification and recipient approval do not send money."}</p></section></main>`);
}

export async function getSellerCataloguePage(db: AppDatabase, session: { merchant: MerchantRecord; user: UserRecord }): Promise<SellerCataloguePage> {
  const dashboard = await getSellerDashboardPage(db, session);

  return {
    ...dashboard,
    items: dashboard.store ? await sellerCatalogueForStore(db, dashboard.store.id) : [],
  };
}

export async function getSellerOrdersPage(
  db: AppDatabase,
  session: { merchant: MerchantRecord; user: UserRecord },
  options: { filterStatus?: OrderStatus } = {},
): Promise<SellerOrdersPage> {
  const dashboard = await getSellerDashboardPage(db, session);
  const allOrders = await ordersForMerchant(db, session.merchant.id);
  const orders = options.filterStatus ? await ordersForMerchant(db, session.merchant.id, { status: options.filterStatus }) : allOrders;

  return {
    ...dashboard,
    filterStatus: options.filterStatus,
    orders: await Promise.all(orders.map((order) => sellerOrderListItem(db, order))),
    statusCounts: statusCounts(allOrders),
  };
}

export async function getSellerOrderDetailPage(
  db: AppDatabase,
  session: { merchant: MerchantRecord; user: UserRecord },
  orderNumber: string,
): Promise<SellerOrderDetailPage | undefined> {
  const order = await getMerchantOrderByNumber(db, session.merchant.id, orderNumber);

  if (!order) {
    return undefined;
  }

  const dashboard = await getSellerDashboardPage(db, session);
  const shipment = await shipmentForOrder(db, order.id);
  const pendingQuote = await latestPendingShipmentQuote(db, order.id);

  return {
    ...dashboard,
    ...await sellerOrderListItem(db, order),
    orderStore: await getStore(db, order.storeId),
    trackingEvents: shipment ? await trackingEventsForShipment(db, shipment.id) : [],
    pendingQuote,
    dispatchAddresses: pendingQuote ? await shipmentQuoteAddresses(db, pendingQuote) : undefined,
    dispatchBookingState: pendingQuote ? await shipmentBookingStateForQuote(db, pendingQuote.id) : undefined,
  };
}

export async function getSellerPayoutsPage(db: AppDatabase, session: { merchant: MerchantRecord; user: UserRecord }, options: { transfersEnabled?: boolean; sandboxPayouts?: boolean; balanceFilter?: SellerEarningsFilter } = {}): Promise<SellerPayoutsPage> {
  const ledger = await payoutLedgerForMerchant(db, session.merchant.id);
  const negativeBalance = await settlementNegativeBalance(db, { ownerType: "merchant", ownerId: session.merchant.id, currency: "NGN" });
  return {
    ...await getSellerDashboardPage(db, session),
    ledger,
    balances: await sellerEarningsBalances(db, ledger, negativeBalance.amount),
    balanceFilter: options.balanceFilter,
    riskFlags: await riskFlagsForMerchant(db, session.merchant.id),
    eligibility: await payoutEligibilityForOwner(db, "merchant", session.merchant.id),
    recipient: await activePayoutRecipientForOwner(db, "merchant", session.merchant.id),
    attempts: await payoutTransferAttemptsForOwner(db, "merchant", session.merchant.id),
    transfersEnabled: options.transfersEnabled ?? false,
    sandboxPayouts: options.sandboxPayouts ?? false,
    negativeBalance,
  };
}

async function sellerEarningsBalances(db: AppDatabase, ledger: PayoutLedger, reversed: number): Promise<SellerEarningsBalances> {
  const balances: SellerEarningsBalances = { currency: "NGN", held: 0, eligible: 0, pending: 0, paid: 0, reversed, disputed: 0 };
  for (const item of ledger.items) {
    const settlement = await recipientSettlementBalance(db, {
      paymentId: item.payment.id,
      recipientType: "merchant",
      recipientId: item.order.merchantId,
      currency: item.payment.currency,
    });
    const amount = item.payout.amount > 0 ? item.payout.amount : settlement.total;
    if (item.payout.status === "eligible") balances.eligible += amount;
    else if (item.payout.status === "pending" || item.payout.status === "processing") balances.pending += amount;
    else if (item.payout.status === "paid") balances.paid += amount;
    else if (item.payout.status === "held" && ["disputed", "refund_requested", "refunded"].includes(item.order.status)) balances.disputed += amount;
    else if (item.payout.status === "held" || item.payout.status === "failed") balances.held += amount;
  }
  return balances;
}

export async function getSellerCustomersPage(
  db: AppDatabase,
  session: { merchant: MerchantRecord; user: UserRecord },
  options: { segment?: SellerCustomerSegment } = {},
): Promise<SellerCustomersPage> {
  const allCustomers = await sellerCustomersForMerchant(db, session.merchant.id);

  return {
    ...await getSellerDashboardPage(db, session),
    counts: sellerCustomerSegmentCounts(allCustomers),
    customers: await sellerCustomersForMerchant(db, session.merchant.id, { segment: options.segment }),
    segment: options.segment,
  };
}

export async function submitSellerOrderAction(
  db: AppDatabase,
  page: SellerOrderDetailPage,
  rawBody: string,
  logisticsProvider?: LogisticsProvider,
  logisticsDeliveryMode?: "direct" | "outbox",
  traceId?: string,
  acceptanceConfirmation?: { sessionId: string; secret: string },
  stagingCommerceEnv?: RuntimeEnv,
): Promise<void> {
  const form = new URLSearchParams(rawBody);
  const intent = required(form.get("intent") ?? undefined, "Order action");
  const action = nextSellerOrderAction(page.order, page.pendingQuote);

  if (!action || action.intent !== intent) {
    throw new Error("Choose a supported order action.");
  }
  if (action.intent === "confirm_stock") {
    const token = form.get("acceptanceToken") ?? "";
    if (!acceptanceConfirmation || !isValidSellerOrderAcceptanceToken(page, acceptanceConfirmation.sessionId, acceptanceConfirmation.secret, token)) {
      throw new Error("Review this exact order and use Confirm acceptance before it can be accepted.");
    }
  } else if (action.intent === "confirm_dispatch") {
    const token = form.get("dispatchToken") ?? "";
    if (!acceptanceConfirmation || !isValidSellerOrderDispatchToken(page, acceptanceConfirmation.sessionId, acceptanceConfirmation.secret, token)) {
      throw new Error("Review the current delivery details and use Confirm dispatch before handoff.");
    }
  }

  await applySellerOrderAction(db, {
    merchant: page.merchant,
    user: page.user,
    order: page.order,
    intent: action.intent,
    stagingCommerceEnv,
    logisticsProvider,
    logisticsDeliveryMode,
    traceId,
  });
}

export function sellerOrderDispatchToken(page: SellerOrderDetailPage, sessionId: string, secret: string): string {
  const quote = page.pendingQuote;
  if (!quote || nextSellerOrderAction(page.order, quote)?.intent !== "confirm_dispatch") {
    throw new Error("Only a current pending delivery quote can enter dispatch confirmation.");
  }
  return createHmac("sha256", required(secret, "AUTH_SESSION_SECRET"))
    .update([
      "seller-order-dispatch-v1",
      sessionId,
      page.user.id,
      page.merchant.id,
      page.order.id,
      page.order.orderNumber,
      page.order.status,
      page.order.updatedAt,
      quote.id,
      quote.status,
      quote.updatedAt,
      quote.fee,
      quote.currency,
      quote.promisedDeliveryWindow,
      quote.expiresAt,
      quote.pickupAddressId,
      quote.deliveryAddressId,
    ].join(":"))
    .digest("base64url");
}

function isValidSellerOrderDispatchToken(page: SellerOrderDetailPage, sessionId: string, secret: string, token: string): boolean {
  if (!token) return false;
  let expected: string;
  try {
    expected = sellerOrderDispatchToken(page, sessionId, secret);
  } catch {
    return false;
  }
  const actualBuffer = Buffer.from(token);
  const expectedBuffer = Buffer.from(expected);
  return actualBuffer.length === expectedBuffer.length && timingSafeEqual(actualBuffer, expectedBuffer);
}

export function sellerOrderAcceptanceToken(page: SellerOrderDetailPage, sessionId: string, secret: string): string {
  if (nextSellerOrderAction(page.order, page.pendingQuote)?.intent !== "confirm_stock") {
    throw new Error("Only a currently paid order can enter acceptance review.");
  }
  if (!page.pickupAddress || page.pickupAddress.id !== page.merchant.pickupAddressId) {
    throw new Error("Add a private courier handoff point before accepting this order.");
  }
  return createHmac("sha256", required(secret, "AUTH_SESSION_SECRET"))
    .update(sellerOrderAcceptanceBinding(page, sessionId))
    .digest("base64url");
}

function isValidSellerOrderAcceptanceToken(page: SellerOrderDetailPage, sessionId: string, secret: string, token: string): boolean {
  if (!token || nextSellerOrderAction(page.order, page.pendingQuote)?.intent !== "confirm_stock") return false;
  const expected = sellerOrderAcceptanceToken(page, sessionId, secret);
  const actualBuffer = Buffer.from(token);
  const expectedBuffer = Buffer.from(expected);
  return actualBuffer.length === expectedBuffer.length && timingSafeEqual(actualBuffer, expectedBuffer);
}

function sellerOrderAcceptanceBinding(page: SellerOrderDetailPage, sessionId: string): string {
  return [
    "seller-order-acceptance-v1",
    sessionId,
    page.user.id,
    page.merchant.id,
    page.order.id,
    page.order.orderNumber,
    page.order.status,
    page.order.updatedAt,
    page.pickupAddress?.id ?? "missing-handoff",
  ].join(":");
}

export function renderSellerClaimPage(error?: string): string {
  return pageShell(
    "Seller dashboard access",
    `
      <main>
        <section class="seller-auth">
          <div>
            <p class="eyebrow">Seller dashboard</p>
            <h1>Claim dashboard access</h1>
            <p class="lede">Use the WhatsApp phone already linked to your Neo merchant. We will send a magic link to confirm it is you.</p>
          </div>
          <form class="checkout-form" method="post" action="/seller/claim">
            ${error ? `<p class="error" role="alert">${escapeHtml(error)}</p>` : ""}
            <label>Seller WhatsApp phone <input name="phoneNumber" autocomplete="tel" inputmode="tel" required></label>
            <button class="primary submit" type="submit">Send magic link</button>
          </form>
        </section>
      </main>
    `,
  );
}

export function renderSellerMagicLinkSentPage(_env: RuntimeEnv, _phoneNumber: string, _verifyPath: string): string {
  return pageShell(
    "Seller magic link sent",
    `
      <main>
        <section class="store-head">
          <p class="eyebrow">Check WhatsApp</p>
          <h1>Magic link sent</h1>
          <p class="lede">If that phone is linked to a seller workspace, a short-lived dashboard sign-in link will arrive in WhatsApp.</p>
          <div class="actions">
            <a class="primary" href="/seller">Back to seller dashboard</a>
          </div>
        </section>
      </main>
    `,
  );
}

export function renderAdminClaimPage(error?: string, phoneNumber = ""): string {
  return adminPage({ title: "Sign in", body: `
    <section class="seller-auth">
      <div>
        <h1>Sign in to Neo admin</h1>
        <p class="lede">Enter the WhatsApp number on your staff account. Neo sends a sign-in link that expires quickly.</p>
      </div>
      <form class="checkout-panel checkout-form" method="post" action="/admin/claim">
        ${error ? `<p class="error" role="alert">${escapeHtml(error)}</p>` : ""}
        <input type="hidden" name="next" value="">
        <label>WhatsApp number <input name="phoneNumber" type="tel" autocomplete="tel" inputmode="tel" value="${escapeAttr(phoneNumber)}" required></label>
        <button class="primary submit" type="submit">Send sign-in link</button>
      </form>
    </section>` });
}

export function renderAdminStepUpSentPage(_env: RuntimeEnv, _phoneNumber: string, _verifyPath: string): string {
  return adminPage({ title: "Check WhatsApp", body: `
    <h1>Check WhatsApp</h1>
    <p class="lede">If that number belongs to a staff account, a short-lived sign-in link will arrive in WhatsApp.</p>
    <p><a class="secondary button" href="/admin">Back to sign in</a></p>` });
}

export function renderAdminDashboardPage(page: AdminDashboardPage, session: AdminSessionContext, show = ""): string {
  const supplyOpportunities = page.supply.sellerOpportunities.length
    ? page.supply.sellerOpportunities.map((opportunity) => `
      <article class="seller-order-card seller-panel">
        <div class="section-head"><div><h3>${escapeHtml(opportunity.category)}</h3><p>${opportunity.monthlyRequests} requests · ${opportunity.unfulfilled} unfulfilled · ${opportunity.externallyFulfilled} outside options shown</p></div><span>Estimated order value <strong>${formatNairaSymbol(opportunity.estimatedGmv)}</strong></span></div>
      </article>
    `).join("")
    : `<p class="empty">No supply-demand evidence in the last ${page.supply.windowDays} days.</p>`;
  // Without a search, each list shows its latest few so the page stays scannable on a phone.
  const section = (key: string, title: string, cards: string[], empty: string) => {
    if (page.query || show === key || cards.length <= 5) return adminSection(title, cards, empty);
    return adminSection(title, cards.slice(0, 5), empty, `<p><a href="/admin?show=${key}">Show ${cards.length} ${escapeHtml(title.toLowerCase())}</a></p>`);
  };
  return adminPage({ title: "Overview", viewer: session, active: "overview", body: `
    <header class="page-head"><div><h1>Overview</h1><p class="lede">Search shop and order records and their audit history. Nothing here changes a record.</p></div></header>
    <form class="seller-panel catalogue-form" method="get" action="/admin">
      <label>Search shop and order records <input name="q" type="search" value="${escapeAttr(page.query)}" placeholder="Order number, shop, phone, payment or tracking reference"></label>
      <div class="actions"><button class="primary" type="submit">Search</button>${page.query || show ? `<a class="secondary button" href="/admin">Clear</a>` : ""}</div>
    </form>
    <section class="seller-metrics" aria-label="All records">
      ${sellerMetric("Shops", String(page.counts.merchants))}
      ${sellerMetric("Orders", String(page.counts.orders))}
      ${sellerMetric("Payments", String(page.counts.payments))}
      ${sellerMetric("Shipments", String(page.counts.shipments))}
      ${sellerMetric("Audit entries", String(page.counts.auditLogs))}
    </section>
    ${section("shops", "Shops", page.merchants.map(adminMerchantCard), "No shops match this search.")}
    ${section("orders", "Orders", page.orders.map(adminOrderCard), "No orders match this search.")}
    ${section("payments", "Payments", page.payments.map(adminPaymentCard), "No payments match this search.")}
    ${section("shipments", "Shipments", page.shipments.map(adminShipmentCard), "No shipments match this search.")}
    ${section("audit", "Audit history", page.audits.map(adminAuditCard), "No audit entries match this search.")}
    <section class="seller-panel">
      <div class="section-head"><div><h2>Shopping demand</h2><p>Last ${page.supply.windowDays} days. A click to an outside shop is not a completed order; outside orders and revenue lift are not measured.</p></div></div>
      <div class="seller-metrics">
        ${sellerMetric("Shopping searches", String(page.supply.searches))}
        ${sellerMetric("Matches on Neo", String(page.supply.nativeMatches))}
        ${sellerMetric("Outside options shown", String(page.supply.externalOptions))}
        ${sellerMetric("Clicks to outside shops", String(page.supply.externalCheckoutClicks))}
      </div>
      <h3>Unmet shopping demand</h3>
      ${supplyOpportunities}
    </section>
  ` });
}

export function renderAdminVerificationQueuePage(page: AdminVerificationQueuePage, session: AdminSessionContext, error?: string, csrfToken?: string): string {
  return adminPage({ title: "Shop verification", viewer: session, active: "verification", body: `
          <div class="seller-topline">
            <div>
              <h1>Shop verification</h1>
              <p class="lede">Existing shops that are not verified. Each decision is recorded and sent to the shop on WhatsApp.</p>
            </div>
          </div>
          ${error ? `<p class="form-error" role="alert">${escapeHtml(error)}</p>` : ""}
          <section class="seller-metrics" aria-label="Verification totals">
            ${sellerMetric("Not verified", String(page.counts.reviewQueue))}
            ${sellerMetric("Pending review", String(page.counts.pending))}
            ${sellerMetric("Rejected", String(page.counts.rejected))}
            ${sellerMetric("Suspended", String(page.counts.suspended))}
          </section>
          <section class="seller-panel">
            <div class="section-head">
              <div>
                <h2>Shops to review</h2>
                <p>${page.merchants.length} ${page.merchants.length === 1 ? "shop" : "shops"} shown.</p>
              </div>
            </div>
            <div class="seller-order-list">
              ${page.merchants.length ? page.merchants.map((item) => adminVerificationMerchantCard(item, csrfToken)).join("") : `<p class="empty">No shops need verification review right now.</p>`}
            </div>
          </section>
  ` });
}

export function renderAdminPaymentReconciliationPage(page: AdminPaymentReconciliationPage, session: AdminSessionContext, error?: string, csrfToken?: string): string {
  return adminPage({ title: "Payments and receipts", viewer: session, active: "reconciliation", body: `
          <div class="seller-topline">
            <div>
              <h1>Payments and receipts</h1>
              <p class="lede">Order payments that are open, failed or expired, and receipts buyers submitted. Confirm only what provider or bank records show.</p>
            </div>
          </div>
          ${error ? `<p class="form-error" role="alert">${escapeHtml(error)}</p>` : ""}
          <section class="seller-metrics" aria-label="Payment totals">
            ${sellerMetric("Needs review", String(page.counts.reviewQueue))}
            ${sellerMetric("Open", String(page.counts.open))}
            ${sellerMetric("Failed", String(page.counts.failed))}
            ${sellerMetric("Expired", String(page.counts.expired))}
          </section>
          <section class="seller-panel">
            <div class="section-head">
              <div>
                <h2>Payments to review</h2>
                <p>${page.payments.length} ${page.payments.length === 1 ? "payment" : "payments"} shown.</p>
              </div>
            </div>
            <div class="seller-order-list">
              ${page.payments.length ? page.payments.map((item) => adminPaymentReconciliationCard(item, csrfToken)).join("") : `<p class="empty">No payments or receipts need review right now.</p>`}
            </div>
          </section>
  ` });
}

export function renderAdminDisputeCentrePage(page: AdminDisputeCentrePage, session: AdminSessionContext, error?: string, csrfToken?: string): string {
  return adminPage({ title: "Order disputes", viewer: session, active: "disputes", body: `
          <div class="seller-topline">
            <div>
              <h1>Order disputes</h1>
              <p class="lede">Review the buyer's evidence and the seller's response, then decide. Every decision is recorded and sent to both.</p>
            </div>
          </div>
          ${error ? `<p class="form-error" role="alert">${escapeHtml(error)}</p>` : ""}
          <section class="seller-metrics" aria-label="Dispute totals">
            ${sellerMetric("Needs review", String(page.counts.reviewQueue))}
            ${sellerMetric("Open", String(page.counts.opened))}
            ${sellerMetric("Waiting for a response", String(page.counts.waiting))}
            ${sellerMetric("Decided or closed", String(page.counts.resolved))}
          </section>
          <section class="seller-panel">
            <div class="section-head">
              <div>
                <h2>Cases</h2>
                <p>${page.disputes.length} ${page.disputes.length === 1 ? "case" : "cases"} shown.</p>
              </div>
            </div>
            <div class="seller-order-list">
              ${page.disputes.length ? page.disputes.map((item) => adminDisputeCard(item, csrfToken)).join("") : `<p class="empty">No disputes need review right now.</p>`}
            </div>
          </section>
  ` });
}

export function renderAdminRiskPage(page: AdminRiskPage, session: AdminSessionContext): string {
  return adminPage({ title: "Risk holds", viewer: session, active: "risk", body: `
          <div class="seller-topline">
            <div>
              <h1>Risk holds</h1>
              <p class="lede">Shops with suspicious order or payment patterns among those checked, and whether payouts are held.</p>
            </div>
          </div>
          <section class="seller-metrics" aria-label="Risk totals">
            ${sellerMetric("Flagged shops", String(page.counts.flagged))}
            ${sellerMetric("Payout holds", String(page.counts.payoutHolds))}
            ${sellerMetric("High risk", String(page.counts.high))}
            ${sellerMetric("Monitor", String(page.counts.monitor))}
          </section>
          <section class="seller-panel">
            <div class="section-head">
              <div>
                <h2>Shops to look at</h2>
                <p>${page.merchants.length} ${page.merchants.length === 1 ? "shop" : "shops"} shown.</p>
              </div>
            </div>
            <div class="seller-order-list">
              ${page.merchants.length ? page.merchants.map(adminRiskMerchantCard).join("") : `<p class="empty">No risk flags among the shops checked.</p>`}
            </div>
          </section>
  ` });
}

export function renderAdminPrivacyRequestsPage(requests: PrivacyRequestRecord[], session: AdminSessionContext, error?: string, csrfToken?: string): string {
  const open = requests.filter((request) => request.status === "pending" || request.status === "in_review" || request.status === "fulfilment_blocked");
  return adminPage({ title: "Privacy requests", viewer: session, active: "privacy", body: `
        <div class="seller-topline">
          <div><h1>Privacy requests</h1><p class="lede">Check who is asking, then run every required deletion check. A request cannot be completed while any check is unmet.</p></div>
        </div>
        ${error ? `<p class="form-error" role="alert">${escapeHtml(error)}</p>` : ""}
        <section class="seller-metrics" aria-label="Privacy request totals">
          ${sellerMetric("Open", String(open.length))}
          ${sellerMetric("Pending", String(requests.filter((request) => request.status === "pending").length))}
          ${sellerMetric("In review", String(requests.filter((request) => request.status === "in_review").length))}
          ${sellerMetric("Deletion blocked", String(requests.filter((request) => request.status === "fulfilment_blocked").length))}
          ${sellerMetric("Closed", String(requests.length - open.length))}
        </section>
        <section class="seller-panel"><div class="section-head"><div><h2>Deletion requests</h2><p>${requests.length} shown.</p></div></div>
          <div class="seller-order-list">${requests.length ? requests.map((request) => adminPrivacyRequestCard(request, csrfToken)).join("") : `<p class="empty">No privacy requests have been submitted.</p>`}</div>
        </section>
  ` });
}

export function renderAdminSupportQueuePage(items: SupportQueueItem[], session: AdminSessionContext, error?: string, csrfToken?: string): string {
  const open = items.filter((item) => item.supportCase.status !== "closed");
  const overdue = open.filter((item) => Date.parse(item.supportCase.slaDueAt) <= Date.now());
  return adminPage({ title: "Support", viewer: session, active: "support", body: `
        <div class="seller-topline">
          <div><h1>Support</h1><p class="lede">People waiting for a staff member. Record what you did before closing a case or letting Neo continue.</p></div>
        </div>
        ${error ? `<p class="form-error" role="alert">${escapeHtml(error)}</p>` : ""}
        <section class="seller-metrics" aria-label="Support case totals">
          ${sellerMetric("Open", String(open.filter((item) => item.supportCase.status === "open").length))}
          ${sellerMetric("Assigned", String(open.filter((item) => item.supportCase.status === "assigned").length))}
          ${sellerMetric("Overdue", String(overdue.length))}
          ${sellerMetric("Closed", String(items.length - open.length))}
        </section>
        <section class="seller-panel"><div class="section-head"><div><h2>Cases</h2><p>${items.length} shown, open and most urgent first.</p></div></div>
          <div class="seller-order-list">${items.length ? items.map((item) => adminSupportCaseCard(item, session, csrfToken)).join("") : `<p class="empty">No support cases to show.</p>`}</div>
        </section>
  ` });
}

export function renderSellerDashboardPage(page: SellerDashboardPage, neoWhatsAppPhoneNumber?: string): string {
  const checklist = sellerChecklist(page);
  const doneCount = checklist.filter((item) => item.done).length;

  return pageShell(
    `${page.merchant.businessName} seller dashboard`,
    `
      <main class="seller-shell">
        ${sellerSidebar("overview")}
        <section class="seller-main">
          <div class="seller-topline">
            <div>
              <p class="eyebrow">Seller dashboard</p>
              <h1>${escapeHtml(page.merchant.businessName)}</h1>
              <p class="lede">${escapeHtml(page.store?.name ?? "Store setup pending")} · ${escapeHtml(titleCase(page.merchant.category))}</p>
            </div>
            <div class="seller-status">
              <span>${escapeHtml(titleCase(page.merchant.verificationStatus))}</span>
              <span>${escapeHtml(titleCase(page.merchant.kycLevel))} KYC</span>
            </div>
          </div>
          <section class="seller-metrics" aria-label="Seller dashboard summary">
            ${sellerMetric("Published products", String(page.catalogue.publishedProducts))}
            ${sellerMetric("Available stock", String(page.catalogue.availableForSale))}
            ${sellerMetric("WhatsApp", page.merchant.whatsappNumber)}
          </section>
          <section class="seller-panel">
            <div class="section-head">
              <div>
                <h2>Onboarding checklist</h2>
                <p>${doneCount} of ${checklist.length} complete</p>
              </div>
              <a class="secondary" href="${escapeAttr(neoWhatsAppLink(neoWhatsAppPhoneNumber, "I need help finishing my Neo seller setup"))}">WhatsApp support</a>
            </div>
            <ol class="seller-checklist">
              ${checklist.map(checklistItem).join("")}
            </ol>
          </section>
          <section class="seller-panel">
            <div class="section-head">
              <div>
                <h2>Today</h2>
                <p>WhatsApp remains active for daily selling.</p>
              </div>
            </div>
            <div class="seller-next-grid">
              <article><strong>Catalogue</strong><p>${page.catalogue.totalProducts} total products · ${page.catalogue.activeVariants} active variants</p></article>
              <article><strong>Orders</strong><p><a href="/seller/orders">Open orders inbox</a></p></article>
              <article><strong>Payouts</strong><p><a href="/seller/payouts">Open payout ledger</a></p></article>
              ${page.attention ? `<article><strong>Attention</strong><p><a href="/seller/attention">${page.attention.total} current item${page.attention.total === 1 ? "" : "s"}</a></p></article>` : ""}
            </div>
          </section>
        </section>
      </main>
    `,
  );
}

export function renderSellerHandoffUnusablePage(whatsappPhoneNumber?: string, used = false): string {
  const whatsapp = whatsappPhoneNumber?.replace(/\D/g, "");
  const [title, lede, next] = used
    ? ["This handoff link has already been used", "A courier handoff point was saved with it. Saving does not accept an order.",
      "If your order is still waiting, choose Accept order in WhatsApp."]
    : ["This handoff link can’t be used", "It may have expired or been replaced by a newer one, or the order may have changed. Nothing was saved or accepted just now.",
      "In WhatsApp, send “View orders” and open the order again to get a new link."];
  return pageShell(
    "Courier handoff link",
    `<main class="seller-shell">
      ${sellerSidebar("handoff")}
      <section class="seller-main">
        <div class="seller-topline"><div><p class="eyebrow">Private delivery setup</p><h1>${title}</h1><p class="lede">${lede}</p></div></div>
        <section class="seller-panel"><p>${next} You can also <a href="/seller/handoff">manage your handoff point here</a>.</p>
        ${whatsapp ? `<a class="secondary" href="https://wa.me/${escapeAttr(whatsapp)}">Return to WhatsApp</a>` : ""}</section>
      </section>
    </main>`,
  );
}

export function renderSellerHandoffPage(page: SellerDashboardPage, error?: string, csrfToken?: string, notice?: string, link?: { action: string; orderNumber: string }): string {
  const address = page.pickupAddress;
  return pageShell(
    `${page.merchant.businessName} courier handoff`,
    `<main class="seller-shell">
      ${sellerSidebar("handoff")}
      <section class="seller-main">
        <div class="seller-topline"><div><p class="eyebrow">Private delivery setup</p><h1>Courier handoff point</h1><p class="lede">This can be your home, workspace, warehouse, an agreed rider pickup point, or a drop-off point. It is used privately for delivery quotes and is never shown as a public shop location.</p></div></div>
        ${error ? `<p class="form-error" role="alert">${escapeHtml(error)}</p>` : ""}
        ${notice ? `<p class="success" role="status">${escapeHtml(notice)}</p>` : ""}
        ${link ? `<p class="muted">For order ${escapeHtml(link.orderNumber)}. Saving this point does not accept the order.</p>` : ""}
        ${address ? `<section class="seller-panel"><h2>Current handoff point</h2><p><strong>${escapeHtml(address.recipientName)}</strong><br>${escapeHtml(address.line1)}${address.line2 ? `<br>${escapeHtml(address.line2)}` : ""}<br>${escapeHtml(address.city)}, ${escapeHtml(address.state)}</p><p class="muted">Private courier use only. Buyers see only their own delivery address.</p></section>` : `<section class="seller-panel"><h2>No handoff point yet</h2><p>Buyers can save a delivery address, but checkout cannot calculate delivery for this shop until you add a private courier handoff point.</p></section>`}
        <form class="seller-panel catalogue-form" method="post" action="${escapeAttr(link?.action ?? "/seller/handoff")}">
          ${csrfInput(csrfToken)}
          <h2>${address ? "Update handoff point" : "Add handoff point"}</h2>
          <label>Handoff contact name <input name="recipientName" autocomplete="name" required value="${escapeAttr(address?.recipientName ?? page.user.name ?? "")}"></label>
          <label>Contact phone <input name="phoneNumber" autocomplete="tel" inputmode="tel" required value="${escapeAttr(address?.phoneNumber ?? page.merchant.whatsappNumber)}"></label>
          <label>Street or pickup point <input name="line1" autocomplete="street-address" required value="${escapeAttr(address?.line1 ?? "")}"></label>
          <label>Address line 2 (optional) <input name="line2" value="${escapeAttr(address?.line2 ?? "")}"></label>
          <div class="field-row"><label>City or area <input name="city" required value="${escapeAttr(address?.city ?? "")}"></label><label>State <input name="state" required value="${escapeAttr(address?.state ?? "")}"></label></div>
          <label>Landmark (optional) <input name="landmark" value="${escapeAttr(address?.landmark ?? "")}"></label>
          <label>Courier instructions (optional) <textarea name="deliveryInstructions">${escapeHtml(address?.deliveryInstructions ?? "")}</textarea></label>
          <button class="primary submit" type="submit">Save private handoff point</button>
        </form>
      </section>
    </main>`,
  );
}

export function renderSellerAttentionPage(page: SellerAttentionPage): string {
  return pageShell(
    `${page.merchant.businessName} attention centre`,
    `<main class="seller-shell">
      ${sellerSidebar("attention")}
      <section class="seller-main">
        <div class="seller-topline"><div><p class="eyebrow">Seller attention</p><h1>Here’s what needs your attention now.</h1><p class="lede">A live read-only view of authoritative orders, support, delivery, customer permissions, verification, payouts, and inventory. Opening an item never performs its action.</p></div></div>
        <section class="seller-metrics" aria-label="Attention summary">
          ${sellerMetric("Urgent exceptions", String(page.attention.countsByPriority[1]))}
          ${sellerMetric("Paid orders", String(page.attention.countsByPriority[2]))}
          ${sellerMetric("Total", String(page.attention.total))}
        </section>
        <section class="seller-panel"><div class="section-head"><div><h2>Prioritised list</h2><p>Exceptions first, followed by fulfilment, consented follow-up, and low stock.</p></div></div>
          <label>Filter by work type <select data-attention-filter><option value="">All work</option><option value="orders">Orders</option><option value="delivery">Delivery</option><option value="support">Disputes and support</option><option value="customers">Customers</option><option value="products">Products</option></select></label>
          <div class="seller-order-list">${page.attention.items.length ? page.attention.items.map((item) => `
            <article class="seller-order-card" data-attention-item data-kind="${escapeAttr(attentionFilterKind(item.kind))}"><div class="section-head"><div><h2>${escapeHtml(item.title)}</h2><p>${escapeHtml(item.description)}</p></div><span class="order-status">Priority ${item.priority}</span></div>
            <a class="secondary order-detail-link" href="${escapeAttr(item.href)}">Open source workflow</a></article>`).join("") : `<p class="empty">Nothing needs seller attention right now.</p>`}</div>
          <script>document.querySelector('[data-attention-filter]')?.addEventListener('change', (event) => { const value = event.target instanceof HTMLSelectElement ? event.target.value : ''; document.querySelectorAll('[data-attention-item]').forEach((item) => { if (item instanceof HTMLElement) item.hidden = Boolean(value) && item.dataset.kind !== value; }); });</script>
        </section>
      </section>
    </main>`,
  );
}

function attentionFilterKind(kind: SellerAttentionSummary["items"][number]["kind"]): "orders" | "delivery" | "support" | "customers" | "products" {
  if (["support_request", "return_or_dispute"].includes(kind)) return "support";
  if (["delivery_exception", "ready_for_dispatch"].includes(kind)) return "delivery";
  if (["customer_follow_up", "unpaid_reminder"].includes(kind)) return "customers";
  if (kind === "low_stock") return "products";
  return "orders";
}

export function renderSellerCataloguePage(
  page: SellerCataloguePage,
  error?: string,
  csrfToken?: string,
  publicationReview?: { productId: string; token: string },
  notice?: string,
  hideReview?: { productId: string; token: string },
  stockReview?: { productId: string; variantId: string; stock: number; token: string },
): string {
  const defaultCategory = page.merchant.category || "general";
  const publicationItem = publicationReview ? page.items.find((item) => item.product.id === publicationReview.productId) : undefined;
  const hideItem = hideReview ? page.items.find((item) => item.product.id === hideReview.productId) : undefined;
  const stockItem = stockReview ? page.items.find((item) => item.product.id === stockReview.productId) : undefined;
  const products = page.items.length
    ? page.items.map((item) => sellerCatalogueItemForm(item, page, csrfToken)).join("")
    : `<p class="empty">No products yet. Create a draft here or keep adding products through WhatsApp.</p>`;

  return pageShell(
    `${page.merchant.businessName} catalogue studio`,
    `
      <main class="seller-shell">
        ${sellerSidebar("catalogue")}
        <section class="seller-main">
          <div class="seller-topline">
            <div>
              <p class="eyebrow">Catalogue studio</p>
              <h1>${escapeHtml(page.store?.name ?? page.merchant.businessName)}</h1>
              <p class="lede">Create products, tune prices, adjust stock, and publish without leaving the seller dashboard.</p>
            </div>
            <div class="seller-status">
              <span>${page.catalogue.totalProducts} products</span>
              <span>${page.catalogue.availableForSale} available</span>
            </div>
          </div>
          ${error ? `<p class="error" role="alert">${escapeHtml(error)}</p>` : ""}
          ${notice ? `<p class="success" role="status">${escapeHtml(notice)}</p>` : ""}
          ${publicationItem && publicationReview ? sellerCataloguePublicationReview(publicationItem, publicationReview.token, csrfToken) : ""}
          ${hideItem && hideReview ? sellerCatalogueHideReview(hideItem, hideReview.token, csrfToken) : ""}
          ${stockItem && stockReview ? sellerCatalogueStockReview(stockItem, stockReview.variantId, stockReview.stock, stockReview.token, csrfToken) : ""}
          <section class="catalogue-grid">
            <form class="seller-panel catalogue-form" method="post" action="/seller/catalogue" enctype="multipart/form-data">
              ${csrfInput(csrfToken)}
              <input type="hidden" name="intent" value="create_draft">
              <div class="section-head">
                <div>
                  <h2>Create product</h2>
                  <p>Start with one default variant. Add more variant depth later when bulk tooling exists.</p>
                </div>
              </div>
              <label>Title <input name="title" required placeholder="Example: Lagos Glow Wig"></label>
              <label>Category <input name="category" required value="${escapeAttr(defaultCategory)}"></label>
              <label>Description <textarea name="description" placeholder="Short, truthful product details"></textarea></label>
              <div class="field-row">
                <label>Price (NGN) <input name="priceNaira" inputmode="decimal" required placeholder="18500"></label>
                <label>Stock <input name="stock" inputmode="numeric" required placeholder="5"></label>
              </div>
              <div class="field-row">
                <label>Variant name <input name="variantName" value="Default" required></label>
                <label>SKU <input name="sku" placeholder="Auto if blank"></label>
              </div>
              ${sellerProductImageControl(undefined, "Add a clear photo that shows the product. You can change it before publishing.")}
              <div class="actions">
                <button class="primary" type="submit">Save and exit</button>
              </div>
            </form>
            <aside class="seller-panel seller-ai-panel">
              <p class="eyebrow">Listing helper</p>
              <h2>Snap it, speak it, publish it</h2>
              <p>Turn rough seller notes into a clearer title, description, price, and first stock count before publishing.</p>
              <ul>
                <li>Use one clear title buyers can search.</li>
                <li>Keep the price in naira, not screenshots.</li>
                <li>Update stock here when WhatsApp sales happen outside Neo.</li>
              </ul>
            </aside>
          </section>
          <section class="section-head">
            <div>
              <h2>Product list</h2>
              <p>${page.items.length} ${page.items.length === 1 ? "listing" : "listings"} in this store</p>
            </div>
          </section>
          <section class="seller-panel seller-filter-row" aria-label="Catalogue search and filters">
            <label>Search products <input type="search" placeholder="Search by product name" data-catalogue-search></label>
            <label>Visibility <select data-catalogue-status><option value="">All</option><option value="published">Published</option><option value="draft">Draft or hidden</option></select></label>
          </section>
          <section class="catalogue-list">${products}</section>
          ${sellerProductImageScript()}
        </section>
      </main>
    `,
  );
}

export function renderSellerCatalogConnectionPage(
  page: SellerCatalogConnectionPage,
  error?: string,
  csrfToken?: string,
  notice?: string,
  disconnectToken?: string,
): string {
  const connection = page.connection;
  const latestImport = page.latestImport;
  const importableCount = (latestImport?.readyCount ?? 0) + (latestImport?.needsReviewCount ?? 0);
  const catalogOptions = connection?.availableCatalogs.length
    ? connection.availableCatalogs.map((catalog) => `<option value="${escapeAttr(catalog.id)}"${catalog.id === connection.catalogId ? " selected" : ""}>${escapeHtml(catalog.name)}${catalog.productCount === undefined ? "" : ` · ${catalog.productCount} products`}</option>`).join("")
    : "";
  const previewRows = latestImport?.status === "preview"
    ? latestImport.items.map((item) => `
        <article class="seller-order-card">
          <div class="section-head">
            <div>
              <h3>${escapeHtml(item.title)}</h3>
              <p>${formatPrice(item.priceMinor, item.currency)} · ${item.inventory} in stock · ${escapeHtml(item.retailerId)}</p>
            </div>
            <span class="order-status">${escapeHtml(titleCase(item.status))}</span>
          </div>
          ${item.reviewReason ? `<p class="muted">${escapeHtml(item.reviewReason)}</p>` : ""}
        </article>`).join("")
    : "";
  const connectionPanel = connection && connection.status !== "revoked"
    ? `
      <section class="seller-panel">
        <div class="section-head">
          <div><p class="eyebrow">Authorized Meta business</p><h2>${escapeHtml(connection.businessName)}</h2><p>${connection.availableCatalogs.length} accessible ${connection.availableCatalogs.length === 1 ? "catalog" : "catalogs"}. Neo will read only the catalog you select.</p></div>
          <span class="order-status">${escapeHtml(titleCase(connection.status))}</span>
        </div>
        ${catalogOptions ? `
          <form class="catalogue-form" method="post" action="/seller/catalogue/connect">
            ${csrfInput(csrfToken)}
            <input type="hidden" name="intent" value="preview_import">
            <label>Catalog to review <select name="catalogId" required>${catalogOptions}</select></label>
            <button class="primary" type="submit">Preview products</button>
          </form>` : `<p class="empty">No product catalog was returned for this authorized business. Reconnect a business that owns or can manage the catalog, or get help.</p>`}
        <form class="inline-actions" method="post" action="/seller/catalogue/connect">
          ${csrfInput(csrfToken)}
          <input type="hidden" name="intent" value="review_disconnect_meta">
          <button class="secondary" type="submit">Disconnect Meta business</button>
        </form>
      </section>`
    : "";
  const disconnectedPanel = connection?.status === "revoked"
    ? `<section class="seller-panel"><p class="eyebrow">Disconnected</p><h2>${escapeHtml(connection.businessName)}</h2><p>Meta access was revoked and Neo purged the stored access token. Imported Neo drafts remain available for separate review and publication.</p></section>`
    : "";
  const disconnectReview = disconnectToken && connection && connection.status !== "revoked"
    ? `<section class="seller-panel" aria-label="Meta disconnect confirmation"><p class="eyebrow">Connection review</p><h2>Disconnect ${escapeHtml(connection.businessName)}?</h2><p>Neo will revoke this Meta authorization, permanently purge the stored access token, and cancel any open import preview. Existing Neo drafts and previously published products will not be deleted.</p><div class="order-action-bar"><form method="post" action="/seller/catalogue/connect">${csrfInput(csrfToken)}<input type="hidden" name="intent" value="disconnect_meta"><input type="hidden" name="disconnectToken" value="${escapeAttr(disconnectToken)}"><button class="primary" type="submit">Confirm disconnect</button></form><a class="secondary" href="/seller/catalogue/connect">Keep connected</a></div></section>`
    : "";
  const previewPanel = latestImport?.status === "preview"
    ? `
      <section class="seller-panel" aria-label="Catalog import preview">
        <div class="section-head">
          <div><p class="eyebrow">Exact import preview</p><h2>Review before creating drafts</h2><p>No Neo product, publication, or stock change has happened yet.</p></div>
          <span class="order-status">${latestImport.remoteItemCount} products</span>
        </div>
        <div class="seller-metrics" aria-label="Import preview totals">
          ${sellerMetric("Ready", String(latestImport.readyCount))}
          ${sellerMetric("Needs review", String(latestImport.needsReviewCount))}
          ${sellerMetric("Conflicts", String(latestImport.conflictCount))}
          ${sellerMetric("Rejected", String(latestImport.rejectedCount))}
        </div>
        <div class="seller-order-list">${previewRows || `<p class="empty">This catalog did not return any products.</p>`}</div>
        <div class="order-action-bar">
          ${importableCount ? `<form method="post" action="/seller/catalogue/connect">${csrfInput(csrfToken)}<input type="hidden" name="intent" value="confirm_import"><input type="hidden" name="importId" value="${escapeAttr(latestImport.id)}"><input type="hidden" name="previewDigest" value="${escapeAttr(latestImport.previewDigest)}"><button class="primary" type="submit">Import ${importableCount} as drafts</button></form>` : ""}
          <form method="post" action="/seller/catalogue/connect">${csrfInput(csrfToken)}<input type="hidden" name="intent" value="cancel_import"><input type="hidden" name="importId" value="${escapeAttr(latestImport.id)}"><button class="secondary" type="submit">Cancel</button></form>
        </div>
      </section>`
    : "";
  const completionPanel = latestImport?.status === "completed"
    ? `<section class="seller-panel"><p class="eyebrow">Import complete</p><h2>${latestImport.importedCount} product drafts created</h2><p>Nothing was published automatically. Review each draft, correct any missing detail or stock, then use the existing publication confirmation.</p><a class="primary" href="/seller/catalogue">Review product drafts</a></section>`
    : "";

  return pageShell(
    `${page.merchant.businessName} existing shop connection`,
    `
      <main class="seller-shell">
        ${sellerSidebar("catalogue")}
        <section class="seller-main">
          <div class="seller-topline">
            <div><p class="eyebrow">Connect existing shop</p><h1>Bring an authorized Meta catalog into Neo</h1><p class="lede">Authorize the Meta business, choose one accessible catalog, review conflicts and missing data, then import unpublished drafts.</p></div>
          </div>
          ${error ? `<p class="form-error" role="alert">${escapeHtml(error)}</p>` : ""}
          ${notice ? `<p class="success" role="status">${escapeHtml(notice)}</p>` : ""}
          ${completionPanel}
          ${previewPanel}
          ${disconnectReview}
          ${disconnectedPanel}
          ${connectionPanel}
          <section class="seller-panel">
            <p class="eyebrow">${connection ? "Reconnect" : "Step 1"}</p>
            <h2>Authorize with Meta</h2>
            <p>Use the Meta sign-in window to grant access to the business and WhatsApp Business Account you manage. Neo receives a short-lived authorization code; the browser never receives or stores the resulting access token.</p>
            <form id="meta-catalog-authorization" method="post" action="/seller/catalogue/connect">
              ${csrfInput(csrfToken)}
              <input type="hidden" name="intent" value="authorize_meta">
              <input type="hidden" name="authorizationCode">
              <input type="hidden" name="businessId">
              <input type="hidden" name="whatsappBusinessAccountId">
              <button class="primary" type="button" data-meta-connect data-app-id="${escapeAttr(page.metaAppId)}" data-config-id="${escapeAttr(page.embeddedSignupConfigId)}">${connection ? "Reconnect Meta business" : "Continue with Meta"}</button>
              <p class="form-error" role="alert" data-meta-error hidden></p>
            </form>
            <p class="muted">Import is one-time. After confirmation, Neo is the source of truth; this does not enable automatic two-way synchronization or publish anything.</p>
          </section>
          <script>
            (() => {
              const button = document.querySelector('[data-meta-connect]');
              const form = document.getElementById('meta-catalog-authorization');
              const error = document.querySelector('[data-meta-error]');
              if (!(button instanceof HTMLButtonElement) || !(form instanceof HTMLFormElement)) return;
              let setup = {};
              const fail = (message) => {
                if (error instanceof HTMLElement) {
                  error.textContent = message;
                  error.hidden = false;
                }
                button.disabled = false;
              };
              window.addEventListener('message', (event) => {
                if (!/^https:\\/\\/([a-z0-9-]+\\.)*facebook\\.com$/i.test(event.origin)) return;
                let payload = event.data;
                if (typeof payload === 'string') {
                  try { payload = JSON.parse(payload); } catch { return; }
                }
                if (payload?.type === 'WA_EMBEDDED_SIGNUP' && payload?.event === 'FINISH') setup = payload.data || {};
              });
              window.fbAsyncInit = () => {
                window.FB?.init({ appId: button.dataset.appId, autoLogAppEvents: true, xfbml: true, version: 'v25.0' });
              };
              button.addEventListener('click', () => {
                if (!window.FB) {
                  fail('Meta connection is still loading. Wait a moment and try again.');
                  return;
                }
                button.disabled = true;
                setup = {};
                window.FB?.login((response) => {
                  const code = response?.authResponse?.code;
                  const businessId = setup.business_id;
                  const wabaId = setup.waba_id;
                  if (!code || !businessId || !wabaId) {
                    fail('Meta did not return the authorized business and WhatsApp Business Account. Finish every step and try again.');
                    return;
                  }
                  form.elements.namedItem('authorizationCode').value = code;
                  form.elements.namedItem('businessId').value = businessId;
                  form.elements.namedItem('whatsappBusinessAccountId').value = wabaId;
                  form.submit();
                }, {
                  config_id: button.dataset.configId,
                  response_type: 'code',
                  override_default_response_type: true,
                  extras: { setup: {} },
                });
              });
            })();
          </script>
          <script async defer crossorigin="anonymous" src="https://connect.facebook.net/en_US/sdk.js"></script>
        </section>
      </main>
    `,
  );
}

export function renderSellerOrdersPage(page: SellerOrdersPage, error?: string, csrfToken?: string): string {
  const orders = page.orders.length
    ? page.orders.map((item) => sellerOrderCard(item, false, csrfToken)).join("")
    : `<p class="empty">No orders match this view yet. Paid buyer orders will appear here when payment is confirmed.</p>`;

  return pageShell(
    `${page.merchant.businessName} orders inbox`,
    `
      <main class="seller-shell">
        ${sellerSidebar("orders")}
        <section class="seller-main">
          <div class="seller-topline">
            <div>
              <p class="eyebrow">Orders inbox</p>
              <h1>Today’s orders</h1>
              <p class="lede">Review paid orders, confirm stock, prepare packages, and request dispatch from one protected seller workspace.</p>
            </div>
            <div class="seller-status">
              <span>${countStatuses(page.statusCounts, ["paid"])} needs stock check</span>
              <span>${countStatuses(page.statusCounts, ["accepted", "preparing"])} being prepared</span>
              <span>${countStatuses(page.statusCounts, ["ready_for_dispatch"])} ready</span>
            </div>
          </div>
          ${error ? `<p class="error" role="alert">${escapeHtml(error)}</p>` : ""}
          <nav class="seller-filter-row" aria-label="Order status filters">
            ${sellerOrderFilterLink("All", undefined, page.filterStatus)}
            ${sellerOrderFilterLink("Paid", "paid", page.filterStatus)}
            ${sellerOrderFilterLink("Accepted", "accepted", page.filterStatus)}
            ${sellerOrderFilterLink("Preparing", "preparing", page.filterStatus)}
            ${sellerOrderFilterLink("Ready", "ready_for_dispatch", page.filterStatus)}
            ${sellerOrderFilterLink("In transit", "in_transit", page.filterStatus)}
            ${sellerOrderFilterLink("Delivered", "delivered", page.filterStatus)}
          </nav>
          <section class="seller-order-list">${orders}</section>
        </section>
      </main>
    `,
  );
}

export function renderSellerPayoutsPage(
  page: SellerPayoutsPage,
  error?: string,
  csrfToken?: string,
  review?: SellerPayoutReview,
  neoWhatsAppPhoneNumber?: string,
): string {
  const visibleItems = page.balanceFilter
    ? page.ledger.items.filter((item) => payoutMatchesEarningsFilter(item, page, page.balanceFilter!))
    : page.ledger.items;
  const items = visibleItems.length
    ? visibleItems.map((item) => payoutItemCard(item, page, csrfToken, neoWhatsAppPhoneNumber)).join("")
    : `<p class="empty">${page.balanceFilter ? `No ${escapeHtml(page.balanceFilter)} line items match this balance.` : "No confirmed payments are ready for payout tracking yet."}</p>`;
  const holdFlags = page.riskFlags.filter((flag) => flag.holdPayouts);
  const heldTotal = page.balances.held + page.balances.disputed;
  const reviewCard = review ? sellerPayoutReviewCard(page, review, csrfToken) : "";

  return pageShell(
    `${page.merchant.businessName} payout ledger`,
    `
      <main class="seller-shell">
        ${sellerSidebar("payouts")}
        <section class="seller-main">
          <div class="seller-topline">
            <div>
              <p class="eyebrow">Payout ledger</p>
              <h1>Payouts</h1>
              <p class="lede">You have ${formatNairaSymbol(page.balances.eligible)} available for payout and ${formatNairaSymbol(heldTotal)} on hold.</p>
            </div>
            <div class="seller-status">
              <a href="#payout-details">View details</a>
              ${heldTotal > 0 ? `<a href="/seller/attention">Resolve hold</a>` : ""}
              ${page.balances.eligible > 0 ? `<a href="#eligible-payouts">Request payout</a>` : ""}
            </div>
          </div>
          ${error ? `<p class="form-error" role="alert">${escapeHtml(error)}</p>` : ""}
          ${page.sandboxPayouts ? `<p class="form-error" role="status"><strong>Closed-beta simulation:</strong> payout workflow only; no money will move.</p>` : ""}
          ${page.negativeBalance.amount > 0 ? `<section class="seller-panel"><h2>Settlement recovery</h2><p><strong>${formatPrice(page.negativeBalance.amount, page.negativeBalance.currency)} remains to be recovered.</strong></p><p class="muted">A refund or chargeback was confirmed after proceeds had already been paid. Historical entries remain unchanged; future eligible proceeds automatically reduce this visible balance before another payout can be sent.</p></section>` : ""}
          <section class="seller-metrics" aria-label="Payout summary">
            ${sellerBalanceMetric("Held", "held", page.balances.held, page)}
            ${sellerBalanceMetric("Eligible", "eligible", page.balances.eligible, page)}
            ${sellerBalanceMetric("Pending", "pending", page.balances.pending, page)}
            ${sellerBalanceMetric("Paid", "paid", page.balances.paid, page)}
            ${sellerBalanceMetric("Reversed", "reversed", page.balances.reversed, page)}
            ${sellerBalanceMetric("Disputed", "disputed", page.balances.disputed, page)}
          </section>
          <nav class="seller-filter-row" aria-label="Payout balance filters"><a class="${page.balanceFilter ? "" : "active"}" href="/seller/payouts#payout-details">All</a>${(["held", "eligible", "pending", "paid", "reversed", "disputed"] as const).map((filter) => `<a class="${page.balanceFilter === filter ? "active" : ""}" href="/seller/payouts?status=${filter}#payout-details">${escapeHtml(titleCase(filter))}</a>`).join("")}</nav>
          <section class="seller-panel"><h2>Transfer controls</h2><p><strong>${page.transfersEnabled ? "Controlled transfers enabled" : "Transfers paused"}</strong></p><p class="muted">${escapeHtml(page.eligibility?.reason ?? "Protected recipient verification and operations approval are required.")}</p></section>
          ${reviewCard}
          ${
            holdFlags.length
              ? `<section class="seller-panel">
                  <div class="section-head">
                    <div>
                      <h2>Payout review</h2>
                      <p>Neo trust review is holding payouts until the flagged items are cleared.</p>
                    </div>
                  </div>
                  ${riskFlagList(holdFlags)}
                </section>`
              : ""
          }
          <section class="seller-panel">
            <div class="section-head">
              <div>
                <h2>Payout account</h2>
                <p>Bank details are managed with Neo support.</p>
              </div>
            </div>
            <p class="muted">Message support when you need to update payout details.</p>
          </section>
          <section class="seller-payout-list" id="payout-details"><div class="section-head"><div><h2>Balance details</h2><p>Open a line item to see its source order, reason, and latest payout state.</p></div></div>${items}</section>
        </section>
      </main>
    `,
  );
}

function sellerBalanceMetric(label: string, filter: SellerEarningsFilter, amount: number, page: SellerPayoutsPage): string {
  return `<article class="metric${page.balanceFilter === filter ? " active" : ""}"><span>${escapeHtml(label)}</span><strong>${formatNairaSymbol(amount)}</strong><a href="/seller/payouts?status=${filter}#payout-details">View details</a></article>`;
}

function payoutMatchesEarningsFilter(item: PayoutLedgerItem, page: SellerPayoutsPage, filter: SellerEarningsFilter): boolean {
  const attempt = page.attempts.find((candidate) => candidate.payoutId === item.payout.id);
  const disputed = ["disputed", "refund_requested", "refunded"].includes(item.order.status);
  if (filter === "disputed") return disputed;
  if (filter === "reversed") return attempt?.status === "cancelled";
  if (filter === "held") return !disputed && (item.payout.status === "held" || item.payout.status === "failed");
  if (filter === "pending") return item.payout.status === "pending" || item.payout.status === "processing";
  return item.payout.status === filter;
}

function parseSellerEarningsFilter(value: string | null): SellerEarningsFilter | undefined {
  return value && ["held", "eligible", "pending", "paid", "reversed", "disputed"].includes(value)
    ? value as SellerEarningsFilter
    : undefined;
}

export function renderCreatorPayoutsPage(page: CreatorPayoutsPage, error?: string, csrfToken?: string): string {
  const items = page.payouts.length ? page.payouts.map((payout) => {
    const attempts = page.attempts.filter((candidate) => candidate.payoutId === payout.id);
    const attempt = attempts.find((candidate) => !candidate.neverSent);
    const canQueue = page.transfersEnabled && page.eligibility?.status === "eligible" && page.recipient?.status === "active" && payout.status === "eligible" && !attempt;
    return `<article class="seller-panel"><div class="section-head"><div><h2>${formatPrice(payout.amount, payout.currency)}</h2><p>${escapeHtml(payout.reason ?? "Creator commission")}</p></div><span class="order-status">${escapeHtml(titleCase(attempt?.status ?? payout.status))}</span></div>${canQueue ? `<form method="post" action="/creator/payouts">${csrfInput(csrfToken)}<input type="hidden" name="payoutId" value="${escapeAttr(payout.id)}"><button class="primary" type="submit">Send through payout provider</button></form>` : ""}</article>`;
  }).join("") : `<p class="empty">No creator commissions are ready for payout tracking yet.</p>`;
  return pageShell(`${page.creator.displayName} payouts`, `<main><p class="eyebrow">Creator payouts</p><h1>Payout ledger</h1><p class="lede">Transfers use the same funded-balance, verified-recipient, kill-switch, and outbox gates as merchant payouts.</p>${page.sandboxPayouts ? `<p class="form-error" role="status"><strong>Closed-beta simulation:</strong> payout workflow only; no money will move.</p>` : ""}${error ? `<p class="form-error" role="alert">${escapeHtml(error)}</p>` : ""}${page.negativeBalance.amount > 0 ? `<section><h2>Settlement recovery</h2><p><strong>${formatPrice(page.negativeBalance.amount, page.negativeBalance.currency)} remains to be recovered.</strong></p><p>Future eligible commissions offset this balance before another transfer can be sent.</p></section>` : ""}<section><h2>Eligibility</h2><p><strong>${escapeHtml(titleCase(page.eligibility?.status ?? "not started"))}</strong></p><p>${escapeHtml(page.eligibility?.reason ?? "Complete protected verification before requesting a transfer.")}</p><p><a href="/creator/payout-verification">Manage protected verification</a></p></section>${items}</main>`);
}

export function renderSellerCustomersPage(page: SellerCustomersPage, error?: string, csrfToken?: string, review?: SellerFollowUpReview): string {
  const customers = page.customers.length
    ? page.customers.map((customer) => customerCard(page, customer, csrfToken)).join("")
    : `<p class="empty">No customers match this view yet.</p>`;

  return pageShell(
    `${page.merchant.businessName} customers`,
    `
      <main class="seller-shell">
        ${sellerSidebar("customers")}
        <section class="seller-main">
          <div class="seller-topline">
            <div>
              <p class="eyebrow">Customers</p>
              <h1>Customers</h1>
              <p class="lede">Choose a customer to view their purchase history and available follow-up actions.</p>
            </div>
            <div class="seller-status">
              <span>${page.counts.all} customers</span>
              <span>${page.counts.unpaid} unpaid</span>
              <span>${page.counts.repeat} repeat</span>
            </div>
          </div>
          ${error ? `<p class="error" role="alert">${escapeHtml(error)}</p>` : ""}
          ${review ? `<section class="seller-panel" aria-labelledby="follow-up-review-title">
            <p class="eyebrow">Final review</p>
            <h2 id="follow-up-review-title">Review the recipient and message before sending.</h2>
            <dl class="detail-list">
              <div><dt>Recipient</dt><dd>${escapeHtml(review.recipient)}</dd></div>
              <div><dt>Exact message</dt><dd>${escapeHtml(review.message)}</dd></div>
              <div><dt>Why this is allowed</dt><dd>${escapeHtml(review.reason)}</dd></div>
              <div><dt>Opt-out state</dt><dd>Not opted out</dd></div>
            </dl>
            <div class="inline-actions">
              <form method="post" action="/seller/customers">
                ${csrfInput(csrfToken)}
                <input type="hidden" name="intent" value="confirm_follow_up">
                <input type="hidden" name="buyerId" value="${escapeAttr(review.buyerId)}">
                <input type="hidden" name="template" value="${escapeAttr(review.template)}">
                <input type="hidden" name="followUpToken" value="${escapeAttr(review.token)}">
                <button class="primary" type="submit">Confirm send</button>
              </form>
              <a class="button secondary" href="#customer-${escapeAttr(review.buyerId)}">Edit</a>
              <a class="button secondary" href="/seller/customers">Cancel</a>
            </div>
          </section>` : ""}
          <nav class="seller-filter-row" aria-label="Customer segment filters">
            ${customerSegmentLink("All", undefined, page.segment)}
            ${customerSegmentLink("Unpaid", "unpaid", page.segment)}
            ${customerSegmentLink("Repeat", "repeat", page.segment)}
            ${customerSegmentLink("Inactive", "inactive", page.segment)}
          </nav>
          <label class="seller-panel">Search customers <input type="search" placeholder="Name, phone, or order" data-customer-search></label>
          <section class="seller-order-list">${customers}</section>
          <script>document.querySelector('[data-customer-search]')?.addEventListener('input', (event) => { const query = event.target instanceof HTMLInputElement ? event.target.value.trim().toLowerCase() : ''; document.querySelectorAll('[data-customer-card]').forEach((card) => { if (card instanceof HTMLElement) card.hidden = Boolean(query) && !(card.dataset.search || '').includes(query); }); });</script>
        </section>
      </main>
    `,
  );
}

export function renderSellerOrderDetailPage(page: SellerOrderDetailPage, error?: string, csrfToken?: string, acceptanceToken?: string, dispatchToken?: string): string {
  return pageShell(
    `${page.order.orderNumber} seller order`,
    `
      <main class="seller-shell">
        ${sellerSidebar("orders")}
        <section class="seller-main">
          <nav class="crumb"><a href="/seller/orders">Back to orders</a></nav>
          <div class="seller-topline">
            <div>
              <p class="eyebrow">Order detail</p>
              <h1>${escapeHtml(page.order.orderNumber)}</h1>
              <p class="lede">${escapeHtml(page.buyer.name ?? "Buyer")} · ${escapeHtml(page.buyer.phoneNumber)} · ${escapeHtml(page.orderStore.name)}</p>
            </div>
            <div class="seller-status">
              <span>${escapeHtml(titleCase(page.order.status))}</span>
              <span>${escapeHtml(formatPrice(page.order.total, page.order.currency))}</span>
            </div>
          </div>
          ${error ? `<p class="error" role="alert">${escapeHtml(error)}</p>` : ""}
          <section class="seller-order-detail">
            ${sellerOrderCard(page, true, csrfToken, acceptanceToken, dispatchToken)}
            <article class="seller-panel">
              <div class="section-head">
                <div>
                  <h2>Fulfilment timeline</h2>
                  <p>Payment and shipment state for the seller team.</p>
                </div>
              </div>
              ${trackingTimeline({
                order: page.order,
                merchant: page.merchant,
                store: page.orderStore,
                payment: page.payment,
                shipment: page.shipment,
                trackingEvents: page.trackingEvents,
              })}
            </article>
          </section>
        </section>
      </main>
    `,
  );
}

export async function submitSellerCatalogueAction(
  db: AppDatabase,
  page: SellerCataloguePage,
  rawBody: WebRequestBody,
  publicationConfirmation?: { sessionId: string; secret: string; contentType?: string; uploadStorage?: UploadStorage },
): Promise<{ notice?: "draft_saved" | "photo_added" | "photo_removed" | "changes_saved" | "stock_saved" }> {
  const storeId = page.store?.id;

  if (!storeId) {
    throw new Error("Store setup is required before catalogue editing.");
  }

  const form = parseIncomingForm(rawBody, publicationConfirmation?.contentType);
  const intent = required(form.get("intent") ?? undefined, "Catalogue action");

  if (intent === "publish") {
    const productId = required(form.get("productId") ?? undefined, "Product id");
    sellerPublicationItem(page, productId);
    const token = form.get("publicationToken") ?? "";
    if (!publicationConfirmation || !isValidSellerProductPublicationToken(page, productId, publicationConfirmation.sessionId, publicationConfirmation.secret, token)) {
      throw new Error("Review this exact draft and use Confirm publish before it can become live.");
    }
    await publishProductForStore(db, storeId, productId);
    return {};
  }

  if (intent === "hide") {
    const productId = required(form.get("productId") ?? undefined, "Product id");
    const item = page.items.find((candidate) => candidate.product.id === productId);
    if (!item || item.product.storeId !== page.store?.id) throw new Error("Product not found for this seller store.");
    const token = form.get("visibilityToken") ?? "";
    if (!publicationConfirmation || !isValidSellerProductVisibilityToken(page, productId, publicationConfirmation.sessionId, publicationConfirmation.secret, token)) {
      throw new Error("Review this exact published listing before hiding it from buyers.");
    }
    await hideProductForStore(db, storeId, productId);
    return {};
  }

  if (intent === "stock") {
    const productId = required(form.get("productId") ?? undefined, "Product id");
    const variantId = required(form.get("variantId") ?? undefined, "Variant id");
    const item = page.items.find((candidate) => candidate.product.id === productId);
    const variant = item?.variants.find((candidate) => candidate.id === variantId);
    if (!item || item.product.storeId !== page.store?.id || !variant) throw new Error("Product variant not found for this seller store.");
    const stock = parseWholeNumberInput(form.get("stock") ?? undefined, "Stock");
    const token = form.get("stockToken") ?? "";
    if (!publicationConfirmation || !isValidSellerProductStockToken(page, productId, variantId, stock, publicationConfirmation.sessionId, publicationConfirmation.secret, token)) {
      throw new Error("Review this exact stock change before saving it.");
    }
    await setVariantStockForStore(db, storeId, variantId, {
      quantityAvailable: stock,
      reason: "Seller dashboard confirmed stock update",
      actorId: page.user.id,
    });
    return { notice: "stock_saved" };
  }

  if (intent === "create_draft") {
    const input = parseSellerProductForm(form);
    const imageFile = optionalFormFile(form, "productImage");
    const upload = imageFile
      ? await createSellerProductImage(db, publicationConfirmation?.uploadStorage, page.user.id, imageFile)
      : undefined;

    try {
      await db.transaction(async (transaction) => {
        const product = await createProduct(transaction, {
          storeId,
          title: input.title,
          description: input.description,
          category: input.category,
          images: upload ? [productImagePath(upload)] : [],
          basePrice: input.price,
          aiGeneratedFields: mockCatalogueSuggestion(input, page),
        });
        await createProductVariant(transaction, {
          productId: product.id,
          sku: input.sku || `SKU-${product.id.slice(0, 8).toUpperCase()}`,
          name: input.variantName,
          price: input.price,
          initialStock: input.stock,
          actorId: page.user.id,
        });
      });
    } catch (error) {
      if (upload && publicationConfirmation?.uploadStorage) await removePrivateUpload(db, publicationConfirmation.uploadStorage, upload.id);
      throw error;
    }
    return { notice: upload ? "photo_added" : "draft_saved" };
  }

  if (intent === "save") {
    const input = parseSellerProductForm(form);
    const productId = required(form.get("productId") ?? undefined, "Product id");
    const variantId = required(form.get("variantId") ?? undefined, "Variant id");
    const item = page.items.find((candidate) => candidate.product.id === productId);
    if (!item) throw new Error("Product does not belong to this seller store.");
    const currentImages = item.product.images;
    const currentPrimary = currentImages[0];
    const imageFile = optionalFormFile(form, "productImage");
    const removePhoto = form.get("removePhoto") === "yes";
    const upload = imageFile
      ? await createSellerProductImage(db, publicationConfirmation?.uploadStorage, page.user.id, imageFile)
      : undefined;
    const images = upload
      ? [productImagePath(upload), ...currentImages.slice(1)]
      : removePhoto
        ? currentImages.slice(1)
        : currentImages;

    try {
      await db.transaction(async (transaction) => {
        await updateProductForStore(transaction, storeId, productId, {
          title: input.title,
          description: input.description,
          category: input.category,
          images,
          basePrice: input.price,
          aiGeneratedFields: mockCatalogueSuggestion(input, page),
        });
        await updateProductVariantForStore(transaction, storeId, variantId, {
          sku: required(input.sku, "SKU"),
          name: input.variantName,
          price: input.price,
        });
      });
    } catch (error) {
      if (upload && publicationConfirmation?.uploadStorage) await removePrivateUpload(db, publicationConfirmation.uploadStorage, upload.id);
      throw error;
    }
    if ((upload || removePhoto) && currentPrimary && currentPrimary !== images[0]) {
      await removeSellerProductImage(db, publicationConfirmation?.uploadStorage, page.user.id, currentPrimary);
    }
    return { notice: upload ? "photo_added" : removePhoto ? "photo_removed" : "changes_saved" };
  }

  throw new Error("Choose a supported catalogue action.");
}

export function sellerProductPublicationToken(page: SellerCataloguePage, productId: string, sessionId: string, secret: string): string {
  const item = sellerPublicationItem(page, productId);
  if (item.product.status === "published") throw new Error("This product is already published.");
  return createHmac("sha256", required(secret, "AUTH_SESSION_SECRET"))
    .update(sellerProductPublicationBinding(page, item, sessionId))
    .digest("base64url");
}

function isValidSellerProductPublicationToken(
  page: SellerCataloguePage,
  productId: string,
  sessionId: string,
  secret: string,
  token: string,
): boolean {
  if (!token) return false;
  let expected: string;
  try {
    expected = sellerProductPublicationToken(page, productId, sessionId, secret);
  } catch {
    return false;
  }
  const actualBuffer = Buffer.from(token);
  const expectedBuffer = Buffer.from(expected);
  return actualBuffer.length === expectedBuffer.length && timingSafeEqual(actualBuffer, expectedBuffer);
}

export function sellerProductVisibilityToken(page: SellerCataloguePage, productId: string, sessionId: string, secret: string): string {
  const item = page.items.find((candidate) => candidate.product.id === productId);
  if (!item || item.product.storeId !== page.store?.id) throw new Error("Product not found for this seller store.");
  if (item.product.status !== "published") throw new Error("Only a published product can be hidden from buyers.");
  return createHmac("sha256", required(secret, "AUTH_SESSION_SECRET"))
    .update(["seller-product-visibility-v1", sessionId, page.user.id, page.merchant.id, page.store?.id ?? "", item.product.id, item.product.updatedAt, item.product.status, item.availableForSale].join(":"))
    .digest("base64url");
}

function isValidSellerProductVisibilityToken(page: SellerCataloguePage, productId: string, sessionId: string, secret: string, token: string): boolean {
  if (!token) return false;
  try {
    return safeEqual(token, sellerProductVisibilityToken(page, productId, sessionId, secret));
  } catch (error) {
    if (error instanceof Error && error.message === "Product not found for this seller store.") throw error;
    return false;
  }
}

export function sellerProductStockToken(
  page: SellerCataloguePage,
  productId: string,
  variantId: string,
  stock: number,
  sessionId: string,
  secret: string,
): string {
  const item = page.items.find((candidate) => candidate.product.id === productId);
  const variant = item?.variants.find((candidate) => candidate.id === variantId);
  if (!item || item.product.storeId !== page.store?.id || !variant) throw new Error("Product variant not found for this seller store.");
  if (!Number.isSafeInteger(stock) || stock < 0) throw new Error("Stock must be a whole number.");
  return createHmac("sha256", required(secret, "AUTH_SESSION_SECRET"))
    .update(["seller-product-stock-v1", sessionId, page.user.id, page.merchant.id, page.store?.id ?? "", item.product.id, item.product.updatedAt, variant.id, variant.updatedAt, variant.quantityAvailable, stock].join(":"))
    .digest("base64url");
}

function isValidSellerProductStockToken(
  page: SellerCataloguePage,
  productId: string,
  variantId: string,
  stock: number,
  sessionId: string,
  secret: string,
  token: string,
): boolean {
  if (!token) return false;
  try {
    return safeEqual(token, sellerProductStockToken(page, productId, variantId, stock, sessionId, secret));
  } catch (error) {
    if (error instanceof Error && error.message === "Product variant not found for this seller store.") throw error;
    return false;
  }
}

function sellerPublicationItem(page: SellerCataloguePage, productId: string): SellerCatalogueItem {
  const item = page.items.find((candidate) => candidate.product.id === productId);
  if (!item || item.product.storeId !== page.store?.id) throw new Error("Product draft is not available in this seller store.");
  if (!item.variants[0]) throw new Error("Add a product variant before publication review.");
  return item;
}

function sellerProductPublicationBinding(page: SellerCataloguePage, item: SellerCatalogueItem, sessionId: string): string {
  const variant = item.variants[0]!;
  return [
    "seller-product-publication-v1",
    sessionId,
    page.user.id,
    page.merchant.id,
    page.store?.id ?? "",
    item.product.id,
    item.product.updatedAt,
    item.product.status,
    item.product.title,
    variant.id,
    variant.updatedAt,
    variant.price,
    variant.quantityAvailable,
  ].join(":");
}

export async function submitSellerCustomerFollowUp(
  db: AppDatabase,
  page: SellerCustomersPage,
  rawBody: string,
  provider?: WhatsAppProvider,
  confirmation?: { sessionId: string; secret: string },
): Promise<void> {
  const form = new URLSearchParams(rawBody);
  const buyerId = required(form.get("buyerId") ?? undefined, "Buyer");
  const template = parseFollowUpTemplate(form.get("template"));
  const customer = await sellerCustomerForMerchant(db, page.merchant.id, buyerId);

  if (!customer) {
    throw new Error("Customer is not linked to this seller.");
  }
  const permission = await sellerFollowUpPermission(db, customer, template);
  if (!permission.allowed) throw new Error(permission.reason);
  const token = form.get("followUpToken") ?? "";
  if (!confirmation || !isValidSellerFollowUpConfirmationToken(page, customer, template, confirmation.sessionId, confirmation.secret, token)) {
    throw new Error("Review the exact recipient and message, then use Confirm send.");
  }

  await queueSellerCustomerFollowUpAction(db, {
    actorUserId: page.user.id,
    merchantId: page.merchant.id,
    buyerId: customer.buyer.id,
    template,
    provider: provider?.name ?? "mock",
    idempotencyKey: `seller-follow-up:${page.merchant.id}:${customer.buyer.id}:${template}`,
    traceId: `seller-web-follow-up:${page.merchant.id}:${customer.buyer.id}:${template}`,
  });
}

export function sellerFollowUpConfirmationToken(
  page: SellerCustomersPage,
  customer: SellerCustomerRecord,
  template: SellerFollowUpTemplate,
  sessionId: string,
  secret: string,
): string {
  return createHmac("sha256", required(secret, "AUTH_SESSION_SECRET"))
    .update(sellerFollowUpConfirmationBinding(page, customer, template, sessionId))
    .digest("base64url");
}

function isValidSellerFollowUpConfirmationToken(
  page: SellerCustomersPage,
  customer: SellerCustomerRecord,
  template: SellerFollowUpTemplate,
  sessionId: string,
  secret: string,
  token: string,
): boolean {
  if (!token) return false;
  const expected = sellerFollowUpConfirmationToken(page, customer, template, sessionId, secret);
  const actualBuffer = Buffer.from(token);
  const expectedBuffer = Buffer.from(expected);
  return actualBuffer.length === expectedBuffer.length && timingSafeEqual(actualBuffer, expectedBuffer);
}

function sellerFollowUpConfirmationBinding(
  page: SellerCustomersPage,
  customer: SellerCustomerRecord,
  template: SellerFollowUpTemplate,
  sessionId: string,
): string {
  return [
    "seller-follow-up-confirmation-v1",
    sessionId,
    page.user.id,
    page.merchant.id,
    customer.buyer.id,
    customer.buyer.phoneNumber,
    template,
    sellerFollowUpBody(page.merchant, customer, template),
    ...customer.orders.flatMap((order) => [order.id, order.status, order.updatedAt]),
  ].join(":");
}

export async function getOrderTrackingPage(db: AppDatabase, orderNumber: string): Promise<OrderTrackingPage | undefined> {
  const order = await getOrderByNumber(db, orderNumber);

  if (!order) {
    return undefined;
  }

  const payment = await paymentForOrder(db, order.id);
  const shipment = await shipmentForOrder(db, order.id);

  return {
    order,
    merchant: await getMerchant(db, order.merchantId),
    store: await getStore(db, order.storeId),
    payment,
    paymentReceipt: payment ? await latestPaymentReceiptForPayment(db, payment.id) : undefined,
    review: await reviewForOrder(db, order.id),
    shipment,
    trackingEvents: shipment ? await trackingEventsForShipment(db, shipment.id) : [],
  };
}

export function renderBuyerOrderClaimPage(orderNumber: string, error?: string, notice?: string, continuation?: BuyerOrderContinuation): string {
  return pageShell(
    "Secure order access",
    `
      <main>
        <section class="checkout-layout">
          <form class="checkout-form" method="post" action="${escapeAttr(buyerOrderClaimPath(orderNumber, continuation))}">
            <p class="eyebrow">Secure order access</p>
            <h1>Open your order</h1>
            <p class="muted">Enter the buyer WhatsApp number for this order. Neo will send a secure link before showing tracking or return details.</p>
            ${notice ? `<p class="notice">${escapeHtml(notice)}</p>` : ""}
            ${error ? `<p class="error" role="alert">${escapeHtml(error)}</p>` : ""}
            <label>Buyer WhatsApp phone <input name="phoneNumber" autocomplete="tel" inputmode="tel" required></label>
            <button class="primary submit" type="submit">Send secure link</button>
          </form>
          <aside class="summary">
            <h2>Why this step?</h2>
            <p>Order pages include payment and delivery updates, so Neo only opens them from the buyer's WhatsApp link.</p>
          </aside>
        </section>
      </main>
    `,
  );
}

export function renderOrderTrackingPage(page: OrderTrackingPage, error?: string, csrfToken?: string, neoWhatsAppPhoneNumber?: string): string {
  const order = page.order;
  const orderTitle = sellerOrderTitle(order);
  const productImage = safeImageUrl(order.items[0]?.imageSnapshot);
  const supportHref = neoWhatsAppLink(neoWhatsAppPhoneNumber, `I need help with order ${order.orderNumber}`);
  const disputeHref = orderDisputePath(order);
  const shipment = page.shipment;

  return pageShell(
    `Track ${orderTitle}`,
    `
      <main>
        <nav class="crumb"><a href="/stores/${escapeAttr(page.store.slug)}">Back to ${escapeHtml(page.store.name)}</a></nav>
        <section class="store-head">
          <p class="eyebrow">Order tracking</p>
          <section class="product-detail">
            ${productImage ? `<img class="hero-image" src="${escapeAttr(productImage)}" alt="${escapeAttr(orderTitle)}">` : `<div class="image-fallback">Neo</div>`}
            <div class="detail-copy">
              <h1>${escapeHtml(orderTitle)}</h1>
              <p class="lede">${escapeHtml(trackingLead(page))}</p>
            </div>
          </section>
          ${error ? `<p class="error" role="alert">${escapeHtml(error)}</p>` : ""}
          <div class="badges">${trustBadges(page)}</div>
          <div class="actions">
            <a class="primary" href="${escapeAttr(supportHref)}">Need help in WhatsApp</a>
            <a class="secondary" href="${escapeAttr(disputeHref)}">Report an issue</a>
            ${shipment?.trackingUrl ? `<a class="secondary" href="${escapeAttr(shipment.trackingUrl)}">Open courier tracking</a>` : ""}
          </div>
        </section>
        <section class="info-grid">
          <article>
            <h2>Payment</h2>
            <p>${escapeHtml(paymentStatusCopy(page))}</p>
          </article>
          <article>
            <h2>Delivery</h2>
            <p>${escapeHtml(deliveryStatusCopy(page))}</p>
          </article>
          <article>
            <h2>Order total</h2>
            <p class="price">${formatPrice(order.total, order.currency)}</p>
          </article>
        </section>
        ${paymentProofPanel(page, csrfToken)}
        <section class="tracker">
          <h2>Updates</h2>
          ${trackingTimeline(page)}
        </section>
        ${orderReviewPanel(page, csrfToken)}
      </main>
    `,
  );
}

export async function getOrderDisputePage(db: AppDatabase, orderNumber: string): Promise<OrderDisputePage | undefined> {
  const trackingPage = await getOrderTrackingPage(db, orderNumber);

  if (!trackingPage) {
    return undefined;
  }

  return {
    ...trackingPage,
    returnCase: await latestReturnCaseForOrder(db, trackingPage.order.id),
  };
}

export function renderDisputeIntakePage(page: OrderDisputePage, error?: string, selectedIssue?: DisputeType): string {
  const order = page.order;
  const firstItem = order.items[0];

  return pageShell(
    `Report issue for ${order.orderNumber}`,
    `
      <main>
        <nav class="crumb"><a href="${escapeAttr(orderTrackingPath(order))}">Back to tracking</a></nav>
        <section class="checkout-layout">
          <form class="checkout-form" method="post" action="${escapeAttr(orderDisputePath(order))}" enctype="multipart/form-data" data-private-upload>
            <p class="eyebrow">Return case</p>
            <h1>Report an issue</h1>
            <p class="muted">Tell us what went wrong. We will review it with ${escapeHtml(page.store.name)} and keep the update clear.</p>
            ${error ? `<p class="error" role="alert">${escapeHtml(error)}</p>` : ""}
            <fieldset>
              <legend>Order</legend>
              <p class="order-mini">${escapeHtml(firstItem?.titleSnapshot ?? order.orderNumber)} · ${formatPrice(order.total, order.currency)}</p>
              <label>Buyer WhatsApp phone <input name="buyerPhoneNumber" autocomplete="tel" inputmode="tel" required></label>
            </fieldset>
            <fieldset>
              <legend>What happened?</legend>
              <div class="chip-grid">${DISPUTE_TYPES.map((type) => disputeTypeOption(type, selectedIssue)).join("")}</div>
            </fieldset>
            <fieldset>
              <legend>Evidence</legend>
              <label>Please explain briefly <textarea name="buyerClaim" required placeholder="Example: I received a different item from what I ordered."></textarea></label>
              <label>Add evidence photo or video <input name="evidenceFile" type="file" accept="image/jpeg,image/png,image/webp,image/gif,video/mp4,video/quicktime,video/webm" required data-private-file></label>
              <div class="upload-preview" data-upload-preview hidden><strong data-upload-name></strong><button class="secondary" type="button" data-remove-upload>Remove</button></div>
              <p class="muted">Upload only the photo or video needed for this case. It will not be posted publicly.</p>
              <p class="muted" role="status" data-upload-progress></p>
            </fieldset>
            <button class="primary submit" type="submit">Submit issue</button>
          </form>
          <aside class="summary">
            <h2>What happens next</h2>
            <p>Neo opens a case, marks the order for review, and keeps the seller/admin trail in the system.</p>
            <p class="muted">Use WhatsApp support if you need to add more photos or a short video after submitting.</p>
            <div class="badges">${trustBadges(page)}</div>
          </aside>
        </section>
        ${privateUploadInteractionScript()}
      </main>
    `,
  );
}

export function renderReturnCaseStatusPage(page: OrderDisputePage, neoWhatsAppPhoneNumber?: string): string {
  const returnCase = page.returnCase;

  if (!returnCase) {
    return renderDisputeIntakePage(page);
  }

  return pageShell(
    `Case ${returnCaseReference(returnCase)}`,
    `
      <main>
        <nav class="crumb"><a href="${escapeAttr(orderTrackingPath(page.order))}">Back to tracking</a></nav>
        <section class="store-head">
          <p class="eyebrow">Case opened</p>
          <h1>${escapeHtml(returnCaseReference(returnCase))}</h1>
          <p class="lede">We have your report for ${escapeHtml(page.order.orderNumber)}. Neo trust support will review it with ${escapeHtml(page.store.name)}.</p>
          <div class="badges">
            <span>${escapeHtml(disputeTypeLabel(returnCase.type))}</span>
            <span>${escapeHtml(titleCase(returnCase.status))}</span>
            <span>${returnCase.evidenceUrls.length} evidence ${returnCase.evidenceUrls.length === 1 ? "file" : "files"}</span>
          </div>
          <div class="actions">
            <a class="primary" href="${escapeAttr(neoWhatsAppLink(neoWhatsAppPhoneNumber, `I opened case ${returnCaseReference(returnCase)} for order ${page.order.orderNumber}`))}">WhatsApp support</a>
          </div>
        </section>
        <section class="info-grid">
          <article>
            <h2>Your report</h2>
            <p>${escapeHtml(returnCase.buyerClaim)}</p>
          </article>
          <article>
            <h2>Evidence</h2>
            <p>${returnCase.evidenceUrls.map((url, index) => `<a href="${escapeAttr(orderUploadHref(page.order, url))}">Evidence ${index + 1}</a>`).join("<br>")}</p>
          </article>
          <article>
            <h2>Merchant response</h2>
            <p>${escapeHtml(returnCase.merchantResponse ?? "Waiting for seller review.")}</p>
          </article>
          <article>
            <h2>Resolution</h2>
            <p>${escapeHtml(returnCase.resolution ?? "We will reply in WhatsApp after review. Keep the item and packaging safe for now.")}</p>
          </article>
        </section>
      </main>
    `,
  );
}

export async function submitOrderDispute(db: AppDatabase, page: OrderDisputePage, input: DisputeInput): Promise<ReturnCaseRecord> {
  return await openReturnCase(db, {
    orderId: page.order.id,
    buyerPhoneNumber: input.buyerPhoneNumber,
    type: input.type,
    buyerClaim: input.buyerClaim,
    evidenceUrls: input.evidenceUrls,
  });
}

/** The same form sent again, by a second tap or a reload, has the same order id. A changed form or a new page has another one. */
function checkoutOrderId(productId: string, input: CheckoutInput): string | undefined {
  if (!input.checkoutKey) return undefined;
  const hash = createHash("sha256").update(JSON.stringify([productId, input])).digest("hex");
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

class CheckoutAlreadySentError extends Error {
  constructor(order: OrderRecord) {
    super(`You already sent this form, and it made order ${order.orderNumber}, which is now ${titleCase(order.status).toLowerCase()}. No new order was made.`);
  }
}

/** The order stays, so sending the same form again asks for a payment for this order and not for a new one. */
class CheckoutWithoutPaymentError extends Error {
  constructor(order: OrderRecord) {
    super(`We could not get a payment link for order ${order.orderNumber}. Your order is kept. Try again to get a link for the same order.`);
  }
}

/** The page of the order that this form already made. Its buyer must reach that order also when it took the last item. */
async function pageOrderedWithSameForm(db: AppDatabase, storeSlug: string, productId: string, rawBody: string, affiliateCode?: string): Promise<PublicProductPage | undefined> {
  let input: CheckoutInput;
  try { input = parseCheckoutForm(rawBody); } catch { return undefined; } // The form is read again below, and that tells the buyer what is wrong.
  const id = checkoutOrderId(productId, { ...input, affiliateCode: input.affiliateCode ?? affiliateCode });
  // The address in the browser is not proof: the order must be of the store, seller and product that it names.
  const item = id ? await db.queryOne<{ product_variant_id: string }>(
    `SELECT order_items.product_variant_id FROM orders JOIN order_items ON order_items.order_id = orders.id JOIN stores ON stores.id = orders.store_id AND stores.merchant_id = orders.merchant_id
     WHERE orders.id = $1 AND stores.slug = $2 AND order_items.product_id = $3`, [id, storeSlug, productId]) : undefined;
  return item ? await getOrderedProductPage(db, storeSlug, item.product_variant_id) : undefined;
}

/** The order that this form already made. Call it in the transaction that makes the order: a second tap then waits for the first. */
async function orderFromSameForm(db: AppDatabase, id: string | undefined, page: PublicProductPage): Promise<Omit<CheckoutResult, "payment"> | undefined> {
  if (!id) return undefined;
  const earlier = await db.withAdvisoryLock(`web-checkout:${id}`, () => db.queryOne("SELECT id FROM orders WHERE id = $1", [id]));
  if (!earlier) return undefined;
  // Locked, so a tap that fails now either sees this one or has already cancelled the order.
  const order = await lockOrder(db, id);
  if (order.storeId !== page.store.id || order.merchantId !== page.selected.merchantId || order.items[0]?.productId !== page.selected.product.id) {
    throw new Error("This page is out of date. Check the product and the seller before you order.");
  }
  if (!["awaiting_payment", "payment_pending"].includes(order.status)) throw new CheckoutAlreadySentError(order);
  return { buyer: await getUser(db, order.buyerId), deliveryAddressId: order.deliveryAddressId ?? "", order };
}

export async function submitCheckout(db: AppDatabase, page: PublicProductPage, input: CheckoutInput): Promise<CheckoutResult> {
  return await db.transaction(async () => {
    const id = checkoutOrderId(page.selected.product.id, input);
    const earlier = await orderFromSameForm(db, id, page);
    if (earlier) return { ...earlier, payment: await initiatePayment(db, { orderId: earlier.order.id, method: input.paymentMethod, actor: { actorType: "user", actorId: earlier.buyer.id } }) };
    const buyer = await findOrCreateBuyer(db, input.phoneNumber, input.buyerName);
    const address = await createAddress(db, {
      userId: buyer.id,
      recipientName: input.buyerName,
      phoneNumber: input.phoneNumber,
      line1: input.line1,
      city: input.city,
      state: input.state,
    });
    const order = await createOrderFromVariant(db, {
      id,
      buyerId: buyer.id,
      merchantId: page.selected.merchantId,
      storeId: page.store.id,
      productVariantId: page.selected.variant.id,
      quantity: checkoutQuantity(input.quantity, page.selected.availableForSale),
      deliveryAddressId: address.id,
      actor: { actorType: "user", actorId: buyer.id },
    });
    await attributeCheckoutOrder(db, input.affiliateCode, order.id, buyer.id);
    const payment = await initiatePayment(db, {
      orderId: order.id,
      method: input.paymentMethod,
      actor: { actorType: "user", actorId: buyer.id },
    });

    return {
      buyer,
      deliveryAddressId: address.id,
      order: await getOrder(db, order.id),
      payment,
    };
  });
}

export async function submitGroupDealJoin(db: AppDatabase, page: GroupDealPage, input: GroupDealJoinInput, env?: RuntimeEnv): Promise<GroupDealJoinResult> {
  return await db.transaction(async () => {
    await assertStagingCommerceWrite(db, env, input.phoneNumber);
    const buyer = await findOrCreateBuyer(db, input.phoneNumber, input.buyerName);
    const address = await createAddress(db, {
      userId: buyer.id,
      recipientName: input.buyerName,
      phoneNumber: input.phoneNumber,
      line1: input.line1,
      city: input.city,
      state: input.state,
    });

    return await joinGroupDeal(db, {
      actor: { actorType: "user", actorId: buyer.id },
      code: page.deal.code,
      buyerId: buyer.id,
      deliveryAddressId: address.id,
    });
  });
}

export async function submitCheckoutForEnv(db: AppDatabase, env: RuntimeEnv, page: PublicProductPage, input: CheckoutInput, injectedPaymentProvider?: PaymentProvider): Promise<CheckoutResult> {
  if (env.APP_ENV === "staging") {
    await assertStagingCommerceWrite(db, env, input.phoneNumber);
  } else if (env.MOCK_PAYMENT_PROVIDER) {
    return await submitCheckout(db, page, input);
  }
  const provider = providerForWebSideEffect(env, injectedPaymentProvider, () => createPaymentProviderFromEnv(env), "payment");

  const tap = randomUUID();
  const created = await db.transaction(async () => {
    const id = checkoutOrderId(page.selected.product.id, input);
    const earlier = await orderFromSameForm(db, id, page);
    if (earlier) {
      await recordCheckoutTap(db, earlier.order.id, tap, "checkout.payment_asked");
      return earlier;
    }
    const buyer = await findOrCreateBuyer(db, input.phoneNumber, input.buyerName);
    const address = await createAddress(db, {
      userId: buyer.id,
      recipientName: input.buyerName,
      phoneNumber: input.phoneNumber,
      line1: input.line1,
      city: input.city,
      state: input.state,
    });
    const order = await createOrderFromVariant(db, {
      id,
      buyerId: buyer.id,
      merchantId: page.selected.merchantId,
      storeId: page.store.id,
      productVariantId: page.selected.variant.id,
      quantity: checkoutQuantity(input.quantity, page.selected.availableForSale),
      deliveryAddressId: address.id,
      actor: { actorType: "user", actorId: buyer.id },
    });
    await attributeCheckoutOrder(db, input.affiliateCode, order.id, buyer.id);
    await recordCheckoutTap(db, order.id, tap, "checkout.payment_asked");

    return { buyer, deliveryAddressId: address.id, order };
  });

  try {
    const payment = effectivePaymentDeliveryMode(env) === "outbox"
      ? await queuePaymentInitialization(db, {
          orderId: created.order.id,
          method: "payment_link",
          provider,
          callbackUrl: new URL(orderTrackingPath(created.order), applicationUrl(env)).toString(),
          actor: { actorType: "user", actorId: created.buyer.id },
          traceId: `web-checkout:${created.order.id}`,
        })
      : await initiatePaymentAsync(db, {
          orderId: created.order.id,
          method: "payment_link",
          provider,
          callbackUrl: new URL(orderTrackingPath(created.order), applicationUrl(env)).toString(),
          actor: { actorType: "user", actorId: created.buyer.id },
        });

    await recordCheckoutTap(db, created.order.id, tap, "checkout.payment_answered");
    return {
      ...created,
      order: await getOrder(db, created.order.id),
      payment,
    };
  } catch (error) {
    const payment = await paymentFromAnotherTap(db, created.order.id, created.buyer.id, tap, error);
    return { ...created, order: await getOrder(db, created.order.id), payment };
  }
}

async function attributeCheckoutOrder(db: AppDatabase, affiliateCode: string | undefined, orderId: string, buyerId: string): Promise<void> {
  if (!affiliateCode) {
    return;
  }

  const link = await affiliateLinkByCode(db, affiliateCode);

  if (!link) {
    throw new Error("Affiliate code is not valid for this order.");
  }

  await attributeOrderToAffiliateLink(db, {
    actor: { actorType: "user", actorId: buyerId },
    affiliateLinkId: link.id,
    orderId,
    buyerId,
  });
}

async function recordCheckoutTap(db: AppDatabase, orderId: string, tap: string, action: "checkout.payment_asked" | "checkout.payment_answered"): Promise<void> {
  await insertAuditLogAsync(db, { actor: { actorType: "system", actorId: "web-checkout" }, action, entityType: "order", entityId: orderId, before: null, after: { tap } });
}

/** A provider gets 10 seconds to answer. A tap older than this has ended without saying so, for example in a restart. No tap waits longer than this. */
const CHECKOUT_TAP_ENDS_AFTER_MS = 30_000;

/** True while the order has no open payment and another tap of its form is still asking for one. One read, no lock. */
async function anotherTapIsAsking(db: AppDatabase, orderId: string): Promise<boolean> {
  const asking = await db.queryOne(
    `SELECT asked.id FROM audit_logs asked JOIN orders ON orders.id = asked.entity_id AND orders.status IN ('awaiting_payment', 'payment_pending')
     WHERE asked.entity_type = 'order' AND asked.entity_id = $1 AND asked.action = 'checkout.payment_asked' AND asked.created_at > $2
       AND NOT EXISTS (SELECT 1 FROM audit_logs answered WHERE answered.entity_type = 'order' AND answered.entity_id = $1 AND answered.action = 'checkout.payment_answered'
         AND answered.after_snapshot = asked.after_snapshot)
       AND NOT EXISTS (SELECT 1 FROM payments WHERE payments.order_id = $1 AND payments.status NOT IN ('failed', 'expired')) LIMIT 1`,
    [orderId, new Date(Date.now() - CHECKOUT_TAP_ENDS_AFTER_MS).toISOString()]);
  return asking !== undefined;
}

/**
 * This tap got no payment, but another tap of the same form may still get one: the provider can refuse the second of two equal requests.
 * Waits for that one. When no tap is left, a new order is cancelled. An order that had a payment before stays, because its old link can still be paid.
 */
async function paymentFromAnotherTap(db: AppDatabase, orderId: string, buyerId: string, tap: string, failure: unknown): Promise<PaymentRecord> {
  await recordCheckoutTap(db, orderId, tap, "checkout.payment_answered");
  const waitsUntil = performance.now() + CHECKOUT_TAP_ENDS_AFTER_MS;
  for (let pause = 100; ; pause = Math.min(pause * 1.5, 1_000)) {
    const last = performance.now() >= waitsUntil;
    if (last || !await anotherTapIsAsking(db, orderId)) {
      const payment = await db.transaction(async (transaction) => {
        const order = await lockOrder(transaction, orderId);
        if (order.status === "cancelled") throw failure;
        if (!["awaiting_payment", "payment_pending"].includes(order.status)) throw new CheckoutAlreadySentError(order);
        const open = await openPaymentForOrder(transaction, orderId);
        if (open) return open;
        // Asked again under the lock: a tap may have joined since.
        const asking = await anotherTapIsAsking(transaction, orderId);
        if (asking && !last) return undefined;
        if (asking || order.status === "payment_pending") throw new CheckoutWithoutPaymentError(order);
        await transitionOrderStatus(transaction, orderId, "cancelled", { actorType: "system", actorId: `checkout:${buyerId}` });
        return "cancelled" as const;
      });
      if (payment === "cancelled") throw failure;
      if (payment) return payment;
    }
    await new Promise((resolve) => setTimeout(resolve, pause));
  }
}

function whatsappProviderForEnv(env: RuntimeEnv, injected?: WhatsAppProvider): WhatsAppProvider {
  return providerForWebSideEffect(env, injected, () => env.MOCK_WHATSAPP_PROVIDER ? mockWhatsAppProvider : createMetaWhatsAppProviderFromEnv(env), "WhatsApp");
}

function notificationWhatsAppProvider(
  db: AppDatabase,
  env: RuntimeEnv,
  sourceEventId: string,
  aggregateId: string,
  injected?: WhatsAppProvider,
): WhatsAppProvider {
  const provider = whatsappProviderForEnv(env, injected);
  return env.WHATSAPP_DELIVERY_MODE === "outbox"
    ? createOutboxWhatsAppProvider(db, provider, { sourceEventId, aggregateId, traceId: `web:${sourceEventId}` })
    : provider;
}

// Serialize the check and enqueue for this normalized number. Never hold a lock across a direct provider send.
function withSignInQueue<T>(db: AppDatabase, env: RuntimeEnv, phone: string, issue: (tx: AppDatabase, guard: boolean) => Promise<T>) {
  if (env.APP_ENV !== "staging" || !env.STAGING_OPEN_ACCESS_ENABLED || env.WHATSAPP_DELIVERY_MODE !== "outbox") return issue(db, false);
  return db.transaction(tx => tx.withAdvisoryLock(`sign-in-link:${phone}`, () => issue(tx, true)));
}

/** The claim page answers the same way either way, so this never shows whether a phone has an account. */
async function signInLinkCanBeSent(db: AppDatabase, phoneNumber: string, request?: WebRequestContext): Promise<boolean> {
  return await request?.canQueueSignInLink?.(db, phoneNumber) ?? true;
}

/**
 * Whether a recent sign-in link with the same destination is queued or already sent. A failed or cancelled send does
 * not count, so asking again after fixing the cause still works. Links already issued stay usable.
 */
async function signInLinkOnItsWay(db: AppDatabase, source: string, challengeIds: string[], destination: string): Promise<boolean> {
  for (const id of challengeIds) {
    const command = await db.queryOne<{ canonical_payload_json: string }>(
      "SELECT canonical_payload_json FROM outbox_commands WHERE idempotency_key = $1 AND status NOT IN ('dead_letter', 'cancelled')",
      [`${source}:${id}:whatsapp_response:0`]);
    if (!command) continue;
    const link = new URL((JSON.parse(command.canonical_payload_json) as { message: { interactive: { url: string } } }).message.interactive.url);
    link.searchParams.delete("token");
    if (link.searchParams.toString() === destination) return true;
  }
  return false;
}

function parseSellerClaimForm(rawBody: string): { phoneNumber: string } {
  const form = new URLSearchParams(rawBody);
  return {
    phoneNumber: requiredPhone(form.get("phoneNumber") ?? undefined),
  };
}

function isUnlinkedClaimError(error: unknown): boolean {
  return error instanceof Error && /^No (?:seller merchant|admin user|creator profile) is linked to that WhatsApp phone\.$/.test(error.message);
}

function parseBuyerOrderClaimForm(rawBody: string): { phoneNumber: string } {
  const form = new URLSearchParams(rawBody);
  return {
    phoneNumber: requiredPhone(form.get("phoneNumber") ?? undefined),
  };
}

function parsePaymentReceiptForm(rawBody: WebRequestBody, contentType: string | undefined): { receiptFile: IncomingUploadFile } {
  const form = parseIncomingForm(rawBody, contentType);
  return {
    receiptFile: requiredFormFile(form, "receiptFile", "Receipt file"),
  };
}

function parseReviewForm(rawBody: string): ReviewInput {
  const form = new URLSearchParams(rawBody);
  const rating = Number(form.get("rating") ?? "");

  return {
    rating,
    comment: optionalText(form.get("comment") ?? undefined),
  };
}

async function sendBuyerOrderMagicLink(db: AppDatabase, env: RuntimeEnv, phoneNumber: string, orderNumber: string, verifyPath: string, challengeId: string, injected?: WhatsAppProvider): Promise<void> {
  const link = new URL(verifyPath, applicationUrl(env)).toString();

  await sendWhatsAppMessage(db, {
    toPhoneNumber: phoneNumber,
    ...whatsAppCta(buyerOrderSignInCta(orderNumber).body, buyerOrderSignInCta(orderNumber).buttonText, link),
    provider: notificationWhatsAppProvider(db, env, `buyer-order-challenge:${challengeId}`, orderNumber, injected),
  });
}

async function sendReturnCaseReceipt(
  db: AppDatabase,
  env: RuntimeEnv,
  phoneNumber: string,
  order: OrderRecord,
  returnCase: ReturnCaseRecord,
  injected?: WhatsAppProvider,
): Promise<void> {
  const nextUpdateAt = new Date(Date.parse(returnCase.createdAt) + 48 * 60 * 60 * 1_000);
  const nextUpdate = nextUpdateAt.toLocaleString("en-NG", {
    timeZone: "Africa/Lagos",
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "numeric",
    minute: "2-digit",
  });
  const body = `Your case ${returnCaseReference(returnCase)} is open.\nStatus: Open\nOwner: Neo trust support\nNext update: by ${nextUpdate}.`;
  const url = new URL(orderDisputePath(order), applicationUrl(env)).toString();
  await sendWhatsAppMessage(db, {
    toPhoneNumber: phoneNumber,
    ...whatsAppCta(body, "View case", url),
    provider: notificationWhatsAppProvider(db, env, `return-case-opened:${returnCase.id}`, returnCase.id, injected),
  });
}

async function sendSellerMagicLink(db: AppDatabase, env: RuntimeEnv, phoneNumber: string, verifyPath: string, challengeId: string, injected?: WhatsAppProvider): Promise<void> {
  const link = new URL(verifyPath, applicationUrl(env)).toString();
  await sendWhatsAppMessage(db, {
    toPhoneNumber: phoneNumber,
    ...whatsAppCta(SELLER_SIGN_IN_CTA.body, SELLER_SIGN_IN_CTA.buttonText, link),
    provider: notificationWhatsAppProvider(db, env, `seller-challenge:${challengeId}`, phoneNumber, injected),
  });
}

async function sendCreatorMagicLink(db: AppDatabase, env: RuntimeEnv, phoneNumber: string, verifyPath: string, challengeId: string, injected?: WhatsAppProvider): Promise<void> {
  const link = new URL(verifyPath, applicationUrl(env)).toString();
  await sendWhatsAppMessage(db, {
    toPhoneNumber: phoneNumber,
    ...whatsAppCta(CREATOR_SIGN_IN_CTA.body, CREATOR_SIGN_IN_CTA.buttonText, link),
    provider: notificationWhatsAppProvider(db, env, `creator-challenge:${challengeId}`, phoneNumber, injected),
  });
}

function parseAdminClaimForm(rawBody: string): { phoneNumber: string } {
  const form = new URLSearchParams(rawBody);
  return {
    phoneNumber: requiredPhone(form.get("phoneNumber") ?? undefined),
  };
}

async function submitAdminVerificationDecision(db: AppDatabase, env: RuntimeEnv, session: AdminSessionContext, rawBody: string, injected?: WhatsAppProvider): Promise<void> {
  const form = parseAdminVerificationForm(rawBody);
  const merchant = await applyMerchantVerificationDecision(db, {
    actor: { actorType: "admin", actorId: session.user.id },
    decision: form.decision,
    merchantId: form.merchantId,
    note: form.note,
  });

  await sendWhatsAppMessage(db, {
    toPhoneNumber: merchant.whatsappNumber,
    ...sellerWhatsAppActions(merchantVerificationNotificationBody(merchant, form.decision, form.note)),
    provider: notificationWhatsAppProvider(db, env, `merchant-verification:${merchant.id}:${merchant.verificationStatus}`, merchant.id, injected),
  });
}

async function submitAdminPaymentReconciliation(db: AppDatabase, session: AdminSessionContext, rawBody: string): Promise<void> {
  const form = parseAdminPaymentReconciliationForm(rawBody);

  if (form.decision === "confirm_receipt" || form.decision === "reject_receipt") {
    await reviewPaymentReceipt(db, {
      actor: { actorType: "admin", actorId: session.user.id },
      decision: form.decision === "confirm_receipt" ? "confirm" : "reject",
      receiptId: form.receiptId,
      reason: form.reason,
    });
    return;
  }

  await reconcilePaymentManually(db, {
    actor: { actorType: "admin", actorId: session.user.id },
    decision: form.decision,
    paymentId: required(form.paymentId, "Payment"),
    reason: form.reason,
  });
}

async function submitAdminPrivacyReview(
  db: AppDatabase,
  env: RuntimeEnv,
  session: AdminSessionContext,
  rawBody: string,
  uploadStorage?: UploadStorage,
): Promise<void> {
  const form = new URLSearchParams(rawBody);
  const status = form.get("status");
  if (status !== "in_review" && status !== "completed" && status !== "rejected") throw new Error("Choose a valid privacy review status.");

  await reviewPrivacyRequest(db, {
    actor: { actorType: "admin", actorId: session.user.id },
    requestId: required(form.get("requestId") ?? undefined, "Privacy request"),
    status,
    notes: required(form.get("notes") ?? undefined, "Review notes"),
    executionEnabled: env.PRIVACY_FULFILMENT_EXECUTION_ENABLED === true,
    uploadStorage: env.PRIVACY_FULFILMENT_EXECUTION_ENABLED === true
      ? (uploadStorage ?? (isRemoteDeployedEnv(env) ? undefined : createUploadStorageFromEnv(env)))
      : undefined,
  });
}

async function submitAdminSupportAction(db: AppDatabase, session: AdminSessionContext, rawBody: string): Promise<void> {
  const form = new URLSearchParams(rawBody);
  const supportCaseId = required(form.get("supportCaseId") ?? undefined, "Support case");
  const intent = form.get("intent");
  const actor = { actorType: "admin" as const, actorId: session.user.id };
  if (intent === "assign") {
    await assignSupportCase(db, { supportCaseId, adminUserId: session.user.id, actor });
    return;
  }
  if (intent === "resume") {
    await resumeSupportCase(db, {
      supportCaseId,
      adminUserId: session.user.id,
      actor,
      notes: required(form.get("notes") ?? undefined, "Resolution notes"),
    });
    return;
  }
  throw new Error("Choose a supported case action.");
}

async function submitAdminDisputeDecision(db: AppDatabase, env: RuntimeEnv, session: AdminSessionContext, rawBody: string, injected?: WhatsAppProvider): Promise<void> {
  const form = parseAdminDisputeForm(rawBody);
  const returnCase = await resolveReturnCase(db, {
    actor: { actorType: "admin", actorId: session.user.id },
    merchantResponse: form.merchantResponse,
    nextStatus: form.status,
    resolution: form.resolution,
    returnCaseId: form.returnCaseId,
  });
  const order = await getOrder(db, returnCase.orderId);
  const buyer = await getUser(db, returnCase.buyerId);
  const merchant = await getMerchant(db, returnCase.merchantId);
  const body = adminDisputeNotificationBody(returnCase, order, merchant);
  const provider = notificationWhatsAppProvider(db, env, `dispute:${returnCase.id}:${returnCase.status}`, returnCase.id, injected);

  await sendWhatsAppMessage(db, {
    toPhoneNumber: buyer.phoneNumber,
    ...buyerWhatsAppActions(body),
    provider,
  });
  await sendWhatsAppMessage(db, {
    toPhoneNumber: merchant.whatsappNumber,
    ...sellerWhatsAppActions(body),
    provider,
  });
}

function parseAdminVerificationForm(rawBody: string): { decision: MerchantVerificationDecision; merchantId: string; note?: string } {
  const form = new URLSearchParams(rawBody);
  const decision = form.get("decision");

  if (decision !== "approve" && decision !== "reject" && decision !== "suspend") {
    throw new Error("Choose approve, reject, or suspend.");
  }

  return {
    decision,
    merchantId: required(form.get("merchantId") ?? undefined, "Merchant"),
    note: optionalText(form.get("note") ?? undefined),
  };
}

function parseAdminPaymentReconciliationForm(rawBody: string):
  | { decision: ManualPaymentReconciliationDecision; paymentId: string; reason: string; receiptId?: never }
  | { decision: "confirm_receipt" | "reject_receipt"; paymentId?: never; reason: string; receiptId: string } {
  const form = new URLSearchParams(rawBody);
  const decision = form.get("decision");

  if (decision === "confirm_receipt" || decision === "reject_receipt") {
    return {
      decision,
      receiptId: required(form.get("receiptId") ?? undefined, "Receipt"),
      reason: required(form.get("reason") ?? undefined, "Receipt review reason"),
    };
  }

  if (decision !== "confirm" && decision !== "fail") {
    throw new Error("Choose confirm, reject, or fail.");
  }

  return {
    decision,
    paymentId: required(form.get("paymentId") ?? undefined, "Payment"),
    reason: required(form.get("reason") ?? undefined, "Reconciliation reason"),
  };
}

function parseAdminDisputeForm(rawBody: string): { merchantResponse?: string; resolution: string; returnCaseId: string; status: DisputeStatus } {
  const form = new URLSearchParams(rawBody);
  const status = required(form.get("status") ?? undefined, "Case status");

  if (!isDisputeStatus(status)) {
    throw new Error("Choose a valid case status.");
  }

  if (!["evidence_requested", "merchant_response_requested", "approved", "rejected", "replacement_pending", "escalated"].includes(status)) {
    throw new Error("Choose a supported dispute action.");
  }

  return {
    merchantResponse: optionalText(form.get("merchantResponse") ?? undefined),
    resolution: required(form.get("resolution") ?? undefined, "Resolution"),
    returnCaseId: required(form.get("returnCaseId") ?? undefined, "Return case"),
    status,
  };
}

async function sendAdminStepUpLink(db: AppDatabase, env: RuntimeEnv, phoneNumber: string, verifyPath: string, challengeId: string, injected?: WhatsAppProvider): Promise<void> {
  const link = new URL(verifyPath, applicationUrl(env)).toString();
  await sendWhatsAppMessage(db, {
    toPhoneNumber: phoneNumber,
    ...whatsAppCta(ADMIN_STEP_UP_CTA.body, ADMIN_STEP_UP_CTA.buttonText, link),
    provider: notificationWhatsAppProvider(db, env, `admin-challenge:${challengeId}`, phoneNumber, injected),
  });
}

function whatsAppCta(body: string, buttonText: string, url: string) {
  return {
    messageType: "interactive" as const,
    body,
    interactive: { type: "cta_url" as const, body, buttonText, url },
  };
}

function buyerWhatsAppActions(body: string) {
  return {
    messageType: "interactive" as const,
    body,
    interactive: {
      type: "button" as const,
      body,
      buttons: [
        { id: "Shop products", title: "Shop products" },
        { id: "Track order", title: "Track order" },
      ],
    },
  };
}

function sellerWhatsAppActions(body: string) {
  return {
    messageType: "interactive" as const,
    body,
    interactive: {
      type: "button" as const,
      body,
      buttons: [
        { id: "View orders", title: "View orders" },
        { id: "Add product", title: "Add product" },
      ],
    },
  };
}

function parseCustomerSegment(value: string | null): SellerCustomerSegment | undefined {
  return value === "unpaid" || value === "repeat" || value === "inactive" ? value : undefined;
}

function parseFollowUpTemplate(value: string | null): SellerFollowUpTemplate {
  if (value === "payment_reminder" || value === "thank_you" || value === "fresh_stock") {
    return value;
  }

  throw new Error("Choose a supported follow-up template.");
}

function followUpPreview(page: SellerCustomersPage, customer: SellerCustomerRecord): string {
  const template: SellerFollowUpTemplate = customer.unpaidOrders > 0 ? "payment_reminder" : customer.segments.includes("repeat") ? "thank_you" : "fresh_stock";
  return `Draft: ${followUpBody(page, customer, template)}`;
}

function followUpBody(page: SellerCustomersPage, customer: SellerCustomerRecord, template: SellerFollowUpTemplate): string {
  return sellerFollowUpBody(page.merchant, customer, template);
}

function customerSegmentLabel(segment: SellerCustomerSegment): string {
  return segment === "unpaid" ? "Unpaid" : segment === "repeat" ? "Repeat" : "Inactive";
}

function adminSection(title: string, cards: string[], empty: string, more = ""): string {
  return `
    <section class="seller-panel">
      <div class="section-head">
        <div>
          <h2>${escapeHtml(title)}</h2>
          <p>${cards.length} shown</p>
        </div>
      </div>
      <div class="seller-order-list">${cards.length ? cards.join("") : `<p class="empty">${escapeHtml(empty)}</p>`}</div>
      ${more}
    </section>
  `;
}

export function renderAdminConversationQualityPage(page: ConversationQualityDashboard, session: AdminSessionContext): string {
  const signalCards = Object.entries(page.signals).map(([signal, count]) => sellerMetric(titleCase(signal.replaceAll("_", " ")), String(count))).join("");
  const alertCards = page.alerts.map((alert) => `
    <article class="seller-order-card">
      <div class="section-head"><div><h3>${escapeHtml(titleCase(alert.signal.replaceAll("_", " ")))}</h3><p>${escapeHtml(titleCase(alert.severity))} · ${escapeHtml(titleCase(alert.status))}</p></div><span class="order-status">${alert.observed} / ${alert.threshold}</span></div>
      <p>Last triggered ${escapeHtml(formatDateTime(alert.lastTriggeredAt))}${alert.resolvedAt ? ` · resolved ${escapeHtml(formatDateTime(alert.resolvedAt))}` : ""}.</p>
    </article>`).join("");
  const layerCards = page.failureLayers.map((cluster) => `
    <article class="seller-order-card"><div class="section-head"><div><h3>${escapeHtml(titleCase(cluster.firstFailureLayer.replaceAll("_", " ")))}</h3><p>${cluster.approvedCount} approved · ${cluster.regressionIntakeCount} added to regression tests</p></div><span class="order-status">${cluster.count}</span></div></article>`).join("");
  return adminPage({ title: "Conversation quality", viewer: session, active: "conversation-quality", body: `
        <div class="seller-topline">
          <div><h1>Conversation quality</h1><p class="lede">Problems detected in the last ${page.windowHours} hours.</p></div>
        </div>
        <section class="seller-metrics" aria-label="Conversation quality signals">${signalCards}</section>
        <section class="seller-metrics" aria-label="Conversation grading totals">
          ${sellerMetric("Grading queued", String(page.grading.queued))}
          ${sellerMetric("Grading failed", String(page.grading.failed))}
          ${sellerMetric("Grading reviewed", String(page.grading.reviewed))}
          ${sellerMetric("Approved regressions", String(page.grading.approvedRegressionIntake))}
        </section>
        <section class="seller-panel"><div class="section-head"><div><h2>Alerts</h2><p>One entry per alert.</p></div></div><div class="seller-order-list">${alertCards || `<p class="empty">No conversation quality alerts have been recorded.</p>`}</div></section>
        <section class="seller-panel"><div class="section-head"><div><h2>Where problems first appeared</h2><p>From reviewed gradings.</p></div></div><div class="seller-order-list">${layerCards || `<p class="empty">No graded failures have been clustered.</p>`}</div></section>
  ` });
}

export function renderAdminConversationTracePage(
  page: { chatSessionId: string; trace?: ConversationShadowTrace },
  session: AdminSessionContext,
): string {
  const trace = page.trace;
  const traceSections = trace ? [
    ["Session", trace.session],
    ["Integrity", trace.integrityIssues.length ? trace.integrityIssues : [{ status: "ok" }]],
    ["Goals", trace.goals],
    ["Constraints", trace.constraints],
    ["Outcomes", trace.outcomes],
    ["References", trace.references],
    ["Response compositions", trace.responseCompositions],
    ["Redacted transcript", trace.messages],
  ].map(([title, value]) => `
    <section class="seller-panel">
      <div class="section-head"><div><h2>${escapeHtml(String(title))}</h2></div></div>
      ${Array.isArray(value) && !value.length ? `<p class="muted">None recorded.</p>` : `${title === "Redacted transcript" ? `<ol class="message-list">${trace.messages.map((message) => `<li><strong>${message.direction === "inbound" ? "Customer" : "Neo"}</strong><p>${escapeHtml(message.body ?? "No text")}</p></li>`).join("")}</ol>` : ""}
      <details><summary>Record details</summary><pre>${escapeHtml(JSON.stringify(value, null, 2))}</pre></details>`}
    </section>
  `).join("") : page.chatSessionId
    ? `<p class="empty">No conversation exists for that exact session ID.</p>`
    : `<p class="empty">Enter a conversation's exact session ID to see its redacted history.</p>`;
  return adminPage({ title: "Conversation history", viewer: session, active: "conversation-traces", body: `
        <div class="seller-topline">
          <div><h1>Conversation history</h1><p class="lede">One conversation's goals, constraints and outcomes. Phone numbers, email addresses, account numbers and codes are removed; the rest of each message is shown as written.</p></div>
        </div>
        <form class="seller-panel catalogue-form" method="get" action="/admin/conversation-traces">
          <label>Exact session ID <input name="sessionId" value="${escapeAttr(page.chatSessionId)}" autocomplete="off"></label>
          <button class="primary" type="submit">Show history</button>
        </form>
        ${traceSections}
  ` });
}

/** Settlement text is stored with minor units; staff read it as money. */
function formatLedgerText(text: string, currency: string): string {
  return text.replace(/\b(opening|movements|closing|provider equation(?: difference)?) (-?\d+)\b/g, (_, label: string, amount: string) => `${label} ${formatPrice(Number(amount), currency)}`);
}

function renderAdminFinancialReconciliationPage(
  page: {
    periods: FinancialReconciliationPeriod[];
    cases: FinancialReconciliationCase[];
    events: FinancialReconciliationCaseEvent[];
    alerts: Array<Record<string, unknown>>;
  },
  session: AdminSessionContext,
  error?: string,
  csrfToken?: string,
): string {
  const eventsFor = (caseId: string) => page.events.filter((event) => event.caseId === caseId).slice(0, 8);
  const balancedRecoveryPeriods = (item: FinancialReconciliationCase) => page.periods.filter((period) => period.status === "balanced"
    && period.environment === item.environment && period.provider === item.provider && period.currency === item.currency);
  const cases = page.cases.length ? page.cases.map((item) => {
    const history = eventsFor(item.id);
    const recovery = balancedRecoveryPeriods(item);
    const action = item.status === "open"
      ? `<form class="checkout-form" method="post" action="/admin/financial-reconciliation">${csrfInput(csrfToken)}<input type="hidden" name="action" value="acknowledge"><input type="hidden" name="caseId" value="${escapeAttr(item.id)}"><label>Investigation acknowledgement <textarea name="note" rows="3" required placeholder="Evidence being reviewed, owner, and next check"></textarea></label><button class="primary" type="submit">Acknowledge and own</button></form>`
      : item.status === "acknowledged" && item.ownerAdminId !== session.user.id && session.role !== "super_admin"
        ? `<p class="muted">Only the assigned owner or a super admin can resolve this case.</p>`
        : item.status === "acknowledged"
        ? `<form class="checkout-form" method="post" action="/admin/financial-reconciliation">${csrfInput(csrfToken)}<input type="hidden" name="action" value="resolve"><input type="hidden" name="caseId" value="${escapeAttr(item.id)}"><label>Balanced recovery period <select name="recoveryPeriodId" required><option value="">Choose reviewed evidence</option>${recovery.map((period) => `<option value="${escapeAttr(period.id)}">${escapeHtml(period.providerReference)} · ${escapeHtml(formatDateTime(period.periodEnd))}</option>`).join("")}</select></label><label>Resolution and recovery evidence <textarea name="note" rows="3" required placeholder="Root cause, correction, balanced period, and safe re-enable decision"></textarea></label><button class="primary" type="submit">Resolve with evidence</button></form>`
        : `<p class="muted">Resolved with period ${escapeHtml(item.recoveryPeriodId ?? "not recorded")} at ${escapeHtml(formatDateTime(item.resolvedAt ?? item.updatedAt))}.</p>`;
    return `<article class="seller-panel"><div class="section-head"><div><h2>${escapeHtml(titleCase(item.severity))} · ${escapeHtml(titleCase(item.provider))} ${escapeHtml(item.currency)}</h2><p>Case ${escapeHtml(item.id)} · ${item.occurrenceCount} ${item.occurrenceCount === 1 ? "occurrence" : "occurrences"}</p></div><span class="order-status">${escapeHtml(titleCase(item.status))}</span></div><p>${escapeHtml(formatLedgerText(item.summary, item.currency))}</p><p class="muted">Owner ${escapeHtml(item.ownerAdminId)} · latest period ${escapeHtml(item.latestPeriodId)}</p>${history.length ? `<details><summary>Case history</summary>${history.map((event) => `<p><strong>${escapeHtml(titleCase(event.eventType))}</strong> — ${escapeHtml(event.note)} <span class="muted">${escapeHtml(formatDateTime(event.createdAt))}</span></p>`).join("")}</details>` : ""}${action}</article>`;
  }).join("") : `<p class="empty">No financial reconciliation cases have been recorded.</p>`;
  const periods = page.periods.length ? page.periods.map((period) => `<tr><td>${escapeHtml(titleCase(period.provider))}</td><td>${escapeHtml(period.currency)}</td><td>${escapeHtml(formatDateTime(period.periodEnd))}</td><td>${escapeHtml(titleCase(period.status))}</td><td>opening ${formatPrice(period.openingDifference, period.currency)} · movement ${formatPrice(period.movementDifference, period.currency)} · closing ${formatPrice(period.closingDifference, period.currency)}</td><td>${escapeHtml(period.providerReference)}</td></tr>`).join("") : `<tr><td colspan="6">No reconciliation periods have been recorded.</td></tr>`;
  return adminPage({ title: "Settlement checks", viewer: session, active: "financial-reconciliation", body: `
    <div class="seller-topline"><div><h1>Settlement checks</h1><p class="lede">Payment provider records compared with Neo's ledger. An unresolved critical case blocks payouts.</p></div></div>
    ${error ? `<p class="form-error" role="alert">${escapeHtml(error)}</p>` : ""}
    <section class="seller-metrics" aria-label="Financial reconciliation totals"><article><span>Open alerts</span><strong>${page.alerts.length}</strong></article><article><span>Divergent periods</span><strong>${page.periods.filter((period) => period.status === "divergent").length}</strong></article><article><span>Unresolved cases</span><strong>${page.cases.filter((item) => item.status !== "resolved").length}</strong></article></section>
    <section class="seller-order-list"><h2>Cases</h2>${cases}</section>
    <section class="seller-panel"><h2>Settlement periods</h2><div class="table-wrap" tabindex="0" role="region" aria-label="Settlement periods"><table><thead><tr><th>Provider</th><th>Currency</th><th>Period end</th><th>Status</th><th>Differences</th><th>Evidence</th></tr></thead><tbody>${periods}</tbody></table></div></section>
  ` });
}

function renderAdminPayoutExecutionPage(
  page: Awaited<ReturnType<typeof payoutReconciliationOperationsPage>>,
  session: AdminSessionContext,
  error?: string,
  csrfToken?: string,
): string {
  const evidenceFor = (attemptId: string) => page.evidence.filter((item) => item.attemptId === attemptId).slice(0, 8);
  // Panels fade in over a scroll distance that grows with their height, so the first rows of a long waiting list would stay faint.
  return adminPage({ title: "Payout transfers", viewer: session, active: "payout-execution", body: `
    <div class="seller-topline"><div><h1>Payout transfers</h1><p class="lede">Check what the provider did with each transfer and record the outcome. Nothing here sends money.</p></div></div>
    ${error ? `<p class="form-error" role="alert">${escapeHtml(error)}</p>` : ""}
    <section class="seller-panel"><div class="section-head"><div><h2>Provider balance</h2><p>Last recorded checks. They do not release payouts.</p></div><form method="post" action="/admin/payout-execution">${csrfInput(csrfToken)}<input type="hidden" name="action" value="refresh_balance"><button class="secondary" type="submit">Check balance</button></form></div>${page.balances.length ? page.balances.map((balance) => `<p>${escapeHtml(balance.provider)} · ${formatPrice(balance.available, balance.currency)} available · ${formatPrice(balance.pending, balance.currency)} pending · observed ${escapeHtml(formatDateTime(balance.observedAt))}</p>`).join("") : `<p class="empty">No provider balance has been observed.</p>`}</section>
    ${page.waiting.length ? `<section class="seller-panel" style="animation: none"><h2>Payouts still waiting to be sent</h2><p>These were queued more than 15 minutes ago and no provider call is recorded. Check that the worker is running and that no database session is holding a lock.</p>${page.waiting.map((attempt) => `<p><strong>${escapeHtml(titleCase(attempt.ownerType))} · ${formatPrice(attempt.amount, attempt.currency)}</strong> · payout ${escapeHtml(attempt.payoutId)} · queued ${escapeHtml(formatDateTime(attempt.createdAt))}</p>`).join("")}</section>` : ""}
    ${page.stopped.length ? `<section class="seller-panel"><h2>Stopped payouts</h2><p>Allowing a new attempt does not send money. The payout returns to the normal checks, and its owner must confirm it again.</p>${page.stopped.map(({ payout, canReopen }) => `<article><h3>${escapeHtml(titleCase(payout.recipientType))} · payout ${escapeHtml(payout.id)} · ${escapeHtml(titleCase(payout.status))}</h3><p>${escapeHtml(payout.reason ?? "No reason recorded.")}</p>${canReopen ? `<form class="checkout-form" method="post" action="/admin/payout-execution">${csrfInput(csrfToken)}<input type="hidden" name="payoutId" value="${escapeAttr(payout.id)}"><label>Reason for a new attempt <textarea name="note" rows="2" required></textarea></label><button class="secondary" name="action" value="reopen" type="submit">Allow a new attempt</button></form>` : `<p class="muted">The provider may have received this transfer, so it cannot be sent again. Resolve it with provider evidence below.</p>`}</article>`).join("")}</section>` : ""}
    ${page.attempts.length ? page.attempts.map((attempt) => `<article class="seller-panel"><div class="section-head"><div><h2>${escapeHtml(titleCase(attempt.ownerType))} · ${formatPrice(attempt.amount, attempt.currency)}</h2><p>Attempt ${escapeHtml(attempt.id)} · payout ${escapeHtml(attempt.payoutId)}</p></div><span class="order-status">${escapeHtml(titleCase(attempt.status))}</span></div><p class="muted">Provider ${escapeHtml(attempt.provider)} · reference ${escapeHtml(attempt.providerReference ?? "not recorded")} · notification ${escapeHtml(titleCase(attempt.notificationStatus))}</p>${attempt.failureReason ? `<p>${escapeHtml(attempt.failureReason)}</p>` : ""}
      ${evidenceFor(attempt.id).length ? `<h3>Evidence history</h3>${evidenceFor(attempt.id).map((item) => `<p><strong>${escapeHtml(titleCase(item.evidenceType))} · ${escapeHtml(titleCase(item.providerStatus))}</strong> — ${escapeHtml(item.note)} <span class="muted">${escapeHtml(formatDateTime(item.occurredAt))} · ${escapeHtml(titleCase(item.outcome))}</span></p>`).join("")}` : `<p class="muted">No reconciliation evidence recorded.</p>`}
      ${["queued", "processing", "reconciling", "failed"].includes(attempt.status) ? `<form class="checkout-form" method="post" action="/admin/payout-execution">${csrfInput(csrfToken)}<input type="hidden" name="attemptId" value="${escapeAttr(attempt.id)}"><label>Evidence and decision notes <textarea name="note" rows="3" required placeholder="Provider status, reference, timestamps, and reason"></textarea></label><label>Provider reference <input name="providerReference" value="${escapeAttr(attempt.providerReference ?? "")}" placeholder="Required unless super-admin exception"></label>${session.role === "super_admin" && attempt.status !== "queued" ? `<label class="consent"><input type="checkbox" name="manualException" value="true"> Record as paid without a provider reference (super admin, audited)</label>` : ""}<div class="actions"><button class="secondary" name="action" value="poll" type="submit">Check transfer status</button>${attempt.status === "queued" ? "" : `<button class="primary" name="action" value="resolve_paid" type="submit">Record as paid</button>`}<button class="secondary" name="action" value="resolve_failed" type="submit">Record as failed</button></div></form>` : ""}</article>`).join("") : `<p class="empty">No payout transfer attempts have been created.</p>`}
    ${page.evidence.some((item) => !item.attemptId) ? `<section class="seller-panel"><h2>Unmatched provider events</h2>${page.evidence.filter((item) => !item.attemptId).map((item) => `<p>${escapeHtml(item.provider)} · ${escapeHtml(item.providerEventId ?? "unknown event")} · ${escapeHtml(item.note)}</p>`).join("")}</section>` : ""}
  ` });
}

/** Staff end these alerts: the notice about a second charge, a question which charge it is about, and an amount that Neo could not count. */
function chargedTwiceForm(alert: Record<string, unknown>, csrfToken?: string): string {
  const facts = alert.facts as AlertFacts | undefined;
  if (facts && (facts.isQuestion || facts.left)) return alertChoicesForm(alert, facts, csrfToken);
  const label = alert.alert_type === "payment_charged_twice" ? "Close this alert" : alert.alert_type === "payment_adjustment_conflict" ? "I checked it with the provider, close this alert" : undefined;
  if (!label) return "";
  // Alerts from earlier versions do not name the payment in their text.
  const about = alert.alert_type !== "payment_adjustment_conflict" ? "" : `<p class="muted">Payment ${escapeHtml(String(alert.entity_id).split(":")[0]!)}. Closing says only that a person checked this with the provider. It counts no money, changes no balance and sends no payout. Neo's normal checks then decide again if the payout can be asked for, so something else can still hold it. If the payout is listed under Stopped payouts on the <a href="/admin/payout-execution">Payout execution</a> page, allow a new attempt there too.</p>`;
  return `${about}<form class="checkout-form" method="post" action="/admin/payment-adjustments">${csrfInput(csrfToken)}<input type="hidden" name="action" value="decide"><input type="hidden" name="alertId" value="${escapeAttr(String(alert.id))}">${facts ? `<input type="hidden" name="left" value="${facts.left}">` : ""}
    <label>What the provider showed <textarea name="note" rows="2" required></textarea></label>
    <div class="actions"><button class="secondary" type="submit" name="decision" value="close">${label}</button></div></form>`;
}

/** Each button stands under the line that must be true for it. The form sends back the amount that it showed. */
function alertChoicesForm(alert: Record<string, unknown>, facts: AlertFacts, csrfToken?: string): string {
  const { event, left, seller, isExtra, isQuestion, isTooMuch, isRepeated } = facts;
  const money = (amount: number) => `${event.currency} ${(amount / 100).toFixed(2)}`;
  const isRefund = event.adjustmentType === "refund", isResult = ["lost", "succeeded"].includes(event.status);
  const what = isRefund ? "refund" : "loss", taken = `${isRefund ? "the buyer got" : "the bank took"} money that Neo has not counted yet`;
  const count = !isResult ? "Neo counts nothing yet. It holds the seller's payout until the chargeback ends."
    : isRepeated ? "Neo counts nothing more, because it already counted this loss in the same case."
    : !left ? "Nothing is left of this payment, so Neo counts nothing. You then get a new alert to close."
    : `Neo counts a ${what} of ${money(isTooMuch ? left : event.amount)}${isTooMuch ? ", which is all that is left" : ""}. ${isExtra ? "The seller's order and payout do not change."
      : isTooMuch ? `The seller gets nothing of it (their share is ${money(seller)}).` : "The seller's part gets smaller."} No button can undo this.`;
  const rest = isExtra ? `${money(left)} stays held for the buyer.` : `Neo's normal checks decide if the seller can get what is left for them (${money(seller)}).`;
  const choices: Array<[value: string, label: string, when: string, effect: string]> = [];
  if (event.status !== "failed") choices.push(["count", !isTooMuch || !left ? isQuestion ? "Count it against the order" : "The buyer got it: count it" : isRefund ? "The buyer got it: count what is left" : "The bank took it: count what is left",
    isQuestion ? `It is about the order's own charge${isResult ? `, and ${taken}` : ""}.` : `${taken[0]!.toUpperCase()}${taken.slice(1)}.`, count]);
  choices.push(["close", "The provider took nothing more", isRefund ? "The buyer got nothing, or Neo already counted this refund." : "The bank took nothing, the chargeback was won, or Neo already counted it.",
    `Neo counts nothing${isRefund ? "" : ", and this chargeback ends"}. ${rest}`]);
  if (isQuestion) choices.push(["leave", "Leave the order as it is", "It is about the second charge.",
    `Neo counts nothing against the order, also when more news about this ${isRefund ? "refund" : "chargeback"} comes. ${rest} Never choose this for another reason: Neo could then pay out money that is gone.`]);
  const intro = [`Payment ${String(alert.entity_id).split(":")[0]!}.`, isQuestion && facts.ownTransaction && `The order's own charge is transaction ${facts.ownTransaction}.`,
    `The provider reported ${isResult ? `a ${what}` : event.status === "failed" ? "a failed refund" : "an open chargeback"} of ${money(event.amount)}. ${isTooMuch ? "Only " : ""}${money(left)} of the payment is left.`,
    !String(alert.message).includes(facts.sameAmount ?? "") && facts.sameAmount].filter(Boolean).join(" ");
  return `<p class="muted">${escapeHtml(intro)}</p><p>Look this up at the provider and write what you saw. Then press the button under the one line that is true.</p>
    <form class="checkout-form" method="post" action="/admin/payment-adjustments">${csrfInput(csrfToken)}<input type="hidden" name="action" value="decide"><input type="hidden" name="alertId" value="${escapeAttr(String(alert.id))}"><input type="hidden" name="left" value="${left}">
    <label>What the provider showed <textarea name="note" rows="2" required></textarea></label>
    ${choices.map(([value, label, when, effect]) => `<p><strong>${escapeHtml(when)}</strong> ${escapeHtml(effect)}</p><button class="secondary" type="submit" name="decision" value="${value}">${label}</button>`).join("")}</form>
    <details><summary>What happens after that</summary><p class="muted">No button sends money. A refund that waits is sent only if there is still money for it. If the seller was already paid, what you count becomes their debt to Neo. If another alert about the same case is open, answer that one too. If the payout is listed under Stopped payouts on the <a href="/admin/payout-execution">Payout execution</a> page, allow a new attempt there.</p></details>`;
}

function renderAdminPaymentAdjustmentsPage(
  page: Awaited<ReturnType<typeof paymentAdjustmentOperationsPage>>,
  session: AdminSessionContext,
  error?: string,
  csrfToken?: string,
): string {
  return adminPage({ title: "Refunds and chargebacks", viewer: session, active: "payment-adjustments", body: `
    <div class="seller-topline"><div><h1>Refunds and chargebacks</h1><p class="lede">Queue approved refunds and follow refunds and chargebacks. Nothing is complete until the provider confirms it.</p></div></div>
    ${error ? `<p class="form-error" role="alert">${escapeHtml(error)}</p>` : ""}
    <section class="seller-panel"><h2>Queue an approved refund</h2><form class="checkout-form" method="post" action="/admin/payment-adjustments">${csrfInput(csrfToken)}
      <label>Payment ID <input name="paymentId" required></label><label>Refund reason <textarea name="reason" rows="3" required></textarea></label>
      <label>Refund amount in NGN <input name="amount" inputmode="decimal" placeholder="Leave blank for all remaining value"></label>
      <details><summary>Partial-refund owner allocation</summary><p class="muted">Required only for a partial refund. The four values must add exactly to the refund amount and cannot exceed the original allocation.</p>
        <label>Merchant NGN <input name="merchantAmount" inputmode="decimal"></label><label>Creator NGN <input name="creatorAmount" inputmode="decimal"></label>
        <label>Courier NGN <input name="courierAmount" inputmode="decimal"></label><label>Neo NGN <input name="neoAmount" inputmode="decimal"></label></details>
      <button class="primary" type="submit">Review refund</button></form></section>
    ${page.alerts.length ? `<section class="seller-panel"><h2>Open operations alerts</h2>${page.alerts.map((alert) => `<p><strong>${escapeHtml(titleCase(String(alert.severity)))} · ${escapeHtml(String(alert.alert_type))}</strong> — ${escapeHtml(formatLedgerText(String(alert.message), /\b[A-Z]{3}\b/.exec(String(alert.message))?.[0] ?? "NGN"))}</p>${chargedTwiceForm(alert, csrfToken)}`).join("")}</section>` : ""}
    ${page.negativeBalances.length ? `<section class="seller-panel"><h2>Outstanding recovery balances</h2>${page.negativeBalances.map((balance) => `<p><strong>${escapeHtml(titleCase(String(balance.owner_type)))}</strong> ${escapeHtml(String(balance.owner_id))} · ${formatPrice(Number(balance.amount), String(balance.currency))}</p>`).join("")}</section>` : ""}
    <section class="seller-panel"><h2>Adjustment attempts</h2>${page.attempts.length ? page.attempts.map((attempt) => `<article><div class="section-head"><div><h3>${formatPrice(attempt.amount, attempt.currency)} ${escapeHtml(titleCase(attempt.adjustmentType))}</h3><p>Payment ${escapeHtml(attempt.paymentId)} · order ${escapeHtml(attempt.orderId)}</p></div><span class="order-status">${escapeHtml(titleCase(attempt.status))}</span></div><p>${escapeHtml(attempt.reason)} · provider reference ${escapeHtml(attempt.providerReference ?? "awaiting provider")}</p>${attempt.failureReason ? `<p class="form-error">${escapeHtml(attempt.failureReason)}</p>` : ""}${attempt.status === "reconciling" && attempt.providerReference ? `<form class="checkout-form" method="post" action="/admin/payment-adjustments">${csrfInput(csrfToken)}<input type="hidden" name="action" value="poll"><input type="hidden" name="attemptId" value="${escapeAttr(attempt.id)}"><label>Provider polling note <textarea name="note" rows="2" required></textarea></label><p class="muted">Only checks the status; nothing is sent again.</p><button class="secondary" type="submit">Check refund status</button></form>` : ""}</article>`).join("") : `<p class="empty">No refund commands have been queued.</p>`}</section>
    <section class="seller-panel"><h2>Provider evidence</h2>${page.evidence.length ? page.evidence.map((evidence) => `<p><strong>${escapeHtml(titleCase(String(evidence.adjustment_type)))} · ${escapeHtml(titleCase(String(evidence.provider_status)))}</strong> — ${escapeHtml(String(evidence.note))} <span class="muted">${escapeHtml(titleCase(String(evidence.outcome)))} · ${escapeHtml(String(evidence.provider_case_reference ?? "no case reference"))}</span></p>`).join("") : `<p class="empty">No signed adjustment evidence has been processed.</p>`}</section>
    <section class="seller-panel"><h2>Funds set aside</h2>${page.reserves.length ? page.reserves.map((reserve) => `<p>${escapeHtml(String(reserve.provider_case_reference))} · ${escapeHtml(titleCase(String(reserve.owner_type)))} · ${formatPrice(Number(reserve.amount), String(reserve.currency))} · ${escapeHtml(titleCase(String(reserve.status)))}</p>`).join("") : `<p class="empty">No provider dispute or refund reserves are open.</p>`}</section>
  ` });
}

function renderAdminPayoutVerificationPage(
  items: Array<{ attempt: PayoutVerificationAttempt; recipient: PayoutRecipientRecord; eligibility: PayoutEligibilityRecord }>,
  session: AdminSessionContext,
  error?: string,
  csrfToken?: string,
): string {
  return adminPage({ title: "Payout accounts", viewer: session, active: "payout-verification", body: `
      <div class="seller-topline"><div><h1>Payout accounts</h1><p class="lede">Bank accounts waiting for review or being monitored. Approval does not send money.</p></div></div>
      ${error ? `<p class="form-error" role="alert">${escapeHtml(error)}</p>` : ""}
      ${items.length ? items.map((item) => `<article class="seller-panel seller-order-card"><div class="section-head"><div><h2>${escapeHtml(titleCase(item.attempt.ownerType))} account</h2><p>${escapeHtml(item.recipient.accountName)} · ${escapeHtml(item.recipient.bankName)} · ending ${escapeHtml(item.recipient.accountNumberLast4)}</p></div><span class="order-status">${escapeHtml(titleCase(item.eligibility.status))}</span></div><p class="muted">Provider ${escapeHtml(item.attempt.provider)} · reference ending ${escapeHtml(item.recipient.providerReferenceLast4)}</p>${item.eligibility.coolingUntil ? `<p>Waiting until ${escapeHtml(formatDateTime(item.eligibility.coolingUntil))}.</p>` : ""}<form class="checkout-form" method="post" action="/admin/payout-verification">${csrfInput(csrfToken)}<input type="hidden" name="attemptId" value="${escapeAttr(item.attempt.id)}"><input type="hidden" name="ownerType" value="${escapeAttr(item.attempt.ownerType)}"><input type="hidden" name="ownerId" value="${escapeAttr(item.attempt.ownerId)}"><label>Review notes <textarea name="notes" rows="3" required placeholder="Provider result, ownership, risk checks, and remediation"></textarea></label><div class="actions">${item.eligibility.status === "pending_review" ? `<button class="primary" type="submit" name="decision" value="approve">Approve</button><button class="secondary" type="submit" name="decision" value="reject">Reject</button>` : item.eligibility.status === "cooling" ? `${!item.eligibility.coolingUntil || Date.parse(item.eligibility.coolingUntil) <= Date.now() ? `<button class="primary" type="submit" name="decision" value="release_cooling">End waiting period</button>` : ""}<button class="secondary" type="submit" name="decision" value="revoke">Revoke</button>` : `<button class="secondary" type="submit" name="decision" value="revoke">Revoke eligibility</button>`}</div></form></article>`).join("") : `<p class="empty">No payout accounts need review or monitoring.</p>`}
  ` });
}

function adminSupportCaseCard(item: SupportQueueItem, session: AdminSessionContext, csrfToken?: string): string {
  const supportCase = item.supportCase;
  const ownedByCurrentAdmin = supportCase.assignedAdminUserId === session.user.id;
  const transcript = item.messages.length
    ? `<ol>${item.messages.map((message) => `<li><strong>${message.direction === "inbound" ? "Customer" : "Neo"}:</strong> ${escapeHtml(message.body ?? `[${message.id}]`)}</li>`).join("")}</ol>`
    : `<p class="empty">No transcript messages were captured.</p>`;
  const action = supportCase.status === "open"
    ? `<form class="inline-actions" method="post" action="/admin/support">${csrfInput(csrfToken)}<input type="hidden" name="supportCaseId" value="${escapeAttr(supportCase.id)}"><button class="primary" type="submit" name="intent" value="assign">Claim case</button></form>`
    : supportCase.status === "assigned" && ownedByCurrentAdmin
      ? `<form class="checkout-form" method="post" action="/admin/support">${csrfInput(csrfToken)}<input type="hidden" name="supportCaseId" value="${escapeAttr(supportCase.id)}"><label>Resolution note <textarea name="notes" rows="3" required placeholder="What was reviewed, what was resolved, and what the customer can do now"></textarea></label><button class="primary" type="submit" name="intent" value="resume">${supportCase.automationScope === "conversation" ? "Close case and resume automation" : supportCase.automationScope === "subject" ? "Resolve subject and close case" : "Close case"}</button></form>`
      : supportCase.status === "assigned"
        ? `<p class="muted">Assigned to another staff member.</p>`
        : `<p class="muted">${escapeHtml(supportCase.resolutionNotes ?? "Closed after human review.")}</p>`;
  return `<article class="seller-panel seller-order-card">
    <div class="section-head"><div><h2>${escapeHtml(supportCase.reference)}</h2><p>${escapeHtml(maskPhone(item.requesterPhone))} · ${escapeHtml(titleCase(supportCase.severity))} severity · response due ${escapeHtml(formatDateTime(supportCase.slaDueAt))}</p></div>${supportCase.status !== "closed" && Date.parse(supportCase.slaDueAt) <= Date.now() ? `<span class="order-status">Overdue</span>` : ""}<span class="order-status">${escapeHtml(titleCase(supportCase.status))}</span></div>
    <details><summary>Show full number</summary><p>${escapeHtml(item.requesterPhone)}</p></details>
    <p>${escapeHtml(supportCase.reason)}</p>
    ${supportCase.status === "closed" ? "" : `<p class="muted">${supportCase.automationScope === "none" ? "Neo keeps replying while you review." : supportCase.automationScope === "subject" ? "Neo is paused on the affected request only." : "Neo is paused for this whole conversation until you release it."}</p>`}
    <p class="muted">Where Neo paused: ${escapeHtml(titleCase(supportCase.resumeState.currentIntent ?? "unknown"))} · ${escapeHtml(titleCase(supportCase.resumeState.state))}</p>
    <details><summary>Messages when the case opened (${supportCase.transcriptCheckpoint.messageCount})</summary>${transcript}</details>
    ${action}
  </article>`;
}

function adminPrivacyRequestCard(request: PrivacyRequestRecord, csrfToken?: string): string {
  const closed = request.status === "completed" || request.status === "rejected";
  const assessment = request.fulfilmentAssessment
    ? `<div class="muted"><strong>Latest deletion check results:</strong> ${escapeHtml(titleCase(request.fulfilmentAssessment.outcome))} · ${escapeHtml(request.fulfilmentAssessment.planVersion)}<ul>${request.fulfilmentAssessment.categoryResults.map((result) => `<li>${escapeHtml(titleCase(result.category))}: ${escapeHtml(titleCase(result.outcome))} (${escapeHtml(titleCase(result.reasonCode))})</li>`).join("")}</ul></div>`
    : `<p class="muted">No deletion checks have been run yet.</p>`;
  return `<article class="seller-panel seller-order-card">
    <div class="section-head"><div><h2>${escapeHtml(request.confirmationCode)}</h2><p>${escapeHtml(maskPhone(request.phoneNumber))} · ${escapeHtml(formatDateTime(request.requestedAt))}</p></div><span class="order-status">${escapeHtml(titleCase(request.status))}</span></div>
    <details><summary>Show full number</summary><p>${escapeHtml(request.phoneNumber)}</p></details>
    ${request.resolutionNotes ? `<p class="muted">${escapeHtml(request.resolutionNotes)}</p>` : ""}
    ${assessment}
    ${closed ? "" : `<form class="checkout-form" method="post" action="/admin/privacy">
      ${csrfInput(csrfToken)}<input type="hidden" name="requestId" value="${escapeAttr(request.id)}">
      <label>Review notes <textarea name="notes" rows="3" placeholder="Identity checks, systems reviewed, data deleted, and records retained with legal reason" required></textarea></label>
      <div class="actions"><button class="secondary" type="submit" name="status" value="in_review">Start review</button><button class="primary" type="submit" name="status" value="completed">Check and complete deletion</button><button class="secondary" type="submit" name="status" value="rejected">Reject request</button></div>
    </form>`}
  </article>`;
}

function adminMerchantCard(item: AdminMerchantRow): string {
  return `
    <article class="seller-panel seller-order-card">
      <div class="section-head">
        <div>
          <h2>${escapeHtml(item.businessName)}</h2>
          <p>${escapeHtml(item.category)} · ${escapeHtml(maskPhone(item.whatsappNumber))} · ${item.orderCount} ${item.orderCount === 1 ? "order" : "orders"}</p>
        </div>
        <span class="order-status">${escapeHtml(titleCase(item.verificationStatus))}</span>
      </div>
      <div class="order-status-strip">
        <span>Status: ${escapeHtml(titleCase(item.status))}</span>
        <span>Owner: ${escapeHtml(maskPhone(item.ownerPhone))}</span>
        <span>Store: ${escapeHtml(item.storeSlug ?? "No store")}</span>
      </div>
    </article>
  `;
}

function adminVerificationMerchantCard(item: AdminVerificationMerchantRow, csrfToken?: string): string {
  return `
    <article class="seller-panel seller-order-card">
      <div class="section-head">
        <div>
          <h2>${escapeHtml(item.businessName)}</h2>
          <p>${escapeHtml(item.category)} · ${escapeHtml(maskPhone(item.whatsappNumber))} · ${item.orderCount} ${item.orderCount === 1 ? "order" : "orders"}</p>
        </div>
        <span class="order-status">${escapeHtml(titleCase(item.verificationStatus))}</span>
      </div>
      <div class="order-status-strip">
        <span>Identity check level: ${escapeHtml(titleCase(item.kycLevel))}</span>
        <span>Status: ${escapeHtml(titleCase(item.status))}</span>
        <span>Owner: ${escapeHtml(maskPhone(item.ownerPhone))}</span>
        <span>Store: ${escapeHtml(item.storeSlug ?? "No store")}</span>
      </div>
      <form class="checkout-form" method="post" action="/admin/verification">
        ${csrfInput(csrfToken)}
        <input type="hidden" name="merchantId" value="${escapeAttr(item.id)}">
        <label>Note to the shop (optional) <textarea name="note" rows="2" placeholder="Why this decision is safe or what the seller must fix"></textarea></label>
        <div class="actions">
          <button class="primary" type="submit" name="decision" value="approve">Approve</button>
          ${item.verificationStatus === "rejected" ? "" : `<button class="secondary" type="submit" name="decision" value="reject">Reject</button>`}
          ${item.verificationStatus === "suspended" ? "" : `<button class="secondary" type="submit" name="decision" value="suspend">Suspend shop</button>`}
        </div>
      </form>
    </article>
  `;
}

function adminPaymentReconciliationCard(item: AdminPaymentReconciliationRow, csrfToken?: string): string {
  return `
    <article class="seller-panel seller-order-card">
      <div class="section-head">
        <div>
          <h2>${escapeHtml(item.neoReference)}</h2>
          <p>${escapeHtml(item.orderNumber)} · ${escapeHtml(item.businessName)} · ${formatPrice(item.amount, item.currency)}</p>
        </div>
        <span class="order-status">${escapeHtml(titleCase(item.status))}</span>
      </div>
      <div class="order-status-strip">
        <span>Order: ${escapeHtml(titleCase(item.orderStatus))}</span>
        <span>Buyer: ${escapeHtml(maskPhone(item.buyerPhone))}</span>
        <span>Provider: ${escapeHtml(titleCase(item.provider))}</span>
        <span>Provider ref: ${escapeHtml(item.providerReference)}</span>
        ${item.receipt ? `<span>Receipt: ${escapeHtml(titleCase(item.receipt.status))}</span>` : ""}
      </div>
      <p class="muted">${escapeHtml(paymentReconciliationHint(item))}</p>
      ${item.receipt ? adminPaymentReceiptBlock(item, csrfToken) : adminManualPaymentForm(item, csrfToken)}
    </article>
  `;
}

function paymentReconciliationHint(item: AdminPaymentReconciliationRow): string {
  if (item.receipt?.status === "pending_review") {
    return "Buyer submitted a receipt. Confirm only when the proof matches provider or bank records.";
  }

  if (item.status === "failed") {
    return "Provider reported failure. Confirm only when an external payment record proves funds were captured.";
  }

  if (item.status === "expired") {
    return "Payment expired without confirmation. Confirm only when late settlement is visible in the provider dashboard.";
  }

  return "Payment is still open. Mark failed only after checking provider settlement and buyer support context.";
}

function adminPaymentReceiptBlock(item: AdminPaymentReconciliationRow, csrfToken?: string): string {
  const receipt = item.receipt;

  if (!receipt) {
    return "";
  }

  const receiptSummary = `
    <div class="seller-order-items">
      <p><span>Submitted</span><strong>${escapeHtml(formatDateTime(receipt.submittedAt))}</strong></p>
      <p><span>Receipt</span><strong><a href="${escapeAttr(adminUploadHref(receipt.receiptUrl))}">Open uploaded proof</a></strong></p>
      ${receipt.reviewNote ? `<p><span>Review note</span><strong>${escapeHtml(receipt.reviewNote)}</strong></p>` : ""}
    </div>
  `;

  if (receipt.status !== "pending_review") {
    return receiptSummary + adminManualPaymentForm(item, csrfToken);
  }

  return `
    ${receiptSummary}
    <form class="checkout-form" method="post" action="/admin/reconciliation">
      ${csrfInput(csrfToken)}
      <input type="hidden" name="receiptId" value="${escapeAttr(receipt.id)}">
      <label>Receipt review reason <textarea name="reason" rows="2" placeholder="Reference the bank statement, payment provider dashboard, or support ticket" required></textarea></label>
      <div class="actions">
        <button class="primary" type="submit" name="decision" value="confirm_receipt">Confirm receipt</button>
        <button class="secondary" type="submit" name="decision" value="reject_receipt">Reject receipt</button>
      </div>
    </form>
  `;
}

function adminManualPaymentForm(item: AdminPaymentReconciliationRow, csrfToken?: string): string {
  return `
    <form class="checkout-form" method="post" action="/admin/reconciliation">
      ${csrfInput(csrfToken)}
      <input type="hidden" name="paymentId" value="${escapeAttr(item.id)}">
      <label>Reconciliation reason <textarea name="reason" rows="2" placeholder="Reference the payment provider dashboard, bank statement, or support ticket" required></textarea></label>
      <div class="actions">
        <button class="primary" type="submit" name="decision" value="confirm">Mark confirmed</button>
        ${item.status === "failed" ? "" : `<button class="secondary" type="submit" name="decision" value="fail">Mark failed</button>`}
      </div>
    </form>
  `;
}

function adminDisputeCard(item: AdminDisputeRow, csrfToken?: string): string {
  const decisions = ([
    ["merchant_response_requested", "Ask seller", "secondary"], ["approved", "Approve", "primary"],
    ["rejected", "Reject", "secondary"], ["escalated", "Escalate", "secondary"],
  ] as const).filter(([status]) => canTransitionReturnCaseStatus(item.status, status));
  return `
    <article class="seller-panel seller-order-card">
      <div class="section-head">
        <div>
          <h2>${escapeHtml(returnCaseReference(item))}</h2>
          <p>${escapeHtml(item.orderNumber)} · ${escapeHtml(item.businessName)} · ${formatPrice(item.total, "NGN")}</p>
        </div>
        <span class="order-status">${escapeHtml(titleCase(item.status))}</span>
      </div>
      <div class="order-status-strip">
        <span>Issue: ${escapeHtml(disputeTypeLabel(item.type))}</span>
        <span>Buyer: ${escapeHtml(maskPhone(item.buyerPhone))}</span>
        <span>Seller: ${escapeHtml(maskPhone(item.whatsappNumber))}</span>
      </div>
      <div class="seller-order-list">
        <p><strong>Buyer claim:</strong> ${escapeHtml(item.buyerClaim)}</p>
        <p><strong>Evidence:</strong> ${item.evidenceUrls.map((url, index) => `<a href="${escapeAttr(adminUploadHref(url))}">Evidence ${index + 1}</a>`).join(" · ")}</p>
        ${item.merchantResponse ? `<p><strong>Seller response:</strong> ${escapeHtml(item.merchantResponse)}</p>` : ""}
        ${item.resolution ? `<p><strong>Resolution:</strong> ${escapeHtml(item.resolution)}</p>` : ""}
      </div>
      ${decisions.length ? `<form class="checkout-form" method="post" action="/admin/disputes">
        ${csrfInput(csrfToken)}
        <input type="hidden" name="returnCaseId" value="${escapeAttr(item.id)}">
        <label>Seller response (optional) <textarea name="merchantResponse" rows="2" placeholder="Summarise the seller's response or what is still missing">${escapeHtml(item.merchantResponse ?? "")}</textarea></label>
        <label>Resolution note <textarea name="resolution" rows="2" placeholder="Explain the next action for the buyer and seller" required></textarea></label>
        <div class="actions">${decisions.map(([status, label, style]) => `<button class="${style}" type="submit" name="status" value="${status}">${label}</button>`).join("")}</div>
      </form>` : `<p class="muted">This case has no further decision to record.</p>`}
    </article>
  `;
}

function adminDisputeNotificationBody(returnCase: ReturnCaseRecord, order: OrderRecord, merchant: MerchantRecord): string {
  return `Case ${returnCaseReference(returnCase)} update for order ${order.orderNumber}: ${titleCase(returnCase.status)}.\n\nResolution: ${returnCase.resolution ?? "Neo trust support will follow up."}\n\nSeller: ${merchant.businessName}`;
}

function adminRiskMerchantCard(item: AdminRiskMerchantRow): string {
  return `
    <article class="seller-panel seller-order-card">
      <div class="section-head">
        <div>
          <h2>${escapeHtml(item.businessName)}</h2>
          <p>${escapeHtml(item.category)} · ${escapeHtml(maskPhone(item.whatsappNumber))} · ${item.orderCount} ${item.orderCount === 1 ? "order" : "orders"}</p>
        </div>
        <span class="order-status">${item.holdPayouts ? "Payouts held" : "Monitor"}</span>
      </div>
      <div class="order-status-strip">
        <span>Verification: ${escapeHtml(titleCase(item.verificationStatus))}</span>
        <span>Status: ${escapeHtml(titleCase(item.status))}</span>
        <span>Owner: ${escapeHtml(maskPhone(item.ownerPhone))}</span>
      </div>
      ${riskFlagList(item.flags)}
    </article>
  `;
}

function riskFlagList(flags: RiskFlag[]): string {
  return `
    <div class="seller-order-items">
      ${flags
        .map(
          (flag) => `
            <p>
              <strong>${escapeHtml(flag.label)}</strong>
              <span>${escapeHtml(flag.reason)} ${flag.holdPayouts ? "Payouts held." : "Monitor only."}</span>
            </p>
          `,
        )
        .join("")}
    </div>
  `;
}

function adminOrderCard(item: AdminOrderRow): string {
  return `
    <article class="seller-panel seller-order-card">
      <div class="section-head">
        <div>
          <h2>${escapeHtml(item.orderNumber)}</h2>
          <p>${escapeHtml(item.businessName)} · ${escapeHtml(maskPhone(item.buyerPhone))} · ${formatPrice(item.total, item.currency)}</p>
        </div>
        <span class="order-status">${escapeHtml(titleCase(item.status))}</span>
      </div>
      <div class="order-status-strip">
        <span>Created: ${escapeHtml(formatDateTime(item.createdAt))}</span>
      </div>
    </article>
  `;
}

function adminPaymentCard(item: AdminPaymentRow): string {
  return `
    <article class="seller-panel seller-order-card">
      <div class="section-head">
        <div>
          <h2>${escapeHtml(item.neoReference)}</h2>
          <p>${escapeHtml(item.orderNumber)} · ${escapeHtml(item.businessName)} · ${formatPrice(item.amount, item.currency)}</p>
        </div>
        <span class="order-status">${escapeHtml(titleCase(item.status))}</span>
      </div>
      <div class="order-status-strip">
        <span>Provider: ${escapeHtml(titleCase(item.provider))}</span>
        <span>Provider ref: ${escapeHtml(item.providerReference)}</span>
        <span>Created: ${escapeHtml(formatDateTime(item.createdAt))}</span>
      </div>
    </article>
  `;
}

function adminShipmentCard(item: AdminShipmentRow): string {
  return `
    <article class="seller-panel seller-order-card">
      <div class="section-head">
        <div>
          <h2>${escapeHtml(item.trackingNumber)}</h2>
          <p>${escapeHtml(item.orderNumber)} · ${escapeHtml(item.businessName)}</p>
        </div>
        <span class="order-status">${escapeHtml(titleCase(item.status))}</span>
      </div>
      <div class="order-status-strip">
        <span>Provider: ${escapeHtml(titleCase(item.provider))}</span>
        <span>Created: ${escapeHtml(formatDateTime(item.createdAt))}</span>
      </div>
    </article>
  `;
}

function adminAuditCard(item: AdminAuditRow): string {
  return `
    <article class="seller-panel seller-order-card">
      <div class="section-head">
        <div>
          <h2>${escapeHtml(item.action)}</h2>
          <p>${escapeHtml(item.entityType)} · ${escapeHtml(item.entityId)}</p>
        </div>
        <span class="order-status">${escapeHtml(titleCase(item.actorType))}</span>
      </div>
      <div class="order-status-strip">
        <span>Actor: ${escapeHtml(item.actorId)}</span>
        <span>Created: ${escapeHtml(formatDateTime(item.createdAt))}</span>
      </div>
    </article>
  `;
}

function sellerMetric(label: string, value: string): string {
  return `<article><span>${escapeHtml(label)}</span><strong>${escapeHtml(value)}</strong></article>`;
}

function sellerSidebar(active: "overview" | "attention" | "catalogue" | "orders" | "handoff" | "payouts" | "payout-account" | "payout-verification" | "customers"): string {
  const link = (href: string, key: "overview" | "attention" | "catalogue" | "orders" | "handoff" | "payouts" | "payout-account" | "payout-verification" | "customers", label: string) =>
    `<a href="${href}"${active === key ? ` aria-current="page"` : ""}>${label}</a>`;

  return `
    <aside class="seller-sidebar" aria-label="Seller dashboard navigation">
      <strong>Neo Seller</strong>
      ${link("/seller", "overview", "Overview")}
      ${link("/seller/attention", "attention", "Attention")}
      ${link("/seller/catalogue", "catalogue", "Catalogue")}
      ${link("/seller/orders", "orders", "Orders")}
      ${link("/seller/handoff", "handoff", "Courier handoff")}
      ${link("/seller/payouts", "payouts", "Payouts")}
      ${link("/seller/payout-account", "payout-account", "Payout account")}
      ${link("/seller/payout-verification", "payout-verification", "Payout verification")}
      ${link("/seller/customers", "customers", "Customers")}
      <span>Settings</span>
    </aside>
  `;
}

function customerSegmentLink(label: string, segment: SellerCustomerSegment | undefined, active: SellerCustomerSegment | undefined): string {
  const href = segment ? `/seller/customers?segment=${encodeURIComponent(segment)}` : "/seller/customers";
  const isActive = segment === active || (!segment && !active);

  return `<a class="seller-filter${isActive ? " active" : ""}" href="${escapeAttr(href)}">${escapeHtml(label)}</a>`;
}

function customerCard(page: SellerCustomersPage, customer: SellerCustomerRecord, csrfToken?: string): string {
  const latestOrder = customer.orders[0];
  const currency = latestOrder?.currency ?? "NGN";
  const segments = customer.segments.length ? customer.segments.map((segment) => `<span class="order-status">${escapeHtml(customerSegmentLabel(segment))}</span>`).join("") : `<span class="order-status">Recent</span>`;

  return `
    <article class="seller-panel seller-order-card" id="customer-${escapeAttr(customer.buyer.id)}" data-customer-card data-search="${escapeAttr([customer.buyer.name, customer.buyer.phoneNumber, ...customer.orders.map((order) => order.orderNumber)].filter(Boolean).join(" ").toLowerCase())}">
      <div class="section-head">
        <div>
          <h2>${escapeHtml(customer.buyer.name ?? customer.buyer.phoneNumber)}</h2>
          <p>${escapeHtml(customer.buyer.phoneNumber)} · ${customer.totalOrders} ${customer.totalOrders === 1 ? "order" : "orders"} · ${formatPrice(customer.totalSpent, currency)}</p>
        </div>
        <div class="seller-status">${segments}</div>
      </div>
      <div class="seller-order-items">
        ${customer.orders
          .slice(0, 3)
          .map((order) => `<p><strong>${escapeHtml(order.orderNumber)}</strong><span>${escapeHtml(titleCase(order.status))} · ${formatPrice(order.total, order.currency)}</span></p>`)
          .join("")}
      </div>
      <div class="order-status-strip">
        <span>Last order: ${latestOrder ? escapeHtml(formatDateTime(latestOrder.createdAt)) : "No order yet"}</span>
        <span>${customer.unpaidOrders} unpaid · ${customer.confirmedOrders} confirmed</span>
      </div>
      <div class="inline-actions">
        ${followUpForm(customer, "payment_reminder", "Payment nudge", customer.unpaidOrders === 0, csrfToken)}
        ${followUpForm(customer, "thank_you", "Thank-you note", false, csrfToken)}
        ${followUpForm(customer, "fresh_stock", "Fresh stock note", false, csrfToken)}
      </div>
      <p class="muted">${escapeHtml(followUpPreview(page, customer))}</p>
    </article>
  `;
}

function followUpForm(customer: SellerCustomerRecord, template: SellerFollowUpTemplate, label: string, disabled = false, csrfToken?: string): string {
  return `
    <form method="post" action="/seller/customers">
      ${csrfInput(csrfToken)}
      <input type="hidden" name="intent" value="review_follow_up">
      <input type="hidden" name="buyerId" value="${escapeAttr(customer.buyer.id)}">
      <input type="hidden" name="template" value="${escapeAttr(template)}">
      <button class="${disabled ? "secondary" : "primary"}" type="submit"${disabled ? " disabled" : ""}>${escapeHtml(label)}</button>
    </form>
  `;
}

export function sellerPayoutConfirmationToken(page: SellerPayoutsPage, payoutId: string, sessionId: string, secret: string): string {
  const item = sellerPayoutItemForConfirmation(page, payoutId);
  return createHmac("sha256", required(secret, "AUTH_SESSION_SECRET"))
    .update(sellerPayoutConfirmationBinding(page, item, sessionId))
    .digest("base64url");
}

function isValidSellerPayoutConfirmationToken(page: SellerPayoutsPage, payoutId: string, sessionId: string, secret: string, token: string): boolean {
  if (!token) return false;
  let expected: string;
  try {
    expected = sellerPayoutConfirmationToken(page, payoutId, sessionId, secret);
  } catch {
    return false;
  }
  const actualBuffer = Buffer.from(token);
  const expectedBuffer = Buffer.from(expected);
  return actualBuffer.length === expectedBuffer.length && timingSafeEqual(actualBuffer, expectedBuffer);
}

function sellerPayoutItemForConfirmation(page: SellerPayoutsPage, payoutId: string): PayoutLedgerItem {
  const item = page.ledger.items.find((candidate) => candidate.payout.id === payoutId);
  if (!item || item.payout.recipientId !== page.merchant.id) throw new Error("This payout is not available in the seller ledger.");
  if (!page.transfersEnabled) throw new Error("Payout transfers are paused.");
  if (page.negativeBalance.amount > 0) throw new Error("Resolve the reversed balance before requesting another payout.");
  if (page.eligibility?.status !== "eligible" || !page.eligibility.recipientId) throw new Error(page.eligibility?.reason ?? "Complete protected payout verification first.");
  if (!page.recipient || page.recipient.status !== "active" || page.recipient.id !== page.eligibility.recipientId) throw new Error("An active verified payout recipient is required.");
  if (item.payout.status !== "eligible" || item.payout.amount <= 0) throw new Error("Only an eligible balance can enter payout review.");
  if (page.attempts.some((attempt) => attempt.payoutId === payoutId && !attempt.neverSent)) throw new Error("This payout already has a transfer status. View that status instead of requesting it again.");
  if (page.attempts.some((attempt) => ["queued", "processing", "reconciling"].includes(attempt.status))) throw new Error("Another payout is already being checked. Do not request it again.");
  return item;
}

function sellerPayoutConfirmationBinding(page: SellerPayoutsPage, item: PayoutLedgerItem, sessionId: string): string {
  const recipient = page.recipient!;
  const eligibility = page.eligibility!;
  return [
    "seller-payout-confirmation-v1",
    sessionId,
    page.user.id,
    page.merchant.id,
    item.order.id,
    item.order.status,
    item.order.updatedAt,
    item.payment.id,
    item.payment.status,
    item.payment.updatedAt,
    item.payout.id,
    item.payout.status,
    item.payout.amount,
    item.payout.currency,
    item.payout.updatedAt,
    recipient.id,
    recipient.status,
    recipient.accountName,
    recipient.bankName,
    recipient.accountNumberLast4,
    recipient.updatedAt,
    eligibility.id,
    eligibility.status,
    eligibility.recipientId ?? "",
    eligibility.updatedAt,
    page.balances.eligible,
    page.negativeBalance.amount,
    page.transfersEnabled,
  ].join(":");
}

function sellerPayoutReviewCard(page: SellerPayoutsPage, review: SellerPayoutReview, csrfToken?: string): string {
  const item = sellerPayoutItemForConfirmation(page, review.payoutId);
  const recipient = page.recipient!;
  const fee = 0;
  const balanceAfterCompletion = page.balances.eligible - item.payout.amount;
  return `
    <section class="seller-panel" id="payout-confirmation" aria-label="Protected payout confirmation">
      <p class="eyebrow">Protected payout confirmation</p>
      <h2>Send ${formatNairaSymbol(item.payout.amount)} to ${escapeHtml(recipient.accountName)} ••••${escapeHtml(recipient.accountNumberLast4)}?</h2>
      <div class="order-status-strip">
        <span>Recipient: ${escapeHtml(recipient.accountName)}</span>
        <span>Account: ${escapeHtml(recipient.bankName)} ••••${escapeHtml(recipient.accountNumberLast4)}</span>
        <span>Amount: ${formatNairaSymbol(item.payout.amount)}</span>
        <span>Fee deducted from payout: ${formatPrice(fee, item.payout.currency)}</span>
        <span>Eligible balance after completion: ${formatPrice(balanceAfterCompletion, item.payout.currency)}</span>
      </div>
      <p class="muted">Confirming queues one protected transfer to this exact resolved recipient. Provider success is still required before the balance is marked paid.</p>
      <div class="inline-actions">
        <form method="post" action="/seller/payouts">
          ${csrfInput(csrfToken)}
          <input type="hidden" name="intent" value="confirm_payout">
          <input type="hidden" name="payoutId" value="${escapeAttr(item.payout.id)}">
          <input type="hidden" name="payoutConfirmationToken" value="${escapeAttr(review.confirmationToken)}">
          <button class="primary" type="submit">Confirm payout</button>
        </form>
        <form method="post" action="/seller/payouts">
          ${csrfInput(csrfToken)}
          <input type="hidden" name="intent" value="cancel_payout">
          <button class="secondary" type="submit">Cancel</button>
        </form>
      </div>
    </section>
  `;
}

function payoutItemCard(item: PayoutLedgerItem, page: SellerPayoutsPage, csrfToken?: string, neoWhatsAppPhoneNumber?: string): string {
  const attempt = page.attempts.find((candidate) => candidate.payoutId === item.payout.id);
  let canReview = false;
  try {
    sellerPayoutItemForConfirmation(page, item.payout.id);
    canReview = true;
  } catch {
    canReview = false;
  }
  return `
    <article class="seller-panel seller-payout-card" id="payout-${escapeAttr(item.payout.id)}${attempt ? "-status" : ""}">
      <div class="section-head">
        <div>
          <h2>${escapeHtml(item.order.orderNumber)}</h2>
          <p>${formatNairaSymbol(item.payout.amount)} · ${escapeHtml(item.order.items[0]?.titleSnapshot ?? "Order payout")}</p>
        </div>
        <span class="order-status">${escapeHtml(titleCase(attempt && !attempt.neverSent ? attempt.status : item.payout.status))}</span>
      </div>
      <div class="order-status-strip">
        <span>Order: ${escapeHtml(titleCase(item.order.status))}</span>
        <span>Payment: ${escapeHtml(item.payment.neoReference)}</span>
        <span>${escapeHtml(item.payout.reason ?? "No payout note yet.")}</span>
      </div>
      <a class="secondary order-detail-link" href="/seller/orders/${escapeAttr(encodeURIComponent(item.order.orderNumber))}">View details</a>
      ${attempt ? payoutStatusCard(attempt, neoWhatsAppPhoneNumber) : ""}
      ${canReview ? `<form method="post" action="/seller/payouts" id="eligible-payouts">${csrfInput(csrfToken)}<input type="hidden" name="intent" value="review_payout"><input type="hidden" name="payoutId" value="${escapeAttr(item.payout.id)}"><button class="primary" type="submit">Request payout</button></form>` : ""}
    </article>
  `;
}

function payoutStatusCard(attempt: PayoutTransferAttempt, neoWhatsAppPhoneNumber?: string): string {
  const displayStatus = attempt.status === "queued"
    ? "Submitted"
    : attempt.status === "processing" || attempt.status === "reconciling"
      ? "Checking"
      : attempt.status === "cancelled"
        ? "Reversed"
        : titleCase(attempt.status);
  const message = attempt.status === "paid"
    ? "Payout completed."
    : attempt.status === "processing" || attempt.status === "reconciling"
      ? "We’re checking this payout. Don’t request it again."
      : attempt.status === "queued"
        ? "Payout submitted. Don’t request it again while it is waiting for provider processing."
        : attempt.status === "cancelled"
          ? "This payout was reversed before provider delivery."
          : `Payout failed. ${attempt.failureReason ?? "Open help before trying another transfer."}`;
  const supportHref = neoWhatsAppLink(neoWhatsAppPhoneNumber, `I need help with payout ${attempt.id}`);
  return `
    <section class="seller-panel" aria-label="Payout status timeline">
      <div class="section-head"><div><h3>Payout status</h3><p>Latest update ${escapeHtml(formatDateTime(attempt.updatedAt))}</p></div><span class="order-status">${escapeHtml(displayStatus)}</span></div>
      <p><strong>${escapeHtml(message)}</strong></p>
      <ol class="timeline">
        <li><strong>Submitted</strong><span>${escapeHtml(formatDateTime(attempt.createdAt))}</span></li>
        ${attempt.startedAt || ["processing", "reconciling", "paid", "failed"].includes(attempt.status) ? `<li><strong>Checking</strong><span>${escapeHtml(formatDateTime(attempt.startedAt ?? attempt.updatedAt))}</span></li>` : ""}
        ${["paid", "failed", "cancelled"].includes(attempt.status) ? `<li><strong>${escapeHtml(displayStatus)}</strong><span>${escapeHtml(formatDateTime(attempt.completedAt ?? attempt.updatedAt))}</span></li>` : ""}
      </ol>
      <div class="inline-actions"><a class="secondary" href="#payout-${escapeAttr(attempt.payoutId)}-status">View status</a><a class="secondary" href="${escapeAttr(supportHref)}">Get help</a></div>
    </section>
  `;
}

async function sellerOrderListItem(db: AppDatabase, order: OrderRecord): Promise<SellerOrderListItem> {
  const shipment = await shipmentForOrder(db, order.id);

  return {
    order,
    buyer: await getUser(db, order.buyerId),
    payment: await paymentForOrder(db, order.id),
    shipment,
  };
}

function statusCounts(orders: OrderRecord[]): Partial<Record<OrderStatus, number>> {
  const counts: Partial<Record<OrderStatus, number>> = {};

  for (const order of orders) {
    counts[order.status] = (counts[order.status] ?? 0) + 1;
  }

  return counts;
}

function countStatuses(counts: Partial<Record<OrderStatus, number>>, statuses: OrderStatus[]): number {
  return statuses.reduce((total, status) => total + (counts[status] ?? 0), 0);
}

function sellerOrderFilterLink(label: string, status: OrderStatus | undefined, active: OrderStatus | undefined): string {
  const href = status ? `/seller/orders?status=${encodeURIComponent(status)}` : "/seller/orders";
  const isActive = status === active || (!status && !active);

  return `<a class="seller-filter${isActive ? " active" : ""}" href="${escapeAttr(href)}">${escapeHtml(label)}</a>`;
}

function sellerOrderCard(item: SellerOrderListItem, detail = false, csrfToken?: string, acceptanceToken?: string, dispatchToken?: string): string {
  const order = item.order;
  const firstItem = order.items[0];
  const detailHref = `/seller/orders/${encodeURIComponent(order.orderNumber)}`;
  const orderTitle = sellerOrderTitle(order);
  const heading = detail ? escapeHtml(orderTitle) : `<a href="${escapeAttr(detailHref)}">${escapeHtml(orderTitle)}</a>`;
  const quote = detail ? (item as SellerOrderDetailPage).pendingQuote : undefined;

  return `
    <article class="seller-panel seller-order-card">
      <div class="section-head">
        <div>
          <h2>${heading}</h2>
          <p>${escapeHtml(firstItem?.titleSnapshot ?? "Order item")} · ${escapeHtml(item.buyer.phoneNumber)} · ${formatPrice(order.total, order.currency)}</p>
        </div>
        <span class="order-status">${escapeHtml(titleCase(order.status))}</span>
      </div>
      <div class="seller-order-items">
        ${order.items
          .map((orderItem) => `<p><strong>${escapeHtml(orderItem.titleSnapshot)}</strong><span>${orderItem.quantity} x ${formatPrice(orderItem.priceSnapshot, order.currency)}</span></p>`)
          .join("")}
      </div>
      <div class="order-status-strip">
        <span>Payment: ${escapeHtml(sellerPaymentSummary(item.payment))}</span>
        <span>Shipment: ${escapeHtml(sellerShipmentSummary(item.shipment))}</span>
        <span>Updated: ${escapeHtml(formatDateTime(order.updatedAt))}</span>
      </div>
      ${detail && order.status === "paid" ? `<p><strong>Review ${escapeHtml(orderTitle)} before accepting it.</strong></p>` : ""}
      ${detail ? sellerFulfilmentStepper(order) : ""}
      ${quote ? `<p><strong>Delivery quote:</strong> ${formatPrice(quote.fee, quote.currency)} · ${escapeHtml(quote.promisedDeliveryWindow)} · expires ${escapeHtml(formatDateTime(quote.expiresAt))}</p>` : ""}
      ${detail ? sellerOrderActionForm(order, csrfToken, quote, acceptanceToken, dispatchToken, (item as SellerOrderDetailPage).dispatchAddresses, (item as SellerOrderDetailPage).dispatchBookingState, (item as SellerOrderDetailPage).pickupAddress) : ""}
      ${detail ? "" : `<a class="secondary order-detail-link" href="${escapeAttr(detailHref)}">View detail</a>`}
    </article>
  `;
}

function sellerFulfilmentStepper(order: OrderRecord): string {
  const stages: Array<{ label: string; statuses: OrderStatus[] }> = [
    { label: "Paid", statuses: ["paid"] },
    { label: "Accepted", statuses: ["accepted"] },
    { label: "Preparing", statuses: ["preparing"] },
    { label: "Ready", statuses: ["ready_for_dispatch"] },
    { label: "Dispatched", statuses: ["dispatched", "in_transit"] },
    { label: "Delivered", statuses: ["delivered", "completed"] },
  ];
  const current = Math.max(0, stages.findIndex((stage) => stage.statuses.includes(order.status)));
  return `<section class="tracker" aria-label="Fulfilment progress"><h3>Fulfilment progress</h3><ol class="timeline">${stages.map((stage, index) => `<li class="${index < current ? "done" : index === current ? "current" : ""}"><strong>${escapeHtml(stage.label)}</strong></li>`).join("")}</ol></section>`;
}

function sellerOrderActionForm(
  order: OrderRecord,
  csrfToken?: string,
  quote?: ShipmentQuoteRecord,
  acceptanceToken?: string,
  dispatchToken?: string,
  dispatchAddresses?: { pickup: LogisticsAddress; delivery: LogisticsAddress },
  dispatchBookingState?: Awaited<ReturnType<typeof shipmentBookingStateForQuote>>,
  pickupAddress?: AddressRecord,
): string {
  const action = nextSellerOrderAction(order, quote);
  const orderTitle = sellerOrderTitle(order);

  if (dispatchBookingState && ["pending", "processing", "retry", "reconciling"].includes(dispatchBookingState.status)) {
    return `<section class="seller-panel" aria-label="Delivery booking status"><h3>We’re checking this delivery. Don’t book it again.</h3><p>Latest courier update ${escapeHtml(formatDateTime(dispatchBookingState.updatedAt))}.</p><div class="inline-actions"><a class="secondary" href="/seller/orders/${escapeAttr(encodeURIComponent(order.orderNumber))}">View tracking</a><a class="secondary" href="${escapeAttr(neoWhatsAppLink(undefined, `I need help with delivery for order ${order.orderNumber}`))}">Get help</a></div></section>`;
  }

  if (!action) {
    return `<p class="muted">${escapeHtml(sellerOrderNoActionCopy(order))}</p>`;
  }

  if (action.intent === "confirm_stock" && !pickupAddress) {
    return `<section class="seller-panel" aria-label="Courier handoff required"><h3>Add a private courier handoff point before accepting this order.</h3><p>This can be a home, workspace, warehouse, agreed rider pickup point, or drop-off point. Buyers will not see it as a public shop address.</p><a class="primary" href="/seller/handoff">Add handoff point</a></section>`;
  }

  if (action.intent === "confirm_stock" && acceptanceToken && pickupAddress) {
    return `
      <section class="seller-panel" aria-label="Order acceptance confirmation">
        <h3>Accept ${escapeHtml(orderTitle)} and start preparing it?</h3>
        <p><strong>Current courier handoff:</strong> ${escapeHtml(pickupAddress.line1)}, ${escapeHtml(pickupAddress.city)}, ${escapeHtml(pickupAddress.state)}.</p>
        <p>Nothing changes until you confirm this exact order and current handoff point.</p>
        <div class="order-action-bar">
          <form method="post" action="/seller/orders/${escapeAttr(encodeURIComponent(order.orderNumber))}">
            ${csrfInput(csrfToken)}
            <input type="hidden" name="intent" value="confirm_stock">
            <input type="hidden" name="acceptanceToken" value="${escapeAttr(acceptanceToken)}">
            <button class="primary" type="submit">Confirm acceptance</button>
          </form>
          <a class="secondary" href="/seller/handoff">Update handoff</a>
          <a class="secondary" href="/seller/orders/${escapeAttr(encodeURIComponent(order.orderNumber))}">Not now</a>
        </div>
      </section>
    `;
  }

  if (action.intent === "confirm_dispatch" && quote && dispatchToken) {
    return `
      <section class="seller-panel" aria-label="Protected dispatch confirmation">
        <h3>Review the delivery details before dispatching ${escapeHtml(orderTitle)}.</h3>
        <div class="order-status-strip">
          <span>Courier quote: ${formatPrice(quote.fee, quote.currency)}</span>
          <span>Window: ${escapeHtml(quote.promisedDeliveryWindow)}</span>
          <span>Pickup: ${escapeHtml(dispatchAddresses ? `${dispatchAddresses.pickup.line1}, ${dispatchAddresses.pickup.city}, ${dispatchAddresses.pickup.state}` : quote.pickupAddressId)}</span>
          <span>Delivery: ${escapeHtml(dispatchAddresses ? `${dispatchAddresses.delivery.line1}, ${dispatchAddresses.delivery.city}, ${dispatchAddresses.delivery.state}` : quote.deliveryAddressId)}</span>
          <span>Quote expires: ${escapeHtml(formatDateTime(quote.expiresAt))}</span>
        </div>
        <p>Confirming hands this exact current quote to the courier booking workflow. A stale or changed quote cannot be dispatched.</p>
        <div class="order-action-bar">
          <form method="post" action="/seller/orders/${escapeAttr(encodeURIComponent(order.orderNumber))}">
            ${csrfInput(csrfToken)}
            <input type="hidden" name="intent" value="confirm_dispatch">
            <input type="hidden" name="dispatchToken" value="${escapeAttr(dispatchToken)}">
            <button class="primary" type="submit">Confirm dispatch</button>
          </form>
          <a class="secondary" href="${escapeAttr(neoWhatsAppLink(undefined, `I need help dispatching order ${order.orderNumber}`))}">Get help</a>
        </div>
      </section>
    `;
  }

  const preparationCopy = action.intent === "mark_ready"
    ? `<p>${escapeHtml(orderTitle)} is being prepared. Mark it ready only when it is packed.</p>`
    : "";

  return `
    ${preparationCopy}
    <form class="order-action-bar" method="post" action="/seller/orders/${escapeAttr(encodeURIComponent(order.orderNumber))}">
      ${csrfInput(csrfToken)}
      <button class="primary" name="intent" value="${escapeAttr(action.intent === "confirm_stock" ? "accept_order" : action.intent)}" type="submit">${escapeHtml(action.label)}</button>
      <a class="secondary" href="/seller/orders/${escapeAttr(encodeURIComponent(order.orderNumber))}">View order</a>
    </form>
  `;
}

function sellerOrderTitle(order: OrderRecord): string {
  const first = order.items[0]?.titleSnapshot?.trim() || "Order item";
  return order.items.length > 1 ? `${first} and ${order.items.length - 1} more` : first;
}

function sellerPaymentSummary(payment: PaymentRecord | undefined): string {
  return payment ? titleCase(payment.status) : "Not started";
}

function sellerShipmentSummary(shipment: ShipmentRecord | undefined): string {
  return shipment ? `${titleCase(shipment.status)} ${shipment.trackingNumber}` : "Not requested";
}

function sellerChecklist(page: SellerDashboardPage): Array<{ done: boolean; current?: boolean; href: string; label: string; value: string }> {
  const items: Array<{ done: boolean; current?: boolean; href: string; label: string; value: string }> = [
    {
      done: page.merchant.verificationStatus === "verified",
      href: "/seller/payout-verification",
      label: "Business verification",
      value: titleCase(page.merchant.verificationStatus),
    },
    {
      done: Boolean(page.merchant.whatsappNumber),
      href: "/seller",
      label: "WhatsApp connection",
      value: page.merchant.whatsappNumber ? "Connected" : "Not connected",
    },
    {
      done: page.store?.status === "active",
      href: "/seller",
      label: "Store profile",
      value: page.store ? titleCase(page.store.status) : "Missing",
    },
    {
      done: Boolean(page.pickupAddress),
      href: "/seller/handoff",
      label: "Courier handoff",
      value: page.pickupAddress ? `${page.pickupAddress.city}, ${page.pickupAddress.state}` : "Add a private pickup or drop-off point",
    },
    {
      done: page.catalogue.publishedProducts > 0,
      href: "/seller/catalogue",
      label: "Catalogue",
      value: `${page.catalogue.publishedProducts} live ${page.catalogue.publishedProducts === 1 ? "product" : "products"}`,
    },
    {
      done: Boolean(page.payoutAccount),
      href: "/seller/payout-account",
      label: "Payout setup",
      value: page.payoutAccount ? `${page.payoutAccount.bankName} · ${page.payoutAccount.accountNumberLast4}` : "Pending payout account",
    },
  ];
  const current = items.find((item) => !item.done);
  if (current) current.current = true;
  return items;
}

function checklistItem(item: { done: boolean; current?: boolean; href: string; label: string; value: string }): string {
  return `
    <li class="${item.done ? "done" : item.current ? "current" : "pending"}">
      <strong><a href="${escapeAttr(item.href)}">${escapeHtml(item.label)}</a></strong>
      <span>${escapeHtml(item.value)}</span>
    </li>
  `;
}

function sellerCatalogueItemForm(item: SellerCatalogueItem, page: SellerCataloguePage, csrfToken?: string): string {
  const product = item.product;
  const variant = primaryVariant(item);
  const imageUrl = product.images[0] ?? "";
  const lowStock = product.status === "published" && item.availableForSale <= 3;
  const issue = product.status !== "published"
    ? "This product is hidden from buyers."
    : lowStock
      ? `${product.title} has only ${item.availableForSale} left.`
      : "No current catalogue issue.";

  return `
    <article class="seller-panel catalogue-card" data-catalogue-card data-title="${escapeAttr(product.title.toLowerCase())}" data-status="${escapeAttr(product.status)}">
      <div class="section-head">
        <div>
          <h2>${escapeHtml(product.title)}</h2>
          <p><span class="order-status">${escapeHtml(titleCase(product.status))}</span> · ${item.availableForSale} available · ${item.reservedQuantity} reserved</p>
          <p>${product.status === "published" ? "Visible to buyers" : "Hidden from buyers"} · Last updated ${escapeHtml(formatDateTime(product.updatedAt))}</p>
          <p class="${lowStock || product.status !== "published" ? "error" : "muted"}">${escapeHtml(issue)}</p>
        </div>
        <div class="inline-actions">
          <a class="secondary" href="#edit-${escapeAttr(product.id)}">Edit</a>
          <a class="secondary" href="#restock-${escapeAttr(product.id)}">Restock</a>
          <form class="inline-actions" method="post" action="/seller/catalogue">
            ${csrfInput(csrfToken)}
            <input type="hidden" name="productId" value="${escapeAttr(product.id)}">
            ${
              product.status === "published"
                ? `<button class="secondary" name="intent" value="review_hide" type="submit">Hide</button>`
                : `<button class="secondary" name="intent" value="review_publish" type="submit">Publish</button>`
            }
          </form>
        </div>
      </div>
      ${
        variant
          ? `
            <form id="edit-${escapeAttr(product.id)}" class="catalogue-form compact" method="post" action="/seller/catalogue" enctype="multipart/form-data">
              ${csrfInput(csrfToken)}
              <input type="hidden" name="intent" value="save">
              <input type="hidden" name="productId" value="${escapeAttr(product.id)}">
              <input type="hidden" name="variantId" value="${escapeAttr(variant.id)}">
              <label>Title <input name="title" required value="${escapeAttr(product.title)}"></label>
              <label>Category <input name="category" required value="${escapeAttr(product.category)}"></label>
              <label>Description <textarea name="description">${escapeHtml(product.description ?? "")}</textarea></label>
              <div class="field-row">
                <label>Price (NGN) <input name="priceNaira" inputmode="decimal" required value="${escapeAttr(nairaInputValue(variant.price))}"></label>
                <label>Stock <input value="${escapeAttr(String(variant.quantityAvailable))}" readonly aria-describedby="stock-help-${escapeAttr(product.id)}"></label>
                <input type="hidden" name="stock" value="${escapeAttr(String(variant.quantityAvailable))}">
              </div>
              <p id="stock-help-${escapeAttr(product.id)}" class="muted">Use Restock below to preview and confirm a stock change.</p>
              <div class="field-row">
                <label>Variant name <input name="variantName" required value="${escapeAttr(variant.name)}"></label>
                <label>SKU <input name="sku" required value="${escapeAttr(variant.sku)}"></label>
              </div>
              ${sellerProductImageControl(imageUrl, "Add a clear photo that shows the product. You can change it before publishing.")}
              <p class="muted">${escapeHtml(variantStatusCopy(variant))}</p>
              <button class="primary submit" type="submit">Save and exit</button>
            </form>
            <form id="restock-${escapeAttr(product.id)}" class="catalogue-form compact" method="post" action="/seller/catalogue">
              ${csrfInput(csrfToken)}
              <input type="hidden" name="intent" value="review_stock">
              <input type="hidden" name="productId" value="${escapeAttr(product.id)}">
              <input type="hidden" name="variantId" value="${escapeAttr(variant.id)}">
              <label>New stock <input name="stock" inputmode="numeric" min="0" step="1" required value="${escapeAttr(String(variant.quantityAvailable))}"></label>
              <button class="secondary" type="submit">Review stock change</button>
            </form>
          `
          : `<p class="empty">This product has no variant yet. Create a new listing for now; multi-variant repair comes later.</p>`
      }
    </article>
  `;
}

function sellerCataloguePublicationReview(item: SellerCatalogueItem, token: string, csrfToken?: string): string {
  const variant = primaryVariant(item);
  if (!variant) return "";
  const imageUrl = sellerProductImagePreviewUrl(item.product.images[0]);
  return `
    <section class="seller-panel" aria-label="Product publication confirmation">
      <p class="eyebrow">Final publication confirmation</p>
      ${imageUrl ? `<img class="catalogue-preview" src="${escapeAttr(imageUrl)}" alt="${escapeAttr(item.product.title)} buyer preview">` : ""}
      <h2>Publish ${escapeHtml(item.product.title)} at ${formatNairaSymbol(variant.price)} with ${variant.quantityAvailable} available?</h2>
      <p>This is what buyers will see. A form save or photo upload cannot publish this draft.</p>
      <div class="order-action-bar">
        <form method="post" action="/seller/catalogue">
          ${csrfInput(csrfToken)}
          <input type="hidden" name="intent" value="publish">
          <input type="hidden" name="productId" value="${escapeAttr(item.product.id)}">
          <input type="hidden" name="publicationToken" value="${escapeAttr(token)}">
          <button class="primary" type="submit">Confirm publish</button>
        </form>
        <a class="secondary" href="/seller/catalogue">Cancel</a>
      </div>
    </section>
  `;
}

function sellerCatalogueHideReview(item: SellerCatalogueItem, token: string, csrfToken?: string): string {
  return `<section class="seller-panel" aria-label="Product visibility confirmation"><p class="eyebrow">Visibility review</p><h2>Hide ${escapeHtml(item.product.title)} from buyers?</h2><p>This product is currently published with ${item.availableForSale} available. Hiding it removes it from buyer discovery without deleting the draft or changing stock.</p><div class="order-action-bar"><form method="post" action="/seller/catalogue">${csrfInput(csrfToken)}<input type="hidden" name="intent" value="hide"><input type="hidden" name="productId" value="${escapeAttr(item.product.id)}"><input type="hidden" name="visibilityToken" value="${escapeAttr(token)}"><button class="primary" type="submit">Hide from buyers</button></form><a class="secondary" href="/seller/catalogue">Cancel</a></div></section>`;
}

function sellerCatalogueStockReview(item: SellerCatalogueItem, variantId: string, stock: number, token: string, csrfToken?: string): string {
  const variant = item.variants.find((candidate) => candidate.id === variantId);
  if (!variant) return "";
  return `<section class="seller-panel" aria-label="Stock change confirmation"><p class="eyebrow">Stock review</p><h2>Change ${escapeHtml(item.product.title)} stock from ${variant.quantityAvailable} to ${stock}?</h2><p>Buyer availability changes only after you confirm this exact quantity.</p><div class="order-action-bar"><form method="post" action="/seller/catalogue">${csrfInput(csrfToken)}<input type="hidden" name="intent" value="stock"><input type="hidden" name="productId" value="${escapeAttr(item.product.id)}"><input type="hidden" name="variantId" value="${escapeAttr(variant.id)}"><input type="hidden" name="stock" value="${escapeAttr(String(stock))}"><input type="hidden" name="stockToken" value="${escapeAttr(token)}"><button class="primary" type="submit">Confirm stock</button></form><a class="secondary" href="/seller/catalogue#restock-${escapeAttr(item.product.id)}">Cancel</a></div></section>`;
}

function primaryVariant(item: SellerCatalogueItem): ProductVariantRecord | undefined {
  return item.variants[0];
}

function variantStatusCopy(variant: ProductVariantRecord): string {
  return `${titleCase(variant.status)} · ${variant.availableForSale} available after ${variant.reservedQuantity} reserved.`;
}

function groupDealJoinPanel(page: GroupDealPage): string {
  if (page.deal.status === "successful") {
    return `<p class="muted">The group reached its threshold. Neo created ${page.orders.length} ${page.orders.length === 1 ? "order" : "orders"} at the group price for joined buyers.</p>`;
  }

  if (page.deal.status === "expired") {
    return `<p class="muted">This group deal expired before enough buyers joined. You can still message the seller or shop the normal product page.</p>`;
  }

  if (page.deal.status === "cancelled") {
    return `<p class="muted">This group deal is no longer available.</p>`;
  }

  return `
    <form class="catalogue-form" method="post" action="${escapeAttr(groupDealPath(page))}">
      <label>Full name <input name="buyerName" autocomplete="name" required></label>
      <label>WhatsApp phone <input name="phoneNumber" autocomplete="tel" inputmode="tel" required></label>
      <label>Street address <input name="line1" autocomplete="street-address" required></label>
      <div class="field-row">
        <label>City <input name="city" autocomplete="address-level2" required></label>
        <label>State <input name="state" autocomplete="address-level1" required></label>
      </div>
      <button class="primary submit" type="submit">Join group deal</button>
    </form>
  `;
}

function groupDealPanelTitle(page: GroupDealPage): string {
  if (page.deal.status === "successful") {
    return "Group unlocked";
  }

  if (page.deal.status === "expired") {
    return "Deal expired";
  }

  if (page.deal.status === "cancelled") {
    return "Deal unavailable";
  }

  return "Join this group";
}

function groupDealTrustCopy(page: GroupDealPage): string {
  return page.merchant.verificationStatus === "verified" ? "Verified seller" : `${titleCase(page.merchant.kycLevel)} trust checks`;
}

function groupDealJoinNotice(result: GroupDealJoinResult): string {
  if (result.page.deal.status === "successful" && result.order) {
    return `Group unlocked. Your order ${result.order.orderNumber} was created at the group price.`;
  }

  if (result.page.deal.status === "successful") {
    return "Group unlocked. Orders were created at the group price.";
  }

  return `You joined this group deal. ${result.page.remainingToSuccess} more ${result.page.remainingToSuccess === 1 ? "buyer is" : "buyers are"} needed.`;
}

function productCard(storefront: PublicStorefront, result: CatalogueSearchResult): string {
  const image = safeImageUrl(result.product.images[0]);
  const productHref = `/stores/${encodeURIComponent(storefront.store.slug)}/products/${encodeURIComponent(result.product.id)}`;
  const checkoutHref = `${productHref}/checkout`;

  return `
    <article class="product-card">
      <a class="product-link" href="${escapeAttr(productHref)}">
        ${image ? `<img src="${escapeAttr(image)}" alt="${escapeAttr(result.product.title)}">` : `<div class="image-fallback">${escapeHtml(result.product.category)}</div>`}
        <span>${escapeHtml(result.product.title)}</span>
      </a>
      <p class="price">${formatPrice(result.variant.price, result.product.currency)}</p>
      <p>${result.availableForSale} available</p>
      <div class="card-actions">
        <a href="${escapeAttr(productHref)}">View product</a>
        <a href="${escapeAttr(checkoutHref)}">Order now</a>
      </div>
    </article>
  `;
}

function trustBadges(storefront: Pick<PublicStorefront, "merchant"> & { reviewSummary?: ReviewSummary }): string {
  const verification = storefront.merchant.verificationStatus === "verified" ? "Verified seller" : "Registered seller";
  const kyc = storefront.merchant.kycLevel === "none" ? "Basic trust checks pending" : `${titleCase(storefront.merchant.kycLevel)} checks`;
  const reviews = storefront.reviewSummary ? `<span>${escapeHtml(reviewSummaryBadge(storefront.reviewSummary))}</span>` : "";

  return `<span>${verification}</span><span>${kyc}</span>${reviews}<span>Payment updates in WhatsApp</span>`;
}

function reviewHighlights(title: string, summary: ReviewSummary, reviews: PublicReview[]): string {
  const body = reviews.length
    ? reviews
        .map(
          (review) => `
            <article>
              <h3>${escapeHtml(ratingCopy(review.rating))}</h3>
              <p>${escapeHtml(review.comment ?? "")}</p>
              <p class="muted">${escapeHtml(formatDateTime(review.createdAt))}</p>
            </article>
          `,
        )
        .join("")
    : `<p class="empty">No buyer reviews yet. Completed buyers can leave the first rating from their order page.</p>`;

  return `
    <section class="section-head">
      <h2>${escapeHtml(title)}</h2>
      <p>${escapeHtml(reviewSummaryCopy(summary))}</p>
    </section>
    <section class="info-grid">${body}</section>
  `;
}

function reviewSummaryBadge(summary: ReviewSummary): string {
  return summary.count > 0 ? `${formatRating(summary.averageRating)}/5 from ${summary.count} ${summary.count === 1 ? "review" : "reviews"}` : "No buyer reviews yet";
}

function reviewSummaryCopy(summary: ReviewSummary): string {
  return summary.count > 0
    ? `${formatRating(summary.averageRating)} out of 5 from ${summary.count} verified ${summary.count === 1 ? "buyer review" : "buyer reviews"}.`
    : "No verified buyer reviews yet.";
}

function ratingCopy(rating: number): string {
  return `${rating}/5`;
}

function formatRating(rating: number | undefined): string {
  return (rating ?? 0).toFixed(1);
}

/**
 * The single public Neo WhatsApp number behind "Message Neo" on the parent page. It is
 * deliberately separate from PUBLIC_WHATSAPP_PHONE_NUMBER, which is the Commerce sender:
 * the parent page speaks for all of Neo, so it may only link to a number that routes
 * everything (issue #87). Unset or malformed hides the button and says so instead of
 * linking to the wrong conversation.
 */
export function neoWhatsAppDigits(env: Pick<RuntimeEnv, "NEO_WHATSAPP_PHONE_NUMBER">): string | undefined {
  const digits = env.NEO_WHATSAPP_PHONE_NUMBER?.replace(/\D/g, "");
  return digits && digits.length >= 8 && digits.length <= 15 ? digits : undefined;
}

function parentLandingPage(env: RuntimeEnv): string {
  const digits = neoWhatsAppDigits(env);
  return NEO_LANDING_PAGE
    .replaceAll("__NEO_PARENT_ORIGIN__", new URL(neoParentSiteUrl(env)).origin)
    .replaceAll("__NEO_PARENT_SITE_URL__", neoHomeHref(env))
    .replace("__NEO_CHAT_LINK__", digits ? `href="${escapeHtml(whatsappLink(digits, "Hi Neo"))}"` : "hidden")
    .replace("__NEO_CHAT_NOTE__", digits ? "" : '<p class="chat-note">You can’t message Neo from this page yet.</p>')
    .replaceAll("__NEO_DOCS_URL__", documentationPath(env));
}

function neoBrandHostnames(env: RuntimeEnv): NeoBrandHostnames {
  return {
    parent: new URL(neoParentSiteUrl(env)).hostname,
    commerce: new URL(neoCommerceSiteUrl(env)).hostname,
    homes: new URL(neoHomesSiteUrl(env)).hostname,
    legacyCommerce: neoLegacyCommerceSiteUrl(env) ? new URL(neoLegacyCommerceSiteUrl(env)!).hostname : undefined,
  };
}

/** Only the Commerce host has pages of its own to index: its legal pages. Homes points at the parent site. */
function seoOrigin(env: RuntimeEnv, hostname: string | undefined, hosts: NeoBrandHostnames): string {
  return neoBrandForHostname(hostname, hosts) === "commerce" ? neoCommerceSiteUrl(env) : neoParentSiteUrl(env);
}

function robotsText(env: RuntimeEnv, hostname: string | undefined, hosts: NeoBrandHostnames): string {
  const origin = seoOrigin(env, hostname, hosts);
  return `User-agent: *\nAllow: /\nSitemap: ${origin}/sitemap.xml\n`;
}

function sitemapXml(env: RuntimeEnv, hostname: string | undefined, hosts: NeoBrandHostnames): string {
  const origin = seoOrigin(env, hostname, hosts);
  const legalPaths = ["/privacy", "/terms", "/data-deletion"];
  const paths = neoBrandForHostname(hostname, hosts) === "commerce" ? legalPaths : ["/", ...legalPaths];
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${paths.map((path) => `<url><loc>${escapeHtml(new URL(path, `${origin}/`).toString())}</loc></url>`).join("")}</urlset>\n`;
}

/** Personal selling and buying: Neo is the only customer-facing name. */
function personalShell(title: string, body: string): string {
  return pageShell(title, body, "neo");
}

function pageShell(title: string, body: string, brandId: "commerce" | "neo" = "commerce"): string {
  const brand = neoBrand(brandId);
  const webProductLabel = brand.name.replace(/^Neo\s*/, "");
  const description = `${brand.name}: ${title}`;
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="description" content="${escapeAttr(description)}">
  <meta property="og:title" content="${escapeAttr(brand.name)}">
  <meta property="og:description" content="${escapeAttr(description)}">
  <meta property="og:image" content="/assets/brand/neo/neo-logo.png">
  <title>${escapeHtml(`${brand.name} | ${title}`)}</title>
  <meta name="theme-color" content="${brand.themeColor}">
  <link rel="icon" type="image/png" href="/assets/brand/neo/neo-mark.png">
  <link rel="stylesheet" href="/assets/web/neo-web-system.css?v=20270101-1">
  <style>
    ${TYPOGRAPHY_CSS}
    :root { color-scheme: light; --ink: #17211c; --muted: #5d665f; --line: #dfe5dd; --paper: #fbfcf8; --panel: #ffffff; --trust: #176b45; --sun: #b86b10; --soft: #eef4ef; }
    * { box-sizing: border-box; }
    body { margin: 0; font: var(--neo-weight-regular) var(--neo-text-body)/var(--neo-leading-body) var(--neo-font-sans); color: var(--ink); background: var(--paper); }
    .site-brand { width: min(1120px, 100%); margin: 0 auto; padding: 14px 16px 0; }
    .site-brand a { display: inline-flex; align-items: center; color: var(--ink); text-decoration: none; }
    .neo-mark { width: 42px; height: 42px; overflow: hidden; border-radius: 8px; background: transparent; }
    .neo-mark img { width: 100%; height: 100%; object-fit: contain; }
    main { width: min(1120px, 100%); margin: 0 auto; padding: 16px; }
    h1, h2, p { margin: 0; }
    h1 { font-size: var(--neo-text-title); font-weight: var(--neo-weight-strong); line-height: var(--neo-leading-display); letter-spacing: var(--neo-tracking-display); max-width: 880px; overflow-wrap: anywhere; }
    h2 { font-size: var(--neo-text-subhead); font-weight: var(--neo-weight-strong); line-height: var(--neo-leading-heading); letter-spacing: var(--neo-tracking-heading); }
    h3 { font-size: var(--neo-text-body); line-height: var(--neo-leading-heading); }
    h3, strong, b, th { font-weight: var(--neo-weight-strong); }
    a { color: inherit; }
    .store-head { padding: 24px 0 20px; border-bottom: 1px solid var(--line); }
    .eyebrow { color: var(--sun); font-weight: 600; text-transform: uppercase; font-size: var(--neo-text-caption); letter-spacing: .06em; }
    .lede { margin-top: 14px; color: var(--muted); max-width: 700px; font-size: var(--neo-text-lead); line-height: 1.45; }
    .badges { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 16px; }
    .badges span { border: 1px solid var(--line); background: var(--soft); border-radius: 999px; padding: 7px 10px; font-size: .86rem; color: #26362d; }
    .actions, .card-actions { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 18px; }
    .primary, .secondary, .card-actions a { border-radius: 8px; padding: 12px 14px; text-decoration: none; font-weight: 600; }
    .primary { background: var(--trust); color: white; }
    .secondary, .card-actions a { border: 1px solid var(--line); background: white; }
    .section-head { display: grid; align-items: end; gap: 8px; margin: 24px 0 12px; }
    .section-head p, .stock, .product-card p, .crumb { color: var(--muted); }
    .product-grid { display: grid; gap: 12px; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); }
    .product-card { border: 1px solid var(--line); background: var(--panel); border-radius: 8px; padding: 10px; }
    .product-link { display: grid; gap: 10px; text-decoration: none; font-weight: 600; }
    .product-card img, .hero-image, .image-fallback { width: 100%; aspect-ratio: 4 / 3; border-radius: 6px; object-fit: cover; background: #e9eee6; }
    .image-fallback { display: grid; place-items: center; color: var(--muted); text-transform: uppercase; font-weight: 600; }
    .price { margin-top: 10px; color: var(--trust); font-weight: 600; font-size: 1.2rem; }
    .price-row { display: flex; flex-wrap: wrap; gap: 14px; margin-top: 16px; align-items: end; }
    .price-row span, .price-row strong { display: grid; gap: 4px; }
    .price-row small { color: var(--muted); font-size: .72rem; text-transform: uppercase; font-weight: 600; }
    .price-row strong { color: var(--trust); font-size: 1.4rem; }
    .product-detail { display: grid; gap: 18px; padding-top: 12px; }
    .detail-copy { align-self: center; }
    .info-grid { display: grid; gap: 12px; margin-top: 18px; }
    .info-grid article { border-top: 1px solid var(--line); padding-top: 14px; }
    .info-grid p { margin-top: 8px; color: var(--muted); line-height: 1.55; }
    .crumb { margin: 8px 0 10px; }
    .empty { border: 1px solid var(--line); background: var(--panel); border-radius: 8px; padding: 16px; color: var(--muted); }
    .checkout-layout { display: grid; gap: 16px; }
    .checkout-form, .summary { border: 1px solid var(--line); background: var(--panel); border-radius: 8px; padding: 16px; }
    fieldset { border: 0; padding: 0; margin: 18px 0 0; display: grid; gap: 12px; }
    legend { font-weight: 600; margin-bottom: 4px; }
    label { display: grid; gap: 6px; color: var(--muted); font-weight: 600; }
    input, select { width: 100%; border: 1px solid var(--line); border-radius: 8px; padding: 12px; font: inherit; font-weight: var(--neo-weight-regular); color: var(--ink); background: white; }
    textarea { width: 100%; min-height: 120px; border: 1px solid var(--line); border-radius: 8px; padding: 12px; font: inherit; font-weight: var(--neo-weight-regular); color: var(--ink); background: white; resize: vertical; }
    .field-row { display: grid; gap: 12px; grid-template-columns: 1fr; }
    .submit { border: 0; margin-top: 18px; cursor: pointer; width: 100%; }
    .summary h2 { margin-bottom: 10px; }
    .muted { color: var(--muted); line-height: 1.55; margin-top: 10px; }
    .error { margin-top: 14px; border: 1px solid #d89a9a; background: #fff3f0; color: #7c2b20; border-radius: 8px; padding: 10px; }
    .success { margin-top: 14px; border: 1px solid #9bc9a9; background: #f1faf4; color: #176b45; border-radius: 8px; padding: 10px; }
    .deal-layout { display: grid; gap: 16px; margin-top: 18px; }
    .deal-progress { height: 12px; border-radius: 999px; background: var(--soft); border: 1px solid var(--line); overflow: hidden; }
    .deal-progress span { display: block; height: 100%; background: var(--trust); border-radius: inherit; }
    .tracker { margin-top: 24px; border-top: 1px solid var(--line); padding-top: 16px; }
    .timeline { list-style: none; margin: 14px 0 0; padding: 0; display: grid; gap: 10px; }
    .timeline li { border-left: 4px solid var(--line); padding: 4px 0 6px 12px; }
    .timeline li.done { border-color: var(--trust); }
    .timeline li.current { border-color: var(--sun); }
    .timeline strong, .timeline span { display: block; }
    .timeline span { color: var(--muted); margin-top: 4px; line-height: 1.5; }
    .chip-grid { display: grid; gap: 8px; grid-template-columns: repeat(auto-fit, minmax(130px, 1fr)); }
    .chip { border: 1px solid var(--line); border-radius: 999px; padding: 10px 12px; color: var(--ink); background: var(--soft); }
    .chip input { width: auto; margin-right: 6px; }
    .upload-preview { display: flex; align-items: center; justify-content: space-between; gap: 12px; border: 1px solid var(--line); background: var(--soft); border-radius: 8px; padding: 12px; }
    .rating-stars { display: flex; flex-direction: row; flex-wrap: wrap; gap: 8px; }
    .rating-stars legend { flex-basis: 100%; }
    .rating-stars label { cursor: pointer; }
    .rating-stars input { position: absolute; opacity: 0; pointer-events: none; }
    .rating-stars span[aria-hidden="true"] { display: grid; place-items: center; width: 52px; height: 52px; border: 1px solid var(--line); border-radius: 8px; color: var(--sun); background: white; font-size: 2rem; }
    .rating-stars input:checked + span, .rating-stars label:focus-within span[aria-hidden="true"] { border-color: var(--trust); background: var(--soft); outline: 2px solid var(--trust); }
    .sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
    .consent { grid-template-columns: auto 1fr; align-items: start; border-radius: 8px; line-height: 1.4; }
    .consent input { margin-top: 3px; }
    .order-mini { border: 1px solid var(--line); background: var(--soft); border-radius: 8px; padding: 12px; color: var(--ink); font-weight: 600; }
    .seller-auth { display: grid; gap: 18px; padding: 24px 0; }
    .seller-shell { display: grid; gap: 16px; }
    .seller-sidebar { display: flex; gap: 8px; overflow-x: auto; border-bottom: 1px solid var(--line); padding-bottom: 12px; }
    .seller-sidebar strong { margin-right: 8px; white-space: nowrap; }
    .seller-sidebar a, .seller-sidebar span { flex: 0 0 auto; border: 1px solid var(--line); border-radius: 999px; padding: 8px 10px; text-decoration: none; color: var(--muted); background: white; font-size: .9rem; }
    .seller-sidebar a[aria-current="page"] { background: var(--trust); color: white; border-color: var(--trust); }
    .seller-main { min-width: 0; }
    .seller-topline { display: grid; gap: 12px; padding: 8px 0 18px; border-bottom: 1px solid var(--line); }
    .seller-status { display: flex; flex-wrap: wrap; gap: 8px; align-content: start; }
    .seller-status span { border: 1px solid var(--line); background: var(--soft); border-radius: 999px; padding: 8px 10px; font-weight: 600; }
    .seller-metrics, .seller-next-grid { display: grid; gap: 12px; margin-top: 16px; }
    .seller-metrics article, .seller-next-grid article, .seller-panel { border: 1px solid var(--line); background: var(--panel); border-radius: 8px; padding: 14px; }
    .seller-metrics span { color: var(--muted); font-size: .86rem; }
    .seller-metrics strong { display: block; margin-top: 6px; font-size: 1.25rem; overflow-wrap: anywhere; }
    .seller-panel { margin-top: 16px; }
    .seller-checklist { list-style: none; display: grid; gap: 10px; margin: 12px 0 0; padding: 0; }
    .seller-checklist li { border-left: 4px solid var(--line); padding: 8px 0 8px 12px; }
    .seller-checklist li.done { border-color: var(--trust); }
    .seller-checklist li.current { border-color: var(--sun); }
    .seller-checklist span, .seller-next-grid p { display: block; color: var(--muted); margin-top: 4px; line-height: 1.45; }
    .catalogue-grid, .catalogue-list { display: grid; gap: 14px; margin-top: 16px; }
    .catalogue-form { display: grid; gap: 12px; }
    .catalogue-form.compact { margin-top: 12px; }
    .catalogue-card .section-head { margin: 0; align-items: start; }
    .catalogue-preview { display: block; width: 100%; max-height: 360px; object-fit: cover; border-radius: 16px; margin: 0 0 16px; background: var(--wash); }
    .seller-ai-panel ul { margin: 14px 0 0; padding-left: 18px; color: var(--muted); line-height: 1.55; }
    .inline-actions { display: flex; flex-wrap: wrap; gap: 8px; margin: 0; }
    .seller-filter-row, .order-action-bar { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 16px; }
    .seller-filter { border: 1px solid var(--line); border-radius: 999px; background: white; padding: 8px 10px; text-decoration: none; color: var(--muted); font-weight: 600; font-size: .9rem; }
    .seller-filter.active { border-color: var(--trust); background: var(--trust); color: white; }
    .seller-order-list, .seller-order-detail, .seller-payout-list { display: grid; gap: 12px; margin-top: 16px; }
    .seller-order-card .section-head, .seller-payout-card .section-head { margin: 0; align-items: start; }
    .order-status { border: 1px solid var(--line); border-radius: 999px; background: var(--soft); padding: 8px 10px; color: var(--trust); font-size: .86rem; font-weight: 600; white-space: nowrap; }
    .seller-order-items { display: grid; gap: 8px; margin-top: 12px; }
    .seller-order-items p, .order-status-strip { border-top: 1px solid var(--line); padding-top: 8px; }
    .seller-order-items p { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 8px; color: var(--muted); }
    .seller-order-items strong { color: var(--ink); }
    .order-status-strip { display: grid; gap: 6px; margin-top: 10px; color: var(--muted); font-size: .92rem; }
    .order-detail-link { display: inline-flex; margin-top: 10px; }
    button.primary, button.secondary { border: 0; cursor: pointer; font: inherit; }
    button.secondary { border: 1px solid var(--line); }
    .site-footer { width: min(1120px, 100%); margin: 36px auto 0; padding: 20px 16px 28px; border-top: 1px solid var(--line); display: flex; flex-wrap: wrap; gap: 16px; color: var(--muted); font-size: .9rem; }
    @media (min-width: 760px) {
      main { padding: 28px; }
      .section-head { display: flex; gap: 16px; }
      .product-detail { grid-template-columns: minmax(300px, 520px) 1fr; }
      .info-grid { grid-template-columns: repeat(3, 1fr); }
      .checkout-layout { grid-template-columns: minmax(360px, 1fr) 360px; align-items: start; }
      .deal-layout { grid-template-columns: minmax(360px, 1fr) 420px; align-items: start; }
      .field-row { grid-template-columns: 1fr 1fr; }
      .seller-auth { grid-template-columns: minmax(340px, 1fr) 420px; align-items: start; }
      .seller-shell { grid-template-columns: 220px 1fr; }
      .seller-sidebar { display: grid; align-content: start; overflow: visible; border: 0; border-right: 1px solid var(--line); padding: 8px 16px 0 0; }
      .seller-sidebar strong { margin: 0 0 10px; }
      .seller-sidebar a, .seller-sidebar span { border-radius: 8px; }
      .seller-topline { grid-template-columns: 1fr auto; align-items: start; }
      .seller-metrics, .seller-next-grid { grid-template-columns: repeat(3, 1fr); }
      .catalogue-grid { grid-template-columns: minmax(360px, 1fr) 360px; align-items: start; }
      .order-status-strip { grid-template-columns: repeat(3, minmax(0, 1fr)); }
    }
  </style>
</head>
<body class="neo-web neo-app-shell">
<header class="site-brand"><a class="neo-web-lockup" href="/" aria-label="Neo home"><span class="neo-mark"><img src="/assets/brand/neo/neo-mark.png" alt=""></span><span>Neo${webProductLabel ? ` <small>${escapeHtml(webProductLabel)}</small>` : ""}</span></a></header>
${body}
<footer class="site-footer"><span>Neo Commerce Labs Ltd</span><a href="/privacy">Privacy</a><a href="/terms">Terms</a><a href="/data-deletion">Delete my data</a></footer>
</body>
</html>`;
}

export { renderDocumentationHomePage } from "../shared/documentation";

function htmlResponse(body: string): WebResponse {
  return { status: 200, contentType: "text/html; charset=utf-8", body };
}

function textResponse(body: string): WebResponse {
  return { status: 200, contentType: "text/plain; charset=utf-8", body };
}

function xmlResponse(body: string): WebResponse {
  return { status: 200, contentType: "application/xml; charset=utf-8", body };
}

function htmlResponseWithStatus(status: number, body: string): WebResponse {
  return { status, contentType: "text/html; charset=utf-8", headers: { "Cache-Control": "private, no-store" }, body };
}

function redirectResponse(location: string, headers: Record<string, string> = {}, status = 303): WebResponse {
  return {
    status,
    contentType: "text/html; charset=utf-8",
    headers: { Location: location, ...headers },
    body: pageShell("Redirecting", `<main><p class="empty">Redirecting to <a href="${escapeAttr(location)}">${escapeHtml(location)}</a>.</p></main>`),
  };
}

function notFoundResponse(message: string): WebResponse {
  return { status: 404, contentType: "text/html; charset=utf-8", body: pageShell("Not found", `<main><p class="empty">${escapeHtml(message)}</p></main>`) };
}

function serverErrorResponse(message: string): WebResponse {
  return { status: 500, contentType: "text/html; charset=utf-8", body: pageShell("Server setup needed", `<main><p class="error" role="alert">${escapeHtml(message)}</p></main>`) };
}

function forbiddenResponse(message: string): WebResponse {
  return { status: 403, contentType: "text/html; charset=utf-8", body: pageShell("Sign in required", `<main><p class="error" role="alert">${escapeHtml(message)}</p></main>`) };
}

/** The stored rows a review is about, read by id, so any change to them outdates its confirmation. */
async function reviewedRows(db: AppDatabase, id: string, ...queries: string[]): Promise<string> {
  const rows: unknown[] = [];
  for (const query of queries) rows.push(await db.query(query, [id]));
  return JSON.stringify(rows);
}

async function adminReviewSpec(db: AppDatabase, env: RuntimeEnv, page: string, fields: URLSearchParams): Promise<(Pick<AdminReview, "heading" | "effect" | "confirm" | "danger"> & { state: string }) | undefined> {
  const value = (name: string) => fields.get(name) ?? "";
  if (page === "verification") {
    const row = (await adminVerificationQueuePage(db)).merchants.find((item) => item.id === value("merchantId"));
    const shop = row?.businessName ?? (await db.queryOne<{ business_name: string }>("SELECT business_name FROM merchants WHERE id = $1", [value("merchantId")]))?.business_name ?? "this shop";
    const verb = { approve: "Approve", reject: "Reject", suspend: "Suspend" }[value("decision")];
    return verb ? { state: await reviewedRows(db, value("merchantId"), "SELECT * FROM merchants WHERE id = $1"), heading: `${verb} ${shop}?`, confirm: `${verb} shop`, danger: verb !== "Approve",
      effect: `${verb === "Suspend" ? "Its verification is marked suspended" : verb === "Reject" ? "Its verification is rejected" : "The shop becomes verified"}, and a WhatsApp update is sent to it${value("note").trim() ? ", including your note" : ". You have not written a note, so it will get no explanation"}.` } : undefined;
  }
  if (page === "reconciliation") {
    const rows = (await adminPaymentReconciliationPage(db)).payments;
    const row = rows.find((item) => item.id === value("paymentId") || item.receipt?.id === value("receiptId"));
    const subject = row ? `${formatPrice(row.amount, row.currency)} for order ${row.orderNumber} (${row.neoReference})` : "this payment";
    const decision = value("decision");
    const confirms = decision === "confirm" || decision === "confirm_receipt";
    const paymentId = value("paymentId") || (await db.queryOne<{ payment_id: string }>("SELECT payment_id FROM payment_receipts WHERE id = $1", [value("receiptId")]))?.payment_id || "";
    return { state: await reviewedRows(db, paymentId, "SELECT * FROM payments WHERE id = $1", "SELECT * FROM payment_receipts WHERE payment_id = $1 ORDER BY id"), heading: confirms ? "Confirm this payment?" : decision === "reject_receipt" ? "Reject this receipt?" : "Mark this payment failed?",
      confirm: confirms ? "Confirm payment" : decision === "reject_receipt" ? "Reject receipt" : "Mark failed", danger: !confirms,
      effect: confirms ? `${subject} is recorded as paid and the order moves to Paid.` : decision === "reject_receipt" ? `The receipt for ${subject} is rejected.` : `${subject} is recorded as failed.` };
  }
  if (page === "disputes") {
    const item = (await adminDisputeCentrePage(db)).disputes.find((row) => row.id === value("returnCaseId"));
    const label = { merchant_response_requested: "Ask seller", approved: "Approve", rejected: "Reject", escalated: "Escalate" }[value("status")];
    return label ? { state: await reviewedRows(db, value("returnCaseId"), "SELECT * FROM return_cases WHERE id = $1"), heading: `${label}: ${item ? `${returnCaseReference(item)} on order ${item.orderNumber}` : "this case"}?`, confirm: label, danger: label === "Reject",
      effect: "The case changes and the resolution note is sent to both the buyer and the shop on WhatsApp." } : undefined;
  }
  if (page === "privacy") {
    const request = (await privacyRequestsForReview(db)).find((item) => item.id === value("requestId"));
    const code = request?.confirmationCode ?? "this request";
    const state = await reviewedRows(db, value("requestId"), "SELECT * FROM privacy_requests WHERE id = $1",
      "SELECT * FROM privacy_fulfilment_assessments WHERE privacy_request_id = $1 ORDER BY id");
    if (value("status") === "rejected") return { state, heading: `Reject deletion request ${code}?`, confirm: "Reject request", danger: true, effect: "The request is closed without deleting anything." };
    if (value("status") !== "completed") return undefined;
    return env.PRIVACY_FULFILMENT_EXECUTION_ENABLED === true
      ? { state, heading: `Delete data for ${code}?`, confirm: "Delete and complete", danger: true, effect: "Data is deleted or anonymised now. This cannot be undone. The request completes only if every check passes." }
      : { state, heading: `Run deletion checks for ${code}?`, confirm: "Run checks", effect: "The checks run and their results are recorded. Deletion is switched off here, so no data is removed." };
  }
  if (page === "support") {
    if (value("intent") !== "resume") return undefined;
    const item = (await supportQueueItems(db)).find((row) => row.supportCase.id === value("supportCaseId"));
    return { state: await reviewedRows(db, value("supportCaseId"), "SELECT * FROM support_cases WHERE id = $1"), heading: `Close ${item?.supportCase.reference ?? "this case"}?`, confirm: "Close case",
      effect: "Your resolution note is recorded. If Neo was paused for this case and no other open case holds the conversation, it can reply again." };
  }
  if (page === "payout-verification") {
    const label = { approve: "Approve this payout account", reject: "Reject this payout account", revoke: "Revoke payout eligibility", release_cooling: "End the waiting period" }[value("decision")];
    return label ? { state: await reviewedRows(db, value("ownerId"), "SELECT * FROM payout_eligibilities WHERE owner_id = $1 ORDER BY id",
      "SELECT * FROM payout_verification_reviews WHERE owner_id = $1 ORDER BY id"), heading: `${label}?`, confirm: label, danger: value("decision") === "reject" || value("decision") === "revoke",
      effect: "This changes whether the owner can receive payouts. No money is sent." } : undefined;
  }
  if (page === "payout-execution") {
    const action = value("action");
    if (action === "reopen") {
      const stopped = (await payoutReconciliationOperationsPage(db)).stopped.find((row) => row.payout.id === value("payoutId"));
      return { state: await reviewedRows(db, value("payoutId"), "SELECT * FROM payouts WHERE id = $1", "SELECT * FROM payout_transfer_attempts WHERE payout_id = $1 ORDER BY id") + stopped?.canReopen, heading: "Allow a new payout attempt?", confirm: "Allow a new attempt", effect: "The payout returns to the normal checks and its owner must confirm it again. No money is sent now." };
    }
    if (action !== "resolve_paid" && action !== "resolve_failed") return undefined;
    const attempt = (await payoutReconciliationOperationsPage(db)).attempts.find((item) => item.id === value("attemptId"));
    const subject = attempt ? `${formatPrice(attempt.amount, attempt.currency)} to a ${attempt.ownerType}` : "this transfer";
    const paid = action === "resolve_paid";
    return { state: await reviewedRows(db, value("attemptId"), "SELECT * FROM payout_transfer_attempts WHERE id = $1",
      "SELECT id FROM payout_reconciliation_evidence WHERE payout_transfer_attempt_id = $1 ORDER BY id"), heading: paid ? "Record this transfer as paid?" : "Record this transfer as failed?", confirm: paid ? "Record as paid" : "Record as failed", danger: !paid,
      effect: `${subject} is recorded as ${paid ? "paid" : "failed"} in the ledger${value("manualException") === "true" && !value("providerReference").trim() ? " without a provider reference, as an audited exception" : ""}. Check the provider's records first.` };
  }
  if (page === "financial-reconciliation" && value("action") === "resolve") {
    const item = (await financialReconciliationOperationsPage(db)).cases.find((row) => row.id === value("caseId"));
    return { state: await reviewedRows(db, value("caseId"), "SELECT * FROM financial_reconciliation_cases WHERE id = $1"), heading: "Resolve this settlement case?", confirm: "Resolve case",
      effect: `The case closes with the chosen balanced period as evidence.${item?.severity === "critical" ? " The payout block from this case is lifted." : ""}` };
  }
  if (page === "payment-adjustments") {
    // An unknown payment goes straight to the service, which says so; there is nothing to review.
    const payment = await db.queryOne<{ amount: number; currency: string }>("SELECT amount, currency FROM payments WHERE id = $1", [value("paymentId").trim()]);
    if (!payment) return undefined;
    const amount = value("amount").trim();
    if (amount) {
      try { parseNairaInput(amount, "Refund amount"); } catch { return undefined; }
    }
    return { state: await reviewedRows(db, value("paymentId").trim(), "SELECT * FROM payments WHERE id = $1",
      "SELECT * FROM payment_adjustment_attempts WHERE payment_id = $1 ORDER BY id", "SELECT id FROM payment_adjustment_evidence WHERE payment_id = $1 ORDER BY id"), heading: "Queue this refund?", confirm: "Queue refund", danger: true,
      effect: `${value("amount").trim() ? `A refund of NGN ${value("amount").trim()}` : "A refund of the whole remaining value"} is queued for the payment provider on a payment of ${formatPrice(payment.amount, payment.currency)}.` };
  }
  return undefined;
}

function adminHasRole(session: AdminSessionContext, roles: readonly UserRole[]): boolean {
  return roles.includes(session.role);
}

function csrfInput(token: string | undefined): string {
  return token ? `<input type="hidden" name="${CSRF_FIELD_NAME}" value="${escapeAttr(token)}">` : "";
}

function csrfFailureResponse(rawBody: WebRequestBody, session: { session: { id: string } }, secret: string | undefined, contentType?: string): WebResponse | undefined {
  const form = parseIncomingForm(rawBody, contentType);
  return validCsrfToken(form.get(CSRF_FIELD_NAME), session.session.id, secret) ? undefined : forbiddenResponse("Security check failed. Refresh the page and try again.");
}

function csrfTokenForSession(sessionId: string, secret: string | undefined): string {
  return sessionCsrfToken(sessionId, secret);
}

function validCsrfToken(token: string | null, sessionId: string, secret: string | undefined): boolean {
  if (!token) {
    return false;
  }

  return safeEqual(token, csrfTokenForSession(sessionId, secret));
}

function csrfSignature(sessionId: string, secret: string | undefined): string {
  return createHmac("sha256", required(secret, "AUTH_SESSION_SECRET")).update(`csrf:${sessionId}`).digest("base64url");
}

function safeEqual(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

type ParsedIncomingForm = {
  files: Map<string, IncomingUploadFile>;
  get(name: string): string | null;
};

async function publishedProductImageResponse(db: AppDatabase, storage: UploadStorage, uploadId: string): Promise<WebResponse> {
  const upload = await findPrivateUpload(db, uploadId);
  if (!upload || upload.purpose !== "seller_product_image") return notFoundResponse("We could not find that product photo.");
  const path = productImagePath(upload);
  const candidates = await db.query<{ images_json: string }>(
    "SELECT images_json FROM products WHERE status = 'published' AND images_json LIKE $1",
    [`%${upload.id}%`],
  );
  const published = candidates.some((candidate) => {
    try {
      return (JSON.parse(candidate.images_json) as unknown[]).includes(path);
    } catch {
      return false;
    }
  });
  return published
    ? privateUploadResponse(db, storage, upload.id, { purpose: "seller_product_image" })
    : notFoundResponse("We could not find that published product photo.");
}

async function privateUploadResponse(
  db: AppDatabase,
  storage: UploadStorage,
  uploadId: string,
  constraint: { orderId?: string; ownerUserId?: string; purpose?: import("../shared/uploads").PrivateUploadPurpose } = {},
): Promise<WebResponse> {
  const upload = await findPrivateUpload(db, uploadId);

  if (!upload) {
    return notFoundResponse("We could not find that uploaded file.");
  }

  if (constraint.orderId && upload.orderId !== constraint.orderId) {
    return forbiddenResponse("That uploaded file is not linked to this order.");
  }

  if (constraint.ownerUserId && upload.ownerUserId !== constraint.ownerUserId) {
    return forbiddenResponse("That uploaded file does not belong to this seller.");
  }

  if (constraint.purpose && upload.purpose !== constraint.purpose) {
    return forbiddenResponse("That uploaded file is not available for this purpose.");
  }

  return {
    status: 200,
    contentType: upload.contentType,
    body: await storage.get(upload.storageKey),
    headers: {
      "Cache-Control": "private, no-store",
      "Content-Disposition": `inline; filename="${headerFileName(upload.originalName)}"`,
    },
  };
}

function parseIncomingForm(rawBody: WebRequestBody, contentType: string | undefined): ParsedIncomingForm {
  if (Buffer.isBuffer(rawBody) && contentType?.toLowerCase().startsWith("multipart/form-data")) {
    return parseMultipartForm(rawBody, contentType);
  }

  const fields = new URLSearchParams(bodyText(rawBody));
  return { files: new Map(), get: (name) => fields.get(name) };
}

function parseMultipartForm(rawBody: Buffer, contentType: string): ParsedIncomingForm {
  const boundary = multipartBoundary(contentType);
  const fields = new URLSearchParams();
  const files = new Map<string, IncomingUploadFile>();

  for (let part of rawBody.toString("latin1").split(`--${boundary}`)) {
    if (!part || part === "--" || part === "--\r\n") {
      continue;
    }

    if (part.startsWith("\r\n")) part = part.slice(2);
    if (part.endsWith("\r\n")) part = part.slice(0, -2);
    if (part.endsWith("--")) part = part.slice(0, -2);

    const headerEnd = part.indexOf("\r\n\r\n");
    if (headerEnd < 0) {
      continue;
    }

    const headers = multipartHeaders(part.slice(0, headerEnd));
    const disposition = headers.get("content-disposition") ?? "";
    const name = multipartDispositionValue(disposition, "name");
    if (!name) {
      continue;
    }

    const content = part.slice(headerEnd + 4);
    const fileName = multipartDispositionValue(disposition, "filename");

    if (fileName !== undefined) {
      files.set(name, {
        contentType: headers.get("content-type") ?? "application/octet-stream",
        data: Buffer.from(content, "latin1"),
        fileName,
      });
    } else {
      fields.append(name, Buffer.from(content, "latin1").toString("utf8"));
    }
  }

  return { files, get: (name) => fields.get(name) };
}

function requiredFormFile(form: ParsedIncomingForm, name: string, label: string): IncomingUploadFile {
  const file = form.files.get(name);

  if (!file?.fileName || file.data.byteLength === 0) {
    throw new Error(`${label} is required.`);
  }

  return file;
}

function bodyText(rawBody: WebRequestBody | undefined): string {
  return Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : rawBody ?? "";
}

function requestUploadStorage(env: RuntimeEnv, request: WebRequestContext | undefined): UploadStorage {
  return providerForWebSideEffect(env, request?.uploadStorage, () => createUploadStorageFromEnv(env), "upload storage");
}

function providerForWebSideEffect<T>(env: RuntimeEnv, injected: T | undefined, createLocal: () => T, label: string): T {
  if (injected) return injected;
  if (isRemoteDeployedEnv(env)) throw new Error(`Certified ${label} provider injection is required in ${env.APP_ENV}.`);
  return createLocal();
}

function orderUploadHref(order: Pick<OrderRecord, "orderNumber">, storedPath: string): string {
  const uploadId = privateUploadIdFromPath(storedPath);
  return uploadId ? `/orders/${encodeURIComponent(order.orderNumber)}/uploads/${encodeURIComponent(uploadId)}` : storedPath;
}

function adminUploadHref(storedPath: string): string {
  const uploadId = privateUploadIdFromPath(storedPath);
  return uploadId ? `/admin/uploads/${encodeURIComponent(uploadId)}` : storedPath;
}

function multipartBoundary(contentType: string): string {
  const match = /(?:^|;\s*)boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  const boundary = match?.[1] ?? match?.[2];

  if (!boundary) {
    throw new Error("Multipart form is missing a boundary.");
  }

  return boundary;
}

function multipartHeaders(headerBlock: string): Map<string, string> {
  const headers = new Map<string, string>();

  for (const line of headerBlock.split("\r\n")) {
    const separator = line.indexOf(":");
    if (separator > 0) {
      headers.set(line.slice(0, separator).trim().toLowerCase(), line.slice(separator + 1).trim());
    }
  }

  return headers;
}

function multipartDispositionValue(disposition: string, name: string): string | undefined {
  const match = new RegExp(`${name}="([^"]*)"`).exec(disposition);
  return match?.[1];
}

function headerFileName(value: string): string {
  return value.replace(/["\\\r\n]/g, "_");
}

function parseCheckoutForm(rawBody: string): CheckoutInput {
  const form = new URLSearchParams(rawBody);
  const paymentMethod = required(form.get("paymentMethod") ?? undefined, "Payment method");

  if (!isPaymentMethod(paymentMethod)) {
    throw new Error("Choose a supported payment method.");
  }

  return {
    buyerName: required(form.get("buyerName") ?? undefined, "Full name"),
    phoneNumber: requiredPhone(form.get("phoneNumber") ?? undefined),
    line1: required(form.get("line1") ?? undefined, "Street address"),
    city: required(form.get("city") ?? undefined, "City"),
    state: required(form.get("state") ?? undefined, "State"),
    quantity: checkoutQuantity(Number(form.get("quantity") ?? "1")),
    paymentMethod,
    affiliateCode: optionalText(form.get("affiliateCode") ?? undefined),
    checkoutKey: optionalText(form.get("checkoutKey") ?? undefined),
  };
}

function checkoutQuantity(value: number | undefined, availableForSale?: number): number {
  const quantity = value ?? 1;
  if (!Number.isInteger(quantity) || quantity < 1) throw new Error("Quantity must be a positive whole number.");
  if (availableForSale !== undefined && quantity > availableForSale) throw new Error(`Only ${availableForSale} currently available.`);
  return quantity;
}

function parseGroupDealJoinForm(rawBody: string): GroupDealJoinInput {
  const form = new URLSearchParams(rawBody);

  return {
    buyerName: required(form.get("buyerName") ?? undefined, "Full name"),
    phoneNumber: requiredPhone(form.get("phoneNumber") ?? undefined),
    line1: required(form.get("line1") ?? undefined, "Street address"),
    city: required(form.get("city") ?? undefined, "City"),
    state: required(form.get("state") ?? undefined, "State"),
  };
}

function parseSellerWaitlistForm(rawBody: string): SellerWaitlistInput {
  const form = new URLSearchParams(rawBody);

  return {
    phoneNumber: required(form.get("phoneNumber") ?? undefined, "WhatsApp phone"),
    consent: form.get("consent") === "yes",
    source: optionalText(form.get("source") ?? undefined),
  };
}

function parseDisputeForm(rawBody: WebRequestBody, contentType: string | undefined): DisputeFormInput {
  const form = parseIncomingForm(rawBody, contentType);
  const type = required(form.get("issueType") ?? undefined, "Issue type");

  if (!isDisputeType(type)) {
    throw new Error("Choose a supported issue type.");
  }

  return {
    buyerPhoneNumber: requiredPhone(form.get("buyerPhoneNumber") ?? undefined),
    type,
    buyerClaim: required(form.get("buyerClaim") ?? undefined, "Issue details"),
    evidenceFile: requiredFormFile(form, "evidenceFile", "Evidence file"),
  };
}

function parseSellerProductForm(form: Pick<ParsedIncomingForm, "get">) {
  return {
    title: required(form.get("title") ?? undefined, "Product title"),
    category: required(form.get("category") ?? undefined, "Product category"),
    description: form.get("description")?.trim() || undefined,
    price: parseNairaInput(form.get("priceNaira") ?? undefined, "Product price"),
    stock: parseWholeNumberInput(form.get("stock") ?? undefined, "Stock"),
    variantName: required(form.get("variantName") ?? undefined, "Variant name"),
    sku: form.get("sku")?.trim() || undefined,
  };
}

function optionalFormFile(form: ParsedIncomingForm, name: string): IncomingUploadFile | undefined {
  const file = form.files.get(name);
  return file?.fileName && file.data.byteLength > 0 ? file : undefined;
}

async function createSellerProductImage(
  db: AppDatabase,
  storage: UploadStorage | undefined,
  ownerUserId: string,
  file: IncomingUploadFile,
) {
  if (!storage) throw new Error("Product photo storage is unavailable. Save the draft and try the photo again later.");
  return createPrivateUpload(db, storage, { file, ownerUserId, purpose: "seller_product_image" });
}

async function removeSellerProductImage(
  db: AppDatabase,
  storage: UploadStorage | undefined,
  ownerUserId: string,
  path: string,
): Promise<void> {
  const uploadId = productImageIdFromPath(path);
  if (!uploadId || !storage) return;
  const upload = await findPrivateUpload(db, uploadId);
  if (upload?.ownerUserId === ownerUserId && upload.purpose === "seller_product_image") {
    await removePrivateUpload(db, storage, upload.id);
  }
}

function parseOrderStatusFilter(value: string | null): OrderStatus | undefined {
  if (!value) {
    return undefined;
  }

  return isOrderStatus(value) ? value : undefined;
}

function sellerCatalogueNotice(value: string | null): string | undefined {
  return {
    draft_saved: "Draft saved. You can continue editing it at any time.",
    photo_added: "Photo uploaded. This is the current primary image.",
    photo_removed: "Photo removed. Add a clear product photo before publishing.",
    changes_saved: "Draft changes saved.",
    stock_saved: "Stock updated after confirmation.",
  }[value ?? ""];
}

function sellerCatalogNotice(value: string | null): string | undefined {
  return {
    authorized: "Meta business authorized. Choose an accessible catalog to preview.",
    preview: "Preview ready. Review every item and issue before creating drafts.",
    imported: "Import complete. Products remain unpublished drafts until you review and confirm each publication.",
    cancelled: "Catalog preview cancelled. No products were imported.",
    disconnected: "Meta business disconnected. Remote access was revoked and Neo purged the stored token.",
  }[value ?? ""];
}

function sellerCatalogDisconnectToken(
  page: SellerCatalogConnectionPage,
  sessionId: string,
  secret: string,
): string {
  const connection = page.connection;
  if (!connection || connection.status === "revoked") throw new Error("No active Meta catalog connection can be disconnected.");
  return createHmac("sha256", required(secret, "AUTH_SESSION_SECRET"))
    .update([
      "seller-catalog-disconnect-v1",
      sessionId,
      page.user.id,
      page.merchant.id,
      page.store?.id ?? "",
      connection.id,
      connection.businessId,
      connection.status,
      connection.updatedAt,
    ].join(":"))
    .digest("base64url");
}

function isValidSellerCatalogDisconnectToken(
  page: SellerCatalogConnectionPage,
  sessionId: string,
  secret: string,
  token: string,
): boolean {
  if (!token) return false;
  try {
    return safeEqual(token, sellerCatalogDisconnectToken(page, sessionId, secret));
  } catch {
    return false;
  }
}

function mockCatalogueSuggestion(input: ReturnType<typeof parseSellerProductForm>, page: SellerCataloguePage): Record<string, unknown> {
  return {
    provider: "mock",
    source: "seller_dashboard",
    suggestedTitle: input.title,
    suggestedCategory: input.category || page.merchant.category,
    note: "Keep the title searchable, price in naira, and stock current.",
  };
}

function parseNairaInput(value: string | undefined, label: string): number {
  const raw = required(value, label).replace(/[₦,\s]/g, "");
  const amount = Number(raw);

  if (!Number.isFinite(amount) || amount < 0) {
    throw new Error(`${label} must be a valid naira amount.`);
  }

  return Math.round(amount * 100);
}

function parseWholeNumberInput(value: string | undefined, label: string): number {
  const raw = required(value, label);
  const amount = Number(raw);

  if (!Number.isSafeInteger(amount) || amount < 0) {
    throw new Error(`${label} must be a whole number.`);
  }

  return amount;
}

async function findOrCreateBuyer(db: AppDatabase, phoneNumber: string, buyerName: string): Promise<UserRecord> {
  const existing = await findUserByPhoneNumber(db, phoneNumber);

  if (existing) {
    return existing.roles.includes("buyer") ? existing : await addUserRole(db, existing.id, "buyer");
  }

  return await createUser(db, {
    phoneNumber,
    name: buyerName,
    roles: ["buyer"],
  });
}

function productPath(page: PublicProductPage, affiliateCode?: string): string {
  const path = `/stores/${encodeURIComponent(page.store.slug)}/products/${encodeURIComponent(page.selected.product.id)}`;
  return affiliateCode ? `${path}?ref=${encodeURIComponent(affiliateCode)}` : path;
}

function checkoutPath(page: PublicProductPage, affiliateCode?: string): string {
  const path = `${productPath(page)}/checkout`;
  return affiliateCode ? `${path}?ref=${encodeURIComponent(affiliateCode)}` : path;
}

function groupDealPath(page: Pick<GroupDealPage, "deal">): string {
  return `/deals/${encodeURIComponent(page.deal.code)}`;
}

function whatsappLink(phoneNumber: string, text: string): string {
  return `https://wa.me/${phoneNumber.replace(/\D/g, "")}?text=${encodeURIComponent(text)}`;
}

function neoWhatsAppLink(phoneNumber: string | undefined, text: string): string {
  return phoneNumber ? whatsappLink(phoneNumber, text) : whatsappShareLink(text);
}

function whatsappShareLink(text: string): string {
  return `https://wa.me/?text=${encodeURIComponent(text)}`;
}

function formatPrice(amountMinor: number, currency: string): string {
  return `${currency} ${(amountMinor / 100).toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function formatNairaSymbol(amountMinor: number): string {
  return `₦${(amountMinor / 100).toLocaleString("en-NG", { minimumFractionDigits: amountMinor % 100 === 0 ? 0 : 2, maximumFractionDigits: 2 })}`;
}

function nairaInputValue(amountMinor: number): string {
  return String(amountMinor / 100);
}

function safeImageUrl(value: string | undefined): string | undefined {
  if (!value) {
    return undefined;
  }

  const productImageId = productImageIdFromPath(value);
  if (productImageId) return productImagePath(productImageId);

  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

function sellerProductImagePreviewUrl(value: string | undefined): string | undefined {
  const productImageId = value ? productImageIdFromPath(value) : undefined;
  return productImageId ? `/seller/catalogue/images/${encodeURIComponent(productImageId)}` : safeImageUrl(value);
}

function sellerProductImageControl(currentImage: string | undefined, guidance: string): string {
  const preview = sellerProductImagePreviewUrl(currentImage);
  return `<fieldset class="product-image-control" data-product-image-control>
    <legend>Product photo</legend>
    <p class="muted">${escapeHtml(guidance)}</p>
    <img class="catalogue-preview" data-photo-preview ${preview ? `src="${escapeAttr(preview)}"` : ""} alt="Product photo preview" ${preview ? "" : "hidden"}>
    <label>${preview ? "Replace photo" : "Add photo"} <input name="productImage" type="file" accept="image/jpeg,image/png,image/webp" data-photo-input></label>
    <p class="muted" role="status" data-photo-status>${preview ? "Current primary image." : "No photo selected. JPG, PNG, or WEBP up to 5 MB."}</p>
    <button class="secondary" type="submit" data-photo-submit disabled>Use this photo</button>
    ${preview ? `<label class="check"><input name="removePhoto" type="checkbox" value="yes"> Remove current photo when saving</label>` : ""}
  </fieldset>`;
}

function sellerProductImageScript(): string {
  return `<script>
    const catalogueSearch = document.querySelector('[data-catalogue-search]');
    const catalogueStatus = document.querySelector('[data-catalogue-status]');
    const filterCatalogue = () => {
      const query = catalogueSearch instanceof HTMLInputElement ? catalogueSearch.value.trim().toLowerCase() : '';
      const status = catalogueStatus instanceof HTMLSelectElement ? catalogueStatus.value : '';
      document.querySelectorAll('[data-catalogue-card]').forEach((card) => {
        if (!(card instanceof HTMLElement)) return;
        const matchesQuery = !query || (card.dataset.title || '').includes(query);
        const matchesStatus = !status || card.dataset.status === status || (status === 'draft' && card.dataset.status !== 'published');
        card.hidden = !(matchesQuery && matchesStatus);
      });
    };
    catalogueSearch?.addEventListener('input', filterCatalogue);
    catalogueStatus?.addEventListener('change', filterCatalogue);
    document.querySelectorAll('[data-product-image-control]').forEach((control) => {
      const input = control.querySelector('[data-photo-input]');
      const preview = control.querySelector('[data-photo-preview]');
      const status = control.querySelector('[data-photo-status]');
      const submit = control.querySelector('[data-photo-submit]');
      if (!(input instanceof HTMLInputElement) || !(preview instanceof HTMLImageElement) || !(submit instanceof HTMLButtonElement)) return;
      input.addEventListener('change', () => {
        const file = input.files && input.files[0];
        if (!file) return;
        preview.src = URL.createObjectURL(file);
        preview.hidden = false;
        submit.disabled = false;
        if (status) status.textContent = 'Photo ready. Review the preview, then use this photo.';
      });
      control.closest('form')?.addEventListener('submit', () => {
        if (input.files && input.files[0] && status) status.textContent = 'Uploading photo…';
      });
    });
  </script>`;
}

function titleCase(value: string): string {
  return value
    .replaceAll("_", " ")
    .replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function orderTrackingPath(order: Pick<OrderRecord, "orderNumber">): string {
  return `/orders/${encodeURIComponent(order.orderNumber)}`;
}

function orderDisputePath(order: Pick<OrderRecord, "orderNumber">, issue?: DisputeType): string {
  const path = `/orders/${encodeURIComponent(order.orderNumber)}/dispute`;
  return issue ? `${path}?issue=${encodeURIComponent(issue)}` : path;
}

function disputeTypeFromUrl(url: URL): DisputeType | undefined {
  const issue = url.searchParams.get("issue") ?? "";
  return isDisputeType(issue) ? issue : undefined;
}

function buyerOrderContinuation(url: URL): BuyerOrderContinuation | undefined {
  return url.searchParams.get("next") === "dispute"
    ? { page: "dispute", issue: disputeTypeFromUrl(url) }
    : undefined;
}

function buyerOrderClaimPath(orderNumber: string, continuation?: BuyerOrderContinuation): string {
  const path = `/orders/${encodeURIComponent(orderNumber)}`;
  if (!continuation) return path;
  const query = new URLSearchParams({ next: continuation.page });
  if (continuation.issue) query.set("issue", continuation.issue);
  return `${path}?${query.toString()}`;
}

function buyerOrderVerifyPathForContinuation(
  challenge: Parameters<typeof buyerOrderVerifyPath>[0],
  continuation?: BuyerOrderContinuation,
): string {
  const path = buyerOrderVerifyPath(challenge);
  if (!continuation) return path;
  const query = new URLSearchParams({ next: continuation.page });
  if (continuation.issue) query.set("issue", continuation.issue);
  return `${path}&${query.toString()}`;
}

function orderReceiptPath(order: Pick<OrderRecord, "orderNumber">): string {
  return `/orders/${encodeURIComponent(order.orderNumber)}/receipt`;
}

function orderReviewPath(order: Pick<OrderRecord, "orderNumber">): string {
  return `/orders/${encodeURIComponent(order.orderNumber)}/review`;
}

function disputeTypeOption(type: DisputeType, selected?: DisputeType): string {
  return `<label class="chip"><input name="issueType" type="radio" value="${escapeAttr(type)}"${type === selected ? " checked" : ""} required> ${escapeHtml(disputeTypeLabel(type))}</label>`;
}

function disputeTypeLabel(type: DisputeType): string {
  const labels: Record<DisputeType, string> = {
    wrong_item: "Wrong item",
    damaged: "Damaged item",
    not_delivered: "Not delivered",
    late_delivery: "Late delivery",
    fake_product: "Fake product",
    missing_item: "Missing item",
    other: "Other issue",
  };
  return labels[type];
}

function returnCaseReference(returnCase: Pick<ReturnCaseRecord, "id">): string {
  return `DP-${returnCase.id.replaceAll("-", "").slice(0, 8).toUpperCase()}`;
}

/** A partly refunded payment still pays for its order, unless the order is stopped. */
function isOrderPaid(page: OrderTrackingPage): boolean {
  return page.payment?.status === "confirmed"
    || (page.payment?.status === "partially_refunded" && !["disputed", "refund_requested", "refunded", "cancelled"].includes(page.order.status));
}

function trackingLead(page: OrderTrackingPage): string {
  if (page.shipment?.status === "delivered") {
    return `Delivered from ${page.store.name}. If anything is wrong, message support while the return window is open.`;
  }

  if (page.shipment) {
    return `Your order from ${page.store.name} is with ${titleCase(page.shipment.provider)} delivery. We will update each step here.`;
  }

  if (isOrderPaid(page)) {
    return `Payment is confirmed. ${page.store.name} is preparing dispatch.`;
  }

  return `We are waiting for payment confirmation before ${page.store.name} dispatches this order.`;
}

function paymentStatusCopy(page: OrderTrackingPage): string {
  const payment = page.payment;

  if (!payment) {
    return "Payment has not started yet.";
  }

  if (payment.status === "confirmed") {
    return `Confirmed${payment.confirmedAt ? ` on ${formatDateTime(payment.confirmedAt)}` : ""}.`;
  }

  if (payment.status === "pending") {
    return "Waiting for transfer confirmation. Pay the exact amount and use the order reference.";
  }

  if (isOrderPaid(page)) {
    return "Partly refunded. The rest of the payment is still on this order.";
  }

  return `${titleCase(payment.status)}. Message support if you already paid.`;
}

function privateUploadInteractionScript(): string {
  return `<script>
    document.querySelectorAll('[data-private-upload]').forEach((form) => {
      const input = form.querySelector('[data-private-file]');
      const preview = form.querySelector('[data-upload-preview]');
      const name = form.querySelector('[data-upload-name]');
      const remove = form.querySelector('[data-remove-upload]');
      const progress = form.querySelector('[data-upload-progress]');
      if (!(input instanceof HTMLInputElement) || !(preview instanceof HTMLElement) || !(name instanceof HTMLElement)) return;
      const refresh = () => { const file = input.files?.[0]; preview.hidden = !file; name.textContent = file ? file.name : ''; };
      input.addEventListener('change', refresh);
      remove?.addEventListener('click', () => { input.value = ''; refresh(); input.focus(); });
      form.addEventListener('submit', () => { if (progress instanceof HTMLElement) progress.textContent = 'Uploading securely…'; });
    });
  </script>`;
}

function paymentProofPanel(page: OrderTrackingPage, csrfToken?: string): string {
  const payment = page.payment;

  if (!payment) {
    return "";
  }

  const receipt = page.paymentReceipt;

  if (isOrderPaid(page)) {
    return `
      <section class="seller-panel">
        <div class="section-head">
          <div>
            <h2>Payment proof</h2>
            <p>${receipt?.status === "confirmed" ? "Receipt reviewed and payment confirmed." : "Payment confirmed by Neo."}</p>
          </div>
          ${receipt ? `<a class="secondary" href="${escapeAttr(orderUploadHref(page.order, receipt.receiptUrl))}">View receipt</a>` : ""}
        </div>
      </section>
    `;
  }

  if (receipt?.status === "pending_review") {
    return `
      <section class="seller-panel">
        <div class="section-head">
          <div>
            <h2>Payment proof</h2>
            <p>Receipt uploaded on ${escapeHtml(formatDateTime(receipt.submittedAt))}. Neo ops is reviewing it before fulfillment moves forward.</p>
          </div>
          <a class="secondary" href="${escapeAttr(orderUploadHref(page.order, receipt.receiptUrl))}">View receipt</a>
        </div>
      </section>
    `;
  }

  const rejectedCopy = receipt?.status === "rejected" ? `<p class="error" role="alert">Receipt rejected${receipt.reviewNote ? `: ${escapeHtml(receipt.reviewNote)}` : "."}</p>` : "";

  return `
    <section class="seller-panel">
      <div class="section-head">
        <div>
          <h2>Payment proof</h2>
          <p>Upload a clear receipt after bank transfer. Neo reviews it before marking payment confirmed.</p>
        </div>
      </div>
      ${rejectedCopy}
      <form class="checkout-form" method="post" action="${escapeAttr(orderReceiptPath(page.order))}" enctype="multipart/form-data" data-private-upload>
        ${csrfInput(csrfToken)}
        <label>Receipt file <input name="receiptFile" type="file" accept="image/jpeg,image/png,image/webp,application/pdf" required data-private-file></label>
        <div class="upload-preview" data-upload-preview hidden><strong data-upload-name></strong><button class="secondary" type="button" data-remove-upload>Remove</button></div>
        <p class="muted">Upload only the receipt needed for this payment review. It is stored privately and will not be posted publicly.</p>
        <p class="muted" role="status" data-upload-progress></p>
        <button class="primary submit" type="submit">Submit payment proof</button>
      </form>
      ${privateUploadInteractionScript()}
    </section>
  `;
}

function orderReviewPanel(page: OrderTrackingPage, csrfToken?: string): string {
  if (page.review) {
    return `
      <section class="seller-panel">
        <div class="section-head">
          <div>
            <h2>Your review</h2>
            <p>${escapeHtml(ratingCopy(page.review.rating))}${page.review.comment ? ` - ${escapeHtml(page.review.comment)}` : ""}</p>
          </div>
        </div>
      </section>
    `;
  }

  if (!["delivered", "completed"].includes(page.order.status)) {
    return "";
  }

  return `
    <section class="seller-panel">
      <div class="section-head">
        <div>
          <h2>Review this order</h2>
          <p>Help the next buyer understand the seller, item, and delivery experience.</p>
        </div>
      </div>
      <form class="checkout-form" method="post" action="${escapeAttr(orderReviewPath(page.order))}">
        ${csrfInput(csrfToken)}
        <fieldset class="rating-stars"><legend>How would you rate this order from 1 to 5?</legend>${[1, 2, 3, 4, 5].map((rating) => `<label><input type="radio" name="rating" value="${rating}" required><span aria-hidden="true">★</span><span class="sr-only">${rating} star${rating === 1 ? "" : "s"}</span></label>`).join("")}</fieldset>
        <label>Add a short comment if you’d like <textarea name="comment" maxlength="500" rows="3" placeholder="Optional comment"></textarea></label>
        <div class="inline-actions"><button class="primary" type="submit">Submit review</button><a class="secondary" href="${escapeAttr(orderTrackingPath(page.order))}">Not now</a></div>
      </form>
    </section>
  `;
}

function deliveryStatusCopy(page: OrderTrackingPage): string {
  if (!page.shipment) {
    return isOrderPaid(page) ? "Courier not assigned yet. The seller is preparing dispatch." : "Courier is assigned after payment confirmation.";
  }

  return `${titleCase(page.shipment.status)}. Tracking ${page.shipment.trackingNumber}. Estimated ${page.shipment.promisedDeliveryWindow}.`;
}

function trackingTimeline(page: OrderTrackingPage): string {
  const items = [
    timelineItem("Order created", formatDateTime(page.order.createdAt), "done"),
    timelineItem(paymentTimelineTitle(page), paymentTimelineText(page), isOrderPaid(page) ? "done" : "current"),
  ];

  if (page.shipment) {
    items.push(timelineItem("Courier assigned", `${page.shipment.trackingNumber} - ${page.shipment.promisedDeliveryWindow}`, "done"));

    for (const event of page.trackingEvents) {
      const description = event.location ? `${event.description} - ${event.location}` : event.description;
      items.push(timelineItem(titleCase(event.status), `${description}. ${formatDateTime(event.occurredAt)}`, event.status === "delivered" ? "done" : "current"));
    }
  } else {
    items.push(timelineItem("Courier assignment", "We will show pickup and delivery updates once dispatch starts.", "pending"));
  }

  return `<ol class="timeline">${items.join("")}</ol>`;
}

function paymentTimelineTitle(page: OrderTrackingPage): string {
  if (isOrderPaid(page)) {
    return "Payment confirmed";
  }

  if (page.payment) {
    return "Payment pending";
  }

  return "Payment not started";
}

function paymentTimelineText(page: OrderTrackingPage): string {
  const payment = page.payment;

  if (!payment) {
    return "No payment record yet.";
  }

  if (isOrderPaid(page)) {
    return payment.confirmedAt ? formatDateTime(payment.confirmedAt) : "Confirmed by Neo.";
  }

  return `Reference ${payment.neoReference}`;
}

function timelineItem(title: string, text: string, status: "done" | "current" | "pending"): string {
  return `<li class="${status}"><strong>${escapeHtml(title)}</strong><span>${escapeHtml(text)}</span></li>`;
}

function formatDateTime(value: string): string {
  return new Intl.DateTimeFormat("en-NG", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "Africa/Lagos",
  }).format(new Date(value));
}

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

function escapeAttr(value: string): string {
  return escapeHtml(value);
}

function required(value: string | undefined, label: string): string {
  const trimmed = value?.trim();

  if (!trimmed) {
    throw new Error(`${label} is required.`);
  }

  return trimmed;
}

function optionalText(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function requiredPhone(value: string | undefined): string {
  return normalizeNigerianWhatsAppPhone(required(value, "WhatsApp phone"));
}
