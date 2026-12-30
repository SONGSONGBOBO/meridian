#![cfg(feature = "library")]

use meridian_core::{
    models::{
        AccessScope, FileIndexCommand, FileIndexStatus, MediaIndexRequest, SearchOptions,
        SearchResponse, ServerEvent,
    },
    AppService, CoreConfig,
};
use std::{
    fs,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};
use tempfile::TempDir;

fn core_config(share: PathBuf, state: PathBuf) -> CoreConfig {
    let mut config = CoreConfig::new(share, state);
    config.discover_tools = false;
    config
}

async fn open(temp: &TempDir) -> AppService {
    AppService::new(core_config(
        temp.path().join("share"),
        temp.path().join("state"),
    ))
    .await
    .unwrap()
}

async fn reopen(share: &Path, state: &Path) -> AppService {
    AppService::new(core_config(share.to_path_buf(), state.to_path_buf()))
        .await
        .unwrap()
}

fn command(action: &str, path: &str, persistent: bool, watch: bool) -> FileIndexCommand {
    FileIndexCommand {
        action: action.into(),
        path: path.into(),
        persistent,
        watch,
        confirm_volume: false,
        kinds: Vec::new(),
    }
}

async fn wait_status<F>(
    service: &AppService,
    label: &str,
    timeout: Duration,
    mut predicate: F,
) -> FileIndexStatus
where
    F: FnMut(&FileIndexStatus) -> bool,
{
    let deadline = Instant::now() + timeout;
    loop {
        let status = service.file_index_status().await.unwrap();
        if predicate(&status) {
            return status;
        }
        if Instant::now() >= deadline {
            panic!("{label} timed out: {status:?}");
        }
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
}

async fn build(service: &AppService, path: &str, watch: bool) -> FileIndexStatus {
    build_with_kinds(service, path, watch, &[]).await
}

async fn build_with_kinds(
    service: &AppService,
    path: &str,
    watch: bool,
    kinds: &[&str],
) -> FileIndexStatus {
    let mut command = command("build", path, true, watch);
    command.kinds = kinds.iter().map(|kind| (*kind).to_string()).collect();
    service.file_index_command(command).await.unwrap();
    let status = wait_status(service, "index build", Duration::from_secs(12), |status| {
        !status.running && status.ready
    })
    .await;
    if watch {
        let status = wait_status(service, "file watch", Duration::from_secs(12), |status| {
            status.watching || status.error.is_some()
        })
        .await;
        assert!(status.watching, "watch failed: {:?}", status.error);
        return status;
    }
    status
}

async fn index_search(service: &AppService, query: &str) -> SearchResponse {
    service
        .search_files_with_engine(
            AccessScope::Local,
            SearchOptions {
                query: query.into(),
                limit: 50,
                engine: "index".into(),
                global: true,
                ..SearchOptions::default()
            },
        )
        .await
        .unwrap()
}

async fn wait_names(service: &AppService, query: &str, expected: &[&str]) {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let response = index_search(service, query).await;
        let mut names: Vec<_> = response.items.into_iter().map(|item| item.name).collect();
        names.sort();
        if names == expected {
            return;
        }
        if Instant::now() >= deadline {
            panic!("index query {query:?} did not become {expected:?}: {names:?}");
        }
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
}

async fn wait_files_event(events: &mut tokio::sync::broadcast::Receiver<ServerEvent>) -> bool {
    let deadline = Instant::now() + Duration::from_secs(2);
    while Instant::now() < deadline {
        let remaining = deadline.saturating_duration_since(Instant::now());
        match tokio::time::timeout(remaining, events.recv()).await {
            Ok(Ok(event)) if event.kind == "files" => return true,
            Ok(Ok(_)) => {}
            Ok(Err(_)) | Err(_) => break,
        }
    }
    false
}

fn find_snapshot(path: &Path) -> Option<PathBuf> {
    let mut pending = vec![path.to_path_buf()];
    while let Some(dir) = pending.pop() {
        for entry in fs::read_dir(dir).ok()? {
            let entry = entry.ok()?;
            let path = entry.path();
            if path.is_dir() {
                pending.push(path);
            } else if path.file_name().is_some_and(|name| name == "snapshot.bin") {
                return Some(path);
            }
        }
    }
    None
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn native_watch_tracks_create_rename_overwrite_and_delete() {
    let temp = TempDir::new().unwrap();
    let service = open(&temp).await;
    fs::write(service.root().join("seed.txt"), b"seed").unwrap();
    let status = build(&service, "", true).await;
    assert!(status.persistent);
    assert!(status.watching);

    let alpha = service.root().join("alpha.txt");
    fs::write(&alpha, b"one").unwrap();
    fs::write(&alpha, b"two").unwrap();
    wait_names(&service, "alpha", &["alpha.txt"]).await;

    let beta = service.root().join("beta.txt");
    fs::rename(&alpha, &beta).unwrap();
    wait_names(&service, "alpha", &[]).await;
    wait_names(&service, "beta", &["beta.txt"]).await;
    fs::remove_file(&beta).unwrap();
    wait_names(&service, "beta", &[]).await;

    fs::write(service.root().join("case.txt"), b"case").unwrap();
    wait_names(&service, "case", &["case.txt"]).await;
    fs::rename(
        service.root().join("case.txt"),
        service.root().join("CASE.txt"),
    )
    .unwrap();
    wait_names(&service, "case", &["CASE.txt"]).await;

    fs::write(service.root().join("keep.txt"), b"old").unwrap();
    fs::write(service.root().join("replace.txt"), b"new").unwrap();
    wait_names(&service, "keep", &["keep.txt"]).await;
    wait_names(&service, "replace", &["replace.txt"]).await;
    fs::rename(
        service.root().join("replace.txt"),
        service.root().join("keep.txt"),
    )
    .unwrap();
    wait_names(&service, "keep", &["keep.txt"]).await;
    wait_names(&service, "replace", &[]).await;
    service.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn kinds_filter_ignores_unrelated_file_events_but_keeps_directory_dirty() {
    let temp = TempDir::new().unwrap();
    let service = open(&temp).await;
    fs::create_dir(service.root().join("nested")).unwrap();
    fs::create_dir(service.root().join("plain")).unwrap();
    fs::write(service.root().join("seed.mp4"), b"video").unwrap();
    fs::write(service.root().join("keep.txt"), b"old").unwrap();
    fs::write(service.root().join("other.pdf"), b"doc").unwrap();
    fs::write(service.root().join("nested").join("clip.mp4"), b"video").unwrap();
    fs::write(service.root().join("nested").join("ignored.pdf"), b"doc").unwrap();

    let before = build_with_kinds(&service, "", true, &["video"]).await;
    assert_eq!(before.kinds, ["video"]);
    assert_eq!(before.files, 2);
    assert!(before.directories >= 1);
    wait_names(&service, "clip", &["clip.mp4"]).await;
    wait_names(&service, "ignored", &[]).await;
    wait_names(&service, "keep", &[]).await;

    tokio::time::sleep(Duration::from_millis(200)).await;
    let mut events = service.subscribe();
    fs::write(service.root().join("keep.txt"), b"changed").unwrap();
    fs::rename(
        service.root().join("other.pdf"),
        service.root().join("other.docx"),
    )
    .unwrap();
    tokio::time::sleep(Duration::from_millis(700)).await;
    let quiet = service.file_index_status().await.unwrap();
    assert!(!quiet.dirty, "{quiet:?}");
    assert_eq!(quiet.files, before.files);
    assert_eq!(quiet.disk_bytes, before.disk_bytes);
    assert_eq!(quiet.built_at, before.built_at);
    assert!(events.try_recv().is_err());

    fs::rename(service.root().join("plain"), service.root().join("renamed")).unwrap();
    let dirty = wait_status(
        &service,
        "filtered directory dirty",
        Duration::from_secs(8),
        |status| status.dirty,
    )
    .await;
    assert!(dirty.watching);
    assert_eq!(dirty.files, before.files);
    assert_eq!(dirty.built_at, before.built_at);
    service.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn kinds_filter_tracks_both_sides_of_cross_type_renames() {
    let temp = TempDir::new().unwrap();
    let service = open(&temp).await;
    fs::create_dir(service.root().join("nested")).unwrap();
    fs::write(service.root().join("clip.mp4"), b"video").unwrap();
    fs::write(service.root().join("note.txt"), b"doc").unwrap();
    fs::write(service.root().join("nested").join("deep.mp4"), b"video").unwrap();
    fs::write(service.root().join("nested").join("ignored.pdf"), b"doc").unwrap();

    let before = build_with_kinds(&service, "", true, &["video"]).await;
    assert_eq!(before.kinds, ["video"]);
    assert_eq!(before.files, 2);
    wait_names(&service, "deep", &["deep.mp4"]).await;
    wait_names(&service, "ignored", &[]).await;
    wait_names(&service, "note", &[]).await;

    fs::rename(
        service.root().join("clip.mp4"),
        service.root().join("clip.txt"),
    )
    .unwrap();
    wait_names(&service, "clip", &[]).await;
    fs::rename(
        service.root().join("clip.txt"),
        service.root().join("clip.mp4"),
    )
    .unwrap();
    wait_names(&service, "clip", &["clip.mp4"]).await;

    fs::rename(
        service.root().join("note.txt"),
        service.root().join("movie.mp4"),
    )
    .unwrap();
    wait_names(&service, "movie", &["movie.mp4"]).await;
    fs::rename(
        service.root().join("movie.mp4"),
        service.root().join("movie.pdf"),
    )
    .unwrap();
    wait_names(&service, "movie", &[]).await;

    fs::rename(
        service.root().join("nested").join("deep.mp4"),
        service.root().join("nested").join("deep.webm"),
    )
    .unwrap();
    wait_names(&service, "deep", &["deep.webm"]).await;
    let status = service.file_index_status().await.unwrap();
    assert_eq!(status.files, 2);
    service.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn directory_events_mark_dirty_without_rescanning() {
    let temp = TempDir::new().unwrap();
    let service = open(&temp).await;
    fs::write(service.root().join("seed.txt"), b"seed").unwrap();
    let before = build(&service, "", true).await;
    let built_at = before.built_at;

    fs::create_dir(service.root().join("newdir")).unwrap();
    let dirty = wait_status(
        &service,
        "directory dirty",
        Duration::from_secs(8),
        |status| status.dirty,
    )
    .await;
    assert!(dirty.watching);
    assert_eq!(dirty.files, before.files);
    assert_eq!(dirty.built_at, built_at);

    fs::write(service.root().join("newdir").join("inside.txt"), b"file").unwrap();
    tokio::time::sleep(Duration::from_millis(700)).await;
    let status = service.file_index_status().await.unwrap();
    assert!(status.dirty);
    assert!(status.watching);
    assert_eq!(status.files, before.files);
    assert_eq!(status.built_at, built_at);
    wait_names(&service, "inside", &[]).await;
    service.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn playback_and_manual_pause_only_buffer_changes() {
    let temp = TempDir::new().unwrap();
    let service = open(&temp).await;
    fs::write(service.root().join("seed.txt"), b"seed").unwrap();
    let before = build(&service, "", true).await;

    service
        .media_index_action(MediaIndexRequest {
            action: "playing".into(),
            session: Some("watch-test".into()),
        })
        .await
        .unwrap();
    wait_status(
        &service,
        "playback pause",
        Duration::from_secs(4),
        |status| status.playback_paused,
    )
    .await;
    fs::write(service.root().join("held.txt"), b"held").unwrap();
    tokio::time::sleep(Duration::from_millis(1200)).await;
    assert!(index_search(&service, "held").await.items.is_empty());
    let paused = service.file_index_status().await.unwrap();
    assert_eq!(paused.files, before.files);
    assert!(!paused.dirty);

    service
        .media_index_action(MediaIndexRequest {
            action: "stopped".into(),
            session: Some("watch-test".into()),
        })
        .await
        .unwrap();
    wait_names(&service, "held", &["held.txt"]).await;

    service
        .file_index_command(command("pause", "", true, true))
        .await
        .unwrap();
    fs::write(service.root().join("manual-held.txt"), b"held").unwrap();
    tokio::time::sleep(Duration::from_millis(900)).await;
    assert!(index_search(&service, "manual-held").await.items.is_empty());

    service
        .file_index_command(command("resume", "", true, true))
        .await
        .unwrap();
    wait_names(&service, "manual-held", &["manual-held.txt"]).await;
    service.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn replacement_and_clear_isolate_old_watchers() {
    let temp = TempDir::new().unwrap();
    let service = open(&temp).await;
    let first = service.root().join("first");
    let second = service.root().join("second");
    fs::create_dir_all(&first).unwrap();
    fs::create_dir_all(&second).unwrap();
    fs::write(first.join("seed-a.txt"), b"a").unwrap();
    fs::write(second.join("seed-b.txt"), b"b").unwrap();

    build(&service, "first", true).await;
    wait_names(&service, "seed-a", &["seed-a.txt"]).await;
    let replaced = build(&service, "second", true).await;
    assert_eq!(replaced.path, "second");
    wait_names(&service, "seed-b", &["seed-b.txt"]).await;

    let mut events = service.subscribe();
    fs::write(first.join("ghost.txt"), b"ghost").unwrap();
    tokio::time::sleep(Duration::from_millis(900)).await;
    assert!(
        events.try_recv().is_err(),
        "the replaced watcher still published changes"
    );
    assert!(index_search(&service, "ghost").await.items.is_empty());

    let mut events = service.subscribe();
    fs::write(second.join("fresh.txt"), b"fresh").unwrap();
    wait_names(&service, "fresh", &["fresh.txt"]).await;
    assert!(wait_files_event(&mut events).await);

    let cleared = service
        .file_index_command(command("clear", "", true, true))
        .await
        .unwrap();
    assert!(!cleared.ready);
    assert!(!cleared.watching);
    fs::write(second.join("late.txt"), b"late").unwrap();
    tokio::time::sleep(Duration::from_millis(800)).await;
    let status = service.file_index_status().await.unwrap();
    assert!(!status.ready);
    assert!(!status.watching);
    assert!(index_search(&service, "late").await.items.is_empty());
    service.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn data_dir_parent_cannot_be_registered_for_watching() {
    let temp = TempDir::new().unwrap();
    let workspace = temp.path().join("workspace");
    let share = workspace.join("share");
    let state = workspace.join("state");
    let service = AppService::new(core_config(share, state)).await.unwrap();
    let response = service
        .file_index_command(FileIndexCommand {
            action: "build".into(),
            path: workspace.to_string_lossy().into_owned(),
            persistent: true,
            watch: true,
            confirm_volume: false,
            kinds: Vec::new(),
        })
        .await;
    match response {
        Err(error) => assert!(error.to_string().contains("数据目录"), "{error}"),
        Ok(_) => {
            let status = wait_status(
                &service,
                "data-dir parent build",
                Duration::from_secs(8),
                |status| !status.running && status.ready,
            )
            .await;
            assert!(!status.watching);
            assert!(
                status
                    .error
                    .as_deref()
                    .is_some_and(|error| error.contains("数据目录")),
                "{:?}",
                status.error
            );
        }
    }
    service.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn paused_overflow_marks_dirty_and_never_rescans() {
    let temp = TempDir::new().unwrap();
    let service = open(&temp).await;
    fs::write(service.root().join("seed.txt"), b"seed").unwrap();
    let before = build(&service, "", true).await;
    service
        .file_index_command(command("pause", "", true, true))
        .await
        .unwrap();

    let root = service.root().to_path_buf();
    tokio::task::spawn_blocking(move || {
        for index in 0..2100 {
            fs::write(root.join(format!("bulk-{index:04}.txt")), b"x").unwrap();
        }
    })
    .await
    .unwrap();
    service
        .file_index_command(command("resume", "", true, true))
        .await
        .unwrap();
    let dirty = wait_status(
        &service,
        "overflow dirty",
        Duration::from_secs(10),
        |status| status.dirty && status.watching,
    )
    .await;
    assert!(dirty.error.is_none(), "{:?}", dirty.error);
    assert!(dirty.files < before.files + 2100);
    assert_eq!(dirty.built_at, before.built_at);
    tokio::time::sleep(Duration::from_millis(800)).await;
    let status = service.file_index_status().await.unwrap();
    assert!(status.dirty);
    assert!(status.watching);
    assert!(status.files < before.files + 2100);
    assert_eq!(status.built_at, before.built_at);
    service.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn incremental_change_is_checkpointed_and_restored() {
    let temp = TempDir::new().unwrap();
    let share = temp.path().join("share");
    let state = temp.path().join("state");
    let service = reopen(&share, &state).await;
    fs::write(service.root().join("seed.txt"), b"seed").unwrap();
    let before = build(&service, "", true).await;
    let initial_bytes = before.disk_bytes;
    assert!(initial_bytes > 0);

    fs::write(service.root().join("incremental.txt"), b"incremental").unwrap();
    wait_names(&service, "incremental", &["incremental.txt"]).await;
    let pending = service.file_index_status().await.unwrap();
    assert!(pending.dirty);
    assert_eq!(pending.disk_bytes, initial_bytes);

    let saved = wait_status(
        &service,
        "incremental checkpoint",
        Duration::from_secs(40),
        |status| {
            status.watching
                && !status.dirty
                && status.disk_bytes > initial_bytes
                && status.disk_bytes > 0
        },
    )
    .await;
    assert_eq!(saved.files, before.files + 1);
    service.shutdown().await;
    drop(service);

    let restored = reopen(&share, &state).await;
    let status = restored.file_index_status().await.unwrap();
    assert!(status.ready);
    assert!(status.persistent);
    assert!(status.dirty);
    assert!(status.files > before.files);
    wait_names(&restored, "incremental", &["incremental.txt"]).await;
    restored.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn corrupt_snapshot_reports_error_without_scanning() {
    let temp = TempDir::new().unwrap();
    let share = temp.path().join("share");
    let state = temp.path().join("state");
    let service = reopen(&share, &state).await;
    fs::write(service.root().join("seed.txt"), b"seed").unwrap();
    build(&service, "", true).await;
    service.shutdown().await;
    drop(service);

    let snapshot = find_snapshot(&state).expect("snapshot path");
    fs::write(&snapshot, b"broken").unwrap();
    let restored = reopen(&share, &state).await;
    fs::write(restored.root().join("after-corruption.txt"), b"new").unwrap();
    let status = restored.file_index_status().await.unwrap();
    assert!(!status.ready);
    assert!(!status.watching);
    assert!(status
        .error
        .as_deref()
        .is_some_and(|error| error.contains("快照")));
    tokio::time::sleep(Duration::from_millis(600)).await;
    let status = restored.file_index_status().await.unwrap();
    assert!(!status.ready);
    assert!(!status.watching);
    assert_eq!(status.files, 0);
    restored.shutdown().await;
}
