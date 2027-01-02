import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";

import { insertAuditLogAsync, type AuditActor } from "./audit";
import { getMerchant } from "../commerce/commerce";
import type { AppDatabase } from "./db";
import { createSortableId } from "./domain";
import type { RuntimeEnv } from "./env";

// The only way to build a context is one of the constructors below. Each starts from
// a server-verified source: a signed inbound route binding, a consumed Homes challenge
// loaded by ID, or a stored Homes or Commerce web session row loaded by ID. Callers cannot assemble one from
// supplied fields, and a supplied participant or user ID is never part of it.
declare const verifiedCanonicalContext: unique symbol;
// Contexts are frozen and registered when a constructor issues them. A copy, a spread or a
// hand-built object is not registered, so the resolver refuses it at runtime as well.
const issuedCanonicalContexts = new WeakSet<object>();

type CanonicalDomain = "commerce" | "homes";
type StoredOwnerBinding = { kind: "homes_mobile_session" | "commerce_web_session" | "item_interest_session"; id: string };

export type CanonicalParticipantContext = {
  readonly [verifiedCanonicalContext]: true;
  readonly tenantId: string;
  readonly routeId: string;
  readonly domain: CanonicalDomain;
  readonly phoneNumber: string;
  readonly claim: { readonly kind: "verified_entry" } | { readonly kind: "stored_owner"; readonly binding: StoredOwnerBinding };
  /** The inbox event whose turn is resolving identity. Resolution refuses once erasure has emptied it. */
  readonly inboundEventId?: string;
};

/**
 * The inbound message whose turn is running was erased by privacy erasure after its worker
 * claimed it. Nothing may be created from it and it must not be answered.
 */
export class InboundMessageErasedError extends Error {
  constructor() {
    super("The inbound message was erased while its turn ran.");
    this.name = "InboundMessageErasedError";
  }
}

/**
 * Throws InboundMessageErasedError when privacy erasure has emptied this inbox event. Called
 * under the canonical participant lock that erasure holds, the answer cannot change until the
 * caller's transaction ends.
 */
export async function assertInboundEventNotErased(db: AppDatabase, inboxEventId: string): Promise<void> {
  const row = await db.queryOne<{ privacy_erased_at: string | null }>("SELECT privacy_erased_at FROM inbox_events WHERE id = $1", [inboxEventId]);
  if (row?.privacy_erased_at) throw new InboundMessageErasedError();
}

export type CanonicalParticipant = {
  userId: string;
  canonicalPhone: string;
  participantId?: string;
};

function canonicalContext(input: Omit<CanonicalParticipantContext, typeof verifiedCanonicalContext>): CanonicalParticipantContext {
  const context = Object.freeze({ ...input, claim: Object.freeze({ ...input.claim }) }) as CanonicalParticipantContext;
  issuedCanonicalContexts.add(context);
  return context;
}

export function isCanonicalParticipantContext(value: unknown): value is CanonicalParticipantContext {
  return typeof value === "object" && value !== null && issuedCanonicalContexts.has(value);
}

/**
 * First contact from a provider-verified inbound message. `route` is the binding the
 * signed webhook ingress attached to the event (`event.channelRoute`), never a value
 * read from the message body.
 */
export function canonicalEntryFromVerifiedRoute(
  route: { routeId: string; tenantId: string; domain: string; enabled?: boolean } | undefined,
  phoneNumber: string,
  inboundEventId?: string,
): CanonicalParticipantContext | undefined {
  if (!route || route.enabled === false || !route.routeId.trim() || !route.tenantId.trim()) return undefined;
  if (route.domain !== "commerce" && route.domain !== "homes") return undefined;
  return canonicalContext({
    tenantId: route.tenantId, routeId: route.routeId, domain: route.domain, phoneNumber, claim: { kind: "verified_entry" },
    ...(inboundEventId ? { inboundEventId } : {}),
  });
}

/** A Homes Mobile challenge consumed in this transaction, loaded by its ID. */
export async function canonicalEntryFromConsumedHomesChallenge(
  db: AppDatabase,
  input: { tenantId: string; challengeId: string },
): Promise<CanonicalParticipantContext | undefined> {
  const row = await db.queryOne<{ tenant_id: string; route_id: string; canonical_phone: string; consumed_at: string | null }>(
    "SELECT tenant_id, route_id, canonical_phone, consumed_at FROM homes_mobile_auth_challenges WHERE id = $1 AND tenant_id = $2",
    [input.challengeId, input.tenantId],
  );
  if (!row?.consumed_at) return undefined;
  return canonicalContext({ tenantId: row.tenant_id, routeId: row.route_id, domain: "homes", phoneNumber: row.canonical_phone, claim: { kind: "verified_entry" } });
}

/** Resume from a live Homes Mobile session. Resolve-only: it never provisions or relinks. */
export async function canonicalOwnerFromHomesSession(
  db: AppDatabase,
  input: { tenantId: string; sessionId: string; now?: string },
): Promise<CanonicalParticipantContext | undefined> {
  const row = await db.queryOne<{ tenant_id: string; route_id: string; canonical_phone: string }>(
    "SELECT tenant_id, route_id, canonical_phone FROM homes_mobile_sessions WHERE id = $1 AND tenant_id = $2 AND revoked_at IS NULL AND expires_at > $3",
    [input.sessionId, input.tenantId, input.now ?? new Date().toISOString()],
  );
  if (!row) return undefined;
  return canonicalContext({
    tenantId: row.tenant_id, routeId: row.route_id, domain: "homes", phoneNumber: row.canonical_phone,
    claim: { kind: "stored_owner", binding: { kind: "homes_mobile_session", id: input.sessionId } },
  });
}

/** Resume from a live Commerce web session. Resolve-only: it never provisions or relinks. */
export async function canonicalOwnerFromCommerceSession(
  db: AppDatabase,
  input: { tenantId: string; sessionId: string },
): Promise<CanonicalParticipantContext | undefined> {
  const row = await db.queryOne<{ tenant_id: string; route_id: string; canonical_phone: string }>(
    "SELECT tenant_id, route_id, canonical_phone FROM commerce_web_sessions WHERE id = $1 AND tenant_id = $2 AND revoked_at IS NULL AND expires_at > $3",
    [input.sessionId, input.tenantId, new Date().toISOString()],
  );
  if (!row) return undefined;
  return canonicalContext({
    tenantId: row.tenant_id, routeId: row.route_id, domain: "commerce", phoneNumber: row.canonical_phone,
    claim: { kind: "stored_owner", binding: { kind: "commerce_web_session", id: input.sessionId } },
  });
}

/** Resume from a live private interest session. Resolve-only: it never provisions or relinks. */
export async function canonicalOwnerFromInterestSession(
  db: AppDatabase,
  input: { tenantId: string; sessionId: string },
): Promise<CanonicalParticipantContext | undefined> {
  const row = await db.queryOne<{ tenant_id: string; route_id: string; canonical_phone: string }>(
    "SELECT tenant_id, route_id, canonical_phone FROM item_interest_sessions WHERE id = $1 AND tenant_id = $2 AND revoked_at IS NULL AND expires_at > $3",
    [input.sessionId, input.tenantId, new Date().toISOString()],
  );
  if (!row) return undefined;
  return canonicalContext({
    tenantId: row.tenant_id, routeId: row.route_id, domain: "commerce", phoneNumber: row.canonical_phone,
    claim: { kind: "stored_owner", binding: { kind: "item_interest_session", id: input.sessionId } },
  });
}

type CanonicalUserRow = { id: string; phone_number: string; identity_state: string };
type CanonicalHomesRow = {
  id: string;
  tenant_id: string;
  canonical_phone: string;
  user_id: string | null;
  erased_at: string | null;
};

/**
 * TypeScript twin of the SQL `canonical_participant_phone_key`. Both run the shared
 * fixture table in test/canonical-participant-phone-cases.ts.
 */
export function canonicalParticipantPhoneKeyOf(value: string): string | undefined {
  if (/^\+[1-9][0-9]{1,14}$/.test(value)) return value;
  if (!/^[+0-9 ()-]+$/.test(value)) return undefined;
  const compact = value.replace(/[ ()-]/g, "");
  return /^(\+?234|0)?[789][0-9]{9}$/.test(compact) ? `+234${compact.slice(-10)}` : undefined;
}

/** How Homes erasure names a canonical number; the TypeScript twin of SQL homes_privacy_phone_key. */
export function homesErasurePhoneKey(canonicalPhone: string): string {
  return canonicalPhone.startsWith("+234") ? canonicalPhone.slice(-10) : canonicalPhone;
}

export function isCanonicalHomesPhone(phone: string): boolean {
  return /^\+234[789][0-9]{9}$/.test(phone);
}

async function canonicalParticipantPhoneKey(db: AppDatabase, phoneNumber: string): Promise<string | undefined> {
  return (await db.queryOne<{ phone: string | null }>("SELECT canonical_participant_phone_key($1) AS phone", [phoneNumber]))?.phone ?? undefined;
}

// Every spelling of one number takes the same lock: the key is the canonical
// participant phone key, never the caller's string. Take it before any row lock.
export async function withCanonicalParticipantLock<T>(
  db: AppDatabase,
  phoneNumber: string,
  action: (transaction: AppDatabase, canonicalPhone: string) => Promise<T>,
): Promise<T> {
  return db.transaction(async (transaction) => {
    const canonicalPhone = await canonicalParticipantPhoneKey(transaction, phoneNumber);
    if (!canonicalPhone) throw new Error("A canonical participant lock needs a phone number with a canonical key.");
    return transaction.withAdvisoryLock(`canonical-participant:${canonicalPhone}`, () => action(transaction, canonicalPhone));
  });
}

export async function isCanonicalParticipantTenant(db: AppDatabase, tenantId: string): Promise<boolean> {
  return Boolean(await db.queryOne("SELECT tenant_id FROM canonical_participant_tenants WHERE tenant_id = $1", [tenantId]));
}

export async function resolveCanonicalParticipant(
  db: AppDatabase,
  input: CanonicalParticipantContext,
  /** `now` is the time of the message that starts a new account, so that message counts as its own. */
  options: { existingOnly?: boolean; now?: string } = {},
): Promise<CanonicalParticipant | undefined> {
  if (!isCanonicalParticipantContext(input) || !input.routeId.trim()) return undefined;
  const phone = await canonicalParticipantPhoneKey(db, input.phoneNumber);
  // Homes takes other countries' numbers; a +234 number must still be a Nigerian mobile.
  if (!phone || (input.domain === "homes" && phone.startsWith("+234") && !isCanonicalHomesPhone(phone))) return undefined;

  return withCanonicalParticipantLock(db, phone, async (transaction, canonicalPhone) => {
    // Erasure holds this lock while it empties the number's inbox events: a turn whose message
    // it erased stops here instead of creating a new participant from it.
    if (input.inboundEventId) await assertInboundEventNotErased(transaction, input.inboundEventId);
    if (!await isCanonicalParticipantTenant(transaction, input.tenantId)) return undefined;
    const users = await transaction.query<CanonicalUserRow>(
      `SELECT id, phone_number, identity_state FROM users
       WHERE canonical_participant_phone_key(phone_number) = $1 ORDER BY id LIMIT 2 ${options.existingOnly ? "" : "FOR UPDATE"}`,
      [canonicalPhone],
    );
    const homes = await transaction.query<CanonicalHomesRow>(
      `SELECT p.id, p.tenant_id, p.canonical_phone, p.user_id, p.erased_at
       FROM homes_participants p JOIN canonical_participant_tenants t ON t.tenant_id = p.tenant_id
       WHERE canonical_participant_phone_key(p.canonical_phone) = $1 ORDER BY p.id LIMIT 2 ${options.existingOnly ? "" : "FOR UPDATE OF p"}`,
      [canonicalPhone],
    );
    const user = users[0];
    const home = homes[0];
    if (users.length > 1 || homes.length > 1) return undefined;
    if (user && (user.phone_number !== canonicalPhone || user.identity_state !== "active")) return undefined;
    if (home && (home.erased_at || home.canonical_phone !== canonicalPhone || (home.user_id && home.user_id !== user?.id))) return undefined;
    if (input.domain === "homes" && home && home.tenant_id !== input.tenantId) return undefined;

    if (input.claim.kind === "stored_owner") {
      const owner = await loadStoredOwner(transaction, input.claim.binding, input);
      if (!owner || !user || owner.userId !== user.id) return undefined;
      if (input.domain === "homes") {
        if (!home || home.id !== owner.participantId || home.user_id !== user.id) return undefined;
        return { userId: user.id, canonicalPhone, participantId: home.id };
      }
      return { userId: user.id, canonicalPhone };
    }

    if (options.existingOnly) {
      if (!user || (input.domain === "homes" && (!home || home.user_id !== user.id))) return undefined;
      return input.domain === "homes" && home ? { userId: user.id, canonicalPhone, participantId: home.id }
        : { userId: user.id, canonicalPhone };
    }
    const canonicalUser = user ?? await insertCanonicalUser(transaction, canonicalPhone, options.now);
    if (!canonicalUser) return undefined;
    if (input.domain === "commerce") return { userId: canonicalUser.id, canonicalPhone };

    const existingLink = await transaction.queryOne<{ id: string }>(
      "SELECT id FROM homes_participants WHERE user_id = $1",
      [canonicalUser.id],
    );
    if (existingLink && existingLink.id !== home?.id) return undefined;
    if (home) {
      if (!home.user_id) await transaction.execute("UPDATE homes_participants SET user_id = $1 WHERE id = $2 AND user_id IS NULL", [canonicalUser.id, home.id]);
      return { userId: canonicalUser.id, canonicalPhone, participantId: home.id };
    }

    const now = new Date().toISOString();
    const participant = await transaction.queryOne<{ id: string }>(
      `INSERT INTO homes_participants (id, tenant_id, canonical_phone, source_channel, user_id, created_at, updated_at)
       VALUES ($1, $2, $3, 'whatsapp', $4, $5, $5) ON CONFLICT (tenant_id, canonical_phone) DO NOTHING
       RETURNING id`,
      [randomUUID(), input.tenantId, canonicalPhone, canonicalUser.id, now],
    );
    if (!participant) throw new Error("Homes participant changed while resolving the verified owner.");
    return { userId: canonicalUser.id, canonicalPhone, participantId: participant.id };
  });
}

// The stored binding is read by ID under the identity lock. Its tenant, route and domain
// must equal the context's, and the stored phone must have the same canonical key.
async function loadStoredOwner(
  db: AppDatabase,
  binding: StoredOwnerBinding,
  input: CanonicalParticipantContext,
): Promise<{ userId: string; participantId?: string } | undefined> {
  if (binding.kind === "item_interest_session") return input.domain === "commerce" ? loadCommerceWebOwner(db, binding.id, input, true) : undefined;
  if (binding.kind === "commerce_web_session") return input.domain === "commerce" ? loadCommerceWebOwner(db, binding.id, input) : undefined;
  if (binding.kind !== "homes_mobile_session" || input.domain !== "homes") return undefined;
  const row = await db.queryOne<{ tenant_id: string; route_id: string; participant_id: string; user_id: string | null; phone: string | null }>(
    `SELECT s.tenant_id, s.route_id, s.participant_id, p.user_id, canonical_participant_phone_key(s.canonical_phone) AS phone
     FROM homes_mobile_sessions s JOIN homes_participants p ON p.id = s.participant_id AND p.tenant_id = s.tenant_id
       AND p.canonical_phone = s.canonical_phone
     WHERE s.id = $1 AND s.revoked_at IS NULL AND s.expires_at > $2`,
    [binding.id, new Date().toISOString()],
  );
  if (!row?.user_id || row.tenant_id !== input.tenantId || row.route_id !== input.routeId) return undefined;
  if (row.phone !== await canonicalParticipantPhoneKey(db, input.phoneNumber)) return undefined;
  return { userId: row.user_id, participantId: row.participant_id };
}

// A web session also stops during a suspension or a deletion request, before erasure runs.
async function loadCommerceWebOwner(
  db: AppDatabase,
  sessionId: string,
  input: CanonicalParticipantContext,
  interest = false,
): Promise<{ userId: string } | undefined> {
  const row = await db.queryOne<{ tenant_id: string; route_id: string; user_id: string; phone: string | null; current: string | null }>(
    `SELECT s.tenant_id, s.route_id, s.user_id, canonical_participant_phone_key(s.canonical_phone) AS phone,
       canonical_participant_phone_key(u.phone_number) AS current
     FROM ${interest ? "item_interest_sessions" : "commerce_web_sessions"} s JOIN users u ON u.id = s.user_id
     WHERE s.id = $1 AND s.revoked_at IS NULL AND s.expires_at > $2 AND u.identity_state = 'active'
       AND NOT EXISTS (SELECT 1 FROM neo_task_erased_participants e WHERE e.participant_id = u.id)
       AND NOT EXISTS (SELECT 1 FROM privacy_requests p WHERE p.user_id = u.id AND p.request_type = 'deletion'
         AND p.status IN ('pending', 'in_review', 'fulfilment_blocked'))
     FOR SHARE OF s`,
    [sessionId, new Date().toISOString()],
  );
  if (!row || row.tenant_id !== input.tenantId || row.route_id !== input.routeId) return undefined;
  const phone = await canonicalParticipantPhoneKey(db, input.phoneNumber);
  if (row.phone !== phone || row.current !== phone) return undefined;
  return { userId: row.user_id };
}

/**
 * Expiry purge declared by PLATFORM_IDENTITY_DATA_CLASSIFICATION: checkout proofs 7 days and
 * Homes staff authorizations 30 days after `expires_at`, consumed or not. Commerce web
 * challenges go after 1 day and web sessions after 7.
 */
export async function purgeExpiredCanonicalIdentityProofs(db: AppDatabase, now: string = new Date().toISOString()): Promise<{ checkoutProofs: number; staffAuthorizations: number }> {
  const before = (days: number) => new Date(Date.parse(now) - days * 24 * 60 * 60 * 1000).toISOString();
  const checkoutProofs = Number((await db.execute("DELETE FROM web_checkout_identity_proofs WHERE expires_at < $1", [before(7)])).changes);
  const staffAuthorizations = Number((await db.execute("DELETE FROM homes_staff_authorizations WHERE expires_at < $1", [before(30)])).changes);
  await db.execute("DELETE FROM commerce_web_challenges WHERE expires_at < $1", [before(1)]);
  await db.execute("DELETE FROM commerce_web_sessions WHERE expires_at < $1", [before(7)]);
  await db.execute("DELETE FROM item_interest_challenges WHERE expires_at < $1", [before(1)]);
  await db.execute("DELETE FROM item_interest_sessions WHERE expires_at < $1", [before(7)]);
  return { checkoutProofs, staffAuthorizations };
}

export async function insertCanonicalUser(db: AppDatabase, canonicalPhone: string, now = new Date().toISOString()): Promise<CanonicalUserRow | undefined> {
  const inserted = await db.queryOne<CanonicalUserRow>(
    `INSERT INTO users (id, phone_number, roles_json, created_at, updated_at)
     VALUES ($1, $2, '[]', $3, $3) ON CONFLICT (phone_number) DO NOTHING
     RETURNING id, phone_number, identity_state`,
    [randomUUID(), canonicalPhone, now],
  );
  if (inserted) return inserted;
  return db.queryOne<CanonicalUserRow>(
    "SELECT id, phone_number, identity_state FROM users WHERE phone_number = $1 AND identity_state = 'active' FOR UPDATE",
    [canonicalPhone],
  );
}

export type BankOption = { code: string; name: string };
export type ResolvedBankAccount = { accountName: string; accountNumber: string; bankCode: string; providerReference?: string };
export type IdentityProvider = {
  name: "mock" | "paystack";
  listBanks(): Promise<BankOption[]>;
  resolveBankAccount(input: { accountNumber: string; bankCode: string }): Promise<ResolvedBankAccount>;
};

type PayoutAccountRow = {
  id: string;
  merchant_id: string;
  provider: "mock" | "paystack";
  bank_code: string;
  bank_name: string;
  account_number_encrypted: string;
  account_number_last4: string;
  resolved_account_name: string;
  provider_reference: string | null;
  status: "pending_confirmation" | "confirmed" | "declined" | "replaced";
  confirmed_at: string | null;
  created_at: string;
  updated_at: string;
};

export type MerchantPayoutAccount = {
  id: string;
  merchantId: string;
  provider: "mock" | "paystack";
  bankCode: string;
  bankName: string;
  accountNumberLast4: string;
  resolvedAccountName: string;
  providerReference?: string;
  status: "pending_confirmation" | "confirmed" | "declined" | "replaced";
  confirmedAt?: string;
  createdAt: string;
  updatedAt: string;
};

export const mockIdentityProvider: IdentityProvider = {
  name: "mock",
  async listBanks() {
    return [
      { code: "058", name: "Guaranty Trust Bank" },
      { code: "044", name: "Access Bank" },
    ];
  },
  async resolveBankAccount(input) {
    return { accountName: "NEO TEST MERCHANT", accountNumber: input.accountNumber, bankCode: input.bankCode, providerReference: `mock_${input.bankCode}_${input.accountNumber.slice(-4)}` };
  },
};

export function createIdentityProviderFromEnv(env: RuntimeEnv): IdentityProvider {
  if (env.MOCK_IDENTITY_PROVIDER) return mockIdentityProvider;
  if ((env.IDENTITY_PROVIDER ?? "paystack") !== "paystack" || !env.PAYSTACK_SECRET_KEY) throw new Error("Paystack identity provider is not configured.");

  const request = async <T>(path: string): Promise<T> => {
    const response = await fetch(`https://api.paystack.co${path}`, { headers: { Authorization: `Bearer ${env.PAYSTACK_SECRET_KEY}` }, signal: AbortSignal.timeout(10_000) });
    const payload = (await response.json()) as { status?: boolean; message?: string; data?: T };
    if (!response.ok || !payload.status || !payload.data) throw new Error(payload.message ?? `Paystack identity request failed (${response.status}).`);
    return payload.data;
  };

  return {
    name: "paystack",
    async listBanks() {
      const banks = await request<Array<{ active?: boolean; code?: string; name?: string }>>("/bank?country=nigeria&currency=NGN&type=nuban");
      return banks.filter((bank) => bank.active !== false && bank.code && bank.name).map((bank) => ({ code: bank.code!, name: bank.name! })).sort((a, b) => a.name.localeCompare(b.name));
    },
    async resolveBankAccount(input) {
      const query = new URLSearchParams({ account_number: input.accountNumber, bank_code: input.bankCode });
      const account = await request<{ account_name?: string; account_number?: string }>(`/bank/resolve?${query}`);
      if (!account.account_name || !account.account_number) throw new Error("Paystack did not return resolved account details.");
      return { accountName: account.account_name, accountNumber: account.account_number, bankCode: input.bankCode };
    },
  };
}

export async function submitMerchantPayoutAccount(db: AppDatabase, input: { merchantId: string; bankCode: string; accountNumber: string; encryptionSecret: string; provider: IdentityProvider; actor: AuditActor }): Promise<MerchantPayoutAccount> {
  await getMerchant(db, input.merchantId);
  const bankCode = required(input.bankCode, "Bank");
  const accountNumber = required(input.accountNumber, "Account number");
  if (!/^\d{10}$/.test(accountNumber)) throw new Error("Account number must be 10 digits.");
  const banks = await input.provider.listBanks();
  const bank = banks.find((item) => item.code === bankCode);
  if (!bank) throw new Error("Choose a supported Nigerian bank.");
  const resolved = await input.provider.resolveBankAccount({ accountNumber, bankCode });
  if (resolved.accountNumber !== accountNumber || resolved.bankCode !== bankCode) throw new Error("Resolved account details did not match the request.");

  const now = new Date().toISOString();
  const id = createSortableId();
  return await db.transaction(async (transaction) => {
    await transaction.execute(
      `INSERT INTO merchant_payout_accounts (id, merchant_id, provider, bank_code, bank_name, account_number_encrypted, account_number_last4, resolved_account_name, provider_reference, status, confirmed_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'pending_confirmation', NULL, $10, $11)`,
      [id, input.merchantId, input.provider.name, bankCode, bank.name, encryptAccountNumber(accountNumber, input.encryptionSecret), accountNumber.slice(-4), required(resolved.accountName, "Resolved account name"), resolved.providerReference ?? null, now, now],
    );
    const account = await getMerchantPayoutAccount(transaction, input.merchantId, id);
    await insertAuditLogAsync(transaction, { actor: input.actor, action: "merchant.payout_account_resolved", entityType: "merchant_payout_account", entityId: id, before: null, after: publicAccount(account) });
    return account;
  });
}

export async function confirmMerchantPayoutAccount(db: AppDatabase, input: { merchantId: string; payoutAccountId: string; confirm: boolean; actor: AuditActor }): Promise<MerchantPayoutAccount> {
  return await db.withAdvisoryLock(`merchant-payout-account:${input.merchantId}`, async () => {
    return await db.transaction(async (transaction) => {
      const account = await getMerchantPayoutAccount(transaction, input.merchantId, input.payoutAccountId);
      if (account.status !== "pending_confirmation") throw new Error("This payout account is no longer awaiting confirmation.");
      const now = new Date().toISOString();

      if (!input.confirm) {
        const result = await transaction.execute(
          "UPDATE merchant_payout_accounts SET status = 'declined', updated_at = $1 WHERE id = $2 AND merchant_id = $3 AND status = 'pending_confirmation'",
          [now, account.id, input.merchantId],
        );
        if (result.changes !== 1) throw new Error("This payout account is no longer awaiting confirmation.");
      } else {
        const replaced = await activePayoutAccountForMerchant(transaction, input.merchantId);
        await transaction.execute(
          "UPDATE merchant_payout_accounts SET status = 'replaced', updated_at = $1 WHERE merchant_id = $2 AND status = 'confirmed'",
          [now, input.merchantId],
        );
        if (replaced) {
          await insertAuditLogAsync(transaction, {
            actor: input.actor,
            action: "merchant.payout_account_replaced",
            entityType: "merchant_payout_account",
            entityId: replaced.id,
            before: publicAccount(replaced),
            after: publicAccount(await getMerchantPayoutAccount(transaction, input.merchantId, replaced.id)),
          });
        }
        const result = await transaction.execute(
          "UPDATE merchant_payout_accounts SET status = 'confirmed', confirmed_at = $1, updated_at = $2 WHERE id = $3 AND merchant_id = $4 AND status = 'pending_confirmation'",
          [now, now, account.id, input.merchantId],
        );
        if (result.changes !== 1) throw new Error("This payout account is no longer awaiting confirmation.");
        const beforeMerchant = await getMerchant(transaction, input.merchantId);
        await transaction.execute("UPDATE merchants SET kyc_level = CASE WHEN kyc_level = 'identity_verified' THEN kyc_level ELSE 'bank_verified' END, updated_at = $1 WHERE id = $2", [now, input.merchantId]);
        const afterMerchant = await getMerchant(transaction, input.merchantId);
        if (beforeMerchant.kycLevel !== afterMerchant.kycLevel) {
          await insertAuditLogAsync(transaction, { actor: input.actor, action: "merchant.kyc_level_changed", entityType: "merchant", entityId: input.merchantId, before: beforeMerchant, after: afterMerchant });
        }
      }
      const after = await getMerchantPayoutAccount(transaction, input.merchantId, account.id);
      await insertAuditLogAsync(transaction, { actor: input.actor, action: input.confirm ? "merchant.payout_account_confirmed" : "merchant.payout_account_declined", entityType: "merchant_payout_account", entityId: account.id, before: publicAccount(account), after: publicAccount(after) });
      return after;
    });
  });
}

export async function payoutAccountsForMerchant(db: AppDatabase, merchantId: string): Promise<MerchantPayoutAccount[]> {
  return (await db.query<PayoutAccountRow>("SELECT * FROM merchant_payout_accounts WHERE merchant_id = $1 ORDER BY created_at DESC, id DESC", [merchantId])).map(mapAccount);
}

export async function activePayoutAccountForMerchant(db: AppDatabase, merchantId: string): Promise<MerchantPayoutAccount | undefined> {
  const row = await db.queryOne<PayoutAccountRow>("SELECT * FROM merchant_payout_accounts WHERE merchant_id = $1 AND status = 'confirmed' ORDER BY created_at DESC, id DESC LIMIT 1", [merchantId]);
  return row ? mapAccount(row) : undefined;
}

export async function decryptMerchantPayoutAccountNumber(db: AppDatabase, merchantId: string, payoutAccountId: string, secret: string): Promise<string> {
  const row = await db.queryOne<PayoutAccountRow>("SELECT * FROM merchant_payout_accounts WHERE id = $1 AND merchant_id = $2", [payoutAccountId, merchantId]);
  if (!row) throw new Error("Payout account not found.");
  return decryptAccountNumber(row.account_number_encrypted, secret);
}

async function getMerchantPayoutAccount(db: AppDatabase, merchantId: string, id: string): Promise<MerchantPayoutAccount> {
  const row = await db.queryOne<PayoutAccountRow>("SELECT * FROM merchant_payout_accounts WHERE id = $1 AND merchant_id = $2", [id, merchantId]);
  if (!row) throw new Error("Payout account not found.");
  return mapAccount(row);
}

function mapAccount(row: PayoutAccountRow): MerchantPayoutAccount {
  return { id: row.id, merchantId: row.merchant_id, provider: row.provider, bankCode: row.bank_code, bankName: row.bank_name, accountNumberLast4: row.account_number_last4, resolvedAccountName: row.resolved_account_name, providerReference: row.provider_reference ?? undefined, status: row.status, confirmedAt: row.confirmed_at ?? undefined, createdAt: row.created_at, updatedAt: row.updated_at };
}

function publicAccount(account: MerchantPayoutAccount): MerchantPayoutAccount { return account; }

function encryptAccountNumber(value: string, secret: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", createHash("sha256").update(required(secret, "Encryption secret")).digest(), iv);
  const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), encrypted].map((part) => part.toString("base64url")).join(".");
}

function decryptAccountNumber(value: string, secret: string): string {
  const [iv, tag, encrypted] = value.split(".").map((part) => Buffer.from(part ?? "", "base64url"));
  const decipher = createDecipheriv("aes-256-gcm", createHash("sha256").update(required(secret, "Encryption secret")).digest(), iv!);
  decipher.setAuthTag(tag!);
  return Buffer.concat([decipher.update(encrypted!), decipher.final()]).toString("utf8");
}

function required(value: string | undefined, label: string): string {
  const trimmed = value?.trim();
  if (!trimmed) throw new Error(`${label} is required.`);
  return trimmed;
}
