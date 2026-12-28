-- A message that the owner wrote for later, one for each conversation at most. It is sent when what
-- it waits for has happened. `problem` says why that was not possible; such a message is only kept so
-- that its text can be put back, and nothing sends it any more.
CREATE TABLE waiting_messages (
  thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  input_json TEXT NOT NULL,
  waits_for TEXT NOT NULL CHECK (waits_for IN ('answer', 'agents')),
  agents_json TEXT NOT NULL,
  access_json TEXT NOT NULL,
  paid_agents_json TEXT NOT NULL,
  problem TEXT,
  created_at INTEGER NOT NULL
);
