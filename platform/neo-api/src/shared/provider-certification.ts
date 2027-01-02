import { createHash, randomUUID } from "node:crypto";

import { insertAuditLogAsync, type AuditActor } from "./audit";
import type { AppDatabase } from "./db";
import { pendingAdminSignInChallengeId } from "../commerce/admin-auth";
import { pendingBuyerOrderSignInChallengeId } from "../commerce/buyer-auth";
import { pendingSellerSignInChallengeId } from "../commerce/seller-auth";
import { pendingCreatorSignInChallengeId } from "./creator-auth";
import { canonicalParticipantPhoneKeyOf } from "./identity";
import { apiUrl, isRemoteDeployedEnv, type RuntimeEnv } from "./env";
import { isClosedBetaPhoneAuthorized, type ClosedBetaPolicy } from "./closed-beta";
import type { PaymentProvider } from "./payments";
import type { PayoutProvider } from "./payout-provider";
import type { LogisticsProvider } from "./shipments";
import type { UploadStorage } from "./uploads";
import type { WhatsAppOutboundMessage, WhatsAppProvider } from "./whatsapp-contracts";
import type { NinVerificationProvider } from "./nin-verification";

export const PROVIDER_CAPABILITIES = ["whatsapp", "meta_catalogue", "payment", "refund", "logistics", "object_storage", "identity", "payout"] as const;
export type ProviderCapability = (typeof PROVIDER_CAPABILITIES)[number];

export const PROVIDER_CERTIFICATION_CHECKS = [
  "credential_validation",
  "credential_rotation",
  "callback_routing",
  "callback_signature",
  "duplicate_delivery",
  "timeout",
  "retry",
  "ambiguous_outcome",
  "reconciliation",
  "provider_outage",
  "recovery",
  "rollback",
] as const;
export type ProviderCertificationCheckName = (typeof PROVIDER_CERTIFICATION_CHECKS)[number];
export type ProviderCertificationCheckStatus = "passed" | "failed";

export type ProviderCertificationTarget = {
  environment: string;
  capability: ProviderCapability;
  provider: string;
  adapterVersion: string;
  credentialVersion: string;
  callbackUrl?: string;
};

export type ProviderCertificationCheck = {
  name: ProviderCertificationCheckName;
  status: ProviderCertificationCheckStatus;
  evidence: unknown;
  observedAt: string;
};

type CertificationRunRow = {
  id: string;
  idempotency_key: string;
  environment: string;
  capability: ProviderCapability;
  provider: string;
  adapter_version: string;
  credential_version: string;
  callback_url: string | null;
  status: "passed" | "failed";
  failure_summary: string | null;
  initiated_by_type: string;
  initiated_by_id: string;
  started_at: string;
  completed_at: string;
  expires_at: string | null;
  created_at: string;
};

type CertificationCheckRow = {
  id: string;
  certification_run_id: string;
  check_name: ProviderCertificationCheckName;
  status: ProviderCertificationCheckStatus;
  evidence_json: string;
  observed_at: string;
  created_at: string;
};

export type ProviderCertificationRun = {
  id: string;
  idempotencyKey: string;
  target: ProviderCertificationTarget;
  status: "passed" | "failed";
  failureSummary?: string;
  initiatedBy: { actorType: string; actorId: string };
  startedAt: string;
  completedAt: string;
  expiresAt?: string;
  checks: ProviderCertificationCheck[];
  revokedAt?: string;
  revocationReason?: string;
};

export type ProviderCertificationGate = {
  required: boolean;
  target: ProviderCertificationTarget;
};

export function providerCertificationGate(env: RuntimeEnv, target: ProviderCertificationTarget): ProviderCertificationGate {
  return {
    required: isRemoteDeployedEnv(env) && !["mock", "mock-hosted", "manual", "disabled"].includes(target.provider),
    target,
  };
}

const CALLBACK_CAPABILITIES = new Set<ProviderCapability>(["whatsapp", "payment", "refund", "logistics", "payout"]);
const STORAGE_CHECKS = new Set<ProviderCertificationCheckName>([
  "credential_validation", "credential_rotation", "duplicate_delivery", "timeout", "retry", "provider_outage", "recovery", "rollback",
]);
const MAX_CERTIFICATION_AGE_MS = 90 * 24 * 60 * 60_000;

export function requiredCertificationChecks(capability: ProviderCapability): ProviderCertificationCheckName[] {
  return capability === "object_storage" || capability === "identity"
    ? PROVIDER_CERTIFICATION_CHECKS.filter((check) => STORAGE_CHECKS.has(check))
    : [...PROVIDER_CERTIFICATION_CHECKS];
}

export async function recordProviderCertification(
  db: AppDatabase,
  input: {
    actor: AuditActor;
    idempotencyKey: string;
    target: ProviderCertificationTarget;
    checks: ProviderCertificationCheck[];
    startedAt: string;
    completedAt: string;
    expiresAt: string;
  },
): Promise<ProviderCertificationRun> {
  const target = normalizeTarget(input.target);
  const idempotencyKey = safeIdentifier(input.idempotencyKey, "Certification idempotency key", 160);
  const startedAt = validTimestamp(input.startedAt, "Certification start time");
  const completedAt = validTimestamp(input.completedAt, "Certification completion time");
  if (Date.parse(completedAt) < Date.parse(startedAt)) throw new Error("Certification completion cannot precede its start.");
  const required = requiredCertificationChecks(target.capability);
  const checks = normalizeChecks(input.checks, required);
  const failed = checks.filter((check) => check.status === "failed");
  const status = failed.length === 0 ? "passed" as const : "failed" as const;
  const expiresAt = status === "passed" ? validTimestamp(input.expiresAt, "Certification expiry") : undefined;
  if (expiresAt && (Date.parse(expiresAt) <= Date.parse(completedAt) || Date.parse(expiresAt) - Date.parse(completedAt) > MAX_CERTIFICATION_AGE_MS)) {
    throw new Error("Certification expiry must be after completion and no more than 90 days later.");
  }
  const failureSummary = status === "failed" ? `Failed checks: ${failed.map((check) => check.name).join(", ")}.` : undefined;
  const signature = targetSignature(target, checks, startedAt, completedAt, expiresAt, status);

  return await db.withAdvisoryLock(`provider-certification:${idempotencyKey}`, async () => await db.transaction(async (transaction) => {
    const existing = await transaction.queryOne<CertificationRunRow>("SELECT * FROM provider_certification_runs WHERE idempotency_key = $1", [idempotencyKey]);
    if (existing) {
      const run = await getProviderCertificationRun(transaction, existing.id);
      const existingSignature = targetSignature(run.target, run.checks, run.startedAt, run.completedAt, run.expiresAt, run.status);
      if (signature !== existingSignature) throw new Error("Certification idempotency key was already used with different evidence.");
      return run;
    }

    const id = randomUUID();
    const now = new Date().toISOString();
    await transaction.execute(
      `INSERT INTO provider_certification_runs (
        id, idempotency_key, environment, capability, provider, adapter_version, credential_version, callback_url,
        status, failure_summary, initiated_by_type, initiated_by_id, started_at, completed_at, expires_at, created_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
      [id, idempotencyKey, target.environment, target.capability, target.provider, target.adapterVersion, target.credentialVersion,
        target.callbackUrl ?? null, status, failureSummary ?? null, input.actor.actorType, input.actor.actorId, startedAt, completedAt, expiresAt ?? null, now],
    );
    for (const check of checks) {
      await transaction.execute(
        `INSERT INTO provider_certification_checks (
          id, certification_run_id, check_name, status, evidence_json, observed_at, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [randomUUID(), id, check.name, check.status, JSON.stringify(sanitizeEvidence(check.evidence)), check.observedAt, now],
      );
    }
    const run = await getProviderCertificationRun(transaction, id);
    await insertAuditLogAsync(transaction, {
      actor: input.actor,
      action: "provider.certification_recorded",
      entityType: "provider_certification_run",
      entityId: id,
      before: null,
      after: certificationAuditSnapshot(run),
    });
    return run;
  }));
}

export async function revokeProviderCertification(
  db: AppDatabase,
  input: { actor: AuditActor; certificationRunId: string; reason: string; revokedAt?: string },
): Promise<ProviderCertificationRun> {
  const reason = requiredText(input.reason, "Certification revocation reason", 500);
  const revokedAt = input.revokedAt ? validTimestamp(input.revokedAt, "Certification revocation time") : new Date().toISOString();
  return await db.transaction(async (transaction) => {
    const before = await getProviderCertificationRun(transaction, input.certificationRunId);
    if (before.revokedAt) return before;
    await transaction.execute(
      `INSERT INTO provider_certification_revocations (id, certification_run_id, reason, actor_type, actor_id, revoked_at, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING`,
      [randomUUID(), before.id, reason, input.actor.actorType, input.actor.actorId, revokedAt, revokedAt],
    );
    const after = await getProviderCertificationRun(transaction, before.id);
    await insertAuditLogAsync(transaction, {
      actor: input.actor,
      action: "provider.certification_revoked",
      entityType: "provider_certification_run",
      entityId: before.id,
      before: certificationAuditSnapshot(before),
      after: certificationAuditSnapshot(after),
    });
    return after;
  });
}

export async function getProviderCertificationRun(db: AppDatabase, id: string): Promise<ProviderCertificationRun> {
  const row = await db.queryOne<CertificationRunRow & { revoked_at: string | null; revocation_reason: string | null }>(
    `SELECT r.*, v.revoked_at, v.reason AS revocation_reason
     FROM provider_certification_runs r
     LEFT JOIN provider_certification_revocations v ON v.certification_run_id = r.id
     WHERE r.id = $1`,
    [id],
  );
  if (!row) throw new Error(`Provider certification run not found: ${id}`);
  const checks = await db.query<CertificationCheckRow>(
    "SELECT * FROM provider_certification_checks WHERE certification_run_id = $1 ORDER BY check_name, id",
    [id],
  );
  return mapRun(row, checks);
}

export async function validProviderCertification(
  db: AppDatabase,
  targetInput: ProviderCertificationTarget,
  now = new Date().toISOString(),
): Promise<ProviderCertificationRun | undefined> {
  const target = normalizeTarget(targetInput);
  const row = await db.queryOne<{ id: string }>(
    `SELECT r.id FROM provider_certification_runs r
     WHERE r.environment = $1 AND r.capability = $2 AND r.provider = $3
       AND r.adapter_version = $4 AND r.credential_version = $5
       AND ((r.callback_url = $6) OR (r.callback_url IS NULL AND $6 IS NULL))
       AND r.status = 'passed' AND r.expires_at > $7
       AND NOT EXISTS (SELECT 1 FROM provider_certification_revocations v WHERE v.certification_run_id = r.id)
     ORDER BY r.completed_at DESC, r.id DESC LIMIT 1`,
    [target.environment, target.capability, target.provider, target.adapterVersion, target.credentialVersion, target.callbackUrl ?? null, validTimestamp(now, "Certification lookup time")],
  );
  return row ? await getProviderCertificationRun(db, row.id) : undefined;
}

export class ProviderCertificationRequiredError extends Error {}

export async function assertProviderCertification(db: AppDatabase, gate: ProviderCertificationGate): Promise<void> {
  if (!gate.required) return;
  if (!await validProviderCertification(db, gate.target)) {
    const target = normalizeTarget(gate.target);
    throw new ProviderCertificationRequiredError(`Provider capability ${target.capability}/${target.provider} is disabled because its exact environment, adapter, credential, and callback certification is missing, failed, expired, or revoked.`);
  }
}

export async function providerCertificationOperationsPage(db: AppDatabase, environment?: string): Promise<ProviderCertificationRun[]> {
  const rows = await db.query<CertificationRunRow & { revoked_at: string | null; revocation_reason: string | null }>(
    `SELECT r.*, v.revoked_at, v.reason AS revocation_reason
     FROM provider_certification_runs r
     LEFT JOIN provider_certification_revocations v ON v.certification_run_id = r.id
     ${environment ? "WHERE r.environment = $1" : ""}
     ORDER BY r.completed_at DESC, r.id DESC ${environment ? "" : "LIMIT 200"}`,
    environment ? [safeIdentifier(environment, "Certification environment", 80)] : [],
  );
  if (!rows.length) return [];

  const checks = await db.query<CertificationCheckRow>(
    `SELECT * FROM provider_certification_checks
     WHERE certification_run_id = ANY($1::text[]) ORDER BY certification_run_id, check_name, id`,
    [rows.map(row => row.id)],
  );
  const byRun = new Map<string, CertificationCheckRow[]>();
  for (const check of checks) {
    const group = byRun.get(check.certification_run_id);
    if (group) group.push(check);
    else byRun.set(check.certification_run_id, [check]);
  }
  return rows.map(row => mapRun(row, byRun.get(row.id) ?? []));
}

type ProviderCertificationHealth = {
  capability: ProviderCapability;
  provider: string;
  required: boolean;
  certified: boolean;
  expiresAt?: string;
  targetSha256?: string;
};

export function providerCertificationTargetSha256(target: ProviderCertificationTarget): string {
  return createHash("sha256").update(JSON.stringify(normalizeTarget(target))).digest("hex");
}

export async function providerCertificationHealth(
  db: AppDatabase,
  env: RuntimeEnv,
  targets: Record<ProviderCapability, ProviderCertificationTarget>,
): Promise<ProviderCertificationHealth[]> {
  const health: ProviderCertificationHealth[] = [];
  for (const capability of PROVIDER_CAPABILITIES) {
    const target = targets[capability];
    const gate = providerCertificationGate(env, target);
    const certification = gate.required ? await validProviderCertification(db, target) : undefined;
    health.push({
      capability, provider: target.provider, required: gate.required, certified: !gate.required || Boolean(certification),
      expiresAt: certification?.expiresAt,
      ...(env.APP_ENV === "staging" ? { targetSha256: providerCertificationTargetSha256(target) } : {}),
    });
  }
  return health;
}

export function providerCertificationTargetsFromEnv(env: RuntimeEnv, providers: { whatsapp: string; payment: string; logistics: string; identity?: string; payout: string }): Record<ProviderCapability, ProviderCertificationTarget> {
  const environment = env.PROVIDER_CERTIFICATION_ENVIRONMENT ?? env.APP_ENV;
  const callbackBase = apiUrl(env);
  const paymentProvider = providers.payment;
  const logisticsProvider = providers.logistics;
  const metaCredentialVersion = env.META_CREDENTIAL_VERSION ?? "unversioned";
  const paymentCredentialVersion = env.PAYMENT_CREDENTIAL_VERSION ?? "unversioned";
  return {
    whatsapp: target(environment, "whatsapp", providers.whatsapp, `meta-graph-${env.META_GRAPH_API_VERSION ?? "v25.0"}:neo-v1`, metaCredentialVersion, callback(callbackBase, "/webhooks/whatsapp")),
    meta_catalogue: target(environment, "meta_catalogue", "meta", `meta-commerce-${env.META_GRAPH_API_VERSION ?? "v25.0"}:neo-v1`, metaCredentialVersion),
    payment: target(environment, "payment", paymentProvider, `${paymentProvider}:payments-v1`, paymentCredentialVersion, callback(callbackBase, `/webhooks/${paymentProvider}`)),
    refund: target(environment, "refund", paymentProvider, `${paymentProvider}:refunds-v1`, paymentCredentialVersion, callback(callbackBase, `/webhooks/${paymentProvider}`)),
    logistics: target(environment, "logistics", logisticsProvider, `${logisticsProvider}:logistics-v1`, env.LOGISTICS_CREDENTIAL_VERSION ?? "unversioned", callback(callbackBase, `/webhooks/${logisticsProvider}`)),
    object_storage: target(environment, "object_storage", "minio", "minio-object-storage-v2", env.UPLOAD_CREDENTIAL_VERSION ?? "unversioned"),
    identity: target(environment, "identity", providers.identity ?? (env.MOCK_NIN_PROVIDER ? "mock" : env.NIN_PROVIDER ?? "dojah"), `${providers.identity ?? (env.NIN_PROVIDER ?? "dojah")}:nin-identity-v1`, env.IDENTITY_CREDENTIAL_VERSION ?? "unversioned"),
    payout: target(environment, "payout", providers.payout, `${providers.payout}:payouts-v1`, env.PAYOUT_CREDENTIAL_VERSION ?? "unversioned", callback(callbackBase, providers.payout === "paystack" ? "/webhooks/paystack" : "/webhooks/payout")),
  };
}

export function createCertifiedNinProvider(db: AppDatabase, provider: NinVerificationProvider, gate: ProviderCertificationGate, closedBeta?: ClosedBetaPolicy): NinVerificationProvider {
  return {
    name: provider.name,
    async verifyNin(input) {
      if (!input.subjectPhone || !await isClosedBetaPhoneAuthorized(db, closedBeta, input.subjectPhone)) await assertProviderCertification(db, gate);
      return await provider.verifyNin(input);
    },
  };
}

export function assertProviderCertificationEvidenceTarget(
  evidence: { capability?: unknown; target?: unknown },
  expectedTargetInput: ProviderCertificationTarget,
): void {
  const expectedTarget = normalizeTarget(expectedTargetInput);
  if (evidence.capability !== expectedTarget.capability) {
    throw new Error("Certification evidence capability must exactly match the capability being recorded.");
  }
  if (!evidence.target || typeof evidence.target !== "object" || Array.isArray(evidence.target)) {
    throw new Error("Certification evidence must include its exact generated target.");
  }

  let evidenceTarget: ProviderCertificationTarget;
  try {
    evidenceTarget = normalizeTarget(evidence.target as ProviderCertificationTarget);
  } catch {
    throw new Error("Certification evidence target is invalid.");
  }
  if (targetIdentity(evidenceTarget) !== targetIdentity(expectedTarget)) {
    throw new Error("Certification evidence target must exactly match the current environment, capability, provider, adapter version, credential version, and callback URL.");
  }
}

// Public access covers the customer's own recent conversation, never arbitrary outbound work.
async function isPublicStagingReply(db: AppDatabase, message: WhatsAppOutboundMessage) {
  if (message.messageType === "template") return false;
  const context = message.commandContext;
  if (!context) return false;
  // The suffixes name the queue's own copies of one reply: a Flow's fallback, then a plain text copy of a rejected one.
  if (!/^[^:]+:whatsapp_response:\d+(:flow_failure_fallback)?(:text_fallback)?$/.test(context.idempotencyKey)) return await isQueuedAnswer(db, message);
  const route = message.channelAddress?.routeId;
  const conversation = route ? `${route}:${message.toPhoneNumber}` : message.toPhoneNumber;
  return !!await db.queryOne(
    `SELECT 1 FROM outbox_commands o JOIN inbox_events i
       ON i.id = split_part(o.idempotency_key, ':', 1) AND i.tenant_id = o.tenant_id AND i.domain = o.domain
     WHERE o.id = $1 AND o.idempotency_key = $2 AND o.status = 'processing'
       AND o.command_type = 'whatsapp_send' AND o.aggregate_type = 'conversation'
       AND o.aggregate_id = i.conversation_key AND i.conversation_key = $3 AND i.event_type = 'whatsapp_message'
       AND i.occurred_at::timestamptz > now() - interval '24 hours' AND i.occurred_at::timestamptz <= now()`,
    [context.commandId, context.idempotencyKey, conversation]);
}

// Two answers leave through their own queues. Each must lead back, by stored ids, to the one signed message that asked
// for it: same tenant, same route, same number, inside 24 hours. Anything else still needs certification.
async function isQueuedAnswer(db: AppDatabase, message: WhatsAppOutboundMessage) {
  const context = message.commandContext!;
  const route = message.channelAddress?.routeId;
  if (!route) return false;
  const values = [context.commandId, context.idempotencyKey, route, message.toPhoneNumber];
  const queued = `o.id = $1 AND o.idempotency_key = $2 AND o.status = 'processing'`;
  const asked = `i.tenant_id = o.tenant_id AND i.domain = o.domain AND i.provider = o.provider AND i.event_type = 'whatsapp_message'
    AND i.conversation_key = $3 || ':' || $4
    AND i.occurred_at::timestamptz > now() - interval '24 hours' AND i.occurred_at::timestamptz <= now()`;
  // A registration reply names the message it answers.
  const registration = `SELECT 1 FROM outbox_commands o
    JOIN inbox_events i ON i.id = o.canonical_payload_json::jsonb ->> 'sourceId' AND ${asked}
    WHERE ${queued} AND o.domain = 'neo-registration' AND o.command_type = 'whatsapp_send'
      AND o.aggregate_type = 'neo_registration_delivery' AND o.idempotency_key = 'neo-registration-reply:' || i.id`;
  // A Homes photo follows the seeker's confirmed interest in that exact match, and nobody else's.
  const homesPhoto = `SELECT 1 FROM outbox_commands o
    CROSS JOIN LATERAL (SELECT o.canonical_payload_json::jsonb AS p) c
    JOIN homes_interests h ON h.tenant_id = o.tenant_id AND h.match_id = c.p ->> 'matchId'
      AND h.seeker_participant_id = c.p ->> 'seekerParticipantId' AND h.status = 'expressed'
    JOIN homes_participants s ON s.tenant_id = o.tenant_id AND s.id = h.seeker_participant_id AND s.canonical_phone = $4
    JOIN platform_pending_confirmations a ON a.tenant_id = o.tenant_id AND a.domain = 'homes'
      AND a.action_type = 'express_interest' AND a.subject_id = h.id AND a.status = 'completed'
    JOIN inbox_events i ON i.id = a.confirmation_event_id AND ${asked}
    WHERE ${queued} AND o.domain = 'homes' AND o.command_type = 'domain_notification'
      AND c.p ->> 'kind' = 'match_media' AND c.p ->> 'routeId' = $3 AND c.p ->> 'toPhoneNumber' = $4
      AND o.idempotency_key = 'homes-match-media:' || (c.p ->> 'matchId') || ':' || (c.p ->> 'mediaId')`;
  return !!await db.queryOne(`${registration} UNION ALL ${homesPhoto} LIMIT 1`, values);
}

// Web sign-in links are queued by their claim pages, so they are not replies. Each owning auth module confirms its
// own live challenge and exact link; no other command, template or text passes this way.
type SignInCheck = (db: AppDatabase, message: WhatsAppOutboundMessage, origin: string) => Promise<string | undefined>;

/** A sign-in sent as one link button whose text matches the message. */
const button = (pending: typeof pendingSellerSignInChallengeId): SignInCheck => async (db, message, origin) => {
  const cta = message.interactive;
  if (message.messageType !== "interactive" || cta?.type !== "cta_url" || message.body !== cta.body) return;
  return await pending(db, cta, message.toPhoneNumber, origin);
};

const SIGN_IN_CHALLENGES = new Map<string, SignInCheck>([
  // Staff get their link as plain text so they can copy it; the module checks the whole of that text.
  ["admin-challenge", async (db, message, origin) => message.messageType === "text" && !message.interactive && message.body
    ? await pendingAdminSignInChallengeId(db, message.body, message.toPhoneNumber, origin) : undefined],
  ["seller-challenge", button(pendingSellerSignInChallengeId)],
  ["buyer-order-challenge", button(pendingBuyerOrderSignInChallengeId)],
  ["creator-challenge", button(pendingCreatorSignInChallengeId)],
]);

async function isSignInDelivery(db: AppDatabase, message: WhatsAppOutboundMessage, signIn: { origin: string; phoneNumberId: string }) {
  const context = message.commandContext;
  if (!context || message.channelAddress || message.template || message.mediaUrl) return false;
  const source = context.idempotencyKey.split(":")[0]!;
  const pending = SIGN_IN_CHALLENGES.get(source);
  if (!pending) return false;
  const challengeId = await pending(db, message, signIn.origin);
  if (!challengeId || context.idempotencyKey !== `${source}:${challengeId}:whatsapp_response:0`) return false;
  if (!await db.queryOne(
    "SELECT 1 FROM outbox_commands WHERE id = $1 AND idempotency_key = $2 AND status = 'processing' AND command_type = 'whatsapp_send' AND domain = 'commerce'",
    [context.commandId, context.idempotencyKey])) return false;
  return await messagedNumberToday(db, message.toPhoneNumber, signIn.phoneNumberId);
}

/** Whether this phone messaged this Neo number in the last 24 hours. */
async function messagedNumberToday(db: AppDatabase, phoneNumber: string, phoneNumberId: string) {
  const phone = canonicalParticipantPhoneKeyOf(phoneNumber);
  if (!phone) return false;
  const inbound = await db.query<{ payload_json: string }>(
    `SELECT payload_json FROM inbox_events WHERE domain = 'commerce' AND event_type = 'whatsapp_message' AND conversation_key LIKE $1
       AND occurred_at::timestamptz > now() - interval '24 hours' AND occurred_at::timestamptz <= now()`,
    ["%" + phone.replace(/\D/g, "")]);
  return inbound.some(({ payload_json }) => {
    const event = JSON.parse(payload_json) as { fromPhoneNumber?: string; channelAddress?: { phoneNumberId?: string } };
    return event.channelAddress?.phoneNumberId === phoneNumberId
      && canonicalParticipantPhoneKeyOf(event.fromPhoneNumber ?? "") === phone;
  });
}

/**
 * Whether a sign-in link to this phone could pass the send guard now, so one that is certain to be refused is not
 * queued. It grants nothing: the send guard repeats every check when the link is dispatched.
 */
export async function canQueueSignInLink(db: AppDatabase, gate: ProviderCertificationGate, phoneNumberId: string, phoneNumber: string): Promise<boolean> {
  if (await messagedNumberToday(db, phoneNumber, phoneNumberId)) return true;
  try {
    await assertProviderCertification(db, gate);
    return true;
  } catch (error) {
    if (error instanceof ProviderCertificationRequiredError) return false;
    throw error;
  }
}

export function createCertifiedWhatsAppProvider(db: AppDatabase, provider: WhatsAppProvider, gate: ProviderCertificationGate, closedBeta?: ClosedBetaPolicy,
  isSignInReply?: (message: WhatsAppOutboundMessage) => Promise<boolean>): WhatsAppProvider {
  const prepareMessageSend = async (message: WhatsAppOutboundMessage) => {
    const authorized = await isClosedBetaPhoneAuthorized(db, closedBeta, message.toPhoneNumber);
    const open = closedBeta?.openStaging;
    if (!authorized || (open && !await isPublicStagingReply(db, message)
        && !await isSignInReply?.(message)
        && !(open.signIn && await isSignInDelivery(db, message, open.signIn)))) {
      await assertProviderCertification(db, gate);
    }
    return provider.prepareMessageSend ? await provider.prepareMessageSend(message) : () => provider.sendMessage(message);
  };
  return {
    name: provider.name,
    verifyWebhookSignature: (rawBody, signature) => provider.verifyWebhookSignature(rawBody, signature),
    parseInboundWebhook: (rawBody) => provider.parseInboundWebhook(rawBody),
    parseInboundWebhookBatch: provider.parseInboundWebhookBatch ? (rawBody) => provider.parseInboundWebhookBatch!(rawBody) : undefined,
    downloadMedia: provider.downloadMedia ? (media) => provider.downloadMedia!(media) : undefined,
    uploadMedia: provider.uploadMedia ? async (file) => {
      if (closedBeta?.openStaging || !file.toPhoneNumber || !await isClosedBetaPhoneAuthorized(db, closedBeta, file.toPhoneNumber)) await assertProviderCertification(db, gate);
      return await provider.uploadMedia!(file);
    } : undefined,
    prepareMessageSend,
    async sendMessage(message) {
      return await (await prepareMessageSend(message))();
    },
  };
}

export function createCertifiedPaymentProvider(db: AppDatabase, provider: PaymentProvider, gates: { payment: ProviderCertificationGate; refund: ProviderCertificationGate }, closedBeta?: ClosedBetaPolicy): PaymentProvider {
  const assertPayment = async (phone?: string) => {
    if (!await isClosedBetaPhoneAuthorized(db, closedBeta, phone)) await assertProviderCertification(db, gates.payment);
  };
  return {
    name: provider.name,
    async acceptsPayment(phone) {
      try {
        await assertPayment(phone);
        return true;
      } catch (error) {
        if (error instanceof ProviderCertificationRequiredError) return false;
        throw error;
      }
    },
    async initiatePayment(request) {
      await assertPayment(request.customerPhone);
      return await provider.initiatePayment(request);
    },
    createRefund: provider.createRefund ? async (request) => {
      if (!closedBeta?.enabled) await assertProviderCertification(db, gates.refund);
      return await provider.createRefund!(request);
    } : undefined,
    getRefundBalance: provider.getRefundBalance ? (currency) => provider.getRefundBalance!(currency) : undefined,
    getRefundStatus: provider.getRefundStatus ? (request) => provider.getRefundStatus!(request) : undefined,
    parseWebhook: (payload) => provider.parseWebhook(payload),
  };
}

export function createCertifiedLogisticsProvider(db: AppDatabase, provider: LogisticsProvider, gate: ProviderCertificationGate, closedBeta?: ClosedBetaPolicy): LogisticsProvider {
  return {
    name: provider.name,
    async quoteShipment(request) {
      if (!await isClosedBetaPhoneAuthorized(db, closedBeta, request.delivery.phoneNumber)) await assertProviderCertification(db, gate);
      return await provider.quoteShipment(request);
    },
    async createShipment(request) {
      if (!await isClosedBetaPhoneAuthorized(db, closedBeta, request.delivery.phoneNumber)) await assertProviderCertification(db, gate);
      return await provider.createShipment(request);
    },
    parseTrackingWebhook: (payload) => provider.parseTrackingWebhook(payload),
    verifyWebhook: provider.verifyWebhook ? (rawBody, signature) => provider.verifyWebhook!(rawBody, signature) : undefined,
  };
}

export function createCertifiedPayoutProvider(db: AppDatabase, provider: PayoutProvider, gate: ProviderCertificationGate): PayoutProvider {
  return {
    name: provider.name,
    transferLimits: provider.transferLimits,
    async startHostedVerification(input) {
      await assertProviderCertification(db, gate);
      return await provider.startHostedVerification(input);
    },
    getHostedVerification: (input) => provider.getHostedVerification(input),
    async createTransfer(input) {
      await assertProviderCertification(db, gate);
      return await provider.createTransfer(input);
    },
    verifyTransferCallback: (rawBody, signature) => provider.verifyTransferCallback(rawBody, signature),
    parseTransferCallback: (rawBody) => provider.parseTransferCallback(rawBody),
    getTransferStatus: (input) => provider.getTransferStatus(input),
    getBalance: () => provider.getBalance(),
  };
}

export function createCertifiedUploadStorage(db: AppDatabase, storage: UploadStorage, gate: ProviderCertificationGate, closedBeta?: ClosedBetaPolicy): UploadStorage {
  return {
    get: (key, signal) => storage.get(key, signal),
    ...(storage.getRange ? { getRange: (...asked) => storage.getRange!(...asked) } : {}),
    async put(key, file) {
      if (!closedBeta?.enabled) await assertProviderCertification(db, gate);
      await storage.put(key, file);
    },
    remove: (key) => storage.remove(key),
  };
}

/** Staging keeps files either on its own disk or in a bucket that is provably not one of production's. */
function isolatedStagingStorage(env: RuntimeEnv) {
  if (env.APP_ENV !== "staging") return false;
  if ((env.MOCK_UPLOAD_PROVIDER || env.UPLOAD_PROVIDER === "local") && !env.MINIO_BUCKET && !env.MINIO_ENDPOINT) return true;
  const bucket = env.MINIO_BUCKET?.trim().toLowerCase();
  const forbidden = env.PRODUCTION_FORBIDDEN_STORAGE_BUCKETS?.map(name => name.trim().toLowerCase()) ?? [];
  return !!bucket && forbidden.length > 0 && !forbidden.includes(bucket);
}

/**
 * The storage for what a customer hands over: chat files in the WhatsApp worker and a signed-in owner's listing photos.
 * While staging is open they are kept without object-storage certification, only in isolated staging storage. Other web
 * and staff uploads keep their own gate.
 */
export function createChatUploadStorage(db: AppDatabase, storage: UploadStorage, gate: ProviderCertificationGate, env: RuntimeEnv,
  closedBeta: ClosedBetaPolicy): UploadStorage {
  const openChat = env.STAGING_OPEN_ACCESS_ENABLED === true && isolatedStagingStorage(env);
  return createCertifiedUploadStorage(db, storage, gate, env.APP_ENV === "staging" && !openChat ? undefined : closedBeta);
}

function normalizeTarget(input: ProviderCertificationTarget): ProviderCertificationTarget {
  if (!PROVIDER_CAPABILITIES.includes(input.capability)) throw new Error(`Unsupported provider capability: ${input.capability}.`);
  const normalized: ProviderCertificationTarget = {
    environment: safeIdentifier(input.environment, "Certification environment", 80),
    capability: input.capability,
    provider: safeIdentifier(input.provider.toLowerCase(), "Certification provider", 80),
    adapterVersion: safeIdentifier(input.adapterVersion, "Adapter version", 120),
    credentialVersion: safeIdentifier(input.credentialVersion, "Credential version", 80),
  };
  if (CALLBACK_CAPABILITIES.has(input.capability)) {
    if (!input.callbackUrl) throw new Error(`${input.capability} certification requires its deployed callback URL.`);
    normalized.callbackUrl = normalizedCallbackUrl(input.callbackUrl);
  } else if (input.callbackUrl) {
    normalized.callbackUrl = normalizedCallbackUrl(input.callbackUrl);
  }
  return normalized;
}

function normalizeChecks(checks: ProviderCertificationCheck[], required: ProviderCertificationCheckName[]): ProviderCertificationCheck[] {
  const byName = new Map<ProviderCertificationCheckName, ProviderCertificationCheck>();
  for (const check of checks) {
    if (!PROVIDER_CERTIFICATION_CHECKS.includes(check.name)) throw new Error(`Unsupported provider certification check: ${check.name}.`);
    if (byName.has(check.name)) throw new Error(`Duplicate provider certification check: ${check.name}.`);
    const evidence = sanitizeEvidence(check.evidence);
    if (JSON.stringify(evidence).length > 12_000) throw new Error(`Certification evidence for ${check.name} is too large.`);
    byName.set(check.name, { name: check.name, status: check.status, evidence, observedAt: validTimestamp(check.observedAt, `${check.name} observation time`) });
  }
  const missing = required.filter((name) => !byName.has(name));
  if (missing.length > 0) throw new Error(`Certification is missing required checks: ${missing.join(", ")}.`);
  const unexpected = Array.from(byName.keys()).filter((name) => !required.includes(name));
  if (unexpected.length > 0) throw new Error(`Certification contains checks that do not apply to this capability: ${unexpected.join(", ")}.`);
  return required.map((name) => byName.get(name)!);
}

function sanitizeEvidence(value: unknown, key = "evidence"): unknown {
  if (/secret|token|password|authorization|signature|api.?key|access.?key|private.?key/i.test(key)) return "[REDACTED]";
  if (Array.isArray(value)) return value.slice(0, 100).map((item) => sanitizeEvidence(item));
  if (value && typeof value === "object") {
    const output: Record<string, unknown> = {};
    for (const [childKey, childValue] of Object.entries(value as Record<string, unknown>)) output[childKey] = sanitizeEvidence(childValue, childKey);
    return output;
  }
  if (typeof value === "string") {
    if (/^\s*Bearer\s+\S+/i.test(value) || /^(?:sk_(?:live|test)|FLWSECK|EA[A-Za-z0-9]{20,})/i.test(value)) return "[REDACTED]";
    return value.slice(0, 2_000);
  }
  if (typeof value === "number" || typeof value === "boolean" || value === null) return value;
  return String(value ?? "").slice(0, 2_000);
}

function mapRun(row: CertificationRunRow & { revoked_at?: string | null; revocation_reason?: string | null }, checks: CertificationCheckRow[]): ProviderCertificationRun {
  return {
    id: row.id,
    idempotencyKey: row.idempotency_key,
    target: {
      environment: row.environment,
      capability: row.capability,
      provider: row.provider,
      adapterVersion: row.adapter_version,
      credentialVersion: row.credential_version,
      callbackUrl: row.callback_url ?? undefined,
    },
    status: row.status,
    failureSummary: row.failure_summary ?? undefined,
    initiatedBy: { actorType: row.initiated_by_type, actorId: row.initiated_by_id },
    startedAt: row.started_at,
    completedAt: row.completed_at,
    expiresAt: row.expires_at ?? undefined,
    checks: checks.map((check) => ({ name: check.check_name, status: check.status, evidence: JSON.parse(check.evidence_json), observedAt: check.observed_at })),
    revokedAt: row.revoked_at ?? undefined,
    revocationReason: row.revocation_reason ?? undefined,
  };
}

function target(environment: string, capability: ProviderCapability, provider: string, adapterVersion: string, credentialVersion: string, callbackUrl?: string): ProviderCertificationTarget {
  return normalizeTarget({ environment, capability, provider, adapterVersion, credentialVersion, callbackUrl });
}

function callback(base: string, path: string): string {
  return new URL(path, base).toString();
}

function normalizedCallbackUrl(value: string): string {
  const url = new URL(value);
  if (url.protocol !== "https:" && url.hostname !== "localhost" && url.hostname !== "127.0.0.1") throw new Error("Provider callback URL must use HTTPS outside local development.");
  url.search = "";
  url.hash = "";
  return url.toString();
}

function safeIdentifier(value: string, label: string, maxLength: number): string {
  const normalized = requiredText(value, label, maxLength);
  if (label === "Credential version" && looksLikeCredential(normalized)) throw new Error(`${label} must be a non-secret rotation label, not a credential value.`);
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(normalized)) throw new Error(`${label} must be a non-secret version label containing letters, numbers, dots, colons, slashes, underscores, or hyphens.`);
  return normalized;
}

export function looksLikeCredential(value: string): boolean {
  return /^(?:Bearer\b|sk_(?:live|test)|FLWSECK|EA[A-Za-z0-9]{20,}|gh[pousr]_|github_pat_|xox[abprs]-)/i.test(value);
}

function requiredText(value: string, label: string, maxLength: number): string {
  const normalized = value?.trim();
  if (!normalized) throw new Error(`${label} is required.`);
  if (normalized.length > maxLength) throw new Error(`${label} must be at most ${maxLength} characters.`);
  return normalized;
}

function validTimestamp(value: string, label: string): string {
  if (!value || !Number.isFinite(Date.parse(value))) throw new Error(`${label} must be an ISO timestamp.`);
  return new Date(value).toISOString();
}

function targetSignature(target: ProviderCertificationTarget, checks: ProviderCertificationCheck[], startedAt: string, completedAt: string, expiresAt: string | undefined, status: string): string {
  const orderedChecks = [...checks].sort((left, right) => left.name.localeCompare(right.name));
  return createHash("sha256").update(JSON.stringify({ target, checks: orderedChecks, startedAt, completedAt, expiresAt, status })).digest("hex");
}

function targetIdentity(target: ProviderCertificationTarget): string {
  return JSON.stringify([
    target.environment,
    target.capability,
    target.provider,
    target.adapterVersion,
    target.credentialVersion,
    target.callbackUrl ?? null,
  ]);
}

function certificationAuditSnapshot(run: ProviderCertificationRun): unknown {
  return {
    id: run.id,
    environment: run.target.environment,
    capability: run.target.capability,
    provider: run.target.provider,
    adapterVersion: run.target.adapterVersion,
    credentialVersion: run.target.credentialVersion,
    callbackUrl: run.target.callbackUrl,
    status: run.status,
    failureSummary: run.failureSummary,
    startedAt: run.startedAt,
    completedAt: run.completedAt,
    expiresAt: run.expiresAt,
    revokedAt: run.revokedAt,
    revocationReason: run.revocationReason,
    checks: run.checks.map((check) => ({ name: check.name, status: check.status, observedAt: check.observedAt })),
  };
}
