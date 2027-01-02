-- neo:dialect=postgres
ALTER TABLE homes_search_subscriptions
  ADD COLUMN commerce_watch_step TEXT CHECK (commerce_watch_step IN ('kind','details','results','move','review','watching')),
  ADD COLUMN flexible_move_in BOOLEAN NOT NULL DEFAULT FALSE;
-- neo:dialect=end
