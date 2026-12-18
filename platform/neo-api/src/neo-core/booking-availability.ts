export class NeoBookingError extends Error {
  constructor(public readonly code: "invalid_input" | "not_found" | "unavailable" | "conflict" | "payment_unverified", message: string) {
    super(message);
    this.name = "NeoBookingError";
  }
}

export type NeoBookingRules = {
  timeZone: string;
  durationMinutes: number;
  bufferBeforeMinutes: number;
  bufferAfterMinutes: number;
  capacity: number;
  windows: { day: number; opens: string; closes: string }[];
  blackoutDates: string[];
  payment?: {
    amountMinorUnits: number; currency: string; holdMinutes: number;
    programmeRule?: { instanceId: string; ruleKey: string };
  };
  reminderMinutes?: number;
};

export type BookingTime = { startsAt: string; endsAt: string; occupiedFrom: string; occupiedUntil: string };
const MINUTE = 60_000;
const DAY = 1440 * MINUTE;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export function bookingInstant(value: string): string {
  const instant = Date.parse(value);
  if (!ISO.test(value) || !Number.isFinite(instant) || new Date(instant).toISOString() !== value) {
    throw new NeoBookingError("invalid_input", "Use a canonical UTC timestamp.");
  }
  return value;
}

function dateStart(value: string): number {
  if (!DATE.test(value)) throw new NeoBookingError("invalid_input", "Use a calendar date in YYYY-MM-DD form.");
  return Date.parse(bookingInstant(`${value}T00:00:00.000Z`));
}

function minuteOfDay(value: string): number {
  if (value === "24:00") return 1440;
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)) throw new NeoBookingError("invalid_input", "Invalid local opening hours.");
  return Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
}

function integer(value: number, min: number, max: number): boolean {
  return Number.isSafeInteger(value) && value >= min && value <= max;
}

function formatter(timeZone: string): Intl.DateTimeFormat {
  if (typeof timeZone !== "string" || !/^[A-Za-z][A-Za-z0-9_+/-]{0,79}$/.test(timeZone)) {
    throw new NeoBookingError("invalid_input", "Use a named time zone.");
  }
  try {
    return new Intl.DateTimeFormat("en-GB", {
      timeZone, calendar: "iso8601", numberingSystem: "latn", hourCycle: "h23",
      year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
    });
  } catch {
    throw new NeoBookingError("invalid_input", "Use a valid IANA time zone.");
  }
}

function localWallTime(instant: number, format: Intl.DateTimeFormat): number {
  const parts = Object.fromEntries(format.formatToParts(instant).map(({ type, value }) => [type, value]));
  return Date.parse(`${parts.year.padStart(4, "0")}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}Z`);
}

export function bookingRules(input: NeoBookingRules): NeoBookingRules {
  if (!input || !integer(input.durationMinutes, 1, 1440)
    || !integer(input.bufferBeforeMinutes, 0, 1440) || !integer(input.bufferAfterMinutes, 0, 1440)
    || !integer(input.capacity, 1, 1000) || !Array.isArray(input.windows) || input.windows.length < 1 || input.windows.length > 28
    || !Array.isArray(input.blackoutDates) || input.blackoutDates.length > 366
    || (input.reminderMinutes !== undefined && !integer(input.reminderMinutes, 1, 43_200))) {
    throw new NeoBookingError("invalid_input", "Invalid booking rules.");
  }
  const timeZone = formatter(input.timeZone).resolvedOptions().timeZone;
  const blackoutDates = [...new Set(input.blackoutDates)];
  blackoutDates.forEach(dateStart);
  const span = input.bufferBeforeMinutes + input.durationMinutes + input.bufferAfterMinutes;
  const windows = input.windows.map((window) => {
    if (!window || !integer(window.day, 0, 6) || minuteOfDay(window.closes) - minuteOfDay(window.opens) < span) {
      throw new NeoBookingError("invalid_input", "A booking and its buffers must fit within each opening window.");
    }
    return { day: window.day, opens: window.opens, closes: window.closes };
  }).sort((a, b) => a.day - b.day || a.opens.localeCompare(b.opens));
  if (windows.some((window, index) => index > 0 && windows[index - 1].day === window.day && windows[index - 1].closes > window.opens)) {
    throw new NeoBookingError("invalid_input", "Opening windows cannot overlap.");
  }
  const payment = input.payment;
  const programmeRule = payment?.programmeRule;
  if (payment !== undefined && (!payment || !integer(payment.amountMinorUnits, 1, 2_147_483_647)
    || !/^[A-Z]{3}$/.test(payment.currency) || !integer(payment.holdMinutes, 1, 1440))) {
    throw new NeoBookingError("invalid_input", "Invalid booking payment terms.");
  }
  if (programmeRule !== undefined && (!programmeRule
    || typeof programmeRule.instanceId !== "string" || !/^[A-Za-z0-9_-]{1,160}$/.test(programmeRule.instanceId)
    || typeof programmeRule.ruleKey !== "string" || !/^[a-z][a-z0-9_-]{0,63}$/.test(programmeRule.ruleKey))) {
    throw new NeoBookingError("invalid_input", "Invalid booking payment rule.");
  }
  return {
    timeZone, durationMinutes: input.durationMinutes, bufferBeforeMinutes: input.bufferBeforeMinutes,
    bufferAfterMinutes: input.bufferAfterMinutes, capacity: input.capacity, windows, blackoutDates,
    ...(payment && { payment: {
      amountMinorUnits: payment.amountMinorUnits, currency: payment.currency, holdMinutes: payment.holdMinutes,
      ...(programmeRule && { programmeRule: { instanceId: programmeRule.instanceId, ruleKey: programmeRule.ruleKey } }),
    } }),
    ...(input.reminderMinutes !== undefined && { reminderMinutes: input.reminderMinutes }),
  };
}

export function localBookingDate(startsAt: string, timeZone: string): string {
  return new Date(localWallTime(Date.parse(startsAt), formatter(timeZone))).toISOString().slice(0, 10);
}

export function generateBookingTimes(rules: NeoBookingRules, fromDate: string, throughDate: string): BookingTime[] {
  const from = dateStart(fromDate);
  const through = dateStart(throughDate);
  if (through < from || through - from >= 31 * DAY) throw new NeoBookingError("invalid_input", "Choose up to 31 calendar days.");
  const format = formatter(rules.timeZone);
  const span = rules.bufferBeforeMinutes + rules.durationMinutes + rules.bufferAfterMinutes;
  const slots: BookingTime[] = [];
  for (let day = from; day <= through; day += DAY) {
    if (rules.blackoutDates.includes(new Date(day).toISOString().slice(0, 10))) continue;
    const windows = rules.windows.filter((window) => window.day === new Date(day).getUTCDay());
    if (!windows.length) continue;
    // Sample offsets on both sides of local midnight so repeated wall times can be mapped to both instants.
    const offsets = new Set([-36, -12, 0, 12, 36].map((hours) => {
      const sample = day + hours * 60 * MINUTE;
      return localWallTime(sample, format) - sample;
    }));
    const instants = (wall: number) => [...offsets].map((offset) => wall - offset)
      .filter((instant) => localWallTime(instant, format) === wall);
    for (const window of windows) {
      const opens = minuteOfDay(window.opens);
      const closes = minuteOfDay(window.closes);
      for (let minute = opens; minute + span <= closes; minute += span) {
        const wall = day + minute * MINUTE;
        const startingWall = wall + rules.bufferBeforeMinutes * MINUTE;
        for (const start of instants(startingWall)) {
          const occupiedFrom = start - rules.bufferBeforeMinutes * MINUTE;
          const endsAt = start + rules.durationMinutes * MINUTE;
          const occupiedUntil = endsAt + rules.bufferAfterMinutes * MINUTE;
          // Skip blocks whose wall time changes across a clock transition. Repeated complete blocks remain distinct.
          if (localWallTime(occupiedFrom, format) !== wall
            || localWallTime(occupiedUntil - 1000, format) !== wall + span * MINUTE - 1000) continue;
          slots.push({
            startsAt: new Date(start).toISOString(), endsAt: new Date(endsAt).toISOString(),
            occupiedFrom: new Date(occupiedFrom).toISOString(), occupiedUntil: new Date(occupiedUntil).toISOString(),
          });
        }
      }
    }
  }
  return slots.sort((a, b) => a.startsAt.localeCompare(b.startsAt));
}
