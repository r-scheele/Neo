// The one staging reminder test approval, given by the account it names from its own signed-in session. It is the
// only way outside tests to create a paying workspace and record a reminder budget. Nothing here sends a message.

import { createNeoWorkspace } from "../neo-core/workspaces";
import { findCostFx, findCostRate } from "../shared/costs/pricing";
import type { AppDatabase } from "../shared/db";
import type { RuntimeEnv } from "../shared/env";
import { estimateNotificationCost } from "../shared/notifications/cost";
import { notificationRouteBinding } from "../shared/notifications/preferences";
import type { ChannelRoute } from "../shared/platform/channel-routing";
import { listedOnStaging, recordReminderBudget, revokeReminderBudget, type ReminderBudget } from "./item-alert-budget";

const SLUG = "staging-reminder-test";
const REFERENCE = "owner-reminder-test";
const LIFETIME_MS = 2 * 60 * 60 * 1000;
const SHORTEST_MS = 15 * 60 * 1000;
/** US cents the owner allowed for the whole test. */
const CEILING_CENTS = 5;

export type ReminderTestOwner = { userId: string; canonicalPhone: string };
/** What the page showed. The approval records exactly this or nothing. */
export type ReminderTestOffer = { capMinor: number; expiresAt: string };
export type ReminderTestState =
  | { kind: "ready" }
  | { kind: "recorded"; budget: ReminderBudget; state: "live" | "revoked" | "expired" }
  | { kind: "unavailable"; reason: "workspace_exists" | "not_listed" };

/** Only staging, and only the one account the operator named. */
export function reminderTestOwner(env: RuntimeEnv, userId: string) {
  return env.APP_ENV === "staging" && !!env.STAGING_REMINDER_TEST_OWNER_USER_ID
    && env.STAGING_REMINDER_TEST_OWNER_USER_ID === userId;
}

export async function reminderTestState(db: AppDatabase, env: RuntimeEnv, route: ChannelRoute,
  owner: ReminderTestOwner): Promise<ReminderTestState> {
  if (!listedOnStaging(env, owner.canonicalPhone)) return { kind: "unavailable", reason: "not_listed" };
  const workspaces = await db.query<{ id: string; owner: string; slug: string; environment: string }>(
    "SELECT id, owner_user_id AS owner, slug, environment FROM neo_workspaces LIMIT 2");
  if (!workspaces.length) return { kind: "ready" };
  const [workspace] = workspaces;
  const limits = workspaces.length === 1 && workspace!.owner === owner.userId && workspace!.slug === SLUG
    && workspace!.environment === "staging"
    ? await db.query<{ cap: string; from: Date; to: Date }>(
      `SELECT hard_ngn_minor AS cap, effective_at AS "from", expires_at AS "to" FROM neo_cost_budget_limits
       WHERE workspace_id=$1 AND budget_category='reminder_service_messages' ORDER BY effective_at`, [workspace!.id])
    : [];
  const [first] = limits;
  if (!first) return { kind: "unavailable", reason: "workspace_exists" };
  const budget: ReminderBudget = {
    reference: REFERENCE, approvedByUserId: owner.userId, payerWorkspaceId: workspace!.id, environment: "staging",
    routeId: route.routeId, routeBinding: notificationRouteBinding(route), categories: ["service"], period: "day",
    capMinor: Number(first.cap), effectiveAt: first.from.toISOString(), expiresAt: first.to.toISOString(),
    once: { recipient: owner.canonicalPhone },
  };
  const state = limits.some((limit) => Number(limit.cap) === 0) ? "revoked"
    : first.to.getTime() <= Date.now() ? "expired" : "live";
  return { kind: "recorded", budget, state };
}

/** What one approval would hold now, or why none can be given. Every figure comes from the rate records. */
export async function reminderTestOffer(db: AppDatabase, env: RuntimeEnv, route: ChannelRoute, owner: ReminderTestOwner, now: Date) {
  return await db.transaction(async (tx) => {
    const rate = await findCostRate(tx, { provider: route.provider, product: "whatsapp", operation: "send",
      market: "NG", category: "service", unit: "message" }, now);
    const quote = await findCostFx(tx, "USD", now);
    const capMinor = rate?.currency === "USD" && quote ? await estimateNotificationCost(tx, {
      provider: route.provider, phone: owner.canonicalPhone, category: "service", occurredAt: now,
    }) : null;
    // The operator states the amount; a different price or quote on record is not approved by accident.
    if (!capMinor || String(capMinor) !== env.STAGING_REMINDER_TEST_CAP_KOBO
      || capMinor > Math.floor(CEILING_CENTS * Number(quote!.ngn_minor_per_minor))) return;
    // One UTC day, so a daily cap cannot reset inside the window, and never past the exchange rate.
    const lapses = await tx.queryOne<{ on: string | null }>(
      "SELECT expires_on::text AS on FROM neo_cost_fx_rates WHERE id=$1", [quote!.id]);
    const deadline = Math.min(now.getTime() + LIFETIME_MS,
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1),
      lapses?.on ? Date.parse(lapses.on) : Infinity);
    // The signed cutoff must match the minute displayed to the owner.
    const expiresAt = Math.floor(deadline / 60_000) * 60_000;
    if (expiresAt - now.getTime() < SHORTEST_MS) return;
    return { capMinor, expiresAt: new Date(expiresAt).toISOString() };
  });
}

/**
 * Creates the empty paying workspace and records the approval as the signed-in owner, together or not at all.
 * Call inside the owner's session transaction: its participant lock is what lets only one of two presses through.
 * "refused" writes nothing.
 */
export async function approveReminderTest(tx: AppDatabase, env: RuntimeEnv, route: ChannelRoute,
  owner: ReminderTestOwner, shown: ReminderTestOffer, now = new Date()): Promise<"recorded" | "refused"> {
  if (!reminderTestOwner(env, owner.userId)) return "refused";
  if ((await reminderTestState(tx, env, route, owner)).kind !== "ready") return "refused";
  // A page left open can only lose time: the shown expiry is kept, and a changed price or a shorter quote refuses it.
  const offer = await reminderTestOffer(tx, env, route, owner, now);
  const until = Date.parse(shown.expiresAt);
  if (!offer || offer.capMinor !== shown.capMinor || !(until <= Date.parse(offer.expiresAt))
    || !(until - now.getTime() >= SHORTEST_MS)) return "refused";
  const at = now.toISOString();
  const workspace = await createNeoWorkspace(tx, { actorUserId: owner.userId, name: "Staging reminder test",
    slug: SLUG, environment: "staging", now: at });
  await recordReminderBudget(tx, {
    reference: REFERENCE, approvedByUserId: owner.userId, payerWorkspaceId: workspace.id, environment: "staging",
    routeId: route.routeId, routeBinding: notificationRouteBinding(route), categories: ["service"], period: "day",
    capMinor: shown.capMinor, effectiveAt: at, expiresAt: new Date(until).toISOString(), once: { recipient: owner.canonicalPhone },
  });
  return "recorded";
}

export async function revokeReminderTest(tx: AppDatabase, env: RuntimeEnv, route: ChannelRoute,
  owner: ReminderTestOwner): Promise<"revoked" | "refused"> {
  if (!reminderTestOwner(env, owner.userId)) return "refused";
  const current = await reminderTestState(tx, env, route, owner);
  return current.kind === "recorded" && await revokeReminderBudget(tx, current.budget, owner.userId) ? "revoked" : "refused";
}
