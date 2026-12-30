#![cfg(feature = "library")]

use meridian_core::{models::*, AppService, CoreConfig};
use std::{fs, time::Duration};
use tempfile::TempDir;

const LOCAL: AccessScope = AccessScope::Local;

async fn open(temp: &TempDir) -> AppService {
    let mut config = CoreConfig::new(temp.path().join("share"), temp.path().join("state"));
    config.discover_tools = false;
    AppService::new(config).await.unwrap()
}

fn source_config(
    paths: &[&str],
    mode: &str,
    media_only: bool,
    recursive: bool,
    categories: &[&str],
) -> MediaSourceConfig {
    MediaSourceConfig {
        paths: paths.iter().map(|value| value.to_string()).collect(),
        mode: mode.to_string(),
        media_only,
        recursive,
        categories: categories.iter().map(|value| value.to_string()).collect(),
    }
}

async fn wait_scan_idle(svc: &AppService) -> LibraryScanProgress {
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let progress = svc.library_scan_progress();
            if !progress.running {
                return progress;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap()
}

async fn wait_discovery(svc: &AppService) {
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let progress = svc.library_scan_progress();
            if progress.total_files.is_some() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
}

async fn indexed_paths(svc: &AppService) -> Vec<String> {
    let mut paths: Vec<String> = sqlx::query_scalar(
        "SELECT path FROM library_files WHERE root_id=(SELECT id FROM active_root) ORDER BY path",
    )
    .fetch_all(svc.pool())
    .await
    .unwrap();
    paths.sort();
    paths
}

async fn start_scan(svc: &AppService) -> u64 {
    let before = svc.library_scan_progress().run_id;
    svc.media_index_action(MediaIndexRequest {
        action: "scan".to_string(),
        session: None,
    })
    .await
    .unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let progress = svc.library_scan_progress();
            if progress.run_id > before && !progress.running {
                return progress.run_id;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn configured_sources_apply_categories_recursion_and_explicit_scans() {
    let temp = TempDir::new().unwrap();
    let svc = open(&temp).await;
    fs::create_dir_all(svc.root().join("Media/Sub")).unwrap();
    fs::create_dir_all(svc.root().join("Outside")).unwrap();
    for path in [
        "Media/clip.mp4",
        "Media/Sub/deep.webm",
        "Media/cover.jpg",
        "Media/song.mp3",
        "Media/note.txt",
        "Media/.hidden.mp4",
        "Media/[123].mp4",
        "Media/linked.mp4",
        "Outside/other.mp4",
    ] {
        fs::write(svc.root().join(path), path.as_bytes()).unwrap();
    }
    let video_id: i64 = sqlx::query_scalar(
        "INSERT INTO videos(extractor,source_id,title,webpage_url,metadata_json,first_seen_at,last_parsed_at)
         VALUES('demo','123','Source','','{}',1,1) RETURNING id",
    )
    .fetch_one(svc.pool())
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO file_links(root_id,video_id,file_key,file_rel,created_at)
         VALUES((SELECT id FROM active_root),?1,'Media/linked.mp4','Media/linked.mp4',1)",
    )
    .bind(video_id)
    .execute(svc.pool())
    .await
    .unwrap();

    let status = svc
        .save_media_sources(source_config(&["Media"], "manual", true, true, &["video"]))
        .await
        .unwrap();
    assert!(status.configured);
    assert!(status.dirty);
    assert!(!status.scan.running);
    assert!(indexed_paths(&svc).await.is_empty());

    let first = svc.scan_library().await.unwrap();
    assert_eq!(first.roots, 1);
    assert_eq!(first.files, 2);
    assert!(indexed_paths(&svc).await == ["Media/Sub/deep.webm", "Media/clip.mp4"]);

    svc.save_media_sources(source_config(
        &["Media"],
        "manual",
        true,
        true,
        &["video", "image"],
    ))
    .await
    .unwrap();
    start_scan(&svc).await;
    assert!(
        indexed_paths(&svc).await == ["Media/Sub/deep.webm", "Media/clip.mp4", "Media/cover.jpg"]
    );

    svc.save_media_sources(source_config(&["Media"], "manual", true, true, &[]))
        .await
        .unwrap();
    svc.scan_library().await.unwrap();
    assert_eq!(indexed_paths(&svc).await.len(), 4);
    assert!(!indexed_paths(&svc)
        .await
        .iter()
        .any(|path| path.ends_with("note.txt")));

    svc.save_media_sources(source_config(&["Media"], "manual", false, false, &[]))
        .await
        .unwrap();
    let final_scan = svc.scan_library().await.unwrap();
    assert!(!final_scan.truncated);
    assert!(
        indexed_paths(&svc).await
            == [
                "Media/clip.mp4",
                "Media/cover.jpg",
                "Media/note.txt",
                "Media/song.mp3",
            ]
    );
    svc.shutdown().await;
}

#[tokio::test]
async fn empty_sources_disable_scanning_but_keep_the_existing_snapshot() {
    let temp = TempDir::new().unwrap();
    let svc = open(&temp).await;
    fs::write(svc.root().join("existing.mp4"), b"old").unwrap();
    assert_eq!(svc.scan_library().await.unwrap().files, 1);

    svc.save_media_sources(source_config(&[], "manual", true, true, &["video"]))
        .await
        .unwrap();
    let before = svc.library_scan_progress().run_id;
    assert!(svc
        .media_index_action(MediaIndexRequest {
            action: "scan".to_string(),
            session: None,
        })
        .await
        .is_err());
    assert_eq!(svc.library_scan_progress().run_id, before);
    assert_eq!(indexed_paths(&svc).await, ["existing.mp4"]);

    svc.upload_file_scoped(LOCAL, "", "new.mp4", false, vec![1])
        .await
        .unwrap();
    assert_eq!(svc.library_scan_progress().run_id, before);
    assert_eq!(indexed_paths(&svc).await, ["existing.mp4"]);

    let snapshot = svc
        .list_library(None, None, None, None, 20, 0)
        .await
        .unwrap();
    assert_eq!(snapshot.total, 1);
    assert!(!snapshot.scan.running);
    svc.shutdown().await;
}

#[tokio::test]
async fn incremental_updates_filter_scope_and_preserve_dirty_without_rescanning() {
    let temp = TempDir::new().unwrap();
    let svc = open(&temp).await;
    fs::create_dir_all(svc.root().join("Media")).unwrap();
    fs::create_dir_all(svc.root().join("Outside")).unwrap();
    fs::write(svc.root().join("Media/initial.mp4"), b"initial").unwrap();
    svc.save_media_sources(source_config(&["Media"], "watch", true, true, &["video"]))
        .await
        .unwrap();
    svc.scan_library().await.unwrap();
    let baseline_run = svc.library_scan_progress().run_id;

    svc.upload_file_scoped(LOCAL, "Media", "clip.mp4", false, vec![1])
        .await
        .unwrap();
    assert!(indexed_paths(&svc)
        .await
        .contains(&"Media/clip.mp4".to_string()));
    assert!(!svc.library_scan_progress().running);
    assert!(!svc.media_source_status().await.unwrap().dirty);
    assert_eq!(svc.library_scan_progress().run_id, baseline_run);

    svc.upload_file_scoped(LOCAL, "Media", "photo.jpg", false, vec![1])
        .await
        .unwrap();
    svc.upload_file_scoped(LOCAL, "Outside", "outside.mp4", false, vec![1])
        .await
        .unwrap();
    let paths = indexed_paths(&svc).await;
    assert!(!paths.iter().any(|path| path.ends_with("photo.jpg")));
    assert!(!paths.iter().any(|path| path.starts_with("Outside/")));
    assert!(!svc.media_source_status().await.unwrap().dirty);
    assert_eq!(svc.library_scan_progress().run_id, baseline_run);

    svc.create_folder_scoped(LOCAL, "Media", "NewFolder")
        .await
        .unwrap();
    assert!(svc.media_source_status().await.unwrap().dirty);
    svc.upload_file_scoped(LOCAL, "Media/NewFolder", "deep.mp4", false, vec![2])
        .await
        .unwrap();
    assert!(indexed_paths(&svc)
        .await
        .contains(&"Media/NewFolder/deep.mp4".to_string()));
    assert!(svc.media_source_status().await.unwrap().dirty);
    assert_eq!(svc.library_scan_progress().run_id, baseline_run);

    svc.delete_entry_scoped(LOCAL, "Media/clip.mp4")
        .await
        .unwrap();
    assert!(!indexed_paths(&svc)
        .await
        .contains(&"Media/clip.mp4".to_string()));
    assert!(svc.media_source_status().await.unwrap().dirty);
    assert_eq!(svc.library_scan_progress().run_id, baseline_run);
    svc.shutdown().await;
}

#[tokio::test]
async fn pause_and_cancel_keep_sql_responsive_and_preserve_old_rows() {
    let temp = TempDir::new().unwrap();
    let svc = open(&temp).await;
    fs::write(svc.root().join("old.mp4"), b"old").unwrap();
    svc.save_media_sources(source_config(&[""], "manual", true, true, &["video"]))
        .await
        .unwrap();
    svc.scan_library().await.unwrap();

    fs::remove_file(svc.root().join("old.mp4")).unwrap();
    fs::write(svc.root().join("new.mp4"), b"new").unwrap();
    let tx = svc.pool().begin_with("BEGIN IMMEDIATE").await.unwrap();
    svc.media_index_action(MediaIndexRequest {
        action: "scan".to_string(),
        session: None,
    })
    .await
    .unwrap();
    wait_discovery(&svc).await;
    let paused = svc
        .media_index_action(MediaIndexRequest {
            action: "pause".to_string(),
            session: None,
        })
        .await
        .unwrap();
    assert!(paused.paused);
    assert!(paused.scan.running);
    tx.rollback().await.unwrap();
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert_eq!(indexed_paths(&svc).await, ["old.mp4"]);
    assert!(svc.library_scan_progress().running);

    svc.media_index_action(MediaIndexRequest {
        action: "resume".to_string(),
        session: None,
    })
    .await
    .unwrap();
    let resumed = wait_scan_idle(&svc).await;
    assert!(!resumed.running);
    assert_eq!(indexed_paths(&svc).await, ["new.mp4"]);

    fs::remove_file(svc.root().join("new.mp4")).unwrap();
    fs::write(svc.root().join("cancel.mp4"), b"cancel").unwrap();
    let tx = svc.pool().begin_with("BEGIN IMMEDIATE").await.unwrap();
    svc.media_index_action(MediaIndexRequest {
        action: "scan".to_string(),
        session: None,
    })
    .await
    .unwrap();
    wait_discovery(&svc).await;
    svc.media_index_action(MediaIndexRequest {
        action: "cancel".to_string(),
        session: None,
    })
    .await
    .unwrap();
    let cancelled = tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            let progress = svc.library_scan_progress();
            if !progress.running {
                return progress;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    tx.rollback().await.unwrap();
    tokio::time::sleep(Duration::from_millis(250)).await;
    assert!(!cancelled.running);
    assert_eq!(indexed_paths(&svc).await, ["new.mp4"]);
    assert_eq!(svc.library_scan_progress().run_id, cancelled.run_id);
    svc.shutdown().await;
}

#[tokio::test]
async fn truncated_scans_preserve_rows_and_the_next_complete_scan_prunes() {
    let temp = TempDir::new().unwrap();
    let svc = open(&temp).await;
    fs::write(svc.root().join("keep.mp4"), b"keep").unwrap();
    fs::write(svc.root().join("gone.mp4"), b"gone").unwrap();
    assert_eq!(svc.scan_library().await.unwrap().files, 2);

    fs::remove_file(svc.root().join("gone.mp4")).unwrap();
    fs::create_dir_all(svc.root().join("d/".repeat(18))).unwrap();
    let partial = svc.scan_library().await.unwrap();
    assert!(partial.truncated);
    assert_eq!(indexed_paths(&svc).await, ["gone.mp4", "keep.mp4"]);

    fs::remove_dir_all(svc.root().join("d")).unwrap();
    let complete = svc.scan_library().await.unwrap();
    assert!(!complete.truncated);
    assert_eq!(indexed_paths(&svc).await, ["keep.mp4"]);
    svc.shutdown().await;
}

#[tokio::test]
async fn startup_prune_uses_remote_prefix_boundaries_and_other_roots_survive() {
    let temp = TempDir::new().unwrap();
    let svc = open(&temp).await;
    fs::write(svc.root().join("public.mp4"), b"public").unwrap();
    svc.scan_library().await.unwrap();
    let keep = temp.path().join("keep");
    fs::create_dir(&keep).unwrap();
    sqlx::query(
        "INSERT INTO remote_roots(id,name,path,created_at,updated_at)
         VALUES('keep','Keep',?1,1,1)",
    )
    .bind(keep.to_string_lossy().into_owned())
    .execute(svc.pool())
    .await
    .unwrap();
    for (root, path) in [
        ("(SELECT id FROM active_root)", "@root/keep/a.mp4"),
        ("(SELECT id FROM active_root)", "@root/gone/b.mp4"),
        ("(SELECT id FROM active_root)", "@root/keeper/c.mp4"),
        ("'other-root'", "@root/gone/other.mp4"),
    ] {
        sqlx::query(&format!(
            "INSERT INTO library_files(root_id,path,file_name,category,file_kind,size,
                modified_at,scanned_at,search_text)
             VALUES({root},?1,?1,'video','video',1,1,1,?1)"
        ))
        .bind(path)
        .execute(svc.pool())
        .await
        .unwrap();
    }
    svc.shutdown().await;

    let next = open(&temp).await;
    assert_eq!(
        indexed_paths(&next).await,
        ["@root/keep/a.mp4", "public.mp4"]
    );
    let other: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM library_files WHERE root_id='other-root' AND path='@root/gone/other.mp4'",
    )
    .fetch_one(next.pool())
    .await
    .unwrap();
    assert_eq!(other, 1);
    next.shutdown().await;
}
