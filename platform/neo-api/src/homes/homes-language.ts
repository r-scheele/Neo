import { formatNaira } from "./homes-costs";
import { localPeriod, negation, scanLocalValues, parseLocalDate } from "../shared/local-values";
import { isKnownNigerianPlace, startsWithKnownPlace } from "./nigerian-places";
import type { HomesPendingBudget, HomesSearchSubscription } from "./homes-searches";

// “5 bed sheets” are not a home, so five and more need “bedroom” or the home itself: “5 bed flat”.
const bedrooms = String.raw`(?:(?:one|two|three|four|[1-4])[- ]*bed(?:room)?|(?<!\d\.)(?:five|six|seven|eight|nine|ten|10|[5-9])[- ]*(?:bedroom|bed(?=s?\s+(?:flat|apartment|house|home|duplex|bungalow)\b)))`;
const monthName = "january|february|march|april|may|june|july|august|september|october|november|december";

export type HomesInitialDemandCriteria = Partial<Pick<
  HomesSearchSubscription,
  "hardRequirements" | "preferences" | "apartmentType" | "areaLabel" | "maxRentMinorUnits" | "maxRentPeriod" | "maxUpfrontMinorUnits" | "moveInStart" | "moveInEnd"
>> & { unresolvedBudgetMinorUnits?: number | null; unconfirmedBudgetPeriod?: HomesPendingBudget["unconfirmedPeriod"] };

export type HomesDemandCriteriaExtraction = {
  criteria: HomesInitialDemandCriteria;
  proximityReference?: string;
  budgetQuestion?: string;
  moveDateNeedsClarification?: true | readonly [string, string];
  /** The place of the home asked for, when Neo could not read it as a name. Empty when only an unwanted place was named. A caller must ask, never act as if no area was mentioned. */
  areaUnread?: string;
};

export function isHomesDemandIntent(value: string): boolean {
  const demand = /\b(?:(?:looking|searching)\s+for|need|find|want|dey\s+find|new\s+home\s+search)\b/i.test(value);
  const home = new RegExp(String.raw`\b(?:flat|house|home|place|apartment|duplex|bungalow|studio|self[- ]contain(?:ed)?|${bedrooms})\b`, "i").test(value);
  return demand && home;
}

export function isHomesSupplyIntent(value: string): boolean {
  return new RegExp(String.raw`\b(?:moving|move)\s+out\b|\b(?:list|listing|share)\b[\s\S]*\b(?:flat|house|home|place|apartment|duplex|bungalow|studio|self[- ]contain(?:ed)?|${bedrooms})\b`, "i").test(value);
}

export type HomesDemandContext = {
  /** Neo has just asked for the budget, so a plain amount answers it. */
  allowBareBudget?: boolean;
  /** A limit is already saved, so other money is ignored unless it follows a budget word. */
  budgetKnown?: boolean;
  replacingBudget?: boolean;
  pendingBudget?: HomesPendingBudget;
  /** An area or location pin is already saved, so the last-resort area before a ₦ amount counts only in an explicit request such as “I need…”. */
  areaKnown?: boolean;
  /** Neo has just asked for the area, so “Ideally Karsana” answers it. */
  areaAsked?: boolean;
};

export function extractHomesInitialDemandCriteria(body: string, now: string | undefined): HomesInitialDemandCriteria {
  return extractHomesFollowUpDemandCriteria(body, now).criteria;
}

export function extractHomesFollowUpDemandCriteria(body: string, now: string | undefined, context: HomesDemandContext = {}): HomesDemandCriteriaExtraction {
  const result: HomesInitialDemandCriteria = {};
  const hard=body.match(/\b(?:must(?: have| be)?|non-negotiable|require)\s+([^.;!?]{1,500})/i);
  const preference=body.match(/\b(?:(?:I )?prefer(?:ably)?|(?:(?:a|my) )?preference (?:for|is)|(?<!\b(?:budget|limit|rent)\s+(?:is|na)\s+)ideally(?!,?\s+(?:i|we|my|our|located|situated)\b))[,:]?\s+([^.;!?]{1,500})/i);
  const apartment = body.match(new RegExp(String.raw`\b((?:studio|duplex|bungalow|self[- ]contain(?:ed)?)|(?:${bedrooms})(?:\s+(?:flat|apartment|house|home|duplex|bungalow))?|(?:flat|apartment|house|home|duplex|bungalow))\b`, "i"));
  const rooms = apartment && /^(?:flat|apartment|house|home|duplex|bungalow)$/i.test(apartment[1]) ? roomsBeside(body, apartment.index!) : undefined;
  if (apartment) result.apartmentType = rooms ? rooms + " " + apartment[1].toLowerCase() : apartment[1].trim();

  const requested = requestedLocation(body);
  const located = requested ? requested.match : body.match(directLocation);
  const directArea = requested?.priced ?? placeSpan(body, located, context.areaKnown);
  const nearby = locationSpan(body.match(proximityLocation));
  // “In a quiet area near a school” names no area, so the landmark stays a preference.
  // The same holds when the place of the home asked for could not be read.
  const landmarkOnly = !!directArea || (!!nearby && (!!requested || ((!!located || inDescription.test(body)) && !/^[A-Z]/.test(nearby.label))));
  const area = directArea ?? (landmarkOnly ? undefined : nearby) ?? (requested ? undefined : homeAreaBeforeNaira(body, context.areaKnown));
  const proximityReference = landmarkOnly ? nearby?.label : undefined;
  const searchTermsEnd = context.pendingBudget ? directSearchTermsEnd(body, apartment, area) : undefined;
  const { budget, question, amounts, limits = [] } = readBudget(body, context, searchTermsEnd, now);
  if (area) {
    const start = area.end - area.label.length;
    const amount = amounts.find(({ at }) => at > start && at < area.end);
    result.areaLabel = (amount ? body.slice(start, amount.start).replace(/,[^,]*$|\s+(?:for|at|with|of)\s*$/i, "") : area.label).replace(/,\s*(?:i|we|my|our|they|it)\b.*$/i, "")
      .replace(homeAfterArea, "").replace(/\s+(?:that|which)$/i, "").trim();
  }
  const requirement = hard && statedWish(body, hard, limits)?.replace(/[\s,]+(?:(?:and|but|or|as|because)\s+)?(?:i(?:['’]d)?\s+)?(?:prefer(?:ably)?|ideally(?!\s+(?:located|situated)))\b.*$/is, "");
  if (requirement) result.hardRequirements = requirement;
  // “Ideally ₦4m per year” is about money, whether or not Neo could read it as the limit.
  const wish = preference && statedWish(body, preference, amounts.map(amount => ({ ...amount, asked: true }))) ? statedWish(body, preference, limits, area, apartment?.[0]) : undefined;
  const { window, clarify } = parseMoveWindow(body, now);
  // “Ideally next month” is the move-in date. “Preferably from March” inside a longer request stays a preference, because no date can be read from it.
  const reply = preference?.index === 0;
  if (wish && reply && context.areaAsked && !area && !apartment && namedPlace.test(wish) && !/ed$/.test(wish) && body.trim().replace(/[.!]+$/, "").endsWith(wish)) result.areaLabel = wish;
  else if (wish && !(onlyDateWords(wish) && (reply || clarify || window.moveInStart))) result.preferences = wish;
  if (proximityReference && !result.preferences?.toLowerCase().includes(proximityReference.toLowerCase())) {
    result.preferences = [result.preferences, `Close to ${proximityReference}`].filter(Boolean).join("; ");
  }

  Object.assign(result, budget);
  Object.assign(result, window);
  const unread = context.allowBareBudget && !clarify && !Object.keys(result).length && /\d/.test(body);
  const budgetQuestion = question ?? (unread ? "I couldn't find a Naira amount in that message. What is your limit, " + exampleLimit + "?" : undefined);
  return {
    criteria: result,
    ...(budgetQuestion ? { budgetQuestion } : {}),
    ...(clarify ? { moveDateNeedsClarification: clarify } : {}),
    ...(proximityReference ? { proximityReference } : {}),
    ...(requested && !result.areaLabel ? { areaUnread: requested.unread ?? "" } : {}),
  };
}

/** Names the words that were not used, so an area is never ignored or kept in silence. Nothing to say when they are the saved area. */
export function homesAreaUnreadNote(words: string | undefined, savedArea?: string): string | undefined {
  if (words === undefined || (savedArea && words.toLowerCase() === savedArea.toLowerCase())) return undefined;
  const unsure = words ? `I was not sure “${words.slice(0, 60).trim()}” is an area` : "I could not tell which area you want";
  return savedArea ? `${unsure}, so I kept ${savedArea}. To change it, send “Change the area to” and the name.` : `${unsure}.`;
}

const editLead = /^(?:(?:please|pls|abeg|actually|ok|okay)[\s,]+){0,3}(?:(?:(?:i|we) (?:want|need|would like) to|i['’]d like to|can you|could you|let['’]?s)\s+(?:please\s+)?)?(?:change|switch|update|set)\s+(?:(?:my|the|this|our)\s+)?(?:(?:home|homes|apartment|flat|house|rental|property|saved)\s+)?/i;
const editPlace = /^(?:search\s+)?(?:area|location|neighbou?rhood)(?:\s+from\s+(\S.{0,39}?))?\s+to\s+(\S[\s\S]*)$/i;
const editSearch = /^search\s+to\s+(?:an?\s+)?([^,₦]{3,40}?)\s+in\s+(\S[\s\S]*)$/i;
const editMoveIn = /^move[- ]?in(?:\s+(?:date|day|month))?(?:\s+from\s+\S.{0,39}?)?\s+to\s+(\S.*)$/i;
const editBudget = /^(.+?)(?:\s*,\s*|\s+)(?:(?:and|for|with|at)\s+)?(?:(?:change|set)\s+)?(?:(?:my|the|a)\s+)?(?:(?:budget|rent|limit)\s+)?(?:(?:to|of|is|under|up to)\s+)?((?:(?:₦|NGN|N)\s?\d[\d,.]*(?:\s?(?:k|m|million|thousand))?|\d[\d,.]*\s?(?:k|m|million|thousand))(?:\s+naira)?(?:\s*(?:\/|per|an?|every)?\s*(?:year|yr|annum|month|yearly|annually|monthly))?)$/i;
const quotedArea = /^[“"]([^“”"]*\p{L}[^“”"]*)[”"]$/u;
// “Lekki, preferably in an estate”: the area, then a wish that `extractHomesFollowUpDemandCriteria` reads. “I prefer it” is a remark.
const editWish = /^([“"][^“”"]+[”"][^“”"]*?|[^“”"]+?)(?:\s*[,.;(–—]\s*|\s+-\s+|\s+)(?:(?:and|with)\s+)?((?:(?:(?:i|we)(?:['’]d)?\s+(?:would\s+)?)?prefer(?:ably)?|ideally|(?:(?:i|we|it)\s+)?must\s+have|(?:it\s+)?must\s+be|(?:i|we)\s+require)\b(?!\s+(?:it|that|this|there|them)\b).*)$/is;
const courtesy = /^(?:(?:please|pls|abeg|thanks|thank\s+you|and|also)\b(?:\s+(?:a\s+lot|so\s+much|very\s+much|in\s+advance|sir|ma|neo)\b)*[\s,]*)+/i;
const wishBreak = /[.;!?](?=\s|$)|\n|(?:,\s*(?:and\s+)?|\s+and\s+)(?=(?:(?:i|we|it)\s+)?must\s+have\b)/i;
const wishStart = /^(?:(?:and|also)\s+)?(?:(?:(?:i|we)(?:['’]d)?\s+(?:would\s+)?)?prefer|ideally|(?:(?:i|we|it)\s+)?must\s+have|(?:it\s+)?must\s+be|(?:i|we)\s+require)/i;
const homeStart = /^(?:(?:make\s+it|change\s+it\s+to|it\s+should\s+be|(?:i|we)\s+(?:now\s+)?(?:want|need))\s+)?(?:an?\s+)?(.+)$/i;
// Whole answers that are ordinary words, not names.
const noName = /^(?:(?:any|some|no|every|what|where|which)(?:where|thing|ever)|any|none|here|there|soon|later|elsewhere|town|work|yes|no|ok|okay|sure|maybe|cheap|cheaper|closer|nearer|better)$/i;
const nameWord = /^(?:\p{Lu}[\p{L}'’.-]*|\d[\p{L}\d]*),?$/u;

/** A change Neo could not read safely. `area` and `request` are what to offer when one name may have been meant. */
/** `unread`: parts Neo did not use. `amountInWish`: money Neo did not read as the budget, so the saved limit did not change. */
export type HomesSearchEdit = HomesDemandCriteriaExtraction & { unread?: string[]; amountInWish?: boolean };
export type HomesUnclearEdit = { unclear: true; area?: string; request?: string };

/**
 * “Change the area to Lekki”, “Change my search to a flat in Lekki for ₦5m per year”, “Change my move-in date to 10 May”.
 * An area is saved only when it is written as one name (the same rule as `homeAreaBeforeNaira`) or in quotation marks.
 * Anything else is unclear and saves nothing, so a remark never becomes an area. Undefined means it is not such a request.
 */
export function readHomesSearchEdit(body: string, now: string | undefined, saved: { areaLabel?: string; apartmentType?: string; maxRentPeriod?: string }): HomesSearchEdit | HomesUnclearEdit | undefined {
  const lead = editLead.exec(body);
  if (!lead) return undefined;
  const request = body.slice(lead[0].length).replace(/(?:[\s,.!?]|\b(?:please|pls|abeg|thanks|thank you))+$/i, "");
  const moveIn = editMoveIn.exec(request);
  if (moveIn) {
    const { criteria: { moveInStart, moveInEnd }, moveDateNeedsClarification } = extractHomesFollowUpDemandCriteria(moveIn[1], now);
    if (moveDateNeedsClarification) return { criteria: {}, moveDateNeedsClarification };
    return moveInStart ? { criteria: { moveInStart, ...(moveInEnd ? { moveInEnd } : {}) } } : { unclear: true };
  }
  const place = editPlace.exec(request);
  const search = place ? null : editSearch.exec(request);
  const whole = place || search ? null : /^search\s+to\s+(\S.*)$/i.exec(request);
  const named = place?.[2] ?? search?.[2] ?? whole?.[1];
  if (!named) return /^(?:search\s+)?(?:area|location|neighbou?rhood)\b/i.test(request) ? { unclear: true } : undefined;
  const asked = whole ? null : editWish.exec(named), wish = asked && /\b(?:i|we)$/i.test(asked[1]) ? null : asked, stated = wish ? wish[1] : named;
  const budget = editBudget.exec(stated);
  const label = (budget ? budget[1] : stated).trim();
  const quoted = quotedArea.exec(label)?.[1].trim();
  const ordinary = !/[A-Z]/.test((lead[0] + request.slice(0, request.length - named.length)).replace(place?.[1] ?? "", "").replace(ordinaryCapitals, ""));
  const isName = (value: string) => ordinary && namedPlace.test(value) && !noName.test(value) && !readsAsDateOrHome(value, now);
  const type = search ? extractHomesFollowUpDemandCriteria(search[1], now).criteria.apartmentType : undefined;
  const typeRead = !search || type?.toLowerCase() === search[1].toLowerCase();
  const unclear = (area: string | undefined): HomesUnclearEdit => area && typeRead
    ? { unclear: true, area, request: `Change ${search ? `my search to ${search[1]} in` : "the area to"} “${area}”${budget && !/\d\s?(?:k|m)\b|₦/i.test(label) ? ` for ${budget[2]}` : ""}` } : { unclear: true };
  // “Change my search to Lekki” may mean the area, so Neo offers it. Otherwise the ordinary reader has it.
  if (whole) return isName(label) ? unclear(label) : undefined;
  if (!typeRead) return { unclear: true };
  const areaLabel = label.toLowerCase() === saved.areaLabel?.toLowerCase() ? saved.areaLabel! : quoted ?? label;
  const wrongStart = place?.[1] && saved.areaLabel && !saved.areaLabel.toLowerCase().includes(place[1].toLowerCase());
  if (wrongStart || !(quoted || areaLabel === saved.areaLabel || isName(label))) return unclear(likelyAreaName(areaLabel, saved.areaLabel, isName, now));
  const rent = budget ? extractHomesFollowUpDemandCriteria(`budget ${budget[2]}`, now) : undefined;
  const wished = wish ? readEditWish(wish[2], areaLabel, now, saved.maxRentPeriod) : { criteria: {} };
  // Neo cannot save the wish, or the request has two prices or two home types.
  if (!wished || (rent && (wished.budgetQuestion || wished.criteria.maxRentMinorUnits || wished.criteria.maxUpfrontMinorUnits)) || (type && wished.criteria.apartmentType)) return unclear(areaLabel);
  const home = type ?? wished.criteria.apartmentType;
  return { ...wished, ...rent, criteria: { ...wished.criteria, ...rent?.criteria, ...(home ? { apartmentType: changedHomeType(saved.apartmentType, home) } : {}), areaLabel } };
}

/** “3 bedroom flat”, “I want a duplex” or “make it a 3 bedroom flat for ₦5m per year”, when that is the whole text. */
function readHomeRequest(text: string, now: string | undefined): HomesDemandCriteriaExtraction | undefined {
  const home = homeStart.exec(text)![1].replace(/bedrooms\b/i, "bedroom"), price = editBudget.exec(home), kind = price ? price[1] : home;
  const { apartmentType } = extractHomesFollowUpDemandCriteria(kind, now).criteria;
  if (apartmentType?.toLowerCase() !== kind.toLowerCase()) return undefined;
  const budget = price ? extractHomesFollowUpDemandCriteria(`budget ${price[2]}`, now) : undefined;
  return { ...budget, criteria: { ...budget?.criteria, apartmentType } };
}

const budgetNoun = /\b(?:budget|rent|limit|package)\b/i;
const payLead = /^(?:i|we)\s+(?:can|could|will|want\s+to)\s+(?:only\s+)?(?:pay|spend|afford|do)\s+/i;
const moveLead = /^(?:(?:i|we)\s+(?:can|could|will|want\s+to|need\s+to)\s+)?mov(?:e|ing)[\s-]+in\s+(?:date\s+)?(?:(?:is|on)\s+)*/i;
const budgetVerb = /^(?:(?:change|set|put|make|raise|increase|reduce|lower|update)\s+)?(?=.)|\b(?:between|from|now|new)\b/gi;
const moveWords = /\b(?:(?:i|we)\s+(?:can|will|want\s+to|need\s+to)|move|moving|date|is|my|our|between|and|to|until|till|\d{4}|\d{1,2})\b/gi;

/** A home type, a budget or a move-in date, when that is the whole text. `amount` marks money that is not clearly the budget. */
function readWholePart(part: string, now: string | undefined, savedPeriod?: string): { read?: HomesDemandCriteriaExtraction; amount?: boolean } {
  const text = part.replace(payLead, "budget ").replace(moveLead, "") || part, home = readHomeRequest(text, now);
  if (home) return { read: home };
  // “I can pay monthly and budget ₦5m per year” says two things. The caller reads each.
  if (/\S\s+(?:and|but)\s/i.test(text.slice(0, scanLocalValues(text).amounts[0]?.start ?? 0))) return {};
  const { criteria: { apartmentType: _mentioned, areaLabel: _place, ...criteria }, proximityReference: _landmark, areaUnread: _unread, ...questions } = extractHomesFollowUpDemandCriteria(text, now, { budgetKnown: true, areaKnown: true });
  const { amounts } = scanLocalValues(text), [first] = amounts, final = amounts.at(-1);
  if (first && final) {
    // “Rent between ₦4m a year and ₦5m a year” gives two limits. Without a question to ask, it is quoted back.
    if (first !== final && !questions.budgetQuestion && /\bbetween\b/i.test(text)) return { amount: true };
    const phrase = budgetPhrase(text, 0, { start: final.start, end: final.end }), before = text.slice(0, first.start).replace(budgetVerb, " ");
    const between = text.slice(first.end, Math.max(first.end, final.start)).replace(/\b(?:and|to|or|per|a|year|month)\b/gi, "");
    const whole = budgetNoun.test(text) && budgetClause.test(before) && !/[\p{L}\d]/u.test(between + text.slice(phrase?.end ?? final.end));
    // “Must have security. I can pay ₦50k per month” may be about the security when the saved rent is yearly.
    const otherPeriod = payLead.test(part) && savedPeriod && criteria.maxRentPeriod && criteria.maxRentPeriod !== savedPeriod;
    return whole && !otherPeriod ? { read: { ...questions, criteria } } : { amount: true };
  }
  return criteria.moveInStart && !/[a-z\d]/i.test(text.replace(dateWords, "").replace(moveWords, "")) ? { read: { criteria: { moveInStart: criteria.moveInStart, ...(criteria.moveInEnd ? { moveInEnd: criteria.moveInEnd } : {}) } } } : {};
}

/**
 * What follows the area: a wish, then any further sentences. Every part is either used or returned in `unread`,
 * so a reply can name it. A part that contradicts an earlier one is not used.
 */
function readEditWish(text: string, area: string, now: string | undefined, savedPeriod?: string): HomesSearchEdit | undefined {
  const all: HomesSearchEdit & { unread: string[] } = { criteria: {}, unread: [] };
  let amountLeft = false;
  const use = (said: string, read: HomesDemandCriteriaExtraction | undefined): boolean => {
    const { criteria, ...questions } = read ?? { criteria: {} }, isText = (key: string) => key === "preferences" || key === "hardRequirements";
    if ((!Object.keys(criteria).length && !Object.keys(questions).length) || Object.keys(criteria).some(key => !isText(key) && key in all.criteria)) { all.unread.push(said); return false; }
    for (const key of ["preferences", "hardRequirements"] as const) if (criteria[key] && all.criteria[key]) criteria[key] = `${all.criteria[key]}, ${criteria[key]}`;
    Object.assign(all, questions, { criteria: { ...all.criteria, ...criteria } });
    return true;
  };
  // “St. Mary” and “No. 5” are not the end of a sentence. “Main St.” is.
  const sentences = text.replace(/(?<![A-Z]\w*\s)\b(St|Dr|Mr|Mrs)\.(?=\s+[A-Z])|\b(No)\.(?=\s+\d)/g, "$1$2").split(wishBreak).map(part => part.replace(/^[\s(•*–—-]+/, "").trim()).filter(part => /[\p{L}\d]/u.test(part));
  let last: "preferences" | "hardRequirements" = "preferences";
  for (const [index, sentence] of sentences.entries()) {
    if (!index || wishStart.test(sentence)) {
      // Other money stays in the wish, as when a limit is already saved.
      const { criteria: { apartmentType: _mentioned, areaLabel, ...criteria }, proximityReference: landmark, areaUnread: _unread, ...questions } = extractHomesFollowUpDemandCriteria(`Change it to a home in ${area}, ${sentence}`, now, { budgetKnown: true, areaKnown: true });
      // “Must have a place close to Shoprite” is a must-have only, so it does not also replace the saved preference.
      if (landmark && criteria.hardRequirements?.includes(landmark) && criteria.preferences === `Close to ${landmark}`) delete criteria.preferences;
      const saved = use(sentence, areaLabel === area && (criteria.preferences || criteria.hardRequirements) ? { ...questions, criteria } : undefined);
      if (!index && !saved) return undefined;
      if (saved) last = criteria.hardRequirements ? "hardRequirements" : "preferences";
      continue;
    }
    const said = sentence.replace(courtesy, "");
    if (!said) continue;
    const whole = readWholePart(said, now, savedPeriod);
    if (whole.read) { use(said, whole.read); continue; }
    // “With a balcony” or “and a borehole” on the next line goes on with the last wish.
    if (!whole.amount && /^(?:with|and\s+an?)\s+\S/i.test(sentence)) { use(sentence, { criteria: { [last]: sentence } }); continue; }
    for (const part of said.split(/,\s*(?!\d)(?:(?:and|but|then|so)\s+)?|(?<!\bbetween\s+(?:(?!and\b)[^\s,]+\s+){0,3}(?!and\b)[^\s,]+)\s+(?:and|but|then|so)\s+|\s+for\s+(?=an?\s)|\s+(?=with\s+an?\s)/i).filter(Boolean)) {
      // “My budget” left over from “my budget for a 3 bedroom flat is ₦5m” says nothing by itself.
      if (/^(?:(?:my|our|the)\s+)?(?:budget|rent)$/i.test(part)) continue;
      const { read, amount } = readWholePart(part, now, savedPeriod);
      if (!use(part, read) && amount) amountLeft = true;
    }
  }
  all.amountInWish = amountLeft || scanLocalValues([all.criteria.preferences, all.criteria.hardRequirements].filter(Boolean).join("; ")).amounts.length > 0;
  return all;
}

function readsAsDateOrHome(value: string, now: string | undefined): boolean {
  const { criteria, moveDateNeedsClarification } = extractHomesFollowUpDemandCriteria(value, now);
  return !!(criteria.moveInStart || criteria.apartmentType || moveDateNeedsClarification);
}

/** The name to offer: all of it when it could be one name, else a clear name at the start when no second name follows. */
function likelyAreaName(label: string, savedArea: string | undefined, isName: (value: string) => boolean, now: string | undefined): string | undefined {
  label = label.replace(/\s+/g, " ");
  if (noName.test(label)) return undefined;
  // “An estate in Lekki” describes the home. Lekki may be the area.
  const described = /^(an?\s.+?\s)(?:in|around)\s+(\S.*)$/i.exec(label);
  if (described && describedPlace.test(`in ${described[1]}`) && isName(described[2])) return described[2];
  const words = label.split(/\s+/), name = (count: number) => words.slice(0, count).join(" ").replace(/,$/, "");
  if (words.length <= 4 && words.every(word => nameWord.test(word)) && !readsAsDateOrHome(label, now)) return label;
  for (let count = words.length - 1; count > 0; count--) if (isName(name(count)) && !/^bed/i.test(words[count]!))
    return /\p{Lu}/u.test(words.slice(count).join(" ").replace(savedArea ?? "", "").replace(/\bI\b/g, "")) ? undefined : name(count);
  return words.length <= 2 && label.length <= 40 && !readsAsDateOrHome(label, now) ? label : undefined;
}

/** “A flat” or “3 bedroom” changes what it names and keeps the rest of a saved “2 bedroom flat”. */
export function changedHomeType(saved: string | undefined, asked: string): string {
  const parts = (type: string) => /^(.*?\bbed(?:room)?)?\s*(.*)$/i.exec(type)!.slice(1) as [string | undefined, string];
  const [savedRooms, savedKind] = parts(saved ?? ""), [rooms, kind] = parts(asked);
  if (rooms && kind || /^(?:studio|self)/i.test(kind)) return asked;
  const general = /^(?:flat|apartment|home)$/i;
  const keepKind = savedKind && (!kind && !/^(?:studio|self)/i.test(savedKind) || (general.test(kind) && (general.test(savedKind) || savedKind.toLowerCase().split(/\s+/).includes(kind.toLowerCase()))));
  return [rooms ?? savedRooms, keepKind ? savedKind : kind].filter(Boolean).join(" ");
}

export type HomesBudgetReplies = { budgetConfirmation?: string; budgetAnswer?: string; budgetMeaning?: string };

/** Replay Browse's bounded budget replies against the same original description for browsing and capture. */
export function extractHomesBrowseBudget(text: string, now: string, { budgetConfirmation, budgetAnswer, budgetMeaning }: HomesBudgetReplies, areaKnown = false) {
  const original = extractHomesFollowUpDemandCriteria(text, now, { areaKnown });
  const extraction = { ...original, criteria: { ...original.criteria } };
  let budgetApplied = false;
  let replacing = false;
  for (const reply of [budgetConfirmation, budgetAnswer, budgetMeaning]) {
    const { unresolvedBudgetMinorUnits: amount, unconfirmedBudgetPeriod } = extraction.criteria;
    if (!reply || budgetApplied || (!amount && !replacing)) continue;
    const next = extractHomesFollowUpDemandCriteria(reply, now, {
      allowBareBudget: true,
      replacingBudget: replacing,
      ...(amount ? { pendingBudget: { minorUnits: amount, unconfirmedPeriod: unconfirmedBudgetPeriod } } : {}),
    });
    const { maxRentMinorUnits, maxRentPeriod, maxUpfrontMinorUnits, unresolvedBudgetMinorUnits } = next.criteria;
    if (maxRentMinorUnits || maxUpfrontMinorUnits) {
      if (maxRentMinorUnits) Object.assign(extraction.criteria, { maxRentMinorUnits, maxRentPeriod });
      if (maxUpfrontMinorUnits) extraction.criteria.maxUpfrontMinorUnits = maxUpfrontMinorUnits;
      Object.assign(extraction.criteria, { unresolvedBudgetMinorUnits: null, unconfirmedBudgetPeriod: undefined });
      extraction.budgetQuestion = undefined;
      budgetApplied = true;
    } else if (unresolvedBudgetMinorUnits) {
      replacing = false;
      extraction.criteria.unresolvedBudgetMinorUnits = unresolvedBudgetMinorUnits;
      extraction.criteria.unconfirmedBudgetPeriod = next.criteria.unconfirmedBudgetPeriod;
      extraction.budgetQuestion = next.budgetQuestion;
    } else if (replacing || unresolvedBudgetMinorUnits === null) {
      replacing = true;
      Object.assign(extraction.criteria, { unresolvedBudgetMinorUnits: null, unconfirmedBudgetPeriod: undefined });
      extraction.budgetQuestion = "What is your budget? Include the rent period or say Total package, for example ₦2m a year.";
    } else if (next.budgetQuestion) {
      extraction.budgetQuestion = next.budgetQuestion;
    }
  }
  const budgetStep = budgetApplied ? undefined : replacing ? "replace"
    : extraction.criteria.unresolvedBudgetMinorUnits ? (extraction.criteria.unconfirmedBudgetPeriod ? "confirm" : "meaning") : undefined;
  return { original, extraction, budgetStep, budgetApplied } as const;
}

const pay = String.raw`(?:pay|spend|afford|do|offer|manage|go)`;
const canPay = new RegExp(String.raw`(?:\b(?:can|could|will|would|fit|ready to|willing to|able to|want to|wan)|(?<=\b(?:i|we))['’]ll)(?:\s+(?:only|even|fit|go))*\s+${pay}\b`, "i");
// Words that carry no meaning of their own beside an amount. Any other word means the amount may
// belong to something else, so Neo asks. A missing word costs one question, never a wrong limit.
const plainWords = new RegExp(String.raw`₦|\b(?:(?:can|could|will|would|fit|go|to|should|must|may|might|not|cannot|(?:ca|wo|do|does|did|could|should|would|must|is)n['’]?t)(?:\s+(?:not|only|even|fit|go|be able to|dey))*\s+(?:${pay}|have|cost|exceed|pass|be)`
  + String.raw`|(?:make|keep|put)\s+(?:it|e|am|sure|(?:the |my )?(?:rent|budget|limit))|(?:change|update|raise|lower|increase|reduce|set)(?:\s+(?:it|my|the))?(?:\s+(?:budget|limit|rent|total))?|(?:it|that|this|what)['’]?s|correct|right|let['’]?s|let us|(?:call|text)(?: me)?|thank(?:s| you)|a lot|\d+\s+(?:years?|months?|people|persons|adults)|no (?:get|have)|i['’]?m`
  + String.raw`|i|we|me|us|my|our|own|it|it['’]s|e|the|a|an|this|that|what|which|is|na|be|are|am|will|would|should|must|can|could|fit|go|not|no|nothing|never|ready|willing|able|want|wan|need|have|looking|like|prefer|think|say|using|to|of|by|for|at|on|as|with|or|and`
  + String.raw`|ok|okay|yes|yeah|sure|alright|fine|abeg|please|pls|just|only|o|sir|ma|maybe|around|about|roughly|approximately|exactly|strictly|more|less|above|below|under|over|beyond|than|up|from|most|least|max|maximum|exceed(?:ing)?|pass|suppose|between|within`
  + String.raw`|(?:current\s+)?(?:budget|limit)|rent|rental|price|amount|figure|range|total|entire|whole|all[ -]?in|package|(?:paid )?upfront|naira|month|year|new|for now|earlier|flat|apartment|house|home|studio|duplex|bungalow|bedrooms?)\b`, "gi");
const agreement = /^\s*(?:yes|yeah|yep|yea|yh|correct|right|exactly|sure|ok(?:ay)?|na so|it is|that(?:['’]?s| is) (?:right|correct|it))\b/i;
const packageAnswer = /^(?:(?:my|the) )?(?:total(?: package| upfront)?|(?:entire|whole) budget|all[ -]?in|package|upfront)(?: limit)?$/i;
const rentAnswer = /^(?:(?:my|the) )?rent(?: limit)?$/i;
const dwelling = /\b(?:(?:one|two|three|four|five|six|seven|eight|nine|ten|\d+)[- ]*bed(?:room)?s?(?:\s+(?:flat|apartment|house|home|duplex|bungalow))?|flat|apartment|house|home|duplex|bungalow|studio|self[- ]?con\w*|place|room|something|somewhere)\b/i;
/** A home the customer already has, as in "my flat" or "I rent a flat". */
const ownHome = new RegExp(String.raw`\b(?:my|our|(?:i|we)\s+(?:have|rent)(?:\s+(?:an?|the))?)\s+${dwelling.source}|\b(?:i|we)\s+rent(?:\s+(?:for|at))?\s*\|`, "i");
const wantedHome = new RegExp(String.raw`^.*\b(?:need|want|find|looking for|search(?:ing)? for|get me|show me|to rent)\b(?=.*${dwelling.source})`, "i");
const clauseBreak = /[;!?\n]|,(?!\s*(?:monthly|yearly|annual))|\.(?=\s|$)|\b(?:and|but|so|because|since|while|though|if|plus|then|where|with(?!\s*$))\b/i;
const requirementBreak = /\b(?:no|not|without|excluding|including|direct|available|or|max(?:imum)?|from(?=\s+(?:\d+|next|this|january|february|march|april|may|june|july|august|september|october|november|december)\b))\b/i;

// Stop the location before the condition without consuming it from the budget reply.
const conditionLead = String.raw`(?:if|unless|once|assuming|provided|as long as|subject to|depending on|pending(?=[ \t]+[a-z])|after[ \t]+(?:approval|(?:(?!(?:and|but)\b)[a-z][a-z'’-]*[ \t]+)*approved))\b`;
const locationCondition = String.raw`(?:[ \t]*,[ \t]*|[ \t]+)${conditionLead}`;
// Words that open the next part of a request: the price, the move-in date or what is nearby.
const priceLead = String.raw`my\s+(?:entire\s+)?budget|entire\s+budget|annual\s+rent|monthly\s+rent|rent\b|total\b|upfront\b|nothing\s+pass|no\s+pass|under|below|max(?:imum)?|budget|up\s+to`;
const clauseLead = String.raw`(?:${priceLead}|when|by|immediately|this\s+month|next\s+month|from\s+(?:next|this|\d+|(?:${monthName})\b)|close|near|within)`;
// “In an estate” describes the home and does not name its area. “Move-in date” and “move in March” name a date. `wishLead` opens a wish, which also ends the area.
const locationUntil = (wishLead: string, bracket = "") => String.raw`\b(?:around|in)\s+(?!an?\s|(?:very\s+)?(?:good|great|excellent|perfect|decent|nice|clean|fair)\s+(?:condition|shape)\b|(?:date|${monthName})\b)([A-Za-z][A-Za-z0-9 ,.'-]{1,60}?)(?=${locationCondition}|\s*(?:[.!?;\r\n]|${bracket},\s*(?:(?:and|but|with)\s+)?(?:${wishLead}\b|it\b|${clauseLead})|\s+(?:(?:with|and)\s+)?(?:${wishLead}\b|${clauseLead})\b|$))`;
const wishLead = String.raw`(?:(?:(?:i|we)(?:['’]d)?\s+(?:would\s+)?)?prefer\w*|must|ideally|require)`;
const directLocation = new RegExp(locationUntil(wishLead, String.raw`(?:\(|\s[-–—]\s)\s*(?:${wishLead}\b|in\s+an?\s)|`), "i");
// A place this finds is clear without “preferably”, “ideally” or a bracket, so it is never taken for a remark.
const clearLocation = new RegExp(locationUntil("(?:must|prefer|require)"), "iy");
// “I need a flat in Karsana for ₦3m a year”: directLocation has no way past a ₦. This last resort reads a place only when
// the whole message is a request for one home in one named place at one price. Otherwise the person is asked.
// A bare “House in Kano for ₦3m” may be a remark, so it fills an empty area but never replaces a saved one.
const nairaAmount = String.raw`₦[ \t]?\d[\d,.]{0,14}(?:[ \t]?(?:k|m|mil|million|thousand))?`;
const wholeHomeRequest = new RegExp(String.raw`^(\s{0,8}(?:(?:hi|hello|hey|neo|please|pls|abeg|actually|ok|okay|so|good[ \t](?:morning|afternoon|evening))[ \t,.!]{1,4}){0,3}`
  + String.raw`((?:(?:i|we)[ \t](?:now[ \t])?)?(?:need|want|dey find)[ \t](?:to[ \t]rent[ \t])?|(?:(?:i am|i['’]?m|we are|we['’]re)[ \t])?(?:looking|searching)[ \t]for[ \t]|(?:(?:can|could|will)[ \t]you[ \t](?:please[ \t])?)?(?:help[ \t]me[ \t])?(?:find|get|show)[ \t](?:me[ \t])?)?`
  + String.raw`(?:an?[ \t])?(?:(?:clean|cheap|affordable|nice|small|big|decent|new|modern|serviced|(?:un)?furnished)[ \t]){0,2}`
  + String.raw`(?:(?:one|two|three|four|five|six|seven|eight|nine|ten|10|[1-9])[- ]?bed(?:room)?(?:[ \t](?:flat|apartment|house|home|duplex|bungalow))?|flat|apartment|house|home|duplex|bungalow|studio|self[- ]contain(?:ed)?)[ \t]`
  + String.raw`(?:(?:for|to)[ \t](?:rent|let)[ \t])?)(in[ \t]{1,3})([^₦,;:!?\r\n]{2,40}?)(?:,?[ \t]{1,3}(?:for|at|with|about|around|like|only)){0,3},?[ \t]{0,3}\(?`
  + String.raw`${nairaAmount}(?:[ \t]?(?:-|–|to)[ \t]?${nairaAmount})?[ \t]?(?:(?:\/|per|an?|every|each)?[ \t]?(?:year|yr|annum|month|yearly|annually|monthly))?\)?(?:[ \t,.!]{1,4}(?:please|pls|abeg|thanks|thank you))?[ \t.!?]{0,4}\s{0,4}$`, "i");
const namedPlace = /^(?!(?:January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sept?|Oct|Nov|Dec|(?:Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day)\b)[A-Z][A-Za-z'’]{0,30}[a-z](?:[ -](?:Harcourt|Ekiti|Ife|Ode))?(?: (?:Island|Extension|Layout|Market|Junction|GRA|Phase (?:\d{1,2}|One|Two|Three)|\d{1,2})){0,2}$/;
// Capitals mark a name only in ordinary writing, not in “Find Me A Flat in Most ₦3m”. Sentence starts, “I” and “Neo” are ordinary.
const ordinaryCapitals = /^\s*[A-Z]|[.!][ \t]+[A-Z]|\b(?:I|Neo)\b/g;

function homeAreaBeforeNaira(body: string, areaKnown = false): LocationSpan | undefined {
  const request = wholeHomeRequest.exec(body);
  if (!request) return undefined;
  const [, lead, asks, preposition, label] = request as unknown as [string, string, string | undefined, string, string];
  if (areaKnown && !asks) return undefined;
  // “Can you find me…?” is a request. “House in Kano for ₦3m?” is a question about one.
  if (/\?\s*$/.test(body) && !/\byou\b/i.test(asks ?? "")) return undefined;
  if (/[A-Z]/.test((lead + preposition).replace(ordinaryCapitals, "")) || !namedPlace.test(label)) return undefined;
  return { label, start: lead.length, end: lead.length + preposition.length + label.length };
}
const proximityLocation = new RegExp(String.raw`\b(?:close|near|nearby)\s+(?:to\s+)?([A-Za-z0-9][A-Za-z0-9 &'-]{0,80}?)(?=${locationCondition}|\s*(?:[,.!?;\r\n]|\band\b|\bwithin\b|$))`, "i");

type LocationSpan = { label: string; start: number; end: number };

function locationSpan(match: RegExpMatchArray | null): LocationSpan | undefined {
  if (!match) return undefined;
  const raw = match[1]!;
  const label = raw.trimEnd();
  const start = match.index ?? 0;
  return { label, start, end: start + match[0].length - (raw.length - label.length) };
}

const priceWord = new RegExp(String.raw`\b(?:${priceLead}|limit)\b`, "i");
const shortLead = new RegExp(String.raw`^\W*(?:(?:actually|no|ok(?:ay)?|now|sorry|please|abeg|rather|instead|make it|let['’]?s (?:do|try)|an?|the|${dwelling.source})\b\W*)*$`, "i");
const inDescription = /\b(?:around|in)\s+an?\s/i;
const calendarWord = /\b(?:January|February|March|April|May|June|July|August|September|October|November|December|(?:Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day)\b/;
const otherCapital = new RegExp(String.raw`${calendarWord.source}|^(?:Naira|Dollars?)\b`);
// “in an estate in gwarinpa”: a single word straight after a short description of the home can be the area without a capital.
const describedPlace = /\b(?:around|in)\s+an?\s+(?:(?!(?:with|that|is|has|have|must|and|or)\b)[\w-]+\s+){0,2}(?:estate|area|street|road|close|place|compound|building|block|neighbou?rhood|community|environment|location|layout|house|flat|apartment|duplex|bungalow),?\s+$/i;
const notAPlace = new RegExp(String.raw`${calendarWord.source}|^(?:town|front|general|advance|instal\w*|naira|dollars?|cash|good|need|use|full|order|demand|peace|case|time|traffic|shape|progress|condition|school|budget|total|range|any|my|our|your|serene|white)\b`, "i");
const singleWord = /^(?!the\b)[a-z]{3,}(?: (?:phase )?\d{1,2})?$/i;
const capitalisedName = /^[A-Z][\w'’-]*(?:,? (?:[A-Z][\w'’-]*|\d{1,2}))*$/;

// “Lekki in an estate” and “Lekki in good condition”: the area, then words about the home.
const descriptionTail = /[\s,]+in\s+(?:an?\s|(?:very\s+)?(?:good|great|excellent|perfect|decent|nice|clean|fair)\s+(?:condition|shape)\b).*$/i;
// A whole clause right before “in” that says where someone lives or works now: “I stay”, “my office is”, “I have a flat”.
const livesOrWorks = new RegExp(String.raw`^\s*(?:(?:hi|hello|hey|neo|good\s+\w+|please|abeg|actually|currently|now|right\s+now)\s+)*(?:(?:i|we|he|she|they|(?:my|our)\s+(?:(?:new|current|present|own|main|kids['’]?|wife['’]?s|husband['’]?s)\s+)?(?:office|job|work|workplace|company|business|shop|school|church|family|wife|husband|children|kids|son|daughter|parents|mum|mom|mother|dad|father|sister|brother|sibling|uncle|aunt|cousin|friend|boss|people|house|home|flat|apartment|place))(?:\s+(?:currently|now|still|dey))*\s+`
  + String.raw`(?:(?:am|are|is)(?:\s+(?:currently|now|still|staying|living|working|based|located))*|stays?|lives?|works?|resides?|(?:have|has)\s+an?\s+(?:[\w-]+\s+){0,3}?(?:flat|apartment|house|home|duplex|bungalow|place))|(?:i['’]?m|we['’]?re)(?:\s+(?:currently|now|still|staying|living|working|based))*)\s+$`, "i");
const notWanted = new RegExp(String.raw`(?:(?:\b(?:not|no|no\s+longer)|n['’]?t)\s+(?:(?:really|ever)\s+)?(?:want|need|looking\s+for)\s+(?:(?:to\s+(?:live|stay|be|rent)|(?:(?:an?|any|another)\s+)?(?:${dwelling.source}|accommodation|property|place|anything))\s+)|^\s*(?:please\s+)?(?:not|no\s+(?:flat|house|apartment|place))\s+)$`, "i");
const requestWord = /\b(?:need|want|find|looking|searching|like|prefer|you)\b/i;
const homeInPlace = new RegExp(String.raw`${dwelling.source}\s+(?:in|around)\s`, "i");
const homeNearPlace = new RegExp(String.raw`(?:${dwelling.source}|\b(?:accommodation|property|flats|rooms|houses|apartments)\b)[^.!?;\n]*\b(?:close|near|nearby)\b`, "i");
// “Around here”, “around me”, “in two weeks”, “in quiet environment”, “around 3m” and “in First Avenue” name no other area, so the first place stays.
const noNewPlace = new RegExp(String.raw`^(?:here|there|th(?:is|at|ese|ose|e)|same|such|next|me|us|it|work|his|her|their|very|quiet|calm|safe|secure|peaceful|nice|clean|gated|tarred|estates?|hurry|Christmas|Easter|early|mid|late|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sept?|Oct|Nov|Dec|(?:(?:one|two|three|four|five|six|a\s+few|few)\s+)?(?:days?|weeks?|months?|years?)`
  + String.raw`|[₦n#]?\d[\d,.]*\s?(?:k|m|million|thousand|st|nd|rd|th|days?|weeks?|months?|years?)|\d{1,3}|(?:phase|zone|block|sector|cluster|gate)\s+\w{1,5}$|(?:first|second|third|fourth|fifth|sixth|seventh)\s+(?:avenue|gate|street|road))\b`, "i");
// The later place replaces the first only when it is written as a name. “Gwarinpa”, “Lekki phase 1” and “Life camp” are. “me”, “gated estate” and “Yaba can call me” are not.
const writtenAsName = /^(?!.*\s[A-Z]$)[A-Z][\w'’-]*(?:(?:,|,? (?:or|and|&))? (?:[A-Z][\w'’-]*|\d{1,2}|(?:phase|zone|harcourt|island|camp|estate|extension|layout|town|city|area|axis|junction|market|one|two|three)\b))*$/;
const afterName = /(?:[\s,]+(?:please|pls|abeg|sir|ma|urgently|asap|soon|(?:right\s+)?now|thanks|thank\s+you|(?:with|for)(?:\s.*)?))+$/i;
const requestedHome = new RegExp(String.raw`\b(?:need|want|would\s+like|dey\s+find|(?<!\bup\s+)trying|(?:find|get)\s+me|(?<=(?:^|[.!?;,\n]|\b(?:please|pls|abeg|you|help(?:\s+me)?|and|but|so)\b)\s*)(?:find|get)|(?:looking|searching)\s+for)\s+(?:(?:to\s+(?:find|get|rent|see)|an?|another|some|mini|newly|built|spacious|standard|luxury|new|nice|clean|cheap|affordable|decent|good|small|big|furnished|unfurnished|serviced|modern)\s+)*(?:${dwelling.source}(?:\s+terrace)?|accommodation|property|(?:(?:one|two|three|four|five|\d+)\s+)?(?:flats|rooms|houses|apartments))(?:\s+(?:for|to)\s+(?:rent|let|lease))?\s+(?=(?:in|around)\s)`, "gi");

/**
 * “I stay in Kubwa. I need a flat in Gwarinpa”: the place of the home asked for, when the first place is only where someone lives or works, or is not wanted.
 * Without a `match` or `priced` place, Neo could not read that place and asks, instead of using the other one.
 */
function requestedLocation(body: string): { match: RegExpMatchArray | null; priced?: LocationSpan; unread?: string } | undefined {
  const first = body.search(/\b(?:in|around)\s/i), before = body.slice(0, Math.max(first, 0)).split(/[.!?;\n]/).pop()!;
  const clause = before.split(/,|\b(?:and|but|because|since|so|as|although|though)\b/i).pop()!;
  const refused = notWanted.test(before);
  // “I’m in need of a flat in Lekki” and “I’m in a hurry” do not say where someone lives.
  if (!refused && (!livesOrWorks.test(clause) || requestWord.test(before) || /^\w+\s+(?:need|search|dire|an?|the)\b/i.test(body.slice(first)))) return undefined;
  const request = [...body.matchAll(requestedHome)].find(({ index }) => index > first && !/(?:\b(?:not|no|never|stop|stopped)\b|n['’]?t\b)(?:(?!\bbut\b)[^.,;!?\n])*$/i.test(body.slice(0, index)));
  // “I am in Nigeria now, 2 bedroom flat in Yaba, …”: a home was already asked for before this one.
  if (!request || homeInPlace.test(body.slice(first, request.index))) return undefined;
  const at = request.index + request[0].length, place = /^\w+\s+([^,.;!?\n₦]*)/.exec(body.slice(at))![1]!.replace(descriptionTail, "").trim();
  if (!place || notAPlace.test(place.split(" ")[0]!) || /^an?\s/i.test(place) || noNewPlace.test(place)) return refused ? { match: null } : undefined;
  // “I need a 2 bedroom close to my place. I want to find a place in Ajah for my mum” asks for two homes.
  if (homeNearPlace.test(body.slice(first, request.index))) return { match: null, unread: place.replace(afterName, "") };
  const found = body.slice(at).match(directLocation), match = found?.index === 0 ? Object.assign(found, { index: at }) : null;
  const label = locationSpan(match)?.label.replace(descriptionTail, "").replace(/[\s,-]+$/, "");
  // “Gwarinpa please” and “Gwarinpa for my family” name Gwarinpa. In a message all in capitals, capitals mark no name.
  const name = label?.replace(afterName, ""), isName = !!name && writtenAsName.test(name) && /[a-z]/.test(body.replace(/\d\w*(?:\s+(?:thousand|million))?/g, ""));
  // A lowercase place that the ordinary reading also finds is read as before.
  if (label && !isName && body.match(directLocation)?.index === at) return undefined;
  if (label && isName && name !== label) { const span = locationSpan(match)!; return { match: null, priced: { label: name!, start: span.start, end: span.end - (span.label.length - name!.length) } }; }
  if (label) return isName ? { match } : { match: null, unread: label };
  const priced = homeAreaBeforeNaira(body.slice(request.index));
  return { match: null, unread: place, ...(priced ? { priced: { ...priced, start: priced.start + request.index, end: priced.end + request.index } } : {}) };
}

const kindOfHome = String.raw`(?:self[- ]?con(?:tain(?:ed)?)?|studio|duplex|bungalow|(?:mini[- ])?flat|apartment|house|home)`;
const onlyRooms = new RegExp(String.raw`^\s*(${bedrooms})s?\s*$`, "i");
// “Ilorin, two bedroom” is the area and then the home. “Lekki, Flat Top Estate” is all area.
const homeAfterArea = new RegExp(String.raw`,\s*(?:an?\s+)?(?:${bedrooms}s?(?:\s+${kindOfHome})?|${kindOfHome})\s*(?:,.*)?$`, "i");

/** “Apartment in Ilorin, two bedroom”: the bedrooms stand on their own beside the home asked for, with at most its place in between. */
function roomsBeside(body: string, home: number): string | undefined {
  const start = Math.max(...[...body.slice(0, home).matchAll(/[.!?;](?=\s)/g)].map(stop => stop.index + 1), 0);
  const sentence = body.slice(start).split(/[.!?;](?=\s|$)/)[0], parts = sentence.split(/,\s*(?!\d{3}\b)|\n/);
  if ((sentence.match(new RegExp(String.raw`\b${bedrooms}`, "gi"))?.length ?? 0) > 1) return undefined;
  for (let at = 0, part = 0; part < parts.length; at += parts[part++].length + 1) if (at + parts[part].length >= home - start) {
    while (parts[part + 1] && (capitalisedName.test(parts[part + 1].trim()) || isKnownNigerianPlace(parts[part + 1]))) part += 1;
    return onlyRooms.exec(parts[part + 1] ?? "")?.[1];
  }
  return undefined;
}

const yearlyAmount = /(?<![\p{L}\d])((?:₦|NGN|N)\s?\d[\d,.]*(?:\s?(?:k|m|million|thousand))?|\d[\d,.]*\s?(?:k|m|million|thousand)|\d{1,3}(?:,\d{3})+|\d{5,8})(?![\p{L}\d])(?:\s+naira)?(?:\s*(?:\/|per|an?|every)?\s*(?:year|yr|annum|yearly|annually|annual)\b)?/giu;
const statedPreference = /(?:^|[\s,;(]+)(?:and\s+)?(?:(?:i|we)(?:['’]d)?\s+(?:would\s+)?)?(?:prefer(?:ably)?|ideally)\b[^.;!?\n]*?(?=,\s*(?:my\s+)?(?:(?:budget|rent)\b|₦|N?\d)|[.;!?\n]|$)/gi;
const forWhom = /\bfor\s+(?:my|our|his|her|their)\s+(?!(?:budget|rent|area)\b)\p{Ll}[\p{L}'’]*(?:\s+(?:and|of)\s+(?:my\s+)?\p{Ll}+)?/gu;
// Words that only join the details of a home together. “I can pay” needs an amount next, so “I can pay Ojo 50k” is not about the home.
const joining = String.raw`(?:and|with|for|at|in|around|about|like|under|below|max(?:imum)?|(?:not|no) more than|only|my|our|the|an?|annual|yearly|budget|rent|limit|price|type|area|location|is|it(?:['’]?s)?|of`
  + String.raw`|(?:i|we) (?:need|want)|(?:i|we) can (?:pay|spend|afford)(?=(?:\s+(?:up to|about|around|only|max(?:imum)?))?\s*$)|(?:i['’]?m|i am|we are) (?:looking|searching)|need|want|looking|searching|find me|please|pls|abeg`
  + String.raw`|yes|no|actually|maybe|try|(?:between|from|up to|to)(?=\s*$))`;
// Courtesy may close a message or stand alone. “Thanks Ojo” speaks to a person.
const politeWords = String.raw`(?:thanks|thank you|hi|hello|hey|neo|good (?:morning|afternoon|evening)|sorry|ok|okay|sir|ma|oo?|instead)`;
const joiningStart = new RegExp(String.raw`^(?:${joining}(?:\s+|$))+`, "i"), joiningEnd = new RegExp(String.raw`(?:(?:^|\s+)(?:${joining}|${politeWords}))+$`, "i");
const asPlace = /\b(?:in|at|around|area|location)\s+(?:(?:is|to|the)\s+)*$/i;
const notAName = /^(?:clean|cheap|affordable|nice|small|big|decent|new|newly|modern|spacious|standard|luxury|mini|urgent|urgently|not|never|any|some|every)\b/i;
// “My house rent is 500k” is about the home someone has. “My apartment budget is 500k” is not.
const someonesHome = new RegExp(String.raw`\b(?:my|our|his|her|their)\s+(?:(?!budget|rent|area|limit)\p{L}+\s+)?${kindOfHome}\b(?!\s+(?:budget|limit|search)\b)`, "iu");
// “The house rent is 500k” may be what a home costs now, so its amount is only offered.
const statesRent = new RegExp(String.raw`\b(?:${kindOfHome}|my)\s+rent\b(?!\s+limit)|\b${kindOfHome}\s+(?:is|costs?)\b`, "i");

export type HomesDetails = Pick<HomesInitialDemandCriteria, "areaLabel" | "apartmentType" | "maxRentMinorUnits" | "preferences"> & {
  /** A name that may be the area. Nothing shows that it is a place, so the person is asked. */
  areaToConfirm?: string;
  /** Several areas or several amounts were given, so none of them is taken. */
  several?: "areas" | "rents";
  /** It may be a remark about a home that exists, so the person is asked first. */
  unsure?: true;
  namesHome: boolean;
  /** “2 beds”, with nothing that shows it is a home. */
  plainBeds: boolean;
  /** Says enough about the home to count after another topic: “home 50k”, “home, Lekki” and “2 beds, 100k” do not. */
  specific: boolean;
};

/**
 * The details in a message that only describes the home someone wants, in any order: “Apartment for Ilorin, two bedroom, 500k per annum”.
 * Undefined when anything else is left over, so the price of a phone or a remark never becomes part of a home search.
 * A name is the area when it is a known place or the message says so (“in …”, “area is …”). Another name beside a home is only offered in `areaToConfirm`.
 */
export function readHomesDetails(body: string, now: string | undefined): HomesDetails | undefined {
  // “Budget: 500k” and “Yaba - 2 bedroom flat - 1m” are written as lists.
  const list = body.replace(/\b(location|area|type|budget|rent|limit|price)\s*:\s*/gi, "$1 is ").replace(/\s+[-–]\s+/g, ", ");
  const blank = (text: string) => " ,".padEnd(text.length), said = list.replace(statedPreference, blank).replace(forWhom, blank);
  if (someonesHome.test(said)) return undefined;
  const amounts = [...said.matchAll(yearlyAmount)], rooms = [...said.matchAll(new RegExp(String.raw`\b(${bedrooms})s?\b`, "gi"))];
  const kinds = [...said.matchAll(new RegExp(String.raw`\b${kindOfHome}s?\b(?!\s+rent\b)`, "gi"))], namesHome = rooms.length + kinds.length > 0;
  if (rooms.length > 1) return undefined;
  const rest = said.replace(yearlyAmount, blank).replace(new RegExp(String.raw`\b${bedrooms}s?\b`, "gi"), blank).replace(new RegExp(String.raw`\b${kindOfHome}s?\b`, "gi"), blank);
  // Beside a home, the first word of a sentence (“Increase my apartment budget”) is not a name. “…, Lafiagi” and “for Lafiagi” are.
  const standsApart = (name: string) => list.split(/[,;\n]|\b(?:for|in|at|around|area|location)\s/i).some(part => part.trim().replace(/[.!?]+$/, "") === name);
  const areas: { label: string; part: number; sure: boolean }[] = [];
  let joined = true;
  for (const [part, raw] of rest.split(/([,;\n]|[.!?](?=\s|$)|\s(?:or|and|&)\s|\/)/i).entries()) {
    if (part % 2) { joined &&= /^[,\n]$/.test(raw); continue; }
    const text = raw.trim(), ahead = joiningStart.exec(text)?.[0] ?? "", name = text.slice(ahead.length).replace(joiningEnd, "");
    if (!/[\p{L}\d]/u.test(name)) continue;
    const named = asPlace.test(ahead), written = capitalisedName.test(name) && !otherCapital.test(name) && !notAPlace.test(name), sure = isKnownNigerianPlace(name) || (written && named);
    if (!sure && (!(written || (named && singleWord.test(name) && !notAPlace.test(name))) || !(named || (namesHome && standsApart(name)))
      || noName.test(name) || /ed$/i.test(name) || notAName.test(name) || readsAsDateOrHome(name, now))) return undefined;
    // “Ikeja, Lagos, Nigeria” and “Bodija, Ibadan” are one place. “Yaba or Surulere” are two.
    const before = areas.at(-1);
    if (before && joined && before.part === part - 2 && isKnownNigerianPlace(name)) Object.assign(before, { label: before.label + ", " + name, part });
    else areas.push({ label: name, part, sure });
    joined = true;
  }
  if (areas.length > 1 && !areas.every(area => area.sure)) return undefined;
  // “Thanks, Ojo” speaks to a person.
  if (areas.length && !namesHome && /^\s*(?:thanks|thank you|hi|hello|hey|good (?:morning|afternoon|evening))\b(?!.*\b(?:in|at|around|area|location)\s)/is.test(body)) return undefined;
  if (!areas.length && !namesHome && (!amounts.length || (/\b(?:need|want|looking|searching|find)\b/i.test(rest) && !/\b(?:rent|budget|limit|price)\b/i.test(rest)))) return undefined;
  const area = areas.length === 1 ? areas[0] : undefined, several = areas.length > 1 ? "areas" : amounts.length > 1 ? "rents" : undefined;
  const kind = kinds[0]?.[0].replace(/^self[- ]?con(?:tain)?$/i, "self contain"), apartmentType = [rooms[0]?.[1], rooms.length ? kind?.toLowerCase() : kind].filter(Boolean).join(" ");
  const rent = amounts.length === 1 ? extractHomesFollowUpDemandCriteria(`budget ${amounts[0][1]} per year`, now).criteria.maxRentMinorUnits : undefined;
  const { preferences } = said === list ? {} as HomesInitialDemandCriteria : extractHomesFollowUpDemandCriteria(body, now).criteria;
  const yearly = /\b(?:year|yr|annum|yearly|annually|annual)\b/i.test(said), building = !!kind && !/^(?:house|home)s?$/i.test(kind);
  // “2 beds, 100k” may be furniture. “2 bedroom” and “2 bed flat” are not.
  const plainBeds = rooms.length > 0 && !kind && !/room/i.test(rooms[0][1]);
  return { namesHome, plainBeds, specific: !plainBeds && (rooms.length > 0 || (namesHome && (yearly || (areas.length > 0 && (building || amounts.length > 0))))), ...(rent && statesRent.test(said) ? { unsure: true } : {}), ...(several ? { several } : {}),
    ...(area ? { [area.sure ? "areaLabel" : "areaToConfirm"]: area.label } : {}), ...(apartmentType ? { apartmentType } : {}),
    ...(rent ? { maxRentMinorUnits: rent } : {}), ...(preferences ? { preferences } : {}) };
}

const digits = "one|two|three|four|five|six|seven|eight|nine";
const spokenAmount = new RegExp(String.raw`(?<!(?:ty|teen|hundred|and|point)[- ])\b(${digits})(?: point (${digits}))?( hundred)?(?= (?:thousand|million)\b)`, "gi");

/**
 * The area, type and yearly rent anywhere in a message that is known to be about the home someone wants, whatever else it says.
 * What `known` holds is not a change, so “Lekki is too far, try Yaba” gives Yaba when Lekki is saved. Of two new values neither is taken.
 */
export function homesDetailsSaid(message: string, known: Pick<HomesDetails, "areaLabel" | "apartmentType" | "maxRentMinorUnits">, now: string | undefined): Pick<HomesDetails, "areaLabel" | "areaToConfirm" | "apartmentType" | "maxRentMinorUnits"> & { several?: "areas" | "rents" | "types" } {
  const digit = (word: string) => String(1 + digits.split("|").indexOf(word.toLowerCase()));
  // “One point five million”, “eight hundred thousand” and “two rooms”.
  const body = message.replace(spokenAmount, (_all, whole: string, part?: string, hundred?: string) => digit(whole) + (part ? "." + digit(part) : "") + (hundred ? "00" : ""))
    .replace(/\b(two|three|four|[2-4])[- ]rooms?\b/gi, "$1 bedroom");
  const only = <T>(values: T[]) => new Set(values).size === 1 ? values[0] : undefined, lower = (value = "") => value.toLowerCase();
  const words = [...body.matchAll(/[\p{L}\d][\p{L}\d'’-]*/gu)], places: string[] = [];
  for (let at = 0, end = -1; at < words.length; at++) for (const count of [4, 3, 2, 1]) {
    const last = words[at + count - 1], name = last && body.slice(words[at].index, last.index + last[0].length);
    if (!name || !/^[\p{L}\d\s'’-]+$/u.test(name) || !isKnownNigerianPlace(name)) continue;
    // “Bodija, Ibadan” is one area.
    if (places.length && /^,\s*$/.test(body.slice(end, words[at].index))) places.push(places.pop() + ", " + name);
    else places.push(name);
    end = last.index + last[0].length; at += count - 1;
    break;
  }
  const areas = places.filter(place => lower(place) !== lower(known.areaLabel)), named = !places.length ? extractHomesFollowUpDemandCriteria(body, now).criteria.areaLabel : undefined;
  const rents = [...body.matchAll(yearlyAmount)].map(match => extractHomesFollowUpDemandCriteria(`budget ${match[1]} per year`, now).criteria.maxRentMinorUnits).filter(rent => rent && rent !== known.maxRentMinorUnits);
  const types = [...body.matchAll(new RegExp(String.raw`\b(?:${bedrooms}s?(?:\s+${kindOfHome})?|${kindOfHome})\b`, "gi"))].map(([type]) => type.replace(/(bed(?:room)?)s\b/i, "$1"))
    .filter(type => !known.apartmentType || !/^(?:flat|apartment|house|home)$/i.test(type)).map(type => changedHomeType(known.apartmentType, type)).filter(type => lower(type) !== lower(known.apartmentType));
  const areaLabel = only(areas), maxRentMinorUnits = only(rents), apartmentType = only(types);
  const several = areas.length && !areaLabel ? "areas" : rents.length && !maxRentMinorUnits ? "rents" : types.length && !apartmentType ? "types" : undefined;
  return { ...(areaLabel ? { areaLabel } : named ? { areaToConfirm: areaNamed(named).place } : {}), ...(apartmentType ? { apartmentType } : {}), ...(maxRentMinorUnits ? { maxRentMinorUnits } : {}), ...(several ? { several } : {}) };
}

/**
 * The place in what was read as an area, without the description after it: “Yaba with constant light” is Yaba.
 * `remark`: the words after it say something about that place, as in “Lekki was 3m”. `sure`: it is written as a name or starts with a known place.
 */
export function areaNamed(label: string): { place: string; sure: boolean; remark: boolean } {
  const tail = /\s+(?:(with|near|close to|for|that|which|where|but)|was|were|is|are|costs?|has)\b.*$/is.exec(label), place = (tail ? label.slice(0, tail.index) : label).replace(/[\s,-]+$/, "");
  return { place, sure: place.split(/[\s,-]+/).every(word => /^[\p{Lu}\d]/u.test(word)) || startsWithKnownPlace(place), remark: !!tail && !tail[1] };
}

/** The place `directLocation` found, unless the message only describes the home or makes a remark with a price. */
function placeSpan(body: string, match: RegExpMatchArray | null, areaKnown = false): LocationSpan | undefined {
  const span = locationSpan(match);
  if (!match || !span) return undefined;
  const label = span.label.replace(descriptionTail, "").replace(/[\s,-]+$/, "");
  const end = span.end - (span.label.length - label.length), rest = body.slice(end);
  const named = capitalisedName.test(label) && !otherCapital.test(label), before = body.slice(0, span.start);
  // After “in a quiet area”, a later “in …” may be “in good condition”. Only a name is the area.
  const bracketed = !inDescription.test(before.replace(/\([^)]*\)/g, " ")) && singleWord.test(label) && !notAPlace.test(label);
  if (inDescription.test(before) && !bracketed && !(named && /^[a-z]/.test(match[0])) && !(describedPlace.test(before) && singleWord.test(label) && !notAPlace.test(label))) return undefined;
  clearLocation.lastIndex = span.start;
  if (clearLocation.test(body) || isHomesDemandIntent(body) || /\b(?:change|switch)\b/i.test(before)) return { label, start: span.start, end };
  // “House in Kano (preferably new) ₦3m” may be a remark, as in `homeAreaBeforeNaira`. “…, rent ₦3m” is a request.
  const price = /^[^.!?;\n]*?(?:₦|\d\s?(?:k|m|million)\b)/i.exec(rest)?.[0];
  if (price && !priceWord.test(price) && !/\b(?:budget|limit|max(?:imum)?)\b/i.test(rest) && (areaKnown || !named)) return undefined;
  // “My sister has a flat in Kano (upstairs), budget ₦3m” is about someone else. Only “a flat in …” or “actually in …” replaces a saved area here.
  if (areaKnown && !shortLead.test(before)) return undefined;
  return { label, start: span.start, end };
}

// The words that lead into an amount (“…, my budget is”, “ for”, “ and rent of”) or follow it (“ per year max”) belong to the budget.
const budgetWord = String.raw`(?:and|but|or|with|for|at|around|about|like|up to|under|below|max(?:imum)?|my|our|the|an?|annual|yearly|monthly|total|entire|whole|budget|rent|limit|price|package|money|is|na|be|of|to|i|we|have|can|could|will|should|must|not|no|never|exceed|pass|more|than|pay|spend|afford|offer|do|manage)`;
const budgetClause = new RegExp(String.raw`^[\s:]*(?:${budgetWord}\b[\s:]*)*$`, "i");
const budgetLead = new RegExp(String.raw`\s+(?:and|but|or|with|for|at|around|about|under|below|up to|max(?:imum)?|my|our|budget|rent)\b(?:[\s:]+${budgetWord}\b)*[\s:]*$`, "i");
const budgetTail = /^(?:\s+(?:or\s+(?:less|below|under)|(?:(?:is|na)\s+)?(?:(?:my|our|the)\s+)?(?:max(?:imum)?|only|rent|total|package|upfront|budget|limit))\b)+/i;
// “Caution fee (₦200k)”: the amount is the fee, not a budget to confirm.
const feeBefore = /\b(?:fees?|charges?|deposit|commission|dues|levy|bills?)[\s,;:(–—-]*$/i;
// In “I prefer to pay ₦3m” the amount is the wish itself.
const payVerbEnd = new RegExp(String.raw`\b${pay}\s*$`, "i");

/** `asked`: Neo is still asking whether this amount is the limit. */
type Span = { start: number; end: number; asked?: boolean };

/** The whole phrase that states an accepted budget, looking back no further than `from`. */
function budgetPhrase(body: string, from: number, { start, end, asked }: Span): Span | undefined {
  const before = body.slice(from, start), clauseAt = /(?:^|[,;(–—]|\s-\s)([^,;(–—]*)$/.exec(before.replace(/\s-\s(?!.*\s-\s)/, " – "));
  const clause = clauseAt?.[1] ?? before;
  const lead = budgetClause.test(clause) ? clause.length : (budgetLead.exec(before)?.[0].length ?? 0);
  if (lead === before.length && payVerbEnd.test(before)) return undefined;
  // An unconfirmed “fee under ₦200k” keeps its amount. One that stands alone, as in “gated, ₦3m per year”, is the budget in question.
  if (asked && (!budgetClause.test(clause) || feeBefore.test(before.slice(0, before.length - lead)))) return undefined;
  let tail = end;
  for (let step = -1; step !== tail;) {
    step = tail;
    const after = body.slice(tail), period = localPeriod(after);
    if (period && /^[\s,(]*(?:for\s+)?$/i.test(after.slice(0, period.start))) tail += period.end;
    else tail += budgetTail.exec(after)?.[0].length ?? 0;
  }
  return { start: start - lead, end: tail + /^(?:\s*\))?/.exec(body.slice(tail))![0].length };
}

/** A stated wish without the budget, area or home type given in the same sentence. Every other word is kept. */
function statedWish(body: string, match: RegExpMatchArray, limits: Span[], area?: LocationSpan, home?: string): string | undefined {
  const end = match.index! + match[0].length, start = end - match[1]!.length;
  const without = (from: number, to: number) => {
    const parts: string[] = [];
    for (const limit of limits) {
      const cut = limit.start >= from && limit.start < to ? budgetPhrase(body, from, limit) : undefined;
      if (cut) { parts.push(body.slice(from, cut.start)); from = Math.min(cut.end, to); }
    }
    return [...parts, body.slice(from, to)].map((part, index) => part.replace(/[\s,;:(–—-]+$/, "").replace(index ? /^[\s,;:)–—-]*(?:(?:and|but)\b[\s,]*)?/i : /^\s+/, ""))
      .filter(part => /[\p{L}\d]/u.test(part)).join(", ");
  };
  let text = without(start, end);
  if (area && area.start >= start && area.start < end) {
    const before = without(start, area.start), after = without(area.end, end).replace(/^[\s,]+/, "");
    if (home && before.replace(/^an?\s+/i, "").toLowerCase() === home.toLowerCase()) text = after;
    else if (before && !/[\p{L}\d]/u.test(after.replace(home ?? "", ""))) text = before;
  }
  return (text.includes("(") ? text : text.replace(/\)\s*$/, "")).trim() || undefined;
}

const dateWords = new RegExp(String.raw`\b(?:${calendarWord.source}|(?:from|by|on|in|around|before|after|this|next|month|week|today|tomorrow|immediately|asap|right away|the|of|or|\d{1,2}(?:st|nd|rd|th))\b)`, "gi");

function onlyDateWords(text: string): boolean {
  return /[a-z]/i.test(text) && !/[a-z]/i.test(text.replace(dateWords, ""));
}

const directSearchLead = /^\s*(?:please[,\s]+)?(?:(?:(?:i|we)\s+)?(?:need|want|find|dey find)|(?:(?:i am|i['’]m|we are|we['’]re)\s+)?(?:looking|searching) for)\s+(?:an?\s+|the\s+)?(?:(?:un)?furnished\s+)?$/i;

function directSearchTermsEnd(body: string, apartment: RegExpMatchArray | null, area: LocationSpan | undefined): number | undefined {
  if (!apartment || !directSearchLead.test(body.slice(0, apartment.index))) return undefined;
  const apartmentEnd = (apartment.index ?? 0) + apartment[0].length;
  if (!area) return apartmentEnd;
  // Keep the location adjacent to the request, without treating a following clause as part of the place.
  if (area.start < apartmentEnd || !/^[\s,]*$/.test(body.slice(apartmentEnd, area.start))
    || clauseBreak.test(area.label) || /\b(?:i|we|you|he|she|they|it)\s+\w/i.test(area.label)) return undefined;
  return area.end;
}

function hasOwnLabel(text: string, allowLocation = false): boolean {
  let rest = text;
  for (let period = localPeriod(rest); period; period = localPeriod(rest)) rest = `${rest.slice(0, period.start)}|${rest.slice(period.end)}`;
  if (allowLocation) rest = rest.replace(/\b(?:in|around|near|close to|inside|within)\s+(?:(?:[A-Z\d][\w'-]*\s*){1,5}|(?:[\w'-]+\s*){1,2})/, "|");
  return /[a-z\d]/i.test(rest.replace(plainWords, "|"));
}

type BudgetReading = { amounts: ReturnType<typeof scanLocalValues>["amounts"]; budget: HomesInitialDemandCriteria; question?: string;
  /** Where the message states its own limit, read or still to be confirmed. */
  limits?: Span[] };
const exampleLimit = "for example ₦2m a year";

const budgetCommitment = /^(?:(?:please|abeg)\s+)?(?:(?:make|keep|put) (?:it|e|am)|(?:set|change|update|raise|lower|increase|reduce) (?:(?:(?:my|the) )?(?:rent|budget|limit)|it) to|(?:(?:i|we)\s+(?:can|will|fit)|(?:i|we)['’]ll) (?:pay|spend|afford|do|offer|manage))\b\s*/i;
const budgetCeiling = /\b(?:under|below|up to|at most|max(?:imum)?|(?:make (?:it|e|am) )?no pass|nothing pass|(?:not|no|nothing) (?:more than|above|over)|not exceeding)$/i;
const budgetLabel = /^(?:(?:my|our|the) )?(?:budget|limit|max(?:imum)?)$/i;
const earlierBudget = /^(?:(?:my|our|the) (?:earlier|previous) (?:figure|amount)|that|it) is\s+/i;
const budgetSentenceBreak = /[;!?\r\n]|\.(?=\s|$)/;
const budgetLeadGap = /^[\s,;]*(?:(?:my|our|the)\s+)?$/i;
const completedApproval = /^(?:(?:i|we) (?:already )?have (?:bank|loan|mortgage) approval|(?:my|our|the) bank (?:(?:already )?gave approval|(?:has )?(?:already )?approved (?:my|our|the) (?:loan|mortgage))|(?:my|our|the) (?:loan|mortgage) (?:already has approval|is (?:already )?approved))$/i;
const pendingViewing = /^,?\s*pending (?:a|the) viewing(?:,?\s+but\s+(.+))?$/i;
const moveInNote = /^(?:i|we) (?:can|will) move in (?:on|by|from) (.+)$/i;
const amountExplanation = /^\W*(?:(?:and|but|because)\s+)?(?:(?:that|this|it|which)(?:['’]?s| is| was)|where (?:i|we))\b([^,.;!?\n]*)/i;

function hasIndependentBudgetNotes(earlier: string[], later: string[], now: string | undefined): boolean {
  const [first = "", ...rest] = earlier;
  const viewing = pendingViewing.exec(first.trim());
  const before = [viewing ? viewing[1] ?? "" : first, ...rest].map(note => note.trim());
  if (viewing && !before.some(note => completedApproval.test(note))) return false;

  // Ignore only statements with their own clear purpose. Other text may qualify the cap.
  return [...before, ...later.map(note => note.trim())].every(note => {
    if (!note || completedApproval.test(note)) return true;
    const date = moveInNote.exec(note)?.[1];
    return date !== undefined && parseLocalDate(date, { clock: () => now ? new Date(now) : undefined }).ok;
  });
}

function stripBudgetPeriod(text: string): string {
  const span = localPeriod(text);
  return span ? text.slice(0, span.start) + text.slice(span.end) : text.replace(/\b(?:month|year)\b/i, "");
}

function readBudgetAnswer(body: string, amounts: BudgetReading["amounts"]) {
  const amount = amounts.length === 1 ? amounts[0] : undefined;
  if (amounts.length && (!amount || !amount.money.ok || amount.range || !/^(?:exact|cap)$/.test(amount.qualifier)
    || amount.money.value.qualifier === "range" || !amount.money.value.minorUnits)) return undefined;
  let answer = amount ? `${body.slice(0, amount.at)} @ ${body.slice(amount.end)}` : body;
  answer = answer.trim().replace(/[\s.!]+$/, "").replace(/\s+please$/i, "").replace(agreement, "").replace(/^[\s,]+/, "");
  // A separately stated income can accompany a direct reference to the figure already pending.
  let value = amount?.money.ok && amount.money.value.qualifier !== "range" ? amount.money.value.minorUnits : undefined;
  const [income, choice, extra] = answer.split(/\s+but\s+/i);
  if (value && !extra && choice && earlierBudget.test(choice) && /^(?:i|we) earn\s+@$/i.test(stripBudgetPeriod(income!).trim())) {
    answer = choice;
    value = undefined;
  }
  answer = answer.replace(earlierBudget, "");
  const period = rentPeriod(answer, true);
  const terms = period ? stripBudgetPeriod(answer) : answer;
  const clean = (part: string) => part.trim().replace(/[\s,]+/g, " ").trim();
  if (!value) {
    const label = clean(terms);
    if (packageAnswer.test(label) && !period) return { total: true };
    if (!label || rentAnswer.test(label)) return { period, rentOnly: !!label };
    return undefined;
  }

  const [left, right, unparsed] = terms.split("@");
  if (unparsed !== undefined) return undefined;
  const prefix = clean(left!).replace(budgetCommitment, "").replace(budgetCeiling, "")
    .replace(/\s+(?:is|of|at|to|:)\s*$/i, "").replace(/:\s*$/, "").trim();
  const suffix = clean(right ?? "");
  const total = [prefix, suffix].some(label => packageAnswer.test(label));
  const rentOnly = [prefix, suffix].some(label => rentAnswer.test(label));
  if (total && (period || rentOnly)) return undefined;
  if (![prefix, suffix].every(label => !label || budgetLabel.test(label) || rentAnswer.test(label) || packageAnswer.test(label))) return undefined;
  return { value, period, total, rentOnly };
}

/**
 * An amount is the customer's limit only on positive evidence: a budget or limit word that governs it,
 * "for" or "at" with the amount, a clause holding just the amount and its period, or a plain answer to
 * Neo's own budget question. Otherwise Neo names the amount and asks.
 */
function readBudget(body: string, { allowBareBudget, budgetKnown, replacingBudget, pendingBudget: pending }: HomesDemandContext, searchTermsEnd: number | undefined, now: string | undefined): BudgetReading {
  const { amounts, text } = scanLocalValues(body, allowBareBudget ? "reply" : undefined);
  const ask = (question: string, budget: HomesInitialDemandCriteria = {}) => ({ amounts, budget, question });
  const confirm = (minorUnits: number, period: HomesPendingBudget["unconfirmedPeriod"] = "unknown", prefix = "") => ask(prefix + homesBudgetQuestion({ minorUnits, unconfirmedPeriod: period }),
    { unresolvedBudgetMinorUnits: minorUnits, unconfirmedBudgetPeriod: period });
  const meaning = (minorUnits: number, prefix = "") => ask(prefix + homesBudgetQuestion({ minorUnits }), { unresolvedBudgetMinorUnits: minorUnits });

  if (pending || replacingBudget) {
    const { minorUnits, unconfirmedPeriod } = pending ?? {};
    const reply = body.trim().replace(/[\s.!]+$/, "");
    if (minorUnits && /^(?:no|nope|nah)(?:,?\s+(?:thanks|thank you))?$/i.test(reply)) {
      return ask(budgetKnown ? "Okay, your saved limit has not changed."
        : `Okay, ${budgetAmount(minorUnits, unconfirmedPeriod)} is not your limit. What is your budget? For example: ₦2m rent a year, or ₦4m Total package.`, { unresolvedBudgetMinorUnits: null });
    }
    if (minorUnits && unconfirmedPeriod && agreement.exec(reply)?.[0].trim() === reply) {
      return unconfirmedPeriod === "unknown" ? meaning(minorUnits) : { amounts, budget: { maxRentMinorUnits: minorUnits, maxRentPeriod: unconfirmedPeriod } };
    }

    // An exact amount is not a confirmation unless the whole reply states a budget.
    const answer = readBudgetAnswer(body, amounts);
    const value = answer?.value ?? (!unconfirmedPeriod ? minorUnits : undefined);
    if (answer && value) {
      if (answer.total) return { amounts, budget: { maxUpfrontMinorUnits: value } };
      if (answer.period) return { amounts, budget: { maxRentMinorUnits: value, maxRentPeriod: answer.period } };
      if (answer.value) return meaning(value);
      if (answer.rentOnly) return ask(`Is that ${budgetAmount(value)} rent a month or a year?`);
    }
    // A fresh description with its own budget can replace the pending amount without confirming its meaning.
    const [candidate, other] = amounts;
    if (minorUnits && !other && candidate?.lead && searchTermsEnd !== undefined && candidate.start >= searchTermsEnd) {
      const { start, at, end } = candidate;
      const before = body.slice(searchTermsEnd, start);
      const earlier = before.split(budgetSentenceBreak);
      const gap = earlier.pop()!;
      const [suffix, ...later] = body.slice(end).split(budgetSentenceBreak);
      const standaloneCap = candidate.qualifier === "cap" && budgetLeadGap.test(gap) && hasIndependentBudgetNotes(earlier, later, now);
      if (standaloneCap || budgetLeadGap.test(before)) {
        const text = standaloneCap ? body.slice(start, end) + suffix : body.slice(start);
        const fresh = readBudgetAnswer(text, [{ ...candidate, start: 0, at: at - start, end: end - start }]);
        if (fresh?.value && !fresh.period && !fresh.total) return meaning(fresh.value);
      }
    }
    if (minorUnits) return unconfirmedPeriod
      ? confirm(minorUnits, unconfirmedPeriod, amounts.length
        ? "I still can't tell what that amount is for. " : "I could not tell if that was a yes or a no. ")
      : meaning(minorUnits, "I could not tell which one you meant. ");
    return ask("What is the most you can spend, " + exampleLimit + "?");
  }

  const readings = amounts.map((amount, index) => {
    const lead = text.slice(amounts[index - 1]?.end ?? 0, amount.at), following = text.slice(amount.end, amounts[index + 1]?.start);
    const [left = "", prior] = lead.split(clauseBreak).reverse(), right = following.split(clauseBreak)[0]!, beside = `${left}|${right}`;
    const periods = rentPeriods(beside);
    const period = periods.size === 1 ? [...periods][0] : undefined;
    const total = /\b(?:entire|total|all[ -]?in|package)\b/i.test(beside) || (!period && /\bupfront\b/i.test(beside));
    const governed = amount.qualifier === "cap" || /\b(?:budget|limit|max(?:imum)?)\b/i.test(beside) || canPay.test(left);
    const alone = /^\W*(?:(?:annual|monthly|yearly)\s+)?(?:rent(?:\s+of)?)?\W*$/i.test(left);
    const bare = left.replace(/\b(?:for|at)\s*$/i, "");
    // The amount belongs to something else when the clause before or after it says so: "My salary, 300k monthly" or "500k yearly, that is my salary".
    const explained = amountExplanation.exec(following.slice(right.length))?.[1];
    const introduced = !governed && alone && !!prior && !wantedHome.test(prior) && hasOwnLabel(prior.replace(dwelling, "|"), dwelling.test(prior));
    const refused = (amount.qualifier === "exact" && negation.test(left)) || /\b(?:not|never|\w+n['’]?t)\s+(?:be\s+)?(?:my|our|the)\s+(?:budget|limit|max)/i.test(right);
    const amountTail = right.split(requirementBreak)[0]!;
    const plain = !refused && !introduced && !(explained && hasOwnLabel(explained)) && !ownHome.test(beside)
      && !hasOwnLabel(left.replace(wantedHome, "").replace(canPay, "").replace(dwelling, "|"), dwelling.test(left))
      && !hasOwnLabel(amountTail.replace(dwelling, "|"), dwelling.test(amountTail));
    const evidence = allowBareBudget || total || governed || alone || /^\W*(?:change|update|raise|lower|increase|reduce|set)\b/i.test(left)
      || (bare !== left && (dwelling.test(left) || !/\w/.test(bare)));
    const leadingPeriod = localPeriod(lead);
    const link = leadingPeriod && !lead.slice(0, leadingPeriod.start).trim() ? lead.slice(leadingPeriod.end) : lead;
    const { money } = amount;
    return { amount, period, periods, total, refused, limit: plain && evidence,
      values: !money.ok ? [] : money.value.qualifier === "range" ? [money.value.minimumMinorUnits, money.value.maximumMinorUnits] : [money.value.minorUnits],
      joined: index > 0 && prior === undefined && !/\bwith\s*$/i.test(lead), alternative: index > 0 && /^\s*(?:or|\/)\s*$/i.test(link) };
  });
  readings.forEach((reading, index) => { reading.limit ||= reading.alternative && readings[index - 1]!.limit; });

  const choose = (from: typeof readings) => [...new Set(from.flatMap(({ values }) => values))].map(value => formatNaira(value)).join(" or ");

  const limits = readings.filter(({ limit }) => limit);
  const stated = limits.map(({ amount }) => amount);
  const exact: typeof limits = [];
  for (const reading of limits.filter(({ amount, values }) => values[0] && !amount.range && /^(?:exact|cap)$/.test(amount.qualifier))) {
    const same = exact.find(other => other.values[0] === reading.values[0] && other.total === reading.total);
    if (same) {
      for (const period of reading.periods) same.periods.add(period);
      same.period = same.periods.size === 1 ? [...same.periods][0] : undefined;
    }
    else exact.push(reading);
  }
  const packages = exact.filter(({ total }) => total).length;
  if (limits.some(({ amount, values }) => amount.range && values[0] !== values[1]) || packages > 1 || exact.length - packages > 1 || (exact.length === 2 && limits.some(({ joined }) => joined))) {
    return { ...ask(`Which is your exact limit, ${choose(limits)}?`), limits: stated };
  }
  if (exact.length) {
    const budget: HomesInitialDemandCriteria = {};
    let question: BudgetReading | undefined;
    for (const { total, period, values: [value] } of exact) {
      if (total) budget.maxUpfrontMinorUnits = value;
      else if (period) Object.assign(budget, { maxRentMinorUnits: value, maxRentPeriod: period });
      else question = meaning(value!);
    }
    return { amounts, ...question, limits: stated, budget: { ...budget, ...question?.budget } };
  }

  const other = readings.filter(({ amount }) => !budgetKnown || allowBareBudget || (amount.evidence && /\b(?:budget|limit)\b/i.test(body.slice(0, amount.at))));
  const [first] = other, unread = other.find(({ values }) => !values[0]);
  if (!first) return { amounts, budget: {} };
  if (unread) return ask(`I couldn't read “${unread.amount.token.trim()}” as a Naira amount. What exact amount is your limit, ${exampleLimit}?`);
  if (new Set(other.flatMap(({ values }) => values)).size > 1) return ask(`Is your limit ${choose(other)}? If it is neither, send your limit, ${exampleLimit}.`);
  if (first.amount.qualifier === "floor") {
    return ask(`${budgetAmount(first.values[0]!, first.period)} sounds like a minimum. What is the most you can spend, ${exampleLimit}?`);
  }
  if (first.refused || first.amount.qualifier === "unclear") {
    return ask(`What is the most you can spend, ${exampleLimit}?`);
  }
  return { ...confirm(first.values[0]!, first.period), limits: stated.length ? stated : [{ ...first.amount, asked: true }] };
}

export function homesBudgetQuestion({ minorUnits, unconfirmedPeriod }: HomesPendingBudget): string {
  if (unconfirmedPeriod) return `Is ${budgetAmount(minorUnits, unconfirmedPeriod)} your limit? Reply yes, or send your limit, ${exampleLimit}.`;
  const amount = minorUnits % 100_000_000 === 0 ? `₦${minorUnits / 100_000_000}m`
    : minorUnits < 100_000_000 && minorUnits % 100_000 === 0 ? `₦${minorUnits / 100_000}k` : formatNaira(minorUnits);
  return `Is ${amount} your rent limit or your Total package limit? For rent, include monthly or annual, for example “rent ${amount} per year”.`;
}

function budgetAmount(minorUnits: number, period?: string): string {
  return `${formatNaira(minorUnits)}${period === "monthly" ? " a month" : period === "annual" ? " a year" : ""}`;
}

export function rentPeriod(text: string, allowBare = false): "monthly" | "annual" | undefined {
  const periods = rentPeriods(text);
  if (allowBare && !periods.size) {
    if (/\bmonth\b/i.test(text)) periods.add("monthly");
    if (/\byear\b/i.test(text)) periods.add("annual");
  }
  return periods.size === 1 ? [...periods][0] : undefined;
}

function rentPeriods(text: string): Set<"monthly" | "annual"> {
  const periods = new Set<"monthly" | "annual">();
  for (let match = localPeriod(text); match; match = localPeriod(text)) {
    if (match.unit === "month") periods.add("monthly");
    if (match.unit === "year") periods.add("annual");
    text = `${text.slice(0, match.start)}|${text.slice(match.end)}`;
  }
  return periods;
}

export function homesLocalValueClarification(extraction: HomesDemandCriteriaExtraction): string | undefined {
  return extraction.budgetQuestion ?? homesDateClarification(extraction.moveDateNeedsClarification, "move-in");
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
