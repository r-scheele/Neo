-- neo:dialect=postgres
-- Independent web submission, staff approval and owner decisions for personal items (ENG-PLAN-0975).
-- Item text stays in neo_personal_items; these rows hold only proofs, references and outcomes.
CREATE TABLE personal_web_submissions (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  creation_key TEXT NOT NULL,
  input_digest TEXT NOT NULL,
  reference TEXT NOT NULL UNIQUE REFERENCES neo_personal_items(reference) ON DELETE CASCADE,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  description_chunks JSONB NOT NULL DEFAULT '[]',
  draft_until TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, user_id, creation_key)
);
CREATE INDEX personal_web_submissions_user ON personal_web_submissions(user_id);

CREATE TABLE personal_web_media (
  id TEXT PRIMARY KEY,
  submission_id TEXT NOT NULL REFERENCES personal_web_submissions(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL,
  source_upload_id TEXT NOT NULL REFERENCES private_uploads(id) ON DELETE CASCADE,
  derivative_upload_id TEXT NOT NULL REFERENCES private_uploads(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'ready' CHECK (status IN ('ready','removed')),
  draft_until TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX personal_web_media_submission ON personal_web_media(submission_id);
CREATE INDEX personal_web_media_source ON personal_web_media(source_upload_id);
CREATE INDEX personal_web_media_derivative ON personal_web_media(derivative_upload_id);

-- A photo object is recorded here, and committed, before it is written. The upload transaction
-- removes the row together with creating the private upload, so a row left behind names an object
-- nothing refers to. No foreign keys: the record must outlive whatever it was uploading for.
CREATE TABLE personal_web_upload_intents (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  submission_id TEXT NOT NULL,
  storage_key TEXT NOT NULL UNIQUE,
  attempts INTEGER NOT NULL DEFAULT 0,
  not_before TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX personal_web_upload_intents_due ON personal_web_upload_intents(not_before);
CREATE INDEX personal_web_upload_intents_user ON personal_web_upload_intents(user_id);
CREATE INDEX personal_web_upload_intents_submission ON personal_web_upload_intents(submission_id);

CREATE TABLE personal_web_reviews (
  id TEXT PRIMARY KEY,
  submission_id TEXT NOT NULL REFERENCES personal_web_submissions(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL,
  digest TEXT NOT NULL,
  media_ids JSONB NOT NULL,
  policy_version TEXT NOT NULL,
  decision TEXT NOT NULL DEFAULT 'pending' CHECK (decision IN ('pending','approved','rejected','revoked')),
  reviewer_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  reason TEXT,
  publication_version INTEGER,
  requested_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  decided_at TIMESTAMPTZ,
  approved_until TIMESTAMPTZ
);
CREATE INDEX personal_web_reviews_submission ON personal_web_reviews(submission_id, revision);
CREATE UNIQUE INDEX personal_web_reviews_pending ON personal_web_reviews(submission_id) WHERE decision = 'pending';

-- No automatic grants and no live provisioning.
CREATE TABLE personal_review_grants (
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  granted_until TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, user_id)
);

-- Reserved for the owner confirmation step (Phase C).
CREATE TABLE personal_web_decisions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reference TEXT NOT NULL REFERENCES neo_personal_items(reference) ON DELETE CASCADE,
  digest TEXT NOT NULL,
  action TEXT NOT NULL,
  expected_revision INTEGER NOT NULL,
  outcome TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (user_id, reference, digest)
);

-- A suspension withdraws every approval and pauses published items for good: a restored owner
-- needs a fresh staff review and a confirmed resume. The name sorts before restrict_personal_items
-- so that the version it records shows the pause.
CREATE FUNCTION hold_personal_publication() RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
BEGIN
  UPDATE neo_personal_items SET state = 'paused' WHERE participant_id = OLD.id AND state = 'published';
  UPDATE personal_web_reviews r SET decision = 'revoked', decided_at = clock_timestamp(), reason = 'Owner suspended'
    FROM personal_web_submissions s WHERE s.id = r.submission_id AND s.user_id = OLD.id AND r.decision IN ('pending','approved');
  RETURN NEW;
END $$;
CREATE TRIGGER hold_personal_publication AFTER UPDATE OF identity_state ON users
FOR EACH ROW WHEN (NEW.identity_state = 'suspended' AND OLD.identity_state IS DISTINCT FROM 'suspended')
EXECUTE FUNCTION hold_personal_publication();
-- neo:dialect=end
