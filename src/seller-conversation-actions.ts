import { createHash, randomUUID } from "node:crypto";

import { insertAuditLogAsync } from "./audit";
import { createProduct, createProductVariant, getProduct, getProductVariant, publishProduct, type ProductRecord, type ProductVariantRecord } from "./catalog";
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

export type SellerProductPublicationActionFact = {
  authorization: Extract<SellerActionAuthorization, { kind: "verified_seller" }>;
  outcome: "published";
  draftCheckpointId: string;
  merchantId: string;
  storeId: string;
  productId: string;
  variantId: string;
  sku: string;
  title: string;
  price: number;
  initialStock: number;
  productStatus: "published";
  variantStatus: "active";
  mediaAttached: boolean;
};

export type SellerActionFact = SellerRegistrationActionFact | SellerProductPublicationActionFact;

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

export async function publishSellerProductAction(
  db: AppDatabase,
  input: {
    actorUserId: string;
    merchantId: string;
    storeId: string;
    idempotencyKey: string;
    draftCheckpointId: string;
    draft: { title: string; category: string; description: string; price: number; stock: number; imageUrl?: string };
    now?: Date;
  },
): Promise<{ product: ProductRecord; variant: ProductVariantRecord; fact: SellerProductPublicationActionFact; replayed: boolean; receiptId: string }> {
  const actorUserId = required(input.actorUserId, "Seller product actor");
  const merchantId = required(input.merchantId, "Seller product merchant");
  const storeId = required(input.storeId, "Seller product store");
  const idempotencyKey = required(input.idempotencyKey, "Seller product idempotency key");
  const draftCheckpointId = required(input.draftCheckpointId, "Seller product draft checkpoint");
  if (idempotencyKey !== `seller-product:${draftCheckpointId}`) {
    throw new Error("Seller product publication requires the stable draft checkpoint idempotency key.");
  }
  const draft = normalizedProductDraft(input.draft);
  return await db.withAdvisoryLock(`seller-product:${merchantId}:${draftCheckpointId}`, async () => await db.transaction(async (transaction) => {
    const merchant = await getMerchant(transaction, merchantId);
    const store = await getStore(transaction, storeId);
    if (merchant.ownerUserId !== actorUserId || store.merchantId !== merchant.id) {
      throw new Error("Seller product publication requires the current merchant owner and owned store.");
    }
    const authorization: SellerProductPublicationActionFact["authorization"] = {
      kind: "verified_seller", actorUserId, merchantOwnerUserId: merchant.ownerUserId, merchantId: merchant.id,
    };
    const payloadHash = sha256(canonicalJson({ draftCheckpointId, merchantId, storeId, draft }));
    const existing = await transaction.queryOne<ActionReceiptRow>(
      "SELECT * FROM conversation_action_receipts WHERE action_type = 'publish_seller_product' AND idempotency_key = $1",
      [idempotencyKey],
    );
    if (existing) {
      assertReceiptBinding(existing, { actorUserId, subjectType: "merchant", subjectId: merchantId, payloadHash, authorization });
      if (existing.status !== "completed" || !existing.result_json) throw new Error("Seller product action is not durably complete.");
      const fact = parseProductPublicationFact(existing.result_json);
      const product = await getProduct(transaction, fact.productId);
      const variant = await getProductVariant(transaction, fact.variantId);
      assertProductPublicationOwnership(fact, product, variant, storeId, merchantId, actorUserId);
      return { product, variant, fact, replayed: true, receiptId: existing.id };
    }
    const now = (input.now ?? new Date()).toISOString();
    const receiptId = randomUUID();
    await transaction.execute(
      `INSERT INTO conversation_action_receipts (
         id, action_type, idempotency_key, actor_user_id, subject_type, subject_id, payload_hash,
         authority_json, result_json, status, created_at, updated_at
       ) VALUES ($1, 'publish_seller_product', $2, $3, 'merchant', $4, $5, $6, NULL, 'processing', $7, $8)`,
      [receiptId, idempotencyKey, actorUserId, merchantId, payloadHash, canonicalJson(authorization), now, now],
    );
    const product = await createProduct(transaction, {
      storeId, title: draft.title, description: draft.description, category: draft.category,
      images: draft.imageUrl ? [draft.imageUrl] : [], basePrice: draft.price,
      aiGeneratedFields: { source: "whatsapp_confirmed_draft", checkpointId: draftCheckpointId },
    });
    const variant = await createProductVariant(transaction, {
      productId: product.id, sku: deterministicSellerSku(merchantId, draftCheckpointId), name: "Default",
      price: draft.price, initialStock: draft.stock, actorId: actorUserId,
    });
    const published = await publishProduct(transaction, product.id);
    const fact: SellerProductPublicationActionFact = {
      authorization, outcome: "published", draftCheckpointId, merchantId, storeId,
      productId: published.id, variantId: variant.id, sku: variant.sku, title: published.title,
      price: variant.price, initialStock: variant.quantityAvailable, productStatus: "published",
      variantStatus: "active", mediaAttached: Boolean(draft.imageUrl),
    };
    await transaction.execute("UPDATE conversation_action_receipts SET result_json = $1, status = 'completed', updated_at = $2 WHERE id = $3 AND status = 'processing'", [canonicalJson(fact), now, receiptId]);
    await insertAuditLogAsync(transaction, { actor: { actorType: "user", actorId: actorUserId }, action: "seller.product_published_from_confirmed_draft", entityType: "product", entityId: published.id, before: null, after: fact });
    return { product: published, variant, fact, replayed: false, receiptId };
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
  } else if (production.tool === "publish_seller_product") {
    const fact = production.result as SellerProductPublicationActionFact;
    if (production.authorization.kind !== "verified_seller"
      || fact.authorization.kind !== "verified_seller"
      || fact.authorization.actorUserId !== actorUserId
      || fact.authorization.merchantOwnerUserId !== actorUserId
      || fact.authorization.merchantId !== subjectId
      || fact.merchantId !== subjectId
      || !fact.storeId?.trim() || !fact.productId?.trim() || !fact.variantId?.trim() || !fact.sku?.trim()
      || fact.productStatus !== "published" || fact.variantStatus !== "active") {
      throw new Error("Seller product replay result binding is invalid.");
    }
  } else {
    throw new Error(`Unsupported seller action replay tool: ${production.tool}.`);
  }
  return { result: structuredClone(production.result), effects: { databaseReads: 0, databaseWrites: 0, providerCalls: 0 } };
}

function normalizedProductDraft(draft: { title: string; category: string; description: string; price: number; stock: number; imageUrl?: string }) {
  const title = required(draft.title, "Product title");
  const category = required(draft.category, "Product category");
  const description = required(draft.description, "Product description");
  if (!Number.isSafeInteger(draft.price) || draft.price <= 0) throw new Error("Product price must be a positive integer in minor units.");
  if (!Number.isSafeInteger(draft.stock) || draft.stock <= 0) throw new Error("Initial stock must be a positive integer.");
  const imageUrl = draft.imageUrl?.trim();
  if (imageUrl && !/^https:\/\//i.test(imageUrl)) throw new Error("Seller product media must use an HTTPS URL.");
  return { title, category, description, price: draft.price, stock: draft.stock, ...(imageUrl ? { imageUrl } : {}) };
}

function deterministicSellerSku(merchantId: string, checkpointId: string): string {
  return `WA-${sha256(`${merchantId}:${checkpointId}`).slice(0, 16).toUpperCase()}`;
}

function parseProductPublicationFact(value: string): SellerProductPublicationActionFact {
  const fact = JSON.parse(value) as SellerProductPublicationActionFact;
  if (fact.authorization?.kind !== "verified_seller" || fact.productStatus !== "published" || fact.variantStatus !== "active"
    || !fact.productId?.trim() || !fact.variantId?.trim() || !fact.storeId?.trim() || !fact.sku?.trim()) {
    throw new Error("Seller product receipt result is invalid.");
  }
  return fact;
}

function assertProductPublicationOwnership(
  fact: SellerProductPublicationActionFact,
  product: ProductRecord,
  variant: ProductVariantRecord,
  storeId: string,
  merchantId: string,
  actorUserId: string,
): void {
  if (fact.authorization.actorUserId !== actorUserId || fact.authorization.merchantOwnerUserId !== actorUserId
    || fact.authorization.merchantId !== merchantId || fact.merchantId !== merchantId || fact.storeId !== storeId
    || product.storeId !== storeId || product.id !== fact.productId || product.status !== "published"
    || variant.productId !== product.id || variant.id !== fact.variantId || variant.sku !== fact.sku) {
    throw new Error("Seller product action ownership changed after completion.");
  }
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
