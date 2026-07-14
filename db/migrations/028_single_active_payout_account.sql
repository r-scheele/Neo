CREATE UNIQUE INDEX idx_merchant_payout_accounts_single_active
  ON merchant_payout_accounts(merchant_id)
  WHERE status = 'confirmed';
