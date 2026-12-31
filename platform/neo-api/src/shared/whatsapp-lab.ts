import { constants, createCipheriv, createDecipheriv, createHash, createHmac, createPrivateKey, createPublicKey, generateKeyPairSync, publicEncrypt, randomBytes, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { closeSync, existsSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import { createProduct, createProductVariant } from "../commerce/catalog";
import { neoBrand } from "./brand";
import { createAddress, createMerchant, createStore, createUser } from "../commerce/commerce";
import { openDatabase, runMigrations, type AppDatabase } from "./db";
import { whatsappRouteDirectoryFromEnv } from "./whatsapp-routing";
import type { OwnerSessionComposition } from "../entry/owner-publication";
import { parseNigerianPriceConstraint } from "../commerce/commerce-language";
import { createAppServer } from "../entry/dev-server";
import type { RuntimeEnv } from "./env";
import { mockPaymentProvider, type PaymentProvider } from "./payments";
import { AmbiguousProviderError, ProviderResponseError, queueSnapshot, TransientProviderError } from "./durable-queue";
import { mockLogisticsProvider, type LogisticsProvider } from "./shipments";
import { createUploadStorageFromEnv } from "./uploads";
import { homesPhotoResponse } from "../homes/homes-photos";
import { homesNativeMediaAllowed } from "../homes/homes-native-media";
import { createMetaWhatsAppProvider } from "./whatsapp-provider";
import { type ConversationPlanner } from "./commerce-conversation-contracts";
import { type WhatsAppOutboundMessage, type WhatsAppProvider } from "./whatsapp-contracts";

export const WHATSAPP_LAB_SCHEMA_VERSION = "neo-whatsapp-lab-v1" as const;
export const DEFAULT_LAB_DATABASE_URL = "postgresql://neo:neo@127.0.0.1:5432/neo_lab";
export const DEFAULT_LAB_APP_PORT = 3190;
export const DEFAULT_LAB_PORT = 3191;
export const LAB_SUPPORTED_FLOW_COMPONENTS = new Set([
  "SingleColumnLayout",
  "If",
  "TextHeading",
  "TextSubheading",
  "TextBody",
  "TextCaption",
  "TextInput",
  "TextArea",
  "Dropdown",
  "CheckboxGroup",
  "RadioButtonsGroup",
  "Image",
  "Footer",
]);

const LAB_COMMERCE_ROUTE = {
  routeId: "commerce-primary",
  businessAccountId: "neo-lab-waba",
  phoneNumberId: "neo-lab-phone-number",
  displayPhoneNumber: "+2348090000100",
  tenantId: "neo",
  domain: "commerce",
  environment: "test",
  eventContractVersion: "neo-commerce-provider-events-v1",
  turnContractVersion: "neo-commerce-whatsapp-turn-v1",
  credentialProfileId: "commerce-meta-lab",
  credentialVersion: "commerce-meta-lab-v1",
  featureProfileId: "commerce-whatsapp-lab",
  templateProfileId: "commerce-templates-lab",
  flowProfileId: "commerce-flows-lab",
  evidenceProfileId: "commerce-release-lab",
  enabled: true,
} as const;

const LAB_HOMES_ROUTE = {
  routeId: "homes-primary",
  businessAccountId: "neo-lab-homes-waba",
  phoneNumberId: "neo-lab-homes-phone-number",
  displayPhoneNumber: "+2348090000110",
  tenantId: "neo-homes",
  domain: "homes",
  environment: "test",
  eventContractVersion: "neo-homes-provider-events-v1",
  turnContractVersion: "neo-homes-whatsapp-turn-v1",
  credentialProfileId: "homes-meta-lab",
  credentialVersion: "homes-meta-lab-v1",
  featureProfileId: "homes-whatsapp-lab",
  templateProfileId: "homes-templates-lab",
  flowProfileId: "homes-flows-lab",
  evidenceProfileId: "homes-release-lab",
  enabled: true,
} as const;

const LAB_PARTICIPANTS = [
  { phoneNumber: "+2348090000102", name: "Neo Lab Buyer", label: "Buyer", domain: "commerce", placeholder: "Try: I need black loafers size 42" },
  { phoneNumber: "+2348090000101", name: "Neo Lab Seller", label: "Seller", domain: "commerce", placeholder: "Try: View orders" },
  { phoneNumber: "+2348090000111", name: "Neo Homes Mover", label: "Homes mover", domain: "homes", placeholder: "Try: I’m moving out" },
  { phoneNumber: "+2348090000112", name: "Neo Homes Seeker", label: "Homes seeker", domain: "homes", placeholder: "Try: i need a place" },
  { phoneNumber: "+2348090000113", name: "Neo Homes Seeker B", label: "Homes seeker B", domain: "homes", placeholder: "Try: looking for a two-bedroom flat" },
] as const;

const LAB_HOMES_PHONE_NUMBERS = LAB_PARTICIPANTS.filter((participant) => participant.domain === "homes").map((participant) => participant.phoneNumber);
const LAB_PRODUCT_IMAGE = readFileSync(new URL("../../assets/seed/catalogue/category-08/product-04.webp", import.meta.url));
const LAB_ROOM_IMAGE = readFileSync(new URL("../../assets/lab/sample-room.jpg", import.meta.url));
const LAB_MP4 = readFileSync(new URL("../../assets/lab/video-codec-fixture.mp4", import.meta.url));
const LAB_BRAND_ASSETS = new Map<string, { body: Buffer; contentType: string }>([
  ["/assets/fonts/geist/Geist-Variable.woff2", { body: readFileSync(new URL("../../assets/fonts/geist/Geist-Variable.woff2", import.meta.url)), contentType: "font/woff2" }],
  ["/assets/fonts/geist/GeistMono-Variable.woff2", { body: readFileSync(new URL("../../assets/fonts/geist/GeistMono-Variable.woff2", import.meta.url)), contentType: "font/woff2" }],
  ["/assets/web/neo-web-system.css", { body: readFileSync(new URL("../../assets/web/neo-web-system.css", import.meta.url)), contentType: "text/css; charset=utf-8" }],
  ["/assets/brand/neo/neo-mark.png", { body: readFileSync(new URL("../../assets/brand/neo/neo-mark.png", import.meta.url)), contentType: "image/png" }],
  ["/assets/brand/commerce/neo-commerce-mark.png", { body: readFileSync(new URL("../../assets/brand/commerce/neo-commerce-mark.png", import.meta.url)), contentType: "image/png" }],
  ["/assets/brand/homes/neo-homes-mark.png", { body: readFileSync(new URL("../../assets/brand/homes/neo-homes-mark.png", import.meta.url)), contentType: "image/png" }],
  ["/assets/lab/sample-product.webp", { body: LAB_PRODUCT_IMAGE, contentType: "image/webp" }],
  ["/assets/lab/sample-room.jpg", { body: LAB_ROOM_IMAGE, contentType: "image/jpeg" }],
  ["/assets/lab/video-codec-fixture.mp4", { body: LAB_MP4, contentType: "video/mp4" }],
]);

type JsonRecord = Record<string, unknown>;
type LabScenario = "commerce" | "homes";
type LabFailure = "none" | "provider_timeout" | "ambiguous_provider_result" | "queue_retry" | "dead_lettered_command" | "delivery_unavailable";

type LabOutbound = {
  id: string;
  sentAt: string;
  message: WhatsAppOutboundMessage;
  deliveredMedia?: { body: Buffer; contentType: string };
};

type LabInbound = {
  id: string;
  sentAt: string;
  fromPhoneNumber: string;
  kind: "text" | "interactive" | "flow" | "location" | "image" | "video";
  rawPayload: JsonRecord;
  displayBody: string;
  mediaPreviewUrl?: string;
  inboxEventId?: string;
};

type LabFlowExchange = {
  id: string;
  sentAt: string;
  action: string;
  requestScreen?: string;
  responseScreen?: string;
  request: JsonRecord;
  response: JsonRecord;
  status: number;
};

type ActiveFlow = {
  id: string;
  ownerPhoneNumber: string;
  token: string;
  asset: FlowAsset;
  response: FlowEndpointResponse;
};

type FlowAsset = { version?: string; screens?: Array<{ id?: string; data?: JsonRecord; layout?: JsonRecord }> };
type FlowEndpointResponse = { screen?: string; data: JsonRecord };

export type WhatsAppLab = {
  schemaVersion: typeof WHATSAPP_LAB_SCHEMA_VERSION;
  appUrl: string;
  url: string;
  db: AppDatabase;
  reset(): Promise<void>;
  close(): Promise<void>;
};

export async function startWhatsAppLab(options: {
  databaseUrl?: string;
  appPort?: number;
  port?: number;
  reset?: boolean;
  ownerSession?: Omit<OwnerSessionComposition, "routes">;
} = {}): Promise<WhatsAppLab> {
  const databaseUrl = options.databaseUrl ?? process.env.NEO_LAB_DATABASE_URL ?? DEFAULT_LAB_DATABASE_URL;
  const appPort = options.appPort ?? Number(process.env.NEO_LAB_APP_PORT ?? DEFAULT_LAB_APP_PORT);
  const port = options.port ?? Number(process.env.NEO_LAB_PORT ?? DEFAULT_LAB_PORT);
  assertLabDatabaseUrl(databaseUrl);
  await assertPortAvailable(appPort);
  await assertPortAvailable(port);
  const releaseLease = acquireLabDatabaseLease(databaseUrl);
  let db: AppDatabase | undefined;
  let app: Server | undefined;
  let ui: Server | undefined;
  let resetting = false;
  let runtimeWorkerRunning = false;
  try {
    await ensureLabDatabase(databaseUrl);
    db = openDatabase(databaseUrl);
    const flowKeyPair = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const env = labEnvironment(databaseUrl, appPort, flowKeyPair.privateKey.export({ type: "pkcs8", format: "pem" }).toString());
    const capture = createCapture(env, db);
    const reset = async () => {
      resetting = true;
      try {
        await waitForLabWorkerIdle(() => runtimeWorkerRunning);
        await db!.withAdvisoryLock(`whatsapp-lab-reset:${databaseUrl}`, async () => {
          await resetLabDatabase(db!, databaseUrl);
          await seedLabWorld(db!);
          capture.reset();
        });
      } finally {
        resetting = false;
      }
    };
    if (options.reset !== false) await reset();
    app = createAppServer({
      db,
      env,
      whatsappProvider: capture.whatsappProvider,
      paymentProvider: capture.paymentProvider,
      logisticsProvider: capture.logisticsProvider,
      conversationPlanner: labConversationPlanner,
      savedRequestsEnabled: true,
      ownerSession: options.ownerSession && {
        ...options.ownerSession, routes: [...whatsappRouteDirectoryFromEnv(env)!.values()],
      },
      workerEnabled: () => !resetting,
      onWorkerStateChange: (running) => { runtimeWorkerRunning = running; },
    });
    await listen(app, appPort);
    const appUrl = `http://127.0.0.1:${appPort}`;
    const controller = new LabController({ db, env, capture, appUrl, reset });
    ui = createServer(async (request, response) => {
      try {
        await controller.handle(request, response);
      } catch (error) {
        const cause = error instanceof Error && error.cause instanceof Error ? error.cause.message : undefined;
        sendJson(response, 500, { ok: false, error: error instanceof Error ? [error.message, cause].filter(Boolean).join(": ") : "Lab request failed." });
      }
    });
    await listen(ui, port);
    const url = `http://127.0.0.1:${port}`;
    const close = async () => {
      try {
        await closeServer(ui!);
        await closeServer(app!);
        await db!.close();
      } finally {
        releaseLease();
      }
    };
    return { schemaVersion: WHATSAPP_LAB_SCHEMA_VERSION, appUrl, url, db, reset, close };
  } catch (error) {
    if (ui?.listening) await closeServer(ui);
    if (app?.listening) await closeServer(app);
    if (db) await db.close();
    releaseLease();
    throw error;
  }
}

export async function resetWhatsAppLab(databaseUrl = process.env.NEO_LAB_DATABASE_URL ?? DEFAULT_LAB_DATABASE_URL): Promise<void> {
  assertLabDatabaseUrl(databaseUrl);
  const releaseLease = acquireLabDatabaseLease(databaseUrl);
  try {
    await ensureLabDatabase(databaseUrl);
    const db = openDatabase(databaseUrl);
    try {
      await resetLabDatabase(db, databaseUrl);
      await seedLabWorld(db);
    } finally {
      await db.close();
    }
  } finally {
    releaseLease();
  }
}

export function assertLabDatabaseUrl(databaseUrl: string): void {
  const url = new URL(databaseUrl);
  const databaseName = decodeURIComponent(url.pathname).replace(/^\//, "");
  const localHost = ["127.0.0.1", "localhost", "::1"].includes(url.hostname);
  if (!localHost || !/^neo_lab(?:_[a-z0-9_]+)?$/i.test(databaseName)) {
    throw new Error("WhatsApp Lab reset requires a loopback PostgreSQL database named neo_lab or neo_lab_<suffix>.");
  }
}

function acquireLabDatabaseLease(databaseUrl: string): () => void {
  const digest = createHash("sha256").update(databaseUrl).digest("hex").slice(0, 24);
  const path = resolve(tmpdir(), `neo-whatsapp-lab-${digest}.lock`);
  const acquire = (): number => {
    try {
      return openSync(path, "wx");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const pid = Number(readFileSync(path, "utf8").trim());
      if (Number.isInteger(pid) && pid > 0 && processIsRunning(pid)) {
        throw new Error("WhatsApp Lab database is already in use by another local Lab process. Stop it before resetting or starting a second Lab.");
      }
      unlinkSync(path);
      return acquire();
    }
  };
  const descriptor = acquire();
  writeFileSync(descriptor, String(process.pid));
  closeSync(descriptor);
  return () => {
    if (!existsSync(path)) return;
    const pid = Number(readFileSync(path, "utf8").trim());
    if (pid === process.pid) unlinkSync(path);
  };
}

function processIsRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function waitForLabWorkerIdle(isRunning: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (isRunning()) {
    if (Date.now() >= deadline) throw new Error("Lab worker did not become idle before the isolated reset deadline.");
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 5));
  }
}

async function ensureLabDatabase(databaseUrl: string): Promise<void> {
  const target = new URL(databaseUrl);
  const databaseName = decodeURIComponent(target.pathname).replace(/^\//, "");
  const administrativeUrl = new URL(target.toString());
  administrativeUrl.pathname = "/postgres";
  const administrative = openDatabase(administrativeUrl.toString());
  try {
    const existing = await administrative.queryOne<{ exists: boolean }>("SELECT EXISTS(SELECT 1 FROM pg_database WHERE datname = $1) AS exists", [databaseName]);
    if (!existing?.exists) await administrative.execute(`CREATE DATABASE ${quoteDatabaseName(databaseName)}`);
  } finally {
    await administrative.close();
  }
}

async function resetLabDatabase(db: AppDatabase, databaseUrl: string): Promise<void> {
  assertLabDatabaseUrl(databaseUrl);
  await db.execute("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public");
  await runMigrations(db);
}

async function seedLabWorld(db: AppDatabase): Promise<void> {
  const seller = await createUser(db, {
    phoneNumber: "+2348090000101",
    name: "Neo Lab Seller",
    roles: ["merchant_owner"],
  });
  const pickup = await createAddress(db, {
    userId: seller.id,
    recipientName: "Neo Lab Footwear",
    phoneNumber: seller.phoneNumber,
    line1: "12 Admiralty Way",
    city: "Lekki",
    state: "Lagos",
  });
  const merchant = await createMerchant(db, {
    ownerUserId: seller.id,
    businessName: "Neo Lab Footwear",
    category: "fashion",
    whatsappNumber: seller.phoneNumber,
    pickupAddressId: pickup.id,
    verificationStatus: "verified",
    kycLevel: "identity_verified",
    status: "active",
  });
  const store = await createStore(db, { merchantId: merchant.id, name: "Neo Lab Footwear", slug: "neo-lab-footwear", status: "active" });
  await db.execute(
    "UPDATE stores SET name_changed_at = $1, name_changed_by_user_id = $2 WHERE id = $3",
    [new Date().toISOString(), seller.id, store.id],
  );
  const product = await createProduct(db, {
    storeId: store.id,
    title: "Black Leather Loafers",
    category: "fashion",
    description: "Black leather loafers for work and occasions.",
    images: ["https://shop.withneo.app/assets/seed/catalogue/category-03/product-01.webp"],
    basePrice: 4_250_000,
    status: "published",
  });
  await createProductVariant(db, {
    productId: product.id,
    sku: "LAB-LOAFER-BLACK-42",
    name: "Black / 42",
    attributes: { color: "black", size: "42" },
    price: 4_250_000,
    initialStock: 8,
  });
  await createUser(db, { phoneNumber: "+2348090000102", name: "Neo Lab Buyer", roles: ["buyer"] });
}

function quoteDatabaseName(value: string): string {
  if (!/^neo_lab(?:_[a-z0-9_]+)?$/i.test(value)) throw new Error("Unexpected Lab database name.");
  return `"${value}"`;
}

function labEnvironment(databaseUrl: string, appPort: number, privateKey: string): RuntimeEnv {
  return {
    APP_ENV: "test",
    APP_URL: `http://127.0.0.1:${appPort}`,
    API_URL: "https://lab.invalid",
    DATABASE_URL: databaseUrl,
    RUN_LIVE_INTEGRATION_TESTS: false,
    MOCK_WHATSAPP_PROVIDER: true,
    MOCK_PAYMENT_PROVIDER: true,
    MOCK_LOGISTICS_PROVIDER: true,
    MOCK_AI_PROVIDER: true,
    MOCK_IDENTITY_PROVIDER: true,
    MOCK_UPLOAD_PROVIDER: true,
    AUTH_SESSION_SECRET: "neo-whatsapp-lab-session-secret",
    META_APP_SECRET: "neo-whatsapp-lab-meta-secret",
    META_WHATSAPP_BUSINESS_ACCOUNT_ID: LAB_COMMERCE_ROUTE.businessAccountId,
    META_WHATSAPP_PHONE_NUMBER_ID: LAB_COMMERCE_ROUTE.phoneNumberId,
    META_WHATSAPP_DISPLAY_PHONE_NUMBER: LAB_COMMERCE_ROUTE.displayPhoneNumber,
    META_WHATSAPP_BUYER_CHECKOUT_FLOW_ID: "neo-lab-buyer-checkout",
    META_COMMERCE_CATALOG_ID: "neo-lab-catalogue",
    META_WHATSAPP_FLOW_PRIVATE_KEY: privateKey,
    WHATSAPP_BUYER_CHECKOUT_FLOW_ENABLED: true,
    HOMES_ENABLED: true,
    HOMES_SUPPLY_ENABLED: true,
    HOMES_DEMAND_ENABLED: true,
    HOMES_MATCHING_ENABLED: true,
    HOMES_URGENCY_ACCESS_ENABLED: false,
    HOMES_CLOSED_BETA_ENABLED: true,
    HOMES_CLOSED_BETA_PHONE_NUMBERS: LAB_HOMES_PHONE_NUMBERS,
    WHATSAPP_NUMBER_ROUTES: JSON.stringify([LAB_COMMERCE_ROUTE, LAB_HOMES_ROUTE]),
    WHATSAPP_DELIVERY_MODE: "outbox",
    PAYMENT_DELIVERY_MODE: "direct",
    LOGISTICS_DELIVERY_MODE: "direct",
  };
}

function createCapture(env: RuntimeEnv, db: AppDatabase) {
  const storage = createUploadStorageFromEnv(env);
  let capturedBytes = 0;
  const outbound: LabOutbound[] = [];
  const inbound: LabInbound[] = [];
  const flow: LabFlowExchange[] = [];
  const diagnostics: Array<{ at: string; failure: LabFailure; status: "armed" | "consumed" }> = [];
  let armedFailure: LabFailure = "none";
  const consumeFailure = (failure: LabFailure): boolean => {
    if (armedFailure !== failure) return false;
    armedFailure = "none";
    diagnostics.push({ at: new Date().toISOString(), failure, status: "consumed" });
    return true;
  };
  const meta = createMetaWhatsAppProvider({
    appSecret: required(env.META_APP_SECRET, "META_APP_SECRET"),
    accessToken: "lab-capture-only-token",
    phoneNumberId: required(env.META_WHATSAPP_PHONE_NUMBER_ID, "META_WHATSAPP_PHONE_NUMBER_ID"),
  });
  const whatsappProvider: WhatsAppProvider = {
    // Keep Meta's production provider identity so channel-route resolution,
    // signature verification, parsing and worker policy take the normal path.
    // Only delivery is replaced by the capture-only transport below.
    name: "meta",
    verifyWebhookSignature: meta.verifyWebhookSignature,
    parseInboundWebhook: meta.parseInboundWebhook,
    parseInboundWebhookBatch: meta.parseInboundWebhookBatch,
    async sendMessage(message) {
      if (consumeFailure("provider_timeout")) throw new TransientProviderError("Lab injected provider timeout.");
      if (consumeFailure("queue_retry")) throw new TransientProviderError("Lab injected queue retry.");
      if (consumeFailure("ambiguous_provider_result")) {
        throw new AmbiguousProviderError("Lab injected ambiguous provider result.", `lab-ambiguous-${randomUUID()}`, { captured: false });
      }
      if (consumeFailure("dead_lettered_command")) {
        throw new ProviderResponseError("Lab injected definitive provider rejection.", { captured: false, reason: "lab_dead_letter" }, 400);
      }
      let deliveredMedia: LabOutbound["deliveredMedia"];
      if (message.channelAddress?.routeId === LAB_HOMES_ROUTE.routeId && (message.messageType === "image" || message.messageType === "video")) {
        const url = message.mediaUrl ? new URL(message.mediaUrl) : undefined;
        const kind = message.messageType === "video" ? "videos" : "photos";
        if (!url || url.origin !== new URL(env.APP_URL).origin || url.username || url.password
          || !new RegExp(`^/homes/${kind}/[a-f0-9-]{36}$`).test(url.pathname)
          || !await homesNativeMediaAllowed(db, url, required(env.AUTH_SESSION_SECRET, "AUTH_SESSION_SECRET"), message.toPhoneNumber, message.channelAddress.routeId)) {
          throw new ProviderResponseError("Lab rejected unauthorized Homes media.", { captured: false }, 400);
        }
        const media = await homesPhotoResponse(db, env, url, storage);
        const stillAllowed = await homesNativeMediaAllowed(db, url, required(env.AUTH_SESSION_SECRET, "AUTH_SESSION_SECRET"), message.toPhoneNumber, message.channelAddress.routeId);
        const validType = message.messageType === "video" ? media.contentType === "video/mp4" : ["image/jpeg", "image/png"].includes(media.contentType);
        if (media.status !== 200 || !validType || !Buffer.isBuffer(media.body) || !media.body.length
          || media.body.length > 16_000_000 || capturedBytes + media.body.length > 128_000_000 || !stillAllowed) {
          throw new ProviderResponseError("Lab could not retain delivered Homes media. Reset the lab if its capture limit is full.", { captured: false }, 400);
        }
        // Retain already-delivered bytes until reset/restart, just as a chat keeps a received attachment.
        deliveredMedia = { body: media.body, contentType: media.contentType };
        capturedBytes += media.body.length;
      }
      outbound.push({ id: randomUUID(), sentAt: new Date().toISOString(), message: structuredClone(message), ...(deliveredMedia ? { deliveredMedia } : {}) });
      return { providerMessageId: `lab_wamid_${randomUUID()}`, rawPayload: { provider: "lab", captured: true } };
    },
    async downloadMedia(media) {
      return media.kind === "video"
        ? { data: LAB_MP4, contentType: "video/mp4", fileName: "Synthetic codec fixture, no property footage.mp4" }
        : media.id.startsWith("lab-homes-image-")
          ? { data: LAB_ROOM_IMAGE, contentType: "image/jpeg", fileName: "CC0 sample room, synthetic property.jpg" }
          : { data: LAB_PRODUCT_IMAGE, contentType: "image/webp", fileName: "lab-product.webp" };
    },
    uploadMedia(file) {
      return {
        mediaId: `lab_media_${createHash("sha256").update(file.data).digest("hex").slice(0, 24)}`,
        rawPayload: { provider: "lab", captured: true, contentType: file.contentType, fileName: file.fileName, byteSize: file.data.byteLength },
      };
    },
  };
  const paymentProvider: PaymentProvider = {
    ...mockPaymentProvider,
    name: "paystack",
    parseWebhook(payload) {
      const rawBody = record(payload)?.rawBody;
      if (typeof rawBody !== "string") throw new Error("Lab payment callback body is required.");
      const parsed = JSON.parse(rawBody) as Record<string, unknown>;
      const base = mockPaymentProvider.parseWebhook(parsed);
      return {
        ...base,
        ...(typeof parsed.providerTransactionId === "string" ? { providerTransactionId: parsed.providerTransactionId } : {}),
        ...(typeof parsed.orderId === "string" ? { orderId: parsed.orderId } : {}),
        ...(typeof parsed.orderNumber === "string" ? { orderNumber: parsed.orderNumber } : {}),
        ...(typeof parsed.amount === "number" ? { amount: parsed.amount } : {}),
        ...(parsed.currency === "NGN" ? { currency: "NGN" as const } : {}),
      };
    },
  };
  const logisticsProvider: LogisticsProvider = {
    ...mockLogisticsProvider,
    quoteShipment(request) {
      if (consumeFailure("delivery_unavailable")) {
        throw new Error("Lab injected unavailable delivery quote. The cart remains available for another address or retry.");
      }
      return mockLogisticsProvider.quoteShipment(request);
    },
  };
  return {
    outbound,
    inbound,
    flow,
    whatsappProvider,
    paymentProvider,
    logisticsProvider,
    injectFailure(failure: LabFailure) {
      armedFailure = failure;
      if (failure !== "none") diagnostics.push({ at: new Date().toISOString(), failure, status: "armed" });
    },
    diagnosticSnapshot() {
      return { armedFailure, failures: diagnostics };
    },
    reset() {
      outbound.splice(0);
      capturedBytes = 0;
      inbound.splice(0);
      flow.splice(0);
      diagnostics.splice(0);
      armedFailure = "none";
    },
  };
}

// This is intentionally a small deterministic replacement for the external
// planner, not a Lab-only conversation engine. The app still owns every
// message, decision, state transition, confirmation and provider boundary.
const labConversationPlanner: ConversationPlanner = {
  name: "neo-whatsapp-lab",
  model: "deterministic-local",
  promptVersion: "neo-whatsapp-lab-v1",
  schemaVersion: "neo-whatsapp-conversation-plan-v4",
  plan(input) {
    const body = (input.body ?? "").toLowerCase();
    const buyerTracking = (/\b(?:track|where\s+is|view)\b[\s\S]*\b(?:order|delivery|package)\b|\bNEO-\d{8}-[A-Z0-9]+\b/i.test(input.body ?? ""))
      && input.session?.roleContext !== "seller";
    const sellerOrders = /\borders?\b/.test(body) || input.session?.currentIntent === "seller_orders";
    const sellerProduct = /\b(?:add|create|list|sell)\b[\s\S]*\b(?:product|item)\b/.test(body)
      || (!sellerOrders && input.session?.currentIntent === "product_creation");
    const seller = !buyerTracking && (
      /\b(sell|seller|orders?|earnings|payout|catalogue)\b/.test(body)
      || sellerProduct
      || input.session?.roleContext === "seller"
    );
    const price = parseNigerianPriceConstraint(body);
    const pricedProduct = price && price.start > 0 && price.end === body.length
      && /[a-z]/.test(body.slice(0, price.start))
      && !/\b(?:pay|paid|payment|transfer|sent|receipt|rent|apartment|flat|house|bedroom|bed|order)\b/.test(body);
    const buyerDiscovery = pricedProduct || /\b(need|want|find|show|black|loafers|shoe|fashion|buy)\b/.test(body)
      || input.session?.currentIntent === "buyer_discovery";
    const productQuery = buyerDiscovery ? labBuyerProductQuery(input.body) : undefined;
    return {
      intent: buyerTracking ? "order_tracking" : seller ? (sellerProduct ? "product_creation" : sellerOrders ? "seller_orders" : "seller_registration") : buyerDiscovery ? "buyer_discovery" : "unknown",
      roleContext: buyerTracking ? "buyer" : seller ? "seller" : buyerDiscovery ? "buyer" : input.session?.roleContext ?? "unknown",
      confidence: 1,
      replyMode: "text",
      action: "none",
      selectionIndex: 0,
      needsClarification: false,
      clarificationQuestion: "",
      language: "en-NG",
      reason: "Lab deterministic fixture planner; the production runtime remains the executor.",
      ...(productQuery ? { extractedEntities: { productQuery } } : {}),
    };
  },
};

function labBuyerProductQuery(value: string | undefined): string | undefined {
  const words = (value ?? "")
    .replace(/[^a-z0-9₦#-]+/gi, " ")
    .trim()
    .split(/\s+/)
    .filter((word) => !new Set([
      "abeg", "please", "pls", "sharp", "now", "i", "me", "my", "need", "want", "buy", "get", "show", "find",
      "where", "this", "the", "am", "make", "you", "help", "something",
    ]).has(word.toLowerCase()));
  const query = words.join(" ").trim();
  return query || undefined;
}

class LabController {
  private readonly activeFlows = new Map<string, ActiveFlow>();
  private readonly inboundTimestamps = new Map<string, string>();
  private nextInboundTimestamp = Math.floor(Date.now() / 1_000);
  private scenario: LabScenario = "commerce";

  constructor(private readonly input: {
    db: AppDatabase;
    env: RuntimeEnv;
    appUrl: string;
    capture: ReturnType<typeof createCapture>;
    reset: () => Promise<void>;
  }) {}

  async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", "http://localhost");
    const brandAsset = LAB_BRAND_ASSETS.get(url.pathname);
    if (request.method === "GET" && brandAsset) {
      sendAsset(response, brandAsset);
      return;
    }
    if (request.method === "GET" && url.pathname.startsWith("/api/captured-media/")) {
      const media = this.input.capture.outbound.find(message => `/api/captured-media/${message.id}` === url.pathname)?.deliveredMedia;
      if (!media) { sendJson(response, 404, { ok: false }); return; }
      response.writeHead(200, { "content-type": media.contentType, "cache-control": "private, no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff" });
      response.end(media.body);
      return;
    }
    if (request.method === "GET" && url.pathname === "/") {
      sendHtml(response, 200, renderLabPage(this.input.appUrl));
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/snapshot") {
      sendJson(response, 200, await this.snapshot());
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/conversations") {
      sendJson(response, 200, {
        messages: this.input.capture.inbound.map(({ id, sentAt, fromPhoneNumber, kind, displayBody, mediaPreviewUrl }) => ({
          id,
          sentAt,
          fromPhoneNumber,
          kind,
          displayBody,
          ...(mediaPreviewUrl ? { mediaPreviewUrl } : {}),
        })),
      });
      return;
    }
    const body = request.method === "POST" ? await requestJson(request) : undefined;
    if (request.method === "POST" && url.pathname === "/api/scenario") {
      const scenario = body?.scenario;
      if (scenario !== "commerce" && scenario !== "homes") throw new Error("scenario must be commerce or homes.");
      this.scenario = scenario;
      sendJson(response, 200, { ok: true, scenario: this.scenario });
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/reset") {
      await this.input.reset();
      this.activeFlows.clear();
      this.inboundTimestamps.clear();
      this.nextInboundTimestamp = Math.floor(Date.now() / 1_000);
      this.scenario = "commerce";
      sendJson(response, 200, { ok: true, scenario: this.scenario });
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/failures") {
      const failure = body?.failure;
      if (failure !== "none" && failure !== "provider_timeout" && failure !== "ambiguous_provider_result" && failure !== "queue_retry" && failure !== "dead_lettered_command" && failure !== "delivery_unavailable") {
        throw new Error("failure is not a supported deterministic Lab diagnostic.");
      }
      this.input.capture.injectFailure(failure);
      sendJson(response, 200, { ok: true, failure });
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/messages") {
      const phoneNumber = requiredString(body?.phoneNumber, "phoneNumber");
      const text = requiredString(body?.text, "text");
      const requestedEventId = typeof body?.eventId === "string" && body.eventId.trim() ? body.eventId.trim() : undefined;
      sendJson(response, 200, await this.postInbound(phoneNumber, { type: "text", text: { body: text } }, "text", requestedEventId));
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/locations") {
      const phoneNumber = requiredString(body?.phoneNumber, "phoneNumber");
      const latitude = requiredCoordinate(body?.latitude, "latitude", -90, 90);
      const longitude = requiredCoordinate(body?.longitude, "longitude", -180, 180);
      const name = typeof body?.name === "string" && body.name.trim() ? body.name.trim() : "Shared location";
      sendJson(response, 200, await this.postInbound(phoneNumber, {
        type: "location",
        location: { latitude, longitude, name },
      }, "location"));
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/media") {
      const phoneNumber = requiredString(body?.phoneNumber, "phoneNumber");
      const mediaType = body?.mediaType;
      if (mediaType !== "image" && mediaType !== "video") throw new Error("mediaType must be image or video.");
      const homesMedia = LAB_PARTICIPANTS.some(participant => participant.phoneNumber === phoneNumber && participant.domain === "homes");
      const caption = typeof body?.caption === "string" && body.caption.trim() ? body.caption.trim() : mediaType === "video" ? "walkthrough" : "interior";
      sendJson(response, 200, await this.postInbound(phoneNumber, {
        type: mediaType,
        [mediaType]: {
          id: `lab-${homesMedia ? "homes-" : ""}${mediaType}-${randomUUID()}`,
          mime_type: mediaType === "video" ? "video/mp4" : homesMedia ? "image/jpeg" : "image/webp",
          caption,
        },
      }, mediaType));
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/interactions") {
      const outbound = this.outbound(requiredString(body?.outboundId, "outboundId"));
      const actionId = requiredString(body?.actionId, "actionId");
      const interactive = outbound.message.interactive;
      if (!interactive || (interactive.type !== "button" && interactive.type !== "list")) {
        throw new Error("The selected outbound message does not accept an interactive reply.");
      }
      const choice = interactive.type === "list"
        ? interactive.sections.flatMap(section => section.rows).find(row => row.id === actionId)
        : interactive.buttons.find(button => button.id === actionId);
      if (!choice) throw new Error("The selected reply is not in this message.");
      const reply = interactive.type === "list"
        ? { type: "list_reply", list_reply: { id: actionId, title: choice.title } }
        : { type: "button_reply", button_reply: { id: actionId, title: choice.title } };
      sendJson(response, 200, await this.postInbound(outbound.message.toPhoneNumber, {
        type: "interactive",
        interactive: reply,
      }, "interactive"));
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/products") {
      const outbound = this.outbound(requiredString(body?.outboundId, "outboundId"));
      const catalogId = requiredString(body?.catalogId, "catalogId");
      const retailerId = requiredString(body?.retailerId, "retailerId");
      sendJson(response, 200, await this.postInbound(outbound.message.toPhoneNumber, {
        type: "text",
        text: { body: "I want this product" },
        context: { referred_product: { catalog_id: catalogId, product_retailer_id: retailerId } },
      }, "interactive"));
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/flows/open") {
      const outbound = this.outbound(requiredString(body?.outboundId, "outboundId"));
      const interactive = outbound.message.interactive;
      if (interactive?.type !== "flow") throw new Error("The selected outbound message is not a WhatsApp Flow launch.");
      const responsePayload = await this.exchange(interactive.flowToken, { version: "3.0", action: "INIT", data: {} });
      const active = { id: randomUUID(), ownerPhoneNumber: outbound.message.toPhoneNumber, token: interactive.flowToken, asset: await readBuyerCheckoutAsset(), response: responsePayload.response };
      this.activeFlows.set(active.id, active);
      sendJson(response, 200, { ok: true, flowId: active.id, asset: active.asset, response: responsePayload.response });
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/flows/exchange") {
      const active = this.activeFlow(requiredString(body?.flowId, "flowId"));
      const action = requiredString(body?.action, "action");
      const data = record(body?.data);
      const result = await this.exchange(active.token, {
        version: "3.0",
        action,
        ...(active.response.screen ? { screen: active.response.screen } : {}),
        data,
      });
      active.response = result.response;
      sendJson(response, 200, { ok: true, response: result.response });
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/flows/complete") {
      const active = this.activeFlow(requiredString(body?.flowId, "flowId"));
      const completion = flowCompletion(active.response.data, active.token);
      this.activeFlows.delete(active.id);
      sendJson(response, 200, await this.postInbound(active.ownerPhoneNumber, {
        type: "interactive",
        interactive: { type: "nfm_reply", nfm_reply: { response_json: JSON.stringify(completion) } },
      }, "flow"));
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/payments/confirm") {
      const payment = await waitForPendingLabPayment(this.input.db);
      if (!payment) throw new Error("No pending Lab payment exists to confirm.");
      const order = await this.input.db.queryOne<{ order_number: string }>("SELECT order_number FROM orders WHERE id = $1", [payment.order_id]);
      if (!order) throw new Error("Lab payment has no order.");
      const rawBody = JSON.stringify({
        event: "charge.success",
        eventId: `lab-payment-${randomUUID()}`,
        providerReference: payment.provider_reference,
        providerTransactionId: `lab-payment-transaction-${randomUUID()}`,
        orderId: payment.order_id,
        orderNumber: order.order_number,
        amount: payment.amount,
        currency: payment.currency,
        status: "confirmed",
        confirmedAt: new Date().toISOString(),
      });
      const result = await this.postApp("/webhooks/paystack", rawBody, {});
      const payload = await jsonBody(result);
      if (typeof payload.inboxEventId === "string") await waitForInbox(this.input.db, payload.inboxEventId);
      await waitForCapturedOutbound(this.input.capture, (message) => message.message.toPhoneNumber === "+2348090000101"
        && /payment confirmed|prepare the order/i.test(message.message.body ?? ""));
      sendJson(response, result.status, { ok: result.ok, payload });
      return;
    }
    sendJson(response, 404, { ok: false, error: "Not found." });
  }

  private async postInbound(phoneNumber: string, message: JsonRecord, kind: LabInbound["kind"], eventId = `lab-${kind}-${randomUUID()}`): Promise<JsonRecord> {
    // Meta timestamps are only second-granular. Preserve the original value for
    // an exact duplicate, but make distinct Lab messages strictly ordered so
    // the production late-event guard cannot mistake a rapid normal journey
    // for a stale replay.
    const occurredAt = this.inboundTimestamps.get(eventId) ?? String(++this.nextInboundTimestamp);
    this.inboundTimestamps.set(eventId, occurredAt);
    const rawPayload = metaWebhook(this.input.env, phoneNumber, eventId, message, occurredAt);
    const rawBody = JSON.stringify(rawPayload);
    const response = await this.postApp("/webhooks/whatsapp", rawBody, {});
    const payload = await jsonBody(response);
    const inboxEventId = typeof payload.inboxEventId === "string" ? payload.inboxEventId : undefined;
    const displayBody = kind === "text"
      ? String(record(message.text)?.body ?? "")
      : kind === "location"
        ? String(record(message.location)?.name ?? "Shared location")
        : kind === "image" || kind === "video"
          ? String(record(message[kind])?.caption ?? (kind === "image" ? "Photo" : "Video"))
          : kind === "flow" ? "Flow submitted" : String(record(record(message.interactive)?.list_reply)?.title ?? record(record(message.interactive)?.button_reply)?.title ?? "Interactive reply");
    this.input.capture.inbound.push({
      id: eventId,
      sentAt: new Date().toISOString(),
      fromPhoneNumber: phoneNumber,
      kind,
      rawPayload: redact(rawPayload),
      displayBody,
      ...(kind === "image" ? { mediaPreviewUrl: LAB_PARTICIPANTS.find(participant => participant.phoneNumber === phoneNumber)?.domain === "homes" ? "/assets/lab/sample-room.jpg" : "/assets/lab/sample-product.webp" } : kind === "video" ? { mediaPreviewUrl: "/assets/lab/video-codec-fixture.mp4" } : {}),
      ...(inboxEventId ? { inboxEventId } : {}),
    });
    if (inboxEventId) {
      await waitForInbox(this.input.db, inboxEventId);
      await waitForSourceOutbox(this.input.db, inboxEventId);
    }
    return { ok: response.ok, status: response.status, payload };
  }

  private async exchange(token: string, request: JsonRecord): Promise<{ response: FlowEndpointResponse }> {
    const privateKey = createPrivateKey(required(this.input.env.META_WHATSAPP_FLOW_PRIVATE_KEY, "META_WHATSAPP_FLOW_PRIVATE_KEY"));
    const publicKey = createPublicKey(privateKey.export({ type: "pkcs8", format: "pem" }));
    const aesKey = randomBytes(16);
    const initialVector = randomBytes(12);
    const cipher = createCipheriv("aes-128-gcm", aesKey, initialVector);
    const encrypted = Buffer.concat([cipher.update(JSON.stringify({ ...request, flow_token: token }), "utf8"), cipher.final(), cipher.getAuthTag()]);
    const rawBody = JSON.stringify({
      encrypted_aes_key: publicEncrypt({ key: publicKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, aesKey).toString("base64"),
      encrypted_flow_data: encrypted.toString("base64"),
      initial_vector: initialVector.toString("base64"),
    });
    const response = await this.postApp("/webhooks/whatsapp/flows", rawBody, {});
    const responseBody = await response.text();
    const responseVector = Buffer.from(initialVector.map((byte) => byte ^ 0xff));
    const decryptResponse = (): FlowEndpointResponse => {
      const encryptedResponse = Buffer.from(responseBody, "base64");
      if (encryptedResponse.length < 17) throw new Error("Flow response is not an encrypted payload.");
      const decipher = createDecipheriv("aes-128-gcm", aesKey, responseVector);
      decipher.setAuthTag(encryptedResponse.subarray(-16));
      return JSON.parse(Buffer.concat([decipher.update(encryptedResponse.subarray(0, -16)), decipher.final()]).toString("utf8")) as FlowEndpointResponse;
    };
    if (!response.ok) {
      let reason = "No safe error detail was returned.";
      try {
        const decoded = decryptResponse() as FlowEndpointResponse & { error_msg?: unknown };
        if (typeof decoded.error_msg === "string" && decoded.error_msg.trim()) reason = decoded.error_msg;
      } catch {
        try {
          const parsed = JSON.parse(responseBody) as { error?: unknown };
          if (typeof parsed.error === "string" && parsed.error.trim()) reason = parsed.error;
        } catch {
          // The real endpoint is allowed to return an empty body on cryptographic failure.
        }
      }
      throw new Error(`Neo Flow endpoint rejected request (HTTP ${response.status}): ${reason}`);
    }
    const decoded = decryptResponse();
    const asset = await readBuyerCheckoutAsset();
    validateFlowResponse(asset, decoded);
    this.input.capture.flow.push({
      id: randomUUID(), sentAt: new Date().toISOString(), action: requiredString(request.action, "Flow action"),
      ...(typeof request.screen === "string" ? { requestScreen: request.screen } : {}),
      ...(decoded.screen ? { responseScreen: decoded.screen } : {}), status: response.status,
      request: redact({ ...request, flow_token: token }), response: redact(decoded),
    });
    return { response: decoded };
  }

  private async postApp(path: string, rawBody: string, headers: Record<string, string>): Promise<Response> {
    return await fetch(new URL(path, this.input.appUrl), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": `sha256=${createHmac("sha256", required(this.input.env.META_APP_SECRET, "META_APP_SECRET")).update(rawBody).digest("hex")}`,
        ...headers,
      },
      body: rawBody,
      signal: AbortSignal.timeout(15_000),
    });
  }

  private outbound(id: string): LabOutbound {
    const outbound = this.input.capture.outbound.find((candidate) => candidate.id === id);
    if (!outbound) throw new Error("The selected Lab message is no longer available. Refresh the Lab and retry.");
    return outbound;
  }

  private activeFlow(id: string): ActiveFlow {
    const flow = this.activeFlows.get(id);
    if (!flow) throw new Error("The Flow session is no longer available. Open checkout again.");
    return flow;
  }

  private async snapshot(): Promise<JsonRecord> {
    const sessions = await this.input.db.query<{ id: string; phone_number: string; role_context: string; current_intent: string; state: string; state_version: number; metadata_json: string | null }>(
      "SELECT id, phone_number, role_context, current_intent, state, state_version, metadata_json FROM chat_sessions ORDER BY last_message_at DESC LIMIT 12",
    );
    const lifecycle = await this.input.db.query<{ trace_id: string; stage: string; outcome: string; code: string; occurred_at: string }>(
      "SELECT trace_id, stage, outcome, code, occurred_at FROM platform_lifecycle_events ORDER BY occurred_at DESC LIMIT 40",
    );
    const audit = await this.input.db.query<{ action: string; entity_type: string; entity_id: string; created_at: string }>(
      "SELECT action, entity_type, entity_id, created_at FROM audit_logs ORDER BY created_at DESC LIMIT 30",
    );
    const orders = await this.input.db.query<{ order_number: string; status: string; total: number; currency: string; created_at: string }>(
      "SELECT order_number, status, total, currency, created_at FROM orders ORDER BY created_at DESC LIMIT 12",
    );
    const payments = await this.input.db.query<{ provider: string; method: string; status: string; amount: number; currency: string; created_at: string }>(
      "SELECT provider, method, status, amount, currency, created_at FROM payments ORDER BY created_at DESC LIMIT 12",
    );
    const catalogueProducts = await this.input.db.query<{ product_retailer_id: string; title: string; images_json: string }>(
      `SELECT COALESCE(mapping.product_retailer_id, variant.sku) AS product_retailer_id, product.title, product.images_json
       FROM product_variants variant
       INNER JOIN products product ON product.id = variant.product_id
       LEFT JOIN meta_catalog_items mapping ON mapping.product_variant_id = variant.id
       WHERE product.status = 'published'
       ORDER BY product.title, mapping.product_retailer_id`,
    );
    const homesListings = await this.input.db.query<{ status: string; apartment_type: string | null; area_label: string | null; rent_period: string | null; availability_date: string | null; version: number; updated_at: string }>(
      "SELECT status, apartment_type, area_label, rent_period, availability_date, version, updated_at FROM homes_listings ORDER BY updated_at DESC LIMIT 12",
    );
    const homesSearches = await this.input.db.query<{ status: string; apartment_type: string | null; area_label: string | null; notification_preference: string | null; version: number; updated_at: string }>(
      "SELECT status, apartment_type, area_label, notification_preference, version, updated_at FROM homes_search_subscriptions ORDER BY updated_at DESC LIMIT 12",
    );
    const homesMatches = await this.input.db.query<{ status: string; count: number }>(
      "SELECT status, COUNT(*)::int AS count FROM homes_matches GROUP BY status ORDER BY status",
    );
    const homesIntroductions = await this.input.db.query<{ status: string; count: number }>(
      "SELECT status, COUNT(*)::int AS count FROM homes_introductions GROUP BY status ORDER BY status",
    );
    return {
      schemaVersion: WHATSAPP_LAB_SCHEMA_VERSION,
      scenario: this.scenario,
      diagnostics: this.input.capture.diagnosticSnapshot(),
      outbound: this.input.capture.outbound.map(publicOutbound),
      inbound: this.input.capture.inbound.map(({ displayBody: _displayBody, mediaPreviewUrl: _mediaPreviewUrl, ...entry }) => redact(entry)),
      flow: this.input.capture.flow.map(redact),
      sessions: redact(sessions.map(({ metadata_json: _metadataJson, ...session }) => session)),
      productDrafts: sessions.flatMap((session) => {
        if (session.current_intent !== "product_creation" || !session.metadata_json) return [];
        const metadata = JSON.parse(session.metadata_json) as { productCreation?: Record<string, unknown> };
        const draft = metadata.productCreation;
        if (!draft) return [];
        const fieldsPresent = ["title", "category", "description", "price", "stock", "imageUrl"]
          .filter((field) => draft[field] !== undefined && draft[field] !== null && draft[field] !== "");
        return [{
          sessionId: session.id,
          step: draft.step,
          fieldsPresent,
          fieldsMissing: ["title", "category", "description", "price", "stock"].filter((field) => !fieldsPresent.includes(field)),
          pendingPhotoReview: Boolean(draft.pendingImageUrl),
          readyForReview: ["title", "category", "description", "price", "stock"].every((field) => fieldsPresent.includes(field)),
        }];
      }),
      lifecycle,
      audit,
      orders: orders.map((order) => ({ ...order, buyerStatus: buyerOrderStatus(order.status) })),
      payments,
      catalogueProducts: catalogueProducts.map((product) => ({
        retailerId: product.product_retailer_id,
        title: product.title,
        imageUrl: labPublicProductImage(product.images_json, this.input.appUrl),
      })),
      homes: { listings: homesListings, searches: homesSearches, matches: homesMatches, introductions: homesIntroductions },
      queues: await queueSnapshot(this.input.db),
    };
  }
}

function labPublicProductImage(imagesJson: string, appUrl: string): string | undefined {
  try {
    const first = (JSON.parse(imagesJson) as unknown[]).find((value): value is string => typeof value === "string" && value.trim().length > 0);
    if (!first) return undefined;
    return /^https:\/\//i.test(first) ? first : new URL(first, appUrl).toString();
  } catch {
    return undefined;
  }
}

function buyerOrderStatus(status: string): string {
  return status === "payment_pending" ? "Awaiting payment" : status.replaceAll("_", " ");
}

function metaWebhook(env: RuntimeEnv, fromPhoneNumber: string, eventId: string, message: JsonRecord, timestamp: string): JsonRecord {
  const participant = LAB_PARTICIPANTS.find((candidate) => candidate.phoneNumber === fromPhoneNumber);
  const route = participant?.domain === "homes" ? LAB_HOMES_ROUTE : LAB_COMMERCE_ROUTE;
  const from = fromPhoneNumber.replace(/\D/g, "");
  return {
    object: "whatsapp_business_account",
    entry: [{
      id: route.businessAccountId,
      changes: [{
        field: "messages",
        value: {
          messaging_product: "whatsapp",
          metadata: { display_phone_number: route.displayPhoneNumber, phone_number_id: route.phoneNumberId },
          contacts: [{ profile: { name: participant?.name ?? "Neo Lab User" }, wa_id: from }],
          messages: [{ from, id: eventId, timestamp, ...message }],
        },
      }],
    }],
  };
}

function publicOutbound(value: LabOutbound): JsonRecord {
  const interactive = value.message.interactive;
  return {
    id: value.id,
    sentAt: value.sentAt,
    toPhoneNumber: value.message.toPhoneNumber,
    messageType: value.message.messageType,
    ...(value.message.body ? { body: value.message.body } : {}),
    ...(value.message.mediaUrl ? { mediaUrl: value.message.mediaUrl } : {}),
    ...(value.deliveredMedia ? { mediaPreviewUrl: `/api/captured-media/${value.id}` } : {}),
    ...(interactive ? { interactive: redactInteractive(interactive) } : {}),
  };
}

function redactInteractive(interactive: NonNullable<WhatsAppOutboundMessage["interactive"]>): JsonRecord {
  if (interactive.type !== "flow") return structuredClone(interactive) as JsonRecord;
  const { flowToken: _flowToken, ...safe } = interactive;
  return { ...safe, flowToken: "[redacted]" };
}

async function readBuyerCheckoutAsset(): Promise<FlowAsset> {
  return JSON.parse(await readFile(resolve(process.cwd(), "assets/whatsapp-flows/buyer-checkout.json"), "utf8")) as FlowAsset;
}

function validateFlowResponse(asset: FlowAsset, response: FlowEndpointResponse): void {
  if (!response.screen) return;
  const screen = asset.screens?.find((candidate) => candidate.id === response.screen);
  if (!screen) throw new Error(`Neo returned unsupported Flow screen ${response.screen}.`);
  const schema = screen.data ?? {};
  for (const [key, value] of Object.entries(response.data)) {
    const declaration = record(schema[key]);
    if (!declaration) throw new Error(`Neo returned undeclared ${response.screen}.${key}.`);
    const expected = declaration.type;
    if (expected === "string" && typeof value !== "string") throw new Error(`${response.screen}.${key} must be a string.`);
    if (expected === "boolean" && typeof value !== "boolean") throw new Error(`${response.screen}.${key} must be a boolean.`);
    if (expected === "array" && !Array.isArray(value)) throw new Error(`${response.screen}.${key} must be an array.`);
    if (expected === "object" && !record(value)) throw new Error(`${response.screen}.${key} must be an object.`);
  }
}

function flowCompletion(data: JsonRecord, token: string): Record<string, string> {
  const completion = Object.fromEntries(Object.entries(data).filter(([key, value]) => !key.endsWith("_summary") && key !== "result_digest" && typeof value === "string")) as Record<string, string>;
  return {
    ...completion,
    flow_token: token,
    flow_type: "buyer_checkout",
    flow_key: "buyer_checkout",
    flow_version: "1",
    screen: "REVIEW",
  };
}

async function waitForInbox(db: AppDatabase, inboxEventId: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const event = await db.queryOne<{ status: string }>("SELECT status FROM inbox_events WHERE id = $1", [inboxEventId]);
    if (event?.status === "completed" || event?.status === "dead_letter") return;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
  }
  throw new Error(`Lab inbox event ${inboxEventId} did not complete within 5 seconds.`);
}

async function waitForSourceOutbox(db: AppDatabase, inboxEventId: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const commands = await db.query<{ status: string }>(
      "SELECT status FROM outbox_commands WHERE idempotency_key LIKE $1 ORDER BY created_at, id",
      [`${inboxEventId}:%`],
    );
    if (commands.length === 0 || commands.every((command) => ["completed", "retry", "dead_letter", "reconciling", "cancelled"].includes(command.status))) return;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
  }
  throw new Error(`Lab response commands for inbox event ${inboxEventId} did not settle within 5 seconds.`);
}

async function waitForPendingLabPayment(db: AppDatabase): Promise<{ provider_reference: string; order_id: string; amount: number; currency: string } | undefined> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const payment = await db.queryOne<{ provider_reference: string; order_id: string; amount: number; currency: string }>(
      "SELECT provider_reference, order_id, amount, currency FROM payments WHERE status = 'pending' AND provider_reference NOT LIKE 'outbox:%' ORDER BY created_at DESC LIMIT 1",
    );
    if (payment) return payment;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
  }
  return undefined;
}

async function waitForCapturedOutbound(
  capture: ReturnType<typeof createCapture>,
  matches: (message: LabOutbound) => boolean,
): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (capture.outbound.some(matches)) return;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
  }
  throw new Error("Lab provider delivery did not complete within 5 seconds.");
}

function renderLabPage(appUrl: string): string {
  const baseBrand = neoBrand("neo");
  const labBrands = {
    commerce: { name: "Neo Commerce Lab", mark: baseBrand.markPath, color: neoBrand("commerce").themeColor, contrast: "#21130e" },
    homes: { name: "Neo Homes Lab", mark: baseBrand.markPath, color: neoBrand("homes").themeColor, contrast: "#082d29" },
  };
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="theme-color" content="${baseBrand.themeColor}">
  <link rel="icon" type="image/png" href="${baseBrand.markPath}">
  <title>Neo Commerce Lab</title>
  <style>
    :root {
      color-scheme: light;
      --canvas: #c9c9c4;
      --paper: #f3efe5;
      --paper-light: #fffdf8;
      --paper-deep: #e8e1d3;
      --ink: #1b1b19;
      --muted: #65645e;
      --line: #d8d1c3;
      --accent: #126b8e;
      --accent-contrast: #fff;
      --commerce: #ef5b24;
      --homes: #10a99a;
      --success: #327b43;
      font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      background: var(--canvas);
      color: var(--ink);
    }
    * { box-sizing: border-box; }
    html { min-width: 320px; background: var(--canvas); }
    body { min-width: 320px; margin: 0; background: var(--canvas); }
    button, input, select, textarea { font: inherit; }
    button, select { cursor: pointer; }
    button:focus-visible, input:focus-visible, select:focus-visible, textarea:focus-visible, a:focus-visible { outline: 3px solid color-mix(in srgb, var(--accent) 45%, white); outline-offset: 3px; }
    button:disabled { cursor: not-allowed; opacity: .48; }
    [hidden], .hidden { display: none !important; }

    .site-frame { width: min(1760px, calc(100% - 28px)); min-height: calc(100vh - 40px); margin: 20px auto; overflow: hidden; border: 1px solid rgba(27,27,25,.1); border-radius: 34px; background: var(--paper); box-shadow: 0 28px 80px rgba(31,32,29,.15); }
    .topbar { display: flex; min-height: 86px; align-items: center; justify-content: space-between; gap: 24px; border-bottom: 1px solid var(--line); padding: 16px clamp(20px, 3vw, 42px); background: rgba(255,253,248,.78); }
    .lab-brand { display: flex; align-items: center; gap: 14px; min-width: 0; }
    .lab-brand img { width: 46px; height: 46px; flex: 0 0 auto; object-fit: contain; filter: drop-shadow(0 1px 1px rgba(27,27,25,.2)); }
    .brand-kicker, .eyebrow, .panel-label, .card-kicker { margin: 0; color: var(--muted); font-size: .68rem; font-weight: 900; letter-spacing: .12em; text-transform: uppercase; }
    .lab-brand h1 { margin: 3px 0 0; font-size: clamp(1.35rem, 2vw, 1.8rem); letter-spacing: -.035em; line-height: 1; }
    .top-actions { display: flex; align-items: center; gap: 12px; }
    .environment-pill { display: inline-flex; align-items: center; gap: 8px; border: 1px solid var(--line); border-radius: 12px; padding: 10px 12px; background: var(--paper-light); color: var(--muted); font-size: .77rem; font-weight: 800; }
    .environment-pill::before { width: 8px; height: 8px; border-radius: 50%; background: var(--success); content: ""; }

    .lab-layout { display: grid; grid-template-columns: minmax(220px, 260px) minmax(480px, 1fr) minmax(320px, 390px); min-height: calc(100vh - 128px); }
    .control-panel { position: sticky; top: 0; align-self: start; min-height: calc(100vh - 128px); border-right: 1px solid var(--line); padding: 28px 24px; background: rgba(255,253,248,.55); }
    .control-group { display: grid; gap: 10px; padding: 0 0 24px; }
    .control-group + .control-group { border-top: 1px solid var(--line); padding-top: 24px; }
    .control-panel label, .debug label, .lab-location label, .lab-media label, .lab-product label, .flow label { display: grid; gap: 7px; color: var(--muted); font-size: .78rem; font-weight: 800; }
    input, select, textarea { width: 100%; min-width: 0; border: 1px solid var(--line); border-radius: 10px; padding: 11px 12px; background: var(--paper-light); color: var(--ink); }
    input::placeholder, textarea::placeholder { color: #8b8981; }
    .button, button { min-height: 42px; border: 1px solid transparent; border-radius: 10px; padding: 10px 13px; background: var(--accent); color: var(--accent-contrast); font-weight: 830; transition: transform .18s ease, filter .18s ease; }
    button:hover { filter: brightness(.96); transform: translateY(-1px); }
    button.secondary { border-color: var(--line); background: var(--paper-light); color: var(--ink); }
    .control-panel button { width: 100%; }
    .status-card { border: 1px solid var(--line); border-radius: 14px; padding: 14px; background: var(--paper-light); }
    .status-card strong { display: flex; align-items: center; gap: 8px; font-size: .82rem; }
    .status-card strong::before { width: 8px; height: 8px; border-radius: 50%; background: var(--success); content: ""; }
    .status { margin: 7px 0 0; color: var(--muted); font-size: .78rem; line-height: 1.45; }
    .context-key { display: grid; gap: 9px; margin: 0; padding: 0; list-style: none; color: var(--muted); font-size: .78rem; }
    .context-key li { display: flex; align-items: center; gap: 9px; }
    .context-key span { width: 18px; height: 3px; border-radius: 999px; background: var(--commerce); }
    .context-key li:last-child span { background: var(--homes); }

    .workspace { min-width: 0; padding: clamp(26px, 3vw, 46px); }
    .intro { display: grid; grid-template-columns: minmax(0, 1fr) minmax(230px, .55fr); gap: 32px; align-items: end; padding-bottom: 30px; }
    .eyebrow { color: var(--accent); }
    .intro h2 { max-width: 720px; margin: 12px 0 0; font-size: clamp(2.9rem, 4.6vw, 5.2rem); font-weight: 830; letter-spacing: -.071em; line-height: .89; }
    .intro p:last-child { max-width: 420px; margin: 0; color: var(--muted); font-size: .92rem; line-height: 1.6; }
    .grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; }
    .grid[data-view="single"] { grid-template-columns: minmax(0, 1fr); }
    .card { min-width: 0; border: 1px solid var(--line); border-radius: 18px; background: var(--paper-light); box-shadow: 0 12px 30px rgba(39,37,32,.055); }
    .conversation-card { --context: var(--commerce); display: flex; min-height: 360px; flex-direction: column; overflow: hidden; border-top: 4px solid var(--context); }
    .conversation-card[data-domain="homes"] { --context: var(--homes); }
    .card-head { display: flex; align-items: center; justify-content: space-between; gap: 14px; padding: 17px 18px 14px; }
    .card-head h3 { margin: 4px 0 0; font-size: 1.18rem; letter-spacing: -.025em; }
    .card-kicker { color: var(--context); }
    .presence { display: inline-flex; align-items: center; gap: 7px; color: var(--muted); font-size: .72rem; font-weight: 750; }
    .presence::before { width: 7px; height: 7px; border-radius: 50%; background: var(--success); content: ""; }
    .messages { display: flex; min-height: 210px; max-height: 430px; flex: 1 1 auto; flex-direction: column; gap: 10px; overflow: auto; border-block: 1px solid var(--line); padding: 16px; background: rgba(232,225,211,.34); scrollbar-color: var(--line) transparent; }
    .grid[data-view="single"] .messages { min-height: 420px; max-height: 58vh; }
    .message { width: fit-content; max-width: 88%; align-self: flex-end; border: 1px solid #cadce5; border-radius: 14px 14px 4px 14px; padding: 11px 12px; background: #eaf3f7; line-height: 1.4; }
    .message.outbound { align-self: flex-start; border-color: #ded8cd; border-radius: 14px 14px 14px 4px; background: var(--paper-light); }
    .message small { display: block; margin-bottom: 5px; color: var(--muted); font-size: .68rem; font-weight: 750; }
    .message button, .flow button { min-height: 35px; margin: 9px 6px 0 0; border-color: color-mix(in srgb, var(--context) 70%, black); background: var(--context); color: #171712; font-size: .78rem; }
    .message.media-replies button { display: block; width: 100%; margin: 0; min-height: 44px; border: 0; border-top: 1px solid var(--line); border-radius: 0; background: transparent; color: #087ea4; font-size: .9rem; }
    .message.media-replies button:first-of-type { margin-top: 10px; }
    .message a { display: inline-flex; margin-top: 8px; color: var(--context); font-weight: 850; }
    .composer { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 8px; padding: 14px 16px 16px; }
    .composer button { background: var(--context); color: #171712; }
    .utility-panel { display: grid; gap: 12px; border-top: 1px solid var(--line); padding: 14px 16px 16px; background: #faf7f0; }
    .utility-title { margin: 0; color: var(--homes); font-size: .68rem; font-weight: 900; letter-spacing: .1em; text-transform: uppercase; }
    .utility-grid { display: grid; grid-template-columns: 1.25fr .75fr; gap: 12px; }
    .lab-location, .lab-media, .lab-product { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; align-items: end; }
    .lab-location label:last-of-type, .lab-location button, .lab-media button, .lab-product label, .lab-product button { grid-column: 1 / -1; }
    .lab-location input, .lab-media input, .lab-media select, .lab-product select { padding: 9px 10px; font-size: .78rem; }
    .lab-location button, .lab-media button, .lab-product button { min-height: 36px; background: var(--homes); color: #082d29; font-size: .76rem; }
    .lab-product button { background: var(--commerce); color: #171712; }

    .debug { position: sticky; top: 0; align-self: start; min-width: 0; min-height: calc(100vh - 128px); border: 0; border-left: 1px solid #32322e; border-radius: 0; padding: 28px 24px; background: #1b1b19; color: #fffdf8; box-shadow: none; }
    .debug-head { display: flex; align-items: end; justify-content: space-between; gap: 14px; }
    .debug h2 { margin: 5px 0 0; font-size: 1.55rem; letter-spacing: -.04em; }
    .debug .panel-label { color: #a8a69e; }
    .debug label { color: #d5d2c9; }
    .debug select { border-color: #4b4a45; background: #292925; color: #fffdf8; }
    .debug .status { color: #aaa89f; }
    .debug pre { max-height: calc(100vh - 310px); margin: 20px 0 0; overflow: auto; border-top: 1px solid #3c3c38; padding: 20px 0 40px; color: #d8f0c5; font: 11px/1.55 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; white-space: pre-wrap; overflow-wrap: anywhere; scrollbar-color: #55554e transparent; }

    .modal { position: fixed; z-index: 20; inset: 0; display: flex; align-items: center; justify-content: center; padding: 18px; background: rgba(27,27,25,.72); }
    .flow { width: min(600px, 100%); max-height: 90vh; overflow: auto; border: 1px solid var(--line); border-radius: 26px; padding: 22px; background: var(--paper); box-shadow: 0 28px 80px rgba(0,0,0,.28); }
    .flow h2 { margin: 18px 0; font-size: 2rem; letter-spacing: -.045em; }
    .flow h3 { margin: 18px 0 0; }
    .flow label { margin-top: 12px; }
    .option { display: flex !important; grid-template-columns: auto 1fr; align-items: center; gap: 8px; margin: 8px 0; }
    .option input { width: auto; }
    .notice { border-radius: 10px; padding: 10px 12px; background: #fff3cd; color: #6b4f00; }
    .image { max-width: 100%; border-radius: 12px; }

    @media (max-width: 1320px) {
      .lab-layout { grid-template-columns: 240px minmax(0, 1fr); }
      .debug { position: relative; grid-column: 1 / -1; min-height: 0; border-top: 1px solid #32322e; border-left: 0; }
      .debug pre { max-height: 380px; }
    }
    @media (max-width: 900px) {
      .site-frame { width: min(calc(100% - 14px), 1760px); margin: 7px auto; border-radius: 25px; }
      .topbar { align-items: flex-start; flex-direction: column; }
      .top-actions { width: 100%; justify-content: space-between; }
      .lab-layout { grid-template-columns: 1fr; }
      .control-panel { position: relative; min-height: 0; border-right: 0; border-bottom: 1px solid var(--line); }
      .control-panel { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 18px; }
      .control-group, .control-group + .control-group { border: 0; padding: 0; }
      .workspace { padding: 28px 20px; }
      .intro { grid-template-columns: 1fr; gap: 16px; }
      .intro h2 { font-size: clamp(3rem, 10vw, 4.6rem); }
      .grid { grid-template-columns: 1fr; }
      .debug { grid-column: auto; }
    }
    @media (max-width: 560px) {
      .top-actions, .control-panel, .utility-grid { grid-template-columns: 1fr; }
      .top-actions { display: grid; }
      .environment-pill { justify-content: center; }
      .control-panel { display: grid; grid-template-columns: 1fr; }
      .intro h2 { font-size: clamp(2.8rem, 14vw, 3.65rem); }
      .card-head { align-items: flex-start; }
      .messages { min-height: 280px; }
    }
    @media (prefers-reduced-motion: reduce) {
      *, *::before, *::after { scroll-behavior: auto !important; transition-duration: .01ms !important; }
    }
    .neo-lab .message .message-text { white-space: pre-wrap; overflow-wrap: anywhere; }
    .neo-lab .message .message-image, .neo-lab .message .message-video { display: block; width: min(320px,100%); height: auto; max-height: 320px; object-fit: contain; border-radius: 6px; margin: 0 0 8px; }
    .neo-lab .message .message-video { background: #111b21; }
    .neo-lab #list-modal .flow-appbar { grid-template-columns: minmax(0, 1fr) 40px; }
    .neo-lab .choice-list { display: grid; gap: 0; }
    .neo-lab .choice-list button { width: 100%; border: 0; border-bottom: 1px solid var(--line); border-radius: 0; background: white; color: #111b21; padding: 14px; text-align: left; }
    .neo-lab .choice-list small { display: block; margin-top: 4px; color: #667781; }
  </style>
  <link rel="stylesheet" href="/assets/web/neo-web-system.css?v=20260810-5">
</head>
<body class="neo-web neo-lab">
  <div class="site-frame">
    <header class="topbar">
      <div id="lab-brand" class="lab-brand" data-testid="lab-brand">
        <img id="lab-brand-mark" data-testid="lab-brand-mark" src="${baseBrand.markPath}" alt="Neo Commerce Lab">
        <div><p class="brand-kicker">WhatsApp workspace</p><h1 id="lab-brand-title">Neo Commerce Lab</h1></div>
      </div>
      <div class="top-actions">
        <span class="environment-pill">Local · isolated</span>
        <button id="payment-confirm" data-testid="lab-payment-confirm">Confirm test payment</button>
      </div>
    </header>

    <main class="lab-layout">
      <aside class="control-panel" aria-label="Lab controls">
        <section class="control-group">
          <p class="panel-label">Scenario</p>
          <label>Neo product<select id="scenario" data-testid="lab-scenario"><option value="commerce">Neo Commerce</option><option value="homes">Neo Homes</option></select></label>
          <button id="scenario-select" data-testid="lab-select-scenario">Select scenario</button>
          <button id="lab-reset" class="secondary" data-testid="lab-reset">Reset isolated Lab</button>
        </section>
        <section class="control-group">
          <p class="panel-label">Conversation</p>
          <label>Visible participant<select id="conversation" data-testid="lab-conversation"><option value="all">All conversations</option><option value="buyer" data-domain="commerce">Buyer</option><option value="seller" data-domain="commerce">Seller</option><option value="homes-mover" data-domain="homes">Homes mover</option><option value="homes-seeker" data-domain="homes">Homes seeker</option><option value="homes-seeker-b" data-domain="homes">Homes seeker B</option></select></label>
        </section>
        <section class="control-group">
          <p class="panel-label">Inject diagnostic</p>
          <label>Next matching action<select id="failure" data-testid="lab-failure"><option value="none">None</option><option value="provider_timeout">Provider timeout</option><option value="ambiguous_provider_result">Ambiguous provider result</option><option value="queue_retry">Queue retry</option><option value="dead_lettered_command">Dead-lettered command</option><option value="delivery_unavailable">Unavailable delivery quote</option></select></label>
          <button id="failure-arm" class="secondary" data-testid="lab-arm-failure">Arm next real action</button>
        </section>
        <section class="control-group">
          <div class="status-card"><strong>Lab ready</strong><p id="status" class="status">Loading deterministic Lab world…</p></div>
        </section>
      </aside>

      <section class="workspace" aria-labelledby="workspace-title">
        <header class="intro">
          <div><p class="eyebrow">WhatsApp journey lab</p><h2 id="workspace-title">Test the conversation.</h2></div>
          <p>Real messages, images, actions, and Flows.</p>
        </header>
        <section class="grid" data-view="all">
          <article class="card conversation-card" data-conversation="buyer" data-domain="commerce">
            <header class="card-head"><img class="chat-avatar" src="/assets/brand/neo/neo-mark.png" alt=""><div class="chat-title"><h3>Neo</h3><p>Commerce · Buyer journey</p></div><span class="presence">online</span></header>
            <div id="buyer-messages" class="messages" data-testid="lab-buyer-messages"></div>
            <form class="composer" data-phone="+2348090000102"><input aria-label="Buyer message" data-testid="lab-buyer-input" placeholder="Try: I need black loafers size 42" required><button data-testid="lab-send-buyer">Send</button></form>
          </article>
          <article class="card conversation-card" data-conversation="seller" data-domain="commerce">
            <header class="card-head"><img class="chat-avatar" src="/assets/brand/neo/neo-mark.png" alt=""><div class="chat-title"><h3>Neo</h3><p>Commerce · Seller journey</p></div><span class="presence">online</span></header>
            <div id="seller-messages" class="messages" data-testid="lab-seller-messages"></div>
            <form class="composer" data-phone="+2348090000101"><input aria-label="Seller message" data-testid="lab-seller-input" placeholder="Try: View orders" required><button data-testid="lab-send-seller">Send</button></form>
            <section class="utility-panel"><p class="utility-title">Product creation test steps</p><form class="lab-product" data-phone="+2348090000101"><label>Real runtime input<select name="productStep" data-testid="lab-product-step"><option value="start">Start product draft</option><option value="stock">Send stock early</option><option value="description">Send description</option><option value="category">Send category</option><option value="price">Send price</option><option value="name">Send product name</option><option value="photo">Attach product photo</option></select></label><button type="submit" data-testid="lab-run-product-step">Send selected step</button></form></section>
          </article>
        </section>
      </section>

      <aside class="debug" aria-labelledby="evidence-title">
        <div class="debug-head"><div><p class="panel-label">Inspectable evidence</p><h2 id="evidence-title">See the truth.</h2></div></div>
        <label>Evidence filter<select id="inspector-filter" data-testid="lab-inspector-filter"><option value="all">All evidence</option><option value="inbound">Inbound</option><option value="outbound">Outbound</option><option value="flow">Flow</option><option value="state">State</option><option value="lifecycle">Lifecycle</option><option value="audit">Audit</option><option value="queues">Queue</option><option value="error">Errors</option></select></label>
        <p class="status">Sanitized runtime evidence.</p>
        <pre id="debug" data-testid="lab-debug"></pre>
      </aside>
    </main>
  </div>

  <section id="flow-modal" class="modal hidden" role="dialog" aria-modal="true" aria-label="WhatsApp Flow test renderer">
    <div class="flow">
      <header class="flow-appbar"><button id="flow-back" class="flow-icon" aria-label="Back">←</button><div><strong>Neo Commerce</strong><span>WhatsApp Flow preview</span></div><button id="flow-close" class="flow-icon" aria-label="Close">×</button></header>
      <div class="flow-progress" aria-hidden="true"><span id="flow-progress-value"></span></div>
      <div id="flow-content" data-testid="lab-flow-screen"></div>
    </div>
  </section>
  <section id="list-modal" class="modal hidden" role="dialog" aria-modal="true" aria-label="WhatsApp choices">
    <div class="flow"><header class="flow-appbar"><strong id="list-title">Choose</strong><button id="list-close" class="flow-icon" aria-label="Close choices">×</button></header><div id="list-content" class="choice-list"></div></div>
  </section>
  <script>
  const labBrands=${JSON.stringify(labBrands)};
  const state={snapshot:null,conversation:[],flow:null}; let scenarioSelectionDirty=false; const $=s=>document.querySelector(s); const json=async(url,options={})=>{const r=await fetch(url,{headers:{'content-type':'application/json'},...options});const p=await r.json();if(!r.ok||p.ok===false)throw new Error(p.error||'Lab request failed');return p}; const setStatus=v=>$('#status').textContent=v;
  function renderLabBrand(){const scenario=state.snapshot?.scenario||'commerce';const brand=labBrands[scenario]||labBrands.commerce;const mark=$('#lab-brand-mark');const title=$('#lab-brand-title');mark.src=brand.mark;mark.alt=brand.name;title.textContent=brand.name;document.title=brand.name;document.documentElement.style.setProperty('--accent',brand.color);document.documentElement.style.setProperty('--accent-contrast',brand.contrast);document.querySelector('meta[name="theme-color"]')?.setAttribute('content',brand.color)}
  const value=(raw,data,form={})=>{if(typeof raw!=='string')return raw;const m=raw.match(/^\\$\\{(data|form)\\.([^}]+)\\}$/);if(m)return (m[1]==='data'?data:form)[m[2]]??'';return raw.replace(/\\$\\{data\\.([^}]+)\\}/g,(_,k)=>String(data[k]??''));};
  const appendText=(parent,tag,text)=>{if(!text)return;const e=document.createElement(tag);e.textContent=text;if(tag==='div')e.className='message-text';parent.append(e)};
  function controlsFor(message){const i=message.interactive;if(!i)return [];if(i.type==='button')return i.buttons.map(v=>({title:v.title,id:v.id}));if(i.type==='list')return i.sections.flatMap(s=>s.rows).map(v=>({title:v.title,id:v.id}));return []}
  async function action(outboundId,actionId){setStatus('Sending the actual interactive reply…');await json('/api/interactions',{method:'POST',body:JSON.stringify({outboundId,actionId})});await refresh()}
  async function product(outboundId,catalogId,retailerId){setStatus('Selecting the actual product reference…');await json('/api/products',{method:'POST',body:JSON.stringify({outboundId,catalogId,retailerId})});await refresh()}
  async function openFlow(outboundId){const result=await json('/api/flows/open',{method:'POST',body:JSON.stringify({outboundId})});state.flow={id:result.flowId,asset:result.asset,response:result.response};$('#flow-modal').classList.remove('hidden');renderFlow()}
  function messageTime(value){return new Date(value).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'})}
  function appendBubbleMeta(card,sentAt,direction){const meta=document.createElement('small');meta.className='bubble-meta';meta.textContent=messageTime(sentAt)+(direction==='out'?'  ✓':'');card.append(meta)}
  function appendMessageImage(card,src,alt){if(!src)return;const img=document.createElement('img');img.className='message-image';img.src=src;img.alt=alt;img.loading='lazy';card.prepend(img)}
  function appendMessageMedia(card,src,kind,alt){if(!src)return;if(kind!=='video'){appendMessageImage(card,src,alt);return}const video=document.createElement('video');video.className='message-video';video.src=src;video.controls=true;video.playsInline=true;video.preload='metadata';video.setAttribute('aria-label',alt);card.prepend(video)}
  function openChoices(message){const list=$('#list-content');list.replaceChildren();$('#list-title').textContent=message.interactive.buttonText;message.interactive.sections.forEach(section=>{appendText(list,'h3',section.title);section.rows.forEach(row=>{const button=document.createElement('button');appendText(button,'strong',row.title);appendText(button,'small',row.description);button.onclick=async()=>{await action(message.id,row.id);$('#list-modal').classList.add('hidden')};list.append(button)})});$('#list-modal').classList.remove('hidden')}
  function catalogueProduct(retailerId){return (state.snapshot?.catalogueProducts||[]).find(product=>product.retailerId===retailerId)}
  function appendMessageBody(card,body){
    const entry=${JSON.stringify(appUrl + "/sell")};
    const lines=body?.split('\\n');
    if(!lines?.includes(entry)) return appendText(card,'div',body);
    for(const line of lines){
      if(line!==entry){appendText(card,'div',line);continue}
      const link=document.createElement('a');
      link.href=entry;link.textContent='Open the selling form';link.target='_blank';link.rel='noopener noreferrer';
      card.append(link);
    }
  }
  function renderMessage(message,target){const card=document.createElement('div');card.className='message outbound'+((message.messageType==='image'||message.messageType==='video')&&message.interactive?.type==='button'?' media-replies':'');appendMessageBody(card,message.body);if(message.mediaPreviewUrl||message.mediaUrl)appendMessageMedia(card,message.mediaPreviewUrl||message.mediaUrl,message.messageType,message.messageType==='video'?'Video sent by Neo':'Image sent by Neo');const i=message.interactive;if(i?.type==='flow'){const b=document.createElement('button');b.textContent=i.buttonText||'Open Flow';b.onclick=()=>openFlow(message.id);card.append(b)}else if(i?.type==='list'){const b=document.createElement('button');b.textContent=i.buttonText;b.onclick=()=>openChoices(message);card.append(b)}else if(i?.type==='cta_url'){const a=document.createElement('a');a.href=i.url;a.textContent=i.buttonText;a.target='_blank';card.append(a)}else if(i?.type==='product'||i?.type==='product_list'){const entries=i.type==='product'?[i.productRetailerId]:i.sections.flatMap(s=>s.productRetailerIds);const products=entries.map(catalogueProduct);const firstProduct=products.find(Boolean);appendMessageImage(card,products.find(product=>product?.imageUrl)?.imageUrl||'/assets/lab/sample-product.webp',firstProduct?.title||'Product preview');entries.forEach((id,index)=>{const productEntry=products[index];const b=document.createElement('button');b.textContent=productEntry?.title||'View product';b.onclick=()=>product(message.id,i.catalogId,id);card.append(b)})}else controlsFor(message).forEach(control=>{const b=document.createElement('button');b.textContent=control.title;b.onclick=()=>action(message.id,control.id);card.append(b)});appendBubbleMeta(card,message.sentAt,'out');target.append(card)}
  const homesPeople=[{id:'homes-mover',phone:'+2348090000111',title:'Homes mover',placeholder:'Try: I’m moving out'},{id:'homes-seeker',phone:'+2348090000112',title:'Homes seeker',placeholder:'Try: i need a place'},{id:'homes-seeker-b',phone:'+2348090000113',title:'Homes seeker B',placeholder:'Try: looking for a two-bedroom flat'}];
  function ensureLabParticipants(){[['+2348090000102',$('#buyer-messages')],['+2348090000101',$('#seller-messages')]].forEach(([phone,target])=>target.dataset.messagesFor=phone);const grid=$('.grid');homesPeople.forEach(person=>{if($('#'+person.id+'-messages'))return;const card=document.createElement('article');card.className='card conversation-card';card.dataset.conversation=person.id;card.dataset.domain='homes';card.innerHTML='<header class="card-head"><img class="chat-avatar" src="/assets/brand/neo/neo-mark.png" alt=""><div class="chat-title"><h3>Neo</h3><p>Homes · '+person.title+'</p></div><span class="presence">online</span></header><div id="'+person.id+'-messages" class="messages" data-testid="lab-'+person.id+'-messages" data-messages-for="'+person.phone+'"></div><form class="composer" data-phone="'+person.phone+'"><input aria-label="'+person.title+' message" data-testid="lab-'+person.id+'-input" placeholder="'+person.placeholder+'" required><button data-testid="lab-send-'+person.id+'">Send</button></form><section class="utility-panel"><p class="utility-title">Homes location & media</p><div class="utility-grid"><form class="lab-location" data-phone="'+person.phone+'"><label>Latitude<input name="latitude" type="number" step="0.000001" value="9.076500" required></label><label>Longitude<input name="longitude" type="number" step="0.000001" value="7.398600" required></label><label>Safe label<input name="name" value="Gwarinpa, Abuja"></label><button type="submit" data-testid="lab-share-location-'+person.id+'">Share location</button></form><form class="lab-media" data-phone="'+person.phone+'"><label>Attachment<select name="mediaType"><option value="image">Photo</option><option value="video">Walkthrough video</option></select></label><label>Caption<input name="caption" value="interior"></label><button type="submit" data-testid="lab-attach-media-'+person.id+'">Attach media</button></form></div></section>';grid.append(card)});}
  function renderMessages(phone,target){const inbound=(state.conversation||[]).filter(m=>m.fromPhoneNumber===phone);const outbound=(state.snapshot.outbound||[]).filter(m=>m.toPhoneNumber===phone);const messages=[...inbound.map(m=>({...m,direction:'in'})),...outbound.map(m=>({...m,direction:'out'}))].sort((a,b)=>a.sentAt.localeCompare(b.sentAt));const follow=target.scrollHeight-target.scrollTop-target.clientHeight<32;const existing=new Map(Array.from(target.children).map(card=>[card.dataset.messageKey,card]));const keys=new Set(messages.map(m=>m.direction+':'+m.id));for(const [key,card]of existing)if(!keys.has(key))card.remove();let previous=null,added=false;for(const m of messages){const key=m.direction+':'+m.id;let card=existing.get(key);if(!card){if(m.direction==='out'){renderMessage(m,target);card=target.lastElementChild}else{card=document.createElement('div');card.className='message';appendText(card,'div',m.displayBody);appendMessageMedia(card,m.mediaPreviewUrl,m.kind,m.kind==='video'?'Video sent in WhatsApp':'Image sent in WhatsApp');appendBubbleMeta(card,m.sentAt,'in');target.append(card)}card.dataset.messageKey=key;added=true}const next=previous?previous.nextSibling:target.firstChild;if(next!==card)target.insertBefore(card,next);previous=card}if(follow&&added)target.scrollTop=target.scrollHeight}
  const scenarioParticipants={commerce:[['buyer','Buyer'],['seller','Seller']],homes:[['homes-mover','Homes mover'],['homes-seeker','Homes seeker'],['homes-seeker-b','Homes seeker B']]};
  const scenarioConversationLabels={commerce:'All Commerce',homes:'All Homes'};
  function syncScenarioControls(){const scenario=state.snapshot?.scenario||'commerce';const participants=scenarioParticipants[scenario]||scenarioParticipants.commerce;const allowed=new Set(participants.map(([value])=>value));const select=$('#conversation');const selected=select.value;if(selected!=='all'&&!allowed.has(selected))select.value='all';const nextValue=select.value;select.replaceChildren();const allOption=document.createElement('option');allOption.value='all';allOption.textContent=scenarioConversationLabels[scenario]||scenarioConversationLabels.commerce;select.append(allOption);participants.forEach(([value,label])=>{const option=document.createElement('option');option.value=value;option.textContent=label;select.append(option)});select.value=nextValue;$('#payment-confirm').hidden=scenario==='homes'}
  function applyConversationSelection(){const scenario=state.snapshot?.scenario||'commerce';const selected=$('#conversation').value;$('.grid').dataset.view=selected==='all'?'all':'single';document.querySelectorAll('.conversation-card').forEach(card=>{const outsideScenario=card.dataset.domain!==scenario;card.hidden=outsideScenario||(selected!=='all'&&card.dataset.conversation!==selected)})}
  function inspectorRedact(value){if(Array.isArray(value))return value.map(inspectorRedact);if(!value||typeof value!=='object')return value;return Object.fromEntries(Object.entries(value).map(([key,nested])=>{if(/(?:token|secret|authorization|private_key|phone|wa_id|email|nin|address|recipient|landmark|instruction|media(?:preview)?url)/i.test(key)||/^(?:from|to|body|caption|name|text)$/i.test(key))return [key,'[redacted]'];if(/^(?:latitude|longitude)$/i.test(key))return [key,'[private]'];return [key,inspectorRedact(nested)]}))}
  function inspectorSnapshot(){const s=state.snapshot;const filter=$('#inspector-filter').value;const all=inspectorRedact({diagnostics:s.diagnostics,inbound:s.inbound,outbound:s.outbound,flow:s.flow,sessions:s.sessions,productDrafts:s.productDrafts,lifecycle:s.lifecycle,audit:s.audit,orders:s.orders,payments:s.payments,homes:s.homes,queues:s.queues});if(filter==='all')return all;if(filter==='state')return {sessions:all.sessions,productDrafts:all.productDrafts,orders:all.orders,payments:all.payments,homes:all.homes};if(filter==='error')return {diagnostics:all.diagnostics,failedLifecycle:all.lifecycle.filter(e=>e.outcome==='failed'||e.outcome==='blocked'),queues:all.queues};return {[filter]:all[filter]}}
  async function refresh(){ensureLabParticipants();bindLabControls();const [snapshot,conversation]=await Promise.all([json('/api/snapshot'),json('/api/conversations')]);state.snapshot=snapshot;state.conversation=conversation.messages||[];renderLabBrand();if(!scenarioSelectionDirty)$('#scenario').value=state.snapshot.scenario;syncScenarioControls();applyConversationSelection();document.querySelectorAll('[data-messages-for]').forEach(target=>renderMessages(target.dataset.messagesFor,target));$('#debug').textContent=JSON.stringify(inspectorSnapshot(),null,2);setStatus('Lab ready. '+state.snapshot.outbound.length+' captured outbound message(s).')}
  function componentList(layout){return layout?.children||[]};function options(source,data){const v=value(source,data);return Array.isArray(v)?v:[]};function field(component,data,form){const label=document.createElement('label');label.textContent=value(component.label,data);const name=component.name;let input;if(component.type==='TextArea'){input=document.createElement('textarea')}else if(component.type==='Dropdown'){input=document.createElement('select');const blank=document.createElement('option');blank.value='';blank.textContent='Choose';input.append(blank);options(component['data-source'],data).forEach(o=>{const x=document.createElement('option');x.value=o.id;x.textContent=o.title;input.append(x)})}else{input=document.createElement('input');input.type=component['input-type']||'text'}input.name=name;input.value=value(component['init-value'],data);if(component.required)input.required=true;label.append(input);form.append(label)}
  function choice(component,data,form){const label=document.createElement('label');label.textContent=value(component.label,data);form.append(label);const selected=value(component['init-value'],data);options(component['data-source'],data).forEach(o=>{const wrap=document.createElement('label');wrap.className='option';const input=document.createElement('input');input.type=component.type==='CheckboxGroup'?'checkbox':'radio';input.name=component.name;input.value=o.id;input.checked=Array.isArray(selected)?selected.includes(o.id):selected===o.id;wrap.append(input,document.createTextNode(o.title));form.append(wrap)})}
  function renderFlow(){const {asset,response}=state.flow;const screen=asset.screens.find(s=>s.id===response.screen);const root=$('#flow-content');root.replaceChildren();if(!screen){appendText(root,'p','Unsupported Flow screen '+response.screen);return}const flowOrder=['PRODUCTS_ENTRY','PRODUCTS','CART','ADDRESS','DELIVERY','PAYMENT','REVIEW'];const flowIndex=Math.max(0,flowOrder.indexOf(screen.id));$('#flow-progress-value').style.width=((flowIndex+1)/flowOrder.length*100)+'%';$('#flow-back').disabled=!['OFFERS','COMPARE','DETAIL','PRODUCTS','CART','ADDRESS','DELIVERY','PAYMENT','REVIEW'].includes(screen.id);const screenLabel=document.createElement('p');screenLabel.className='flow-screen-label';screenLabel.textContent=(screen.title||screen.id).replaceAll('_',' ');root.append(screenLabel);const form=document.createElement('form');componentList(screen.layout).forEach(c=>renderComponent(c,response.data,form));form.onsubmit=async e=>{e.preventDefault();const footer=componentList(screen.layout).find(c=>c.type==='Footer');if(!footer)return;const values={};const fd=new FormData(form);for(const [k,v] of fd.entries()){if(Object.hasOwn(values,k))values[k]=[].concat(values[k],v);else values[k]=v}const payload={};for(const [k,v] of Object.entries(footer['on-click-action'].payload||{}))payload[k]=value(v,response.data,values);try{if(footer['on-click-action'].name==='complete'){await json('/api/flows/complete',{method:'POST',body:JSON.stringify({flowId:state.flow.id})});$('#flow-modal').classList.add('hidden');await refresh();return}const next=await json('/api/flows/exchange',{method:'POST',body:JSON.stringify({flowId:state.flow.id,action:'data_exchange',data:payload})});state.flow.response=next.response;renderFlow()}catch(error){appendText(root,'p',error.message)}};root.append(form)}
  function renderComponent(c,data,form){if(c.type==='If'){if(value(c.condition,data)) (c.then||[]).forEach(x=>renderComponent(x,data,form));return}if(['TextHeading','TextSubheading'].includes(c.type)){appendText(form,'h3',value(c.text,data));return}if(['TextBody','TextCaption'].includes(c.type)){appendText(form,'p',value(c.text,data));return}if(c.type==='Image'){const img=document.createElement('img');img.className='image';img.src=value(c.src,data);img.alt=value(c['alt-text'],data);form.append(img);return}if(['TextInput','TextArea','Dropdown'].includes(c.type)){field(c,data,form);return}if(['CheckboxGroup','RadioButtonsGroup'].includes(c.type)){choice(c,data,form);return}if(c.type==='Footer'){const b=document.createElement('button');b.className='flow-primary';b.type='submit';b.textContent=c.label;form.append(b);return}const error=document.createElement('p');error.className='notice';error.textContent='UNSUPPORTED TEST RENDERER COMPONENT: '+String(c.type||'unknown');form.append(error)}
  function bindLabControls(){document.querySelectorAll('.composer:not([data-bound])').forEach(form=>{form.dataset.bound='true';form.onsubmit=async e=>{e.preventDefault();const input=form.querySelector('input');try{setStatus('Sending a signed Meta-shaped inbound message…');await json('/api/messages',{method:'POST',body:JSON.stringify({phoneNumber:form.dataset.phone,text:input.value})});input.value='';await refresh()}catch(error){setStatus(error.message)}}});document.querySelectorAll('.lab-product:not([data-bound])').forEach(form=>{form.dataset.bound='true';form.onsubmit=async e=>{e.preventDefault();const step=new FormData(form).get('productStep');const text={start:'Add product',stock:'Stock: 30 packs',description:'Description: 50cl bottled table water',category:'Category: drinks',price:'Price: ₦1,000',name:'Elim Table Water 50cl'}[step];try{if(step==='photo'){setStatus('Attaching a capture-only product photo through the real media path…');await json('/api/media',{method:'POST',body:JSON.stringify({phoneNumber:form.dataset.phone,mediaType:'image',caption:'product photo'})})}else{setStatus('Sending the selected product detail through the real webhook…');await json('/api/messages',{method:'POST',body:JSON.stringify({phoneNumber:form.dataset.phone,text})})}await refresh()}catch(error){setStatus(error.message)}}});document.querySelectorAll('.lab-location:not([data-bound])').forEach(form=>{form.dataset.bound='true';form.onsubmit=async e=>{e.preventDefault();const values=new FormData(form);try{setStatus('Sharing a signed WhatsApp location…');await json('/api/locations',{method:'POST',body:JSON.stringify({phoneNumber:form.dataset.phone,latitude:Number(values.get('latitude')),longitude:Number(values.get('longitude')),name:values.get('name')})});await refresh()}catch(error){setStatus(error.message)}}});document.querySelectorAll('.lab-media:not([data-bound])').forEach(form=>{form.dataset.bound='true';form.onsubmit=async e=>{e.preventDefault();const values=new FormData(form);try{setStatus('Attaching capture-only WhatsApp media…');await json('/api/media',{method:'POST',body:JSON.stringify({phoneNumber:form.dataset.phone,mediaType:values.get('mediaType'),caption:values.get('caption')})});await refresh()}catch(error){setStatus(error.message)}}})};$('#list-close').onclick=()=>$('#list-modal').classList.add('hidden');$('#conversation').onchange=applyConversationSelection;$('#inspector-filter').onchange=()=>{$('#debug').textContent=JSON.stringify(inspectorSnapshot(),null,2)};$('#scenario').onchange=()=>{scenarioSelectionDirty=true};$('#scenario-select').onclick=async()=>{try{const scenario=$('#scenario').value;await json('/api/scenario',{method:'POST',body:JSON.stringify({scenario})});scenarioSelectionDirty=false;setStatus('Scenario selected. Use a conversation and send a real message to exercise it.');await refresh()}catch(error){setStatus(error.message)}};$('#lab-reset').onclick=async()=>{try{setStatus('Resetting only this validated idle Lab database…');await json('/api/reset',{method:'POST',body:'{}'});state.flow=null;scenarioSelectionDirty=false;await refresh()}catch(error){setStatus(error.message)}};$('#failure-arm').onclick=async()=>{try{await json('/api/failures',{method:'POST',body:JSON.stringify({failure:$('#failure').value})});setStatus('Diagnostic armed for the next matching real runtime action.');await refresh()}catch(error){setStatus(error.message)}};$('#payment-confirm').onclick=async()=>{try{setStatus('Emitting deterministic test payment confirmation…');await json('/api/payments/confirm',{method:'POST',body:'{}'});await refresh()}catch(error){setStatus(error.message)}};$('#flow-close').onclick=()=>$('#flow-modal').classList.add('hidden');$('#flow-back').onclick=async()=>{if(!state.flow)return;const root=$('#flow-content');try{const next=await json('/api/flows/exchange',{method:'POST',body:JSON.stringify({flowId:state.flow.id,action:'BACK',data:state.flow.response.data})});state.flow.response=next.response;renderFlow()}catch(error){appendText(root,'p',error.message)}};refresh().catch(error=>setStatus(error.message));setInterval(()=>void refresh().catch(error=>setStatus(error.message)),750);
  </script>
</body>
</html>`;
}

function redact(value: unknown): JsonRecord {
  const redactValue = (candidate: unknown): unknown => {
    if (Array.isArray(candidate)) return candidate.map(redactValue);
    if (!candidate || typeof candidate !== "object") return candidate;
    return Object.fromEntries(Object.entries(candidate as JsonRecord).map(([key, nested]) => {
      if (/(?:token|secret|authorization|private_key|phone|wa_id|email|nin|address|recipient|landmark|instruction|media(?:preview)?url)/i.test(key)
        || /^(?:from|to|body|caption|name|text)$/i.test(key)) return [key, "[redacted]"];
      if (/^(?:latitude|longitude)$/i.test(key)) return [key, "[private]"];
      if (key === "response_json" && typeof nested === "string") {
        try {
          return [key, JSON.stringify(redactValue(JSON.parse(nested)))];
        } catch {
          return [key, nested];
        }
      }
      return [key, redactValue(nested)];
    }));
  };
  return redactValue(value) as JsonRecord;
}

function record(value: unknown): JsonRecord | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonRecord : undefined;
}

function required(value: string | undefined, label: string): string {
  if (!value?.trim()) throw new Error(`${label} is required.`);
  return value.trim();
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${label} is required.`);
  return value.trim();
}

function requiredCoordinate(value: unknown, label: string, minimum: number, maximum: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < minimum || value > maximum) {
    throw new Error(`${label} must be a coordinate from ${minimum} to ${maximum}.`);
  }
  return value;
}

async function listen(server: Server, port: number): Promise<void> {
  await new Promise<void>((resolvePromise, reject) => server.once("error", reject).listen(port, "127.0.0.1", () => resolvePromise()));
}

async function assertPortAvailable(port: number): Promise<void> {
  const probe = createServer();
  try {
    await listen(probe, port);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") throw new Error(`WhatsApp Lab port ${port} is already in use.`);
    throw error;
  } finally {
    if (probe.listening) await closeServer(probe);
  }
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolvePromise, reject) => server.close((error) => error ? reject(error) : resolvePromise()));
}

async function requestJson(request: IncomingMessage): Promise<JsonRecord> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw) return {};
  const value = JSON.parse(raw) as unknown;
  if (!record(value)) throw new Error("Lab requests must be JSON objects.");
  return value as JsonRecord;
}

async function jsonBody(response: Response): Promise<JsonRecord> {
  const value = await response.json() as unknown;
  return record(value) ?? {};
}

function sendJson(response: ServerResponse, status: number, payload: unknown): void {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  response.end(JSON.stringify(payload));
}

function sendHtml(response: ServerResponse, status: number, body: string): void {
  response.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
  response.end(body);
}

function sendAsset(response: ServerResponse, asset: { body: Buffer; contentType: string }): void {
  response.writeHead(200, { "content-type": asset.contentType, "cache-control": "public, max-age=3600" });
  response.end(asset.body);
}
