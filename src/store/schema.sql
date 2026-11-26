-- Folio schema, version 1 (PRAGMA user_version). Times are ISO-8601 UTC text.
-- db.ts applies this whole file once to a fresh database; a later schema change
-- adds a new migration step in db.ts, it does not edit this file in place.

CREATE TABLE artifacts (
  id              TEXT PRIMARY KEY,            -- 22-char base62
  owner           TEXT NOT NULL,
  title           TEXT NOT NULL,
  description     TEXT,
  icon            TEXT,
  type            TEXT,                        -- Artifact type name, NULL for a plain page
  current_version INTEGER NOT NULL,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  deleted_at      TEXT                         -- trash: set on delete, purged after 30 days
);
CREATE INDEX artifacts_owner ON artifacts (owner);

CREATE TABLE versions (
  artifact_id  TEXT NOT NULL REFERENCES artifacts (id) ON DELETE CASCADE,
  n            INTEGER NOT NULL,
  author       TEXT NOT NULL,                  -- "alice" or "agent:<name>"
  label        TEXT,
  created_at   TEXT NOT NULL,
  manifest     TEXT NOT NULL,                  -- JSON: published path -> {sha, size, content_type}
  capabilities TEXT,                           -- JSON declaration, NULL when none
  PRIMARY KEY (artifact_id, n)
);

CREATE TABLE grants (
  artifact_id TEXT NOT NULL REFERENCES artifacts (id) ON DELETE CASCADE,
  principal   TEXT NOT NULL,                   -- user:<name>, group:<name>, everyone
  level       TEXT NOT NULL,                   -- view < comment < interact < admin < owner
  PRIMARY KEY (artifact_id, principal)
);
CREATE INDEX grants_principal ON grants (principal);

CREATE TABLE pins (
  user        TEXT NOT NULL,
  artifact_id TEXT NOT NULL REFERENCES artifacts (id) ON DELETE CASCADE,
  PRIMARY KEY (user, artifact_id)
);

CREATE TABLE assets (
  id           TEXT PRIMARY KEY,               -- 32 hex
  artifact_id  TEXT NOT NULL REFERENCES artifacts (id) ON DELETE CASCADE,
  sha          TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size         INTEGER NOT NULL,
  uploader     TEXT NOT NULL,
  filename     TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  playable     INTEGER,                        -- video facts: NULL until probed, then 0/1
  duration_sec REAL,
  vcodec       TEXT,
  acodec       TEXT,
  width        INTEGER,
  height       INTEGER,
  poster_sha   TEXT
);
CREATE INDEX assets_artifact ON assets (artifact_id);

CREATE TABLE agent_tokens (
  name         TEXT PRIMARY KEY,
  hash         TEXT NOT NULL,                  -- token is stored hashed, never in clear
  acts_for     TEXT NOT NULL,                  -- the user the agent acts as
  created_at   TEXT NOT NULL,
  last_used_at TEXT
);

CREATE TABLE cdn_cache (
  url          TEXT PRIMARY KEY,
  sha          TEXT NOT NULL,
  content_type TEXT NOT NULL,
  fetched_at   TEXT NOT NULL
);
