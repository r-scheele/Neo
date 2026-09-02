import { apiUrl, docsUrl, publicSiteUrl, type RuntimeEnv } from "./env";

export const OPENAPI_VERSION = "2026-09-02";

type HttpMethod = "get" | "post";

export type OpenApiOperation = {
  operationId: string;
  tags: string[];
  summary: string;
  description?: string;
  security?: Array<Record<string, string[]>>;
  parameters?: unknown[];
  requestBody?: unknown;
  responses: Record<string, unknown>;
};

export type OpenApiDocument = {
  openapi: string;
  jsonSchemaDialect: string;
  info: Record<string, unknown> & { title: string; version: string };
  servers: Array<{ url: string; description: string }>;
  externalDocs: { description: string; url: string };
  tags: Array<{ name: string; description: string }>;
  paths: Record<string, Partial<Record<HttpMethod, OpenApiOperation>>>;
  components: {
    securitySchemes: Record<string, unknown>;
    schemas: Record<string, unknown>;
    responses: Record<string, unknown>;
  };
};

export type OpenApiValidationResult = {
  operations: number;
  paths: number;
  schemas: number;
};

const REQUIRED_PATHS = [
  "/",
  "/health",
  "/ready",
  "/health/providers",
  "/health/queues",
  "/webhooks/whatsapp",
  "/webhooks/whatsapp/flows",
  "/webhooks/fisco",
  "/webhooks/payout",
  "/webhooks/paystack",
  "/webhooks/flutterwave",
  "/webhooks/kwik",
  "/webhooks/sendbox",
] as const;

const reference = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const jsonContent = (name: string) => ({ "application/json": { schema: reference(name) } });
const jsonResponse = (description: string, name: string) => ({ description, content: jsonContent(name) });
const textResponse = (description: string) => ({ description, content: { "text/plain": { schema: { type: "string" } } } });
const requestBody = (description: string, name: string) => ({ required: true, description, content: jsonContent(name) });
const sharedError = (name: "BadRequest" | "Unauthorized" | "Forbidden" | "RateLimited" | "PayloadTooLarge" | "InternalError") => ({ $ref: `#/components/responses/${name}` });

function callbackResponses(options: { rateLimited?: boolean } = {}): Record<string, unknown> {
  return {
    "200": jsonResponse("The signed event was acknowledged. Duplicate delivery is safe and reported explicitly.", "WebhookAcknowledgement"),
    "400": sharedError("BadRequest"),
    "401": sharedError("Unauthorized"),
    "413": sharedError("PayloadTooLarge"),
    ...(options.rateLimited ? { "429": sharedError("RateLimited") } : {}),
    "500": sharedError("InternalError"),
  };
}

export function createOpenApiDocument(env: RuntimeEnv): OpenApiDocument {
  const serverUrl = apiUrl(env).replace(/\/$/, "");
  const documentationUrl = openApiDocumentationUrl(env);
  const logoUrl = new URL("/assets/brand/neo/neo-logo.png", docsUrl(env)).toString();

  return {
    openapi: "3.1.0",
    jsonSchemaDialect: "https://spec.openapis.org/oas/3.1/dialect/base",
    info: {
      title: "Neo provider API",
      version: OPENAPI_VERSION,
      summary: "Monitoring and signed provider callback contract for Neo.",
      description: "Neo is a WhatsApp-first commerce service. This contract intentionally documents only the machine-facing HTTP boundary: service health, readiness, operational summaries, provider verification, and signed callbacks. Buyer, seller, creator, and operator journeys are WhatsApp or protected server-rendered web flows rather than a public CRUD API. Callback availability does not imply that the related provider capability is enabled or certified.",
      contact: { name: "Neo engineering documentation", url: documentationUrl },
      license: { name: "Proprietary" },
      "x-logo": { url: logoUrl, altText: "Neo" },
    },
    servers: [{
      url: serverUrl,
      description: env.APP_ENV === "production" ? "Production API origin" : `${env.APP_ENV} API origin`,
    }],
    externalDocs: { description: "Neo engineering documentation", url: documentationUrl },
    tags: [
      { name: "Service", description: "API discovery, liveness, and database-backed readiness." },
      { name: "Operations", description: "Public-safe provider and durable-queue summaries for operators." },
      { name: "WhatsApp", description: "Meta verification and signed WhatsApp callback receipt." },
      { name: "Payments", description: "Signed Paystack and Flutterwave payment or adjustment callbacks." },
      { name: "Logistics", description: "Signed Kwik and Sendbox shipment-tracking callbacks." },
      { name: "Payouts", description: "Signed payout-provider transfer callbacks. Live transfer enablement remains separately gated." },
      { name: "Merchant systems", description: "Signed merchant-system callbacks used to refresh provider-owned projections." },
    ],
    paths: {
      "/": {
        get: {
          operationId: "getApiIndex",
          tags: ["Service"],
          summary: "Discover the Neo API",
          description: "Returns canonical links for health, readiness, and engineering documentation when requested on the configured API host.",
          responses: {
            "200": jsonResponse("API discovery document.", "ApiIndex"),
            "500": sharedError("InternalError"),
          },
        },
      },
      "/health": {
        get: {
          operationId: "getHealth",
          tags: ["Service"],
          summary: "Check service liveness and beta state",
          description: "Reports process liveness plus public-safe environment and closed-beta state. A successful response does not prove database readiness or provider certification.",
          responses: {
            "200": jsonResponse("The process is live.", "HealthResponse"),
            "500": sharedError("InternalError"),
          },
        },
      },
      "/ready": {
        get: {
          operationId: "getReadiness",
          tags: ["Service"],
          summary: "Check database-backed readiness",
          description: "Executes a lightweight database query. Deployment health checks should use this operation.",
          responses: {
            "200": jsonResponse("The process can reach its database.", "OkResponse"),
            "500": sharedError("InternalError"),
          },
        },
      },
      "/health/providers": {
        get: {
          operationId: "getProviderHealth",
          tags: ["Operations"],
          summary: "Inspect provider configuration and public certification health",
          description: "Returns selected provider names, public-safe exact-target certification state, and in-process observations. It excludes credentials and private certification evidence.",
          responses: {
            "200": jsonResponse("Provider configuration and observed health.", "ProviderHealthResponse"),
            "500": sharedError("InternalError"),
          },
        },
      },
      "/health/queues": {
        get: {
          operationId: "getQueueHealth",
          tags: ["Operations"],
          summary: "Inspect durable inbox and outbox counts",
          description: "Returns counts by queue state and the oldest unfinished timestamps. It does not return payloads or customer data.",
          responses: {
            "200": jsonResponse("Public-safe durable queue snapshot.", "QueueHealthResponse"),
            "500": sharedError("InternalError"),
          },
        },
      },
      "/webhooks/whatsapp": {
        get: {
          operationId: "verifyWhatsAppWebhook",
          tags: ["WhatsApp"],
          summary: "Complete Meta webhook verification",
          description: "Meta calls this operation during callback registration. Neo returns the supplied challenge only when mode, challenge, and the configured verification token match.",
          security: [{ MetaVerifyToken: [] }],
          parameters: [
            { name: "hub.mode", in: "query", required: true, schema: { type: "string", const: "subscribe" }, description: "Meta verification mode." },
            { name: "hub.challenge", in: "query", required: true, schema: { type: "string" }, description: "Opaque challenge that Neo echoes after verification." },
          ],
          responses: {
            "200": textResponse("The verified Meta challenge."),
            "403": sharedError("Forbidden"),
            "429": sharedError("RateLimited"),
            "500": sharedError("InternalError"),
          },
        },
        post: {
          operationId: "receiveWhatsAppWebhook",
          tags: ["WhatsApp"],
          summary: "Receive a signed WhatsApp event",
          description: "Verifies the signature against the raw body, normalizes a message or delivery-status event, durably records it before work, and acknowledges duplicates safely. Status-only callbacks are acknowledged as ignored after verification.",
          security: [{ MetaWebhookSignature: [] }, { NeoWhatsAppSignature: [] }],
          requestBody: requestBody("Provider-owned Meta webhook envelope. The signature is calculated over the exact raw JSON bytes.", "MetaWebhookEnvelope"),
          responses: callbackResponses(),
        },
      },
      "/webhooks/whatsapp/flows": {
        post: {
          operationId: "exchangeWhatsAppFlowData",
          tags: ["WhatsApp"],
          summary: "Exchange encrypted buyer-checkout Flow data",
          description: "Accepts Meta's signed encrypted data-exchange envelope for the default-off buyer_checkout@1 Flow. Neo decrypts and validates the request, performs authoritative read or quote work, and encrypts the response. Flow completion can stage a cart and pending confirmation only; it cannot create an order, payment, inventory reservation, or shipment.",
          security: [{ MetaWebhookSignature: [] }],
          requestBody: requestBody("Meta encrypted WhatsApp Flow data-exchange envelope. The signature covers the exact raw JSON bytes.", "MetaFlowDataExchangeEnvelope"),
          responses: {
            "200": { description: "Encrypted Flow data-exchange response.", content: { "text/plain": { schema: { type: "string", description: "Base64-encoded AES-GCM ciphertext." } } } },
            "400": sharedError("BadRequest"),
            "401": sharedError("Unauthorized"),
            "421": sharedError("BadRequest"),
            "427": sharedError("BadRequest"),
            "432": sharedError("Unauthorized"),
            "413": sharedError("PayloadTooLarge"),
            "429": sharedError("RateLimited"),
            "500": sharedError("InternalError"),
          },
        },
      },
      "/webhooks/fisco": {
        post: {
          operationId: "receiveFiscoWebhook",
          tags: ["Merchant systems"],
          summary: "Receive a signed Fisco inventory event",
          description: "Available only when the Fisco adapter and one matching merchant connection are configured. Neo verifies the HMAC-SHA256 signature over the exact raw body, binds business_id to that connection, durably stores the event, and deduplicates by event id before updating the provider projection.",
          security: [{ FiscoWebhookSignature: [] }],
          requestBody: requestBody("Fisco-owned inventory lifecycle envelope. The signature covers the exact raw JSON bytes.", "FiscoWebhookEnvelope"),
          responses: {
            ...callbackResponses(),
            "404": jsonResponse("The Fisco adapter or webhook capability is not configured.", "ErrorResponse"),
            "503": jsonResponse("The matching merchant-system connection is unavailable.", "ErrorResponse"),
          },
        },
      },
      "/webhooks/payout": {
        post: {
          operationId: "receivePayoutWebhook",
          tags: ["Payouts"],
          summary: "Receive a signed payout-transfer event",
          description: "The selected payout adapter must verify and parse the callback. The disabled production adapter accepts no callbacks. Receipt does not enable payout delivery.",
          security: [{ PayoutWebhookSignature: [] }, { PaystackWebhookSignature: [] }],
          requestBody: requestBody("Normalized payout-provider transfer event.", "PayoutWebhookEnvelope"),
          responses: callbackResponses({ rateLimited: true }),
        },
      },
      "/webhooks/paystack": {
        post: {
          operationId: "receivePaystackWebhook",
          tags: ["Payments", "Payouts"],
          summary: "Receive a signed Paystack event",
          description: "Available when Paystack is selected. Supports payment confirmation/failure, Pay with Transfer rejection, refund/dispute events, and signed payout-transfer events from Paystack's single configured webhook URL.",
          security: [{ PaystackWebhookSignature: [] }],
          requestBody: requestBody("Paystack payment, adjustment, or payout-transfer envelope. The signature is calculated over the exact raw JSON bytes.", "PaymentWebhookEnvelope"),
          responses: callbackResponses({ rateLimited: true }),
        },
      },
      "/webhooks/flutterwave": {
        post: {
          operationId: "receiveFlutterwaveWebhook",
          tags: ["Payments"],
          summary: "Receive a signed Flutterwave event",
          description: "Available only when Flutterwave is the selected payment adapter. The current signature header is preferred; the documented legacy verification header remains accepted by the adapter.",
          security: [{ FlutterwaveWebhookSignature: [] }, { FlutterwaveLegacySignature: [] }],
          requestBody: requestBody("Flutterwave payment, refund, or chargeback event envelope.", "PaymentWebhookEnvelope"),
          responses: callbackResponses({ rateLimited: true }),
        },
      },
      "/webhooks/kwik": {
        post: {
          operationId: "receiveKwikWebhook",
          tags: ["Logistics"],
          summary: "Receive a signed Kwik tracking event",
          description: "Available only when Kwik is the selected logistics adapter. Verified events enter the durable inbox before shipment and order state are synchronized.",
          security: [{ KwikWebhookSignature: [] }, { KwikLegacyWebhookSignature: [] }],
          requestBody: requestBody("Kwik-owned shipment tracking event.", "LogisticsWebhookEnvelope"),
          responses: callbackResponses({ rateLimited: true }),
        },
      },
      "/webhooks/sendbox": {
        post: {
          operationId: "receiveSendboxWebhook",
          tags: ["Logistics"],
          summary: "Receive an authenticated Sendbox tracking event",
          description: "Available only when Sendbox is the selected logistics adapter. Prefer the signature header; the provider callback-token query form is retained for provider compatibility and must be treated as a secret.",
          security: [{ SendboxWebhookSignature: [] }, { SendboxCallbackToken: [] }],
          requestBody: requestBody("Sendbox-owned shipment tracking event.", "LogisticsWebhookEnvelope"),
          responses: callbackResponses({ rateLimited: true }),
        },
      },
    },
    components: {
      securitySchemes: {
        MetaVerifyToken: { type: "apiKey", in: "query", name: "hub.verify_token", description: "Server-configured Meta verification token. Never place a real value in shared examples or logs." },
        MetaWebhookSignature: { type: "apiKey", in: "header", name: "x-hub-signature-256", description: "Meta HMAC signature over the exact raw body." },
        NeoWhatsAppSignature: { type: "apiKey", in: "header", name: "x-neo-whatsapp-signature", description: "Compatibility signature header for the selected WhatsApp adapter." },
        FiscoWebhookSignature: { type: "apiKey", in: "header", name: "x-fisco-signature", description: "Lowercase hexadecimal HMAC-SHA256 signature over the exact raw request body." },
        PayoutWebhookSignature: { type: "apiKey", in: "header", name: "x-neo-payout-signature", description: "Signature verified by the selected payout adapter." },
        PaystackWebhookSignature: { type: "apiKey", in: "header", name: "x-paystack-signature", description: "Paystack HMAC signature over the exact raw body." },
        FlutterwaveWebhookSignature: { type: "apiKey", in: "header", name: "flutterwave-signature", description: "Current Flutterwave webhook signature." },
        FlutterwaveLegacySignature: { type: "apiKey", in: "header", name: "verif-hash", description: "Legacy Flutterwave verification header accepted for compatibility." },
        KwikWebhookSignature: { type: "apiKey", in: "header", name: "x-kwik-signature", description: "Kwik webhook signature." },
        KwikLegacyWebhookSignature: { type: "apiKey", in: "header", name: "x-kwik-webhook-signature", description: "Alternate Kwik webhook signature header." },
        SendboxWebhookSignature: { type: "apiKey", in: "header", name: "x-sendbox-signature", description: "Preferred Sendbox callback signature header." },
        SendboxCallbackToken: { type: "apiKey", in: "query", name: "token", description: "Provider callback token retained for Sendbox compatibility. Treat it as a secret." },
      },
      schemas: {
        OkResponse: {
          type: "object",
          additionalProperties: false,
          required: ["ok"],
          properties: { ok: { type: "boolean", const: true } },
        },
        ErrorResponse: {
          type: "object",
          additionalProperties: false,
          required: ["ok", "error"],
          properties: { ok: { type: "boolean", const: false }, error: { type: "string" } },
        },
        ApiIndex: {
          type: "object",
          additionalProperties: false,
          required: ["name", "status", "health", "ready", "docs"],
          properties: {
            name: { type: "string", const: "Neo API" },
            status: { type: "string", const: "ok" },
            health: { type: "string", format: "uri", example: `${serverUrl}/health` },
            ready: { type: "string", format: "uri", example: `${serverUrl}/ready` },
            docs: { type: "string", format: "uri", example: documentationUrl },
          },
        },
        HealthResponse: {
          type: "object",
          additionalProperties: false,
          required: ["ok", "appEnv", "applicationRelease", "providerEnvironment", "mockProvidersEnabled", "closedBeta"],
          properties: {
            ok: { type: "boolean", const: true },
            appEnv: { type: "string", enum: ["local", "test", "staging", "production"] },
            applicationRelease: { type: "string", description: "Immutable non-secret build or commit label reported by the running process." },
            providerEnvironment: { type: "string", description: "Non-secret exact-target environment label used for provider evidence." },
            mockProvidersEnabled: { type: "boolean" },
            closedBeta: {
              type: "object",
              additionalProperties: false,
              required: ["enabled", "testerCount", "linkEnrollment", "sandboxLogistics", "sandboxPayouts"],
              properties: {
                enabled: { type: "boolean" },
                testerCount: { type: "integer", minimum: 0 },
                linkEnrollment: { type: "boolean" },
                sandboxLogistics: { type: "boolean" },
                sandboxPayouts: { type: "boolean" },
              },
            },
          },
        },
        ProviderHealthResponse: {
          type: "object",
          additionalProperties: false,
          required: ["ok", "configured", "certification", "observed"],
          properties: {
            ok: { type: "boolean", const: true },
            configured: {
              type: "object",
              additionalProperties: false,
              required: ["ai", "identity", "logistics", "merchantSystem", "payment", "whatsapp"],
              properties: Object.fromEntries(["ai", "identity", "logistics", "merchantSystem", "payment", "whatsapp"].map((name) => [name, { type: "string" }])),
            },
            certification: { type: "array", description: "Public-safe exact-target certification summaries.", items: reference("ProviderCertificationHealth") },
            observed: { type: "array", items: reference("ProviderObservation") },
          },
        },
        ProviderCertificationHealth: {
          type: "object",
          additionalProperties: false,
          required: ["capability", "provider", "required", "certified"],
          properties: {
            capability: { type: "string", enum: ["whatsapp", "meta_catalogue", "payment", "refund", "logistics", "object_storage", "payout"] },
            provider: { type: "string" },
            required: { type: "boolean" },
            certified: { type: "boolean" },
            expiresAt: { type: "string", format: "date-time" },
          },
        },
        ProviderObservation: {
          type: "object",
          additionalProperties: false,
          required: ["provider", "operationCount", "successCount", "errorCount"],
          properties: {
            provider: { type: "string" },
            operationCount: { type: "integer", minimum: 0 },
            successCount: { type: "integer", minimum: 0 },
            errorCount: { type: "integer", minimum: 0 },
            lastEventAt: { type: "string", format: "date-time" },
            lastOk: { type: "boolean" },
            lastOperation: { type: "string" },
            lastStatus: { type: "integer" },
            lastError: { type: "string" },
          },
        },
        QueueHealthResponse: {
          type: "object",
          additionalProperties: false,
          required: ["ok", "inbox", "outbox"],
          properties: {
            ok: { type: "boolean", const: true },
            inbox: { $ref: "#/components/schemas/QueueCounts" },
            outbox: { $ref: "#/components/schemas/QueueCounts" },
            oldestInboxAt: { type: "string", format: "date-time" },
            oldestOutboxAt: { type: "string", format: "date-time" },
          },
        },
        QueueCounts: { type: "object", additionalProperties: { type: "integer", minimum: 0 } },
        WebhookAcknowledgement: {
          type: "object",
          additionalProperties: false,
          required: ["ok"],
          properties: {
            ok: { type: "boolean", const: true },
            duplicate: { type: "boolean", description: "True when the durable event already existed." },
            inboxEventId: { type: "string", format: "uuid", description: "Opaque durable receipt identifier." },
            ignored: { type: "boolean", description: "True for an acknowledged WhatsApp status event that requires no conversation work." },
          },
        },
        MetaWebhookEnvelope: {
          type: "object",
          required: ["object", "entry"],
          properties: {
            object: { type: "string", example: "whatsapp_business_account" },
            entry: { type: "array", items: { type: "object", additionalProperties: true } },
          },
          additionalProperties: true,
          description: "Provider-owned Meta envelope. Neo accepts supported message and status change shapes and keeps the raw payload private.",
        },
        MetaFlowDataExchangeEnvelope: {
          type: "object",
          additionalProperties: false,
          required: ["encrypted_flow_data", "encrypted_aes_key", "initial_vector"],
          properties: {
            encrypted_flow_data: { type: "string", description: "Base64-encoded AES-GCM encrypted Flow request." },
            encrypted_aes_key: { type: "string", description: "Base64-encoded RSA-OAEP encrypted session key." },
            initial_vector: { type: "string", description: "Base64-encoded AES-GCM initialization vector." },
          },
        },
        FiscoWebhookEnvelope: {
          type: "object",
          additionalProperties: false,
          required: ["id", "type", "created_at", "business_id", "data"],
          properties: {
            id: { type: "string", example: "evt_example" },
            type: { type: "string", enum: ["test.ping", "inventory.created", "inventory.updated", "inventory.deleted", "inventory.low_stock"] },
            created_at: { type: "string", format: "date-time" },
            business_id: { type: "string", example: "business_example" },
            data: { type: "object", additionalProperties: true },
          },
          description: "Provider-owned Fisco envelope. The current adapter handles test pings and item-level inventory lifecycle events only.",
        },
        PaymentWebhookEnvelope: {
          type: "object",
          properties: {
            event: { type: "string", description: "Paystack event name." },
            type: { type: "string", description: "Flutterwave event name." },
            id: { oneOf: [{ type: "string" }, { type: "integer" }] },
            data: { type: "object", additionalProperties: true },
          },
          additionalProperties: true,
          description: "Provider-owned payment, adjustment, or Paystack payout-transfer envelope. Exact supported event families are described on each operation.",
        },
        LogisticsWebhookEnvelope: {
          type: "object",
          properties: {
            id: { type: "string" },
            event_id: { type: "string" },
            trackingNumber: { type: "string" },
            tracking_code: { type: "string" },
            status: { type: "string" },
            status_code: { type: "string" },
          },
          additionalProperties: true,
          description: "Provider-owned tracking envelope. Field names vary by the selected logistics adapter.",
        },
        PayoutWebhookEnvelope: {
          type: "object",
          additionalProperties: true,
          required: ["eventId", "status", "amount", "currency", "occurredAt"],
          properties: {
            eventId: { type: "string" },
            status: { type: "string", enum: ["pending", "succeeded", "failed"] },
            providerReference: { type: "string" },
            idempotencyKey: { type: "string" },
            amount: { type: "integer", minimum: 0, description: "Amount in integer minor units." },
            currency: { type: "string", const: "NGN" },
            occurredAt: { type: "string", format: "date-time" },
          },
        },
      },
      responses: {
        BadRequest: jsonResponse("Malformed payload, unsupported event, or callback/provider mismatch.", "ErrorResponse"),
        Unauthorized: jsonResponse("The callback signature or authentication token is invalid.", "ErrorResponse"),
        Forbidden: jsonResponse("The verification token or requested operation is not permitted.", "ErrorResponse"),
        RateLimited: {
          ...jsonResponse("The request exceeded the configured boundary. Retry after the number of seconds in the response header.", "ErrorResponse"),
          headers: { "Retry-After": { description: "Seconds until the rate-limit window permits another request.", schema: { type: "integer", minimum: 1 } } },
        },
        PayloadTooLarge: jsonResponse("The request body exceeded the six-megabyte server limit.", "ErrorResponse"),
        InternalError: jsonResponse("The request could not be completed.", "ErrorResponse"),
      },
    },
  };
}

export function serializeOpenApiDocument(env: RuntimeEnv): string {
  return `${JSON.stringify(createOpenApiDocument(env), null, 2)}\n`;
}

export function validateOpenApiDocument(document: OpenApiDocument): OpenApiValidationResult {
  const issues: string[] = [];
  const operationIds = new Set<string>();
  let operations = 0;

  if (document.openapi !== "3.1.0") issues.push("The contract must use OpenAPI 3.1.0.");
  if (document.info.version !== OPENAPI_VERSION) issues.push("The contract version must match the current API documentation release.");
  if (!document.info.title.includes("Neo")) issues.push("The contract title must retain Neo branding.");
  if (!document.info["x-logo"]) issues.push("The contract must include the Neo logo metadata.");
  if (document.servers.length !== 1) issues.push("The contract must expose exactly one environment-specific API server.");

  for (const requiredPath of REQUIRED_PATHS) {
    if (!document.paths[requiredPath]) issues.push(`Missing public HTTP path: ${requiredPath}`);
  }

  for (const [path, pathItem] of Object.entries(document.paths)) {
    if (!path.startsWith("/")) issues.push(`OpenAPI path must start with a slash: ${path}`);
    for (const method of ["get", "post"] as const) {
      const operation = pathItem[method];
      if (!operation) continue;
      operations += 1;
      if (operationIds.has(operation.operationId)) issues.push(`Duplicate operationId: ${operation.operationId}`);
      operationIds.add(operation.operationId);
      if (!operation.tags.length) issues.push(`Missing tags on ${method.toUpperCase()} ${path}`);
      if (!operation.responses["200"]) issues.push(`Missing 200 response on ${method.toUpperCase()} ${path}`);
      if (method === "post" && path.startsWith("/webhooks/")) {
        if (!operation.requestBody) issues.push(`Missing request body on ${method.toUpperCase()} ${path}`);
        if (!operation.security?.length) issues.push(`Missing callback security on ${method.toUpperCase()} ${path}`);
      }
    }
  }

  if (operations !== 14) issues.push(`Expected 14 documented operations, found ${operations}.`);
  const serialized = JSON.stringify(document);
  for (const forbidden of ["sk_live_", "sk_test_", "BEGIN PRIVATE KEY", "CLOSED_BETA_INVITE_TOKEN=", "postgres.internal"]) {
    if (serialized.includes(forbidden)) issues.push(`Potential secret-bearing OpenAPI text: ${forbidden}`);
  }

  if (issues.length) throw new Error(`OpenAPI validation failed:\n- ${issues.join("\n- ")}`);
  return { operations, paths: Object.keys(document.paths).length, schemas: Object.keys(document.components.schemas).length };
}

function openApiDocumentationUrl(env: RuntimeEnv): string {
  const documentation = new URL(docsUrl(env));
  const publicOrigin = new URL(publicSiteUrl(env)).origin;
  return documentation.origin === publicOrigin
    ? new URL("/docs", documentation).toString().replace(/\/$/, "")
    : documentation.toString().replace(/\/$/, "");
}
