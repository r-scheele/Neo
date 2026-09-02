import { createHash, randomUUID } from "node:crypto";

import { insertAuditLogAsync } from "./audit";
import { findUserByPhoneNumber, getMerchant, merchantForOwner, storeForMerchant, type MerchantRecord } from "./commerce";
import type { AppDatabase } from "./db";
import { AmbiguousProviderError, completeInboxEvent, getInboxEvent, receiveInboxEvent, type InboxEvent } from "./durable-queue";

export const MERCHANT_SYSTEM_CAPABILITIES = [
  "catalogue.read",
  "inventory.read",
  "orders.read",
  "sales.read",
  "customers.read",
  "orders.create",
  "payment_reminders.send",
  "webhooks.receive",
  "incremental_sync",
] as const;

const MERCHANT_SYSTEM_PROVIDER_TIMEOUT_MS = 10_000;

export type MerchantSystemCapability = (typeof MERCHANT_SYSTEM_CAPABILITIES)[number];
export type MerchantSystemProviderState = "test" | "sandbox" | "live" | "disabled";
export type MerchantSystemConnectionStatus = "pending" | "connected" | "disconnected" | "revoked" | "failed";
export type MerchantSystemAvailability = "available" | "unavailable" | "unpublished";

export type MerchantSystemSource = {
  providerId: string;
  externalAccountId: string;
  externalEntityId: string;
  observedAt: string;
  freshUntil: string;
};

export type MerchantSystemProduct = {
  externalProductId: string;
  title: string;
  description?: string;
  category: string;
  images: string[];
  publicationState: "published" | "hidden" | "unpublished";
  observedAt: string;
  freshUntil: string;
  variants: MerchantSystemVariant[];
};

export type MerchantSystemVariant = {
  externalVariantId: string;
  sku?: string;
  name: string;
  attributes: Record<string, string>;
  priceMinor: number;
  currency: string;
  stock: number;
  availability: MerchantSystemAvailability;
  observedAt: string;
  freshUntil: string;
};

export type MerchantSystemInventoryFact = {
  externalProductId: string;
  externalVariantId: string;
  productTitle: string;
  variantName: string;
  priceMinor: number;
  currency: string;
  stock: number;
  availability: MerchantSystemAvailability;
  observedAt: string;
  freshUntil: string;
};

export type MerchantSystemOrderFact = {
  externalOrderId: string;
  externalCustomerId?: string;
  customerName?: string;
  orderStatus: string;
  paymentStatus: "unpaid" | "partially_paid" | "paid" | "refunded" | "unknown";
  totalMinor: number;
  currency: string;
  items: Array<{ externalVariantId: string; title: string; quantity: number; priceMinor: number }>;
  createdAt: string;
  observedAt: string;
  freshUntil: string;
};

export type MerchantSystemCustomerFact = {
  externalCustomerId: string;
  displayName: string;
  phoneNumber?: string;
  observedAt: string;
  freshUntil: string;
};

export type MerchantSystemSalesFact = {
  orderCount: number;
  itemCount: number;
  grossMinor: number;
  currency: string;
  from: string;
  to: string;
  observedAt: string;
  freshUntil: string;
};

export type MerchantSystemPage<T> = {
  items: T[];
  nextCursor?: string;
  completeSnapshot: boolean;
};

export type MerchantSystemAdapterContext = {
  externalAccountId: string;
  credentialSecretRef?: string;
  credentialVersion: string;
  providerState: Exclude<MerchantSystemProviderState, "disabled">;
};

export type MerchantSystemCatalogueOperations = {
  listProducts(context: MerchantSystemAdapterContext, cursor?: string): Promise<MerchantSystemPage<MerchantSystemProduct>>;
  getVariant(context: MerchantSystemAdapterContext, externalVariantId: string): Promise<MerchantSystemInventoryFact | undefined>;
};

export type MerchantSystemInventoryOperations = {
  readInventory(
    context: MerchantSystemAdapterContext,
    input: { query?: string; externalVariantIds?: string[]; lowStockAtOrBelow?: number },
  ): Promise<MerchantSystemInventoryFact[]>;
};

export type MerchantSystemOrderOperations = {
  listOrders(
    context: MerchantSystemAdapterContext,
    input: { createdFrom?: string; createdTo?: string; paymentStatus?: "unpaid" },
  ): Promise<MerchantSystemOrderFact[]>;
  createOrder(
    context: MerchantSystemAdapterContext,
    input: { externalCustomerId: string; items: Array<{ externalVariantId: string; quantity: number; priceMinor: number; currency: string }>; idempotencyKey: string },
  ): Promise<{ externalOrderId: string; orderStatus: string; paymentStatus: string; observedAt: string }>;
  lookupOrderByIdempotencyKey(
    context: MerchantSystemAdapterContext,
    idempotencyKey: string,
  ): Promise<{ externalOrderId: string; orderStatus: string; paymentStatus: string; observedAt: string } | undefined>;
};

export type MerchantSystemSalesOperations = {
  readSales(context: MerchantSystemAdapterContext, input: { from: string; to: string }): Promise<MerchantSystemSalesFact>;
};

export type MerchantSystemCustomerOperations = {
  listCustomers(context: MerchantSystemAdapterContext, input: { query?: string }): Promise<MerchantSystemCustomerFact[]>;
};

export type MerchantSystemPaymentReminderOperations = {
  sendPaymentReminder(
    context: MerchantSystemAdapterContext,
    input: { externalOrderId: string; externalCustomerId: string; message: string; idempotencyKey: string },
  ): Promise<{ externalReference: string; status: "accepted" | "delivered"; observedAt: string }>;
  lookupPaymentReminder(
    context: MerchantSystemAdapterContext,
    idempotencyKey: string,
  ): Promise<{ externalReference: string; status: "accepted" | "delivered"; observedAt: string } | undefined>;
};

export type MerchantSystemWebhookEvent = {
  eventId: string;
  externalAccountId: string;
  occurredAt: string;
  sequence?: string;
  type: "test.ping" | "catalogue.changed" | "inventory.changed" | "order.changed" | "customer.changed";
  product?: MerchantSystemProduct;
  deletedExternalProductId?: string;
  order?: MerchantSystemOrderFact;
  customer?: MerchantSystemCustomerFact;
};

export type MerchantSystemWebhookOperations = {
  verifyAndParse(rawBody: string, signature?: string): MerchantSystemWebhookEvent;
};

export type MerchantSystemAdapter = {
  providerId: string;
  adapterVersion: string;
  capabilities: readonly MerchantSystemCapability[];
  catalogue?: MerchantSystemCatalogueOperations;
  inventory?: MerchantSystemInventoryOperations;
  orders?: MerchantSystemOrderOperations;
  sales?: MerchantSystemSalesOperations;
  customers?: MerchantSystemCustomerOperations;
  paymentReminders?: MerchantSystemPaymentReminderOperations;
  webhooks?: MerchantSystemWebhookOperations;
};

export type MerchantSystemConnectorRegistry = ReadonlyMap<string, MerchantSystemAdapter>;

export type MerchantSystemConnection = {
  id: string;
  merchantId: string;
  authorizedByUserId: string;
  providerId: string;
  externalAccountId: string;
  status: MerchantSystemConnectionStatus;
  providerState: MerchantSystemProviderState;
  capabilities: MerchantSystemCapability[];
  adapterVersion: string;
  credentialVersion: string;
  credentialSecretRef?: string;
  readsEnabled: boolean;
  syncEnabled: boolean;
  writesEnabled: boolean;
  syncCursor?: string;
  lastSuccessfulSyncAt?: string;
  connectedAt?: string;
  revokedAt?: string;
  failedAt?: string;
  recoveredAt?: string;
  lastFailureCode?: string;
  createdAt: string;
  updatedAt: string;
};

export type MerchantSystemOperationResult<T> =
  | { status: "ok"; value: T }
  | { status: "unsupported"; code: "capability_unsupported"; capability: MerchantSystemCapability }
  | { status: "unavailable"; code: string };

type ConnectionRow = {
  id: string;
  merchant_id: string;
  authorized_by_user_id: string;
  provider_id: string;
  external_account_id: string;
  status: MerchantSystemConnectionStatus;
  provider_state: MerchantSystemProviderState;
  capabilities_json: string;
  adapter_version: string;
  credential_version: string;
  credential_secret_ref: string | null;
  reads_enabled: boolean;
  sync_enabled: boolean;
  writes_enabled: boolean;
  sync_cursor: string | null;
  last_successful_sync_at: string | null;
  connected_at: string | null;
  revoked_at: string | null;
  failed_at: string | null;
  recovered_at: string | null;
  last_failure_code: string | null;
  created_at: string;
  updated_at: string;
};

type PendingActionRow = {
  id: string;
  connection_id: string;
  merchant_id: string;
  actor_user_id: string;
  action_type: "orders.create" | "payment_reminders.send";
  state: "awaiting_confirmation" | "executing" | "reconciling" | "completed" | "cancelled" | "stale" | "unsupported" | "failed";
  canonical_payload_json: string;
  payload_digest: string;
  idempotency_key: string;
  external_reference: string | null;
  result_json: string | null;
  failure_code: string | null;
  created_at: string;
  updated_at: string;
  confirmed_at: string | null;
  completed_at: string | null;
};

export class MerchantSystemAmbiguousWriteError extends AmbiguousProviderError {
  constructor(message = "The merchant system outcome is unknown.") {
    super(message);
    this.name = "MerchantSystemAmbiguousWriteError";
  }
}

export function defineMerchantSystemAdapter(adapter: MerchantSystemAdapter): MerchantSystemAdapter {
  const providerId = safeIdentifier(adapter.providerId, "Merchant-system provider id", 80);
  const adapterVersion = safeIdentifier(adapter.adapterVersion, "Merchant-system adapter version", 120);
  const capabilities = normalizeCapabilities(adapter.capabilities);
  for (const capability of capabilities) {
    const implemented = capability === "catalogue.read" || capability === "incremental_sync"
      ? Boolean(adapter.catalogue)
      : capability === "inventory.read" ? Boolean(adapter.inventory)
        : capability === "orders.read" || capability === "orders.create" ? Boolean(adapter.orders)
          : capability === "sales.read" ? Boolean(adapter.sales)
            : capability === "customers.read" ? Boolean(adapter.customers)
              : capability === "payment_reminders.send" ? Boolean(adapter.paymentReminders)
                : Boolean(adapter.webhooks);
    if (!implemented) throw new Error(`Merchant-system adapter ${providerId} declares ${capability} without its operation.`);
  }
  return Object.freeze({ ...adapter, providerId, adapterVersion, capabilities });
}

export function createMerchantSystemConnectorRegistry(adapters: readonly MerchantSystemAdapter[]): MerchantSystemConnectorRegistry {
  const registry = new Map<string, MerchantSystemAdapter>();
  for (const input of adapters) {
    const adapter = defineMerchantSystemAdapter(input);
    if (registry.has(adapter.providerId)) throw new Error(`Duplicate merchant-system provider: ${adapter.providerId}.`);
    registry.set(adapter.providerId, adapter);
  }
  return registry;
}

export async function createMerchantSystemConnection(
  db: AppDatabase,
  registry: MerchantSystemConnectorRegistry,
  input: {
    actorUserId: string;
    merchantId: string;
    providerId: string;
    externalAccountId: string;
    capabilities: MerchantSystemCapability[];
    credentialVersion: string;
    credentialSecretRef?: string;
    now?: string;
  },
): Promise<MerchantSystemConnection> {
  const merchant = await ownedMerchant(db, input.actorUserId, input.merchantId);
  const providerId = safeIdentifier(input.providerId, "Merchant-system provider id", 80);
  const adapter = registry.get(providerId);
  if (!adapter) throw new Error("Merchant-system provider is not registered.");
  const capabilities = normalizeCapabilities(input.capabilities);
  for (const capability of capabilities) {
    if (!adapter.capabilities.includes(capability)) throw new Error(`Merchant-system adapter does not support ${capability}.`);
  }
  const now = validTimestamp(input.now ?? new Date().toISOString(), "Connection time");
  const id = randomUUID();
  const credentialSecretRef = input.credentialSecretRef ? safeSecretReference(input.credentialSecretRef) : undefined;
  await db.execute(
    `INSERT INTO merchant_system_connections (
      id, merchant_id, authorized_by_user_id, provider_id, external_account_id, status, provider_state,
      capabilities_json, adapter_version, credential_version, credential_secret_ref,
      reads_enabled, sync_enabled, writes_enabled, created_at, updated_at
    ) VALUES ($1, $2, $3, $4, $5, 'pending', 'disabled', $6, $7, $8, $9, FALSE, FALSE, FALSE, $10, $11)`,
    [id, merchant.id, input.actorUserId, providerId, safeIdentifier(input.externalAccountId, "External merchant account id", 180),
      canonicalJson(capabilities), adapter.adapterVersion, safeIdentifier(input.credentialVersion, "Credential version", 120), credentialSecretRef ?? null, now, now],
  );
  const connection = await merchantSystemConnection(db, id);
  await insertAuditLogAsync(db, {
    actor: { actorType: "user", actorId: input.actorUserId },
    action: "merchant_system.connection_created_disabled",
    entityType: "merchant_system_connection",
    entityId: id,
    before: null,
    after: publicConnection(connection),
  });
  return connection;
}

export async function configureMerchantSystemConnection(
  db: AppDatabase,
  registry: MerchantSystemConnectorRegistry,
  input: {
    actorUserId: string;
    connectionId: string;
    status: MerchantSystemConnectionStatus;
    providerState: MerchantSystemProviderState;
    readsEnabled: boolean;
    syncEnabled: boolean;
    writesEnabled: boolean;
    now?: string;
  },
): Promise<MerchantSystemConnection> {
  const before = await merchantSystemConnection(db, input.connectionId);
  await ownedMerchant(db, input.actorUserId, before.merchantId);
  const adapter = registry.get(before.providerId);
  if (!adapter || adapter.adapterVersion !== before.adapterVersion) throw new Error("Merchant-system adapter version is unavailable.");
  if (input.providerState === "disabled" && (input.readsEnabled || input.syncEnabled || input.writesEnabled)) {
    throw new Error("A disabled merchant-system provider cannot enable operations.");
  }
  if (input.status !== "connected" && (input.readsEnabled || input.syncEnabled || input.writesEnabled)) {
    throw new Error("Only a connected merchant system can enable operations.");
  }
  const now = validTimestamp(input.now ?? new Date().toISOString(), "Connection update time");
  await db.execute(
    `UPDATE merchant_system_connections SET status = $1, provider_state = $2,
      reads_enabled = $3, sync_enabled = $4, writes_enabled = $5,
      connected_at = CASE WHEN $1 = 'connected' THEN COALESCE(connected_at, $6) ELSE connected_at END,
      revoked_at = CASE WHEN $1 = 'revoked' THEN $7 ELSE revoked_at END,
      failed_at = CASE WHEN $1 = 'failed' THEN $8 ELSE failed_at END,
      recovered_at = CASE WHEN status = 'failed' AND $1 = 'connected' THEN $9 ELSE recovered_at END,
      updated_at = $10 WHERE id = $11`,
    [input.status, input.providerState, input.readsEnabled, input.syncEnabled, input.writesEnabled,
      now, now, now, now, now, before.id],
  );
  const after = await merchantSystemConnection(db, before.id);
  await insertAuditLogAsync(db, {
    actor: { actorType: "user", actorId: input.actorUserId },
    action: "merchant_system.connection_configured",
    entityType: "merchant_system_connection",
    entityId: before.id,
    before: publicConnection(before),
    after: publicConnection(after),
  });
  return after;
}

export async function merchantSystemConnection(db: AppDatabase, id: string): Promise<MerchantSystemConnection> {
  const row = await db.queryOne<ConnectionRow>("SELECT * FROM merchant_system_connections WHERE id = $1", [id]);
  if (!row) throw new Error("Merchant-system connection not found.");
  return mapConnection(row);
}

export async function merchantSystemConnectionForMerchant(db: AppDatabase, merchantId: string): Promise<MerchantSystemConnection | undefined> {
  const row = await db.queryOne<ConnectionRow>(
    "SELECT * FROM merchant_system_connections WHERE merchant_id = $1 ORDER BY updated_at DESC, id ASC LIMIT 1",
    [merchantId],
  );
  return row ? mapConnection(row) : undefined;
}

export async function syncMerchantSystemCatalogue(
  db: AppDatabase,
  registry: MerchantSystemConnectorRegistry,
  input: { actorUserId: string; merchantId: string; now?: string },
): Promise<MerchantSystemOperationResult<{ products: number; variants: number; cursor?: string; completeSnapshot: boolean }>> {
  const resolved = await resolveOperation(db, registry, input.actorUserId, input.merchantId, "catalogue.read", "sync");
  if (resolved.status !== "ok") return resolved;
  const { connection, adapter, context, merchant } = resolved.value;
  if (!adapter.catalogue) return unsupported("catalogue.read");
  const now = validTimestamp(input.now ?? new Date().toISOString(), "Sync time");
  const products: MerchantSystemProduct[] = [];
  const seenCursors = new Set<string>();
  let cursor = connection.capabilities.includes("incremental_sync") ? connection.syncCursor : undefined;
  let completeSnapshot = false;
  for (let pageNumber = 0; pageNumber < 20; pageNumber += 1) {
    const page = await safeProviderRead(() => adapter.catalogue!.listProducts(context, cursor));
    if (page.status !== "ok") return page;
    const normalizedPage = safeProviderResponse(() => {
      validatePage(page.value);
      return page.value.items.map(validateProduct);
    });
    if (normalizedPage.status !== "ok") return normalizedPage;
    products.push(...normalizedPage.value);
    completeSnapshot = page.value.completeSnapshot;
    if (!page.value.nextCursor) { cursor = undefined; break; }
    if (seenCursors.has(page.value.nextCursor)) return unavailable("provider_cursor_loop");
    seenCursors.add(page.value.nextCursor);
    cursor = safeIdentifier(page.value.nextCursor, "Sync cursor", 500);
    if (pageNumber === 19) return unavailable("provider_pagination_limit");
  }
  const store = await storeForMerchant(db, merchant.id);
  if (!store || store.merchantId !== merchant.id) return unavailable("merchant_store_required");
  let variantCount = 0;
  await db.transaction(async (transaction) => {
    const observedExternalProductIds: string[] = [];
    for (const product of products) {
      observedExternalProductIds.push(product.externalProductId);
      variantCount += await upsertProductProjection(transaction, connection, store.id, product, now);
    }
    if (completeSnapshot) await hideMissingProductProjections(transaction, connection.id, observedExternalProductIds, now);
    await transaction.execute(
      `UPDATE merchant_system_connections SET sync_cursor = $1, last_successful_sync_at = $2,
       last_failure_code = NULL, recovered_at = CASE WHEN status = 'failed' THEN $3 ELSE recovered_at END,
       status = CASE WHEN status = 'failed' THEN 'connected' ELSE status END, updated_at = $4 WHERE id = $5`,
      [cursor ?? null, now, now, now, connection.id],
    );
    await insertAuditLogAsync(transaction, {
      actor: { actorType: "user", actorId: input.actorUserId },
      action: "merchant_system.catalogue_synchronised",
      entityType: "merchant_system_connection",
      entityId: connection.id,
      before: null,
      after: { providerId: connection.providerId, productCount: products.length, variantCount, completeSnapshot },
    });
  });
  return { status: "ok", value: { products: products.length, variants: variantCount, ...(cursor ? { cursor } : {}), completeSnapshot } };
}

export async function readMerchantSystemInventory(
  db: AppDatabase,
  registry: MerchantSystemConnectorRegistry,
  input: { actorUserId: string; merchantId: string; query?: string; lowStockAtOrBelow?: number; now?: string },
): Promise<MerchantSystemOperationResult<Array<MerchantSystemInventoryFact & { source: MerchantSystemSource }>>> {
  const resolved = await resolveOperation(db, registry, input.actorUserId, input.merchantId, "inventory.read", "read");
  if (resolved.status !== "ok") return resolved;
  const { connection, adapter, context } = resolved.value;
  if (!adapter.inventory) return unsupported("inventory.read");
  const facts = await safeProviderRead(() => adapter.inventory!.readInventory(context, {
    ...(input.query?.trim() ? { query: input.query.trim() } : {}),
    ...(input.lowStockAtOrBelow !== undefined ? { lowStockAtOrBelow: nonNegativeInteger(input.lowStockAtOrBelow, "Low-stock threshold") } : {}),
  }));
  if (facts.status !== "ok") return facts;
  const now = input.now ?? new Date().toISOString();
  const normalized = safeProviderResponse(() => facts.value.map(validateInventoryFact));
  if (normalized.status !== "ok") return normalized;
  const value = normalized.value.filter((fact) => isFresh(fact, now)).map((fact) => ({
    ...fact,
    source: source(connection, fact.externalVariantId, fact.observedAt, fact.freshUntil),
  }));
  return { status: "ok", value };
}

export async function readMerchantSystemSalesToday(
  db: AppDatabase,
  registry: MerchantSystemConnectorRegistry,
  input: { actorUserId: string; merchantId: string; now?: string },
): Promise<MerchantSystemOperationResult<MerchantSystemSalesFact & { source: MerchantSystemSource }>> {
  const resolved = await resolveOperation(db, registry, input.actorUserId, input.merchantId, "sales.read", "read");
  if (resolved.status !== "ok") return resolved;
  const { connection, adapter, context } = resolved.value;
  if (!adapter.sales) return unsupported("sales.read");
  const range = lagosDayRange(input.now ?? new Date().toISOString());
  const result = await safeProviderRead(() => adapter.sales!.readSales(context, range));
  if (result.status !== "ok") return result;
  const normalized = safeProviderResponse(() => validateSalesFact(result.value, range));
  if (normalized.status !== "ok") return normalized;
  const fact = normalized.value;
  if (!isFresh(fact, input.now ?? new Date().toISOString())) return unavailable("provider_fact_stale");
  return { status: "ok", value: { ...fact, source: source(connection, `sales:${range.from}`, fact.observedAt, fact.freshUntil) } };
}

export async function readMerchantSystemOrders(
  db: AppDatabase,
  registry: MerchantSystemConnectorRegistry,
  input: { actorUserId: string; merchantId: string; paymentStatus?: "unpaid"; now?: string },
): Promise<MerchantSystemOperationResult<Array<MerchantSystemOrderFact & { source: MerchantSystemSource }>>> {
  const resolved = await resolveOperation(db, registry, input.actorUserId, input.merchantId, "orders.read", "read");
  if (resolved.status !== "ok") return resolved;
  const { connection, adapter, context } = resolved.value;
  if (!adapter.orders) return unsupported("orders.read");
  const result = await safeProviderRead(() => adapter.orders!.listOrders(context, input.paymentStatus ? { paymentStatus: input.paymentStatus } : {}));
  if (result.status !== "ok") return result;
  const now = input.now ?? new Date().toISOString();
  const normalized = safeProviderResponse(() => result.value.map(validateOrderFact));
  if (normalized.status !== "ok") return normalized;
  return {
    status: "ok",
    value: normalized.value.filter((fact) => isFresh(fact, now)).map((fact) => ({
      ...fact,
      source: source(connection, fact.externalOrderId, fact.observedAt, fact.freshUntil),
    })),
  };
}

export type MerchantSystemOrderPreview = {
  actionId: string;
  confirmationDigest: string;
  customer: { externalCustomerId: string; displayName: string };
  item: { externalProductId: string; externalVariantId: string; productTitle: string; variantName: string; quantity: number; priceMinor: number; currency: string; stock: number };
  totalMinor: number;
  source: MerchantSystemSource;
};

export async function previewMerchantSystemOrderCreation(
  db: AppDatabase,
  registry: MerchantSystemConnectorRegistry,
  input: { actorUserId: string; merchantId: string; customerQuery: string; productQuery: string; quantity: number; now?: string },
): Promise<MerchantSystemOperationResult<MerchantSystemOrderPreview>> {
  for (const capability of ["customers.read", "catalogue.read", "inventory.read", "orders.create"] as const) {
    const guard = await resolveOperation(db, registry, input.actorUserId, input.merchantId, capability, capability === "orders.create" ? "write" : "read");
    if (guard.status !== "ok") return guard;
  }
  const resolved = await resolveOperation(db, registry, input.actorUserId, input.merchantId, "orders.create", "write");
  if (resolved.status !== "ok") return resolved;
  const { connection, adapter, context } = resolved.value;
  if (!adapter.customers || !adapter.catalogue || !adapter.inventory || !adapter.orders) return unavailable("provider_contract_incomplete");
  const customerResult = await safeProviderRead(() => adapter.customers!.listCustomers(context, { query: requiredText(input.customerQuery, "Customer query", 120) }));
  if (customerResult.status !== "ok") return customerResult;
  const normalizedCustomers = safeProviderResponse(() => customerResult.value.map(validateCustomerFact));
  if (normalizedCustomers.status !== "ok") return normalizedCustomers;
  const customers = normalizedCustomers.value;
  if (customers.length !== 1) return unavailable(customers.length === 0 ? "customer_not_found" : "customer_ambiguous");
  const variantResult = await findExactVariant(adapter.catalogue, context, requiredText(input.productQuery, "Product query", 180));
  if (variantResult.status !== "ok") return variantResult;
  const inventoryResult = await safeProviderRead(() => adapter.inventory!.readInventory(context, { externalVariantIds: [variantResult.value.externalVariantId] }));
  if (inventoryResult.status !== "ok") return inventoryResult;
  const normalizedInventory = safeProviderResponse(() => inventoryResult.value.map(validateInventoryFact));
  if (normalizedInventory.status !== "ok") return normalizedInventory;
  const inventory = normalizedInventory.value.find((fact) => fact.externalVariantId === variantResult.value.externalVariantId);
  const now = input.now ?? new Date().toISOString();
  if (!inventory || !isFresh(inventory, now) || inventory.availability !== "available") return unavailable("current_inventory_unavailable");
  const quantity = positiveInteger(input.quantity, "Order quantity");
  if (inventory.stock < quantity) return unavailable("insufficient_stock");
  const payload = {
    customer: { externalCustomerId: customers[0]!.externalCustomerId, displayName: customers[0]!.displayName },
    item: {
      externalProductId: inventory.externalProductId,
      externalVariantId: inventory.externalVariantId,
      productTitle: inventory.productTitle,
      variantName: inventory.variantName,
      quantity,
      priceMinor: inventory.priceMinor,
      currency: inventory.currency,
      stock: inventory.stock,
    },
    totalMinor: inventory.priceMinor * quantity,
    source: source(connection, inventory.externalVariantId, inventory.observedAt, inventory.freshUntil),
  };
  const actionId = randomUUID();
  const confirmationDigest = sha256(canonicalJson(payload));
  const idempotencyKey = `merchant-order:${connection.id}:${actionId}`;
  await db.execute(
    `INSERT INTO merchant_system_pending_actions (
      id, connection_id, merchant_id, actor_user_id, action_type, state, canonical_payload_json,
      payload_digest, idempotency_key, created_at, updated_at
    ) VALUES ($1, $2, $3, $4, 'orders.create', 'awaiting_confirmation', $5, $6, $7, $8, $9)`,
    [actionId, connection.id, connection.merchantId, input.actorUserId, canonicalJson(payload), confirmationDigest, idempotencyKey, now, now],
  );
  return { status: "ok", value: { actionId, confirmationDigest, ...payload } };
}

export async function confirmMerchantSystemOrderCreation(
  db: AppDatabase,
  registry: MerchantSystemConnectorRegistry,
  input: { actorUserId: string; actionId: string; confirmationDigest: string; now?: string },
): Promise<MerchantSystemOperationResult<{ actionId: string; state: "completed" | "reconciling"; externalOrderId?: string; replayed: boolean }>> {
  return await db.withAdvisoryLock(`merchant-system-action:${input.actionId}`, async () => {
    const action = await pendingAction(db, input.actionId, "orders.create");
    if (action.actor_user_id !== input.actorUserId) return unavailable("action_not_owned");
    if (action.state === "completed") return { status: "ok", value: { actionId: action.id, state: "completed", externalOrderId: action.external_reference ?? undefined, replayed: true } };
    if (action.state === "reconciling" || action.state === "executing") return await reconcileMerchantSystemOrderCreation(db, registry, { actorUserId: input.actorUserId, actionId: action.id, now: input.now });
    if (action.state !== "awaiting_confirmation" || action.payload_digest !== input.confirmationDigest) return unavailable("exact_confirmation_required");
    const payload = parseOrderPreviewPayload(action.canonical_payload_json);
    const resolved = await resolveOperation(db, registry, input.actorUserId, action.merchant_id, "orders.create", "write");
    if (resolved.status !== "ok") return resolved;
    const { adapter, context } = resolved.value;
    if (!adapter.catalogue || !adapter.inventory || !adapter.orders) return unavailable("provider_contract_incomplete");
    const currentVariant = await safeProviderRead(() => adapter.catalogue!.getVariant(context, payload.item.externalVariantId));
    if (currentVariant.status !== "ok") return currentVariant;
    const normalizedVariant = safeProviderResponse(() => currentVariant.value ? validateInventoryFact(currentVariant.value) : undefined);
    if (normalizedVariant.status !== "ok") return normalizedVariant;
    const currentInventory = await safeProviderRead(() => adapter.inventory!.readInventory(context, { externalVariantIds: [payload.item.externalVariantId] }));
    if (currentInventory.status !== "ok") return currentInventory;
    const normalizedInventory = safeProviderResponse(() => currentInventory.value.map(validateInventoryFact));
    if (normalizedInventory.status !== "ok") return normalizedInventory;
    const current = normalizedInventory.value.find((fact) => fact.externalVariantId === payload.item.externalVariantId);
    const now = input.now ?? new Date().toISOString();
    if (!normalizedVariant.value || !current || !isFresh(current, now)
      || current.priceMinor !== payload.item.priceMinor || current.currency !== payload.item.currency
      || current.stock < payload.item.quantity || current.availability !== "available") {
      await db.execute("UPDATE merchant_system_pending_actions SET state = 'stale', failure_code = 'provider_facts_changed', updated_at = $1 WHERE id = $2", [now, action.id]);
      return unavailable("provider_facts_changed");
    }
    await db.execute(
      "UPDATE merchant_system_pending_actions SET state = 'executing', confirmed_at = $1, updated_at = $2 WHERE id = $3 AND state = 'awaiting_confirmation'",
      [now, now, action.id],
    );
    try {
      const result = validateOrderCreateResult(await providerWrite(() => adapter.orders!.createOrder(context, {
        externalCustomerId: payload.customer.externalCustomerId,
        items: [{ externalVariantId: payload.item.externalVariantId, quantity: payload.item.quantity, priceMinor: payload.item.priceMinor, currency: payload.item.currency }],
        idempotencyKey: action.idempotency_key,
      })));
      await completeActionDelivery(db, action, result.externalOrderId, result, now);
      return { status: "ok", value: { actionId: action.id, state: "completed", externalOrderId: result.externalOrderId, replayed: false } };
    } catch (error) {
      if (error instanceof AmbiguousProviderError) {
        await db.execute("UPDATE merchant_system_pending_actions SET state = 'reconciling', failure_code = 'provider_outcome_unknown', updated_at = $1 WHERE id = $2", [now, action.id]);
        return { status: "ok", value: { actionId: action.id, state: "reconciling", replayed: false } };
      }
      await db.execute("UPDATE merchant_system_pending_actions SET state = 'failed', failure_code = 'provider_write_failed', updated_at = $1 WHERE id = $2", [now, action.id]);
      return unavailable("provider_write_failed");
    }
  });
}

export async function reconcileMerchantSystemOrderCreation(
  db: AppDatabase,
  registry: MerchantSystemConnectorRegistry,
  input: { actorUserId: string; actionId: string; now?: string },
): Promise<MerchantSystemOperationResult<{ actionId: string; state: "completed" | "reconciling"; externalOrderId?: string; replayed: boolean }>> {
  const action = await pendingAction(db, input.actionId, "orders.create");
  if (action.actor_user_id !== input.actorUserId) return unavailable("action_not_owned");
  if (action.state === "completed") return { status: "ok", value: { actionId: action.id, state: "completed", externalOrderId: action.external_reference ?? undefined, replayed: true } };
  if (!["executing", "reconciling"].includes(action.state)) return unavailable("action_not_reconciling");
  const resolved = await resolveOperation(db, registry, input.actorUserId, action.merchant_id, "orders.create", "write");
  if (resolved.status !== "ok") return resolved;
  if (!resolved.value.adapter.orders) return unsupported("orders.create");
  const lookup = await safeProviderRead(() => resolved.value.adapter.orders!.lookupOrderByIdempotencyKey(resolved.value.context, action.idempotency_key));
  if (lookup.status !== "ok") return lookup;
  if (!lookup.value) {
    await db.execute("UPDATE merchant_system_pending_actions SET state = 'reconciling', failure_code = 'provider_outcome_unknown', updated_at = $1 WHERE id = $2", [input.now ?? new Date().toISOString(), action.id]);
    return { status: "ok", value: { actionId: action.id, state: "reconciling", replayed: true } };
  }
  const now = input.now ?? new Date().toISOString();
  const normalized = safeProviderResponse(() => validateOrderCreateResult(lookup.value!));
  if (normalized.status !== "ok") return normalized;
  const result = normalized.value;
  await completeActionDelivery(db, action, result.externalOrderId, result, now);
  return { status: "ok", value: { actionId: action.id, state: "completed", externalOrderId: result.externalOrderId, replayed: true } };
}

export type MerchantSystemPaymentReminderPreview = {
  actionId: string;
  confirmationDigest: string;
  recipients: Array<{ externalOrderId: string; externalCustomerId: string; displayName: string; message: string }>;
};

export async function previewMerchantSystemPaymentReminders(
  db: AppDatabase,
  registry: MerchantSystemConnectorRegistry,
  input: { actorUserId: string; merchantId: string; now?: string },
): Promise<MerchantSystemOperationResult<MerchantSystemPaymentReminderPreview>> {
  for (const capability of ["orders.read", "customers.read", "payment_reminders.send"] as const) {
    const guard = await resolveOperation(db, registry, input.actorUserId, input.merchantId, capability, capability === "payment_reminders.send" ? "write" : "read");
    if (guard.status !== "ok") return guard;
  }
  const resolved = await resolveOperation(db, registry, input.actorUserId, input.merchantId, "payment_reminders.send", "write");
  if (resolved.status !== "ok") return resolved;
  const { connection, adapter, context, merchant } = resolved.value;
  if (!adapter.orders || !adapter.customers || !adapter.paymentReminders) return unavailable("provider_contract_incomplete");
  const ordersResult = await safeProviderRead(() => adapter.orders!.listOrders(context, { paymentStatus: "unpaid" }));
  if (ordersResult.status !== "ok") return ordersResult;
  const customersResult = await safeProviderRead(() => adapter.customers!.listCustomers(context, {}));
  if (customersResult.status !== "ok") return customersResult;
  const normalizedOrders = safeProviderResponse(() => ordersResult.value.map(validateOrderFact));
  if (normalizedOrders.status !== "ok") return normalizedOrders;
  const normalizedCustomers = safeProviderResponse(() => customersResult.value.map(validateCustomerFact));
  if (normalizedCustomers.status !== "ok") return normalizedCustomers;
  const customers = new Map(normalizedCustomers.value.map((customer) => [customer.externalCustomerId, customer]));
  const now = input.now ?? new Date().toISOString();
  const recipients: MerchantSystemPaymentReminderPreview["recipients"] = [];
  for (const order of normalizedOrders.value.filter((candidate) => candidate.paymentStatus === "unpaid" && isFresh(candidate, now))) {
    if (!order.externalCustomerId) continue;
    const customer = customers.get(order.externalCustomerId);
    if (!customer?.phoneNumber) continue;
    const user = await findUserByPhoneNumber(db, customer.phoneNumber);
    if (!user || !await permitsPaymentReminder(db, user.id)) continue;
    const recent = await db.queryOne<{ count: number }>(
      `SELECT COUNT(*) AS count FROM merchant_system_action_deliveries delivery
       JOIN merchant_system_pending_actions action ON action.id = delivery.pending_action_id
       WHERE delivery.connection_id = $1 AND delivery.external_subject_id = $2
         AND action.action_type = 'payment_reminders.send' AND delivery.created_at >= $3`,
      [connection.id, order.externalOrderId, new Date(Date.parse(now) - 24 * 60 * 60_000).toISOString()],
    );
    if (Number(recent?.count ?? 0) > 0) continue;
    recipients.push({
      externalOrderId: order.externalOrderId,
      externalCustomerId: customer.externalCustomerId,
      displayName: customer.displayName,
      message: `Hi, this is ${merchant.businessName} on Neo. Your order is still waiting for payment. Reply to the shop if you need help completing it.`,
    });
  }
  const payload = { recipients: recipients.sort((a, b) => a.externalOrderId.localeCompare(b.externalOrderId)) };
  const actionId = randomUUID();
  const confirmationDigest = sha256(canonicalJson(payload));
  await db.execute(
    `INSERT INTO merchant_system_pending_actions (
      id, connection_id, merchant_id, actor_user_id, action_type, state, canonical_payload_json,
      payload_digest, idempotency_key, created_at, updated_at
    ) VALUES ($1, $2, $3, $4, 'payment_reminders.send', 'awaiting_confirmation', $5, $6, $7, $8, $9)`,
    [actionId, connection.id, connection.merchantId, input.actorUserId, canonicalJson(payload), confirmationDigest,
      `merchant-reminders:${connection.id}:${actionId}`, now, now],
  );
  return { status: "ok", value: { actionId, confirmationDigest, recipients: payload.recipients } };
}

export async function confirmMerchantSystemPaymentReminders(
  db: AppDatabase,
  registry: MerchantSystemConnectorRegistry,
  input: { actorUserId: string; actionId: string; confirmationDigest: string; now?: string },
): Promise<MerchantSystemOperationResult<{ actionId: string; completed: number; reconciling: number; replayed: boolean }>> {
  return await db.withAdvisoryLock(`merchant-system-action:${input.actionId}`, async () => {
    const action = await pendingAction(db, input.actionId, "payment_reminders.send");
    if (action.actor_user_id !== input.actorUserId) return unavailable("action_not_owned");
    if (action.state === "completed") return { status: "ok", value: reminderActionCounts(action, true) };
    if (action.state !== "awaiting_confirmation" || action.payload_digest !== input.confirmationDigest) return unavailable("exact_confirmation_required");
    const resolved = await resolveOperation(db, registry, input.actorUserId, action.merchant_id, "payment_reminders.send", "write");
    if (resolved.status !== "ok") return resolved;
    if (!resolved.value.adapter.paymentReminders) return unsupported("payment_reminders.send");
    const payload = parseReminderPayload(action.canonical_payload_json);
    const now = input.now ?? new Date().toISOString();
    await db.execute("UPDATE merchant_system_pending_actions SET state = 'executing', confirmed_at = $1, updated_at = $2 WHERE id = $3", [now, now, action.id]);
    let completed = 0;
    let reconciling = 0;
    for (const recipient of payload.recipients) {
      const key = `${action.idempotency_key}:${recipient.externalOrderId}`;
      const existing = await db.queryOne<{ state: "completed" | "reconciling" | "failed" }>("SELECT state FROM merchant_system_action_deliveries WHERE idempotency_key = $1", [key]);
      if (existing?.state === "completed") { completed += 1; continue; }
      if (existing?.state === "reconciling") { reconciling += 1; continue; }
      try {
        const result = validateReminderResult(await providerWrite(() => resolved.value.adapter.paymentReminders!.sendPaymentReminder(resolved.value.context, {
          externalOrderId: recipient.externalOrderId,
          externalCustomerId: recipient.externalCustomerId,
          message: recipient.message,
          idempotencyKey: key,
        })));
        await insertActionDelivery(db, action, recipient.externalOrderId, key, "completed", result.externalReference, result, now);
        completed += 1;
      } catch (error) {
        if (error instanceof AmbiguousProviderError) {
          await insertActionDelivery(db, action, recipient.externalOrderId, key, "reconciling", undefined, { status: "unknown" }, now);
          reconciling += 1;
        } else {
          await insertActionDelivery(db, action, recipient.externalOrderId, key, "failed", undefined, { status: "failed" }, now);
        }
      }
    }
    const state = reconciling > 0 ? "reconciling" : "completed";
    const result = { completed, reconciling, recipientCount: payload.recipients.length };
    await db.execute(
      `UPDATE merchant_system_pending_actions SET state = $1, result_json = $2,
       completed_at = CASE WHEN $1 = 'completed' THEN $3 ELSE completed_at END,
       failure_code = CASE WHEN $1 = 'reconciling' THEN 'provider_outcome_unknown' ELSE NULL END, updated_at = $4 WHERE id = $5`,
      [state, canonicalJson(result), now, now, action.id],
    );
    return { status: "ok", value: { actionId: action.id, completed, reconciling, replayed: false } };
  });
}

export async function reconcileMerchantSystemPaymentReminders(
  db: AppDatabase,
  registry: MerchantSystemConnectorRegistry,
  input: { actorUserId: string; actionId: string; now?: string },
): Promise<MerchantSystemOperationResult<{ actionId: string; completed: number; reconciling: number; replayed: true }>> {
  return await db.withAdvisoryLock(`merchant-system-action:${input.actionId}`, async () => {
    const action = await pendingAction(db, input.actionId, "payment_reminders.send");
    if (action.actor_user_id !== input.actorUserId) return unavailable("action_not_owned");
    if (!["completed", "reconciling", "executing"].includes(action.state)) return unavailable("action_not_reconciling");
    const resolved = await resolveOperation(db, registry, input.actorUserId, action.merchant_id, "payment_reminders.send", "write");
    if (resolved.status !== "ok") return resolved;
    const reminder = resolved.value.adapter.paymentReminders;
    if (!reminder) return unsupported("payment_reminders.send");
    const deliveries = await db.query<{
      external_subject_id: string;
      idempotency_key: string;
      state: "completed" | "reconciling" | "failed";
    }>("SELECT external_subject_id, idempotency_key, state FROM merchant_system_action_deliveries WHERE pending_action_id = $1 ORDER BY external_subject_id", [action.id]);
    const now = input.now ?? new Date().toISOString();
    let completed = deliveries.filter((delivery) => delivery.state === "completed").length;
    let reconciling = 0;
    for (const delivery of deliveries.filter((candidate) => candidate.state === "reconciling")) {
      const lookup = await safeProviderRead(() => reminder.lookupPaymentReminder(resolved.value.context, delivery.idempotency_key));
      if (lookup.status !== "ok") { reconciling += 1; continue; }
      if (!lookup.value) { reconciling += 1; continue; }
      const normalized = safeProviderResponse(() => validateReminderResult(lookup.value!));
      if (normalized.status !== "ok") { reconciling += 1; continue; }
      const result = normalized.value;
      await insertActionDelivery(db, action, delivery.external_subject_id, delivery.idempotency_key, "completed", result.externalReference, result, now);
      completed += 1;
    }
    const state = reconciling > 0 ? "reconciling" : "completed";
    await db.execute(
      `UPDATE merchant_system_pending_actions SET state = $1, result_json = $2,
       completed_at = CASE WHEN $1 = 'completed' THEN $3 ELSE completed_at END,
       failure_code = CASE WHEN $1 = 'reconciling' THEN 'provider_outcome_unknown' ELSE NULL END,
       updated_at = $4 WHERE id = $5`,
      [state, canonicalJson({ completed, reconciling, recipientCount: deliveries.length }), now, now, action.id],
    );
    return { status: "ok", value: { actionId: action.id, completed, reconciling, replayed: true } };
  });
}

export async function receiveMerchantSystemWebhook(
  db: AppDatabase,
  registry: MerchantSystemConnectorRegistry,
  input: { providerId: string; rawBody: string; signature?: string; traceId?: string; now?: string },
): Promise<MerchantSystemOperationResult<{ inboxEventId: string; duplicate: boolean }>> {
  const providerId = safeIdentifier(input.providerId, "Merchant-system provider id", 80);
  const adapter = registry.get(providerId);
  if (!adapter?.capabilities.includes("webhooks.receive") || !adapter.webhooks) return unsupported("webhooks.receive");
  let event: MerchantSystemWebhookEvent;
  try { event = validateWebhookEvent(adapter.webhooks.verifyAndParse(input.rawBody, input.signature)); }
  catch { return unavailable("webhook_signature_or_payload_invalid"); }
  const row = await db.queryOne<ConnectionRow>(
    "SELECT * FROM merchant_system_connections WHERE provider_id = $1 AND external_account_id = $2",
    [providerId, event.externalAccountId],
  );
  if (!row || row.status === "revoked" || row.provider_state === "disabled") return unavailable("webhook_connection_unavailable");
  const connection = mapConnection(row);
  if (!connection.capabilities.includes("webhooks.receive")) return unsupported("webhooks.receive");
  const receipt = await receiveInboxEvent(db, {
    tenantId: connection.merchantId,
    domain: "merchant-system",
    eventContractVersion: "neo-merchant-system-event-v1",
    provider: `merchant:${providerId}`,
    eventType: "merchant_system_event",
    providerEventId: event.eventId,
    conversationKey: `merchant-system:${connection.id}`,
    occurredAt: event.occurredAt,
    providerSequence: event.sequence,
    payload: { connectionId: connection.id, event: redactWebhookEvent(event) },
    traceId: input.traceId,
    now: input.now,
  });
  return { status: "ok", value: { inboxEventId: receipt.event.id, duplicate: receipt.duplicate } };
}

export async function applyMerchantSystemWebhookEvent(
  db: AppDatabase,
  registry: MerchantSystemConnectorRegistry,
  input: { inboxEventId: string; now?: string },
): Promise<MerchantSystemOperationResult<{ applied: boolean; duplicate: boolean }>> {
  const inbox = await getInboxEvent<{ connectionId: string; event: MerchantSystemWebhookEvent }, "merchant_system_event">(db, input.inboxEventId);
  if (inbox.status === "completed") return { status: "ok", value: { applied: false, duplicate: true } };
  if (!inbox.provider.startsWith("merchant:")) return unavailable("merchant_webhook_event_required");
  const now = input.now ?? new Date().toISOString();
  const changed = await db.execute("UPDATE inbox_events SET status = 'processing', attempts = attempts + 1, updated_at = $1 WHERE id = $2 AND status IN ('pending', 'retry')", [now, inbox.id]);
  if (changed.changes !== 1) return unavailable("merchant_webhook_not_claimable");
  try {
    const result = await processMerchantSystemWebhookInboxEvent(db, registry, { ...inbox, status: "processing" }, now);
    await completeInboxEvent(db, inbox.id, result, now, result.outcome);
    return { status: "ok", value: { applied: result.applied, duplicate: false } };
  } catch {
    await db.execute("UPDATE inbox_events SET status = 'dead_letter', error_type = 'MerchantSystemEventError', error_message = 'Merchant-system event could not be applied.', updated_at = $1 WHERE id = $2", [now, inbox.id]);
    return unavailable("merchant_webhook_apply_failed");
  }
}

export async function processMerchantSystemWebhookInboxEvent(
  db: AppDatabase,
  registry: MerchantSystemConnectorRegistry,
  inbox: InboxEvent<{ connectionId: string; event: MerchantSystemWebhookEvent }, "merchant_system_event">,
  now: string = new Date().toISOString(),
): Promise<{ applied: boolean; eventType: MerchantSystemWebhookEvent["type"]; outcome: string }> {
  if (!inbox.provider.startsWith("merchant:")) throw new Error("Merchant-system inbox event is required.");
  const connection = await merchantSystemConnection(db, inbox.payload.connectionId);
  const adapter = registry.get(connection.providerId);
  if (!adapter || adapter.adapterVersion !== connection.adapterVersion) throw new Error("Merchant-system provider adapter is unavailable.");
  const event = validateWebhookEvent(inbox.payload.event);
  if (event.type === "test.ping") return { applied: false, eventType: event.type, outcome: "merchant_webhook_test_received" };
  const store = await storeForMerchant(db, connection.merchantId);
  if (!store) throw new Error("Merchant store is required for provider projection updates.");
  await db.transaction(async (transaction) => {
    if (event.product) await upsertProductProjection(transaction, connection, store.id, validateProduct(event.product), now);
    if (event.deletedExternalProductId) await hideProductProjection(transaction, connection.id, event.deletedExternalProductId, now);
    if (event.order) await upsertOrderProjection(transaction, connection, validateOrderFact(event.order), now);
    if (event.customer) await upsertCustomerProjection(transaction, connection, validateCustomerFact(event.customer), now);
  });
  return { applied: true, eventType: event.type, outcome: "merchant_projection_updated" };
}

export function replayMerchantSystemResult<T>(frozenResult: T): { result: T; effects: { providerCalls: 0; databaseReads: 0; databaseWrites: 0 } } {
  return { result: structuredClone(frozenResult), effects: { providerCalls: 0, databaseReads: 0, databaseWrites: 0 } };
}

export async function merchantSystemHealth(db: AppDatabase): Promise<Array<{
  providerId: string;
  status: MerchantSystemConnectionStatus;
  providerState: MerchantSystemProviderState;
  readsEnabled: boolean;
  syncEnabled: boolean;
  writesEnabled: boolean;
  lastSuccessfulSyncAt?: string;
}>> {
  const rows = await db.query<ConnectionRow>("SELECT * FROM merchant_system_connections ORDER BY provider_id, id");
  return rows.map(mapConnection).map((connection) => ({
    providerId: connection.providerId,
    status: connection.status,
    providerState: connection.providerState,
    readsEnabled: connection.readsEnabled,
    syncEnabled: connection.syncEnabled,
    writesEnabled: connection.writesEnabled,
    ...(connection.lastSuccessfulSyncAt ? { lastSuccessfulSyncAt: connection.lastSuccessfulSyncAt } : {}),
  }));
}

async function resolveOperation(
  db: AppDatabase,
  registry: MerchantSystemConnectorRegistry,
  actorUserId: string,
  merchantId: string,
  capability: MerchantSystemCapability,
  mode: "read" | "sync" | "write",
): Promise<MerchantSystemOperationResult<{ connection: MerchantSystemConnection; adapter: MerchantSystemAdapter; context: MerchantSystemAdapterContext; merchant: MerchantRecord }>> {
  const merchant = await ownedMerchant(db, actorUserId, merchantId);
  const connection = await merchantSystemConnectionForMerchant(db, merchant.id);
  if (!connection) return unavailable("merchant_system_connection_missing");
  if (!connection.capabilities.includes(capability)) return unsupported(capability);
  if (connection.status !== "connected" || connection.providerState === "disabled") return unavailable("merchant_system_connection_disabled");
  const enabled = mode === "read" ? connection.readsEnabled : mode === "sync" ? connection.syncEnabled : connection.writesEnabled;
  if (!enabled) return unavailable(`merchant_system_${mode}_disabled`);
  const adapter = registry.get(connection.providerId);
  if (!adapter || adapter.adapterVersion !== connection.adapterVersion) return unavailable("provider_adapter_unavailable");
  if (!adapter.capabilities.includes(capability)) return unsupported(capability);
  return {
    status: "ok",
    value: {
      connection,
      adapter,
      merchant,
      context: {
        externalAccountId: connection.externalAccountId,
        credentialSecretRef: connection.credentialSecretRef,
        credentialVersion: connection.credentialVersion,
        providerState: connection.providerState,
      },
    },
  };
}

async function ownedMerchant(db: AppDatabase, actorUserId: string, merchantId: string): Promise<MerchantRecord> {
  const actor = requiredText(actorUserId, "Merchant-system actor", 180);
  const merchant = await merchantForOwner(db, actor);
  if (!merchant || merchant.id !== merchantId || merchant.ownerUserId !== actor) throw new Error("Merchant-system access requires the current merchant owner.");
  return merchant;
}

async function upsertProductProjection(
  db: AppDatabase,
  connection: MerchantSystemConnection,
  storeId: string,
  product: MerchantSystemProduct,
  now: string,
): Promise<number> {
  const existing = await db.queryOne<{ projection_id: string; neo_product_id: string }>(
    "SELECT id AS projection_id, neo_product_id FROM merchant_system_product_projections WHERE connection_id = $1 AND external_product_id = $2",
    [connection.id, product.externalProductId],
  );
  const projectionId = existing?.projection_id ?? randomUUID();
  const neoProductId = existing?.neo_product_id ?? randomUUID();
  const fresh = product.publicationState === "published" && isFresh(product, now);
  const availability: MerchantSystemAvailability = product.publicationState === "published" ? "available" : "unpublished";
  const activeVariants = product.variants.filter((variant) => variant.availability === "available" && isFresh(variant, now));
  const basePrice = activeVariants.length > 0 ? Math.min(...activeVariants.map((variant) => variant.priceMinor)) : Math.min(...product.variants.map((variant) => variant.priceMinor));
  if (!existing) {
    await db.execute(
      `INSERT INTO products (id, store_id, title, description, category, images_json, base_price, currency, status, ai_generated_fields_json, moderation_status, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'NGN', $8, NULL, 'provider_projection', $9, $10)`,
      [neoProductId, storeId, product.title, product.description ?? null, product.category, canonicalJson(product.images), basePrice,
        fresh && activeVariants.length > 0 ? "published" : product.publicationState === "published" ? "out_of_stock" : "hidden", now, now],
    );
    await db.execute(
      `INSERT INTO merchant_system_product_projections (
        id, connection_id, merchant_id, neo_product_id, external_product_id, observed_at, fresh_until,
        source_fingerprint, availability, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [projectionId, connection.id, connection.merchantId, neoProductId, product.externalProductId, product.observedAt, product.freshUntil,
        sha256(canonicalJson(product)), availability, now, now],
    );
  } else {
    await db.execute(
      `UPDATE products SET title = $1, description = $2, category = $3, images_json = $4,
       base_price = $5, currency = 'NGN', status = $6, moderation_status = 'provider_projection', updated_at = $7 WHERE id = $8`,
      [product.title, product.description ?? null, product.category, canonicalJson(product.images), basePrice,
        fresh && activeVariants.length > 0 ? "published" : product.publicationState === "published" ? "out_of_stock" : "hidden", now, neoProductId],
    );
    await db.execute(
      `UPDATE merchant_system_product_projections SET observed_at = $1, fresh_until = $2, source_fingerprint = $3,
       availability = $4, updated_at = $5 WHERE id = $6`,
      [product.observedAt, product.freshUntil, sha256(canonicalJson(product)), availability, now, projectionId],
    );
  }
  const externalVariantIds: string[] = [];
  for (const variant of product.variants) {
    externalVariantIds.push(variant.externalVariantId);
    await upsertVariantProjection(db, connection, projectionId, neoProductId, product.externalProductId, variant, now);
  }
  if (externalVariantIds.length > 0) {
    await db.execute(
      `UPDATE product_variants SET status = 'inactive', updated_at = $1 WHERE id IN (
        SELECT neo_variant_id FROM merchant_system_variant_projections
        WHERE product_projection_id = $2 AND external_variant_id <> ALL($3::text[])
      )`,
      [now, projectionId, externalVariantIds],
    );
  }
  return product.variants.length;
}

async function upsertVariantProjection(
  db: AppDatabase,
  connection: MerchantSystemConnection,
  productProjectionId: string,
  neoProductId: string,
  externalProductId: string,
  variant: MerchantSystemVariant,
  now: string,
): Promise<void> {
  const existing = await db.queryOne<{ projection_id: string; neo_variant_id: string }>(
    "SELECT id AS projection_id, neo_variant_id FROM merchant_system_variant_projections WHERE connection_id = $1 AND external_variant_id = $2",
    [connection.id, variant.externalVariantId],
  );
  const projectionId = existing?.projection_id ?? randomUUID();
  const neoVariantId = existing?.neo_variant_id ?? randomUUID();
  const fresh = isFresh(variant, now);
  const variantStatus = variant.availability === "available" && variant.stock > 0 && fresh ? "active"
    : variant.availability === "unpublished" ? "inactive" : "out_of_stock";
  const quantity = fresh && variant.availability === "available" ? variant.stock : 0;
  if (!existing) {
    await db.execute(
      `INSERT INTO product_variants (id, product_id, sku, name, attributes_json, price, quantity_available, reserved_quantity, weight_kg, status, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 0, NULL, $8, $9, $10)`,
      [neoVariantId, neoProductId, projectedSku(connection.id, variant.externalVariantId), variant.name, canonicalJson(variant.attributes), variant.priceMinor, quantity, variantStatus, now, now],
    );
    await db.execute(
      `INSERT INTO merchant_system_variant_projections (
        id, product_projection_id, connection_id, merchant_id, neo_variant_id, external_product_id,
        external_variant_id, observed_at, fresh_until, source_fingerprint, availability, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
      [projectionId, productProjectionId, connection.id, connection.merchantId, neoVariantId, externalProductId,
        variant.externalVariantId, variant.observedAt, variant.freshUntil, sha256(canonicalJson(variant)), variant.availability, now, now],
    );
  } else {
    await db.execute(
      `UPDATE product_variants SET name = $1, attributes_json = $2, price = $3,
       quantity_available = $4, reserved_quantity = 0, status = $5, updated_at = $6 WHERE id = $7`,
      [variant.name, canonicalJson(variant.attributes), variant.priceMinor, quantity, variantStatus, now, neoVariantId],
    );
    await db.execute(
      `UPDATE merchant_system_variant_projections SET external_product_id = $1, observed_at = $2, fresh_until = $3,
       source_fingerprint = $4, availability = $5, updated_at = $6 WHERE id = $7`,
      [externalProductId, variant.observedAt, variant.freshUntil, sha256(canonicalJson(variant)), variant.availability, now, projectionId],
    );
  }
}

async function hideMissingProductProjections(db: AppDatabase, connectionId: string, observedExternalProductIds: string[], now: string): Promise<void> {
  if (observedExternalProductIds.length === 0) {
    await db.execute("UPDATE products SET status = 'hidden', updated_at = $1 WHERE id IN (SELECT neo_product_id FROM merchant_system_product_projections WHERE connection_id = $2)", [now, connectionId]);
    await db.execute("UPDATE product_variants SET status = 'inactive', updated_at = $1 WHERE id IN (SELECT neo_variant_id FROM merchant_system_variant_projections WHERE connection_id = $2)", [now, connectionId]);
    await db.execute("UPDATE merchant_system_product_projections SET availability = 'unavailable', updated_at = $1 WHERE connection_id = $2", [now, connectionId]);
    await db.execute("UPDATE merchant_system_variant_projections SET availability = 'unavailable', updated_at = $1 WHERE connection_id = $2", [now, connectionId]);
    return;
  }
  await db.execute(
    `UPDATE products SET status = 'hidden', updated_at = $1 WHERE id IN (
      SELECT neo_product_id FROM merchant_system_product_projections WHERE connection_id = $2 AND external_product_id <> ALL($3::text[])
    )`,
    [now, connectionId, observedExternalProductIds],
  );
  await db.execute(
    "UPDATE merchant_system_product_projections SET availability = 'unavailable', updated_at = $1 WHERE connection_id = $2 AND external_product_id <> ALL($3::text[])",
    [now, connectionId, observedExternalProductIds],
  );
}

async function hideProductProjection(db: AppDatabase, connectionId: string, externalProductId: string, now: string): Promise<void> {
  await db.execute(
    "UPDATE products SET status = 'hidden', updated_at = $1 WHERE id IN (SELECT neo_product_id FROM merchant_system_product_projections WHERE connection_id = $2 AND external_product_id = $3)",
    [now, connectionId, externalProductId],
  );
  await db.execute(
    "UPDATE product_variants SET status = 'inactive', quantity_available = 0, reserved_quantity = 0, updated_at = $1 WHERE id IN (SELECT neo_variant_id FROM merchant_system_variant_projections WHERE connection_id = $2 AND external_product_id = $3)",
    [now, connectionId, externalProductId],
  );
  await db.execute(
    "UPDATE merchant_system_product_projections SET availability = 'unavailable', updated_at = $1 WHERE connection_id = $2 AND external_product_id = $3",
    [now, connectionId, externalProductId],
  );
  await db.execute(
    "UPDATE merchant_system_variant_projections SET availability = 'unavailable', updated_at = $1 WHERE connection_id = $2 AND external_product_id = $3",
    [now, connectionId, externalProductId],
  );
}

async function upsertOrderProjection(db: AppDatabase, connection: MerchantSystemConnection, order: MerchantSystemOrderFact, now: string): Promise<void> {
  await db.execute(
    `INSERT INTO merchant_system_order_projections (
      id, connection_id, merchant_id, external_order_id, external_customer_id, order_status, payment_status,
      total_minor, currency, items_json, observed_at, fresh_until, source_fingerprint, created_at, updated_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
    ON CONFLICT (connection_id, external_order_id) DO UPDATE SET
      external_customer_id = EXCLUDED.external_customer_id, order_status = EXCLUDED.order_status,
      payment_status = EXCLUDED.payment_status, total_minor = EXCLUDED.total_minor, currency = EXCLUDED.currency,
      items_json = EXCLUDED.items_json, observed_at = EXCLUDED.observed_at, fresh_until = EXCLUDED.fresh_until,
      source_fingerprint = EXCLUDED.source_fingerprint, updated_at = EXCLUDED.updated_at`,
    [randomUUID(), connection.id, connection.merchantId, order.externalOrderId, order.externalCustomerId ?? null,
      order.orderStatus, order.paymentStatus, order.totalMinor, order.currency, canonicalJson(order.items), order.observedAt,
      order.freshUntil, sha256(canonicalJson(order)), now, now],
  );
}

async function upsertCustomerProjection(db: AppDatabase, connection: MerchantSystemConnection, customer: MerchantSystemCustomerFact, now: string): Promise<void> {
  const user = customer.phoneNumber ? await findUserByPhoneNumber(db, customer.phoneNumber) : undefined;
  await db.execute(
    `INSERT INTO merchant_system_customer_projections (
      id, connection_id, merchant_id, external_customer_id, neo_user_id, display_name, contact_digest,
      observed_at, fresh_until, source_fingerprint, created_at, updated_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
    ON CONFLICT (connection_id, external_customer_id) DO UPDATE SET
      neo_user_id = EXCLUDED.neo_user_id, display_name = EXCLUDED.display_name, contact_digest = EXCLUDED.contact_digest,
      observed_at = EXCLUDED.observed_at, fresh_until = EXCLUDED.fresh_until,
      source_fingerprint = EXCLUDED.source_fingerprint, updated_at = EXCLUDED.updated_at`,
    [randomUUID(), connection.id, connection.merchantId, customer.externalCustomerId, user?.id ?? null, customer.displayName,
      customer.phoneNumber ? sha256(customer.phoneNumber) : null, customer.observedAt, customer.freshUntil,
      sha256(canonicalJson({ ...customer, phoneNumber: customer.phoneNumber ? "[REDACTED]" : undefined })), now, now],
  );
}

async function findExactVariant(
  catalogue: MerchantSystemCatalogueOperations,
  context: MerchantSystemAdapterContext,
  query: string,
): Promise<MerchantSystemOperationResult<MerchantSystemInventoryFact>> {
  const normalized = query.toLowerCase();
  const terms = normalized.split(/\s+/).filter(Boolean);
  const matches: MerchantSystemInventoryFact[] = [];
  let cursor: string | undefined;
  const seen = new Set<string>();
  for (let pageNumber = 0; pageNumber < 20; pageNumber += 1) {
    const page = await safeProviderRead(() => catalogue.listProducts(context, cursor));
    if (page.status !== "ok") return page;
    const products = safeProviderResponse(() => {
      validatePage(page.value);
      return page.value.items.map(validateProduct);
    });
    if (products.status !== "ok") return products;
    for (const product of products.value) {
      for (const variant of product.variants) {
        const label = `${product.title} ${variant.name} ${Object.values(variant.attributes).join(" ")}`.toLowerCase();
        if (terms.every((term) => label.includes(term))) matches.push({
          externalProductId: product.externalProductId,
          externalVariantId: variant.externalVariantId,
          productTitle: product.title,
          variantName: variant.name,
          priceMinor: variant.priceMinor,
          currency: variant.currency,
          stock: variant.stock,
          availability: variant.availability,
          observedAt: variant.observedAt,
          freshUntil: variant.freshUntil,
        });
      }
    }
    if (!page.value.nextCursor) break;
    if (seen.has(page.value.nextCursor)) return unavailable("provider_cursor_loop");
    seen.add(page.value.nextCursor);
    cursor = page.value.nextCursor;
  }
  return matches.length === 1 ? { status: "ok", value: matches[0]! }
    : unavailable(matches.length === 0 ? "product_variant_not_found" : "product_variant_ambiguous");
}

async function completeActionDelivery(db: AppDatabase, action: PendingActionRow, externalReference: string, result: unknown, now: string): Promise<void> {
  await db.transaction(async (transaction) => {
    await insertActionDelivery(transaction, action, externalReference, action.idempotency_key, "completed", externalReference, result, now);
    await transaction.execute(
      `UPDATE merchant_system_pending_actions SET state = 'completed', external_reference = $1,
       result_json = $2, failure_code = NULL, completed_at = $3, updated_at = $4 WHERE id = $5`,
      [externalReference, canonicalJson(result), now, now, action.id],
    );
    await insertAuditLogAsync(transaction, {
      actor: { actorType: "user", actorId: action.actor_user_id },
      action: "merchant_system.action_provider_confirmed",
      entityType: "merchant_system_pending_action",
      entityId: action.id,
      before: { state: action.state },
      after: { state: "completed", actionType: action.action_type, externalReferenceDigest: sha256(externalReference) },
    });
  });
}

async function insertActionDelivery(
  db: AppDatabase,
  action: PendingActionRow,
  externalSubjectId: string,
  idempotencyKey: string,
  state: "reconciling" | "completed" | "failed",
  externalReference: string | undefined,
  result: unknown,
  now: string,
): Promise<void> {
  await db.execute(
    `INSERT INTO merchant_system_action_deliveries (
      id, pending_action_id, connection_id, external_subject_id, idempotency_key, external_reference,
      state, result_json, created_at, updated_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
    ON CONFLICT (idempotency_key) DO UPDATE SET
      external_reference = COALESCE(EXCLUDED.external_reference, merchant_system_action_deliveries.external_reference),
      state = EXCLUDED.state, result_json = EXCLUDED.result_json, updated_at = EXCLUDED.updated_at`,
    [randomUUID(), action.id, action.connection_id, externalSubjectId, idempotencyKey, externalReference ?? null, state, canonicalJson(redactValue(result)), now, now],
  );
}

async function pendingAction(db: AppDatabase, id: string, actionType: PendingActionRow["action_type"]): Promise<PendingActionRow> {
  const row = await db.queryOne<PendingActionRow>("SELECT * FROM merchant_system_pending_actions WHERE id = $1 AND action_type = $2", [id, actionType]);
  if (!row) throw new Error("Merchant-system pending action not found.");
  return row;
}

function reminderActionCounts(action: PendingActionRow, replayed: boolean) {
  const result = action.result_json ? JSON.parse(action.result_json) as { completed?: number; reconciling?: number } : {};
  return { actionId: action.id, completed: Number(result.completed ?? 0), reconciling: Number(result.reconciling ?? 0), replayed };
}

async function permitsPaymentReminder(db: AppDatabase, buyerId: string): Promise<boolean> {
  const consents = await db.query<{ status: "granted" | "withdrawn" }>(
    "SELECT status FROM buyer_notification_consents WHERE buyer_id = $1 AND purpose = 'checkout_reminder' AND channel = 'whatsapp'",
    [buyerId],
  );
  return consents.some((consent) => consent.status === "granted");
}

function parseOrderPreviewPayload(value: string): Omit<MerchantSystemOrderPreview, "actionId" | "confirmationDigest"> {
  const parsed = JSON.parse(value) as Omit<MerchantSystemOrderPreview, "actionId" | "confirmationDigest">;
  if (!parsed.customer?.externalCustomerId || !parsed.item?.externalVariantId || !Number.isInteger(parsed.item.quantity) || parsed.item.quantity <= 0) {
    throw new Error("Merchant-system order preview is invalid.");
  }
  return parsed;
}

function parseReminderPayload(value: string): { recipients: MerchantSystemPaymentReminderPreview["recipients"] } {
  const parsed = JSON.parse(value) as { recipients?: MerchantSystemPaymentReminderPreview["recipients"] };
  if (!Array.isArray(parsed.recipients) || parsed.recipients.some((recipient) => !recipient.externalOrderId || !recipient.externalCustomerId || !recipient.message)) {
    throw new Error("Merchant-system reminder preview is invalid.");
  }
  return { recipients: parsed.recipients };
}

function validatePage<T>(page: MerchantSystemPage<T>): void {
  if (!page || !Array.isArray(page.items) || typeof page.completeSnapshot !== "boolean" || page.items.length > 500) {
    throw new Error("Merchant-system provider returned an invalid page.");
  }
}

function validateProduct(input: MerchantSystemProduct): MerchantSystemProduct {
  if (!input || !Array.isArray(input.variants) || input.variants.length === 0 || input.variants.length > 200) throw new Error("Merchant-system product is invalid.");
  const product = {
    externalProductId: safeIdentifier(input.externalProductId, "External product id", 180),
    title: requiredText(input.title, "Product title", 180),
    ...(input.description?.trim() ? { description: requiredText(input.description, "Product description", 2_000) } : {}),
    category: requiredText(input.category, "Product category", 120),
    images: [...new Set(input.images.map(safeHttpsUrl).filter((value): value is string => Boolean(value)))].slice(0, 10),
    publicationState: input.publicationState,
    observedAt: validTimestamp(input.observedAt, "Product observed time"),
    freshUntil: validFreshUntil(input.observedAt, input.freshUntil),
    variants: input.variants.map(validateVariant),
  };
  if (!["published", "hidden", "unpublished"].includes(product.publicationState)) throw new Error("Merchant-system publication state is invalid.");
  return product;
}

function validateVariant(input: MerchantSystemVariant): MerchantSystemVariant {
  if (input.currency !== "NGN") throw new Error("Merchant-system projection currently supports NGN only.");
  if (!input || !["available", "unavailable", "unpublished"].includes(input.availability)) throw new Error("Merchant-system variant is invalid.");
  return {
    externalVariantId: safeIdentifier(input.externalVariantId, "External variant id", 180),
    ...(input.sku?.trim() ? { sku: requiredText(input.sku, "External SKU", 180) } : {}),
    name: requiredText(input.name, "Variant name", 180),
    attributes: stringRecord(input.attributes),
    priceMinor: nonNegativeInteger(input.priceMinor, "Variant price"),
    currency: input.currency,
    stock: nonNegativeInteger(input.stock, "Variant stock"),
    availability: input.availability,
    observedAt: validTimestamp(input.observedAt, "Variant observed time"),
    freshUntil: validFreshUntil(input.observedAt, input.freshUntil),
  };
}

function validateInventoryFact(input: MerchantSystemInventoryFact): MerchantSystemInventoryFact {
  const variant = validateVariant({
    externalVariantId: input.externalVariantId,
    name: input.variantName,
    attributes: {},
    priceMinor: input.priceMinor,
    currency: input.currency,
    stock: input.stock,
    availability: input.availability,
    observedAt: input.observedAt,
    freshUntil: input.freshUntil,
  });
  return {
    externalProductId: safeIdentifier(input.externalProductId, "External product id", 180),
    externalVariantId: variant.externalVariantId,
    productTitle: requiredText(input.productTitle, "Product title", 180),
    variantName: variant.name,
    priceMinor: variant.priceMinor,
    currency: variant.currency,
    stock: variant.stock,
    availability: variant.availability,
    observedAt: variant.observedAt,
    freshUntil: variant.freshUntil,
  };
}

function validateOrderFact(input: MerchantSystemOrderFact): MerchantSystemOrderFact {
  if (!["unpaid", "partially_paid", "paid", "refunded", "unknown"].includes(input.paymentStatus)) throw new Error("Merchant-system payment state is invalid.");
  return {
    externalOrderId: safeIdentifier(input.externalOrderId, "External order id", 180),
    ...(input.externalCustomerId ? { externalCustomerId: safeIdentifier(input.externalCustomerId, "External customer id", 180) } : {}),
    ...(input.customerName?.trim() ? { customerName: requiredText(input.customerName, "Customer name", 180) } : {}),
    orderStatus: requiredText(input.orderStatus, "Order status", 80),
    paymentStatus: input.paymentStatus,
    totalMinor: nonNegativeInteger(input.totalMinor, "Order total"),
    currency: input.currency === "NGN" ? input.currency : (() => { throw new Error("Merchant-system order currency is unsupported."); })(),
    items: input.items.map((item) => ({
      externalVariantId: safeIdentifier(item.externalVariantId, "External variant id", 180),
      title: requiredText(item.title, "Order item title", 180),
      quantity: positiveInteger(item.quantity, "Order item quantity"),
      priceMinor: nonNegativeInteger(item.priceMinor, "Order item price"),
    })),
    createdAt: validTimestamp(input.createdAt, "Order creation time"),
    observedAt: validTimestamp(input.observedAt, "Order observed time"),
    freshUntil: validFreshUntil(input.observedAt, input.freshUntil),
  };
}

function validateCustomerFact(input: MerchantSystemCustomerFact): MerchantSystemCustomerFact {
  return {
    externalCustomerId: safeIdentifier(input.externalCustomerId, "External customer id", 180),
    displayName: requiredText(input.displayName, "Customer display name", 180),
    ...(input.phoneNumber ? { phoneNumber: validE164(input.phoneNumber) } : {}),
    observedAt: validTimestamp(input.observedAt, "Customer observed time"),
    freshUntil: validFreshUntil(input.observedAt, input.freshUntil),
  };
}

function validateSalesFact(input: MerchantSystemSalesFact, range: { from: string; to: string }): MerchantSystemSalesFact {
  if (input.currency !== "NGN" || input.from !== range.from || input.to !== range.to) throw new Error("Merchant-system sales range or currency is invalid.");
  return {
    orderCount: nonNegativeInteger(input.orderCount, "Sales order count"),
    itemCount: nonNegativeInteger(input.itemCount, "Sales item count"),
    grossMinor: nonNegativeInteger(input.grossMinor, "Sales gross"),
    currency: input.currency,
    from: input.from,
    to: input.to,
    observedAt: validTimestamp(input.observedAt, "Sales observed time"),
    freshUntil: validFreshUntil(input.observedAt, input.freshUntil),
  };
}

function validateOrderCreateResult(input: { externalOrderId: string; orderStatus: string; paymentStatus: string; observedAt: string }) {
  return {
    externalOrderId: safeIdentifier(input.externalOrderId, "External order id", 180),
    orderStatus: requiredText(input.orderStatus, "Order status", 80),
    paymentStatus: requiredText(input.paymentStatus, "Payment status", 80),
    observedAt: validTimestamp(input.observedAt, "Order result time"),
  };
}

function validateReminderResult(input: { externalReference: string; status: "accepted" | "delivered"; observedAt: string }) {
  if (!["accepted", "delivered"].includes(input.status)) throw new Error("Merchant-system reminder result is invalid.");
  return { externalReference: safeIdentifier(input.externalReference, "Reminder reference", 180), status: input.status, observedAt: validTimestamp(input.observedAt, "Reminder result time") };
}

function validateWebhookEvent(input: MerchantSystemWebhookEvent): MerchantSystemWebhookEvent {
  if (!input || !["test.ping", "catalogue.changed", "inventory.changed", "order.changed", "customer.changed"].includes(input.type)) throw new Error("Merchant-system webhook event is invalid.");
  return {
    eventId: safeIdentifier(input.eventId, "Provider event id", 180),
    externalAccountId: safeIdentifier(input.externalAccountId, "External account id", 180),
    occurredAt: validTimestamp(input.occurredAt, "Provider event time"),
    ...(input.sequence ? { sequence: safeIdentifier(input.sequence, "Provider event sequence", 180) } : {}),
    type: input.type,
    ...(input.product ? { product: validateProduct(input.product) } : {}),
    ...(input.deletedExternalProductId ? { deletedExternalProductId: safeIdentifier(input.deletedExternalProductId, "Deleted external product id", 180) } : {}),
    ...(input.order ? { order: validateOrderFact(input.order) } : {}),
    ...(input.customer ? { customer: validateCustomerFact(input.customer) } : {}),
  };
}

function redactWebhookEvent(event: MerchantSystemWebhookEvent): MerchantSystemWebhookEvent {
  return event.customer?.phoneNumber ? { ...event, customer: { ...event.customer, phoneNumber: undefined } } : event;
}

function mapConnection(row: ConnectionRow): MerchantSystemConnection {
  return {
    id: row.id,
    merchantId: row.merchant_id,
    authorizedByUserId: row.authorized_by_user_id,
    providerId: row.provider_id,
    externalAccountId: row.external_account_id,
    status: row.status,
    providerState: row.provider_state,
    capabilities: normalizeCapabilities(JSON.parse(row.capabilities_json) as MerchantSystemCapability[]),
    adapterVersion: row.adapter_version,
    credentialVersion: row.credential_version,
    credentialSecretRef: row.credential_secret_ref ?? undefined,
    readsEnabled: Boolean(row.reads_enabled),
    syncEnabled: Boolean(row.sync_enabled),
    writesEnabled: Boolean(row.writes_enabled),
    syncCursor: row.sync_cursor ?? undefined,
    lastSuccessfulSyncAt: row.last_successful_sync_at ?? undefined,
    connectedAt: row.connected_at ?? undefined,
    revokedAt: row.revoked_at ?? undefined,
    failedAt: row.failed_at ?? undefined,
    recoveredAt: row.recovered_at ?? undefined,
    lastFailureCode: row.last_failure_code ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function publicConnection(connection: MerchantSystemConnection) {
  return {
    id: connection.id,
    merchantId: connection.merchantId,
    providerId: connection.providerId,
    status: connection.status,
    providerState: connection.providerState,
    capabilities: connection.capabilities,
    adapterVersion: connection.adapterVersion,
    credentialVersion: connection.credentialVersion,
    readsEnabled: connection.readsEnabled,
    syncEnabled: connection.syncEnabled,
    writesEnabled: connection.writesEnabled,
  };
}

function source(connection: MerchantSystemConnection, externalEntityId: string, observedAt: string, freshUntil: string): MerchantSystemSource {
  return { providerId: connection.providerId, externalAccountId: connection.externalAccountId, externalEntityId, observedAt, freshUntil };
}

function lagosDayRange(now: string): { from: string; to: string } {
  const instant = new Date(validTimestamp(now, "Sales time"));
  const lagos = new Date(instant.getTime() + 60 * 60_000);
  const day = lagos.toISOString().slice(0, 10);
  return { from: `${day}T00:00:00.000+01:00`, to: `${day}T23:59:59.999+01:00` };
}

function isFresh(value: { observedAt: string; freshUntil: string }, now: string): boolean {
  const current = Date.parse(now);
  return Number.isFinite(current) && Date.parse(value.observedAt) <= current + 5 * 60_000 && Date.parse(value.freshUntil) >= current;
}

async function safeProviderRead<T>(action: () => Promise<T>): Promise<MerchantSystemOperationResult<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("merchant_system_provider_timeout")), MERCHANT_SYSTEM_PROVIDER_TIMEOUT_MS);
    });
    return { status: "ok", value: await Promise.race([action(), timeout]) };
  }
  catch { return unavailable("provider_read_unavailable"); }
  finally { if (timer) clearTimeout(timer); }
}

async function providerWrite<T>(action: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new MerchantSystemAmbiguousWriteError("The merchant-system write timed out with an unknown outcome.")), MERCHANT_SYSTEM_PROVIDER_TIMEOUT_MS);
    });
    return await Promise.race([action(), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function safeProviderResponse<T>(parse: () => T): MerchantSystemOperationResult<T> {
  try { return { status: "ok", value: parse() }; }
  catch { return unavailable("provider_response_invalid"); }
}

function unsupported(capability: MerchantSystemCapability): MerchantSystemOperationResult<never> {
  return { status: "unsupported", code: "capability_unsupported", capability };
}

function unavailable(code: string): MerchantSystemOperationResult<never> {
  return { status: "unavailable", code };
}

function normalizeCapabilities(values: readonly MerchantSystemCapability[]): MerchantSystemCapability[] {
  if (!Array.isArray(values)) throw new Error("Merchant-system capabilities are invalid.");
  const normalized = [...new Set(values)];
  if (normalized.some((value) => !MERCHANT_SYSTEM_CAPABILITIES.includes(value))) throw new Error("Merchant-system capability is unknown.");
  return normalized.sort((left, right) => MERCHANT_SYSTEM_CAPABILITIES.indexOf(left) - MERCHANT_SYSTEM_CAPABILITIES.indexOf(right));
}

function safeIdentifier(value: string, label: string, maxLength: number): string {
  const normalized = requiredText(value, label, maxLength);
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(normalized)) throw new Error(`${label} contains unsupported characters.`);
  return normalized;
}

function safeSecretReference(value: string): string {
  const reference = safeIdentifier(value, "Credential secret reference", 240);
  if (/^(?:bearer|sk|pk|token)[-_]/i.test(reference) || reference.split(".").length > 5) throw new Error("Credential material must not be stored as a secret reference.");
  return reference;
}

function requiredText(value: string, label: string, maxLength: number): string {
  const normalized = value?.trim();
  if (!normalized || normalized.length > maxLength) throw new Error(`${label} is required and must be at most ${maxLength} characters.`);
  return normalized;
}

function validTimestamp(value: string, label: string): string {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new Error(`${label} is invalid.`);
  return new Date(parsed).toISOString();
}

function validFreshUntil(observedAt: string, freshUntil: string): string {
  const observed = Date.parse(validTimestamp(observedAt, "Observed time"));
  const fresh = Date.parse(validTimestamp(freshUntil, "Freshness time"));
  if (fresh < observed || fresh > observed + 24 * 60 * 60_000) throw new Error("Merchant-system freshness window is invalid.");
  return new Date(fresh).toISOString();
}

function nonNegativeInteger(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 0) throw new Error(`${label} must be a non-negative integer.`);
  return value;
}

function positiveInteger(value: number, label: string): number {
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${label} must be a positive integer.`);
  return value;
}

function stringRecord(value: Record<string, string>): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length > 30) throw new Error("Merchant-system variant attributes are invalid.");
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [requiredText(key, "Variant attribute name", 80), requiredText(item, "Variant attribute value", 180)]));
}

function safeHttpsUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password ? url.toString() : undefined;
  } catch { return undefined; }
}

function validE164(value: string): string {
  const normalized = value.trim();
  if (!/^\+[1-9]\d{7,14}$/.test(normalized)) throw new Error("Merchant-system customer phone is invalid.");
  return normalized;
}

function projectedSku(connectionId: string, externalVariantId: string): string {
  return `ms-${sha256(`${connectionId}:${externalVariantId}`).slice(0, 40)}`;
}

function sha256(value: string): string { return createHash("sha256").update(value).digest("hex"); }

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
  return JSON.stringify(value);
}

function redactValue(value: unknown, key = ""): unknown {
  if (/(?:authorization|password|secret|token|cookie|phone|email|address)/i.test(key)) return "[REDACTED]";
  if (Array.isArray(value)) return value.map((item) => redactValue(item, key));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([childKey, item]) => [childKey, redactValue(item, childKey)]));
  return value;
}
