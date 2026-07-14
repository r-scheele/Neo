import { createServer, type IncomingMessage } from "node:http";

import { openDatabase, runMigrations, type AppDatabase } from "./db";
import { apiUrl, docsUrl, isFullyMocked, publicSiteUrl, readEnv, type RuntimeEnv } from "./env";
import { createIdentityProviderFromEnv, type IdentityProvider } from "./identity";
import { createObservability, type Observability } from "./observability";
import { createPaymentProviderFromEnv } from "./payments";
import { createLogisticsProviderFromEnv, processTrackingWebhook, type LogisticsProvider } from "./shipments";
import { createUploadStorageFromEnv, type UploadStorage } from "./uploads";
import { renderDocumentationHomePage, webResponseForRequest } from "./web";
import {
  createConversationPlannerFromEnv,
  createMetaWhatsAppProviderFromEnv,
  ingestWhatsAppWebhook,
  isMetaWhatsAppNonMessageWebhook,
  processWhatsAppPaymentWebhook,
  type WhatsAppProvider,
} from "./whatsapp";

const MAX_REQUEST_BODY_BYTES = 6_000_000;
const AUTH_RATE_LIMIT = { max: 10, name: "auth", windowMs: 60_000 };
const WEBHOOK_RATE_LIMIT = { max: 120, name: "webhook", windowMs: 60_000 };

type RateLimitBucket = {
  count: number;
  resetAt: number;
};

type RateLimitRule = typeof AUTH_RATE_LIMIT;

export function createAppServer(input: { db?: AppDatabase; env?: RuntimeEnv; observability?: Observability; uploadStorage?: UploadStorage; identityProvider?: IdentityProvider; logisticsProvider?: LogisticsProvider; whatsappProvider?: WhatsAppProvider } = {}) {
  const env = input.env ?? readEnv();
  const db = input.db ?? openDatabase(env.DATABASE_URL);
  const ownsDb = !input.db;
  const observability = input.observability ?? createObservability({ enabled: env.APP_ENV !== "test" });
  const uploadStorage = input.uploadStorage ?? createUploadStorageFromEnv(env);
  const identityProvider = input.identityProvider ?? createIdentityProviderFromEnv(env);
  const logisticsProvider = input.logisticsProvider ?? createLogisticsProviderFromEnv(env);
  const whatsappProvider = input.whatsappProvider ?? whatsappProviderForEnv(env);
  const rateLimitBuckets = new Map<string, RateLimitBucket>();

  runMigrations(db);

  const server = createServer(async (request, response) => {
    const startedAt = Date.now();
    const url = new URL(request.url ?? "/", env.APP_URL);
    const send = (status: number, contentType: string, body: string | Buffer, headers: Record<string, string> = {}) => {
      observability.recordHttpRequest({
        durationMs: Date.now() - startedAt,
        method: request.method ?? "UNKNOWN",
        path: url.pathname,
        status,
      });
      response.writeHead(status, { "content-type": contentType, ...headers });
      response.end(body);
    };

    try {
      const rateLimit = checkRateLimit(rateLimitBuckets, request, url);
      if (rateLimit) {
        observability.log({
          event: "rate_limit.blocked",
          level: "warn",
          method: request.method ?? "UNKNOWN",
          path: url.pathname,
          remoteAddress: request.socket.remoteAddress,
          rule: rateLimit.rule,
          status: 429,
        });
        send(429, "application/json", JSON.stringify({ ok: false, error: "Too many requests." }), { "Retry-After": String(rateLimit.retryAfterSeconds) });
        return;
      }

      const hostname = requestHostname(request);
      const publicUrl = publicSiteUrl(env);

      if (request.method === "GET" && url.pathname === "/") {
        if (matchesDistinctOrigin(hostname, apiUrl(env), publicUrl)) {
          send(
            200,
            "application/json",
            JSON.stringify({
              name: "Neo API",
              status: "ok",
              health: new URL("/health", apiUrl(env)).toString(),
              ready: new URL("/ready", apiUrl(env)).toString(),
              docs: docsUrl(env),
            }),
          );
          return;
        }

        if (matchesDistinctOrigin(hostname, docsUrl(env), publicUrl)) {
          send(200, "text/html; charset=utf-8", renderDocumentationHomePage(env));
          return;
        }

        if (matchesDistinctOrigin(hostname, env.APP_URL, publicUrl)) {
          send(302, "text/plain; charset=utf-8", "Open Neo at its public site.\n", { Location: publicUrl });
          return;
        }
      }

      if (request.method === "GET" && url.pathname === "/health") {
        send(200, "application/json", JSON.stringify({ ok: true, appEnv: env.APP_ENV, mockProvidersEnabled: isFullyMocked(env) }));
        return;
      }

      if (request.method === "GET" && url.pathname === "/ready") {
        db.prepare("SELECT 1 AS ok").get();
        send(200, "application/json", JSON.stringify({ ok: true }));
        return;
      }

      if (request.method === "GET" && url.pathname === "/health/providers") {
        send(
          200,
          "application/json",
          JSON.stringify({
            ok: true,
            configured: providerConfiguration(env),
            observed: observability.providerHealth(),
          }),
        );
        return;
      }

      if (request.method === "GET" && url.pathname === "/webhooks/whatsapp") {
        const mode = url.searchParams.get("hub.mode");
        const token = url.searchParams.get("hub.verify_token");
        const challenge = url.searchParams.get("hub.challenge");

        if (mode === "subscribe" && token && token === env.META_WHATSAPP_WEBHOOK_VERIFY_TOKEN && challenge) {
          observability.recordProviderEvent({ ok: true, operation: "webhook.verify", provider: "whatsapp", status: 200 });
          send(200, "text/plain; charset=utf-8", challenge);
        } else {
          observability.recordProviderEvent({ ok: false, operation: "webhook.verify", provider: "whatsapp", status: 403, error: "Invalid WhatsApp webhook verification token." });
          send(403, "application/json", JSON.stringify({ ok: false, error: "Invalid WhatsApp webhook verification token." }));
        }
        return;
      }

      if (request.method === "POST" && url.pathname === "/webhooks/whatsapp") {
        const rawBody = await readBody(request);
        const signature = headerValue(request.headers["x-hub-signature-256"]) ?? headerValue(request.headers["x-neo-whatsapp-signature"]);

        try {
          const provider = whatsappProvider;
          if (provider?.name === "meta" && provider.verifyWebhookSignature(rawBody, signature) && isMetaWhatsAppNonMessageWebhook(rawBody)) {
            observability.recordProviderEvent({ ok: true, operation: "webhook.ignored", provider: "whatsapp", status: 200 });
            send(200, "application/json", JSON.stringify({ ok: true, ignored: true }));
            return;
          }
          const result = await ingestWhatsAppWebhook(db, {
            rawBody,
            signature,
            provider,
            conversationPlanner: createConversationPlannerFromEnv(env),
            paymentProvider: env.MOCK_PAYMENT_PROVIDER ? undefined : createPaymentProviderFromEnv(env),
            logisticsProvider,
            appUrl: env.APP_URL,
            metaCatalogId: env.META_COMMERCE_CATALOG_ID,
            addressFlowId: env.META_WHATSAPP_ADDRESS_FLOW_ID,
            verificationFlowId: env.META_WHATSAPP_VERIFICATION_FLOW_ID,
            identityHashSecret: env.AUTH_SESSION_SECRET,
          });
          observability.recordProviderEvent({ ok: true, operation: "webhook.ingest", provider: "whatsapp", status: 202 });
          send(202, "application/json", JSON.stringify({ ok: true, duplicate: result.duplicate, chatSessionId: result.session.id, messageEventId: result.message.id }));
        } catch (error) {
          const status = error instanceof Error && error.message.includes("signature") ? 401 : 400;
          observability.recordProviderEvent({ ok: false, operation: "webhook.ingest", provider: "whatsapp", status, error });
          send(status, "application/json", JSON.stringify({ ok: false, error: error instanceof Error ? error.message : "WhatsApp webhook failed." }));
        }
        return;
      }

      if (request.method === "POST" && url.pathname === "/webhooks/paystack") {
        const rawBody = await readBody(request);
        const signature = headerValue(request.headers["x-paystack-signature"]);

        try {
          const provider = createPaymentProviderFromEnv(env);

          if (provider.name !== "paystack") {
            throw new Error("Paystack webhook requires the Paystack payment provider.");
          }

          const result = await processWhatsAppPaymentWebhook(db, {
            provider,
            whatsappProvider: whatsappProviderForEnv(env),
            payload: { rawBody, signature },
          });
          observability.recordProviderEvent({ ok: true, operation: "webhook.ingest", provider: "paystack", status: 202 });
          send(202, "application/json", JSON.stringify({ ok: true, duplicate: result.duplicate, orderNumber: result.order.orderNumber, paymentId: result.payment.id }));
        } catch (error) {
          const status = error instanceof Error && error.message.includes("signature") ? 401 : 400;
          observability.recordProviderEvent({ ok: false, operation: "webhook.ingest", provider: "paystack", status, error });
          send(status, "application/json", JSON.stringify({ ok: false, error: error instanceof Error ? error.message : "Paystack webhook failed." }));
        }
        return;
      }

      if (request.method === "POST" && url.pathname === "/webhooks/flutterwave") {
        const rawBody = await readBody(request);
        const signature = headerValue(request.headers["flutterwave-signature"]);
        const legacySignature = headerValue(request.headers["verif-hash"]);

        try {
          const provider = createPaymentProviderFromEnv(env);
          if (provider.name !== "flutterwave") throw new Error("Flutterwave webhook requires the Flutterwave payment provider.");
          const result = await processWhatsAppPaymentWebhook(db, {
            provider,
            whatsappProvider: whatsappProviderForEnv(env),
            payload: { rawBody, signature, legacySignature },
          });
          observability.recordProviderEvent({ ok: true, operation: "webhook.ingest", provider: "flutterwave", status: 200 });
          send(200, "application/json", JSON.stringify({ ok: true, duplicate: result.duplicate, orderNumber: result.order.orderNumber, paymentId: result.payment.id }));
        } catch (error) {
          const status = error instanceof Error && error.message.includes("signature") ? 401 : 400;
          observability.recordProviderEvent({ ok: false, operation: "webhook.ingest", provider: "flutterwave", status, error });
          send(status, "application/json", JSON.stringify({ ok: false, error: error instanceof Error ? error.message : "Flutterwave webhook failed." }));
        }
        return;
      }

      if (request.method === "POST" && url.pathname === "/webhooks/kwik") {
        const rawBody = await readBody(request);
        const signature = headerValue(request.headers["x-kwik-signature"]) ?? headerValue(request.headers["x-kwik-webhook-signature"]);
        try {
          const provider = logisticsProvider;
          if (provider.name !== "kwik" || !provider.verifyWebhook?.(rawBody, signature)) throw new Error("Invalid Kwik webhook signature.");
          const result = processTrackingWebhook(db, { provider, payload: JSON.parse(rawBody) });
          observability.recordProviderEvent({ ok: true, operation: "webhook.ingest", provider: "kwik", status: 202 });
          send(202, "application/json", JSON.stringify({ ok: true, duplicate: result.duplicate, orderNumber: result.order.orderNumber, shipmentId: result.shipment.id }));
        } catch (error) {
          const status = error instanceof Error && error.message.includes("signature") ? 401 : 400;
          observability.recordProviderEvent({ ok: false, operation: "webhook.ingest", provider: "kwik", status, error });
          send(status, "application/json", JSON.stringify({ ok: false, error: error instanceof Error ? error.message : "Kwik webhook failed." }));
        }
        return;
      }

      if (request.method === "POST" && url.pathname === "/webhooks/sendbox") {
        const rawBody = await readBody(request);
        const signature = url.searchParams.get("token") ?? headerValue(request.headers["x-sendbox-signature"]);
        try {
          const provider = logisticsProvider;
          if (provider.name !== "sendbox" || !provider.verifyWebhook?.(rawBody, signature)) throw new Error("Invalid Sendbox webhook signature.");
          const result = processTrackingWebhook(db, { provider, payload: JSON.parse(rawBody) });
          observability.recordProviderEvent({ ok: true, operation: "webhook.ingest", provider: "sendbox", status: 200 });
          send(200, "application/json", JSON.stringify({ ok: true, duplicate: result.duplicate, orderNumber: result.order.orderNumber, shipmentId: result.shipment.id }));
        } catch (error) {
          const status = error instanceof Error && error.message.includes("signature") ? 401 : 400;
          observability.recordProviderEvent({ ok: false, operation: "webhook.ingest", provider: "sendbox", status, error });
          send(status, "application/json", JSON.stringify({ ok: false, error: error instanceof Error ? error.message : "Sendbox webhook failed." }));
        }
        return;
      }

      const contentType = headerValue(request.headers["content-type"]);
      const webBody = request.method === "POST" ? await readWebBody(request, contentType) : undefined;
      const webResponse = await webResponseForRequest(db, env, request.method, request.url, webBody, {
        cookie: headerValue(request.headers.cookie),
        contentType,
        uploadStorage,
        identityProvider,
        logisticsProvider,
      });

      if (webResponse) {
        send(webResponse.status, webResponse.contentType, webResponse.body, webResponse.headers);
        return;
      }

      send(200, "text/plain; charset=utf-8", "Neo is running. Check /health or /stores/{store-slug}.\n");
    } catch (error) {
      const status = error instanceof RequestBodyTooLargeError ? 413 : 500;
      observability.log({ event: "http.error", error: error instanceof Error ? error.message : String(error), level: "error", path: url.pathname, status });
      send(status, "application/json", JSON.stringify({ ok: false, error: status === 413 ? "Request body too large." : "Request failed." }));
    }
  });

  if (ownsDb) {
    server.on("close", () => db.close());
  }

  return server;
}

function requestHostname(request: IncomingMessage): string {
  const forwardedHost = headerValue(request.headers["x-forwarded-host"]);
  const host = forwardedHost?.split(",", 1)[0]?.trim() || headerValue(request.headers.host) || "";

  try {
    return new URL(`http://${host}`).hostname.toLowerCase();
  } catch {
    return "";
  }
}

function matchesDistinctOrigin(requestHost: string, targetUrl: string, publicUrl: string): boolean {
  const targetHost = new URL(targetUrl).hostname.toLowerCase();
  const publicHost = new URL(publicUrl).hostname.toLowerCase();
  return targetHost !== publicHost && requestHost === targetHost;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number.parseInt(process.env.PORT ?? "3000", 10);
  const host = process.env.HOST?.trim() || "0.0.0.0";
  const server = createAppServer();

  server.listen(port, host, () => {
    console.log(`Neo running at http://${host}:${port}`);
  });

  const shutdown = (signal: string) => {
    console.log(`${signal} received; closing Neo.`);
    server.close((error) => {
      if (error) {
        console.error(error);
        process.exitCode = 1;
      }
    });
  };

  process.once("SIGTERM", () => shutdown("SIGTERM"));
  process.once("SIGINT", () => shutdown("SIGINT"));
}

async function readBody(request: IncomingMessage): Promise<string> {
  return (await readBodyBuffer(request)).toString("utf8");
}

function readWebBody(request: IncomingMessage, contentType: string | undefined): Promise<string | Buffer> {
  return contentType?.toLowerCase().startsWith("multipart/form-data") ? readBodyBuffer(request) : readBody(request);
}

function readBodyBuffer(request: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let tooLarge = false;

    request.on("data", (chunk) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      // ponytail: server-mediated uploads stay small; switch to direct-to-object uploads when larger media matters.
      bytes += buffer.byteLength;
      if (bytes > MAX_REQUEST_BODY_BYTES) {
        tooLarge = true;
        return;
      }
      chunks.push(buffer);
    });
    request.on("end", () => {
      if (tooLarge) {
        reject(new RequestBodyTooLargeError());
        return;
      }

      resolve(Buffer.concat(chunks));
    });
    request.on("error", reject);
  });
}

class RequestBodyTooLargeError extends Error {
  constructor() {
    super(`Request body exceeds ${MAX_REQUEST_BODY_BYTES} bytes.`);
  }
}

function checkRateLimit(
  buckets: Map<string, RateLimitBucket>,
  request: IncomingMessage,
  url: URL,
): { retryAfterSeconds: number; rule: string } | undefined {
  const rule = rateLimitRule(request.method, url.pathname);

  if (!rule) {
    return undefined;
  }

  const now = Date.now();
  const remoteAddress = request.socket.remoteAddress ?? "unknown";
  const key = `${rule.name}:${remoteAddress}:${request.method ?? "UNKNOWN"}:${url.pathname}`;
  const existing = buckets.get(key);
  const bucket = existing && existing.resetAt > now ? existing : { count: 0, resetAt: now + rule.windowMs };

  // ponytail: in-process limiter; move to proxy/Redis when Neo runs multiple app instances.
  bucket.count += 1;
  buckets.set(key, bucket);

  if (bucket.count <= rule.max) {
    return undefined;
  }

  return { retryAfterSeconds: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)), rule: rule.name };
}

function rateLimitRule(method: string | undefined, pathname: string): RateLimitRule | undefined {
  if ((method === "POST" && (pathname === "/seller/claim" || pathname === "/admin/claim")) || (method === "GET" && (pathname === "/seller/verify" || pathname === "/admin/verify"))) {
    return AUTH_RATE_LIMIT;
  }

  if ((method === "GET" || method === "POST") && pathname === "/webhooks/whatsapp") {
    return WEBHOOK_RATE_LIMIT;
  }

  if (method === "POST" && pathname === "/webhooks/paystack") {
    return WEBHOOK_RATE_LIMIT;
  }

  if (method === "POST" && pathname === "/webhooks/flutterwave") return WEBHOOK_RATE_LIMIT;

  if (method === "POST" && pathname === "/webhooks/kwik") return WEBHOOK_RATE_LIMIT;
  if (method === "POST" && pathname === "/webhooks/sendbox") return WEBHOOK_RATE_LIMIT;

  return undefined;
}

function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function whatsappProviderForEnv(env: RuntimeEnv) {
  return env.MOCK_WHATSAPP_PROVIDER ? undefined : createMetaWhatsAppProviderFromEnv(env);
}

function providerConfiguration(env: RuntimeEnv) {
  return {
    ai: env.MOCK_AI_PROVIDER ? "mock" : (env.AI_DRAFT_PROVIDER ?? "openai"),
    identity: env.MOCK_IDENTITY_PROVIDER ? "mock" : (env.IDENTITY_PROVIDER ?? "paystack"),
    logistics: env.MOCK_LOGISTICS_PROVIDER ? "mock" : (env.LOGISTICS_PROVIDER ?? "kwik"),
    payment: env.MOCK_PAYMENT_PROVIDER ? "mock" : (env.PAYMENT_PROVIDER ?? "paystack"),
    whatsapp: env.MOCK_WHATSAPP_PROVIDER ? "mock" : "meta",
  };
}
