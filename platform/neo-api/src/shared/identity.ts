import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";

import { insertAuditLogAsync, type AuditActor } from "./audit";
import { getMerchant } from "../commerce/commerce";
import type { AppDatabase } from "./db";
import { createSortableId } from "./domain";
import type { RuntimeEnv } from "./env";

type CanonicalParticipantContext = {
  // Only an authenticated channel adapter can construct this context.
  tenantId: string;
  routeId: string;
  domain: "commerce" | "homes";
  phoneNumber: string;
  claim:
    | { kind: "verified_entry" }
    | {
        kind: "stored_owner";
        tenantId: string;
        routeId: string;
        domain: "commerce" | "homes";
        userId: string;
        participantId?: string;
      };
};

export type CanonicalParticipant = {
  userId: string;
  canonicalPhone: string;
  participantId?: string;
};

type CanonicalUserRow = { id: string; phone_number: string; identity_state: string };
type CanonicalHomesRow = {
  id: string;
  tenant_id: string;
  canonical_phone: string;
  user_id: string | null;
  erased_at: string | null;
};

async function canonicalParticipantPhoneKey(db: AppDatabase, phoneNumber: string): Promise<string | undefined> {
  return (await db.queryOne<{ phone: string | null }>("SELECT canonical_participant_phone_key($1) AS phone", [phoneNumber]))?.phone ?? undefined;
}

// Every spelling of one number takes the same lock: the key is the canonical
// participant phone key, never the caller's string.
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

export async function resolveCanonicalParticipant(
  db: AppDatabase,
  input: CanonicalParticipantContext,
): Promise<CanonicalParticipant | undefined> {
  if (!input.routeId.trim()) return undefined;
  if (input.claim.kind === "stored_owner" && (
    input.claim.tenantId !== input.tenantId || input.claim.routeId !== input.routeId || input.claim.domain !== input.domain
  )) return undefined;
  const phone = await canonicalParticipantPhoneKey(db, input.phoneNumber);
  if (!phone || (input.domain === "homes" && !/^\+234[789][0-9]{9}$/.test(phone))) return undefined;

  return withCanonicalParticipantLock(db, phone, async (transaction, canonicalPhone) => {
    if (!await transaction.queryOne("SELECT tenant_id FROM canonical_participant_tenants WHERE tenant_id = $1", [input.tenantId])) return undefined;
    const users = await transaction.query<CanonicalUserRow>(
      `SELECT id, phone_number, identity_state FROM users
       WHERE canonical_participant_phone_key(phone_number) = $1 ORDER BY id LIMIT 2 FOR UPDATE`,
      [canonicalPhone],
    );
    const homes = await transaction.query<CanonicalHomesRow>(
      `SELECT p.id, p.tenant_id, p.canonical_phone, p.user_id, p.erased_at
       FROM homes_participants p JOIN canonical_participant_tenants t ON t.tenant_id = p.tenant_id
       WHERE canonical_participant_phone_key(p.canonical_phone) = $1 ORDER BY p.id LIMIT 2 FOR UPDATE OF p`,
      [canonicalPhone],
    );
    const user = users[0];
    const home = homes[0];
    if (users.length > 1 || homes.length > 1) return undefined;
    if (user && (user.phone_number !== canonicalPhone || user.identity_state !== "active")) return undefined;
    if (home && (home.erased_at || home.canonical_phone !== canonicalPhone || (home.user_id && home.user_id !== user?.id))) return undefined;
    if (input.domain === "homes" && home && home.tenant_id !== input.tenantId) return undefined;

    if (input.claim.kind === "stored_owner") {
      if (user?.id !== input.claim.userId) return undefined;
      if (input.domain === "homes") {
        if (!home || home.id !== input.claim.participantId || home.user_id !== user.id) return undefined;
        return { userId: user.id, canonicalPhone, participantId: home.id };
      }
      return { userId: user.id, canonicalPhone };
    }

    const canonicalUser = user ?? await insertCanonicalUser(transaction, canonicalPhone);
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

async function insertCanonicalUser(db: AppDatabase, canonicalPhone: string): Promise<CanonicalUserRow | undefined> {
  const now = new Date().toISOString();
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
