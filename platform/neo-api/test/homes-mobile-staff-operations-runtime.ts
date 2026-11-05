import { createServer } from "node:http";
import { once } from "node:events";
import { createUser } from "../src/commerce/commerce";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import { readEnv } from "../src/shared/env";
import type { WhatsAppProvider } from "../src/shared/whatsapp-contracts";
import { createHomesMobileRouter } from "../src/homes/homes-mobile-router";
import { createHomesAccessProduct } from "../src/homes/homes-access";
import { createOrResumeHomesListingDraft, reportHomesListing } from "../src/homes/homes-listings";
import { handleHomesStaffOperationsRoute } from "../src/homes/mobile-staff-operations/routes";

/** Disposable PostgreSQL and canonical mock-provider sign-in, never an authentication bypass. */
export async function startStaffTestRuntime(port = 0) {
  const db = openTestDatabase();
  await runMigrations(db);
  const env = readEnv({ APP_ENV: "test", PROVIDER_MODE: "mock", DATABASE_URL: process.env.NEO_TEST_POSTGRES_URL });
  const staff = await createUser(db, { phoneNumber: "+2348000000901", roles: ["super_admin"], name: "Local Staff QA" });
  await createUser(db, { phoneNumber: "+2348000000902", roles: ["support_admin"], name: "Local Support QA" });
  const ordinaryPhone = "+2348000000904";
  const tenantId = "neo-homes";
  const draft = await createOrResumeHomesListingDraft(db, { tenantId, actorId: ordinaryPhone, phoneNumber: ordinaryPhone, conversationIdentity: `whatsapp:${ordinaryPhone}`, sourceRouteId: "homes-primary", sourceEventId: "local-qa-draft", traceId: "local-qa" });
  await db.execute("UPDATE homes_listings SET area_label = 'Local QA Central', apartment_type = 'one_bedroom' WHERE id = $1", [draft.listing.id]);
  await reportHomesListing(db, { tenantId, listingId: draft.listing.id, reporterParticipantId: draft.participant.id, reason: "Local QA rent discrepancy", details: "Disposable test report for staff review.", sourceEventId: "local-qa-report" });
  await createHomesAccessProduct(db, { tenantId, code: "local-qa-day", version: 1, durationHours: 24, benefits: ["instant_alerts"], status: "active" });
  const whatsappProvider = { name: "mock", sendMessage: async () => { throw new Error("External sends are disabled in staff QA."); } } as unknown as WhatsAppProvider;
  const router = createHomesMobileRouter({ db, env, whatsappProvider, featureHandlers: [handleHomesStaffOperationsRoute] });
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      const handled = await router.handle({ req, res, url, method: req.method || "GET", pathname: url.pathname, db, env });
      if (!handled) { res.writeHead(404); res.end(); }
    } catch { if (!res.headersSent) res.writeHead(500); res.end(); }
  });
  server.listen(port, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); if (!address || typeof address === "string") throw new Error("HTTP server did not bind.");
  return { db, staff, draft, env, url: `http://127.0.0.1:${address.port}`, close: async () => { server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); await db.close(); } };
}

if (process.argv.includes("--serve")) {
  const runtime = await startStaffTestRuntime(9098);
  console.log("Disposable staff QA server listening on 127.0.0.1:9098; mock-provider canonical sign-in only.");
  const stop = async () => { await runtime.close(); process.exit(0); };
  process.once("SIGINT", () => void stop()); process.once("SIGTERM", () => void stop());
}
