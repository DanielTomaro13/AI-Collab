-- A workspace is a computer of its own for the AIs of one conversation. In the code it is called a machine.

-- What was set up once on the Mac. Without it no conversation has a workspace.
CREATE TABLE machine_setup (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  -- Stands in the folder below as well, and in the name of every machine that was made since.
  tag TEXT NOT NULL,
  place TEXT NOT NULL CHECK (place IN ('vm', 'pretend')),
  home TEXT NOT NULL,                       -- the folder of the machines on this Mac
  agents_json TEXT NOT NULL,                -- who may ever use one
  is_on INTEGER NOT NULL CHECK (is_on IN (0, 1)),
  size_json TEXT NOT NULL,                  -- MachineSize, the most a machine gets
  wall_json TEXT,                           -- WallCheck, or NULL when nobody has looked yet
  set_up_at INTEGER NOT NULL
);

CREATE TABLE machines (
  id TEXT PRIMARY KEY,
  -- Empty once the conversation is deleted. The row stays until the machine is really gone.
  thread_id TEXT UNIQUE REFERENCES threads(id) ON DELETE SET NULL,
  -- What its place calls it. NULL: it is made with the next question.
  ref TEXT,
  size_json TEXT,
  bytes INTEGER NOT NULL DEFAULT 0,         -- what it takes on the Mac
  sent_bytes INTEGER NOT NULL DEFAULT 0,    -- what has left it since it was made, counted outside
  made_at INTEGER NOT NULL,
  used_at INTEGER NOT NULL
);

-- What the AIs did there, one row for each step.
CREATE TABLE machine_steps (
  id TEXT PRIMARY KEY,                      -- w_..., which is also the name of the job in the machine
  machine_id TEXT NOT NULL,                 -- no reference: the record outlives the machine
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  tool TEXT NOT NULL,
  why TEXT NOT NULL,                        -- the word of the AI
  command TEXT NOT NULL,                    -- its beginning; for a tool that works on a file the path
  state TEXT NOT NULL CHECK (state IN ('running', 'done', 'failed', 'stopped', 'unknown')),
  exit_code INTEGER,
  tail TEXT NOT NULL DEFAULT '',            -- the end of what came out
  started_at INTEGER NOT NULL,
  ended_at INTEGER
);
CREATE INDEX machine_steps_message ON machine_steps(message_id, started_at);
CREATE INDEX machine_steps_thread ON machine_steps(thread_id);
CREATE INDEX machine_steps_machine ON machine_steps(machine_id, started_at);

-- The answers that had a workspace: for how long, and how much left it meanwhile.
CREATE TABLE machine_answers (
  message_id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL,
  machine_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  -- A MachineEnd, when the machine ended before the answer did.
  ended_by TEXT,
  sent_bytes INTEGER,
  -- Finished files that were too many, so they have no row below.
  more_made INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX machine_answers_thread ON machine_answers(thread_id);

-- What the owner sends along for the workspace. A file comes before its message does. It lies under its id in data/made.
CREATE TABLE given_files (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  message_id TEXT REFERENCES messages(id) ON DELETE CASCADE, -- NULL: not sent yet
  name TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  given_at INTEGER NOT NULL
);
CREATE INDEX given_files_thread ON given_files(thread_id, given_at);

-- What the app has put into from-you of the machine that is there now. Into the next one all of it goes again.
CREATE TABLE machine_files (
  machine_id TEXT NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
  source_id TEXT NOT NULL,                  -- of given_files or attachments
  name TEXT NOT NULL,                       -- what it is called there
  PRIMARY KEY (machine_id, source_id)
);

-- Finished files of an answer.
CREATE TABLE made_files (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  machine_id TEXT NOT NULL,
  name TEXT NOT NULL,                       -- only ever shown
  bytes INTEGER NOT NULL,
  digest TEXT,
  stored TEXT,                              -- the name the app gave it in data/made. NULL: too large, only in the machine
  made_at INTEGER NOT NULL
);
CREATE INDEX made_files_message ON made_files(message_id, made_at);
CREATE INDEX made_files_thread ON made_files(thread_id);

-- What lay in results when the app last fetched from there. By this it knows what is new.
CREATE TABLE machine_results (
  machine_id TEXT NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  changed_at INTEGER NOT NULL,              -- by the clock of the machine
  digest TEXT,                              -- NULL: it was not fetched
  PRIMARY KEY (machine_id, name)
);

-- ThreadMachine: {"isOn":true,"knowsYou":false}. NULL in every conversation so far.
ALTER TABLE threads ADD COLUMN machine_json TEXT;
