import type { HomesSearchSubscription } from "./homes-searches";

export type HomesInitialDemandCriteria = Partial<Pick<
  HomesSearchSubscription,
  "hardRequirements" | "preferences" | "apartmentType" | "areaLabel" | "maxRentMinorUnits" | "maxRentPeriod" | "maxUpfrontMinorUnits" | "unresolvedBudgetMinorUnits" | "moveInStart" | "moveInEnd"
>>;

export type HomesDemandCriteriaExtraction = {
  criteria: HomesInitialDemandCriteria;
  ambiguousRentBudget?: { amount: number; display: string };
  proximityReference?: string;
};

export function isHomesDemandIntent(value: string): boolean {
  const demand = /\b(?:(?:looking|searching)\s+for|need|find|want|dey\s+find|new\s+home\s+search)\b/i.test(value);
  const home = /\b(?:flat|house|home|place|apartment|duplex|bungalow|studio|self[- ]contain(?:ed)?|(?:one|two|three|four|1|2|3|4)[- ]*bed(?:room)?)\b/i.test(value);
  return demand && home;
}

export function isHomesSupplyIntent(value: string): boolean {
  return /\b(?:moving|move)\s+out\b|\b(?:list|listing|share)\b[\s\S]*\b(?:flat|house|home|place|apartment|duplex|bungalow|studio|self[- ]contain(?:ed)?|(?:one|two|three|four|1|2|3|4)[- ]*bed(?:room)?)\b/i.test(value);
}

export function extractHomesInitialDemandCriteria(body: string, now: string): HomesInitialDemandCriteria {
  return extractHomesDemandCriteria(body, now, {}).criteria;
}

export function extractHomesFollowUpDemandCriteria(
  body: string,
  now: string,
  options: { allowBareBudget?: boolean; budgetMeaning?: "rent" | "upfront"; unresolvedBudgetMinorUnits?: number } = {},
): HomesDemandCriteriaExtraction {
  return extractHomesDemandCriteria(body, now, options);
}

function extractHomesDemandCriteria(
  body: string,
  now: string,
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

  const clauses = body.replace(/(?<=\d),(?=\d)/g, "").split(/[,;]|\b(?:and|with)\b|\.(?:\s+|$)/i);
  const budgets = clauses.flatMap((clause) => {
    const budgetClause = options.allowBareBudget || /\b(?:budget|rent|upfront|total package)\b/i.test(clause)
      ? clause.replace(/(^\s*|\b(?:budget|rent|upfront|total package)(?:\s+(?:is|na|of))?\s*[:=-]?\s*)#(?=\d+(?:\.\d+)?\s*[km]?(?![\w.]))/gi, "$1₦")
      : clause;
    const budget = parseNairaBudget(budgetClause, options.allowBareBudget === true);
    const moneyMentions = budgetClause.match(/(?:₦|NGN\s*)\d+(?:\.\d+)?\s*[km]?|\b\d+(?:\.\d+)?\s*[km]\b/gi) ?? [];
    return budget ? [{ clause, budget, ambiguous: moneyMentions.length > 1 }] : [];
  });
  if (budgets.length === 0 && options.unresolvedBudgetMinorUnits && (/\b(?:rent|entire|total|all[ -]?in|upfront)\b/i.test(body) || parseRentPeriod(body))) {
    budgets.push({ clause: body, budget: { amount: options.unresolvedBudgetMinorUnits / 100 }, ambiguous: false });
  }
  let ambiguousRentBudget: HomesDemandCriteriaExtraction["ambiguousRentBudget"];
  for (const { clause, budget, ambiguous } of budgets) {
    const rentPeriod = ambiguous ? undefined : parseRentPeriod(clause);
    const upfrontBudget = !ambiguous && (options.budgetMeaning === "upfront" || /\b(?:entire|total|all[ -]?in|upfront)\b/i.test(clause));
    if (upfrontBudget) {
      result.maxUpfrontMinorUnits = budget.amount * 100;
    } else if (rentPeriod) {
      result.maxRentMinorUnits = budget.amount * 100;
      result.maxRentPeriod = rentPeriod;
    } else {
      result.unresolvedBudgetMinorUnits = budget.amount * 100;
      ambiguousRentBudget = { amount: budget.amount, display: formatNairaBudget(budget.amount) };
    }
  }

  Object.assign(result, parseMoveWindow(body, now));
  return {
    criteria: result,
    ...(ambiguousRentBudget ? { ambiguousRentBudget } : {}),
    ...(directArea && proximity ? { proximityReference: proximity[1].trim() } : {}),
  };
}

function parseNairaBudget(value: string, allowBareBudget: boolean): { amount: number } | undefined {
  const normalized = value.replace(/,/g, "");
  const explicit = normalized.match(/(?:₦|NGN\s*)(\d+(?:\.\d+)?)\s*([km])?/i);
  const bounded = normalized.match(/(?:nothing\s+pass|no\s+pass|under|below|(?:should(?:n['’]t|\s+not)|can(?:not|'t)|not|no)\s+be\s+more\s+than|max(?:imum)?(?:\s+(?:rent|budget))?|up\s+to|budget(?:\s+(?:is|na))?)\s*(?:is|na|of|[:=-])?\s*(?:₦|NGN\s*)?(\d+(?:\.\d+)?)\s*([km])?/i);
  const bare = allowBareBudget ? normalized.match(/^\s*(\d+(?:\.\d+)?)\s*([km])?(?:\s+(?:a|per)\s+(?:month|year))?\s*$/i) : undefined;
  const match = explicit ?? bounded ?? bare;
  if (!match) return undefined;
  const multiplier = match[2]?.toLowerCase() === "m" ? 1_000_000 : match[2]?.toLowerCase() === "k" ? 1_000 : 1;
  const amount = Math.round(Number(match[1]) * multiplier);
  return Number.isSafeInteger(amount * 100) && amount > 0 ? { amount } : undefined;
}

function parseRentPeriod(value: string): "monthly" | "annual" | undefined {
  if (/\bmonthly\b|\b(?:per|a)\s+month\b|^\s*month\s*$/i.test(value)) return "monthly";
  if (/\b(?:yearly|annual|annually)\b|\b(?:per|a)\s+year\b|^\s*year\s*$/i.test(value)) return "annual";
  return undefined;
}

function formatNairaBudget(amount: number): string {
  if (amount >= 1_000_000 && amount % 1_000_000 === 0) return `₦${amount / 1_000_000}m`;
  if (amount >= 1_000 && amount % 1_000 === 0) return `₦${amount / 1_000}k`;
  return `₦${amount.toLocaleString("en-NG")}`;
}

function parseMoveWindow(value: string, now: string): Pick<HomesSearchSubscription, "moveInStart"> & Partial<Pick<HomesSearchSubscription, "moveInEnd">> | {} {
  const current = new Date(now);
  if (Number.isNaN(current.getTime())) return {};
  const today = current.toISOString().slice(0, 10);
  if (/\b(?:immediately|asap|right\s+away)\b/i.test(value)) return { moveInStart: today };
  if (/\bthis\s+month\b/i.test(value)) return { moveInStart: today, moveInEnd: endOfMonth(current.getUTCFullYear(), current.getUTCMonth()) };
  if (/\bnext\s+month\b/i.test(value)) {
    const start = new Date(Date.UTC(current.getUTCFullYear(), current.getUTCMonth() + 1, 1));
    return { moveInStart: start.toISOString().slice(0, 10), moveInEnd: endOfMonth(start.getUTCFullYear(), start.getUTCMonth()) };
  }
  if (/\bjust\s+looking\b/i.test(value)) return { moveInStart: today, moveInEnd: endOfMonth(current.getUTCFullYear(), current.getUTCMonth() + 5) };
  const dates = [...value.matchAll(/\b\d{4}-\d{2}-\d{2}\b/g)].map((match) => match[0]);
  return dates[0] ? { moveInStart: dates[0], ...(dates[1] ? { moveInEnd: dates[1] } : {}) } : {};
}

function endOfMonth(year: number, zeroBasedMonth: number): string {
  return new Date(Date.UTC(year, zeroBasedMonth + 1, 0)).toISOString().slice(0, 10);
}
