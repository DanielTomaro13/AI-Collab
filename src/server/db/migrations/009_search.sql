-- Search over everything that was asked and answered.
--
-- `search_entries` gives each message that can be found a number that stays: SQLite may renumber the
-- rows of `messages` whenever it copies the database. The index reads the texts from `messages`
-- instead of keeping a second copy, and with `secure-delete` a deleted text also leaves the index at
-- once. A migration that builds `messages` anew has to create the three triggers again.

CREATE TABLE search_entries (
  id INTEGER PRIMARY KEY,
  message_id TEXT NOT NULL UNIQUE,
  thread_id TEXT NOT NULL
);

CREATE VIEW search_texts AS
  SELECT e.id AS id, m.content AS text
  FROM search_entries e
  JOIN messages m ON m.id = e.message_id;

-- Three letters in a row are one entry, so parts of words are found, and so are languages that do
-- not put spaces between words.
CREATE VIRTUAL TABLE search_index USING fts5(
  text,
  content = 'search_texts',
  content_rowid = 'id',
  tokenize = 'trigram remove_diacritics 1'
);

INSERT INTO search_entries (message_id, thread_id)
  SELECT id, thread_id FROM messages
  WHERE status <> 'streaming' AND role <> 'system' AND content <> ''
  ORDER BY created_at, rowid;
INSERT INTO search_index (search_index) VALUES ('rebuild');
INSERT INTO search_index (search_index) VALUES ('optimize');
INSERT INTO search_index (search_index, rank) VALUES ('secure-delete', 1);

-- A text that is still being written changes many times a second. It is added when it is finished.
CREATE TRIGGER search_message_added AFTER INSERT ON messages
WHEN new.status <> 'streaming' AND new.role <> 'system' AND new.content <> ''
BEGIN
  INSERT INTO search_entries (message_id, thread_id) VALUES (new.id, new.thread_id);
  INSERT INTO search_index (rowid, text)
    SELECT id, new.content FROM search_entries WHERE message_id = new.id;
END;

CREATE TRIGGER search_message_removed AFTER DELETE ON messages
BEGIN
  INSERT INTO search_index (search_index, rowid, text)
    SELECT 'delete', id, old.content FROM search_entries WHERE message_id = old.id;
  DELETE FROM search_entries WHERE message_id = old.id;
END;

CREATE TRIGGER search_message_changed AFTER UPDATE OF content, status ON messages
WHEN (old.status = 'streaming') <> (new.status = 'streaming')
  OR (new.status <> 'streaming' AND old.content <> new.content)
BEGIN
  INSERT INTO search_index (search_index, rowid, text)
    SELECT 'delete', id, old.content FROM search_entries WHERE message_id = old.id;
  DELETE FROM search_entries WHERE message_id = old.id;
  INSERT INTO search_entries (message_id, thread_id)
    SELECT new.id, new.thread_id
    WHERE new.status <> 'streaming' AND new.role <> 'system' AND new.content <> '';
  INSERT INTO search_index (rowid, text)
    SELECT id, new.content FROM search_entries WHERE message_id = new.id;
END;
