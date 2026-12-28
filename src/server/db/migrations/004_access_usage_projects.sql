-- What each agent may use, project folders, plan checks, sources and plan usage.

ALTER TABLE threads ADD COLUMN web_access INTEGER NOT NULL DEFAULT 0;
ALTER TABLE threads ADD COLUMN plan_check TEXT NOT NULL DEFAULT 'deep';

-- JSON arrays: web pages an answer relied on, and what the agent used or was refused.
ALTER TABLE messages ADD COLUMN citations_json TEXT;
ALTER TABLE messages ADD COLUMN activity_json TEXT;

-- Folders registered on the Mac with `npm run projects`. threads.workspace_id points here.
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  path TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
);

-- The most each agent may ever use. A missing row means the defaults in src/shared/access.ts.
CREATE TABLE IF NOT EXISTS provider_access (
  provider TEXT PRIMARY KEY,
  web INTEGER NOT NULL CHECK (web IN (0, 1)),
  files INTEGER NOT NULL CHECK (files IN (0, 1)),
  updated_at INTEGER NOT NULL
);

-- Latest known reading of each subscription limit.
CREATE TABLE IF NOT EXISTS provider_usage (
  provider TEXT NOT NULL,
  window_key TEXT NOT NULL,
  label TEXT NOT NULL,
  utilization REAL,
  resets_at_ms INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (provider, window_key)
);
