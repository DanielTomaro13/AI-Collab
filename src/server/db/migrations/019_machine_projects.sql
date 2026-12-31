-- A copy of a project folder in the workspace of a conversation, and what came back from it. No conversation has one so far.
CREATE TABLE machine_projects (
  thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL,                 -- no reference: the folder can be taken off the list on the Mac
  folder_path TEXT NOT NULL, folder_name TEXT NOT NULL,
  -- wanted: it goes in with the next question. in: it is there. out: the owner took it out, or it has to be chosen again.
  state TEXT NOT NULL CHECK (state IN ('wanted', 'in', 'out')),
  yes_at INTEGER,                           -- when the owner said yes to this folder in this conversation
  media INTEGER NOT NULL DEFAULT 0 CHECK (media IN (0, 1)),       -- the yes is for pictures, fonts and sounds as well
  suggests INTEGER NOT NULL DEFAULT 0 CHECK (suggests IN (0, 1)),
  inside TEXT,                              -- the name of its folder there
  made_at INTEGER,                          -- machines.made_at of the machine that it went into
  put_json TEXT,                            -- {at, messageId, agent, files, bytes, leftOut}
  pack TEXT,                                -- the file with the texts, in data/bases/<conversation>
  nr INTEGER NOT NULL DEFAULT 0,            -- goes up each time the base changes
  leaves_json TEXT NOT NULL DEFAULT '[]',   -- folders there that the app still has to delete
  wish_json TEXT,                           -- {bring, over: [path]}: what goes in with the next question
  part_json TEXT,                           -- the folders that the owner chose when there was too much
  unseen_json TEXT NOT NULL DEFAULT '[]',   -- [{runId, messageId, agent}]: answers after which nobody has looked yet
  look_json TEXT,                           -- what the last look found: held, stays, tooMany, not taken
  CHECK (state = 'out' OR yes_at IS NOT NULL)
);

-- The base: which version of a file the Mac and the workspace last had in common. Old rows stay for the states below.
CREATE TABLE machine_project_files (
  thread_id TEXT NOT NULL REFERENCES machine_projects(thread_id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  from_nr INTEGER NOT NULL,
  to_nr INTEGER,                            -- NULL: it counts now
  why TEXT,                                 -- a FileReason: this one stayed out, and the columns below are empty
  digest TEXT,                              -- SHA-256 of the bytes
  bytes INTEGER, mode INTEGER,
  at INTEGER,                               -- where its text begins in the pack. NULL: it is no text
  stamp TEXT,                               -- the file on the Mac when it was last read. NULL: read it again
  PRIMARY KEY (thread_id, path, from_nr)
);
CREATE INDEX machine_project_files_now ON machine_project_files(thread_id) WHERE to_nr IS NULL;

-- Versions that were found in the workspace and are not in the base, by their content.
CREATE TABLE machine_project_versions (
  thread_id TEXT NOT NULL REFERENCES machine_projects(thread_id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  digest TEXT NOT NULL,                     -- '': the file was deleted there
  by_json TEXT NOT NULL,                    -- [{agent, messageId}]
  -- offered: it is or was on the card. no: the owner did not want it. held: one of those who made it may not suggest.
  fate TEXT NOT NULL CHECK (fate IN ('offered', 'no', 'held')),
  bytes INTEGER NOT NULL,
  at INTEGER,                               -- in the pack
  seen_at INTEGER NOT NULL,                 -- the newest is what is there. 0: nobody knows. -1: replaced by another one, and only going back brings it again
  PRIMARY KEY (thread_id, path, digest)
);

-- {tried: {command, end, code, at, isAfter, others}}. NULL: the set does not come from a workspace.
ALTER TABLE change_sets ADD COLUMN workspace_json TEXT;
-- For a change from a workspace: the version of the base and the one there. '': no such file. NULL: as before.
ALTER TABLE changed_files ADD COLUMN base_digest TEXT;
ALTER TABLE changed_files ADD COLUMN inside_digest TEXT;

-- How the workspace of a conversation was at some moment. What was in it lies with the program that runs the workspaces.
CREATE TABLE machine_states (
  id TEXT PRIMARY KEY,                      -- <machines.id>-s<8 letters>. The program calls it vm-<id>
  machine_id TEXT NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
  saved_at INTEGER NOT NULL,
  bytes INTEGER NOT NULL,                   -- the most that it takes on the Mac
  -- What the app knew about the machine then. Going back puts it back.
  made_at INTEGER NOT NULL,
  size_json TEXT NOT NULL,
  last_answer TEXT,
  files_json TEXT NOT NULL,                 -- the rows of machine_files
  results_json TEXT NOT NULL,               -- the rows of machine_results
  -- {project, name, path, nr, inside, putAt, unseen, leaves}. NULL: no project was ever in this machine.
  project_json TEXT
);
CREATE INDEX machine_states_machine ON machine_states(machine_id, saved_at);
ALTER TABLE machines ADD COLUMN same_state TEXT;      -- the state that is what lies there now. 'empty': it is new. NULL: something was done since
ALTER TABLE machines ADD COLUMN undo_state TEXT;      -- how it was before the owner went back
ALTER TABLE machines ADD COLUMN went_back_at INTEGER;
ALTER TABLE machines ADD COLUMN last_answer TEXT;     -- the last answer whose work is in it
-- How it was before the question: a state, 'empty', or why there is none: 'no_room', 'too_large', 'failed'. NULL: not known.
ALTER TABLE machine_answers ADD COLUMN before_state TEXT;
ALTER TABLE machine_answers ADD COLUMN builds_on TEXT; -- the answer whose work was the last in it then
ALTER TABLE machine_answers ADD COLUMN taken_back_at INTEGER;
ALTER TABLE machine_answers ADD COLUMN project_json TEXT; -- {name, files, notes}: what the owner was told of the project then. NULL: none was in it

-- A state that is gone counts for nothing any more. Otherwise going back would take it for a copy of what is there now.
CREATE TRIGGER machine_states_gone AFTER DELETE ON machine_states
BEGIN
  UPDATE machines SET same_state = NULL WHERE same_state = OLD.id;
  UPDATE machines SET undo_state = NULL WHERE undo_state = OLD.id;
END;
