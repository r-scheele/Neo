ALTER TABLE carts ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE carts ADD COLUMN subtotal INTEGER NOT NULL DEFAULT 0 CHECK (subtotal >= 0);
ALTER TABLE carts ADD COLUMN currency TEXT NOT NULL DEFAULT 'NGN';

UPDATE carts
SET status = 'abandoned'
WHERE id IN (
  SELECT id FROM (
    SELECT id, ROW_NUMBER() OVER (
      PARTITION BY buyer_id, merchant_id, source_channel
      ORDER BY updated_at DESC, created_at DESC, id DESC
    ) AS active_rank
    FROM carts
    WHERE status = 'active'
  ) AS ranked_active_carts
  WHERE active_rank > 1
);

CREATE UNIQUE INDEX idx_carts_one_active_per_buyer_merchant_channel
  ON carts(buyer_id, merchant_id, source_channel)
  WHERE status = 'active';

CREATE TABLE cart_items (
  id TEXT PRIMARY KEY,
  cart_id TEXT NOT NULL REFERENCES carts(id) ON DELETE CASCADE,
  product_id TEXT NOT NULL REFERENCES products(id),
  product_variant_id TEXT NOT NULL REFERENCES product_variants(id),
  title_snapshot TEXT NOT NULL,
  unit_price INTEGER NOT NULL CHECK (unit_price >= 0),
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  currency TEXT NOT NULL DEFAULT 'NGN',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(cart_id, product_variant_id)
);

CREATE INDEX idx_cart_items_cart_id ON cart_items(cart_id);
CREATE INDEX idx_cart_items_variant_id ON cart_items(product_variant_id);

CREATE TABLE conversation_goals (
  id TEXT PRIMARY KEY,
  chat_session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
  actor_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  goal_type TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'suspended', 'completed', 'cancelled')),
  checkpoint TEXT NOT NULL,
  required_tools_json TEXT NOT NULL,
  completed_tools_json TEXT NOT NULL,
  blocker TEXT,
  context_json TEXT NOT NULL,
  last_message_event_id TEXT NOT NULL REFERENCES message_events(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);

CREATE UNIQUE INDEX idx_conversation_goals_one_open_type_per_session
  ON conversation_goals(chat_session_id, goal_type)
  WHERE status IN ('pending', 'suspended');

CREATE INDEX idx_conversation_goals_session_updated
  ON conversation_goals(chat_session_id, updated_at, id);

CREATE TABLE conversation_tool_runs (
  id TEXT PRIMARY KEY,
  conversation_goal_id TEXT REFERENCES conversation_goals(id) ON DELETE SET NULL,
  chat_session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
  decision_id TEXT NOT NULL REFERENCES conversation_decisions(id) ON DELETE CASCADE,
  message_event_id TEXT NOT NULL REFERENCES message_events(id) ON DELETE CASCADE,
  tool_name TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('executed', 'blocked', 'deferred_action')),
  dependencies_json TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  result_json TEXT,
  blocker TEXT,
  created_at TEXT NOT NULL,
  completed_at TEXT,
  UNIQUE(decision_id, tool_name),
  UNIQUE(idempotency_key)
);

CREATE INDEX idx_conversation_tool_runs_goal_created
  ON conversation_tool_runs(conversation_goal_id, created_at);
CREATE INDEX idx_conversation_tool_runs_session_created
  ON conversation_tool_runs(chat_session_id, created_at);
