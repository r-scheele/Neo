-- neo:dialect=sqlite
ALTER TABLE stores ADD COLUMN name_changed_at TEXT;
ALTER TABLE stores ADD COLUMN name_changed_by_user_id TEXT REFERENCES users(id);
-- neo:dialect=end

-- neo:dialect=postgres
ALTER TABLE stores
ADD COLUMN name_changed_at TEXT,
ADD COLUMN name_changed_by_user_id TEXT REFERENCES users(id);

ALTER TABLE stores
ADD CONSTRAINT stores_name_change_pair_check CHECK (
  (name_changed_at IS NULL AND name_changed_by_user_id IS NULL)
  OR (name_changed_at IS NOT NULL AND name_changed_by_user_id IS NOT NULL)
);
-- neo:dialect=end
