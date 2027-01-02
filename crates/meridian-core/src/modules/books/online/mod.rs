//! Workspace-owned source registry, chapter cache and background transfers.
mod browse;
pub mod catalog;
mod editions;
mod matching;
pub use matching::ReadingVersion;
mod origin;
pub use origin::{ArticleRequest, PublicArticle, SiteCatalog, SiteLayout, SitePage};
mod follow;
pub use browse::{BrowseFeed, Health, SourceMenu};
pub use editions::{Edition, TransferPlan};
mod recovery;
mod shelf;
mod sync;
pub use sync::{validate_sync_book_rule, SyncBookSource};
#[cfg(test)]
mod tests;
mod transfer;
pub use shelf::Preview;

use super::Result;
use crate::{models::now_ms, AppService, CoreError};
pub use meridian_book_source::{Capabilities, Channel, Detail, Entry, Feed, Link, IMPORT_LIMIT};
use meridian_book_source::{Definition, Http, Summary};
use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use sqlx::{sqlite::SqliteRow, Row};
use std::{
    collections::VecDeque,
    sync::{Arc, OnceLock},
};
use tokio::sync::{Mutex, Semaphore};
use uuid::Uuid;

type Compiled = (String, i64, Arc<Definition>);
type Inspected = Vec<(Summary, Option<Arc<str>>)>;
struct ImportPreview {
    sha: [u8; 32],
    expires: tokio::time::Instant,
    entries: Inspected,
}
pub(crate) struct Runtime {
    http: OnceLock<std::result::Result<Http, String>>,
    hot: Mutex<VecDeque<Compiled>>,
    browse: browse::Browse,
    catalogs: origin::Catalogs,
    compiling: Vec<Mutex<()>>,
    chapters: Vec<Mutex<()>>,
    downloads: Semaphore,
    pub(super) device: Semaphore,
    pub(super) export: Semaphore,
    jobs: Mutex<std::collections::HashMap<String, tokio_util::sync::CancellationToken>>,
    imports: Arc<Semaphore>,
    prepared: Arc<Mutex<Option<ImportPreview>>>,
    compatibility: tokio::sync::OnceCell<()>,
    sync_checks: Mutex<sync::Checks>,
    index: Mutex<()>,
    previews: Mutex<VecDeque<shelf::Pending>>,
}
impl Default for Runtime {
    fn default() -> Self {
        Self {
            http: OnceLock::new(),
            hot: Mutex::default(),
            browse: Default::default(),
            catalogs: Default::default(),
            compiling: (0..16).map(|_| Mutex::new(())).collect(),
            chapters: (0..128).map(|_| Mutex::new(())).collect(),
            downloads: Semaphore::new(2),
            device: Semaphore::new(2),
            export: Semaphore::new(2),
            jobs: Default::default(),
            imports: Arc::new(Semaphore::new(2)),
            prepared: Default::default(),
            compatibility: Default::default(),
            sync_checks: Default::default(),
            index: Mutex::default(),
            previews: Mutex::default(),
        }
    }
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct State {
    pub url: String,
    pub source: String,
    pub source_id: String,
    pub download_allowed: bool,
    pub export_txt: bool,
    pub export_epub: bool,
    pub device_copy: bool,
    pub source_revision: i64,
    pub download_status: Option<String>,
    pub retry_at: Option<i64>,
    pub locked: i64,
    pub auto_download: bool,
    pub first_ordinal: Option<i64>,
    pub last_ordinal: Option<i64>,
    pub enabled: bool,
    pub cached: i64,
    pub saved: i64,
    pub following: bool,
    pub additions: Option<i64>,
    pub follow_error: Option<String>,
    pub owner: Option<String>,
    pub job: Option<String>,
    pub failure: Option<String>,
    pub checked_at: i64,
}
impl State {
    pub(super) fn read(row: &SqliteRow) -> Option<Self> {
        Some(Self {
            url: row.get::<Option<String>, _>("online_url")?,
            source: row.get("source_name"),
            source_id: row.get("source_id"),
            auto_download: row.get("auto_download"),
            download_allowed: row.get("download_allowed"),
            export_txt: row.get("export_txt"),
            export_epub: row.get("export_epub"),
            device_copy: row.get("device_copy"),
            source_revision: row.get("source_revision"),
            download_status: row.get("download_status"),
            retry_at: row.get("retry_at"),
            locked: row.get("locked"),
            first_ordinal: row.get("first_ordinal"),
            last_ordinal: row.get("last_ordinal"),
            following: row.get("following"),
            additions: row.get("additions"),
            follow_error: row.get("follow_error"),
            enabled: row.get("source_enabled"),
            cached: row.get("cached"),
            saved: row.get("saved"),
            owner: row.get("owner"),
            job: row.get("job"),
            failure: row.get("failure"),
            checked_at: row.get("checked_at"),
        })
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceRow {
    pub id: String,
    #[serde(flatten)]
    pub summary: Summary,
    pub enabled: bool,
    pub revision: i64,
    pub priority: i64,
    pub errors: i64,
    pub can_revert: bool,
    pub books: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub saved: usize,
    pub unchanged: usize,
    pub entries: Vec<Summary>,
    pub skipped: usize,
}

fn issue(message: impl Into<String>) -> CoreError {
    CoreError::bad_request(message)
}
fn absent() -> CoreError {
    CoreError::not_found("书源不存在或已停用")
}

impl AppService {
    fn book_http(&self) -> Result<&Http> {
        self.inner
            .book_sources
            .http
            .get_or_init(Http::new)
            .as_ref()
            .map_err(|e| issue(e.clone()))
    }

    pub async fn book_sources(&self, admin: bool) -> Result<Vec<SourceRow>> {
        self.ensure_source_profiles().await?;
        let rows=sqlx::query("SELECT s.id,s.address,s.name,s.category,s.kind,s.issue,s.enabled,s.searchable,s.revision,
            p.features,p.private,p.priority,coalesce(h.failures,0) AS errors,
            s.previous_json IS NOT NULL AS reversible,
            (SELECT COUNT(*) FROM online_books o WHERE o.root_id=s.root_id AND o.source_id=s.id) AS n
            FROM book_sources s JOIN book_source_profiles p ON p.source_id=s.id AND p.revision=s.revision
            LEFT JOIN book_source_health h ON h.source_id=s.id AND h.action='search'
            WHERE s.root_id=(SELECT id FROM active_root) AND (? OR (s.enabled=1 AND p.private=0))
            ORDER BY s.enabled DESC,p.priority DESC,s.name,s.id").bind(admin).fetch_all(self.pool()).await?;
        rows.into_iter()
            .map(|r| {
                let mut capabilities: Capabilities = serde_json::from_str(r.get("features"))?;
                // An older/inconsistent feature snapshot must not override the
                // access flag checked by check_book_source_access.
                capabilities.private |= r.get::<bool, _>("private");
                Ok(SourceRow {
                    id: r.get("id"),
                    summary: Summary {
                        name: r.get("name"),
                        group: r.get("category"),
                        address: if admin {
                            r.get("address")
                        } else {
                            String::new()
                        },
                        kind: r.get("kind"),
                        issue: r.get("issue"),
                        searchable: r.get("searchable"),
                        capabilities,
                    },
                    priority: r.get("priority"),
                    errors: r.get("errors"),
                    enabled: r.get("enabled"),
                    revision: r.get("revision"),
                    can_revert: admin && r.get("reversible"),
                    books: r.get("n"),
                })
            })
            .collect()
    }
    pub(super) async fn ensure_source_profiles(&self) -> Result<()> {
        self.inner
            .book_sources
            .compatibility
            .get_or_try_init(|| self.recheck_sources())
            .await?;
        Ok(())
    }

    // One bounded backfill per root. Never hold a write transaction while
    // compiling rules. Concurrent edits win and rejected rows stay disabled.
    async fn recheck_sources(&self) -> Result<()> {
        let key: String =
            sqlx::query_scalar("SELECT 'book_source_rules_v5:' || id FROM active_root")
                .fetch_one(self.pool())
                .await?;
        if sqlx::query_scalar::<_, bool>("SELECT EXISTS(SELECT 1 FROM schema_meta WHERE key=?)")
            .bind(&key)
            .fetch_one(self.pool())
            .await?
        {
            return Ok(());
        }
        sqlx::query("INSERT OR IGNORE INTO book_work_keys(book_id,root_id) SELECT id,root_id FROM books WHERE root_id=(SELECT id FROM active_root)").execute(self.pool()).await?;
        let mut cursor = String::new();
        loop {
            let batch:Vec<(String,i64,String)>=sqlx::query_as("SELECT id,revision,raw_json FROM book_sources
                WHERE root_id=(SELECT id FROM active_root) AND id>? AND (issue IS NOT NULL OR NOT EXISTS (SELECT 1 FROM book_source_profiles p WHERE p.source_id=book_sources.id AND p.revision=book_sources.revision AND json_type(p.features,'$.publicArticle') IS NOT NULL AND json_type(p.features,'$.articleTxt') IS NOT NULL)) ORDER BY id LIMIT 32")
                .bind(&cursor).fetch_all(self.pool()).await?;
            let Some(last) = batch.last() else { break };
            cursor.clone_from(&last.0);
            let checked = tokio::task::spawn_blocking(move || {
                batch
                    .into_iter()
                    .map(|(id, rev, json)| {
                        let summary = meridian_book_source::inspect(
                            &serde_json::from_str(&json).unwrap_or(Value::Null),
                        );
                        (id, rev, summary)
                    })
                    .collect::<Vec<_>>()
            })
            .await
            .map_err(|_| issue("检查已存书源失败"))?;
            let mut tx = self.pool().begin().await?;
            for (id, revision, summary) in checked {
                sqlx::query("UPDATE book_sources SET issue=?,searchable=?,enabled=CASE WHEN issue IS NULL AND ? IS NULL THEN enabled ELSE 0 END
                    WHERE id=? AND root_id=(SELECT id FROM active_root) AND revision=?")
                    .bind(&summary.issue).bind(summary.searchable).bind(&summary.issue).bind(&id).bind(revision)
                    .execute(&mut *tx).await?;
                Self::write_profile(&mut tx, &id, revision, &summary.capabilities).await?;
            }
            tx.commit().await?;
        }
        sqlx::query("INSERT OR IGNORE INTO schema_meta(key,value) VALUES(?,'done')")
            .bind(key)
            .execute(self.pool())
            .await?;
        Ok(())
    }

    async fn write_profile(
        tx: &mut sqlx::SqliteConnection,
        id: &str,
        rev: i64,
        caps: &Capabilities,
    ) -> Result<()> {
        sqlx::query("INSERT INTO book_source_profiles(source_id,revision,features,private)
            SELECT id,revision,?,? FROM book_sources WHERE id=? AND revision=? AND root_id=(SELECT id FROM active_root)
            ON CONFLICT(source_id) DO UPDATE SET revision=excluded.revision,features=excluded.features,private=excluded.private")
            .bind(serde_json::to_string(caps)?).bind(caps.private).bind(id).bind(rev).execute(tx).await?;
        Ok(())
    }

    pub async fn source_json(&self, id: &str, previous: bool) -> Result<Value> {
        let raw:Option<String>=sqlx::query_scalar("SELECT CASE WHEN ? THEN previous_json ELSE raw_json END FROM book_sources WHERE root_id=(SELECT id FROM active_root) AND id=?")
            .bind(previous).bind(id).fetch_optional(self.pool()).await?.ok_or_else(absent)?;
        Ok(serde_json::from_str(&raw.ok_or_else(absent)?)?)
    }
    pub async fn remote_source_json(&self, url: &str) -> Result<Vec<Value>> {
        let permit = self
            .inner
            .book_sources
            .imports
            .clone()
            .acquire_owned()
            .await
            .map_err(|_| absent())?;
        let data = self.book_http()?.definitions(url).await.map_err(issue)?;
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            meridian_book_source::unpack(data).map_err(issue)
        })
        .await
        .map_err(|_| issue("书源检查中断"))?
    }
    pub async fn suggest_book_source(&self, address: &str) -> Result<Value> {
        self.book_http()?.suggest(address).await.map_err(issue)
    }

    // An import is inert. Replacing a rule explicitly disables it until it
    // has been reviewed again. Retain the original fields, including unknowns.
    pub async fn import_sources(&self, bytes: Vec<u8>, commit: bool) -> Result<Report> {
        self.import_book_rules(bytes, commit, false).await
    }

    async fn inspect_batch(&self, bytes: Vec<u8>, commit: bool) -> Result<Inspected> {
        let permit = self
            .inner
            .book_sources
            .imports
            .clone()
            .acquire_owned()
            .await
            .map_err(|_| absent())?;
        let prepared = self.inner.book_sources.prepared.clone();
        let (rows, digest) = tokio::task::spawn_blocking(move || {
            let _permit = permit;
            let digest: [u8; 32] = Sha256::digest(&bytes).into();
            if commit {
                let mut previous = prepared.blocking_lock();
                if previous
                    .as_ref()
                    .is_some_and(|p| p.sha == digest && p.expires > tokio::time::Instant::now())
                {
                    if let Some(cached) = previous.take() {
                        return Ok((cached.entries, digest));
                    }
                }
            }
            let list = meridian_book_source::unpack(bytes).map_err(issue)?;
            let mut out = Vec::new();
            for value in list {
                let json = serde_json::to_string(&value)?;
                if json.len() > 256 * 1024 {
                    let summary = Summary {
                        name: value["bookSourceName"]
                            .as_str()
                            .unwrap_or("")
                            .chars()
                            .take(100)
                            .collect(),
                        kind: value["bookSourceType"].as_i64().unwrap_or(0),
                        group: String::new(),
                        address: String::new(),
                        issue: Some("单条配置超过 256 KiB，已跳过".into()),
                        searchable: false,
                        capabilities: Default::default(),
                    };
                    out.push((summary, None));
                } else {
                    out.push((meridian_book_source::inspect(&value), Some(Arc::from(json))));
                }
            }
            Ok::<_, CoreError>((out, digest))
        })
        .await
        .map_err(|_| issue("书源检查中断"))??;
        if commit || rows.len() < 32 {
            return Ok(rows);
        }
        // Keep one bounded, local-only import for the preview -> save step.
        // A different or expired payload always goes through the compiler.
        let expires = tokio::time::Instant::now() + std::time::Duration::from_secs(120);
        let slot = self.inner.book_sources.prepared.clone();
        *slot.lock().await = Some(ImportPreview {
            sha: digest,
            expires,
            entries: rows.clone(),
        });
        let weak = Arc::downgrade(&slot);
        tokio::spawn(async move {
            tokio::time::sleep_until(expires).await;
            if let Some(slot) = weak.upgrade() {
                let mut guard = slot.lock().await;
                if guard.as_ref().is_some_and(|p| p.expires <= expires) {
                    guard.take();
                }
            }
        });
        Ok(rows)
    }

    pub async fn import_book_rules(
        &self,
        bytes: Vec<u8>,
        commit: bool,
        compatible_only: bool,
    ) -> Result<Report> {
        let rows = self.inspect_batch(bytes, commit).await?;
        let mut report = Report {
            saved: 0,
            unchanged: 0,
            entries: vec![],
            skipped: 0,
        };
        let mut seen = std::collections::HashSet::new();
        let mut tx = if commit {
            Some(self.pool().begin_with("BEGIN IMMEDIATE").await?)
        } else {
            None
        };
        for (mut row, json) in rows {
            let Some(json) = json else {
                report.skipped += 1;
                report.entries.push(row);
                continue;
            };
            if row.name.is_empty()
                || row.address.is_empty()
                || row.address.len() > 4096
                || !seen.insert(row.address.clone())
            {
                row.address.truncate(
                    row.address
                        .char_indices()
                        .nth(256)
                        .map_or(row.address.len(), |v| v.0),
                );
                row.issue = Some("名称或地址缺失、过长或批次中重复，已跳过".into());
                report.skipped += 1;
            } else if compatible_only && row.issue.is_some() {
                report.skipped += 1;
            } else if let Some(t) = &mut tx {
                // BEGIN IMMEDIATE protects this lookup and both writes. An insert
                // need not prepare the update triggers that invalidate the FTS
                // index and old chapter jobs, and an unchanged rule is a no-op.
                let previous: Option<(String, i64, bool)> = sqlx::query_as(
                    "SELECT id,revision,raw_json=? FROM main.book_sources
                     WHERE root_id=(SELECT id FROM active_root) AND address=?",
                )
                .bind(json.as_ref())
                .bind(&row.address)
                .fetch_optional(&mut **t)
                .await?;
                let changed = match previous {
                    Some((_, _, true)) => None,
                    Some((id, revision, false)) => {
                        sqlx::query("UPDATE main.book_sources SET name=?,category=?,kind=?,searchable=?,issue=?,
                            previous_json=raw_json,raw_json=?,revision=revision+1,updated_at=?,enabled=0
                            WHERE id=? AND revision=? AND root_id=(SELECT id FROM active_root)")
                            .bind(&row.name).bind(&row.group).bind(row.kind).bind(row.searchable)
                            .bind(&row.issue).bind(json.as_ref()).bind(now_ms()).bind(&id).bind(revision)
                            .execute(&mut **t).await?;
                        Some((id, revision + 1))
                    }
                    None => {
                        let id = Uuid::new_v4().to_string();
                        sqlx::query("INSERT INTO main.book_sources(id,root_id,address,name,category,kind,searchable,issue,raw_json,updated_at)
                            VALUES(?,(SELECT id FROM active_root),?,?,?,?,?,?,?,?)")
                            .bind(&id).bind(&row.address).bind(&row.name).bind(&row.group).bind(row.kind)
                            .bind(row.searchable).bind(&row.issue).bind(json.as_ref()).bind(now_ms()).execute(&mut **t).await?;
                        Some((id, 1))
                    }
                };
                if let Some((id, revision)) = changed {
                    Self::write_profile(t, &id, revision, &row.capabilities).await?;
                    report.saved += 1;
                } else {
                    report.unchanged += 1;
                }
            }
            report.entries.push(row);
        }
        if let Some(tx) = tx {
            tx.commit().await?;
            self.publish("book-sources");
        }
        Ok(report)
    }

    pub async fn switch_source(&self, id: &str, enabled: bool, revision: i64) -> Result<()> {
        let result=sqlx::query("UPDATE book_sources SET enabled=? WHERE id=? AND root_id=(SELECT id FROM active_root) AND revision=? AND (issue IS NULL OR ?=0)")
            .bind(enabled).bind(id).bind(revision).bind(enabled).execute(self.pool()).await?;
        if result.rows_affected() == 0 {
            return Err(CoreError::conflict("书源已更新或规则不支持，请刷新后检查"));
        }
        self.discard_source_runtime(id).await;
        self.publish("book-sources");
        Ok(())
    }
    pub async fn remove_source(&self, id: &str) -> Result<()> {
        if sqlx::query(
            "DELETE FROM book_sources WHERE id=? AND root_id=(SELECT id FROM active_root)
            AND NOT EXISTS(SELECT 1 FROM online_books WHERE source_id=book_sources.id)",
        )
        .bind(id)
        .execute(self.pool())
        .await?
        .rows_affected()
            == 0
        {
            return Err(CoreError::conflict("书源不存在或仍有关联书籍，可先停用"));
        }
        self.discard_source_runtime(id).await;
        self.publish("book-sources");
        Ok(())
    }

    async fn discard_source_runtime(&self, id: &str) {
        self.inner.book_sources.catalogs.discard(id).await;
        self.inner
            .book_sources
            .hot
            .lock()
            .await
            .retain(|(key, _, _)| key != id);
    }

    async fn engine(&self, id: &str) -> Result<(i64, Arc<Definition>)> {
        let slots = &self.inner.book_sources.compiling;
        let _guard = slots[browse::stripe(id, slots.len())].lock().await;
        let revision:i64=sqlx::query_scalar("SELECT revision FROM book_sources WHERE id=? AND enabled=1 AND root_id=(SELECT id FROM active_root)")
            .bind(id).fetch_optional(self.pool()).await?.ok_or_else(absent)?;
        let mut cache = self.inner.book_sources.hot.lock().await;
        if let Some((_, _, engine)) = cache.iter().find(|(s, r, _)| s == id && *r == revision) {
            return Ok((revision, engine.clone()));
        }
        drop(cache);
        let raw:String=sqlx::query_scalar("SELECT raw_json FROM book_sources WHERE id=? AND enabled=1 AND revision=? AND root_id=(SELECT id FROM active_root)")
            .bind(id).bind(revision).fetch_optional(self.pool()).await?.ok_or_else(absent)?;
        let engine = tokio::task::spawn_blocking(move || {
            Definition::compile(&serde_json::from_str(&raw)?)
                .map(Arc::new)
                .map_err(issue)
        })
        .await
        .map_err(|_| issue("编译规则失败"))??;
        cache = self.inner.book_sources.hot.lock().await;
        cache.retain(|(s, _, _)| s != id);
        cache.push_front((id.into(), revision, engine.clone()));
        cache.truncate(12);
        Ok((revision, engine))
    }
}
