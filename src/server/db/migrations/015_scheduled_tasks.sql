-- Scheduled tasks: what the owner asks for again and again, and each of its times.
CREATE TABLE scheduled_tasks (
  id TEXT PRIMARY KEY,                  -- chosen by the device, so a repeated request makes no second one
  title TEXT NOT NULL,
  from_id TEXT,                         -- the ready-made one it was made from
  task_json TEXT NOT NULL CHECK (json_valid(task_json)),   -- a copy of every text and choice
  wishes_json TEXT NOT NULL DEFAULT '[]',
  ceiling_json TEXT,                    -- the most it may use, as it stood on the screen
  state TEXT NOT NULL,                  -- off | on | paused
  why TEXT,                             -- why it is paused
  about_json TEXT,                      -- names and times for the sentence about that
  news_at INTEGER,                      -- since when it is news that it is paused; empty once the owner has seen why
  failures INTEGER NOT NULL DEFAULT 0,  -- in a row
  next_due_at INTEGER,
  thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL,
  on_session_id TEXT,                   -- the device that switched it on, or added the last wish
  on_device TEXT,
  on_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL           -- changes only when the owner changes something
);
CREATE INDEX scheduled_tasks_thread ON scheduled_tasks (thread_id);

-- One line for each time. This key makes sure that no time runs as two.
CREATE TABLE scheduled_runs (
  task_id TEXT NOT NULL REFERENCES scheduled_tasks(id) ON DELETE CASCADE,
  due_at INTEGER NOT NULL,
  by_hand INTEGER NOT NULL DEFAULT 0,
  tap_id TEXT,                          -- of the tap that asked for it, so a second one starts nothing
  asked_by TEXT,                        -- the session of that device
  anyway INTEGER NOT NULL DEFAULT 0,    -- also when most of the plans is used
  state TEXT NOT NULL,                  -- waiting | running | ready | nothing_new | failed | missed
  why TEXT,                             -- why it did not run, not yet, or later than it should
  about_json TEXT,
  times INTEGER NOT NULL DEFAULT 1,     -- one line can stand for several times that were missed
  last_due_at INTEGER NOT NULL,
  late_until INTEGER,
  starts INTEGER NOT NULL DEFAULT 0,
  questions INTEGER NOT NULL DEFAULT 0, -- answers that were really asked for
  workflow_run_id TEXT,
  run_id TEXT,                          -- the run that holds the result
  thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL,
  was_read INTEGER NOT NULL DEFAULT 0,  -- nothing in the conversation was unread when it began
  end_seq INTEGER,                      -- opened = threads.last_read_seq has got here
  started_at INTEGER,
  finished_at INTEGER,
  seen_at INTEGER,
  PRIMARY KEY (task_id, due_at)
);
CREATE INDEX scheduled_runs_open ON scheduled_runs (state) WHERE state IN ('waiting', 'running');
CREATE UNIQUE INDEX scheduled_runs_tap ON scheduled_runs (tap_id) WHERE tap_id IS NOT NULL;

CREATE TABLE schedule_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  all_paused INTEGER NOT NULL DEFAULT 0,
  build TEXT,                           -- the version of the app that looked last
  tick_at INTEGER                       -- when that was
);
INSERT INTO schedule_state (id) VALUES (1);
