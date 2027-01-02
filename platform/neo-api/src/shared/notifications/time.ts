const DAY = 86_400_000;
export const NO_WINDOW_AFTER = DAY;

export function isNotificationWindowOpen(lastInboundAt: string | undefined, now: string) {
  const age = Date.parse(now) - Date.parse(lastInboundAt ?? "");
  return age >= 0 && age < NO_WINDOW_AFTER;
}

export function localNotificationTime(now: string, timezone: string) {
  const format = new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone, year: "numeric", month: "numeric", day: "numeric",
    hour: "numeric", minute: "numeric", hourCycle: "h23",
  });
  const parts = Object.fromEntries(format.formatToParts(new Date(now)).map(({ type, value }) => [type, Number(value)]));
  return { day: Date.UTC(parts.year, parts.month - 1, parts.day), minute: parts.hour * 60 + parts.minute };
}

function wallMinute(utc: number, timezone: string) {
  const time = localNotificationTime(new Date(utc).toISOString(), timezone);
  return time.day + time.minute * 60_000;
}

export function localNotificationInstant(day: number, minute: number, timezone: string): string {
  const target = day + minute * 60_000;
  // Offsets on either side also cover daylight saving gaps and repeated hours.
  const offsets = new Set([-DAY, 0, DAY].map((delta) => wallMinute(target + delta, timezone) - target - delta));
  const possible = [...offsets].map((offset) => target - offset).sort((a, b) => a - b);
  const resolved = possible.find((utc) => wallMinute(utc, timezone) === target)
    ?? possible.find((utc) => wallMinute(utc, timezone) > target);
  if (resolved === undefined) throw new Error("Unable to resolve notification time.");
  return new Date(resolved).toISOString();
}

export function quietUntil(now: string, timezone: string, from: number, to: number): string | undefined {
  const { day, minute } = localNotificationTime(now, timezone);
  if (from === to || (from < to ? minute < from || minute >= to : minute < from && minute >= to)) return;
  const end = localNotificationInstant(day + (from > to && minute >= from ? DAY : 0), to, timezone);
  if (end > now) return end;
  // The second occurrence of an overnight end during a repeated local hour.
  const repeatMinutes = Math.ceil((Date.parse(now) - Date.parse(end)) / 60_000) + 1;
  return new Date(Date.parse(end) + repeatMinutes * 60_000).toISOString();
}

export function notificationDay(now: string, timezone: string) {
  const { day } = localNotificationTime(now, timezone);
  return { start: localNotificationInstant(day, 0, timezone), end: localNotificationInstant(day + DAY, 0, timezone) };
}

export function digestPeriod(now: string, timezone: string, minute: number, weeklyDay?: number) {
  let { day } = localNotificationTime(now, timezone);
  const interval = weeklyDay === undefined ? DAY : 7 * DAY;
  if (weeklyDay !== undefined) day -= ((new Date(day).getUTCDay() + 7 - weeklyDay) % 7) * DAY;
  let due = localNotificationInstant(day, minute, timezone);
  if (due > now) {
    day -= interval;
    due = localNotificationInstant(day, minute, timezone);
  }
  return { date: new Date(day).toISOString().slice(0, 10), due, end: localNotificationInstant(day + interval, minute, timezone) };
}

export function nextMonday(now: string, timezone: string) {
  const { day } = localNotificationTime(now, timezone);
  const days = (8 - new Date(day).getUTCDay()) % 7 || 7;
  return localNotificationInstant(day + days * DAY, 0, timezone);
}

/** Saturday and Sunday in Nigeria. On any other day, the instant Saturday begins there. */
export function weekendHold(now: string): string | undefined {
  const { day } = localNotificationTime(now, "Africa/Lagos");
  const weekday = new Date(day).getUTCDay();
  if (weekday === 0 || weekday === 6) return;
  return localNotificationInstant(day + (6 - weekday) * DAY, 0, "Africa/Lagos");
}
