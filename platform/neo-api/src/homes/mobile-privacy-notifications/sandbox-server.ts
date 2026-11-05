import { createServer } from "node:http";

import { openDatabase, runMigrations, type AppDatabase } from "../../shared/db";
import { readEnv } from "../../shared/env";
import { mockWhatsAppProvider } from "../../shared/whatsapp-provider";
import { createHomesMobileRouter } from "../homes-mobile-router";
import { HOMES_PRIVACY_NOTIFICATIONS_FEATURE_HANDLER } from "./routes";

// Local preview uses the canonical challenge/session router with a mock sender.
export async function startHomesSandboxServer(options: {
  databaseUrl: string;
  port: number;
  schema?: string;
  dropSchemaOnClose?: boolean;
}): Promise<{ server: ReturnType<typeof createServer>; db: AppDatabase }> {
  const env = readEnv({ APP_ENV: "test", DATABASE_URL: options.databaseUrl });
  const db = openDatabase(options.databaseUrl, { schema: options.schema, dropSchemaOnClose: options.dropSchemaOnClose });
  try { await runMigrations(db); } catch (error) { await db.close(); throw error; }
  const router = createHomesMobileRouter({
    db, env, whatsappProvider: mockWhatsAppProvider,
    featureHandlers: [HOMES_PRIVACY_NOTIFICATIONS_FEATURE_HANDLER],
  });
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const handled = await router.handle({
        req, res, url, method: req.method ?? "GET", pathname: url.pathname, db, env,
      });
      if (!handled) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "not_found" }));
      }
    } catch {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "preview_request_failed" }));
    }
  });
  await new Promise<void>((resolve) => server.listen(options.port, "127.0.0.1", resolve));
  return { server, db };
}

if (process.argv[1]?.endsWith("sandbox-server.ts")) {
  if (process.env.HOMES_MOBILE_SANDBOX !== "1" || !process.env.DATABASE_URL || !process.env.NEO_TEST_POSTGRES_SCHEMA) {
    throw new Error("Preview requires HOMES_MOBILE_SANDBOX=1, DATABASE_URL and an isolated NEO_TEST_POSTGRES_SCHEMA.");
  }
  const { server, db } = await startHomesSandboxServer({
    databaseUrl: process.env.DATABASE_URL,
    schema: process.env.NEO_TEST_POSTGRES_SCHEMA,
    port: Number(process.env.PORT ?? 9096),
  });
  console.log("Homes privacy preview listening on loopback with canonical mock verification.");
  const shutdown = () => server.close(() => { void db.close().then(() => process.exit(0)); });
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
