import type { AppDatabase } from "../../../platform/neo-api/src/shared/db";
import { declareHomesListingRelationship, HOMES_MOVER_DECLARATION, homesListingRelationships } from "../../../platform/neo-api/src/homes/homes-mover-rewards";
import { homesListingRelationshipConfirmed, type HomesListingScope } from "../../../platform/neo-api/src/homes/homes-listings";
import type { WhatsAppOutboundMessagePayload } from "../../../platform/neo-api/src/shared/whatsapp-contracts";
import { homesReply } from "./homes-replies";

export function isRentalListingDescription(body: string): boolean {
  return /\b(?:flat|apartment|self[- ]contain(?:ed)?|studio|bedroom|duplex)\b/i.test(body) && /\b(?:rent|to let|available|vacant)\b/i.test(body);
}

export async function listingRelationshipReply(db: AppDatabase, scope: HomesListingScope, input: { body: string; sourceEventId: string; unregistered?: boolean }): Promise<WhatsAppOutboundMessagePayload | undefined> {
  const prefix = `homes:listing-relationship:${scope.listingId}:`;
  const options = await homesListingRelationships(db);
  const confirmed = input.body.endsWith(":confirmed");
  const selected = input.body.startsWith(prefix) ? input.body.slice(prefix.length).replace(/:confirmed$/, "") : undefined;
  if (selected === "looking") return homesReply("You are looking for an apartment. The forwarded listing stays private and your account roles are unchanged. Tell me what you need.", [{ id: "Find an apartment", title: "Find an apartment" }]);
  if (selected) {
    const option = options.find(option => option.code === selected);
    if (!option) return homesReply("Choose your relationship to this apartment. No account role has changed.");
    if (option.outgoing_occupant && !confirmed) {
      return homesReply(HOMES_MOVER_DECLARATION, [{ id: `${prefix}${option.code}:confirmed`, title: "Confirm moving out" }]);
    }
    await declareHomesListingRelationship(db, { tenantId: scope.tenantId, participantId: scope.ownerParticipantId, listingId: scope.listingId,
      expectedVersion: Number((await db.queryOne<{ version: number }>("SELECT version FROM homes_listings WHERE id=$1 AND tenant_id=$2", [scope.listingId, scope.tenantId]))!.version),
      relationshipCode: option.code, ...(option.outgoing_occupant ? { declaration: HOMES_MOVER_DECLARATION } : {}), sourceEventId: input.sourceEventId });
    return undefined;
  }
  if (await homesListingRelationshipConfirmed(db, scope)) return undefined;
  const body = `${input.unregistered ? "For routing only, I will provisionally treat this as a renting agent's forwarded listing. That is not a verified identity or an account role.\n\n" : "Your forwarded details are saved privately.\n\n"}Who are you in relation to this apartment? Choose below. A person moving out should choose Outgoing occupant. Forwarding does not prove ownership, permission to publish or authority to collect fees. No identity documents, BVN or NIN are needed in this chat.`;
  return { messageType: "interactive", body, interactive: { type: "list", body, buttonText: "My relationship", sections: [{ rows: [
    ...options.map(option => ({ id: `${prefix}${option.code}`, title: option.label.slice(0, 24) })),
    { id: `${prefix}looking`, title: "Looking for an apartment" },
  ] }] } };
}
