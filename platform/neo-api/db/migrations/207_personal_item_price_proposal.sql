-- A new price for a published or paused item, kept here until staff approve it and the owner
-- confirms. The published facts and their approval are untouched meanwhile.
ALTER TABLE personal_web_submissions ADD COLUMN proposed_price_kobo BIGINT CHECK (proposed_price_kobo > 0);
