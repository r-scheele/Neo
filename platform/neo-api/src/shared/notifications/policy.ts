import type { ChannelRoute } from "../platform/channel-routing";
import type { JobReportCopy } from "./job-report";
import { notificationCategory, type NotificationIntent } from "./contract";
import { isNotificationWindowOpen, notificationDay, quietUntil, weekendHold } from "./time";
import { selectNotificationTemplate, type NotificationTemplate, type NotificationTemplateSelection } from "./templates";

export type DeliveryEligibility =
  | { mode: "in_session" }
  | { mode: "template"; template: NotificationTemplateSelection }
  | { mode: "blocked"; reasonCode: string };

type PolicyBlock =
  | { disposition: "suppress" | "hold_in_history"; reasonCode: string }
  | { disposition: "defer"; reasonCode: string; until: string };

export type NotificationDecision =
  | { eligibility: Exclude<DeliveryEligibility, { mode: "blocked" }> }
  | { eligibility: Extract<DeliveryEligibility, { mode: "blocked" }>; blocked: PolicyBlock };

export type NotificationPreferences = {
  optedOut: boolean; marketingOptedOut: boolean; pausedUntil?: string; timezone?: string;
  deliveryPreference: "all" | "action_required" | "on_demand"; includeNoChange: boolean;
  quietFrom: number; quietTo: number; dailyCap: number; digestMinute: number; weeklyDay: number;
};

export const DEFAULT_NOTIFICATION_PREFERENCES: NotificationPreferences = {
  optedOut: false, marketingOptedOut: false, deliveryPreference: "all", includeNoChange: false, quietFrom: 20 * 60, quietTo: 8 * 60, dailyCap: 3, digestMinute: 9 * 60, weeklyDay: 1,
};

/** No task transition calls into notifications, so a held delivery looks at the task again shortly. */
const TASK_PAUSE_RECHECK_MS = 60_000;

const block = (blocked: PolicyBlock): NotificationDecision => ({
  eligibility: { mode: "blocked", reasonCode: blocked.reasonCode }, blocked,
});

export function notificationSuppression(input: {
  intent: NotificationIntent; now: string; optedOut: boolean; consent: boolean; taskRelevant: boolean;
  identityValid: boolean; superseded: boolean; entitled: boolean; marketingOptedOut?: boolean;
}) {
  if (!input.identityValid) return "destination_unavailable";
  if (input.optedOut) return "opted_out";
  if (input.marketingOptedOut && notificationCategory(input.intent.purpose) === "marketing") return "provider_opt_out";
  if (!input.consent) return "consent_required";
  if (!input.taskRelevant) return "task_unavailable";
  if (input.intent.requiresEntitlement && !input.entitled) return "entitlement_required";
  if (input.now >= input.intent.expiresAt) return "expired";
  if (input.superseded) return "superseded";
}

export function decideNotificationDelivery(input: {
  intents: readonly (NotificationIntent & { timezone: string })[]; now: string;
  route?: ChannelRoute; preferences: NotificationPreferences; consent: boolean; identityValid: boolean;
  taskRelevant: boolean; entitled: boolean; superseded: boolean; duplicate: boolean;
  purposePausedUntil?: string; purposeWeekendsOnly?: boolean; taskPausedUntil?: string; taskPaused?: boolean; lastInboundAt?: string; sentToday: number;
  providerEligible: boolean; budgetAvailable: boolean; templates: readonly NotificationTemplate[]; maxTemplateAgeMs: number; report?: JobReportCopy;
  /** This send may only be a free-form message inside the service window: never a template. */
  sessionOnly?: boolean;
}): NotificationDecision {
  const { now, route, preferences, intents } = input;
  const [first] = intents;
  if (!first) return block({ disposition: "suppress", reasonCode: "no_eligible_items" });
  const suppression = intents.map((intent) => notificationSuppression({
    ...input, intent, optedOut: preferences.optedOut, marketingOptedOut: preferences.marketingOptedOut,
  })).find(Boolean);
  if (suppression) return block({ disposition: "suppress", reasonCode: suppression });
  if (input.duplicate) return block({ disposition: "suppress", reasonCode: "duplicate" });
  // Someone who asked to be told at this time is told then: summaries, quiet hours, weekends and the daily
  // count are choices about unprompted updates. STOP, consent, pauses, the route and the budget still apply.
  const reminder = intents.every((intent) => intent.eventType === "reminder");
  if (!reminder && (preferences.deliveryPreference === "on_demand"
    || (preferences.deliveryPreference === "action_required" && !intents.some((intent) => intent.priority === "action_required")))) {
    return block({ disposition: "hold_in_history", reasonCode: "delivery_preference" });
  }
  if (!route?.enabled || !input.providerEligible) return block({ disposition: "hold_in_history", reasonCode: "provider_unavailable" });
  if (!input.budgetAvailable) return block({ disposition: "hold_in_history", reasonCode: "budget_unavailable" });
  const pauses = [preferences.pausedUntil, input.purposePausedUntil, input.taskPausedUntil]
    .filter((until): until is string => Boolean(until && until > now)).sort();
  const defer = (until: string, reasonCode: string) => block({ disposition: "defer", until, reasonCode });
  const pausedUntil = pauses.at(-1);
  if (pausedUntil) return defer(pausedUntil, "paused");
  if (input.taskPaused && !intents.some((intent) => intent.aboutPause)) {
    return defer(new Date(Date.parse(now) + TASK_PAUSE_RECHECK_MS).toISOString(), "task_paused");
  }
  const weekend = !reminder && input.purposeWeekendsOnly ? weekendHold(now) : undefined;
  if (weekend) return defer(weekend, "weekends_only");
  const timezone = preferences.timezone ?? first.timezone;
  const quiet = reminder ? undefined : quietUntil(now, timezone, preferences.quietFrom, preferences.quietTo);
  if (quiet) return defer(quiet, "quiet_hours");
  if (!reminder && preferences.dailyCap === 0) return block({ disposition: "hold_in_history", reasonCode: "daily_cap" });
  if (!reminder && input.sentToday >= preferences.dailyCap) return defer(notificationDay(now, timezone).end, "daily_cap");
  // A match alert normally goes as a template, whose button carries the link, unless it may only go free of charge.
  if ((input.sessionOnly || !intents.some(intent => intent.eventType === "item_match"))
    && isNotificationWindowOpen(input.lastInboundAt, now)) return { eligibility: { mode: "in_session" } };
  // A reminder's template carries none of its words, so private text never leaves the window.
  if (!reminder && intents.some((intent) => intent.sensitivity === "private")) {
    return block({ disposition: "hold_in_history", reasonCode: "private_outside_window" });
  }
  const template = input.sessionOnly ? undefined
    : selectNotificationTemplate(input.templates, route, intents, now, input.maxTemplateAgeMs, input.report);
  return template ? { eligibility: { mode: "template", template } }
    : block({ disposition: "hold_in_history", reasonCode: "template_unavailable" });
}
