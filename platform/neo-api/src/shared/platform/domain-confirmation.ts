import { createHash, randomUUID, timingSafeEqual } from "node:crypto";

import type { AppDatabase } from "../db";
import type { VersionedContractId } from "./domain-tools";

export const DOMAIN_CONFIRMATION_REGISTRATION_VERSION = "neo-domain-confirmation-registration-v1" as const;
export type PlatformConfirmationStatus = "awaiting_confirmation" | "executing" | "completed" | "cancelled" | "rejected" | "expired" | "invalidated";

export type DomainConfirmationCodec<TPayload> = {
  payloadSchemaVersion: VersionedContractId;
  validate(payload: TPayload): void;
};

export type DomainConfirmationRegistration<TDomain extends string, TAction extends string, TPayload> = {
  schemaVersion: typeof DOMAIN_CONFIRMATION_REGISTRATION_VERSION;
  domain: TDomain;
  actionContractVersion: VersionedContractId;
  codecs: Record<TAction, DomainConfirmationCodec<TPayload>>;
};

export type PlatformConfirmation<TDomain extends string = string, TAction extends string = string, TPayload = unknown> = {
  id: string;
  tenantId: string;
  domain: TDomain;
  actionType: TAction;
  actionContractVersion: VersionedContractId;
  payloadSchemaVersion: VersionedContractId;
  actorId: string;
  subjectType: string;
  subjectId: string;
  sessionId: string;
  payload: TPayload;
  payloadDigest: string;
  displayedSummary: string;
  status: PlatformConfirmationStatus;
  expiresAt: string;
  confirmationEventId?: string;
  confirmationDigest?: string;
  idempotencyKey: string;
  result?: unknown;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
};

type ConfirmationRow = {
  id: string; tenant_id: string; domain: string; action_type: string; action_contract_version: string; payload_schema_version: string;
  actor_id: string; subject_type: string; subject_id: string; session_id: string; canonical_payload_json: string; payload_digest: string;
  displayed_summary: string; status: PlatformConfirmationStatus; expires_at: string; confirmation_event_id: string | null;
  confirmation_digest: string | null; idempotency_key: string; result_json: string | null; created_at: string; updated_at: string; completed_at: string | null;
};

export class PlatformDomainConfirmationError extends Error {
  constructor(public readonly code: "invalid_registration" | "unknown_action" | "not_found" | "binding_mismatch" | "invalid_token" | "not_open" | "expired" | "duplicate", message: string) {
    super(message);
    this.name = "PlatformDomainConfirmationError";
  }
}

export function defineDomainConfirmationRegistration<const TDomain extends string, const TAction extends string, TPayload>(
  registration: DomainConfirmationRegistration<TDomain, TAction, TPayload>,
): DomainConfirmationRegistration<TDomain, TAction, TPayload> {
  if (!registration.domain.trim() || !isVersion(registration.actionContractVersion) || Object.keys(registration.codecs).length === 0
    || Object.values(registration.codecs as Record<string, DomainConfirmationCodec<TPayload>>).some((codec) => !isVersion(codec.payloadSchemaVersion))) {
    throw new PlatformDomainConfirmationError("invalid_registration", "Confirmation registration requires stable domain, action, and payload contracts.");
  }
  return registration;
}

export async function createDomainConfirmation<TDomain extends string, TAction extends string, TPayload>(
  db: AppDatabase,
  registration: DomainConfirmationRegistration<TDomain, TAction, TPayload>,
  input: { tenantId: string; actionType: TAction; actorId: string; subjectType?: string; subjectId: string; sessionId: string; payload: TPayload; displayedSummary: string; expiresAt: string; idempotencyKey: string; now?: string; supersedeScope?: "session_action" | "subject_action" },
): Promise<{ confirmation: PlatformConfirmation<TDomain, TAction, TPayload>; token: string }> {
  const codec = registration.codecs[input.actionType];
  if (!codec) throw new PlatformDomainConfirmationError("unknown_action", `Action ${input.actionType} has no ${registration.domain} confirmation codec.`);
  assertScope(input);
  codec.validate(structuredClone(input.payload));
  const now = input.now ?? new Date().toISOString();
  const id = randomUUID();
  const canonicalPayload = canonicalJson(input.payload);
  const subjectType = input.subjectType ?? "domain_subject";
  const payloadDigest = confirmationPayloadDigest({ ...input, domain: registration.domain }, canonicalPayload);
  try {
    await db.transaction(async (transaction) => {
      await transaction.execute(
        `UPDATE platform_pending_confirmations SET status = 'cancelled', updated_at = $1
         WHERE tenant_id = $2 AND domain = $3 AND session_id = $4 AND action_type = $5 AND status = 'awaiting_confirmation'
           AND ($6::text IS NULL OR subject_id = $6)
           AND (subject_type = 'neo_procedure_run') = ($7::text = 'neo_procedure_run')`,
        [now, input.tenantId, registration.domain, input.sessionId, input.actionType,
          input.supersedeScope === "subject_action" ? input.subjectId : null, subjectType],
      );
      await transaction.execute(
        `INSERT INTO platform_pending_confirmations (
           id, tenant_id, domain, action_type, action_contract_version, payload_schema_version, actor_id, subject_type, subject_id,
           session_id, canonical_payload_json, payload_digest, displayed_summary, status, expires_at, idempotency_key, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'awaiting_confirmation', $14, $15, $16, $17)`,
        [id, input.tenantId, registration.domain, input.actionType, registration.actionContractVersion, codec.payloadSchemaVersion,
          input.actorId, subjectType, input.subjectId, input.sessionId, canonicalPayload, payloadDigest, input.displayedSummary, input.expiresAt,
          input.idempotencyKey, now, now],
      );
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw new PlatformDomainConfirmationError("duplicate", "Confirmation idempotency key has already been used.");
    throw error;
  }
  const confirmation = await getDomainConfirmation(db, registration, { tenantId: input.tenantId, id });
  return { confirmation, token: domainConfirmationToken(confirmation) };
}

export async function claimDomainConfirmation<TDomain extends string, TAction extends string, TPayload>(
  db: AppDatabase,
  registration: DomainConfirmationRegistration<TDomain, TAction, TPayload>,
  input: { tenantId: string; token: string; actorId: string; subjectId: string; sessionId: string; confirmationEventId: string; now?: string },
): Promise<PlatformConfirmation<TDomain, TAction, TPayload>> {
  const now = input.now ?? new Date().toISOString();
  const current = await readBoundDomainConfirmation(db, registration, input);
  if (current.status !== "awaiting_confirmation") throw new PlatformDomainConfirmationError("not_open", "Confirmation is no longer open.");
  if (current.expiresAt <= now) {
    await db.execute("UPDATE platform_pending_confirmations SET status = 'expired', updated_at = $1 WHERE id = $2 AND status = 'awaiting_confirmation'", [now, current.id]);
    throw new PlatformDomainConfirmationError("expired", "Confirmation has expired.");
  }
  const confirmationDigest = digest([input.confirmationEventId, current.payloadDigest, current.idempotencyKey].join("\n"));
  const changed = await db.execute(
    `UPDATE platform_pending_confirmations SET status = 'executing', confirmation_event_id = $1, confirmation_digest = $2, claimed_at = $3::text::timestamptz, updated_at = $3
     WHERE id = $4 AND tenant_id = $5 AND domain = $6 AND status = 'awaiting_confirmation'`,
    [input.confirmationEventId, confirmationDigest, now, current.id, input.tenantId, registration.domain],
  );
  if (Number(changed.changes) !== 1) throw new PlatformDomainConfirmationError("not_open", "Confirmation was already claimed.");
  return await getDomainConfirmation(db, registration, { tenantId: input.tenantId, id: current.id });
}

export async function readBoundDomainConfirmation<TDomain extends string, TAction extends string, TPayload>(
  db: AppDatabase,
  registration: DomainConfirmationRegistration<TDomain, TAction, TPayload>,
  input: { tenantId: string; token: string; actorId: string; subjectId: string; sessionId: string },
): Promise<PlatformConfirmation<TDomain, TAction, TPayload>> {
  const parsed = parseConfirmationToken(input.token);
  if (!parsed || parsed.domain !== registration.domain) throw new PlatformDomainConfirmationError("invalid_token", "Confirmation token is invalid.");
  const current = await getDomainConfirmation(db, registration, { tenantId: input.tenantId, id: parsed.id });
  if (current.actorId !== input.actorId || current.subjectId !== input.subjectId || current.sessionId !== input.sessionId || current.actionType !== parsed.actionType
    || !safeEqual(current.payloadDigest, parsed.payloadDigest)) {
    throw new PlatformDomainConfirmationError("binding_mismatch", "Confirmation does not match the exact actor, subject, session, action, and payload.");
  }
  return current;
}

export async function completeDomainConfirmation<TDomain extends string, TAction extends string, TPayload>(
  db: AppDatabase,
  registration: DomainConfirmationRegistration<TDomain, TAction, TPayload>,
  input: { tenantId: string; id: string; result: unknown; now?: string },
): Promise<PlatformConfirmation<TDomain, TAction, TPayload>> {
  const now = input.now ?? new Date().toISOString();
  const changed = await db.execute(
    `UPDATE platform_pending_confirmations SET status = 'completed', result_json = $1, completed_at = $2, updated_at = $3
     WHERE id = $4 AND tenant_id = $5 AND domain = $6 AND status = 'executing'`,
    [canonicalJson(input.result), now, now, input.id, input.tenantId, registration.domain],
  );
  if (Number(changed.changes) !== 1) throw new PlatformDomainConfirmationError("not_open", "Only a claimed confirmation can complete.");
  return await getDomainConfirmation(db, registration, { tenantId: input.tenantId, id: input.id });
}

export async function getDomainConfirmation<TDomain extends string, TAction extends string, TPayload>(
  db: AppDatabase,
  registration: DomainConfirmationRegistration<TDomain, TAction, TPayload>,
  scope: { tenantId: string; id: string },
): Promise<PlatformConfirmation<TDomain, TAction, TPayload>> {
  const row = await db.queryOne<ConfirmationRow>(
    "SELECT * FROM platform_pending_confirmations WHERE id = $1 AND tenant_id = $2 AND domain = $3",
    [scope.id, scope.tenantId, registration.domain],
  );
  if (!row) throw new PlatformDomainConfirmationError("not_found", "Domain confirmation was not found in the requested scope.");
  const codec = registration.codecs[row.action_type as TAction];
  if (!codec || row.action_contract_version !== registration.actionContractVersion || row.payload_schema_version !== codec.payloadSchemaVersion) {
    throw new PlatformDomainConfirmationError("binding_mismatch", "Stored confirmation contract is not registered by this domain module.");
  }
  const payload = JSON.parse(row.canonical_payload_json) as TPayload;
  codec.validate(structuredClone(payload));
  return {
    id: row.id, tenantId: row.tenant_id, domain: registration.domain, actionType: row.action_type as TAction,
    actionContractVersion: row.action_contract_version as VersionedContractId, payloadSchemaVersion: row.payload_schema_version as VersionedContractId,
    actorId: row.actor_id, subjectType: row.subject_type, subjectId: row.subject_id, sessionId: row.session_id, payload, payloadDigest: row.payload_digest,
    displayedSummary: row.displayed_summary, status: row.status, expiresAt: row.expires_at,
    ...(row.confirmation_event_id ? { confirmationEventId: row.confirmation_event_id } : {}),
    ...(row.confirmation_digest ? { confirmationDigest: row.confirmation_digest } : {}), idempotencyKey: row.idempotency_key,
    ...(row.result_json ? { result: JSON.parse(row.result_json) } : {}), createdAt: row.created_at, updatedAt: row.updated_at,
    ...(row.completed_at ? { completedAt: row.completed_at } : {}),
  };
}

export async function findOpenDomainConfirmation<TDomain extends string, TAction extends string, TPayload>(
  db: AppDatabase,
  registration: DomainConfirmationRegistration<TDomain, TAction, TPayload>,
  input: { tenantId: string; actorId: string; subjectId: string; sessionId: string; actionType: TAction },
): Promise<{ confirmation: PlatformConfirmation<TDomain, TAction, TPayload>; token: string } | undefined> {
  const row = await db.queryOne<{ id: string }>(
    `SELECT id FROM platform_pending_confirmations
     WHERE tenant_id = $1 AND domain = $2 AND actor_id = $3 AND subject_id = $4 AND session_id = $5
       AND action_type = $6 AND status = 'awaiting_confirmation'
     ORDER BY created_at DESC, id DESC LIMIT 1`,
    [input.tenantId, registration.domain, input.actorId, input.subjectId, input.sessionId, input.actionType],
  );
  if (!row) return undefined;
  const confirmation = await getDomainConfirmation(db, registration, { tenantId: input.tenantId, id: row.id });
  return { confirmation, token: domainConfirmationToken(confirmation) };
}

export async function cancelDomainConfirmation<TDomain extends string, TAction extends string, TPayload>(
  db: AppDatabase,
  registration: DomainConfirmationRegistration<TDomain, TAction, TPayload>,
  input: { tenantId: string; token: string; actorId: string; subjectId: string; sessionId: string; now?: string },
): Promise<PlatformConfirmation<TDomain, TAction, TPayload>> {
  const parsed = parseConfirmationToken(input.token);
  if (!parsed || parsed.domain !== registration.domain) throw new PlatformDomainConfirmationError("invalid_token", "Confirmation token is invalid.");
  const current = await getDomainConfirmation(db, registration, { tenantId: input.tenantId, id: parsed.id });
  if (current.actorId !== input.actorId || current.subjectId !== input.subjectId || current.sessionId !== input.sessionId
    || current.actionType !== parsed.actionType || !safeEqual(current.payloadDigest, parsed.payloadDigest)) {
    throw new PlatformDomainConfirmationError("binding_mismatch", "Confirmation does not match the exact actor, subject, session, action, and payload.");
  }
  if (current.status !== "awaiting_confirmation") throw new PlatformDomainConfirmationError("not_open", "Confirmation is no longer open.");
  const changed = await db.execute(
    "UPDATE platform_pending_confirmations SET status = 'cancelled', updated_at = $1 WHERE id = $2 AND tenant_id = $3 AND domain = $4 AND status = 'awaiting_confirmation'",
    [input.now ?? new Date().toISOString(), current.id, input.tenantId, registration.domain],
  );
  if (Number(changed.changes) !== 1) throw new PlatformDomainConfirmationError("not_open", "Confirmation is no longer open.");
  return await getDomainConfirmation(db, registration, { tenantId: input.tenantId, id: current.id });
}

export function domainConfirmationToken(confirmation: PlatformConfirmation): string {
  return `confirm:${confirmation.domain}:${confirmation.actionType}:${confirmation.id}:${confirmation.payloadDigest}`;
}

/** Recheck the stored payload and, once claimed, its binding to the confirmation event. */
export function verifyDomainConfirmationDigests(confirmation: PlatformConfirmation): boolean {
  if (!safeEqual(confirmation.payloadDigest, confirmationPayloadDigest(confirmation))) return false;
  if (!confirmation.confirmationEventId || !confirmation.confirmationDigest) {
    return !confirmation.confirmationEventId && !confirmation.confirmationDigest && confirmation.status === "awaiting_confirmation";
  }
  const expected = digest([confirmation.confirmationEventId, confirmation.payloadDigest, confirmation.idempotencyKey].join("\n"));
  return safeEqual(confirmation.confirmationDigest, expected);
}

function confirmationPayloadDigest(
  input: Pick<PlatformConfirmation, "domain" | "actionType" | "actorId" | "subjectId" | "sessionId" | "payload">,
  canonicalPayload = canonicalJson(input.payload),
): string {
  return digest([input.domain, input.actionType, input.actorId, input.subjectId, input.sessionId, canonicalPayload].join("\n"));
}

function parseConfirmationToken(value: string): { domain: string; actionType: string; id: string; payloadDigest: string } | undefined {
  const match = value.match(/^confirm:([a-z][a-z0-9-]*):([a-z][a-z0-9_]*):([0-9a-f-]{36}):([0-9a-f]{64})$/i);
  return match ? { domain: match[1], actionType: match[2], id: match[3], payloadDigest: match[4] } : undefined;
}

function assertScope(input: { tenantId: string; actorId: string; subjectId: string; sessionId: string; displayedSummary: string; expiresAt: string; idempotencyKey: string }): void {
  if (![input.tenantId, input.actorId, input.subjectId, input.sessionId, input.displayedSummary, input.expiresAt, input.idempotencyKey].every((value) => value.trim())) {
    throw new PlatformDomainConfirmationError("invalid_registration", "Confirmation scope, summary, expiry, and idempotency must be explicit.");
  }
}

function canonicalJson(value: unknown): string { return JSON.stringify(canonicalValue(value)); }
function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).filter(([, item]) => item !== undefined)
    .sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, canonicalValue(item)]));
}
function digest(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left); const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}
function isVersion(value: string): value is VersionedContractId { return /^[a-z][a-z0-9-]*-v[1-9][0-9]*$/.test(value); }
function isUniqueViolation(error: unknown): boolean { return /unique|duplicate|23505/i.test(error instanceof Error ? error.message : String(error)); }
