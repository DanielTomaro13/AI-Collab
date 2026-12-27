-- migrate:no-transaction
-- Wave 1: Auto-orchestrated collaborate mode.
-- Rebuilds CHECK-constrained tables so existing rows survive, then adds
-- plan/artifact columns and the work_items table.
-- Idempotent at the migrator level via schema_migrations; SQL is written
-- to preserve every existing row and recreate indexes from 001 + 002.

CREATE TABLE threads_collaborate_new (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  default_agents TEXT NOT NULL DEFAULT '["antigravity","claude","grok"]',
  default_mode TEXT NOT NULL DEFAULT 'parallel' CHECK (default_mode IN ('parallel', 'council', 'relay', 'collaborate')),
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

INSERT INTO threads_collaborate_new (
  id, title, default_agents, default_mode, default_quality, council_config, relay_config,
  brief_md, brief_updated_at, profile_id, use_user_profile, pinned, archived, last_read_seq,
  workspace_id, created_at, updated_at
)
SELECT
  id, title, default_agents, default_mode, default_quality, council_config, relay_config,
  brief_md, brief_updated_at, profile_id, use_user_profile, pinned, archived, last_read_seq,
  workspace_id, created_at, updated_at
FROM threads;

DROP TABLE threads;
ALTER TABLE threads_collaborate_new RENAME TO threads;
CREATE INDEX IF NOT EXISTS idx_threads_list ON threads(archived, pinned DESC, updated_at DESC);

CREATE TABLE runs_collaborate_new (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  trigger_msg_id TEXT,
  idempotency_key TEXT,
  mode TEXT NOT NULL CHECK (mode IN ('parallel', 'council', 'relay', 'collaborate')),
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
  plan_json TEXT,
  artifact_md TEXT,
  UNIQUE (thread_id, idempotency_key)
);

INSERT INTO runs_collaborate_new (
  id, thread_id, trigger_msg_id, idempotency_key, mode, quality, selected_agents,
  moderator_agent, config_snapshot, prompt_bundle_version, status, current_round,
  error_code, error_message, server_boot_id, parent_turn_id, forked_from_run_id,
  started_at, finished_at, plan_json, artifact_md
)
SELECT
  id, thread_id, trigger_msg_id, idempotency_key, mode, quality, selected_agents,
  moderator_agent, config_snapshot, prompt_bundle_version, status, current_round,
  error_code, error_message, server_boot_id, parent_turn_id, forked_from_run_id,
  started_at, finished_at, NULL, NULL
FROM runs;

DROP TABLE runs;
ALTER TABLE runs_collaborate_new RENAME TO runs;

CREATE UNIQUE INDEX IF NOT EXISTS idx_one_active_run_per_thread
  ON runs(thread_id)
  WHERE status IN ('queued', 'running', 'waiting_steer', 'paused_on_error');
CREATE INDEX IF NOT EXISTS idx_runs_thread_started ON runs(thread_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(status);

CREATE TABLE run_rounds_collaborate_new (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  round_index INTEGER NOT NULL,
  round_kind TEXT NOT NULL CHECK (
    round_kind IN (
      'direct',
      'independent',
      'critique',
      'rebuttal',
      'synthesis',
      'relay_step',
      'team_plan',
      'subtask',
      'team_review',
      'team_revision',
      'team_converge'
    )
  ),
  label_map_json TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (
    status IN ('pending', 'running', 'completed', 'aborted', 'interrupted', 'failed')
  ),
  started_at INTEGER,
  finished_at INTEGER,
  UNIQUE (run_id, round_index)
);

INSERT INTO run_rounds_collaborate_new (
  id, run_id, round_index, round_kind, label_map_json, status, started_at, finished_at
)
SELECT
  id, run_id, round_index, round_kind, label_map_json, status, started_at, finished_at
FROM run_rounds;

DROP TABLE run_rounds;
ALTER TABLE run_rounds_collaborate_new RENAME TO run_rounds;
CREATE INDEX IF NOT EXISTS idx_run_rounds_run ON run_rounds(run_id, round_index ASC);

CREATE TABLE messages_collaborate_new (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
  round_id TEXT REFERENCES run_rounds(id) ON DELETE SET NULL,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
  kind TEXT NOT NULL CHECK (
    kind IN (
      'prompt',
      'interjection',
      'reply',
      'critique',
      'synthesis',
      'relay_step',
      'subtask',
      'team_review',
      'team_revision',
      'team_converge',
      'team_plan'
    )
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

INSERT INTO messages_collaborate_new (
  id, thread_id, run_id, round_id, role, kind, agent_id, transport_mode, model_id,
  step_role_label, content, thinking, parsed_verdict_json, status, error_code, error_detail,
  starred, input_tokens, output_tokens, cached_tokens, ttft_ms, latency_ms, estimated_cost_usd,
  created_at, updated_at
)
SELECT
  id, thread_id, run_id, round_id, role, kind, agent_id, transport_mode, model_id,
  step_role_label, content, thinking, parsed_verdict_json, status, error_code, error_detail,
  starred, input_tokens, output_tokens, cached_tokens, ttft_ms, latency_ms, estimated_cost_usd,
  created_at, updated_at
FROM messages;

DROP TABLE messages;
ALTER TABLE messages_collaborate_new RENAME TO messages;
CREATE INDEX IF NOT EXISTS idx_messages_thread_created ON messages(thread_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_messages_run ON messages(run_id, created_at ASC);

CREATE TABLE IF NOT EXISTS work_items (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  subtask_id TEXT NOT NULL,
  title TEXT NOT NULL,
  owner TEXT NOT NULL,
  role TEXT NOT NULL,
  instructions TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (
    status IN ('pending', 'running', 'completed', 'failed', 'reassigned', 'skipped')
  ),
  message_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_work_items_run ON work_items(run_id, created_at ASC);
