CREATE TABLE IF NOT EXISTS book_groups (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    root_id TEXT NOT NULL,
    name TEXT NOT NULL COLLATE NOCASE,
    UNIQUE(root_id, name),
    UNIQUE(root_id, id)
);

-- One row per immutable import. Keep the last position here for the recent index.
CREATE TABLE IF NOT EXISTS books (
    id TEXT PRIMARY KEY,
    root_id TEXT NOT NULL,
    group_id INTEGER,
    digest TEXT NOT NULL,
    storage_key TEXT NOT NULL UNIQUE,
    original_name TEXT NOT NULL,
    title TEXT NOT NULL COLLATE NOCASE,
    author TEXT NOT NULL,
    format TEXT NOT NULL,
    size INTEGER NOT NULL CHECK(size > 0),
    encoding TEXT,
    sections INTEGER NOT NULL CHECK(sections >= 0),
    added_at INTEGER NOT NULL,
    read_at INTEGER,
    section INTEGER NOT NULL DEFAULT 0 CHECK(section >= 0),
    fraction REAL NOT NULL DEFAULT 0 CHECK(fraction BETWEEN 0 AND 1),
    FOREIGN KEY(root_id, group_id) REFERENCES book_groups(root_id, id),
    UNIQUE(root_id, digest)
);
CREATE INDEX IF NOT EXISTS books_recent ON books(root_id, read_at DESC, added_at DESC, id);
CREATE INDEX IF NOT EXISTS books_added ON books(root_id, added_at DESC, id);
CREATE INDEX IF NOT EXISTS books_by_group ON books(root_id, group_id, read_at DESC, added_at DESC, id);
CREATE INDEX IF NOT EXISTS books_by_title ON books(root_id, title, id);

-- Byte ranges into the normalized UTF-8 file. PDF pages stay in the original.
CREATE TABLE IF NOT EXISTS book_sections (
    book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    ordinal INTEGER NOT NULL,
    title TEXT NOT NULL,
    offset INTEGER NOT NULL,
    length INTEGER NOT NULL,
    PRIMARY KEY(book_id, ordinal)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS book_marks (
    book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    section INTEGER NOT NULL,
    fraction REAL NOT NULL CHECK(fraction BETWEEN 0 AND 1),
    label TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY(book_id, section, fraction)
) WITHOUT ROWID;
