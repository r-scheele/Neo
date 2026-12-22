CREATE TABLE neo_worker_checkpoints (
  instance_id UUID PRIMARY KEY,
  role TEXT NOT NULL CHECK (role IN ('all', 'worker')),
  checked_at TIMESTAMPTZ NOT NULL
);
