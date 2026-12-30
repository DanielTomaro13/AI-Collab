-- Workflows that were begun in a conversation. `plan_json` holds copies of everything they work with,
-- so that no later change of the library reaches one that is under way.
CREATE TABLE workflow_runs (
  id TEXT PRIMARY KEY,                  -- chosen by the device
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  plan_json TEXT NOT NULL CHECK (json_valid(plan_json)),
  state TEXT NOT NULL,                  -- working | stuck | done | gaps | stopped
  part INTEGER NOT NULL DEFAULT 1,      -- the one it is at; one part is one run
  problem_json TEXT CHECK (problem_json IS NULL OR json_valid(problem_json)),  -- why it did not get to its end
  created_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE UNIQUE INDEX one_open_workflow ON workflow_runs (thread_id) WHERE state IN ('working', 'stuck');
CREATE INDEX workflow_runs_thread ON workflow_runs (thread_id, created_at);

-- Each time that a part was given to agents. Written before its run starts, so that a restart in
-- between neither loses a part nor asks for it twice.
CREATE TABLE workflow_tries (
  workflow_run_id TEXT NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
  try INTEGER NOT NULL,                 -- 1, 2, 3 over the whole workflow
  part INTEGER NOT NULL,
  seats_json TEXT NOT NULL CHECK (json_valid(seats_json)),
  state TEXT NOT NULL,                  -- starting | running | done | failed | old
  why TEXT,                             -- why it failed
  run_id TEXT,
  fresh INTEGER NOT NULL DEFAULT 0,     -- 1: the user said to go on, so what failed before does not count
  shortened_json TEXT CHECK (shortened_json IS NULL OR json_valid(shortened_json)),  -- titles of what it only got in part
  started_at INTEGER NOT NULL,
  PRIMARY KEY (workflow_run_id, try)
);
