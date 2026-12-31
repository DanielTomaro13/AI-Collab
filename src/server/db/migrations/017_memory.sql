-- What the owner wants their AIs to know in every conversation. One sentence each.
CREATE TABLE memory_lines (
  -- Made by the device, so that a second tap adds nothing. A line that was suggested has the id of the suggestion.
  id TEXT PRIMARY KEY,
  -- Empty: for all AIs.
  agent_id TEXT,
  text TEXT NOT NULL CHECK (text <> ''),
  came_from TEXT NOT NULL CHECK (came_from IN ('written', 'message', 'suggested')),
  -- Where it was said. Both are empty once that is deleted; the line stays.
  thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL,
  message_id TEXT REFERENCES messages(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- A sentence of the owner that waits for a yes or a no. An hour after the answer its text is emptied, a day after that
-- the row goes: until then the answer can be taken back, and the row counts for the most in one day.
CREATE TABLE memory_suggestions (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  -- The message of the owner that it stands in.
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  agent_id TEXT,
  text TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting', 'yes', 'no')),
  created_at INTEGER NOT NULL,
  decided_at INTEGER
);
CREATE UNIQUE INDEX memory_suggestions_run ON memory_suggestions(run_id);
CREATE INDEX memory_suggestions_thread ON memory_suggestions(thread_id);
-- Deleting a message looks here for what was said in it.
CREATE INDEX memory_suggestions_message ON memory_suggestions(message_id);
CREATE INDEX memory_lines_thread ON memory_lines(thread_id);
CREATE INDEX memory_lines_message ON memory_lines(message_id);

-- What the owner said no to, only as a digest. The sentence itself is not kept.
CREATE TABLE memory_refusals (
  digest TEXT PRIMARY KEY,
  refused_at INTEGER NOT NULL
);

CREATE TABLE memory_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  -- Whether the app may suggest things to remember. Off until the owner switches it on.
  suggests INTEGER NOT NULL DEFAULT 0 CHECK (suggests IN (0, 1)),
  noes_in_row INTEGER NOT NULL DEFAULT 0,
  -- When the app offered once to suggest things.
  offered_at INTEGER
);
INSERT INTO memory_state (id) VALUES (1);

-- 1: the owner typed this question. 0: a button, a shortcut, a workflow or a scheduled task sent it, or it is older than this.
ALTER TABLE messages ADD COLUMN typed INTEGER NOT NULL DEFAULT 0;
