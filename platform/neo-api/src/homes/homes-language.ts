import { formatNaira } from "./homes-costs";
import { parseLocalDate, parseLocalMoney } from "../shared/local-values";
import type { HomesSearchSubscription } from "./homes-searches";

export type HomesInitialDemandCriteria = Partial<Pick<
  HomesSearchSubscription,
  "hardRequirements" | "preferences" | "apartmentType" | "areaLabel" | "maxRentMinorUnits" | "maxRentPeriod" | "maxUpfrontMinorUnits" | "unresolvedBudgetMinorUnits" | "moveInStart" | "moveInEnd"
>>;

export type HomesDemandCriteriaExtraction = {
  criteria: HomesInitialDemandCriteria;
  ambiguousRentBudget?: { display: string };
  proximityReference?: string;
  budgetNeedsClarification?: true;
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

  const clauses = body.split(/(?<!\d),|,(?!\d)|;|\bwith\b|\band\b(?=\s+(?:annual|monthly|rent|upfront|total|my|must|prefer)\b)|\.(?:\s+|$)/i);
  let budgetNeedsClarification = false;
  const budgets = clauses.flatMap((clause) => {
    const budget = parseNairaBudget(clause, options.allowBareBudget === true);
    if (budget === "clarify") {
      budgetNeedsClarification = true;
      return [];
    }
    return budget ? [{ clause, ...budget }] : [];
  });
  if (!budgetNeedsClarification && budgets.length === 0 && options.unresolvedBudgetMinorUnits && (/\b(?:rent|entire|total|all[ -]?in|upfront)\b/i.test(body) || parseRentPeriod(body))) {
    budgets.push({ clause: body, minorUnits: options.unresolvedBudgetMinorUnits, ambiguous: false });
  }
  let ambiguousRentBudget: HomesDemandCriteriaExtraction["ambiguousRentBudget"];
  for (const { clause, minorUnits, ambiguous } of budgets) {
    const rentPeriod = ambiguous ? undefined : parseRentPeriod(clause);
    const upfrontBudget = !ambiguous && (options.budgetMeaning === "upfront" || /\b(?:entire|total|all[ -]?in|upfront)\b/i.test(clause));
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
    ...(budgetNeedsClarification ? { budgetNeedsClarification: true } : {}),
    ...(clarify ? { moveDateNeedsClarification: clarify } : {}),
    ...(ambiguousRentBudget ? { ambiguousRentBudget } : {}),
    ...(directArea && proximity ? { proximityReference: proximity[1].trim() } : {}),
  };
}

const moneyToken = String.raw`(?:₦\s*|NGN\s*|#)?\d[\d,]*(?:\.\d+)?(?:\s*(?:million|thousand|[km]))?(?![\w.]|,\d)`;
const moneyRange = String.raw`${moneyToken}(?:\s*(?:[-–—]|\b(?:to|and|reach)\b)\s*${moneyToken})?`;
const budgetLead = /\b(?:nothing pass|no pass|under|below|around|(?:should(?:n['’]t| not)|can(?:not|'t)|not|no) be more than|max(?:imum)?(?: (?:rent|budget))?|up to|budget(?: (?:is|na|of))?)\s*[:=]?\s*/gi;
const budgetAmount = new RegExp(String.raw`^(?:(?:between|from)\s+)?${moneyRange}(?![/.-]\d)`, "i");
const explicitMoney = /(?<![\w-])(?:₦\s*|\bNGN\s*)\d[\d,]*(?:\.\d+)?(?:\s*(?:million|thousand|[km]))?(?![\w.]|,\d)/gi;

function parseNairaBudget(value: string, allowBareBudget: boolean): { minorUnits: number; ambiguous: boolean } | "clarify" | undefined {
  const clause = value.trim();
  const bounded = [...clause.matchAll(budgetLead)].flatMap((lead) => {
    const candidate = budgetAmount.exec(clause.slice(lead.index + lead[0].length))?.[0];
    return candidate ? [lead[0] + candidate] : [];
  })[0];
  const explicit = [...clause.matchAll(explicitMoney)].filter((match) => !/(?:https?:\/\/\S*|-\s*)$/i.test(clause.slice(0, match.index)));
  const explicitRange = explicit[0] ? budgetAmount.exec(clause.slice(explicit[0].index))?.[0] : undefined;
  const standalone = allowBareBudget && /^(?:#|₦|NGN\s+|\d|between\b|from\b|about\b|like\b)/i.test(clause);
  const typedBudget = clause.replace(/\s+(?:total(?: package)?(?: upfront)?|upfront|all[ -]?in)\s*$/i, "");
  const text = bounded ?? explicitRange ?? (standalone ? typedBudget : undefined);
  if (!text) return undefined;
  const declaredCurrency = standalone && /^(?:\d{4,}|\d{1,3}(?:,\d{3})+)(?:\.\d+)?(?:\s|$)/.test(text);
  const parsed = parseLocalMoney(text, { declaredCurrency });
  if (!parsed.ok || parsed.value.qualifier === "range" || parsed.value.qualifier === "floor" ||
      parsed.value.qualifier === "approximate" || parsed.value.minorUnits === 0) return "clarify";
  return { minorUnits: parsed.value.minorUnits, ambiguous: explicit.length > 1 };
}

function parseRentPeriod(value: string): "monthly" | "annual" | undefined {
  if (/\bmonthly\b|\b(?:per|a)\s+month\b|^\s*month\s*$/i.test(value)) return "monthly";
  if (/\b(?:yearly|annual|annually)\b|\b(?:per|a)\s+year\b|^\s*year\s*$/i.test(value)) return "annual";
  return undefined;
}

function formatNairaBudget(minorUnits: number): string {
  if (minorUnits % 100_000_000 === 0) return `₦${minorUnits / 100_000_000}m`;
  if (minorUnits % 100_000 === 0) return `₦${minorUnits / 100_000}k`;
  return formatNaira(minorUnits);
}

export function homesLocalValueClarification(extraction: HomesDemandCriteriaExtraction): string | undefined {
  if (extraction.budgetNeedsClarification) return "What exact Naira amount is your limit?";
  const dates = extraction.moveDateNeedsClarification;
  if (dates) return dates === true ? "What future date do you want to move in?"
    : `Do you mean ${dates[0]} or ${dates[1]} for move-in?`;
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
  const dates = [...value.matchAll(/(?<![\w/#])(?:\d{4}-\d{2}-\d{2}|\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4})(?![\w/.-])/g)];
  if (dates.length) {
    const resolved = dates.map(([date]) => parseLocalDate(date, { clock }));
    const first = resolved[0], second = resolved[1];
    if (!first?.ok || (second && (!second.ok || first.value.date > second.value.date)) || resolved.length > 2) {
      return { window: {}, clarify: true };
    }
    return { window: { moveInStart: first.value.date, ...(second?.ok ? { moveInEnd: second.value.date } : {}) } };
  }
  const relative = /(?:^\s*|\b(?:by|on|from|move(?: in)?(?: on)?)\s+|[,;]\s*)(?<date>(?:next\s+)?(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)|today|tomorrow)(?:\s+(?:morning|afternoon|evening))?\b/i.exec(value);
  if (!relative) return { window: {} };
  const parsed = parseLocalDate(relative.groups!.date!, { clock });
  return parsed.ok ? { window: { moveInStart: parsed.value.date } }
    : { window: {}, clarify: parsed.reason === "ambiguous_date" ? parsed.candidates : true };
}

function endOfMonth(year: number, zeroBasedMonth: number): string {
  return new Date(Date.UTC(year, zeroBasedMonth + 1, 0)).toISOString().slice(0, 10);
}
