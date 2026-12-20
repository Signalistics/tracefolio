// Persistence: opens folio.db and brings its schema up to date.
import { Database } from "bun:sqlite";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Each entry is the SQL that moves the database from version index to index + 1.
// schema.sql is version 1; a later change appends a step here.
const MIGRATIONS: string[] = [
  readFileSync(join(import.meta.dir, "schema.sql"), "utf8"),
  // 2: the content port looks CDN copies up by sha.
  "CREATE INDEX cdn_cache_sha ON cdn_cache (sha);",
  // 3: view tokens carry this, so a change of who may see an artifact ends the links already out.
  "ALTER TABLE artifacts ADD COLUMN access_epoch INTEGER NOT NULL DEFAULT 0;",
  // 4: the people the gateway has shown us, so a page can name them (the `user` capability), and the groups they came in with, so a group grant reaches them.
  "CREATE TABLE people (name TEXT PRIMARY KEY, display_name TEXT NOT NULL, email TEXT, groups TEXT NOT NULL DEFAULT '[]', seen_at TEXT NOT NULL);",
  // 5: the db capability's documents, one store per artifact; `parent` is the collection path.
  `CREATE TABLE db_docs (artifact_id TEXT NOT NULL REFERENCES artifacts (id) ON DELETE CASCADE,
    path TEXT NOT NULL, parent TEXT NOT NULL, body TEXT NOT NULL, version INTEGER NOT NULL,
    updated_at TEXT NOT NULL, updated_by TEXT NOT NULL, lease_holder TEXT, lease_until TEXT,
    PRIMARY KEY (artifact_id, path));
  CREATE INDEX db_docs_parent ON db_docs (artifact_id, parent);`,
  // 6: a page's localStorage and sessionStorage (area local or session), one JSON object per viewer; a session row also names its browser tab.
  `CREATE TABLE page_storage (viewer TEXT NOT NULL, artifact_id TEXT NOT NULL REFERENCES artifacts (id) ON DELETE CASCADE,
    area TEXT NOT NULL, tab TEXT NOT NULL DEFAULT '', data TEXT NOT NULL, updated_at TEXT NOT NULL,
    PRIMARY KEY (viewer, artifact_id, area, tab));`,
  // 7: built-in sign-in. An account holds only what signing in needs; the display name, email and groups stay in `people`. Accounts are disabled, never deleted, so a name is never reused. A link is stored by the SHA-256 of its token; `name` is null for the first-run setup link.
  `CREATE TABLE accounts (name TEXT PRIMARY KEY, password_hash TEXT,
    role TEXT NOT NULL CHECK (role IN ('admin','member')), disabled INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
  CREATE TABLE account_links (hash TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('setup','invite','reset')),
    name TEXT, expires_at TEXT, created_at TEXT NOT NULL);`,
  // 8: built-in sign-in sessions, stored by the SHA-256 of the cookie value; what the browser said about itself is kept for the person's session list.
  `CREATE TABLE signins (hash TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL, last_used_at TEXT NOT NULL,
    address TEXT NOT NULL, agent TEXT NOT NULL);
  CREATE INDEX signins_name ON signins (name);`,
  // 9: a revoked agent token keeps its row, so its name is never given out again.
  "ALTER TABLE agent_tokens ADD COLUMN revoked_at TEXT;",
  // 10: the update checker. One row for the install: whether the weekly check is on, the last attempt and the last good check, the latest release seen (its tag exactly as given, which an install fetches), the last install's outcome, and the version an install put on disk that waits for a restart (cleared at every start). A dismissal is per admin and names the version dismissed, so a newer one shows again.
  `CREATE TABLE update_state (id INTEGER PRIMARY KEY CHECK (id = 1), checks_enabled INTEGER NOT NULL DEFAULT 1,
    last_attempt_at TEXT, last_checked_at TEXT, latest_version TEXT, latest_tag TEXT, latest_url TEXT, latest_published_at TEXT, latest_notes TEXT,
    last_error TEXT, no_releases INTEGER NOT NULL DEFAULT 0, last_update_from TEXT, last_update_to TEXT, last_update_at TEXT,
    last_update_error TEXT, installed_version TEXT);
  INSERT INTO update_state (id) VALUES (1);
  CREATE TABLE update_dismissals (name TEXT PRIMARY KEY, version TEXT NOT NULL);`,
  // 11: a version's gallery thumbnail: the blob (WebP) and where it came from (image or page). A render that failed records when, under which TraceFolio version (it is retried only under another), and why.
  `ALTER TABLE versions ADD COLUMN thumb_sha TEXT;
  ALTER TABLE versions ADD COLUMN thumb_source TEXT;
  ALTER TABLE versions ADD COLUMN thumb_failed_at TEXT;
  ALTER TABLE versions ADD COLUMN thumb_failed_by TEXT;
  ALTER TABLE versions ADD COLUMN thumb_error TEXT;`,
  // 12: models by role. A provider is the instance's (owner NULL, an admin's, any address) or one person's key for a service from the cloud list (owner and catalog_id set); the key is sealed (key_enc), only its last four characters are clear. Instance provider names are unique, because roles name them, and a person has one key per service. A role row picks a provider and model for a person (owner ''= the admin's defaults); it goes with its provider.
  `CREATE TABLE model_providers (id TEXT PRIMARY KEY, owner TEXT, catalog_id TEXT, name TEXT NOT NULL,
    base_url TEXT NOT NULL, api TEXT NOT NULL CHECK (api IN ('openai-chat','openai-responses','anthropic')),
    key_enc TEXT, key_last4 TEXT, models TEXT NOT NULL DEFAULT '[]', manual_models TEXT NOT NULL DEFAULT '[]',
    discovered_at TEXT, created_at TEXT NOT NULL,
    CHECK ((owner IS NULL AND catalog_id IS NULL) OR (owner IS NOT NULL AND catalog_id IS NOT NULL)));
  CREATE INDEX model_providers_owner ON model_providers (owner);
  CREATE UNIQUE INDEX model_providers_instance_name ON model_providers (name) WHERE owner IS NULL;
  CREATE UNIQUE INDEX model_providers_person_service ON model_providers (owner, catalog_id) WHERE owner IS NOT NULL;
  CREATE TABLE model_roles (owner TEXT NOT NULL, role TEXT NOT NULL
      CHECK (role IN ('default','smol','think','vision','comments','current')),
    provider_id TEXT NOT NULL REFERENCES model_providers (id) ON DELETE CASCADE, model TEXT NOT NULL,
    level TEXT CHECK (level IN ('low','medium','high')), PRIMARY KEY (owner, role));`,
  // 13: comments. A thread is numbered within its artifact from comment_counters, so a number is never reused; created_by and acting_for are person names (an agent's person), author is the person, the agent or the model as it was named. A model's answer has a state and, when it failed, the reason. All of it goes with its artifact.
  `CREATE TABLE comment_threads (id TEXT PRIMARY KEY, artifact_id TEXT NOT NULL REFERENCES artifacts (id) ON DELETE CASCADE,
    n INTEGER NOT NULL, version INTEGER NOT NULL, anchor TEXT, created_by TEXT NOT NULL, created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL, resolved_by TEXT, resolved_at TEXT, waiting INTEGER NOT NULL DEFAULT 0,
    UNIQUE (artifact_id, n));
  CREATE TABLE comments (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL REFERENCES comment_threads (id) ON DELETE CASCADE,
    seq INTEGER NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('person','agent','model')), author TEXT NOT NULL,
    acting_for TEXT NOT NULL, text TEXT NOT NULL, created_at TEXT NOT NULL,
    state TEXT CHECK (state IN ('answering','done','stopped','cut','failed')), error TEXT,
    UNIQUE (thread_id, seq));
  CREATE TABLE comment_counters (artifact_id TEXT PRIMARY KEY REFERENCES artifacts (id) ON DELETE CASCADE, last_n INTEGER NOT NULL);`,
  // 14: model page edits from comments. A model comment's mode is 'answer' (or NULL on older rows) or 'edit'; an edit names its target file, the version it started from, the version it published (if any), and the version that reverted it (if reverted).
  `ALTER TABLE comments ADD COLUMN mode TEXT CHECK (mode IN ('answer','edit'));
  ALTER TABLE comments ADD COLUMN edit_file TEXT;
  ALTER TABLE comments ADD COLUMN edit_from_version INTEGER;
  ALTER TABLE comments ADD COLUMN edit_to_version INTEGER;
  ALTER TABLE comments ADD COLUMN reverted_to_version INTEGER;`,
  // 15: outbound Standard Webhooks and their durable delivery outbox. Signing secrets are sealed with modelSecret (secret_enc); only the last four characters (secret_hint) are clear.
  `CREATE TABLE webhooks (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, url TEXT NOT NULL,
    events TEXT NOT NULL, secret_enc TEXT NOT NULL, secret_hint TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1, created_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE webhook_deliveries (id TEXT PRIMARY KEY, webhook_id TEXT NOT NULL REFERENCES webhooks (id) ON DELETE CASCADE,
    event_id TEXT NOT NULL, event_type TEXT NOT NULL, payload TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending','delivered','failed')),
    attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at TEXT NOT NULL,
    last_status INTEGER, last_error TEXT, last_latency_ms INTEGER,
    created_at TEXT NOT NULL, delivered_at TEXT);
  CREATE INDEX webhook_deliveries_due ON webhook_deliveries (status, next_attempt_at);
  CREATE INDEX webhook_deliveries_hook ON webhook_deliveries (webhook_id, created_at DESC);`,
  // 16: per-(viewer, artifact, capability) consent decisions for capabilities that ask before running (sample, and later tts/dictation/sensors). Absent row = prompt.
  `CREATE TABLE capability_consents (viewer TEXT NOT NULL, artifact_id TEXT NOT NULL REFERENCES artifacts (id) ON DELETE CASCADE,
    capability TEXT NOT NULL, state TEXT NOT NULL CHECK (state IN ('granted','denied')), updated_at TEXT NOT NULL,
    PRIMARY KEY (viewer, artifact_id, capability));`,
  // 17: text-to-speech (tts) endpoint configuration per person (owner '' = admin default), referencing model_providers for endpoint URL and sealed key, plus JSON 4-voice map.
  `CREATE TABLE tts_settings (owner TEXT PRIMARY KEY,
    provider_id TEXT NOT NULL REFERENCES model_providers (id) ON DELETE CASCADE,
    model TEXT NOT NULL, voices TEXT NOT NULL DEFAULT '{}');`,
  // 18: speech-to-text (dictation) endpoint configuration per person (owner '' = admin default), referencing model_providers for endpoint URL and sealed key, plus optional default language tag.
  `CREATE TABLE dictation_settings (owner TEXT PRIMARY KEY,
    provider_id TEXT NOT NULL REFERENCES model_providers (id) ON DELETE CASCADE,
    model TEXT NOT NULL, language TEXT NOT NULL DEFAULT '');`,
  // 19: video review — background codec conversion columns on assets (preserving untouched original_sha) plus resumable chunked uploads.
  `ALTER TABLE assets ADD COLUMN original_sha TEXT;
  ALTER TABLE assets ADD COLUMN transcode_status TEXT CHECK (transcode_status IN ('pending','converting','ready','failed'));
  ALTER TABLE assets ADD COLUMN transcode_error TEXT;
  ALTER TABLE assets ADD COLUMN fps REAL;
  CREATE TABLE asset_uploads (
    id TEXT PRIMARY KEY,
    artifact_id TEXT NOT NULL REFERENCES artifacts (id) ON DELETE CASCADE,
    uploader TEXT NOT NULL,
    filename TEXT NOT NULL,
    content_type TEXT NOT NULL,
    total_bytes INTEGER NOT NULL,
    received_bytes INTEGER NOT NULL DEFAULT 0,
    auto_video_page INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  );
  CREATE INDEX asset_uploads_artifact ON asset_uploads (artifact_id);`,
  // 20: collections (folders of artifacts) and their share grants, which inherit down to member artifacts.
  `CREATE TABLE collections (
    id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX collections_owner ON collections (owner);
  CREATE TABLE collection_grants (
    collection_id TEXT NOT NULL REFERENCES collections (id) ON DELETE CASCADE,
    principal TEXT NOT NULL,
    level TEXT NOT NULL,
    PRIMARY KEY (collection_id, principal)
  );
  CREATE INDEX collection_grants_principal ON collection_grants (principal);
  ALTER TABLE artifacts ADD COLUMN collection_id TEXT REFERENCES collections (id) ON DELETE SET NULL;
  CREATE INDEX artifacts_collection ON artifacts (collection_id);`,
  // 21: nested collections (parent_id), artifact tags, and FTS5 full-text search index.
  `ALTER TABLE collections ADD COLUMN parent_id TEXT REFERENCES collections (id) ON DELETE SET NULL;
  CREATE INDEX collections_parent ON collections (parent_id);
  CREATE TABLE artifact_tags (
    artifact_id TEXT NOT NULL REFERENCES artifacts (id) ON DELETE CASCADE,
    tag TEXT NOT NULL,
    PRIMARY KEY (artifact_id, tag)
  );
  CREATE INDEX artifact_tags_tag ON artifact_tags (tag);
  CREATE VIRTUAL TABLE artifact_fts USING fts5(
    artifact_id UNINDEXED,
    title,
    description,
    body,
    comments,
    tokenize = 'unicode61'
  );`,
];

const BUSY_MS = 5000;
const WAL_RETRY_MS = 20;

export function openDb(dataDir: string): Database {
  mkdirSync(dataDir, { recursive: true });
  const db = new Database(join(dataDir, "folio.db"), { create: true, strict: true });
  try {
    db.run(`PRAGMA busy_timeout = ${BUSY_MS}`); // first, so two processes opening a new database wait for each other
    enableWal(db);
    db.run("PRAGMA foreign_keys = ON");
    migrate(db);
  } catch (err) {
    db.close();
    throw err;
  }
  return db;
}

// Switching a new database to WAL needs it to itself, and SQLite reports a clash at once rather than
// through the busy timeout, so the wait is done here.
function enableWal(db: Database): void {
  const deadline = Date.now() + BUSY_MS;
  for (;;) {
    try {
      db.run("PRAGMA journal_mode = WAL");
      return;
    } catch (err) {
      if ((err as { code?: string }).code !== "SQLITE_BUSY" || Date.now() > deadline) throw err;
      Bun.sleepSync(WAL_RETRY_MS);
    }
  }
}

// The version is read inside an IMMEDIATE transaction: a second process opening the same new database
// waits here, then finds the work done instead of running it again.
function migrate(db: Database): void {
  db.transaction(() => {
    const current = (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
    if (current > MIGRATIONS.length) {
      throw new Error(`folio.db is at user_version ${current}, newer than this Folio (${MIGRATIONS.length})`);
    }
    for (let version = current; version < MIGRATIONS.length; version++) db.run(MIGRATIONS[version]!);
    if (current < MIGRATIONS.length) db.run(`PRAGMA user_version = ${MIGRATIONS.length}`);
  }).immediate();
}
