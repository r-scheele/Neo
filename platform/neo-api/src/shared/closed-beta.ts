import { createHash, timingSafeEqual } from "node:crypto";

import { insertAuditLogAsync } from "./audit";
import type { AppDatabase } from "./db";
import { createSortableId } from "./domain";
import { applicationUrl, isRemoteDeployedEnv, stagingReminderRecipient, type RuntimeEnv } from "./env";
import { normalizeNigerianWhatsAppPhone } from "./phone";

export type ClosedBetaPolicy = {
  enabled: boolean;
  phoneNumbers: ReadonlySet<string>;
  inviteToken?: string;
  whatsappPhoneNumber?: string;
  sandboxLogisticsEnabled: boolean;
  sandboxPayoutsEnabled: boolean;
  allowDurableEnrollments?: boolean;
  allowAnyPhone?: boolean;
  /**
   * `reminderTo` is the one number the owner approved one reminder for, or null for none now. Every staging number
   * carries it, because the reminder test has one cost limit for them all, and the limit outlasts the setting.
   */
  openStaging?: { signIn?: { origin: string; phoneNumberId: string }; reminderTo: string | null };
};

export type ClosedBetaInbound = {
  fromPhoneNumber: string;
  body?: string;
  rawPayload: unknown;
  closedBetaInviteFingerprint?: string;
};

export function closedBetaPolicy(env: RuntimeEnv): ClosedBetaPolicy {
  return {
    enabled: isRemoteDeployedEnv(env) && Boolean(env.CLOSED_BETA_PROVIDER_WRITES_ENABLED),
    phoneNumbers: new Set(env.CLOSED_BETA_PHONE_NUMBERS ?? []),
    inviteToken: env.CLOSED_BETA_INVITE_TOKEN,
    whatsappPhoneNumber: env.PUBLIC_WHATSAPP_PHONE_NUMBER,
    sandboxLogisticsEnabled: Boolean(env.CLOSED_BETA_SANDBOX_LOGISTICS_ENABLED),
    sandboxPayoutsEnabled: Boolean(env.CLOSED_BETA_SANDBOX_PAYOUTS_ENABLED),
    allowAnyPhone: env.APP_ENV === "staging" && Boolean(env.STAGING_OPEN_ACCESS_ENABLED),
  };
}

export function commerceWhatsAppAccessPolicy(env: RuntimeEnv): ClosedBetaPolicy {
  const providerBeta = closedBetaPolicy(env);
  const openBeta = Boolean(env.COMMERCE_OPEN_BETA_ENABLED) || providerBeta.allowAnyPhone === true;
  return {
    ...providerBeta,
    enabled: providerBeta.enabled || openBeta,
    inviteToken: openBeta ? undefined : providerBeta.inviteToken,
    allowAnyPhone: openBeta,
    openStaging: providerBeta.allowAnyPhone ? {
      signIn: env.META_WHATSAPP_PHONE_NUMBER_ID
        ? { origin: new URL(applicationUrl(env)).origin, phoneNumberId: env.META_WHATSAPP_PHONE_NUMBER_ID } : undefined,
      reminderTo: stagingReminderRecipient(env) ?? null,
    } : undefined,
    allowDurableEnrollments: openBeta ? false : providerBeta.allowDurableEnrollments,
  };
}

export function homesClosedBetaPolicy(env: RuntimeEnv): ClosedBetaPolicy {
  return {
    enabled: Boolean(env.HOMES_CLOSED_BETA_ENABLED) || (env.APP_ENV === "staging" && env.STAGING_OPEN_ACCESS_ENABLED === true),
    openStaging: env.APP_ENV === "staging" && env.STAGING_OPEN_ACCESS_ENABLED ? { reminderTo: stagingReminderRecipient(env) ?? null } : undefined,
    phoneNumbers: new Set(env.HOMES_CLOSED_BETA_PHONE_NUMBERS ?? []),
    sandboxLogisticsEnabled: false,
    sandboxPayoutsEnabled: false,
    allowDurableEnrollments: false,
    allowAnyPhone: Boolean(env.HOMES_OPEN_BETA_ENABLED) || (env.APP_ENV === "staging" && Boolean(env.STAGING_OPEN_ACCESS_ENABLED)),
  };
}

/** A registration number has no tester lane of its own. Open staging lets it answer whoever messaged it, and only that. */
export function registrationStagingPolicy(commerce: ClosedBetaPolicy): ClosedBetaPolicy | undefined {
  return commerce.openStaging && { ...commerce, openStaging: { reminderTo: commerce.openStaging.reminderTo } };
}

export function closedBetaPolicyForDomain(
  domain: string | undefined,
  policies: { commerce: ClosedBetaPolicy; homes: ClosedBetaPolicy },
): ClosedBetaPolicy | undefined {
  if (domain === "commerce") return policies.commerce;
  if (domain === "homes") return policies.homes;
  return undefined;
}

export function isClosedBetaPhoneAllowed(policy: ClosedBetaPolicy | undefined, phoneNumber: string | undefined): boolean {
  if (!policy?.enabled || !phoneNumber) return false;
  if (policy.allowAnyPhone) return /^\+[1-9]\d{7,14}$/.test(phoneNumber.trim());
  try {
    return policy.phoneNumbers.has(normalizeNigerianWhatsAppPhone(phoneNumber));
  } catch {
    return false;
  }
}

export async function isClosedBetaPhoneAuthorized(db: AppDatabase, policy: ClosedBetaPolicy | undefined, phoneNumber: string | undefined): Promise<boolean> {
  if (!policy?.enabled || !phoneNumber) return false;
  if (isClosedBetaPhoneAllowed(policy, phoneNumber)) return true;
  if (policy.allowDurableEnrollments === false) return false;
  let canonicalPhone: string;
  try {
    canonicalPhone = normalizeNigerianWhatsAppPhone(phoneNumber);
  } catch {
    return false;
  }
  return Boolean(await db.queryOne(
    "SELECT id FROM closed_beta_enrollments WHERE phone_number = $1 AND status = 'active'",
    [canonicalPhone],
  ));
}

export async function assertClosedBetaPhoneAllowed(db: AppDatabase, env: RuntimeEnv, phoneNumber: string): Promise<void> {
  const policy = commerceWhatsAppAccessPolicy(env);
  if (!policy.enabled) return;
  if (!await isClosedBetaPhoneAuthorized(db, policy, phoneNumber)) {
    throw new Error("This closed beta is currently available only to invited WhatsApp testers.");
  }
}

export function closedBetaInviteUrl(env: RuntimeEnv): string | undefined {
  const policy = closedBetaPolicy(env);
  if (!policy.enabled || !policy.inviteToken || !policy.whatsappPhoneNumber) return undefined;
  const digits = policy.whatsappPhoneNumber.replace(/\D/g, "");
  const text = inviteMessage(policy.inviteToken);
  return `https://wa.me/${digits}?text=${encodeURIComponent(text)}`;
}

export function prepareClosedBetaInbound<T extends ClosedBetaInbound>(policy: ClosedBetaPolicy | undefined, inbound: T): T {
  if (!policy?.enabled || !policy.inviteToken || inbound.body?.trim() !== inviteMessage(policy.inviteToken)) return inbound;
  const fingerprint = inviteFingerprint(policy.inviteToken);
  return {
    ...inbound,
    body: "Hi Neo",
    rawPayload: redactToken(inbound.rawPayload, policy.inviteToken),
    closedBetaInviteFingerprint: fingerprint,
  } as T;
}

export async function authorizeClosedBetaInbound(
  db: AppDatabase,
  policy: ClosedBetaPolicy | undefined,
  inbound: ClosedBetaInbound,
  inboxEventId: string,
  now = new Date().toISOString(),
): Promise<{ authorized: boolean; enrolled: boolean }> {
  if (!policy?.enabled) return { authorized: true, enrolled: false };
  if (await isClosedBetaPhoneAuthorized(db, policy, inbound.fromPhoneNumber)) return { authorized: true, enrolled: false };
  if (!policy.inviteToken || !safeEqual(inbound.closedBetaInviteFingerprint, inviteFingerprint(policy.inviteToken))) {
    return { authorized: false, enrolled: false };
  }

  const phoneNumber = normalizeNigerianWhatsAppPhone(inbound.fromPhoneNumber);
  return await db.withAdvisoryLock(`closed-beta-enrollment:${phoneNumber}`, async () => {
    if (await isClosedBetaPhoneAuthorized(db, policy, phoneNumber)) return { authorized: true, enrolled: false };
    const id = createSortableId(new Date(now));
    const fingerprint = inviteFingerprint(policy.inviteToken!);
    const inserted = await db.transaction(async (transaction) => {
      const result = await transaction.execute(
        `INSERT INTO closed_beta_enrollments (
          id, phone_number, source, invite_fingerprint, first_inbox_event_id, status, enrolled_at, revoked_at
        ) VALUES ($1, $2, 'whatsapp_invite_link', $3, $4, 'active', $5, NULL)
        ON CONFLICT(phone_number) DO NOTHING`,
        [id, phoneNumber, fingerprint, inboxEventId, now],
      );
      if (result.changes === 0) return false;
      await insertAuditLogAsync(transaction, {
        actor: { actorType: "system", actorId: "closed-beta-invite" },
        action: "closed_beta.enrolled",
        entityType: "closed_beta_enrollment",
        entityId: id,
        before: null,
        after: { phoneNumber, source: "whatsapp_invite_link", status: "active", firstInboxEventId: inboxEventId },
      });
      return true;
    });
    return { authorized: inserted || await isClosedBetaPhoneAuthorized(db, policy, phoneNumber), enrolled: inserted };
  });
}

export async function closedBetaTesterCount(db: AppDatabase, policy: ClosedBetaPolicy): Promise<number> {
  if (!policy.enabled) return 0;
  const rows = await db.query<{ phone_number: string }>("SELECT phone_number FROM closed_beta_enrollments WHERE status = 'active'");
  return new Set([...policy.phoneNumbers, ...rows.map((row) => row.phone_number)]).size;
}

function inviteMessage(token: string): string {
  return `Hi Neo. Beta access: ${token}`;
}

function inviteFingerprint(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function safeEqual(left: string | undefined, right: string): boolean {
  if (!left) return false;
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

function redactToken(value: unknown, token: string): unknown {
  if (typeof value === "string") return value.replaceAll(token, "[redacted]");
  if (Array.isArray(value)) return value.map((item) => redactToken(item, token));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactToken(item, token)]));
  }
  return value;
}
