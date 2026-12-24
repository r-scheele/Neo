import {
  createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify,
  type KeyObject,
} from "node:crypto";
import { capabilityInstant, capabilityReference } from "../shared/platform/domain-capability-contract";

/**
 * Ephemeral, fixture-only signing material for the reviewed `neo-fixture-reminder-receipt-v1` callback.
 *
 * The reminder start (fixture-owned) signs the immutable receipt identity; the isolated recovery process verifies
 * the signature against this signer's public key before decoding or parsing the body. Test support only: a live
 * credential-backed adapter would resolve verification through the existing operator secret or #164 sealed
 * credential service, never through this module.
 */

export type FixtureReminderReceipt = {
  /** Immutable fixture receipt identity, used as the provider reference for settlement. */
  attemptId: string;
  workspaceId: string;
  targetId: string;
  revisionId: string;
  operationKey: string;
  revocationFence: number;
  originalAttempt: string;
  connectionGeneration: number;
  observedAt: string;
};

const RECEIPT_OPERATION = "reminder_create" as const;
const SIGNATURE_MAX_AGE_MS = 15 * 60 * 1000;
const RECEIPT_FIELDS = [
  "attemptId", "workspaceId", "targetId", "revisionId", "operationKey", "revocationFence",
  "originalAttempt", "connectionGeneration", "observedAt",
] as const;

function canonicalReceiptJson(receipt: FixtureReminderReceipt): string {
  return JSON.stringify(RECEIPT_FIELDS.reduce<Record<string, unknown>>((json, field) => {
    json[field] = receipt[field];
    return json;
  }, {}));
}

function privateKeyFor(pem: string): KeyObject {
  const key = createPrivateKey(pem);
  if (key.asymmetricKeyType !== "ed25519") throw new Error("Fixture receipt private key must be Ed25519.");
  return key;
}

export function decodeFixtureReminderReceipt(value: unknown): FixtureReminderReceipt {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Fixture receipt body is invalid.");
  const body = value as Record<string, unknown>;
  if (Object.keys(body).length !== RECEIPT_FIELDS.length || RECEIPT_FIELDS.some((field) => !Object.hasOwn(body, field))) {
    throw new Error("Fixture receipt body is invalid.");
  }
  if (body.operationKey !== RECEIPT_OPERATION) throw new Error("Fixture receipt operation is unsupported.");
  const revocationFence = body.revocationFence;
  const connectionGeneration = body.connectionGeneration;
  if (typeof revocationFence !== "number" || !Number.isSafeInteger(revocationFence) || revocationFence < 0
      || typeof connectionGeneration !== "number" || !Number.isSafeInteger(connectionGeneration) || connectionGeneration < 1) {
    throw new Error("Fixture receipt body is invalid.");
  }
  return {
    attemptId: capabilityReference(body.attemptId),
    workspaceId: capabilityReference(body.workspaceId),
    targetId: capabilityReference(body.targetId),
    revisionId: capabilityReference(body.revisionId),
    operationKey: RECEIPT_OPERATION,
    revocationFence,
    originalAttempt: capabilityReference(body.originalAttempt),
    connectionGeneration,
    observedAt: capabilityInstant(body.observedAt),
  };
}

export type FixtureReceiptSigner = {
  publicKeyPem: string;
  sign(receipt: FixtureReminderReceipt): { signature: string; timestamp: string };
  verify(rawBody: string | Buffer, signature: string, timestamp: string): FixtureReminderReceipt;
};

export function createFixtureReceiptSigner(privateKeyPem?: string): FixtureReceiptSigner {
  const keys = privateKeyPem
    ? { privateKey: privateKeyFor(privateKeyPem), publicKey: createPublicKey(privateKeyPem) }
    : generateKeyPairSync("ed25519");
  const publicKeyPem = keys.publicKey.export({ type: "spki", format: "pem" }) as string;
  return {
    publicKeyPem,
    sign(receipt) {
      const timestamp = new Date().toISOString();
      const signature = sign(null, Buffer.from(canonicalReceiptJson(receipt)), keys.privateKey).toString("base64url");
      return { signature, timestamp };
    },
    verify(rawBody, signature, timestamp) {
      if (typeof signature !== "string" || !signature || typeof timestamp !== "string" || !timestamp) {
        throw new Error("Fixture receipt signing metadata is required.");
      }
      const observed = Date.parse(timestamp);
      if (!Number.isFinite(observed) || Math.abs(Date.now() - observed) > SIGNATURE_MAX_AGE_MS) {
        throw new Error("Fixture receipt signature is stale.");
      }
      const body = typeof rawBody === "string" ? Buffer.from(rawBody) : rawBody;
      const valid = verify(null, body, keys.publicKey, Buffer.from(signature, "base64url"));
      if (!valid) throw new Error("Fixture receipt signature did not verify.");
      return decodeFixtureReminderReceipt(JSON.parse(body.toString("utf8")));
    },
  };
}

export { canonicalReceiptJson };
