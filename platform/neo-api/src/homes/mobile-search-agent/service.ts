import { randomUUID } from "node:crypto";
import { formatNaira as naira, rentalBudgetLimits } from "../homes-costs";
/**
 * Neo Homes mobile — search-agent service.
 *
 * Thin orchestration over the existing Homes domain services
 * (`homes-searches`, `homes-matching`, `homes-renter-journey`,
 * `homes-language`). Nothing here owns new domain state: every write goes
 * through a durable, owner-scoped, version-bound domain service, and every
 * consequential action still requires the platform domain confirmation that
 * WhatsApp uses.
 */

import type { AppDatabase } from "../../shared/db";
import {
  declineHomesMatch,
} from "../homes-matching";
import {
  extractHomesBrowseBudget,
  extractHomesFollowUpDemandCriteria,
  homesAreaUnreadNote,
  homesLocalValueClarification,
  type HomesBudgetReplies,
  type HomesInitialDemandCriteria,
} from "../homes-language";
import {
  homesPropertyDetails,
  type HomesPropertyDetail,
} from "../homes-renter-journey";
import {
  confirmHomesSearchAction,
  createOrResumeHomesSearchDraft,
  homesPendingBudget,
  homesSearchMissingFields,
  listHomesSearches,
  stageHomesSearchAction,
  updateHomesSearch,
  type HomesPendingBudget,
  type HomesSearchAction,
  type HomesSearchScope,
  type HomesSearchSubscription,
} from "../homes-searches";
import type {
  HomesAlertConsentCardData,
  HomesBudgetRentFeeCardData,
  HomesGenerativeCard,
  HomesGenerativeScreen,
  HomesMatchExplanationCardData,
  HomesMobileSession,
  HomesSearchCriteriaCardData,
  HomesSearchReviewConfirmCardData,
  HomesSearchStatusControlsCardData,
} from "./types";

export const SEARCH_AGENT_CARD_SCHEMA_VERSION = "neo-homes-search-agent-cards-v1" as const;

export type HomesSearchPlannerResult = {
  status: "ok" | "unavailable" | "error";
  source: string;
  criteria: HomesInitialDemandCriteria;
  clarification?: string;
  message?: string;
};

export type HomesSearchPlanner = {
  name: string;
  capture(input: { text: string; now: string; search?: HomesSearchSubscription; pendingBudget?: HomesPendingBudget; budgetReplies?: HomesBudgetReplies; missingFields: string[] }): Promise<HomesSearchPlannerResult>;
};

/**
 * The canonical Homes capture. It is the same code path WhatsApp uses
 * (`homes-language`), so a search captured on the phone means exactly what
 * the same words mean on WhatsApp. It parses; it never invents.
 */
export const homesCanonicalSearchPlanner: HomesSearchPlanner = {
  name: "homes_canonical_capture",
  async capture(input) {
    const areaKnown = !!input.search?.areaLabel || input.search?.referenceLatitude !== undefined;
    const extraction = input.budgetReplies ? extractHomesBrowseBudget(input.text, input.now, input.budgetReplies, areaKnown).extraction : extractHomesFollowUpDemandCriteria(input.text, input.now, {
      allowBareBudget: input.missingFields[0] === "maximum rent",
      budgetKnown: !!(input.search?.maxRentMinorUnits || input.search?.maxUpfrontMinorUnits),
      pendingBudget: input.pendingBudget,
      areaKnown,
    });
    const questions: string[] = [];
    const areaNote = homesAreaUnreadNote(extraction.areaUnread, input.search?.areaLabel);
    const localValueQuestion = homesLocalValueClarification(extraction);
    if (areaNote || localValueQuestion) questions.push([areaNote, localValueQuestion].filter(Boolean).join(" "));
    if (extraction.proximityReference) {
      questions.push(`To use "close to ${extraction.proximityReference}", share that place on the map and set a maximum distance.`);
    }
    return {
      status: "ok",
      source: "homes_canonical_capture",
      criteria: extraction.criteria,
      ...(questions.length > 0 ? { clarification: questions[0] } : {}),
    };
  },
};

export const unavailableHomesSearchPlanner: HomesSearchPlanner = {
  name: "unavailable",
  async capture() {
    return {
      status: "unavailable",
      source: "unavailable",
      criteria: {},
      message: "Natural-language capture is unavailable right now. Use the structured controls instead.",
    };
  },
};

export type HomesSearchAgent = {
  planner: HomesSearchPlanner;
};

export function createHomesSearchAgent(options: { planner?: HomesSearchPlanner } = {}): HomesSearchAgent {
  return { planner: options.planner ?? homesCanonicalSearchPlanner };
}

/* ------------------------------------------------------------------ */
/* Scoping                                                             */
/* ------------------------------------------------------------------ */

export function searchScopeFor(session: HomesMobileSession, search: HomesSearchSubscription): HomesSearchScope {
  return {
    tenantId: session.tenantId,
    actorId: session.canonicalPhone,
    participantId: session.participantId,
    subscriptionId: search.id,
    conversationIdentity: search.conversationIdentity,
  };
}

export async function participantSearches(db: AppDatabase, session: HomesMobileSession): Promise<HomesSearchSubscription[]> {
  return await listHomesSearches(db, { tenantId: session.tenantId, participantId: session.participantId });
}

export async function ownedSearch(db: AppDatabase, session: HomesMobileSession, searchId: string): Promise<HomesSearchSubscription> {
  const found = (await participantSearches(db, session)).find((item) => item.id === searchId);
  if (!found) throw new HomesSearchAgentError(404, "search_not_found", "That search is not available for this account.");
  return found;
}

export class HomesSearchAgentError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string) {
    super(message);
    this.name = "HomesSearchAgentError";
  }
}

/* ------------------------------------------------------------------ */
/* Cards                                                               */
/* ------------------------------------------------------------------ */

function canEditSearch(search: HomesSearchSubscription): boolean {
  return ["draft", "active", "paused"].includes(search.status);
}

export function buildCriteriaCard(search: HomesSearchSubscription, missingFields: string[]): HomesGenerativeCard<"search_criteria_card", HomesSearchCriteriaCardData> {
  return {
    id: `search-criteria:${search.id}`,
    type: "search_criteria_card",
    title: "What you are looking for",
    subtitle: missingFields.length > 0 ? `${missingFields.length} detail${missingFields.length === 1 ? "" : "s"} still needed` : "Everything is set",
    version: search.version,
    data: {
      searchId: search.id,
      version: search.version,
      ...(search.apartmentType ? { apartmentType: search.apartmentType } : {}),
      ...(search.areaLabel ? { areaLabel: search.areaLabel } : {}),
      referenceLocationSet: search.referenceLatitude !== undefined && search.referenceLongitude !== undefined,
      ...(search.moveInStart ? { moveInStart: search.moveInStart } : {}),
      ...(search.moveInEnd ? { moveInEnd: search.moveInEnd } : {}),
      ...(search.hardRequirements ? { hardRequirements: search.hardRequirements } : {}),
      ...(search.preferences ? { preferences: search.preferences } : {}),
      missingFields,
    },
    actions: canEditSearch(search) ? [
      { id: "set-criteria", label: "Edit details", tone: "secondary", action: { actionType: "homes.search.set_criteria", subjectId: search.id, version: search.version, idempotencyKey: `criteria:${search.id}:v${search.version}`, payload: { searchId: search.id } } },
      { id: "location", label: "Location and distance", tone: "secondary", action: { actionType: "homes.ui.navigate", subjectId: search.id, idempotencyKey: `location:${search.id}`, payload: { route: `/homes/maps-details?subscriptionId=${encodeURIComponent(search.id)}` } } },
    ] : [],
  };
}

export function buildBudgetCard(search: HomesSearchSubscription, budgetQuestion?: string): HomesGenerativeCard<"budget_rent_fee_card", HomesBudgetRentFeeCardData> {
  const { packageMaximum, rentMaximum } = rentalBudgetLimits(search);
  const subtitle = search.unresolvedBudgetMinorUnits
    ? `${naira(search.unresolvedBudgetMinorUnits)}, meaning to confirm`
    : packageMaximum !== undefined ? `${naira(packageMaximum)} Total package`
      : rentMaximum !== undefined ? `${naira(rentMaximum)} ${search.maxRentPeriod ?? ""}`.trim() : "No budget set yet";
  return {
    id: `search-budget:${search.id}`,
    type: "budget_rent_fee_card",
    title: "Budget and fees",
    subtitle,
    version: search.version,
    data: {
      searchId: search.id,
      version: search.version,
      currency: "NGN",
      ...(search.maxRentMinorUnits !== undefined ? { maxRentMinorUnits: search.maxRentMinorUnits } : {}),
      ...(search.maxRentPeriod ? { maxRentPeriod: search.maxRentPeriod } : {}),
      ...(search.maxUpfrontMinorUnits !== undefined ? { maxUpfrontMinorUnits: search.maxUpfrontMinorUnits } : {}),
      ...(search.unresolvedBudgetMinorUnits !== undefined ? { unresolvedBudgetMinorUnits: search.unresolvedBudgetMinorUnits } : {}),
      allowIncompleteCosts: search.allowIncompleteCosts ?? false,
      ...(search.feeTreatment ? { feeTreatment: search.feeTreatment } : {}),
      ...(budgetQuestion ? { budgetQuestion } : {}),
    },
    actions: canEditSearch(search) ? [
      { id: "set-budget", label: "Set budget", tone: "secondary", action: { actionType: "homes.search.set_budget", subjectId: search.id, version: search.version, idempotencyKey: `budget:${search.id}:v${search.version}`, payload: { searchId: search.id } } },
    ] : [],
  };
}

export function buildAlertConsentCard(search: HomesSearchSubscription): HomesGenerativeCard<"alert_consent_card", HomesAlertConsentCardData> {
  const consent = search.notificationConsent;
  return {
    id: `alert-consent:${search.id}`,
    type: "alert_consent_card",
    title: "Match alerts",
    subtitle: consent ? "You get alerts for this search" : "No alerts for this search",
    version: search.version,
    requiresExplicitConfirmation: true,
    data: {
      searchId: search.id,
      version: search.version,
      consent,
      ...(search.notificationPreference ? { preference: search.notificationPreference } : {}),
      explanation: consent
        ? "Neo sends an alert only when a relevant apartment appears for this search. You can pause the search at any time to stop new alerts."
        : "Alerts are off. Choose alerts separately before activating this search.",
    },
    actions: canEditSearch(search) ? [
      {
        id: consent ? "withdraw-consent" : "give-consent",
        label: consent ? "Turn alerts off" : "Turn alerts on",
        tone: consent ? "secondary" : "primary",
        action: {
          actionType: "homes.search.consent_alerts",
          subjectId: search.id,
          version: search.version,
          idempotencyKey: `consent:${search.id}:${consent ? "off" : "on"}:v${search.version}`,
          payload: { searchId: search.id, consent: !consent, notificationPreference: search.notificationPreference ?? "standard" },
        },
      },
    ] : [],
  };
}

export function buildReviewCard(
  search: HomesSearchSubscription,
  missingFields: string[],
  staged: { token: string; summary: string; action: string } | undefined,
): HomesGenerativeCard<"search_review_confirm_card", HomesSearchReviewConfirmCardData> {
  const action = staged?.action ?? (search.status === "paused" ? "resume_search" : "activate_search");
  const complete = missingFields.length === 0;
  return {
    id: `search-review:${search.id}`,
    type: "search_review_confirm_card",
    title: staged ? "Review before Neo changes anything" : "Check these details",
    subtitle: staged ? "Confirm to apply" : complete ? "Ready to activate" : `${missingFields.length} detail${missingFields.length === 1 ? "" : "s"} still needed`,
    version: search.version,
    requiresExplicitConfirmation: true,
    data: {
      searchId: search.id,
      version: search.version,
      action,
      summary: staged?.summary ?? "",
      missingFields,
      ...(staged ? { confirmationId: staged.token } : {}),
    },
    actions: staged
      ? [
          { id: "confirm", label: "Confirm", tone: "primary", action: { actionType: "homes.search.confirm_action", subjectId: search.id, version: search.version, confirmationId: staged.token, idempotencyKey: `confirm:${search.id}:${action}:${staged.token}`, payload: { searchId: search.id, action } } },
          { id: "cancel", label: "Not now", tone: "secondary", action: { actionType: "homes.search.set_criteria", subjectId: search.id, version: search.version, idempotencyKey: `cancel:${search.id}:${staged.token}`, payload: { searchId: search.id, dismissed: true } } },
        ]
      : [
          { id: "stage", label: complete ? "Activate this search" : "Review this search", tone: "primary", action: { actionType: "homes.search.stage_action", subjectId: search.id, version: search.version, idempotencyKey: `stage:${search.id}:${action}:v${search.version}`, payload: { searchId: search.id, action } } },
        ],
  };
}

const ALLOWED_ACTIONS: Record<string, string[]> = {
  draft: ["activate_search", "delete_search"],
  active: ["pause_search", "complete_search", "delete_search"],
  paused: ["resume_search", "complete_search", "delete_search"],
  expired: ["delete_search"],
  completed: ["delete_search"],
  deleted: [],
};

const ACTION_LABELS: Record<string, string> = {
  pause_search: "Pause",
  resume_search: "Resume",
  complete_search: "I found somewhere",
  delete_search: "Delete",
};

export function buildStatusCard(search: HomesSearchSubscription): HomesGenerativeCard<"search_status_controls_card", HomesSearchStatusControlsCardData> {
  const allowed = ALLOWED_ACTIONS[search.status] ?? [];
  return {
    id: `search-status:${search.id}`,
    type: "search_status_controls_card",
    title: `Search is ${search.status}`,
    ...(search.expiresAt ? { subtitle: `Expires ${search.expiresAt.slice(0, 10)}` } : {}),
    version: search.version,
    data: {
      searchId: search.id,
      version: search.version,
      status: search.status,
      allowedActions: allowed,
      ...(search.expiresAt ? { expiresAt: search.expiresAt } : {}),
      notificationConsent: search.notificationConsent,
      ...(search.notificationPreference ? { notificationPreference: search.notificationPreference } : {}),
      updatedAt: search.updatedAt,
    },
    actions: [
      ...allowed
        .filter((action) => action !== "activate_search")
        .map((action) => ({
          id: action,
          label: ACTION_LABELS[action] ?? action,
          tone: action === "delete_search" ? ("danger" as const) : ("secondary" as const),
          action: { actionType: "homes.search.stage_action", subjectId: search.id, version: search.version, idempotencyKey: `stage:${action}:${search.id}:v${search.version}`, payload: { searchId: search.id, action } },
        })),
      { id: "new-search", label: "Start another search", tone: "secondary", action: { actionType: "homes.search.start_new", subjectId: search.id, version: search.version, idempotencyKey: `new:${search.id}:v${search.version}`, payload: {} } },
    ],
  };
}

/* ------------------------------------------------------------------ */
/* Screens                                                             */
/* ------------------------------------------------------------------ */

export async function buildSearchScreen(
  db: AppDatabase,
  session: HomesMobileSession,
  search: HomesSearchSubscription,
  staged?: { token: string; summary: string; action: string },
): Promise<HomesGenerativeScreen> {
  const scope = searchScopeFor(session, search);
  const missing = await homesSearchMissingFields(db, scope);
  return {
    id: `search:${search.id}`,
    title: "Your search",
    subtitle: `Version ${search.version} · ${search.status}`,
    cards: [
      ...(staged ? [buildReviewCard(search, missing, staged)] : []),
      buildCriteriaCard(search, missing),
      buildBudgetCard(search),
      buildAlertConsentCard(search),
      ...(!staged && search.status === "draft" ? [buildReviewCard(search, missing, undefined)] : []),
      buildStatusCard(search),
    ],
    state: "ready",
  };
}

export async function buildSearchListScreen(db: AppDatabase, session: HomesMobileSession): Promise<HomesGenerativeScreen> {
  const searches = await participantSearches(db, session);
  if (searches.length === 0) {
    return {
      id: "searches",
      title: "My searches",
      cards: [],
      state: "empty",
      stateMessage: "You have no Neo searches yet.",
    };
  }
  const cards: HomesGenerativeCard[] = [];
  for (const search of searches) {
    const missing = await homesSearchMissingFields(db, searchScopeFor(session, search));
    cards.push(buildStatusCard(search));
    cards.push({ id: `open:${search.id}`, type: "search_review_confirm_card", title: "Continue this search", data: { searchId: search.id, version: search.version, action: "open", summary: "", missingFields: missing }, actions: [{ id: "open", label: "Open search", action: { actionType: "homes.ui.navigate", idempotencyKey: `open:${search.id}`, payload: { route: `/homes/search-agent/create?searchId=${encodeURIComponent(search.id)}` } } }] });
    cards.push(buildCriteriaCard(search, missing));
    cards.push(buildBudgetCard(search));
  }
  return { id: "searches", title: "My searches", subtitle: `${searches.length} saved`, cards, state: "ready" };
}

/* ------------------------------------------------------------------ */
/* Matches                                                             */
/* ------------------------------------------------------------------ */

export type HomesMatchProjection = {
  id: string;
  subscription_id: string;
  status: string;
  annual_total_minor_units: string | number;
  distance_km: string | number | null;
  distance_evidence_type: string | null;
  search_status: string;
  max_distance_km: string | number | null;
  search_apartment_type: string | null;
  search_area_label: string | null;
  max_rent_minor_units: string | number | null;
  max_rent_period: "monthly" | "annual" | null;
  max_upfront_minor_units: string | number | null;
  fee_treatment: "rent_only" | "rent_plus_disclosed_fees" | null;
  move_in_start: string | null;
  move_in_end: string | null;
};

export async function listMatchProjections(db: AppDatabase, session: HomesMobileSession): Promise<HomesMatchProjection[]> {
  return await db.query<HomesMatchProjection>(
    `SELECT m.id, m.subscription_id, m.status, m.annual_total_minor_units, m.distance_km, m.distance_evidence_type,
            s.status AS search_status, s.apartment_type AS search_apartment_type, s.area_label AS search_area_label,
            s.max_rent_minor_units, s.max_rent_period, s.max_upfront_minor_units, s.fee_treatment, s.move_in_start, s.move_in_end, s.max_distance_km
       FROM homes_matches m
       JOIN homes_search_subscriptions s ON s.id = m.subscription_id AND s.tenant_id = m.tenant_id
      WHERE m.tenant_id = $1 AND m.seeker_participant_id = $2 AND s.status = 'active' AND m.status IN ('eligible','interested','introduced')
      ORDER BY m.created_at DESC, m.id DESC LIMIT 50`,
    [session.tenantId, session.participantId],
  );
}

export type HomesMatchExplanation = HomesMatchExplanationCardData & {
  checks: Array<{ label: string; met: boolean | null; detail: string }>;
};

export function buildMatchExplanation(
  projection: HomesMatchProjection,
  property: HomesPropertyDetail,
): HomesMatchExplanation {
  const { packageMaximum, rentMaximum: rentLimitMinorUnits } = rentalBudgetLimits({ maxRentMinorUnits: projection.max_rent_minor_units === null ? undefined : Number(projection.max_rent_minor_units), maxUpfrontMinorUnits: projection.max_upfront_minor_units === null ? undefined : Number(projection.max_upfront_minor_units), feeTreatment: projection.fee_treatment ?? undefined });
  const annualLimitMinorUnits = rentLimitMinorUnits === undefined
    ? undefined
    : rentLimitMinorUnits * (projection.max_rent_period === "monthly" ? 12 : 1);
  const annualTotal = Number(projection.annual_total_minor_units);
  const rent = property.costs.rentUpfront;
  const checks: HomesMatchExplanation["checks"] = [
    {
      label: "Apartment type",
      met: property.reasons.includes("apartment type") ? true : null,
      detail: `You asked for ${projection.search_apartment_type ?? "any type"}; this one is ${property.apartmentType}.`,
    },
    ...(annualLimitMinorUnits === undefined ? [] : [{
      label: "Budget",
      met: annualTotal <= annualLimitMinorUnits,
      detail: `Annual rent ${naira(annualTotal)} against your limit of ${naira(annualLimitMinorUnits)}.`,
    }]),
    {
      label: "Location",
      met: projection.distance_km !== null ? (projection.max_distance_km === null ? null : Number(projection.distance_km) <= Number(projection.max_distance_km)) : property.reasons.includes("area") ? true : null,
      detail: projection.distance_km !== null
        ? `${Number(projection.distance_km).toFixed(1)} km straight-line from your reference (not a travel time).`
        : `You asked for ${projection.search_area_label ?? "an area"}; this one is in ${property.area}.`,
    },
    {
      label: "Timing",
      met: (projection.move_in_end ?? projection.move_in_start) && property.availableFrom ? property.availableFrom <= (projection.move_in_end ?? projection.move_in_start)! : null,
      detail: property.availableFrom
        ? `Available from ${property.availableFrom}; your move-in window is ${projection.move_in_start ?? "not set"}${projection.move_in_end ? ` to ${projection.move_in_end}` : ""}.`
        : "The supplier has not confirmed an availability date.",
    },
  ];
  if (packageMaximum !== undefined) {
    checks.push({
      label: "Maximum Total package",
      met: property.costs.complete ? property.costs.knownUpfrontMinorUnits <= packageMaximum : null,
      detail: property.costs.complete
        ? `Known included charges ${naira(property.costs.knownUpfrontMinorUnits)} against your limit of ${naira(packageMaximum)}.`
        : `Total package not confirmed: ${property.costs.unknowns.join(", ")}.`,
    });
  }
  const data: HomesMatchExplanationCardData = {
    matchId: projection.id,
    searchId: projection.subscription_id,
    status: projection.status,
    apartmentType: property.apartmentType,
    areaLabel: property.area,
    reasons: property.reasons,
    annualTotalMinorUnits: annualTotal,
    ...(projection.distance_km !== null ? { distanceKm: Number(projection.distance_km) } : {}),
    ...(property.availableFrom ? { availableFrom: property.availableFrom } : {}),
    ...(rent ? { rentMinorUnits: rent.amountMinorUnits / rent.periods, rentPeriod: rent.period } : {}),
    knownUpfrontMinorUnits: property.costs.knownUpfrontMinorUnits,
    costsComplete: property.costs.complete,
    costLines: property.costs.lines,
    costUnknowns: property.costs.unknowns,
    current: property.current,
  };
  return { ...data, checks };
}

export function buildMatchExplanationCard(projection: HomesMatchProjection, property: HomesPropertyDetail): HomesGenerativeCard<"match_explanation_card", HomesMatchExplanation> {
  const explanation = buildMatchExplanation(projection, property);
  return {
    id: `match:${projection.id}`,
    type: "match_explanation_card",
    title: `${property.apartmentType} in ${property.area}`,
    subtitle: property.reasons.join(" · "),
    data: explanation,
    actions: [
      { id: "details", label: "Apartment details", tone: "secondary", action: { actionType: "homes.ui.navigate", idempotencyKey: `details:${projection.id}`, payload: { route: `/homes/maps-details/apartment/${encodeURIComponent(projection.id)}` } } },
      { id: "interest", label: "I'm interested", tone: "primary", action: { actionType: "homes.ui.navigate", subjectId: projection.id, idempotencyKey: `interest:${projection.id}`, payload: { route: `/homes/connections/interest/${encodeURIComponent(projection.id)}` } } },
      ...(projection.status === "eligible" ? [{ id: "decline", label: "Not for me", tone: "secondary" as const, action: { actionType: "homes.match.decline", subjectId: projection.id, idempotencyKey: `interest-decline:${projection.id}`, payload: { matchId: projection.id } } }] : []),
    ],
  };
}

export async function buildMatchesScreen(db: AppDatabase, session: HomesMobileSession): Promise<HomesGenerativeScreen> {
  const projections = await listMatchProjections(db, session);
  const cards: HomesGenerativeCard[] = [];
  const properties = await homesPropertyDetails(db, { tenantId: session.tenantId, participantId: session.participantId }, projections.map((projection) => projection.id));
  for (const [index, projection] of projections.entries()) {
    const property = properties[index]!;
    if (property.current) cards.push(buildMatchExplanationCard(projection, property));
  }
  if (cards.length === 0) {
    return {
      id: "matches",
      title: "My matches",
      cards: [],
      state: "empty",
      stateMessage: "No apartments match your active searches yet. Alerts depend on your consent and notification settings.",
    };
  }
  return { id: "matches", title: "My matches", subtitle: `${cards.length} apartment${cards.length === 1 ? "" : "s"}`, cards, state: "ready" };
}

/* ------------------------------------------------------------------ */
/* Commands (application-owned action handlers)                        */
/* ------------------------------------------------------------------ */

export type HomesSearchAgentCommand =
  | { type: "create_draft" }
  | { type: "set_criteria"; searchId: string; expectedVersion: number; payload: { apartmentType?: string; areaLabel?: string; moveInStart?: string; moveInEnd?: string; hardRequirements?: string; preferences?: string } }
  | { type: "set_budget"; searchId: string; expectedVersion: number; payload: { maxRentMinorUnits?: number; maxRentPeriod?: "monthly" | "annual"; maxUpfrontMinorUnits?: number; feeTreatment?: "rent_only" | "rent_plus_disclosed_fees"; allowIncompleteCosts?: boolean } }
  | { type: "consent_alerts"; searchId: string; expectedVersion: number; payload: { consent: boolean; notificationPreference?: "standard" | "instant" } }
  | { type: "stage_action"; searchId: string; expectedVersion: number; action: HomesSearchAction }
  | { type: "confirm_action"; searchId: string; action: HomesSearchAction; confirmationId: string }
  | { type: "capture_text"; text: string; budgetReplies?: HomesBudgetReplies; searchId?: string; expectedVersion?: number }
  | { type: "decline_match"; matchId: string };

export type HomesSearchAgentCommandResult = {
  screen?: HomesGenerativeScreen;
  cards?: HomesGenerativeCard[];
  planner?: { source: string; status: string; message?: string };
  clarification?: string;
  outcome: string;
};

function eventId(prefix: string, ...parts: (string | number)[]): string {
  return `${prefix}:${parts.join(":")}`;
}

export async function runHomesSearchAgentCommand(
  db: AppDatabase,
  session: HomesMobileSession,
  agent: HomesSearchAgent,
  command: HomesSearchAgentCommand,
  options: { urgencyAccessEnabled?: boolean } = {},
): Promise<HomesSearchAgentCommandResult> {
  switch (command.type) {
    case "create_draft": {
      const created = await createOrResumeHomesSearchDraft(db, {
        tenantId: session.tenantId,
        actorId: session.canonicalPhone,
        phoneNumber: session.canonicalPhone,
        conversationIdentity: session.conversationIdentity,
        sourceRouteId: session.routeId,
        sourceEventId: eventId("mobile-draft", session.participantId, randomUUID()),
        traceId: eventId("mobile-trace", session.participantId),
      });
      const screen = await buildSearchScreen(db, session, created.subscription);
      return { screen, outcome: created.created ? "search_draft_created" : "search_draft_resumed" };
    }
    case "set_criteria": {
      const search = await ownedSearch(db, session, command.searchId);
      if ("expectedVersion" in command && search.version !== command.expectedVersion) throw new HomesSearchAgentError(409, "stale_search", "Your search changed. Refresh before saving.");
      const updated = await updateHomesSearch(db, {
        ...searchScopeFor(session, search),
        expectedVersion: command.expectedVersion,
        ...command.payload,
        sourceEventId: eventId("mobile-criteria", search.id, command.expectedVersion),
        traceId: eventId("mobile-trace", search.id),
      });
      const screen = await buildSearchScreen(db, session, updated);
      return { screen, outcome: "search_criteria_updated" };
    }
    case "set_budget": {
      const search = await ownedSearch(db, session, command.searchId);
      if ("expectedVersion" in command && search.version !== command.expectedVersion) throw new HomesSearchAgentError(409, "stale_search", "Your search changed. Refresh before saving.");
      const updated = await updateHomesSearch(db, {
        ...searchScopeFor(session, search),
        expectedVersion: command.expectedVersion,
        ...command.payload,
        sourceEventId: eventId("mobile-budget", search.id, command.expectedVersion),
        traceId: eventId("mobile-trace", search.id),
      });
      const screen = await buildSearchScreen(db, session, updated);
      return { screen, outcome: "search_budget_updated" };
    }
    case "consent_alerts": {
      const search = await ownedSearch(db, session, command.searchId);
      if ("expectedVersion" in command && search.version !== command.expectedVersion) throw new HomesSearchAgentError(409, "stale_search", "Your search changed. Refresh before saving.");
      const now = new Date().toISOString();
      const updated = await updateHomesSearch(db, {
        ...searchScopeFor(session, search),
        expectedVersion: command.expectedVersion,
        notificationConsent: command.payload.consent,
        notificationPreference: command.payload.notificationPreference ?? "standard",
        ...(command.payload.consent ? { expiresAt: new Date(Date.parse(now) + 30 * 24 * 60 * 60_000).toISOString() } : {}),
        sourceEventId: eventId("mobile-consent", search.id, command.expectedVersion, command.payload.consent ? "on" : "off"),
        traceId: eventId("mobile-trace", search.id),
      });
      const screen = await buildSearchScreen(db, session, updated);
      return { screen, outcome: command.payload.consent ? "search_alerts_consented" : "search_alerts_withdrawn" };
    }
    case "stage_action": {
      const search = await ownedSearch(db, session, command.searchId);
      if ("expectedVersion" in command && search.version !== command.expectedVersion) throw new HomesSearchAgentError(409, "stale_search", "Your search changed. Refresh before saving.");
      const staged = await stageHomesSearchAction(db, {
        ...searchScopeFor(session, search),
        action: command.action,
        expectedVersion: command.expectedVersion,
        sourceEventId: eventId("mobile-stage", search.id, command.action, command.expectedVersion),
        traceId: eventId("mobile-trace", search.id),
        expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
      });
      const screen = await buildSearchScreen(db, session, staged.subscription, { token: staged.token, summary: staged.summary, action: command.action });
      return { screen, outcome: "search_action_review_ready" };
    }
    case "confirm_action": {
      const search = await ownedSearch(db, session, command.searchId);
      if ("expectedVersion" in command && search.version !== command.expectedVersion) throw new HomesSearchAgentError(409, "stale_search", "Your search changed. Refresh before saving.");
      const updated = await confirmHomesSearchAction(db, {
        ...searchScopeFor(session, search),
        urgencyAccessEnabled: options.urgencyAccessEnabled === true,
        action: command.action,
        token: command.confirmationId,
        confirmationEventId: eventId("mobile-confirm", search.id, command.action, search.version),
        traceId: eventId("mobile-trace", search.id),
      });
      const screen = await buildSearchScreen(db, session, updated);
      return { screen, outcome: `search_${updated.status}` };
    }
    case "capture_text": {
      const searches = await participantSearches(db, session);
      const draft = command.searchId ? await ownedSearch(db, session, command.searchId) : searches.find((item) => item.status === "draft");
      if (draft && command.searchId && draft.version !== command.expectedVersion) throw new HomesSearchAgentError(409, "stale_search", "Your search changed. Refresh before describing it.");
      const missing = draft ? await homesSearchMissingFields(db, searchScopeFor(session, draft)) : [];
      let plannerResult: HomesSearchPlannerResult;
      try { plannerResult = await agent.planner.capture({
        text: command.text,
        now: new Date().toISOString(),
        budgetReplies: command.budgetReplies,
        ...(draft ? { search: structuredClone(draft), pendingBudget: await homesPendingBudget(db, draft) } : {}),
        missingFields: [...missing],
      }); } catch {
        return { outcome: "capture_failed", planner: { source: agent.planner.name, status: "error", message: "Neo could not capture that description. Use the structured controls." } };
      }
      if (plannerResult.status !== "ok") {
        return {
          planner: { source: plannerResult.source, status: plannerResult.status, ...(plannerResult.message ? { message: plannerResult.message } : {}) },
          outcome: plannerResult.status === "unavailable" ? "capture_unavailable" : "capture_failed",
        };
      }
      const criteria = validateCapturedCriteria(plannerResult.criteria);
      const created = draft ?? (await createOrResumeHomesSearchDraft(db, {
        tenantId: session.tenantId,
        actorId: session.canonicalPhone,
        phoneNumber: session.canonicalPhone,
        conversationIdentity: session.conversationIdentity,
        sourceRouteId: session.routeId,
        sourceEventId: eventId("mobile-draft", session.participantId, randomUUID()),
        traceId: eventId("mobile-trace", session.participantId),
      })).subscription;
      const updated = Object.keys(criteria).length > 0
        ? await updateHomesSearch(db, {
            ...searchScopeFor(session, created),
            expectedVersion: created.version,
            ...criteria,
            sourceEventId: eventId("mobile-capture", created.id, created.version),
            traceId: eventId("mobile-trace", created.id),
          })
        : created;
      const screen = await buildSearchScreen(db, session, updated);
      return {
        screen,
        planner: { source: plannerResult.source, status: plannerResult.status },
        ...(plannerResult.clarification ? { clarification: plannerResult.clarification } : {}),
        outcome: plannerResult.clarification ? "capture_clarification_needed" : "capture_applied",
      };
    }
    case "decline_match": {
      const match = await ownedMatch(db, session, command.matchId);
      await declineHomesMatch(db, {
        tenantId: session.tenantId,
        matchId: match.id,
        seekerParticipantId: session.participantId,
        sourceEventId: eventId("mobile-decline", match.id),
        traceId: eventId("mobile-trace", match.id),
      });
      return { outcome: "match_declined" };
    }
  }
}

type OwnedMatch = { id: string; status: string; conversationIdentity: string };

async function ownedMatch(db: AppDatabase, session: HomesMobileSession, matchId: string): Promise<OwnedMatch> {
  const row = await db.queryOne<{ id: string; status: string; conversation_identity: string }>(
    `SELECT m.id, m.status, s.conversation_identity FROM homes_matches m
       JOIN homes_search_subscriptions s ON s.id = m.subscription_id AND s.tenant_id = m.tenant_id
      WHERE m.id = $1 AND m.tenant_id = $2 AND m.seeker_participant_id = $3`,
    [matchId, session.tenantId, session.participantId],
  );
  if (!row) throw new HomesSearchAgentError(404, "match_not_found", "That apartment is not available for this account.");
  return { id: row.id, status: row.status, conversationIdentity: row.conversation_identity };
}

function validateCapturedCriteria(input: HomesInitialDemandCriteria): HomesInitialDemandCriteria {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new HomesSearchAgentError(502, "invalid_capture", "Neo returned invalid search details. Use the structured controls.");
  const source = input as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  for (const key of ["hardRequirements", "preferences", "apartmentType", "areaLabel", "moveInStart", "moveInEnd"]) {
    const value = source[key];
    if (value === undefined) continue;
    if (typeof value !== "string" || !value.trim() || value.length > 1000) throw new HomesSearchAgentError(502, "invalid_capture", "Neo returned invalid search details. Use the structured controls.");
    result[key] = value.trim();
  }
  for (const key of ["maxRentMinorUnits", "maxUpfrontMinorUnits", "unresolvedBudgetMinorUnits"]) {
    const value = source[key];
    if (value === undefined) continue;
    if (key === "unresolvedBudgetMinorUnits" && value === null) { result[key] = null; continue; }
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0 || value > Number.MAX_SAFE_INTEGER / 12) throw new HomesSearchAgentError(502, "invalid_capture", "Neo returned an invalid budget. Use the structured controls.");
    result[key] = value;
  }
  if (source.maxRentPeriod !== undefined) {
    if (source.maxRentPeriod !== "monthly" && source.maxRentPeriod !== "annual") throw new HomesSearchAgentError(502, "invalid_capture", "Neo returned an invalid rent period.");
    result.maxRentPeriod = source.maxRentPeriod;
  }
  if (["monthly", "annual", "unknown"].includes(String(source.unconfirmedBudgetPeriod))) result.unconfirmedBudgetPeriod = source.unconfirmedBudgetPeriod;
  return result as HomesInitialDemandCriteria;
}
