-- AI-Collab Initial Schema (v1 with forward-compatible v2 seams)

CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS profiles (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('user_default', 'project')),
  content_md TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_profiles_kind ON profiles(kind, updated_at DESC);

CREATE TABLE IF NOT EXISTS threads (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  default_agents TEXT NOT NULL DEFAULT '["antigravity","claude","grok"]',
  default_mode TEXT NOT NULL DEFAULT 'parallel' CHECK (default_mode IN ('parallel', 'council', 'relay')),
  default_quality TEXT NOT NULL DEFAULT 'fast' CHECK (default_quality IN ('fast', 'deep')),
  council_config TEXT NOT NULL DEFAULT '{"maxRounds":2,"anonymizePeers":true,"lens":"balanced","moderator":"auto"}',
  relay_config TEXT NOT NULL DEFAULT '[]',
  brief_md TEXT NOT NULL DEFAULT '',
  brief_updated_at INTEGER,
  profile_id TEXT REFERENCES profiles(id) ON DELETE SET NULL,
  use_user_profile INTEGER NOT NULL DEFAULT 1 CHECK (use_user_profile IN (0, 1)),
  pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
  last_read_seq INTEGER NOT NULL DEFAULT 0,
  workspace_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_threads_list ON threads(archived, pinned DESC, updated_at DESC);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  trigger_msg_id TEXT,
  idempotency_key TEXT,
  mode TEXT NOT NULL CHECK (mode IN ('parallel', 'council', 'relay')),
  quality TEXT NOT NULL CHECK (quality IN ('fast', 'deep')),
  selected_agents TEXT NOT NULL,
  moderator_agent TEXT,
  config_snapshot TEXT NOT NULL DEFAULT '{}',
  prompt_bundle_version TEXT NOT NULL DEFAULT 'v1',
  status TEXT NOT NULL CHECK (
    status IN (
      'queued',
      'running',
      'waiting_steer',
      'paused_on_error',
      'completed',
      'completed_degraded',
      'aborted',
      'interrupted',
      'failed'
    )
  ),
  current_round INTEGER NOT NULL DEFAULT 0,
  error_code TEXT,
  error_message TEXT,
  server_boot_id TEXT,
  parent_turn_id TEXT,
  forked_from_run_id TEXT,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  UNIQUE (thread_id, idempotency_key)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_one_active_run_per_thread
  ON runs(thread_id)
  WHERE status IN ('queued', 'running', 'waiting_steer', 'paused_on_error');

CREATE INDEX IF NOT EXISTS idx_runs_thread_started ON runs(thread_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(status);

CREATE TABLE IF NOT EXISTS run_rounds (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  round_index INTEGER NOT NULL,
  round_kind TEXT NOT NULL CHECK (
    round_kind IN ('direct', 'independent', 'critique', 'rebuttal', 'synthesis', 'relay_step')
  ),
  label_map_json TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (
    status IN ('pending', 'running', 'completed', 'aborted', 'interrupted', 'failed')
  ),
  started_at INTEGER,
  finished_at INTEGER,
  UNIQUE (run_id, round_index)
);

CREATE INDEX IF NOT EXISTS idx_run_rounds_run ON run_rounds(run_id, round_index ASC);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
  round_id TEXT REFERENCES run_rounds(id) ON DELETE SET NULL,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
  kind TEXT NOT NULL CHECK (
    kind IN ('prompt', 'interjection', 'reply', 'critique', 'synthesis', 'relay_step')
  ),
  agent_id TEXT,
  transport_mode TEXT,
  model_id TEXT,
  step_role_label TEXT,
  content TEXT NOT NULL DEFAULT '',
  thinking TEXT NOT NULL DEFAULT '',
  parsed_verdict_json TEXT,
  status TEXT NOT NULL DEFAULT 'completed' CHECK (
    status IN ('streaming', 'completed', 'aborted', 'interrupted', 'error')
  ),
  error_code TEXT,
  error_detail TEXT,
  starred INTEGER NOT NULL DEFAULT 0 CHECK (starred IN (0, 1)),
  input_tokens INTEGER,
  output_tokens INTEGER,
  cached_tokens INTEGER,
  ttft_ms INTEGER,
  latency_ms INTEGER,
  estimated_cost_usd REAL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_messages_thread_created ON messages(thread_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_messages_run ON messages(run_id, created_at ASC);

CREATE TABLE IF NOT EXISTS attachments (
  id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  filename TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  storage_path TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_attachments_message ON attachments(message_id);

CREATE TABLE IF NOT EXISTS thread_summaries (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  covers_until_run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
  summary_text TEXT NOT NULL,
  token_estimate INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_thread_summaries_thread
  ON thread_summaries(thread_id, created_at DESC);

CREATE TABLE IF NOT EXISTS run_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  run_id TEXT,
  event_type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_run_events_thread_seq ON run_events(thread_id, seq ASC);
CREATE INDEX IF NOT EXISTS idx_run_events_created ON run_events(created_at);

CREATE TABLE IF NOT EXISTS thread_event_floor (
  thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
  min_retained_seq INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS active_processes (
  pid INTEGER PRIMARY KEY,
  pgid INTEGER NOT NULL,
  run_id TEXT NOT NULL,
  message_id TEXT,
  provider TEXT NOT NULL,
  cmd_basename TEXT NOT NULL,
  server_boot_id TEXT NOT NULL,
  started_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_active_processes_boot ON active_processes(server_boot_id);
CREATE INDEX IF NOT EXISTS idx_active_processes_run ON active_processes(run_id);

CREATE TABLE IF NOT EXISTS provider_circuit_state (
  provider TEXT PRIMARY KEY,
  mode TEXT NOT NULL,
  state TEXT NOT NULL CHECK (
    state IN ('closed', 'open_quota', 'open_infra', 'open_auth', 'half_open')
  ),
  cooldown_until_ms INTEGER,
  resets_at_ms INTEGER,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  last_error_code TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  token_hash TEXT UNIQUE NOT NULL,
  device_label TEXT NOT NULL,
  tailscale_login TEXT,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_sessions_token_hash ON sessions(token_hash);

CREATE TABLE IF NOT EXISTS pairing_codes (
  id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('qr', 'pin')),
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_pairing_codes_kind_expires ON pairing_codes(kind, expires_at);

CREATE TABLE IF NOT EXISTS automation_tokens (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  token_hash TEXT UNIQUE NOT NULL,
  scopes TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  revoked_at INTEGER
);

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  endpoint TEXT UNIQUE NOT NULL,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_push_subscriptions_session ON push_subscriptions(session_id);

CREATE TABLE IF NOT EXISTS daily_spend (
  day_utc TEXT PRIMARY KEY,
  cost_usd REAL NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
