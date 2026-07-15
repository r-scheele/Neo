import type { RuntimeEnv } from "./env";
import { normalizeNigerianWhatsAppPhone } from "./phone";

export type ClosedBetaPolicy = {
  enabled: boolean;
  phoneNumbers: ReadonlySet<string>;
  sandboxLogisticsEnabled: boolean;
  sandboxPayoutsEnabled: boolean;
};

export function closedBetaPolicy(env: RuntimeEnv): ClosedBetaPolicy {
  return {
    enabled: env.APP_ENV === "production" && Boolean(env.CLOSED_BETA_PROVIDER_WRITES_ENABLED),
    phoneNumbers: new Set(env.CLOSED_BETA_PHONE_NUMBERS ?? []),
    sandboxLogisticsEnabled: Boolean(env.CLOSED_BETA_SANDBOX_LOGISTICS_ENABLED),
    sandboxPayoutsEnabled: Boolean(env.CLOSED_BETA_SANDBOX_PAYOUTS_ENABLED),
  };
}

export function isClosedBetaPhoneAllowed(policy: ClosedBetaPolicy | undefined, phoneNumber: string | undefined): boolean {
  if (!policy?.enabled || !phoneNumber) return false;
  try {
    return policy.phoneNumbers.has(normalizeNigerianWhatsAppPhone(phoneNumber));
  } catch {
    return false;
  }
}

export function assertClosedBetaPhoneAllowed(env: RuntimeEnv, phoneNumber: string): void {
  const policy = closedBetaPolicy(env);
  if (!policy.enabled) return;
  if (!isClosedBetaPhoneAllowed(policy, phoneNumber)) {
    throw new Error("This closed beta is currently available only to invited WhatsApp testers.");
  }
}
