import { readFileSync } from "node:fs";
import dns from "node:dns/promises";
import { once } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import tls from "node:tls";

import { adminSessionCookie, createAdminAuthChallenge, verifyAdminAuthChallenge } from "../../src/commerce/admin-auth";
import { createUser } from "../../src/commerce/commerce";
import type { OpportunityFacts } from "../../src/neo-core/opportunity-contracts";
import type { OpportunityPreferences, Verdict } from "../../src/neo-core/opportunity-matching";
import type { AppDatabase } from "../../src/shared/db";

// Synthetic employers and people. The response shapes follow the vendor documentation read 2026-12-24.
const certificate = (name: string) => readFileSync(new URL(`../../test/fixtures/guarded-https/${name}.pem`, import.meta.url));

/**
 * Answers every outbound HTTPS read from a local TLS server. The real reader, guard and official
 * addresses are used; no request leaves the machine.
 */
export async function startFixtureServer(respond: (request: IncomingMessage, response: ServerResponse) => void) {
  const requests: string[] = [];
  const cert = certificate("synthetic-cert");
  const server = https.createServer({ cert, key: certificate("synthetic-key") }, (request, response) => {
    requests.push(`https://${request.headers.host}${request.url}`);
    respond(request, response);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const original = { lookup: dns.lookup, connect: tls.connect };
  dns.lookup = (async () => [{ address: "93.184.216.34", family: 4 }]) as unknown as typeof dns.lookup;
  tls.connect = ((options: tls.ConnectionOptions) => original.connect({
    ...options, host: "127.0.0.1", port, ca: cert, servername: "image.neo.test", lookup: undefined,
  })) as typeof tls.connect;
  return {
    requests,
    async close() {
      dns.lookup = original.lookup;
      tls.connect = original.connect;
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

export function sendJson(response: ServerResponse, body: unknown, headers: Record<string, string> = {}) {
  response.writeHead(200, { "content-type": "application/json; charset=utf-8", ...headers });
  response.end(JSON.stringify(body));
}

export async function syntheticOperator(db: AppDatabase, phoneNumber = "+2348050000523") {
  const user = await createUser(db, { phoneNumber, roles: ["super_admin"] });
  const session = await verifyAdminAuthChallenge(db, (await createAdminAuthChallenge(db, user.phoneNumber)).token);
  const secret = "synthetic-opportunity-operator-secret";
  return { cookie: adminSessionCookie(session, secret).split(";")[0], secret };
}

export function greenhouseJob(id: number, overrides: Record<string, unknown> = {}) {
  return {
    id, internal_job_id: id + 1_000, title: "Backend Engineer", updated_at: "2026-12-01T10:55:28-05:00", requisition_id: `REQ-${id}`,
    location: { name: "Lagos, Nigeria" }, absolute_url: `https://boards.greenhouse.io/acme/jobs/${id}?gh_src=synthetic`, language: "en", metadata: null,
    content: "&lt;p&gt;Build &lt;strong&gt;TypeScript&lt;/strong&gt; services.&lt;/p&gt;&lt;p&gt;You need at least 3 years of experience&lt;/p&gt;",
    departments: [], offices: [], ...overrides,
  };
}
export const greenhouseBoard = (jobs: unknown[]) => ({ jobs, meta: { total: jobs.length } });

export function leverPosting(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id, text: "Product Designer", categories: { location: "Nairobi, Kenya", commitment: "Full-time", team: "Design", department: "Product", allLocations: ["Nairobi, Kenya"] },
    country: "KE", descriptionPlain: "Design useful products.", lists: [{ text: "Requirements", content: "<li>Minimum of 4 years experience in design</li>" }],
    additionalPlain: "", hostedUrl: `https://jobs.lever.co/globex/${id}`, applyUrl: `https://jobs.lever.co/globex/${id}/apply`, workplaceType: "hybrid",
    salaryRange: { currency: "USD", interval: "per-year-salary", min: 40_000, max: 60_000 }, ...overrides,
  };
}

export function ashbyJob(slug: string, overrides: Record<string, unknown> = {}) {
  return {
    title: "Data Analyst", location: "Remote", secondaryLocations: [], department: "Data", team: "Insights", isListed: true, isRemote: true, workplaceType: "Remote",
    descriptionHtml: "<p>Analyse data.</p>", descriptionPlain: "Analyse data.", publishedAt: "2026-12-10T09:00:00.000+00:00", employmentType: "FullTime",
    address: { postalAddress: { addressLocality: "Accra", addressRegion: "Greater Accra", addressCountry: "Ghana" } },
    jobUrl: `https://jobs.ashbyhq.com/initech/${slug}`, applyUrl: `https://jobs.ashbyhq.com/initech/${slug}/application`,
    compensation: {
      compensationTierSummary: "$30K – $45K", compensationTiers: [],
      summaryComponents: [
        { compensationType: "Salary", interval: "1 YEAR", currencyCode: "USD", minValue: 30_000, maxValue: 45_000 },
        { compensationType: "EquityPercentage", interval: "NONE", currencyCode: null, minValue: 0.5, maxValue: 1.75 },
      ],
    }, ...overrides,
  };
}

export function rssFeed(items: Array<{ id: string; title: string; link: string; summary?: string }>) {
  return `<?xml version="1.0"?><rss version="2.0"><channel><title>Synthetic jobs</title><link>https://feeds.neo.test/</link>${items.map((item) =>
    `<item><guid>${item.id}</guid><title>${item.title}</title><link>${item.link}</link><description>${item.summary ?? ""}</description><pubDate>Mon, 14 Dec 2026 09:00:00 GMT</pubDate></item>`).join("")}</channel></rss>`;
}

/** Labelled by hand from the stated facts. `suitable` marks an opening a person would want kept. */
export type LabelledMatch = { name: string; facts: Partial<OpportunityFacts>;
  /** Text as a source states it, read by the location and experience readers over `facts`. */
  stated?: { location?: string; description?: string }; preferences?: OpportunityPreferences; verdict: Verdict; reasons: string[]; suitable: boolean };
export const LABELLED_NOW = Date.parse("2026-12-24T12:00:00.000Z");
export const LABELLED_PREFERENCES: OpportunityPreferences = {
  roles: ["software engineer"], countries: ["NG"], places: ["Lagos"], workplaces: ["remote", "hybrid", "on_site"], employmentTypes: ["full_time", "contract"],
  experienceYears: 4, excludedEmployers: ["Umbrella Ltd"],
};
const base: Partial<OpportunityFacts> = {
  title: "Software Engineer", employer: "Acme", location: "Lagos, Nigeria", countries: ["NG"], workplace: "on_site", employmentType: "full_time",
};
export const LABELLED_MATCHES: readonly LabelledMatch[] = [
  { name: "on-site role in the customer's town", facts: base, verdict: "eligible", reasons: [], suitable: true },
  { name: "remote role open to anyone", facts: { ...base, location: "Remote - Worldwide", countries: undefined, eligibleCountries: ["*"], workplace: "remote" }, verdict: "eligible", reasons: [], suitable: true },
  { name: "remote role open to Nigeria", facts: { ...base, location: "Remote (Nigeria only)", eligibleCountries: ["NG"], workplace: "remote" }, verdict: "eligible", reasons: [], suitable: true },
  { name: "remote role that states no country rule", facts: { ...base, location: "Remote", countries: undefined, workplace: "remote" }, verdict: "uncertain", reasons: ["country_unknown"], suitable: true },
  { name: "remote role based abroad without a stated restriction", facts: { ...base, location: "Remote, Germany", countries: ["DE"], workplace: "remote" }, verdict: "uncertain", reasons: ["country_unknown"], suitable: true },
  { name: "remote role limited to the United States", facts: { ...base, location: "Remote (US only)", countries: ["US"], eligibleCountries: ["US"], workplace: "remote" }, verdict: "ineligible", reasons: ["eligible_countries"], suitable: false },
  { name: "on-site role abroad", facts: { ...base, location: "Berlin, Germany", countries: ["DE"] }, verdict: "ineligible", reasons: ["country", "place_unknown"], suitable: false },
  { name: "suburb of the customer's town", facts: { ...base, location: "Ikeja, Nigeria" }, verdict: "uncertain", reasons: ["place_unknown"], suitable: true },
  { name: "location the reader cannot place", facts: { ...base, location: "Lagos HQ", countries: undefined }, verdict: "uncertain", reasons: ["country_unknown"], suitable: true },
  { name: "workplace not stated", facts: { ...base, workplace: undefined }, verdict: "uncertain", reasons: ["workplace_unknown"], suitable: true },
  { name: "employment type not stated", facts: { ...base, employmentType: undefined }, verdict: "uncertain", reasons: ["employment_type_unknown"], suitable: true },
  { name: "internship", facts: { ...base, employmentType: "internship" }, verdict: "ineligible", reasons: ["employment_type"], suitable: false },
  { name: "experience within reach", facts: { ...base, experienceYears: 4 }, verdict: "eligible", reasons: [], suitable: true },
  { name: "experience above the customer's", facts: { ...base, experienceYears: 8 }, verdict: "ineligible", reasons: ["experience"], suitable: false },
  { name: "experience described loosely", facts: { ...base, unclear: ["experienceYears"] }, verdict: "uncertain", reasons: ["experience_unknown"], suitable: true },
  { name: "experience required but not given by the customer", facts: { ...base, experienceYears: 2 }, preferences: { countries: ["NG"] }, verdict: "uncertain", reasons: ["experience_unknown"], suitable: true },
  { name: "salary above the minimum after converting months", facts: { ...base, salary: { min: 6_000_000, max: 9_000_000, currency: "NGN", interval: "year" } },
    preferences: { minimumSalary: { amount: 600_000, currency: "NGN", interval: "month" } }, verdict: "eligible", reasons: [], suitable: true },
  { name: "salary below the minimum", facts: { ...base, salary: { max: 200_000, currency: "NGN", interval: "month" } },
    preferences: { minimumSalary: { amount: 600_000, currency: "NGN", interval: "month" } }, verdict: "ineligible", reasons: ["salary"], suitable: false },
  { name: "salary not disclosed", facts: base, preferences: { minimumSalary: { amount: 600_000, currency: "NGN", interval: "month" } }, verdict: "uncertain", reasons: ["salary_unknown"], suitable: true },
  { name: "salary in another currency", facts: { ...base, salary: { max: 40_000, currency: "USD", interval: "year" } },
    preferences: { minimumSalary: { amount: 600_000, currency: "NGN", interval: "month" } }, verdict: "uncertain", reasons: ["salary_unknown"], suitable: true },
  { name: "salary range that starts below the minimum with no top", facts: { ...base, salary: { min: 500_000, currency: "NGN", interval: "month" } },
    preferences: { minimumSalary: { amount: 600_000, currency: "NGN", interval: "month" } }, verdict: "uncertain", reasons: ["salary_unknown"], suitable: true },
  { name: "deadline ahead", facts: { ...base, deadline: "2026-12-31T23:59:00.000Z" }, verdict: "eligible", reasons: [], suitable: true },
  { name: "deadline passed", facts: { ...base, deadline: "2026-12-24T11:59:00.000Z" }, verdict: "ineligible", reasons: ["deadline"], suitable: false },
  { name: "deadline without a time zone", facts: { ...base, unclear: ["deadline"] }, verdict: "uncertain", reasons: ["deadline_unknown"], suitable: true },
  { name: "employer the customer excluded", facts: { ...base, employer: "UMBRELLA Limited" }, verdict: "ineligible", reasons: ["excluded_employer"], suitable: false },
  { name: "employer not known", facts: { ...base, employer: undefined }, verdict: "uncertain", reasons: ["excluded_employer_unknown"], suitable: true },
  { name: "different words for the same work", facts: { ...base, title: "Backend Developer" }, verdict: "eligible", reasons: [], suitable: true },
  { name: "age limit beside experience", facts: base, stated: { description: "Applicants must be at least 18 years old with customer service experience" }, verdict: "eligible", reasons: [], suitable: true },
  { name: "experience said not to be required", facts: base, stated: { description: "Minimum of 6 years experience is not required" }, verdict: "uncertain", reasons: ["experience_unknown"], suitable: true },
  { name: "experience under a preferred heading", facts: base, stated: { description: "Preferred qualifications\nAt least 6 years of experience with Go" }, verdict: "uncertain", reasons: ["experience_unknown"], suitable: true },
  { name: "experience or a degree", facts: base, stated: { description: "Requirements\nAt least 6 years of experience\nor a relevant degree" }, verdict: "uncertain", reasons: ["experience_unknown"], suitable: true },
  { name: "the company's own experience", facts: base, stated: { description: "Acme brings at least 20 years of experience to its clients." }, verdict: "uncertain", reasons: ["experience_unknown"], suitable: true },
  { name: "experience clearly required", facts: base, stated: { description: "Requirements\nAt least 6 years of experience with Go" }, verdict: "ineligible", reasons: ["experience"], suitable: false },
  { name: "two towns in one line", facts: { ...base, workplace: "hybrid" }, stated: { location: "Hybrid - Lagos, London, UK" }, verdict: "uncertain", reasons: ["country_unknown"], suitable: true },
  { name: "several countries in one line", facts: base, stated: { location: "Lagos, Nigeria, Kenya" }, verdict: "uncertain", reasons: ["country_unknown"], suitable: true },
  { name: "two towns joined by a word", facts: base, stated: { location: "Lagos, Nigeria and London, UK" }, verdict: "uncertain", reasons: ["country_unknown"], suitable: true },
  { name: "customer without preferences", facts: { ...base, location: "Berlin, Germany", countries: ["DE"] }, preferences: {}, verdict: "eligible", reasons: [], suitable: true },
];
