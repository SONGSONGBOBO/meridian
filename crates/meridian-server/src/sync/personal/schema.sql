-- The shared database can have several live pools with different active_root IDs.
-- Neither the temporary workspace nonce nor the path is a durable account ID.
CREATE TABLE IF NOT EXISTS sync_personal_spaces(
    root_id TEXT PRIMARY KEY,
    id TEXT NOT NULL UNIQUE
);
CREATE TABLE IF NOT EXISTS sync_personal_profiles(
    root_id TEXT NOT NULL REFERENCES sync_personal_spaces(root_id),
    id TEXT NOT NULL,
    name TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(root_id,id),
    UNIQUE(root_id,name)
);
CREATE TABLE IF NOT EXISTS sync_personal_bindings(
    root_id TEXT NOT NULL,
    device TEXT NOT NULL,
    profile TEXT NOT NULL,
    id TEXT NOT NULL UNIQUE,
    PRIMARY KEY(root_id,device),
    FOREIGN KEY(root_id,profile) REFERENCES sync_personal_profiles(root_id,id) ON DELETE CASCADE
);
-- Host-only VOD catalogue links. Never included in pull/push or relayed to a
-- group member. Visibility always requires both a live item and fresh VOD ACLs.
CREATE TABLE IF NOT EXISTS sync_personal_vod(
    root_id TEXT NOT NULL,
    profile TEXT NOT NULL,
    item_key TEXT NOT NULL,
    metadata TEXT NOT NULL,
    touched_at INTEGER NOT NULL,
    PRIMARY KEY(root_id,profile,item_key),
    FOREIGN KEY(root_id,profile) REFERENCES sync_personal_profiles(root_id,id) ON DELETE CASCADE
);
-- NULL represents a durable deletion. Keeping the revision prevents stale offline
-- copies and delayed retries from recreating an item even after a complete pull.
CREATE TABLE IF NOT EXISTS sync_personal_items(
    root_id TEXT NOT NULL,
    profile TEXT NOT NULL,
    kind TEXT NOT NULL,
    item_key TEXT NOT NULL,
    value TEXT,
    revision INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(root_id,profile,kind,item_key),
    UNIQUE(root_id,profile,revision),
    FOREIGN KEY(root_id,profile) REFERENCES sync_personal_profiles(root_id,id) ON DELETE CASCADE
);
