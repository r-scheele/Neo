import { createHash, randomUUID } from "node:crypto";

import type { AppDatabase } from "../shared/db";
import { claimDomainConfirmation, completeDomainConfirmation, createDomainConfirmation, defineDomainConfirmationRegistration, findOpenDomainConfirmation } from "../shared/platform/domain-confirmation";

export type HomesAccessBenefit = "instant_alerts" | "early_access" | "priority_processing" | "additional_active_searches";
export type HomesAccessProduct = { id: string; tenantId: string; code: string; version: number; durationHours: number; benefits: HomesAccessBenefit[]; status: "draft" | "active" | "retired"; createdAt: string; updatedAt: string };
export type HomesAccessGrant = { id: string; tenantId: string; participantId: string; productId: string; productVersion: number; benefits: HomesAccessBenefit[]; source: "operations" | "promotion" | "payment_evidence"; paymentEvidenceId?: string; status: "pending_review" | "active" | "expired" | "revoked"; version: number; reviewDigest: string; startsAt?: string; expiresAt?: string; activatedAt?: string; revokedAt?: string; createdAt: string; updatedAt: string };
type GrantPayload = { grantId: string; participantId: string; productId: string; productVersion: number; grantVersion: number; reviewDigest: string; durationHours: number; benefits: HomesAccessBenefit[] };
type ProductRow = { id: string; tenant_id: string; code: string; version: number; duration_hours: number; benefits_json: string; status: HomesAccessProduct["status"]; created_at: string; updated_at: string };
type GrantRow = { id: string; tenant_id: string; participant_id: string; product_id: string; product_version: number; benefits_json: string; source: HomesAccessGrant["source"]; payment_evidence_id: string | null; status: HomesAccessGrant["status"]; version: number; review_digest: string; starts_at: string | null; expires_at: string | null; activated_at: string | null; revoked_at: string | null; created_at: string; updated_at: string };

export const HOMES_ACCESS_PRODUCT_EXAMPLES = Object.freeze([
  { code: "urgency-24h", durationHours: 24 },
  { code: "urgency-7d", durationHours: 7 * 24 },
  { code: "urgency-30d", durationHours: 30 * 24 },
] as const);

const ACCESS_CONFIRMATION = defineDomainConfirmationRegistration<"homes", "activate_access_grant", GrantPayload>({
  schemaVersion: "neo-domain-confirmation-registration-v1", domain: "homes", actionContractVersion: "neo-homes-access-actions-v1",
  codecs: { activate_access_grant: { payloadSchemaVersion: "neo-homes-access-grant-v1", validate(payload) { if (!payload?.grantId || !payload.participantId || !payload.productId || !Number.isInteger(payload.grantVersion) || !/^[a-f0-9]{64}$/.test(payload.reviewDigest) || !Number.isInteger(payload.durationHours) || payload.durationHours <= 0 || !validBenefits(payload.benefits)) throw new Error("Homes access activation requires exact grant, product, duration, and benefits."); } } },
});

export async function createHomesAccessProduct(db: AppDatabase, input: { tenantId: string; code: string; version: number; durationHours: number; benefits: HomesAccessBenefit[]; status?: HomesAccessProduct["status"]; now?: string }): Promise<HomesAccessProduct> {
  if (!/^[a-z][a-z0-9-]{2,63}$/.test(input.code) || !Number.isInteger(input.version) || input.version <= 0 || !Number.isInteger(input.durationHours) || input.durationHours <= 0 || input.durationHours > 22320 || !validBenefits(input.benefits)) throw new Error("Homes access product requires a versioned code, bounded duration, and supported benefits.");
  const existing = await db.queryOne<ProductRow>("SELECT * FROM homes_access_products WHERE tenant_id = $1 AND code = $2 AND version = $3", [input.tenantId, input.code, input.version]);
  if (existing) {
    const mapped = mapProduct(existing);
    if (mapped.durationHours !== input.durationHours || JSON.stringify(mapped.benefits) !== JSON.stringify([...new Set(input.benefits)].sort())) throw new Error("Homes access product version is immutable.");
    return mapped;
  }
  const id = randomUUID(); const now = input.now ?? new Date().toISOString();
  await db.execute("INSERT INTO homes_access_products (id,tenant_id,code,version,duration_hours,benefits_json,status,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)", [id, input.tenantId, input.code, input.version, input.durationHours, JSON.stringify([...new Set(input.benefits)].sort()), input.status ?? "draft", now, now]);
  return mapProduct((await db.queryOne<ProductRow>("SELECT * FROM homes_access_products WHERE id = $1", [id]))!);
}

export async function recordHomesAccessPaymentEvidence(db: AppDatabase, input: { tenantId: string; participantId: string; provider: string; providerReference: string; status: "pending" | "confirmed" | "rejected" | "reversed"; amountMinorUnits?: number; currency?: string; observedAt: string; evidence: Record<string, unknown>; now?: string }): Promise<string> {
  if (!input.provider.trim() || !input.providerReference.trim() || !input.observedAt || input.amountMinorUnits !== undefined && (!Number.isSafeInteger(input.amountMinorUnits) || input.amountMinorUnits < 0 || !input.currency)) throw new Error("Homes access payment evidence is invalid.");
  const referenceHash = sha256(input.providerReference); const existing = await db.queryOne<{ id: string }>("SELECT id FROM homes_access_payment_evidence WHERE tenant_id = $1 AND provider = $2 AND provider_reference_hash = $3", [input.tenantId, input.provider, referenceHash]);
  if (existing) return existing.id;
  const id = randomUUID(); const now = input.now ?? new Date().toISOString(); const redacted = Object.fromEntries(Object.entries(input.evidence).filter(([key]) => !/reference|token|secret|phone|email/i.test(key)));
  await db.execute(`INSERT INTO homes_access_payment_evidence (id,tenant_id,participant_id,provider,provider_reference_hash,status,amount_minor_units,currency,observed_at,evidence_json,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`, [id, input.tenantId, input.participantId, input.provider, referenceHash, input.status, input.amountMinorUnits ?? null, input.currency ?? null, input.observedAt, JSON.stringify(redacted), now, now]);
  return id;
}

export async function stageHomesAccessGrant(db: AppDatabase, input: { enabled: boolean; tenantId: string; participantId: string; actorId: string; conversationIdentity: string; productId: string; source: HomesAccessGrant["source"]; paymentEvidenceId?: string; sourceEventId: string; traceId: string; expiresAt: string; now?: string }): Promise<{ grant: HomesAccessGrant; summary: string; token: string }> {
  if (!input.enabled) throw new Error("Homes urgency access is disabled. No grant was created.");
  const productRow = await db.queryOne<ProductRow>("SELECT * FROM homes_access_products WHERE id = $1 AND tenant_id = $2 AND status = 'active'", [input.productId, input.tenantId]);
  if (!productRow) throw new Error("Homes access product is not active.");
  const product = mapProduct(productRow);
  if (input.source === "payment_evidence") {
    const evidence = await db.queryOne<{ status: string; participant_id: string }>("SELECT status, participant_id FROM homes_access_payment_evidence WHERE id = $1 AND tenant_id = $2", [input.paymentEvidenceId ?? "", input.tenantId]);
    if (!evidence || evidence.status !== "confirmed" || evidence.participant_id !== input.participantId) throw new Error("Confirmed provider-owned payment evidence is required for this grant source.");
  }
  const reviewDigest = sha256(JSON.stringify({ participantId: input.participantId, productId: product.id, productVersion: product.version, durationHours: product.durationHours, benefits: product.benefits, source: input.source, paymentEvidenceId: input.paymentEvidenceId ?? null }));
  let row = await db.queryOne<GrantRow>("SELECT * FROM homes_access_grants WHERE tenant_id = $1 AND participant_id = $2 AND product_id = $3 AND product_version = $4 AND source = $5 AND review_digest = $6", [input.tenantId, input.participantId, product.id, product.version, input.source, reviewDigest]);
  const now = input.now ?? new Date().toISOString();
  if (!row) {
    const id = randomUUID();
    await db.execute(`INSERT INTO homes_access_grants (id,tenant_id,participant_id,product_id,product_version,benefits_json,source,payment_evidence_id,status,version,review_digest,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'pending_review',1,$9,$10,$11)`, [id, input.tenantId, input.participantId, product.id, product.version, JSON.stringify(product.benefits), input.source, input.paymentEvidenceId ?? null, reviewDigest, now, now]);
    row = await db.queryOne<GrantRow>("SELECT * FROM homes_access_grants WHERE id = $1", [id]);
    await accessEvent(db, { tenantId: input.tenantId, grantId: id, participantId: input.participantId, actorId: input.actorId, eventType: "grant_review_created", version: 1, sourceEventId: input.sourceEventId, traceId: input.traceId, metadata: { source: input.source }, now });
  }
  if (!row) throw new Error("Homes access grant creation did not converge.");
  const grant = mapGrant(row); const summary = `Activate ${product.code} v${product.version} for ${product.durationHours} hours with: ${product.benefits.join(", ")}. Ordinary relevant matching stays free; these benefits cannot make an irrelevant listing relevant. No recurring renewal.`;
  const open = await findOpenDomainConfirmation(db, ACCESS_CONFIRMATION, { tenantId: input.tenantId, actorId: input.actorId, subjectId: grant.id, sessionId: input.conversationIdentity, actionType: "activate_access_grant" });
  if (open) return { grant, summary: open.confirmation.displayedSummary, token: open.token };
  const confirmation = await createDomainConfirmation(db, ACCESS_CONFIRMATION, { tenantId: input.tenantId, actionType: "activate_access_grant", actorId: input.actorId, subjectType: "homes_access_grant", subjectId: grant.id, sessionId: input.conversationIdentity, payload: { grantId: grant.id, participantId: grant.participantId, productId: grant.productId, productVersion: grant.productVersion, grantVersion: grant.version, reviewDigest: grant.reviewDigest, durationHours: product.durationHours, benefits: grant.benefits }, displayedSummary: summary, expiresAt: input.expiresAt, idempotencyKey: `homes-access:${grant.id}:v${grant.version}:${grant.reviewDigest}`, now });
  return { grant, summary, token: confirmation.token };
}

export async function confirmHomesAccessGrant(db: AppDatabase, input: { enabled: boolean; tenantId: string; grantId: string; participantId: string; actorId: string; conversationIdentity: string; token: string; confirmationEventId: string; traceId: string; now?: string }): Promise<HomesAccessGrant> {
  if (!input.enabled) throw new Error("Homes urgency access is disabled. No grant was activated.");
  return await db.transaction(async (transaction) => {
    const now = input.now ?? new Date().toISOString();
    const confirmation = await claimDomainConfirmation(transaction, ACCESS_CONFIRMATION, { tenantId: input.tenantId, token: input.token, actorId: input.actorId, subjectId: input.grantId, sessionId: input.conversationIdentity, confirmationEventId: input.confirmationEventId, now });
    const row = await transaction.queryOne<GrantRow>("SELECT * FROM homes_access_grants WHERE id = $1 AND tenant_id = $2 AND participant_id = $3 FOR UPDATE", [input.grantId, input.tenantId, input.participantId]);
    if (!row || row.status !== "pending_review" || row.version !== confirmation.payload.grantVersion || row.review_digest !== confirmation.payload.reviewDigest || row.product_id !== confirmation.payload.productId) throw new Error("Homes access grant changed after review.");
    const expiresAt = new Date(Date.parse(now) + confirmation.payload.durationHours * 60 * 60_000).toISOString();
    await transaction.execute("UPDATE homes_access_grants SET status = 'active', starts_at = $1, expires_at = $2, activated_at = $3, version = version + 1, updated_at = $4 WHERE id = $5 AND status = 'pending_review'", [now, expiresAt, now, now, row.id]);
    await completeDomainConfirmation(transaction, ACCESS_CONFIRMATION, { tenantId: input.tenantId, id: confirmation.id, result: { grantId: row.id, status: "active", expiresAt }, now });
    await accessEvent(transaction, { tenantId: input.tenantId, grantId: row.id, participantId: input.participantId, actorId: input.actorId, eventType: "grant_activated", version: row.version + 1, sourceEventId: input.confirmationEventId, traceId: input.traceId, metadata: { deterministicExpiry: true }, now });
    return mapGrant((await transaction.queryOne<GrantRow>("SELECT * FROM homes_access_grants WHERE id = $1", [row.id]))!);
  });
}

export async function expireHomesAccessGrants(db: AppDatabase, tenantId: string, now = new Date().toISOString(), grantId?: string): Promise<number> {
  return await db.transaction(async (transaction) => {
    const rows = await transaction.query<GrantRow>("SELECT * FROM homes_access_grants WHERE tenant_id = $1 AND status = 'active' AND expires_at <= $2 AND ($3::text IS NULL OR id = $3) FOR UPDATE", [tenantId, now, grantId ?? null]);
    let expired = 0;
    for (const row of rows) {
      const changed = await transaction.execute("UPDATE homes_access_grants SET status = 'expired', version = version + 1, updated_at = $1 WHERE id = $2 AND status = 'active'", [now, row.id]);
      if (Number(changed.changes) !== 1) continue;
      expired += 1;
      await accessEvent(transaction, { tenantId, grantId: row.id, participantId: row.participant_id, actorId: "homes-scheduler", eventType: "grant_expired", version: row.version + 1, sourceEventId: `expire:${row.id}:${row.expires_at}`, traceId: `homes-access-expiry:${row.id}`, metadata: {}, now });
    }
    return expired;
  });
}
export async function revokeHomesAccessGrant(db: AppDatabase, input: { tenantId: string; grantId: string; participantId: string; actorId: string; sourceEventId: string; traceId: string; now?: string }): Promise<HomesAccessGrant> { const now = input.now ?? new Date().toISOString(); const changed = await db.execute("UPDATE homes_access_grants SET status = 'revoked', revoked_at = $1, version = version + 1, updated_at = $2 WHERE id = $3 AND tenant_id = $4 AND participant_id = $5 AND status IN ('pending_review','active')", [now, now, input.grantId, input.tenantId, input.participantId]); if (Number(changed.changes) !== 1) throw new Error("Homes access grant is not revocable."); const row = (await db.queryOne<GrantRow>("SELECT * FROM homes_access_grants WHERE id = $1", [input.grantId]))!; await accessEvent(db, { tenantId: input.tenantId, grantId: row.id, participantId: row.participant_id, actorId: input.actorId, eventType: "grant_revoked", version: row.version, sourceEventId: input.sourceEventId, traceId: input.traceId, metadata: {}, now }); return mapGrant(row); }

function validBenefits(value: HomesAccessBenefit[]): boolean { return Array.isArray(value) && value.length > 0 && value.length <= 4 && new Set(value).size === value.length && value.every((item) => ["instant_alerts", "early_access", "priority_processing", "additional_active_searches"].includes(item)); }
function mapProduct(row: ProductRow): HomesAccessProduct { return { id: row.id, tenantId: row.tenant_id, code: row.code, version: row.version, durationHours: row.duration_hours, benefits: JSON.parse(row.benefits_json), status: row.status, createdAt: row.created_at, updatedAt: row.updated_at }; }
function mapGrant(row: GrantRow): HomesAccessGrant { return { id: row.id, tenantId: row.tenant_id, participantId: row.participant_id, productId: row.product_id, productVersion: row.product_version, benefits: JSON.parse(row.benefits_json), source: row.source, ...(row.payment_evidence_id ? { paymentEvidenceId: row.payment_evidence_id } : {}), status: row.status, version: row.version, reviewDigest: row.review_digest, ...(row.starts_at ? { startsAt: row.starts_at } : {}), ...(row.expires_at ? { expiresAt: row.expires_at } : {}), ...(row.activated_at ? { activatedAt: row.activated_at } : {}), ...(row.revoked_at ? { revokedAt: row.revoked_at } : {}), createdAt: row.created_at, updatedAt: row.updated_at }; }
async function accessEvent(db: AppDatabase, input: { tenantId: string; grantId: string; participantId: string; actorId: string; eventType: string; version: number; sourceEventId: string; traceId: string; metadata: Record<string, unknown>; now: string }): Promise<void> { await db.execute("INSERT INTO homes_access_events (id,tenant_id,grant_id,participant_id,actor_id,event_type,grant_version,source_event_id,trace_id,metadata_json,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING", [randomUUID(), input.tenantId, input.grantId, input.participantId, input.actorId, input.eventType, input.version, input.sourceEventId, input.traceId, JSON.stringify(input.metadata), input.now]); }
function sha256(value: string): string { return createHash("sha256").update(value).digest("hex"); }
