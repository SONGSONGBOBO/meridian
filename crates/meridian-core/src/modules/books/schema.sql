CREATE TABLE IF NOT EXISTS book_groups (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    root_id TEXT NOT NULL,
    name TEXT NOT NULL COLLATE NOCASE,
    UNIQUE(root_id, name),
    UNIQUE(root_id, id)
);

-- Shared shelf identity. File imports have content digests, online entries
-- have a disjoint web: identity and never reference a path on disk.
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

CREATE TABLE IF NOT EXISTS book_sources (
    id TEXT PRIMARY KEY,
    root_id TEXT NOT NULL,
    address TEXT NOT NULL,
    name TEXT NOT NULL,
    category TEXT NOT NULL,
    kind INTEGER NOT NULL,
    searchable INTEGER NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 0,
    issue TEXT,
    raw_json TEXT NOT NULL,
    previous_json TEXT,
    revision INTEGER NOT NULL DEFAULT 1,
    updated_at INTEGER NOT NULL,
    UNIQUE(root_id,address),
    UNIQUE(root_id,id)
);
CREATE INDEX IF NOT EXISTS book_sources_list ON book_sources(root_id,enabled DESC,name,id);
CREATE UNIQUE INDEX IF NOT EXISTS books_root_key ON books(root_id,id);
CREATE TABLE IF NOT EXISTS online_books (
    book_id TEXT PRIMARY KEY,
    root_id TEXT NOT NULL,
    source_id TEXT NOT NULL,
    url TEXT NOT NULL,
    checked_at INTEGER NOT NULL,
    cached INTEGER NOT NULL DEFAULT 0 CHECK(cached>=0),
    saved INTEGER NOT NULL DEFAULT 0 CHECK(saved>=0),
    owner TEXT,
    job TEXT,
    failure TEXT,
    FOREIGN KEY(root_id,book_id) REFERENCES books(root_id,id) ON DELETE CASCADE,
    FOREIGN KEY(root_id,source_id) REFERENCES book_sources(root_id,id),
    UNIQUE(root_id,source_id,url)
);
CREATE TABLE IF NOT EXISTS online_chapters (
    book_id TEXT NOT NULL REFERENCES online_books(book_id) ON DELETE CASCADE,
    ordinal INTEGER NOT NULL,
    url TEXT NOT NULL,
    PRIMARY KEY(book_id,ordinal),
    UNIQUE(book_id,url),
    FOREIGN KEY(book_id,ordinal) REFERENCES book_sections(book_id,ordinal) ON DELETE CASCADE
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS book_chapter_cache (
    book_id TEXT NOT NULL,
    ordinal INTEGER NOT NULL,
    body TEXT NOT NULL,
    saved INTEGER NOT NULL,
    fetched_at INTEGER NOT NULL,
    PRIMARY KEY(book_id,ordinal),
    FOREIGN KEY(book_id,ordinal) REFERENCES online_chapters(book_id,ordinal) ON DELETE CASCADE
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS book_cache_recent ON book_chapter_cache(book_id,saved,fetched_at DESC);
CREATE TRIGGER IF NOT EXISTS online_cache_insert AFTER INSERT ON book_chapter_cache
BEGIN UPDATE online_books SET cached=cached+1,saved=saved+new.saved WHERE book_id=new.book_id; END;
CREATE TRIGGER IF NOT EXISTS online_cache_delete AFTER DELETE ON book_chapter_cache
BEGIN UPDATE online_books SET cached=cached-1,saved=saved-old.saved WHERE book_id=old.book_id; END;
CREATE TRIGGER IF NOT EXISTS online_cache_pin AFTER UPDATE OF saved ON book_chapter_cache
BEGIN UPDATE online_books SET saved=saved+new.saved-old.saved WHERE book_id=new.book_id; END;

CREATE TABLE IF NOT EXISTS book_follows (
    book_id TEXT PRIMARY KEY REFERENCES online_books(book_id) ON DELETE CASCADE,
    due_at INTEGER NOT NULL,
    last_error TEXT,
    additions INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS book_follow_due ON book_follows(due_at);
CREATE TRIGGER IF NOT EXISTS online_seen AFTER UPDATE OF read_at ON books
WHEN new.format='web'
BEGIN
    UPDATE book_follows SET additions=min(additions,max(0,new.sections-new.section-1))
        WHERE book_id=new.id AND additions>0;
END;
