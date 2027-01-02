-- All persistent keys are scoped by the connection's active_root.
CREATE TABLE IF NOT EXISTS music_folders (
    id TEXT PRIMARY KEY, root_id TEXT NOT NULL, path TEXT NOT NULL,
    binding TEXT NOT NULL, scanned INTEGER, UNIQUE(root_id, path)
);
CREATE TABLE IF NOT EXISTS music_tracks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    root_id TEXT NOT NULL, folder TEXT REFERENCES music_folders(id) ON DELETE CASCADE,
    path TEXT NOT NULL, size INTEGER NOT NULL, modified INTEGER NOT NULL,
    title TEXT NOT NULL, artist TEXT NOT NULL, album TEXT NOT NULL,
    duration REAL NOT NULL, quality TEXT NOT NULL, search TEXT NOT NULL,
    recording TEXT NOT NULL, album_artist TEXT NOT NULL, disc INTEGER NOT NULL, number INTEGER NOT NULL,
    UNIQUE(root_id, path)
);
CREATE INDEX IF NOT EXISTS music_recent ON music_tracks(root_id, modified DESC, id);
CREATE INDEX IF NOT EXISTS music_in_folder ON music_tracks(folder, id);
CREATE INDEX IF NOT EXISTS music_albums ON music_tracks(root_id, album, album_artist, disc, number, id);
-- Group first and fetch full metadata only for visible representatives.
CREATE INDEX IF NOT EXISTS music_album_rollup ON music_tracks(root_id, album, album_artist, folder, modified);
CREATE INDEX IF NOT EXISTS music_artist_rollup ON music_tracks(root_id, artist, folder, modified);
CREATE TABLE IF NOT EXISTS music_terms (
    pair INTEGER NOT NULL, track INTEGER NOT NULL REFERENCES music_tracks(id) ON DELETE CASCADE,
    PRIMARY KEY(pair, track)
) WITHOUT ROWID;
-- The primary key serves search. Metadata refresh and cascading removes look
-- up the opposite direction, and must not scan every pair for each song.
CREATE INDEX IF NOT EXISTS music_terms_by_track ON music_terms(track);

-- Only non-secret provider settings are persisted. Per-server tokens live in memory.
CREATE TABLE IF NOT EXISTS music_sources (
    id TEXT PRIMARY KEY, root_id TEXT NOT NULL, name TEXT NOT NULL,
    kind TEXT NOT NULL, endpoint TEXT NOT NULL, enabled INTEGER NOT NULL,
    shared INTEGER NOT NULL, aggregate_search INTEGER NOT NULL, priority INTEGER NOT NULL,
    downloads INTEGER NOT NULL, revision TEXT NOT NULL,
    UNIQUE (root_id, name)
);
CREATE INDEX IF NOT EXISTS music_source_scope ON music_sources(root_id, priority DESC, name);
CREATE TABLE IF NOT EXISTS music_jobs (
    id TEXT PRIMARY KEY, root_id TEXT NOT NULL, owner TEXT NOT NULL,
    source TEXT NOT NULL, provider_id TEXT NOT NULL, revision TEXT NOT NULL,
    title TEXT NOT NULL, artist TEXT NOT NULL, directory TEXT NOT NULL, quality TEXT NOT NULL,
    state TEXT NOT NULL, done INTEGER NOT NULL, total INTEGER, validator TEXT,
    path TEXT, error TEXT, changed INTEGER NOT NULL, runtime TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS music_job_owner ON music_jobs(root_id, owner, changed DESC);
CREATE UNIQUE INDEX IF NOT EXISTS music_job_active ON music_jobs(root_id, source, provider_id, directory, quality)
    WHERE state IN ('queued','running','paused','saving');
CREATE TABLE IF NOT EXISTS music_watch (
    root_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS music_bandwidth (
    root_id TEXT PRIMARY KEY, kib INTEGER NOT NULL DEFAULT 0
);
