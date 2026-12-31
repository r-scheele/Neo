import { NeoTaskError } from "./tasks";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const MAX_OCCURRENCES = 366;
export const DEFAULT_NEO_TASK_ZONE = "Africa/Lagos";
export const NEO_TASK_WAKE_GRACE_MS = MINUTE;

export type NeoTaskSignalReason = "profile" | "user" | "vendor" | "external";
type SignalPurpose = "profile_answer" | "user_reply" | "vendor_reply" | "external_status";
export type NeoTaskSignalSource = {
  reason: NeoTaskSignalReason;
  sourceId: string;
  purpose: SignalPurpose;
};

type Bounds = { endsAt: string; maxOccurrences: number; missed?: "skip" | "coalesce" };
export type NeoTaskWakeRule =
  | { kind: "immediate"; zone?: string }
  | { kind: "one_off" | "deadline"; at: string; zone?: string }
  | { kind: "scheduled"; local: string; zone?: string }
  | ({ kind: "daily" | "weekly" | "monthly"; local: string; zone?: string } & Bounds)
  | ({ kind: "continuous"; at: string; cadenceMinutes: number; zone?: string } & Bounds)
  | ({ kind: "event"; deadlineAt: string; zone?: string } & NeoTaskSignalSource);

const purposeByReason: Record<NeoTaskSignalReason, SignalPurpose> = {
  profile: "profile_answer", user: "user_reply", vendor: "vendor_reply", external: "external_status",
};

export function invalidWake(message: string): never {
  throw new NeoTaskError("invalid", message);
}

export function wakeReference(value: string) {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value)) {
    invalidWake("Invalid task wake reference.");
  }
  return value;
}

export function wakeInstant(value: string): string {
  const match = typeof value === "string" && /^(\d{4}-\d\d-\d\d)T\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.exec(value);
  if (!match || !Number.isFinite(Date.parse(value))) invalidWake("Task wake needs an explicit UTC or offset time.");
  wallTime(`${match[1]}T00:00`);
  return new Date(value).toISOString();
}

function wallTime(local: string): number {
  if (typeof local !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(local)) invalidWake("Invalid local task wake time.");
  const instant = Date.parse(`${local}:00.000Z`);
  if (!Number.isFinite(instant) || new Date(instant).toISOString().slice(0, 16) !== local) {
    invalidWake("Invalid local task wake time.");
  }
  return instant;
}

/** The anchor's day each month, or the last day of a shorter month. Every month counts from the anchor, so days do not drift. */
function monthsAfter(local: string, months: number): string {
  const [year, month, day] = local.slice(0, 10).split("-").map(Number) as [number, number, number];
  const last = new Date(Date.UTC(year, month + months, 0)).getUTCDate();
  return new Date(Date.UTC(year, month - 1 + months, Math.min(day, last))).toISOString().slice(0, 10) + local.slice(10);
}

function zoneFormatter(zone: string) {
  if (typeof zone !== "string" || !/^[A-Za-z][A-Za-z0-9_+/-]{0,79}$/.test(zone)) invalidWake("Invalid IANA time zone.");
  try {
    return new Intl.DateTimeFormat("en-GB", {
      timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
    });
  } catch {
    return invalidWake("Invalid IANA time zone.");
  }
}

export function resolveNeoTaskWallTime(local: string, zone = DEFAULT_NEO_TASK_ZONE): string {
  const wall = wallTime(local);
  const formatter = zoneFormatter(zone);
  const offsetAt = (instant: number) => {
    const parts = Object.fromEntries(formatter.formatToParts(instant).map(({ type, value }) => [type, value]));
    return Date.parse(`${parts.year.padStart(4, "0")}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}Z`) - instant;
  };
  let low = wall - 2 * DAY;
  let high = wall + 2 * DAY;
  const before = offsetAt(low);
  const after = offsetAt(high);
  const candidates = [...new Set([before, after])].map((offset) => wall - offset)
    .filter((instant) => instant + offsetAt(instant) === wall).sort((a, b) => a - b);
  if (candidates.length) return new Date(candidates[0]!).toISOString();

  // Find the first valid instant in a forward jump, including whole-day and sub-hour jumps.
  while (high - low > 1_000) {
    const middle = Math.floor((low + high) / 2_000) * 1_000;
    if (offsetAt(middle) === before) low = middle;
    else high = middle;
  }
  return new Date(high).toISOString();
}

export function normaliseNeoTaskWakeRule(input: NeoTaskWakeRule): NeoTaskWakeRule {
  const zone = zoneFormatter(input.zone ?? DEFAULT_NEO_TASK_ZONE).resolvedOptions().timeZone;
  const { kind } = input;
  switch (kind) {
    case "immediate": return { kind, zone };
    case "one_off":
    case "deadline": return { kind, zone, at: wakeInstant(input.at) };
    case "scheduled":
      wallTime(input.local);
      return { kind, zone, local: input.local };
    case "event":
      if (!Object.hasOwn(purposeByReason, input.reason) || purposeByReason[input.reason] !== input.purpose) {
        invalidWake("Invalid task signal reason or purpose.");
      }
      return { kind, zone, reason: input.reason, purpose: input.purpose,
        sourceId: wakeReference(input.sourceId), deadlineAt: wakeInstant(input.deadlineAt) };
    case "daily":
    case "weekly":
    case "monthly":
    case "continuous": {
      const endsAt = wakeInstant(input.endsAt);
      const { maxOccurrences, missed = "coalesce" } = input;
      if (!Number.isInteger(maxOccurrences) || maxOccurrences < 1 || maxOccurrences > MAX_OCCURRENCES
        || (missed !== "skip" && missed !== "coalesce")) invalidWake("Invalid task recurrence limits.");
      const bounds = { zone, endsAt, maxOccurrences, missed };
      if (kind === "continuous") {
        const at = wakeInstant(input.at);
        if (!Number.isInteger(input.cadenceMinutes) || input.cadenceMinutes < 15 || input.cadenceMinutes > 1440
          || endsAt <= at || Date.parse(endsAt) - Date.parse(at) > MAX_OCCURRENCES * DAY) {
          invalidWake("Invalid continuous task cadence or stop time.");
        }
        return { kind, ...bounds, at, cadenceMinutes: input.cadenceMinutes };
      }
      if (endsAt <= resolveNeoTaskWallTime(input.local, zone)) invalidWake("Task recurrence must end after its anchor.");
      return { kind, ...bounds, local: input.local };
    }
    default: return invalidWake("Unsupported task wake rule.");
  }
}

export function neoTaskNominalAt(rule: NeoTaskWakeRule, index: number, effectiveAt: string): string | undefined {
  if ("maxOccurrences" in rule) {
    if (index >= rule.maxOccurrences) return;
    const due = rule.kind === "continuous"
      ? new Date(Date.parse(rule.at) + index * rule.cadenceMinutes * MINUTE).toISOString()
      : resolveNeoTaskWallTime(rule.kind === "monthly" ? monthsAfter(rule.local, index)
        : new Date(wallTime(rule.local) + index * (rule.kind === "weekly" ? 7 : 1) * DAY).toISOString().slice(0, 16), rule.zone);
    return due < rule.endsAt ? due : undefined;
  }
  if (index !== 0) return;
  switch (rule.kind) {
    case "immediate": return effectiveAt;
    case "scheduled": return resolveNeoTaskWallTime(rule.local, rule.zone);
    case "event": return rule.deadlineAt;
    default: return rule.at;
  }
}
