import { createHash, randomUUID } from "node:crypto";

import { enqueueMatch } from "./item-match-jobs";
import { insertAuditLogAsync } from "../shared/audit";
import type { AppDatabase } from "../shared/db";
import { lockAvailableParticipant } from "./opportunity-matching";

/**
 * Private product requests (#955). The caller resolves the participant on the server. Nothing here sends
 * a message, grants messaging consent or shows one participant anything about another.
 */

export type DemandRequirements = {
  product?: string;
  variant?: string;
  storageGb?: number;
  size?: string;
  condition?: "new" | "used" | "refurbished" | "any";
  location?: { area: string; flexibility: "this_area" | "within_radius" | "anywhere"; radiusKm?: number };
  /** Null means the participant said there is no limit. Absent means they have not said. */
  priceCeiling?: { amountMinor: number; currency: "NGN"; boundary: "below" | "at_most" } | null;
  /** A preference only. Sending still needs the notification consent held elsewhere. */
  notify?: "none" | "each_match" | "daily_digest";
};

export type DemandState = "draft" | "active" | "paused" | "cancelled" | "fulfilled" | "expired";
export type DemandRequest = {
  id: string;
  state: DemandState;
  requirements: DemandRequirements;
  /** Fields still to be asked before the request can be confirmed. */
  missing: RequiredField[];
  version: number;
  expiresAt: string;
  confirmedAt?: string;
  createdAt: string;
  updatedAt: string;
};
/** For server-side matching only. `participantId` is there to exclude a participant's own listings. */
export type MatchableDemand = { requestId: string; participantId: string; version: number; requirements: DemandRequirements; expiresAt: string };

export class DemandRequestError extends Error {
  constructor(readonly code: "invalid_input" | "not_found" | "unavailable" | "conflict" | "duplicate" | "limit", message: string) {
    super(message);
    this.name = "DemandRequestError";
  }
}

const REQUIRED = ["product", "condition", "location", "priceCeiling"] as const;
type RequiredField = (typeof REQUIRED)[number];
const DAY_MS = 86_400_000;
export const DEMAND_DEFAULT_DAYS = 30;
export const DEMAND_MAX_DAYS = 180;
export const DEMAND_MAX_OPEN = 20;
const OPEN = "state IN ('draft', 'active', 'paused')";

function refuse(message = "The request details are invalid."): never {
  throw new DemandRequestError("invalid_input", message);
}

function record(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some((key) => !keys.includes(key))) refuse();
  return value as Record<string, unknown>;
}

function words(value: unknown): string {
  if (typeof value !== "string" || /[\u0000-\u001F\u007F\uD800-\uDFFF]/u.test(value)) refuse();
  const text = value.replace(/\s+/g, " ").trim();
  if (!text || text.length > 120) refuse();
  // Matching reads these fields, so a contact written into one must not travel with it.
  if (/\S@\S|(?:\d[\s().+-]{0,2}){10,}/.test(text)) refuse("Leave contact details out of the request.");
  return text;
}

function oneOf<const T extends string>(value: unknown, allowed: readonly T[]): T {
  if (!allowed.includes(value as T)) refuse();
  return value as T;
}

function whole(value: unknown, maximum: number): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > maximum) refuse();
  return value as number;
}

/** Validates and normalises. An absent field stays absent: nothing is guessed. */
export function parseDemandRequirements(input: unknown): DemandRequirements {
  const source = record(input, ["product", "variant", "storageGb", "size", "condition", "location", "priceCeiling", "notify"]);
  const parsed: DemandRequirements = {};
  if (source.product !== undefined) parsed.product = words(source.product);
  if (source.variant !== undefined) parsed.variant = words(source.variant);
  if (source.storageGb !== undefined) parsed.storageGb = whole(source.storageGb, 100_000);
  if (source.size !== undefined) parsed.size = words(source.size);
  if (source.condition !== undefined) parsed.condition = oneOf(source.condition, ["new", "used", "refurbished", "any"]);
  if (source.location !== undefined) {
    const { area, flexibility, radiusKm } = record(source.location, ["area", "flexibility", "radiusKm"]);
    const mode = oneOf(flexibility, ["this_area", "within_radius", "anywhere"]);
    if ((mode === "within_radius") !== (radiusKm !== undefined)) refuse("A radius goes with 'within_radius' only.");
    parsed.location = { area: words(area), flexibility: mode, ...(mode === "within_radius" ? { radiusKm: whole(radiusKm, 500) } : {}) };
  }
  if (source.priceCeiling === null) parsed.priceCeiling = null;
  else if (source.priceCeiling !== undefined) {
    const { amountMinor, currency, boundary } = record(source.priceCeiling, ["amountMinor", "currency", "boundary"]);
    parsed.priceCeiling = {
      amountMinor: whole(amountMinor, Number.MAX_SAFE_INTEGER), currency: oneOf(currency, ["NGN"]),
      boundary: oneOf(boundary, ["below", "at_most"]),
    };
  }
  parsed.notify = source.notify === undefined ? "none" : oneOf(source.notify, ["none", "each_match", "daily_digest"]);
  return parsed;
}

export function withinPriceCeiling(ceiling: DemandRequirements["priceCeiling"], priceMinor: number): boolean {
  if (!ceiling) return ceiling === null;
  return ceiling.boundary === "below" ? priceMinor < ceiling.amountMinor : priceMinor <= ceiling.amountMinor;
}

const missingFields = (requirements: DemandRequirements): RequiredField[] => REQUIRED.filter((field) => requirements[field] === undefined);

function fingerprint({ product, variant, storageGb, size, condition, location }: DemandRequirements): string {
  const key = [product, variant, storageGb, size, condition, location?.area].map((value) => String(value ?? "").toLowerCase());
  return createHash("sha256").update(JSON.stringify(key)).digest("hex");
}

function expiry(value: string | undefined, now: number): string {
  const at = value === undefined ? now + DEMAND_DEFAULT_DAYS * DAY_MS : Date.parse(value);
  if (!(at > now && at <= now + DEMAND_MAX_DAYS * DAY_MS)) refuse(`An expiry must be within the next ${DEMAND_MAX_DAYS} days.`);
  return new Date(at).toISOString();
}

type Row = {
  id: string; participant_id: string; state: DemandState; requirements: DemandRequirements; version: number;
  expires_at: Date; confirmed_at: Date | null; created_at: Date; updated_at: Date;
};

function view(row: Row, now: number): DemandRequest {
  const open = row.state === "draft" || row.state === "active" || row.state === "paused";
  return {
    id: row.id, state: open && row.expires_at.getTime() <= now ? "expired" : row.state, requirements: row.requirements,
    missing: missingFields(row.requirements), version: row.version, expiresAt: row.expires_at.toISOString(),
    ...(row.confirmed_at ? { confirmedAt: row.confirmed_at.toISOString() } : {}),
    createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString(),
  };
}

/** One transaction per participant at a time, refused once erasure or deletion has started. */
async function asParticipant<T>(db: AppDatabase, participantId: string, action: (tx: AppDatabase) => Promise<T>): Promise<T> {
  return await db.transaction(async (tx) => {
    if (!await lockAvailableParticipant(tx, participantId)) throw new DemandRequestError("unavailable", "Requests are unavailable.");
    return await action(tx);
  });
}

/** Another participant's request answers exactly like one that does not exist. */
async function owned(tx: AppDatabase, participantId: string, id: string): Promise<Row> {
  const row = await tx.queryOne<Row>("SELECT * FROM neo_demand_requests WHERE id = $1 AND participant_id = $2 FOR UPDATE", [id, participantId]);
  if (!row) throw new DemandRequestError("not_found", "Request not found.");
  return row;
}

// The audit record carries no request content.
async function audit(tx: AppDatabase, participantId: string, row: Row, action: string) {
  await insertAuditLogAsync(tx, {
    actor: { actorType: "user", actorId: participantId }, action: `neo_demand_request.${action}`,
    entityType: "neo_demand_request", entityId: row.id, before: null, after: { state: row.state, version: row.version },
  });
}

async function save(tx: AppDatabase, participantId: string, row: Row, action: string, now: number): Promise<DemandRequest> {
  const saved = await tx.queryOne<Row>(`UPDATE neo_demand_requests SET state = $2, requirements = $3::jsonb, fingerprint = $4,
      expires_at = $5, confirmed_at = $6, version = version + 1, updated_at = $7 WHERE id = $1 RETURNING *`,
  [row.id, row.state, JSON.stringify(row.requirements), fingerprint(row.requirements), row.expires_at.toISOString(),
    row.confirmed_at?.toISOString() ?? null, new Date(now).toISOString()]);
  // Every review was made against an earlier version.
  await supersedeReviews(tx, participantId, row.id);
  await audit(tx, participantId, saved!, action);
  if (saved!.state === "active") await enqueueMatch(tx, { requestId: row.id, version: saved!.version, after: "" });
  return view(saved!, now);
}

async function supersedeReviews(tx: AppDatabase, participantId: string, requestId: string | null, status = "superseded") {
  await tx.execute(`UPDATE neo_demand_reviews SET status = $3, proposal = NULL
    WHERE participant_id = $1 AND COALESCE(request_id, '') = $2 AND status = 'pending'`, [participantId, requestId ?? "", status]);
}

/** Alerts need their own decision (#976 phase C), so saving, editing, pausing and resuming leave a request silent. */
const silent = (requirements: DemandRequirements): DemandRequirements => ({ ...requirements, notify: "none" });

/** Frees the duplicate slot held by requests that have run out. */
async function retireExpired(tx: AppDatabase, participantId: string, now: number) {
  await tx.execute(`UPDATE neo_demand_requests SET state = 'expired', version = version + 1, updated_at = $2
    WHERE participant_id = $1 AND ${OPEN} AND expires_at <= $2`, [participantId, new Date(now).toISOString()]);
}

async function openTwin(tx: AppDatabase, participantId: string, requirements: DemandRequirements): Promise<Row | undefined> {
  return await tx.queryOne<Row>(`SELECT * FROM neo_demand_requests WHERE participant_id = $1 AND fingerprint = $2 AND ${OPEN}`,
    [participantId, fingerprint(requirements)]);
}

async function recordSource(tx: AppDatabase, participantId: string, sourceKey: string, requestId: string) {
  await tx.execute("INSERT INTO neo_demand_request_sources (participant_id, source_key, request_id) VALUES ($1, $2, $3)",
    [participantId, sourceKey, requestId]);
}

/**
 * Saves a draft. A repeat of the same source event, or a want that is already open, returns the existing
 * request with `duplicate` set. Either way the event stays tied to that request.
 */
export async function createDemandRequest(db: AppDatabase, participantId: string, input: {
  requirements: unknown; sourceKey: string; expiresAt?: string;
}, now = Date.now()): Promise<{ request: DemandRequest; duplicate: boolean }> {
  const requirements = silent(parseDemandRequirements(input.requirements));
  if (!requirements.product) refuse("Say what product is wanted.");
  if (!input.sourceKey || input.sourceKey.length > 200) refuse();
  return await asParticipant(db, participantId, async (tx) => {
    const replay = await tx.queryOne<Row>(`SELECT request.* FROM neo_demand_request_sources source
      JOIN neo_demand_requests request ON request.id = source.request_id
      WHERE source.participant_id = $1 AND source.source_key = $2`, [participantId, input.sourceKey]);
    if (replay) return { request: view(replay, now), duplicate: true };
    const expiresAt = expiry(input.expiresAt, now);
    await retireExpired(tx, participantId, now);
    const twin = await openTwin(tx, participantId, requirements);
    if (twin) {
      await recordSource(tx, participantId, input.sourceKey, twin.id);
      return { request: view(twin, now), duplicate: true };
    }
    const open = await tx.queryOne<{ count: number }>(`SELECT count(*)::int AS count FROM neo_demand_requests
      WHERE participant_id = $1 AND ${OPEN}`, [participantId]);
    if (open!.count >= DEMAND_MAX_OPEN) throw new DemandRequestError("limit", `Only ${DEMAND_MAX_OPEN} requests can be open at once.`);
    const at = new Date(now).toISOString();
    const row = await tx.queryOne<Row>(`INSERT INTO neo_demand_requests
        (id, participant_id, fingerprint, state, requirements, version, expires_at, created_at, updated_at)
      VALUES ($1, $2, $3, 'draft', $4::jsonb, 1, $5, $6, $6) RETURNING *`,
    [randomUUID(), participantId, fingerprint(requirements), JSON.stringify(requirements), expiresAt, at]);
    await recordSource(tx, participantId, input.sourceKey, row!.id);
    await audit(tx, participantId, row!, "created");
    return { request: view(row!, now), duplicate: false };
  });
}

export async function getDemandRequest(db: AppDatabase, participantId: string, id: string, now = Date.now()): Promise<DemandRequest> {
  return await asParticipant(db, participantId, async (tx) => view(await owned(tx, participantId, id), now));
}

/** Open requests first, then finished ones, each newest first. The open limit keeps every open one listed. */
export async function listDemandRequests(db: AppDatabase, participantId: string, now = Date.now()): Promise<DemandRequest[]> {
  return await asParticipant(db, participantId, async (tx) => (await tx.query<Row>(
    `SELECT * FROM neo_demand_requests WHERE participant_id = $1
      ORDER BY (${OPEN} AND expires_at > $2) DESC, created_at DESC, id LIMIT 100`, [participantId, new Date(now).toISOString()],
  )).map((row) => view(row, now)));
}

/** Replaces the requirements. `expectedVersion` is the version the participant was shown. */
export async function editDemandRequest(db: AppDatabase, participantId: string, id: string, input: {
  requirements: unknown; expectedVersion: number; expiresAt?: string;
}, now = Date.now()): Promise<DemandRequest> {
  const requirements = silent(parseDemandRequirements(input.requirements));
  if (!requirements.product) refuse("Say what product is wanted.");
  return await asParticipant(db, participantId, async (tx) => {
    const row = await owned(tx, participantId, id);
    const current = view(row, now);
    if (current.state !== "draft" && current.state !== "active" && current.state !== "paused") {
      throw new DemandRequestError("conflict", `A ${current.state} request cannot be changed.`);
    }
    if (row.version !== input.expectedVersion) throw new DemandRequestError("conflict", "The request has changed. Read it again.");
    if (current.state !== "draft" && missingFields(requirements).length) refuse("A confirmed request cannot lose a required detail.");
    await retireExpired(tx, participantId, now);
    const twin = await openTwin(tx, participantId, requirements);
    if (twin && twin.id !== id) throw new DemandRequestError("duplicate", "Another open request already asks for this.");
    const expiresAt = input.expiresAt === undefined ? row.expires_at : new Date(expiry(input.expiresAt, now));
    return await save(tx, participantId, { ...row, requirements, expires_at: expiresAt }, "edited", now);
  });
}

type Action = "confirm" | "pause" | "resume" | "cancel" | "fulfil";
const TRANSITIONS: Record<Action, { from: DemandState[]; to: DemandState }> = {
  confirm: { from: ["draft"], to: "active" },
  pause: { from: ["active"], to: "paused" },
  resume: { from: ["paused"], to: "active" },
  cancel: { from: ["draft", "active", "paused"], to: "cancelled" },
  fulfil: { from: ["active", "paused"], to: "fulfilled" },
};

/**
 * An action whose outcome already holds returns the request unchanged. Any other action must name the current
 * version, so one delivered late cannot undo a later choice.
 */
export async function changeDemandRequest(db: AppDatabase, participantId: string, id: string, action: Action,
  expectedVersion: number, now = Date.now()): Promise<DemandRequest> {
  return await asParticipant(db, participantId, async (tx) => {
    const row = await owned(tx, participantId, id);
    const current = view(row, now);
    const { from, to } = TRANSITIONS[action];
    if (current.state === to) return current;
    if (!from.includes(current.state)) throw new DemandRequestError("conflict", `A ${current.state} request cannot ${action}.`);
    if (row.version !== expectedVersion) {
      throw new DemandRequestError("conflict", "The request has changed. Read it again.");
    }
    if (action === "confirm" && current.missing.length) refuse(`Still needed: ${current.missing.join(", ")}.`);
    const confirmedAt = action === "confirm" ? new Date(now) : row.confirmed_at;
    // Going live, or changing whether it is live, never carries an earlier alert choice with it (#976 phase C decides those).
    const requirements = action === "confirm" || action === "pause" || action === "resume" ? silent(row.requirements) : row.requirements;
    return await save(tx, participantId, { ...row, requirements, state: to, confirmed_at: confirmedAt }, action, now);
  });
}

/**
 * Turns alerts for one request off. It needs no version, so a late request to stop always wins over an older
 * screen. `sourceKey` is the inbound event: delivering it again changes nothing, even after a newer choice.
 */
export async function silenceDemandRequest(db: AppDatabase, participantId: string, id: string, sourceKey: string,
  now = Date.now()): Promise<DemandRequest> {
  if (!sourceKey || sourceKey.length > 190) refuse();
  const key = `silence:${sourceKey}`;
  return await asParticipant(db, participantId, async (tx) => {
    const row = await owned(tx, participantId, id);
    if (await tx.queryOne("SELECT 1 AS seen FROM neo_demand_request_sources WHERE participant_id = $1 AND source_key = $2",
      [participantId, key])) return view(row, now);
    await recordSource(tx, participantId, key, id);
    // A disclosure still on screen must not turn alerts back on after this.
    await tx.execute(`UPDATE neo_demand_reviews SET status = 'superseded', proposal = NULL
      WHERE participant_id = $1 AND request_id = $2 AND action = 'alerts' AND status = 'pending'`, [participantId, id]);
    const current = view(row, now);
    const open = current.state === "draft" || current.state === "active" || current.state === "paused";
    if (!open || (row.requirements.notify ?? "none") === "none") return current;
    return await save(tx, participantId, { ...row, requirements: silent(row.requirements) }, "silenced", now);
  });
}

export type DemandAlertChoice = { frequency: "each_match" | "daily_digest"; replaceSavedIntentId?: string };

/**
 * Applies a held alert choice once. Only demand-alerts.ts calls it, after checking consent, opt-outs and
 * older saved searches in the same transaction under the participant lock.
 */
export async function applyDemandAlertReview(db: AppDatabase, participantId: string, id: string, routeBinding: string,
  now = Date.now()): Promise<{ request: DemandRequest; choice: DemandAlertChoice }> {
  return await asParticipant(db, participantId, async (tx) => {
    const row = await reviewTarget(tx, participantId, id);
    const review = await pendingReview(tx, participantId, id, routeBinding, now);
    if (review.action !== "alerts" || !row || view(row, now).state !== "active" || row.version !== review.expected_version) {
      throw new DemandRequestError("conflict", "That review is no longer open. Read the request again.");
    }
    const choice = review.proposal as DemandAlertChoice;
    await tx.execute("UPDATE neo_demand_reviews SET status = 'consumed', proposal = NULL WHERE id = $1", [id]);
    const requirements = { ...row.requirements, notify: choice.frequency };
    return { request: await save(tx, participantId, { ...row, requirements }, "alerts_on", now), choice };
  });
}

/** Every alert disclosure waiting for a tap stops working. Requests and consent are untouched. */
export async function closeDemandAlertReviews(db: AppDatabase, participantId: string): Promise<void> {
  await db.execute(`UPDATE neo_demand_reviews SET status = 'superseded', proposal = NULL
    WHERE participant_id = $1 AND action = 'alerts' AND status = 'pending'`, [participantId]);
}

/**
 * STOP and every other withdrawal of match alerts: each request goes silent and a choice still waiting for
 * approval is dropped. Consent given again later restores neither. The caller holds the participant lock.
 */
export async function withdrawDemandAlerts(db: AppDatabase, participantId: string): Promise<void> {
  await closeDemandAlertReviews(db, participantId);
  const silenced = await db.query<Row>(`UPDATE neo_demand_requests
      SET requirements = jsonb_set(requirements, '{notify}', '"none"'), updated_at = now()
    WHERE participant_id = $1 AND requirements->>'notify' IN ('each_match', 'daily_digest') RETURNING *`, [participantId]);
  for (const row of silenced) await audit(db, participantId, row, "silenced");
}

/** A proposal waits this long for its owner. It never outlives the request it changes. */
export const DEMAND_REVIEW_MS = 15 * 60_000;
export type DemandReviewAction = "confirm" | "replace" | "incomplete" | "pause" | "resume" | "cancel" | "fulfil" | "alerts";
export type DemandReview = {
  id: string; action: DemandReviewAction; requestId?: string; expectedVersion?: number;
  proposal: Record<string, unknown>; expiresAt: string;
};
type ReviewRow = {
  id: string; participant_id: string; request_id: string | null; expected_version: number | null;
  action: DemandReviewAction; proposal: Record<string, unknown> | null; status: string; route_binding: string; expires_at: Date;
};

const reviewView = (row: ReviewRow): DemandReview => ({
  id: row.id, action: row.action, ...(row.request_id ? { requestId: row.request_id, expectedVersion: row.expected_version! } : {}),
  proposal: row.proposal!, expiresAt: row.expires_at.toISOString(),
});

/**
 * Deletes expired proposals in one bounded batch. The worker's periodic cleanup and every new review call it, so
 * an abandoned proposal does not wait for its owner to return. Skipping locked rows avoids waiting on anyone.
 */
export async function purgeExpiredDemandReviews(db: AppDatabase, now = Date.now()) {
  await db.execute(`DELETE FROM neo_demand_reviews WHERE id IN
    (SELECT id FROM neo_demand_reviews WHERE expires_at <= $1 ORDER BY expires_at LIMIT 100 FOR UPDATE SKIP LOCKED)`,
  [new Date(now).toISOString()]);
}

/**
 * Holds a proposal for approval and replaces any earlier one for the same request. `confirm` approves a
 * draft as stored, `replace` holds new requirements for a saved request, `pause`, `resume`, `cancel` and `fulfil`
 * hold a change of state,
 * and `incomplete` keeps a want that cannot be saved yet. None of them changes a request.
 */
export async function openDemandReview(db: AppDatabase, participantId: string, input: {
  tenantId: string; routeBinding: string;
} & ({ action: "confirm" | "pause" | "resume" | "cancel" | "fulfil"; requestId: string; expectedVersion: number }
  | { action: "replace"; requestId: string; expectedVersion: number; requirements: unknown }
  | { action: "incomplete"; requirements: unknown; unsupported: string[]; requestId?: string; expectedVersion?: number }
  | { action: "alerts"; requestId: string; expectedVersion: number; choice: DemandAlertChoice }),
now = Date.now()): Promise<DemandReview> {
  return await asParticipant(db, participantId, async (tx) => {
    let requestId: string | null = null;
    let version: number | null = null;
    let row: Row | undefined;
    if (input.requestId !== undefined) {
      row = await owned(tx, participantId, input.requestId);
      const { state } = view(row, now);
      const allowed: DemandState[] = input.action === "replace" || input.action === "incomplete"
        ? ["draft", "active", "paused"] : input.action === "alerts" ? ["active"] : TRANSITIONS[input.action].from;
      if (!allowed.includes(state)) throw new DemandRequestError("conflict", `A ${state} request cannot be reviewed.`);
      if (row.version !== input.expectedVersion) throw new DemandRequestError("conflict", "The request has changed. Read it again.");
      requestId = row.id;
      version = row.version;
    }
    let proposal: Record<string, unknown>;
    if (input.action === "incomplete") {
      if (!input.unsupported.length || input.unsupported.length > 10) refuse();
      proposal = { requirements: silent(parseDemandRequirements(input.requirements)), unsupported: input.unsupported.map(words) };
    } else if (input.action === "alerts") {
      proposal = { ...input.choice };
    } else {
      proposal = input.action === "replace" ? silent(parseDemandRequirements(input.requirements)) : row!.requirements;
      if (!(proposal as DemandRequirements).product) refuse("Say what product is wanted.");
    }
    await purgeExpiredDemandReviews(tx, now);
    await supersedeReviews(tx, participantId, requestId);
    const inserted = await tx.queryOne<ReviewRow>(`INSERT INTO neo_demand_reviews
        (id, tenant_id, route_binding, participant_id, request_id, expected_version, action, proposal, status, created_at, expires_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, 'pending', $9, $10) RETURNING *`,
    [randomUUID(), input.tenantId, input.routeBinding, participantId, requestId, version, input.action, JSON.stringify(proposal),
      new Date(now).toISOString(), new Date(now + DEMAND_REVIEW_MS).toISOString()]);
    return reviewView(inserted!);
  });
}

async function pendingReview(tx: AppDatabase, participantId: string, id: string, routeBinding: string, now: number): Promise<ReviewRow> {
  const row = await tx.queryOne<ReviewRow>(`SELECT * FROM neo_demand_reviews
    WHERE id = $1 AND participant_id = $2 AND route_binding = $3 FOR UPDATE`, [id, participantId, routeBinding]);
  if (!row) throw new DemandRequestError("not_found", "Review not found.");
  if (row.status !== "pending" || row.expires_at.getTime() <= now) {
    throw new DemandRequestError("conflict", "That review is no longer open. Read the request again.");
  }
  return row;
}

/** Locks the request a review is about before the review, the order every writer takes them. */
async function reviewTarget(tx: AppDatabase, participantId: string, id: string): Promise<Row | undefined> {
  const target = await tx.queryOne<{ request_id: string | null }>(
    "SELECT request_id FROM neo_demand_reviews WHERE id = $1 AND participant_id = $2", [id, participantId]);
  if (!target) throw new DemandRequestError("not_found", "Review not found.");
  return target.request_id ? await owned(tx, participantId, target.request_id) : undefined;
}

/** Exactly the named proposal while it is still open on this route. It never stands in another one. */
export async function getDemandReview(db: AppDatabase, participantId: string, id: string, routeBinding: string,
  now = Date.now()): Promise<DemandReview | undefined> {
  return await asParticipant(db, participantId, async (tx) => {
    const row = await tx.queryOne<ReviewRow>(`SELECT * FROM neo_demand_reviews WHERE id = $1 AND participant_id = $2
      AND route_binding = $3 AND status = 'pending' AND expires_at > $4`,
    [id, participantId, routeBinding, new Date(now).toISOString()]);
    return row ? reviewView(row) : undefined;
  });
}

/** Applies exactly what was shown, once. The request keeps its expiry. */
export async function approveDemandReview(db: AppDatabase, participantId: string, id: string, routeBinding: string,
  now = Date.now()): Promise<DemandRequest> {
  return await asParticipant(db, participantId, async (tx) => {
    await reviewTarget(tx, participantId, id);
    const review = await pendingReview(tx, participantId, id, routeBinding, now);
    if (review.action === "incomplete") throw new DemandRequestError("conflict", "That proposal cannot be saved yet.");
    // An alert choice has its own consent and overlap checks in demand-alerts.ts.
    if (review.action === "alerts") throw new DemandRequestError("conflict", "That alert choice needs its own approval.");
    const request = review.action === "replace"
      ? await editDemandRequest(tx, participantId, review.request_id!,
        { requirements: review.proposal, expectedVersion: review.expected_version! }, now)
      : await changeDemandRequest(tx, participantId, review.request_id!, review.action, review.expected_version!, now);
    await tx.execute("UPDATE neo_demand_reviews SET status = 'consumed', proposal = NULL WHERE id = $1", [id]);
    return request;
  });
}

/**
 * Drops a proposal. A draft that was only ever this proposal is cancelled with it, so it does not keep an open
 * slot. A saved request, and the draft behind a declined cancellation, stay as they were.
 */
export async function discardDemandReview(db: AppDatabase, participantId: string, id: string, routeBinding: string,
  now = Date.now()): Promise<{ draftCancelled: boolean }> {
  return await asParticipant(db, participantId, async (tx) => {
    const request = await reviewTarget(tx, participantId, id);
    const review = await pendingReview(tx, participantId, id, routeBinding, now);
    await tx.execute("UPDATE neo_demand_reviews SET status = 'discarded', proposal = NULL WHERE id = $1", [id]);
    const draftCancelled = review.action !== "cancel" && request !== undefined && view(request, now).state === "draft"
      && request.version === review.expected_version;
    if (draftCancelled) await changeDemandRequest(tx, participantId, request!.id, "cancel", request!.version, now);
    return { draftCancelled };
  });
}

const MATCHABLE = `request.state = 'active' AND request.expires_at > $1
  AND participant.identity_state = 'active' AND NOT EXISTS (SELECT 1 FROM privacy_requests privacy
    WHERE privacy.user_id = participant.id AND privacy.request_type = 'deletion' AND privacy.status <> 'rejected')`;

const matchable = (row: Row): MatchableDemand => ({
  requestId: row.id, participantId: row.participant_id, version: row.version, requirements: row.requirements,
  expiresAt: row.expires_at.toISOString(),
});

/** A page of live requests for matching, ordered by id. Pass the last id back as `after`. */
export async function listMatchableDemand(db: AppDatabase, options: { after?: string; limit?: number; now?: number } = {}): Promise<MatchableDemand[]> {
  const rows = await db.query<Row>(`SELECT request.* FROM neo_demand_requests request JOIN users participant ON participant.id = request.participant_id
    WHERE ${MATCHABLE} AND request.id > $2 ORDER BY request.id LIMIT $3`,
  [new Date(options.now ?? Date.now()).toISOString(), options.after ?? "", Math.min(Math.max(options.limit ?? 200, 1), 1_000)]);
  return rows.map(matchable);
}

/**
 * Re-check before acting on a match, inside the caller's transaction. It returns nothing once the request
 * was edited, stopped, expired or erased, and holds off a concurrent change until the transaction ends.
 */
export async function lockCurrentDemand(tx: AppDatabase, requestId: string, version: number, now = Date.now()): Promise<MatchableDemand | undefined> {
  const owner = await tx.queryOne<{ participant_id: string }>("SELECT participant_id FROM neo_demand_requests WHERE id = $1", [requestId]);
  if (!owner || !await lockAvailableParticipant(tx, owner.participant_id)) return undefined;
  const row = await tx.queryOne<Row>(`SELECT request.* FROM neo_demand_requests request JOIN users participant ON participant.id = request.participant_id
    WHERE ${MATCHABLE} AND request.id = $2 AND request.version = $3`, [new Date(now).toISOString(), requestId, version]);
  return row && matchable(row);
}

export async function eraseParticipantDemandRequests(db: AppDatabase, participantId: string): Promise<void> {
  await db.execute("DELETE FROM neo_demand_reviews WHERE participant_id = $1", [participantId]);
  await db.execute("DELETE FROM neo_demand_requests WHERE participant_id = $1", [participantId]);
}

export function listDemandCandidates(db: AppDatabase, productKeys: string[], after: string, limit: number) {
  return db.query<{ requestId: string; participantId: string; version: number }>(
    `SELECT request.id AS "requestId", request.participant_id AS "participantId", request.version
     FROM neo_demand_requests request JOIN users participant ON participant.id=request.participant_id
     WHERE ${MATCHABLE} AND request.id > $2 AND neo_match_key(requirements->>'product') = ANY($3::text[])
     ORDER BY request.id LIMIT $4`, [new Date().toISOString(), after, productKeys, limit]);
}
