-- Agents can suggest file changes. They work on a copy; the owner sees every change and says yes.
-- Everything is off for the folders, agents and conversations that are already there.
ALTER TABLE projects ADD COLUMN changes INTEGER NOT NULL DEFAULT 0;
ALTER TABLE provider_access ADD COLUMN changes INTEGER NOT NULL DEFAULT 0;
ALTER TABLE threads ADD COLUMN change_files INTEGER NOT NULL DEFAULT 0;

-- Changes that are looked at, applied and undone together.
CREATE TABLE change_sets (
  -- What the owner types on the Mac to undo a set. Never given out twice.
  number INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  -- Empty once the conversation is deleted: what was applied can still be undone.
  thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL,
  -- The run under which the set is shown.
  run_id TEXT NOT NULL,
  folder_path TEXT NOT NULL,
  folder_name TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open', 'applying', 'applied', 'undoing', 'undone')),
  -- {files: [{path, why}], counts: {why: number}}
  not_copied_json TEXT NOT NULL DEFAULT '{"files":[],"counts":{}}',
  -- Folders that did not exist before this set was written, top ones first.
  made_folders_json TEXT NOT NULL DEFAULT '[]',
  -- 1: the disk has no hard links, so new files are written in place and may be found half written.
  plain_disk INTEGER NOT NULL DEFAULT 0,
  -- {what, files}: what a restart or a failed step left behind
  note_json TEXT,
  created_at INTEGER NOT NULL,
  decided_at INTEGER,
  -- When the old and new texts were removed. The list of files stays, undoing is no longer possible.
  texts_removed_at INTEGER
);
CREATE UNIQUE INDEX idx_change_sets_open ON change_sets(thread_id) WHERE status = 'open';
CREATE INDEX idx_change_sets_thread ON change_sets(thread_id);

CREATE TABLE changed_files (
  set_id TEXT NOT NULL REFERENCES change_sets(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('new', 'changed', 'deleted')),
  -- NULL: there is no such file. The real file must have exactly this text when the set is applied.
  before_text TEXT,
  -- NULL: the file is deleted.
  after_text TEXT,
  -- Permissions of the real file; NULL for a new one.
  mode INTEGER,
  -- SHA-256 of JSON.stringify([path, before_text, after_text])
  digest TEXT NOT NULL,
  -- The digest the owner looked at. Another digest means: not looked at.
  seen_digest TEXT,
  left_out INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'ok' CHECK (state IN ('ok', 'joined', 'clash')),
  -- Why it is a clash, as a code.
  problem TEXT,
  added INTEGER NOT NULL DEFAULT 0,
  removed INTEGER NOT NULL DEFAULT 0,
  marks_json TEXT NOT NULL DEFAULT '[]',
  -- [{agent, about, messageId}]
  by_json TEXT NOT NULL DEFAULT '[]',
  -- [{agent, digest}]: read this version whole and found nothing
  checks_json TEXT NOT NULL DEFAULT '[]',
  -- [{agent, problem, digest, solvedBy}]: never removed when the file changes
  findings_json TEXT NOT NULL DEFAULT '[]',
  PRIMARY KEY (set_id, path)
);

-- Only what was written to the real folder outlives the conversation.
CREATE TRIGGER change_sets_end_with_thread BEFORE DELETE ON threads
BEGIN
  DELETE FROM change_sets WHERE thread_id = OLD.id AND status IN ('open', 'undone');
END;
