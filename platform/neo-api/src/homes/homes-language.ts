import { formatNaira } from "./homes-costs";
import { scanLocalValues, parseLocalDate, parseLocalMoney } from "../shared/local-values";
import type { HomesSearchSubscription } from "./homes-searches";

export type HomesInitialDemandCriteria = Partial<Pick<
  HomesSearchSubscription,
  "hardRequirements" | "preferences" | "apartmentType" | "areaLabel" | "maxRentMinorUnits" | "maxRentPeriod" | "maxUpfrontMinorUnits" | "unresolvedBudgetMinorUnits" | "moveInStart" | "moveInEnd"
>>;

export type HomesDemandCriteriaExtraction = {
  criteria: HomesInitialDemandCriteria;
  ambiguousRentBudget?: { display: string };
  proximityReference?: string;
  budgetNeedsClarification?: true | string;
  moveDateNeedsClarification?: true | readonly [string, string];
};

export function isHomesDemandIntent(value: string): boolean {
  const demand = /\b(?:(?:looking|searching)\s+for|need|find|want|dey\s+find|new\s+home\s+search)\b/i.test(value);
  const home = /\b(?:flat|house|home|place|apartment|duplex|bungalow|studio|self[- ]contain(?:ed)?|(?:one|two|three|four|1|2|3|4)[- ]*bed(?:room)?)\b/i.test(value);
  return demand && home;
}

export function isHomesSupplyIntent(value: string): boolean {
  return /\b(?:moving|move)\s+out\b|\b(?:list|listing|share)\b[\s\S]*\b(?:flat|house|home|place|apartment|duplex|bungalow|studio|self[- ]contain(?:ed)?|(?:one|two|three|four|1|2|3|4)[- ]*bed(?:room)?)\b/i.test(value);
}

export function extractHomesInitialDemandCriteria(body: string, now: string | undefined): HomesInitialDemandCriteria {
  return extractHomesDemandCriteria(body, now, {}).criteria;
}

export function extractHomesFollowUpDemandCriteria(
  body: string,
  now: string | undefined,
  options: { allowBareBudget?: boolean; budgetMeaning?: "rent" | "upfront"; unresolvedBudgetMinorUnits?: number } = {},
): HomesDemandCriteriaExtraction {
  return extractHomesDemandCriteria(body, now, options);
}

function extractHomesDemandCriteria(
  body: string,
  now: string | undefined,
  options: { allowBareBudget?: boolean; budgetMeaning?: "rent" | "upfront"; unresolvedBudgetMinorUnits?: number },
): HomesDemandCriteriaExtraction {
  const result: HomesInitialDemandCriteria = {};
  const hard=body.match(/\b(?:must(?: have| be)?|non-negotiable|require)\s+([^.;!?]{1,500})/i);if(hard)result.hardRequirements=hard[1].trim();
  const preference=body.match(/\b(?:I )?prefer(?:ably)?\s+([^.;!?]{1,500})/i);if(preference)result.preferences=preference[1].trim();
  const apartment = body.match(/\b((?:studio|duplex|bungalow|self[- ]contain(?:ed)?)|(?:(?:one|two|three|four|1|2|3|4)[- ]*bed(?:room)?)(?:\s+(?:flat|apartment|house|home|duplex|bungalow))?|(?:flat|apartment|house|home|duplex|bungalow))\b/i);
  if (apartment) result.apartmentType = apartment[1].trim();

  const directArea = body.match(/\b(?:around|in)\s+([A-Za-z][A-Za-z0-9 ,.'-]{1,60}?)(?=\s*(?:[.!?;]|,\s*(?:(?:and|but|with)\s+)?(?:(?:must|prefer|require)\b|my\s+(?:entire\s+)?budget|entire\s+budget|annual\s+rent|monthly\s+rent|rent\b|total\b|upfront\b|it\b|nothing\s+pass|no\s+pass|under|below|max(?:imum)?|budget|up\s+to|when|by|immediately|this\s+month|next\s+month|close|near|within)|\s+(?:(?:with|and)\s+)?(?:(?:must|prefer|require)\b|my\s+(?:entire\s+)?budget|entire\s+budget|annual\s+rent|monthly\s+rent|rent\b|total\b|upfront\b|nothing\s+pass|no\s+pass|under|below|max(?:imum)?|budget|up\s+to|when|by|immediately|this\s+month|next\s+month|close|near|within)\b|$))/i);
  const proximity = body.match(/\b(?:close|near|nearby)\s+(?:to\s+)?([A-Za-z0-9][A-Za-z0-9 &'-]{0,80}?)(?=\s*(?:[,.!?;]|\band\b|\bwithin\b|$))/i);
  const fallbackArea = directArea ? undefined : proximity;
  const area = directArea?.[1] ?? fallbackArea?.[1];
  if (area) result.areaLabel = area.trim();
  if (directArea && proximity) {
    result.preferences = [result.preferences, `Close to ${proximity[1].trim()}`].filter(Boolean).join("; ");
  }

  const clauses = body.split(/(?<!\d),|,(?!\d)|;|\bwith\b|\.(?:\s+|$)/i).flatMap((clause) => {
    const between = scanLocalValues(clause).amounts.find(amount => amount.between && amount.range);
    return between ? [clause.slice(0, between.end), ...clause.slice(between.end).split(/\band\b/i)] : clause.split(/\band\b/i);
  });
  let budgetNeedsClarification: true | string | undefined;
  const budgets = clauses.flatMap((clause) => {
    const budget = parseNairaBudget(clause, options.allowBareBudget === true);
    if (typeof budget === "string") {
      budgetNeedsClarification = budget === "clarify" ? true : budget;
      return [];
    }
    return budget ? [{ clause, ...budget }] : [];
  });
  if (options.allowBareBudget && budgets.length > 1) {
    const upfront = budgets.filter(({ clause }) => /\b(?:entire|total|all[ -]?in|upfront)\b/i.test(clause));
    if (budgets.length !== 2 || upfront.length !== 1) {
      budgetNeedsClarification = `Which is your exact limit, ${budgets.map(({ minorUnits }) => formatNaira(minorUnits)).join(" or ")}?`;
      budgets.length = 0;
    }
  }
  if (!budgetNeedsClarification && budgets.length === 0 && options.unresolvedBudgetMinorUnits && (/\b(?:rent|entire|total|all[ -]?in|upfront)\b/i.test(body) || parseRentPeriod(body))) {
    budgets.push({ clause: body, minorUnits: options.unresolvedBudgetMinorUnits });
  }
  let ambiguousRentBudget: HomesDemandCriteriaExtraction["ambiguousRentBudget"];
  for (const { clause, minorUnits } of budgets) {
    const rentPeriod = parseRentPeriod(clause);
    const upfrontBudget = (options.budgetMeaning === "upfront" || /\b(?:entire|total|all[ -]?in|upfront)\b/i.test(clause));
    if (upfrontBudget) {
      result.maxUpfrontMinorUnits = minorUnits;
    } else if (rentPeriod) {
      result.maxRentMinorUnits = minorUnits;
      result.maxRentPeriod = rentPeriod;
    } else {
      result.unresolvedBudgetMinorUnits = minorUnits;
      ambiguousRentBudget = { display: formatNairaBudget(minorUnits) };
    }
  }

  const { window, clarify } = parseMoveWindow(body, now);
  Object.assign(result, window);
  return {
    criteria: result,
    ...(budgetNeedsClarification ? { budgetNeedsClarification } : {}),
    ...(clarify ? { moveDateNeedsClarification: clarify } : {}),
    ...(ambiguousRentBudget ? { ambiguousRentBudget } : {}),
    ...(directArea && proximity ? { proximityReference: proximity[1].trim() } : {}),
  };
}

function parseNairaBudget(clause: string, allowBareBudget: boolean): { minorUnits: number } | string | undefined {
  const candidates = scanLocalValues(clause).amounts.filter(amount => !amount.quantity &&
    (amount.prefix || amount.between || amount.labelled || (amount.suffixed && /\b(?:rent|budget|upfront|total)\b/i.test(clause)) || (allowBareBudget && (amount.suffixed || Number(amount.digits.replaceAll(",", "")) >= 1000))) &&
    (amount.label !== "#" || amount.prefix || (allowBareBudget && !clause.slice(0, amount.start).trim()) || /\b(?:rent|budget|upfront|total package)\s*[-:–—]?\s*$/i.test(clause.slice(0, amount.start))));
  const first = candidates[0];
  if (!first) return allowBareBudget && /^\s*\d+(?:\.\d+)?\s*$/.test(clause) ? "clarify" : undefined;
  const parsed = parseLocalMoney(`${first.prefix ?? ""} ${first.token}`, { declaredCurrency: allowBareBudget && Number(first.digits.replaceAll(",", "")) >= 1000 });
  if (first.range) return `Which is your exact limit, ${first.token} or ${first.range.token}?`;
  if (!parsed.ok || parsed.value.qualifier === "range" || parsed.value.qualifier === "floor" || parsed.value.minorUnits === 0) return "clarify";
  if (candidates.length > 1) return `Which is your exact limit, ${candidates.map(({ token }) => token).join(" or ")}?`;
  if (parsed.value.qualifier === "approximate") return `What exact ${parseRentPeriod(clause) ?? ""} Naira limit should I use? You mentioned about ${formatNaira(parsed.value.minorUnits)}.`.replace("  ", " ");
  return { minorUnits: parsed.value.minorUnits };
}

function parseRentPeriod(value: string): "monthly" | "annual" | undefined {
  if (/\bmonthly\b|\b(?:per|a)\s+month\b|\/\s*month\b|^\s*month\s*$/i.test(value)) return "monthly";
  if (/\b(?:yearly|annual|annually)\b|\b(?:per|a)\s+year\b|\/\s*year\b|^\s*year\s*$/i.test(value)) return "annual";
  return undefined;
}

function formatNairaBudget(minorUnits: number): string {
  if (minorUnits % 100_000_000 === 0) return `₦${minorUnits / 100_000_000}m`;
  if (minorUnits % 100_000 === 0) return `₦${minorUnits / 100_000}k`;
  return formatNaira(minorUnits);
}

export function homesLocalValueClarification(extraction: HomesDemandCriteriaExtraction): string | undefined {
  if (extraction.budgetNeedsClarification) return extraction.budgetNeedsClarification === true
    ? "What exact Naira amount is your limit?" : extraction.budgetNeedsClarification;
  return homesDateClarification(extraction.moveDateNeedsClarification, "move-in");
}

export function homesDateClarification(dates: HomesDemandCriteriaExtraction["moveDateNeedsClarification"], field: "move-in" | "availability"): string | undefined {
  if (dates) return dates === true ? (field === "move-in" ? "What future date do you want to move in?" : "What future date will the apartment be available?")
    : `Do you mean ${dates[0]} or ${dates[1]} for ${field}?`;
  return undefined;
}

type MoveWindow = Pick<HomesInitialDemandCriteria, "moveInStart" | "moveInEnd">;

function parseMoveWindow(value: string, sourceTime: string | undefined): { window: MoveWindow; clarify?: true | readonly [string, string] } {
  const clock = () => sourceTime ? new Date(sourceTime) : undefined;
  const localToday = parseLocalDate("today", { clock });
  const dateAlternative = /\bor\s+(?:(?:next\s+)?(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)|today|tomorrow|\d{1,4}[/.-]\d{1,2}[/.-]\d{2,4})\b/i;
  if (dateAlternative.test(value)) return { window: {}, clarify: true };
  if (!localToday.ok) return { window: {} };
  const today = localToday.value.date;
  const current = new Date(`${today}T00:00:00Z`);
  if (/\b(?:immediately|asap|right\s+away)\b/i.test(value)) return { window: { moveInStart: today } };
  if (/\bthis\s+month\b/i.test(value)) return { window: { moveInStart: today, moveInEnd: endOfMonth(current.getUTCFullYear(), current.getUTCMonth()) } };
  if (/\bnext\s+month\b/i.test(value)) {
    const start = new Date(Date.UTC(current.getUTCFullYear(), current.getUTCMonth() + 1, 1));
    return { window: { moveInStart: start.toISOString().slice(0, 10), moveInEnd: endOfMonth(start.getUTCFullYear(), start.getUTCMonth()) } };
  }
  if (/\bjust\s+looking\b/i.test(value)) return { window: { moveInStart: today, moveInEnd: endOfMonth(current.getUTCFullYear(), current.getUTCMonth() + 5) } };
  const { dates } = scanLocalValues(value);
  if (dates.length) {
    const resolved = dates.map(date => parseLocalDate(date, { clock }));
    const first = resolved[0], second = resolved[1];
    if (!first?.ok || (second && (!second.ok || first.value.date > second.value.date)) || resolved.length > 2) {
      return { window: {}, clarify: true };
    }
    return { window: { moveInStart: first.value.date, ...(second?.ok ? { moveInEnd: second.value.date } : {}) } };
  }
  const relative = /(?:\b(?:available|availability|move(?: in)?)(?:\s+(?:by|on|from))?|(?:^|[,;])\s*by)\s+((?:next\s+)?(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)|today|tomorrow)\b/i.exec(value)
    ?? /^\s*(?:(?:from|on|by)\s+)?((?:next\s+)?(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)|today|tomorrow)(?:\s+(?:morning|afternoon|evening))?[.!?]?\s*$/i.exec(value);
  if (!relative) return /^(?:(?:on|from)\s+)?(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)\s+\d/i.test(value.trim()) ? { window: {}, clarify: true } : { window: {} };
  if (/^\s+\d/.test(value.slice(relative.index + relative[0].length))) return { window: {}, clarify: true };
  const date = relative[1]!;
  const parsed = parseLocalDate(date, { clock });
  return parsed.ok ? { window: { moveInStart: parsed.value.date } }
    : { window: {}, clarify: parsed.reason === "ambiguous_date" ? parsed.candidates : true };
}

function endOfMonth(year: number, zeroBasedMonth: number): string {
  return new Date(Date.UTC(year, zeroBasedMonth + 1, 0)).toISOString().slice(0, 10);
}
