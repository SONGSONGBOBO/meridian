use super::{absent, issue, Detail, Entry, Link};
use crate::{
    models::now_ms,
    modules::books::{check_group, Imported, Result},
    AppService, CoreError,
};
use serde::Serialize;
use sha2::{Digest, Sha256};
use sqlx::QueryBuilder;
use std::{
    sync::Arc,
    time::{Duration, Instant},
};
use uuid::Uuid;

pub(super) struct Pending {
    token: String,
    source: String,
    revision: i64,
    created: Instant,
    data: Arc<Detail>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Preview {
    pub token: String,
    pub book: Entry,
    pub chapters: usize,
    pub sample: Vec<String>,
    pub locked: usize,
    pub first_locked: bool,
    pub site_links: Vec<Link>,
    pub site_catalog: Option<super::SiteCatalog>,
    pub site_more: Option<String>,
    pub files: Vec<String>,
    pub existing: Option<String>,
}

async fn append(
    conn: &mut sqlx::SqliteConnection,
    id: &str,
    start: usize,
    links: &[Link],
) -> Result<()> {
    for (chunk, batch) in links.chunks(180).enumerate() {
        let begin = start + chunk * 180;
        QueryBuilder::new("INSERT INTO book_sections(book_id,ordinal,title,offset,length) ")
            .push_values(batch.iter().enumerate(), |mut row, (i, c)| {
                row.push_bind(id)
                    .push_bind((begin + i) as i64)
                    .push_bind(&c.title)
                    .push("0")
                    .push("0");
            })
            .build()
            .execute(&mut *conn)
            .await?;
        QueryBuilder::new("INSERT INTO online_chapters(book_id,ordinal,url) ")
            .push_values(batch.iter().enumerate(), |mut row, (i, c)| {
                row.push_bind(id)
                    .push_bind((begin + i) as i64)
                    .push_bind(&c.url);
            })
            .build()
            .execute(&mut *conn)
            .await?;
    }
    Ok(())
}

async fn set_locks(conn: &mut sqlx::SqliteConnection, id: &str, links: &[Link]) -> Result<()> {
    let blocked: Vec<_> = links
        .iter()
        .enumerate()
        .filter_map(|(i, c)| c.locked.then_some(i as i64))
        .collect();
    for batch in blocked.chunks(400) {
        QueryBuilder::new("INSERT INTO book_locked_chapters(book_id,ordinal) ")
            .push_values(batch, |mut row, ordinal| {
                row.push_bind(id).push_bind(*ordinal);
            })
            .build()
            .execute(&mut *conn)
            .await?;
    }
    Ok(())
}
impl AppService {
    pub async fn source_preview(&self, source: &str, entry: Entry) -> Result<Preview> {
        let (revision, engine) = self.engine(source).await?;
        let mut entry = entry;
        let mut requested_page = None;
        if engine.uses_site_catalog() {
            use meridian_book_source::origin::{canonical_chapter_for, origin_link, OriginLink};
            if let Some(OriginLink::Catalog { page, .. }) = origin_link(&entry.url) {
                requested_page = Some(page);
            }
            let (address, start) = engine
                .resolve_book(self.book_http()?, &entry.url)
                .await
                .map_err(issue)?;
            entry.url = address;
            entry.start_url = start
                .or(entry.start_url)
                .and_then(|raw| canonical_chapter_for(&entry.url, &raw));
        }
        if !engine.matches_book(&entry.url) {
            return Err(issue("书籍地址不属于该站或格式不匹配"));
        }
        let original = !engine.capabilities.reader && engine.kind == 0;
        let mut detail = if engine.has_details() {
            let started = Instant::now();
            let result = tokio::time::timeout(
                Duration::from_secs(90),
                engine.detail(self.book_http()?, &entry.url),
            )
            .await
            .unwrap_or_else(|_| Err("目录加载超时".to_owned()));
            self.source_health(
                source,
                revision,
                "detail",
                started,
                result.as_ref().err().map(String::as_str),
            )
            .await;
            result.map_err(issue)?
        } else {
            let target = engine
                .base
                .join(&entry.url)
                .map_err(|_| issue("书籍链接无效"))?;
            Detail {
                book: Entry {
                    url: target.into(),
                    ..Default::default()
                },
                files: vec![],
                chapters: vec![],
                more: None,
                catalog_hint: None,
            }
        };
        if engine.uses_site_catalog() {
            detail.book.start_url = entry.start_url.clone().filter(|value| {
                detail.book.url.starts_with("https://chun18.com/")
                    || detail.chapters.iter().any(|chapter| &chapter.url == value)
            });
        }
        self.covers(source, revision, std::iter::once(&mut detail.book))
            .await;
        if detail.book.title.is_empty() {
            detail.book.title = super::super::clean(&entry.title, 200)?.to_owned();
        }
        if detail.book.author.is_empty() {
            detail.book.author = entry
                .author
                .chars()
                .filter(|c| !c.is_control())
                .take(100)
                .collect();
        }
        if detail.book.intro.is_empty() {
            detail.book.intro = entry.intro.chars().take(800).collect();
        }
        if detail.book.latest.is_empty() {
            detail.book.latest = detail
                .chapters
                .last()
                .map(|c| c.title.clone())
                .unwrap_or_default();
        }
        let existing=sqlx::query_scalar("SELECT book_id FROM online_books WHERE source_id=? AND url=? AND root_id=(SELECT id FROM active_root)")
            .bind(source).bind(&detail.book.url).fetch_optional(self.pool()).await?;
        let token = Uuid::new_v4().to_string();
        let result = Preview {
            token: token.clone(),
            book: detail.book.clone(),
            chapters: detail.chapters.len(),
            existing,
            site_catalog: None,
            site_links: if original {
                detail
                    .chapters
                    .iter()
                    .take(meridian_book_source::origin::INLINE_PAGE_SIZE)
                    .cloned()
                    .collect()
            } else {
                vec![]
            },
            site_more: detail.more.clone(),
            locked: detail.chapters.iter().filter(|c| c.locked).count(),
            first_locked: detail.chapters.first().is_some_and(|c| c.locked),
            sample: detail
                .chapters
                .iter()
                .take(6)
                .map(|c| c.title.clone())
                .collect(),
            files: detail.files.iter().map(|f| f.title.clone()).collect(),
        };
        if original {
            let mut site_catalog = if engine.uses_site_catalog() {
                self.inner
                    .book_sources
                    .catalogs
                    .register(source, revision, detail, entry.start_url.as_deref())
                    .await
            } else {
                None
            };
            if let (Some(catalog), Some(n)) = (&mut site_catalog, requested_page) {
                if n <= catalog.pages {
                    catalog.start_page = n;
                }
            }
            return Ok(Preview {
                site_catalog,
                token: String::new(),
                ..result
            });
        }
        let bytes = detail
            .chapters
            .iter()
            .map(|c| c.title.len() + c.url.len())
            .sum::<usize>();
        if bytes > 6 * 1024 * 1024 {
            return Err(issue("目录过大，请缩小范围"));
        }
        let mut queue = self.inner.book_sources.previews.lock().await;
        queue.push_front(Pending {
            token,
            source: source.into(),
            revision,
            created: Instant::now(),
            data: Arc::new(detail),
        });
        queue.truncate(6);
        Ok(result)
    }

    async fn preview_snapshot(&self, token: &str) -> Result<(String, i64, Arc<Detail>)> {
        let q = self.inner.book_sources.previews.lock().await;
        q.iter()
            .find(|p| p.token == token && p.created.elapsed() < Duration::from_secs(600))
            .map(|p| (p.source.clone(), p.revision, p.data.clone()))
            .ok_or_else(|| CoreError::conflict("预览已过期，请重新打开详情"))
    }

    pub async fn source_excerpt(&self, token: &str) -> Result<String> {
        let (source, revision, data) = self.preview_snapshot(token).await?;
        let (rev, engine) = self.engine(&source).await?;
        if rev != revision {
            return Err(absent());
        }
        let first = data
            .chapters
            .first()
            .ok_or_else(|| issue("此书源仅提供文件"))?;
        if first.locked {
            return Err(issue("首章需要在原站确认阅读权限"));
        }
        engine
            .chapter(
                self.book_http()?,
                &first.url,
                meridian_book_source::ChapterContext {
                    title: data.book.title.clone(),
                    author: data.book.author.clone(),
                    chapter: first.title.clone(),
                    next: data.chapters.get(1).map(|c| c.url.clone()),
                },
            )
            .await
            .map_err(issue)
    }

    pub async fn collect_online(
        &self,
        token: &str,
        group: Option<i64>,
        file: Option<usize>,
    ) -> Result<Imported> {
        let (source, revision, data) = self.preview_snapshot(token).await?;
        let (rev, engine) = self.engine(&source).await?;
        if rev != revision {
            return Err(absent());
        }
        if engine.capabilities.private || (!engine.capabilities.reader && engine.kind != 3) {
            return Err(issue("请在原站打开本书"));
        }
        if engine.kind == 3 {
            let item = file
                .and_then(|i| data.files.get(i))
                .ok_or_else(|| issue("请选择原文件"))?;
            let _permit = self
                .inner
                .book_sources
                .downloads
                .acquire()
                .await
                .map_err(|_| absent())?;
            let buf = engine
                .file(self.book_http()?, &item.url)
                .await
                .map_err(issue)?;
            let suffix = item
                .url
                .split('?')
                .next()
                .unwrap_or("")
                .rsplit('.')
                .next()
                .unwrap_or("")
                .to_ascii_lowercase();
            if !matches!(
                suffix.as_str(),
                "txt" | "md" | "markdown" | "epub" | "pdf" | "docx"
            ) {
                return Err(issue("下载地址需要包含支持的文件扩展名"));
            }
            let name = format!("{}.{}", data.book.title.replace(['/', '\\'], "_"), suffix);
            return self.import_book(&name, group, buf.as_slice()).await;
        }
        self.store_online(&source, revision, &data, group).await
    }

    pub(super) async fn store_online(
        &self,
        source: &str,
        revision: i64,
        data: &Detail,
        group: Option<i64>,
    ) -> Result<Imported> {
        let mut tx = self.pool().begin_with("BEGIN IMMEDIATE").await?;
        check_group(&mut tx, group).await?;
        let book = &data.book;
        let root:String=sqlx::query_scalar("SELECT root_id FROM book_sources WHERE root_id=(SELECT id FROM active_root) AND id=? AND enabled AND revision=?")
            .bind(source).bind(revision).fetch_optional(&mut *tx).await?.ok_or_else(absent)?;
        if let Some(id) = sqlx::query_scalar(
            "SELECT book_id FROM online_books WHERE root_id=? AND source_id=? AND url=?",
        )
        .bind(&root)
        .bind(source)
        .bind(&book.url)
        .fetch_optional(&mut *tx)
        .await?
        {
            return Ok(Imported {
                id,
                duplicate: true,
            });
        }
        let id = Uuid::new_v4().to_string();
        let fingerprint = format!(
            "web:{}",
            hex::encode(Sha256::digest(format!("{source}\n{}", book.url)))
        );
        // For online records size tracks the byte cost of the stored index.
        let size = data
            .chapters
            .iter()
            .map(|c| c.url.len() + c.title.len())
            .sum::<usize>() as i64;
        sqlx::query("INSERT INTO books(id,root_id,group_id,digest,storage_key,original_name,title,author,format,size,sections,added_at)
            VALUES(?,?,?,?,?,?,?,?,'web',?,?,?)")
            .bind(&id).bind(&root).bind(group).bind(fingerprint).bind(format!("web-{id}"))
            .bind(format!("{}.txt",book.title.replace(['/','\\'],"_"))).bind(&book.title).bind(&book.author)
            .bind(size).bind(data.chapters.len() as i64).bind(now_ms()).execute(&mut *tx).await?;
        sqlx::query(
            "INSERT INTO online_books(book_id,root_id,source_id,url,checked_at) VALUES(?,?,?,?,?)",
        )
        .bind(&id)
        .bind(&root)
        .bind(source)
        .bind(&book.url)
        .bind(now_ms())
        .execute(&mut *tx)
        .await?;
        append(&mut tx, &id, 0, &data.chapters).await?;
        set_locks(&mut tx, &id, &data.chapters).await?;
        tx.commit().await?;
        self.publish("book-sources");
        Ok(Imported {
            id,
            duplicate: false,
        })
    }

    pub async fn refresh_online(&self, id: &str) -> Result<usize> {
        let (source,url):(String,String)=sqlx::query_as("SELECT source_id,url FROM online_books WHERE book_id=? AND root_id=(SELECT id FROM active_root)")
            .bind(id).fetch_optional(self.pool()).await?.ok_or_else(absent)?;
        let (rev, engine) = self.engine(&source).await?;
        let detail = tokio::time::timeout(
            Duration::from_secs(90),
            engine.detail(self.book_http()?, &url),
        )
        .await
        .map_err(|_| issue("目录加载超时"))?
        .map_err(issue)?;
        let added = self.apply_directory(id, rev, &detail).await?;
        if added > 0
            && sqlx::query_scalar::<_, bool>(
                "SELECT EXISTS(SELECT 1 FROM book_follow_downloads a WHERE a.book_id=? AND NOT EXISTS(SELECT 1 FROM book_download_ranges r WHERE r.book_id=a.book_id))",
            )
            .bind(id)
            .fetch_one(self.pool())
            .await?
        {
            let end = detail.chapters.len() as i64 - 1;
            if let Err(e) = self
                .download_book_range(id, Some((end + 1 - added as i64, end)))
                .await
            {
                let message = match e {
                    CoreError::Conflict(m) | CoreError::BadRequest(m) => m,
                    _ => "新章下载未启动，请手动下载".to_owned(),
                };
                sqlx::query("UPDATE book_follows SET last_error=? WHERE book_id=?")
                    .bind(message)
                    .bind(id)
                    .execute(self.pool())
                    .await?;
            }
        }
        Ok(added)
    }
    pub(super) async fn apply_directory(
        &self,
        id: &str,
        rev: i64,
        detail: &Detail,
    ) -> Result<usize> {
        let mut tx = self.pool().begin_with("BEGIN IMMEDIATE").await?;
        let existing:Vec<String>=sqlx::query_scalar("SELECT c.url FROM online_chapters c JOIN online_books o ON c.book_id=o.book_id
            JOIN book_sources s ON s.id=o.source_id WHERE o.root_id=(SELECT id FROM active_root) AND o.book_id=? AND s.enabled=1 AND s.revision=? ORDER BY c.ordinal")
            .bind(id).bind(rev).fetch_all(&mut *tx).await?;
        if existing.is_empty() {
            return Err(absent());
        }
        // Never move bookmarks or cached content onto a different chapter.
        if existing.len() > detail.chapters.len()
            || existing
                .iter()
                .zip(&detail.chapters)
                .any(|(u, c)| *u != c.url)
        {
            return Err(CoreError::conflict(
                "目录顺序或链接已变化，已保留原有目录和进度",
            ));
        }
        let added = &detail.chapters[existing.len()..];
        append(&mut tx, id, existing.len(), added).await?;
        sqlx::query("DELETE FROM book_locked_chapters WHERE book_id=?")
            .bind(id)
            .execute(&mut *tx)
            .await?;
        set_locks(&mut tx, id, &detail.chapters).await?;
        sqlx::query("UPDATE books SET sections=?,size=size+? WHERE id=?")
            .bind(detail.chapters.len() as i64)
            .bind(
                added
                    .iter()
                    .map(|c| c.url.len() + c.title.len())
                    .sum::<usize>() as i64,
            )
            .bind(id)
            .execute(&mut *tx)
            .await?;
        sqlx::query("UPDATE online_books SET checked_at=? WHERE book_id=?")
            .bind(now_ms())
            .bind(id)
            .execute(&mut *tx)
            .await?;
        sqlx::query("UPDATE book_follows SET additions=additions+?,due_at=?,last_error=NULL WHERE book_id=?")
            .bind(added.len() as i64).bind(now_ms()+7_200_000).bind(id).execute(&mut *tx).await?;
        tx.commit().await?;
        self.publish("books");
        Ok(added.len())
    }
}
