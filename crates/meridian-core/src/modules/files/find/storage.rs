use super::catalog::Catalog;
#[cfg(any(feature = "library", test))]
use super::index_paused;
#[cfg(any(feature = "library", test))]
use super::ActiveIndex;
use super::MAX_CATALOG_MEMORY_BYTES;
use crate::error::CoreError;
use crate::platform::settings::display_path;
#[cfg(any(feature = "library", test))]
use crate::service::AppService;
use serde::{Deserialize, Serialize};
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufReader, BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};

const SNAPSHOT_DIR: &str = "file-index";
const SNAPSHOT_FILE: &str = "snapshot.bin";
const STAGE_PREFIX: &str = "snapshot.stage-";
const SNAPSHOT_MAGIC: &[u8; 8] = b"MRFIDX01";
const SNAPSHOT_VERSION: u32 = 1;
const MAX_META_BYTES: usize = 64 * 1024;
const MAX_PAYLOAD_BYTES: u64 = MAX_CATALOG_MEMORY_BYTES;
const MAX_SNAPSHOT_BYTES: u64 = MAX_PAYLOAD_BYTES + MAX_META_BYTES as u64 + 12;
const MAX_PATH_BYTES: usize = 32 * 1024;

#[derive(Clone, Debug)]
pub(super) struct SnapshotTarget {
    pub(super) data_dir: PathBuf,
    pub(super) primary_root: PathBuf,
    pub(super) logical: String,
    pub(super) canonical: PathBuf,
    pub(super) kinds: Vec<String>,
    pub(super) watch: bool,
    pub(super) volume_confirmed: bool,
    pub(super) built_at: Option<i64>,
    pub(super) skipped: u64,
    pub(super) visited: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(super) struct SnapshotMeta {
    pub(super) version: u32,
    pub(super) primary_root: String,
    pub(super) logical: String,
    pub(super) canonical: String,
    pub(super) persistent: bool,
    #[serde(default)]
    pub(super) kinds: Vec<String>,
    pub(super) watch: bool,
    pub(super) volume_confirmed: bool,
    pub(super) built_at: Option<i64>,
    pub(super) skipped: u64,
    pub(super) visited: u64,
}

impl Default for SnapshotMeta {
    fn default() -> Self {
        Self {
            version: SNAPSHOT_VERSION,
            primary_root: String::new(),
            logical: String::new(),
            canonical: String::new(),
            persistent: true,
            kinds: Vec::new(),
            watch: false,
            volume_confirmed: false,
            built_at: None,
            skipped: 0,
            visited: 0,
        }
    }
}

pub(super) struct LoadedSnapshot {
    pub(super) meta: SnapshotMeta,
    pub(super) catalog: Catalog,
    pub(super) disk_bytes: u64,
}

pub(super) struct StagedSnapshot {
    pub(super) path: PathBuf,
    pub(super) final_path: PathBuf,
    pub(super) bytes: u64,
}

impl Drop for StagedSnapshot {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

fn workspace_dir(data_dir: &Path, primary_root: &Path) -> PathBuf {
    data_dir
        .join(SNAPSHOT_DIR)
        .join(crate::platform::db::root_identity(primary_root))
}

fn snapshot_path(data_dir: &Path, primary_root: &Path) -> PathBuf {
    workspace_dir(data_dir, primary_root).join(SNAPSHOT_FILE)
}

pub(super) fn snapshot_disk_bytes(data_dir: &Path, primary_root: &Path) -> u64 {
    fs::metadata(snapshot_path(data_dir, primary_root))
        .map(|metadata| metadata.len())
        .unwrap_or(0)
}

fn meta_for_target(target: &SnapshotTarget) -> SnapshotMeta {
    SnapshotMeta {
        version: SNAPSHOT_VERSION,
        primary_root: display_path(&target.primary_root),
        logical: target.logical.clone(),
        canonical: display_path(&target.canonical),
        persistent: true,
        kinds: target.kinds.clone(),
        watch: target.watch,
        volume_confirmed: target.volume_confirmed,
        built_at: target.built_at,
        skipped: target.skipped,
        visited: target.visited,
    }
}

fn stage_snapshot_locked(
    target: &SnapshotTarget,
    catalog: &Catalog,
) -> Result<StagedSnapshot, CoreError> {
    if target.logical.len() > MAX_PATH_BYTES
        || display_path(&target.canonical).len() > MAX_PATH_BYTES
    {
        return Err(CoreError::bad_request("目录索引路径过长"));
    }
    if catalog.memory_bytes() > MAX_CATALOG_MEMORY_BYTES {
        return Err(CoreError::conflict(
            "目录索引超出内存限制，请缩小扫描范围后重试",
        ));
    }
    let dir = workspace_dir(&target.data_dir, &target.primary_root);
    fs::create_dir_all(&dir)?;
    let path = dir.join(format!(
        "{STAGE_PREFIX}{}.tmp",
        uuid::Uuid::new_v4().simple()
    ));
    let final_path = dir.join(SNAPSHOT_FILE);
    let meta = meta_for_target(target);
    let meta_bytes = serde_json::to_vec(&meta)
        .map_err(|error| CoreError::bad_request(format!("无法序列化目录索引信息：{error}")))?;
    if meta_bytes.len() > MAX_META_BYTES {
        return Err(CoreError::conflict("目录索引元数据超过大小限制"));
    }
    let result = (|| -> io::Result<u64> {
        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)?;
        let mut writer = BufWriter::new(file);
        writer.write_all(SNAPSHOT_MAGIC)?;
        writer.write_all(&(meta_bytes.len() as u32).to_le_bytes())?;
        writer.write_all(&meta_bytes)?;
        catalog.save(&mut writer)?;
        writer.flush()?;
        let file = writer.into_inner().map_err(|error| error.into_error())?;
        file.sync_all()?;
        Ok(file.metadata()?.len())
    })();
    match result {
        Ok(bytes) => Ok(StagedSnapshot {
            path,
            final_path,
            bytes,
        }),
        Err(error) => {
            let _ = fs::remove_file(&path);
            Err(CoreError::Io(error))
        }
    }
}

pub(super) fn stage_snapshot(
    target: &SnapshotTarget,
    catalog: &Arc<RwLock<Catalog>>,
) -> Result<StagedSnapshot, CoreError> {
    let catalog = catalog.read().unwrap_or_else(|error| error.into_inner());
    stage_snapshot_locked(target, &catalog)
}

pub(super) fn commit_staged(staged: &StagedSnapshot) -> Result<(), CoreError> {
    fs::rename(&staged.path, &staged.final_path)?;
    #[cfg(unix)]
    if let Some(parent) = staged.final_path.parent() {
        if let Ok(dir) = File::open(parent) {
            let _ = dir.sync_all();
        }
    }
    Ok(())
}

pub(super) fn remove_workspace_snapshot(data_dir: &Path, primary_root: &Path) -> io::Result<()> {
    let dir = workspace_dir(data_dir, primary_root);
    let entries = match fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    };
    let mut has_unknown = false;
    for entry in entries {
        let entry = entry?;
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if name == SNAPSHOT_FILE || name.starts_with(STAGE_PREFIX) {
            match fs::remove_file(entry.path()) {
                Ok(()) => {}
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                Err(error) => return Err(error),
            }
        } else {
            has_unknown = true;
        }
    }
    if !has_unknown {
        let _ = fs::remove_dir(&dir);
    }
    Ok(())
}

pub(super) fn load_snapshot(
    data_dir: &Path,
    primary_root: &Path,
) -> Result<Option<LoadedSnapshot>, String> {
    let path = snapshot_path(data_dir, primary_root);
    let file = match File::open(&path) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("无法打开快照：{error}")),
    };
    let disk_bytes = file
        .metadata()
        .map_err(|error| format!("无法读取快照大小：{error}"))?
        .len();
    if disk_bytes > MAX_SNAPSHOT_BYTES {
        return Err("快照文件超过允许的大小限制".to_string());
    }
    let mut reader = BufReader::new(file);
    let mut magic = [0u8; 8];
    reader
        .read_exact(&mut magic)
        .map_err(|error| format!("快照头不完整：{error}"))?;
    if &magic != SNAPSHOT_MAGIC {
        return Err("快照格式或版本不受支持".to_string());
    }
    let mut length = [0u8; 4];
    reader
        .read_exact(&mut length)
        .map_err(|error| format!("快照元数据头不完整：{error}"))?;
    let meta_len = u32::from_le_bytes(length) as usize;
    if meta_len == 0 || meta_len > MAX_META_BYTES {
        return Err("快照元数据长度无效".to_string());
    }
    let mut meta_raw = vec![0u8; meta_len];
    reader
        .read_exact(&mut meta_raw)
        .map_err(|error| format!("快照元数据不完整：{error}"))?;
    let meta: SnapshotMeta =
        serde_json::from_slice(&meta_raw).map_err(|error| format!("快照元数据损坏：{error}"))?;
    if meta.version != SNAPSHOT_VERSION {
        return Err(format!("快照版本 {} 不受支持", meta.version));
    }
    if !meta.persistent {
        return Err("快照未标记为持久索引".to_string());
    }
    if meta.logical.len() > MAX_PATH_BYTES
        || meta.canonical.len() > MAX_PATH_BYTES
        || meta.primary_root.len() > MAX_PATH_BYTES
        || meta.logical.contains('\0')
        || meta.canonical.contains('\0')
        || meta.primary_root.contains('\0')
    {
        return Err("快照来源路径无效".to_string());
    }
    let header_bytes = 12u64
        .checked_add(meta_len as u64)
        .ok_or("快照头长度无效".to_string())?;
    let payload_bytes = disk_bytes
        .checked_sub(header_bytes)
        .ok_or("快照数据不完整".to_string())?;
    if payload_bytes == 0 || payload_bytes > MAX_PAYLOAD_BYTES {
        return Err("快照数据长度超出允许范围".to_string());
    }
    let mut payload = reader.take(payload_bytes);
    let catalog =
        Catalog::load(&mut payload).map_err(|error| format!("快照索引数据损坏：{error}"))?;
    if payload.limit() != 0 {
        return Err("快照末尾包含无法识别的数据".to_string());
    }
    if catalog.memory_bytes() > MAX_CATALOG_MEMORY_BYTES {
        return Err("快照恢复后超出内存限制".to_string());
    }
    Ok(Some(LoadedSnapshot {
        meta,
        catalog,
        disk_bytes,
    }))
}

#[cfg(any(feature = "library", test))]
pub(super) async fn checkpoint_file_index(
    service: &AppService,
    active: &ActiveIndex,
) -> Result<(), CoreError> {
    if service.inner.shutdown.is_cancelled() || index_paused(service) {
        return Ok(());
    }
    let target = {
        let state = service.inner.file_index.lifecycle.lock().await;
        let Some(entry) = state.active.as_ref() else {
            return Ok(());
        };
        if !entry.persistent || !Arc::ptr_eq(&entry.index.catalog, &active.catalog) {
            return Ok(());
        }
        SnapshotTarget {
            data_dir: service.inner.config.data_dir.clone(),
            primary_root: service.inner.root.clone(),
            logical: entry.index.logical.clone(),
            canonical: entry.index.canonical.clone(),
            kinds: entry.index.kinds.clone(),
            watch: entry.watch_requested,
            volume_confirmed: entry.volume_confirmed,
            built_at: entry.built_at,
            skipped: entry.skipped,
            visited: entry.visited,
        }
    };
    let catalog = active.catalog.clone();
    let service_for_blocking = service.clone();
    let staged = tokio::task::spawn_blocking(move || {
        if service_for_blocking.inner.shutdown.is_cancelled() || index_paused(&service_for_blocking)
        {
            return Ok::<Option<StagedSnapshot>, CoreError>(None);
        }
        stage_snapshot(&target, &catalog).map(Some)
    })
    .await
    .map_err(|error| CoreError::conflict(format!("暂存目录索引快照任务异常：{error}")))??;
    let Some(staged) = staged else {
        return Ok(());
    };
    if service.inner.shutdown.is_cancelled() || index_paused(service) {
        return Ok(());
    }
    let _snapshot_guard = service.inner.file_index.snapshot_lock.lock().await;
    let mut state = service.inner.file_index.lifecycle.lock().await;
    if service.inner.shutdown.is_cancelled() || index_paused(service) {
        return Ok(());
    }
    let Some(entry) = state.active.as_mut() else {
        return Ok(());
    };
    if !entry.persistent || !Arc::ptr_eq(&entry.index.catalog, &active.catalog) {
        return Ok(());
    }
    commit_staged(&staged)?;
    state.persisted_bytes = staged.bytes;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{FileIndexCommand, FileIndexStatus};
    use std::sync::atomic::Ordering;
    use std::time::Duration;

    async fn wait_idle(service: &AppService) -> FileIndexStatus {
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let status = service.file_index_status().await.unwrap();
                if !status.running {
                    return status;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap()
    }

    #[tokio::test]
    async fn checkpoint_writes_normal_changes_and_preserves_dirty_marker() {
        let temp = tempfile::tempdir().unwrap();
        let mut config =
            crate::config::CoreConfig::new(temp.path().join("share"), temp.path().join("state"));
        config.discover_tools = false;
        let service = AppService::new(config).await.unwrap();
        std::fs::create_dir_all(service.inner.root.join("docs")).unwrap();
        service
            .file_index_command(FileIndexCommand {
                action: "build".to_string(),
                path: "docs".to_string(),
                persistent: true,
                kinds: Vec::new(),
                watch: false,
                confirm_volume: false,
            })
            .await
            .unwrap();
        let status = wait_idle(&service).await;
        assert!(status.ready && status.persistent);

        let active = service.active_file_index().await.unwrap();
        assert!(!active.dirty.load(Ordering::Acquire));
        active
            .catalog
            .write()
            .unwrap()
            .push(
                crate::modules::files::find::catalog::ROOT,
                "normal-new.txt",
                false,
            )
            .unwrap();
        service.checkpoint_file_index(&active).await.unwrap();
        let loaded = load_snapshot(&service.inner.config.data_dir, &service.inner.root)
            .unwrap()
            .unwrap();
        assert_eq!(
            loaded.catalog.search("normal-new", "", "", 10).0,
            vec!["normal-new.txt".to_string()]
        );
        assert!(!active.dirty.load(Ordering::Acquire));

        active
            .catalog
            .write()
            .unwrap()
            .push(
                crate::modules::files::find::catalog::ROOT,
                "lost-events.txt",
                false,
            )
            .unwrap();
        active.dirty.store(true, Ordering::Release);
        service.checkpoint_file_index(&active).await.unwrap();
        let loaded = load_snapshot(&service.inner.config.data_dir, &service.inner.root)
            .unwrap()
            .unwrap();
        assert_eq!(
            loaded.catalog.search("lost-events", "", "", 10).0,
            vec!["lost-events.txt".to_string()]
        );
        assert!(active.dirty.load(Ordering::Acquire));
        service.shutdown().await;
    }
}
