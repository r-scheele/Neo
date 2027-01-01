import { resolveNeoTaskWallTime } from "../../../platform/neo-api/src/neo-core/task-wake-rules";

export type Timing = { kind: "once"; at: string } | { kind: "daily" | "weekly" | "monthly"; local: string };
const days = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const amounts = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen"];
const relative = /\bin (\d{1,5}|[a-z]+) (mins?|minutes?|hours?|days?|weeks?)\b/i;
const calendar = /\b(?:on (?:the )?(\d{1,2})(?:st|nd|rd|th)? of every month|every day|(?:every |on )?(monday|tuesday|wednesday|thursday|friday|saturday|sunday)|daily|tomorrow|today|\d{4}-\d{2}-\d{2})\b/i;
const shortWeekday = /(?:^|\bon |(?<=\d[ap]m |\d:\d\d )|(?=\w{3,5}[.,]? (?:at\b|\d)))\b(?:mon|tues?|wed|thu(?:rs?)?|fri|sat|sun)\b/i;
const namedDate = /\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b/gi;
const writtenDay = /\b(?:first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|eleventh|twelfth|thirteenth|fourteenth|fifteenth|sixteenth|seventeenth|eighteenth|nineteenth|twentieth|thirtieth)\b/i;
const clock = /(?:^|\s)(?:at )?(\d{1,2})(?::(\d\d))?\s*(am|pm)\b|(?:^|\s)(?:at )?(\d{1,2}):(\d\d)\b/i;

export function localDay(now: string, zone: string) {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: zone, dateStyle: "short" }).format(new Date(now));
}

export function reminderRequest(raw: string, now: string, zone: string): { text: string; when?: Timing; date?: string; needsDate?: true } {
  const value = raw.trim().replace(/[.!?]+$/, "").replace(/\s+/g, " ").replace(/\bremind me\b/i, "").trim();
  const unclear = { text: "", needsDate: true } as const;
  // Don't drop an uncertain weekday and silently use today's clock time.
  if (shortWeekday.test(value)
      || /\b(?:last|this|coming) (?:mon|tues|wednes|thurs|fri|satur|sun)day\b/i.test(value)) return unclear;
  const rel = relative.exec(value);
  const day = calendar.exec(value);
  const time = clock.exec(value);
  const rest = value.replace(/\bon (?=\d{4}-\d{2}-\d{2}\b)/i, "").replace(calendar, " ").replace(clock, " ").replace(/\s+/g, " ");
  // Reject leftover date fragments before either a relative time or today's clock can win.
  const fragment = rest.replace(relative, " ");
  for (const month of fragment.matchAll(namedDate)) {
    if (writtenDay.test(fragment) || /\b(?:on|in|of|\d{1,2}(?:st|nd|rd|th)?)\s+$/i.test(fragment.slice(0, month.index))
        || /^[., ]+(?:the\b|\d)/i.test(fragment.slice(month.index + month[0].length))) return unclear;
  }
  if (/\b\d{1,2}[./-]\d{1,2}\b|\bon (?:the )?\d{1,2}(?:st|nd|rd|th)?\b/i.test(rest)
      || calendar.test(rest)) return unclear;
  const clean = (s: string) => s.replace(/^[ ,]+|[ ,]+$/g, "").replace(/^to /i, "").trim();
  // Only treat “next match” as a subject when the user supplies the timing.
  const timing = time || rel ? value.replace(/\b(to|about) ([^,]*? )?next match\b/i, "$1 $2match") : value;
  if (/\b(?:next|before|after)\b/i.test(timing)) return { text: "" };
  if (rel) {
    const n = /^in (?:an hour|a minute)$/i.test(rel[0]) ? 1 : Number(rel[1]) || amounts.indexOf(rel[1].toLowerCase());
    // Never schedule only the first part of a compound duration.
    const tail = value.slice(rel.index + rel[0].length).replace(/^[ ,]+/, "");
    if (/^(?:and|plus|half|a half|a quarter)\b|^\+/i.test(tail) || relative.test("in " + tail)) return { text: "" };
    const rest = value.replace(rel[0], "");
    if (n < 1 || time || day || relative.test(rest)) return { text: "" };
    const minutes = n * ({ m: 1, h: 60, d: 1440, w: 10080 }[rel[2][0].toLowerCase()]!);
    return { text: clean(rest), when: { kind: "once", at: new Date(Date.parse(now) + minutes * 60000).toISOString() } };
  }
  const date = day?.[0].toLowerCase();
  // A weekday plus a calendar day needs an exact date, not the nearest weekday.
  if (day?.[2] && /^,? (?:the )?\d{1,2}(?:st|nd|rd|th)?\b/i.test(value.slice(day.index + day[0].length).replace(clock, " "))) return unclear;
  if (clock.test(rest) || /\bat \d|\bevery\b/i.test(rest)) return { text: "" };
  const text = clean(rest);
  if (!time) return { text, date };
  const hour = Number(time[1] ?? time[4]);
  const minute = Number(time[2] ?? time[5] ?? 0);
  if (minute > 59 || (time[3] ? hour < 1 || hour > 12 : hour > 23)) return { text: "" };
  const hh = time[3] ? hour % 12 + (/pm/i.test(time[3]) ? 12 : 0) : hour;
  const suffix = "T" + String(hh).padStart(2, "0") + ":" + String(minute).padStart(2, "0");
  const today = localDay(now, zone);
  const base = new Date(today + "T00:00Z");
  const weekday = days.indexOf(day?.[2]?.toLowerCase() ?? "");
  const monthly = Number(day?.[1]);
  if (day?.[1] && (!monthly || monthly > 31)) return { text: "" };
  if (date === "tomorrow") base.setUTCDate(base.getUTCDate() + 1);
  if (weekday >= 0) base.setUTCDate(base.getUTCDate() + (weekday + 7 - base.getUTCDay()) % 7);
  const repeat = monthly ? "monthly" : weekday >= 0 && date?.startsWith("every ") ? "weekly" : date === "daily" || date === "every day" ? "daily" : undefined;
  for (let i = 0; i < 4; i++) {
    const candidate = new Date(base);
    if (monthly) candidate.setUTCMonth(base.getUTCMonth() + i, monthly);
    else candidate.setUTCDate(base.getUTCDate() + i * (weekday >= 0 ? 7 : 1));
    if (monthly && candidate.getUTCDate() !== monthly) continue;
    const local = (date && /^\d/.test(date) ? date : candidate.toISOString().slice(0, 10)) + suffix;
    const at = resolveNeoTaskWallTime(local, zone);
    if (Date.parse(at) > Date.parse(now)) return { text, ...(date ? { date } : {}), when: repeat ? { kind: repeat, local } : { kind: "once", at } };
    if (date && !repeat && weekday < 0) break;
  }
  return { text: "" };
}
