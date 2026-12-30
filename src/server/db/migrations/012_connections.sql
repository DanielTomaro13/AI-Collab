-- Services and programs that agents may use, and what they did there.
CREATE TABLE connections (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,                -- [a-z][a-z0-9]{1,13}: front of its tools' names; 'app' is taken
  name TEXT NOT NULL,
  service TEXT,                             -- key in KNOWN_SERVICES, or NULL
  kind TEXT NOT NULL CHECK (kind IN ('web','program')),
  target_json TEXT NOT NULL,                -- ConnectionTarget. Never a key or a sign-in
  is_on INTEGER NOT NULL DEFAULT 0,
  agents_json TEXT NOT NULL DEFAULT '[]',   -- who may ever use it: "the most each agent may use"
  tools_json TEXT NOT NULL DEFAULT '[]',    -- ConnectionTool[]
  problem_json TEXT,                        -- {"kind","at"} or NULL
  from_plugin TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  looked_at INTEGER                         -- when its list of tools was last compared
);

-- One row is the question, the live line and the record.
CREATE TABLE tool_calls (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,              -- no reference: the record outlives the connection
  connection_name TEXT NOT NULL,
  tool TEXT NOT NULL,
  title TEXT NOT NULL,
  looks INTEGER NOT NULL,                   -- 1: it only looks things up
  args_json TEXT NOT NULL,                  -- what is shown, hashed and sent; cleaned of secrets at the end
  digest TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('waiting','allowed','running','done','failed','refused','stopped','unknown')),
  asked_because TEXT,                       -- AskedBecause
  decided_by TEXT,                          -- 'owner' or 'rule'
  decided_on TEXT,                          -- the device
  reason TEXT,                              -- CallReason
  words TEXT,                               -- of the service, or of the owner's No; at most 300 characters
  result_text TEXT,
  result_chars INTEGER,
  asked_at INTEGER NOT NULL,
  until_at INTEGER,
  decided_at INTEGER,
  sent_at INTEGER,
  ended_at INTEGER,
  cleared_at INTEGER                        -- of 'unknown': when the owner had looked what became of it
);
CREATE INDEX idx_tool_calls_thread ON tool_calls(thread_id, asked_at);
CREATE INDEX idx_tool_calls_run ON tool_calls(run_id);
CREATE INDEX idx_tool_calls_open ON tool_calls(state) WHERE state IN ('waiting','allowed','running');

-- {"<connection id>": ["<tool>#<digest>", ...]}: what is on in a conversation, with its "always" answers.
ALTER TABLE threads ADD COLUMN connections_json TEXT;
-- YesKey: the public key with which this device says yes.
ALTER TABLE sessions ADD COLUMN yes_key_json TEXT;
