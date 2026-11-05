import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomBytes, randomUUID } from "node:crypto";

import { openDatabase, runMigrations, type AppDatabase } from "../../shared/db";
import { readEnv } from "../../shared/env";
import { mockWhatsAppProvider } from "../../shared/whatsapp-provider";
import { createHomesMobileRouter } from "../homes-mobile-router";
import {
  createSandboxHomesAccessCheckoutProvider,
  getHomesAccessCheckout,
  type HomesAccessWebhookEvent,
} from "./access-pass-checkout";
import { createHomesAccessPassRoutes } from "./access-pass-http";
import { upsertHomesAccessOffer } from "./access-pass-offers";

// A local preview harness for the mobile app. It runs the real feature routes
// against a disposable PostgreSQL schema with the sandbox payment provider, so
// a native preview shows real records and a real signed callback flow. It is
// never part of the deployed service: the host mounts the same routes with the
// certified provider.

const TENANT_ID = "neo-homes";
const SCHEMA = process.env.HOMES_ACCESS_PREVIEW_SCHEMA ?? "homes_access_preview_r4";
const PORT = Number(process.env.HOMES_ACCESS_PREVIEW_PORT ?? 9097);
const SANDBOX_SECRET = process.env.HOMES_ACCESS_PREVIEW_SECRET || randomBytes(32).toString("hex");

async function seed(db: AppDatabase): Promise<void> {
  await upsertHomesAccessOffer(db, {
    tenantId: TENANT_ID,
    code: "urgency-24h",
    version: 1,
    durationHours: 24,
    benefits: ["instant_alerts", "priority_processing"],
    amountMinorUnits: 500_000,
    currency: "NGN",
    title: "24-hour urgency pass",
    summary: "Your match alerts skip the standard wait while the pass is active.",
    sortOrder: 1,
    status: "active",
  });
  await upsertHomesAccessOffer(db, {
    tenantId: TENANT_ID,
    code: "urgency-7d",
    version: 1,
    durationHours: 168,
    benefits: ["instant_alerts", "early_access", "priority_processing", "additional_active_searches"],
    amountMinorUnits: 2_000_000,
    currency: "NGN",
    title: "7-day urgency pass",
    summary: "A week of instant alerts, early access and priority processing.",
    sortOrder: 2,
    status: "active",
  });
  await upsertHomesAccessOffer(db, {
    tenantId: TENANT_ID,
    code: "urgency-30d",
    version: 1,
    durationHours: 720,
    benefits: ["instant_alerts", "early_access", "priority_processing", "additional_active_searches"],
    amountMinorUnits: 6_000_000,
    currency: "NGN",
    title: "30-day urgency pass",
    summary: "A month of instant alerts, early access and priority processing.",
    sortOrder: 3,
    status: "active",
  });
  console.log("[homes-access-preview] seeded sandbox offers; sign in through the shared local verification flow");
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += Buffer.byteLength(chunk);
    if (size > 64 * 1024) throw new Error("Preview request is too large.");
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function main(): Promise<void> {
  const databaseUrl = process.env.NEO_TEST_POSTGRES_URL ?? process.env.POSTGRES_DATABASE_URL;
  if (!databaseUrl) throw new Error("NEO_TEST_POSTGRES_URL or POSTGRES_DATABASE_URL is required for the access pass preview.");
  if (!/^homes_access_preview(?:_[a-z0-9_]+)?$/.test(SCHEMA)) throw new Error("Use an access-pass preview schema only.");
  const previewDb = openDatabase(databaseUrl, { schema: SCHEMA, dropSchemaOnClose: false });
  await runMigrations(previewDb);
  await seed(previewDb);
  const sandbox = createSandboxHomesAccessCheckoutProvider({ secret: SANDBOX_SECRET });
  const routes = createHomesAccessPassRoutes({
    db: previewDb,
    tenantId: TENANT_ID,
    enabled: true,
    provider: sandbox.provider,
    verifier: sandbox.verifier,
    webhookCallbackUrl: `http://127.0.0.1:${PORT}/api/homes/access-passes/webhook`,
  });
  const env = readEnv({ APP_ENV: "test", APP_URL: `http://127.0.0.1:${PORT}`, MOCK_WHATSAPP_PROVIDER: "true", MOCK_PAYMENT_PROVIDER: "true", HOMES_URGENCY_ACCESS_ENABLED: "true" });
  const router = createHomesMobileRouter({
    db: previewDb,
    env,
    whatsappProvider: mockWhatsAppProvider,
    featureHandlers: [async (ctx) => {
      const mount = "/api/homes/access-passes";
      if (ctx.pathname !== mount && !ctx.pathname.startsWith(`${mount}/`)) return false;
      const session = await ctx.requireSession();
      const sandboxPrefix = `${mount}/sandbox/`;
      if (ctx.pathname.startsWith(sandboxPrefix)) {
        if (ctx.method !== "POST") { ctx.sendJson(405, { error: "Use POST for sandbox actions." }); return true; }
        const action = ctx.pathname.slice(sandboxPrefix.length);
        if (!["pay", "refund", "fail"].includes(action)) { ctx.sendJson(404, { error: "Sandbox action was not found." }); return true; }
        const checkoutId = ctx.url.searchParams.get("checkoutId") ?? "";
        const checkout = await getHomesAccessCheckout(previewDb, { tenantId: session.tenantId, participantId: session.participantId, checkoutId });
        if (!checkout) { ctx.sendJson(404, { error: "Checkout was not found." }); return true; }
        const type: HomesAccessWebhookEvent["type"] = action === "refund" ? "payment_reversed" : action === "fail" ? "payment_failed" : "payment_confirmed";
        const signed = sandbox.signEvent({
          eventId: `sandbox-${randomUUID()}`, type, checkoutReference: checkoutId,
          providerReference: sandbox.providerReferenceFor(checkoutId), amountMinorUnits: checkout.amountMinorUnits,
          currency: checkout.currency, occurredAt: new Date().toISOString(),
        });
        const result = await routes({ method: "POST", path: "/webhook", headers: signed.headers, body: signed.rawBody });
        ctx.sendJson(result.status, result.body);
        return true;
      }
      const result = await routes({
        method: ctx.method,
        path: ctx.pathname.slice(mount.length) || "/",
        participantId: session.participantId,
        ...(ctx.method === "POST" ? { body: await ctx.readJsonBody() } : {}),
      });
      ctx.sendJson(result.status, result.body);
      return true;
    }],
  });

  const server = createServer((incoming: IncomingMessage, response: ServerResponse) => {
    void (async () => {
      const url = new URL(incoming.url ?? "/", `http://127.0.0.1:${PORT}`);
      const headers: Record<string, string | undefined> = {};
      for (const [key, value] of Object.entries(incoming.headers)) headers[key.toLowerCase()] = Array.isArray(value) ? value[0] : value;


      if (url.pathname === "/api/homes/access-passes/webhook") {
        const result = await routes({ method: incoming.method ?? "POST", path: "/webhook", headers, body: await readBody(incoming) });
        response.writeHead(result.status, { "content-type": "application/json" });
        response.end(JSON.stringify(result.body));
        return;
      }
      if (await router.handle({ req: incoming, res: response, url, pathname: url.pathname, method: incoming.method ?? "GET", db: previewDb, env })) return;
      response.writeHead(404, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "Not found." }));
    })().catch((error: unknown) => {
      response.writeHead(500, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: error instanceof Error ? error.message : "Unknown error" }));
    });
  });

  server.listen(PORT, "127.0.0.1", () => {
    console.log(`[homes-access-preview] listening on http://127.0.0.1:${PORT}/api/homes/access-passes (schema ${SCHEMA})`);
  });
  const stop = async () => {
    server.close();
    await previewDb.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void stop());
  process.on("SIGTERM", () => void stop());
}

await main();
