import { createServer } from "node:http";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUploadStorageFromEnv } from "../src/shared/uploads";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import type { RuntimeEnv } from "../src/shared/env";
import { mockWhatsAppProvider } from "../src/shared/whatsapp-provider";
import { createHomesMobileRouter } from "../src/homes/homes-mobile-router";
import { getOrCreateHomesParticipant } from "../src/homes/homes-listings";
import { inspectionTrustFeatureHandler, requestInspection, confirmInspectionBooking, submitInspectionEvidence, submitInspectionReport, resolveInspectionActor, publishInspectionAgentSlots } from "../src/homes/mobile-inspection-trust/index";
import { seedAgent, seedListing, storage as fixtureStorage, TENANT } from "./homes-mobile-inspection-trust-fixture";

// Explicitly isolated local fixtures. Authentication still uses real challenge/verify endpoints.
if (process.env.INSPECTION_TRUST_LOCAL_QA !== "1" || !process.env.INSPECTION_QA_MANIFEST) throw new Error("Set the isolated QA flag and manifest path.");
const privateUploadDir = await mkdtemp(join(tmpdir(), "homes-inspection-qa-"));
const env: RuntimeEnv = { APP_ENV: "test", APP_URL: "http://127.0.0.1:9095", PROCESS_ROLE: "web", RUN_LIVE_INTEGRATION_TESTS: false, MOCK_WHATSAPP_PROVIDER: true, MOCK_PAYMENT_PROVIDER: true, MOCK_LOGISTICS_PROVIDER: true, MOCK_AI_PROVIDER: true, MOCK_IDENTITY_PROVIDER: true, MOCK_UPLOAD_PROVIDER: true, PRIVATE_UPLOAD_DIR: privateUploadDir };
const storage = createUploadStorageFromEnv(env);
const db = openTestDatabase();
await runMigrations(db);
const now = new Date();
const at = (hours: number) => new Date(now.getTime() + hours * 3_600_000).toISOString();
const guestPhone = "+2348000019011";
const strangerPhone = "+2348000019012";
const listing = await seedListing(db, "+2348000019001", "Gwarinpa, Abuja");
const emptyListing = await seedListing(db, "+2348000019002", "Kano");
await db.execute("UPDATE homes_listings SET expires_at = $1", [at(24 * 365)]);
// These fixture records reference the fixture file. New uploads use only their own persisted bytes.
for (const media of await db.query<{ storage_key: string; content_type: string }>("SELECT storage_key,content_type FROM homes_listing_media")) {
  await storage.put(media.storage_key, { contentType: media.content_type, data: await fixtureStorage.get(media.storage_key) });
}
const supply = await seedAgent(db, { phone: "+2348000019010", name: "Local test inspector", city: "Abuja", serviceArea: "Abuja" });
for (let index = 0; index < supply.slots.length; index++) {
  const start = index === 2 ? -2 : (index + 1) * 24;
  await db.execute("UPDATE homes_inspection_agent_slots SET starts_at = $1, ends_at = $2 WHERE id = $3", [at(start), at(start + 1), supply.slots[index]!.id]);
}
await db.execute("UPDATE homes_inspection_agents SET approved_at = $1, approval_expires_at = $2", [at(-24), at(24 * 365)]);
async function actor(phone: string) {
  const participant = await getOrCreateHomesParticipant(db, { tenantId: TENANT, phoneNumber: phone });
  return await resolveInspectionActor(db, { tenantId: TENANT, participantId: participant.id });
}
const guest = await actor(guestPhone);
const stranger = await actor(strangerPhone);
const inspector = await actor("+2348000019010");
const completed = await requestInspection(db, guest, { listingId: listing.id, agentId: supply.agent.id, scope: "Local QA condition check", sourceEventId: "preview-completed-request", traceId: "local-qa", now: at(-3) });
const { booking } = await confirmInspectionBooking(db, guest, { requestId: completed.id, slotId: supply.slots[2]!.id, expectedQuoteVersion: 1, sourceEventId: "preview-confirm", traceId: "local-qa", now: at(-3) });
const media = await db.queryOne<{ id: string }>("SELECT id FROM homes_listing_media WHERE listing_id = $1 LIMIT 1", [listing.id]);
await submitInspectionEvidence(db, inspector, { bookingId: booking.id, kind: "photo", listingMediaId: media!.id, notes: "Local fixture photo, not a real inspection", sourceEventId: "preview-photo", traceId: "local-qa", now: at(-1) });
await submitInspectionReport(db, inspector, { bookingId: booking.id, summary: "Local test report", findings: "Fixture evidence for the preview only. No inspector was dispatched.", checklist: { water: "Checked in test data", windows: "Checked in test data" }, sourceEventId: "preview-report", traceId: "local-qa", now: at(-1) });
const [startedSlot] = await publishInspectionAgentSlots(db, supply.staff, { agentId: supply.agent.id, slots: [{ startsAt: at(-0.5), endsAt: at(0.5) }], now: at(-1) });
const inProgress = await requestInspection(db, guest, { listingId: listing.id, agentId: supply.agent.id, scope: "Isolated photo capture and report QA. No real dispatch.", sourceEventId: "preview-capture-request", traceId: "local-qa", now: at(-1) });
await confirmInspectionBooking(db, guest, { requestId: inProgress.id, slotId: startedSlot!.id, expectedQuoteVersion: 1, sourceEventId: "preview-capture-confirm", traceId: "local-qa", now: at(-1) });
const denied = await requestInspection(db, stranger, { listingId: listing.id, scope: "Private stranger request", sourceEventId: "preview-denied", traceId: "local-qa" });

const router = createHomesMobileRouter({ db, env, whatsappProvider: mockWhatsAppProvider, featureHandlers: [ctx => inspectionTrustFeatureHandler(ctx, storage)] });
const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", env.APP_URL);
  void router.handle({ req, res, db, env, url, method: req.method ?? "GET", pathname: url.pathname }).then((handled) => { if (!handled) { res.writeHead(404); res.end(); } }).catch(() => { res.writeHead(500); res.end("Local QA request failed"); });
});
server.listen(9095, "127.0.0.1", async () => {
  await writeFile(process.env.INSPECTION_QA_MANIFEST!, JSON.stringify({ fixtureOnly: true, backendPort: 9095, guestPhone, inspectorPhone: "+2348000019010", privateUploadDir, inProgressRequestId: inProgress.id, listingId: listing.id, emptyListingId: emptyListing.id, completedRequestId: completed.id, deniedRequestId: denied.id, agentId: supply.agent.id, schema: "isolated openTestDatabase schema", startedAt: now.toISOString() }, null, 2));
  console.log("Isolated inspection QA backend ready on 9095. Mock delivery only.");
});
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => { server.closeAllConnections(); server.close(() => { void db.close().finally(() => process.exit(0)); }); });
