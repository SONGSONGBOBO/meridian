#![cfg(feature = "library")]

use meridian_core::{models::*, AppService, CoreConfig};
use std::{
    fs,
    path::Path,
    time::{Duration, Instant},
};
use tempfile::TempDir;

fn watch_config(paths: &[&str], categories: &[&str]) -> MediaSourceConfig {
    MediaSourceConfig {
        paths: paths.iter().map(|path| path.to_string()).collect(),
        mode: "watch".into(),
        media_only: true,
        recursive: true,
        categories: categories
            .iter()
            .map(|category| category.to_string())
            .collect(),
    }
}

async fn service(tmp: &TempDir) -> AppService {
    let mut config = CoreConfig::new(tmp.path().join("share"), tmp.path().join("state"));
    config.discover_tools = false;
    AppService::new(config).await.unwrap()
}

async fn indexed_paths(service: &AppService) -> Vec<String> {
    sqlx::query_scalar(
        "SELECT path FROM library_files
         WHERE root_id=(SELECT id FROM active_root)
         ORDER BY path",
    )
    .fetch_all(service.pool())
    .await
    .unwrap()
}

async fn wait_watching(service: &AppService, expected: bool) -> MediaSourceStatus {
    let deadline = Instant::now() + Duration::from_secs(8);
    loop {
        let status = service.media_source_status().await.unwrap();
        if status.watching == expected {
            return status;
        }
        if Instant::now() >= deadline {
            panic!("watching did not become {expected}: {status:?}");
        }
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
}

async fn wait_indexed(service: &AppService, expected: &[&str]) {
    let expected: Vec<String> = expected.iter().map(|path| path.to_string()).collect();
    let deadline = Instant::now() + Duration::from_secs(8);
    loop {
        let actual = indexed_paths(service).await;
        if actual == expected {
            return;
        }
        if Instant::now() >= deadline {
            panic!("indexed paths did not become {expected:?}: {actual:?}");
        }
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
}

async fn action(service: &AppService, action: &str, session: Option<&str>) {
    service
        .media_index_action(MediaIndexRequest {
            action: action.into(),
            session: session.map(str::to_string),
        })
        .await
        .unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn watch_mode_filters_categories_and_tracks_rename_and_delete() {
    let tmp = TempDir::new().unwrap();
    let service = service(&tmp).await;
    let source = service.root().join("videos");
    fs::create_dir_all(&source).unwrap();
    service
        .save_media_sources(watch_config(&["videos"], &["video"]))
        .await
        .unwrap();
    service.scan_library().await.unwrap();
    service.start_background().await.unwrap();
    wait_watching(&service, true).await;

    fs::write(source.join("movie.mp4"), b"video").unwrap();
    fs::write(source.join("cover.jpg"), b"image").unwrap();
    fs::write(source.join("sound.mp3"), b"audio").unwrap();
    wait_indexed(&service, &["videos/movie.mp4"]).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(indexed_paths(&service).await, ["videos/movie.mp4"]);

    fs::rename(source.join("movie.mp4"), source.join("renamed.mp4")).unwrap();
    wait_indexed(&service, &["videos/renamed.mp4"]).await;

    fs::remove_file(source.join("renamed.mp4")).unwrap();
    wait_indexed(&service, &[]).await;
    service.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn watch_pauses_for_manual_and_playback_pause_then_flushes() {
    let tmp = TempDir::new().unwrap();
    let service = service(&tmp).await;
    let source = service.root().join("media");
    fs::create_dir_all(&source).unwrap();
    service
        .save_media_sources(watch_config(&["media"], &["video"]))
        .await
        .unwrap();
    service.scan_library().await.unwrap();
    service.start_background().await.unwrap();
    wait_watching(&service, true).await;

    action(&service, "pause", None).await;
    wait_watching(&service, false).await;
    fs::write(source.join("during-pause.mp4"), b"video").unwrap();
    tokio::time::sleep(Duration::from_millis(600)).await;
    assert!(indexed_paths(&service).await.is_empty());
    action(&service, "resume", None).await;
    wait_indexed(&service, &["media/during-pause.mp4"]).await;

    action(&service, "playing", Some("watch-test")).await;
    wait_watching(&service, false).await;
    fs::write(source.join("during-playback.mp4"), b"video").unwrap();
    tokio::time::sleep(Duration::from_millis(600)).await;
    assert_eq!(indexed_paths(&service).await, ["media/during-pause.mp4"]);
    action(&service, "stopped", Some("watch-test")).await;
    wait_indexed(
        &service,
        &["media/during-pause.mp4", "media/during-playback.mp4"],
    )
    .await;
    service.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn watch_stops_on_config_change_or_disable_and_manual_mode_is_idle() {
    let tmp = TempDir::new().unwrap();
    let service = service(&tmp).await;
    let first = service.root().join("first");
    let second = service.root().join("second");
    fs::create_dir_all(&first).unwrap();
    fs::create_dir_all(&second).unwrap();
    service
        .save_media_sources(watch_config(&["first"], &["video"]))
        .await
        .unwrap();
    service.scan_library().await.unwrap();
    service.start_background().await.unwrap();
    wait_watching(&service, true).await;

    fs::write(first.join("one.mp4"), b"video").unwrap();
    wait_indexed(&service, &["first/one.mp4"]).await;

    service
        .save_media_sources(watch_config(&["second"], &["video"]))
        .await
        .unwrap();
    service.scan_library().await.unwrap();
    wait_watching(&service, true).await;
    fs::write(first.join("ignored.mp4"), b"video").unwrap();
    fs::write(second.join("two.mp4"), b"video").unwrap();
    wait_indexed(&service, &["second/two.mp4"]).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(indexed_paths(&service).await, ["second/two.mp4"]);

    service
        .save_media_sources(watch_config(&[], &["video"]))
        .await
        .unwrap();
    wait_watching(&service, false).await;
    fs::write(second.join("ignored.mp4"), b"video").unwrap();
    tokio::time::sleep(Duration::from_millis(600)).await;
    assert_eq!(indexed_paths(&service).await, ["second/two.mp4"]);

    let mut manual = watch_config(&["second"], &["video"]);
    manual.mode = "manual".into();
    service.save_media_sources(manual).await.unwrap();
    service.scan_library().await.unwrap();
    wait_watching(&service, false).await;
    fs::write(second.join("manual-ignored.mp4"), b"video").unwrap();
    tokio::time::sleep(Duration::from_millis(600)).await;
    assert!(!indexed_paths(&service)
        .await
        .iter()
        .any(|path| path.ends_with("manual-ignored.mp4")));
    service.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn unconfigured_workspace_does_not_start_a_watcher() {
    let tmp = TempDir::new().unwrap();
    let service = service(&tmp).await;
    service.start_background().await.unwrap();
    wait_watching(&service, false).await;
    fs::write(service.root().join("movie.mp4"), b"video").unwrap();
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(indexed_paths(&service).await.is_empty());
    service.shutdown().await;
}

#[cfg(any(unix, windows))]
fn symlink_dir(target: &Path, link: &Path) -> bool {
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(target, link).is_ok()
    }
    #[cfg(windows)]
    {
        std::os::windows::fs::symlink_dir(target, link).is_ok()
    }
}

#[cfg(any(unix, windows))]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn watch_does_not_follow_symlink_outside_source() {
    let tmp = TempDir::new().unwrap();
    let service = service(&tmp).await;
    let outside = tmp.path().join("outside");
    fs::create_dir_all(&outside).unwrap();
    let link = service.root().join("linked");
    if !symlink_dir(&outside, &link) {
        service.shutdown().await;
        return;
    }
    service
        .save_media_sources(watch_config(&[""], &["video"]))
        .await
        .unwrap();
    service.scan_library().await.unwrap();
    service.start_background().await.unwrap();
    wait_watching(&service, true).await;

    fs::write(outside.join("leak.mp4"), b"video").unwrap();
    fs::write(service.root().join("real.mp4"), b"video").unwrap();
    wait_indexed(&service, &["real.mp4"]).await;
    tokio::time::sleep(Duration::from_millis(600)).await;
    assert_eq!(indexed_paths(&service).await, ["real.mp4"]);
    service.shutdown().await;
}
