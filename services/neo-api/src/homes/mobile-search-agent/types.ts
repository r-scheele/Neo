/**
 * Neo Homes mobile — search-agent generative UI contract.
 *
 * This module owns the generative UI *host* contract: the allowlisted card
 * schema, the application-owned action envelope, and the action handlers the
 * app is allowed to invoke. It never renders model-provided code and never
 * lets a model skip durable confirmation.
 *
 * The shapes below mirror the shared foundation contract
 * (`SHARED_CONTRACT.md` section 4). The route context mirrors the shared
 * feature-handler contract (`SHARED_CONTRACT.md` section 2) so the foundation
 * entrypoint can register this module without editing it.
 */

export const HOMES_GENERATIVE_CARD_TYPES = [
  "search_criteria_card",
  "budget_rent_fee_card",
  "search_review_confirm_card",
  "search_status_controls_card",
  "match_explanation_card",
  "map_pin_distance_card",
  "apartment_detail_preview_card",
  "route_distance_amenities_card",
  "listing_draft_review_card",
  "listing_missing_fields_card",
  "interest_confirm_card",
  "mutual_consent_card",
  "connection_status_card",
  "inspection_agent_card",
  "listing_trust_badge_card",
  "alert_consent_card",
  "privacy_report_card",
  "urgency_pass_offer_card",
] as const;

export type HomesGenerativeCardType = (typeof HOMES_GENERATIVE_CARD_TYPES)[number];

export function isHomesGenerativeCardType(value: unknown): value is HomesGenerativeCardType {
  return typeof value === "string" && (HOMES_GENERATIVE_CARD_TYPES as readonly string[]).includes(value);
}

/**
 * The allowlist of actions a card may offer. Every entry is handled by the
 * application (this module or the app), never by a model.
 */
export const HOMES_GENERATIVE_ACTION_TYPES = [
  "homes.search.set_criteria",
  "homes.search.set_budget",
  "homes.search.consent_alerts",
  "homes.search.stage_action",
  "homes.search.confirm_action",
  "homes.search.start_new",
  "homes.match.decline",
  "homes.ui.navigate",
] as const;

export type HomesGenerativeActionType = (typeof HOMES_GENERATIVE_ACTION_TYPES)[number];

export function isHomesGenerativeActionType(value: unknown): value is HomesGenerativeActionType {
  return typeof value === "string" && (HOMES_GENERATIVE_ACTION_TYPES as readonly string[]).includes(value);
}

export type HomesGenerativeActionEnvelope = {
  actionType: string;
  subjectId?: string;
  version?: number;
  confirmationId?: string;
  idempotencyKey: string;
  payload: Record<string, unknown>;
};

export type HomesGenerativeCardAction = {
  id: string;
  label: string;
  tone?: "primary" | "secondary" | "danger";
  action: HomesGenerativeActionEnvelope;
};

export type HomesGenerativeCard<TType extends HomesGenerativeCardType = HomesGenerativeCardType, TData = Record<string, unknown>> = {
  id: string;
  type: TType;
  title: string;
  subtitle?: string;
  version?: number;
  requiresExplicitConfirmation?: boolean;
  data: TData;
  actions?: HomesGenerativeCardAction[];
};

/* ------------------------------------------------------------------ */
/* Card payloads owned by the search-agent lane                        */
/* ------------------------------------------------------------------ */

export type HomesSearchCriteriaCardData = {
  searchId: string;
  version: number;
  apartmentType?: string;
  areaLabel?: string;
  referenceLocationSet: boolean;
  moveInStart?: string;
  moveInEnd?: string;
  hardRequirements?: string;
  preferences?: string;
  missingFields: string[];
};

export type HomesBudgetRentFeeCardData = {
  searchId: string;
  version: number;
  currency: "NGN";
  maxRentMinorUnits?: number;
  maxRentPeriod?: "monthly" | "annual";
  maxUpfrontMinorUnits?: number;
  unresolvedBudgetMinorUnits?: number;
  feeTreatment?: "rent_only" | "rent_plus_disclosed_fees";
  budgetQuestion?: string;
  allowIncompleteCosts?: boolean;
};

export type HomesSearchReviewConfirmCardData = {
  searchId: string;
  version: number;
  action: string;
  summary: string;
  missingFields: string[];
  /** Single-use domain confirmation token. Bound to the participant and version. */
  confirmationId?: string;
  confirmedStatus?: string;
};

export type HomesSearchStatusControlsCardData = {
  searchId: string;
  version: number;
  status: string;
  allowedActions: string[];
  expiresAt?: string;
  notificationConsent: boolean;
  notificationPreference?: string;
  updatedAt: string;
};

export type HomesAlertConsentCardData = {
  searchId: string;
  version: number;
  consent: boolean;
  preference?: "standard" | "instant";
  explanation: string;
};

export type HomesMatchExplanationCardData = {
  matchId: string;
  searchId: string;
  status: string;
  apartmentType: string;
  areaLabel: string;
  reasons: string[];
  annualTotalMinorUnits: number;
  distanceKm?: number;
  availableFrom?: string;
  rentMinorUnits?: number;
  rentPeriod?: "monthly" | "annual";
  knownUpfrontMinorUnits: number;
  costsComplete: boolean;
  costLines: string[];
  costUnknowns: string[];
  current: boolean;
};

export type HomesInterestConfirmCardData = {
  matchId: string;
  interestId?: string;
  summary?: string;
  /** Single-use domain confirmation token for the interest. */
  confirmationId?: string;
  status: string;
};

export type HomesHomeMenuCardData = {
  participantId: string;
  options: Array<{ id: string; title: string; route: string; description: string }>;
};

export type HomesGenerativeScreen = {
  id: string;
  title: string;
  subtitle?: string;
  cards: HomesGenerativeCard[];
  /** Honest state when something is unavailable, empty, or failed. */
  state?: "ready" | "empty" | "unavailable" | "error";
  stateMessage?: string;
};

/* ------------------------------------------------------------------ */
/* Route context (shared feature-handler contract, section 2)          */
/* ------------------------------------------------------------------ */

export type HomesMobileRouteContext = {
  req: import("node:http").IncomingMessage;
  res: import("node:http").ServerResponse;
  url: URL;
  method: string;
  pathname: string;
  db: import("../../shared/db").AppDatabase;
  env: Pick<import("../../shared/env").RuntimeEnv, "HOMES_URGENCY_ACCESS_ENABLED">;
  requireSession: () => Promise<HomesMobileSession>;
  requireStaffSession: () => Promise<HomesMobileSession & { userId: string; staffRole: string }>;
  readJsonBody: <T = Record<string, unknown>>() => Promise<T>;
  sendJson: (status: number, payload: unknown) => void;
};

export type HomesMobileSession = {
  sessionId: string;
  tenantId: string;
  routeId: string;
  participantId: string;
  canonicalPhone: string;
  conversationIdentity: string;
  displayName: string | null;
  userId?: string | null;
  staffRole?: string | null;
  isStaff: boolean;
  createdAt: string;
  expiresAt: string;
};

export type HomesMobileFeatureHandler = (ctx: HomesMobileRouteContext) => Promise<boolean>;
