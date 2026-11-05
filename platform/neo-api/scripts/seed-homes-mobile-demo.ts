/**
 * Local preview seed for the Neo Homes mobile app.
 *
 * It drives the same domain services the WhatsApp conversation uses, so the
 * records it creates are the records a participant already has on WhatsApp.
 * It only ever touches the disposable local database.
 *
 * Usage: DATABASE_URL=postgresql://... node --import tsx scripts/seed-homes-mobile-demo.ts
 */
import { openDatabase } from "../src/shared/db";
import { processHomesConversation } from "../../../whatsapp/neo-homes/src/homes-conversation";
import { createOrResumeHomesListingDraft, updateHomesListingDetails } from "../src/homes/homes-listings";
import { mockWhatsAppProvider } from "../src/shared/whatsapp-provider";
import { type WhatsAppInboundWebhookEvent } from "../src/shared/whatsapp-contracts";

const TENANT_ID = "neo-homes";
const ROUTE_ID = "homes-primary";
const SEEKER_PHONE = process.env.HOMES_MOBILE_SEED_PHONE ?? "+2348000000071";

async function main(): Promise<void> {
  const db = openDatabase(process.env.DATABASE_URL);
  try {
    const search = await runWhatsAppDemandFlow(db, SEEKER_PHONE);
    console.log(`seeded search ${search.id} (${search.status}) for ${SEEKER_PHONE}`);

    const draft = await createOrResumeHomesListingDraft(db, {
      tenantId: TENANT_ID,
      actorId: SEEKER_PHONE,
      phoneNumber: SEEKER_PHONE,
      conversationIdentity: `${ROUTE_ID}:${SEEKER_PHONE}`,
      sourceRouteId: ROUTE_ID,
      sourceEventId: `mobile-seed-listing-${Date.now()}`,
      traceId: "mobile-seed-listing",
      now: new Date().toISOString(),
    });
    const updated = await updateHomesListingDetails(db, {
      tenantId: TENANT_ID,
      actorId: SEEKER_PHONE,
      ownerParticipantId: draft.participant.id,
      listingId: draft.listing.id,
      conversationIdentity: `${ROUTE_ID}:${SEEKER_PHONE}`,
      expectedVersion: draft.listing.version,
      apartmentType: "2 bedroom flat",
      rentMinorUnits: 4_500_000_00,
      rentPeriod: "annual",
      areaLabel: "Wuse 2, Abuja",
      sourceEventId: `mobile-seed-listing-details-${Date.now()}`,
      traceId: "mobile-seed-listing-details",
      now: new Date().toISOString(),
    });
    console.log(`seeded listing ${updated.id} (${updated.status}) for ${SEEKER_PHONE}`);
  } finally {
    await db.close();
  }
}

async function runWhatsAppDemandFlow(db: ReturnType<typeof openDatabase>, phone: string) {
  let sequence = 0;
  const turn = async (body: string, messageType: WhatsAppInboundWebhookEvent["messageType"] = "text") => {
    sequence += 1;
    const event: WhatsAppInboundWebhookEvent = {
      eventId: `mobile-seed-${sequence}`,
      providerMessageId: `mobile-seed-${sequence}`,
      fromPhoneNumber: phone,
      messageType,
      body,
      rawPayload: {},
    };
    return await processHomesConversation(db, {
      tenantId: TENANT_ID,
      conversationIdentity: `${ROUTE_ID}:${phone}`,
      routeId: ROUTE_ID,
      sourceEventId: event.eventId,
      traceId: `mobile-seed-trace-${sequence}`,
      event,
      provider: mockWhatsAppProvider,
      now: new Date().toISOString(),
    });
  };

  const started = await turn("Abeg I need 2 bedroom around Gwarinpa, nothing pass \u20a64m.");
  if (started.outcome === "homes_search_clarification_needed") {
    await turn("Annual rent");
    await turn("This month", "interactive");
    const review = await turn("Notify me", "interactive");
    const token = review.message.interactive?.type === "button" ? review.message.interactive.buttons[0]?.id : undefined;
    if (token) await turn(token, "interactive");
  }

  const row = await db.queryOne<{ id: string; status: string }>(
    "SELECT id, status FROM homes_search_subscriptions WHERE tenant_id = $1 AND participant_id = (SELECT id FROM homes_participants WHERE tenant_id = $1 AND canonical_phone = $2) ORDER BY created_at DESC LIMIT 1",
    [TENANT_ID, phone],
  );
  if (!row) throw new Error("The WhatsApp demand flow did not create a search subscription.");
  return row;
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
