use super::catalog::{self, Catalog};
use super::control::{wait_gate_blocking, BuildOutput, ScanStop};
use super::policy::{self, ResolvedIndexSource};
use super::{BuildProgress, MAX_CATALOG_MEMORY_BYTES};
use crate::modules::files::listing::skip_entry_name;
use crate::service::AppService;
use std::fs::{self, ReadDir};
use std::sync::atomic::Ordering;
use tokio_util::sync::CancellationToken;

const MAX_SCAN_DEPTH: usize = 256;
const SCAN_CHECK_EVERY: u64 = 64;
const MEMORY_LIMIT_MESSAGE: &str = "目录索引超出内存限制（512 MiB），已保留原索引，请缩小扫描范围";
const DEPTH_LIMIT_MESSAGE: &str = "目录层级超过索引限制，已保留原索引，请缩小扫描范围";

#[derive(Clone, Copy)]
enum EntryKind {
    File,
    Directory,
    Skip,
}

struct DirFrame {
    reader: ReadDir,
    catalog_id: u32,
    depth: usize,
}

#[cfg(windows)]
fn classify_entry(entry: &fs::DirEntry, name: &str) -> EntryKind {
    let Ok(metadata) = entry.metadata() else {
        return EntryKind::Skip;
    };
    if policy::is_link_or_reparse(&metadata) {
        return EntryKind::Skip;
    }
    if metadata.is_dir() {
        if name.starts_with('.') || policy::is_hidden_or_system(&metadata) {
            EntryKind::Skip
        } else {
            EntryKind::Directory
        }
    } else if metadata.is_file() {
        EntryKind::File
    } else {
        EntryKind::Skip
    }
}

#[cfg(not(windows))]
fn classify_entry(entry: &fs::DirEntry, name: &str) -> EntryKind {
    let Ok(file_type) = entry.file_type() else {
        return EntryKind::Skip;
    };
    if file_type.is_symlink() {
        return EntryKind::Skip;
    }
    if file_type.is_dir() {
        if name.starts_with('.') {
            EntryKind::Skip
        } else {
            EntryKind::Directory
        }
    } else if file_type.is_file() {
        EntryKind::File
    } else {
        EntryKind::Skip
    }
}

pub(super) fn scan_tree(
    service: &AppService,
    source: &ResolvedIndexSource,
    cancel: &CancellationToken,
    progress: &BuildProgress,
) -> Result<BuildOutput, ScanStop> {
    let data_dir = policy::canonical_data_dir(service);
    let mut catalog = Catalog::new();
    wait_gate_blocking(service, cancel)?;
    policy::verify_source_stable(service, source).map_err(ScanStop::Failed)?;
    let root_reader = policy::open_directory_safely(
        &source.canonical,
        &source.canonical,
        &data_dir,
        true,
        source.is_volume && source.volume_confirmed,
    )
    .map_err(|error| ScanStop::Failed(format!("无法读取索引根目录：{error}")))?;
    let mut stack = vec![DirFrame {
        reader: root_reader,
        catalog_id: catalog::ROOT,
        depth: 0,
    }];
    let mut visited = 0u64;
    let mut skipped = 0u64;
    while !stack.is_empty() {
        if visited > 0 && visited.is_multiple_of(SCAN_CHECK_EVERY) {
            progress.visited.store(visited, Ordering::Relaxed);
            wait_gate_blocking(service, cancel)?;
            if catalog.memory_bytes() > MAX_CATALOG_MEMORY_BYTES {
                return Err(ScanStop::Failed(MEMORY_LIMIT_MESSAGE.to_string()));
            }
        }
        let next = stack.last_mut().and_then(|frame| frame.reader.next());
        let Some(next) = next else {
            stack.pop();
            progress.visited.store(visited, Ordering::Relaxed);
            if catalog.memory_bytes() > MAX_CATALOG_MEMORY_BYTES {
                return Err(ScanStop::Failed(MEMORY_LIMIT_MESSAGE.to_string()));
            }
            continue;
        };
        visited = visited.saturating_add(1);
        let entry = match next {
            Ok(entry) => entry,
            Err(_) => {
                skipped = skipped.saturating_add(1);
                continue;
            }
        };
        let file_name = entry.file_name();
        let Some(name) = file_name.to_str() else {
            skipped = skipped.saturating_add(1);
            continue;
        };
        if name.is_empty() || skip_entry_name(name) || policy::is_internal_component(name) {
            skipped = skipped.saturating_add(1);
            continue;
        }
        match classify_entry(&entry, name) {
            EntryKind::Skip => {
                skipped = skipped.saturating_add(1);
            }
            EntryKind::File => {
                if !source.accepts_file(name) {
                    continue;
                }
                let Some(frame) = stack.last() else {
                    break;
                };
                if let Err(error) = catalog.push(frame.catalog_id, name, false) {
                    return Err(ScanStop::Failed(format!(
                        "目录索引写入失败（文件 {name}）：{error}"
                    )));
                }
            }
            EntryKind::Directory => {
                let (parent_id, depth) = {
                    let Some(frame) = stack.last() else {
                        break;
                    };
                    (frame.catalog_id, frame.depth)
                };
                if depth >= MAX_SCAN_DEPTH {
                    return Err(ScanStop::Failed(DEPTH_LIMIT_MESSAGE.to_string()));
                }
                let path = entry.path();
                if policy::path_within_or_equal(&path, &data_dir) {
                    skipped = skipped.saturating_add(1);
                    continue;
                }
                wait_gate_blocking(service, cancel)?;
                policy::verify_source_stable(service, source).map_err(ScanStop::Failed)?;
                let reader = match policy::open_directory_safely(
                    &path,
                    &source.canonical,
                    &data_dir,
                    false,
                    false,
                ) {
                    Ok(reader) => reader,
                    Err(_) => {
                        skipped = skipped.saturating_add(1);
                        continue;
                    }
                };
                let catalog_id = match catalog.push(parent_id, name, true) {
                    Ok(id) => id,
                    Err(error) => {
                        return Err(ScanStop::Failed(format!(
                            "目录索引写入失败（目录 {name}）：{error}"
                        )));
                    }
                };
                stack.push(DirFrame {
                    reader,
                    catalog_id,
                    depth: depth + 1,
                });
            }
        }
    }
    wait_gate_blocking(service, cancel)?;
    policy::verify_source_stable(service, source).map_err(ScanStop::Failed)?;
    catalog.compact_capacity();
    if catalog.memory_bytes() > MAX_CATALOG_MEMORY_BYTES {
        return Err(ScanStop::Failed(MEMORY_LIMIT_MESSAGE.to_string()));
    }
    progress.visited.store(visited, Ordering::Relaxed);
    Ok(BuildOutput {
        catalog,
        visited,
        skipped,
    })
}
