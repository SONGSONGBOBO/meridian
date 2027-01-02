//! Workspace-scoped, conditional writes for shared book rules. The normal
//! local importer intentionally upserts by address, which is unsafe here.
use super::{issue, AppService, CoreError, Result};
use crate::models::now_ms;
use meridian_book_source::portable;
use serde_json::Value;
use std::collections::HashMap;
use uuid::Uuid;

const CHANGED: &str = "本机书源已变更、删除或不可同步，请刷新后重试";
const INVALID: &str = "书源规则不可同步";
const DUPLICATE: &str = "本机已有相同地址的书源，请核对后再同步";

// Cache only the eligibility decision, never definitions, names or secrets.
pub(super) type Checks = HashMap<(String, i64), Option<String>>;

pub struct SyncBookSource {
    pub id: String,
    pub name: String,
    pub revision: i64,
    pub enabled: bool,
    pub blocked: Option<String>,
    pub search_errors: i64,
}

pub fn validate_sync_book_rule(rule: &Value) -> std::result::Result<(), String> {
    portable::validate(rule).map(|_| ())
}

impl AppService {
    pub async fn sync_book_sources(&self) -> Result<Vec<SyncBookSource>> {
        let sources = self.book_sources(true).await?;
        let mut checks = self.inner.book_sources.sync_checks.lock().await;
        let mut current = Checks::new();
        let mut missing = vec![];
        for source in &sources {
            let key = (source.id.clone(), source.revision);
            let caps = &source.summary.capabilities;
            if caps.private {
                current.insert(key, Some("私密书源仅限本机使用".into()));
            } else if source.summary.issue.is_some()
                || caps.explore_issue.is_some()
                || !portable::public_label(&source.summary.name)
            {
                current.insert(key, Some(INVALID.into()));
            } else if let Some(checked) = checks.get(&key) {
                current.insert(key, checked.clone());
            } else {
                missing.push(&source.id);
            }
        }
        // The stored profile already contains the compiler verdict. Inspect
        // extension fields once per revision, in bounded batches off the UI.
        for ids in missing.chunks(32) {
            let batch: Vec<(String, i64, String)> = sqlx::query_as(
                "SELECT s.id,s.revision,s.raw_json FROM book_sources s
                 JOIN book_source_profiles p ON p.source_id=s.id AND p.revision=s.revision
                 WHERE s.root_id=(SELECT id FROM active_root) AND s.issue IS NULL AND p.private=0
                 AND s.id IN (SELECT value FROM json_each(?))",
            )
            .bind(serde_json::to_string(ids)?)
            .fetch_all(self.pool())
            .await?;
            let verdicts = tokio::task::spawn_blocking(move || {
                batch
                    .into_iter()
                    .map(|(id, rev, json)| {
                        let blocked = serde_json::from_str(&json)
                            .map_err(|_| INVALID.to_owned())
                            .and_then(portable::project)
                            .err();
                        ((id, rev), blocked)
                    })
                    .collect::<Vec<_>>()
            })
            .await
            .map_err(|_| issue(INVALID))?;
            current.extend(verdicts);
        }
        *checks = current;
        Ok(sources
            .into_iter()
            .map(|source| {
                let blocked = checks
                    .get(&(source.id.clone(), source.revision))
                    .cloned()
                    .unwrap_or_else(|| Some(CHANGED.into()));
                SyncBookSource {
                    id: source.id,
                    name: if blocked.is_some() {
                        "仅本机书源".into()
                    } else {
                        source.summary.name
                    },
                    revision: source.revision,
                    enabled: source.enabled,
                    blocked,
                    search_errors: source.errors,
                }
            })
            .collect())
    }

    async fn current_sync_rule(&self, id: &str) -> Result<(i64, String)> {
        self.ensure_source_profiles().await?;
        sqlx::query_as(
            "SELECT s.revision,s.raw_json FROM book_sources s
             JOIN book_source_profiles p ON p.source_id=s.id AND p.revision=s.revision
             WHERE s.root_id=(SELECT id FROM active_root) AND s.id=? AND p.private=0
             AND s.issue IS NULL AND json_extract(p.features,'$.exploreIssue') IS NULL",
        )
        .bind(id)
        .fetch_optional(self.pool())
        .await?
        .ok_or_else(|| CoreError::conflict(CHANGED))
    }

    pub async fn export_sync_book_rule(&self, id: &str) -> Result<Value> {
        let (_, json) = self.current_sync_rule(id).await?;
        let public = portable::project(serde_json::from_str(&json)?).map_err(issue)?;
        validate_sync_book_rule(&public).map_err(issue)?;
        Ok(public)
    }

    pub async fn apply_sync_book_rule(
        &self,
        id: Option<&str>,
        expected: Option<i64>,
        rule: Value,
    ) -> Result<SyncBookSource> {
        let before = match (id, expected) {
            (None, None) => None,
            (Some(id), Some(rev)) => {
                let (current, raw) = self.current_sync_rule(id).await?;
                if current != rev {
                    return Err(CoreError::conflict(CHANGED));
                }
                Some(raw)
            }
            _ => return Err(CoreError::conflict(CHANGED)),
        };
        let permit = self
            .inner
            .book_sources
            .imports
            .clone()
            .acquire_owned()
            .await
            .map_err(|_| issue(INVALID))?;
        // Compile before obtaining the SQLite writer lock. A later compare and
        // swap protects against ordinary edits, competing peers and deletion.
        let (summary, json, unchanged) = tokio::task::spawn_blocking(move || -> Result<_> {
            let _permit = permit;
            let local = before
                .as_deref()
                .map(serde_json::from_str::<Value>)
                .transpose()?;
            let (summary, value) = portable::prepare(local.as_ref(), rule).map_err(issue)?;
            let unchanged = local.as_ref() == Some(&value);
            let json = serde_json::to_string(&value)?;
            if json.len() > 256 * 1024 {
                return Err(issue("书源规则超过 256 KiB"));
            }
            Ok((summary, json, unchanged))
        })
        .await
        .map_err(|_| issue(INVALID))??;
        let id = id
            .map(str::to_owned)
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        let mut tx = self.pool().begin_with("BEGIN IMMEDIATE").await?;
        let revision = if let Some(revision) = expected {
            let (enabled, errors): (bool, i64) = sqlx::query_as(
                "SELECT s.enabled,coalesce(h.failures,0) FROM book_sources s
                 JOIN book_source_profiles p ON p.source_id=s.id AND p.revision=s.revision
                 LEFT JOIN book_source_health h ON h.source_id=s.id AND h.action='search'
                 WHERE s.id=? AND s.root_id=(SELECT id FROM active_root) AND s.revision=?
                 AND s.address=? AND p.private=0 AND s.issue IS NULL",
            )
            .bind(&id)
            .bind(revision)
            .bind(&summary.address)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or_else(|| CoreError::conflict(CHANGED))?;
            if unchanged {
                tx.commit().await?;
                return Ok(SyncBookSource {
                    id,
                    name: summary.name,
                    revision,
                    enabled,
                    blocked: None,
                    search_errors: errors,
                });
            }
            // book_match_revision normally invalidates all choices. For this
            // exact same site, carry forward only local links for the verified
            // revision. No peer can send, create or reassign a book link.
            sqlx::query(
                "CREATE TEMP TABLE sync_book_links AS
                SELECT root_id,source_id,url,work_id,book_id,confirmed_at FROM book_work_sources
                WHERE source_id=? AND root_id=(SELECT id FROM active_root) AND revision=?",
            )
            .bind(&id)
            .bind(revision)
            .execute(&mut *tx)
            .await?;
            let next: i64 = sqlx::query_scalar(
                "UPDATE book_sources SET name=?,category=?,kind=?,searchable=?,previous_json=raw_json,
                 raw_json=?,revision=revision+1,updated_at=?,enabled=0
                 WHERE id=? AND root_id=(SELECT id FROM active_root) AND revision=? RETURNING revision",
            ).bind(&summary.name).bind(&summary.group).bind(summary.kind).bind(summary.searchable)
                .bind(&json).bind(now_ms()).bind(&id).bind(revision)
                .fetch_one(&mut *tx).await?;
            sqlx::query("INSERT INTO book_work_sources(root_id,source_id,url,work_id,book_id,revision,confirmed_at)
                SELECT root_id,source_id,url,work_id,book_id,?,confirmed_at FROM temp.sync_book_links")
                .bind(next).execute(&mut *tx).await?;
            sqlx::query("DROP TABLE temp.sync_book_links")
                .execute(&mut *tx)
                .await?;
            next
        } else {
            let key = portable::address_key(&summary.address).ok_or_else(|| issue(INVALID))?;
            let addresses: Vec<String> = sqlx::query_scalar(
                "SELECT address FROM book_sources WHERE root_id=(SELECT id FROM active_root)",
            )
            .fetch_all(&mut *tx)
            .await?;
            if addresses
                .iter()
                .any(|s| portable::address_key(s).as_ref() == Some(&key))
            {
                return Err(CoreError::conflict(DUPLICATE));
            }
            sqlx::query("INSERT INTO book_sources(id,root_id,address,name,category,kind,searchable,raw_json,updated_at,enabled)
                VALUES(?,(SELECT id FROM active_root),?,?,?,?,?,?,?,0)")
                .bind(&id).bind(&summary.address).bind(&summary.name).bind(&summary.group)
                .bind(summary.kind).bind(summary.searchable).bind(&json).bind(now_ms())
                .execute(&mut *tx).await?;
            1
        };
        Self::write_profile(&mut tx, &id, revision, &summary.capabilities).await?;
        tx.commit().await?;
        self.discard_source_runtime(&id).await;
        // Both the reader and the shared-group worker listen for this event.
        self.publish("book-sources");
        Ok(SyncBookSource {
            id,
            name: summary.name,
            revision,
            enabled: false,
            blocked: None,
            search_errors: 0,
        })
    }
}
