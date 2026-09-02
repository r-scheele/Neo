import assert from "node:assert/strict";
import test from "node:test";

import { documentationResponseForPath } from "../src/documentation";
import { readEnv } from "../src/env";
import { createOpenApiDocument, serializeOpenApiDocument, validateOpenApiDocument } from "../src/openapi";

const env = readEnv({
  APP_ENV: "test",
  APP_URL: "https://app.withneo.app",
  PUBLIC_SITE_URL: "https://shop.withneo.app",
  API_URL: "https://api.withneo.app",
  DOCS_URL: "https://docs.withneo.app",
  DATABASE_URL: "postgresql://neo:neo@127.0.0.1:5432/neo_test",
});

test("OpenAPI contract covers the public HTTP boundary with stable operation IDs", () => {
  const document = createOpenApiDocument(env);
  const result = validateOpenApiDocument(document);

  assert.equal(result.paths, 13);
  assert.equal(result.operations, 14);
  assert.ok(result.schemas >= 10);
  assert.equal(document.jsonSchemaDialect, "https://spec.openapis.org/oas/3.1/dialect/base");
  assert.deepEqual(document.servers, [{ url: "https://api.withneo.app", description: "test API origin" }]);
  assert.equal(document.paths["/health"]?.get?.operationId, "getHealth");
  assert.equal(document.paths["/webhooks/whatsapp"]?.get?.operationId, "verifyWhatsAppWebhook");
  assert.equal(document.paths["/webhooks/whatsapp"]?.post?.operationId, "receiveWhatsAppWebhook");
  assert.equal(document.paths["/webhooks/whatsapp/flows"]?.post?.operationId, "exchangeWhatsAppFlowData");
  assert.equal(document.paths["/webhooks/fisco"]?.post?.operationId, "receiveFiscoWebhook");
  assert.equal(document.paths["/webhooks/paystack"]?.post?.operationId, "receivePaystackWebhook");
  assert.match(JSON.stringify(document.components.schemas.ProviderHealthResponse), /"certification":\{"type":"array"/);
});

test("every callback operation declares request authentication and durable acknowledgement", () => {
  const document = createOpenApiDocument(env);
  const callbackPaths = Object.entries(document.paths).filter(([path]) => path.startsWith("/webhooks/"));

  for (const [path, pathItem] of callbackPaths) {
    const operation = pathItem.post;
    assert.ok(operation, path);
    assert.ok(operation.security?.length, path);
    assert.ok(operation.requestBody, path);
    assert.ok(operation.responses["200"], path);
    assert.ok(operation.responses["401"], path);
  }

  assert.deepEqual(document.paths["/webhooks/sendbox"]?.post?.security, [
    { SendboxWebhookSignature: [] },
    { SendboxCallbackToken: [] },
  ]);
});

test("the documentation server publishes the same valid OpenAPI JSON used by Swagger UI", () => {
  const serialized = serializeOpenApiDocument(env);
  const response = documentationResponseForPath(env, "/openapi.json");

  assert.equal(response.status, 200);
  assert.match(response.contentType, /^application\/json/);
  assert.deepEqual(JSON.parse(response.body), JSON.parse(serialized));
  assert.doesNotMatch(serialized, /sk_live_|BEGIN PRIVATE KEY|postgres\.internal/);
});
