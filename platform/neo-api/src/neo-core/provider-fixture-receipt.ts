import {
  createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify,
  type KeyObject,
} from "node:crypto";
import { capabilityInstant, capabilityReference } from "../shared/platform/domain-capability-contract";

/**
 * Ephemeral, fixture-only signing material for the reviewed `neo-fixture-reminder-receipt-v1` callback.
 *
 * The fixture composition supplies one Ed25519 key. The fixture signs `timestamp.body`; the recovery process
 * verifies the exact received bytes and timestamp against the public key before decoding or parsing the body. Test support only: a live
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

export type SignedFixtureReceipt = { body: Buffer; signature: string; timestamp: string };

export type FixtureReceiptSigner = {
  publicKeyPem: string;
  sign(receipt: FixtureReminderReceipt, timestamp: string): SignedFixtureReceipt;
  verify(rawBody: string | Buffer, signature: string, timestamp: string, now: string): FixtureReminderReceipt;
};

/** The timestamp is part of the signed bytes, so a captured receipt cannot be re-dated. */
function signedBytes(body: Buffer, timestamp: string): Buffer {
  return Buffer.concat([Buffer.from(`${timestamp}.`), body]);
}

export function createFixtureReceiptSigner(privateKeyPem?: string): FixtureReceiptSigner {
  const keys = privateKeyPem
    ? { privateKey: privateKeyFor(privateKeyPem), publicKey: createPublicKey(privateKeyPem) }
    : generateKeyPairSync("ed25519");
  const publicKeyPem = keys.publicKey.export({ type: "spki", format: "pem" }) as string;
  return {
    publicKeyPem,
    sign(receipt, timestamp) {
      const body = Buffer.from(canonicalReceiptJson(receipt));
      return { body, timestamp, signature: sign(null, signedBytes(body, timestamp), keys.privateKey).toString("base64url") };
    },
    verify(rawBody, signature, timestamp, now) {
      if (typeof signature !== "string" || !signature || typeof timestamp !== "string" || !timestamp) {
        throw new Error("Fixture receipt signing metadata is required.");
      }
      const body = typeof rawBody === "string" ? Buffer.from(rawBody) : rawBody;
      if (!verify(null, signedBytes(body, timestamp), keys.publicKey, Buffer.from(signature, "base64url"))) {
        throw new Error("Fixture receipt signature did not verify.");
      }
      const signedAt = Date.parse(timestamp);
      if (!Number.isFinite(signedAt) || Math.abs(Date.parse(now) - signedAt) > SIGNATURE_MAX_AGE_MS) {
        throw new Error("Fixture receipt signature is stale.");
      }
      return decodeFixtureReminderReceipt(JSON.parse(body.toString("utf8")));
    },
  };
}

export { canonicalReceiptJson };
