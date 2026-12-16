// Deterministic intent router for the Neo city (section 28).
//
// Runs entirely in the visitor's browser. Typed text is never sent to a server,
// an analytics sink or a model, and is never placed in a URL. The router only
// returns capability ids, a confidence label, extracted demo slots and the short
// phrases that triggered the match so the interface can explain itself.

import { CAPABILITIES } from "./config.js";

export const MAX_INPUT = 280;

const PLACES = [
  "gwarinpa", "wuse", "maitama", "asokoro", "jabi", "garki", "kubwa", "lugbe", "katampe", "utako", "life camp",
  "lekki", "ikoyi", "victoria island", "ajah", "yaba", "surulere", "ikeja", "gbagada", "magodo", "ogudu", "festac", "ikorodu", "sangotedo", "chevron", "oniru", "maryland", "ojota", "agege",
  "abuja", "lagos", "ibadan", "port harcourt", "enugu", "kano", "kaduna", "benin", "warri", "calabar", "uyo", "owerri", "jos", "abeokuta", "ilorin", "asaba", "onitsha",
  "zanzibar", "accra", "nairobi", "dubai", "london", "cape town", "kigali", "obudu", "badagry", "olumo",
];

const DISPLAY_PLACE = (place) => place.replace(/\b\w/g, (letter) => letter.toUpperCase());

/** Word-level rewrites for Nigerian English, Pidgin and chat shorthand. */
const REWRITES = [
  [/\b(wan|wanna|wana|wnt|wont)\b/g, "want"],
  [/\b(abeg|biko|pls|plz|plis|pleaseee?|kindly)\b/g, "please"],
  [/\bwetin\b/g, "what"],
  [/\b(una|u)\b/g, "you"],
  [/\b(dey|de)\b/g, "is"],
  [/\bfit\b/g, "can"],
  [/\b(pikin|pikins|kids|children|child)\b/g, "child"],
  [/\b(sabi)\b/g, "know"],
  [/\b(organize|organising|organizing|organise|arrange|arranging|plan|planning|host|hosting|run|running|manage|managing|set up|setup)\b/g, "organise"],
  [/\b(self ?con|self ?contain(ed)?)\b/g, "selfcontain"],
  [/\b(shortlet|short let)\b/g, "shortlet"],
  [/\bi get\b/g, "i have"],
  [/\bmake i\b/g, "i want to"],
  [/\bhow i go\b/g, "how do i"],
  [/\bfor (whatsapp|watsapp|wa)\b/g, "on whatsapp"],
  [/\bfive a side\b/g, "fiveaside"],
  [/\bjust\b|\bsha\b|\bjor\b|\bjoor\b|\boya\b|\bo+\b|\bshey\b|\babi\b|\bsef\b/g, " "],
];

/**
 * Weighted signals per capability. A pattern scores once. `unless` suppresses the
 * signal when another object makes a different meaning obvious ("sell tickets" is
 * an event, "sell my house" is a home listing, not a shop).
 */
const PROPERTY = /\b(hous|home|apartment|flat|duplex|bungalow|selfcontain|mini ?flat|bedroom|bed ?room|\d ?bed|room and parlou?r|bq|boys? quarters?|shortlet|property|properties|landlord|tenant|rent|to let|estate agent|real estate)/;
const TICKETS = /\b(ticket|tix|rsvp|guest list|gate fee)/;

const SIGNALS = {
  homes: [
    { re: /\b(hous|home\b|homes\b|apartment|duplex|bungalow|selfcontain|mini ?flat|bedroom|bed ?room|\d ?bed\b|room and parlou?r|boys? quarters?|\bbq\b|shortlet|terrace|penthouse)/, w: 3, label: "home" },
    { re: /\bflats?\b/, w: 3, label: "flat", unless: /\b(flat ?(fee|rate|tyre|tire|screen))/ },
    { re: /\b(rent|to let|landlord|tenant|caution fee|agency fee|inspection|inspect)/, w: 2, label: "rent" },
    { re: /\b(property|properties|real estate|estate agent|listing)/, w: 2, label: "property" },
    { re: /\b(furnished|unfurnished|serviced)\b/, w: 1, label: "furnished" },
  ],
  shop: [
    { re: /\b(buy|buying|purchase|shopping|shop for|order (a|some|for)|where can i get|where i fit get|looking for|find me|i need|how much is|price of|cost of|cheap|affordable)/, w: 1.5, label: "buy", unless: PROPERTY },
    { re: /\b(sneaker|shoe|trainer|heel|slipper|sandal|cloth|dress|shirt|jean|trouser|gown|ankara|aso ?ebi|lace|agbada|kaftan|bag|wig|hair|perfume|cream|watch|phone|iphone|laptop|gadget|earpod|airpod|charger|tv|fridge|generator|okrika|jersey|boot|cap|jewel|necklace|cake|food|groceries|rice|furniture)/, w: 1.5, label: "product", unless: /\b(tournament|competition|league)/ },
    { re: /\b(naira|n\d|\d+k\b|budget|under \d)/, w: 0.5, label: "budget", quiet: true, unless: PROPERTY },
  ],
  sell: [
    { re: /\b(sell|selling|sells|seller|vendor|vend|merchant|start selling)/, w: 2, label: "sell", unless: new RegExp(`${TICKETS.source}|${PROPERTY.source}`) },
    { re: /\b(my (shop|store|boutique|market|goods|products?|customers?|stock|inventory|catalogue|catalog)|online store|online shop|storefront)/, w: 2, label: "my shop", unless: /\b(school|academy|student|ticket|event)/ },
    { re: /\b((i have|own) (a |an )?(shop|store|boutique|stall|kiosk)|pending orders?|new orders?|customer orders?|add (products?|items?)|inventory|restock|sales report)/, w: 3, label: "orders" },
    { re: /\b(okrika|aso ?ebi|ankara|lace|cloth|shoe|bag|wig|perfume|cream|cake|food)/, w: 0.5, label: "product", unless: /\b(buy|purchase|find me|looking for|i need)/ },
  ],
  competition: [
    { re: /\b(football|soccer|futsal|fiveaside|basketball|volleyball|tennis|chess|scrabble|athletics|marathon|sport)/, w: 3, label: "football", unless: /\b(buy|purchase|order|price of|how much)\b.*\b(jersey|boot|ball|kit|shoe)/ },
    { re: /\b(competition|tournament|league|cup\b|novelty match|inter ?house|maracana|fixture|knockout)/, w: 3, label: "competition" },
    { re: /\b(teams?|players?|squad|clubs?)\b/, w: 2, label: "teams" },
  ],
  academy: [
    { re: /\b(school|academy|college|creche|nursery|primary|secondary|lesson|tutorial|coaching|bootcamp|training (centre|center|school|academy|programme|program)|extra ?mural|course|class(es)?\b|cohort)/, w: 3, label: "school" },
    { re: /\b(students?|pupils?|learners?|trainees?|parents?|tuition|school fees|admission|enrol|enroll|term fees?|report card|attendance|certificate)/, w: 3, label: "students" },
  ],
  travel: [
    { re: /\b(trip|travel|tour|excursion|vacation|holiday|getaway|retreat|pilgrimage|hajj|umrah|japa|itinerary|flight|visa|passport|travell?ers?)/, w: 3, label: "trip" },
    { re: /\b(zanzibar|accra|nairobi|dubai|london|cape town|kigali|obudu|badagry|olumo)\b/, w: 1, label: "destination" },
  ],
  payments: [
    { re: /\b(collect(ing)? (payments?|money|fees|dues|contributions?)|receive (payments?|money)|get paid|payment link|payment request|invoice|invoices|instal?ments?|part payment|dues|contributions?|ajo|esusu|thrift|levy|levies)/, w: 3, label: "collect payments" },
    { re: /\b(outstanding|owing|owe|debtors?|unpaid|remind (customers|clients|people|members)|reminders? (for|about) payment)/, w: 3, label: "reminders" },
    { re: /\b(payments?|pay me|money)\b/, w: 1, label: "payments" },
  ],
  onboarding: [
    { re: /\b(onboard|onboarding|new clients?|client intake|kyc|applications?|applicants?|approval workflow|approve|approvals?|staff|employees?|hr\b|recruit|hiring|members?(hip)?)/, w: 3, label: "onboarding" },
    { re: /\b(clients?|customers?) (to )?(complete|fill|submit|sign)/, w: 2, label: "client forms" },
    { re: /\b(documents?|upload|forms?)\b/, w: 1, label: "documents" },
  ],
  events: [
    { re: TICKETS, w: 3, label: "tickets" },
    { re: /\b(event|concert|wedding|owambe|party|birthday|burial|funeral|naming ceremony|conference|summit|seminar|workshop|meetup|hangout|festival|gala|dinner|launch|church programme|crusade|convention|venue|hall)/, w: 3, label: "event" },
    { re: /\b(guests?|invit|check ?in|attendees?|ushers?)/, w: 2, label: "guests" },
    { re: /\bshows?\b/, w: 2, label: "show", unless: /\bshow (me|us|my)\b/ },
  ],
  delivery: [
    { re: /\b(deliver|delivery|dispatch|rider|okada|courier|logistics|waybill|pick ?up|pickup|shipping|ship|send (a )?(package|parcel)|parcel|package)/, w: 3, label: "delivery" },
    { re: /\b(track|where is) (my )?(order|package|parcel|delivery)/, w: 3, label: "tracking" },
  ],
  registration: [
    { re: /\b(registration|register|sign ?up|signup|form|forms|application form|enrol(l)?ment form)/, w: 2, label: "registration" },
  ],
};

/** Context bonuses resolve the common overlaps deterministically. */
const BONUSES = [
  // "Collect payments from my students" and "school fees" belong to the academy.
  { when: ["academy", "payments"], give: "academy", w: 2 },
  // "Register 32 teams" is a competition, not a generic form.
  { when: ["competition", "registration"], give: "competition", w: 2 },
  { when: ["events", "registration"], give: "events", w: 2 },
  { when: ["academy", "registration"], give: "academy", w: 2 },
  { when: ["travel", "registration"], give: "travel", w: 2 },
  { when: ["onboarding", "registration"], give: "onboarding", w: 1 },
  { when: ["travel", "payments"], give: "travel", w: 1 },
  { when: ["events", "payments"], give: "events", w: 1 },
  { when: ["competition", "payments"], give: "competition", w: 1 },
  // "Ajo members" and "membership dues" are about collecting money, not onboarding.
  { when: ["payments", "onboarding"], give: "payments", w: 1 },
  { when: ["sell", "delivery"], give: "sell", w: 0.5 },
  { when: ["shop", "delivery"], give: "delivery", w: 0.5 },
];

/** Requests that sound plausible but are outside what Neo demonstrates. */
const UNSUPPORTED = [
  { re: /\b(airtime|data bundle|recharge|top ?up)\b/, topic: "airtime and data" },
  { re: /\b(electricity|nepa|phcn|prepaid meter|dstv|gotv|startimes|cable tv)\b/, topic: "bill payments" },
  { re: /\b(loan|borrow|credit score)\b/, topic: "loans" },
  { re: /\b(send money|transfer money|transfer to|bank transfer to)\b/, topic: "money transfers" },
  { re: /\b(crypto|bitcoin|usdt|forex|bet(ting)?|sporty|bet9ja)\b/, topic: "trading or betting" },
];

/** Vague requests that map to a short list of choices instead of a guess. */
const VAGUE = [
  { re: /\borganise\b/, options: ["events", "competition", "travel"], prompt: "What would you like to organise?" },
  { re: /\b(registration|register|sign ?up|form)\b/, options: ["competition", "academy", "events", "onboarding"], prompt: "Who should register?" },
  { re: /\b(pay|paid|payment|payments|money|fees?|collect)\b/, options: ["payments", "academy", "events"], prompt: "What are the payments for?" },
  { re: /\b(business|company|enterprise|hustle|side hustle|brand|sme)\b/, options: ["sell", "payments", "onboarding"], prompt: "What would you like to do for your business?" },
  { re: /\b(buy|sell|market|order|orders)\b/, options: ["shop", "sell", "delivery"], prompt: "Are you buying or selling?" },
];

const GREETING = /^(hi+|hello+|hey+|helo|hy|yo|howdy|good (morning|afternoon|evening|day)|how far|how you dey|how body|wetin dey happen|what'?s up|sup|bawo|kedu|sannu|ndewo|neo|hi neo|hello neo|hey neo)( (neo|there|o+|boss|sir|ma))*$/;

const NUMBER_WORDS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, sixteen: 16, twenty: 20, thirty: 30, forty: 40, fifty: 50, hundred: 100 };

/** Lower-case, strip accents and punctuation, and canonicalise local expressions. */
export function normalise(input) {
  let text = String(input ?? "").slice(0, MAX_INPUT).normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  text = text.replace(/₦\s?/g, " naira ").replace(/\bngn\b/g, " naira ");
  // Keep digits joined in amounts like 4,000,000 and 4.5m before punctuation is removed.
  text = text.replace(/(\d),(?=\d{3}\b)/g, "$1").replace(/(\d)\.(\d)/g, "$1_$2");
  text = text.replace(/[^a-z0-9_\s'-]/g, " ").replace(/['-]/g, " ");
  for (const [pattern, replacement] of REWRITES) text = text.replace(pattern, replacement);
  return text.replace(/\s+/g, " ").trim();
}

function parseAmount(raw, unit) {
  const value = Number(String(raw).replace("_", "."));
  if (!Number.isFinite(value)) return undefined;
  const scale = /^(m|mil|million|milli)$/.test(unit ?? "") ? 1_000_000 : /^(k|thousand)$/.test(unit ?? "") ? 1_000 : 1;
  const amount = Math.round(value * scale);
  return amount >= 1_000 && amount <= 5_000_000_000 ? amount : undefined;
}

export function formatNaira(amount) {
  if (amount >= 1_000_000) {
    const millions = amount / 1_000_000;
    return `₦${Number.isInteger(millions) ? millions : millions.toFixed(1)}m`;
  }
  return `₦${amount.toLocaleString("en-NG")}`;
}

function countBefore(text, nouns) {
  const match = text.match(new RegExp(`\\b(\\d{1,5}|${Object.keys(NUMBER_WORDS).join("|")})\\s+(?:\\w+\\s+)?(?:${nouns})\\b`));
  if (!match) return undefined;
  const value = /^\d+$/.test(match[1]) ? Number(match[1]) : NUMBER_WORDS[match[1]];
  return value > 0 && value <= 100_000 ? value : undefined;
}

/** Pull the few details the demonstrations can echo back. */
export function extractSlots(text) {
  const slots = {};
  const place = PLACES.filter((candidate) => new RegExp(`\\b${candidate}\\b`).test(text)).sort((a, b) => b.length - a.length)[0];
  if (place) slots.place = DISPLAY_PLACE(place);
  const amount = text.match(/\b(?:naira ?)?(\d+(?:_\d+)?)\s?(m|mil|million|milli|k|thousand)?\b(?! ?(teams?|players?|students?|people|persons|guests|travell?ers?|bed|bedroom|years?|months?|weeks?|days?))/g);
  if (amount) {
    for (const candidate of amount) {
      const parts = candidate.replace("naira", "").trim().match(/^(\d+(?:_\d+)?)\s?(\w+)?$/);
      // A bare number is only a budget when it is large ("40000"); "2026" or "1234" is not.
      const explicit = candidate.includes("naira") || Boolean(parts?.[2]);
      const parsed = parts && (explicit || Number(parts[1]) >= 10_000) ? parseAmount(parts[1], parts[2]) : undefined;
      if (parsed) { slots.budget = parsed; slots.budgetLabel = formatNaira(parsed); break; }
    }
  }
  const beds = text.match(/\b(\d|one|two|three|four|five)[ -]?(bed|bedroom|bedrooms|beds)\b/);
  if (beds) slots.bedrooms = /^\d$/.test(beds[1]) ? Number(beds[1]) : NUMBER_WORDS[beds[1]];
  const teams = countBefore(text, "teams?|clubs?");
  if (teams) slots.teams = teams;
  const players = countBefore(text, "players?");
  if (players) slots.players = players;
  const students = countBefore(text, "students?|pupils?|learners?|trainees?|child");
  if (students) slots.students = students;
  const people = countBefore(text, "people|persons|guests|travell?ers?|members|attendees");
  if (people) slots.people = people;
  return slots;
}

/**
 * Route a visitor request to a capability.
 *
 * @returns {{kind: "empty"|"greeting"|"match"|"ambiguous"|"unsupported"|"none",
 *   capability?: string, district?: string, entry?: string, confidence?: "high"|"medium",
 *   options?: string[], prompt?: string, topic?: string, slots: object, matched: string[]}}
 */
export function routeIntent(input) {
  const text = normalise(input);
  const slots = extractSlots(text);
  if (!text) return { kind: String(input ?? "").trim() ? "none" : "empty", slots, matched: [] };
  const plain = text.replace(/\bplease\b/g, "").replace(/\s+/g, " ").trim();
  if (GREETING.test(plain)) return { kind: "greeting", slots, matched: [] };

  for (const rule of UNSUPPORTED) {
    if (rule.re.test(text)) return { kind: "unsupported", topic: rule.topic, slots, matched: [] };
  }

  const scores = {};
  const matched = {};
  const labels = new Set();
  for (const [capability, signals] of Object.entries(SIGNALS)) {
    for (const signal of signals) {
      if (signal.unless && signal.unless.test(text)) continue;
      const hit = text.match(signal.re);
      if (!hit) continue;
      scores[capability] = (scores[capability] ?? 0) + signal.w;
      labels.add(`${capability}:${signal.label}`);
      if (!signal.quiet) (matched[capability] ??= []).push(wholeWords(text, hit.index, hit[0].length));
    }
  }
  for (const bonus of BONUSES) {
    if (bonus.when.every((capability) => (scores[capability] ?? 0) >= 2)) {
      scores[bonus.give] += bonus.w;
    }
  }
  // Shop and sell share a district; a request that only names a product is a purchase.
  if ((scores.shop ?? 0) > 0 && (scores.sell ?? 0) > 0 && (scores.sell ?? 0) < 2) delete scores.sell;
  if ((scores.registration ?? 0) > 0 && Object.keys(scores).some((key) => key !== "registration" && scores[key] >= 3)) delete scores.registration;

  const ranked = Object.entries(scores).sort((a, b) => b[1] - a[1]);
  const [best, second] = ranked;
  const entry = entryPoint(best?.[0], text);

  // "Buy or sell" names both sides of the market; ask rather than pick one.
  if (labels.has("shop:buy") && labels.has("sell:sell")) {
    return { kind: "ambiguous", options: ["shop", "sell"], prompt: "Are you buying or selling?", slots, matched: unique([...(matched.shop ?? []), ...(matched.sell ?? [])]) };
  }

  if (best && best[1] >= 2) {
    const close = ranked.filter(([capability, score]) => capability !== best[0] && score >= 2 && best[1] - score < 1);
    if (close.length > 0) {
      const options = [best[0], ...close.map(([capability]) => capability)].slice(0, 4);
      return { kind: "ambiguous", options, prompt: "Which of these did you mean?", slots, matched: unique(options.flatMap((option) => matched[option] ?? [])) };
    }
    const capability = best[0];
    return {
      kind: "match",
      capability,
      district: CAPABILITIES[capability].district,
      entry,
      confidence: best[1] >= 3 && (!second || best[1] - second[1] >= 1.5) ? "high" : "medium",
      slots,
      matched: unique(matched[capability] ?? []),
    };
  }

  for (const rule of VAGUE) {
    if (rule.re.test(text)) return { kind: "ambiguous", options: rule.options, prompt: rule.prompt, slots, matched: [] };
  }
  return { kind: "none", slots, matched: [] };
}

function entryPoint(capability, text) {
  if (capability === "sell" && /\b(pending|new|customer) orders?\b|\bshow me my orders\b/.test(text)) return "orders";
  if (capability === "payments" && /\b(remind|outstanding|owing|owe|debtor|unpaid)/.test(text)) return "reminders";
  if (capability === "homes" && /\b(list|let out|rent out|sell)\b/.test(text) && !/\b(find|looking|search|need)\b/.test(text)) return "list";
  if (capability === "delivery" && /\b(track|where is)\b/.test(text)) return "track";
  return undefined;
}

/** Expand a pattern hit ("hous") to the whole words the visitor typed ("house"). */
function wholeWords(text, start, length) {
  let end = start + length;
  while (end < text.length && /[a-z0-9]/.test(text[end])) end += 1;
  return text.slice(start, end).replace(/_/g, ".").trim();
}

function unique(values) {
  return [...new Set(values.filter(Boolean))].slice(0, 4);
}
