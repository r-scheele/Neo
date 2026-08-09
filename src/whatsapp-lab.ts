import { constants, createCipheriv, createDecipheriv, createHash, createHmac, createPrivateKey, createPublicKey, generateKeyPairSync, publicEncrypt, randomBytes, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { closeSync, existsSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import { createProduct, createProductVariant } from "./catalog";
import { createAddress, createMerchant, createStore, createUser } from "./commerce";
import { openDatabase, runMigrations, type AppDatabase } from "./db";
import { createAppServer } from "./dev-server";
import type { RuntimeEnv } from "./env";
import { mockPaymentProvider, type PaymentProvider } from "./payments";
import { AmbiguousProviderError, ProviderResponseError, queueSnapshot, TransientProviderError } from "./durable-queue";
import { mockLogisticsProvider, type LogisticsProvider } from "./shipments";
import { createMetaWhatsAppProvider, type ConversationPlanner, type WhatsAppOutboundMessage, type WhatsAppProvider } from "./whatsapp";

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
const LAB_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xdb, 0x00, 0x01]);
const LAB_MP4 = Buffer.concat([Buffer.from([0, 0, 0, 20]), Buffer.from("ftypisom00000000")]);

type JsonRecord = Record<string, unknown>;
type LabScenario = "fresh" | "commerce" | "homes";
type LabFailure = "none" | "provider_timeout" | "ambiguous_provider_result" | "queue_retry" | "dead_lettered_command" | "delivery_unavailable";

type LabOutbound = {
  id: string;
  sentAt: string;
  message: WhatsAppOutboundMessage;
};

type LabInbound = {
  id: string;
  sentAt: string;
  fromPhoneNumber: string;
  kind: "text" | "interactive" | "flow" | "location" | "image" | "video";
  rawPayload: JsonRecord;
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
    const capture = createCapture(env);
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
  const product = await createProduct(db, {
    storeId: store.id,
    title: "Black Leather Loafers",
    category: "fashion",
    description: "Black leather loafers for work and occasions.",
    images: ["https://shop.withneo.app/assets/seed/catalogue/category-01/product-01.webp"],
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

function createCapture(env: RuntimeEnv) {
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
    sendMessage(message) {
      if (consumeFailure("provider_timeout")) throw new TransientProviderError("Lab injected provider timeout.");
      if (consumeFailure("queue_retry")) throw new TransientProviderError("Lab injected queue retry.");
      if (consumeFailure("ambiguous_provider_result")) {
        throw new AmbiguousProviderError("Lab injected ambiguous provider result.", `lab-ambiguous-${randomUUID()}`, { captured: false });
      }
      if (consumeFailure("dead_lettered_command")) {
        throw new ProviderResponseError("Lab injected definitive provider rejection.", { captured: false, reason: "lab_dead_letter" }, 400);
      }
      outbound.push({ id: randomUUID(), sentAt: new Date().toISOString(), message: structuredClone(message) });
      return { providerMessageId: `lab_wamid_${randomUUID()}`, rawPayload: { provider: "lab", captured: true } };
    },
    async downloadMedia(media) {
      return media.kind === "video"
        ? { data: LAB_MP4, contentType: "video/mp4", fileName: "homes-walkthrough.mp4" }
        : { data: LAB_JPEG, contentType: "image/jpeg", fileName: "homes-photo.jpg" };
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
  schemaVersion: "neo-whatsapp-conversation-plan-v2",
  plan(input) {
    const body = (input.body ?? "").toLowerCase();
    const buyerTracking = (/\b(?:track|where\s+is|view)\b[\s\S]*\b(?:order|delivery|package)\b|\bNEO-\d{8}-[A-Z0-9]+\b/i.test(input.body ?? ""))
      && input.session?.roleContext !== "seller";
    const seller = !buyerTracking && (
      /\b(sell|seller|orders?|earnings|payout|catalogue)\b/.test(body)
      || input.session?.roleContext === "seller"
    );
    const sellerOrders = /\borders?\b/.test(body) || input.session?.currentIntent === "seller_orders";
    const buyerDiscovery = /\b(need|want|find|show|black|loafers|shoe|fashion|buy)\b/.test(body)
      || input.session?.currentIntent === "buyer_discovery";
    return {
      intent: buyerTracking ? "order_tracking" : seller ? (sellerOrders ? "seller_orders" : "seller_registration") : buyerDiscovery ? "buyer_discovery" : "unknown",
      roleContext: buyerTracking ? "buyer" : seller ? "seller" : buyerDiscovery ? "buyer" : input.session?.roleContext ?? "unknown",
      confidence: 1,
      replyMode: "text",
      action: "none",
      selectionIndex: 0,
      needsClarification: false,
      clarificationQuestion: "",
      language: "en-NG",
      reason: "Lab deterministic fixture planner; the production runtime remains the executor.",
    };
  },
};

class LabController {
  private readonly activeFlows = new Map<string, ActiveFlow>();
  private readonly inboundTimestamps = new Map<string, string>();
  private nextInboundTimestamp = Math.floor(Date.now() / 1_000);
  private scenario: LabScenario = "fresh";

  constructor(private readonly input: {
    db: AppDatabase;
    env: RuntimeEnv;
    appUrl: string;
    capture: ReturnType<typeof createCapture>;
    reset: () => Promise<void>;
  }) {}

  async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", "http://localhost");
    if (request.method === "GET" && url.pathname === "/") {
      sendHtml(response, 200, renderLabPage());
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/snapshot") {
      sendJson(response, 200, await this.snapshot());
      return;
    }
    const body = request.method === "POST" ? await requestJson(request) : undefined;
    if (request.method === "POST" && url.pathname === "/api/scenario") {
      const scenario = body?.scenario;
      if (scenario !== "fresh" && scenario !== "commerce" && scenario !== "homes") throw new Error("scenario must be fresh, commerce, or homes.");
      this.scenario = scenario;
      sendJson(response, 200, { ok: true, scenario: this.scenario });
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/reset") {
      await this.input.reset();
      this.activeFlows.clear();
      this.inboundTimestamps.clear();
      this.nextInboundTimestamp = Math.floor(Date.now() / 1_000);
      this.scenario = "fresh";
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
      const caption = typeof body?.caption === "string" && body.caption.trim() ? body.caption.trim() : mediaType === "video" ? "walkthrough" : "interior";
      sendJson(response, 200, await this.postInbound(phoneNumber, {
        type: mediaType,
        [mediaType]: {
          id: `lab-${mediaType}-${randomUUID()}`,
          mime_type: mediaType === "video" ? "video/mp4" : "image/jpeg",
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
      const reply = interactive.type === "list"
        ? { type: "list_reply", list_reply: { id: actionId, title: actionId } }
        : { type: "button_reply", button_reply: { id: actionId, title: actionId } };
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
      await waitForCapturedOutbound(this.input.capture, (message) => message.message.toPhoneNumber === "+2348090000101");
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
    this.input.capture.inbound.push({ id: eventId, sentAt: new Date().toISOString(), fromPhoneNumber: phoneNumber, kind, rawPayload: redact(rawPayload), ...(inboxEventId ? { inboxEventId } : {}) });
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
    const sessions = await this.input.db.query<{ id: string; phone_number: string; role_context: string; current_intent: string; state: string; state_version: number }>(
      "SELECT id, phone_number, role_context, current_intent, state, state_version FROM chat_sessions ORDER BY last_message_at DESC LIMIT 12",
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
      inbound: this.input.capture.inbound.map(redact),
      flow: this.input.capture.flow.map(redact),
      sessions: redact(sessions),
      lifecycle,
      audit,
      orders: orders.map((order) => ({ ...order, buyerStatus: buyerOrderStatus(order.status) })),
      payments,
      homes: { listings: homesListings, searches: homesSearches, matches: homesMatches, introductions: homesIntroductions },
      queues: await queueSnapshot(this.input.db),
    };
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

function renderLabPage(): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="theme-color" content="#126b8e"><title>Neo WhatsApp Lab</title><style>
  :root{color-scheme:light;font-family:Inter,system-ui,sans-serif;background:#f6f4ef;color:#202621}body{margin:0}.shell{max-width:1440px;margin:auto;padding:24px}.intro{display:flex;justify-content:space-between;gap:24px;align-items:start}.lab-brand{display:flex;align-items:center;gap:12px;margin-bottom:8px}.lab-brand img{width:48px;height:48px;object-fit:contain}.intro h1{margin:0;font-size:28px}.intro p{max-width:760px;line-height:1.5}.toolbar{display:flex;flex-wrap:wrap;gap:8px;align-items:end;margin:14px 0}.toolbar label{min-width:140px;font-size:13px}.toolbar button{align-self:end}.grid{display:grid;grid-template-columns:1fr 1fr;gap:18px}.card{background:#fff;border:1px solid #e0ddd6;border-radius:16px;padding:16px;box-shadow:0 4px 18px #342d210a}.card h2{font-size:18px;margin:0 0 12px}.messages{height:480px;overflow:auto;display:flex;flex-direction:column;gap:10px}.message{border-radius:12px;padding:10px;background:#f1f5ef}.message.outbound{background:#e9f5e7}.message small{display:block;color:#667269;margin-bottom:4px}.message button,.flow button{margin:4px 6px 0 0}.composer{display:flex;gap:8px;margin-top:12px}.composer input{flex:1}button{border:0;border-radius:8px;background:#14532d;color:#fff;padding:9px 12px;font:inherit;cursor:pointer}button.secondary{background:#e9ece7;color:#25342a}input,select,textarea{box-sizing:border-box;width:100%;padding:9px;border:1px solid #c9d0c6;border-radius:7px;font:inherit}.debug{margin-top:18px}.debug pre{max-height:280px;overflow:auto;background:#172019;color:#d5f2db;border-radius:10px;padding:12px;font-size:12px}.modal{position:fixed;inset:0;background:#17201988;display:flex;align-items:center;justify-content:center;padding:18px}.hidden{display:none}.flow{background:#fff;width:min(560px,100%);max-height:90vh;overflow:auto;border-radius:18px;padding:20px}.flow h3{margin-top:0}.flow label{display:block;margin:12px 0 5px}.option{display:flex;gap:8px;align-items:center;margin:6px 0}.option input{width:auto}.notice{padding:9px 12px;border-radius:8px;background:#fff3cd;color:#6b4f00}.status{font-size:13px;color:#526154}.image{max-width:100%;border-radius:10px}@media(max-width:900px){.grid{grid-template-columns:1fr}.shell{padding:12px}.messages{height:360px}}
  </style></head><body><main class="shell"><section class="intro"><div><h1>Neo WhatsApp Lab</h1><p>Local test renderer. Messages enter Neo through a Meta-shaped signed webhook, then traverse the durable inbox, worker, Platform, Commerce, and capture-only provider. The Flow UI uses the canonical checkout asset and the encrypted Neo Flow endpoint; it is not proof of WhatsApp-client compatibility.</p></div><button id="payment-confirm" data-testid="lab-payment-confirm">Confirm latest test payment</button></section><section class="toolbar"><label>Scenario<select id="scenario" data-testid="lab-scenario"><option value="fresh">Fresh world</option><option value="commerce">Commerce</option><option value="homes">Homes</option></select></label><button id="scenario-select" data-testid="lab-select-scenario">Select scenario</button><button id="lab-reset" class="secondary" data-testid="lab-reset">Reset isolated Lab</button><label>Conversation<select id="conversation" data-testid="lab-conversation"><option value="all">All conversations</option><option value="buyer">Buyer</option><option value="seller">Seller</option><option value="homes-mover">Homes mover</option><option value="homes-seeker">Homes seeker</option><option value="homes-seeker-b">Homes seeker B</option></select></label><label>Inject diagnostic<select id="failure" data-testid="lab-failure"><option value="none">None</option><option value="provider_timeout">Provider timeout</option><option value="ambiguous_provider_result">Ambiguous provider result</option><option value="queue_retry">Queue retry</option><option value="dead_lettered_command">Dead-lettered command</option><option value="delivery_unavailable">Unavailable delivery quote</option></select></label><button id="failure-arm" data-testid="lab-arm-failure">Arm next real action</button></section><p id="status" class="status">Loading deterministic Lab world…</p><section class="grid"><article class="card conversation-card" data-conversation="buyer"><h2>Buyer</h2><div id="buyer-messages" class="messages" data-testid="lab-buyer-messages"></div><form class="composer" data-phone="+2348090000102"><input aria-label="Buyer message" data-testid="lab-buyer-input" placeholder="Try: I need black loafers size 42" required><button data-testid="lab-send-buyer">Send</button></form></article><article class="card conversation-card" data-conversation="seller"><h2>Seller</h2><div id="seller-messages" class="messages" data-testid="lab-seller-messages"></div><form class="composer" data-phone="+2348090000101"><input aria-label="Seller message" data-testid="lab-seller-input" placeholder="Try: View orders" required><button data-testid="lab-send-seller">Send</button></form></article></section><section class="card debug"><h2>Inspectable state</h2><label>Evidence filter<select id="inspector-filter" data-testid="lab-inspector-filter"><option value="all">All evidence</option><option value="inbound">Inbound</option><option value="outbound">Outbound</option><option value="flow">Flow</option><option value="state">State</option><option value="lifecycle">Lifecycle</option><option value="audit">Audit</option><option value="queue">Queue</option><option value="error">Errors</option></select></label><p class="status">Sanitized inbound/outbound payloads, Flow exchanges, sessions, lifecycle events, audit events, queue state, and injected diagnostic outcomes.</p><pre id="debug" data-testid="lab-debug"></pre></section></main><section id="flow-modal" class="modal hidden" role="dialog" aria-modal="true" aria-label="WhatsApp Flow test renderer"><div class="flow"><button id="flow-close" class="secondary">Close</button><button id="flow-back" class="secondary">Back</button><div id="flow-content" data-testid="lab-flow-screen"></div></div></section><script>
  const state={snapshot:null,flow:null}; const $=s=>document.querySelector(s); const json=async(url,options={})=>{const r=await fetch(url,{headers:{'content-type':'application/json'},...options});const p=await r.json();if(!r.ok||p.ok===false)throw new Error(p.error||'Lab request failed');return p}; const setStatus=v=>$('#status').textContent=v;
  function renderLabBrand(){const scenario=state.snapshot?.scenario||'fresh';const brand=scenario==='homes'?{name:'Neo Homes Lab',mark:'/assets/brand/homes/neo-homes-mark.png',color:'#10a99a'}:scenario==='commerce'?{name:'Neo Commerce Lab',mark:'/assets/brand/commerce/neo-commerce-mark.png',color:'#ef5b24'}:{name:'Neo WhatsApp Lab',mark:'/assets/brand/neo/neo-mark.png',color:'#126b8e'};const intro=document.querySelector('.intro>div');const title=intro?.querySelector('h1');if(!intro||!title)return;let mark=$('#lab-brand-mark');if(!mark){const wrap=document.createElement('div');wrap.className='lab-brand';wrap.dataset.testid='lab-brand';mark=document.createElement('img');mark.id='lab-brand-mark';mark.dataset.testid='lab-brand-mark';wrap.append(mark);title.before(wrap);wrap.append(title)}mark.src=brand.mark;mark.alt=brand.name;title.textContent=brand.name;document.title=brand.name;document.querySelector('meta[name="theme-color"]')?.setAttribute('content',brand.color)}
  const value=(raw,data,form={})=>{if(typeof raw!=='string')return raw;const m=raw.match(/^\\$\\{(data|form)\\.([^}]+)\\}$/);if(m)return (m[1]==='data'?data:form)[m[2]]??'';return raw.replace(/\\$\\{data\\.([^}]+)\\}/g,(_,k)=>String(data[k]??''));};
  const appendText=(parent,tag,text)=>{if(!text)return;const e=document.createElement(tag);e.textContent=text;parent.append(e)};
  function controlsFor(message){const i=message.interactive;if(!i)return [];if(i.type==='button')return i.buttons.map(v=>({title:v.title,id:v.id}));if(i.type==='list')return i.sections.flatMap(s=>s.rows).map(v=>({title:v.title,id:v.id}));return []}
  async function action(outboundId,actionId){setStatus('Sending the actual interactive reply…');await json('/api/interactions',{method:'POST',body:JSON.stringify({outboundId,actionId})});await refresh()}
  async function product(outboundId,catalogId,retailerId){setStatus('Selecting the actual product reference…');await json('/api/products',{method:'POST',body:JSON.stringify({outboundId,catalogId,retailerId})});await refresh()}
  async function openFlow(outboundId){const result=await json('/api/flows/open',{method:'POST',body:JSON.stringify({outboundId})});state.flow={id:result.flowId,asset:result.asset,response:result.response};$('#flow-modal').classList.remove('hidden');renderFlow()}
  function renderMessage(message,target){const card=document.createElement('div');card.className='message outbound';appendText(card,'small',message.messageType+' · '+new Date(message.sentAt).toLocaleTimeString());appendText(card,'div',message.body);if(message.mediaUrl){const img=document.createElement('img');img.className='image';img.src=message.mediaUrl;img.alt='Neo media';card.append(img)}const i=message.interactive;if(i?.type==='flow'){const b=document.createElement('button');b.textContent=i.buttonText||'Open Flow';b.onclick=()=>openFlow(message.id);card.append(b)}else if(i?.type==='cta_url'){const a=document.createElement('a');a.href=i.url;a.textContent=i.buttonText;a.target='_blank';card.append(a)}else if(i?.type==='product'||i?.type==='product_list'){const entries=i.type==='product'?[i.productRetailerId]:i.sections.flatMap(s=>s.productRetailerIds);entries.forEach(id=>{const b=document.createElement('button');b.textContent='Select '+id;b.onclick=()=>product(message.id,i.catalogId,id);card.append(b)})}else controlsFor(message).forEach(control=>{const b=document.createElement('button');b.textContent=control.title;b.onclick=()=>action(message.id,control.id);card.append(b)});target.append(card)}
  const homesPeople=[{id:'homes-mover',phone:'+2348090000111',title:'Homes mover',placeholder:'Try: I’m moving out'},{id:'homes-seeker',phone:'+2348090000112',title:'Homes seeker',placeholder:'Try: i need a place'},{id:'homes-seeker-b',phone:'+2348090000113',title:'Homes seeker B',placeholder:'Try: looking for a two-bedroom flat'}];
  function ensureLabParticipants(){const description=document.querySelector('.intro p');if(description)description.textContent='Local test renderer. Messages enter Neo through a Meta-shaped signed webhook, then traverse the durable inbox, worker, Platform, and the exact Commerce or separately routed Homes runtime. The Flow renderer remains for canonical Commerce assets; no Homes Flow asset is configured.';[['+2348090000102',$('#buyer-messages')],['+2348090000101',$('#seller-messages')]].forEach(([phone,target])=>target.dataset.messagesFor=phone);const grid=$('.grid');homesPeople.forEach(person=>{if($('#'+person.id+'-messages'))return;const card=document.createElement('article');card.className='card conversation-card';card.dataset.conversation=person.id;card.innerHTML='<h2>'+person.title+'</h2><div id="'+person.id+'-messages" class="messages" data-testid="lab-'+person.id+'-messages" data-messages-for="'+person.phone+'"></div><form class="composer" data-phone="'+person.phone+'"><input aria-label="'+person.title+' message" data-testid="lab-'+person.id+'-input" placeholder="'+person.placeholder+'" required><button data-testid="lab-send-'+person.id+'">Send</button></form><form class="lab-location" data-phone="'+person.phone+'"><label>Share location (latitude)<input name="latitude" type="number" step="0.000001" value="9.076500" required></label><label>Longitude<input name="longitude" type="number" step="0.000001" value="7.398600" required></label><label>Safe label<input name="name" value="Gwarinpa, Abuja"></label><button type="submit" data-testid="lab-share-location-'+person.id+'">Share location</button></form><form class="lab-media" data-phone="'+person.phone+'"><label>Attachment<select name="mediaType"><option value="image">Photo</option><option value="video">Walkthrough video</option></select></label><label>Caption<input name="caption" value="interior"></label><button type="submit" data-testid="lab-attach-media-'+person.id+'">Attach media</button></form>';grid.append(card)});}
  function inboundText(message){const raw=message.rawPayload.entry?.[0]?.changes?.[0]?.value?.messages?.[0]||{};return raw.text?.body||raw.image?.caption||raw.video?.caption||raw.location?.name||raw.location?.address||'interactive response'}
  function renderMessages(phone,target){target.replaceChildren();const inbound=(state.snapshot.inbound||[]).filter(m=>m.fromPhoneNumber===phone);const outbound=(state.snapshot.outbound||[]).filter(m=>m.toPhoneNumber===phone);[...inbound.map(m=>({...m,direction:'in'})),...outbound.map(m=>({...m,direction:'out'}))].sort((a,b)=>a.sentAt.localeCompare(b.sentAt)).forEach(m=>{if(m.direction==='out')renderMessage(m,target);else{const d=document.createElement('div');d.className='message';appendText(d,'small','inbound · '+m.kind);appendText(d,'div',inboundText(m));target.append(d)}});target.scrollTop=target.scrollHeight}
  function applyConversationSelection(){const selected=$('#conversation').value;document.querySelectorAll('.conversation-card').forEach(card=>card.hidden=selected!=='all'&&card.dataset.conversation!==selected)}
  function inspectorRedact(value){if(Array.isArray(value))return value.map(inspectorRedact);if(!value||typeof value!=='object')return value;return Object.fromEntries(Object.entries(value).map(([key,nested])=>{if(/(?:token|secret|authorization|private_key|phone|wa_id|email|nin|address|recipient|landmark|instruction|mediaurl)/i.test(key)||/^(?:from|to|body|caption|name|text)$/i.test(key))return [key,'[redacted]'];if(/^(?:latitude|longitude)$/i.test(key))return [key,'[private]'];return [key,inspectorRedact(nested)]}))}
  function inspectorSnapshot(){const s=state.snapshot;const filter=$('#inspector-filter').value;const all=inspectorRedact({diagnostics:s.diagnostics,inbound:s.inbound,outbound:s.outbound,flow:s.flow,sessions:s.sessions,lifecycle:s.lifecycle,audit:s.audit,orders:s.orders,payments:s.payments,homes:s.homes,queues:s.queues});if(filter==='all')return all;if(filter==='state')return {sessions:all.sessions,orders:all.orders,payments:all.payments,homes:all.homes};if(filter==='error')return {diagnostics:all.diagnostics,failedLifecycle:all.lifecycle.filter(e=>e.outcome==='failed'||e.outcome==='blocked'),queues:all.queues};return {[filter]:all[filter]}}
  async function refresh(){ensureLabParticipants();bindLabControls();state.snapshot=await json('/api/snapshot');renderLabBrand();$('#scenario').value=state.snapshot.scenario;applyConversationSelection();document.querySelectorAll('[data-messages-for]').forEach(target=>renderMessages(target.dataset.messagesFor,target));$('#debug').textContent=JSON.stringify(inspectorSnapshot(),null,2);setStatus('Lab ready. '+state.snapshot.outbound.length+' captured outbound message(s).')}
  function componentList(layout){return layout?.children||[]};function options(source,data){const v=value(source,data);return Array.isArray(v)?v:[]};function field(component,data,form){const label=document.createElement('label');label.textContent=value(component.label,data);const name=component.name;let input;if(component.type==='TextArea'){input=document.createElement('textarea')}else if(component.type==='Dropdown'){input=document.createElement('select');const blank=document.createElement('option');blank.value='';blank.textContent='Choose';input.append(blank);options(component['data-source'],data).forEach(o=>{const x=document.createElement('option');x.value=o.id;x.textContent=o.title;input.append(x)})}else{input=document.createElement('input');input.type=component['input-type']||'text'}input.name=name;input.value=value(component['init-value'],data);if(component.required)input.required=true;label.append(input);form.append(label)}
  function choice(component,data,form){const label=document.createElement('label');label.textContent=value(component.label,data);form.append(label);const selected=value(component['init-value'],data);options(component['data-source'],data).forEach(o=>{const wrap=document.createElement('label');wrap.className='option';const input=document.createElement('input');input.type=component.type==='CheckboxGroup'?'checkbox':'radio';input.name=component.name;input.value=o.id;input.checked=Array.isArray(selected)?selected.includes(o.id):selected===o.id;wrap.append(input,document.createTextNode(o.title));form.append(wrap)})}
  function renderFlow(){const {asset,response}=state.flow;const screen=asset.screens.find(s=>s.id===response.screen);const root=$('#flow-content');root.replaceChildren();if(!screen){appendText(root,'p','Unsupported Flow screen '+response.screen);return}$('#flow-back').disabled=!['OFFERS','COMPARE','DETAIL','PRODUCTS','CART','ADDRESS','DELIVERY','PAYMENT','REVIEW'].includes(screen.id);appendText(root,'p','TEST RENDERER · '+screen.id);appendText(root,'h2',screen.title||screen.id);const form=document.createElement('form');componentList(screen.layout).forEach(c=>renderComponent(c,response.data,form));form.onsubmit=async e=>{e.preventDefault();const footer=componentList(screen.layout).find(c=>c.type==='Footer');if(!footer)return;const values={};const fd=new FormData(form);for(const [k,v] of fd.entries()){if(Object.hasOwn(values,k))values[k]=[].concat(values[k],v);else values[k]=v}const payload={};for(const [k,v] of Object.entries(footer['on-click-action'].payload||{}))payload[k]=value(v,response.data,values);try{if(footer['on-click-action'].name==='complete'){await json('/api/flows/complete',{method:'POST',body:JSON.stringify({flowId:state.flow.id})});$('#flow-modal').classList.add('hidden');await refresh();return}const next=await json('/api/flows/exchange',{method:'POST',body:JSON.stringify({flowId:state.flow.id,action:'data_exchange',data:payload})});state.flow.response=next.response;renderFlow()}catch(error){appendText(root,'p',error.message)}};root.append(form)}
  function renderComponent(c,data,form){if(c.type==='If'){if(value(c.condition,data)) (c.then||[]).forEach(x=>renderComponent(x,data,form));return}if(['TextHeading','TextSubheading'].includes(c.type)){appendText(form,'h3',value(c.text,data));return}if(['TextBody','TextCaption'].includes(c.type)){appendText(form,'p',value(c.text,data));return}if(c.type==='Image'){const img=document.createElement('img');img.className='image';img.src=value(c.src,data);img.alt=value(c['alt-text'],data);form.append(img);return}if(['TextInput','TextArea','Dropdown'].includes(c.type)){field(c,data,form);return}if(['CheckboxGroup','RadioButtonsGroup'].includes(c.type)){choice(c,data,form);return}if(c.type==='Footer'){const b=document.createElement('button');b.type='submit';b.textContent=c.label;form.append(b);return}const error=document.createElement('p');error.className='notice';error.textContent='UNSUPPORTED TEST RENDERER COMPONENT: '+String(c.type||'unknown');form.append(error)}
  function bindLabControls(){document.querySelectorAll('.composer:not([data-bound])').forEach(form=>{form.dataset.bound='true';form.onsubmit=async e=>{e.preventDefault();const input=form.querySelector('input');try{setStatus('Sending a signed Meta-shaped inbound message…');await json('/api/messages',{method:'POST',body:JSON.stringify({phoneNumber:form.dataset.phone,text:input.value})});input.value='';await refresh()}catch(error){setStatus(error.message)}}});document.querySelectorAll('.lab-location:not([data-bound])').forEach(form=>{form.dataset.bound='true';form.onsubmit=async e=>{e.preventDefault();const values=new FormData(form);try{setStatus('Sharing a signed WhatsApp location…');await json('/api/locations',{method:'POST',body:JSON.stringify({phoneNumber:form.dataset.phone,latitude:Number(values.get('latitude')),longitude:Number(values.get('longitude')),name:values.get('name')})});await refresh()}catch(error){setStatus(error.message)}}});document.querySelectorAll('.lab-media:not([data-bound])').forEach(form=>{form.dataset.bound='true';form.onsubmit=async e=>{e.preventDefault();const values=new FormData(form);try{setStatus('Attaching capture-only WhatsApp media…');await json('/api/media',{method:'POST',body:JSON.stringify({phoneNumber:form.dataset.phone,mediaType:values.get('mediaType'),caption:values.get('caption')})});await refresh()}catch(error){setStatus(error.message)}}})};$('#conversation').onchange=applyConversationSelection;$('#inspector-filter').onchange=()=>{$('#debug').textContent=JSON.stringify(inspectorSnapshot(),null,2)};$('#scenario-select').onclick=async()=>{try{await json('/api/scenario',{method:'POST',body:JSON.stringify({scenario:$('#scenario').value})});setStatus('Scenario selected. Use a conversation and send a real message to exercise it.');await refresh()}catch(error){setStatus(error.message)}};$('#lab-reset').onclick=async()=>{try{setStatus('Resetting only this validated idle Lab database…');await json('/api/reset',{method:'POST',body:'{}'});state.flow=null;await refresh()}catch(error){setStatus(error.message)}};$('#failure-arm').onclick=async()=>{try{await json('/api/failures',{method:'POST',body:JSON.stringify({failure:$('#failure').value})});setStatus('Diagnostic armed for the next matching real runtime action.');await refresh()}catch(error){setStatus(error.message)}};$('#payment-confirm').onclick=async()=>{try{setStatus('Emitting deterministic test payment confirmation…');await json('/api/payments/confirm',{method:'POST',body:'{}'});await refresh()}catch(error){setStatus(error.message)}};$('#flow-close').onclick=()=>$('#flow-modal').classList.add('hidden');$('#flow-back').onclick=async()=>{if(!state.flow)return;const root=$('#flow-content');try{const next=await json('/api/flows/exchange',{method:'POST',body:JSON.stringify({flowId:state.flow.id,action:'BACK',data:state.flow.response.data})});state.flow.response=next.response;renderFlow()}catch(error){appendText(root,'p',error.message)}};refresh().catch(error=>setStatus(error.message));setInterval(()=>void refresh().catch(error=>setStatus(error.message)),750);
  </script></body></html>`;
}

function redact(value: unknown): JsonRecord {
  const redactValue = (candidate: unknown): unknown => {
    if (Array.isArray(candidate)) return candidate.map(redactValue);
    if (!candidate || typeof candidate !== "object") return candidate;
    return Object.fromEntries(Object.entries(candidate as JsonRecord).map(([key, nested]) => {
      if (/(?:token|secret|authorization|private_key|phone|wa_id|email|nin|address|recipient|landmark|instruction|mediaurl)/i.test(key)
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
