//! Safe file mutations: folders, uploads, text editing, rename and delete.
//!
//! Mutations are restricted to managed shared roots (primary root + configured
//! extra roots) even for local callers; arbitrary local absolute paths remain
//! read-only. Remote callers already can only resolve managed roots.

use super::commit;
use crate::error::CoreError;
use crate::models::*;
use crate::modules::files::access::{self, AccessContext, SpaceKind};
use crate::modules::files::paths::{file_kind_from_name, validate_entry_name};
use crate::service::AppService;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

pub const MAX_TEXT_EDIT_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_UPLOAD_BYTES: usize = 256 * 1024 * 1024;

pub(super) fn modified_ms(meta: &std::fs::Metadata) -> Millis {
    meta.modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_millis() as Millis)
        .unwrap_or(0)
}

fn split_parent_and_name(raw: &str) -> Result<(String, String), CoreError> {
    let normalized = raw.replace('\\', "/");
    if normalized.is_empty() {
        return Err(CoreError::bad_request("路径不能为空"));
    }
    if normalized.ends_with('/') {
        return Err(CoreError::bad_request("路径必须以文件名或文件夹名结尾"));
    }
    let (parent, name) = match normalized.rsplit_once('/') {
        Some((parent, name)) => (parent.to_string(), name.to_string()),
        None => (String::new(), normalized.clone()),
    };
    let parent = if parent.is_empty() && normalized.starts_with('/') {
        "/".to_string()
    } else if parent.len() == 2 && parent.as_bytes()[1] == b':' {
        format!("{parent}/")
    } else {
        parent
    };
    validate_entry_name(&name)?;
    Ok((parent, name))
}

struct StagedWrite {
    target: PathBuf,
    temp: tempfile::TempPath,
    size: u64,
    overwrite: bool,
    expected: Option<String>,
}

impl AppService {
    pub(super) async fn resolve_parent_dir_name(
        &self,
        scope: AccessScope,
        parent_raw: &str,
        name: &str,
    ) -> Result<(AccessContext, PathBuf, String), CoreError> {
        validate_entry_name(name)?;
        let ctx = self.access_context(scope);
        let ctx_task = ctx.clone();
        let parent_owned = parent_raw.to_string();
        let parent =
            tokio::task::spawn_blocking(move || access::resolve_dir_path(&ctx_task, &parent_owned))
                .await
                .map_err(|error| CoreError::bad_request(format!("读取目录失败：{error}")))??;
        if parent.kind == SpaceKind::Locations {
            return Err(CoreError::forbidden("不能在该位置创建或修改文件"));
        }
        let parent_canonical = parent
            .canonical
            .clone()
            .ok_or_else(|| CoreError::not_found("目录不存在或无法访问"))?;
        if !access::is_writable_path(&ctx, &parent_canonical) {
            return Err(CoreError::forbidden(
                "仅可修改共享空间或已配置共享路径内的文件",
            ));
        }
        let target = parent_canonical.join(name);
        if !access::is_writable_path(&ctx, &target) {
            return Err(CoreError::forbidden("共享根下不能使用虚拟位置名称"));
        }
        let logical_path = access::join_logical(&parent.logical, name);
        if logical_path.len() > 4096 {
            return Err(CoreError::bad_request("路径过长"));
        }
        Ok((ctx, target, logical_path))
    }

    async fn resolve_existing_for_write(
        &self,
        scope: AccessScope,
        raw: &str,
    ) -> Result<(AccessContext, access::ResolvedFile), CoreError> {
        let ctx = self.access_context(scope);
        let ctx_task = ctx.clone();
        let raw_owned = raw.to_string();
        let resolved =
            tokio::task::spawn_blocking(move || access::resolve_any_path(&ctx_task, &raw_owned))
                .await
                .map_err(|error| CoreError::bad_request(format!("读取文件失败：{error}")))??;
        // Reject a final directory entry that resolves to a different object.
        // In particular a symlink must never cause deletion of its target.
        if !access::managed_roots(&ctx).contains(&resolved.canonical) {
            let (parent, name) = split_parent_and_name(raw)?;
            if let Some(dir) = access::resolve_dir_path(&ctx, &parent)?.canonical {
                let meta = std::fs::symlink_metadata(dir.join(name))?;
                if meta.file_type().is_symlink() {
                    return Err(CoreError::forbidden("不支持修改符号链接"));
                }
            }
        }
        if !access::is_writable_path(&ctx, &resolved.canonical) {
            return Err(CoreError::forbidden(
                "仅可修改共享空间或已配置共享路径内的文件",
            ));
        }
        Ok((ctx, resolved))
    }

    fn ensure_not_managed_root(ctx: &AccessContext, canonical: &Path) -> Result<(), CoreError> {
        if access::managed_roots(ctx)
            .iter()
            .any(|root| root.starts_with(canonical))
        {
            return Err(CoreError::forbidden("不能修改或删除共享根目录"));
        }
        Ok(())
    }

    pub(super) async fn after_file_mutation(
        &self,
        change: Option<(&Path, bool)>,
    ) -> Result<(), CoreError> {
        #[cfg(feature = "library")]
        let indexed = if let Some((path, removed)) = change {
            self.index_file_change(path, removed)
                .await
                .unwrap_or_else(|error| {
                    tracing::warn!(%error,"incremental indexing deferred");
                    false
                })
        } else {
            false
        };
        #[cfg(not(feature = "library"))]
        let indexed = {
            let _ = change;
            false
        };
        if !indexed {
            self.mark_library_scan_stale().await?;
        }
        self.publish("files");
        self.publish("library");
        Ok(())
    }

    pub async fn create_folder_scoped(
        &self,
        scope: AccessScope,
        parent_path: &str,
        name: &str,
    ) -> Result<FileWriteResponse, CoreError> {
        let _guard = self.inner.file_mutations.lock().await;
        self.ensure_running()?;
        let (_ctx, target, logical) = self
            .resolve_parent_dir_name(scope, parent_path, name)
            .await?;
        let (size, modified_at) = tokio::task::spawn_blocking(move || {
            if std::fs::symlink_metadata(&target).is_ok() {
                return Err(CoreError::conflict("同名文件或文件夹已存在"));
            }
            std::fs::create_dir(&target)?;
            let meta = std::fs::metadata(&target)?;
            Ok::<(u64, Millis), CoreError>((0, modified_ms(&meta)))
        })
        .await
        .map_err(|error| CoreError::bad_request(format!("创建文件夹失败：{error}")))??;
        self.after_file_mutation(None).await?;
        Ok(FileWriteResponse {
            path: logical,
            size,
            modified_at,
        })
    }

    pub async fn upload_file_scoped(
        &self,
        scope: AccessScope,
        parent_path: &str,
        name: &str,
        overwrite: bool,
        bytes: Vec<u8>,
    ) -> Result<FileWriteResponse, CoreError> {
        self.upload_stream_scoped(scope, parent_path, name, overwrite, &bytes[..])
            .await
    }

    pub async fn upload_stream_scoped(
        &self,
        scope: AccessScope,
        parent_path: &str,
        name: &str,
        overwrite: bool,
        reader: impl tokio::io::AsyncRead + Unpin,
    ) -> Result<FileWriteResponse, CoreError> {
        let _slot = self
            .inner
            .uploads
            .acquire()
            .await
            .map_err(|_| CoreError::conflict("服务正在关闭"))?;
        let (_, target, _) = self
            .resolve_parent_dir_name(scope, parent_path, name)
            .await?;
        let (temp, size) = commit::stage(&target, reader, MAX_UPLOAD_BYTES as u64).await?;
        self.commit_staged(
            scope,
            parent_path,
            name,
            StagedWrite {
                target,
                temp,
                size,
                overwrite,
                expected: None,
            },
        )
        .await
    }

    async fn commit_staged(
        &self,
        scope: AccessScope,
        parent: &str,
        name: &str,
        write: StagedWrite,
    ) -> Result<FileWriteResponse, CoreError> {
        let _guard = self.inner.file_mutations.lock().await;
        self.ensure_running()?;
        let (_, target, path) = self.resolve_parent_dir_name(scope, parent, name).await?;
        if target != write.target || self.inner.shutdown.is_cancelled() {
            return Err(CoreError::conflict("目标目录已变更"));
        }
        let size = write.size;
        let indexed_path = target.clone();
        let meta = tokio::task::spawn_blocking(move || {
            commit::publish(
                write.temp,
                &target,
                write.overwrite,
                write.expected.as_deref(),
            )
        })
        .await
        .map_err(std::io::Error::other)??;
        self.after_file_mutation(Some((&indexed_path, false)))
            .await?;
        Ok(FileWriteResponse {
            path,
            size,
            modified_at: modified_ms(&meta),
        })
    }

    pub async fn read_text_file_scoped(
        &self,
        scope: AccessScope,
        raw_path: &str,
    ) -> Result<FileTextContent, CoreError> {
        let (parent, name) = split_parent_and_name(raw_path)?;
        if file_kind_from_name(&name) != "text" {
            return Err(CoreError::bad_request("该文件不是可编辑的文本文件"));
        }
        let (_ctx, target, logical) = self.resolve_parent_dir_name(scope, &parent, &name).await?;
        let (content, size, modified_at) = tokio::task::spawn_blocking(move || {
            let link_meta = std::fs::symlink_metadata(&target)
                .map_err(|_| CoreError::not_found("文件不存在"))?;
            if link_meta.file_type().is_symlink() {
                return Err(CoreError::forbidden("不支持编辑符号链接文件"));
            }
            if !link_meta.is_file() {
                return Err(CoreError::bad_request("目标不是普通文件"));
            }
            if link_meta.len() > MAX_TEXT_EDIT_BYTES as u64 {
                return Err(CoreError::bad_request("文件超过 2 MB，无法在线编辑"));
            }
            let bytes = std::fs::read(&target)?;
            let content = String::from_utf8(bytes)
                .map_err(|_| CoreError::bad_request("文件不是有效的 UTF-8 文本"))?;
            let meta = std::fs::metadata(&target)?;
            Ok::<(String, u64, Millis), CoreError>((content, meta.len(), modified_ms(&meta)))
        })
        .await
        .map_err(|error| CoreError::bad_request(format!("读取文本文件失败：{error}")))??;
        Ok(FileTextContent {
            path: logical,
            version: commit::version(content.as_bytes()),
            content,
            size,
            modified_at,
        })
    }

    pub async fn write_text_file_scoped(
        &self,
        scope: AccessScope,
        req: FileTextWriteRequest,
    ) -> Result<FileWriteResponse, CoreError> {
        if req.content.len() > MAX_TEXT_EDIT_BYTES {
            return Err(CoreError::bad_request("文本内容超过 2 MB，无法在线保存"));
        }
        let (parent, name) = split_parent_and_name(&req.path)?;
        if file_kind_from_name(&name) != "text" {
            return Err(CoreError::bad_request(
                "仅支持新建或编辑 .txt、.md、.json 等文本文件",
            ));
        }
        let (_, target, _) = self.resolve_parent_dir_name(scope, &parent, &name).await?;
        if req.overwrite && req.expected_version.is_none() {
            return Err(CoreError::conflict(
                "覆盖文本需要读取原文件版本，请重新打开文件",
            ));
        }
        let (temp, size) =
            commit::stage(&target, req.content.as_bytes(), MAX_TEXT_EDIT_BYTES as u64).await?;
        self.commit_staged(
            scope,
            &parent,
            &name,
            StagedWrite {
                target,
                temp,
                size,
                overwrite: req.overwrite,
                expected: req.expected_version,
            },
        )
        .await
    }

    pub async fn rename_entry_scoped(
        &self,
        scope: AccessScope,
        raw_path: &str,
        new_name: &str,
    ) -> Result<FileWriteResponse, CoreError> {
        validate_entry_name(new_name)?;
        let _guard = self.inner.file_mutations.lock().await;
        self.ensure_running()?;
        let (ctx, resolved) = self.resolve_existing_for_write(scope, raw_path).await?;
        Self::ensure_not_managed_root(&ctx, &resolved.canonical)?;
        let source = resolved.canonical.clone();
        let old_logical = resolved.logical.clone();
        let old_name = source
            .file_name()
            .map(|value| value.to_string_lossy().to_string())
            .unwrap_or_default();
        let current_meta = std::fs::metadata(&source)?;
        if old_name == new_name {
            return Ok(FileWriteResponse {
                path: old_logical,
                size: if current_meta.is_file() {
                    current_meta.len()
                } else {
                    0
                },
                modified_at: modified_ms(&current_meta),
            });
        }
        let parent = source
            .parent()
            .ok_or_else(|| CoreError::forbidden("不能重命名该路径"))?
            .to_path_buf();
        let destination = parent.join(new_name);
        let indexed_path = destination.clone();
        let new_name_owned = new_name.to_string();
        let new_logical = access::join_logical(
            &access::parent_logical_path(&old_logical).unwrap_or_default(),
            &new_name_owned,
        );
        if new_logical.len() > 4096 {
            return Err(CoreError::bad_request("路径过长"));
        }
        let old_key = access::managed_path(&ctx, &source)
            .ok_or_else(|| CoreError::forbidden("路径不在共享目录内"))?;
        let new_key = access::managed_path(&ctx, &destination)
            .ok_or_else(|| CoreError::forbidden("路径不在共享目录内"))?;
        let op = self.begin_file_operation(&old_key, Some(&new_key)).await?;
        let result =
            tokio::task::spawn_blocking(move || super::commit::rename_new(&source, &destination))
                .await
                .map_err(std::io::Error::other)?;
        self.finish_file_operation(&op, result).await?;
        let size = if current_meta.is_file() {
            current_meta.len()
        } else {
            0
        };
        let modified_at = modified_ms(&current_meta);
        self.after_file_mutation(
            current_meta
                .is_file()
                .then_some((indexed_path.as_path(), false)),
        )
        .await?;
        Ok(FileWriteResponse {
            path: new_logical,
            size,
            modified_at,
        })
    }

    pub async fn delete_entry_scoped(
        &self,
        scope: AccessScope,
        raw_path: &str,
    ) -> Result<FileDeleteResponse, CoreError> {
        let _guard = self.inner.file_mutations.lock().await;
        self.ensure_running()?;
        let (ctx, resolved) = self.resolve_existing_for_write(scope, raw_path).await?;
        Self::ensure_not_managed_root(&ctx, &resolved.canonical)?;
        let source = resolved.canonical.clone();
        let logical = resolved.logical.clone();
        let removed_file = std::fs::symlink_metadata(&source)?.is_file();
        let old_key = access::managed_path(&ctx, &source)
            .ok_or_else(|| CoreError::forbidden("路径不在共享目录内"))?;
        let op = self.begin_file_operation(&old_key, None).await?;
        let result = tokio::task::spawn_blocking(move || {
            if source.is_dir() {
                std::fs::remove_dir_all(source)
            } else {
                std::fs::remove_file(source)
            }
        })
        .await
        .map_err(std::io::Error::other)?;
        self.finish_file_operation(&op, result).await?;
        self.after_file_mutation(removed_file.then_some((resolved.canonical.as_path(), true)))
            .await?;
        Ok(FileDeleteResponse {
            path: logical,
            removed: true,
        })
    }
}
