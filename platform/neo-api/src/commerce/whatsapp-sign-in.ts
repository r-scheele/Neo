// Sign-in confirmed by the person's own WhatsApp message, for where a browser request must send nothing.
// A browser prepares a signed request, the person sends it from their number, and the reply holds a link
// that only works with that browser's cookie. Neither the link nor the cookie is enough alone.

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

import type { AppDatabase } from "../shared/db";
import { normalizeNigerianWhatsAppPhone } from "../shared/phone";
import { withCanonicalParticipantLock } from "../shared/identity";
import type { ChannelRoute } from "../shared/platform/channel-routing";
import type { WhatsAppInboundWebhookEvent, WhatsAppOutboundMessage } from "../shared/whatsapp-contracts";
import { eligibleSignInUser, resolveOwnerRoute, signInCodeProof, signInPhoneProof, canIssueWebChallenge, type OwnerRoute } from "./owner-session";

export type WhatsAppSignInSite = { origin: string; routes: readonly ChannelRoute[]; allows?(phone: string): boolean };
export type WhatsAppSignInPurpose = "personal_item_owner" | "item_interest";

const NAMESPACE = /^\s*sign in to neo\s*:/i;
const REQUEST = /^\s*sign in to neo\s*:\s*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([1-9]\d{12})\.([a-z0-9_-]{43})\s*$/i;
const REPLY_KEY = /^whatsapp_sign_in:([0-9a-f-]{36})$/;
export const REQUEST_SECONDS = 10 * 60;
const LINK_SECONDS = 5 * 60;
const PURPOSES = [
  { purpose: "personal_item_owner", table: "commerce_web_challenges", path: "/sell/continue" },
  { purpose: "item_interest", table: "item_interest_challenges", path: "/interest/continue" },
] as const;

const replyText = (origin: string, path: string, id: string, link: string) =>
  `Open this in the same browser where you asked to sign in. It works once, for up to 5 minutes. Do not share it.\n${origin}${path}#${id}.${link}`;

// The message carries no phone or account data. Only the matching signed sender can activate it.
export function signInRequest(secret: string, route: OwnerRoute, purpose: WhatsAppSignInPurpose,
  phoneProof: string, id: string, started: number) {
  const tag = createHmac("sha256", secret)
    .update(JSON.stringify(["whatsapp-start", route.tenantId, route.routeId, purpose, phoneProof, id, started]))
    .digest("base64url");
  return `${id}.${started}.${tag}`;
}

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
  const [, id, timestamp, tag] = REQUEST.exec(event.body ?? "") ?? [];
  if (!id || !tag || event.messageType !== "text" || event.forwarded) return;
  const route = await resolveOwnerRoute(db, site.routes, input.environment);
  if (!route || event.channelRoute?.routeId !== route.routeId || event.channelRoute.tenantId !== route.tenantId
    || !event.channelRoute.enabled) return;
  let phone: string;
  try { phone = normalizeNigerianWhatsAppPhone(event.fromPhoneNumber); } catch { return; }
  if (site.allows && !site.allows(phone)) return;
  const phoneProof = signInPhoneProof(secret, phone);
  const started = Number(timestamp);
  const request = Buffer.from(`${id}.${timestamp}.${tag}`);
  const flow = PURPOSES.find(({ purpose }) => timingSafeEqual(request,
    Buffer.from(signInRequest(secret, route, purpose, phoneProof, id, started))));
  if (!flow) return;
  const { table, path, purpose } = flow;
  return withCanonicalParticipantLock(db, phone, async tx => {
    const now = input.now ? Date.parse(input.now) : Date.now();
    const deadline = started + REQUEST_SECONDS * 1000;
    if (started > now || now >= deadline || !await canIssueWebChallenge(tx, phoneProof, now)) return;
    // An earlier browser request cannot displace a link already issued, even after cooldown.
    if (await tx.queryOne(`SELECT 1 FROM ${table} WHERE phone_proof = $1 AND created_at >= $2`,
      [phoneProof, new Date(started).toISOString()])) return;
    const userId = await eligibleSignInUser(tx, phone);
    if (!userId) return;
    const link = randomBytes(32).toString("base64url");
    const expiresAt = new Date(Math.min(deadline, now + LINK_SECONDS * 1000));
    await tx.execute(`INSERT INTO ${table} (id, tenant_id, route_id, purpose, user_id, phone_proof, code_proof, expires_at, created_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [id, route.tenantId, route.routeId, purpose, userId, phoneProof,
      signInCodeProof(secret, id, link), expiresAt.toISOString(), new Date(now).toISOString()]);
    return { toPhoneNumber: phone, idempotencyKey: `whatsapp_sign_in:${id}`, text: replyText(site.origin, path, id, link) };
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
