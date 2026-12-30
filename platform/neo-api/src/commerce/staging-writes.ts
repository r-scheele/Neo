import { closedBetaPolicy, isClosedBetaPhoneAuthorized } from "../shared/closed-beta";
import type { AppDatabase } from "../shared/db";
import type { RuntimeEnv } from "../shared/env";
import { normalizeNigerianWhatsAppPhone } from "../shared/phone";

export async function stagingCommerceWriteRefusal(db: AppDatabase, env: RuntimeEnv | undefined, phoneNumber: string): Promise<string | undefined> {
  if (env?.APP_ENV !== "staging") return;
  if (!env.AUTOMATED_COMMERCE_WRITES_ENABLED || !env.CLOSED_BETA_PROVIDER_WRITES_ENABLED) {
    return "Staging checkout writes are disabled.";
  }
  if (env.STAGING_OPEN_ACCESS_ENABLED) return;
  const phone = normalizeNigerianWhatsAppPhone(phoneNumber);
  if (!env.STAGING_ALLOWED_RECIPIENT_PHONES?.includes(phone)
    || !await isClosedBetaPhoneAuthorized(db, closedBetaPolicy(env), phone)) {
    return "Staging checkout is limited to approved WhatsApp testers.";
  }
}

export async function assertStagingCommerceWrite(db: AppDatabase, env: RuntimeEnv | undefined, phoneNumber: string): Promise<void> {
  const refusal = await stagingCommerceWriteRefusal(db, env, phoneNumber);
  if (refusal) throw new Error(refusal);
}
