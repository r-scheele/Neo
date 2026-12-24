import { createHash, randomUUID } from "node:crypto";

import { insertAuditLogAsync, type AuditActor } from "./audit";
import type { AppDatabase } from "./db";
import { apiUrl, isRemoteDeployedEnv, type AppEnv, type RuntimeEnv } from "./env";
import type { ProviderManifest } from "../neo-core/provider-manifest";
import {
  fixtureManifestSupports, isFixtureProviderOperation, notifyProviderSelection, PROVIDER_LIFECYCLE_FIXTURE,
  providerLifecycleFixtureFor, type FixtureProviderOperation, type ProviderLifecycleFixture,
} from "../neo-core/provider-registry-rules";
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
  const rows = environment
    ? await db.query<{ id: string }>("SELECT id FROM provider_certification_runs WHERE environment = $1 ORDER BY completed_at DESC, id DESC", [safeIdentifier(environment, "Certification environment", 80)])
    : await db.query<{ id: string }>("SELECT id FROM provider_certification_runs ORDER BY completed_at DESC, id DESC LIMIT 200");
  const runs: ProviderCertificationRun[] = [];
  for (const row of rows) runs.push(await getProviderCertificationRun(db, row.id));
  return runs;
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

export function createCertifiedWhatsAppProvider(db: AppDatabase, provider: WhatsAppProvider, gate: ProviderCertificationGate, closedBeta?: ClosedBetaPolicy): WhatsAppProvider {
  const prepareMessageSend = async (message: WhatsAppOutboundMessage) => {
    if (!await isClosedBetaPhoneAuthorized(db, closedBeta, message.toPhoneNumber)) await assertProviderCertification(db, gate);
    return provider.prepareMessageSend ? await provider.prepareMessageSend(message) : () => provider.sendMessage(message);
  };
  return {
    name: provider.name,
    verifyWebhookSignature: (rawBody, signature) => provider.verifyWebhookSignature(rawBody, signature),
    parseInboundWebhook: (rawBody) => provider.parseInboundWebhook(rawBody),
    downloadMedia: provider.downloadMedia ? (media) => provider.downloadMedia!(media) : undefined,
    uploadMedia: provider.uploadMedia ? async (file) => {
      if (!file.toPhoneNumber || !await isClosedBetaPhoneAuthorized(db, closedBeta, file.toPhoneNumber)) await assertProviderCertification(db, gate);
      return await provider.uploadMedia!(file);
    } : undefined,
    prepareMessageSend,
    async sendMessage(message) {
      return await (await prepareMessageSend(message))();
    },
  };
}

export function createCertifiedPaymentProvider(db: AppDatabase, provider: PaymentProvider, gates: { payment: ProviderCertificationGate; refund: ProviderCertificationGate }, closedBeta?: ClosedBetaPolicy): PaymentProvider {
  return {
    name: provider.name,
    async initiatePayment(request) {
      if (!await isClosedBetaPhoneAuthorized(db, closedBeta, request.customerPhone)) await assertProviderCertification(db, gates.payment);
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
    get: (key) => storage.get(key),
    async put(key, file) {
      if (!closedBeta?.enabled) await assertProviderCertification(db, gate);
      await storage.put(key, file);
    },
    remove: (key) => storage.remove(key),
  };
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

type FixtureCertificationScope = {
  targetId: string;
  revisionId: string;
  digest: string;
  fence: number;
  operation: FixtureProviderOperation;
  destination: string;
};

export function fixtureCertificationScope(input: {
  targetId: string; revisionId: string; digest: string; fence: number; manifest: ProviderManifest;
}, operation: string): FixtureCertificationScope | undefined {
  if (!isFixtureProviderOperation(operation)) return undefined;
  const declared = input.manifest.operations.find(({ key }) => key === operation);
  if (!declared || !fixtureManifestSupports(input.manifest, declared)) return undefined;
  return {
    targetId: input.targetId, revisionId: input.revisionId, digest: input.digest, fence: input.fence, operation,
    destination: input.manifest.endpoints.find(({ key }) => key === declared.endpoint)!.origin,
  };
}

function fixtureCertificationBindings(scope: FixtureCertificationScope) {
  const { policy, callbackBinding } = PROVIDER_LIFECYCLE_FIXTURE.operations[scope.operation];
  return [scope.targetId, scope.revisionId, scope.digest, scope.fence, scope.operation,
    policy.id, policy.version, scope.destination, PROVIDER_LIFECYCLE_FIXTURE.adapterVersion, null, callbackBinding];
}

export async function readFixtureProviderCertification(db: AppDatabase, scope: FixtureCertificationScope, now: string) {
  const row = await db.queryOne<{ status: "passed" | "failed"; expires_at: string; revoked: boolean }>(`
    SELECT evidence.status, evidence.expires_at, revocation.certification_id IS NOT NULL AS revoked
    FROM neo_provider_operation_certifications evidence
    LEFT JOIN neo_provider_operation_certification_revocations revocation ON revocation.certification_id = evidence.id
    WHERE evidence.target_id = $1 AND evidence.revision_id = $2 AND evidence.revision_digest = $3
      AND evidence.revocation_fence = $4 AND evidence.operation_key = $5 AND evidence.capability_id = $6
      AND evidence.capability_version = $7 AND evidence.destination = $8 AND evidence.adapter_version = $9
      AND evidence.credential_binding IS NOT DISTINCT FROM $10 AND evidence.callback_binding IS NOT DISTINCT FROM $11
      AND evidence.observed_at <= $12
    ORDER BY evidence.observed_at DESC, evidence.recorded_at DESC, evidence.id DESC LIMIT 1`,
    [...fixtureCertificationBindings(scope), now]);
  if (!row) return { reason: "certification_missing" } as const;
  if (row.revoked) return { reason: "certification_revoked" } as const;
  if (row.status !== "passed") return { reason: "certification_failed" } as const;
  if (Date.parse(row.expires_at) <= Date.parse(now)) return { reason: "certification_expired" } as const;
  return { reason: "certified", expiresAt: row.expires_at } as const;
}

function fixtureEvidenceWindow(observed: string, expires: string, now: Date) {
  const observedAt = validTimestamp(observed, "Fixture observation time");
  const expiresAt = validTimestamp(expires, "Fixture expiry time");
  const age = Date.parse(expiresAt) - Date.parse(observedAt);
  if (Date.parse(observedAt) > now.getTime() || age <= 0 || age > MAX_CERTIFICATION_AGE_MS) {
    throw new Error("Invalid fixture evidence window.");
  }
  return { observedAt, expiresAt };
}

// Fixture evidence writers and lifecycle transitions serialize on the same environment and target rows.
export function createFixtureProviderEvidence(db: AppDatabase, environment: AppEnv, fixture: ProviderLifecycleFixture, clock = () => new Date()) {
  async function write<T>(targetId: string, change: (tx: AppDatabase) => Promise<T>) {
    if (!providerLifecycleFixtureFor(db, environment, fixture)) throw new Error("Fixture evidence is unavailable.");
    const result = await db.transaction(async (tx) => {
      const environmentRow = await tx.queryOne(
        "SELECT environment FROM neo_provider_lifecycle_environments WHERE environment = $1 FOR UPDATE", [environment]);
      const target = await tx.queryOne("SELECT id FROM neo_provider_targets WHERE id = $1 AND environment = $2 FOR UPDATE", [targetId, environment]);
      if (!environmentRow || !target) throw new Error("Fixture evidence target is unavailable.");
      const result = await change(tx);
      await tx.execute("UPDATE neo_provider_lifecycle_environments SET selection_generation = selection_generation + 1 WHERE environment = $1", [environment]);
      return result;
    }, { requireTopLevel: true });
    await notifyProviderSelection(db, environment);
    return result;
  }

  return {
    async record(input: {
      targetId: string; revisionId: string; operation: FixtureProviderOperation;
      checks: ProviderCertificationCheck[]; observedAt: string; expiresAt: string;
    }) {
      return await write(input.targetId, async (tx) => {
        const { observedAt, expiresAt } = fixtureEvidenceWindow(input.observedAt, input.expiresAt, clock());
        const checks = normalizeChecks(input.checks, [...PROVIDER_CERTIFICATION_CHECKS]);
        if (checks.some((check) => !["passed", "failed"].includes(check.status) || check.observedAt > observedAt)) {
          throw new Error("Invalid fixture check observation.");
        }
        const stored = await tx.queryOne<{ digest: string; manifest: ProviderManifest; revocation_fence: number }>(`
          SELECT revision.digest, revision.manifest, target.revocation_fence
          FROM neo_provider_revisions revision JOIN neo_provider_targets target ON target.id = revision.target_id
          WHERE revision.target_id = $1 AND revision.id = $2`, [input.targetId, input.revisionId]);
        const scope = stored?.manifest.environment === environment && fixtureCertificationScope({
          targetId: input.targetId, revisionId: input.revisionId, digest: stored.digest,
          fence: stored.revocation_fence, manifest: stored.manifest,
        }, input.operation);
        if (!scope) throw new Error("Fixture evidence scope is unavailable.");
        const status = checks.some((check) => check.status === "failed") ? "failed" : "passed";
        const result = await tx.queryOne<{ id: string }>(`
          INSERT INTO neo_provider_operation_certifications (target_id, revision_id, revision_digest, revocation_fence,
            operation_key, capability_id, capability_version, destination, adapter_version, credential_binding,
            callback_binding, status, checks, observed_at, expires_at)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING id`,
          [...fixtureCertificationBindings(scope), status,
            JSON.stringify(checks.map(({ name, status, observedAt }) => ({ name, status, observedAt }))), observedAt, expiresAt]);
        return result!.id;
      });
    },

    async revoke(targetId: string, certificationId: string) {
      return await write(targetId, async (tx) => {
        const evidence = await tx.queryOne(
          "SELECT id FROM neo_provider_operation_certifications WHERE target_id = $1 AND id = $2 FOR UPDATE", [targetId, certificationId]);
        if (!evidence) throw new Error("Fixture evidence scope is unavailable.");
        const result = await tx.execute(`
          INSERT INTO neo_provider_operation_certification_revocations (certification_id)
          VALUES ($1) ON CONFLICT DO NOTHING`, [certificationId]);
        return result.changes === 1;
      });
    },

    async health(targetId: string, input: { ready: boolean; observedAt: string; expiresAt: string }) {
      await write(targetId, async (tx) => {
        const { observedAt, expiresAt } = fixtureEvidenceWindow(input.observedAt, input.expiresAt, clock());
        const result = await tx.execute(`
          UPDATE neo_provider_targets SET health_ready = $2, health_observed_at = $3, health_expires_at = $4
          WHERE id = $1 AND (health_observed_at IS NULL OR health_observed_at <= $3)`,
          [targetId, input.ready, observedAt, expiresAt]);
        if (!result.changes) throw new Error("Newer fixture health has already been observed.");
      });
    },
  };
}
