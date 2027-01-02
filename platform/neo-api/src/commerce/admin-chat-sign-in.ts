import type { AppDatabase } from "../shared/db";
import type { WhatsAppInboundWebhookEvent, WhatsAppOutboundMessage } from "../shared/whatsapp-contracts";
import { ADMIN_STEP_UP_CTA, adminVerifyPath, createAdminAuthChallenge, isAdminUser } from "./admin-auth";
import { findUserByPhoneNumber } from "./commerce";

/** An exact command, never read out of a longer sentence: it hands out staff access. */
const COMMAND = /^\s*admin\s+(?:log\s?in|sign\s?in)\s*[.!]?\s*$/i;
const FRESH_MS = 10 * 60_000;

/**
 * Sends a staff member their own sign-in link when they message "admin login". Returns false for anyone else and
 * for any other message, which then gets an ordinary Neo reply, so the command never shows who is staff.
 */
export async function answerAdminSignIn(db: AppDatabase, input: {
  message: WhatsAppInboundWebhookEvent;
  receivedAt: string;
  appUrl: string | undefined;
  send: (database: AppDatabase, challengeId: string, message: WhatsAppOutboundMessage) => Promise<unknown>;
}): Promise<boolean> {
  const { message, appUrl } = input;
  if (!appUrl || message.messageType !== "text" || message.forwarded || !COMMAND.test(message.body ?? "")) return false;
  // A delayed or replayed delivery never issues a link.
  if (Date.now() - Date.parse(message.occurredAt ?? input.receivedAt) > FRESH_MS) return false;
  const user = await findUserByPhoneNumber(db, message.fromPhoneNumber);
  if (!user || !isAdminUser(user)) return false;
  await db.transaction(async (transaction) => {
    const challenge = await createAdminAuthChallenge(transaction, user.phoneNumber);
    const url = new URL(adminVerifyPath(challenge), appUrl).toString();
    const { body, buttonText } = ADMIN_STEP_UP_CTA;
    await input.send(transaction, challenge.id, { toPhoneNumber: challenge.phoneNumber, messageType: "interactive", body,
      interactive: { type: "cta_url", body, buttonText, url } });
  });
  return true;
}
