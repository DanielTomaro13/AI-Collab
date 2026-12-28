-- migrate:no-transaction
-- Lets an agent answer a teammate's question as a step of its own (`team_answer`), stores the
-- questions, and stores how much the owner wants each agent to do. The two rebuilt tables keep
-- every row, column and index.

CREATE TABLE run_rounds_workload_new (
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
      'team_answer',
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

INSERT INTO run_rounds_workload_new (
  id, run_id, round_index, round_kind, label_map_json, status, started_at, finished_at
)
SELECT
  id, run_id, round_index, round_kind, label_map_json, status, started_at, finished_at
FROM run_rounds;

DROP TABLE run_rounds;
ALTER TABLE run_rounds_workload_new RENAME TO run_rounds;
CREATE INDEX idx_run_rounds_run ON run_rounds(run_id, round_index ASC);

CREATE TABLE messages_workload_new (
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
      'team_answer',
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
  citations_json TEXT,
  activity_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

INSERT INTO messages_workload_new (
  id, thread_id, run_id, round_id, role, kind, agent_id, transport_mode, model_id,
  step_role_label, content, thinking, parsed_verdict_json, status, error_code, error_detail,
  starred, input_tokens, output_tokens, cached_tokens, ttft_ms, latency_ms, estimated_cost_usd,
  citations_json, activity_json, created_at, updated_at
)
SELECT
  id, thread_id, run_id, round_id, role, kind, agent_id, transport_mode, model_id,
  step_role_label, content, thinking, parsed_verdict_json, status, error_code, error_detail,
  starred, input_tokens, output_tokens, cached_tokens, ttft_ms, latency_ms, estimated_cost_usd,
  citations_json, activity_json, created_at, updated_at
FROM messages;

DROP TABLE messages;
ALTER TABLE messages_workload_new RENAME TO messages;
CREATE INDEX idx_messages_thread_created ON messages(thread_id, created_at ASC);
CREATE INDEX idx_messages_run ON messages(run_id, created_at ASC);
CREATE INDEX idx_messages_round ON messages(round_id);
CREATE INDEX idx_messages_answers_created ON messages(created_at) WHERE role = 'assistant';

CREATE TABLE team_questions (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  from_agent TEXT NOT NULL,
  to_agent TEXT NOT NULL,
  question TEXT NOT NULL,
  answer TEXT,
  answer_message_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_team_questions_run ON team_questions(run_id, created_at ASC);

-- A missing row means "normal".
CREATE TABLE provider_share (
  provider TEXT PRIMARY KEY,
  share TEXT NOT NULL CHECK (share IN ('less', 'normal', 'more')),
  updated_at INTEGER NOT NULL
);
