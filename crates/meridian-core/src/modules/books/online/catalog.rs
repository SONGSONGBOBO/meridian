//! Local, workspace-scoped public discovery catalog. Network parsing stays
//! outside; only sanitized metadata and clean same-origin HTTPS paths persist.
mod merge;
mod text;

use super::{absent, Result};
use crate::{models::now_ms, AppService, CoreError};
use merge::{choose_channel, merge_metadata, merge_sections, MergedBook, MetaRef};
use meridian_book_source::{Capabilities, Entry, Feed};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::{
    sqlite::{SqliteConnection, SqliteRow},
    QueryBuilder, Row, Sqlite, SqlitePool,
};
use std::{
    collections::{HashMap, HashSet},
    net::IpAddr,
};
use text::{
    encode_terms, fts_match, normalize_author, normalize_query, normalize_title, query_tokens,
};
use url::Url;

const MAX_BOOKS_SOURCE: i64 = 5_000;
const MAX_BOOKS_ROOT: i64 = 30_000;
const MAX_CHANNELS: i64 = 128;
const MAX_ASSOCIATIONS_SOURCE: i64 = 16_384;
const MAX_ASSOCIATIONS_ROOT: i64 = 100_000;
const MAX_STATES_SOURCE: i64 = 4_096;
const MAX_STATES_ROOT: i64 = 32_768;
const MAX_SECTIONS: usize = 12;
const MAX_ITEMS: usize = 120;
const MAX_FEED_KEY: usize = 1_024;
const MAX_PAGE: u32 = 1_000;
const PUBLIC_SOURCE_SQL: &str = "s.enabled=1 AND s.issue IS NULL AND p.revision=s.revision AND p.private=0 AND coalesce(json_extract(p.features,'$.private'),0)=0 AND coalesce(json_type(s.raw_json,'$.meridian.private'),'')<>'true' AND coalesce(json_type(s.raw_json,'$.meridian.aggregate'),'')<>'false' AND coalesce(json_type(s.raw_json,'$.meridian.index'),'')<>'false' AND coalesce(json_type(s.raw_json,'$.meridian.catalogIndex'),'')<>'false' AND coalesce(json_type(s.raw_json,'$.meridian.catalog'),'')<>'false' AND coalesce(json_type(s.raw_json,'$.enabledCookieJar'),'')<>'true'";
const SOURCE_SNAPSHOT_SQL: &str = "SELECT s.root_id,s.address,s.revision,s.enabled,s.issue,p.revision AS profile_revision,p.private AS private_flag,p.features AS features,s.raw_json FROM book_sources s LEFT JOIN book_source_profiles p ON p.source_id=s.id WHERE s.id=? AND s.root_id=(SELECT id FROM active_root)";

#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum CatalogMode {
    #[default]
    All,
    Title,
    Author,
}

#[derive(Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CatalogQuery {
    pub q: String,
    #[serde(default)]
    pub source_id: Option<String>,
    #[serde(default)]
    pub group: Option<String>,
    #[serde(default)]
    pub mode: Option<CatalogMode>,
    #[serde(default)]
    pub offset: Option<u32>,
    #[serde(default)]
    pub limit: Option<u32>,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CatalogItem {
    pub source_id: String,
    pub revision: i64,
    pub hit: Entry,
    pub seen_at: i64,
    pub channel_id: i64,
    pub channel_title: String,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CatalogPage {
    pub items: Vec<CatalogItem>,
    pub has_more: bool,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CatalogSourceStatus {
    pub source_id: String,
    pub revision: i64,
    pub books: i64,
    pub channels: i64,
    pub updated_at: i64,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CatalogStatus {
    pub sources: Vec<CatalogSourceStatus>,
}

struct ParsedQuery {
    q_title: String,
    q_author: String,
    fts: String,
    mode: CatalogMode,
    source_id: Option<String>,
    group: Option<String>,
    offset: u32,
    limit: u32,
}

struct CatalogBook {
    url: String,
    title: String,
    author: String,
    latest: String,
    category: String,
    words: String,
    score: String,
    title_norm: String,
    author_norm: String,
    title_terms: String,
    author_terms: String,
}

struct CatalogSection {
    channel_id: i64,
    channel_title: String,
    kind: String,
    paged: bool,
    external: Option<String>,
    books: Vec<CatalogBook>,
}

struct OldEntry {
    revision: i64,
    title: String,
    author: String,
    latest: String,
    category: String,
    words: String,
    score: String,
    title_norm: String,
    author_norm: String,
    title_terms: String,
    author_terms: String,
    channel_id: i64,
    channel_title: String,
    seen_at: i64,
    metadata_at: i64,
    channel_at: i64,
}

struct CatalogRow<'a> {
    url: &'a str,
    title: &'a str,
    author: &'a str,
    latest: &'a str,
    category: &'a str,
    words: &'a str,
    score: &'a str,
    title_norm: &'a str,
    author_norm: &'a str,
    title_terms: &'a str,
    author_terms: &'a str,
    channel_id: i64,
    channel_title: &'a str,
    seen_at: i64,
    metadata_at: i64,
    channel_at: i64,
}

struct SourceSnapshot {
    root_id: String,
    address: String,
    revision: i64,
    enabled: bool,
    issue: Option<String>,
    profile_revision: Option<i64>,
    private_flag: Option<bool>,
    features: Option<String>,
    raw_json: String,
}

struct EligibleSource {
    id: String,
    category: String,
}

impl SourceSnapshot {
    fn from_row(row: &SqliteRow) -> Self {
        Self {
            root_id: row.get("root_id"),
            address: row.get("address"),
            revision: row.get("revision"),
            enabled: row.get("enabled"),
            issue: row.get("issue"),
            profile_revision: row.get("profile_revision"),
            private_flag: row.get("private_flag"),
            features: row.get("features"),
            raw_json: row.get("raw_json"),
        }
    }

    fn eligible(&self, requested_revision: i64) -> bool {
        self.indexable() && self.revision == requested_revision
    }

    fn indexable(&self) -> bool {
        let capabilities_public = self
            .features
            .as_deref()
            .and_then(|raw| serde_json::from_str::<Capabilities>(raw).ok())
            .is_some_and(|capabilities| !capabilities.private);
        let raw_public = serde_json::from_str::<Value>(&self.raw_json)
            .ok()
            .is_some_and(|raw| raw_index_allowed(&raw));
        self.enabled
            && self.issue.is_none()
            && self.profile_revision == Some(self.revision)
            && self.private_flag == Some(false)
            && capabilities_public
            && raw_public
            && self.public_base().is_some()
    }

    fn public_base(&self) -> Option<Url> {
        let base = Url::parse(&self.address).ok()?;
        if base.scheme() != "https"
            || base.port().is_some()
            || !base.username().is_empty()
            || base.password().is_some()
            || !base.domain().is_some_and(public_domain)
        {
            return None;
        }
        Some(base)
    }
}

fn bad(message: impl Into<String>) -> CoreError {
    CoreError::bad_request(message)
}

fn clean(value: &str, max: usize) -> String {
    value
        .chars()
        .filter(|c| !c.is_control())
        .take(max)
        .collect::<String>()
        .trim()
        .to_owned()
}

fn raw_index_allowed(raw: &Value) -> bool {
    let meridian = &raw["meridian"];
    !(meridian.get("private").and_then(Value::as_bool) == Some(true)
        || meridian.get("aggregate").and_then(Value::as_bool) == Some(false)
        || meridian.get("index").and_then(Value::as_bool) == Some(false)
        || meridian.get("catalogIndex").and_then(Value::as_bool) == Some(false)
        || meridian.get("catalog").and_then(Value::as_bool) == Some(false)
        || raw.get("enabledCookieJar").and_then(Value::as_bool) == Some(true))
}

fn public_domain(domain: &str) -> bool {
    let domain = domain.trim_end_matches('.');
    !domain.is_empty()
        && domain.contains('.')
        && !domain.ends_with(".local")
        && !domain.ends_with(".localhost")
        && !domain.ends_with(".internal")
        && domain.parse::<IpAddr>().is_err()
}

fn safe_url(base: &Url, raw: &str) -> Option<String> {
    let raw = raw.trim();
    if raw.is_empty()
        || raw.len() > 4096
        || raw.chars().any(|c| c.is_control() || c.is_whitespace())
        || raw.contains('?')
        || raw.contains('#')
    {
        return None;
    }
    let url = Url::parse(raw).ok()?;
    if url.scheme() != "https"
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || !url.domain().is_some_and(public_domain)
    {
        return None;
    }
    if base.scheme() != "https"
        || base.port().is_some()
        || !base.username().is_empty()
        || base.password().is_some()
        || !base.domain().is_some_and(public_domain)
        || url.origin() != base.origin()
    {
        return None;
    }
    let canonical = url.to_string();
    if canonical.len() > 4096 || canonical.contains('?') || canonical.contains('#') {
        return None;
    }
    Some(canonical)
}

fn category_matches(category: &str, wanted: &str) -> bool {
    category
        .split([',', '，', ';', '；', '\n', '\r'])
        .any(|part| part.trim() == wanted)
}

fn prepare_sections(base: &Url, feed: &Feed) -> Vec<CatalogSection> {
    let mut sections = Vec::new();
    for section in &feed.sections {
        if section.issue.is_some() {
            continue;
        }
        let channel = &section.channel;
        if channel.id >= MAX_CHANNELS as usize {
            continue;
        }
        let channel_title = {
            let title = clean(&channel.title, 44);
            if title.is_empty() {
                "未命名".into()
            } else {
                title
            }
        };
        let kind = match channel.kind.as_str() {
            "pick" | "rank" | "new" | "update" | "category" => channel.kind.clone(),
            _ => "pick".into(),
        };
        let external = channel
            .external
            .as_deref()
            .and_then(|value| safe_url(base, value));
        let mut seen = HashSet::new();
        let mut books = Vec::new();
        for entry in section.books.iter().take(MAX_ITEMS) {
            let Some(url) = safe_url(base, &entry.url) else {
                continue;
            };
            let title = clean(&entry.title, 200);
            if title.is_empty() || !seen.insert(url.clone()) {
                continue;
            }
            let author = clean(&entry.author, 100);
            let title_norm = normalize_title(&title);
            let author_norm = normalize_author(&author);
            let title_terms = encode_terms(&title_norm);
            let author_terms = encode_terms(&author_norm);
            books.push(CatalogBook {
                url,
                title,
                author,
                latest: clean(&entry.latest, 160),
                category: clean(&entry.category, 48),
                words: clean(&entry.words, 36),
                score: clean(&entry.score, 16),
                title_norm,
                author_norm,
                title_terms,
                author_terms,
            });
        }
        if books.is_empty() {
            continue;
        }
        sections.push(CatalogSection {
            channel_id: channel.id as i64,
            channel_title,
            kind,
            paged: channel.paged,
            external,
            books,
        });
    }
    sections
}

fn optional_filter(value: Option<String>, message: &str) -> Result<Option<String>> {
    match value {
        None => Ok(None),
        Some(raw) => {
            let value = raw.trim();
            if value.is_empty()
                || value.chars().count() > 128
                || value.chars().any(char::is_control)
            {
                Err(bad(message))
            } else {
                Ok(Some(value.to_owned()))
            }
        }
    }
}

fn parse_query(query: CatalogQuery) -> Result<ParsedQuery> {
    let q = query.q.trim();
    let chars = q.chars().count();
    if !(1..=128).contains(&chars) || q.chars().any(|c| c.is_control() && !c.is_whitespace()) {
        return Err(bad("搜索词需为 1 到 128 个字符，不含控制字符"));
    }
    let (q_title, q_author) = normalize_query(q);
    if q_title.is_empty() && q_author.is_empty() {
        return Err(bad("搜索词不能为空"));
    }
    let mode = query.mode.unwrap_or_default();
    let offset = query.offset.unwrap_or(0);
    let limit = query.limit.unwrap_or(30);
    if !(1..=60).contains(&limit) {
        return Err(bad("每页数量需在 1 到 60 之间"));
    }
    let source_id = optional_filter(query.source_id, "书源筛选参数不正确")?;
    let group = optional_filter(query.group, "分组筛选参数不正确")?;
    let title_tokens = if mode != CatalogMode::Author && !q_title.is_empty() {
        query_tokens(&q_title)
    } else {
        Vec::new()
    };
    let author_tokens = if mode != CatalogMode::Title && !q_author.is_empty() {
        query_tokens(&q_author)
    } else {
        Vec::new()
    };
    let fts = fts_match(mode, &title_tokens, &author_tokens);
    Ok(ParsedQuery {
        q_title,
        q_author,
        fts,
        mode,
        source_id,
        group,
        offset,
        limit,
    })
}

async fn cleanup_fts(tx: &mut SqliteConnection, root: &str) -> Result<()> {
    sqlx::query("DELETE FROM book_catalog_fts WHERE root_id=? AND rowid IN (SELECT f.rowid FROM book_catalog_fts f WHERE f.root_id=? AND NOT EXISTS (SELECT 1 FROM book_catalog_entries e WHERE e.id=f.rowid))")
        .bind(root)
        .bind(root)
        .execute(&mut *tx)
        .await?;
    Ok(())
}

async fn clear_source_rows(tx: &mut SqliteConnection, root: &str, source: &str) -> Result<()> {
    sqlx::query("DELETE FROM book_channel_entries WHERE root_id=? AND source_id=?")
        .bind(root)
        .bind(source)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM book_catalog_entries WHERE root_id=? AND source_id=?")
        .bind(root)
        .bind(source)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM book_source_channels WHERE root_id=? AND source_id=?")
        .bind(root)
        .bind(source)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM book_crawl_state WHERE root_id=? AND source_id=?")
        .bind(root)
        .bind(source)
        .execute(&mut *tx)
        .await?;
    Ok(())
}

async fn delete_other_revisions(
    tx: &mut SqliteConnection,
    root: &str,
    source: &str,
    current: i64,
) -> Result<()> {
    sqlx::query("DELETE FROM book_channel_entries WHERE root_id=? AND source_id=? AND url IN (SELECT url FROM book_catalog_entries WHERE root_id=? AND source_id=? AND revision<>?)")
        .bind(root)
        .bind(source)
        .bind(root)
        .bind(source)
        .bind(current)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM book_catalog_entries WHERE root_id=? AND source_id=? AND revision<>?")
        .bind(root)
        .bind(source)
        .bind(current)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM book_source_channels WHERE root_id=? AND source_id=? AND revision<>?")
        .bind(root)
        .bind(source)
        .bind(current)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM book_crawl_state WHERE root_id=? AND source_id=? AND revision<>?")
        .bind(root)
        .bind(source)
        .bind(current)
        .execute(&mut *tx)
        .await?;
    Ok(())
}

async fn load_snapshot<'e, E>(
    executor: E,
    id: &str,
) -> std::result::Result<Option<SourceSnapshot>, sqlx::Error>
where
    E: sqlx::Executor<'e, Database = Sqlite>,
{
    let row = sqlx::query(SOURCE_SNAPSHOT_SQL)
        .bind(id)
        .fetch_optional(executor)
        .await?;
    Ok(row.as_ref().map(SourceSnapshot::from_row))
}

async fn eligible_sources(pool: &SqlitePool) -> Result<Vec<EligibleSource>> {
    let sql = format!(
        "SELECT s.id,s.category FROM (SELECT DISTINCT source_id,revision FROM book_source_channels WHERE root_id=(SELECT id FROM active_root)) c CROSS JOIN book_sources s ON s.id=c.source_id AND s.revision=c.revision CROSS JOIN book_source_profiles p ON p.source_id=s.id WHERE s.root_id=(SELECT id FROM active_root) AND {PUBLIC_SOURCE_SQL}"
    );
    let rows = sqlx::query(&sql).fetch_all(pool).await?;
    Ok(rows
        .into_iter()
        .map(|row| EligibleSource {
            id: row.get("id"),
            category: row.get("category"),
        })
        .collect())
}

async fn upsert_rows(
    tx: &mut SqliteConnection,
    root: &str,
    source: &str,
    revision: i64,
    rows: &[CatalogRow<'_>],
    include_terms: bool,
) -> Result<()> {
    let conflict = if include_terms {
        " ON CONFLICT(root_id,source_id,url) DO UPDATE SET revision=excluded.revision,title=excluded.title,author=excluded.author,latest=excluded.latest,category=excluded.category,words=excluded.words,score=excluded.score,title_norm=excluded.title_norm,author_norm=excluded.author_norm,title_terms=excluded.title_terms,author_terms=excluded.author_terms,channel_id=excluded.channel_id,channel_title=excluded.channel_title,seen_at=excluded.seen_at,metadata_at=excluded.metadata_at,channel_at=excluded.channel_at"
    } else {
        " ON CONFLICT(root_id,source_id,url) DO UPDATE SET revision=excluded.revision,title=excluded.title,author=excluded.author,latest=excluded.latest,category=excluded.category,words=excluded.words,score=excluded.score,title_norm=excluded.title_norm,author_norm=excluded.author_norm,channel_id=excluded.channel_id,channel_title=excluded.channel_title,seen_at=excluded.seen_at,metadata_at=excluded.metadata_at,channel_at=excluded.channel_at"
    };
    for chunk in rows.chunks(32) {
        let mut query = QueryBuilder::<Sqlite>::new(
            "INSERT INTO book_catalog_entries(root_id,source_id,revision,url,title,author,latest,category,words,score,title_norm,author_norm,title_terms,author_terms,channel_id,channel_title,seen_at,metadata_at,channel_at) ",
        );
        query.push_values(chunk.iter(), |mut row, entry| {
            row.push_bind(root)
                .push_bind(source)
                .push_bind(revision)
                .push_bind(entry.url)
                .push_bind(entry.title)
                .push_bind(entry.author)
                .push_bind(entry.latest)
                .push_bind(entry.category)
                .push_bind(entry.words)
                .push_bind(entry.score)
                .push_bind(entry.title_norm)
                .push_bind(entry.author_norm)
                .push_bind(entry.title_terms)
                .push_bind(entry.author_terms)
                .push_bind(entry.channel_id)
                .push_bind(entry.channel_title)
                .push_bind(entry.seen_at)
                .push_bind(entry.metadata_at)
                .push_bind(entry.channel_at);
        });
        query.push(conflict);
        query.build().execute(&mut *tx).await?;
    }
    Ok(())
}

async fn upsert_merged_entries(
    tx: &mut SqliteConnection,
    root: &str,
    source: &str,
    revision: i64,
    fetched_at: i64,
    merged: &[MergedBook<'_>],
) -> Result<()> {
    if merged.is_empty() {
        return Ok(());
    }
    let urls = merged.iter().map(|book| book.url).collect::<Vec<_>>();
    let mut existing = HashMap::new();
    for chunk in urls.chunks(400) {
        let mut query = QueryBuilder::<Sqlite>::new(
            "SELECT revision,url,title,author,latest,category,words,score,title_norm,author_norm,title_terms,author_terms,channel_id,channel_title,seen_at,metadata_at,channel_at FROM book_catalog_entries WHERE root_id=",
        );
        query
            .push_bind(root)
            .push(" AND source_id=")
            .push_bind(source);
        query.push(" AND url IN (");
        {
            let mut separated = query.separated(",");
            for url in chunk {
                separated.push_bind(*url);
            }
        }
        query.push(")");
        let rows = query.build().fetch_all(&mut *tx).await?;
        for row in rows {
            let url: String = row.get("url");
            existing.insert(
                url,
                OldEntry {
                    revision: row.get("revision"),
                    title: row.get("title"),
                    author: row.get("author"),
                    latest: row.get("latest"),
                    category: row.get("category"),
                    words: row.get("words"),
                    score: row.get("score"),
                    title_norm: row.get("title_norm"),
                    author_norm: row.get("author_norm"),
                    title_terms: row.get("title_terms"),
                    author_terms: row.get("author_terms"),
                    channel_id: row.get("channel_id"),
                    channel_title: row.get("channel_title"),
                    seen_at: row.get("seen_at"),
                    metadata_at: row.get("metadata_at"),
                    channel_at: row.get("channel_at"),
                },
            );
        }
    }
    let mut with_terms = Vec::new();
    let mut without_terms = Vec::new();
    for book in merged {
        let Some(old) = existing.get(book.url) else {
            with_terms.push(CatalogRow {
                url: book.url,
                title: book.title,
                author: book.author,
                latest: book.latest,
                category: book.category,
                words: book.words,
                score: book.score,
                title_norm: book.title_norm,
                author_norm: book.author_norm,
                title_terms: book.title_terms,
                author_terms: book.author_terms,
                channel_id: book.channel_id,
                channel_title: book.channel_title,
                seen_at: fetched_at,
                metadata_at: fetched_at,
                channel_at: fetched_at,
            });
            continue;
        };
        let old_meta = MetaRef {
            title: &old.title,
            author: &old.author,
            latest: &old.latest,
            category: &old.category,
            words: &old.words,
            score: &old.score,
            title_norm: &old.title_norm,
            author_norm: &old.author_norm,
            title_terms: &old.title_terms,
            author_terms: &old.author_terms,
            channel_id: old.channel_id,
        };
        let new_meta = MetaRef {
            title: book.title,
            author: book.author,
            latest: book.latest,
            category: book.category,
            words: book.words,
            score: book.score,
            title_norm: book.title_norm,
            author_norm: book.author_norm,
            title_terms: book.title_terms,
            author_terms: book.author_terms,
            channel_id: book.channel_id,
        };
        let merged = merge_metadata(&old_meta, &new_meta, fetched_at, old.metadata_at);
        let channel = choose_channel(
            old.channel_id,
            old.channel_at,
            &old.channel_title,
            book.channel_id,
            book.channel_title,
            fetched_at,
        );
        let seen_at = old.seen_at.max(fetched_at);
        let changed = old.revision != revision
            || merged.title != old.title
            || merged.author != old.author
            || merged.latest != old.latest
            || merged.category != old.category
            || merged.words != old.words
            || merged.score != old.score
            || merged.title_norm != old.title_norm
            || merged.author_norm != old.author_norm
            || merged.title_terms != old.title_terms
            || merged.author_terms != old.author_terms
            || channel.id != old.channel_id
            || channel.title != old.channel_title
            || seen_at != old.seen_at
            || merged.metadata_at != old.metadata_at
            || channel.at != old.channel_at;
        if !changed {
            continue;
        }
        let terms_changed =
            merged.title_terms != old.title_terms || merged.author_terms != old.author_terms;
        let row = CatalogRow {
            url: book.url,
            title: merged.title,
            author: merged.author,
            latest: merged.latest,
            category: merged.category,
            words: merged.words,
            score: merged.score,
            title_norm: merged.title_norm,
            author_norm: merged.author_norm,
            title_terms: merged.title_terms,
            author_terms: merged.author_terms,
            channel_id: channel.id,
            channel_title: channel.title,
            seen_at,
            metadata_at: merged.metadata_at,
            channel_at: channel.at,
        };
        if terms_changed {
            with_terms.push(row);
        } else {
            without_terms.push(row);
        }
    }
    upsert_rows(tx, root, source, revision, &with_terms, true).await?;
    upsert_rows(tx, root, source, revision, &without_terms, false).await?;
    Ok(())
}

struct FeedUpdate<'a> {
    root: &'a str,
    source: &'a str,
    revision: i64,
    fetched_at: i64,
    feed_key: usize,
    page: u32,
}

async fn write_prepared_feed(
    tx: &mut SqliteConnection,
    update: FeedUpdate<'_>,
    previous: Option<i64>,
    sections: &[CatalogSection],
    merged: &[MergedBook<'_>],
) -> Result<()> {
    let FeedUpdate {
        root,
        source,
        revision,
        fetched_at,
        feed_key,
        page,
    } = update;
    if merged.is_empty() {
        return Err(bad("无可收录的公开书目"));
    }
    if previous != Some(fetched_at) {
        sqlx::query("INSERT INTO book_crawl_state(root_id,source_id,feed_key,page,revision,fetched_at,updated_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(root_id,source_id,feed_key,page) DO UPDATE SET revision=excluded.revision,fetched_at=excluded.fetched_at,updated_at=excluded.updated_at WHERE excluded.fetched_at>book_crawl_state.fetched_at")
            .bind(root)
            .bind(source)
            .bind(feed_key as i64)
            .bind(page as i64)
            .bind(revision)
            .bind(fetched_at)
            .bind(now_ms())
            .execute(&mut *tx)
            .await?;
    }
    for section in sections {
        sqlx::query("INSERT INTO book_source_channels(root_id,source_id,revision,channel_id,title,kind,paged,external,feed_key,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(root_id,source_id,channel_id) DO UPDATE SET revision=excluded.revision,title=excluded.title,kind=excluded.kind,paged=excluded.paged,external=excluded.external,feed_key=excluded.feed_key,updated_at=excluded.updated_at WHERE excluded.updated_at>=book_source_channels.updated_at")
            .bind(root)
            .bind(source)
            .bind(revision)
            .bind(section.channel_id)
            .bind(&section.channel_title)
            .bind(&section.kind)
            .bind(section.paged)
            .bind(&section.external)
            .bind(feed_key as i64)
            .bind(fetched_at)
            .execute(&mut *tx)
            .await?;
    }
    upsert_merged_entries(tx, root, source, revision, fetched_at, merged).await?;
    for section in sections {
        replace_ranking(
            tx,
            root,
            source,
            section.channel_id,
            page,
            fetched_at,
            &section.books,
        )
        .await?;
    }
    prune_source(tx, root, source).await?;
    prune_root(tx, root).await?;
    Ok(())
}

async fn replace_ranking(
    tx: &mut SqliteConnection,
    root: &str,
    source: &str,
    channel_id: i64,
    page: u32,
    fetched_at: i64,
    books: &[CatalogBook],
) -> Result<()> {
    let existing: Vec<(i64, String, i64)> = sqlx::query_as(
        "SELECT position,url,seen_at FROM book_channel_entries WHERE root_id=? AND source_id=? AND channel_id=? AND page=? ORDER BY position",
    )
    .bind(root)
    .bind(source)
    .bind(channel_id)
    .bind(page as i64)
    .fetch_all(&mut *tx)
    .await?;
    if existing.iter().any(|(_, _, seen_at)| *seen_at > fetched_at) {
        return Ok(());
    }
    let same = existing.len() == books.len()
        && existing
            .iter()
            .enumerate()
            .all(|(index, (position, url, _))| {
                *position == index as i64 && url == &books[index].url
            });
    if same {
        return Ok(());
    }
    sqlx::query(
        "DELETE FROM book_channel_entries WHERE root_id=? AND source_id=? AND channel_id=? AND page=?",
    )
    .bind(root)
    .bind(source)
    .bind(channel_id)
    .bind(page as i64)
    .execute(&mut *tx)
    .await?;
    for (chunk_index, chunk) in books.chunks(64).enumerate() {
        let mut query = QueryBuilder::<Sqlite>::new(
            "INSERT INTO book_channel_entries(root_id,source_id,channel_id,page,position,url,seen_at) ",
        );
        query.push_values(chunk.iter().enumerate(), |mut row, (index, book)| {
            row.push_bind(root)
                .push_bind(source)
                .push_bind(channel_id)
                .push_bind(page as i64)
                .push_bind((chunk_index * 64 + index) as i64)
                .push_bind(book.url.as_str())
                .push_bind(fetched_at);
        });
        query.build().execute(&mut *tx).await?;
    }
    Ok(())
}

async fn prune_source(tx: &mut SqliteConnection, root: &str, source: &str) -> Result<()> {
    sqlx::query("DELETE FROM book_channel_entries WHERE root_id=? AND source_id=? AND url IN (SELECT url FROM book_catalog_entries WHERE root_id=? AND source_id=? ORDER BY seen_at DESC,id DESC LIMIT -1 OFFSET ?)")
        .bind(root)
        .bind(source)
        .bind(root)
        .bind(source)
        .bind(MAX_BOOKS_SOURCE)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM book_catalog_entries WHERE id IN (SELECT id FROM book_catalog_entries WHERE root_id=? AND source_id=? ORDER BY seen_at DESC,id DESC LIMIT -1 OFFSET ?)")
        .bind(root)
        .bind(source)
        .bind(MAX_BOOKS_SOURCE)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM book_channel_entries WHERE (root_id,source_id,channel_id,page,position) IN (SELECT root_id,source_id,channel_id,page,position FROM book_channel_entries WHERE root_id=? AND source_id=? ORDER BY seen_at DESC,channel_id DESC,page DESC,position DESC LIMIT -1 OFFSET ?)")
        .bind(root)
        .bind(source)
        .bind(MAX_ASSOCIATIONS_SOURCE)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM book_crawl_state WHERE (root_id,source_id,feed_key,page) IN (SELECT root_id,source_id,feed_key,page FROM book_crawl_state WHERE root_id=? AND source_id=? ORDER BY fetched_at DESC,feed_key DESC,page DESC LIMIT -1 OFFSET ?)")
        .bind(root)
        .bind(source)
        .bind(MAX_STATES_SOURCE)
        .execute(&mut *tx)
        .await?;
    Ok(())
}

async fn prune_root(tx: &mut SqliteConnection, root: &str) -> Result<()> {
    sqlx::query("DELETE FROM book_channel_entries WHERE (root_id,source_id,url) IN (SELECT root_id,source_id,url FROM book_catalog_entries WHERE root_id=? ORDER BY seen_at DESC,id DESC LIMIT -1 OFFSET ?)")
        .bind(root)
        .bind(MAX_BOOKS_ROOT)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM book_catalog_entries WHERE id IN (SELECT id FROM book_catalog_entries WHERE root_id=? ORDER BY seen_at DESC,id DESC LIMIT -1 OFFSET ?)")
        .bind(root)
        .bind(MAX_BOOKS_ROOT)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM book_channel_entries WHERE (root_id,source_id,channel_id,page,position) IN (SELECT root_id,source_id,channel_id,page,position FROM book_channel_entries WHERE root_id=? ORDER BY seen_at DESC,channel_id DESC,page DESC,position DESC LIMIT -1 OFFSET ?)")
        .bind(root)
        .bind(MAX_ASSOCIATIONS_ROOT)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM book_crawl_state WHERE (root_id,source_id,feed_key,page) IN (SELECT root_id,source_id,feed_key,page FROM book_crawl_state WHERE root_id=? ORDER BY fetched_at DESC,feed_key DESC,page DESC LIMIT -1 OFFSET ?)")
        .bind(root)
        .bind(MAX_STATES_ROOT)
        .execute(&mut *tx)
        .await?;
    Ok(())
}

impl AppService {
    pub(crate) async fn record_catalog_feed(
        &self,
        id: &str,
        revision: i64,
        feed_key: usize,
        page: u32,
        fetched_at: i64,
        feed: &Feed,
    ) -> Result<()> {
        let id = id.trim();
        if id.is_empty() || id.chars().count() > 128 || id.chars().any(char::is_control) {
            return Err(bad("书源参数不正确"));
        }
        if revision <= 0
            || feed_key > MAX_FEED_KEY
            || !(1..=MAX_PAGE).contains(&page)
            || fetched_at < 0
        {
            return Err(bad("书目索引参数不正确"));
        }
        if feed.sections.len() > MAX_SECTIONS {
            return Err(bad("栏目数量超出限制"));
        }
        let initial = load_snapshot(self.pool(), id).await?;
        let prepared_address = initial.as_ref().map(|snapshot| snapshot.address.as_str());
        let prepared_sections = initial.as_ref().and_then(|snapshot| {
            if !snapshot.eligible(revision) {
                return None;
            }
            let base = snapshot.public_base()?;
            Some(prepare_sections(&base, feed))
        });
        let prepared_merged = prepared_sections
            .as_ref()
            .map(|sections| merge_sections(sections));
        let mut tx = self.pool().begin_with("BEGIN IMMEDIATE").await?;
        let root: String = sqlx::query_scalar("SELECT id FROM active_root")
            .fetch_one(&mut *tx)
            .await?;
        let Some(snapshot) = load_snapshot(&mut *tx, id).await? else {
            clear_source_rows(&mut tx, &root, id).await?;
            tx.commit().await?;
            return Err(absent());
        };
        let root_id = snapshot.root_id.clone();
        if !snapshot.eligible(revision) {
            if snapshot.indexable() && snapshot.revision != revision {
                delete_other_revisions(&mut tx, &root_id, id, snapshot.revision).await?;
            } else {
                clear_source_rows(&mut tx, &root_id, id).await?;
            }
            tx.commit().await?;
            return Err(CoreError::conflict(if snapshot.revision == revision {
                "书源当前不可用于书目索引"
            } else {
                "书源已更新或已停用，旧响应未写入"
            }));
        }
        let cleared_at: Option<i64> = sqlx::query_scalar(
            "SELECT cleared_at FROM book_catalog_clear_watermark WHERE root_id=? AND source_id=?",
        )
        .bind(&root_id)
        .bind(id)
        .fetch_optional(&mut *tx)
        .await?;
        if cleared_at.is_some_and(|at| fetched_at <= at) {
            tx.commit().await?;
            return Err(CoreError::conflict(
                "书目索引已清理，忽略清理前发出的旧响应",
            ));
        }
        let previous: Option<i64> = sqlx::query_scalar(
            "SELECT fetched_at FROM book_crawl_state WHERE root_id=? AND source_id=? AND feed_key=? AND page=?",
        )
        .bind(&root_id)
        .bind(id)
        .bind(feed_key as i64)
        .bind(page as i64)
        .fetch_optional(&mut *tx)
        .await?;
        if previous.is_some_and(|at| at > fetched_at) {
            tx.commit().await?;
            return Err(CoreError::conflict("页面响应已过期，忽略旧书目数据"));
        }
        let (sections, merged) = prepared_sections
            .as_ref()
            .zip(prepared_merged.as_ref())
            .filter(|_| prepared_address == Some(snapshot.address.as_str()))
            .ok_or_else(|| CoreError::conflict("书源已变化，请刷新后重试"))?;
        let update = FeedUpdate {
            root: &root_id,
            source: id,
            revision,
            fetched_at,
            feed_key,
            page,
        };
        write_prepared_feed(&mut tx, update, previous, sections, merged).await?;
        tx.commit().await?;
        Ok(())
    }

    pub async fn search_book_catalog(&self, query: CatalogQuery) -> Result<CatalogPage> {
        self.ensure_source_profiles().await?;
        let parsed = parse_query(query)?;
        if parsed.fts.is_empty() {
            return Ok(CatalogPage {
                items: Vec::new(),
                has_more: false,
            });
        }
        let eligible = eligible_sources(self.pool()).await?;
        let allowed = eligible
            .iter()
            .filter(|source| {
                parsed
                    .source_id
                    .as_deref()
                    .is_none_or(|wanted| wanted == source.id.as_str())
                    && parsed
                        .group
                        .as_deref()
                        .is_none_or(|group| category_matches(&source.category, group))
            })
            .map(|source| source.id.as_str())
            .collect::<Vec<_>>();
        if allowed.is_empty() {
            return Ok(CatalogPage {
                items: Vec::new(),
                has_more: false,
            });
        }
        let allowed_json = serde_json::to_string(&allowed)?;
        let mut query = QueryBuilder::<Sqlite>::new(
            "SELECT e.source_id,e.revision,e.url,e.title,e.author,e.latest,e.category,e.words,e.score,e.channel_id,e.channel_title,e.seen_at FROM book_catalog_fts CROSS JOIN book_catalog_entries e ON e.id=book_catalog_fts.rowid CROSS JOIN book_sources s ON s.id=e.source_id AND s.root_id=e.root_id AND s.revision=e.revision AND s.enabled=1 AND s.issue IS NULL CROSS JOIN book_source_profiles p ON p.source_id=s.id AND p.revision=s.revision WHERE book_catalog_fts MATCH ",
        );
        query.push_bind(parsed.fts.as_str());
        query.push(" AND e.root_id=(SELECT id FROM active_root) AND e.source_id IN (SELECT value FROM json_each(");
        query.push_bind(allowed_json);
        query.push("))");
        match parsed.mode {
            CatalogMode::Title => {
                query
                    .push(" AND e.title_norm=")
                    .push_bind(parsed.q_title.as_str());
            }
            CatalogMode::Author => {
                query
                    .push(" AND instr(e.author_norm,")
                    .push_bind(parsed.q_author.as_str())
                    .push(")>0");
            }
            CatalogMode::All => {
                if !parsed.q_title.is_empty() && !parsed.q_author.is_empty() {
                    query
                        .push(" AND (instr(e.title_norm,")
                        .push_bind(parsed.q_title.as_str())
                        .push(")>0 OR instr(e.author_norm,")
                        .push_bind(parsed.q_author.as_str())
                        .push(")>0)");
                } else if !parsed.q_title.is_empty() {
                    query
                        .push(" AND instr(e.title_norm,")
                        .push_bind(parsed.q_title.as_str())
                        .push(")>0");
                } else {
                    query
                        .push(" AND instr(e.author_norm,")
                        .push_bind(parsed.q_author.as_str())
                        .push(")>0");
                }
            }
        }
        query.push(" ORDER BY CASE");
        if !parsed.q_title.is_empty() {
            query
                .push(" WHEN e.title_norm=")
                .push_bind(parsed.q_title.as_str())
                .push(" THEN 5 WHEN instr(e.title_norm,")
                .push_bind(parsed.q_title.as_str())
                .push(")=1 THEN 4 WHEN instr(e.title_norm,")
                .push_bind(parsed.q_title.as_str())
                .push(")>0 THEN 3");
        }
        if !parsed.q_author.is_empty() {
            query
                .push(" WHEN e.author_norm=")
                .push_bind(parsed.q_author.as_str())
                .push(" THEN 2 WHEN instr(e.author_norm,")
                .push_bind(parsed.q_author.as_str())
                .push(")>0 THEN 1");
        }
        query.push(" ELSE 0 END DESC,p.priority DESC,e.seen_at DESC,e.title_norm ASC,e.source_id ASC,e.url ASC,e.id ASC LIMIT ");
        query
            .push_bind(parsed.limit as i64 + 1)
            .push(" OFFSET ")
            .push_bind(parsed.offset as i64);
        let rows = query.build().fetch_all(self.pool()).await?;
        let has_more = rows.len() > parsed.limit as usize;
        let items = rows
            .into_iter()
            .take(parsed.limit as usize)
            .map(|row| CatalogItem {
                source_id: row.get("source_id"),
                revision: row.get("revision"),
                hit: Entry {
                    start_url: None,
                    title: row.get("title"),
                    author: row.get("author"),
                    intro: String::new(),
                    latest: row.get("latest"),
                    cover: String::new(),
                    category: row.get("category"),
                    words: row.get("words"),
                    score: row.get("score"),
                    url: row.get("url"),
                },
                seen_at: row.get("seen_at"),
                channel_id: row.get("channel_id"),
                channel_title: row.get("channel_title"),
            })
            .collect();
        Ok(CatalogPage { items, has_more })
    }

    pub async fn book_catalog_status(&self) -> Result<CatalogStatus> {
        self.ensure_source_profiles().await?;
        let eligible = eligible_sources(self.pool()).await?;
        if eligible.is_empty() {
            return Ok(CatalogStatus {
                sources: Vec::new(),
            });
        }
        let ids = eligible
            .iter()
            .map(|source| source.id.as_str())
            .collect::<Vec<_>>();
        let ids_json = serde_json::to_string(&ids)?;
        let rows = sqlx::query(
            "SELECT s.id AS source_id,s.revision AS revision,count(e.id) AS books,(SELECT count(*) FROM book_source_channels c WHERE c.root_id=s.root_id AND c.source_id=s.id AND c.revision=s.revision) AS channels,max(e.seen_at) AS updated_at FROM book_catalog_entries e JOIN book_sources s ON s.id=e.source_id AND s.root_id=e.root_id AND s.revision=e.revision AND s.enabled=1 AND s.issue IS NULL JOIN book_source_profiles p ON p.source_id=s.id AND p.revision=s.revision WHERE e.root_id=(SELECT id FROM active_root) AND e.source_id IN (SELECT value FROM json_each(?)) GROUP BY s.id,s.revision,s.root_id,p.priority,s.name ORDER BY p.priority DESC,s.name,s.id",
        )
        .bind(ids_json)
        .fetch_all(self.pool())
        .await?;
        let sources = rows
            .into_iter()
            .map(|row| CatalogSourceStatus {
                source_id: row.get("source_id"),
                revision: row.get("revision"),
                books: row.get("books"),
                channels: row.get("channels"),
                updated_at: row.get("updated_at"),
            })
            .collect();
        Ok(CatalogStatus { sources })
    }

    pub async fn clear_book_catalog(&self, source_id: Option<&str>) -> Result<u64> {
        let source = match source_id {
            None => None,
            Some(raw) => {
                let value = raw.trim();
                if value.is_empty()
                    || value.chars().count() > 128
                    || value.chars().any(char::is_control)
                {
                    return Err(bad("书源参数不正确"));
                }
                Some(value.to_owned())
            }
        };
        let mut tx = self.pool().begin_with("BEGIN IMMEDIATE").await?;
        let root: String = sqlx::query_scalar("SELECT id FROM active_root")
            .fetch_one(&mut *tx)
            .await?;
        let cleared_at = now_ms();
        let removed = if let Some(source) = source.as_deref() {
            sqlx::query("DELETE FROM book_channel_entries WHERE root_id=? AND source_id=?")
                .bind(&root)
                .bind(source)
                .execute(&mut *tx)
                .await?;
            let removed =
                sqlx::query("DELETE FROM book_catalog_entries WHERE root_id=? AND source_id=?")
                    .bind(&root)
                    .bind(source)
                    .execute(&mut *tx)
                    .await?
                    .rows_affected();
            sqlx::query("DELETE FROM book_source_channels WHERE root_id=? AND source_id=?")
                .bind(&root)
                .bind(source)
                .execute(&mut *tx)
                .await?;
            sqlx::query("DELETE FROM book_crawl_state WHERE root_id=? AND source_id=?")
                .bind(&root)
                .bind(source)
                .execute(&mut *tx)
                .await?;
            sqlx::query("INSERT INTO book_catalog_clear_watermark(root_id,source_id,cleared_at) SELECT root_id,id,? FROM book_sources WHERE root_id=? AND id=? ON CONFLICT(root_id,source_id) DO UPDATE SET cleared_at=max(book_catalog_clear_watermark.cleared_at,excluded.cleared_at)")
                .bind(cleared_at)
                .bind(&root)
                .bind(source)
                .execute(&mut *tx)
                .await?;
            removed
        } else {
            sqlx::query("DELETE FROM book_channel_entries WHERE root_id=?")
                .bind(&root)
                .execute(&mut *tx)
                .await?;
            let removed = sqlx::query("DELETE FROM book_catalog_entries WHERE root_id=?")
                .bind(&root)
                .execute(&mut *tx)
                .await?
                .rows_affected();
            sqlx::query("DELETE FROM book_source_channels WHERE root_id=?")
                .bind(&root)
                .execute(&mut *tx)
                .await?;
            sqlx::query("DELETE FROM book_crawl_state WHERE root_id=?")
                .bind(&root)
                .execute(&mut *tx)
                .await?;
            sqlx::query("INSERT INTO book_catalog_clear_watermark(root_id,source_id,cleared_at) SELECT root_id,id,? FROM book_sources WHERE root_id=? ON CONFLICT(root_id,source_id) DO UPDATE SET cleared_at=max(book_catalog_clear_watermark.cleared_at,excluded.cleared_at)")
                .bind(cleared_at)
                .bind(&root)
                .execute(&mut *tx)
                .await?;
            sqlx::query("DELETE FROM book_catalog_clear_watermark WHERE root_id=? AND source_id NOT IN (SELECT id FROM book_sources WHERE root_id=?)")
                .bind(&root)
                .bind(&root)
                .execute(&mut *tx)
                .await?;
            removed
        };
        cleanup_fts(&mut tx, &root).await?;
        tx.commit().await?;
        Ok(removed)
    }
}

#[cfg(test)]
mod tests;
