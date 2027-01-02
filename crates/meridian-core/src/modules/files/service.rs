//! `AppService` methods for the file module.

use crate::error::CoreError;
use crate::models::{
    AccessScope, CoverCacheStats, DirListing, FileFacets, FileListing, FileTagsResponse,
    SearchOptions, SearchResponse,
};
use crate::modules::files::access::{self, AccessContext};
use crate::modules::files::paths::is_link_or_reparse;
use crate::modules::files::{listing, tags};
use crate::service::AppService;
use std::path::PathBuf;

impl AppService {
    /// Request-local view. Never mutate the shared remote-root list or the primary root.
    pub fn with_directory_roots(&self, roots: std::sync::Arc<Vec<access::RemoteRoot>>) -> Self {
        Self {
            inner: self.inner.clone(),
            directory_roots: Some(roots),
        }
    }

    pub(crate) fn access_context(&self, scope: AccessScope) -> AccessContext {
        let remote_roots = self.directory_roots.as_deref().cloned().unwrap_or_else(|| {
            self.inner
                .remote_roots
                .read()
                .unwrap_or_else(|error| error.into_inner())
                .clone()
        });
        let mut ctx = AccessContext::new(
            scope,
            self.inner.root.clone(),
            access::primary_display_name(&self.inner.root),
            remote_roots,
        );
        ctx.cache = self.inner.browse.clone();
        if self.directory_roots.is_some() {
            ctx.scope = AccessScope::Remote;
            ctx.directories_only = true;
        }
        ctx
    }

    pub async fn list_files(
        &self,
        rel: &str,
        sort: Option<&str>,
        tag: Option<&str>,
        author: Option<&str>,
    ) -> Result<FileListing, CoreError> {
        self.list_files_scoped(AccessScope::Remote, rel, sort, tag, author)
            .await
    }

    pub async fn list_files_scoped(
        &self,
        scope: AccessScope,
        rel: &str,
        sort: Option<&str>,
        tag: Option<&str>,
        author: Option<&str>,
    ) -> Result<FileListing, CoreError> {
        let ctx = self.access_context(scope);
        listing::list_files_scoped(&self.inner.pool, &ctx, rel, sort, tag, author).await
    }

    pub async fn list_files_page(
        &self,
        scope: AccessScope,
        rel: &str,
        sort: Option<&str>,
        tag: Option<&str>,
        author: Option<&str>,
        page: listing::FilePage,
    ) -> Result<FileListing, CoreError> {
        listing::list_page(
            &self.inner.pool,
            &self.access_context(scope),
            rel,
            sort,
            tag,
            author,
            page,
        )
        .await
    }

    pub async fn list_media_folder_page(
        &self,
        scope: AccessScope,
        rel: &str,
        kind: &str,
        around: Option<&str>,
        limit: usize,
        offset: usize,
    ) -> Result<FileListing, CoreError> {
        let ctx = self.access_context(scope);
        listing::list_media_folder_page(&self.inner.pool, &ctx, rel, kind, around, limit, offset)
            .await
    }

    pub async fn search_files(
        &self,
        rel: &str,
        query: &str,
        limit: usize,
    ) -> Result<SearchResponse, CoreError> {
        self.search_files_scoped(AccessScope::Remote, rel, query, limit)
            .await
    }

    pub async fn search_files_scoped(
        &self,
        scope: AccessScope,
        rel: &str,
        query: &str,
        limit: usize,
    ) -> Result<SearchResponse, CoreError> {
        let ctx = self.access_context(scope);
        listing::search_files_scoped(&self.inner.pool, &ctx, rel, query, limit).await
    }

    pub async fn search_files_with_engine(
        &self,
        scope: AccessScope,
        options: SearchOptions,
    ) -> Result<SearchResponse, CoreError> {
        let ctx = self.access_context(scope);
        let wants_index = scope == AccessScope::Local
            && matches!(
                options.engine.trim().to_ascii_lowercase().as_str(),
                "" | "auto" | "index"
            );
        let active_index = if wants_index {
            self.active_file_index().await
        } else {
            None
        };
        crate::modules::files::find::query::search_files(
            &self.inner.pool,
            &ctx,
            &self.inner.config.data_dir,
            active_index,
            options,
        )
        .await
    }

    pub fn refresh_file_cache(&self) {
        self.inner.browse.clear();
    }

    pub async fn cover_cache_stats(&self) -> Result<CoverCacheStats, CoreError> {
        let cache_dir = self.inner.config.data_dir.join("thumb-cache");
        tokio::task::spawn_blocking(move || count_cover_cache(&cache_dir))
            .await
            .map_err(|error| CoreError::bad_request(format!("统计封面缓存失败: {error}")))
    }

    pub async fn file_facets(&self) -> Result<FileFacets, CoreError> {
        self.file_facets_scoped(AccessScope::Remote).await
    }

    pub async fn file_facets_scoped(&self, scope: AccessScope) -> Result<FileFacets, CoreError> {
        if self.directory_roots.is_some() {
            return Ok(FileFacets {
                tags: vec![],
                authors: vec![],
            });
        }
        let roots = self
            .remote_root_infos()
            .into_iter()
            .map(|r| format!("@root/{}/", r.id))
            .collect::<Vec<_>>();
        listing::scoped_facets(&self.inner.pool, &roots, scope == AccessScope::Local).await
    }

    /// List only directories under `rel`, using the same root confinement and
    /// error semantics as file listings.
    pub async fn list_directories(&self, rel: &str) -> Result<DirListing, CoreError> {
        self.list_directories_scoped(AccessScope::Remote, rel).await
    }

    pub async fn list_directories_scoped(
        &self,
        scope: AccessScope,
        rel: &str,
    ) -> Result<DirListing, CoreError> {
        let ctx = self.access_context(scope);
        listing::list_directories_scoped(&ctx, rel).await
    }

    pub async fn get_file_tags(&self, rel: &str) -> Result<FileTagsResponse, CoreError> {
        self.get_file_tags_scoped(AccessScope::Remote, rel).await
    }

    pub async fn get_file_tags_scoped(
        &self,
        scope: AccessScope,
        rel: &str,
    ) -> Result<FileTagsResponse, CoreError> {
        let _guard = self.inner.file_mutations.lock().await;
        let (logical, canonical) = self.resolve_file_for_read_scoped(scope, rel).await?;
        let logical =
            access::managed_path(&self.access_context(scope), &canonical).unwrap_or(logical);
        if !canonical.is_file() {
            return Err(CoreError::bad_request("只能给普通文件添加标签"));
        }
        tags::tags_for_logical(&self.inner.pool, &logical).await
    }

    pub async fn add_file_tag(&self, rel: &str, name: &str) -> Result<FileTagsResponse, CoreError> {
        self.add_file_tag_scoped(AccessScope::Remote, rel, name)
            .await
    }

    pub async fn add_file_tag_scoped(
        &self,
        scope: AccessScope,
        rel: &str,
        name: &str,
    ) -> Result<FileTagsResponse, CoreError> {
        let _guard = self.inner.file_mutations.lock().await;
        let (logical, canonical) = self.resolve_file_for_read_scoped(scope, rel).await?;
        let logical =
            access::managed_path(&self.access_context(scope), &canonical).unwrap_or(logical);
        if !canonical.is_file() {
            return Err(CoreError::bad_request("只能给普通文件添加标签"));
        }
        let result = tags::add_file_tag_for_logical(&self.inner.pool, &logical, name).await?;
        self.publish("files");
        Ok(result)
    }

    pub async fn remove_file_tag(
        &self,
        rel: &str,
        name: &str,
    ) -> Result<FileTagsResponse, CoreError> {
        self.remove_file_tag_scoped(AccessScope::Remote, rel, name)
            .await
    }

    pub async fn remove_file_tag_scoped(
        &self,
        scope: AccessScope,
        rel: &str,
        name: &str,
    ) -> Result<FileTagsResponse, CoreError> {
        let _guard = self.inner.file_mutations.lock().await;
        let (logical, canonical) = self.resolve_file_for_read_scoped(scope, rel).await?;
        let logical =
            access::managed_path(&self.access_context(scope), &canonical).unwrap_or(logical);
        if !canonical.is_file() {
            return Err(CoreError::bad_request("只能操作普通文件的标签"));
        }
        let result = tags::remove_file_tag_for_logical(&self.inner.pool, &logical, name).await?;
        self.publish("files");
        Ok(result)
    }

    /// Translate a desktop alias, then confirm that the LAN scope resolves the same file.
    pub async fn resolve_share_file(&self, path: &str) -> Result<(String, PathBuf), CoreError> {
        let (_, canonical) = self
            .resolve_file_for_read_scoped(AccessScope::Local, path)
            .await?;
        let logical = access::managed_path(&self.access_context(AccessScope::Remote), &canonical)
            .ok_or_else(|| CoreError::forbidden("文件不在共享目录内"))?;
        let remote = self.resolve_file_for_read(&logical).await?;
        if remote.1 != canonical {
            return Err(CoreError::forbidden("共享路径不一致"));
        }
        Ok(remote)
    }

    /// Resolve a downloadable/previewable regular file inside root.
    pub async fn resolve_file_for_read(&self, rel: &str) -> Result<(String, PathBuf), CoreError> {
        self.resolve_file_for_read_scoped(AccessScope::Remote, rel)
            .await
    }

    pub async fn resolve_file_for_read_scoped(
        &self,
        scope: AccessScope,
        rel: &str,
    ) -> Result<(String, PathBuf), CoreError> {
        let ctx = self.access_context(scope);
        let rel = rel.to_string();
        let resolved = tokio::task::spawn_blocking(move || access::resolve_file_path(&ctx, &rel))
            .await
            .map_err(|e| CoreError::bad_request(format!("读取文件失败: {e}")))??;
        if !resolved.canonical.is_file() {
            return Err(CoreError::bad_request("目标不是可下载的普通文件"));
        }
        Ok((resolved.logical, resolved.canonical))
    }
}

fn count_cover_cache(cache_dir: &std::path::Path) -> CoverCacheStats {
    let Ok(metadata) = std::fs::symlink_metadata(cache_dir) else {
        return CoverCacheStats::default();
    };
    if is_link_or_reparse(&metadata) || !metadata.is_dir() {
        return CoverCacheStats::default();
    }
    let Ok(entries) = std::fs::read_dir(cache_dir) else {
        return CoverCacheStats::default();
    };
    let mut stats = CoverCacheStats::default();
    for entry in entries.flatten() {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_symlink() || file_type.is_dir() {
            continue;
        }
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        if !is_cover_cache_file(&name) {
            continue;
        }
        let Ok(metadata) = entry.metadata() else {
            continue;
        };
        if is_link_or_reparse(&metadata) || !metadata.is_file() {
            continue;
        }
        stats.bytes = stats.bytes.saturating_add(metadata.len());
        stats.files = stats.files.saturating_add(1);
    }
    stats
}

fn is_cover_cache_file(name: &str) -> bool {
    (name.starts_with("file-") && name.ends_with(".jpg"))
        || (name.starts_with("media-") && name.ends_with(".img"))
}
