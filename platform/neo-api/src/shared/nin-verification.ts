import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID } from "node:crypto";

import { insertAuditLogAsync } from "./audit";
import { findUserByPhoneNumber, getMerchant, merchantForOwner } from "../commerce/commerce";
import type { AppDatabase } from "./db";
import type { RuntimeEnv } from "./env";
import { normalizeNigerianWhatsAppPhone } from "./phone";
import {
  SELLER_IDENTITY_FLOW_CONTRACT,
  SELLER_IDENTITY_FLOW_KEY,
  validateSellerIdentityFlowResponse,
} from "./whatsapp-flow-contracts";
import { verifyWhatsAppFlowToken } from "./whatsapp-flow-token";
import type { WhatsAppInboundWebhookEvent } from "./whatsapp-contracts";

export type NinVerificationProviderResult = {
  providerReference: string;
  firstName: string;
  middleName?: string;
  lastName: string;
  registeredPhone: string;
};

export type NinVerificationProvider = {
  name: "mock" | "dojah" | "disabled";
  verifyNin(input: { nin: string; requestId: string; subjectPhone?: string }): Promise<NinVerificationProviderResult>;
};

export type MerchantNinVerificationOutcome = {
  requestId: string;
  merchantId: string;
  status: "verified" | "rejected" | "provider_failed";
  failureCode?: string;
};

type VerificationRow = {
  id: string;
  merchant_id: string;
  provider_message_id: string | null;
  chat_session_id: string | null;
  identity_number_encrypted: string | null;
  identity_number_last4: string | null;
  legal_name_encrypted: string | null;
  legal_name_hash: string | null;
  provider: string;
  provider_reference: string | null;
  provider_result_hash: string | null;
  registered_phone_last4: string | null;
  status: string;
  failure_code: string | null;
  verified_at: string | null;
  sensitive_data_purged_at: string | null;
  created_at: string;
  updated_at: string;
};

const DOJAH_BASE_URL = "https://api.dojah.io";
const REQUEST_TIMEOUT_MS = 10_000;

export const mockNinVerificationProvider: NinVerificationProvider = {
  name: "mock",
  async verifyNin(input) {
    return {
      providerReference: `mock-nin-${input.requestId}`,
      firstName: "Neo",
      middleName: "Test",
      lastName: "Merchant",
      registeredPhone: "+2348012345678",
    };
  },
};

export const disabledNinVerificationProvider: NinVerificationProvider = {
  name: "disabled",
  async verifyNin() {
    throw new Error("Seller NIN verification is disabled until an exact certified provider target is configured.");
  },
};

export function createNinVerificationProviderFromEnv(env: RuntimeEnv): NinVerificationProvider {
  if (env.MOCK_NIN_PROVIDER) return mockNinVerificationProvider;
  const provider = env.NIN_PROVIDER ?? "dojah";
  if (provider === "disabled") return disabledNinVerificationProvider;
  if (provider !== "dojah") throw new Error("NIN_PROVIDER must be dojah or disabled.");
  const baseUrl = (env.DOJAH_API_BASE_URL ?? DOJAH_BASE_URL).replace(/\/$/, "");

  return {
    name: "dojah",
    async verifyNin(input) {
      // readEnv rejects a production configuration without these credentials.
      // The provider boundary repeats that check for directly constructed runtimes.
      const appId = required(env.DOJAH_APP_ID, "DOJAH_APP_ID");
      const privateKey = required(env.DOJAH_PRIVATE_KEY, "DOJAH_PRIVATE_KEY");
      const url = new URL("/api/v1/kyc/nin", baseUrl);
      url.searchParams.set("nin", validNin(input.nin));
      const response = await fetch(url, {
        ...(env.APP_ENV === "staging" && { redirect: "error" as const }),
        headers: { AppId: appId, Authorization: privateKey, Accept: "application/json" },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const payload = await response.json().catch(() => undefined) as {
        entity?: { first_name?: string; middle_name?: string; last_name?: string; phone_number?: string };
        error?: string; message?: string;
      } | undefined;
      if (!response.ok || !payload?.entity) {
        throw new Error(`Dojah NIN verification failed (${response.status}): ${safeProviderMessage(payload?.message ?? payload?.error)}`);
      }
      return {
        providerReference: response.headers.get("x-request-id") ?? `dojah-${input.requestId}`,
        firstName: required(payload.entity.first_name, "Dojah first name"),
        ...(payload.entity.middle_name?.trim() ? { middleName: payload.entity.middle_name.trim() } : {}),
        lastName: required(payload.entity.last_name, "Dojah last name"),
        registeredPhone: normalizeNigerianWhatsAppPhone(required(payload.entity.phone_number, "Dojah registered phone")),
      };
    },
  };
}

export async function stageMerchantNinFlowSubmission(
  db: AppDatabase,
  event: WhatsAppInboundWebhookEvent,
  input: { encryptionSecret: string; provider: NinVerificationProvider; now?: string },
): Promise<WhatsAppInboundWebhookEvent> {
  const response = validateSellerIdentityFlowResponse(requiredRecord(event.flowResponse, "Seller identity Flow response"));
  const now = input.now ?? new Date().toISOString();
  const user = await findUserByPhoneNumber(db, event.fromPhoneNumber);
  if (!user) throw new Error("Seller identity Flow has no verified WhatsApp user.");
  const session = await db.queryOne<{ id: string; user_id: string | null }>(
    "SELECT id, user_id FROM chat_sessions WHERE phone_number = $1 ORDER BY last_message_at DESC, id DESC LIMIT 1",
    [event.fromPhoneNumber],
  );
  if (!session || (session.user_id && session.user_id !== user.id)) throw new Error("Seller identity Flow session binding is invalid.");
  const merchant = await merchantForOwner(db, user.id);
  if (!merchant) throw new Error("Seller identity Flow has no owned merchant workspace.");
  verifyWhatsAppFlowToken({
    token: response.flow_token,
    secret: input.encryptionSecret,
    expected: {
      tenantId: "neo",
      domain: "commerce",
      flowKey: SELLER_IDENTITY_FLOW_KEY,
      flowVersion: SELLER_IDENTITY_FLOW_CONTRACT.version,
      screen: SELLER_IDENTITY_FLOW_CONTRACT.startScreen,
      actorUserId: user.id,
      chatSessionId: session.id,
      subjectType: "merchant",
      subjectId: merchant.id,
    },
    now: new Date(now),
  });

  const existing = await db.queryOne<VerificationRow>("SELECT * FROM merchant_identity_verification_requests WHERE provider_message_id = $1", [event.providerMessageId]);
  const requestId = existing?.id ?? randomUUID();
  if (!existing) {
    const nin = validNin(response.nin);
    const legalName = required(response.legal_name, "Legal name");
    await db.execute(
      `INSERT INTO merchant_identity_verification_requests (
         id, merchant_id, legal_name, identity_number_hash, consented_at, provider, provider_reference, status, created_at, updated_at,
         provider_message_id, chat_session_id, identity_number_encrypted, identity_number_last4, legal_name_encrypted, legal_name_hash
       ) VALUES ($1, $2, '[ENCRYPTED]', $3, $4, $5, NULL, 'queued', $6, $7, $8, $9, $10, $11, $12, $13)`,
      [requestId, merchant.id, secretHash(input.encryptionSecret, nin), now, input.provider.name, now, now, event.providerMessageId,
        session.id, encrypt(nin, input.encryptionSecret), nin.slice(-4), encrypt(legalName, input.encryptionSecret), secretHash(input.encryptionSecret, normalizeName(legalName))],
    );
    await insertAuditLogAsync(db, {
      actor: { actorType: "user", actorId: user.id },
      action: "merchant.identity_verification_queued",
      entityType: "merchant_identity_verification_request",
      entityId: requestId,
      before: null,
      after: { merchantId: merchant.id, provider: input.provider.name, status: "queued", consentedAt: now },
    });
  }

  return {
    ...event,
    flowResponse: {
      flow_type: SELLER_IDENTITY_FLOW_KEY,
      flow_key: SELLER_IDENTITY_FLOW_KEY,
      flow_version: SELLER_IDENTITY_FLOW_CONTRACT.version,
      screen: SELLER_IDENTITY_FLOW_CONTRACT.startScreen,
      consent: "yes",
      identity_verification_request_id: requestId,
    },
    identityVerificationRequestId: requestId,
  };
}

export async function completeMerchantNinVerification(
  db: AppDatabase,
  input: { requestId: string; encryptionSecret: string; provider: NinVerificationProvider },
): Promise<MerchantNinVerificationOutcome> {
  return await db.withAdvisoryLock(`merchant-nin:${input.requestId}`, async () => {
    const row = await verificationRow(db, input.requestId);
    if (["verified", "rejected", "provider_failed"].includes(row.status)) return mapOutcome(row);
    if (row.provider !== input.provider.name) throw new Error("NIN verification provider binding changed.");
    const nin = decrypt(required(row.identity_number_encrypted ?? undefined, "Queued NIN"), input.encryptionSecret);
    const legalName = decrypt(required(row.legal_name_encrypted ?? undefined, "Queued legal name"), input.encryptionSecret);
    const merchant = await getMerchant(db, row.merchant_id);
    const owner = await findUserByPhoneNumber(db, merchant.whatsappNumber);
    if (!owner || owner.id !== merchant.ownerUserId) throw new Error("Merchant WhatsApp ownership changed before NIN verification.");

    try {
      const result = await input.provider.verifyNin({ nin, requestId: row.id, subjectPhone: owner.phoneNumber });
      const providerName = [result.firstName, result.middleName, result.lastName].filter(Boolean).join(" ");
      const nameMatches = namesMatch(legalName, providerName);
      const phoneMatches = normalizeNigerianWhatsAppPhone(result.registeredPhone) === normalizeNigerianWhatsAppPhone(owner.phoneNumber);
      const now = new Date().toISOString();
      const status = nameMatches && phoneMatches ? "verified" : "rejected";
      const failureCode = !nameMatches ? "legal_name_mismatch" : !phoneMatches ? "registered_phone_mismatch" : undefined;
      await db.transaction(async (transaction) => {
        await transaction.execute(
          `UPDATE merchant_identity_verification_requests
           SET provider_reference = $1, provider_result_hash = $2, registered_phone_last4 = $3, status = $4, failure_code = $5,
               verified_at = $6, identity_number_encrypted = NULL, identity_number_last4 = NULL, identity_number_hash = NULL,
               legal_name_encrypted = NULL, legal_name_hash = NULL, sensitive_data_purged_at = $7, updated_at = $8
           WHERE id = $9 AND status = 'queued'`,
          [result.providerReference, resultHash(input.encryptionSecret, result), result.registeredPhone.replace(/\D/g, "").slice(-4), status, failureCode ?? null,
            status === "verified" ? now : null, now, now, row.id],
        );
        const beforeMerchant = await getMerchant(transaction, merchant.id);
        if (status === "verified") {
          await transaction.execute("UPDATE merchants SET verification_status = 'verified', kyc_level = 'identity_verified', updated_at = $1 WHERE id = $2", [now, merchant.id]);
        } else if (beforeMerchant.verificationStatus !== "verified") {
          await transaction.execute("UPDATE merchants SET verification_status = 'rejected', updated_at = $1 WHERE id = $2", [now, merchant.id]);
        }
        const after = await verificationRow(transaction, row.id);
        await insertAuditLogAsync(transaction, {
          actor: { actorType: "provider", actorId: input.provider.name },
          action: status === "verified" ? "merchant.identity_verified" : "merchant.identity_verification_rejected",
          entityType: "merchant_identity_verification_request",
          entityId: row.id,
          before: { merchantId: row.merchant_id, provider: row.provider, status: row.status },
          after: { merchantId: after.merchant_id, provider: after.provider, status: after.status, failureCode: after.failure_code ?? undefined, sensitiveDataPurged: true },
        });
        if (status === "verified") {
          await insertAuditLogAsync(transaction, { actor: { actorType: "provider", actorId: input.provider.name }, action: "merchant.kyc_level_changed", entityType: "merchant", entityId: merchant.id, before: beforeMerchant, after: await getMerchant(transaction, merchant.id) });
        }
      });
    } catch (error) {
      const now = new Date().toISOString();
      await db.execute(
        `UPDATE merchant_identity_verification_requests
         SET status = 'provider_failed', failure_code = 'provider_unavailable', identity_number_encrypted = NULL,
             identity_number_last4 = NULL, identity_number_hash = NULL, legal_name_encrypted = NULL, legal_name_hash = NULL,
             sensitive_data_purged_at = $1, updated_at = $2 WHERE id = $3 AND status = 'queued'`,
        [now, now, row.id],
      );
      throw error;
    }
    return mapOutcome(await verificationRow(db, row.id));
  });
}

function mapOutcome(row: VerificationRow): MerchantNinVerificationOutcome {
  if (row.status !== "verified" && row.status !== "rejected" && row.status !== "provider_failed") throw new Error("NIN verification has not completed.");
  return { requestId: row.id, merchantId: row.merchant_id, status: row.status, ...(row.failure_code ? { failureCode: row.failure_code } : {}) };
}

async function verificationRow(db: AppDatabase, id: string): Promise<VerificationRow> {
  const row = await db.queryOne<VerificationRow>("SELECT * FROM merchant_identity_verification_requests WHERE id = $1", [id]);
  if (!row) throw new Error("Merchant identity verification request not found.");
  return row;
}

function namesMatch(expected: string, actual: string): boolean {
  const expectedTokens = new Set(normalizeName(expected).split(" ").filter(Boolean));
  const actualTokens = new Set(normalizeName(actual).split(" ").filter(Boolean));
  return expectedTokens.size >= 2 && [...expectedTokens].every((token) => actualTokens.has(token));
}

function normalizeName(value: string): string {
  return value.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z]+/g, " ").trim().replace(/\s+/g, " ");
}

function validNin(value: string): string {
  const nin = value.trim();
  if (!/^\d{11}$/.test(nin)) throw new Error("NIN must be exactly 11 digits.");
  return nin;
}

function encrypt(value: string, secret: string): string {
  const key = createHash("sha256").update(required(secret, "Identity encryption secret")).digest();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), ciphertext.toString("base64url")].join(".");
}

function decrypt(value: string, secret: string): string {
  const [version, iv, tag, ciphertext] = value.split(".");
  if (version !== "v1" || !iv || !tag || !ciphertext) throw new Error("Encrypted identity value is invalid.");
  const key = createHash("sha256").update(required(secret, "Identity encryption secret")).digest();
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(ciphertext, "base64url")), decipher.final()]).toString("utf8");
}

function secretHash(secret: string, value: string): string {
  return createHmac("sha256", required(secret, "Identity hash secret")).update(value).digest("hex");
}

function resultHash(secret: string, result: NinVerificationProviderResult): string {
  return secretHash(secret, JSON.stringify({ firstName: result.firstName, middleName: result.middleName ?? "", lastName: result.lastName, registeredPhone: result.registeredPhone }));
}

function safeProviderMessage(value: string | undefined): string {
  return (value?.replace(/\b\d{4,}\b/g, "[REDACTED]").slice(0, 160) || "provider rejected the request");
}

function required(value: string | undefined, label: string): string {
  const result = value?.trim();
  if (!result) throw new Error(`${label} is required.`);
  return result;
}

function requiredRecord(value: Record<string, string> | undefined, label: string): Record<string, string> {
  if (!value) throw new Error(`${label} is required.`);
  return value;
}
