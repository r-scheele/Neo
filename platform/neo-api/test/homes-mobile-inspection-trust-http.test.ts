import assert from "node:assert/strict";
import { createServer } from "node:http";
import { AddressInfo } from "node:net";
import test from "node:test";

import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { getOrCreateHomesParticipant } from "../src/homes/homes-listings";
import { handleInspectionTrustRequest } from "../src/homes/mobile-inspection-trust/routes";
import { NOW, seedAgent, seedListing, TENANT } from "./homes-mobile-inspection-trust-fixture";

/**
 * The feature over real HTTP.
 *
 * The server here is the smallest thing that can mount the feature, which is
 * what the shared entrypoint has to do: read the session, build the actor and
 * hand it over. Nothing in the feature reads a header itself.
 */

type Session = { tenantId: string; participantId?: string; staffRole?: "operations" | "admin" };

async function listen(db: AppDatabase, session: Session, t: test.TestContext): Promise<string> {
  const server = createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
      const handled = await handleInspectionTrustRequest(
        db,
        new Request(`http://localhost${request.url}`, { method: request.method, headers: { "content-type": request.headers["content-type"] ?? "application/json" }, ...(body ? { body } : {}) }),
        { actor: session, traceId: "trace:http" },
      );
      if (!handled) {
        response.writeHead(404, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ error: "not_found" }));
        return;
      }
      response.writeHead(handled.status, Object.fromEntries(handled.headers.entries()));
      response.end(await handled.text());
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  const address = server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}`;
}

test("the inspection and trust routes answer over HTTP, and keep the guests apart", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(NOW) });
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const listing = await seedListing(db, "+2348000000901", "Gwarinpa, Abuja");
    const { agent, slots } = await seedAgent(db, { phone: "+2348000000910", name: "Amina Inspector", city: "Abuja", serviceArea: "Abuja" });
    const guest = await getOrCreateHomesParticipant(db, { tenantId: TENANT, phoneNumber: "+2348000000911", now: NOW });
    const stranger = await getOrCreateHomesParticipant(db, { tenantId: TENANT, phoneNumber: "+2348000000912", now: NOW });

    const guestBase = await listen(db, { tenantId: TENANT, participantId: guest.id }, t);
    const strangerBase = await listen(db, { tenantId: TENANT, participantId: stranger.id }, t);
    const staffBase = await listen(db, { tenantId: TENANT, staffRole: "operations" }, t);

    const agents = await fetch(`${guestBase}/api/homes/inspection-trust/listings/${listing.id}/agents`);
    assert.equal(agents.status, 200);
    const agentBody = (await agents.json()) as { agents: { id: string }[]; supplyAvailable: boolean };
    assert.equal(agentBody.agents[0]?.id, agent.id);
    assert.equal(agentBody.supplyAvailable, true);

    const request = await fetch(`${guestBase}/api/homes/inspection-trust/requests`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ listingId: listing.id, agentId: agent.id, scope: "Check the kitchen", sourceEventId: "http-request-1" }),
    });
    assert.equal(request.status, 200);
    const requestBody = (await request.json()) as { request: { id: string; quote: { quoteVersion: number } } };
    assert.equal(requestBody.request.quote.quoteVersion, 1);

    const stale = await fetch(`${guestBase}/api/homes/inspection-trust/requests/${requestBody.request.id}/confirm`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ slotId: slots[0]!.id, expectedQuoteVersion: 99, sourceEventId: "http-confirm-stale" }),
    });
    assert.equal(stale.status, 409);
    assert.equal(((await stale.json()) as { error: string }).error, "stale_quote");

    const confirmed = await fetch(`${guestBase}/api/homes/inspection-trust/requests/${requestBody.request.id}/confirm`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ slotId: slots[0]!.id, expectedQuoteVersion: 1, sourceEventId: "http-confirm-1" }),
    });
    assert.equal(confirmed.status, 200);
    assert.equal(((await confirmed.json()) as { booking: { status: string } }).booking.status, "confirmed");

    const seenByStranger = await fetch(`${strangerBase}/api/homes/inspection-trust/requests/${requestBody.request.id}`);
    assert.equal(seenByStranger.status, 403);

    const guestQueue = await fetch(`${guestBase}/api/homes/inspection-trust/operations/queue`);
    assert.equal(guestQueue.status, 403);

    const staffQueue = await fetch(`${staffBase}/api/homes/inspection-trust/operations/queue`);
    assert.equal(staffQueue.status, 200);
    assert.equal(((await staffQueue.json()) as { pendingVerifications: unknown[] }).pendingVerifications.length, 0);

    const trust = await fetch(`${guestBase}/api/homes/inspection-trust/listings/${listing.id}/trust`);
    assert.equal(trust.status, 200);
    const trustBody = (await trust.json()) as { trust: { verification: { state: string }; review?: unknown } };
    assert.equal(trustBody.trust.verification.state, "unverified");
    assert.equal(trustBody.trust.review, undefined, "a guest never sees the review counters");

    const staffTrust = await fetch(`${staffBase}/api/homes/inspection-trust/listings/${listing.id}/trust`);
    const staffTrustBody = (await staffTrust.json()) as { trust: { review?: { openSignals: number } } };
    assert.ok(staffTrustBody.trust.review, "staff see the review counters");
  } finally {
    await db.close();
  }
});
