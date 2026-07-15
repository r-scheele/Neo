CREATE TABLE financial_accounts (
  id TEXT PRIMARY KEY,
  owner_type TEXT NOT NULL CHECK (owner_type IN ('platform', 'merchant', 'creator', 'courier', 'provider')),
  owner_id TEXT NOT NULL,
  account_code TEXT NOT NULL,
  account_class TEXT NOT NULL CHECK (account_class IN ('asset', 'liability', 'revenue', 'expense')),
  normal_side TEXT NOT NULL CHECK (normal_side IN ('debit', 'credit')),
  currency TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (owner_type, owner_id, account_code, currency)
);

CREATE TABLE financial_journal_transactions (
  id TEXT PRIMARY KEY,
  transaction_type TEXT NOT NULL,
  source_type TEXT NOT NULL,
  source_id TEXT NOT NULL,
  source_event_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  policy_version TEXT NOT NULL,
  currency TEXT NOT NULL,
  debit_total INTEGER NOT NULL CHECK (debit_total >= 0),
  credit_total INTEGER NOT NULL CHECK (credit_total >= 0),
  reversal_of_transaction_id TEXT UNIQUE REFERENCES financial_journal_transactions(id),
  description TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  CHECK (debit_total = credit_total),
  CHECK (reversal_of_transaction_id IS NULL OR reversal_of_transaction_id <> id),
  UNIQUE (source_type, source_event_id, transaction_type)
);

CREATE TABLE financial_journal_entries (
  id TEXT PRIMARY KEY,
  journal_transaction_id TEXT NOT NULL REFERENCES financial_journal_transactions(id),
  account_id TEXT NOT NULL REFERENCES financial_accounts(id),
  entry_index INTEGER NOT NULL CHECK (entry_index >= 0),
  direction TEXT NOT NULL CHECK (direction IN ('debit', 'credit')),
  amount INTEGER NOT NULL CHECK (amount > 0),
  memo TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (journal_transaction_id, entry_index)
);

CREATE INDEX idx_financial_accounts_owner ON financial_accounts(owner_type, owner_id, currency);
CREATE INDEX idx_financial_journal_source ON financial_journal_transactions(source_type, source_id);
CREATE INDEX idx_financial_journal_reversal ON financial_journal_transactions(reversal_of_transaction_id);
CREATE INDEX idx_financial_entries_transaction ON financial_journal_entries(journal_transaction_id, entry_index);
CREATE INDEX idx_financial_entries_account ON financial_journal_entries(account_id);

-- neo:dialect=sqlite
CREATE TRIGGER financial_accounts_no_update
BEFORE UPDATE ON financial_accounts BEGIN
  SELECT RAISE(ABORT, 'Financial ledger rows are immutable.');
END;
CREATE TRIGGER financial_accounts_no_delete
BEFORE DELETE ON financial_accounts BEGIN
  SELECT RAISE(ABORT, 'Financial ledger rows are immutable.');
END;
CREATE TRIGGER financial_journal_transactions_no_update
BEFORE UPDATE ON financial_journal_transactions BEGIN
  SELECT RAISE(ABORT, 'Financial ledger rows are immutable.');
END;
CREATE TRIGGER financial_journal_transactions_no_delete
BEFORE DELETE ON financial_journal_transactions BEGIN
  SELECT RAISE(ABORT, 'Financial ledger rows are immutable.');
END;
CREATE TRIGGER financial_journal_entries_no_update
BEFORE UPDATE ON financial_journal_entries BEGIN
  SELECT RAISE(ABORT, 'Financial ledger rows are immutable.');
END;
CREATE TRIGGER financial_journal_entries_no_delete
BEFORE DELETE ON financial_journal_entries BEGIN
  SELECT RAISE(ABORT, 'Financial ledger rows are immutable.');
END;
-- neo:dialect=end

-- neo:dialect=postgres
CREATE FUNCTION reject_financial_ledger_mutation() RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'Financial ledger rows are immutable.';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER financial_accounts_immutable
BEFORE UPDATE OR DELETE ON financial_accounts
FOR EACH ROW EXECUTE FUNCTION reject_financial_ledger_mutation();
CREATE TRIGGER financial_journal_transactions_immutable
BEFORE UPDATE OR DELETE ON financial_journal_transactions
FOR EACH ROW EXECUTE FUNCTION reject_financial_ledger_mutation();
CREATE TRIGGER financial_journal_entries_immutable
BEFORE UPDATE OR DELETE ON financial_journal_entries
FOR EACH ROW EXECUTE FUNCTION reject_financial_ledger_mutation();
-- neo:dialect=end
