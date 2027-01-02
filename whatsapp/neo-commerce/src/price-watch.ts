import type { AppDatabase } from "../../../platform/neo-api/src/shared/db";
import { getNotificationPreferences } from "../../../platform/neo-api/src/shared/notifications/preferences";
import { startPriceWatch, stopPriceWatch, watchableVariant } from "../../../platform/neo-api/src/shared/price-drop-alerts";

// The bare ask only. A named item, shop or order in the sentence belongs elsewhere.
const ASK = /^\s*(?:(?:please|pls|abeg|kindly|ok(?:ay)?|yes|now|also|can you|could you)[\s,]+)*(?:track|watch|monitor|follow)\s+(?:(?:the|this|that|its)\s+)?prices?(?:\s+for\s+me)?(?:[\s,]+please)?\s*[.!?]*$/i;
const CONTROL = /^price-watch:(start|stop):([0-9a-z_-]{1,80})$/i;

const STOPPED = "You stopped Neo’s messages, so nothing was saved. Send “start alerts” first.";
export type PriceWatchReply = { body: string; buttons: { id: string; title: string }[] };

export const asksForPriceWatch = (body: string | undefined) => ASK.test(body ?? "");
export const isPriceWatchControl = (id: string) => CONTROL.test(id);

/** Says exactly what will be sent and how to stop it. Nothing is saved until the button is tapped. */
export async function offerPriceWatch(db: AppDatabase, variantId: string, money: (amountMinor: number) => string): Promise<PriceWatchReply | undefined> {
  const found = await watchableVariant(db, variantId);
  if (!found) return undefined;
  return {
    body: `${found.title} (${found.variant}) is ${money(found.price)} on Neo now. I can send you one WhatsApp message if its `
      + "price on Neo drops below that while you have messaged me in the last 24 hours. Delivery is not guaranteed, and I do not watch other shops.\nNothing is saved until you tap Watch price.",
    buttons: [{ id: `price-watch:start:${found.variantId}`, title: "Watch price" }],
  };
}

/** Only for a tap on a button this chat was sent. Stopping works even where new watches are not open. */
export async function handlePriceWatchTap(db: AppDatabase, buyerId: string, controlId: string, open: boolean,
  money: (amountMinor: number) => string): Promise<PriceWatchReply> {
  const [, action, id] = CONTROL.exec(controlId)!;
  if (action === "stop") {
    // Another person's id is not found, so it changes nothing.
    const stopped = await stopPriceWatch(db, buyerId, id!);
    return { body: stopped ? "Stopped. I will not message you about that price." : "I couldn’t find that price watch.", buttons: [] };
  }
  // A stop is the reason to give, not that price messages are closed. Like item alerts, a tap does not lift WhatsApp's.
  const preferences = await getNotificationPreferences(db, buyerId);
  if (preferences.optedOut) return { body: STOPPED, buttons: [] };
  if (preferences.marketingOptedOut) return { body: "WhatsApp has marketing messages from Neo stopped for you, and price messages count as marketing, so nothing was saved.", buttons: [] };
  if (!open) return { body: "Price messages are not open right now, so nothing was saved.", buttons: [] };
  const started = await startPriceWatch(db, buyerId, id!);
  if (!started) return { body: "That item is no longer listed, so nothing was saved.", buttons: [] };
  if (started === "stopped") return { body: STOPPED, buttons: [] };
  return {
    body: `Watching ${started.found.title} (${started.found.variant}). If its Neo price drops below `
      + `${money(Number(started.intent.snapshot.price))} while you have messaged me in the last 24 hours, I will send one message. `
      + "Send “stop price alerts” to stop them all.",
    buttons: [{ id: `price-watch:stop:${started.intent.id}`, title: "Stop watching" }],
  };
}
