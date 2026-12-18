export function parseProgrammeIsoInstant(value: unknown, allowProviderFormat = false) {
  const match = typeof value === "string"
    ? /^(\d{4}-\d{2}-\d{2})([T ])(\d{2}:\d{2}:\d{2})(\.\d+)?(Z|[+-]\d{2}:?\d{2})$/.exec(value)
    : null;
  if (!match || (!allowProviderFormat && (match[2] !== "T" || (match[4]?.length ?? 0) > 4
    || (match[5] !== "Z" && match[5]!.length !== 6)))) {
    return { error: "format" } as const;
  }
  const [, calendarDay, , clock, fraction = "", offset] = match;
  const day = new Date(`${calendarDay}T00:00:00Z`);
  if (!Number.isFinite(day.getTime()) || day.toISOString().slice(0, 10) !== calendarDay) {
    return { error: "date" } as const;
  }
  const timestamp = Date.parse(`${calendarDay}T${clock}${fraction.slice(0, 4)}${offset}`);
  if (!Number.isFinite(timestamp) || (allowProviderFormat && clock!.startsWith("24:"))) return { error: "time" } as const;
  return { timestamp } as const;
}
