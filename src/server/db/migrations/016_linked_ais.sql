-- AIs that the owner linked. Never a key: that is in a file of its own. A removed one keeps its row, so that its name
-- stays readable and its id and short name are not given out again.
CREATE TABLE linked_ais (
  id TEXT PRIMARY KEY CHECK (id GLOB 'own:*' AND length(id) = 14),
  name TEXT NOT NULL,
  short TEXT NOT NULL,
  letters TEXT NOT NULL,
  colour INTEGER NOT NULL CHECK (colour IN (1, 2, 3)),
  choice TEXT NOT NULL,                    -- a key of KNOWN_AIS, or 'other'
  speaks TEXT NOT NULL CHECK (speaks IN ('ollama', 'chat')),
  place TEXT NOT NULL CHECK (place IN ('this-mac', 'own-network', 'company')),
  place_name TEXT NOT NULL,                -- what the owner reads
  address TEXT,                            -- compared with the file that holds the key; NULL once removed
  settings_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(settings_json)),   -- LinkedSettings
  by_itself INTEGER NOT NULL DEFAULT 0,    -- the app may take it when none of the others can answer
  is_on INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  removed_at INTEGER
);
CREATE UNIQUE INDEX linked_ais_name ON linked_ais (name COLLATE NOCASE) WHERE removed_at IS NULL;
CREATE UNIQUE INDEX linked_ais_short ON linked_ais (short) WHERE removed_at IS NULL;
