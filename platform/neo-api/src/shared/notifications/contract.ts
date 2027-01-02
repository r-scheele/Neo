export const DEFAULT_NOTIFICATION_TIMEZONE = "Africa/Lagos";
export const NOTIFICATION_PURPOSES = ["task_updates", "job_updates", "price_drop_alerts", "apartment_match_alerts", "scholarship_match_alerts", "item_match_alerts"] as const;
export type NotificationPurpose = typeof NOTIFICATION_PURPOSES[number];

type NotificationEvent =
  | { eventType: "item_match"; data: { count: number; reference: string } }
  /** A personal reminder in the recipient's own words. `version` fences the buttons against a later edit. */
  | { eventType: "reminder"; data: { text: string; version: number } }
  /** A home that fits a saved rental search. `reference` is the Homes match, re-read before anything is sent. */
  | { eventType: "property_match"; data: { reference: string } }
  /** A watched Neo variant is cheaper than when the watch began. `reference` is the watch, re-read before sending. */
  | { eventType: "price_drop"; data: { reference: string } }
  | { eventType: "task_progress"; data: { phase: "started" | "completed" | "no_change"; count: number } }
  | { eventType: "task_action_required"; data: { action: "review" | "provide_input" } };

export type NotificationIntent = NotificationEvent & {
  version: 1;
  participantId: string;
  workspaceId?: string;
  taskId?: string;
  routeId: string;
  purpose: NotificationPurpose;
  priority: "normal" | "action_required";
  delivery: { mode: "immediate" | "daily_digest" | "weekly_digest" } | { mode: "scheduled"; at: string };
  timezone?: string;
  deduplicationKey: string;
  groupKey?: string;
  supersedeKey?: string;
  expiresAt: string;
  sensitivity: "public" | "private";
  language: string;
  cost: { estimatedMinor: number | null; currency: string };
  correlationId: string;
  requiresEntitlement?: boolean;
  /** An action-required message about the task's own pause; it is sent while the task is paused. */
  aboutPause?: true;
};

export function instant(value: unknown): string | undefined {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value)) return;
  if (!Number.isFinite(Date.parse(value))) return;
  const iso = new Date(value).toISOString();
  if (iso === value || iso.replace(".000Z", "Z") === value) return iso;
}

export function isTimezone(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 80) return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

export function isKey(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,159}$/.test(value);
}

export function isLanguage(value: unknown): value is string {
  return typeof value === "string" && /^[a-z]{2,3}(?:_[A-Z]{2})?$/.test(value);
}

export function isPurpose(value: unknown): value is NotificationPurpose {
  return NOTIFICATION_PURPOSES.some((purpose) => purpose === value);
}

export function isInteger(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

export function hasOnlyKeys(value: unknown, keys: readonly string[]): boolean {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
    && Object.keys(value).every((key) => keys.includes(key));
}

export function itemMatchVersion(intent: NotificationIntent): number | undefined {
  if (intent.eventType !== "item_match" || intent.purpose !== "item_match_alerts" || intent.sensitivity !== "public"
    || intent.priority !== "normal" || intent.taskId || intent.workspaceId || !["immediate", "daily_digest"].includes(intent.delivery.mode)
    || !hasOnlyKeys(intent.data, ["count", "reference"]) || intent.data.count !== 1
    || intent.supersedeKey !== intent.data.reference) return;
  const key = /^item-match:([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}):([1-9]\d*):(0|[1-9]\d*)$/.exec(intent.deduplicationKey);
  if (key && key[1] === intent.data.reference && Number.isSafeInteger(Number(key[2]))) return Number(key[2]);
}

/** The reminder a notice belongs to, from the supersede key that fences its earlier times. */
export function reminderId(intent: NotificationIntent): string | undefined {
  const id = intent.supersedeKey?.startsWith("reminder:") ? intent.supersedeKey.slice("reminder:".length) : undefined;
  return intent.eventType === "reminder" && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(id ?? "") ? id : undefined;
}

export function validateNotificationIntent(intent: NotificationIntent): NotificationIntent & { timezone: string } {
  const bad = () => new Error("Invalid notification intent.");
  if (!hasOnlyKeys(intent, [
    "version", "eventType", "data", "participantId", "workspaceId", "taskId", "routeId", "purpose", "priority",
    "delivery", "timezone", "deduplicationKey", "groupKey", "supersedeKey", "expiresAt", "sensitivity",
    "language", "cost", "correlationId", "requiresEntitlement", "aboutPause",
  ]) || intent.version !== 1) throw bad();
  if (![intent.participantId, intent.routeId, intent.deduplicationKey, intent.correlationId].every(isKey)
    || ![intent.workspaceId, intent.taskId, intent.groupKey, intent.supersedeKey].every((id) => id === undefined || isKey(id))
    || !isPurpose(intent.purpose) || !["normal", "action_required"].includes(intent.priority)
    || !["public", "private"].includes(intent.sensitivity) || !isLanguage(intent.language)
    || (intent.requiresEntitlement !== undefined && typeof intent.requiresEntitlement !== "boolean")) throw bad();
  const timezone = intent.timezone ?? DEFAULT_NOTIFICATION_TIMEZONE;
  const expiresAt = instant(intent.expiresAt);
  if (!expiresAt || !isTimezone(timezone) || !hasOnlyKeys(intent.cost, ["estimatedMinor", "currency"])
    || (intent.cost.estimatedMinor !== null && !isInteger(intent.cost.estimatedMinor, 0, 2_147_483_647))
    || typeof intent.cost.currency !== "string" || !/^[A-Z]{3}$/.test(intent.cost.currency)) throw bad();
  if (!hasOnlyKeys(intent.delivery, ["mode", "at"])) throw bad();
  let delivery = intent.delivery;
  if (delivery.mode === "scheduled") {
    const at = instant(delivery.at);
    if (!at || at >= expiresAt) throw bad();
    delivery = { mode: "scheduled", at };
  } else if (!["immediate", "daily_digest", "weekly_digest"].includes(delivery.mode) || "at" in delivery) {
    throw bad();
  }
  if (intent.eventType === "item_match" || intent.purpose === "item_match_alerts") {
    if (!itemMatchVersion(intent)) throw bad();
  } else if (intent.eventType === "reminder") {
    const { text, version } = intent.data ?? {};
    if (!hasOnlyKeys(intent.data, ["text", "version"]) || typeof text !== "string" || !text.trim() || text.length > 240
      || /[\p{Cc}\p{Cs}\u2028\u2029]/u.test(text) || !isInteger(version, 1, 2_147_483_647) || !reminderId(intent)
      || intent.purpose !== "task_updates" || intent.priority !== "action_required" || intent.sensitivity !== "private"
      || delivery.mode !== "immediate") throw bad();
  } else if (intent.eventType === "property_match") {
    if (!hasOnlyKeys(intent.data, ["reference"]) || !isKey(intent.data.reference) || intent.purpose !== "apartment_match_alerts"
      || intent.priority !== "normal" || intent.sensitivity !== "private" || delivery.mode !== "immediate"
      || intent.taskId || intent.workspaceId) throw bad();
  } else if (intent.eventType === "price_drop") {
    if (!hasOnlyKeys(intent.data, ["reference"]) || !isKey(intent.data.reference) || intent.purpose !== "price_drop_alerts"
      || intent.priority !== "normal" || intent.sensitivity !== "private" || delivery.mode !== "immediate"
      || intent.taskId || intent.workspaceId) throw bad();
  } else if (intent.eventType === "task_progress") {
    if (!hasOnlyKeys(intent.data, ["phase", "count"]) || !["started", "completed", "no_change"].includes(intent.data.phase)
      || !isInteger(intent.data.count, 0, 100_000) || (intent.data.phase === "no_change" && intent.data.count !== 0)) throw bad();
  } else if (intent.eventType === "task_action_required") {
    if (!hasOnlyKeys(intent.data, ["action"]) || !["review", "provide_input"].includes(intent.data.action)) throw bad();
  } else {
    throw bad();
  }
  if (intent.aboutPause !== undefined && (intent.aboutPause !== true || intent.eventType !== "task_action_required"
    || !intent.taskId || !["immediate", "scheduled"].includes(delivery.mode))) throw bad();
  return { ...intent, timezone, expiresAt, delivery };
}

export function notificationCategory(purpose: NotificationPurpose): "utility" | "marketing" {
  return purpose === "task_updates" || purpose === "job_updates" ? "utility" : "marketing";
}
