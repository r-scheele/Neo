import { createHash } from "node:crypto";
import { canonicalParticipantPhoneKeyOf } from "../identity";
import type { AppDatabase } from "../db";
import type { AppEnv } from "../env";
import type { ChannelRoute } from "../platform/channel-routing";
import { findCurrentCost } from "./events";
import { recordWhatsAppCost } from "./metering";

type StatedPricing = { status: string; category: string; type?: string; billable?: boolean };
export type StatedCharge = "billable" | "free" | "unclear";

const freeTypes = new Set(["free_customer_service", "free_entry_point", "free_group_customer_service"]);

export const providerReferenceHash = (reference: string) => createHash("sha256").update(reference).digest("hex");

/** What one signed receipt says about the charge. A billed category other than the line's would take the wrong rate. */
function statedBy({ type, category, billable }: StatedPricing, line: string): StatedCharge | undefined {
  if (type && type !== "regular" && !freeTypes.has(type)) return "unclear";
  const charged = type ? type === "regular" : billable;
  if (charged === undefined) return;
  if (billable !== undefined && billable !== charged) return "unclear";
  return !charged ? "free" : category === line ? "billable" : "unclear";
}

type MessageKey = {
  routeId: string; provider: string; accountId: string; addressId: string; referenceHash: string; since: Date;
};

/**
 * Meta's stated charge for one message, from the evidence kept for its own number. `charge` is undefined when Meta
 * has stated nothing, and "unclear" when receipts disagree or cannot be read. `delivered` says whether any of them
 * was a delivery or read receipt.
 */
export async function statedCharge(tx: AppDatabase, key: MessageKey, line: string) {
  // Receipts follow the send, so the conversation index bounds the rows read. The day covers clock differences.
  const rows = await tx.query<{ pricing: string }>(
    `SELECT receipt::text AS pricing FROM inbox_events event
     CROSS JOIN LATERAL jsonb_array_elements(event.payload_json::jsonb -> 'receipts') receipt
     WHERE event.conversation_key = $1 AND event.occurred_at >= $2 AND event.provider = $3 AND event.payload_json LIKE $4
       AND event.payload_json::jsonb ->> 'kind' = 'meta_pricing_evidence'
       AND event.payload_json::jsonb ->> 'accountId' = $5 AND event.payload_json::jsonb ->> 'addressId' = $6
       AND receipt ->> 'providerReferenceSha256' = $7`,
    [`${key.routeId}:pricing`, new Date(key.since.getTime() - 86_400_000).toISOString(), key.provider,
      `%${key.referenceHash}%`, key.accountId, key.addressId, key.referenceHash]);
  const receipts = rows.map((row) => JSON.parse(row.pricing) as StatedPricing).filter((item) => item.status !== "failed");
  const stated = new Set(receipts.map((item) => statedBy(item, line)));
  stated.delete(undefined);
  return {
    charge: stated.size > 1 ? "unclear" as const : [...stated][0],
    delivered: receipts.some((item) => item.status === "delivered" || item.status === "read"),
  };
}

type ReplyRoute = Pick<ChannelRoute, "routeId" | "provider" | "accountId" | "addressId"> & { environment: AppEnv };

/**
 * One open cost line for an accepted free-form reply. It names the recipient only when they are the verified sender
 * of the signed message being answered; otherwise it is overhead. The provider reference is kept only as a hash.
 * Returns what settleReplyCost needs, or nothing when no line belongs to this send.
 */
export async function recordReplyCost(db: AppDatabase, input: {
  commandId: string; attempt: number; sourceEventId: string; routeId: string; toPhoneNumber: string;
  providerReference: string; occurredAt: Date;
}) {
  const source = await db.queryOne<{ payload: string }>(
    "SELECT payload_json AS payload FROM inbox_events WHERE id = $1", [input.sourceEventId]);
  const event = source && JSON.parse(source.payload) as { fromPhoneNumber?: string; channelRoute?: ReplyRoute };
  const route = event?.channelRoute;
  // Only a reply on the signed route the message arrived on can be placed in an environment and number.
  if (!route || route.provider !== "meta" || route.routeId !== input.routeId) return;
  const recipient = canonicalParticipantPhoneKeyOf(input.toPhoneNumber);
  const sender = canonicalParticipantPhoneKeyOf(event.fromPhoneNumber ?? "")
    ?? canonicalParticipantPhoneKeyOf(`+${event.fromPhoneNumber}`);
  const owner = recipient && recipient === sender ? await db.queryOne<{ id: string }>(
    "SELECT id FROM users WHERE phone_number = $1 AND identity_state = 'active'", [recipient]) : undefined;
  const referenceHash = providerReferenceHash(input.providerReference);
  await recordWhatsAppCost(db, {
    environment: route.environment, ...(owner ? { participantId: owner.id } : { disposition: "overhead" as const }),
    capability: "conversation", sourceOperationId: input.commandId, attemptId: String(input.attempt),
    category: "service",
    billing: "unknown", provider: "meta", market: recipient?.startsWith("+234") ? "NG" : "unknown",
    volumeAccount: route.addressId, receiptRef: referenceHash, occurredAt: input.occurredAt, outcome: "unknown",
  });
  return { route, referenceHash };
}

/**
 * Settles the open reply line of one message from the pricing stored for its number. A charge needs a delivery
 * receipt and the Meta account's billing month; a free message needs neither. Anything unclear stays open.
 */
export async function settleReplyCost(db: AppDatabase, route: Pick<ChannelRoute, "routeId" | "provider" | "accountId" | "addressId" | "environment">,
  referenceHash: string, accountTimeZone?: string) {
  const line = await db.queryOne<{
    participantId: string | null; commandId: string; attemptId: string; market: string; occurredAt: Date | string;
  }>(
    `SELECT event.participant_id AS "participantId", event.source_operation_id AS "commandId", event.attempt_id AS "attemptId",
       event.market,
       event.occurred_at AS "occurredAt"
     FROM neo_cost_events event JOIN outbox_commands command ON command.id = event.source_operation_id
     WHERE event.environment = $1 AND event.provider = 'meta' AND event.category = 'service' AND event.receipt_ref = $2
       AND event.corrects_id IS NULL AND event.capability = 'conversation'
       AND command.canonical_payload_json::jsonb ->> 'routeId' = $3`,
    [route.environment, referenceHash, route.routeId]);
  if (!line) return;
  const scope = {
    environment: route.environment as AppEnv, ...(line.participantId ? { participantId: line.participantId } : {}),
    sourceOperationId: line.commandId, attemptId: line.attemptId, category: "service" as const,
  };
  if ((await findCurrentCost(db, scope))?.state !== "pending") return;
  const occurredAt = new Date(line.occurredAt);
  const stated = await statedCharge(db, { ...route, referenceHash, since: occurredAt }, "service");
  const billing = stated.charge === "free" ? "free" as const
    : stated.charge === "billable" && stated.delivered && accountTimeZone ? "billable" as const : undefined;
  if (!billing) return;
  await recordWhatsAppCost(db, {
    ...scope, ...(!line.participantId && { disposition: "overhead" as const }), capability: "conversation", billing,
    provider: "meta", market: line.market, volumeAccount: route.addressId, occurredAt, accountTimeZone, outcome: "success",
  });
}
