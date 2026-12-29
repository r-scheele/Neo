import { assertStagingCommerceWrite } from "./staging-writes";
import type { RuntimeEnv } from "../shared/env";
import { createHash, randomUUID } from "node:crypto";

import { insertAuditLogAsync } from "../shared/audit";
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
  updateMerchantVerificationStatus,
  type MerchantRecord,
  type StoreRecord,
} from "./commerce";
import type { AppDatabase } from "../shared/db";
import { enqueueOutboxCommand, getOutboxCommand, type DeliveryMode } from "../shared/durable-queue";
import type { MerchantStatus, MerchantVerificationStatus, StoreStatus } from "../shared/domain";
import { getOrder, type OrderRecord } from "./orders";
import { chargebackLosses, isPaymentReserved } from "../shared/finance/ledger";
import { hasUnreadAdjustment, paymentForOrder } from "../shared/payments";
import { activePayoutAccountForMerchant } from "../shared/identity";
import { payoutTransferAttemptsForOwner } from "../shared/payout-execution";
import { activePayoutRecipientForOwner, latestPayoutVerificationAttemptForOwner, payoutEligibilityForOwner } from "../shared/payout-verification";
import { merchantPayoutReadSnapshot } from "./payouts";
import { normalizeNigerianWhatsAppPhone } from "../shared/phone";
import { sellerCustomerForMerchant, sellerFollowUpBody, sellerFollowUpPermission, type SellerFollowUpTemplate } from "./customers";
import { applySellerOrderAction, PaymentOnHoldError, type SellerOrderActionIntent } from "./seller-orders";
import { getShipmentQuote, latestPendingShipmentQuote, queueShipmentQuote, shipmentForOrder, type LogisticsProvider } from "../shared/shipments";
import { recordRetentionEvent } from "../shared/retention";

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

export type SellerShopNameChangeFact = {
  authorization: Extract<SellerActionAuthorization, { kind: "verified_seller" }>;
  merchantId: string;
  storeId: string;
  previousName: string;
  name: string;
  changedAt: string;
  alreadyApplied: boolean;
};

export type SellerProductPublicationActionFact = {
  authorization: Extract<SellerActionAuthorization, { kind: "verified_seller" }>;
  outcome: "published";
  draftCheckpointId: string;
  draftCheckpointVersion: string;
  draftCheckpointDigest: string;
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

export type SellerOrderFulfilmentAction = SellerOrderActionIntent;

export type SellerOrderFulfilmentActionFact = {
  authorization: Extract<SellerActionAuthorization, { kind: "verified_seller" }>;
  action: SellerOrderFulfilmentAction;
  merchantId: string;
  orderId: string;
  orderNumber: string;
  beforeStatus: string;
  afterStatus: string;
  paymentStatus?: string;
  quoteId?: string;
  quoteStatus?: string;
  shipmentId?: string;
  shipmentStatus?: string;
  providerCommandId?: string;
  providerOutcome: "not_contacted" | "quote_recorded" | "queued" | "confirmed";
  completionEvidence?: {
    kind: "shipment_delivered";
    shipmentId: string;
    shipmentStatus: "delivered";
    providerReferenceDigest: string;
  };
};

export type SellerCustomerFollowUpActionFact = {
  authorization: Extract<SellerActionAuthorization, { kind: "verified_seller" }>;
  merchantId: string;
  buyerId: string;
  template: SellerFollowUpTemplate;
  commandId: string;
  commandKey: string;
  actionKey: string;
  deliveryState: "queued" | "reconciling" | "failed" | "delivered";
  providerReferenceDigest?: string;
  messageBodyDigest: string;
  unrelatedBuyerSessionCreated: false;
};

export type SellerProtectedHandoffActionFact = {
  authorization: Extract<SellerActionAuthorization, { kind: "verified_seller" }>;
  actionKey: string;
  merchantId: string;
  storeId: string;
  scope: "protected_identity_and_payout";
  previousVerificationStatus: MerchantVerificationStatus;
  verificationStatus: MerchantVerificationStatus;
  protectedDestinations: {
    identityVerification: "/seller/payout-verification";
    payoutAccount: "/seller/settings/payouts";
    payoutLedger: "/seller/payouts";
  };
  payoutAccount?: {
    id: string;
    bankName: string;
    resolvedAccountName: string;
    status: "pending_confirmation" | "confirmed" | "declined" | "replaced";
  };
  recipient?: {
    id: string;
    version: string;
    provider: string;
    bankName: string;
    accountName: string;
    status: "pending_review" | "active" | "replaced" | "rejected" | "revoked";
    coolingUntil?: string;
  };
  eligibility: {
    status: "not_started" | "ineligible" | "pending_review" | "cooling" | "eligible" | "rejected" | "revoked";
    reason: string;
    coolingUntil?: string;
  };
  transfer: {
    confirmationRequired: true;
    killSwitchEnabled: boolean;
    latestStatus: "not_started" | "queued" | "processing" | "reconciling" | "paid" | "failed" | "cancelled";
    attemptId?: string;
    recipientId?: string;
    providerEvidenceDigest?: string;
    reconciliationRequired: boolean;
  };
  ledger: { currency: "NGN"; heldBalance: number; availableBalance: number };
  verificationAttemptStatus?: string;
  explicitConsent: true;
  secretsAcceptedInChat: false;
  providerContacted: false;
  moneyMoved: false;
  sandboxSuccessTreatedAsLive: false;
};

export type SellerActionFact = SellerRegistrationActionFact | SellerProductPublicationActionFact | SellerOrderFulfilmentActionFact | SellerCustomerFollowUpActionFact | SellerProtectedHandoffActionFact;

export type SellerReplayAuthorityBinding = {
  chatSessionId: string;
  sessionUserId: string;
  actorUserId: string;
  subjectType: "user" | "merchant" | "order" | "buyer";
  subjectId: string;
};

export type SellerFulfilmentReplayBinding = {
  orderId: string;
  action: SellerOrderFulfilmentAction;
  quoteId?: string;
  shipmentId?: string;
  providerOutcome: SellerOrderFulfilmentActionFact["providerOutcome"];
  providerCommandId?: string;
};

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

type SellerProductCheckpointRow = {
  id: string;
  chat_session_id: string;
  actor_user_id: string;
  schema_version: string;
  checkpoint: string;
  checkpoint_data_json: string;
  status: string;
  updated_at: string;
  expires_at: string | null;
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
  if (idempotencyKey !== `seller-workspace:${actorUserId}`) {
    throw new Error("Seller registration requires the stable unique-subject idempotency key.");
  }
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

export async function changeSellerShopNameOnceAction(
  db: AppDatabase,
  input: {
    actorUserId: string;
    merchantId: string;
    storeId: string;
    name: string;
    now?: Date;
  },
): Promise<{ merchant: MerchantRecord; store: StoreRecord; fact: SellerShopNameChangeFact }> {
  const actorUserId = required(input.actorUserId, "Shop-name actor");
  const merchantId = required(input.merchantId, "Shop-name merchant");
  const storeId = required(input.storeId, "Shop-name store");
  const name = normalizeSellerShopName(input.name);
  return await db.withAdvisoryLock(`seller-shop-name:${storeId}`, async () => await db.transaction(async (transaction) => {
    const merchant = await getMerchant(transaction, merchantId);
    const store = await getStore(transaction, storeId);
    if (merchant.ownerUserId !== actorUserId || store.merchantId !== merchant.id) {
      throw new Error("This shop name does not belong to the current seller.");
    }
    const authorization: SellerShopNameChangeFact["authorization"] = {
      kind: "verified_seller",
      actorUserId,
      merchantOwnerUserId: merchant.ownerUserId,
      merchantId: merchant.id,
    };
    if (store.nameChangedAt) {
      if (store.name === name && store.nameChangedByUserId === actorUserId) {
        return {
          merchant,
          store,
          fact: { authorization, merchantId, storeId, previousName: store.name, name, changedAt: store.nameChangedAt, alreadyApplied: true },
        };
      }
      throw new Error(`Your one shop-name change has already been used. ${store.name} stays unchanged.`);
    }
    if (store.name.toLocaleLowerCase("en-NG") === name.toLocaleLowerCase("en-NG")) {
      throw new Error("Choose a different shop name before confirming your one allowed change.");
    }
    const now = (input.now ?? new Date()).toISOString();
    const updated = await transaction.execute(
      `UPDATE stores
       SET name = $1, name_changed_at = $2, name_changed_by_user_id = $3, updated_at = $4
       WHERE id = $5 AND merchant_id = $6 AND name_changed_at IS NULL`,
      [name, now, actorUserId, now, store.id, merchant.id],
    );
    if (updated.changes !== 1) throw new Error("Your shop name could not be changed safely. Nothing was changed.");
    await transaction.execute(
      "UPDATE merchants SET business_name = $1, updated_at = $2 WHERE id = $3 AND owner_user_id = $4",
      [name, now, merchant.id, actorUserId],
    );
    const fact: SellerShopNameChangeFact = {
      authorization,
      merchantId,
      storeId,
      previousName: store.name,
      name,
      changedAt: now,
      alreadyApplied: false,
    };
    await insertAuditLogAsync(transaction, {
      actor: { actorType: "user", actorId: actorUserId },
      action: "seller.shop_name_changed_once",
      entityType: "store",
      entityId: store.id,
      before: { name: store.name, nameChangedAt: store.nameChangedAt },
      after: fact,
    });
    return { merchant: await getMerchant(transaction, merchant.id), store: await getStore(transaction, store.id), fact };
  }));
}

export function normalizeSellerShopName(value: string): string {
  const name = required(value, "Shop name").replace(/\s+/g, " ").trim();
  if (name.length < 2 || name.length > 60) throw new Error("Shop names must be between 2 and 60 characters.");
  if (/https?:\/\/|www\.|[\u0000-\u001f\u007f]/i.test(name)) throw new Error("Use a plain shop name without links or control characters.");
  if (/^neo(?:\s+(?:commerce|homes))?$/i.test(name) || /^seller on neo$/i.test(name)) {
    throw new Error("That name is reserved. Choose a distinct shop name.");
  }
  return name;
}

export async function publishSellerProductAction(
  db: AppDatabase,
  input: {
    actorUserId: string;
    chatSessionId: string;
    merchantId: string;
    storeId: string;
    idempotencyKey: string;
    draftCheckpointId: string;
    draft: { title: string; category: string; description: string; price: number; stock: number; imageUrl?: string };
    mediaAvailable?: (imageUrl: string) => Promise<boolean>;
    now?: Date;
  },
): Promise<{ product: ProductRecord; variant: ProductVariantRecord; fact: SellerProductPublicationActionFact; replayed: boolean; receiptId: string }> {
  const actorUserId = required(input.actorUserId, "Seller product actor");
  const chatSessionId = required(input.chatSessionId, "Seller product chat session");
  const merchantId = required(input.merchantId, "Seller product merchant");
  const storeId = required(input.storeId, "Seller product store");
  const idempotencyKey = required(input.idempotencyKey, "Seller product idempotency key");
  const draftCheckpointId = required(input.draftCheckpointId, "Seller product draft checkpoint");
  if (idempotencyKey !== `seller-product:${draftCheckpointId}`) {
    throw new Error("Seller product publication requires the stable draft checkpoint idempotency key.");
  }
  const draft = normalizedProductDraft(input.draft);
  if (draft.imageUrl && input.mediaAvailable && !await input.mediaAvailable(draft.imageUrl)) {
    throw new Error("Seller product media is unavailable; refresh or remove the image before publishing.");
  }
  return await db.withAdvisoryLock(`seller-product:${merchantId}:${draftCheckpointId}`, async () => await db.transaction(async (transaction) => {
    const merchant = await getMerchant(transaction, merchantId);
    const store = await getStore(transaction, storeId);
    if (merchant.ownerUserId !== actorUserId || store.merchantId !== merchant.id) {
      throw new Error("Seller product publication requires the current merchant owner and owned store.");
    }
    const checkpoint = await currentSellerProductCheckpoint(transaction, {
      chatSessionId, actorUserId, merchantId, storeId, draftCheckpointId, draft, now: input.now ?? new Date(),
    });
    const authorization: SellerProductPublicationActionFact["authorization"] = {
      kind: "verified_seller", actorUserId, merchantOwnerUserId: merchant.ownerUserId, merchantId: merchant.id,
    };
    const payloadHash = sha256(canonicalJson({ draftCheckpointId, draftCheckpointVersion: checkpoint.version, draftCheckpointDigest: checkpoint.digest, merchantId, storeId, draft }));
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
      authorization, outcome: "published", draftCheckpointId, draftCheckpointVersion: checkpoint.version, draftCheckpointDigest: checkpoint.digest, merchantId, storeId,
      productId: published.id, variantId: variant.id, sku: variant.sku, title: published.title,
      price: variant.price, initialStock: variant.quantityAvailable, productStatus: "published",
      variantStatus: "active", mediaAttached: Boolean(draft.imageUrl),
    };
    await transaction.execute("UPDATE conversation_action_receipts SET result_json = $1, status = 'completed', updated_at = $2 WHERE id = $3 AND status = 'processing'", [canonicalJson(fact), now, receiptId]);
    await insertAuditLogAsync(transaction, { actor: { actorType: "user", actorId: actorUserId }, action: "seller.product_published_from_confirmed_draft", entityType: "product", entityId: published.id, before: null, after: fact });
    return { product: published, variant, fact, replayed: false, receiptId };
  }));
}

export async function executeSellerOrderFulfilmentAction(
  db: AppDatabase,
  input: {
    actorUserId: string;
    merchantId: string;
    orderId: string;
    action: SellerOrderFulfilmentAction;
    expectedOrderStatus: string;
    expectedQuoteId?: string;
    idempotencyKey: string;
    stagingCommerceEnv?: RuntimeEnv;
    logisticsProvider?: LogisticsProvider;
    logisticsDeliveryMode?: DeliveryMode;
    traceId?: string;
    now?: Date;
  },
): Promise<{ order: OrderRecord; fact: SellerOrderFulfilmentActionFact; replayed: boolean; receiptId: string }> {
  const actorUserId = required(input.actorUserId, "Seller fulfilment actor");
  const merchantId = required(input.merchantId, "Seller fulfilment merchant");
  const orderId = required(input.orderId, "Seller fulfilment order");
  const idempotencyKey = required(input.idempotencyKey, "Seller fulfilment idempotency key");
  return await db.withAdvisoryLock(`seller-fulfilment:${orderId}`, async () => {
    const merchant = await getMerchant(db, merchantId);
    const user = await getUser(db, actorUserId);
    if (merchant.ownerUserId !== actorUserId) throw new Error("Seller fulfilment requires the current merchant owner.");
    await assertStagingCommerceWrite(db, input.stagingCommerceEnv, user.phoneNumber);
    const authorization: SellerOrderFulfilmentActionFact["authorization"] = { kind: "verified_seller", actorUserId, merchantOwnerUserId: merchant.ownerUserId, merchantId };
    const payloadHash = sha256(canonicalJson({ merchantId, orderId, action: input.action, expectedOrderStatus: input.expectedOrderStatus, expectedQuoteId: input.expectedQuoteId }));
    const existing = await db.queryOne<ActionReceiptRow>("SELECT * FROM conversation_action_receipts WHERE action_type = $1 AND idempotency_key = $2", [`seller_order_${input.action}`, idempotencyKey]);
    if (existing) {
      assertReceiptBinding(existing, { actorUserId, subjectType: "order", subjectId: orderId, payloadHash, authorization });
      if (existing.status !== "completed" || !existing.result_json) throw new Error("Seller fulfilment action requires reconciliation before retry.");
      const fact = parseSellerOrderFulfilmentFact(existing.result_json);
      const order = await getOrder(db, fact.orderId);
      assertSellerOrderFulfilmentOwnership(fact, order, merchantId, actorUserId);
      return { order, fact, replayed: true, receiptId: existing.id };
    }
    const before = await getOrder(db, orderId);
    if (before.merchantId !== merchantId) throw new Error("Order is not linked to this seller.");
    if (before.status !== input.expectedOrderStatus) throw new Error("Seller order state is stale; refresh before acting.");
    const payment = await paymentForOrder(db, orderId);
    // An order that came back after a chargeback was lost for a part goes on like any other paid order.
    if (!payment || !await chargebackLosses(db, payment) || !["paid", "accepted", "preparing", "ready_for_dispatch", "delivered"].includes(before.status)) {
      throw new Error("Seller fulfilment requires a confirmed buyer payment and current paid order state.");
    }
    if (await hasUnreadAdjustment(db, payment) || await isPaymentReserved(db, payment.id)) throw new Error("The payment for this order is on hold, so this order cannot go on. Contact Neo support before you send anything.");
    const shipmentBefore = await shipmentForOrder(db, orderId);
    if (input.action === "complete_order" && (!shipmentBefore
      || shipmentBefore.orderId !== before.id
      || before.shipmentId !== shipmentBefore.id
      || shipmentBefore.status !== "delivered")) {
      throw new Error("Seller completion requires synchronized provider-evidenced delivered shipment state. Pickup completion needs a separate authorized pickup policy.");
    }
    const quote = await latestPendingShipmentQuote(db, orderId);
    if (input.expectedQuoteId !== undefined && quote?.id !== input.expectedQuoteId) throw new Error("Seller dispatch quote is stale or changed.");
    const now = (input.now ?? new Date()).toISOString();
    const receiptId = randomUUID();
    await db.execute(
      `INSERT INTO conversation_action_receipts (id, action_type, idempotency_key, actor_user_id, subject_type, subject_id, payload_hash, authority_json, result_json, status, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'order', $5, $6, $7, NULL, 'processing', $8, $9)`,
      [receiptId, `seller_order_${input.action}`, idempotencyKey, actorUserId, orderId, payloadHash, canonicalJson(authorization), now, now],
    );
    try {
      let providerCommandId: string | undefined;
      const logisticsProvider = input.logisticsProvider;
      const result: Awaited<ReturnType<typeof applySellerOrderAction>> = input.action === "request_dispatch" && logisticsProvider
        ? await (async () => {
            if (!merchant.pickupAddressId) throw new Error("Add a merchant pickup address before requesting dispatch.");
            if (!before.deliveryAddressId) throw new Error("Delivery address is missing for this order. Ask the buyer to complete web checkout or confirm the address in WhatsApp.");
            const command = await queueShipmentQuote(db, {
              orderId: before.id,
              pickupAddressId: merchant.pickupAddressId,
              deliveryAddressId: before.deliveryAddressId,
              actor: { actorType: "user", actorId: actorUserId },
              provider: logisticsProvider,
              idempotencyKey,
              traceId: input.traceId ?? `seller-order:${before.id}`,
            });
            providerCommandId = command.id;
            return { order: before };
          })()
        : await applySellerOrderAction(db, { merchant, user, order: before, intent: input.action, stagingCommerceEnv: input.stagingCommerceEnv, logisticsProvider: input.logisticsProvider, logisticsDeliveryMode: input.logisticsDeliveryMode, traceId: input.traceId });
      const after = await getOrder(db, orderId);
      const currentQuote = result.quote ?? (quote ? await getShipmentQuote(db, quote.id) : await latestPendingShipmentQuote(db, orderId));
      const shipment = "shipment" in result ? result.shipment ?? await shipmentForOrder(db, orderId) : await shipmentForOrder(db, orderId);
      const providerOutcome: SellerOrderFulfilmentActionFact["providerOutcome"] = input.action === "request_dispatch"
        ? providerCommandId ? "queued" : "quote_recorded"
        : input.action === "confirm_dispatch"
          ? (input.stagingCommerceEnv?.APP_ENV === "staging" || input.logisticsDeliveryMode === "outbox") ? "queued" : "confirmed"
          : "not_contacted";
      const fact: SellerOrderFulfilmentActionFact = {
        authorization, action: input.action, merchantId, orderId, orderNumber: after.orderNumber,
        beforeStatus: before.status, afterStatus: after.status, ...(payment ? { paymentStatus: payment.status } : {}),
        ...(currentQuote ? { quoteId: currentQuote.id, quoteStatus: currentQuote.status } : {}),
        ...(shipment ? { shipmentId: shipment.id, shipmentStatus: shipment.status } : {}), providerOutcome,
        ...(providerCommandId ? { providerCommandId } : {}),
        ...(input.action === "complete_order" && shipmentBefore ? { completionEvidence: {
          kind: "shipment_delivered" as const,
          shipmentId: shipmentBefore.id,
          shipmentStatus: "delivered" as const,
          providerReferenceDigest: sha256(shipmentBefore.providerReference),
        } } : {}),
      };
      await db.transaction(async (transaction) => {
        await transaction.execute("UPDATE conversation_action_receipts SET result_json = $1, status = 'completed', updated_at = $2 WHERE id = $3 AND status = 'processing'", [canonicalJson(fact), now, receiptId]);
        await insertAuditLogAsync(transaction, { actor: { actorType: "user", actorId: actorUserId }, action: `seller.order_${input.action}`, entityType: "order", entityId: orderId, before, after: fact });
      });
      return { order: after, fact, replayed: false, receiptId };
    } catch (error) {
      // Nothing was changed, so the same tap must work again when the payment is free.
      if (error instanceof PaymentOnHoldError) await db.execute("DELETE FROM conversation_action_receipts WHERE id = $1 AND status = 'processing'", [receiptId]);
      else await db.execute("UPDATE conversation_action_receipts SET status = 'reconciling', updated_at = $1 WHERE id = $2 AND status = 'processing'", [now, receiptId]);
      throw error;
    }
  });
}

export async function queueSellerCustomerFollowUpAction(
  db: AppDatabase,
  input: { actorUserId: string; merchantId: string; buyerId: string; template: SellerFollowUpTemplate; provider: string; idempotencyKey: string; traceId: string; now?: Date },
): Promise<{ fact: SellerCustomerFollowUpActionFact; replayed: boolean; receiptId: string }> {
  const actorUserId = required(input.actorUserId, "Seller follow-up actor");
  const merchantId = required(input.merchantId, "Seller follow-up merchant");
  const buyerId = required(input.buyerId, "Seller follow-up buyer");
  const idempotencyKey = required(input.idempotencyKey, "Seller follow-up idempotency key");
  const provider = required(input.provider, "Seller follow-up provider");
  if (!(["payment_reminder", "thank_you", "fresh_stock"] as string[]).includes(input.template)) {
    throw new Error("Seller follow-up requires an approved template.");
  }
  const actionKey = `seller-follow-up:${merchantId}:${buyerId}:${input.template}`;
  if (idempotencyKey !== actionKey) throw new Error("Seller follow-up requires the stable merchant, customer, and template command key.");
  return await db.withAdvisoryLock(`seller-follow-up:${merchantId}:${buyerId}:${input.template}`, async () => await db.transaction(async (transaction) => {
    const merchant = await getMerchant(transaction, merchantId);
    if (merchant.ownerUserId !== actorUserId) throw new Error("Seller follow-up requires the current merchant owner.");
    const customer = await sellerCustomerForMerchant(transaction, merchantId, buyerId);
    if (!customer || customer.buyer.id !== buyerId) throw new Error("Seller customer is not in this merchant's order history.");
    const permission = await sellerFollowUpPermission(transaction, customer, input.template);
    if (!permission.allowed) throw new Error(permission.reason);
    const body = sellerFollowUpBody(merchant, customer, input.template);
    if (body.length > 500) throw new Error("Seller follow-up template output is too long.");
    const authorization: SellerCustomerFollowUpActionFact["authorization"] = { kind: "verified_seller", actorUserId, merchantOwnerUserId: merchant.ownerUserId, merchantId };
    const payloadHash = sha256(canonicalJson({ merchantId, buyerId, template: input.template, bodyDigest: sha256(body), provider }));
    const existing = await transaction.queryOne<ActionReceiptRow>("SELECT * FROM conversation_action_receipts WHERE action_type = 'seller_customer_follow_up' AND idempotency_key = $1", [idempotencyKey]);
    if (existing) {
      assertReceiptBinding(existing, { actorUserId, subjectType: "buyer", subjectId: buyerId, payloadHash, authorization });
      if (existing.status !== "completed" || !existing.result_json) throw new Error("Seller follow-up action requires reconciliation before retry.");
      return { fact: parseSellerCustomerFollowUpFact(existing.result_json), replayed: true, receiptId: existing.id };
    }
    const now = (input.now ?? new Date()).toISOString();
    const receiptId = randomUUID();
    await transaction.execute(
      `INSERT INTO conversation_action_receipts (id, action_type, idempotency_key, actor_user_id, subject_type, subject_id, payload_hash, authority_json, result_json, status, created_at, updated_at)
       VALUES ($1, 'seller_customer_follow_up', $2, $3, 'buyer', $4, $5, $6, NULL, 'processing', $7, $8)`,
      [receiptId, idempotencyKey, actorUserId, buyerId, payloadHash, canonicalJson(authorization), now, now],
    );
    const commandKey = `seller_follow_up:${actionKey}`;
    const { command } = await enqueueOutboxCommand(transaction, {
      commandType: "whatsapp_send", aggregateType: "seller_customer", aggregateId: `${merchantId}:${buyerId}`,
      payload: { message: { toPhoneNumber: customer.buyer.phoneNumber, messageType: "text", body }, sourceEventId: idempotencyKey },
      idempotencyKey: commandKey, orderingSequence: 0, provider, traceId: input.traceId,
    });
    const fact: SellerCustomerFollowUpActionFact = { authorization, merchantId, buyerId, template: input.template, commandId: command.id, commandKey, actionKey, deliveryState: "queued", messageBodyDigest: sha256(body), unrelatedBuyerSessionCreated: false };
    await transaction.execute("UPDATE conversation_action_receipts SET result_json = $1, status = 'completed', updated_at = $2 WHERE id = $3 AND status = 'processing'", [canonicalJson(fact), now, receiptId]);
    await recordRetentionEvent(transaction, {
      eventType: "seller_follow_up_queued",
      sourceType: "conversation_action_receipt",
      sourceId: receiptId,
      idempotencyKey: `retention:seller-follow-up:${receiptId}`,
      actorUserId,
      merchantId,
      properties: { template: input.template },
      occurredAt: now,
    });
    await insertAuditLogAsync(transaction, { actor: { actorType: "user", actorId: actorUserId }, action: "seller.customer_follow_up_queued", entityType: "user", entityId: buyerId, before: null, after: fact });
    return { fact, replayed: false, receiptId };
  }));
}

export async function sellerCustomerFollowUpDeliveryStatus(
  db: AppDatabase,
  input: { actorUserId: string; merchantId: string; buyerId: string; template: SellerFollowUpTemplate },
): Promise<SellerCustomerFollowUpActionFact> {
  const actionKey = `seller-follow-up:${required(input.merchantId, "Seller follow-up merchant")}:${required(input.buyerId, "Seller follow-up buyer")}:${input.template}`;
  const merchant = await getMerchant(db, input.merchantId);
  if (merchant.ownerUserId !== input.actorUserId) throw new Error("Seller follow-up status requires the current merchant owner.");
  if (!await sellerCustomerForMerchant(db, input.merchantId, input.buyerId)) throw new Error("Seller customer is not in this merchant's order history.");
  const receipt = await db.queryOne<ActionReceiptRow>("SELECT * FROM conversation_action_receipts WHERE action_type = 'seller_customer_follow_up' AND idempotency_key = $1", [actionKey]);
  if (!receipt?.result_json || receipt.status !== "completed") throw new Error("Seller follow-up has not been queued for this customer and template.");
  const fact = parseSellerCustomerFollowUpFact(receipt.result_json);
  const command = await getOutboxCommand(db, fact.commandId);
  const deliveryState: SellerCustomerFollowUpActionFact["deliveryState"] = command.status === "completed" && command.providerReference
    ? "delivered"
    : command.status === "reconciling" ? "reconciling"
    : command.status === "dead_letter" || command.status === "cancelled" ? "failed"
    : "queued";
  return {
    ...fact,
    deliveryState,
    ...(deliveryState === "delivered" ? { providerReferenceDigest: sha256(command.providerReference!) } : {}),
  };
}

export async function openSellerProtectedHandoffAction(
  db: AppDatabase,
  input: { actorUserId: string; merchantId: string; storeId: string; explicitConsent: true; idempotencyKey: string; transfersEnabled?: boolean; now?: Date },
): Promise<{ merchant: MerchantRecord; store: StoreRecord; fact: SellerProtectedHandoffActionFact; replayed: boolean; receiptId: string }> {
  const actorUserId = required(input.actorUserId, "Protected handoff actor");
  const merchantId = required(input.merchantId, "Protected handoff merchant");
  const storeId = required(input.storeId, "Protected handoff store");
  const idempotencyKey = required(input.idempotencyKey, "Protected handoff idempotency key");
  if (input.explicitConsent !== true) throw new Error("Protected verification handoff requires explicit seller consent.");
  return await db.withAdvisoryLock(`seller-protected-handoff:${merchantId}`, async () => await db.transaction(async (transaction) => {
    let merchant = await getMerchant(transaction, merchantId);
    const store = await getStore(transaction, storeId);
    if (merchant.ownerUserId !== actorUserId || store.merchantId !== merchant.id) throw new Error("Protected handoff requires the current merchant owner and owned store.");
    const authorization: SellerProtectedHandoffActionFact["authorization"] = { kind: "verified_seller", actorUserId, merchantOwnerUserId: merchant.ownerUserId, merchantId };
    const payloadHash = sha256(canonicalJson({ merchantId, storeId, scope: "protected_identity_and_payout", explicitConsent: true, transfersEnabled: input.transfersEnabled === true }));
    const existing = await transaction.queryOne<ActionReceiptRow>("SELECT * FROM conversation_action_receipts WHERE action_type = 'seller_protected_handoff' AND idempotency_key = $1", [idempotencyKey]);
    if (existing) {
      assertReceiptBinding(existing, { actorUserId, subjectType: "merchant", subjectId: merchantId, payloadHash, authorization });
      if (existing.status !== "completed" || !existing.result_json) throw new Error("Protected handoff requires reconciliation before retry.");
      const fact = parseSellerProtectedHandoffFact(existing.result_json);
      return { merchant, store, fact, replayed: true, receiptId: existing.id };
    }
    const previousVerificationStatus = merchant.verificationStatus;
    const now = (input.now ?? new Date()).toISOString();
    const receiptId = randomUUID();
    await transaction.execute(
      `INSERT INTO conversation_action_receipts (id, action_type, idempotency_key, actor_user_id, subject_type, subject_id, payload_hash, authority_json, result_json, status, created_at, updated_at)
       VALUES ($1, 'seller_protected_handoff', $2, $3, 'merchant', $4, $5, $6, NULL, 'processing', $7, $8)`,
      [receiptId, idempotencyKey, actorUserId, merchantId, payloadHash, canonicalJson(authorization), now, now],
    );
    if (merchant.verificationStatus !== "verified" && merchant.verificationStatus !== "pending") {
      merchant = await updateMerchantVerificationStatus(transaction, merchant.id, "pending", { actorType: "user", actorId: actorUserId }, "Seller explicitly consented to continue identity verification in the protected provider flow.");
    }
    const payoutAccount = await activePayoutAccountForMerchant(transaction, merchantId);
    const recipient = await activePayoutRecipientForOwner(transaction, "merchant", merchantId);
    const eligibility = await payoutEligibilityForOwner(transaction, "merchant", merchantId);
    const verificationAttempt = await latestPayoutVerificationAttemptForOwner(transaction, "merchant", merchantId);
    const transferAttempts = await payoutTransferAttemptsForOwner(transaction, "merchant", merchantId);
    const latestTransfer = transferAttempts[0];
    const ledger = await merchantPayoutReadSnapshot(transaction, merchantId);
    const fact: SellerProtectedHandoffActionFact = {
      authorization, actionKey: idempotencyKey, merchantId, storeId, scope: "protected_identity_and_payout", previousVerificationStatus, verificationStatus: merchant.verificationStatus,
      protectedDestinations: { identityVerification: "/seller/payout-verification", payoutAccount: "/seller/settings/payouts", payoutLedger: "/seller/payouts" },
      ...(payoutAccount ? { payoutAccount: { id: payoutAccount.id, bankName: payoutAccount.bankName, resolvedAccountName: payoutAccount.resolvedAccountName, status: payoutAccount.status } } : {}),
      ...(recipient ? { recipient: { id: recipient.id, version: recipient.updatedAt, provider: recipient.provider, bankName: recipient.bankName, accountName: recipient.accountName, status: recipient.status, ...(recipient.coolingUntil ? { coolingUntil: recipient.coolingUntil } : {}) } } : {}),
      eligibility: eligibility ? { status: eligibility.status, reason: eligibility.reason, ...(eligibility.coolingUntil ? { coolingUntil: eligibility.coolingUntil } : {}) } : { status: "not_started", reason: "Complete the protected payout verification and review flow before transfers can be eligible." },
      transfer: {
        confirmationRequired: true,
        killSwitchEnabled: input.transfersEnabled === true,
        latestStatus: latestTransfer?.status ?? "not_started",
        ...(latestTransfer ? { attemptId: latestTransfer.id, recipientId: latestTransfer.recipientId } : {}),
        ...(latestTransfer?.status === "paid" && latestTransfer.providerReference ? { providerEvidenceDigest: sha256(latestTransfer.providerReference) } : {}),
        reconciliationRequired: latestTransfer?.status === "processing" || latestTransfer?.status === "reconciling",
      },
      ledger: { currency: ledger.currency, heldBalance: ledger.heldBalance, availableBalance: ledger.availableBalance },
      ...(verificationAttempt ? { verificationAttemptStatus: verificationAttempt.status } : {}),
      explicitConsent: true, secretsAcceptedInChat: false, providerContacted: false, moneyMoved: false, sandboxSuccessTreatedAsLive: false,
    };
    await transaction.execute("UPDATE conversation_action_receipts SET result_json = $1, status = 'completed', updated_at = $2 WHERE id = $3 AND status = 'processing'", [canonicalJson(fact), now, receiptId]);
    await insertAuditLogAsync(transaction, { actor: { actorType: "user", actorId: actorUserId }, action: "seller.protected_verification_handoff_opened", entityType: "merchant", entityId: merchantId, before: { verificationStatus: previousVerificationStatus }, after: fact });
    return { merchant, store, fact, replayed: false, receiptId };
  }));
}

export function sellerActionResultDigest(result: SellerActionFact): string {
  return sha256(canonicalJson(result));
}

export function sellerReplayAuthorityDigest(binding: SellerReplayAuthorityBinding): string {
  return sha256(canonicalJson(binding));
}

export function sellerFulfilmentReplayDigest(binding: SellerFulfilmentReplayBinding): string {
  return sha256(canonicalJson(binding));
}

export function replayFrozenSellerAction(input: {
  production: {
    version: typeof SELLER_ACTION_REPLAY_VERSION;
    tool: string;
    idempotencyKey: string;
    authorization: SellerActionAuthorization;
    authorityBinding: SellerReplayAuthorityBinding;
    authorityDigest: string;
    checkpointBinding?: { id: string; version: string; digest: string };
    fulfilmentBinding?: SellerFulfilmentReplayBinding;
    fulfilmentDigest?: string;
    result: SellerActionFact;
    resultDigest: string;
    groundedResult: SellerActionFact;
    groundedResultDigest: string;
    trustedReceipt: {
      actionType: string;
      idempotencyKey: string;
      actorUserId: string;
      subjectType: string;
      subjectId: string;
      authorization: unknown;
      result: unknown;
      status: string;
    };
  };
  candidate: {
    tool: string;
    idempotencyKey: string;
    authorityBinding: SellerReplayAuthorityBinding;
    authorityDigest: string;
    checkpointBinding?: { id: string; version: string; digest: string };
    fulfilmentBinding?: SellerFulfilmentReplayBinding;
    fulfilmentDigest?: string;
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
  const receipt = production.trustedReceipt;
  const receiptActionType = production.tool === "queue_seller_customer_follow_up"
    ? "seller_customer_follow_up"
    : production.tool === "open_seller_protected_handoff" ? "seller_protected_handoff" : production.tool;
  const receiptBindingMismatches = [
    receipt.status !== "completed" ? "status" : undefined,
    receipt.actionType !== receiptActionType ? "action_type" : undefined,
    receipt.idempotencyKey !== production.idempotencyKey ? "idempotency_key" : undefined,
    receipt.actorUserId !== production.authorityBinding.actorUserId ? "actor" : undefined,
    receipt.subjectType !== production.authorityBinding.subjectType ? "subject_type" : undefined,
    receipt.subjectId !== production.authorityBinding.subjectId ? "subject" : undefined,
    canonicalJson(receipt.authorization) !== canonicalJson(production.authorization) ? "authorization" : undefined,
    canonicalJson(receipt.result) !== canonicalJson(production.result) ? "result" : undefined,
  ].filter(Boolean);
  if (receiptBindingMismatches.length > 0) {
    throw new Error(`Seller action replay trusted receipt binding is invalid (${receiptBindingMismatches.join(", ")}).`);
  }
  if (sellerReplayAuthorityDigest(production.authorityBinding) !== production.authorityDigest
    || sellerReplayAuthorityDigest(candidate.authorityBinding) !== candidate.authorityDigest) {
    throw new Error("Seller action replay authority digest is invalid.");
  }
  const authorityFields: Array<keyof SellerReplayAuthorityBinding> = ["chatSessionId", "sessionUserId", "actorUserId", "subjectType", "subjectId"];
  if (authorityFields.some((field) => production.authorityBinding[field] !== candidate.authorityBinding[field])) {
    throw new Error("Seller action replay authority drift.");
  }
  const actorUserId = production.authorization.actorUserId;
  const subjectId = production.authorization.kind === "verified_identity"
    ? production.authorization.subjectUserId
    : production.authorization.merchantId;
  if (production.authorityBinding.actorUserId !== actorUserId
    || production.authorityBinding.sessionUserId !== actorUserId
    || (production.authorization.kind === "verified_identity"
      ? production.authorityBinding.subjectType !== "user" || production.authorityBinding.subjectId !== subjectId
      : production.authorityBinding.subjectType === "user")) {
    throw new Error("Seller action replay authority drift.");
  }
  if (sellerActionResultDigest(production.result) !== production.resultDigest) {
    throw new Error("Seller action replay result binding is invalid.");
  }
  if (sellerActionResultDigest(production.groundedResult) !== production.groundedResultDigest
    || canonicalJson(production.groundedResult) !== canonicalJson(production.result)) {
    throw new Error("Seller action replay grounded result binding is invalid.");
  }
  if (production.tool === "create_seller_workspace") {
    const fact = production.result as SellerRegistrationActionFact;
    if (production.authorization.kind !== "verified_identity"
      || fact.authorization.kind !== "verified_identity"
      || fact.authorization.actorUserId !== actorUserId
      || fact.authorization.subjectUserId !== subjectId
      || production.authorityBinding.subjectId !== fact.authorization.subjectUserId
      || !fact.merchantId.trim()
      || !fact.storeId.trim()
      || fact.registrationSeparateFromVerification !== true) {
      throw new Error("Seller registration replay result binding is invalid.");
    }
  } else if (production.tool === "publish_seller_product") {
    const fact = production.result as SellerProductPublicationActionFact;
    if (!production.checkpointBinding || !candidate.checkpointBinding
      || production.checkpointBinding.id !== candidate.checkpointBinding.id
      || production.checkpointBinding.version !== candidate.checkpointBinding.version
      || production.checkpointBinding.digest !== candidate.checkpointBinding.digest
      || production.checkpointBinding.id !== fact.draftCheckpointId
      || production.checkpointBinding.version !== fact.draftCheckpointVersion
      || production.checkpointBinding.digest !== fact.draftCheckpointDigest) {
      throw new Error("Seller product replay checkpoint binding is invalid.");
    }
    if (production.authorization.kind !== "verified_seller"
      || fact.authorization.kind !== "verified_seller"
      || fact.authorization.actorUserId !== actorUserId
      || fact.authorization.merchantOwnerUserId !== actorUserId
      || fact.authorization.merchantId !== subjectId
      || fact.merchantId !== subjectId
      || production.authorityBinding.subjectType !== "merchant" || production.authorityBinding.subjectId !== fact.merchantId
      || !fact.draftCheckpointVersion?.trim() || !/^[0-9a-f]{64}$/i.test(fact.draftCheckpointDigest)
      || !fact.storeId?.trim() || !fact.productId?.trim() || !fact.variantId?.trim() || !fact.sku?.trim()
      || fact.productStatus !== "published" || fact.variantStatus !== "active") {
      throw new Error("Seller product replay result binding is invalid.");
    }
  } else if (production.tool.startsWith("seller_order_")) {
    const fact = production.result as SellerOrderFulfilmentActionFact;
    if (!production.fulfilmentBinding || !candidate.fulfilmentBinding
      || sellerFulfilmentReplayDigest(production.fulfilmentBinding) !== production.fulfilmentDigest
      || sellerFulfilmentReplayDigest(candidate.fulfilmentBinding) !== candidate.fulfilmentDigest
      || canonicalJson(production.fulfilmentBinding) !== canonicalJson(candidate.fulfilmentBinding)
      || production.fulfilmentBinding.orderId !== fact.orderId
      || production.fulfilmentBinding.action !== fact.action
      || production.fulfilmentBinding.quoteId !== fact.quoteId
      || production.fulfilmentBinding.shipmentId !== fact.shipmentId
      || production.fulfilmentBinding.providerOutcome !== fact.providerOutcome
      || production.fulfilmentBinding.providerCommandId !== fact.providerCommandId) {
      throw new Error("Seller fulfilment replay evidence binding is invalid.");
    }
    if (production.authorization.kind !== "verified_seller" || fact.authorization.kind !== "verified_seller"
      || fact.authorization.actorUserId !== actorUserId || fact.authorization.merchantOwnerUserId !== actorUserId
      || fact.authorization.merchantId !== subjectId || fact.merchantId !== subjectId
      || production.authorityBinding.subjectType !== "order" || production.authorityBinding.subjectId !== fact.orderId
      || !fact.orderId?.trim() || !fact.orderNumber?.trim() || production.tool !== `seller_order_${fact.action}`) {
      throw new Error("Seller order fulfilment replay result binding is invalid.");
    }
    if (fact.action === "complete_order" && (!fact.completionEvidence
      || fact.completionEvidence.kind !== "shipment_delivered"
      || fact.completionEvidence.shipmentId !== fact.shipmentId
      || fact.completionEvidence.shipmentStatus !== "delivered"
      || !/^[0-9a-f]{64}$/i.test(fact.completionEvidence.providerReferenceDigest))) {
      throw new Error("Seller order completion replay evidence is invalid.");
    }
  } else if (production.tool === "queue_seller_customer_follow_up") {
    const fact = production.result as SellerCustomerFollowUpActionFact;
    if (production.authorization.kind !== "verified_seller" || fact.authorization.kind !== "verified_seller"
      || fact.authorization.actorUserId !== actorUserId || fact.authorization.merchantOwnerUserId !== actorUserId
      || fact.authorization.merchantId !== subjectId || fact.merchantId !== subjectId || !fact.buyerId?.trim()
      || production.authorityBinding.subjectType !== "buyer" || production.authorityBinding.subjectId !== fact.buyerId
      || !fact.commandId?.trim() || !fact.commandKey?.trim() || !fact.actionKey?.trim()
      || !["queued", "reconciling", "failed", "delivered"].includes(fact.deliveryState)
      || (fact.deliveryState === "delivered" && !/^[0-9a-f]{64}$/i.test(fact.providerReferenceDigest ?? ""))
      || fact.unrelatedBuyerSessionCreated !== false) {
      throw new Error("Seller customer follow-up replay result binding is invalid.");
    }
  } else if (production.tool === "open_seller_protected_handoff") {
    const fact = production.result as SellerProtectedHandoffActionFact;
    if (production.authorization.kind !== "verified_seller" || fact.authorization.kind !== "verified_seller"
      || fact.authorization.actorUserId !== actorUserId || fact.authorization.merchantOwnerUserId !== actorUserId
      || fact.authorization.merchantId !== subjectId || fact.merchantId !== subjectId || !fact.storeId?.trim()
      || production.authorityBinding.subjectType !== "merchant" || production.authorityBinding.subjectId !== fact.merchantId
      || !fact.actionKey?.trim() || fact.actionKey !== production.idempotencyKey
      || fact.scope !== "protected_identity_and_payout" || fact.explicitConsent !== true || fact.secretsAcceptedInChat !== false
      || fact.transfer.confirmationRequired !== true || typeof fact.transfer.killSwitchEnabled !== "boolean"
      || fact.ledger.currency !== "NGN" || fact.ledger.heldBalance < 0 || fact.ledger.availableBalance < 0
      || (fact.transfer.latestStatus === "paid" && !/^[0-9a-f]{64}$/i.test(fact.transfer.providerEvidenceDigest ?? ""))
      || fact.providerContacted !== false || fact.moneyMoved !== false || fact.sandboxSuccessTreatedAsLive !== false) {
      throw new Error("Seller protected handoff replay result binding is invalid.");
    }
  } else {
    throw new Error(`Unsupported seller action replay tool: ${production.tool}.`);
  }
  return { result: structuredClone(production.result), effects: { databaseReads: 0, databaseWrites: 0, providerCalls: 0 } };
}

function parseSellerCustomerFollowUpFact(value: string): SellerCustomerFollowUpActionFact {
  const fact = JSON.parse(value) as SellerCustomerFollowUpActionFact;
  if (fact.authorization?.kind !== "verified_seller" || !fact.merchantId?.trim() || !fact.buyerId?.trim()
    || !fact.commandId?.trim() || !fact.actionKey?.trim() || !fact.commandKey?.trim()
    || !["queued", "reconciling", "failed", "delivered"].includes(fact.deliveryState)
    || (fact.deliveryState === "delivered" && !/^[0-9a-f]{64}$/i.test(fact.providerReferenceDigest ?? ""))
    || fact.unrelatedBuyerSessionCreated !== false) {
    throw new Error("Seller follow-up receipt result is invalid.");
  }
  return fact;
}

function parseSellerProtectedHandoffFact(value: string): SellerProtectedHandoffActionFact {
  const fact = JSON.parse(value) as SellerProtectedHandoffActionFact;
  if (fact.authorization?.kind !== "verified_seller" || !fact.actionKey?.trim() || !fact.merchantId?.trim() || !fact.storeId?.trim()
    || fact.scope !== "protected_identity_and_payout" || fact.explicitConsent !== true || fact.secretsAcceptedInChat !== false
    || fact.transfer?.confirmationRequired !== true || typeof fact.transfer.killSwitchEnabled !== "boolean"
    || fact.ledger?.currency !== "NGN"
    || fact.providerContacted !== false || fact.moneyMoved !== false || fact.sandboxSuccessTreatedAsLive !== false) {
    throw new Error("Seller protected handoff receipt result is invalid.");
  }
  return fact;
}

function parseSellerOrderFulfilmentFact(value: string): SellerOrderFulfilmentActionFact {
  const fact = JSON.parse(value) as SellerOrderFulfilmentActionFact;
  if (fact.authorization?.kind !== "verified_seller" || !fact.orderId?.trim() || !fact.merchantId?.trim()
    || !fact.beforeStatus?.trim() || !fact.afterStatus?.trim()
    || fact.action === "complete_order" && (!fact.completionEvidence || fact.completionEvidence.shipmentId !== fact.shipmentId || fact.completionEvidence.shipmentStatus !== "delivered")) {
    throw new Error("Seller fulfilment receipt result is invalid.");
  }
  return fact;
}

function assertSellerOrderFulfilmentOwnership(fact: SellerOrderFulfilmentActionFact, order: OrderRecord, merchantId: string, actorUserId: string): void {
  if (fact.authorization.actorUserId !== actorUserId || fact.authorization.merchantOwnerUserId !== actorUserId
    || fact.authorization.merchantId !== merchantId || fact.merchantId !== merchantId || fact.orderId !== order.id
    || order.merchantId !== merchantId || order.status !== fact.afterStatus) {
    throw new Error("Seller fulfilment action ownership or current order state changed after completion.");
  }
}

function normalizedProductDraft(draft: { title: string; category: string; description: string; price: number; stock: number; imageUrl?: string }) {
  const title = required(draft.title, "Product title");
  const category = required(draft.category, "Product category");
  const description = required(draft.description, "Product description");
  if (!Number.isSafeInteger(draft.price) || draft.price <= 0) throw new Error("Product price must be a positive integer in minor units.");
  if (!Number.isSafeInteger(draft.stock) || draft.stock <= 0) throw new Error("Initial stock must be a positive integer.");
  const imageUrl = draft.imageUrl?.trim();
  if (imageUrl && !/^https:\/\//i.test(imageUrl) && !/^\/product-images\/[0-9a-f-]{36}$/i.test(imageUrl)) {
    throw new Error("Seller product media must use an HTTPS URL or Neo-controlled product image path.");
  }
  return { title, category, description, price: draft.price, stock: draft.stock, ...(imageUrl ? { imageUrl } : {}) };
}

async function currentSellerProductCheckpoint(
  db: AppDatabase,
  input: {
    chatSessionId: string;
    actorUserId: string;
    merchantId: string;
    storeId: string;
    draftCheckpointId: string;
    draft: ReturnType<typeof normalizedProductDraft>;
    now: Date;
  },
): Promise<{ version: string; digest: string }> {
  const row = await db.queryOne<SellerProductCheckpointRow>(
    `SELECT id, chat_session_id, actor_user_id, schema_version, checkpoint, checkpoint_data_json, status, updated_at, expires_at
     FROM conversation_shadow_goals
     WHERE chat_session_id = $1 AND actor_user_id = $2 AND goal_type = 'product_creation' AND status = 'active'
     ORDER BY updated_at DESC, id DESC LIMIT 1`,
    [input.chatSessionId, input.actorUserId],
  );
  if (!row || row.expires_at && row.expires_at <= input.now.toISOString()) {
    throw new Error("Seller product draft checkpoint is missing, expired, or no longer active.");
  }
  let checkpointData: Record<string, unknown>;
  try {
    checkpointData = JSON.parse(row.checkpoint_data_json) as Record<string, unknown>;
  } catch {
    throw new Error("Seller product draft checkpoint is invalid.");
  }
  const productCreation = checkpointData.productCreation;
  if (!productCreation || typeof productCreation !== "object" || Array.isArray(productCreation)) {
    throw new Error("Seller product draft checkpoint is invalid.");
  }
  const durableDraft = productCreation as Record<string, unknown>;
  const expectedDraft = canonicalJson({ step: "confirm", checkpointId: input.draftCheckpointId, ...input.draft });
  const durableDraftValue = canonicalJson({
    step: durableDraft.step,
    checkpointId: durableDraft.checkpointId,
    title: durableDraft.title,
    category: durableDraft.category,
    description: durableDraft.description,
    price: durableDraft.price,
    stock: durableDraft.stock,
    ...(durableDraft.imageUrl === undefined ? {} : { imageUrl: durableDraft.imageUrl }),
  });
  if (checkpointData.merchantId !== input.merchantId
    || checkpointData.storeId !== input.storeId
    || row.checkpoint !== "product_creation_confirm"
    || durableDraftValue !== expectedDraft) {
    throw new Error("Seller product draft checkpoint binding or version is stale.");
  }
  const digest = sha256(canonicalJson({
    goalId: row.id,
    chatSessionId: row.chat_session_id,
    actorUserId: row.actor_user_id,
    schemaVersion: row.schema_version,
    checkpoint: row.checkpoint,
    checkpointData,
    status: row.status,
    updatedAt: row.updated_at,
  }));
  return { version: `${row.id}:${row.updated_at}`, digest };
}

function deterministicSellerSku(merchantId: string, checkpointId: string): string {
  return `WA-${sha256(`${merchantId}:${checkpointId}`).slice(0, 16).toUpperCase()}`;
}

function parseProductPublicationFact(value: string): SellerProductPublicationActionFact {
  const fact = JSON.parse(value) as SellerProductPublicationActionFact;
  if (fact.authorization?.kind !== "verified_seller" || fact.productStatus !== "published" || fact.variantStatus !== "active"
    || !fact.draftCheckpointVersion?.trim() || !/^[0-9a-f]{64}$/i.test(fact.draftCheckpointDigest)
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
