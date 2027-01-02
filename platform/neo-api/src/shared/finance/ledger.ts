import { randomUUID } from "node:crypto";

import { getAffiliateCampaign, getAffiliateLink, type CampaignRecord } from "../../commerce/affiliates";
import { insertAuditLogAsync } from "../audit";
import type { AppDatabase } from "../db";
import type { Currency, PayoutRecipientType } from "../domain";
import { getOrder, type OrderItemRecord, type OrderRecord } from "../../commerce/orders";
import type { PaymentRecord } from "../payments";
import {
  ACTIVE_SETTLEMENT_POLICY_VERSION,
  allocateSettlement,
  percentageOfMinorUnits,
  type SettlementAllocation,
  type SettlementReleaseState,
} from "./settlement-policy";

export type FinancialAccountOwnerType = "platform" | "merchant" | "creator" | "courier" | "provider";
export type FinancialAccountClass = "asset" | "liability" | "revenue" | "expense";
export type JournalDirection = "debit" | "credit";

export type FinancialAccount = {
  id: string;
  ownerType: FinancialAccountOwnerType;
  ownerId: string;
  accountCode: string;
  accountClass: FinancialAccountClass;
  normalSide: JournalDirection;
  currency: Currency;
  createdAt: string;
};

export type FinancialJournalEntry = {
  id: string;
  journalTransactionId: string;
  account: FinancialAccount;
  entryIndex: number;
  direction: JournalDirection;
  amount: number;
  memo: string;
  createdAt: string;
};

export type FinancialJournalTransaction = {
  id: string;
  transactionType: string;
  sourceType: string;
  sourceId: string;
  sourceEventId: string;
  idempotencyKey: string;
  policyVersion: string;
  currency: Currency;
  debitTotal: number;
  creditTotal: number;
  reversalOfTransactionId?: string;
  description: string;
  occurredAt: string;
  createdAt: string;
  entries: FinancialJournalEntry[];
};

type PaymentRecipient = { paymentId: string; recipientType: PayoutRecipientType; recipientId: string; currency: Currency };

export type RecipientSettlementBalance = {
  held: number;
  available: number;
  total: number;
};

export type SettlementAdjustmentOwners = {
  merchant: number;
  creator: number;
  courier: number;
  neo: number;
};

export type SettlementNegativeBalance = {
  ownerType: PayoutRecipientType;
  ownerId: string;
  currency: Currency;
  amount: number;
};

type AccountInput = Omit<FinancialAccount, "id" | "createdAt">;
type EntryInput = {
  account: AccountInput;
  direction: JournalDirection;
  amount: number;
  memo: string;
};

type AccountRow = {
  id: string;
  owner_type: FinancialAccountOwnerType;
  owner_id: string;
  account_code: string;
  account_class: FinancialAccountClass;
  normal_side: JournalDirection;
  currency: Currency;
  created_at: string;
};

type TransactionRow = {
  id: string;
  transaction_type: string;
  source_type: string;
  source_id: string;
  source_event_id: string;
  idempotency_key: string;
  policy_version: string;
  currency: Currency;
  debit_total: number;
  credit_total: number;
  reversal_of_transaction_id: string | null;
  description: string;
  occurred_at: string;
  created_at: string;
};

type EntryRow = {
  id: string;
  journal_transaction_id: string;
  entry_index: number;
  direction: JournalDirection;
  amount: number;
  memo: string;
  created_at: string;
  account_id: string;
  owner_type: FinancialAccountOwnerType;
  owner_id: string;
  account_code: string;
  account_class: FinancialAccountClass;
  normal_side: JournalDirection;
  currency: Currency;
  account_created_at: string;
};

type SettlementPayment = Pick<PaymentRecord, "id" | "amount" | "currency" | "confirmedAt" | "providerFee">;

export async function postJournalTransaction(
  db: AppDatabase,
  input: {
    transactionType: string;
    sourceType: string;
    sourceId: string;
    sourceEventId: string;
    idempotencyKey: string;
    policyVersion: string;
    currency: Currency;
    reversalOfTransactionId?: string;
    description: string;
    occurredAt: string;
    entries: EntryInput[];
  },
): Promise<FinancialJournalTransaction> {
  const { entries, debitTotal, creditTotal } = balancedEntries(input);

  return await db.withAdvisoryLock(`financial-journal:${input.idempotencyKey}`, async () => await db.transaction(async (transaction) => {
    const now = new Date().toISOString();
    const id = randomUUID();
    const inserted = await transaction.execute(
      `INSERT INTO financial_journal_transactions (
        id, transaction_type, source_type, source_id, source_event_id, idempotency_key,
        policy_version, currency, debit_total, credit_total, reversal_of_transaction_id,
        description, occurred_at, created_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
      ON CONFLICT DO NOTHING`,
      [
        id,
        required(input.transactionType, "Journal transaction type"),
        required(input.sourceType, "Journal source type"),
        required(input.sourceId, "Journal source id"),
        required(input.sourceEventId, "Journal source event id"),
        required(input.idempotencyKey, "Journal idempotency key"),
        required(input.policyVersion, "Settlement policy version"),
        input.currency,
        debitTotal,
        creditTotal,
        input.reversalOfTransactionId ?? null,
        required(input.description, "Journal description"),
        required(input.occurredAt, "Journal occurrence time"),
        now,
      ],
    );

    if (inserted.changes === 0) {
      const existing = await journalTransactionByIdentity(transaction, input.idempotencyKey, input.sourceType, input.sourceEventId, input.transactionType);
      if (!existing) throw new Error("Financial journal idempotency conflict could not be resolved.");
      assertEquivalentJournal(existing, input, entries, debitTotal, creditTotal);
      return existing;
    }

    for (const [entryIndex, entry] of entries.entries()) {
      const account = await ensureFinancialAccount(transaction, entry.account, now);
      await transaction.execute(
        `INSERT INTO financial_journal_entries (
          id, journal_transaction_id, account_id, entry_index, direction, amount, memo, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [randomUUID(), id, account.id, entryIndex, entry.direction, entry.amount, required(entry.memo, "Journal entry memo"), now],
      );
    }

    const posted = await getJournalTransaction(transaction, id);
    await insertAuditLogAsync(transaction, {
      actor: { actorType: "system", actorId: "financial-ledger" },
      action: input.reversalOfTransactionId ? "financial_journal.reversed" : "financial_journal.posted",
      entityType: "financial_journal_transaction",
      entityId: posted.id,
      before: null,
      after: posted,
    });
    return posted;
  }));
}

export async function reverseJournalTransaction(
  db: AppDatabase,
  input: {
    transactionId: string;
    sourceType: string;
    sourceId: string;
    sourceEventId: string;
    idempotencyKey: string;
    description: string;
    occurredAt: string;
  },
): Promise<FinancialJournalTransaction> {
  const original = await getJournalTransaction(db, input.transactionId);
  if (original.reversalOfTransactionId) throw new Error("A reversal transaction cannot itself be reversed.");
  const existingReversal = await db.queryOne<{ id: string; idempotency_key: string }>(
    "SELECT id, idempotency_key FROM financial_journal_transactions WHERE reversal_of_transaction_id = $1",
    [original.id],
  );
  if (existingReversal) {
    if (existingReversal.idempotency_key === input.idempotencyKey) return await getJournalTransaction(db, existingReversal.id);
    throw new Error("Financial journal transaction has already been reversed.");
  }
  return await postJournalTransaction(db, {
    transactionType: "reversal",
    sourceType: input.sourceType,
    sourceId: input.sourceId,
    sourceEventId: input.sourceEventId,
    idempotencyKey: input.idempotencyKey,
    policyVersion: original.policyVersion,
    currency: original.currency,
    reversalOfTransactionId: original.id,
    description: input.description,
    occurredAt: input.occurredAt,
    entries: original.entries.map((entry) => ({
      account: accountInput(entry.account),
      direction: entry.direction === "debit" ? "credit" : "debit",
      amount: entry.amount,
      memo: `Reversal: ${entry.memo}`,
    })),
  });
}

export async function getJournalTransaction(db: AppDatabase, id: string): Promise<FinancialJournalTransaction> {
  const row = await db.queryOne<TransactionRow>("SELECT * FROM financial_journal_transactions WHERE id = $1", [id]);
  if (!row) throw new Error(`Financial journal transaction not found: ${id}`);
  return await mapJournalTransaction(db, row);
}

export async function postPaymentCaptureAllocation(
  db: AppDatabase,
  input: { order: OrderRecord; payment: SettlementPayment; sourceEventId: string },
): Promise<{ allocation: SettlementAllocation; creatorId?: string; transaction: FinancialJournalTransaction }> {
  const settlement = await settlementForOrder(db, input.order, input.payment, "held");
  const transaction = await postJournalTransaction(db, captureJournal(input, settlement));
  await applyOutstandingSettlementRecovery(db, {
    paymentId: input.payment.id,
    currency: input.payment.currency,
    merchantId: input.order.merchantId,
    creatorId: settlement.creatorId,
  });
  return { ...settlement, transaction };
}

export async function settlementAllocationForPayment(
  db: AppDatabase,
  input: { order: OrderRecord; payment: SettlementPayment },
): Promise<{ allocation: SettlementAllocation; creatorId?: string }> {
  return await settlementForOrder(db, input.order, input.payment, "held");
}

// merchantSettlementCheck repeats these rules to find orders that need no sync, so change both together.
export async function ensurePaymentSettlement(
  db: AppDatabase,
  input: { order: OrderRecord; payment: SettlementPayment; releaseState: SettlementReleaseState },
): Promise<{
  allocation: SettlementAllocation;
  creatorId?: string;
  capture: FinancialJournalTransaction;
  release?: FinancialJournalTransaction;
}> {
  const captured = await postPaymentCaptureAllocation(db, {
    order: input.order,
    payment: input.payment,
    sourceEventId: `payment:${input.payment.id}:confirmed`,
  });
  if (input.releaseState !== "releasable") return { allocation: captured.allocation, creatorId: captured.creatorId, capture: captured.transaction };

  const releasedSettlement = await settlementForOrder(db, input.order, input.payment, "releasable");
  const release = await postJournalTransaction(db, releaseJournal(input, captured));
  return { allocation: releasedSettlement.allocation, creatorId: captured.creatorId, capture: captured.transaction, release };
}

export async function recipientSettlementBalance(
  db: AppDatabase,
  input: { paymentId: string; recipientType: PayoutRecipientType; recipientId: string; currency: Currency },
): Promise<RecipientSettlementBalance> {
  const rows = await db.query<{ account_code: string; balance: number }>(
    `SELECT financial_accounts.account_code,
            SUM(CASE WHEN financial_journal_entries.direction = 'credit'
                     THEN financial_journal_entries.amount ELSE -financial_journal_entries.amount END) AS balance
     FROM financial_journal_entries
     INNER JOIN financial_accounts ON financial_accounts.id = financial_journal_entries.account_id
     INNER JOIN financial_journal_transactions ON financial_journal_transactions.id = financial_journal_entries.journal_transaction_id
     WHERE financial_journal_transactions.source_type = 'payment'
       AND financial_journal_transactions.source_id = $1
       AND financial_journal_transactions.currency = $2
       AND financial_accounts.owner_type = $3
       AND financial_accounts.owner_id = $4
     GROUP BY financial_accounts.account_code`,
    [input.paymentId, input.currency, input.recipientType, input.recipientId],
  );
  const heldCode = `${input.recipientType}_payable_held`;
  const availableCode = `${input.recipientType}_payable_available`;
  const held = rows.find((row) => row.account_code === heldCode)?.balance ?? 0;
  const available = rows.find((row) => row.account_code === availableCode)?.balance ?? 0;
  assertNonNegativeBalance(held, "Held settlement balance");
  assertNonNegativeBalance(available, "Available settlement balance");
  return { held, available, total: held + available };
}

/** `recipientSettlementBalance` and `recipientSettlementBeforePayouts` for every payment of one owner, read together. */
export async function recipientSettlementBalances(
  db: AppDatabase,
  owner: { recipientType: PayoutRecipientType; recipientId: string },
): Promise<(payment: { id: string; currency: Currency }) => RecipientSettlementBalance & { beforePayouts: number }> {
  const rows = await db.query<{ source_id: string; currency: string; held: number | null; available: number | null; before_payouts: number | null }>(
    `SELECT source_id, currency,
            SUM(amount) FILTER (WHERE account_code = $3) AS held,
            SUM(amount) FILTER (WHERE account_code = $4) AS available,
            SUM(amount) FILTER (WHERE transaction_type <> 'payout_transfer') AS before_payouts
     FROM (
       SELECT t.source_id, t.currency, t.transaction_type, a.account_code,
              CASE WHEN e.direction = 'credit' THEN e.amount ELSE -e.amount END AS amount
       FROM financial_accounts a
       INNER JOIN financial_journal_entries e ON e.account_id = a.id
       INNER JOIN financial_journal_transactions t ON t.id = e.journal_transaction_id
       WHERE a.owner_type = $1 AND a.owner_id = $2 AND a.account_code IN ($3, $4) AND t.source_type = 'payment'
     ) lines
     GROUP BY source_id, currency`,
    [owner.recipientType, owner.recipientId, `${owner.recipientType}_payable_held`, `${owner.recipientType}_payable_available`],
  );
  const balances = new Map(rows.map((row) => [`${row.currency}:${row.source_id}`, row]));
  return (payment) => {
    const row = balances.get(`${payment.currency}:${payment.id}`);
    const held = row?.held ?? 0;
    const available = row?.available ?? 0;
    assertNonNegativeBalance(held, "Held settlement balance");
    assertNonNegativeBalance(available, "Available settlement balance");
    return { held, available, total: held + available, beforePayouts: row?.before_payouts ?? 0 };
  };
}

/**
 * Reads one merchant's settlements together. The returned check gives a payment's balance only when `ensurePaymentSettlement`
 * would post nothing and every ledger check passes. Otherwise it returns undefined or throws, and the caller must run the real sync.
 */
export async function merchantSettlementCheck(
  db: AppDatabase,
  merchantId: string,
): Promise<(input: { order: OrderRecord; payment: SettlementPayment; releaseState: SettlementReleaseState }) => Promise<RecipientSettlementBalance | undefined>> {
  const journals = new Map<string, PostedJournal>();
  for (const row of await db.query<TransactionRow & Omit<EntryRow, "currency"> & { account_currency: Currency }>(
    `SELECT t.idempotency_key, t.transaction_type, t.source_type, t.source_id, t.policy_version, t.currency, t.debit_total, t.credit_total,
            t.reversal_of_transaction_id, e.direction, e.amount, a.owner_type, a.owner_id, a.account_code, a.account_class, a.normal_side,
            a.currency AS account_currency
     FROM orders
     INNER JOIN payments ON payments.order_id = orders.id
     INNER JOIN financial_journal_transactions t ON t.source_type = 'payment' AND t.source_id = payments.id
     LEFT JOIN (financial_journal_entries e INNER JOIN financial_accounts a ON a.id = e.account_id) ON e.journal_transaction_id = t.id
     WHERE orders.merchant_id = $1 AND t.transaction_type IN ('capture_allocation', 'payable_release')
     ORDER BY t.id, e.entry_index`,
    [merchantId],
  )) {
    const journal = journals.get(row.idempotency_key) ?? {
      transactionType: row.transaction_type,
      sourceType: row.source_type,
      sourceId: row.source_id,
      policyVersion: row.policy_version,
      currency: row.currency,
      debitTotal: row.debit_total,
      creditTotal: row.credit_total,
      reversalOfTransactionId: row.reversal_of_transaction_id ?? undefined,
      entries: [],
    };
    journals.set(row.idempotency_key, journal);
    if (row.direction === null) continue;
    journal.entries.push({
      account: { ownerType: row.owner_type, ownerId: row.owner_id, accountCode: row.account_code, accountClass: row.account_class, normalSide: row.normal_side, currency: row.account_currency },
      direction: row.direction,
      amount: row.amount,
    });
  }
  const recoveries = new Map((await db.query<{ recovery_payment_id: string; amount: number }>(
    `SELECT recovery_payment_id, SUM(amount) AS amount FROM settlement_recovery_allocations
     WHERE owner_type = 'merchant' AND owner_id = $1 GROUP BY recovery_payment_id`,
    [merchantId],
  )).map((row) => [row.recovery_payment_id, row.amount]));
  const negatives = new Map((await db.query<{ currency: string; amount: number }>(
    "SELECT currency, amount FROM settlement_negative_balances WHERE owner_type = 'merchant' AND owner_id = $1",
    [merchantId],
  )).map((row) => [row.currency, row.amount]));
  const balances = await recipientSettlementBalances(db, { recipientType: "merchant", recipientId: merchantId });

  const isPosted = (input: JournalInput): boolean => {
    const { entries, debitTotal, creditTotal } = balancedEntries(input);
    required(input.sourceId, "Journal source id");
    required(input.occurredAt, "Journal occurrence time");
    const existing = journals.get(input.idempotencyKey);
    if (!existing) return false;
    assertEquivalentJournal(existing, input, entries, debitTotal, creditTotal);
    return true;
  };

  return async ({ order, payment, releaseState }) => {
    // A creator commission depends on its campaign and on the creator's own ledger, so those orders always sync.
    if (order.attributionId || order.merchantId !== merchantId) return undefined;
    const settlement = await settlementForOrder(db, order, payment, "held");
    if (!isPosted(captureJournal({ order, payment, sourceEventId: `payment:${payment.id}:confirmed` }, settlement))) return undefined;
    if (releaseState === "releasable" && !isPosted(releaseJournal({ order, payment }, settlement))) return undefined;
    const balance = balances(payment);
    const recovered = recoveries.get(payment.id);
    if (recovered === undefined && (negatives.get(payment.currency) ?? 0) !== 0 && balance.held !== 0) return undefined;
    if (balance.beforePayouts !== settlement.allocation.netOwners.merchant - (recovered ?? 0)) return undefined;
    return balance;
  };
}

export async function settlementRecoveryAllocatedForPayment(
  db: AppDatabase,
  input: { paymentId: string; ownerType: PayoutRecipientType; ownerId: string },
): Promise<number> {
  const row = await db.queryOne<{ amount: number }>(
    `SELECT COALESCE(SUM(amount), 0) AS amount FROM settlement_recovery_allocations
     WHERE recovery_payment_id = $1 AND owner_type = $2 AND owner_id = $3`,
    [input.paymentId, input.ownerType, input.ownerId],
  );
  return row?.amount ?? 0;
}

/** What one payment owes its owner, ignoring what confirmed payouts already took out. */
export async function recipientSettlementBeforePayouts(
  db: AppDatabase,
  input: { paymentId: string; recipientType: PayoutRecipientType; recipientId: string; currency: Currency },
): Promise<number> {
  const row = await db.queryOne<{ amount: number }>(
    `SELECT COALESCE(SUM(CASE WHEN e.direction = 'credit' THEN e.amount ELSE -e.amount END), 0) AS amount
     FROM financial_journal_entries e
     INNER JOIN financial_journal_transactions t ON t.id = e.journal_transaction_id
     INNER JOIN financial_accounts a ON a.id = e.account_id
     WHERE t.transaction_type <> 'payout_transfer' AND t.source_type = 'payment' AND t.source_id = $1 AND t.currency = $2
       AND a.owner_type = $3 AND a.owner_id = $4 AND a.account_code IN ($5, $6)`,
    [input.paymentId, input.currency, input.recipientType, input.recipientId, `${input.recipientType}_payable_available`, `${input.recipientType}_payable_held`],
  );
  return Number(row?.amount ?? 0);
}

export async function settlementNegativeBalance(
  db: AppDatabase,
  input: { ownerType: PayoutRecipientType; ownerId: string; currency: Currency },
): Promise<SettlementNegativeBalance> {
  const row = await db.queryOne<{ amount: number }>(
    `SELECT amount FROM settlement_negative_balances
     WHERE owner_type = $1 AND owner_id = $2 AND currency = $3`,
    [input.ownerType, input.ownerId, input.currency],
  );
  return { ...input, amount: row?.amount ?? 0 };
}

/**
 * What an owner owes: the stored debt or the ledger's, whichever is more, plus what sales are short. An earlier version can leave
 * the stored debt too low until the next payout view, so it alone must not decide whether money may be sent.
 */
export async function amountOwedByOwner(
  db: AppDatabase,
  input: { ownerType: PayoutRecipientType; ownerId: string; currency: Currency },
): Promise<number> {
  const row = await db.queryOne<{ owed: number }>(
    `SELECT (GREATEST(COALESCE(SUM(sale.debt), 0), COALESCE((SELECT amount FROM settlement_negative_balances WHERE owner_type = $1 AND owner_id = $2 AND currency = $3), 0))
             + COALESCE(SUM(GREATEST(-sale.payable, 0)), 0))::bigint AS owed
     FROM (
       SELECT SUM(CASE WHEN e.direction = 'debit' THEN e.amount ELSE -e.amount END) FILTER (WHERE a.account_code = $4) AS debt,
              SUM(CASE WHEN e.direction = 'credit' THEN e.amount ELSE -e.amount END) FILTER (WHERE a.account_code <> $4) AS payable
       FROM financial_accounts a
       INNER JOIN financial_journal_entries e ON e.account_id = a.id
       INNER JOIN financial_journal_transactions t ON t.id = e.journal_transaction_id
       WHERE a.owner_type = $1 AND a.owner_id = $2 AND a.currency = $3 AND a.account_code IN ($4, $5, $6)
       GROUP BY t.source_type, t.source_id
     ) sale`,
    [input.ownerType, input.ownerId, input.currency, `${input.ownerType}_recovery_receivable`, `${input.ownerType}_payable_held`, `${input.ownerType}_payable_available`],
  );
  return row!.owed;
}

/**
 * Locks the owner's debt row until the transaction ends. Every version changes this row when it saves a debt. So a debt is either
 * saved already, and the next statement sees it, or it waits. The row is added if needed, because a missing row cannot be locked.
 */
export async function lockOwnerDebt(transaction: AppDatabase, input: { ownerType: PayoutRecipientType; ownerId: string; currency: Currency }): Promise<void> {
  await transaction.execute(
    `INSERT INTO settlement_negative_balances (owner_type, owner_id, currency, amount, created_at, updated_at)
     VALUES ($1, $2, $3, 0, $4, $4)
     ON CONFLICT (owner_type, owner_id, currency) DO UPDATE SET amount = settlement_negative_balances.amount`,
    [input.ownerType, input.ownerId, input.currency, new Date().toISOString()],
  );
}

export async function platformClearingBalance(db: AppDatabase, currency: Currency): Promise<number> {
  const row = await db.queryOne<{ balance: number }>(
    `SELECT COALESCE(SUM(CASE WHEN e.direction = 'debit' THEN e.amount ELSE -e.amount END), 0) AS balance
     FROM financial_journal_entries e
     INNER JOIN financial_accounts a ON a.id = e.account_id
     WHERE a.owner_type = 'platform' AND a.owner_id = 'neo' AND a.account_code = 'psp_clearing' AND a.currency = $1`,
    [currency],
  );
  return row?.balance ?? 0;
}

/** Whether the entries `ensurePaymentSettlement` posts for this state are already there. */
export async function isSettlementPosted(db: AppDatabase, paymentId: string, releaseState: SettlementReleaseState): Promise<boolean> {
  const keys = [`payment:${paymentId}:capture-allocation`, `payment:${paymentId}:payable-release`];
  const row = await db.queryOne<{ captured: boolean; released: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM financial_journal_transactions WHERE idempotency_key = $1) AS captured,
            EXISTS (SELECT 1 FROM financial_journal_transactions WHERE idempotency_key = $2) AS released`,
    keys,
  );
  return row!.captured && (row!.released || releaseState !== "releasable");
}

/** The debts one payment has repaid, for both of its owners. */
export async function debtsRepaidByPayment(db: AppDatabase, paymentId: string): Promise<Array<{ recipientType: PayoutRecipientType; recipientId: string; amount: number }>> {
  const rows = await db.query<{ owner_type: PayoutRecipientType; owner_id: string; amount: number }>(
    "SELECT owner_type, owner_id, amount FROM settlement_recovery_allocations WHERE recovery_payment_id = $1 ORDER BY owner_type DESC",
    [paymentId],
  );
  return rows.map((row) => ({ recipientType: row.owner_type, recipientId: row.owner_id, amount: row.amount }));
}

/**
 * A release moves a payment's full net amount. When part of the held money had already repaid a debt or gone back in a refund,
 * held ends below zero and available is too high by the same amount. This moves that amount back. Any other negative balance is
 * left alone, so the balance checks still refuse it. The caller holds a transaction.
 */
export async function correctOverRelease(db: AppDatabase, input: PaymentRecipient): Promise<void> {
  const { recipientType, recipientId, currency } = input;
  if (!await findOverRelease(db, input)) return;
  // Every change to a payment's ledger locks the payment row first, so two of them cannot deadlock.
  await db.queryOne("SELECT id FROM payments WHERE id = $1 FOR SHARE", [input.paymentId]);
  // Read again: the balances can change while this waits for the lock.
  const found = await findOverRelease(db, input);
  if (!found) return;
  if (found.shortage > 0) await returnRepayment(db, input, found.shortage, found.isSent);
  const excess = found.excess - found.shortage;
  if (excess === 0) return;
  // An earlier version can take more from held after a correction, so a payment can need another one.
  const key = `payment:${input.paymentId}:${recipientType}:release-correction:${found.corrections + 1}`;
  await postJournalTransaction(db, {
    transactionType: "payable_release_correction",
    sourceType: "payment",
    sourceId: input.paymentId,
    sourceEventId: key,
    idempotencyKey: key,
    policyVersion: ACTIVE_SETTLEMENT_POLICY_VERSION,
    currency,
    description: `Corrected a ${recipientType} release for money already recovered or refunded.`,
    occurredAt: new Date().toISOString(),
    entries: [
      entry(recipientAccount(recipientType, recipientId, "available", currency), "debit", excess, "Take back released money that was already used."),
      entry(recipientAccount(recipientType, recipientId, "held", currency), "credit", excess, "Clear the overdrawn held balance."),
    ],
  });
}

/**
 * An earlier version could send or give back money while a page view repaid a debt with it. The payment is then short by up to
 * that repayment, and the debt looks repaid. This records the missing part as debt again.
 */
async function returnRepayment(db: AppDatabase, input: PaymentRecipient, amount: number, isSent: boolean): Promise<void> {
  const { recipientType, recipientId, currency } = input;
  await postJournalTransaction(db, {
    // Part of the transfer when money was sent, so the balance before payouts stays right.
    transactionType: isSent ? "payout_transfer" : "payable_shortage_correction",
    sourceType: "payment",
    sourceId: input.paymentId,
    sourceEventId: returnedRepaymentKey(input),
    idempotencyKey: returnedRepaymentKey(input),
    policyVersion: ACTIVE_SETTLEMENT_POLICY_VERSION,
    currency,
    description: `Restored a ${recipientType} debt that was repaid with money already used.`,
    occurredAt: new Date().toISOString(),
    entries: [
      entry(recoveryAccount(recipientType, recipientId, currency), "debit", amount, "Record the debt again."),
      entry(recipientAccount(recipientType, recipientId, "held", currency), "credit", amount, "Clear the overdrawn held balance."),
    ],
  });
  await recordOwnerShortage(db, { ownerType: recipientType, ownerId: recipientId, amount }, currency, new Date().toISOString());
}

function returnedRepaymentKey(input: PaymentRecipient): string {
  return `payment:${input.paymentId}:${input.recipientType}:repayment-returned`;
}

/**
 * The stored debt is a copy of the ledger's. An earlier version could take one repayment off it twice. Raises it to the ledger's
 * amount and never lowers it. Both change in one transaction, so a committed difference is always a mistake. A debt that other
 * records do not prove is left for staff.
 */
export async function restoreStoredDebts(db: AppDatabase, ownerType: PayoutRecipientType, ownerId: string): Promise<void> {
  const tooLow = await db.query<{ currency: Currency }>(
    `SELECT currency FROM settlement_negative_balances n WHERE owner_type = $1 AND owner_id = $2 AND amount < ${LEDGER_DEBT}`,
    [ownerType, ownerId],
  );
  for (const { currency } of tooLow) {
    if (!await isDebtProven(db, ownerType, ownerId, currency)) continue;
    await db.transaction(async (transaction) => {
      // Waits for a change in progress. Later ones add to or subtract from what is stored here.
      const before = await transaction.queryOne<{ amount: number }>(
        "SELECT amount FROM settlement_negative_balances WHERE owner_type = $1 AND owner_id = $2 AND currency = $3 FOR UPDATE",
        [ownerType, ownerId, currency],
      );
      const raised = await transaction.execute(
        `UPDATE settlement_negative_balances n SET amount = ${LEDGER_DEBT}, updated_at = $4
         WHERE owner_type = $1 AND owner_id = $2 AND currency = $3 AND amount < ${LEDGER_DEBT}`,
        [ownerType, ownerId, currency, new Date().toISOString()],
      );
      if (raised.changes === 0) return;
      await insertAuditLogAsync(transaction, {
        actor: { actorType: "system", actorId: "financial-ledger" },
        action: "settlement_debt.restored",
        entityType: "settlement_negative_balance",
        entityId: `${ownerType}:${ownerId}:${currency}`,
        before,
        after: await settlementNegativeBalance(transaction, { ownerType, ownerId, currency }),
      });
    });
  }
}

/** What the ledger says the owner of row `n` in settlement_negative_balances owes. */
const LEDGER_DEBT = `(
  SELECT COALESCE(SUM(CASE WHEN e.direction = 'debit' THEN e.amount ELSE -e.amount END), 0)
  FROM financial_accounts a INNER JOIN financial_journal_entries e ON e.account_id = a.id
  WHERE a.owner_type = n.owner_type AND a.owner_id = n.owner_id AND a.currency = n.currency
    AND a.account_code = n.owner_type || '_recovery_receivable')`;

async function isDebtProven(db: AppDatabase, recipientType: PayoutRecipientType, recipientId: string, currency: Currency): Promise<boolean> {
  const payments = await db.query<{ id: string }>(
    `SELECT DISTINCT t.source_id AS id FROM financial_journal_transactions t
     INNER JOIN financial_journal_entries e ON e.journal_transaction_id = t.id
     INNER JOIN financial_accounts a ON a.id = e.account_id
     WHERE a.owner_type = $1 AND a.owner_id = $2 AND a.currency = $3 AND a.account_code = $4`,
    [recipientType, recipientId, currency, `${recipientType}_recovery_receivable`],
  );
  for (const payment of payments) {
    if (!await isLedgerProven(db, { paymentId: payment.id, recipientType, recipientId, currency })) return false;
  }
  return true;
}

/**
 * Whether other records account for all the money this payment's ledger shows for the owner: what was captured, less the refunds and
 * chargebacks the provider reported and the transfers that were paid, with every repayment on record. An amount that only looks like
 * a debt fails this. So does a debt next to money that is left on the sale, because a sale makes a debt only when nothing is left.
 * One statement, so an earlier version cannot commit between the reads.
 */
async function isLedgerProven(db: AppDatabase, input: PaymentRecipient): Promise<boolean> {
  const { paymentId, recipientType, recipientId, currency } = input;
  const row = await db.queryOne<{ proven: boolean | null }>(
    `SELECT ledger.others = 0
        AND (ledger.debt = 0 OR ledger.payable <= 0)
        AND ledger.repaid = (SELECT COALESCE(SUM(amount), 0) FROM settlement_recovery_allocations
          WHERE recovery_payment_id = $1 AND owner_type = $3 AND owner_id = $4 AND currency = $2)
        AND ledger.net = ledger.captured
          - (SELECT COALESCE(SUM((owner_allocation_json::jsonb ->> $3)::bigint), 0) FROM payment_adjustment_evidence
             WHERE payment_id = $1 AND outcome = 'applied' AND provider_status IN ('succeeded', 'lost'))
          - (SELECT COALESCE(SUM(amount), 0) FROM payout_transfer_attempts
             WHERE payment_id = $1 AND owner_type = $3 AND owner_id = $4 AND currency = $2 AND status = 'paid') AS proven
     FROM (
       SELECT SUM(CASE WHEN e.direction = 'credit' THEN e.amount ELSE -e.amount END) AS net,
              SUM(e.amount) FILTER (WHERE t.transaction_type = 'capture_allocation') AS captured,
              COALESCE(SUM(e.amount) FILTER (WHERE a.account_code = $5 AND e.direction = 'credit'), 0) AS repaid,
              COALESCE(SUM(e.amount) FILTER (WHERE a.account_code = $5 AND e.direction = 'debit'), 0) AS debt,
              SUM(CASE WHEN e.direction = 'credit' THEN e.amount ELSE -e.amount END) FILTER (WHERE a.account_code <> $5) AS payable,
              COUNT(*) FILTER (WHERE t.transaction_type NOT IN ('capture_allocation', 'payable_release', 'payable_release_correction',
                'payable_shortage_correction', 'settlement_reserve', 'settlement_reserve_release', 'negative_balance_recovery',
                'payment_refund', 'payment_reversal', 'payment_chargeback', 'payout_transfer')) AS others
       FROM financial_journal_entries e
       INNER JOIN financial_journal_transactions t ON t.id = e.journal_transaction_id
       INNER JOIN financial_accounts a ON a.id = e.account_id
       WHERE t.source_type = 'payment' AND t.source_id = $1 AND t.currency = $2 AND a.owner_type = $3 AND a.owner_id = $4
     ) ledger`,
    [paymentId, currency, recipientType, recipientId, `${recipientType}_recovery_receivable`],
  );
  return row?.proven === true;
}

type OverRelease = { excess: number; shortage: number; isSent: boolean; corrections: number };

async function findOverRelease(db: AppDatabase, input: PaymentRecipient): Promise<OverRelease | undefined> {
  const { recipientType, recipientId, currency } = input;
  const row = await db.queryOne<{
    held: number | null; available: number | null; taken: number | null; repaid: number | null; sent: number; returned: number; corrections: number;
  }>(
    `SELECT SUM(CASE WHEN e.direction = 'credit' THEN e.amount ELSE -e.amount END) FILTER (WHERE a.account_code = $5) AS held,
            SUM(CASE WHEN e.direction = 'credit' THEN e.amount ELSE -e.amount END) FILTER (WHERE a.account_code = $6) AS available,
            SUM(CASE WHEN e.direction = 'debit' THEN e.amount ELSE -e.amount END) FILTER (WHERE a.account_code = $5
              AND (t.idempotency_key = $7
                OR t.transaction_type IN ('negative_balance_recovery', 'payment_refund', 'payment_reversal', 'payment_chargeback', 'payable_release_correction'))) AS taken,
            SUM(e.amount) FILTER (WHERE a.account_code = $5 AND t.transaction_type = 'negative_balance_recovery') AS repaid,
            COUNT(*) FILTER (WHERE t.transaction_type = 'payout_transfer') AS sent,
            COUNT(*) FILTER (WHERE t.idempotency_key = $7) AS returned,
            COUNT(DISTINCT t.id) FILTER (WHERE t.transaction_type = 'payable_release_correction') AS corrections
     FROM financial_journal_entries e
     INNER JOIN financial_journal_transactions t ON t.id = e.journal_transaction_id
     INNER JOIN financial_accounts a ON a.id = e.account_id
     WHERE t.source_type = 'payment' AND t.source_id = $1 AND t.currency = $2 AND a.owner_type = $3 AND a.owner_id = $4`,
    [input.paymentId, currency, recipientType, recipientId, `${recipientType}_payable_held`, `${recipientType}_payable_available`, returnedRepaymentKey(input)],
  );
  const excess = -(row?.held ?? 0);
  // `taken` leaves out what earlier corrections returned, so no loss explains two corrections.
  if (!row || excess <= 0 || excess > (row.taken ?? 0)) return undefined;
  const shortage = Math.max(0, excess - (row.available ?? 0));
  // Only a repayment from this payment explains a shortage, only once, and only if other records prove the rest of its ledger.
  if (shortage > 0 && (row.returned > 0 || shortage > (row.repaid ?? 0) || !await isLedgerProven(db, input))) return undefined;
  return { excess, shortage, isSent: row.sent > 0, corrections: row.corrections };
}

async function correctedSettlementBalance(db: AppDatabase, input: PaymentRecipient): Promise<RecipientSettlementBalance> {
  await correctOverRelease(db, input);
  return await recipientSettlementBalance(db, input);
}

export async function postSettlementReserve(
  db: AppDatabase,
  input: {
    paymentId: string;
    orderId: string;
    providerCaseReference: string;
    currency: Currency;
    merchantId: string;
    creatorId?: string;
    owners: Pick<SettlementAdjustmentOwners, "merchant" | "creator">;
    reason: string;
    occurredAt: string;
  },
): Promise<void> {
  for (const owner of (["merchant", "creator"] as const)) {
    const amount = input.owners[owner];
    const ownerId = owner === "merchant" ? input.merchantId : input.creatorId;
    if (amount === 0) continue;
    if (!ownerId) throw new Error("Creator reserve requires the original creator owner.");
    const existing = await db.queryOne<{ status: string }>(
      "SELECT status FROM settlement_reserve_lots WHERE provider_case_reference = $1 AND owner_type = $2 AND owner_id = $3",
      [input.providerCaseReference, owner, ownerId],
    );
    if (existing) {
      if (existing.status !== "active") throw new Error("A terminal reserve lot cannot be reopened.");
      continue;
    }
    const balance = await correctedSettlementBalance(db, { paymentId: input.paymentId, recipientType: owner, recipientId: ownerId, currency: input.currency });
    const reservedFromAvailable = Math.min(amount, balance.available);
    const journal = await postJournalTransaction(db, {
      transactionType: "settlement_reserve",
      sourceType: "payment",
      sourceId: input.paymentId,
      sourceEventId: `${input.providerCaseReference}:${owner}:reserve`,
      idempotencyKey: `reserve:${input.providerCaseReference}:${owner}:${ownerId}`,
      policyVersion: ACTIVE_SETTLEMENT_POLICY_VERSION,
      currency: input.currency,
      description: `Reserve ${owner} settlement for ${input.providerCaseReference}.`,
      occurredAt: input.occurredAt,
      entries: reservedFromAvailable === 0 ? [] : [
        entry(recipientAccount(owner, ownerId, "available", input.currency), "debit", reservedFromAvailable, "Freeze available settlement during adjustment review."),
        entry(recipientAccount(owner, ownerId, "held", input.currency), "credit", reservedFromAvailable, "Move disputed settlement into held balance."),
      ],
    });
    await db.execute(
      `INSERT INTO settlement_reserve_lots
       (id, payment_id, order_id, provider_case_reference, owner_type, owner_id, amount, reserved_from_available,
        currency, status, reason, created_at, released_at, consumed_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'active', $10, $11, NULL, NULL, $12)
       ON CONFLICT DO NOTHING`,
      [randomUUID(), input.paymentId, input.orderId, input.providerCaseReference, owner, ownerId, amount,
        reservedFromAvailable, input.currency, input.reason, input.occurredAt, input.occurredAt],
    );
    void journal;
  }
}

export async function releaseSettlementReserve(
  db: AppDatabase,
  input: { providerCaseReference: string; occurredAt: string },
): Promise<void> {
  const lots = await db.query<{
    id: string; payment_id: string; owner_type: PayoutRecipientType; owner_id: string; currency: Currency; reserved_from_available: number; status: string;
  }>("SELECT * FROM settlement_reserve_lots WHERE provider_case_reference = $1 ORDER BY created_at, id", [input.providerCaseReference]);
  for (const lot of lots) {
    if (lot.status === "released") continue;
    if (lot.status !== "active") throw new Error("Consumed reserve lots cannot be released.");
    // Reserved money may have repaid a debt since, so only what is still held goes back.
    const { held } = await correctedSettlementBalance(db, { paymentId: lot.payment_id, recipientType: lot.owner_type, recipientId: lot.owner_id, currency: lot.currency });
    const released = Math.min(lot.reserved_from_available, held);
    await postJournalTransaction(db, {
      transactionType: "settlement_reserve_release",
      sourceType: "payment",
      sourceId: lot.payment_id,
      sourceEventId: `${input.providerCaseReference}:${lot.owner_type}:release`,
      idempotencyKey: `reserve:${input.providerCaseReference}:${lot.owner_type}:${lot.owner_id}:release`,
      policyVersion: ACTIVE_SETTLEMENT_POLICY_VERSION,
      currency: lot.currency,
      description: `Release settlement reserve ${input.providerCaseReference}.`,
      occurredAt: input.occurredAt,
      entries: released === 0 ? [] : [
        entry(recipientAccount(lot.owner_type, lot.owner_id, "held", lot.currency), "debit", released, "Release held adjustment reserve."),
        entry(recipientAccount(lot.owner_type, lot.owner_id, "available", lot.currency), "credit", released, "Restore eligible settlement after case resolution."),
      ],
    });
    await db.execute("UPDATE settlement_reserve_lots SET status = 'released', released_at = $1, updated_at = $2 WHERE id = $3 AND status = 'active'", [input.occurredAt, input.occurredAt, lot.id]);
  }
}

export async function postPaymentAdjustmentLedger(
  db: AppDatabase,
  input: {
    paymentId: string;
    order: OrderRecord;
    currency: Currency;
    owners: SettlementAdjustmentOwners;
    adjustmentType: "refund" | "reversal" | "chargeback";
    sourceEventId: string;
    providerCaseReference: string;
    occurredAt: string;
    creatorId?: string;
  },
): Promise<{ transaction: FinancialJournalTransaction; negativeBalances: SettlementNegativeBalance[] }> {
  const amount = Object.values(input.owners).reduce((sum, value) => sum + value, 0);
  assertPositiveMinorUnits(amount, "Payment adjustment amount");
  const entries: EntryInput[] = [];
  const shortages: OwnerShortage[] = [];
  for (const ownerType of (["merchant", "creator"] as const)) {
    const ownerAmount = input.owners[ownerType];
    if (ownerAmount === 0) continue;
    const ownerId = ownerType === "merchant" ? input.order.merchantId : input.creatorId;
    if (!ownerId) throw new Error("Creator adjustment requires the original creator owner.");
    const debit = await debitOwnerSettlement(db, { paymentId: input.paymentId, ownerType, ownerId, amount: ownerAmount, currency: input.currency, takeFirst: "held" });
    entries.push(...debit.entries);
    if (debit.shortage > 0) shortages.push({ ownerType, ownerId, amount: debit.shortage });
  }
  entries.push(entry(platformAccount("courier_payable", "liability", "credit", input.currency), "debit", input.owners.courier, "Reverse original courier allocation."));
  entries.push(entry(platformAccount("neo_service_revenue", "revenue", "credit", input.currency), "debit", input.owners.neo, "Reverse original Neo allocation."));
  entries.push(entry(platformAccount("psp_clearing", "asset", "debit", input.currency), "credit", amount, "Record provider refund, reversal, or chargeback."));
  const transaction = await postJournalTransaction(db, {
    transactionType: `payment_${input.adjustmentType}`,
    sourceType: "payment",
    sourceId: input.paymentId,
    sourceEventId: input.sourceEventId,
    idempotencyKey: `payment-adjustment:${input.sourceEventId}`,
    policyVersion: ACTIVE_SETTLEMENT_POLICY_VERSION,
    currency: input.currency,
    description: `${input.adjustmentType} ${input.providerCaseReference} against original payment allocation.`,
    occurredAt: input.occurredAt,
    entries,
  });
  const now = new Date().toISOString();
  for (const shortage of shortages) await recordOwnerShortage(db, shortage, input.currency, now);
  await db.execute("UPDATE settlement_reserve_lots SET status = 'consumed', consumed_at = $1, updated_at = $2 WHERE provider_case_reference = $3 AND status = 'active'", [input.occurredAt, now, input.providerCaseReference]);
  return {
    transaction,
    negativeBalances: await Promise.all(shortages.map(async (shortage) => await settlementNegativeBalance(db, { ownerType: shortage.ownerType, ownerId: shortage.ownerId, currency: input.currency }))),
  };
}

/** Posts a confirmed payout. A chargeback may have reserved or taken the money before the confirmation arrived. */
export async function postPayoutTransferJournal(
  db: AppDatabase,
  input: {
    attemptId: string;
    paymentId: string;
    recipientType: PayoutRecipientType;
    recipientId: string;
    amount: number;
    currency: Currency;
    occurredAt: string;
  },
): Promise<FinancialJournalTransaction> {
  const owner = { ownerType: input.recipientType, ownerId: input.recipientId };
  const debit = await debitOwnerSettlement(db, { ...owner, paymentId: input.paymentId, amount: input.amount, currency: input.currency, takeFirst: "available" });
  const journal = await postJournalTransaction(db, {
    transactionType: "payout_transfer",
    sourceType: "payment",
    sourceId: input.paymentId,
    sourceEventId: `payout-transfer:${input.attemptId}:confirmed`,
    idempotencyKey: `payout-transfer:${input.attemptId}:journal`,
    policyVersion: ACTIVE_SETTLEMENT_POLICY_VERSION,
    currency: input.currency,
    description: `Confirmed ${input.recipientType} payout transfer ${input.attemptId}.`,
    occurredAt: input.occurredAt,
    entries: [
      ...debit.entries,
      entry(platformAccount("psp_clearing", "asset", "debit", input.currency), "credit", input.amount, "Record provider payout from clearing balance."),
    ],
  });
  if (debit.held > 0) await drawDownSettlementReserve(db, { ...owner, paymentId: input.paymentId, amount: debit.held, now: input.occurredAt });
  if (debit.shortage > 0) await recordOwnerShortage(db, { ...owner, amount: debit.shortage }, input.currency, input.occurredAt);
  return journal;
}

type OwnerShortage = { ownerType: PayoutRecipientType; ownerId: string; amount: number };

/** Takes an amount from what one payment still owes its owner. Whatever is missing becomes money to recover. */
async function debitOwnerSettlement(
  db: AppDatabase,
  input: OwnerShortage & { paymentId: string; currency: Currency; takeFirst: "held" | "available" },
): Promise<{ entries: EntryInput[]; held: number; shortage: number }> {
  const { ownerType, ownerId, amount, currency } = input;
  const balance = await correctedSettlementBalance(db, { paymentId: input.paymentId, recipientType: ownerType, recipientId: ownerId, currency });
  const first = Math.min(amount, balance[input.takeFirst]);
  const second = Math.min(amount - first, balance[input.takeFirst === "held" ? "available" : "held"]);
  const [held, available] = input.takeFirst === "held" ? [first, second] : [second, first];
  const shortage = amount - held - available;
  return {
    held,
    shortage,
    entries: [
      entry(recipientAccount(ownerType, ownerId, "held", currency), "debit", held, `Take held ${ownerType} ownership.`),
      entry(recipientAccount(ownerType, ownerId, "available", currency), "debit", available, `Take available ${ownerType} ownership.`),
      entry(recoveryAccount(ownerType, ownerId, currency), "debit", shortage, `Record paid ${ownerType} loss for future recovery.`),
    ],
  };
}

async function recordOwnerShortage(db: AppDatabase, shortage: OwnerShortage, currency: Currency, now: string): Promise<void> {
  await db.execute(
    `INSERT INTO settlement_negative_balances (owner_type, owner_id, currency, amount, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (owner_type, owner_id, currency) DO UPDATE SET amount = settlement_negative_balances.amount + excluded.amount, updated_at = excluded.updated_at`,
    [shortage.ownerType, shortage.ownerId, currency, shortage.amount, now, now],
  );
}

/** A paid-out reserve must not be released later, or the owner would be credited for money already sent. */
async function drawDownSettlementReserve(db: AppDatabase, input: OwnerShortage & { paymentId: string; now: string }): Promise<void> {
  let remaining = input.amount;
  const lots = await db.query<{ id: string; reserved_from_available: number }>(
    `SELECT id, reserved_from_available FROM settlement_reserve_lots
     WHERE payment_id = $1 AND owner_type = $2 AND owner_id = $3 AND status = 'active' ORDER BY created_at, id`,
    [input.paymentId, input.ownerType, input.ownerId],
  );
  for (const lot of lots) {
    const used = Math.min(remaining, lot.reserved_from_available);
    if (used === 0) continue;
    await db.execute("UPDATE settlement_reserve_lots SET reserved_from_available = reserved_from_available - $1, updated_at = $2 WHERE id = $3", [used, input.now, lot.id]);
    remaining -= used;
  }
}

export async function backfillConfirmedPaymentLedger(db: AppDatabase): Promise<{ processed: number; posted: number }> {
  const rows = await db.query<{ id: string; order_id: string; amount: number; currency: Currency; confirmed_at: string | null }>(
    `SELECT id, order_id, amount, currency, confirmed_at
     FROM payments
     WHERE status = 'confirmed'
     ORDER BY confirmed_at ASC, created_at ASC, id ASC`,
  );
  let posted = 0;
  for (const row of rows) {
    const before = await db.queryOne<{ id: string }>(
      "SELECT id FROM financial_journal_transactions WHERE idempotency_key = $1",
      [`payment:${row.id}:capture-allocation`],
    );
    const order = await getOrder(db, row.order_id);
    await ensurePaymentSettlement(db, {
      order,
      payment: { id: row.id, amount: row.amount, currency: row.currency, confirmedAt: row.confirmed_at ?? undefined },
      releaseState: order.status === "completed" ? "releasable" : "held",
    });
    if (!before) posted += 1;
  }
  return { processed: rows.length, posted };
}

export function calculateCreatorCommission(
  campaign: Pick<CampaignRecord, "commissionType" | "commissionValue" | "productIds">,
  order: { items: Array<Pick<OrderItemRecord, "productId" | "priceSnapshot" | "quantity">> },
): number {
  const productIds = new Set(campaign.productIds);
  const commissionableSubtotal = order.items.reduce(
    (sum, item) => sum + (productIds.has(item.productId) ? item.priceSnapshot * item.quantity : 0),
    0,
  );
  if (commissionableSubtotal <= 0) throw new Error("Order does not contain a commissionable campaign product.");
  return campaign.commissionType === "fixed"
    ? campaign.commissionValue
    : percentageOfMinorUnits(commissionableSubtotal, campaign.commissionValue);
}

async function settlementForOrder(
  db: AppDatabase,
  order: OrderRecord,
  payment: SettlementPayment,
  releaseState: SettlementReleaseState,
): Promise<{ allocation: SettlementAllocation; creatorId?: string }> {
  let creatorId: string | undefined;
  let creatorCommission = 0;
  if (order.attributionId) {
    const link = await getAffiliateLink(db, order.attributionId);
    const campaign = await getAffiliateCampaign(db, link.campaignId);
    creatorId = link.creatorId;
    creatorCommission = calculateCreatorCommission(campaign, order);
  }
  return {
    creatorId,
    allocation: allocateSettlement({
      policyVersion: ACTIVE_SETTLEMENT_POLICY_VERSION,
      order,
      capturedAmount: payment.amount,
      creatorCommission,
    pspCharge: payment.providerFee,
      taxAmount: 0,
      releaseState,
    }),
  };
}

function captureJournal(
  input: { order: OrderRecord; payment: SettlementPayment; sourceEventId: string },
  settlement: { allocation: SettlementAllocation; creatorId?: string },
): JournalInput {
  return {
    transactionType: "capture_allocation",
    sourceType: "payment",
    sourceId: input.payment.id,
    sourceEventId: input.sourceEventId,
    idempotencyKey: `payment:${input.payment.id}:capture-allocation`,
    policyVersion: settlement.allocation.policyVersion,
    currency: input.payment.currency,
    description: `Captured payment allocation for order ${input.order.orderNumber}.`,
    occurredAt: input.payment.confirmedAt ?? input.order.updatedAt,
    entries: captureEntries(input.order, settlement.allocation, settlement.creatorId),
  };
}

function releaseJournal(
  input: { order: OrderRecord; payment: SettlementPayment },
  settlement: { allocation: SettlementAllocation; creatorId?: string },
): JournalInput {
  return {
    transactionType: "payable_release",
    sourceType: "payment",
    sourceId: input.payment.id,
    sourceEventId: `order:${input.order.id}:completed`,
    idempotencyKey: `payment:${input.payment.id}:payable-release`,
    policyVersion: settlement.allocation.policyVersion,
    currency: input.payment.currency,
    description: `Released completed-order payables for ${input.order.orderNumber}.`,
    occurredAt: input.order.updatedAt,
    entries: payableReleaseEntries(input.order, settlement.allocation, settlement.creatorId),
  };
}

function captureEntries(order: OrderRecord, allocation: SettlementAllocation, creatorId: string | undefined): EntryInput[] {
  if (allocation.capturedOwners.creator > 0 && !creatorId) throw new Error("Creator allocation requires a creator owner.");
  return [
    entry(platformAccount("psp_clearing", "asset", "debit", allocation.currency), "debit", allocation.capturedAmount, "Provider-funded captured amount."),
    entry(recipientAccount("merchant", order.merchantId, "held", allocation.currency), "credit", allocation.capturedOwners.merchant, "Merchant merchandise proceeds held until release."),
    entry(recipientAccount("creator", creatorId ?? "unattributed", "held", allocation.currency), "credit", allocation.capturedOwners.creator, "Creator commission held until release."),
    entry(platformAccount("courier_payable", "liability", "credit", allocation.currency), "credit", allocation.capturedOwners.courier, "Courier delivery payable."),
    entry(platformAccount("neo_service_revenue", "revenue", "credit", allocation.currency), "credit", allocation.capturedOwners.neo, "Neo service revenue."),
  ];
}

function payableReleaseEntries(order: OrderRecord, allocation: SettlementAllocation, creatorId: string | undefined): EntryInput[] {
  return [
    entry(recipientAccount("merchant", order.merchantId, "held", allocation.currency), "debit", allocation.netOwners.merchant, "Release merchant held proceeds."),
    entry(recipientAccount("merchant", order.merchantId, "available", allocation.currency), "credit", allocation.netOwners.merchant, "Fund merchant available payout balance."),
    entry(recipientAccount("creator", creatorId ?? "unattributed", "held", allocation.currency), "debit", allocation.netOwners.creator, "Release creator held commission."),
    entry(recipientAccount("creator", creatorId ?? "unattributed", "available", allocation.currency), "credit", allocation.netOwners.creator, "Fund creator available payout balance."),
  ];
}

function entry(account: AccountInput, direction: JournalDirection, amount: number, memo: string): EntryInput {
  return { account, direction, amount, memo };
}

function platformAccount(accountCode: string, accountClass: FinancialAccountClass, normalSide: JournalDirection, currency: Currency): AccountInput {
  return { ownerType: "platform", ownerId: "neo", accountCode, accountClass, normalSide, currency };
}

function recipientAccount(recipientType: PayoutRecipientType, recipientId: string, state: "held" | "available", currency: Currency): AccountInput {
  return {
    ownerType: recipientType,
    ownerId: recipientId,
    accountCode: `${recipientType}_payable_${state}`,
    accountClass: "liability",
    normalSide: "credit",
    currency,
  };
}

function recoveryAccount(recipientType: PayoutRecipientType, recipientId: string, currency: Currency): AccountInput {
  return {
    ownerType: recipientType,
    ownerId: recipientId,
    accountCode: `${recipientType}_recovery_receivable`,
    accountClass: "asset",
    normalSide: "debit",
    currency,
  };
}

async function applyOutstandingSettlementRecovery(
  db: AppDatabase,
  input: { paymentId: string; currency: Currency; merchantId: string; creatorId?: string },
): Promise<void> {
  for (const ownerType of (["merchant", "creator"] as const)) {
    const ownerId = ownerType === "merchant" ? input.merchantId : input.creatorId;
    if (!ownerId) continue;
    await db.transaction(async (transaction) => {
      const existing = await transaction.queryOne<{ id: string }>(
        `SELECT id FROM settlement_recovery_allocations
         WHERE owner_type = $1 AND owner_id = $2 AND recovery_payment_id = $3`,
        [ownerType, ownerId, input.paymentId],
      );
      if (existing) return;
      const negative = await settlementNegativeBalance(transaction, { ownerType, ownerId, currency: input.currency });
      if (negative.amount === 0) return;
      // A refund, chargeback or transfer of this payment can use the same held money.
      await transaction.queryOne("SELECT id FROM payments WHERE id = $1 FOR SHARE", [input.paymentId]);
      const balance = await recipientSettlementBalance(transaction, { paymentId: input.paymentId, recipientType: ownerType, recipientId: ownerId, currency: input.currency });
      const amount = Math.min(negative.amount, balance.held);
      if (amount === 0) return;
      const source = await transaction.queryOne<{ source_id: string }>(
        `SELECT t.source_id
         FROM financial_journal_transactions t
         INNER JOIN financial_journal_entries e ON e.journal_transaction_id = t.id
         INNER JOIN financial_accounts a ON a.id = e.account_id
         WHERE t.transaction_type IN ('payment_refund', 'payment_reversal', 'payment_chargeback', 'payout_transfer')
           AND a.owner_type = $1 AND a.owner_id = $2 AND a.account_code = $3 AND e.direction = 'debit'
         ORDER BY t.occurred_at ASC, t.id ASC LIMIT 1`,
        [ownerType, ownerId, `${ownerType}_recovery_receivable`],
      );
      if (!source) throw new Error("Negative balance has no immutable source adjustment.");
      const now = new Date().toISOString();
      const claimed = await transaction.execute(
        `UPDATE settlement_negative_balances SET amount = amount - $1, updated_at = $2
         WHERE owner_type = $3 AND owner_id = $4 AND currency = $5 AND amount >= $1`,
        [amount, now, ownerType, ownerId, input.currency],
      );
      if (claimed.changes !== 1) return;
      const journal = await postJournalTransaction(transaction, {
        transactionType: "negative_balance_recovery",
        sourceType: "payment",
        sourceId: input.paymentId,
        sourceEventId: `payment:${input.paymentId}:${ownerType}:negative-recovery`,
        idempotencyKey: `payment:${input.paymentId}:${ownerType}:negative-recovery`,
        policyVersion: ACTIVE_SETTLEMENT_POLICY_VERSION,
        currency: input.currency,
        description: `Offset ${ownerType} negative balance from new settlement.`,
        occurredAt: now,
        entries: [
          entry(recipientAccount(ownerType, ownerId, "held", input.currency), "debit", amount, "Apply new held proceeds to prior paid loss."),
          entry(recoveryAccount(ownerType, ownerId, input.currency), "credit", amount, "Reduce outstanding settlement recovery receivable."),
        ],
      });
      await transaction.execute(
        `INSERT INTO settlement_recovery_allocations
         (id, owner_type, owner_id, currency, negative_source_payment_id, recovery_payment_id, amount, journal_transaction_id, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT DO NOTHING`,
        [randomUUID(), ownerType, ownerId, input.currency, source.source_id, input.paymentId, amount, journal.id, now],
      );
    });
  }
}

async function ensureFinancialAccount(db: AppDatabase, input: AccountInput, now: string): Promise<FinancialAccount> {
  await db.execute(
    `INSERT INTO financial_accounts (
      id, owner_type, owner_id, account_code, account_class, normal_side, currency, created_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
    ON CONFLICT (owner_type, owner_id, account_code, currency) DO NOTHING`,
    [randomUUID(), input.ownerType, required(input.ownerId, "Financial account owner"), required(input.accountCode, "Financial account code"), input.accountClass, input.normalSide, input.currency, now],
  );
  const row = await db.queryOne<AccountRow>(
    `SELECT * FROM financial_accounts
     WHERE owner_type = $1 AND owner_id = $2 AND account_code = $3 AND currency = $4`,
    [input.ownerType, input.ownerId, input.accountCode, input.currency],
  );
  if (!row) throw new Error("Financial account was not persisted.");
  if (row.account_class !== input.accountClass || row.normal_side !== input.normalSide) {
    throw new Error("Financial account identity conflicts with its immutable classification.");
  }
  return mapAccount(row);
}

async function journalTransactionByIdentity(
  db: AppDatabase,
  idempotencyKey: string,
  sourceType: string,
  sourceEventId: string,
  transactionType: string,
): Promise<FinancialJournalTransaction | undefined> {
  const row = await db.queryOne<TransactionRow>(
    `SELECT * FROM financial_journal_transactions
     WHERE idempotency_key = $1 OR (source_type = $2 AND source_event_id = $3 AND transaction_type = $4)
     ORDER BY CASE WHEN idempotency_key = $1 THEN 0 ELSE 1 END
     LIMIT 1`,
    [idempotencyKey, sourceType, sourceEventId, transactionType],
  );
  return row ? await mapJournalTransaction(db, row) : undefined;
}

async function mapJournalTransaction(db: AppDatabase, row: TransactionRow): Promise<FinancialJournalTransaction> {
  const entries = (await db.query<EntryRow>(
    `SELECT financial_journal_entries.*,
            financial_accounts.owner_type, financial_accounts.owner_id, financial_accounts.account_code,
            financial_accounts.account_class, financial_accounts.normal_side, financial_accounts.currency,
            financial_accounts.created_at AS account_created_at
     FROM financial_journal_entries
     INNER JOIN financial_accounts ON financial_accounts.id = financial_journal_entries.account_id
     WHERE financial_journal_entries.journal_transaction_id = $1
     ORDER BY financial_journal_entries.entry_index ASC`,
    [row.id],
  )).map(mapEntry);
  return {
    id: row.id,
    transactionType: row.transaction_type,
    sourceType: row.source_type,
    sourceId: row.source_id,
    sourceEventId: row.source_event_id,
    idempotencyKey: row.idempotency_key,
    policyVersion: row.policy_version,
    currency: row.currency,
    debitTotal: row.debit_total,
    creditTotal: row.credit_total,
    reversalOfTransactionId: row.reversal_of_transaction_id ?? undefined,
    description: row.description,
    occurredAt: row.occurred_at,
    createdAt: row.created_at,
    entries,
  };
}

type JournalInput = Parameters<typeof postJournalTransaction>[1];

function balancedEntries(input: JournalInput): { entries: EntryInput[]; debitTotal: number; creditTotal: number } {
  const entries = input.entries.filter((entry) => entry.amount !== 0);
  for (const entry of entries) {
    assertPositiveMinorUnits(entry.amount, "Journal entry amount");
    if (entry.account.currency !== input.currency) throw new Error("Financial journal entries must use the transaction currency.");
  }
  const debitTotal = sumEntries(entries, "debit");
  const creditTotal = sumEntries(entries, "credit");
  if (debitTotal !== creditTotal) throw new Error("Financial journal transaction must balance per currency.");
  return { entries, debitTotal, creditTotal };
}

type PostedJournal = Omit<JournalInput, "sourceEventId" | "idempotencyKey" | "description" | "occurredAt" | "entries"> & {
  debitTotal: number;
  creditTotal: number;
  entries: Array<Omit<EntryInput, "memo">>;
};

function assertEquivalentJournal(
  existing: PostedJournal,
  input: JournalInput,
  entries: EntryInput[],
  debitTotal: number,
  creditTotal: number,
): void {
  const sameHeader = existing.transactionType === input.transactionType
    && existing.sourceType === input.sourceType
    && existing.sourceId === input.sourceId
    && existing.policyVersion === input.policyVersion
    && existing.currency === input.currency
    && existing.debitTotal === debitTotal
    && existing.creditTotal === creditTotal
    && existing.reversalOfTransactionId === input.reversalOfTransactionId;
  const expectedEntries = entries.map((entry) => comparableEntry(entry.account, entry.direction, entry.amount));
  const actualEntries = existing.entries.map((entry) => comparableEntry(entry.account, entry.direction, entry.amount));
  if (!sameHeader || JSON.stringify(actualEntries) !== JSON.stringify(expectedEntries)) {
    throw new Error("Financial journal idempotency key or source event was reused with a different posting.");
  }
}

function mapEntry(row: EntryRow): FinancialJournalEntry {
  return {
    id: row.id,
    journalTransactionId: row.journal_transaction_id,
    account: mapAccount({
      id: row.account_id,
      owner_type: row.owner_type,
      owner_id: row.owner_id,
      account_code: row.account_code,
      account_class: row.account_class,
      normal_side: row.normal_side,
      currency: row.currency,
      created_at: row.account_created_at,
    }),
    entryIndex: row.entry_index,
    direction: row.direction,
    amount: row.amount,
    memo: row.memo,
    createdAt: row.created_at,
  };
}

function mapAccount(row: AccountRow): FinancialAccount {
  return {
    id: row.id,
    ownerType: row.owner_type,
    ownerId: row.owner_id,
    accountCode: row.account_code,
    accountClass: row.account_class,
    normalSide: row.normal_side,
    currency: row.currency,
    createdAt: row.created_at,
  };
}

function accountInput(account: FinancialAccount): AccountInput {
  return {
    ownerType: account.ownerType,
    ownerId: account.ownerId,
    accountCode: account.accountCode,
    accountClass: account.accountClass,
    normalSide: account.normalSide,
    currency: account.currency,
  };
}

function comparableEntry(account: AccountInput, direction: JournalDirection, amount: number) {
  return { ownerType: account.ownerType, ownerId: account.ownerId, accountCode: account.accountCode, accountClass: account.accountClass, normalSide: account.normalSide, currency: account.currency, direction, amount };
}

function sumEntries(entries: EntryInput[], direction: JournalDirection): number {
  const total = entries.reduce((sum, entry) => sum + (entry.direction === direction ? entry.amount : 0), 0);
  if (!Number.isSafeInteger(total)) throw new Error("Financial journal total exceeds safe integer minor units.");
  return total;
}

function assertPositiveMinorUnits(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${label} must be a positive integer in minor units.`);
}

function assertNonNegativeBalance(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${label} cannot be negative.`);
}

function required(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed) throw new Error(`${label} is required.`);
  return trimmed;
}
