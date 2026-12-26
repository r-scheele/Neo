import type { AppDatabase } from "../../shared/db";
import {
  confirmHomesAccessGrant,
  stageHomesAccessGrant,
  type HomesAccessBenefit,
  type HomesAccessGrant,
} from "../homes-access";

// Bounded urgency policy. These are the only numbers the app may advertise,
// and the owning Homes services read them from here so the app and the
// backend can never disagree about what a pass does.
export const HOMES_ACCESS_STANDARD_ALERT_DELAY_MINUTES = 30;
export const HOMES_ACCESS_EARLY_ACCESS_UNAVAILABLE = "Early access is not available until its rules are defined.";
export const HOMES_ACCESS_EXTRA_ACTIVE_SEARCHES = 2;
export const HOMES_ACCESS_FREE_ACTIVE_SEARCHES = 1;
export const HOMES_ACCESS_STANDARD_PRIORITY = 100;
export const HOMES_ACCESS_PASS_PRIORITY = 10;

export type HomesAccessGrantSummary = {
  grantId: string;
  productCode: string;
  benefits: HomesAccessBenefit[];
  startsAt?: string;
  expiresAt?: string;
};

export type HomesAccessBenefitSnapshot = {
  participantId: string;
  benefits: HomesAccessBenefit[];
  grants: HomesAccessGrantSummary[];
  /** Soonest expiry across the participant's live grants. */
  expiresAt?: string;
  active: boolean;
};

export type HomesAccessDeliveryPolicy = {
  instantAlerts: boolean;
  /** How long a standard alert waits before it is delivered. */
  standardAlertDelayMinutes: number;
  /** How early this participant sees a newly published matching listing. */
  earlyAccessMinutes: number;
  /** Lower sorts first in the alert queue. */
  priority: number;
  extraActiveSearches: number;
  maxActiveSearches: number;
};

export type HomesAccessAlertDeliveryPlan = { deliverAfter: string; priority: number; instantAlerts: boolean; earlyAccess: boolean };

export type HomesAccessBenefitPresentation = {
  code: HomesAccessBenefit;
  label: string;
  detail: string;
  effect: Record<string, number | string>;
};

/**
 * The live benefits a participant holds, from the access grants themselves.
 * Only grants that are active and not past their expiry count.
 */
export async function homesAccessBenefitSnapshot(db: AppDatabase, input: {
  tenantId: string;
  participantId: string;
  now?: string;
}): Promise<HomesAccessBenefitSnapshot> {
  return (await homesAccessBenefitSnapshots(db, { ...input, participantIds: [input.participantId] })).get(input.participantId)!;
}

async function homesAccessBenefitSnapshots(db: AppDatabase, input: {
  tenantId: string;
  participantIds: string[];
  now?: string;
}): Promise<Map<string, HomesAccessBenefitSnapshot>> {
  const now = input.now ?? new Date().toISOString();
  const rows = await db.query<{
    id: string;
    participant_id: string;
    benefits_json: string;
    starts_at: string | null;
    expires_at: string | null;
    product_code: string;
  }>(
    `SELECT g.id, g.participant_id, g.benefits_json, g.starts_at, g.expires_at, p.code AS product_code
     FROM homes_access_grants g JOIN homes_access_products p ON p.id = g.product_id AND p.tenant_id = g.tenant_id
     LEFT JOIN homes_access_payment_evidence e ON e.id = g.payment_evidence_id AND e.tenant_id = g.tenant_id AND e.participant_id = g.participant_id
     WHERE g.tenant_id = $1 AND g.participant_id = ANY($2::text[]) AND g.status = 'active' AND (g.expires_at IS NULL OR g.expires_at > $3)
       AND (g.source <> 'payment_evidence' OR e.status = 'confirmed')
     ORDER BY g.expires_at NULLS LAST, g.created_at, g.id`,
    [input.tenantId, input.participantIds, now],
  );
  const grants = new Map<string, typeof rows>();
  for (const row of rows) grants.set(row.participant_id, [...grants.get(row.participant_id) ?? [], row]);
  return new Map(input.participantIds.map((participantId) => [participantId, benefitSnapshot(participantId, grants.get(participantId) ?? [])]));
}

function benefitSnapshot(participantId: string, rows: { id: string; benefits_json: string; starts_at: string | null; expires_at: string | null; product_code: string }[]): HomesAccessBenefitSnapshot {
  const grants: HomesAccessGrantSummary[] = rows.map((row) => ({
    grantId: row.id,
    productCode: row.product_code,
    benefits: JSON.parse(row.benefits_json) as HomesAccessBenefit[],
    ...(row.starts_at ? { startsAt: row.starts_at } : {}),
    ...(row.expires_at ? { expiresAt: row.expires_at } : {}),
  }));
  const benefits = [...new Set(grants.flatMap((grant) => grant.benefits))].sort();
  const expiries = grants.map((grant) => grant.expiresAt).filter((value): value is string => Boolean(value)).sort();
  return {
    participantId,
    benefits,
    grants,
    ...(expiries[0] ? { expiresAt: expiries[0] } : {}),
    active: benefits.length > 0,
  };
}

/**
 * Turns live grants into the concrete effects the owning Homes services apply.
 * Free matching keeps working: nothing here changes relevance, supply or the
 * free path, only alert timing, queue priority and how many searches may run.
 */
export function homesAccessDeliveryPolicy(snapshot: HomesAccessBenefitSnapshot): HomesAccessDeliveryPolicy {
  const has = (benefit: HomesAccessBenefit) => snapshot.benefits.includes(benefit);
  const extraActiveSearches = has("additional_active_searches")
    ? Math.min(HOMES_ACCESS_EXTRA_ACTIVE_SEARCHES * snapshot.grants.filter((grant) => grant.benefits.includes("additional_active_searches")).length, HOMES_ACCESS_EXTRA_ACTIVE_SEARCHES * 2)
    : 0;
  return {
    instantAlerts: has("instant_alerts"),
    standardAlertDelayMinutes: has("instant_alerts") ? 0 : HOMES_ACCESS_STANDARD_ALERT_DELAY_MINUTES,
    earlyAccessMinutes: 0,
    priority: has("priority_processing") ? HOMES_ACCESS_PASS_PRIORITY : HOMES_ACCESS_STANDARD_PRIORITY,
    extraActiveSearches,
    maxActiveSearches: HOMES_ACCESS_FREE_ACTIVE_SEARCHES + extraActiveSearches,
  };
}

/**
 * The policy a set of benefits produces on its own. Offers use it to describe
 * what a pass will do once it is active, instead of the viewer's current tier.
 */
export function homesAccessPolicyForBenefits(benefits: HomesAccessBenefit[]): HomesAccessDeliveryPolicy {
  return homesAccessDeliveryPolicy({
    participantId: "",
    benefits: [...new Set(benefits)].sort(),
    grants: benefits.length ? [{ grantId: "offer-preview", productCode: "offer", benefits: [...new Set(benefits)] }] : [],
    active: benefits.length > 0,
  });
}

/**
 * What the alert path must do for one participant: when an alert may be
 * delivered and how it sorts. The matching service owns delivery; this is the
 * decision it asks for.
 */
export async function homesAccessAlertDeliveryPlan(db: AppDatabase, input: {
  tenantId: string;
  participantId: string;
  listedAt: string;
  now?: string;
}): Promise<HomesAccessAlertDeliveryPlan> {
  return (await homesAccessAlertDeliveryPlans(db, { ...input, participantIds: [input.participantId] })).get(input.participantId)!;
}

/** The same decision for everyone a new listing matches, with one read. */
export async function homesAccessAlertDeliveryPlans(db: AppDatabase, input: {
  tenantId: string;
  participantIds: string[];
  listedAt: string;
  now?: string;
}): Promise<Map<string, HomesAccessAlertDeliveryPlan>> {
  const snapshots = await homesAccessBenefitSnapshots(db, input);
  return new Map([...snapshots].map(([participantId, snapshot]) => [participantId, alertDeliveryPlan(snapshot, input.listedAt)]));
}

function alertDeliveryPlan(snapshot: HomesAccessBenefitSnapshot, listedAt: string): HomesAccessAlertDeliveryPlan {
  const policy = homesAccessDeliveryPolicy(snapshot);
  const delayMinutes = policy.standardAlertDelayMinutes;
  const deliverAfter = new Date(Date.parse(listedAt) + delayMinutes * 60_000).toISOString();
  return {
    deliverAfter,
    priority: policy.priority,
    instantAlerts: policy.instantAlerts,
    earlyAccess: policy.earlyAccessMinutes > 0,
  };
}

/** How many searches this participant may keep running, and how many they run now. */
export async function homesAccessSearchCapacity(db: AppDatabase, input: {
  tenantId: string;
  participantId: string;
  now?: string;
}): Promise<{ active: number; allowed: number; extraActiveSearches: number }> {
  const now = input.now ?? new Date().toISOString();
  const snapshot = await homesAccessBenefitSnapshot(db, { tenantId: input.tenantId, participantId: input.participantId, now });
  const policy = homesAccessDeliveryPolicy(snapshot);
  const row = await db.queryOne<{ count: number }>(
    "SELECT COUNT(*) AS count FROM homes_search_subscriptions WHERE tenant_id = $1 AND participant_id = $2 AND status = 'active' AND (expires_at IS NULL OR expires_at > $3)",
    [input.tenantId, input.participantId, now],
  );
  return { active: Number(row?.count ?? 0), allowed: policy.maxActiveSearches, extraActiveSearches: policy.extraActiveSearches };
}

/**
 * The benefit wording the app shows, with the effect each benefit actually has.
 * The app never invents benefit copy.
 */
export function homesAccessBenefitPresentations(benefits: HomesAccessBenefit[], policy?: HomesAccessDeliveryPolicy): HomesAccessBenefitPresentation[] {
  const effective = policy ?? homesAccessDeliveryPolicy({ participantId: "", benefits, grants: [], active: benefits.length > 0 });
  const presentations: Record<HomesAccessBenefit, HomesAccessBenefitPresentation> = {
    instant_alerts: {
      code: "instant_alerts",
      label: "Instant alerts",
      detail: `Match alerts arrive without the standard ${HOMES_ACCESS_STANDARD_ALERT_DELAY_MINUTES}-minute wait.`,
      effect: { alert_delay_minutes: effective.standardAlertDelayMinutes },
    },
    early_access: {
      code: "early_access",
      label: "Early access unavailable",
      detail: HOMES_ACCESS_EARLY_ACCESS_UNAVAILABLE,
      effect: { availability: "unavailable" },
    },
    priority_processing: {
      code: "priority_processing",
      label: "Priority processing",
      detail: "Your matches are processed ahead of standard searches in the alert queue.",
      effect: { priority: effective.priority },
    },
    additional_active_searches: {
      code: "additional_active_searches",
      label: "Extra active searches",
      detail: `Keep ${effective.extraActiveSearches} more search${effective.extraActiveSearches === 1 ? "" : "es"} running at once (${effective.maxActiveSearches} active search${effective.maxActiveSearches === 1 ? "" : "es"} in total).`,
      effect: { extra_active_searches: effective.extraActiveSearches, max_active_searches: effective.maxActiveSearches },
    },
  };
  return benefits.map((benefit) => presentations[benefit]);
}

/**
 * The staff-operations adapter. Operations may create and activate a pass
 * without a payment, through the same review-bound grant flow every other
 * grant uses, so the grant ledger stays the single source of truth.
 */
export async function grantHomesAccessPassByOperations(db: AppDatabase, input: {
  tenantId: string;
  participantId: string;
  actorId: string;
  conversationIdentity: string;
  productId: string;
  sourceEventId: string;
  traceId: string;
  expiresAt: string;
  now?: string;
}): Promise<{ grant: HomesAccessGrant; summary: string; token: string }> {
  return await stageHomesAccessGrant(db, {
    enabled: true,
    tenantId: input.tenantId,
    participantId: input.participantId,
    actorId: input.actorId,
    conversationIdentity: input.conversationIdentity,
    productId: input.productId,
    source: "operations",
    sourceEventId: input.sourceEventId,
    traceId: input.traceId,
    expiresAt: input.expiresAt,
    now: input.now,
  });
}

/** Completes an operations-created grant through the exact review confirmation. */
export async function activateHomesAccessPassByOperations(db: AppDatabase, input: {
  tenantId: string;
  grantId: string;
  participantId: string;
  actorId: string;
  conversationIdentity: string;
  token: string;
  confirmationEventId: string;
  traceId: string;
  now?: string;
}): Promise<HomesAccessGrant> {
  return await confirmHomesAccessGrant(db, {
    enabled: true,
    tenantId: input.tenantId,
    grantId: input.grantId,
    participantId: input.participantId,
    actorId: input.actorId,
    conversationIdentity: input.conversationIdentity,
    token: input.token,
    confirmationEventId: input.confirmationEventId,
    traceId: input.traceId,
    now: input.now,
  });
}
