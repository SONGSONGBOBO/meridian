//! Opt-in, workspace scoped watching. The callbacks do not touch SQLite. A
//! single consumer coalesces changes and verifies every path.
use super::{access, applies, error, AppService, Folder, Result, Scan};
use crate::{models::AccessScope, modules::files::file_kind_from_name};
use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::Duration,
};
use tokio::sync::{mpsc, Mutex};
use tokio_util::sync::CancellationToken;

#[derive(serde::Serialize, Default, Clone)]
pub struct Monitoring {
    pub enabled: bool,
    pub watching: usize,
    pub issue: Option<String>,
}
#[derive(Default)]
pub struct Monitor(Mutex<Option<Registration>>);
struct Registration {
    ids: Vec<String>,
    info: Monitoring,
    stop: CancellationToken,
}
impl Drop for Registration {
    fn drop(&mut self) {
        self.stop.cancel()
    }
}
#[derive(Clone)]
struct Root {
    id: String,
    logical: String,
    binding: String,
    dir: PathBuf,
}

#[cfg(target_os = "macos")]
mod macos {
    use notify::{
        event::{CreateKind, ModifyKind},
        Event, EventKind,
    };
    use std::{
        collections::BTreeMap,
        fs::{self, Metadata},
        os::unix::fs::MetadataExt,
        path::{Path, PathBuf},
    };

    #[derive(Default)]
    pub(super) struct RootIdentities(BTreeMap<PathBuf, (u64, u64)>);

    impl RootIdentities {
        pub(super) fn record(&mut self, path: &Path, metadata: &Metadata) {
            self.0
                .insert(path.to_owned(), (metadata.dev(), metadata.ino()));
        }

        fn same_directory(&self, path: &Path) -> bool {
            let Some(expected) = self.0.get(path) else {
                return false;
            };
            fs::symlink_metadata(path).is_ok_and(|metadata| {
                metadata.is_dir() && (metadata.dev(), metadata.ino()) == *expected
            })
        }

        pub(super) fn classify(&self, mut event: Event) -> Option<Event> {
            if event.need_rescan() || event.paths.is_empty() {
                return Some(event);
            }
            match event.kind {
                EventKind::Create(CreateKind::Folder)
                | EventKind::Modify(
                    ModifyKind::Metadata(_) | ModifyKind::Data(_) | ModifyKind::Any,
                ) => {
                    // FSEvents can replay the creation and metadata updates of a
                    // just-configured root after watch() returns. Suppress those
                    // only while the path still refers to the original directory.
                    event.paths.retain(|path| !self.same_directory(path));
                    if event.paths.is_empty() {
                        return None;
                    }
                }
                _ => {}
            }
            Some(event)
        }
    }
}

impl Monitor {
    pub async fn configure(
        &self,
        s: &AppService,
        scan: &Scan,
        folders: &[Folder],
        change: Option<bool>,
    ) -> Result<Monitoring> {
        let mut lock = self.0.lock().await;
        let previous = lock.as_ref();
        let ids: Vec<_> = folders
            .iter()
            .filter(|f| f.available)
            .map(|f| f.id.clone())
            .collect();
        if change.is_none() {
            if let Some(v) = previous.filter(|r| r.ids == ids || !r.info.enabled) {
                return Ok(v.info.clone());
            }
        }
        let enabled = if let Some(enabled) = change {
            sqlx::query(
                "INSERT INTO music_watch(root_id,enabled) VALUES((SELECT id FROM active_root),?)
              ON CONFLICT(root_id) DO UPDATE SET enabled=excluded.enabled",
            )
            .bind(enabled)
            .execute(s.pool())
            .await?;
            enabled
        } else {
            sqlx::query_scalar::<_, bool>(
                "SELECT enabled FROM music_watch WHERE root_id=(SELECT id FROM active_root)",
            )
            .fetch_optional(s.pool())
            .await?
            .unwrap_or_default()
        };
        let stop = s.music_shutdown().child_token();
        let mut info = Monitoring {
            enabled,
            ..Default::default()
        };
        let initial = previous.is_none() || change == Some(true);
        if enabled && !ids.is_empty() {
            let ctx = s.access_context(AccessScope::Remote);
            let wanted = folders
                .iter()
                .filter(|f| f.available)
                .map(|f| (f.id.clone(), f.path.clone()))
                .collect::<Vec<_>>();
            let (tx, rx) = mpsc::channel::<Vec<PathBuf>>(128);
            let overflow = Arc::new(AtomicBool::new(false));
            let flag = overflow.clone();
            let (watcher, roots) = tokio::task::spawn_blocking(move || {
                let mut candidates = Vec::new();
                #[cfg(target_os = "macos")]
                let mut identities = macos::RootIdentities::default();
                for (id, path) in wanted {
                    let Ok(entry) = access::resolve_dir_path(&ctx, &path) else {
                        continue;
                    };
                    let Some(dir) = entry.canonical else { continue };
                    #[cfg(target_os = "macos")]
                    if let Ok(metadata) = std::fs::symlink_metadata(&dir) {
                        identities.record(&dir, &metadata);
                    }
                    candidates.push(Root {
                        id,
                        logical: path,
                        binding: super::binding(&entry.space_root),
                        dir,
                    });
                }
                let mut w = notify::recommended_watcher(move |event: notify::Result<Event>| {
                    #[cfg(target_os = "macos")]
                    let event: notify::Result<Event> = match event {
                        Ok(event) => match identities.classify(event) {
                            Some(event) => Ok(event),
                            None => return,
                        },
                        Err(error) => Err(error),
                    };
                    let changes = match event {
                        Ok(e) if matches!(e.kind, EventKind::Access(_)) => return,
                        Ok(e) if !e.need_rescan() => e.paths,
                        _ => Vec::new(),
                    };
                    if tx.try_send(changes).is_err() {
                        flag.store(true, Ordering::Release)
                    }
                })
                .ok();
                let mut roots = Vec::new();
                if let Some(watcher) = &mut w {
                    for root in candidates {
                        if watcher.watch(&root.dir, RecursiveMode::Recursive).is_err() {
                            continue;
                        }
                        roots.push(root);
                    }
                }
                (w, roots)
            })
            .await
            .map_err(|_| error("无法启动音乐目录监听"))?;
            info.watching = roots.len();
            if roots.len() != ids.len() {
                info.issue = Some("部分目录无法监听，请检查挂载情况后重新开启或手动更新。".into());
            }
            if let Some(w) = watcher.filter(|_| !roots.is_empty()) {
                let svc = s.clone();
                let scan = scan.clone();
                let cancel = stop.clone();
                if initial && !scan.status().running {
                    let _ = scan.start(svc.clone(), None);
                }
                tokio::spawn(consume(svc, scan, roots, rx, cancel, overflow, w));
            }
        }
        *lock = Some(Registration {
            ids,
            info: info.clone(),
            stop,
        });
        Ok(info)
    }
}
/// Windows change notifications may name the same volume with or without
/// the extended prefix. Compare the actual volume and every path component.
/// The returned suffix is rejoined onto the already authorized root.
fn relative_change<'a>(dir: &Path, change: &'a Path) -> Option<&'a Path> {
    if let Ok(rel) = change.strip_prefix(dir) {
        return Some(rel);
    }
    #[cfg(windows)]
    {
        use std::path::{Component, Prefix};
        fn normal(p: Prefix<'_>) -> Prefix<'_> {
            match p {
                Prefix::VerbatimDisk(d) => Prefix::Disk(d),
                Prefix::VerbatimUNC(server, share) => Prefix::UNC(server, share),
                other => other,
            }
        }
        let mut expected = dir.components();
        let mut actual = change.components();
        if let (Some(Component::Prefix(a)), Some(Component::Prefix(b))) =
            (expected.next(), actual.next())
        {
            if normal(a.kind()) == normal(b.kind()) {
                return actual.as_path().strip_prefix(expected.as_path()).ok();
            }
        }
    }
    None
}
fn visible(rel: &Path) -> bool {
    rel.components().all(|p| {
        let part = p.as_os_str().to_string_lossy();
        !part.starts_with('.') && !access::reserved(&part) && !part.contains('\\')
    })
}
async fn consume(
    s: AppService,
    scan: Scan,
    roots: Vec<Root>,
    mut rx: mpsc::Receiver<Vec<PathBuf>>,
    stop: CancellationToken,
    overflow: Arc<AtomicBool>,
    _watcher: RecommendedWatcher,
) {
    loop {
        let event = tokio::select! {_ = stop.cancelled()=>break, item=rx.recv()=>item};
        let Some(event) = event else { break };
        let mut rescan = event.is_empty();
        let mut paths: HashSet<PathBuf> = event.into_iter().collect();
        tokio::select! {_=stop.cancelled()=>break,_=tokio::time::sleep(Duration::from_millis(900))=>{}}
        while scan.status().running {
            tokio::select! {_=stop.cancelled()=>return,_=tokio::time::sleep(Duration::from_millis(500))=>{}}
        }
        while let Ok(changes) = rx.try_recv() {
            rescan |= changes.is_empty();
            if paths.len() < 512 {
                paths.extend(changes)
            } else {
                rescan = true
            }
        }
        rescan |= paths.len() > 128 || overflow.swap(false, Ordering::AcqRel);
        let mut touched = false;
        if !rescan {
            for path in paths {
                if stop.is_cancelled() {
                    return;
                }
                let Some((root, relative)) = roots
                    .iter()
                    .find_map(|r| relative_change(&r.dir, &path).map(|rel| (r, rel)))
                else {
                    rescan = true;
                    break;
                };
                if !visible(relative) {
                    continue;
                }
                let path = root.dir.join(relative);
                if file_kind_from_name(&relative.to_string_lossy()) != "audio" {
                    if path.extension().is_none()
                        || tokio::fs::symlink_metadata(&path)
                            .await
                            .is_ok_and(|m| m.is_dir())
                    {
                        rescan = true;
                        break;
                    }
                    continue;
                }
                let context = s.access_context(AccessScope::Remote);
                if !applies(&context, &root.logical, &root.binding) {
                    continue;
                }
                let logical = access::join_logical(
                    &root.logical,
                    &relative.to_string_lossy().replace('\\', "/"),
                );
                match s
                    .refresh_music_file(&root.id, &logical, &root.dir, &path)
                    .await
                {
                    Ok(changed) => touched |= changed,
                    Err(_) => {
                        rescan = true;
                        break;
                    }
                }
            }
        }
        if rescan && !stop.is_cancelled() {
            let _ = scan.start(s.clone(), None);
        } else if touched {
            s.publish("music")
        }
    }
}

#[cfg(all(any(windows, target_os = "macos"), test))]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn watch_suffix_matches_the_same_local_or_unc_volume_only() {
        let dir = Path::new(r"\\?\D:\work\music");
        assert_eq!(
            relative_change(dir, Path::new(r"D:\work\music\song.wav")),
            Some(Path::new("song.wav"))
        );
        assert!(relative_change(dir, Path::new(r"E:\work\music\song.wav")).is_none());
        assert!(relative_change(dir, Path::new(r"D:\work\music2\song.wav")).is_none());
        let dir = Path::new(r"\\?\UNC\box\public\music");
        assert_eq!(
            relative_change(dir, Path::new(r"\\box\public\music\song.wav")),
            Some(Path::new("song.wav"))
        );
        assert!(relative_change(dir, Path::new(r"\\box\other\music\song.wav")).is_none());
        assert!(!visible(Path::new(r"..\song.wav")));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn late_root_events_only_suppress_the_original_watched_directory() {
        use notify::event::{
            CreateKind, DataChange, Flag, MetadataKind, ModifyKind, RemoveKind, RenameMode,
        };
        use std::fs;

        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("songs");
        fs::create_dir(&root).unwrap();
        let mut ids = macos::RootIdentities::default();
        ids.record(&root, &fs::symlink_metadata(&root).unwrap());

        let create = Event::new(EventKind::Create(CreateKind::Folder)).add_path(root.clone());
        assert!(ids.classify(create.clone()).is_none());
        for kind in [
            EventKind::Modify(ModifyKind::Metadata(MetadataKind::Extended)),
            EventKind::Modify(ModifyKind::Metadata(MetadataKind::Any)),
            EventKind::Modify(ModifyKind::Data(DataChange::Content)),
        ] {
            assert!(ids
                .classify(Event::new(kind).add_path(root.clone()))
                .is_none());
        }

        let child = root.join("album");
        let mixed = create.clone().add_path(child.clone());
        assert_eq!(ids.classify(mixed).unwrap().paths, [child]);
        let rescan = create.clone().set_flag(Flag::Rescan);
        assert!(ids.classify(rescan).unwrap().need_rescan());
        assert!(ids
            .classify(Event::new(EventKind::Remove(RemoveKind::Folder)).add_path(root.clone()))
            .is_some());
        assert!(ids
            .classify(
                Event::new(EventKind::Modify(ModifyKind::Name(RenameMode::Any)))
                    .add_path(root.clone())
            )
            .is_some());
        assert!(ids
            .classify(Event::new(EventKind::Other).add_path(root.clone()))
            .is_some());

        let original = tmp.path().join("old");
        fs::rename(&root, &original).unwrap();
        assert!(ids.classify(create.clone()).is_some());
        assert!(ids
            .classify(
                Event::new(EventKind::Modify(ModifyKind::Metadata(
                    MetadataKind::Extended
                )))
                .add_path(root.clone())
            )
            .is_some());
        std::os::unix::fs::symlink(&original, &root).unwrap();
        assert!(ids.classify(create.clone()).is_some());
        fs::remove_file(&root).unwrap();
        fs::create_dir(&root).unwrap();
        assert!(ids.classify(create).is_some());
    }
}
