import type { AppDatabase } from "../shared/db";
import {
  EMPLOYMENT_TYPES, isCountryCode, nameKey, SALARY_INTERVALS, WORKPLACES,
  type EmploymentType, type OpportunityFacts, type Salary, type Workplace,
} from "./opportunity-contracts";
import { NeoOpportunityError } from "./opportunity-discovery";

/** What one participant confirmed. A missing field is no constraint, except where an opening asks for it. */
export type OpportunityPreferences = {
  /** Words for the work wanted. They rank openings and never exclude one. */
  roles?: string[];
  /** Countries the participant may live and work in. */
  countries?: string[];
  /** Towns or regions wanted for on-site and hybrid work. */
  places?: string[];
  workplaces?: Workplace[];
  employmentTypes?: EmploymentType[];
  minimumSalary?: { amount: number; currency: string; interval: Salary["interval"] };
  experienceYears?: number;
  excludedEmployers?: string[];
};
export type Verdict = "eligible" | "ineligible" | "uncertain";
export type Assessment = {
  verdict: Verdict;
  reasons: Array<{ code: string; outcome: "ineligible" | "uncertain" }>;
  /** Requirements the listing leaves out. They do not change the verdict. */
  unstated: string[];
};
type Candidate = {
  facts: OpportunityFacts;
  conflicts?: readonly string[];
  /** Null when no source confirms the opening is still listed. */
  freshUntil: number | null;
  mark?: "applied" | "dismissed" | null;
  appliedToSimilar?: boolean;
};

/** Stage one. Only a stated fact can reject an opening; missing or conflicting facts make it uncertain. */
export function assessOpportunity(candidate: Candidate, preferences: OpportunityPreferences, now: number): Assessment {
  const { facts, conflicts = [] } = candidate;
  const reasons: Assessment["reasons"] = [];
  const check = (code: string, passes: boolean | undefined, field?: string) => {
    if (field && conflicts.includes(field)) reasons.push({ code: `${code}_conflicting`, outcome: "uncertain" });
    else if (passes === undefined) reasons.push({ code: `${code}_unknown`, outcome: "uncertain" });
    else if (!passes) reasons.push({ code, outcome: "ineligible" });
  };
  const deadline = facts.deadline && Date.parse(facts.deadline);

  if (candidate.mark) check(candidate.mark, false);
  if (candidate.appliedToSimilar) check("already_applied", undefined);
  if (candidate.freshUntil === null || candidate.freshUntil <= now) check("availability", undefined);
  if (deadline || facts.unclear?.includes("deadline")) check("deadline", deadline ? deadline > now : undefined, "deadline");
  if (preferences.excludedEmployers?.length) {
    const employer = facts.employer && nameKey(facts.employer);
    check("excluded_employer", employer ? !preferences.excludedEmployers.some((name) => nameKey(name) === employer) : undefined);
  }
  if (preferences.workplaces?.length) check("workplace", facts.workplace && preferences.workplaces.includes(facts.workplace), "workplace");
  if (preferences.employmentTypes?.length) {
    check("employment_type", facts.employmentType && preferences.employmentTypes.includes(facts.employmentType), "employmentType");
  }
  const wanted = preferences.countries;
  if (facts.eligibleCountries && !facts.eligibleCountries.includes("*")) {
    check("eligible_countries", wanted?.length ? facts.eligibleCountries.some((code) => wanted.includes(code)) : undefined, "eligibleCountries");
  } else if (wanted?.length && !facts.eligibleCountries) {
    const here = facts.countries?.some((code) => wanted.includes(code));
    // A remote job's stated place says nothing about who else may do it. Nor does a place without a known workplace.
    const elsewhere = !conflicts.includes("workplace") && (facts.workplace === "on_site" || facts.workplace === "hybrid") ? false : undefined;
    check("country", facts.countries ? here || elsewhere : undefined, "countries");
  }
  if (preferences.places?.length && facts.workplace !== "remote") {
    // Place names have no reliable distance here, so a different name is a question and not a rejection.
    if (!namesPlace(facts.location, preferences.places)) check("place", undefined);
  }
  if (preferences.minimumSalary) check("salary", meetsSalary(facts.salary, preferences.minimumSalary), "salary");
  if (facts.unclear?.includes("experienceYears")) check("experience", undefined);
  else if (facts.experienceYears !== undefined) {
    check("experience", preferences.experienceYears === undefined ? undefined : preferences.experienceYears >= facts.experienceYears, "experienceYears");
  }

  return {
    verdict: reasons.some(({ outcome }) => outcome === "ineligible") ? "ineligible" : reasons.length ? "uncertain" : "eligible",
    reasons,
    unstated: (["deadline", "experienceYears", "salary"] as const).filter((field) => facts[field] === undefined && !facts.unclear?.includes(field as "deadline")),
  };
}

function namesPlace(location: string | undefined, places: readonly string[]): boolean {
  const words = ` ${nameKey(location ?? "")} `;
  return places.some((place) => words.includes(` ${nameKey(place)} `));
}

/** The wanted minimum for each pay interval it converts to. */
function salaryFloors({ amount, interval }: NonNullable<OpportunityPreferences["minimumSalary"]>): Partial<Record<Salary["interval"], number>> {
  // A year is exactly twelve months. Hours, days and weeks depend on a contract Neo has not seen.
  return interval === "month" ? { month: amount, year: amount * 12 } : interval === "year" ? { month: amount / 12, year: amount } : { [interval]: amount };
}
function meetsSalary(offered: Salary | undefined, wanted: NonNullable<OpportunityPreferences["minimumSalary"]>): boolean | undefined {
  const floor = offered && offered.currency === wanted.currency ? salaryFloors(wanted)[offered.interval] : undefined;
  if (!offered || floor === undefined) return undefined;
  if (offered.max !== undefined) return offered.max >= floor;
  return offered.min! >= floor || undefined;
}

export function parsePreferences(input: unknown): OpportunityPreferences {
  const refuse = (): never => { throw new NeoOpportunityError("invalid_input", "The job preferences are invalid."); };
  if (!input || typeof input !== "object" || Array.isArray(input)) return refuse();
  const words = (value: unknown) => typeof value === "string" && value.length <= 100
    && !/[\u0000-\u001F\u007F\uD800-\uDFFF]/u.test(value) && nameKey(value) !== "";
  const each = (valid: (value: unknown) => boolean) => (value: unknown) => Array.isArray(value) && value.length <= 20 && value.every(valid);
  const rules: Record<keyof OpportunityPreferences, (value: unknown) => boolean> = {
    roles: each(words), places: each(words), excludedEmployers: each(words), countries: each(isCountryCode),
    workplaces: each((value) => (WORKPLACES as readonly unknown[]).includes(value)),
    employmentTypes: each((value) => (EMPLOYMENT_TYPES as readonly unknown[]).includes(value)),
    experienceYears: (value) => typeof value === "number" && value >= 0 && value <= 60,
    minimumSalary(value) {
      const { amount, currency, interval, ...rest } = (value ?? {}) as Record<string, unknown>;
      return typeof amount === "number" && Number.isFinite(amount) && amount > 0 && /^[A-Z]{3}$/.test(String(currency))
        && (SALARY_INTERVALS as readonly unknown[]).includes(interval) && !Object.keys(rest).length;
    },
  };
  for (const [key, value] of Object.entries(input)) {
    if (!Object.hasOwn(rules, key) || !rules[key as keyof OpportunityPreferences](value)) refuse();
  }
  return input as OpportunityPreferences;
}

// The caller resolves the participant on the server. An erased or erasing participant has no job data.
const AVAILABLE = `participant.id = $1 AND participant.identity_state = 'active' AND NOT EXISTS (
  SELECT 1 FROM privacy_requests request WHERE request.user_id = participant.id AND request.request_type = 'deletion' AND request.status <> 'rejected')`;

/** Erasure updates the locked row, so inside a transaction it cannot finish between this check and the caller's write. */
export async function lockAvailableParticipant(tx: AppDatabase, participantId: string): Promise<boolean> {
  await tx.queryOne("SELECT id FROM users WHERE id = $1 FOR NO KEY UPDATE", [participantId]);
  return Boolean(await tx.queryOne(`SELECT 1 FROM users participant WHERE ${AVAILABLE}`, [participantId]));
}

async function changeParticipant(db: AppDatabase, participantId: string, sql: string, params: unknown[]) {
  await db.transaction(async (tx) => {
    if (!await lockAvailableParticipant(tx, participantId)) {
      throw new NeoOpportunityError("unavailable", "Job preferences are unavailable.");
    }
    await tx.execute(sql, [participantId, ...params]);
  });
}

/** Replaces the participant's confirmed preferences. Null deletes them. */
export async function savePreferences(db: AppDatabase, participantId: string, input: unknown, now = Date.now()): Promise<void> {
  if (input === null) return await changeParticipant(db, participantId, "DELETE FROM neo_opportunity_preferences WHERE participant_id = $1", []);
  await changeParticipant(db, participantId, `INSERT INTO neo_opportunity_preferences (participant_id, preferences, confirmed_at) VALUES ($1, $2::jsonb, $3)
    ON CONFLICT (participant_id) DO UPDATE SET preferences = EXCLUDED.preferences, confirmed_at = EXCLUDED.confirmed_at`,
  [JSON.stringify(parsePreferences(input)), new Date(now).toISOString()]);
}

export async function markOpportunity(db: AppDatabase, participantId: string, opportunityId: string, mark: "applied" | "dismissed", now = Date.now()): Promise<void> {
  if (!await db.queryOne("SELECT 1 FROM neo_opportunities WHERE id = $1", [opportunityId])) throw new NeoOpportunityError("not_found", "Opportunity not found.");
  // An application is a fact, so a later dismissal does not hide it.
  await changeParticipant(db, participantId, `INSERT INTO neo_opportunity_marks (participant_id, opportunity_id, mark, marked_at) VALUES ($1, $2, $3, $4)
    ON CONFLICT (participant_id, opportunity_id) DO UPDATE SET mark = EXCLUDED.mark, marked_at = EXCLUDED.marked_at
    WHERE neo_opportunity_marks.mark <> 'applied'`, [opportunityId, mark, new Date(now).toISOString()]);
}

export type OpportunityMatch = Assessment & { opportunityId: string; facts: OpportunityFacts; relevance: number; lastVerifiedAt: string };
export type MatchResult = {
  counts: { evaluated: number; eligible: number; uncertain: number; ineligible: number };
  /** True when more records passed every certain rejection than one match reads. Uncertain ones are left out first, then the least relevant. */
  truncated: boolean;
  matches: OpportunityMatch[];
};
const MAX_CANDIDATES = 2_000;
const UNVERIFIED_DAYS = 30;

/**
 * The rejections of `assessOpportunity` in SQL, so that a record the participant cannot take never uses a place
 * among the candidates. The assessment still runs on every candidate, and a test keeps the two in step.
 */
const REJECTED = `COALESCE(mark.mark IS NOT NULL
  OR opportunity.facts->>'employer' = ANY($5::text[])
  OR (NOT 'workplace' = ANY(conflicts) AND cardinality($6::text[]) > 0 AND facts->>'workplace' <> ALL($6::text[]))
  OR (NOT 'employmentType' = ANY(conflicts) AND cardinality($7::text[]) > 0 AND facts->>'employmentType' <> ALL($7::text[]))
  OR (cardinality($8::text[]) > 0 AND CASE WHEN jsonb_exists(facts, 'eligibleCountries')
    THEN NOT 'eligibleCountries' = ANY(conflicts) AND NOT jsonb_exists_any(facts->'eligibleCountries', $8::text[] || '*'::text)
    ELSE NOT conflicts && '{countries,workplace}' AND facts->>'workplace' IN ('on_site', 'hybrid') AND NOT jsonb_exists_any(facts->'countries', $8::text[]) END)
  OR (NOT 'experienceYears' = ANY(conflicts) AND (facts->>'experienceYears')::numeric > $9::numeric AND NOT COALESCE(jsonb_exists(facts->'unclear', 'experienceYears'), false))
  OR (NOT 'salary' = ANY(conflicts) AND facts->'salary'->>'currency' = $10 AND (facts->'salary'->>'max')::numeric < ($11::jsonb->>(facts->'salary'->>'interval'))::numeric), false)`;

/** What `assessOpportunity` calls uncertain among the records left, so that certain matches come first under the limit. */
const UNCERTAIN = `COALESCE(opportunity.id IN (SELECT id FROM look_alike WHERE id IS NOT NULL)
  OR fresh_until IS NULL OR fresh_until <= $3
  OR (jsonb_exists(facts, 'deadline') AND 'deadline' = ANY(conflicts))
  OR (NOT jsonb_exists(facts, 'deadline') AND COALESCE(jsonb_exists(facts->'unclear', 'deadline'), false))
  OR ($13::boolean AND NOT jsonb_exists(facts, 'employer'))
  OR (cardinality($6::text[]) > 0 AND ('workplace' = ANY(conflicts) OR NOT jsonb_exists(facts, 'workplace')))
  OR (cardinality($7::text[]) > 0 AND ('employmentType' = ANY(conflicts) OR NOT jsonb_exists(facts, 'employmentType')))
  OR CASE WHEN jsonb_exists(facts, 'eligibleCountries')
    THEN NOT jsonb_exists(facts->'eligibleCountries', '*') AND (cardinality($8::text[]) = 0 OR 'eligibleCountries' = ANY(conflicts))
    ELSE cardinality($8::text[]) > 0 AND ('countries' = ANY(conflicts) OR NOT COALESCE(jsonb_exists_any(facts->'countries', $8::text[]), false)) END
  OR ($14::boolean AND facts->>'workplace' IS DISTINCT FROM 'remote' AND NOT COALESCE(facts->>'location' = ANY($15::text[]), false))
  OR ($10::text IS NOT NULL AND ('salary' = ANY(conflicts) OR NOT COALESCE(facts->'salary'->>'currency' = $10
    AND COALESCE(facts->'salary'->>'max', facts->'salary'->>'min')::numeric >= ($11::jsonb->>(facts->'salary'->>'interval'))::numeric, false)))
  OR COALESCE(jsonb_exists(facts->'unclear', 'experienceYears'), false)
  OR (jsonb_exists(facts, 'experienceYears') AND ($9::numeric IS NULL OR 'experienceYears' = ANY(conflicts))), true)`;

/** Matches the shared catalogue for one participant. It makes no request to a source, a model or a paid provider. */
export async function matchOpportunities(db: AppDatabase, participantId: string, options: { limit?: number; now?: number; candidates?: number } = {}): Promise<MatchResult> {
  const now = options.now ?? Date.now();
  const most = options.candidates ?? MAX_CANDIDATES;
  const saved = await db.queryOne<{ preferences: OpportunityPreferences }>(`SELECT saved.preferences FROM users participant
    JOIN neo_opportunity_preferences saved ON saved.participant_id = participant.id WHERE ${AVAILABLE}`, [participantId]);
  if (!saved) throw new NeoOpportunityError("unavailable", "Confirmed job preferences are required.");
  const { preferences } = saved;
  const roles = (preferences.roles ?? []).map((role) => `"${nameKey(role)}"`).join(" OR ");
  // Names are compared as `nameKey` does, which SQL cannot. Every stated employer is a source's issuer name.
  const excluded = new Set((preferences.excludedEmployers ?? []).map(nameKey));
  const employers = excluded.size
    ? (await db.query<{ issuer_name: string }>("SELECT DISTINCT issuer_name FROM neo_opportunity_sources")).map((row) => row.issuer_name).filter((name) => excluded.has(nameKey(name))) : [];
  const { minimumSalary, places = [] } = preferences;
  const locations = places.length ? (await db.query<{ location: string }>(
    "SELECT DISTINCT facts->>'location' AS location FROM neo_opportunities WHERE status = 'open' AND jsonb_exists(facts, 'location')"))
    .map((row) => row.location).filter((location) => namesPlace(location, places)) : [];
  const rows = await db.query<{
    id: string; facts: OpportunityFacts; conflicts: string[]; fresh_until: Date | null; last_verified_at: Date;
    applied_similar: boolean; relevance: number; total: number; kept: number;
  }>(`WITH look_alike AS MATERIALIZED (
      SELECT CASE WHEN other.id = applied.opportunity_id THEN other.possible_duplicate_of ELSE other.id END AS id
      FROM neo_opportunity_marks applied JOIN neo_opportunities other ON other.id = applied.opportunity_id OR other.possible_duplicate_of = applied.opportunity_id
      WHERE applied.participant_id = $1 AND applied.mark = 'applied'
    ), current AS MATERIALIZED (
      SELECT opportunity.id, facts->>'publishedAt' AS published, ${REJECTED} AS rejected, ${UNCERTAIN} AS uncertain
      FROM neo_opportunities opportunity LEFT JOIN neo_opportunity_marks mark ON mark.participant_id = $1 AND mark.opportunity_id = opportunity.id
      WHERE status = 'open' AND permitted_until > $3 AND (deadline_at IS NULL OR deadline_at > $3) AND last_verified_at > $3::timestamptz - $4 * interval '1 day'
    ), hit AS MATERIALIZED (
      -- Every word without its phrase order, which the index answers alone. Reading a stored document costs far more.
      SELECT id FROM neo_opportunities WHERE status = 'open'
        AND search @@ (SELECT regexp_replace(websearch_to_tsquery('english', $2)::text, '<(->|[0-9]+)>', '&', 'g')::tsquery)
    ), relevant AS MATERIALIZED (
      SELECT id, ts_rank_cd(search, query) AS relevance FROM websearch_to_tsquery('english', $2) query, neo_opportunities
      WHERE id IN (SELECT id FROM hit JOIN current USING (id) WHERE NOT rejected) AND search @@ query
    ), candidate AS (
      SELECT id, published, uncertain, COALESCE(relevance, 0) AS relevance FROM current LEFT JOIN relevant USING (id) WHERE NOT rejected
      ORDER BY uncertain, 4 DESC, published DESC NULLS LAST, id LIMIT $12
    ), size AS (SELECT count(*)::int AS total, count(*) FILTER (WHERE NOT rejected)::int AS kept FROM current)
    SELECT opportunity.id, opportunity.facts, opportunity.conflicts, opportunity.fresh_until, opportunity.last_verified_at, candidate.relevance, size.total, size.kept,
      COALESCE(candidate.id IN (SELECT id FROM look_alike WHERE id IS NOT NULL), false) AS applied_similar
    FROM size LEFT JOIN candidate ON true LEFT JOIN neo_opportunities opportunity ON opportunity.id = candidate.id
    ORDER BY candidate.relevance DESC, candidate.published DESC NULLS LAST, candidate.id`,
  [participantId, roles, new Date(now).toISOString(), UNVERIFIED_DAYS, employers, preferences.workplaces ?? [], preferences.employmentTypes ?? [],
    preferences.countries ?? [], preferences.experienceYears ?? null, minimumSalary?.currency ?? null, JSON.stringify(minimumSalary ? salaryFloors(minimumSalary) : {}), most,
    excluded.size > 0, places.length > 0, locations]);
  const { total, kept } = rows[0]!;
  const counts = { evaluated: total - kept, eligible: 0, uncertain: 0, ineligible: total - kept };
  const found: OpportunityMatch[] = [];
  // With no candidate the one row holds only the counts.
  for (const row of rows.filter(({ id }) => id !== null)) {
    const assessment = assessOpportunity({
      facts: row.facts, conflicts: row.conflicts, freshUntil: row.fresh_until?.getTime() ?? null, appliedToSimilar: row.applied_similar,
    }, preferences, now);
    counts.evaluated += 1;
    counts[assessment.verdict] += 1;
    if (assessment.verdict !== "ineligible") {
      found.push({ ...assessment, opportunityId: row.id, facts: row.facts, relevance: row.relevance, lastVerifiedAt: row.last_verified_at.toISOString() });
    }
  }
  // Rows arrive by relevance and the sort is stable.
  found.sort((left, right) => Number(right.verdict === "eligible") - Number(left.verdict === "eligible"));
  return { counts, truncated: kept > most, matches: found.slice(0, options.limit ?? 50) };
}
