use meridian_core::{models::*, AppService, CoreConfig, CoreError};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;
use tempfile::TempDir;

async fn open(temp: &TempDir) -> AppService {
    let mut config = CoreConfig::new(temp.path().join("share"), temp.path().join("state"));
    config.discover_tools = false;
    AppService::new(config).await.unwrap()
}

fn build_command(path: impl Into<String>, persistent: bool) -> FileIndexCommand {
    FileIndexCommand {
        action: "build".to_string(),
        path: path.into(),
        persistent,
        kinds: Vec::new(),
        watch: false,
        confirm_volume: false,
    }
}

fn build_command_with_kinds(
    path: impl Into<String>,
    persistent: bool,
    kinds: &[&str],
) -> FileIndexCommand {
    FileIndexCommand {
        kinds: kinds.iter().map(|kind| (*kind).to_string()).collect(),
        ..build_command(path, persistent)
    }
}

fn action_command(action: &str) -> FileIndexCommand {
    FileIndexCommand {
        action: action.to_string(),
        ..Default::default()
    }
}

async fn wait_idle(service: &AppService) -> FileIndexStatus {
    tokio::time::timeout(Duration::from_secs(20), async {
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

fn find_snapshot_file(root: &Path) -> Option<PathBuf> {
    let entries = fs::read_dir(root).ok()?;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            if let Some(found) = find_snapshot_file(&path) {
                return Some(found);
            }
        } else if entry.file_name() == "snapshot.bin" {
            return Some(path);
        }
    }
    None
}

fn create_files(directory: &Path, count: usize) -> usize {
    fs::create_dir_all(directory).unwrap();
    for index in 0..count {
        fs::write(directory.join(format!("file-{index:05}.txt")), b"x").unwrap();
    }
    count
}

#[tokio::test]
async fn persistent_build_survives_temp_override_restart_and_clear() {
    let temp = TempDir::new().unwrap();
    let service = open(&temp).await;
    let root = service.root().to_path_buf();
    fs::create_dir_all(root.join("docs/sub")).unwrap();
    fs::write(root.join("docs/Clip.MP4"), b"video").unwrap();
    fs::write(root.join("docs/sub/photo.jpg"), b"image").unwrap();
    fs::write(root.join("docs/note.txt"), b"text").unwrap();
    fs::create_dir_all(root.join("docs/.hidden")).unwrap();
    fs::write(root.join("docs/.hidden/secret.txt"), b"hidden").unwrap();
    fs::create_dir_all(root.join("docs/.meridian-uploads")).unwrap();
    fs::write(root.join("docs/.meridian-uploads/partial.bin"), b"partial").unwrap();
    fs::create_dir_all(root.join("other")).unwrap();
    fs::write(root.join("other/item.txt"), b"other").unwrap();

    let initial = service.file_index_status().await.unwrap();
    assert!(!initial.ready);
    assert!(!initial.running);
    assert_eq!(initial.path, "");
    assert_eq!(initial.disk_bytes, 0);
    assert_eq!(initial.watch_supported, cfg!(feature = "library"));
    assert_eq!(
        initial.everything_compiled,
        cfg!(all(feature = "everything", windows))
    );

    service
        .file_index_command(build_command("docs", true))
        .await
        .unwrap();
    let built = wait_idle(&service).await;
    assert!(built.ready);
    assert!(built.persistent);
    assert!(!built.running);
    assert_eq!(built.path, "docs");
    assert_eq!(built.files, 3);
    assert_eq!(built.directories, 1);
    assert!(built.memory_bytes > 0);
    assert!(built.disk_bytes > 0);
    assert!(built.built_at.is_some());
    assert!(!built.dirty);
    assert!(built.kinds.is_empty());
    assert!(built.skipped >= 2);
    let original_snapshot_bytes = built.disk_bytes;
    let snapshot = find_snapshot_file(&temp.path().join("state")).unwrap();
    assert_eq!(
        fs::metadata(&snapshot).unwrap().len(),
        original_snapshot_bytes
    );

    service
        .file_index_command(build_command("other", false))
        .await
        .unwrap();
    let temporary = wait_idle(&service).await;
    assert!(temporary.ready);
    assert!(!temporary.persistent);
    assert_eq!(temporary.path, "other");
    assert_eq!(temporary.files, 1);
    assert_eq!(temporary.disk_bytes, original_snapshot_bytes);
    assert_eq!(
        fs::metadata(&snapshot).unwrap().len(),
        original_snapshot_bytes
    );
    service.shutdown().await;

    let restarted = open(&temp).await;
    let restored = restarted.file_index_status().await.unwrap();
    assert!(restored.ready);
    assert!(restored.persistent);
    assert_eq!(restored.path, "docs");
    assert_eq!(restored.files, 3);
    assert_eq!(restored.directories, 1);
    assert_eq!(restored.disk_bytes, original_snapshot_bytes);
    assert!(restored.dirty);

    restarted
        .file_index_command(build_command("other", false))
        .await
        .unwrap();
    let temp_again = wait_idle(&restarted).await;
    assert!(temp_again.ready);
    assert!(!temp_again.persistent);
    assert_eq!(temp_again.path, "other");
    assert_eq!(temp_again.disk_bytes, original_snapshot_bytes);

    let cleared = restarted
        .file_index_command(action_command("clear"))
        .await
        .unwrap();
    assert!(!cleared.ready);
    assert!(!cleared.persistent);
    assert!(!cleared.running);
    assert_eq!(cleared.disk_bytes, 0);
    assert!(find_snapshot_file(&temp.path().join("state")).is_none());
    assert!(root.join("docs/Clip.MP4").is_file());
    assert!(root.join("docs/sub/photo.jpg").is_file());
    restarted.shutdown().await;

    let third = open(&temp).await;
    let empty = third.file_index_status().await.unwrap();
    assert!(!empty.ready);
    assert_eq!(empty.disk_bytes, 0);
    third.shutdown().await;
}

#[tokio::test]
async fn persistent_rebuild_atomically_replaces_previous_snapshot() {
    let temp = TempDir::new().unwrap();
    let service = open(&temp).await;
    let root = service.root().to_path_buf();
    fs::create_dir_all(root.join("docs")).unwrap();
    fs::create_dir_all(root.join("other")).unwrap();
    fs::write(root.join("docs/first.txt"), b"first").unwrap();
    fs::write(root.join("other/second.txt"), b"second").unwrap();

    service
        .file_index_command(build_command("docs", true))
        .await
        .unwrap();
    assert_eq!(wait_idle(&service).await.path, "docs");

    service
        .file_index_command(build_command("other", true))
        .await
        .unwrap();
    let replaced = wait_idle(&service).await;
    assert!(replaced.ready);
    assert!(replaced.persistent);
    assert_eq!(replaced.path, "other");
    assert_eq!(replaced.files, 1);
    service.shutdown().await;

    let restarted = open(&temp).await;
    let restored = restarted.file_index_status().await.unwrap();
    assert!(restored.ready);
    assert!(restored.persistent);
    assert_eq!(restored.path, "other");
    assert_eq!(restored.files, 1);
    restarted.shutdown().await;
}

#[tokio::test]
async fn kinds_filter_files_keep_directories_and_survive_snapshot_restore() {
    let temp = TempDir::new().unwrap();
    let service = open(&temp).await;
    let root = service.root().to_path_buf();
    for directory in [
        "media/clips",
        "media/music",
        "media/pictures",
        "media/docs",
        "media/misc",
    ] {
        fs::create_dir_all(root.join(directory)).unwrap();
    }
    for file in [
        "media/clips/clip.MP4",
        "media/music/song.mp3",
        "media/pictures/photo.png",
        "media/docs/report.pdf",
        "media/docs/note.md",
        "media/docs/book.epub",
        "media/docs/script.py",
        "media/misc/blob.bin",
    ] {
        fs::write(root.join(file), b"x").unwrap();
    }

    let mut invalid = build_command("media", false);
    invalid.kinds = vec!["video".to_string(), "archive".to_string()];
    assert!(matches!(
        service.file_index_command(invalid).await,
        Err(CoreError::BadRequest(_))
    ));
    let untouched = service.file_index_status().await.unwrap();
    assert!(!untouched.running);
    assert!(!untouched.ready);
    assert!(untouched.error.is_none());

    service
        .file_index_command(build_command_with_kinds(
            "media",
            true,
            &[" Video ", "DOCUMENT", "video"],
        ))
        .await
        .unwrap();
    let built = wait_idle(&service).await;
    assert!(built.ready);
    assert!(built.persistent);
    assert_eq!(built.kinds, vec!["video", "document"]);
    assert_eq!(built.files, 4);
    assert_eq!(built.directories, 5);
    assert_eq!(built.skipped, 0);

    let clip = service
        .search_files_with_engine(
            AccessScope::Local,
            SearchOptions {
                path: "media".to_string(),
                query: "clip.MP4".to_string(),
                limit: 20,
                engine: "index".to_string(),
                kind: "video".to_string(),
                global: false,
            },
        )
        .await
        .unwrap();
    assert_eq!(clip.engine, "index");
    assert_eq!(clip.items.len(), 1);
    assert_eq!(clip.items[0].name, "clip.MP4");

    let excluded = service
        .search_files_with_engine(
            AccessScope::Local,
            SearchOptions {
                path: "media".to_string(),
                query: "song".to_string(),
                limit: 20,
                engine: "index".to_string(),
                kind: String::new(),
                global: false,
            },
        )
        .await
        .unwrap();
    assert_eq!(excluded.engine, "index");
    assert!(excluded.items.is_empty());

    let folder = service
        .search_files_with_engine(
            AccessScope::Local,
            SearchOptions {
                path: "media".to_string(),
                query: "music".to_string(),
                limit: 20,
                engine: "index".to_string(),
                kind: "folder".to_string(),
                global: false,
            },
        )
        .await
        .unwrap();
    assert_eq!(folder.items.len(), 1);
    assert!(folder.items[0].is_dir);
    service.shutdown().await;

    let restarted = open(&temp).await;
    let restored = restarted.file_index_status().await.unwrap();
    assert!(restored.ready);
    assert!(restored.persistent);
    assert_eq!(restored.kinds, vec!["video", "document"]);
    assert_eq!(restored.files, 4);
    assert_eq!(restored.directories, 5);
    restarted.shutdown().await;
}

#[tokio::test]
async fn wide_directory_tree_is_traversed_without_a_width_limit() {
    let temp = TempDir::new().unwrap();
    let service = open(&temp).await;
    let wide = service.root().join("wide");
    fs::create_dir_all(&wide).unwrap();
    let count = 8250usize;
    for index in 0..count {
        fs::create_dir(wide.join(format!("d{index:05}"))).unwrap();
    }
    fs::write(wide.join("d08249/leaf.txt"), b"leaf").unwrap();

    service
        .file_index_command(build_command("wide", false))
        .await
        .unwrap();
    let status = wait_idle(&service).await;
    assert!(status.ready);
    assert!(status.error.is_none());
    assert_eq!(status.files, 1);
    assert_eq!(status.directories, count as u64);
    service.shutdown().await;
}

#[tokio::test]
async fn explicit_local_parent_scan_prunes_private_data_directory() {
    let temp = TempDir::new().unwrap();
    let service = open(&temp).await;
    let root = service.root().to_path_buf();
    fs::create_dir_all(root.join("visible")).unwrap();
    fs::write(root.join("visible/one.txt"), b"one").unwrap();
    fs::write(temp.path().join("outside.txt"), b"outside").unwrap();

    package_private_state(&temp);
    service
        .file_index_command(build_command(
            temp.path().to_string_lossy().to_string(),
            false,
        ))
        .await
        .unwrap();
    let status = wait_idle(&service).await;
    assert!(status.ready);
    assert!(!status.persistent);
    assert_eq!(status.files, 2);
    assert_eq!(status.directories, 2);
    assert!(status.skipped >= 1);
    assert!(root.join("visible/one.txt").is_file());
    service.shutdown().await;
}

fn package_private_state(temp: &TempDir) {
    fs::create_dir_all(temp.path().join("state/private")).unwrap();
    fs::write(temp.path().join("state/private/db.bin"), b"private").unwrap();
}

#[tokio::test]
async fn invalid_scopes_watch_and_volume_confirmation_fail_before_scanning() {
    let temp = TempDir::new().unwrap();
    let service = open(&temp).await;
    let root = service.root().to_path_buf();
    fs::create_dir_all(root.join("docs")).unwrap();
    fs::write(root.join("docs/a.txt"), b"a").unwrap();

    let private = temp.path().join("state");
    assert!(service
        .file_index_command(build_command(private.to_string_lossy().to_string(), false))
        .await
        .is_err());

    let mut watch_without_persist = build_command("docs", false);
    watch_without_persist.watch = true;
    assert!(service
        .file_index_command(watch_without_persist)
        .await
        .is_err());

    let volume = current_volume_root();
    assert!(service
        .file_index_command(build_command(volume.clone(), false))
        .await
        .is_err());
    let mut watched_volume = build_command(volume, true);
    watched_volume.watch = true;
    watched_volume.confirm_volume = true;
    assert!(service.file_index_command(watched_volume).await.is_err());
    let status = service.file_index_status().await.unwrap();
    assert!(!status.running);
    assert!(!status.ready);
    assert!(status.error.is_none());
    service.shutdown().await;
}

fn current_volume_root() -> String {
    #[cfg(windows)]
    {
        use std::path::Component;
        let cwd = std::env::current_dir().unwrap();
        for component in cwd.components() {
            if let Component::Prefix(prefix) = component {
                let text = prefix.as_os_str().to_string_lossy();
                let cleaned = text.strip_prefix(r"\\?\").unwrap_or(&text);
                if let Some(drive) = cleaned.chars().next() {
                    return format!("{drive}:/");
                }
            }
        }
        "C:/".to_string()
    }
    #[cfg(not(windows))]
    {
        "/".to_string()
    }
}

#[tokio::test]
async fn pause_resume_and_playback_pause_control_completion() {
    let temp = TempDir::new().unwrap();
    let service = open(&temp).await;
    let root = service.root().to_path_buf();
    fs::create_dir_all(root.join("docs")).unwrap();
    fs::write(root.join("docs/a.txt"), b"a").unwrap();
    fs::write(root.join("docs/b.txt"), b"b").unwrap();

    let paused = service
        .file_index_command(action_command("pause"))
        .await
        .unwrap();
    assert!(paused.paused);
    let resumed = service
        .file_index_command(action_command("resume"))
        .await
        .unwrap();
    assert!(!resumed.paused);

    #[cfg(feature = "library")]
    {
        service
            .media_index_action(MediaIndexRequest {
                action: "playing".to_string(),
                session: Some("file-index-job-test".to_string()),
            })
            .await
            .unwrap();
        service
            .file_index_command(build_command("docs", false))
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_millis(60)).await;
        let held = service.file_index_status().await.unwrap();
        assert!(held.running);
        assert!(held.paused);
        assert!(held.playback_paused);
        assert_eq!(held.visited, 0);

        let manually_paused = service
            .file_index_command(action_command("pause"))
            .await
            .unwrap();
        assert!(manually_paused.paused);
        let resumed = service
            .file_index_command(action_command("resume"))
            .await
            .unwrap();
        assert!(resumed.paused);
        assert!(resumed.playback_paused);
        service
            .media_index_action(MediaIndexRequest {
                action: "stopped".to_string(),
                session: Some("file-index-job-test".to_string()),
            })
            .await
            .unwrap();
        let finished = wait_idle(&service).await;
        assert!(finished.ready);
        assert_eq!(finished.files, 2);
        assert!(!finished.paused);
        assert!(!finished.playback_paused);
    }
    #[cfg(not(feature = "library"))]
    {
        service
            .file_index_command(build_command("docs", false))
            .await
            .unwrap();
        let finished = wait_idle(&service).await;
        assert!(finished.ready);
        assert_eq!(finished.files, 2);
        assert!(!finished.paused);
    }
    service.shutdown().await;
}

#[tokio::test]
async fn cancel_keeps_previous_index_and_does_not_commit_partial_scan() {
    let temp = TempDir::new().unwrap();
    let service = open(&temp).await;
    let root = service.root().to_path_buf();
    fs::create_dir_all(root.join("docs")).unwrap();
    fs::write(root.join("docs/keep.txt"), b"keep").unwrap();
    service
        .file_index_command(build_command("docs", true))
        .await
        .unwrap();
    let baseline = wait_idle(&service).await;
    assert!(baseline.ready);
    assert_eq!(baseline.files, 1);

    let big = root.join("big");
    create_files(&big, 16);
    #[cfg(feature = "library")]
    {
        service
            .media_index_action(MediaIndexRequest {
                action: "playing".to_string(),
                session: Some("file-index-cancel-test".to_string()),
            })
            .await
            .unwrap();
        service
            .file_index_command(build_command("big", false))
            .await
            .unwrap();
        let running = service.file_index_status().await.unwrap();
        assert!(running.running);
        service
            .file_index_command(action_command("cancel"))
            .await
            .unwrap();
        service
            .media_index_action(MediaIndexRequest {
                action: "stopped".to_string(),
                session: Some("file-index-cancel-test".to_string()),
            })
            .await
            .unwrap();
    }
    #[cfg(not(feature = "library"))]
    {
        service
            .file_index_command(action_command("pause"))
            .await
            .unwrap();
        service
            .file_index_command(build_command("big", false))
            .await
            .unwrap();
        service
            .file_index_command(action_command("cancel"))
            .await
            .unwrap();
    }
    let after = wait_idle(&service).await;
    assert!(after.ready);
    assert_eq!(after.path, "docs");
    assert_eq!(after.files, 1);
    assert!(after.persistent);
    assert_eq!(after.disk_bytes, baseline.disk_bytes);
    assert!(after.error.is_none());
    service.shutdown().await;
}

#[tokio::test]
async fn cold_restore_rejects_revoked_remote_root_and_link_replacement() {
    let temp = TempDir::new().unwrap();
    let extra = temp.path().join("extra");
    fs::create_dir_all(extra.join("sub")).unwrap();
    fs::write(extra.join("sub/shared.txt"), b"shared").unwrap();
    let service = open(&temp).await;
    service
        .update_settings(SettingsPatch {
            remote_roots: Some(vec![SharedRootInput {
                id: Some("extra".to_string()),
                name: Some("Extra".to_string()),
                path: extra.to_string_lossy().to_string(),
            }]),
            ..Default::default()
        })
        .await
        .unwrap();
    service
        .file_index_command(build_command("@root/extra/sub", true))
        .await
        .unwrap();
    let built = wait_idle(&service).await;
    assert!(built.ready);
    assert_eq!(built.files, 1);
    service.shutdown().await;

    let revoked = open(&temp).await;
    revoked
        .update_settings(SettingsPatch {
            remote_roots: Some(Vec::new()),
            ..Default::default()
        })
        .await
        .unwrap();
    let denied = revoked.file_index_status().await.unwrap();
    assert!(!denied.ready);
    assert!(denied.error.is_some());
    assert!(denied.disk_bytes > 0);
    let cleared = revoked
        .file_index_command(action_command("clear"))
        .await
        .unwrap();
    assert!(!cleared.ready);
    assert_eq!(cleared.disk_bytes, 0);
    assert!(extra.join("sub/shared.txt").is_file());
    revoked.shutdown().await;

    let links = TempDir::new().unwrap();
    let link_service = open(&links).await;
    let root = link_service.root().to_path_buf();
    fs::create_dir_all(root.join("docs")).unwrap();
    fs::write(root.join("docs/item.txt"), b"item").unwrap();
    link_service
        .file_index_command(build_command("docs", true))
        .await
        .unwrap();
    assert!(wait_idle(&link_service).await.ready);
    link_service.shutdown().await;
    fs::rename(root.join("docs"), root.join("docs-real")).unwrap();
    let symlink_created = {
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink("docs-real", root.join("docs")).is_ok()
        }
        #[cfg(windows)]
        {
            std::os::windows::fs::symlink_dir("docs-real", root.join("docs")).is_ok()
        }
    };
    if symlink_created {
        let replaced = open(&links).await;
        let status = replaced.file_index_status().await.unwrap();
        assert!(!status.ready);
        assert!(status.error.is_some());
        let cleared = replaced
            .file_index_command(action_command("clear"))
            .await
            .unwrap();
        assert!(!cleared.ready);
        assert_eq!(cleared.disk_bytes, 0);
        replaced.shutdown().await;
    }
}

#[tokio::test]
async fn corrupt_snapshot_is_reported_clearable_and_rebuildable() {
    let temp = TempDir::new().unwrap();
    let service = open(&temp).await;
    let root = service.root().to_path_buf();
    fs::create_dir_all(root.join("docs")).unwrap();
    fs::write(root.join("docs/item.txt"), b"item").unwrap();
    service
        .file_index_command(build_command("docs", true))
        .await
        .unwrap();
    assert!(wait_idle(&service).await.ready);
    service.shutdown().await;

    let state = temp.path().join("state");
    let snapshot = find_snapshot_file(&state).unwrap();
    fs::write(&snapshot, b"broken").unwrap();
    let broken = open(&temp).await;
    let status = broken.file_index_status().await.unwrap();
    assert!(!status.ready);
    assert!(status.error.is_some());
    assert_eq!(status.disk_bytes, 6);
    let cleared = broken
        .file_index_command(action_command("clear"))
        .await
        .unwrap();
    assert_eq!(cleared.disk_bytes, 0);
    assert!(find_snapshot_file(&state).is_none());

    broken
        .file_index_command(build_command("docs", true))
        .await
        .unwrap();
    let rebuilt = wait_idle(&broken).await;
    assert!(rebuilt.ready);
    assert_eq!(rebuilt.files, 1);
    assert!(rebuilt.error.is_none());
    broken.shutdown().await;

    let recovered = open(&temp).await;
    let status = recovered.file_index_status().await.unwrap();
    assert!(status.ready);
    assert_eq!(status.path, "docs");
    assert_eq!(status.files, 1);
    recovered.shutdown().await;
}
