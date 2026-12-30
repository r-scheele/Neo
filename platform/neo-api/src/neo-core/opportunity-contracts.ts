import { htmlToText, type PublicFeedEntry } from "./public-read";

/** Public facts about one opening. A missing field is unknown; nothing is inferred to fill it. */
export type OpportunityFacts = {
  title: string;
  employer?: string;
  requisitionId?: string;
  location?: string;
  /** ISO 3166-1 alpha-2 countries of the work location. */
  countries?: string[];
  /** Countries a remote worker may live in, only when the source says so. "*" means anywhere. */
  eligibleCountries?: string[];
  workplace?: Workplace;
  employmentType?: EmploymentType;
  salary?: Salary;
  /** A stated minimum. */
  experienceYears?: number;
  /** No current contract supplies structured skills. */
  skills?: string[];
  deadline?: string;
  publishedAt?: string;
  url?: string;
  applyUrl?: string;
  description?: string;
  /** The source says something about these fields that Neo cannot read reliably. */
  unclear?: Array<"deadline" | "experienceYears">;
};
export const WORKPLACES = ["remote", "hybrid", "on_site"] as const;
export type Workplace = (typeof WORKPLACES)[number];
export const EMPLOYMENT_TYPES = ["full_time", "part_time", "contract", "temporary", "internship"] as const;
export type EmploymentType = (typeof EMPLOYMENT_TYPES)[number];
export const SALARY_INTERVALS = ["hour", "day", "week", "month", "year"] as const;
export type Salary = { min?: number; max?: number; currency: string; interval: (typeof SALARY_INTERVALS)[number] };

export type SourceKind = "greenhouse" | "lever" | "ashby" | "feed";
export type ListingContext = { issuerName: string; authoritative: boolean; linkHosts: readonly string[] };
export type ParsedListing =
  | { externalId: string; originalUrl?: string; facts: OpportunityFacts }
  /** "unlisted" is the source saying this is not a public opening. "invalid" is a record Neo cannot read. */
  | { externalId?: string; rejected: "invalid" | "unlisted" };

/** Bump when a mapping changes, so unchanged source bodies are read again. */
export const OPPORTUNITY_CONTRACT_VERSION = "neo-opportunity-contracts-v1";
export const LEVER_PAGE_SIZE = 50;
const DESCRIPTION_CHARS = 8_000;

type JsonContract = {
  endpoint: (board: string) => string;
  records: (body: unknown) => unknown[] | undefined;
  /** How many records the source says it holds, where it says so. */
  total?: (body: unknown) => unknown;
  map: (raw: Record<string, unknown>, context: ListingContext) => ParsedListing;
};

/**
 * Official public job-board reads. Field names come from the vendor documentation read 2026-12-24:
 * docs.greenhouse.io/job-board.html, github.com/lever/postings-api and
 * developers.ashbyhq.com/docs/public-job-posting-api. None of these reads can submit an application.
 */
export const JSON_CONTRACTS: Record<Exclude<SourceKind, "feed">, JsonContract> = {
  greenhouse: {
    endpoint: (board) => `https://boards-api.greenhouse.io/v1/boards/${board}/jobs?content=true`,
    records: (body) => list(object(body)?.jobs),
    total: (body) => object(object(body)?.meta)?.total,
    map(raw, context) {
      const externalId = identifier(raw.id);
      // A prospect post has a null internal_job_id and is not an opening.
      if (raw.internal_job_id === null) return { externalId, rejected: "unlisted" };
      const location = text(object(raw.location)?.name, 300);
      // `content` is HTML with its markup entity-encoded, so it is decoded once and then read as HTML.
      const encoded = plainText(raw.content, 200_000);
      return listing(externalId, raw.absolute_url, context, {
        title: text(raw.title, 300),
        requisitionId: requisition(raw.requisition_id),
        ...readLocations([location]),
        ...readInstant("deadline", raw.application_deadline),
        publishedAt: instant(raw.first_published),
        description: encoded && plainText(encoded, DESCRIPTION_CHARS),
      });
    },
  },
  lever: {
    endpoint: (board) => `https://api.lever.co/v0/postings/${board}?mode=json`,
    records: list,
    map(raw, context) {
      const categories = object(raw.categories);
      const locations = [...new Set([text(categories?.location, 300), ...(list(categories?.allLocations) ?? []).map((item) => text(item, 300))])]
        .filter((item) => item !== undefined);
      const read = readLocations(locations);
      const country = locations.length <= 1 && !listsPlaces(locations[0]) ? countryCode(raw.country) : undefined;
      const range = object(raw.salaryRange);
      const sections = (list(raw.lists) ?? []).map((item) =>
        [text(object(item)?.text, 300), plainText(object(item)?.content, DESCRIPTION_CHARS)].filter(Boolean).join("\n"));
      return listing(identifier(raw.id), raw.hostedUrl, context, {
        title: text(raw.text, 300),
        ...read,
        countries: country ? [country] : read.countries,
        workplace: ({ "on-site": "on_site", remote: "remote", hybrid: "hybrid" } as const)[String(raw.workplaceType)],
        employmentType: employmentType(categories?.commitment),
        salary: salary(range?.min, range?.max, range?.currency, /^per-(hour|day|week|month|year)-(?:wage|salary)$/.exec(String(range?.interval))?.[1]),
        applyUrl: publicLink(raw.applyUrl, context.linkHosts),
        description: longText([text(raw.descriptionPlain, DESCRIPTION_CHARS, true), ...sections, text(raw.additionalPlain, DESCRIPTION_CHARS, true)]
          .filter(Boolean).join("\n")),
      });
    },
  },
  ashby: {
    endpoint: (board) => `https://api.ashbyhq.com/posting-api/job-board/${board}?includeCompensation=true`,
    records: (body) => list(object(body)?.jobs),
    map(raw, context) {
      // The documented record has no ID. Its job URL is the only stable identity.
      const externalId = publicLink(raw.jobUrl, context.linkHosts);
      if (raw.isListed === false) return { externalId, rejected: "unlisted" };
      if (raw.isListed !== true) return { externalId, rejected: "invalid" };
      const places = [raw, ...(list(raw.secondaryLocations) ?? []).map(object)];
      const names = places.map((place) => text(place?.location, 300));
      const countries = places.map((place, index) => {
        const address = object(place?.address);
        if (listsPlaces(names[index])) return undefined;
        return countryCode((object(address?.postalAddress) ?? address)?.addressCountry) ?? readLocations([names[index]]).countries?.[0];
      });
      const salaries = (list(object(raw.compensation)?.summaryComponents) ?? []).map(object)
        .filter((component) => component?.compensationType === "Salary");
      const pay = salaries.length === 1 ? salaries[0] : undefined;
      return listing(externalId, raw.jobUrl, context, {
        title: text(raw.title, 300),
        ...readLocations(names),
        countries: countries.every((code) => code !== undefined) ? [...new Set(countries)].sort() : undefined,
        workplace: ({ OnSite: "on_site", Remote: "remote", Hybrid: "hybrid" } as const)[String(raw.workplaceType)],
        employmentType: employmentType(raw.employmentType),
        salary: salary(pay?.minValue, pay?.maxValue, pay?.currencyCode, /^1 (HOUR|DAY|WEEK|MONTH|YEAR)$/.exec(String(pay?.interval))?.[1]?.toLowerCase()),
        publishedAt: instant(raw.publishedAt),
        applyUrl: publicLink(raw.applyUrl, context.linkHosts),
        description: text(raw.descriptionPlain, DESCRIPTION_CHARS, true),
      });
    },
  },
};

/** RSS, Atom and JSON Feed entries carry a title, a link and a summary. Everything else stays unknown. */
export function mapFeedEntry(entry: PublicFeedEntry, context: ListingContext): ParsedListing {
  return listing(text(entry.id, 500), entry.url, context, {
    title: text(entry.title, 300),
    publishedAt: instant(entry.publishedAt),
    description: text(entry.summary, DESCRIPTION_CHARS, true),
  });
}

export function mapJsonRecord(kind: Exclude<SourceKind, "feed">, raw: unknown, context: ListingContext): ParsedListing {
  const record = object(raw);
  return record ? JSON_CONTRACTS[kind].map(record, context) : { rejected: "invalid" };
}

function listing(
  externalId: string | undefined, link: unknown, context: ListingContext, facts: { [Key in keyof OpportunityFacts]: OpportunityFacts[Key] | undefined },
): ParsedListing {
  if (!externalId || !facts.title || !storable(link)) return { externalId, rejected: "invalid" };
  const url = publicLink(link, context.linkHosts);
  const experience = readExperience(facts.description);
  const unclear = [...(facts.unclear ?? []), ...(experience === "unclear" ? ["experienceYears" as const] : [])];
  const complete = {
    ...facts,
    // An aggregator's claim about the employer is not evidence, so its listings leave it unknown.
    employer: context.authoritative ? context.issuerName : undefined,
    experienceYears: experience === "unclear" ? undefined : experience,
    url, applyUrl: facts.applyUrl ?? url,
    unclear: unclear.length ? unclear : undefined,
  };
  return {
    externalId, originalUrl: text(link, 2_048),
    facts: Object.fromEntries(Object.entries(complete).filter(([, value]) => value !== undefined)) as OpportunityFacts,
  };
}

const MAX_URL_LENGTH = 2_048;
/** False for a link PostgreSQL cannot index. One such record must not fail its whole source. */
function storable(link: unknown): boolean {
  // Encoding can make a link nine times longer than the source wrote it.
  return typeof link !== "string" || (URL.parse(link)?.href ?? link).length <= MAX_URL_LENGTH;
}

function object(value: unknown) {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
function list(value: unknown) {
  return Array.isArray(value) ? value as unknown[] : undefined;
}

function text(value: unknown, maximum: number, multiline = false): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value.slice(0, maximum * 4)
    .replace(/[\u0000-\u0008\u000B-\u001F\u007F\uD800-\uDFFF]/gu, " ")
    // Direction overrides can make a title read as something else.
    .replace(/[\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, "")
    .replace(multiline ? /[^\S\n]+/g : /\s+/g, " ").trim().slice(0, maximum)
    // PostgreSQL rejects a lone surrogate in JSONB, and the cut above can leave one.
    .replace(/[\uD800-\uDFFF]/gu, "").trim();
  return cleaned || undefined;
}
const longText = (value: string) => text(value, DESCRIPTION_CHARS, true);

function plainText(value: unknown, maximum: number): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    return text(htmlToText(value, maximum), maximum, true);
  } catch {
    return undefined;
  }
}

function identifier(value: unknown): string | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) ? String(value) : text(value, 500);
}

/** "N/A", "TBD" or "0" is not an ID, and boards reuse such values for unrelated openings. */
function requisition(value: unknown): string | undefined {
  const id = text(value, 100);
  return id && id.length > 1 && /[1-9]/.test(id) ? id : undefined;
}

function instant(value: unknown): string | undefined {
  // An instant without a zone is ambiguous.
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T[\d:.]{5,15}(?:Z|[+-]\d{2}:?\d{2})$/.test(value)) return undefined;
  const at = Date.parse(value);
  // "9999-12-31" and "0001-01-01" stand for no date, and PostgreSQL cannot hold every year JavaScript can.
  return at >= Date.UTC(1970, 0) && at < Date.UTC(2200, 0) ? new Date(at).toISOString() : undefined;
}
function readInstant(field: "deadline", value: unknown): Pick<OpportunityFacts, "deadline" | "unclear"> {
  const at = instant(value);
  return at ? { [field]: at } : value === undefined || value === null || value === "" ? {} : { unclear: [field] };
}

function employmentType(value: unknown): EmploymentType | undefined {
  const name = typeof value === "string" ? value.toLowerCase().replace(/[^a-z]/g, "") : "";
  return ({
    fulltime: "full_time", parttime: "part_time", contract: "contract", contractor: "contract",
    temporary: "temporary", intern: "internship", internship: "internship",
  } as Record<string, EmploymentType>)[name];
}

function salary(min: unknown, max: unknown, currency: unknown, interval: string | undefined): Salary | undefined {
  const amount = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
  const low = amount(min);
  const high = amount(max);
  if ((low === undefined && high === undefined) || (low !== undefined && high !== undefined && low > high)
    || typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency) || !interval) return undefined;
  return {
    ...(low === undefined ? {} : { min: low }), ...(high === undefined ? {} : { max: high }),
    currency, interval: interval as Salary["interval"],
  };
}

const TRACKING = /^(?:utm_.*|gclid|fbclid|msclkid|mc_cid|mc_eid|gh_src|lever-source.*|lever-origin)$/i;

/** An approved HTTPS link with tracking removed and every other query value kept. */
export function publicLink(value: unknown, hosts: readonly string[]): string | undefined {
  if (typeof value !== "string" || value.length > MAX_URL_LENGTH) return undefined;
  const url = URL.parse(value.trim());
  if (!url || url.protocol !== "https:" || url.username || url.password || url.port || !hosts.includes(url.hostname)) return undefined;
  // "#section-2" is a position on a page. "#/job/1" is a page of its own in a hash-routed site.
  if (!/[/=]/.test(url.hash) || /^#(?:utm_|:~:)/i.test(url.hash)) url.hash = "";
  if (url.search) {
    for (const name of new Set(url.searchParams.keys())) if (TRACKING.test(name)) url.searchParams.delete(name);
    url.searchParams.sort();
  }
  if (url.pathname !== "/") url.pathname = url.pathname.replace(/\/+$/, "") || "/";
  return url.href.length <= MAX_URL_LENGTH ? url.href : undefined;
}

/**
 * Whether a canonical link names one opening: a UUID, a long number, or a plain number directly after a word such
 * as "jobs". Any other address may be a page that lists many openings, so it must not merge two of them.
 */
export function identifiesOpening(link: string): boolean {
  const url = new URL(link);
  const jobs = /^(?:jobs?|vacanc(?:y|ies)|positions?|postings?|openings?|requisitions?)$/i;
  const long = (value: string) => /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}/i.test(value)
    || /\d{4}/.test(value.replace(/%[0-9A-F]{2}/gi, " ").replace(/(?<!\d)20\d{2}(?!\d)/g, " "));
  const [parent = "", last = ""] = url.pathname.split("/").slice(-2);
  const [routeParent = "", route = ""] = url.hash.split("/").slice(-2);
  return (long(last) && !/^(?:departments?|locations?|categor(?:y|ies)|teams?|offices?|pages?|search)$/i.test(parent))
    || (jobs.test(parent) && /^\d+$/.test(last)) || (jobs.test(routeParent) && (long(route) || /^\d+$/.test(route)))
    || [...url.searchParams].some(([name, value]) => /^(?:gh_jid|jid|(?:job|vacancy|position|posting|opening|requisition)[_-]?(?:id|no|number|code))$/i.test(name)
      && (long(value) || /^\d+$/.test(value)));
}

const COUNTRY_CODES = new Set<string>();
const COUNTRY_NAMES = new Map<string, string>([
  ["us", "US"], ["usa", "US"], ["u.s.", "US"], ["u.s.a.", "US"], ["united states of america", "US"], ["uk", "GB"], ["u.k.", "GB"], ["great britain", "GB"],
]);
{
  const names = new Intl.DisplayNames(["en"], { type: "region", fallback: "none" });
  const letters = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"];
  for (const code of letters.flatMap((first) => letters.map((second) => first + second))) {
    const name = names.of(code);
    // Skip retired codes, regions that are not one country and test codes.
    if (!name || Intl.getCanonicalLocales(`und-${code}`)[0] !== `und-${code}` || ["EU", "EZ", "UN", "QO", "XA", "XB", "ZZ"].includes(code)) continue;
    COUNTRY_CODES.add(code);
    // "Atlanta, Georgia" is not in the country.
    if (name !== "Georgia") for (const spelling of [name, name.replace(" & ", " and ")]) COUNTRY_NAMES.set(spelling.toLowerCase(), code);
  }
}
export const isCountryCode = (value: unknown): boolean => typeof value === "string" && COUNTRY_CODES.has(value);

function countryCode(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const name = value.trim();
  return isCountryCode(name) ? name : COUNTRY_NAMES.get(name.toLowerCase().replace(/^the /, ""));
}

const namedCountry = (value: string) => COUNTRY_NAMES.get(value.trim().toLowerCase().replace(/^the /, ""));
/** States and provinces, for lines such as "Austin, Texas, United States". A country without a list here is still read from "Berlin, Germany". */
const REGIONS: Record<string, ReadonlySet<string>> = Object.fromEntries(Object.entries({
  US: "Alabama|Alaska|Arizona|Arkansas|California|Colorado|Connecticut|Delaware|District of Columbia|Florida|Georgia|Hawaii|Idaho|Illinois|Indiana|Iowa|Kansas|Kentucky|Louisiana|Maine|Maryland|Massachusetts|Michigan|Minnesota|Mississippi|Missouri|Montana|Nebraska|Nevada|New Hampshire|New Jersey|New Mexico|New York|North Carolina|North Dakota|Ohio|Oklahoma|Oregon|Pennsylvania|Rhode Island|South Carolina|South Dakota|Tennessee|Texas|Utah|Vermont|Virginia|Washington|West Virginia|Wisconsin|Wyoming",
  CA: "Alberta|British Columbia|Manitoba|New Brunswick|Newfoundland and Labrador|Northwest Territories|Nova Scotia|Nunavut|Ontario|Prince Edward Island|Quebec|Québec|Saskatchewan|Yukon",
  GB: "England|Scotland|Wales|Northern Ireland",
  NG: "Abia|Adamawa|Akwa Ibom|Anambra|Bauchi|Bayelsa|Benue|Borno|Cross River|Delta|Ebonyi|Edo|Ekiti|Enugu|FCT|Federal Capital Territory|Gombe|Imo|Jigawa|Kaduna|Kano|Katsina|Kebbi|Kogi|Kwara|Lagos|Nasarawa|Niger|Ogun|Ondo|Osun|Oyo|Plateau|Rivers|Sokoto|Taraba|Yobe|Zamfara",
}).map(([country, names]) => [country, new Set(names.toLowerCase().split("|"))]));
const locationParts = (value: string | undefined) => (value ?? "").split(/[,;|•·()]|\s[-–—/]\s/).map((part) => part.trim()).filter(Boolean);
/** The place of the region in "city, region, country", or -1. "Niger, Nigeria" has no city, so it may be two countries. */
function regionIndex(parts: readonly string[]): number {
  const index = parts.length - 2;
  const country = namedCountry(parts.at(-1) ?? "");
  return country && index > 0 && REGIONS[country]?.has(parts[index]!.toLowerCase()) ? index : -1;
}
/** True when a location text plainly lists more than one place. Then even a country the source supplies may describe only one of them. */
function listsPlaces(value: string | undefined): boolean {
  const parts = locationParts(value);
  const region = regionIndex(parts);
  const others = parts.filter((_, index) => index !== region);
  return new Set(others.map(namedCountry).filter(Boolean)).size > 1 || others.some((part) => !namedCountry(part) && /\b(?:and|or|to)\b|[&/+]/i.test(part));
}
/** True when the text lists, or may list, more than one place, so the text alone names no single country. */
function severalPlaces(value: string | undefined): boolean {
  const parts = locationParts(value);
  const region = regionIndex(parts);
  // "Lagos, London, UK" may be two towns, and so may "Lagos, New York, United States". "Austin, TX, US" and "Ikeja, Lagos State, Nigeria" are one.
  const towns = new Set(parts.filter((part, index) => index !== region && !namedCountry(part)
    && !/^[A-Z]{2,3}$/.test(part) && !/^(?:.*\b(?:state|province|region|county)|(?:fully )?remote(?: only)?|hybrid|on-?site)$/i.test(part)).map((part) => part.toLowerCase()));
  const country = namedCountry(parts.at(-1) ?? "");
  const abroad = region >= 0 && [...towns].some((town) => Object.entries(REGIONS).some(([code, names]) => code !== country && names.has(town)));
  return listsPlaces(value) || towns.size > 1 || abroad;
}

/** Reads only what a location line states outright. A place Neo cannot name leaves every country unknown. */
export function readLocations(values: ReadonlyArray<string | undefined>): Pick<OpportunityFacts, "location" | "workplace" | "countries" | "eligibleCountries"> {
  const known = values.filter((value) => value !== undefined);
  if (!known.length) return {};
  const location = known.join("; ").slice(0, 300);
  const remote = /\bremote\b/i.test(location);
  const hybrid = /\bhybrid\b/i.test(location);
  const certain = known.length === 1 && !/\b(?:or|not|non)\b|\/|;|\|/i.test(location);
  const workplace: Workplace | undefined = certain && remote !== hybrid ? (remote ? "remote" : "hybrid") : undefined;
  const places = known.flatMap((value) => value.split(/[;|•]|\s\/\s|\bor\b/i)).map((place) =>
    place.replace(/\b(?:fully|remote|hybrid)\b/gi, " ").replace(/[()[\]]/g, " ").replace(/\s+/g, " ").replace(/^[\s,:–—-]+|[\s,:–—-]+$/g, ""));
  const only = workplace === "remote" ? /^(.+?) only$/i.exec(places[0]!)?.[1] : undefined;
  const eligible = workplace !== "remote" ? undefined
    : /^(?:anywhere|worldwide|global|globally|anywhere in the world)$/i.test(places[0]!) ? "*" : countryCode(only);
  const countries = places.map((place) => {
    const name = place.replace(/ only$/i, "");
    if (severalPlaces(name)) return undefined;
    // A bare two-letter part such as "San Francisco, CA" is as likely to be a state as a country.
    const part = name.split(/,| - | – /).at(-1)!.trim();
    if (isCountryCode(part) && part !== "US") return undefined;
    return namedCountry(part);
  });
  return {
    location,
    ...(workplace ? { workplace } : {}),
    ...(countries.every((code) => code !== undefined) ? { countries: [...new Set(countries)].sort() } : {}),
    ...(eligible ? { eligibleCountries: [eligible] } : {}),
  };
}

const YEARS = String.raw`(?:minimum(?: of)?|at least)\s+(\d{1,2})\s*\+?\s*years?\b['’]?\s+(?:of\s+)?(?:(?!(?:and|or|with|in|old|age)\b)[\w/&+#.-]+\s+){0,5}experience\b`;
const DETAIL = String.raw`(?:\s+(?:in|with|as|using|working|within|of|on|at)\b(?:(?!\b(?:would|will|could|can|may|might|helps?|is|are|was|were|be|for|if|when|years?)\b).)*)?`;
/** The only wordings that state a requirement of the applicant by themselves. */
const REQUIRED = [
  new RegExp(String.raw`^(?:(?:you|applicants?|candidates?)\s+(?:must\s+(?:have|possess)|(?:will\s+)?need(?:\s+to\s+have)?)|must\s+(?:have|possess)|(?:requirements?|required)\s*:)\s+(?:a\s+)?${YEARS}${DETAIL}$`, "i"),
  new RegExp(String.raw`^(?:a\s+)?${YEARS}${DETAIL}\s+(?:(?:is|are)\s+)?(?:required|essential|mandatory)$`, "i"),
];
const LISTED = new RegExp(String.raw`^(?:a\s+)?${YEARS}${DETAIL}$`, "i");
const REQUIREMENTS_HEADING = /^(?:(?:minimum|basic|key|job|essential)\s+)?(?:requirements?|qualifications?|must[- ]haves?)\s*:?$/i;
const PREFERENCE = /\b(?:prefer\w*|nice[- ]to[- ]have|good[- ]to[- ]have|ideal\w*|bonus|a plus|desir\w+|advantage\w*)\b/i;
/** Anywhere in a description, these offer another way in. */
const ALTERNATIVE = /\b(?:equivalent\w*|in lieu|substitut\w*|waive\w*|alternatively|optional\w*|not required)\b/i;
/** Beside a minimum, these make it a wish. */
const MILD = /\b(?:helpful|useful|beneficial|welcomed?|instead)\b/i;
/** The employer's own years, said and nothing more: "Our team has 20 years of experience". */
const EMPLOYER_YEARS = /^(?:we|our (?:team|company|firm|founders?|staff)) (?:have|has|brings?) (?:over |more than )?\d{1,2}\s*\+?\s*years?['’]? (?:of )?(?:[\w-]+ ){0,2}experience$/i;

/**
 * The one minimum a description clearly requires. A customer is rejected on it, so any other mention of years of
 * experience is "unclear" and becomes a question.
 */
export function readExperience(description: string | undefined): number | "unclear" | undefined {
  const required = new Set<number>();
  let unclear = false;
  const lines = (description ?? "").split("\n").map((line) => line.replace(/^[\s*•·–-]+/, "").trim()).filter(Boolean);
  const softened = PREFERENCE.test(description ?? "") || ALTERNATIVE.test(description ?? "");
  for (const [index, line] of lines.entries()) {
    const next = lines[index + 1] ?? "";
    const doubtful = softened || MILD.test(line) || MILD.test(next) || /^(?:or|and\/or)\b/i.test(next);
    for (const part of line.split(/[;•]|\.\s/)) {
      // An age limit is not experience.
      const sentence = part.replace(/\b\d{1,2}\s*\+?\s*years?\s+(?:old|of age)\b/gi, " ").replace(/\baged?\s+\d{1,2}\s*\+?(?:\s*years?)?\b/gi, " ")
        .replace(/\s+/g, " ").replace(/[\s.!]+$/, "").trim();
      if (!/\bexperience\b/i.test(sentence) || !/\b\d{1,2}\s*\+?\s*years?\b/i.test(sentence) || EMPLOYER_YEARS.test(sentence)) continue;
      const stated = [...REQUIRED, ...(REQUIREMENTS_HEADING.test(lines[index - 1] ?? "") ? [LISTED] : [])].map((form) => form.exec(sentence)).find(Boolean);
      if (stated && !doubtful && !/\b(?:or|not?|never|without|unless|cannot|we|our|us)\b|n['’]t\b/i.test(sentence)) required.add(Number(stated[1]));
      else unclear = true;
    }
  }
  if (unclear || required.size > 1) return "unclear";
  return [...required][0];
}

/** A comparison key for names and titles. It never decides a merge. */
export function nameKey(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/ (?:ltd|limited|inc|llc|plc|gmbh)(?= |$)/g, "").trim();
}
