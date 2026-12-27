//! Durable intent for a filesystem change followed by an SQLite transaction.
use super::access;
use crate::{models::AccessScope, AppService, CoreError};
use sqlx::Row;

impl AppService {
    pub(crate) async fn begin_file_operation(
        &self,
        old: &str,
        new: Option<&str>,
    ) -> Result<String, CoreError> {
        self.record_file_operation(old, new, None).await
    }

    pub(crate) async fn record_file_operation(
        &self,
        old: &str,
        new: Option<&str>,
        replacement_job_id: Option<&str>,
    ) -> Result<String, CoreError> {
        let id = uuid::Uuid::new_v4().to_string();
        sqlx::query("INSERT INTO file_operations(id,root_id,old_path,new_path,replacement_job_id) VALUES(?,(SELECT id FROM active_root),?,?,?)")
            .bind(&id).bind(old).bind(new).bind(replacement_job_id).execute(&self.inner.pool).await?;
        Ok(id)
    }

    pub(crate) async fn finish_file_operation(
        &self,
        id: &str,
        result: std::io::Result<()>,
    ) -> Result<(), CoreError> {
        if let Err(err) = result {
            sqlx::query("DELETE FROM file_operations WHERE id=?")
                .bind(id)
                .execute(&self.inner.pool)
                .await?;
            self.mark_library_scan_stale().await?;
            return Err(if err.kind() == std::io::ErrorKind::AlreadyExists {
                CoreError::conflict("目标名称已被占用")
            } else {
                err.into()
            });
        }
        if let Err(err) = self.apply_file_operation(id).await {
            tracing::error!(%err, id, "pending file metadata repair");
            self.mark_library_scan_stale().await?;
            self.publish("library");
            self.publish("files");
            return Err(CoreError::conflict(
                "磁盘操作已完成，关联信息待恢复，请勿重复操作",
            ));
        }
        Ok(())
    }

    async fn apply_file_operation(&self, id: &str) -> Result<(), CoreError> {
        let mut tx = self.inner.pool.begin_with("BEGIN IMMEDIATE").await?;
        let row=sqlx::query("SELECT old_path,new_path,replacement_job_id FROM file_operations WHERE id=? AND root_id=(SELECT id FROM active_root)")
            .bind(id).fetch_one(&mut *tx).await?;
        let old: String = row.try_get("old_path")?;
        let new: Option<String> = row.try_get("new_path")?;
        let replacement: Option<String> = row.try_get("replacement_job_id")?;
        if let (Some(job_id), Some(destination)) = (&replacement, &new) {
            // The same transaction also repairs a completed rename after a crash.
            sqlx::query("UPDATE download_history SET file_rel=?,file_name=?,replacement_note='已替换旧文件' WHERE id=? AND file_rel=? AND replace_path=? AND status='done'")
                .bind(destination).bind(destination.rsplit('/').next()).bind(job_id).bind(&old).bind(destination).execute(&mut *tx).await?;
        }
        // Compare exact components. SQL LIKE would treat '%' and '_' as wildcards.
        for table in ["file_links", "file_tags"] {
            let remove=format!("DELETE FROM {table} WHERE root_id=(SELECT id FROM active_root) AND (file_rel=?1 OR substr(file_rel,1,length(?1)+1)=?1||'/')");
            if let Some(destination) = &new {
                sqlx::query(&remove)
                    .bind(destination)
                    .execute(&mut *tx)
                    .await?;
                let update=format!("UPDATE {table} SET file_rel=?2||substr(file_rel,length(?1)+1), file_key=?2||substr(file_rel,length(?1)+1)
                    WHERE root_id=(SELECT id FROM active_root) AND (file_rel=?1 OR substr(file_rel,1,length(?1)+1)=?1||'/')");
                sqlx::query(&update)
                    .bind(&old)
                    .bind(destination)
                    .execute(&mut *tx)
                    .await?;
            } else {
                sqlx::query(&remove).bind(&old).execute(&mut *tx).await?;
            }
        }
        for path in std::iter::once(&old).chain(new.iter()) {
            // The '/' prefix range ends just before '0' in SQLite BINARY order.
            // Both lookups use the unique (root_id,path) index.
            sqlx::query(
                "DELETE FROM library_files WHERE root_id=(SELECT id FROM active_root) AND path=?",
            )
            .bind(path)
            .execute(&mut *tx)
            .await?;
            sqlx::query("DELETE FROM library_files WHERE root_id=(SELECT id FROM active_root) AND path>=?1||'/' AND path<?1||'0'")
                .bind(path).execute(&mut *tx).await?;
        }
        sqlx::query("DELETE FROM file_operations WHERE id=?")
            .bind(id)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(())
    }

    pub(crate) async fn repair_file_operations(&self) -> Result<(), CoreError> {
        let ctx = self.access_context(AccessScope::Remote);
        let rows=sqlx::query("SELECT id,old_path,new_path,replacement_job_id FROM file_operations WHERE root_id=(SELECT id FROM active_root) ORDER BY rowid")
            .fetch_all(&self.inner.pool).await?;
        for row in rows {
            let id: String = row.try_get("id")?;
            let old: String = row.try_get("old_path")?;
            let new: Option<String> = row.try_get("new_path")?;
            let exists = |p: &str| -> Option<bool> {
                let (base, rel) = if let Some(s) = p.strip_prefix(access::REMOTE_ROOT_PREFIX) {
                    let (id, rel) = s.split_once('/')?;
                    (
                        &ctx.remote_roots.iter().find(|root| root.id == id)?.path,
                        rel,
                    )
                } else {
                    (&ctx.primary_root, p)
                };
                if !base.is_dir() {
                    return None;
                }
                base.join(super::paths::normalize_rel(rel).ok()?)
                    .try_exists()
                    .ok()
            };
            let replacement: Option<String> = row.try_get("replacement_job_id")?;
            match (exists(&old), new.as_deref().map(exists)) {
                // Both files still exist if interrupted before the atomic replacement.
                // Keep them both. Recovery must never replay a destructive rename.
                (Some(true), Some(Some(true))) if replacement.is_some() => {
                    sqlx::query("DELETE FROM file_operations WHERE id=?")
                        .bind(&id)
                        .execute(&self.inner.pool)
                        .await?;
                }
                (Some(false), None | Some(Some(true))) => self.apply_file_operation(&id).await?,
                (Some(true), None | Some(Some(false))) => {
                    sqlx::query("DELETE FROM file_operations WHERE id=?")
                        .bind(&id)
                        .execute(&self.inner.pool)
                        .await?;
                }
                _ => tracing::warn!(id, "file operation requires manual reconciliation"),
            }
        }
        Ok(())
    }
}
