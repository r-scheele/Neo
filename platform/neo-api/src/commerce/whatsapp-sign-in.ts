// Sign-in confirmed by the person's own WhatsApp message, for where a browser request must send nothing.
// A browser starts a challenge, the person sends its id from their number, and the reply holds a link
// that only works with that browser's cookie. Neither the link nor the cookie is enough alone.

import { randomBytes } from "node:crypto";

import type { AppDatabase } from "../shared/db";
import { normalizeNigerianWhatsAppPhone } from "../shared/phone";
import { withCanonicalParticipantLock } from "../shared/identity";
import type { ChannelRoute } from "../shared/platform/channel-routing";
import type { WhatsAppInboundWebhookEvent, WhatsAppOutboundMessage } from "../shared/whatsapp-contracts";
import { eligibleSignInUser, resolveOwnerRoute, signInCodeProof, signInPhoneProof, whatsAppPendingProof } from "./owner-session";

export type WhatsAppSignInSite = { origin: string; routes: readonly ChannelRoute[]; allows?(phone: string): boolean };
export type WhatsAppSignInPurpose = "personal_item_owner" | "item_interest";

const NAMESPACE = /^\s*sign in to neo\s*:/i;
const REQUEST = /^\s*sign in to neo\s*:\s*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s*$/i;
const REPLY_KEY = /^whatsapp_sign_in:([0-9a-f-]{36})$/;
const LINK_SECONDS = 5 * 60;
const PURPOSES = [
  { purpose: "personal_item_owner", table: "commerce_web_challenges", path: "/sell/continue" },
  { purpose: "item_interest", table: "item_interest_challenges", path: "/interest/continue" },
] as const;

const replyText = (origin: string, path: string, id: string, link: string) =>
  `Open this in the same browser where you asked to sign in. It works once, for up to 5 minutes. Do not share it.\n${origin}${path}#${id}.${link}`;

export const whatsAppSignInText = (challengeId: string) => `Sign in to Neo: ${challengeId}`;

/** True for any message in the sign-in namespace, well formed or not. Callers keep it out of chat and logs. */
export const isWhatsAppSignInText = (body: string | undefined) => NAMESPACE.test(body ?? "");

/**
 * Answers a signed inbound sign-in message, once. Send the result directly and never store it: it holds
 * the link. Every refusal is silent.
 */
export async function whatsAppSignInReply(db: AppDatabase, input: {
  secret: string; environment: string; site: WhatsAppSignInSite; event: WhatsAppInboundWebhookEvent; now?: string;
}): Promise<{ toPhoneNumber: string; text: string; idempotencyKey: string } | undefined> {
  const { event, secret, site } = input;
  const id = REQUEST.exec(event.body ?? "")?.[1]?.toLowerCase();
  if (!id || event.messageType !== "text" || event.forwarded) return;
  const route = await resolveOwnerRoute(db, site.routes, input.environment);
  if (!route || event.channelRoute?.routeId !== route.routeId || event.channelRoute.tenantId !== route.tenantId
    || !event.channelRoute.enabled) return;
  let phone: string;
  try { phone = normalizeNigerianWhatsAppPhone(event.fromPhoneNumber); } catch { return; }
  if (site.allows && !site.allows(phone)) return;
  const now = input.now ?? new Date().toISOString();
  return await withCanonicalParticipantLock(db, phone, async tx => {
    for (const { table, path } of PURPOSES) {
      const row = await tx.queryOne<{ tenant_id: string; route_id: string; user_id: string | null; phone_proof: string;
        code_proof: string; expires_at: Date; consumed_at: Date | null }>(
        `SELECT tenant_id, route_id, user_id, phone_proof, code_proof, expires_at, consumed_at
         FROM ${table} WHERE id = $1 FOR UPDATE`, [id]);
      if (!row) continue;
      // Only an unanswered WhatsApp challenge for this sender, this route and still in time.
      if (row.consumed_at || row.expires_at.getTime() <= Date.parse(now) || row.tenant_id !== route.tenantId
        || row.route_id !== route.routeId || row.phone_proof !== signInPhoneProof(secret, phone)
        || row.code_proof !== whatsAppPendingProof(secret, id)) return;
      const latest = await tx.queryOne<{ id: string }>(
        `SELECT id FROM ${table} WHERE phone_proof = $1 ORDER BY created_at DESC, id DESC LIMIT 1`, [row.phone_proof]);
      const userId = await eligibleSignInUser(tx, phone);
      if (latest?.id !== id || !userId || (row.user_id && row.user_id !== userId)) return;
      const link = randomBytes(32).toString("base64url");
      const expiresAt = new Date(Math.min(row.expires_at.getTime(), Date.parse(now) + LINK_SECONDS * 1000));
      await tx.execute(`UPDATE ${table} SET user_id = $2, code_proof = $3, expires_at = $4 WHERE id = $1`,
        [id, userId, signInCodeProof(secret, id, link), expiresAt.toISOString()]);
      return { toPhoneNumber: phone, idempotencyKey: `whatsapp_sign_in:${id}`, text: replyText(site.origin, path, id, link) };
    }
  });
}

/**
 * Lets a send guard pass one thing only: the exact reply built above, to its own recipient and route,
 * while its challenge is answered, unused and in time. Any other words or link are refused.
 */
export async function isWhatsAppSignInReply(db: AppDatabase, message: WhatsAppOutboundMessage, expected: {
  secret: string; origin: string; tenantId: string;
}): Promise<boolean> {
  const id = REPLY_KEY.exec(message.commandContext?.idempotencyKey ?? "")?.[1];
  if (!id || message.messageType !== "text" || !message.channelAddress?.routeId || message.deliveryFailureFallback
    || message.commandContext!.commandId !== message.commandContext!.idempotencyKey) return false;
  const link = /#[0-9a-f-]{36}\.([A-Za-z0-9_-]{43})$/.exec(message.body ?? "")?.[1];
  if (!link) return false;
  for (const { table, path } of PURPOSES) {
    if (message.body !== replyText(expected.origin, path, id, link)) continue;
    return !!await db.queryOne(
      `SELECT 1 FROM ${table} c JOIN users u ON u.id = c.user_id
       WHERE c.id = $1 AND c.tenant_id = $2 AND c.route_id = $3 AND u.phone_number = $4 AND c.phone_proof = $5
         AND c.code_proof = $6 AND c.consumed_at IS NULL AND c.expires_at > now()`,
      [id, expected.tenantId, message.channelAddress.routeId, message.toPhoneNumber,
        signInPhoneProof(expected.secret, message.toPhoneNumber), signInCodeProof(expected.secret, id, link)]);
  }
  return false;
}
