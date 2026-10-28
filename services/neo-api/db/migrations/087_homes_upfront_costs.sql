-- Zero records the supplier's explicit "unknown" answer; NULL is not yet answered.
ALTER TABLE homes_listings ADD COLUMN rent_periods_due_upfront INTEGER CHECK (rent_periods_due_upfront >= 0 AND rent_periods_due_upfront <= 24);
ALTER TABLE homes_search_subscriptions ADD COLUMN max_upfront_minor_units BIGINT CHECK (max_upfront_minor_units > 0);
ALTER TABLE homes_search_subscriptions ADD COLUMN unresolved_budget_minor_units BIGINT CHECK (unresolved_budget_minor_units > 0);
ALTER TABLE homes_listing_fees ADD COLUMN due_timing TEXT NOT NULL DEFAULT 'unknown' CHECK (due_timing IN ('upfront', 'later', 'unknown'));
ALTER TABLE homes_listing_fees ADD COLUMN refundable BOOLEAN;
ALTER TABLE homes_listing_fees ADD COLUMN upfront_periods INTEGER CHECK (upfront_periods >= 0 AND upfront_periods <= 24);
-- neo:dialect=postgres
ALTER TABLE homes_listing_fees DROP CONSTRAINT homes_listing_fees_cadence_check;
ALTER TABLE homes_listing_fees ADD CONSTRAINT homes_listing_fees_cadence_check CHECK (cadence IN ('one_time', 'monthly', 'annual', 'unknown'));
-- Currency belongs to any stated budget; rent remains optional for a total-only search.
ALTER TABLE homes_search_subscriptions DROP CONSTRAINT homes_search_subscriptions_check1;
ALTER TABLE homes_search_subscriptions ADD CONSTRAINT homes_search_rent_budget_check CHECK (
  (max_rent_minor_units IS NULL AND max_rent_period IS NULL)
  OR (max_rent_minor_units IS NOT NULL AND max_rent_minor_units > 0 AND max_rent_period IS NOT NULL)
);
ALTER TABLE homes_search_subscriptions ADD CONSTRAINT homes_search_budget_currency_check CHECK (
  (max_rent_minor_units IS NULL AND max_upfront_minor_units IS NULL AND unresolved_budget_minor_units IS NULL AND currency IS NULL)
  OR ((max_rent_minor_units IS NOT NULL OR max_upfront_minor_units IS NOT NULL OR unresolved_budget_minor_units IS NOT NULL) AND currency IS NOT NULL AND currency = 'NGN')
);
-- neo:dialect=end
