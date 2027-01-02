-- The coordinator owns the ordered change feed. Replicas keep metadata only
-- until a local owner explicitly subscribes. Every key includes the stable root.
CREATE TABLE IF NOT EXISTS source_templates (
  root TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL, position INTEGER NOT NULL,
  stamp TEXT NOT NULL,content TEXT NOT NULL,PRIMARY KEY(root,kind,id)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS source_registry (
  root TEXT NOT NULL, kind TEXT NOT NULL, local_id TEXT NOT NULL, uuid TEXT NOT NULL,
  imported INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(root,kind,local_id), UNIQUE(root,uuid)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS source_publications (
  root TEXT NOT NULL, scope TEXT NOT NULL, id TEXT NOT NULL, node TEXT NOT NULL,
  revision INTEGER NOT NULL, withdrawn INTEGER NOT NULL, card TEXT NOT NULL,
  PRIMARY KEY(root,scope,id)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS source_versions (
  root TEXT NOT NULL, scope TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL,
  digest TEXT NOT NULL, content TEXT NOT NULL, created INTEGER NOT NULL,
  PRIMARY KEY(root,scope,id,revision)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS source_subscriptions (
  root TEXT NOT NULL, scope TEXT NOT NULL, id TEXT NOT NULL, local_id TEXT NOT NULL,
  kind TEXT NOT NULL, base INTEGER NOT NULL, version TEXT NOT NULL, automatic INTEGER NOT NULL,
  state TEXT NOT NULL, error TEXT, shadow TEXT,
  PRIMARY KEY(root,scope,id), UNIQUE(root,kind,local_id)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS sync_changes (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, root TEXT NOT NULL, scope TEXT NOT NULL, id TEXT NOT NULL,
  UNIQUE(root,scope,id)
);
CREATE INDEX IF NOT EXISTS sync_change_feed ON sync_changes(root,scope,seq);
CREATE TABLE IF NOT EXISTS sync_cursors (
  root TEXT NOT NULL, scope TEXT NOT NULL, seq INTEGER NOT NULL DEFAULT 0,
  automatic INTEGER NOT NULL DEFAULT 0, policy TEXT NOT NULL DEFAULT '{}', last_sync INTEGER, error TEXT,
  roster TEXT NOT NULL DEFAULT '{}', versions TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY(root,scope)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS sync_policies (
  root TEXT NOT NULL, scope TEXT NOT NULL, peer TEXT NOT NULL, policy TEXT NOT NULL,
  PRIMARY KEY(root,scope,peer)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS sync_proposals (
  root TEXT NOT NULL, scope TEXT NOT NULL, id TEXT NOT NULL, publication TEXT NOT NULL,
  author TEXT NOT NULL, base INTEGER NOT NULL, note TEXT NOT NULL, created INTEGER NOT NULL,
  content TEXT, summary TEXT NOT NULL, PRIMARY KEY(root,scope,id), UNIQUE(root,scope,publication,author)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS sync_history (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, root TEXT NOT NULL, at INTEGER NOT NULL, group_name TEXT NOT NULL,
  action TEXT NOT NULL, name TEXT NOT NULL, ok INTEGER NOT NULL, detail TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS sync_log_root ON sync_history(root,seq);
CREATE TABLE IF NOT EXISTS sync_lists (
  root TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, content TEXT NOT NULL,
  PRIMARY KEY(root,id)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS sync_replicas (
  root TEXT NOT NULL, scope TEXT NOT NULL,id TEXT NOT NULL,peer TEXT NOT NULL,
  local_id TEXT NOT NULL,revision INTEGER NOT NULL,seen INTEGER NOT NULL,health TEXT,
  PRIMARY KEY(root,scope,id,peer)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS source_bindings (
  root TEXT NOT NULL, scope TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL,
  shadow TEXT NOT NULL,
  PRIMARY KEY(root,scope,id)
) WITHOUT ROWID;
-- Only an explicit local publish/mode command can create permission. Never
-- infer it from a directory sent by another machine, even the coordinator.
CREATE TABLE IF NOT EXISTS sync_consents (
  root TEXT NOT NULL, scope TEXT NOT NULL, id TEXT NOT NULL, kind TEXT NOT NULL,
  local_id TEXT NOT NULL, mode TEXT NOT NULL, PRIMARY KEY(root,scope,id)
) WITHOUT ROWID;
