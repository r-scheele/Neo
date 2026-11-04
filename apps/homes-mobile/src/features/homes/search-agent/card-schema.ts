import { z } from "zod";

/**
 * Neo Homes mobile — generative card schema.
 *
 * This file is the app-side mirror of the backend contract
 * (`src/verticals/homes/mobile-search-agent/types.ts`). It is deliberately
 * dependency-free so the allowlist can be unit tested on its own.
 *
 * The app never renders model-provided code, HTML, or arbitrary component
 * names. A card is data: an allowlisted `type`, a title, and a payload the
 * app itself understands. Anything the app does not recognise is dropped.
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

export type HomesGenerativeScreen = {
  id: string;
  title: string;
  subtitle?: string;
  cards: HomesGenerativeCard[];
  state?: "ready" | "empty" | "unavailable" | "error";
  stateMessage?: string;
};

export function isHomesGenerativeCardType(value: unknown): value is HomesGenerativeCardType {
  return typeof value === "string" && (HOMES_GENERATIVE_CARD_TYPES as readonly string[]).includes(value);
}

export function isHomesGenerativeActionType(value: unknown): value is HomesGenerativeActionType {
  return typeof value === "string" && (HOMES_GENERATIVE_ACTION_TYPES as readonly string[]).includes(value);
}

const nonempty = z.string().trim().min(1).max(1000);
const version = z.number().int().positive();
const money = z.number().int().positive().max(Number.MAX_SAFE_INTEGER / 12);
const strings = z.array(z.string().max(1000)).max(50);
const base = { searchId: nonempty, version };
const payloads: Partial<Record<HomesGenerativeCardType, z.ZodType>> = {
  search_criteria_card: z.object({ ...base, referenceLocationSet: z.boolean(), missingFields: strings,
    apartmentType: z.string().optional(), areaLabel: z.string().optional(), moveInStart: z.string().optional(), moveInEnd: z.string().optional(), hardRequirements: z.string().optional(), preferences: z.string().optional() }),
  budget_rent_fee_card: z.object({ ...base, currency: z.literal("NGN"), maxRentMinorUnits: money.optional(), maxRentPeriod: z.enum(["monthly", "annual"]).optional(), maxUpfrontMinorUnits: money.optional(), unresolvedBudgetMinorUnits: money.optional(), feeTreatment: z.enum(["rent_only", "rent_plus_disclosed_fees"]).optional(), budgetQuestion: z.string().optional(), allowIncompleteCosts: z.boolean().optional() }),
  alert_consent_card: z.object({ ...base, consent: z.boolean(), preference: z.enum(["standard", "instant"]).optional(), explanation: nonempty }),
  search_review_confirm_card: z.object({ ...base, action: nonempty, summary: z.string().max(5000), missingFields: strings, confirmationId: nonempty.optional() }),
  search_status_controls_card: z.object({ ...base, status: z.enum(["draft", "active", "paused", "expired", "completed", "deleted"]), allowedActions: strings, expiresAt: z.string().optional(), notificationConsent: z.boolean(), notificationPreference: z.string().optional(), updatedAt: nonempty }),
  match_explanation_card: z.object({ matchId: nonempty, searchId: nonempty, status: nonempty, apartmentType: nonempty, areaLabel: nonempty, reasons: strings, annualTotalMinorUnits: money, distanceKm: z.number().nonnegative().optional(), availableFrom: z.string().optional(), rentMinorUnits: money.optional(), rentPeriod: z.enum(["monthly", "annual"]).optional(), knownUpfrontMinorUnits: z.number().int().nonnegative(), costsComplete: z.boolean(), costLines: strings, costUnknowns: strings, current: z.boolean(), checks: z.array(z.object({ label: nonempty, met: z.boolean().nullable(), detail: z.string() })).max(20) }),
};

const extensionActions = new Set<string>();
// Registration comes from application imports, never from a response.
export function registerGenerativePayload(type: HomesGenerativeCardType, schema: z.ZodType, actions: string[] = []) {
  if (payloads[type]) throw new Error(`Card already registered: ${type}`);
  payloads[type] = schema;
  for (const action of actions) extensionActions.add(action);
}

export function isAllowedHomesRoute(route: unknown): route is string {
  return typeof route === "string" && (
    /^\/homes\/search-agent(?:\/(?:create|searches|matches))?(?:\?searchId=[a-zA-Z0-9-]+)?$/.test(route) ||
    /^\/homes\/connections\/interest\/[a-zA-Z0-9-]+$/.test(route) ||
    /^\/homes\/maps-details(?:\/search-location)?\?subscriptionId=[a-zA-Z0-9-]+$/.test(route) ||
    /^\/homes\/maps-details\/apartment\/[a-zA-Z0-9-]+$/.test(route) ||
    /^\/homes\/inspection-trust\?listingId=[a-zA-Z0-9-]+$/.test(route) ||
    /^\/homes\/inspection-trust\/request\?listingId=[a-zA-Z0-9-]+&agentId=[a-zA-Z0-9-]+$/.test(route)
  );
}

const searchAction = z.enum(["activate_search", "pause_search", "resume_search", "delete_search", "complete_search"]);
const actionPayloads: Record<string, z.ZodType> = {
  "homes.search.set_criteria": z.object({ searchId: nonempty, dismissed: z.boolean().optional() }),
  "homes.search.set_budget": z.object({ searchId: nonempty }),
  "homes.search.consent_alerts": z.object({ searchId: nonempty, consent: z.boolean(), notificationPreference: z.enum(["standard", "instant"]).optional() }),
  "homes.search.stage_action": z.object({ searchId: nonempty, action: searchAction }),
  "homes.search.confirm_action": z.object({ searchId: nonempty, action: searchAction }),
  "homes.search.start_new": z.object({}),
  "homes.match.decline": z.object({ matchId: nonempty }),
  "homes.ui.navigate": z.object({ route: nonempty.refine(isAllowedHomesRoute) }),
};
const envelope = z.object({ actionType: nonempty.refine(v => isHomesGenerativeActionType(v) || extensionActions.has(v)),
  subjectId: nonempty.optional(), version: version.optional(), confirmationId: nonempty.optional(), idempotencyKey: nonempty, payload: z.record(z.string(), z.unknown()),
}).superRefine((value, ctx) => {
  const schema = actionPayloads[value.actionType];
  if (schema && !schema.safeParse(value.payload).success) ctx.addIssue({code:"custom",message:"Invalid action payload"});
  if (value.actionType.startsWith("homes.search.") && value.actionType !== "homes.search.start_new") {
    if (!value.version) ctx.addIssue({code:"custom",message:"Search action requires version"});
    if (value.subjectId && value.subjectId !== value.payload.searchId) ctx.addIssue({code:"custom",message:"Search action subject mismatch"});
  }
  if (value.actionType === "homes.search.confirm_action" && !value.confirmationId) ctx.addIssue({code:"custom",message:"Confirmation required"});
  if (value.actionType === "homes.match.decline" && value.subjectId && value.subjectId !== value.payload.matchId) ctx.addIssue({code:"custom",message:"Match subject mismatch"});
});
const actionSchema = z.object({ id: nonempty, label: nonempty, tone: z.enum(["primary", "secondary", "danger"]).optional(), action: envelope });
export function parseGenerativeAction(value: unknown): HomesGenerativeCardAction | undefined {
  const parsed = actionSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}
const cardSchema = z.object({ id: nonempty, type: z.enum(HOMES_GENERATIVE_CARD_TYPES), title: nonempty,
  subtitle: z.string().max(5000).optional(), version: version.optional(), requiresExplicitConfirmation: z.boolean().optional(), data: z.record(z.string(), z.unknown()), actions: z.array(actionSchema).max(20).optional() });

export function parseGenerativeCard(value: unknown): HomesGenerativeCard | undefined {
  const parsed = cardSchema.safeParse(value);
  if (!parsed.success) return;
  const schema = payloads[parsed.data.type];
  if (!schema) return;
  const data = schema.safeParse(parsed.data.data);
  if (!data.success) return;
  return { ...parsed.data, data: data.data as Record<string, unknown> };
}

export function parseGenerativeScreen(value: unknown): HomesGenerativeScreen | undefined {
  const parsed = z.object({ id: nonempty, title: nonempty, subtitle: z.string().max(1000).optional(), cards: z.array(z.unknown()).max(500), state: z.enum(["ready", "empty", "unavailable", "error"]).optional(), stateMessage: z.string().max(1000).optional() }).safeParse(value);
  if (!parsed.success) return;
  const cards = parsed.data.cards.map(parseGenerativeCard);
  if (cards.some(card => !card)) return;
  return { ...parsed.data, cards: cards as HomesGenerativeCard[] };
}
