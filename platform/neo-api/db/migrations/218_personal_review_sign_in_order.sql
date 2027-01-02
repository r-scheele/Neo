-- The named staging reviewer may only use a sign-in verified after the current grant was issued.
-- Both times come from the database clock. Any change to a grant issues it again.
ALTER TABLE personal_review_grants ADD COLUMN issued_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp();

CREATE FUNCTION stamp_personal_review_grant() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.issued_at := clock_timestamp();
  RETURN NEW;
END $$;
CREATE TRIGGER personal_review_grants_issued BEFORE INSERT OR UPDATE ON personal_review_grants
  FOR EACH ROW EXECUTE FUNCTION stamp_personal_review_grant();

-- Sessions that already exist stay empty, so none of them can ever review.
ALTER TABLE commerce_web_sessions ADD COLUMN verified_at TIMESTAMPTZ;
ALTER TABLE commerce_web_sessions ALTER COLUMN verified_at SET DEFAULT clock_timestamp();
