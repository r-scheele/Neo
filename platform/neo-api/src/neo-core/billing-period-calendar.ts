export type BillingDuration = { count: number; unit: "day" | "week" | "month" | "hour" };
export type BillingPeriodRule = { duration: BillingDuration; timeZone: string };

const DAY = 86_400_000;

function formatter(zone: string) {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: zone, calendar: "gregory", numberingSystem: "latn", hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
    second: "2-digit", fractionalSecondDigits: 3,
  });
}

// A UTC-shaped value representing wall time, independent of the host's local zone.
function wallTime(date: Date, format: Intl.DateTimeFormat) {
  const parts = Object.fromEntries(format.formatToParts(date).map(({ type, value }) => [type, Number(value)]));
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second, parts.fractionalSecond);
}

function instant(target: number, format: Intl.DateTimeFormat) {
  const offsets = new Set([-DAY, 0, DAY].map((delta) => wallTime(new Date(target + delta), format) - (target + delta)));
  const candidates = [...offsets].map((offset) => target - offset);
  const exact = candidates.filter((candidate) => wallTime(new Date(candidate), format) === target);
  if (exact.length) return new Date(Math.min(...exact));
  // In a gap use the offset before the change, shifting forward by the size of the gap.
  const afterGap = candidates.filter((candidate) => wallTime(new Date(candidate), format) > target);
  if (!afterGap.length) throw new RangeError("Cannot resolve billing boundary");
  return new Date(Math.min(...afterGap));
}

export function billingBoundary(anchor: Date, index: number, rule: BillingPeriodRule) {
  const { unit, count } = rule.duration;
  if (!Number.isSafeInteger(count) || count < 1 || count > 10_000 || !Number.isSafeInteger(index) || index < 0) {
    throw new RangeError("Invalid billing duration");
  }
  if (index === 0) return anchor;
  if (unit === "hour") return new Date(anchor.getTime() + 3_600_000 * count * index);
  const format = formatter(rule.timeZone);
  const local = new Date(wallTime(anchor, format));
  if (unit === "month") {
    const day = local.getUTCDate();
    local.setUTCDate(1);
    local.setUTCMonth(local.getUTCMonth() + count * index);
    const lastDay = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth() + 1, 0)).getUTCDate();
    local.setUTCDate(Math.min(day, lastDay));
  } else {
    local.setUTCDate(local.getUTCDate() + (unit === "week" ? 7 : 1) * count * index);
  }
  return instant(local.getTime(), format);
}
