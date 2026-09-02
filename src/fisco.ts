import { createHmac, timingSafeEqual } from "node:crypto";

import type { RuntimeEnv } from "./env";
import {
  createMerchantSystemConnectorRegistry,
  defineMerchantSystemAdapter,
  type MerchantSystemAdapter,
  type MerchantSystemConnectorRegistry,
  type MerchantSystemInventoryFact,
  type MerchantSystemProduct,
  type MerchantSystemWebhookEvent,
} from "./merchant-system-connectors";

export const FISCO_PROVIDER_ID = "fisco";
export const FISCO_ADAPTER_VERSION = "fisco-partner-api-v1";

const DEFAULT_PAGE_SIZE = 100;
const FRESHNESS_MS = 5 * 60_000;
const REQUEST_TIMEOUT_MS = 10_000;

type FiscoInventoryItem = {
  id?: unknown;
  SKU?: unknown;
  sku?: unknown;
  name?: unknown;
  description?: unknown;
  price?: unknown;
  pricing_currency?: unknown;
  quantity_in_stock?: unknown;
  category_id?: unknown;
  category_name?: unknown;
  image_url?: unknown;
  visible?: unknown;
};

type FiscoInventoryPage = {
  total_items?: unknown;
  inventory?: unknown;
};

type FiscoWebhookEnvelope = {
  id?: unknown;
  type?: unknown;
  created_at?: unknown;
  business_id?: unknown;
  data?: unknown;
};

export function createFiscoMerchantSystemAdapter(input: {
  apiKey: string;
  apiBaseUrl: string;
  webhookSecret: string;
  fetchImpl?: typeof fetch;
  now?: () => Date;
}): MerchantSystemAdapter {
  const apiKey = requiredSecret(input.apiKey, "Fisco API key");
  const webhookSecret = requiredSecret(input.webhookSecret, "Fisco webhook secret");
  const apiBaseUrl = normalizedApiBaseUrl(input.apiBaseUrl);
  const fetchImpl = input.fetchImpl ?? fetch;
  const now = input.now ?? (() => new Date());

  async function listInventoryPage(pageNumber: number): Promise<{ items: FiscoInventoryItem[]; totalItems: number }> {
    const url = new URL("inventory/", apiBaseUrl);
    url.searchParams.set("page_number", String(pageNumber));
    url.searchParams.set("page_size", String(DEFAULT_PAGE_SIZE));
    const response = await fetchImpl(url, {
      method: "GET",
      headers: { Accept: "application/json", "x-api-key": apiKey },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`Fisco inventory request failed with HTTP ${response.status}.`);
    const parsed = await response.json() as FiscoInventoryPage;
    if (!Array.isArray(parsed.inventory) || !Number.isInteger(parsed.total_items) || Number(parsed.total_items) < 0) {
      throw new Error("Fisco inventory response is invalid.");
    }
    return { items: parsed.inventory as FiscoInventoryItem[], totalItems: Number(parsed.total_items) };
  }

  async function allInventory(): Promise<FiscoInventoryItem[]> {
    const items: FiscoInventoryItem[] = [];
    for (let pageNumber = 1; pageNumber <= 20; pageNumber += 1) {
      const page = await listInventoryPage(pageNumber);
      items.push(...page.items);
      if (items.length >= page.totalItems || page.items.length < DEFAULT_PAGE_SIZE) return items;
    }
    throw new Error("Fisco inventory exceeded the bounded pagination limit.");
  }

  const adapter = defineMerchantSystemAdapter({
    providerId: FISCO_PROVIDER_ID,
    adapterVersion: FISCO_ADAPTER_VERSION,
    capabilities: ["catalogue.read", "inventory.read", "webhooks.receive"],
    catalogue: {
      async listProducts(_context, cursor) {
        const pageNumber = cursor === undefined ? 1 : positiveInteger(cursor, "Fisco page cursor");
        const page = await listInventoryPage(pageNumber);
        const observedAt = now().toISOString();
        const items = page.items.map((item) => productFromFiscoItem(item, observedAt));
        const seen = (pageNumber - 1) * DEFAULT_PAGE_SIZE + items.length;
        return {
          items,
          ...(seen < page.totalItems ? { nextCursor: String(pageNumber + 1) } : {}),
          completeSnapshot: seen >= page.totalItems,
        };
      },
      async getVariant(_context, externalVariantId) {
        const observedAt = now().toISOString();
        const item = (await allInventory()).find((candidate) => requiredIdentifier(candidate.id, "Fisco inventory id") === externalVariantId);
        return item ? inventoryFactFromFiscoItem(item, observedAt) : undefined;
      },
    },
    inventory: {
      async readInventory(_context, query) {
        const observedAt = now().toISOString();
        const normalizedQuery = query.query?.trim().toLowerCase();
        const externalVariantIds = query.externalVariantIds ? new Set(query.externalVariantIds) : undefined;
        return (await allInventory())
          .map((item) => inventoryFactFromFiscoItem(item, observedAt))
          .filter((fact) => !normalizedQuery || `${fact.productTitle} ${fact.variantName} ${fact.externalVariantId}`.toLowerCase().includes(normalizedQuery))
          .filter((fact) => !externalVariantIds || externalVariantIds.has(fact.externalVariantId))
          .filter((fact) => query.lowStockAtOrBelow === undefined || fact.stock <= query.lowStockAtOrBelow);
      },
    },
    webhooks: {
      verifyAndParse(rawBody, signature) {
        verifyFiscoSignature(rawBody, signature, webhookSecret);
        return parseFiscoWebhook(rawBody);
      },
    },
  });
  return adapter;
}

export function createFiscoConnectorRegistryFromEnv(env: RuntimeEnv): MerchantSystemConnectorRegistry | undefined {
  const configured = [env.FISCO_API_KEY, env.FISCO_API_BASE_URL, env.FISCO_WEBHOOK_SECRET].filter(Boolean).length;
  if (configured === 0) return undefined;
  if (configured !== 3) throw new Error("FISCO_API_KEY, FISCO_API_BASE_URL, and FISCO_WEBHOOK_SECRET must be configured together.");
  return createMerchantSystemConnectorRegistry([createFiscoMerchantSystemAdapter({
    apiKey: env.FISCO_API_KEY!,
    apiBaseUrl: env.FISCO_API_BASE_URL!,
    webhookSecret: env.FISCO_WEBHOOK_SECRET!,
  })]);
}

export function verifyFiscoSignature(rawBody: string, signature: string | undefined, webhookSecret: string): void {
  const normalized = signature?.trim().toLowerCase();
  if (!normalized || !/^[a-f0-9]{64}$/.test(normalized)) throw new Error("Fisco webhook signature is invalid.");
  const expected = createHmac("sha256", requiredSecret(webhookSecret, "Fisco webhook secret")).update(rawBody).digest();
  const received = Buffer.from(normalized, "hex");
  if (received.length !== expected.length || !timingSafeEqual(received, expected)) throw new Error("Fisco webhook signature is invalid.");
}

export function parseFiscoWebhook(rawBody: string): MerchantSystemWebhookEvent {
  const envelope = JSON.parse(rawBody) as FiscoWebhookEnvelope;
  const eventId = requiredIdentifier(envelope.id, "Fisco event id");
  const externalAccountId = requiredIdentifier(envelope.business_id, "Fisco business id");
  const occurredAt = validTimestamp(envelope.created_at, "Fisco event time");
  const type = requiredString(envelope.type, "Fisco event type");
  if (type === "test.ping") return { eventId, externalAccountId, occurredAt, type };
  if (type === "inventory.deleted") {
    const data = requiredObject(envelope.data, "Fisco inventory event data");
    return {
      eventId,
      externalAccountId,
      occurredAt,
      type: "inventory.changed",
      deletedExternalProductId: requiredIdentifier(data.id, "Fisco inventory id"),
    };
  }
  if (type === "inventory.created" || type === "inventory.updated" || type === "inventory.low_stock") {
    return {
      eventId,
      externalAccountId,
      occurredAt,
      type: "inventory.changed",
      product: productFromFiscoItem(requiredObject(envelope.data, "Fisco inventory event data"), occurredAt),
    };
  }
  throw new Error(`Unsupported Fisco webhook event: ${type}.`);
}

function productFromFiscoItem(item: FiscoInventoryItem, observedAt: string): MerchantSystemProduct {
  const externalProductId = requiredIdentifier(item.id, "Fisco inventory id");
  const title = requiredString(item.name, "Fisco inventory name");
  const stock = nonNegativeInteger(item.quantity_in_stock, "Fisco inventory quantity");
  const priceMinor = nonNegativeInteger(item.price, "Fisco inventory price");
  const visible = item.visible === true;
  const currency = optionalString(item.pricing_currency)?.toUpperCase() ?? "NGN";
  const category = optionalString(item.category_name) ?? optionalString(item.category_id) ?? "Uncategorised";
  const description = optionalString(item.description);
  const imageUrl = optionalHttpsUrl(item.image_url);
  const sku = optionalString(item.SKU) ?? optionalString(item.sku);
  const freshUntil = new Date(Date.parse(observedAt) + FRESHNESS_MS).toISOString();
  return {
    externalProductId,
    title,
    ...(description ? { description } : {}),
    category,
    images: imageUrl ? [imageUrl] : [],
    publicationState: visible ? "published" : "hidden",
    observedAt,
    freshUntil,
    variants: [{
      externalVariantId: externalProductId,
      ...(sku ? { sku } : {}),
      name: "Default",
      attributes: {},
      priceMinor,
      currency,
      stock,
      availability: visible ? "available" : "unpublished",
      observedAt,
      freshUntil,
    }],
  };
}

function inventoryFactFromFiscoItem(item: FiscoInventoryItem, observedAt: string): MerchantSystemInventoryFact {
  const product = productFromFiscoItem(item, observedAt);
  const variant = product.variants[0]!;
  return {
    externalProductId: product.externalProductId,
    externalVariantId: variant.externalVariantId,
    productTitle: product.title,
    variantName: variant.name,
    priceMinor: variant.priceMinor,
    currency: variant.currency,
    stock: variant.stock,
    availability: variant.availability,
    observedAt,
    freshUntil: variant.freshUntil,
  };
}

function normalizedApiBaseUrl(value: string): string {
  const parsed = new URL(value);
  if (parsed.protocol !== "https:") throw new Error("Fisco API base URL must use HTTPS.");
  const path = parsed.pathname.replace(/\/+$/, "");
  if (!path.endsWith("/api/v1")) throw new Error("Fisco API base URL must end with /api/v1.");
  parsed.pathname = `${path}/`;
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString();
}

function requiredSecret(value: string, label: string): string {
  if (!value?.trim()) throw new Error(`${label} is required.`);
  return value.trim();
}

function requiredObject(value: unknown, label: string): FiscoInventoryItem {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} is invalid.`);
  return value as FiscoInventoryItem;
}

function requiredIdentifier(value: unknown, label: string): string {
  const text = requiredString(value, label);
  if (text.length > 180 || !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(text)) throw new Error(`${label} is invalid.`);
  return text;
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${label} is required.`);
  return value.trim();
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function optionalHttpsUrl(value: unknown): string | undefined {
  const text = optionalString(value);
  if (!text) return undefined;
  try {
    const parsed = new URL(text);
    return parsed.protocol === "https:" ? parsed.toString() : undefined;
  } catch {
    return undefined;
  }
}

function nonNegativeInteger(value: unknown, label: string): number {
  const number = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  if (!Number.isSafeInteger(number) || Number(number) < 0) throw new Error(`${label} is invalid.`);
  return Number(number);
}

function positiveInteger(value: string, label: string): number {
  if (!/^[1-9]\d*$/.test(value)) throw new Error(`${label} is invalid.`);
  return Number(value);
}

function validTimestamp(value: unknown, label: string): string {
  const timestamp = requiredString(value, label);
  if (!Number.isFinite(Date.parse(timestamp))) throw new Error(`${label} is invalid.`);
  return timestamp;
}
