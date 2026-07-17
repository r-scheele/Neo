import { createHash, randomUUID } from "node:crypto";

import { insertAuditLogAsync } from "./audit";
import {
  addUserRole,
  createMerchant,
  createStore,
  getMerchant,
  getStore,
  getUser,
  merchantForOwner,
  storeForMerchant,
  type MerchantRecord,
  type StoreRecord,
} from "./commerce";
import type { AppDatabase } from "./db";
import type { MerchantStatus, MerchantVerificationStatus, StoreStatus } from "./domain";
import { normalizeNigerianWhatsAppPhone } from "./phone";

export const SELLER_ACTION_REPLAY_VERSION = "neo-seller-action-replay-v1" as const;

export type SellerActionAuthorization =
  | {
      kind: "verified_identity";
      actorUserId: string;
      subjectUserId: string;
    }
  | {
      kind: "verified_seller";
      actorUserId: string;
      merchantOwnerUserId: string;
      merchantId: string;
    };

export type SellerRegistrationActionFact = {
  authorization: Extract<SellerActionAuthorization, { kind: "verified_identity" }>;
  outcome: "created" | "resumed" | "store_repaired";
  merchantId: string;
  storeId: string;
  merchantName: string;
  merchantStatus: MerchantStatus;
  storeStatus: StoreStatus;
  verificationStatus: MerchantVerificationStatus;
  registrationSeparateFromVerification: true;
};

export type SellerActionFact = SellerRegistrationActionFact;

type ActionReceiptRow = {
  id: string;
  action_type: string;
  idempotency_key: string;
  actor_user_id: string;
  subject_type: string;
  subject_id: string;
  payload_hash: string;
  authority_json: string;
  result_json: string | null;
  status: "processing" | "completed" | "reconciling";
  created_at: string;
  updated_at: string;
};

export async function registerSellerWorkspaceAction(
  db: AppDatabase,
  input: {
    actorUserId: string;
    actorPhoneNumber: string;
    idempotencyKey: string;
    now?: Date;
  },
): Promise<{
  merchant: MerchantRecord;
  store: StoreRecord;
  fact: SellerRegistrationActionFact;
  replayed: boolean;
  receiptId: string;
}> {
  const actorUserId = required(input.actorUserId, "Seller registration actor");
  const idempotencyKey = required(input.idempotencyKey, "Seller registration idempotency key");
  return await db.withAdvisoryLock(`seller-workspace:${actorUserId}`, async () => await db.transaction(async (transaction) => {
    const user = await getUser(transaction, actorUserId);
    const canonicalActorPhone = normalizeNigerianWhatsAppPhone(input.actorPhoneNumber);
    if (normalizeNigerianWhatsAppPhone(user.phoneNumber) !== canonicalActorPhone) {
      throw new Error("Seller registration requires the canonical WhatsApp identity bound to the actor.");
    }

    const authorization: SellerRegistrationActionFact["authorization"] = {
      kind: "verified_identity",
      actorUserId: user.id,
      subjectUserId: user.id,
    };
    const payloadHash = sha256(canonicalJson({ actorUserId: user.id, canonicalActorPhone }));
    const existingReceipt = await transaction.queryOne<ActionReceiptRow>(
      "SELECT * FROM conversation_action_receipts WHERE action_type = 'create_seller_workspace' AND idempotency_key = $1",
      [idempotencyKey],
    );
    if (existingReceipt) {
      assertReceiptBinding(existingReceipt, { actorUserId: user.id, subjectType: "user", subjectId: user.id, payloadHash, authorization });
      if (existingReceipt.status !== "completed" || !existingReceipt.result_json) {
        throw new Error("Seller registration action is not durably complete.");
      }
      const fact = parseRegistrationFact(existingReceipt.result_json);
      const merchant = await getMerchant(transaction, fact.merchantId);
      const store = await getStore(transaction, fact.storeId);
      assertRegistrationOwnership(fact, merchant, store, user.id);
      return { merchant, store, fact, replayed: true, receiptId: existingReceipt.id };
    }

    const now = (input.now ?? new Date()).toISOString();
    const receiptId = randomUUID();
    await transaction.execute(
      `INSERT INTO conversation_action_receipts (
         id, action_type, idempotency_key, actor_user_id, subject_type, subject_id, payload_hash,
         authority_json, result_json, status, created_at, updated_at
       ) VALUES ($1, 'create_seller_workspace', $2, $3, 'user', $4, $5, $6, NULL, 'processing', $7, $8)`,
      [receiptId, idempotencyKey, user.id, user.id, payloadHash, canonicalJson(authorization), now, now],
    );

    const owner = await addUserRole(transaction, user.id, "merchant_owner");
    let merchant = await merchantForOwner(transaction, owner.id);
    let outcome: SellerRegistrationActionFact["outcome"];
    if (merchant) {
      outcome = "resumed";
    } else {
      const businessName = progressiveShopName(owner.phoneNumber);
      merchant = await createMerchant(transaction, {
        ownerUserId: owner.id,
        businessName,
        businessType: "whatsapp_progressive",
        category: "general",
        whatsappNumber: owner.phoneNumber,
        description: "Created automatically from WhatsApp. Delivery is the default fulfilment method.",
      });
      outcome = "created";
    }

    let store = await storeForMerchant(transaction, merchant.id);
    if (!store) {
      store = await createStore(transaction, {
        merchantId: merchant.id,
        name: merchant.businessName,
        slug: storeSlug(merchant.businessName, merchant.id),
      });
      if (outcome === "resumed") outcome = "store_repaired";
    }

    const fact: SellerRegistrationActionFact = {
      authorization,
      outcome,
      merchantId: merchant.id,
      storeId: store.id,
      merchantName: merchant.businessName,
      merchantStatus: merchant.status,
      storeStatus: store.status,
      verificationStatus: merchant.verificationStatus,
      registrationSeparateFromVerification: true,
    };
    await transaction.execute(
      "UPDATE conversation_action_receipts SET result_json = $1, status = 'completed', updated_at = $2 WHERE id = $3 AND status = 'processing'",
      [canonicalJson(fact), now, receiptId],
    );
    await insertAuditLogAsync(transaction, {
      actor: { actorType: "user", actorId: user.id },
      action: outcome === "store_repaired" ? "seller.workspace_store_repaired" : outcome === "created" ? "seller.workspace_registered" : "seller.workspace_resumed",
      entityType: "merchant",
      entityId: merchant.id,
      before: null,
      after: fact,
    });
    return { merchant, store, fact, replayed: false, receiptId };
  }));
}

export function sellerActionResultDigest(result: SellerActionFact): string {
  return sha256(canonicalJson(result));
}

export function replayFrozenSellerAction(input: {
  production: {
    version: typeof SELLER_ACTION_REPLAY_VERSION;
    tool: string;
    idempotencyKey: string;
    authorization: SellerActionAuthorization;
    result: SellerActionFact;
    resultDigest: string;
  };
  candidate: {
    tool: string;
    idempotencyKey: string;
    actorUserId: string;
    subjectId: string;
  };
  effects?: { database?: () => void; provider?: () => void };
}): {
  result: SellerActionFact;
  effects: { databaseReads: 0; databaseWrites: 0; providerCalls: 0 };
} {
  const { production, candidate } = input;
  if (production.version !== SELLER_ACTION_REPLAY_VERSION) throw new Error("Unsupported seller action replay version.");
  if (production.tool !== candidate.tool || production.idempotencyKey !== candidate.idempotencyKey) {
    throw new Error("Seller action replay action or idempotency drift.");
  }
  const actorUserId = production.authorization.actorUserId;
  const subjectId = production.authorization.kind === "verified_identity"
    ? production.authorization.subjectUserId
    : production.authorization.merchantId;
  if (candidate.actorUserId !== actorUserId || candidate.subjectId !== subjectId) {
    throw new Error("Seller action replay authority drift.");
  }
  if (sellerActionResultDigest(production.result) !== production.resultDigest) {
    throw new Error("Seller action replay result binding is invalid.");
  }
  if (production.tool === "create_seller_workspace") {
    const fact = production.result as SellerRegistrationActionFact;
    if (production.authorization.kind !== "verified_identity"
      || fact.authorization.kind !== "verified_identity"
      || fact.authorization.actorUserId !== actorUserId
      || fact.authorization.subjectUserId !== subjectId
      || !fact.merchantId.trim()
      || !fact.storeId.trim()
      || fact.registrationSeparateFromVerification !== true) {
      throw new Error("Seller registration replay result binding is invalid.");
    }
  } else {
    throw new Error(`Unsupported seller action replay tool: ${production.tool}.`);
  }
  return { result: structuredClone(production.result), effects: { databaseReads: 0, databaseWrites: 0, providerCalls: 0 } };
}

function assertReceiptBinding(
  receipt: ActionReceiptRow,
  expected: { actorUserId: string; subjectType: string; subjectId: string; payloadHash: string; authorization: SellerActionAuthorization },
): void {
  if (receipt.actor_user_id !== expected.actorUserId
    || receipt.subject_type !== expected.subjectType
    || receipt.subject_id !== expected.subjectId
    || receipt.payload_hash !== expected.payloadHash
    || receipt.authority_json !== canonicalJson(expected.authorization)) {
    throw new Error("Seller action idempotency receipt is stale or tampered.");
  }
}

function parseRegistrationFact(value: string): SellerRegistrationActionFact {
  const fact = JSON.parse(value) as SellerRegistrationActionFact;
  if (fact.authorization?.kind !== "verified_identity" || fact.registrationSeparateFromVerification !== true
    || !fact.merchantId?.trim() || !fact.storeId?.trim()) {
    throw new Error("Seller registration receipt result is invalid.");
  }
  return fact;
}

function assertRegistrationOwnership(
  fact: SellerRegistrationActionFact,
  merchant: MerchantRecord,
  store: StoreRecord,
  actorUserId: string,
): void {
  if (fact.authorization.actorUserId !== actorUserId
    || fact.authorization.subjectUserId !== actorUserId
    || merchant.ownerUserId !== actorUserId
    || store.merchantId !== merchant.id
    || merchant.id !== fact.merchantId
    || store.id !== fact.storeId) {
    throw new Error("Seller registration action ownership changed after completion.");
  }
}

function progressiveShopName(phoneNumber: string): string {
  const suffix = phoneNumber.replace(/\D/g, "").slice(-4) || "shop";
  return `WhatsApp Shop ${suffix}`;
}

function storeSlug(name: string, id: string): string {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40);
  return `${base || "store"}-${id.slice(0, 8)}`;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalValue(value));
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => [key, canonicalValue(item)]));
  }
  return value;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function required(value: string, label: string): string {
  const normalized = value.trim();
  if (!normalized) throw new Error(`${label} is required.`);
  return normalized;
}
