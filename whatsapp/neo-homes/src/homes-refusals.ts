import type { AppDatabase } from "../../../platform/neo-api/src/shared/db";
import type { WhatsAppInboundWebhookEvent } from "../../../platform/neo-api/src/shared/whatsapp-contracts";
import { HOMES_ALERTS_PURPOSE, HOMES_OFFER_PURPOSE, isHomesRefusal, retireHomesOffer, type HomesAsked, type StoredHomesOffer } from "./homes-offers";

export type HomesDecline = { owner: "connection" | "demand" | "supply"; body: string };

const ASKED: Readonly<Record<string, HomesAsked>> = {
  [HOMES_OFFER_PURPOSE.review]: "action",
  [HOMES_OFFER_PURPOSE.interest]: "contact",
  [HOMES_OFFER_PURPOSE.listerConsent]: "contact",
  [HOMES_ALERTS_PURPOSE]: "alerts",
};
const SCREEN_PURPOSES: readonly string[] = Object.values(HOMES_OFFER_PURPOSE);

/**
 * Sends a decline to the handler that owns it, ahead of the staff hold and every other handler:
 * saying no shares and publishes nothing, so it is always honoured. A decline button names what it
 * declines; a typed refusal answers only the prompt on screen. Undefined means usual routing.
 */
export async function routeHomesDecline(db: AppDatabase, input: {
  tenantId: string; sourceEventId: string; traceId: string; event: WhatsAppInboundWebhookEvent;
}, screen: StoredHomesOffer | undefined, now: string): Promise<HomesDecline | undefined> {
  const body = input.event.body?.trim() ?? "";
  const button: HomesDecline | undefined = /^cancel:confirm:homes:publish_listing:/.test(body) ? { owner: "supply", body }
    : /^homes:search:keep(?::[0-9a-f-]{36})?$/i.test(body) ? { owner: "demand", body }
      : /^homes:(?:connection:not-now(?::[0-9a-f-]{36})?|(?:lister-)?decline:[0-9a-f-]{36})$/i.test(body) ? { owner: "connection", body }
        : undefined;
  // Like any other turn, a decline spends the offer that was on screen.
  const spend = async () => { if (screen && SCREEN_PURPOSES.includes(screen.offer.purpose)) await retireHomesOffer(db, input, screen.target, screen.offer.offerId, now); };
  if (button) { await spend(); return button; }

  const asked = screen ? ASKED[screen.offer.purpose] : undefined;
  if (!screen || !asked || input.event.messageType !== "text" || !isHomesRefusal(body, asked)) return undefined;
  // The alerts question has no confirmation behind it; its own "No thanks" answers it.
  if (asked === "alerts") return { owner: "demand", body: "no thanks" };
  const reply = screen.offer.interaction.choices.find((choice) => choice.effect === "read")?.action.args.reply;
  if (typeof reply !== "string") return undefined;
  await spend();
  return { owner: asked === "action" ? "demand" : "connection", body: reply };
}
