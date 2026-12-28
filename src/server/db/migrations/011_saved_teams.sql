-- Teams the owner put together. The name in one spelling keeps two teams from having the same name.
CREATE TABLE saved_teams (
  id TEXT PRIMARY KEY,
  name_key TEXT NOT NULL UNIQUE,
  team_json TEXT NOT NULL CHECK (json_valid(team_json)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_used_at INTEGER
);

-- The team chosen in a conversation, as it was then.
ALTER TABLE threads ADD COLUMN team_json TEXT;
