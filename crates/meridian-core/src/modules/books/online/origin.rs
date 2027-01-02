//! Short-lived, revision-bound catalogue windows. No raw website response,
//! login session, private history or chapter body is written to the shared DB.
use super::{absent, issue, Detail, Link, Result};
use crate::{AppService, CoreError};
pub use meridian_book_source::PublicArticle;
use meridian_book_source::{
    origin::{self, OriginLink, INLINE_PAGE_SIZE},
    Definition,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::VecDeque,
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::sync::Mutex;
use uuid::Uuid;

const LIFETIME: Duration = Duration::from_secs(30 * 60);
const MAX_OPEN: usize = 8;
const PAGE_CACHE: usize = 4;

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SiteCatalog {
    pub ticket: String,
    pub pages: usize,
    pub total: usize,
    pub page_size: usize,
    pub start_page: usize,
}

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ArticleRequest {
    pub ticket: String,
    pub number: usize,
    pub address: String,
    pub revision: i64,
    pub confirmed: bool,
}

#[derive(Serialize)]
pub struct SitePage {
    pub page: usize,
    pub chapters: Vec<Link>,
}

#[derive(Debug, Clone)]
pub struct SiteLayout {
    pub address: String,
    pub title: String,
    pub characters: usize,
    pub paragraphs: usize,
    pub layout_check: u32,
}
struct OpenCatalog {
    source: String,
    revision: i64,
    ticket: String,
    opened: Instant,
    data: Arc<Detail>,
    pages: usize,
    cache: Mutex<VecDeque<(usize, Vec<Link>)>>,
    // Short-lived proof of public access. No raw markup, text or webfont.
    layouts: Mutex<VecDeque<(Instant, usize, SiteLayout)>>,
}

#[derive(Default)]
pub(super) struct Catalogs {
    open: Mutex<VecDeque<Arc<OpenCatalog>>>,
}

fn expired() -> CoreError {
    CoreError::conflict("目录已过期或书源已更新，请重新打开作品")
}

impl Catalogs {
    pub(super) async fn register(
        &self,
        source: &str,
        revision: i64,
        detail: Detail,
        start_url: Option<&str>,
    ) -> Option<SiteCatalog> {
        let hint = detail.catalog_hint?;
        if hint.pages == 0 || hint.pages > origin::MAX_PAGES || detail.chapters.is_empty() {
            return None;
        }
        let inline = detail.book.url.starts_with("https://fanqienovel.com/");
        let size = if inline {
            INLINE_PAGE_SIZE
        } else {
            detail.chapters.len()
        };
        if size > INLINE_PAGE_SIZE || hint.total > 30_000 || hint.pages != hint.total.div_ceil(size)
        {
            return None;
        }
        let start_page = start_url
            .and_then(|url| detail.chapters.iter().position(|l| l.url == url))
            .map_or(1, |i| 1 + i / size);
        let ticket = Uuid::new_v4().to_string();
        let record = Arc::new(OpenCatalog {
            source: source.into(),
            revision,
            ticket: ticket.clone(),
            opened: Instant::now(),
            data: Arc::new(detail),
            pages: hint.pages,
            cache: Mutex::default(),
            layouts: Mutex::default(),
        });
        let mut open = self.open.lock().await;
        open.retain(|c| c.opened.elapsed() < LIFETIME);
        open.push_front(record);
        open.truncate(MAX_OPEN);
        Some(SiteCatalog {
            ticket,
            pages: hint.pages,
            total: hint.total,
            page_size: size,
            start_page,
        })
    }
    async fn lookup(&self, source: &str, revision: i64, key: &str) -> Result<Arc<OpenCatalog>> {
        if key.len() != 36 {
            return Err(expired());
        }
        let mut open = self.open.lock().await;
        open.retain(|c| c.opened.elapsed() < LIFETIME);
        let n = open
            .iter()
            .position(|c| c.source == source && c.revision == revision && c.ticket == key)
            .ok_or_else(expired)?;
        let entry = open.remove(n).ok_or_else(expired)?;
        open.push_front(entry.clone());
        Ok(entry)
    }
    pub(super) async fn discard(&self, id: &str) {
        self.open.lock().await.retain(|c| c.source != id);
    }
}

impl OpenCatalog {
    fn is_inline(&self) -> bool {
        self.data.book.url.starts_with("https://fanqienovel.com/")
    }
    async fn published(
        &self,
        app: &AppService,
        engine: &Arc<Definition>,
        number: usize,
    ) -> Result<Link> {
        let hint = self.data.catalog_hint.ok_or_else(expired)?;
        if !(1..=hint.total).contains(&number) {
            return Err(issue("章节序号不在当前目录内"));
        }
        if self.is_inline() || number <= self.data.chapters.len() {
            return self
                .data
                .chapters
                .get(number - 1)
                .cloned()
                .ok_or_else(expired);
        }
        let size = self.data.chapters.len();
        let page = (number - 1) / size + 1;
        let offset = (number - 1) % size;
        // Keep per-chapter lookups O(1) in allocations even on 500-item pages.
        if let Some((_, items)) = self.cache.lock().await.iter().find(|(n, _)| *n == page) {
            return items.get(offset).cloned().ok_or_else(expired);
        }
        self.links(app, engine, page)
            .await?
            .get(offset)
            .cloned()
            .ok_or_else(expired)
    }
    async fn links(
        &self,
        app: &AppService,
        engine: &Arc<Definition>,
        page: usize,
    ) -> Result<Vec<Link>> {
        if !(1..=self.pages).contains(&page) {
            return Err(issue("目录页码超出范围"));
        }
        if page == 1 || self.is_inline() {
            return Ok(self
                .data
                .chapters
                .iter()
                .skip((page - 1) * INLINE_PAGE_SIZE)
                .take(INLINE_PAGE_SIZE)
                .cloned()
                .collect());
        }
        // The lock belongs to a single open work. Coalesce repeated clicks,
        // never hold the registry lock or an SQLite transaction during I/O.
        let mut cache = self.cache.lock().await;
        if let Some((_, items)) = cache.iter().find(|(n, _)| *n == page) {
            return Ok(items.clone());
        }
        let start = Instant::now();
        let items = tokio::time::timeout(
            Duration::from_secs(22),
            engine.catalog_page(app.book_http()?, &self.data.book, page),
        )
        .await
        .unwrap_or_else(|_| Err("目录获取超时，请重试".into()));
        app.source_health(
            &self.source,
            self.revision,
            "catalog",
            start,
            items.as_ref().err().map(String::as_str),
        )
        .await;
        let items = items.map_err(issue)?;
        let page_size = self.data.chapters.len();
        let expected = self
            .data
            .catalog_hint
            .ok_or_else(expired)?
            .total
            .saturating_sub((page - 1) * page_size)
            .min(page_size);
        if items.len() != expected
            || items.iter().any(|item| {
                self.data
                    .chapters
                    .first()
                    .is_some_and(|first| first.url == item.url)
            })
        {
            return Err(CoreError::conflict("目录已发生变化，请刷新后再试"));
        }
        if app.engine(&self.source).await?.0 != self.revision {
            return Err(expired());
        }
        cache.push_front((page, items.clone()));
        cache.truncate(PAGE_CACHE);
        Ok(items)
    }
}

impl AppService {
    pub(super) async fn version_origin(
        &self,
        source: &str,
        ticket: &str,
    ) -> Result<(i64, bool, Arc<Detail>)> {
        let (rev, engine) = self.engine(source).await?;
        let opened = self
            .inner
            .book_sources
            .catalogs
            .lookup(source, rev, ticket)
            .await?;
        Ok((rev, engine.capabilities.private, opened.data.clone()))
    }
    async fn article_catalog(
        &self,
        id: &str,
        request: &ArticleRequest,
    ) -> Result<(Arc<Definition>, Arc<OpenCatalog>)> {
        if !request.confirmed || request.address.len() > 2048 {
            return Err(issue("请先确认有权保存公开正文"));
        }
        let (rev, engine) = self.engine(id).await?;
        if request.revision != rev {
            return Err(expired());
        }
        if !engine.uses_site_catalog() || !engine.capabilities.public_article {
            return Err(issue("该书源未开放原站章节保存"));
        }
        let catalog = self
            .inner
            .book_sources
            .catalogs
            .lookup(id, rev, &request.ticket)
            .await?;
        Ok((engine, catalog))
    }
    async fn authorized_article(
        &self,
        id: &str,
        request: &ArticleRequest,
    ) -> Result<(Arc<Definition>, Arc<OpenCatalog>, Link)> {
        let (engine, catalog) = self.article_catalog(id, request).await?;
        let link = catalog.published(self, &engine, request.number).await?;
        if link.locked
            || link.url != request.address
            || !origin::chapter_of(&catalog.data.book.url, &link.url)
        {
            return Err(issue("章节受限或与原目录不符，已停止保存"));
        }
        Ok((engine, catalog, link))
    }

    #[cfg(test)]
    pub(super) async fn site_chapter_identity(
        &self,
        id: &str,
        request: &ArticleRequest,
    ) -> Result<Link> {
        let (_, _, link) = self.authorized_article(id, request).await?;
        Ok(link)
    }
    pub async fn site_layout(&self, id: &str, request: &ArticleRequest) -> Result<SiteLayout> {
        // A receipt exists only after checking publication, order, identity
        // and access on the actual page. Rendering more sheets must never
        // cause another catalogue fetch, even if its page has been evicted.
        let (_, catalog) = self.article_catalog(id, request).await?;
        let layouts = catalog.layouts.lock().await;
        layouts
            .iter()
            .find(|(at, number, layout)| {
                at.elapsed() < Duration::from_secs(180)
                    && *number == request.number
                    && layout.address == request.address
            })
            .map(|(_, _, info)| info.clone())
            .ok_or_else(|| CoreError::conflict("原站公开章节验证已失效，请重新载入"))
    }
    pub async fn public_site_article(
        &self,
        id: &str,
        request: &ArticleRequest,
    ) -> Result<PublicArticle> {
        let _permit = self
            .inner
            .book_sources
            .device
            .acquire()
            .await
            .map_err(|_| expired())?;
        // Check the live revision after any queueing. A failed revalidation
        // must not leave an old receipt for the same chapter usable.
        let (engine, catalog, link) = self.authorized_article(id, request).await?;
        catalog
            .layouts
            .lock()
            .await
            .retain(|(_, n, _)| *n != request.number);
        let result = tokio::time::timeout(
            Duration::from_secs(30),
            engine.public_article(self.book_http()?, &catalog.data.book.url, &link),
        )
        .await
        .map_err(|_| issue("正文载入超时，已保存的章节不受影响"))?
        .map_err(issue)?;
        let (_, active) = self.article_catalog(id, request).await?;
        if !Arc::ptr_eq(&catalog, &active) {
            return Err(expired());
        }
        if result.requires_layout {
            let mut layouts = catalog.layouts.lock().await;
            layouts.retain(|(_, n, _)| *n != request.number);
            layouts.push_front((
                Instant::now(),
                request.number,
                SiteLayout {
                    address: link.url,
                    title: link.title,
                    characters: result.characters,
                    paragraphs: result.paragraphs,
                    layout_check: result.layout_check,
                },
            ));
            layouts.truncate(3);
        }
        Ok(result)
    }
    pub async fn site_page(&self, source: &str, ticket: &str, page: usize) -> Result<SitePage> {
        let (rev, engine) = self.engine(source).await?;
        let catalog = self
            .inner
            .book_sources
            .catalogs
            .lookup(source, rev, ticket)
            .await?;
        Ok(SitePage {
            page,
            chapters: catalog.links(self, &engine, page).await?,
        })
    }

    /// The privileged desktop shell uses only addresses for official works,
    /// not arbitrary URLs from the webview or page javascript.
    pub async fn book_site_origin(&self, id: &str) -> Result<(String, bool)> {
        sqlx::query_as("SELECT address,enabled FROM book_sources WHERE id=? AND root_id=(SELECT id FROM active_root)")
            .bind(id).fetch_optional(self.pool()).await?.ok_or_else(absent)
    }
    pub fn canonical_site_location(url: &str) -> Option<String> {
        match origin::origin_link(url)? {
            OriginLink::Work(book) | OriginLink::Catalog { work: book, .. } => Some(book),
            OriginLink::Chapter { url, .. } => Some(url),
        }
    }
    /// Never use a client-supplied lock flag or title as download authority.
    pub async fn printable_site_page(
        &self,
        id: &str,
        ticket: &str,
        page: usize,
        address: &str,
    ) -> Result<(String, String)> {
        let (revision, engine) = self.engine(id).await?;
        let catalog = self
            .inner
            .book_sources
            .catalogs
            .lookup(id, revision, ticket)
            .await?;
        if !engine.uses_site_catalog() || !origin::chapter_of(&catalog.data.book.url, address) {
            return Err(issue("当前网页不是这本书的章节"));
        }
        let list = catalog.links(self, &engine, page).await?;
        let link = list
            .iter()
            .find(|c| c.url == address)
            .ok_or_else(|| issue("请先从本页目录打开相应章节"))?;
        if link.locked {
            return Err(issue("章节需在原站确认权限，请使用原站提供的离线功能"));
        }
        Ok((catalog.data.book.title.clone(), link.title.clone()))
    }
}
