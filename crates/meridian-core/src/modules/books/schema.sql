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
-- Versioned, compact compiler output. No shelf/list request reads raw rule packs.
CREATE TABLE IF NOT EXISTS book_source_profiles (
    source_id TEXT PRIMARY KEY REFERENCES book_sources(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL,
    features TEXT NOT NULL,
    private INTEGER NOT NULL CHECK(private IN (0,1)),
    priority INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS book_source_health (
    source_id TEXT NOT NULL REFERENCES book_sources(id) ON DELETE CASCADE,
    action TEXT NOT NULL,
    checked_at INTEGER NOT NULL,
    elapsed_ms INTEGER NOT NULL,
    failures INTEGER NOT NULL,
    issue TEXT,
    PRIMARY KEY(source_id,action)
) WITHOUT ROWID;
-- Public lists only. No HTML, authorization data or raw search terms are stored.
CREATE TABLE IF NOT EXISTS book_browse_cache (
    source_id TEXT NOT NULL REFERENCES book_sources(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL,
    cache_key TEXT NOT NULL,
    fetched_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    payload TEXT NOT NULL,
    PRIMARY KEY(source_id,revision,cache_key)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS book_browse_expiry ON book_browse_cache(expires_at);
CREATE TRIGGER IF NOT EXISTS invalidate_source_cache AFTER UPDATE OF revision, enabled ON book_sources
WHEN new.revision <> old.revision OR new.enabled=0
BEGIN
    DELETE FROM book_browse_cache WHERE source_id=new.id;
    DELETE FROM book_source_health WHERE source_id=new.id;
END;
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
-- Sparse access exceptions. A chapter marked by the site is never requested by
-- the text reader or background worker. The URL is available to the human reader.
CREATE TABLE IF NOT EXISTS book_locked_chapters (
    book_id TEXT NOT NULL,
    ordinal INTEGER NOT NULL,
    PRIMARY KEY(book_id,ordinal),
    FOREIGN KEY(book_id,ordinal) REFERENCES online_chapters(book_id,ordinal) ON DELETE CASCADE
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
-- Each edition keeps its own chapter IDs, marks, positions and cache. Links
-- are created by an explicit reader action, never by title comparison alone.
CREATE TABLE IF NOT EXISTS book_editions (
    book_id TEXT PRIMARY KEY REFERENCES online_books(book_id) ON DELETE CASCADE,
    work_id TEXT NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS book_editions_work ON book_editions(work_id);
CREATE TABLE IF NOT EXISTS book_download_ranges (
    book_id TEXT PRIMARY KEY REFERENCES online_books(book_id) ON DELETE CASCADE,
    first_ordinal INTEGER NOT NULL CHECK(first_ordinal>=0),
    last_ordinal INTEGER NOT NULL CHECK(last_ordinal>=first_ordinal)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS book_follow_downloads (
    book_id TEXT PRIMARY KEY REFERENCES book_follows(book_id) ON DELETE CASCADE
) WITHOUT ROWID;
CREATE TRIGGER IF NOT EXISTS online_seen AFTER UPDATE OF read_at ON books
WHEN new.format='web'
BEGIN
    UPDATE book_follows SET additions=min(additions,max(0,new.sections-new.section-1))
        WHERE book_id=new.id AND additions>0;
END;

-- Reading editions remain independent. The normalized keys are only a lookup
-- index, not proof that two books are the same. Dirty keys are filled in batches.
CREATE TABLE IF NOT EXISTS book_work_keys (
    book_id TEXT PRIMARY KEY,
    root_id TEXT NOT NULL,
    title_key TEXT,
    author_key TEXT,
    FOREIGN KEY(root_id,book_id) REFERENCES books(root_id,id) ON DELETE CASCADE
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS book_match_by_name ON book_work_keys(root_id,title_key,author_key);
CREATE TRIGGER IF NOT EXISTS book_match_insert AFTER INSERT ON books
BEGIN INSERT OR IGNORE INTO book_work_keys(book_id,root_id) VALUES(new.id,new.root_id); END;
CREATE TRIGGER IF NOT EXISTS book_match_edit AFTER UPDATE OF title,author ON books
WHEN new.title<>old.title OR new.author<>old.author
BEGIN
    UPDATE book_work_keys SET title_key=NULL,author_key=NULL WHERE book_id=new.id;
    DELETE FROM book_work_sources WHERE book_id=new.id;
END;
-- One explicit choice per discovery URL. No private URL is written here.
CREATE TABLE IF NOT EXISTS book_works (
    id TEXT PRIMARY KEY,
    root_id TEXT NOT NULL,
    book_id TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    UNIQUE(root_id,id,book_id),
    FOREIGN KEY(root_id,book_id) REFERENCES books(root_id,id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS book_work_sources (
    root_id TEXT NOT NULL,
    source_id TEXT NOT NULL,
    url TEXT NOT NULL,
    work_id TEXT NOT NULL,
    book_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    confirmed_at INTEGER NOT NULL,
    PRIMARY KEY(root_id,source_id,url),
    FOREIGN KEY(root_id,source_id) REFERENCES book_sources(root_id,id) ON DELETE CASCADE,
    FOREIGN KEY(root_id,work_id,book_id) REFERENCES book_works(root_id,id,book_id) ON DELETE CASCADE
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS book_work_links ON book_work_sources(book_id);
CREATE TRIGGER IF NOT EXISTS book_match_revision AFTER UPDATE OF revision ON book_sources
WHEN new.revision<>old.revision
BEGIN DELETE FROM book_work_sources WHERE source_id=new.id; END;

-- Job intent survives service restart. The existing per-chapter saved bit
-- remains the source of truth for completed work.
CREATE TABLE IF NOT EXISTS book_download_jobs (
    book_id TEXT PRIMARY KEY REFERENCES online_books(book_id) ON DELETE CASCADE,
    revision INTEGER NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('running','paused','failed','retry')),
    attempt INTEGER NOT NULL DEFAULT 0,
    retry_at INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS book_download_pending ON book_download_jobs(status,retry_at);
CREATE TRIGGER IF NOT EXISTS book_job_disabled AFTER UPDATE OF enabled,revision ON book_sources
WHEN new.enabled=0 OR new.revision<>old.revision
BEGIN
    UPDATE book_download_jobs SET status='paused' WHERE book_id IN
        (SELECT book_id FROM online_books WHERE source_id=new.id);
    UPDATE online_books SET job=NULL,owner=NULL,failure='书源已停用或更新，请确认后继续'
        WHERE source_id=new.id AND job IS NOT NULL;
END;

-- Kept separate for compatibility with existing databases and cache records.
CREATE TABLE IF NOT EXISTS book_cache_integrity (
    book_id TEXT NOT NULL,
    ordinal INTEGER NOT NULL,
    revision INTEGER NOT NULL,
    byte_length INTEGER NOT NULL,
    digest BLOB NOT NULL,
    PRIMARY KEY(book_id,ordinal),
    FOREIGN KEY(book_id,ordinal) REFERENCES book_chapter_cache(book_id,ordinal) ON DELETE CASCADE
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS book_duplicate_text ON book_cache_integrity(book_id,digest);

-- Local public discovery catalog. Only sanitized metadata and clean same-origin
-- HTTPS paths are stored; no search terms, credentials, HTML or chapter text.
-- Every row is workspace-scoped and revision-scoped.
CREATE TABLE IF NOT EXISTS book_catalog_entries (
    id INTEGER PRIMARY KEY,
    root_id TEXT NOT NULL,
    source_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    url TEXT NOT NULL,
    title TEXT NOT NULL,
    author TEXT NOT NULL DEFAULT '',
    latest TEXT NOT NULL DEFAULT '',
    category TEXT NOT NULL DEFAULT '',
    words TEXT NOT NULL DEFAULT '',
    score TEXT NOT NULL DEFAULT '',
    title_norm TEXT NOT NULL,
    author_norm TEXT NOT NULL,
    title_terms TEXT NOT NULL,
    author_terms TEXT NOT NULL,
    channel_id INTEGER NOT NULL,
    channel_title TEXT NOT NULL,
    seen_at INTEGER NOT NULL,
    metadata_at INTEGER NOT NULL,
    channel_at INTEGER NOT NULL,
    FOREIGN KEY(root_id,source_id) REFERENCES book_sources(root_id,id) ON DELETE CASCADE,
    UNIQUE(root_id,source_id,url)
);
CREATE INDEX IF NOT EXISTS book_catalog_by_seen ON book_catalog_entries(root_id,seen_at DESC,id DESC);
CREATE INDEX IF NOT EXISTS book_catalog_by_source_seen ON book_catalog_entries(root_id,source_id,seen_at DESC,id DESC);

CREATE TABLE IF NOT EXISTS book_source_channels (
    root_id TEXT NOT NULL,
    source_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    channel_id INTEGER NOT NULL CHECK(channel_id>=0 AND channel_id<128),
    title TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'pick',
    paged INTEGER NOT NULL DEFAULT 0 CHECK(paged IN (0,1)),
    external TEXT,
    feed_key INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(root_id,source_id,channel_id),
    FOREIGN KEY(root_id,source_id) REFERENCES book_sources(root_id,id) ON DELETE CASCADE
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS book_channel_entries (
    root_id TEXT NOT NULL,
    source_id TEXT NOT NULL,
    channel_id INTEGER NOT NULL,
    page INTEGER NOT NULL,
    position INTEGER NOT NULL,
    url TEXT NOT NULL,
    seen_at INTEGER NOT NULL,
    PRIMARY KEY(root_id,source_id,channel_id,page,position),
    UNIQUE(root_id,source_id,channel_id,page,url),
    FOREIGN KEY(root_id,source_id,url) REFERENCES book_catalog_entries(root_id,source_id,url) ON DELETE CASCADE,
    FOREIGN KEY(root_id,source_id,channel_id) REFERENCES book_source_channels(root_id,source_id,channel_id) ON DELETE CASCADE
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS book_channel_entries_recent ON book_channel_entries(root_id,source_id,seen_at DESC,channel_id DESC,page DESC,position DESC);
CREATE INDEX IF NOT EXISTS book_channel_entries_root_recent ON book_channel_entries(root_id,seen_at DESC,channel_id DESC,page DESC,position DESC);
CREATE INDEX IF NOT EXISTS book_channel_entries_fk ON book_channel_entries(url,root_id,source_id);

CREATE TABLE IF NOT EXISTS book_crawl_state (
    root_id TEXT NOT NULL,
    source_id TEXT NOT NULL,
    feed_key INTEGER NOT NULL,
    page INTEGER NOT NULL CHECK(page>=1),
    revision INTEGER NOT NULL,
    fetched_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(root_id,source_id,feed_key,page),
    FOREIGN KEY(root_id,source_id) REFERENCES book_sources(root_id,id) ON DELETE CASCADE
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS book_crawl_state_recent ON book_crawl_state(root_id,source_id,fetched_at DESC,feed_key DESC,page DESC);
CREATE INDEX IF NOT EXISTS book_crawl_state_root_recent ON book_crawl_state(root_id,fetched_at DESC,feed_key DESC,page DESC);

CREATE TABLE IF NOT EXISTS book_catalog_clear_watermark (
    root_id TEXT NOT NULL,
    source_id TEXT NOT NULL,
    cleared_at INTEGER NOT NULL,
    PRIMARY KEY(root_id,source_id)
) WITHOUT ROWID;

-- Encoded character/bigram tokens keep one/two/multi-character Chinese and
-- literal punctuation queries on the inverted index instead of a full scan.
CREATE VIRTUAL TABLE IF NOT EXISTS book_catalog_fts USING fts5(
    title_terms,
    author_terms,
    root_id UNINDEXED,
    source_id UNINDEXED,
    tokenize='unicode61'
);

CREATE TRIGGER IF NOT EXISTS book_catalog_fts_insert AFTER INSERT ON book_catalog_entries
BEGIN
    INSERT INTO book_catalog_fts(rowid,title_terms,author_terms,root_id,source_id)
    VALUES(new.id,new.title_terms,new.author_terms,new.root_id,new.source_id);
END;
CREATE TRIGGER IF NOT EXISTS book_catalog_fts_delete AFTER DELETE ON book_catalog_entries
BEGIN
    DELETE FROM book_catalog_fts WHERE rowid=old.id;
END;
CREATE TRIGGER IF NOT EXISTS book_catalog_fts_update AFTER UPDATE OF title_terms,author_terms,root_id,source_id ON book_catalog_entries
WHEN old.title_terms<>new.title_terms OR old.author_terms<>new.author_terms OR old.root_id<>new.root_id OR old.source_id<>new.source_id
BEGIN
    DELETE FROM book_catalog_fts WHERE rowid=old.id;
    INSERT INTO book_catalog_fts(rowid,title_terms,author_terms,root_id,source_id)
    VALUES(new.id,new.title_terms,new.author_terms,new.root_id,new.source_id);
END;

CREATE TRIGGER IF NOT EXISTS book_catalog_source_clear AFTER UPDATE OF revision,enabled,issue,root_id,raw_json ON book_sources
WHEN new.revision<>old.revision OR new.enabled=0 OR new.issue IS NOT NULL OR new.root_id<>old.root_id
    OR coalesce(json_type(new.raw_json,'$.meridian.private'),'')='true'
    OR coalesce(json_type(new.raw_json,'$.meridian.aggregate'),'')='false'
    OR coalesce(json_type(new.raw_json,'$.meridian.index'),'')='false'
    OR coalesce(json_type(new.raw_json,'$.meridian.catalogIndex'),'')='false'
    OR coalesce(json_type(new.raw_json,'$.meridian.catalog'),'')='false'
    OR coalesce(json_type(new.raw_json,'$.enabledCookieJar'),'')='true'
BEGIN
    DELETE FROM book_channel_entries WHERE root_id=old.root_id AND source_id=old.id;
    DELETE FROM book_catalog_entries WHERE root_id=old.root_id AND source_id=old.id;
    DELETE FROM book_source_channels WHERE root_id=old.root_id AND source_id=old.id;
    DELETE FROM book_crawl_state WHERE root_id=old.root_id AND source_id=old.id;
END;
CREATE TRIGGER IF NOT EXISTS book_catalog_source_delete AFTER DELETE ON book_sources
BEGIN
    DELETE FROM book_channel_entries WHERE root_id=old.root_id AND source_id=old.id;
    DELETE FROM book_catalog_entries WHERE root_id=old.root_id AND source_id=old.id;
    DELETE FROM book_source_channels WHERE root_id=old.root_id AND source_id=old.id;
    DELETE FROM book_crawl_state WHERE root_id=old.root_id AND source_id=old.id;
    DELETE FROM book_catalog_clear_watermark WHERE root_id=old.root_id AND source_id=old.id;
END;

CREATE TRIGGER IF NOT EXISTS book_catalog_profile_clear AFTER UPDATE OF revision,private,features ON book_source_profiles
WHEN new.revision<>old.revision OR new.private=1
    OR coalesce(json_extract(new.features,'$.private'),0)=1
BEGIN
    DELETE FROM book_channel_entries WHERE root_id=(SELECT root_id FROM book_sources WHERE id=new.source_id) AND source_id=new.source_id;
    DELETE FROM book_catalog_entries WHERE root_id=(SELECT root_id FROM book_sources WHERE id=new.source_id) AND source_id=new.source_id;
    DELETE FROM book_source_channels WHERE root_id=(SELECT root_id FROM book_sources WHERE id=new.source_id) AND source_id=new.source_id;
    DELETE FROM book_crawl_state WHERE root_id=(SELECT root_id FROM book_sources WHERE id=new.source_id) AND source_id=new.source_id;
END;
CREATE TRIGGER IF NOT EXISTS book_catalog_profile_delete AFTER DELETE ON book_source_profiles
BEGIN
    DELETE FROM book_channel_entries WHERE root_id=(SELECT root_id FROM book_sources WHERE id=old.source_id) AND source_id=old.source_id;
    DELETE FROM book_catalog_entries WHERE root_id=(SELECT root_id FROM book_sources WHERE id=old.source_id) AND source_id=old.source_id;
    DELETE FROM book_source_channels WHERE root_id=(SELECT root_id FROM book_sources WHERE id=old.source_id) AND source_id=old.source_id;
    DELETE FROM book_crawl_state WHERE root_id=(SELECT root_id FROM book_sources WHERE id=old.source_id) AND source_id=old.source_id;
END;
