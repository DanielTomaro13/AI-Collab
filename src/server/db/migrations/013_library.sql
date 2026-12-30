-- What the owner made for the library, and what they changed of the things that come with the app.
CREATE TABLE library_items (
  kind TEXT NOT NULL,                   -- role | workflow | schedule | skill
  id TEXT NOT NULL,                     -- the name of the file, or a random id for something of their own
  title_key TEXT,                       -- the title in one spelling; NULL while the words are ours
  item_json TEXT CHECK (item_json IS NULL OR json_valid(item_json)),   -- in the owner's words; NULL while ours count
  based_on TEXT,                        -- sha256 of the original that was changed
  note TEXT NOT NULL DEFAULT '',        -- "Your two lines"
  source_json TEXT,                     -- where an imported skill comes from, and what was left out
  last_used_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (kind, id)
);
CREATE UNIQUE INDEX library_titles ON library_items (kind, title_key) WHERE title_key IS NOT NULL;

-- The role and the skills chosen in a conversation, as they were then.
ALTER TABLE threads ADD COLUMN library_json TEXT;
