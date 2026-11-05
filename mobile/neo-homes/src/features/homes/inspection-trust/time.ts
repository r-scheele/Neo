/** Nigerian visit and approval fields use local WAT, regardless of device timezone. */
export function inspectionWATTimestamp(day: string, time = "00:00"): string {
  const parts = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(day.trim());
  const clock = /^(\d{2}):(\d{2})$/.exec(time.trim());
  if (!parts || !clock) throw new Error("Use DD/MM/YYYY for the date and HH:MM for Nigerian time.");
  const [, date, month, year] = parts;
  const [, hour, minute] = clock;
  const value = new Date(`${year}-${month}-${date}T${hour}:${minute}:00+01:00`);
  const local = new Date(value.getTime() + 3_600_000);
  if (!Number.isFinite(value.getTime()) || local.getUTCFullYear() !== Number(year) || local.getUTCMonth() + 1 !== Number(month)
    || local.getUTCDate() !== Number(date) || local.getUTCHours() !== Number(hour) || local.getUTCMinutes() !== Number(minute)) {
    throw new Error("Choose a valid date and a time between 00:00 and 23:59.");
  }
  return value.toISOString();
}

export function inspectionWATDate(value: string): string {
  return new Date(Date.parse(value) + 3_600_000).toISOString().slice(0, 10).split("-").reverse().join("/");
}

export function inspectionWATDisplay(value: string): string {
  return `${new Date(value).toLocaleString("en-NG", { timeZone: "Africa/Lagos" })} WAT`;
}
