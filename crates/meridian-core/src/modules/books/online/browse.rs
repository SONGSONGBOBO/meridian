//! Browse/search share bounded request coalescing and a revision-scoped cache.
//! The network and parser always run outside SQLite transactions.
use super::{absent, issue, Channel, Entry, Feed, Result};
use crate::{models::now_ms, AppService, CoreError};
use serde::{de::DeserializeOwned, Serialize};
use sha2::{Digest, Sha256};
use sqlx::Row;
use std::{
    collections::{HashMap, VecDeque},
    future::Future,
    hash::{DefaultHasher, Hash, Hasher},
    sync::{Arc, Weak},
    time::{Duration, Instant},
};
use tokio::sync::{Mutex, Semaphore};
use url::Url;

pub(super) fn stripe(key: &str, count: usize) -> usize {
    let mut h = DefaultHasher::new();
    key.hash(&mut h);
    h.finish() as usize % count
}
type Image = (&'static str, Vec<u8>);
struct Covers {
    grants: HashMap<String, (String, i64, String)>,
    keys: VecDeque<String>,
    images: VecDeque<(String, Image, Instant)>,
    size: usize,
}
impl Covers {
    fn grant(&mut self, source: &str, rev: i64, item: &mut Entry) {
        if item.cover.is_empty() {
            return;
        }
        // Query-bearing CDN links are ephemeral. A cached key is useful only
        // while this process still holds its matching grant.
        if !item.cover.starts_with("https://") {
            if !self
                .grants
                .get(&item.cover)
                .is_some_and(|(id, v, _)| id == source && *v == rev)
            {
                item.cover.clear();
            }
            return;
        }
        let address = std::mem::take(&mut item.cover);
        let key = hex::encode(Sha256::digest(format!("{source}\n{rev}\n{address}")));
        if !self.grants.contains_key(&key) {
            while self.keys.len() >= 4096 {
                if let Some(old) = self.keys.pop_front() {
                    self.grants.remove(&old);
                }
            }
            self.keys.push_back(key.clone());
            self.grants
                .insert(key.clone(), (source.into(), rev, address));
        }
        item.cover = key;
    }
    fn save(&mut self, key: &str, image: Image) {
        self.size += image.1.len();
        self.images
            .push_front((key.to_owned(), image, Instant::now()));
        while self.size > 12 * 1024 * 1024 || self.images.len() > 192 {
            if let Some((_, img, _)) = self.images.pop_back() {
                self.size -= img.1.len();
            }
        }
    }
}

pub(super) struct Browse {
    locks: Vec<Mutex<()>>,
    feed_locks: Mutex<HashMap<String, Weak<Mutex<()>>>>,
    cover_locks: Vec<Mutex<()>>,
    covers: Mutex<Covers>,
    images: Semaphore,
    pub(super) background: Semaphore,
}
impl Default for Browse {
    fn default() -> Self {
        Self {
            locks: (0..128).map(|_| Mutex::new(())).collect(),
            feed_locks: Mutex::new(HashMap::new()),
            cover_locks: (0..64).map(|_| Mutex::new(())).collect(),
            covers: Mutex::new(Covers {
                grants: HashMap::new(),
                keys: VecDeque::new(),
                images: VecDeque::new(),
                size: 0,
            }),
            images: Semaphore::new(2),
            background: Semaphore::new(4),
        }
    }
}
impl Browse {
    async fn feed_lock(
        &self,
        source: &str,
        revision: i64,
        feed_key: usize,
        page: u32,
    ) -> Arc<Mutex<()>> {
        let key = format!("{source}\n{revision}\n{feed_key}\n{page}");
        let mut locks = self.feed_locks.lock().await;
        if locks.len() >= 128 {
            locks.retain(|_, lock| lock.strong_count() > 0);
        }
        if let Some(lock) = locks.get(&key).and_then(Weak::upgrade) {
            return lock;
        }
        let lock = Arc::new(Mutex::new(()));
        locks.insert(key, Arc::downgrade(&lock));
        lock
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Health {
    pub action: String,
    pub checked_at: i64,
    pub elapsed_ms: i64,
    pub failures: i64,
    pub issue: Option<String>,
}
#[derive(Serialize)]
pub struct SourceMenu {
    pub channels: Vec<Channel>,
    pub revision: i64,
    pub health: Vec<Health>,
    pub catalog: CatalogMenu,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogMenu {
    pub indexable: bool,
    pub reason: Option<String>,
    pub groups: Vec<CatalogMenuGroup>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogMenuGroup {
    pub key: usize,
    pub channel: usize,
    pub channels: Vec<usize>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowseFeed {
    #[serde(flatten)]
    pub feed: Feed,
    pub fetched_at: i64,
    pub cached: bool,
    pub warning: Option<String>,
    pub catalog_updated: bool,
}

struct Query<'a> {
    id: &'a str,
    revision: i64,
    key: String,
    ttl: i64,
}

impl AppService {
    /// Apply at the API boundary even for callers that know a hidden source id.
    pub async fn check_book_source_access(&self, id: &str, local: bool) -> Result<()> {
        if local {
            return Ok(());
        }
        self.ensure_source_profiles().await?;
        let visible:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM book_sources s JOIN book_source_profiles p
            ON p.source_id=s.id AND p.revision=s.revision WHERE s.id=? AND s.enabled=1 AND p.private=0
            AND s.root_id=(SELECT id FROM active_root))").bind(id).fetch_one(self.pool()).await?;
        if !visible {
            return Err(absent());
        }
        Ok(())
    }

    pub async fn source_menu(&self, id: &str) -> Result<SourceMenu> {
        let (revision, engine) = self.engine(id).await?;
        let policy = engine.catalog_policy();
        let health = sqlx::query(
            "SELECT action,checked_at,elapsed_ms,failures,issue FROM book_source_health
            WHERE source_id=? ORDER BY action",
        )
        .bind(id)
        .map(|r: sqlx::sqlite::SqliteRow| Health {
            action: r.get("action"),
            checked_at: r.get("checked_at"),
            elapsed_ms: r.get("elapsed_ms"),
            failures: r.get("failures"),
            issue: r.get("issue"),
        })
        .fetch_all(self.pool())
        .await?;
        Ok(SourceMenu {
            channels: engine.channels(),
            revision,
            health,
            catalog: CatalogMenu {
                indexable: policy.indexable,
                reason: policy.reason,
                groups: policy
                    .groups
                    .into_iter()
                    .map(|group| CatalogMenuGroup {
                        key: group.key,
                        channel: group.channel,
                        channels: group.channels,
                    })
                    .collect(),
            },
        })
    }
    pub async fn prioritize_source(&self, id: &str, revision: i64, priority: i64) -> Result<()> {
        if !(-100..=100).contains(&priority) {
            return Err(issue("书源优先级应在 -100 到 100 之间"));
        }
        let updated=sqlx::query("UPDATE book_source_profiles SET priority=? WHERE source_id=? AND revision=?
            AND EXISTS(SELECT 1 FROM book_sources s WHERE s.id=source_id AND s.root_id=(SELECT id FROM active_root))")
            .bind(priority).bind(id).bind(revision).execute(self.pool()).await?;
        if updated.rows_affected() == 0 {
            return Err(absent());
        }
        self.publish("book-sources");
        Ok(())
    }
    pub(super) async fn source_health(
        &self,
        id: &str,
        rev: i64,
        action: &str,
        start: Instant,
        error: Option<&str>,
    ) {
        let result=sqlx::query("INSERT INTO book_source_health(source_id,action,checked_at,elapsed_ms,failures,issue)
            SELECT id,?,?,?,?,? FROM book_sources WHERE id=? AND revision=? AND enabled AND root_id=(SELECT id FROM active_root)
            ON CONFLICT(source_id,action) DO UPDATE SET checked_at=excluded.checked_at,elapsed_ms=excluded.elapsed_ms,
            failures=CASE WHEN excluded.issue IS NULL THEN 0 ELSE min(100,book_source_health.failures+1) END,issue=excluded.issue")
            .bind(action).bind(now_ms()).bind(start.elapsed().as_millis() as i64)
            .bind(i64::from(error.is_some())).bind(error.map(|s|s.chars().take(150).collect::<String>())).bind(id).bind(rev).execute(self.pool()).await;
        if let Err(e) = result {
            tracing::debug!(%e,"书源状态未写入");
        }
    }
    async fn save_browse(&self, q: &Query<'_>, at: i64, payload: &str) -> Result<()> {
        if payload.len() > 512 * 1024 {
            return Ok(());
        }
        let mut tx = self.pool().begin_with("BEGIN IMMEDIATE").await?;
        sqlx::query("INSERT INTO book_browse_cache(source_id,revision,cache_key,fetched_at,expires_at,payload)
            SELECT id,revision,?,?,?,? FROM book_sources WHERE id=? AND revision=? AND enabled AND root_id=(SELECT id FROM active_root)
            ON CONFLICT(source_id,revision,cache_key) DO UPDATE SET fetched_at=excluded.fetched_at,expires_at=excluded.expires_at,payload=excluded.payload")
            .bind(&q.key).bind(at).bind(at+q.ttl).bind(payload).bind(q.id).bind(q.revision).execute(&mut *tx).await?;
        sqlx::query("DELETE FROM book_browse_cache WHERE (expires_at<? AND source_id IN (SELECT id FROM book_sources WHERE root_id=(SELECT id FROM active_root))) OR (source_id,revision,cache_key) IN
            (SELECT source_id,revision,cache_key FROM book_browse_cache WHERE source_id=? ORDER BY fetched_at DESC LIMIT -1 OFFSET 16)")
            .bind(at-86_400_000).bind(q.id).execute(&mut *tx).await?;
        sqlx::query("DELETE FROM book_browse_cache WHERE (source_id,revision,cache_key) IN
            (SELECT c.source_id,c.revision,c.cache_key FROM book_browse_cache c JOIN book_sources s ON s.id=c.source_id
            WHERE s.root_id=(SELECT id FROM active_root) ORDER BY c.fetched_at DESC LIMIT -1 OFFSET 96)").execute(&mut *tx).await?;
        tx.commit().await?;
        Ok(())
    }
    async fn browse_cached<T: Serialize + DeserializeOwned>(
        &self,
        q: Query<'_>,
        load: impl Future<Output = std::result::Result<T, String>>,
    ) -> Result<T> {
        let pool = &self.inner.book_sources.browse;
        let _guard = pool.locks[stripe(&format!("{}:{}", q.id, q.key), pool.locks.len())]
            .lock()
            .await;
        if q.ttl > 0 {
            let hit:Option<(i64,i64,String)>=sqlx::query_as("SELECT c.fetched_at,c.expires_at,c.payload FROM book_browse_cache c
                JOIN book_sources s ON s.id=c.source_id AND s.revision=c.revision WHERE c.source_id=? AND c.revision=?
                AND c.cache_key=? AND s.root_id=(SELECT id FROM active_root) AND s.enabled")
                .bind(q.id).bind(q.revision).bind(&q.key).fetch_optional(self.pool()).await?;
            if let Some((_, expires, raw)) = hit {
                if let Ok(data) = serde_json::from_str(&raw) {
                    if expires > now_ms() {
                        return Ok(data);
                    }
                }
            }
        }
        let started = Instant::now();
        let result = {
            let _slot = pool.background.acquire().await.map_err(|_| absent())?;
            tokio::time::timeout(Duration::from_secs(25), load)
                .await
                .unwrap_or_else(|_| Err("网站响应超时".into()))
        };
        self.source_health(
            q.id,
            q.revision,
            "search",
            started,
            result.as_ref().err().map(String::as_str),
        )
        .await;
        let live:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM book_sources WHERE id=? AND revision=? AND enabled AND root_id=(SELECT id FROM active_root))")
            .bind(q.id).bind(q.revision).fetch_one(self.pool()).await?;
        if !live {
            return Err(absent());
        }
        match result {
            Ok(data) => {
                let at = now_ms();
                if q.ttl > 0 {
                    let payload = serde_json::to_string(&data)?;
                    if let Err(e) = self.save_browse(&q, at, &payload).await {
                        tracing::debug!(%e,"推荐缓存未写入");
                    }
                }
                Ok(data)
            }
            Err(message) => Err(issue(message)),
        }
    }

    pub(super) async fn covers<'a>(
        &self,
        id: &str,
        rev: i64,
        entries: impl Iterator<Item = &'a mut Entry>,
    ) {
        let mut state = self.inner.book_sources.browse.covers.lock().await;
        for entry in entries {
            state.grant(id, rev, entry);
        }
    }
    pub async fn book_cover(&self, id: &str, key: &str) -> Result<Image> {
        if key.len() != 64 || !key.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(absent());
        }
        let browse = &self.inner.book_sources.browse;
        let _lock = browse.cover_locks[stripe(key, browse.cover_locks.len())]
            .lock()
            .await;
        let (rev, engine) = self.engine(id).await?;
        let address = {
            let cache = browse.covers.lock().await;
            let (source, version, url) = cache.grants.get(key).ok_or_else(absent)?;
            if source != id || *version != rev {
                return Err(absent());
            }
            if let Some((_, data, _)) = cache
                .images
                .iter()
                .find(|(k, _, at)| k == key && at.elapsed() < Duration::from_secs(1800))
            {
                return Ok(data.clone());
            }
            url.clone()
        };
        let _limit = browse.images.acquire().await.map_err(|_| absent())?;
        let _low = browse.background.acquire().await.map_err(|_| absent())?;
        let result = engine
            .cover_image(self.book_http()?, &address)
            .await
            .map_err(issue)?;
        browse.covers.lock().await.save(key, result.clone());
        Ok(result)
    }

    pub async fn browse_source(
        &self,
        id: &str,
        channel: usize,
        page: u32,
        revision: i64,
        refresh: bool,
    ) -> Result<BrowseFeed> {
        let service = self.clone();
        self.browse_feed_with(id, channel, page, revision, refresh, move |engine| {
            let service = service.clone();
            async move {
                let http = service
                    .book_http()
                    .map_err(|_| "网络服务未就绪".to_owned())?;
                engine.explore_page(http, channel, page).await
            }
        })
        .await
    }

    async fn browse_feed_with<F, Fut>(
        &self,
        id: &str,
        channel: usize,
        page: u32,
        revision: i64,
        refresh: bool,
        load: F,
    ) -> Result<BrowseFeed>
    where
        F: FnOnce(Arc<meridian_book_source::Definition>) -> Fut,
        Fut: Future<Output = std::result::Result<(Feed, Url), String>>,
    {
        // A clear also covers refreshes waiting for a feed lock or a network slot.
        let requested = now_ms();
        let (rev, engine) = self.engine(id).await?;
        if revision != rev {
            return Err(CoreError::conflict("书源已更新，请刷新后重试"));
        }
        let key = engine.feed_key(channel, page).map_err(issue)?;
        let ttl = if engine.public_cache() { 900_000 } else { 0 };
        let query = Query {
            id,
            revision,
            key: format!("feed:{key}:{page}"),
            ttl,
        };
        let lock = self
            .inner
            .book_sources
            .browse
            .feed_lock(id, revision, key, page)
            .await;
        let guard = lock.lock().await;

        let mut stale = None;
        if query.ttl > 0 {
            let hit: Option<(i64, i64, String)> =
                sqlx::query_as("SELECT c.fetched_at,c.expires_at,c.payload FROM book_browse_cache c
                JOIN book_sources s ON s.id=c.source_id AND s.revision=c.revision WHERE c.source_id=? AND c.revision=?
                AND c.cache_key=? AND s.root_id=(SELECT id FROM active_root) AND s.enabled")
                    .bind(id)
                    .bind(revision)
                    .bind(&query.key)
                    .fetch_optional(self.pool())
                    .await?;
            if let Some((at, expires, raw)) = hit {
                if let Ok(data) = serde_json::from_str::<Feed>(&raw) {
                    let usable = data
                        .sections
                        .iter()
                        .any(|section| !section.books.is_empty());
                    let now = now_ms();
                    if usable && expires > now && (!refresh || at >= requested) {
                        drop(guard);
                        return self
                            .return_cached_browse(id, revision, data, at, true, None)
                            .await;
                    }
                    if usable && at > now - 86_400_000 {
                        stale = Some((at, data));
                    }
                }
            }
        }

        let started = Instant::now();
        let result = {
            let _slot = self
                .inner
                .book_sources
                .browse
                .background
                .acquire()
                .await
                .map_err(|_| absent())?;
            tokio::time::timeout(Duration::from_secs(25), load(engine.clone()))
                .await
                .unwrap_or_else(|_| Err("网站响应超时".into()))
        };
        let result = match result {
            Ok((data, response_url)) => {
                if data.sections.iter().all(|section| section.books.is_empty()) {
                    let message = data
                        .sections
                        .iter()
                        .find_map(|section| section.issue.clone())
                        .unwrap_or_else(|| "栏目暂无内容".into());
                    Err(message)
                } else {
                    Ok((data, response_url))
                }
            }
            Err(error) => Err(error),
        };
        self.source_health(
            id,
            revision,
            "explore",
            started,
            result.as_ref().err().map(String::as_str),
        )
        .await;
        let live: bool =
            sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM book_sources WHERE id=? AND revision=? AND enabled AND root_id=(SELECT id FROM active_root))")
                .bind(id)
                .bind(revision)
                .fetch_one(self.pool())
                .await?;
        if !live {
            return Err(absent());
        }

        match result {
            Ok((mut data, response_url)) => {
                let at = now_ms();
                let reason = engine.catalog_feed_reason(key, page, Some(&response_url));
                let (catalog_updated, warning) = match reason {
                    Some(reason) => (
                        false,
                        refresh.then(|| format!("本地书目索引未写入：{reason}")),
                    ),
                    None => match self
                        .record_catalog_feed(id, revision, key, page, requested, &data)
                        .await
                    {
                        Ok(()) => (true, None),
                        Err(error) => (false, Some(catalog_write_warning(&error))),
                    },
                };
                self.covers(
                    id,
                    revision,
                    data.sections
                        .iter_mut()
                        .flat_map(|section| section.books.iter_mut())
                        .filter(|entry| entry.cover.contains('?')),
                )
                .await;
                if query.ttl > 0 {
                    let payload = serde_json::to_string(&data)?;
                    if let Err(error) = self.save_browse(&query, at, &payload).await {
                        tracing::debug!(%error, "推荐缓存未写入");
                    }
                }
                drop(guard);
                self.covers(
                    id,
                    revision,
                    data.sections
                        .iter_mut()
                        .flat_map(|section| section.books.iter_mut()),
                )
                .await;
                Ok(BrowseFeed {
                    feed: data,
                    fetched_at: at,
                    cached: false,
                    warning,
                    catalog_updated,
                })
            }
            Err(message) => match stale {
                Some((at, data)) => {
                    drop(guard);
                    self.return_cached_browse(id, revision, data, at, true, Some(message))
                        .await
                }
                None => Err(issue(message)),
            },
        }
    }

    async fn return_cached_browse(
        &self,
        id: &str,
        revision: i64,
        mut data: Feed,
        at: i64,
        cached: bool,
        warning: Option<String>,
    ) -> Result<BrowseFeed> {
        self.covers(
            id,
            revision,
            data.sections
                .iter_mut()
                .flat_map(|section| section.books.iter_mut()),
        )
        .await;
        Ok(BrowseFeed {
            feed: data,
            fetched_at: at,
            cached,
            warning,
            catalog_updated: false,
        })
    }
    pub async fn source_search(&self, id: &str, q: &str, page: u32) -> Result<Vec<Entry>> {
        let (rev, engine) = self.engine(id).await?;
        let q = q.trim();
        if q.is_empty() || q.len() > 600 || !(1..=1000).contains(&page) {
            return Err(issue("请检查关键词与页码"));
        }
        let direct = q.starts_with("http://") || q.starts_with("https://");
        let query = Query {
            id,
            revision: rev,
            key: format!("search:{page}:{}", hex::encode(Sha256::digest(q))),
            ttl: if engine.public_cache() && !direct {
                300_000
            } else {
                0
            },
        };
        let mut data = self
            .browse_cached(query, async {
                let mut entries = engine
                    .search(self.book_http().map_err(|_| "网络服务未就绪")?, q, page)
                    .await?;
                self.covers(
                    id,
                    rev,
                    entries.iter_mut().filter(|entry| entry.cover.contains('?')),
                )
                .await;
                Ok(entries)
            })
            .await?;
        self.covers(id, rev, data.iter_mut()).await;
        Ok(data)
    }
}

fn catalog_write_warning(error: &CoreError) -> String {
    match error {
        CoreError::NotFound(_) => "书源已停用或不存在，推荐内容未写入本地书目索引".into(),
        CoreError::Conflict(message) if message.contains("更新") || message.contains("停用") => {
            "书源或权限已变化，推荐内容未写入本地书目索引".into()
        }
        CoreError::Conflict(_) => "来源当前不可写入本地书目索引，推荐内容仍可使用".into(),
        _ => "本地书目索引写入失败，推荐内容仍可使用".into(),
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::{app, sample};
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    const FIXED_HTML: &str = r#"
    <div class="pick">
      <div class="item"><a href="/book/1">星
海</a><span class="author">甲</span><span class="tag">玄幻</span><img src="/cover.jpg?token=cover-secret"></div>
      <div class="item"><a href="/book/2">风
云</a><span class="author">乙</span><img src="/cover2.jpg"></div>
    </div>
    <div class="new">
      <div class="item"><a href="/book/3">山
河</a><span class="author"></span><span class="tag">历史</span><img src="/cover3.jpg"></div>
    </div>
    "#;

    fn fixed_rule() -> serde_json::Value {
        serde_json::json!({
            "bookSourceName": "固定响应书城",
            "bookSourceUrl": "https://books.example.org",
            "searchUrl": "/search?q={{key}}",
            "ruleSearch": {"bookList": "li", "name": "a@text", "bookUrl": "a@href"},
            "exploreUrl": [
                {"title": "推荐", "url": "/", "kind": "pick", "rule": {
                    "bookList": ".pick .item", "name": "a@text", "bookUrl": "a@href",
                    "author": ".author@text", "kind": ".tag@text", "coverUrl": "img@src"
                }},
                {"title": "新书", "url": "/", "kind": "new", "rule": {
                    "bookList": ".new .item", "name": "a@text", "bookUrl": "a@href",
                    "author": ".author@text", "kind": ".tag@text", "coverUrl": "img@src"
                }}
            ]
        })
    }

    fn parse_fixed(
        engine: &Arc<meridian_book_source::Definition>,
        channel: usize,
    ) -> std::result::Result<(Feed, Url), String> {
        let feed = engine
            .parse_explore(channel, &engine.base, FIXED_HTML)
            .map_err(|error| error.to_string())?;
        Ok((feed, engine.base.clone()))
    }

    fn compact(value: &str) -> String {
        value.chars().filter(|c| !c.is_whitespace()).collect()
    }
    #[tokio::test]
    async fn search_cache_coalesces_respects_ttl_and_clears_with_source() {
        let tmp = tempfile::tempdir().unwrap();
        let a = app(&tmp, "a").await;
        a.import_sources(serde_json::to_vec(&sample()).unwrap(), true)
            .await
            .unwrap();
        let s = a.book_sources(true).await.unwrap().remove(0);
        a.switch_source(&s.id, true, 1).await.unwrap();
        let query = || Query {
            id: &s.id,
            revision: 1,
            key: "search:1:test".into(),
            ttl: 300_000,
        };
        let reads = AtomicUsize::new(0);
        let get = || {
            a.browse_cached(query(), async {
                reads.fetch_add(1, Ordering::Relaxed);
                tokio::time::sleep(Duration::from_millis(25)).await;
                Ok(vec!["ok".to_owned()])
            })
        };
        let (r1, r2, r3) = tokio::join!(get(), get(), get());
        let results = [r1.unwrap(), r2.unwrap(), r3.unwrap()];
        assert_eq!(reads.load(Ordering::Relaxed), 1);
        for result in &results {
            assert!(result.len() == 1 && result[0].as_str() == "ok");
        }
        let ttl: i64 = sqlx::query_scalar("SELECT expires_at - fetched_at FROM book_browse_cache")
            .fetch_one(a.pool())
            .await
            .unwrap();
        assert_eq!(ttl, 300_000);

        sqlx::query("UPDATE book_browse_cache SET expires_at=0")
            .execute(a.pool())
            .await
            .unwrap();
        let failed_reads = AtomicUsize::new(0);
        let result = a
            .browse_cached(query(), async {
                failed_reads.fetch_add(1, Ordering::Relaxed);
                Err::<Vec<String>, _>("离线".to_owned())
            })
            .await;
        assert!(result.is_err());
        assert_eq!(failed_reads.load(Ordering::Relaxed), 1);
        assert_eq!(a.source_menu(&s.id).await.unwrap().health[0].failures, 1);

        let fresh = a
            .browse_cached(query(), async {
                reads.fetch_add(1, Ordering::Relaxed);
                Ok(vec!["fresh".to_owned()])
            })
            .await
            .unwrap();
        assert_eq!(fresh, ["fresh"]);
        assert_eq!(reads.load(Ordering::Relaxed), 2);
        let cached = a
            .browse_cached(query(), async {
                reads.fetch_add(1, Ordering::Relaxed);
                Ok(vec!["unexpected".to_owned()])
            })
            .await
            .unwrap();
        assert_eq!(cached, ["fresh"]);
        assert_eq!(reads.load(Ordering::Relaxed), 2);

        a.switch_source(&s.id, false, 1).await.unwrap();
        assert_eq!(
            sqlx::query_scalar::<_, i64>("SELECT count(*) FROM book_browse_cache")
                .fetch_one(a.pool())
                .await
                .unwrap(),
            0
        );
        let disabled_reads = AtomicUsize::new(0);
        let disabled = a
            .browse_cached(query(), async {
                disabled_reads.fetch_add(1, Ordering::Relaxed);
                Ok(vec!["disabled".to_owned()])
            })
            .await;
        assert!(disabled.is_err());
        assert_eq!(disabled_reads.load(Ordering::Relaxed), 1);
    }

    #[tokio::test]
    async fn browse_writes_catalog_before_covers_using_request_start_time() {
        let tmp = tempfile::tempdir().unwrap();
        let app = app(&tmp, "catalog").await;
        app.import_sources(serde_json::to_vec(&fixed_rule()).unwrap(), true)
            .await
            .unwrap();
        let source = app.book_sources(true).await.unwrap().remove(0);
        app.switch_source(&source.id, true, 1).await.unwrap();

        let reads = Arc::new(AtomicUsize::new(0));
        let before = now_ms();
        let calls = reads.clone();
        let result = app
            .browse_feed_with(&source.id, 0, 1, 1, true, move |engine| async move {
                calls.fetch_add(1, Ordering::SeqCst);
                tokio::time::sleep(Duration::from_millis(35)).await;
                parse_fixed(&engine, 0)
            })
            .await
            .unwrap();
        let after = now_ms();
        assert_eq!(reads.load(Ordering::SeqCst), 1);
        assert!(!result.cached);
        assert!(result.catalog_updated);
        assert!(result.warning.is_none());
        assert_eq!(result.feed.sections.len(), 2);
        let serialized = serde_json::to_value(&result).unwrap();
        assert_eq!(serialized["catalogUpdated"], true);
        assert!(serialized.get("catalog_updated").is_none());
        assert!(serialized["fetchedAt"].is_number());
        assert_eq!(compact(&result.feed.sections[0].books[0].title), "星海");
        assert_eq!(result.feed.sections[0].books[1].category, "");
        assert_eq!(result.feed.sections[1].books[0].author, "");

        let first_cover = &result.feed.sections[0].books[0].cover;
        assert_eq!(first_cover.len(), 64);
        assert!(first_cover.bytes().all(|b| b.is_ascii_hexdigit()));
        assert!(!first_cover.contains("cover-secret"));

        let stored: i64 = sqlx::query_scalar("SELECT count(*) FROM book_catalog_entries")
            .fetch_one(app.pool())
            .await
            .unwrap();
        assert_eq!(stored, 3);
        let titles: Vec<String> =
            sqlx::query_scalar("SELECT title FROM book_catalog_entries ORDER BY url")
                .fetch_all(app.pool())
                .await
                .unwrap();
        assert_eq!(
            titles
                .iter()
                .map(|title| compact(title))
                .collect::<Vec<_>>(),
            ["星海", "风云", "山河"]
        );
        let (source_id, revision, feed_key, page, recorded_at): (String, i64, i64, i64, i64) =
            sqlx::query_as(
                "SELECT source_id,revision,feed_key,page,fetched_at FROM book_crawl_state",
            )
            .fetch_one(app.pool())
            .await
            .unwrap();
        assert_eq!(
            (source_id.as_str(), revision, feed_key, page),
            (source.id.as_str(), 1, 0, 1)
        );
        assert!(recorded_at >= before && recorded_at <= after);
        assert!(
            result.fetched_at - recorded_at >= 20,
            "index watermark {recorded_at} should precede completion {}",
            result.fetched_at
        );
        let payload: String = sqlx::query_scalar("SELECT payload FROM book_browse_cache")
            .fetch_one(app.pool())
            .await
            .unwrap();
        assert!(!payload.contains("cover-secret"));
        assert!(
            serde_json::from_str::<serde_json::Value>(&payload).unwrap()["sections"].is_array()
        );
    }

    #[tokio::test]
    async fn clearing_a_catalog_invalidates_refreshes_already_queued_for_a_slot() {
        let tmp = tempfile::tempdir().unwrap();
        let app = app(&tmp, "queued-clear").await;
        app.import_sources(serde_json::to_vec(&fixed_rule()).unwrap(), true)
            .await
            .unwrap();
        let id = app.book_sources(true).await.unwrap().remove(0).id;
        app.switch_source(&id, true, 1).await.unwrap();

        let slots = &app.inner.book_sources.browse.background;
        let held = slots
            .acquire_many(slots.available_permits() as u32)
            .await
            .unwrap();
        let request = app.browse_feed_with(&id, 0, 1, 1, true, |engine| async move {
            parse_fixed(&engine, 0)
        });
        tokio::pin!(request);
        // Poll once before the clear. No timing assumption about the DB or network.
        tokio::select! {
            biased;
            _ = &mut request => panic!("no free network permit"),
            _ = std::future::ready(()) => {}
        }
        assert_eq!(app.clear_book_catalog(Some(&id)).await.unwrap(), 0);
        tokio::time::sleep(Duration::from_millis(5)).await;
        drop(held);
        let result = request.await.unwrap();
        assert!(!result.feed.sections.is_empty());
        assert!(!result.catalog_updated);
        assert!(result.warning.is_some());
        assert!(app.book_catalog_status().await.unwrap().sources.is_empty());
    }

    #[tokio::test]
    async fn concurrent_refreshes_share_one_fetch_and_stale_fallback_never_updates_index() {
        let tmp = tempfile::tempdir().unwrap();
        let app = app(&tmp, "refresh").await;
        app.import_sources(serde_json::to_vec(&fixed_rule()).unwrap(), true)
            .await
            .unwrap();
        let source = app.book_sources(true).await.unwrap().remove(0);
        app.switch_source(&source.id, true, 1).await.unwrap();
        let (_, engine) = app.engine(&source.id).await.unwrap();
        let key = engine.feed_key(0, 1).unwrap();
        let empty_cache = serde_json::json!({"sections": []}).to_string();
        sqlx::query("INSERT INTO book_browse_cache(source_id,revision,cache_key,fetched_at,expires_at,payload) VALUES(?,1,?,?,?,?)")
            .bind(&source.id)
            .bind(format!("feed:{key}:1"))
            .bind(now_ms())
            .bind(now_ms() + 60_000)
            .bind(empty_cache)
            .execute(app.pool())
            .await
            .unwrap();

        let reads = Arc::new(AtomicUsize::new(0));
        let c1 = reads.clone();
        let c2 = reads.clone();
        let first = app.browse_feed_with(&source.id, 0, 1, 1, true, move |engine| async move {
            c1.fetch_add(1, Ordering::SeqCst);
            tokio::time::sleep(Duration::from_millis(20)).await;
            parse_fixed(&engine, 0)
        });
        let second = app.browse_feed_with(&source.id, 1, 1, 1, true, move |engine| async move {
            c2.fetch_add(1, Ordering::SeqCst);
            parse_fixed(&engine, 1)
        });
        let (first, second) = tokio::join!(first, second);
        let (first, second) = (first.unwrap(), second.unwrap());
        assert_eq!(reads.load(Ordering::SeqCst), 1);
        assert_eq!(
            usize::from(first.catalog_updated) + usize::from(second.catalog_updated),
            1
        );
        assert_eq!(usize::from(first.cached) + usize::from(second.cached), 1);
        let catalog_rows: i64 = sqlx::query_scalar("SELECT count(*) FROM book_catalog_entries")
            .fetch_one(app.pool())
            .await
            .unwrap();
        assert_eq!(catalog_rows, 3);
        let cache_rows: i64 = sqlx::query_scalar("SELECT count(*) FROM book_browse_cache")
            .fetch_one(app.pool())
            .await
            .unwrap();
        assert_eq!(cache_rows, 1);

        let calls = reads.clone();
        let cached = app
            .browse_feed_with(&source.id, 0, 1, 1, false, move |engine| async move {
                calls.fetch_add(1, Ordering::SeqCst);
                parse_fixed(&engine, 0)
            })
            .await
            .unwrap();
        assert!(cached.cached && !cached.catalog_updated);
        assert_eq!(reads.load(Ordering::SeqCst), 1);

        let recorded_before: i64 = sqlx::query_scalar("SELECT fetched_at FROM book_crawl_state")
            .fetch_one(app.pool())
            .await
            .unwrap();
        sqlx::query("UPDATE book_browse_cache SET expires_at=0")
            .execute(app.pool())
            .await
            .unwrap();
        let stale = app
            .browse_feed_with(&source.id, 0, 1, 1, true, |_| async {
                Err::<(Feed, Url), String>("离线".to_owned())
            })
            .await
            .unwrap();
        assert!(stale.cached && !stale.catalog_updated);
        assert_eq!(stale.warning.as_deref(), Some("离线"));
        let recorded_after: i64 = sqlx::query_scalar("SELECT fetched_at FROM book_crawl_state")
            .fetch_one(app.pool())
            .await
            .unwrap();
        assert_eq!(recorded_after, recorded_before);

        tokio::time::sleep(Duration::from_millis(5)).await;
        let calls = reads.clone();
        let refreshed = app
            .browse_feed_with(&source.id, 0, 1, 1, true, move |engine| async move {
                calls.fetch_add(1, Ordering::SeqCst);
                parse_fixed(&engine, 0)
            })
            .await
            .unwrap();
        assert!(!refreshed.cached && refreshed.catalog_updated);
        assert_eq!(reads.load(Ordering::SeqCst), 2);
        let recorded_new: i64 = sqlx::query_scalar("SELECT fetched_at FROM book_crawl_state")
            .fetch_one(app.pool())
            .await
            .unwrap();
        assert!(recorded_new > recorded_before);
    }

    #[tokio::test]
    async fn catalog_write_failure_is_a_sanitized_warning_and_revocation_stops_the_feed() {
        let tmp = tempfile::tempdir().unwrap();
        let app = app(&tmp, "failure").await;
        app.import_sources(serde_json::to_vec(&fixed_rule()).unwrap(), true)
            .await
            .unwrap();
        let source = app.book_sources(true).await.unwrap().remove(0);
        app.switch_source(&source.id, true, 1).await.unwrap();
        sqlx::query(
            "CREATE TRIGGER test_catalog_failure BEFORE INSERT ON book_crawl_state
             BEGIN SELECT RAISE(ABORT,'secret-token-cover-secret'); END",
        )
        .execute(app.pool())
        .await
        .unwrap();
        let result = app
            .browse_feed_with(&source.id, 0, 1, 1, true, |engine| async move {
                parse_fixed(&engine, 0)
            })
            .await
            .unwrap();
        assert!(!result.catalog_updated);
        let warning = result.warning.unwrap();
        assert!(warning.contains("索引"), "{warning}");
        assert!(
            !warning.contains("secret")
                && !warning.contains("token")
                && !warning.contains("books.example.org"),
            "{warning}"
        );
        assert_eq!(result.feed.sections.len(), 2);
        let rows: i64 = sqlx::query_scalar("SELECT count(*) FROM book_catalog_entries")
            .fetch_one(app.pool())
            .await
            .unwrap();
        assert_eq!(rows, 0);

        let revoked_tmp = tempfile::tempdir().unwrap();
        let revoked_app = app_app(&revoked_tmp, "revoked").await;
        revoked_app
            .import_sources(serde_json::to_vec(&fixed_rule()).unwrap(), true)
            .await
            .unwrap();
        let revoked = revoked_app.book_sources(true).await.unwrap().remove(0);
        revoked_app
            .switch_source(&revoked.id, true, 1)
            .await
            .unwrap();
        let target_id = revoked.id.clone();
        let disabled_id = target_id.clone();
        let service = revoked_app.clone();
        let failed = revoked_app
            .browse_feed_with(&target_id, 0, 1, 1, true, move |engine| async move {
                service.switch_source(&disabled_id, false, 1).await.unwrap();
                parse_fixed(&engine, 0)
            })
            .await;
        assert!(failed.is_err());
        let rows: i64 = sqlx::query_scalar("SELECT count(*) FROM book_catalog_entries")
            .fetch_one(revoked_app.pool())
            .await
            .unwrap();
        assert_eq!(rows, 0);
    }

    #[tokio::test]
    async fn empty_and_rejected_fetches_do_not_retry_or_advance_catalog_watermarks() {
        let tmp = tempfile::tempdir().unwrap();
        let app = app_app(&tmp, "empty").await;
        app.import_sources(serde_json::to_vec(&fixed_rule()).unwrap(), true)
            .await
            .unwrap();
        let source = app.book_sources(true).await.unwrap().remove(0);
        app.switch_source(&source.id, true, 1).await.unwrap();
        let warm = app
            .browse_feed_with(&source.id, 0, 1, 1, true, |engine| async move {
                parse_fixed(&engine, 0)
            })
            .await
            .unwrap();
        assert!(warm.catalog_updated);
        let watermark: i64 = sqlx::query_scalar("SELECT fetched_at FROM book_crawl_state")
            .fetch_one(app.pool())
            .await
            .unwrap();
        sqlx::query("UPDATE book_browse_cache SET expires_at=0")
            .execute(app.pool())
            .await
            .unwrap();
        let reads = Arc::new(AtomicUsize::new(0));
        let calls = reads.clone();
        let empty = app
            .browse_feed_with(&source.id, 0, 1, 1, true, move |engine| async move {
                calls.fetch_add(1, Ordering::SeqCst);
                Ok::<(Feed, Url), String>((Feed { sections: vec![] }, engine.base.clone()))
            })
            .await
            .unwrap();
        assert!(empty.cached && !empty.catalog_updated);
        assert!(empty.warning.is_some());
        assert_eq!(reads.load(Ordering::SeqCst), 1);
        let unchanged: i64 = sqlx::query_scalar("SELECT fetched_at FROM book_crawl_state")
            .fetch_one(app.pool())
            .await
            .unwrap();
        assert_eq!(unchanged, watermark);

        sqlx::query("DELETE FROM book_browse_cache")
            .execute(app.pool())
            .await
            .unwrap();
        for message in [
            "原站拒绝了书源服务的请求（HTTP 403），已停止读取",
            "网站限制请求频率，请稍后重试",
        ] {
            let calls = reads.clone();
            let error = app
                .browse_feed_with(&source.id, 0, 1, 1, true, move |_| {
                    let message = message.to_owned();
                    async move {
                        calls.fetch_add(1, Ordering::SeqCst);
                        Err::<(Feed, Url), String>(message)
                    }
                })
                .await;
            assert!(error.is_err());
        }
        assert_eq!(reads.load(Ordering::SeqCst), 3);
        let stored: i64 = sqlx::query_scalar("SELECT count(*) FROM book_catalog_entries")
            .fetch_one(app.pool())
            .await
            .unwrap();
        assert_eq!(stored, 3);
        let unchanged: i64 = sqlx::query_scalar("SELECT fetched_at FROM book_crawl_state")
            .fetch_one(app.pool())
            .await
            .unwrap();
        assert_eq!(unchanged, watermark);
    }

    async fn app_app(tmp: &tempfile::TempDir, root: &str) -> crate::AppService {
        let mut config = crate::CoreConfig::new(tmp.path().join(root), tmp.path().join("data"));
        config.discover_tools = false;
        crate::AppService::new(config).await.unwrap()
    }

    #[tokio::test]
    async fn source_menu_exposes_catalog_policy_and_keeps_restricted_sources_out() {
        let tmp = tempfile::tempdir().unwrap();
        let app = app_app(&tmp, "menu").await;
        let mut rule = fixed_rule();
        rule["exploreUrl"] = serde_json::json!([
            {"title": "推荐", "url": "/", "kind": "pick", "rule": {
                "bookList": ".pick .item", "name": "a@text", "bookUrl": "a@href"
            }},
            {"title": "排行榜", "url": "/", "kind": "rank", "rule": {
                "bookList": ".new .item", "name": "a@text", "bookUrl": "a@href"
            }},
            {"title": "令牌入口", "url": "/rank?token=secret", "kind": "rank"},
            {"title": "原站入口", "url": "/library", "kind": "category", "web": true}
        ]);
        app.import_sources(serde_json::to_vec(&rule).unwrap(), true)
            .await
            .unwrap();
        let source = app.book_sources(true).await.unwrap().remove(0);
        app.switch_source(&source.id, true, 1).await.unwrap();
        let menu = app.source_menu(&source.id).await.unwrap();
        assert_eq!(menu.channels.len(), 4);
        assert!(menu.channels[3].external.is_some());
        assert!(menu.catalog.indexable);
        assert_eq!(menu.catalog.groups.len(), 1);
        assert_eq!(menu.catalog.groups[0].channels, [0, 1]);
        assert_eq!(menu.catalog.groups[0].channel, 0);
        assert!(menu.catalog.reason.is_some());
        let json = serde_json::to_value(&menu).unwrap();
        assert_eq!(json["catalog"]["indexable"], true);
        assert!(json["catalog"]["groups"][0]["key"].is_number());
        assert!(json["catalog"]["groups"][0]["channels"].is_array());

        let discover_only = serde_json::json!({
            "bookSourceName": "仅发现",
            "bookSourceUrl": "https://discover.example.org",
            "exploreUrl": "栏目::/list",
            "ruleExplore": {"bookList": "li", "name": "a@text", "bookUrl": "a@href"}
        });
        app.import_sources(serde_json::to_vec(&discover_only).unwrap(), true)
            .await
            .unwrap();
        let discover = app
            .book_sources(true)
            .await
            .unwrap()
            .into_iter()
            .find(|row| row.summary.address == "https://discover.example.org")
            .unwrap();
        app.switch_source(&discover.id, true, 1).await.unwrap();
        let menu = app.source_menu(&discover.id).await.unwrap();
        assert!(menu.catalog.indexable && !menu.catalog.groups.is_empty());
        assert!(serde_json::to_value(&menu).unwrap()["catalog"]["reason"].is_null());

        let mut limited = rule;
        limited["bookSourceUrl"] = serde_json::json!("https://limited.example.org");
        limited["meridian"] = serde_json::json!({"aggregate": false});
        app.import_sources(serde_json::to_vec(&limited).unwrap(), true)
            .await
            .unwrap();
        let limited = app
            .book_sources(true)
            .await
            .unwrap()
            .into_iter()
            .find(|row| row.id != source.id && row.id != discover.id)
            .unwrap();
        app.switch_source(&limited.id, true, 1).await.unwrap();
        let menu = app.source_menu(&limited.id).await.unwrap();
        assert!(!menu.catalog.indexable && menu.catalog.groups.is_empty());
        assert!(menu.catalog.reason.is_some());
    }

    #[tokio::test]
    async fn partial_section_failure_still_returns_and_indexes_usable_sections() {
        let tmp = tempfile::tempdir().unwrap();
        let app = app_app(&tmp, "partial").await;
        let mut rule = fixed_rule();
        rule["exploreUrl"]
            .as_array_mut()
            .unwrap()
            .push(serde_json::json!({
                "title": "失效栏目",
                "url": "/",
                "kind": "rank",
                "rule": {
                    "bookList": ".missing .item",
                    "name": "a@text",
                    "bookUrl": "a@href"
                }
            }));
        app.import_sources(serde_json::to_vec(&rule).unwrap(), true)
            .await
            .unwrap();
        let source = app.book_sources(true).await.unwrap().remove(0);
        app.switch_source(&source.id, true, 1).await.unwrap();
        let result = app
            .browse_feed_with(&source.id, 0, 1, 1, true, |engine| async move {
                parse_fixed(&engine, 0)
            })
            .await
            .unwrap();
        assert!(!result.cached && result.catalog_updated);
        assert_eq!(result.feed.sections.len(), 3);
        assert!(result.feed.sections[2].issue.is_some());
        assert_eq!(result.feed.sections[0].books.len(), 2);
        assert_eq!(result.feed.sections[1].books.len(), 1);
        let stored: i64 = sqlx::query_scalar("SELECT count(*) FROM book_catalog_entries")
            .fetch_one(app.pool())
            .await
            .unwrap();
        assert_eq!(stored, 3);
        let states: i64 =
            sqlx::query_scalar("SELECT count(*) FROM book_crawl_state WHERE feed_key=0 AND page=1")
                .fetch_one(app.pool())
                .await
                .unwrap();
        assert_eq!(states, 1);
    }
}
