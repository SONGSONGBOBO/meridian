use meridian_core::models::*;
use meridian_core::{AppService, CoreConfig, CoreError};
use std::path::PathBuf;
use std::time::Duration;
use tempfile::TempDir;
use tokio::time::sleep;

fn fake_bin() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_meridian-fake-ytdlp"))
}

fn base_config(temp: &TempDir, parse_delay_ms: u64, download_delay_ms: u64) -> CoreConfig {
    let root = temp.path().join("share");
    std::fs::create_dir_all(root.join("Downloads")).unwrap();
    let mut config = CoreConfig::new(&root, temp.path().join("data"));
    config.discover_tools = false;
    config.yt_dlp_path = Some(fake_bin());
    config.ffmpeg_path = None;
    config.ffprobe_path = None;
    config.parse_timeout_secs = 5;
    config.verify_timeout_secs = 10;
    config.tool_env.insert(
        "FAKE_YTDLP_DOWNLOAD_DELAY_MS".to_string(),
        download_delay_ms.to_string(),
    );
    if parse_delay_ms > 0 {
        config.tool_env.insert(
            "FAKE_YTDLP_PARSE_DELAY_MS".to_string(),
            parse_delay_ms.to_string(),
        );
    }
    config
}

async fn wait_parse_status(svc: &AppService, id: &str, status: &str) -> ParseItem {
    for _ in 0..400 {
        let list = svc.list_parse_items().await.unwrap();
        if let Some(item) = list.items.into_iter().find(|i| i.id == id) {
            if item.status == status {
                return item;
            }
        }
        sleep(Duration::from_millis(25)).await;
    }
    let current = svc.list_parse_items().await.unwrap();
    panic!("timed out waiting for parse {id} status {status}; current: {current:?}");
}

async fn wait_history(svc: &AppService, job_id: &str) -> DownloadTask {
    for _ in 0..500 {
        let history = svc.download_history(200).await.unwrap();
        if let Some(task) = history.items.into_iter().find(|t| t.id == job_id) {
            return task;
        }
        sleep(Duration::from_millis(25)).await;
    }
    panic!("timed out waiting for history job {job_id}");
}

async fn wait_downloads_empty(svc: &AppService) {
    for _ in 0..400 {
        if svc.list_downloads().await.unwrap().items.is_empty() {
            return;
        }
        sleep(Duration::from_millis(25)).await;
    }
    panic!("downloads did not drain");
}

fn start_req(parse_id: &str, dir: &str, token: Option<String>) -> StartDownloadRequest {
    StartDownloadRequest {
        parse_id: parse_id.to_string(),
        format_key: None,
        download_dir: dir.to_string(),
        fragment_threads: Some(2),
        duplicate_token: token,
    }
}

#[tokio::test]
async fn files_tags_filters_sorting_and_search() {
    let temp = TempDir::new().unwrap();
    let config = base_config(&temp, 0, 30);
    let root = config.root_dir.clone();
    std::fs::write(root.join("a10.txt"), "ten").unwrap();
    std::fs::write(root.join("a2.txt"), "two").unwrap();
    std::fs::write(root.join("Broll.JPG"), vec![0u8; 64]).unwrap();
    std::fs::write(root.join("Clip [abc123].mp4"), vec![0u8; 100]).unwrap();
    std::fs::create_dir_all(root.join("Docs").join("Nested")).unwrap();
    std::fs::write(root.join("Docs").join("notes-1.md"), "# notes").unwrap();
    std::fs::write(root.join("Docs").join("notes-10.md"), "# more").unwrap();

    let svc = AppService::new(config).await.unwrap();
    let listing = svc
        .list_files("", Some("name-asc"), None, None)
        .await
        .unwrap();
    let names: Vec<&str> = listing.entries.iter().map(|e| e.name.as_str()).collect();
    assert_eq!(
        names,
        vec![
            "Docs",
            "Downloads",
            "a2.txt",
            "a10.txt",
            "Broll.JPG",
            "Clip [abc123].mp4"
        ]
    );
    assert_eq!(listing.total, 6);

    let size_sorted = svc
        .list_files("", Some("size-desc"), None, None)
        .await
        .unwrap();
    let names: Vec<&str> = size_sorted
        .entries
        .iter()
        .map(|e| e.name.as_str())
        .collect();
    assert_eq!(names[0], "Docs");
    assert_eq!(names[2], "Clip [abc123].mp4");
    assert_eq!(names[3], "Broll.JPG");

    let tagged = svc.add_file_tag("a10.txt", "  # 旅行 ").await.unwrap();
    assert_eq!(tagged.tags.len(), 1);
    assert_eq!(tagged.tags[0].name, "旅行");
    let tagged_again = svc.add_file_tag("a10.txt", "旅行").await.unwrap();
    assert_eq!(tagged_again.tags.len(), 1);
    let tagged = svc.add_file_tag("a10.txt", "Work").await.unwrap();
    assert_eq!(tagged.tags.len(), 2);
    svc.add_file_tag("Clip [abc123].mp4", "Demo").await.unwrap();

    let facets = svc.file_facets().await.unwrap();
    assert!(facets.tags.iter().any(|t| t.name == "旅行" && t.count == 1));

    let filtered = svc
        .list_files("", Some("mtime-desc"), Some("旅行"), Some("nobody"))
        .await
        .unwrap();
    assert!(filtered.entries.is_empty());
    assert!(filtered.filtered);
    let filtered = svc.list_files("", None, Some("旅行"), None).await.unwrap();
    assert_eq!(filtered.entries.len(), 1);
    assert_eq!(filtered.entries[0].path, "a10.txt");
    assert_eq!(filtered.total, 6);

    let docs = svc
        .list_files("Docs", Some("name-asc"), None, None)
        .await
        .unwrap();
    let names: Vec<&str> = docs.entries.iter().map(|e| e.name.as_str()).collect();
    assert_eq!(names, vec!["Nested", "notes-1.md", "notes-10.md"]);
    assert_eq!(docs.parent.as_deref(), Some(""));
    assert_eq!(docs.breadcrumbs.last().unwrap().path, "Docs");

    let search = svc.search_files("", "NOTES", 20).await.unwrap();
    assert_eq!(search.items.len(), 2);
    assert!(search.items.iter().all(|i| i.path.starts_with("Docs/")));
    let search = svc.search_files("", "a10", 20).await.unwrap();
    assert_eq!(search.items[0].path, "a10.txt");
    assert!(search.items[0].tags.iter().any(|t| t.name == "旅行"));

    // Directories cannot be tagged; path traversal is rejected everywhere.
    assert!(matches!(
        svc.add_file_tag("Docs", "x").await,
        Err(CoreError::BadRequest(_))
    ));
    assert!(matches!(
        svc.add_file_tag("../outside.txt", "x").await,
        Err(CoreError::Forbidden(_))
    ));
    assert!(matches!(
        svc.list_files("../", None, None, None).await,
        Err(CoreError::Forbidden(_))
    ));
    assert!(matches!(
        svc.search_files("", "a10", 20).await.map(|_| ()),
        Ok(())
    ));

    // Removing the final reference removes the dictionary entry.
    let after = svc.remove_file_tag("a10.txt", "旅行").await.unwrap();
    assert_eq!(after.tags.len(), 1);
    let after = svc.remove_file_tag("a10.txt", "Work").await.unwrap();
    assert!(after.tags.is_empty());
    let facets = svc.file_facets().await.unwrap();
    assert!(!facets
        .tags
        .iter()
        .any(|t| t.name == "旅行" || t.name == "Work"));

    // 20 tags per file is the hard limit.
    for i in 0..20 {
        svc.add_file_tag("a2.txt", &format!("tag-{i}"))
            .await
            .unwrap();
    }
    assert!(matches!(
        svc.add_file_tag("a2.txt", "one-too-many").await,
        Err(CoreError::BadRequest(_))
    ));
}

#[tokio::test]
async fn parse_queue_is_serial_cancellable_persistent_and_retryable() {
    let temp = TempDir::new().unwrap();
    let mut config = base_config(&temp, 260, 30);
    config.parse_concurrency = 1;
    let svc = AppService::new(config).await.unwrap();
    svc.start_background().await.unwrap();

    let a_url = "https://example.com/v/slow-alpha".to_string();
    let b_url = "https://example.com/v/slow-beta".to_string();
    let created = svc
        .enqueue_parses(&[a_url.clone(), b_url.clone()])
        .await
        .unwrap();
    assert_eq!(created.len(), 2);
    let a = created[0].id.clone();
    let b = created[1].id.clone();
    sleep(Duration::from_millis(90)).await;
    let list = svc.list_parse_items().await.unwrap();
    let ia = list.items.iter().find(|i| i.id == a).unwrap();
    let ib = list.items.iter().find(|i| i.id == b).unwrap();
    assert_eq!(ia.status, "parsing");
    assert_eq!(ib.status, "queued");
    assert_eq!(ib.position, Some(1));
    assert_eq!(list.counts.parsing, 1);
    assert_eq!(list.counts.queued, 1);

    let canceled = svc.cancel_parse(&a).await.unwrap();
    assert_eq!(canceled.status, "canceled");
    let ready_b = wait_parse_status(&svc, &b, "ready").await;
    assert_eq!(ready_b.info.as_ref().unwrap().source_id, "slow-beta");

    let retried = svc.retry_parse(&a).await.unwrap();
    // The worker may claim the requeued row before this response is built.
    assert!(matches!(retried.status.as_str(), "queued" | "parsing"));
    let ready_a = wait_parse_status(&svc, &a, "ready").await;
    assert_eq!(ready_a.info.as_ref().unwrap().source_id, "slow-alpha");

    // Submitting an already-ready link returns the existing row instead of duplicating it.
    let dup = svc
        .enqueue_parses(std::slice::from_ref(&b_url))
        .await
        .unwrap();
    assert_eq!(dup[0].id, b);
    let list = svc.list_parse_items().await.unwrap();
    assert_eq!(list.items.len(), 2);

    // Failure does not block the queue, and retry requeues at the tail.
    let fail = svc
        .enqueue_parses(&["https://example.com/v/parse-fail".to_string()])
        .await
        .unwrap();
    let failed = wait_parse_status(&svc, &fail[0].id, "error").await;
    assert!(failed.error.as_deref().unwrap_or("").contains("ERROR:"));
    let retried_fail = svc.retry_parse(&fail[0].id).await.unwrap();
    assert!(matches!(retried_fail.status.as_str(), "queued" | "parsing"));
    wait_parse_status(&svc, &fail[0].id, "error").await;
    svc.remove_parse(&fail[0].id).await.unwrap();

    let playlist = svc
        .enqueue_parses(&["https://example.com/v/playlist".to_string()])
        .await
        .unwrap();
    let bad = wait_parse_status(&svc, &playlist[0].id, "error").await;
    assert!(bad.error.unwrap_or_default().contains("播放列表"));

    let cleared = svc.clear_finished_parses().await.unwrap();
    assert!(cleared >= 3);
    let remaining = svc.list_parse_items().await.unwrap();
    assert!(remaining.items.is_empty());
    // Metadata archive survives clearing the queue.
    let library = svc
        .list_library(None, None, None, None, 50, 0)
        .await
        .unwrap();
    assert_eq!(library.total, 2);
    svc.shutdown().await;
}

#[tokio::test]
async fn download_duplicate_confirmation_archive_and_file_links() {
    let temp = TempDir::new().unwrap();
    let config = base_config(&temp, 0, 70);
    let root = config.root_dir.clone();
    std::fs::write(
        root.join("Downloads").join("Old Cut [alpha].mkv"),
        b"existing",
    )
    .unwrap();
    std::fs::write(root.join("Manual [alpha].mp4"), b"manual file").unwrap();
    let svc = AppService::new(config).await.unwrap();
    svc.start_background().await.unwrap();

    let created = svc
        .enqueue_parses(&["https://example.com/v/alpha".to_string()])
        .await
        .unwrap();
    let parse_id = created[0].id.clone();
    let ready = wait_parse_status(&svc, &parse_id, "ready").await;
    let info = ready.info.as_ref().unwrap();
    assert_eq!(info.source_id, "alpha");
    assert_eq!(
        info.suggested_stem,
        "Meridian Demo - Demo clip alpha [alpha]"
    );
    assert!(info.formats.iter().any(|f| f.key == "format-3"));

    // The existing `[alpha]` file triggers a 409-like duplicate error.
    let error = svc
        .start_download(start_req(&parse_id, "Downloads", None))
        .await
        .unwrap_err();
    let report = match error {
        CoreError::Duplicate(report) => *report,
        other => panic!("expected duplicate error, got {other:?}"),
    };
    assert_eq!(report.highest_confidence.as_deref(), Some("high"));
    assert_eq!(report.items.len(), 1);
    assert_eq!(report.items[0].reason_code, "filename_source_id");
    assert_eq!(
        report.items[0].file_name.as_deref(),
        Some("Old Cut [alpha].mkv")
    );
    assert!(report.token.len() == 64);
    assert!(svc.list_downloads().await.unwrap().items.is_empty());
    assert_eq!(
        svc.list_parse_items().await.unwrap().items[0].status,
        "ready",
        "a rejected duplicate must leave the parse result untouched"
    );

    // A stale confirmation token is rejected even if format is the same.
    let stale = svc
        .start_download(start_req(
            &parse_id,
            "Downloads",
            Some("deadbeef".to_string()),
        ))
        .await
        .unwrap_err();
    assert!(matches!(stale, CoreError::Duplicate(_)));

    let job = svc
        .start_download(start_req(
            &parse_id,
            "Downloads",
            Some(report.token.clone()),
        ))
        .await
        .unwrap();
    assert_eq!(job.status, "queued");
    assert_eq!(job.format_key, "best-mp4");
    assert_eq!(job.fragment_threads, 2);
    assert_eq!(job.output_stem, "Meridian Demo - Demo clip alpha [alpha]");

    // Moving the parse to history happens atomically with job creation.
    let active = svc.list_parse_items().await.unwrap();
    assert!(active.items.iter().all(|i| i.id != parse_id));
    let parse_history = svc.parse_history(100).await.unwrap();
    assert_eq!(parse_history.total, 1);
    assert_eq!(
        parse_history.items[0].download_job_id.as_deref(),
        Some(job.id.as_str())
    );

    let archived = wait_history(&svc, &job.id).await;
    assert_eq!(archived.status, "done", "error: {:?}", archived.error);
    assert_eq!(
        archived.file_rel.as_deref(),
        Some("Downloads/Meridian Demo - Demo clip alpha [alpha].mp4")
    );
    assert_eq!(
        archived.file_name.as_deref(),
        Some("Meridian Demo - Demo clip alpha [alpha].mp4")
    );
    assert!(archived.file_size.unwrap_or(0) > 0);
    wait_downloads_empty(&svc).await;
    let parse_history = svc.parse_history(100).await.unwrap();
    assert_eq!(
        parse_history.items[0].download_status.as_deref(),
        Some("done")
    );

    // Downloaded and pre-existing `[ID]` files get author metadata via links / ID tokens.
    let downloads = svc.list_files("Downloads", None, None, None).await.unwrap();
    assert_eq!(downloads.entries.len(), 2);
    let downloaded = downloads
        .entries
        .iter()
        .find(|e| e.name.ends_with("[alpha].mp4"))
        .unwrap();
    assert_eq!(
        downloaded
            .video
            .as_ref()
            .and_then(|v| v.uploader.as_deref()),
        Some("Meridian Demo")
    );
    let by_author = svc
        .list_files("Downloads", Some("name-asc"), None, Some("Meridian Demo"))
        .await
        .unwrap();
    // `Old Cut [alpha].mkv` also resolves its author through the `[alpha]` token.
    assert_eq!(by_author.entries.len(), 2);
    assert!(by_author.entries.iter().any(|e| e.name == downloaded.name));
    let root_listing = svc
        .list_files("", None, None, Some("Meridian Demo"))
        .await
        .unwrap();
    assert_eq!(root_listing.entries.len(), 1);
    assert_eq!(root_listing.entries[0].name, "Manual [alpha].mp4");

    svc.add_file_tag(&downloaded.path, "收藏").await.unwrap();
    let by_tag = svc
        .list_files("Downloads", None, Some("收藏"), None)
        .await
        .unwrap();
    assert_eq!(by_tag.entries.len(), 1);

    // A fresh parse of the same URL: both existing files are reported, and then
    // clearing history keeps files, links and archive intact.
    let again = svc
        .enqueue_parses(&["https://example.com/v/alpha".to_string()])
        .await
        .unwrap();
    wait_parse_status(&svc, &again[0].id, "ready").await;
    let report = svc
        .check_duplicates(CheckDuplicatesRequest {
            parse_id: again[0].id.clone(),
            format_key: None,
            download_dir: "Downloads".to_string(),
        })
        .await
        .unwrap();
    assert_eq!(report.items.len(), 2);
    assert!(report.items.iter().all(|i| i.confidence == "high"));
    assert!(report.items.iter().all(|i| i.kind == "file"));

    svc.clear_download_history().await.unwrap();
    assert_eq!(svc.download_history(50).await.unwrap().total, 0);
    let parse_history = svc.parse_history(50).await.unwrap();
    assert_eq!(parse_history.total, 1);
    assert!(parse_history.items[0].download_status.is_none());
    assert!(
        root.join(&downloaded.path).is_file(),
        "clearing history must never delete files"
    );
    let by_author = svc
        .list_files("Downloads", None, None, Some("Meridian Demo"))
        .await
        .unwrap();
    assert_eq!(by_author.entries.len(), 2);
    let library = svc
        .list_library(Some("alpha"), None, None, None, 20, 0)
        .await
        .unwrap();
    assert_eq!(library.total, 1);
    assert_eq!(
        library.items[0].parsed_count, 2,
        "re-parsing updates the same archive row"
    );
    svc.shutdown().await;
}

#[tokio::test]
async fn active_queue_same_source_triggers_high_confidence_duplicate() {
    let temp = TempDir::new().unwrap();
    let config = base_config(&temp, 0, 1500);
    let svc = AppService::new(config).await.unwrap();
    svc.start_background().await.unwrap();
    let url = "https://example.com/v/queue-alpha".to_string();
    let first = svc
        .enqueue_parses(std::slice::from_ref(&url))
        .await
        .unwrap();
    wait_parse_status(&svc, &first[0].id, "ready").await;
    let job = svc
        .start_download(start_req(&first[0].id, "Downloads", None))
        .await
        .unwrap();

    // Same URL is parsed again after the first result was archived.
    let second = svc.enqueue_parses(&[url]).await.unwrap();
    assert_ne!(second[0].id, first[0].id);
    let second_ready = wait_parse_status(&svc, &second[0].id, "ready").await;
    // The first download is still active (1.5s simulated transfer).
    assert_eq!(
        svc.list_downloads().await.unwrap().items[0].status,
        "downloading"
    );
    assert!(!second_ready.url.is_empty());
    let report = svc
        .check_duplicates(CheckDuplicatesRequest {
            parse_id: second[0].id.clone(),
            format_key: None,
            download_dir: "Downloads".to_string(),
        })
        .await
        .unwrap();
    assert_eq!(report.highest_confidence.as_deref(), Some("high"));
    assert!(report.items.iter().any(|i| i.kind == "queue"
        && i.reason_code == "queue_same_source"
        && i.confidence == "high"));

    let err = svc
        .start_download(start_req(&second[0].id, "Downloads", None))
        .await
        .unwrap_err();
    let report2 = match err {
        CoreError::Duplicate(r) => *r,
        other => panic!("expected duplicate, got {other:?}"),
    };
    assert!(report2.items.iter().any(|i| i.kind == "queue"));
    // Confirming with the current token is allowed (the UI requires explicit consent).
    let second_job = svc
        .start_download(start_req(&second[0].id, "Downloads", Some(report2.token)))
        .await
        .unwrap();
    assert_eq!(second_job.status, "queued");

    // Canceling the first active job kills its worker and archives it as canceled.
    let cancel_result = svc.cancel_download(&job.id).await.unwrap();
    assert_eq!(cancel_result.status, "canceled");
    let archived = wait_history(&svc, &job.id).await;
    assert_eq!(archived.status, "canceled");
    assert_eq!(archived.error.as_deref(), Some("已取消"));
    // The second job (confirmed) keeps running; cancel it too and let the test end cleanly.
    svc.cancel_download(&second_job.id).await.unwrap();
    wait_history(&svc, &second_job.id).await;
    svc.shutdown().await;
}

#[tokio::test]
async fn failed_download_is_archived_and_does_not_block_later_jobs() {
    let temp = TempDir::new().unwrap();
    let config = base_config(&temp, 0, 20);
    let svc = AppService::new(config).await.unwrap();
    svc.start_background().await.unwrap();

    let fail = svc
        .enqueue_parses(&["https://example.com/v/fail-download".to_string()])
        .await
        .unwrap();
    wait_parse_status(&svc, &fail[0].id, "ready").await;
    let failed_job = svc
        .start_download(start_req(&fail[0].id, "Downloads", None))
        .await
        .unwrap();
    let archived = wait_history(&svc, &failed_job.id).await;
    assert_eq!(archived.status, "error");
    let error = archived.error.unwrap_or_default();
    assert!(
        error.contains("Simulated network failure"),
        "error was: {error}"
    );
    assert!(archived.file_rel.is_none());

    let good = svc
        .enqueue_parses(&["https://example.com/v/okay".to_string()])
        .await
        .unwrap();
    wait_parse_status(&svc, &good[0].id, "ready").await;
    let job = svc
        .start_download(start_req(&good[0].id, "NewFolder/Nested", None))
        .await
        .unwrap();
    let archived = wait_history(&svc, &job.id).await;
    assert_eq!(archived.status, "done", "error: {:?}", archived.error);
    assert_eq!(archived.download_dir, "NewFolder/Nested");
    assert!(archived.file_rel.unwrap().starts_with("NewFolder/Nested/"));
    svc.shutdown().await;
}

#[tokio::test]
async fn restart_recovers_queued_parses_and_interrupted_jobs() {
    let temp = TempDir::new().unwrap();
    let config = base_config(&temp, 0, 30);
    let svc = AppService::new(config.clone()).await.unwrap();
    let now = now_ms();
    // Simulate a process that died mid-parse and mid-download.
    sqlx::query(
        "INSERT INTO parse_items(id, url, status, queue_seq, created_at, started_at, updated_at) \
         VALUES('par_crashed', 'https://example.com/v/crashed', 'parsing', 1, ?, ?, ?)",
    )
    .bind(now)
    .bind(now)
    .bind(now)
    .execute(svc.pool())
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO parse_items(id, url, status, queue_seq, created_at, updated_at) \
         VALUES('par_queued', 'https://example.com/v/resumed', 'queued', 2, ?, ?)",
    )
    .bind(now)
    .bind(now)
    .execute(svc.pool())
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO download_jobs(id, url, title, extractor, source_id, format_key, format_label, \
            format_selector, download_dir, status, output_stem, created_at, updated_at) \
         VALUES('dl_crashed', 'https://example.com/v/crash', 'Crash', 'demo', 'crash', 'best-mp4', \
            'Best', 'best', 'Downloads', 'downloading', 'Crash [crash]', ?, ?)",
    )
    .bind(now)
    .bind(now)
    .execute(svc.pool())
    .await
    .unwrap();
    drop(svc);

    let svc = AppService::new(config).await.unwrap();
    svc.start_background().await.unwrap();
    let crashed = wait_parse_status(&svc, "par_crashed", "error").await;
    assert!(crashed.error.unwrap_or_default().contains("服务重启"));
    let resumed = wait_parse_status(&svc, "par_queued", "ready").await;
    assert_eq!(resumed.info.unwrap().source_id, "resumed");
    let history = svc.download_history(50).await.unwrap();
    let interrupted = history.items.iter().find(|t| t.id == "dl_crashed").unwrap();
    assert_eq!(interrupted.status, "error");
    assert!(interrupted
        .error
        .as_deref()
        .unwrap_or("")
        .contains("服务重启"));
    assert!(svc.list_downloads().await.unwrap().items.is_empty());
    svc.shutdown().await;
}

#[tokio::test]
async fn data_directory_inside_share_is_rejected() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("share");
    std::fs::create_dir_all(&root).unwrap();
    let mut config = CoreConfig::new(&root, root.join("data"));
    config.discover_tools = false;
    let result = AppService::new(config).await;
    match result {
        Err(CoreError::BadRequest(message)) => assert!(message.contains("数据目录")),
        Err(other) => panic!("unexpected error: {other:?}"),
        Ok(_) => panic!("data directory inside the shared root must be rejected"),
    }
}

#[tokio::test]
async fn concurrent_tag_edits_respect_limit_without_lock_errors() {
    let temp = TempDir::new().unwrap();
    let config = base_config(&temp, 0, 20);
    let root = config.root_dir.clone();
    std::fs::write(root.join("alpha.txt"), "alpha").unwrap();
    std::fs::write(root.join("beta.txt"), "beta").unwrap();
    std::fs::write(root.join("many.txt"), "many").unwrap();
    let svc = AppService::new(config).await.unwrap();

    // Two files adding the same brand-new tag concurrently used to hit
    // SQLITE_BUSY_SNAPSHOT because both transactions started as readers.
    for round in 0..20 {
        let tag = format!("并发-{round}");
        let (a, b) = tokio::join!(
            svc.add_file_tag("alpha.txt", &tag),
            svc.add_file_tag("beta.txt", &tag),
        );
        a.unwrap_or_else(|e| panic!("alpha round {round}: {e}"));
        b.unwrap_or_else(|e| panic!("beta round {round}: {e}"));
    }

    // The 20-tag cap must hold atomically: 24 concurrent distinct tags leave
    // exactly 20 accepted and the rest are clean validation errors.
    let mut tasks = tokio::task::JoinSet::new();
    for i in 0..24 {
        let svc = svc.clone();
        tasks.spawn(async move { svc.add_file_tag("many.txt", &format!("tag-{i:02}")).await });
    }
    let mut accepted = 0;
    let mut rejected = 0;
    while let Some(result) = tasks.join_next().await {
        match result.unwrap() {
            Ok(_) => accepted += 1,
            Err(CoreError::BadRequest(_)) => rejected += 1,
            Err(other) => panic!("unexpected concurrent tag error: {other}"),
        }
    }
    assert_eq!(accepted, 20);
    assert_eq!(rejected, 4);
    let tags = svc.get_file_tags("many.txt").await.unwrap();
    assert_eq!(tags.tags.len(), 20);
}

#[tokio::test]
async fn concurrent_partial_settings_updates_do_not_lose_fields() {
    let temp = TempDir::new().unwrap();
    let config = base_config(&temp, 0, 20);
    let svc = AppService::new(config).await.unwrap();
    for round in 0..12u32 {
        let max = 3 + (round % 4);
        let dir = format!("Batch/Dir-{round}");
        let (a, b) = tokio::join!(
            svc.update_settings(SettingsPatch {
                parser: Default::default(),
                expected_defaults: None,
                max_concurrent_downloads: Some(max),
                default_download_dir: None,
                remote_roots: None,
            }),
            svc.update_settings(SettingsPatch {
                parser: Default::default(),
                expected_defaults: None,
                max_concurrent_downloads: None,
                default_download_dir: Some(dir.clone()),
                remote_roots: None,
            }),
        );
        a.unwrap();
        b.unwrap();
        let saved = svc.settings().await.unwrap();
        assert_eq!(saved.max_concurrent_downloads, max, "round {round}");
        assert_eq!(saved.default_download_dir, dir, "round {round}");
    }
}

#[tokio::test]
async fn existing_final_file_is_preserved_and_new_download_gets_suffix() {
    let temp = TempDir::new().unwrap();
    let config = base_config(&temp, 0, 20);
    let root = config.root_dir.clone();
    let svc = AppService::new(config).await.unwrap();
    svc.start_background().await.unwrap();
    let created = svc
        .enqueue_parses(&["https://example.com/v/freshbytes".to_string()])
        .await
        .unwrap();
    let id = created[0].id.clone();
    wait_parse_status(&svc, &id, "ready").await;

    let existing = root
        .join("Downloads")
        .join("Meridian Demo - Demo clip freshbytes [freshbytes].mp4");
    std::fs::write(&existing, b"old-broken-bytes").unwrap();
    let report = svc
        .check_duplicates(CheckDuplicatesRequest {
            parse_id: id.clone(),
            format_key: None,
            download_dir: "Downloads".to_string(),
        })
        .await
        .unwrap();
    assert!(!report.items.is_empty());
    let started = svc
        .start_download(StartDownloadRequest {
            parse_id: id,
            format_key: None,
            download_dir: "Downloads".to_string(),
            fragment_threads: Some(2),
            duplicate_token: Some(report.token),
        })
        .await
        .unwrap();
    let task = wait_history(&svc, &started.id).await;
    assert_eq!(task.status, "done");
    assert_eq!(std::fs::read(&existing).unwrap(), b"old-broken-bytes");
    let rel = task.file_rel.unwrap();
    assert!(
        rel.ends_with("[freshbytes] (2).mp4"),
        "unexpected saved name: {rel}"
    );
    let fresh = root.join(&rel);
    assert!(std::fs::read_to_string(&fresh)
        .unwrap()
        .contains("Meridian deterministic sample media"));
    let leftovers: Vec<_> = std::fs::read_dir(root.join("Downloads"))
        .unwrap()
        .flatten()
        .filter(|entry| {
            entry
                .file_name()
                .to_string_lossy()
                .starts_with(".meridian-tmp-")
        })
        .collect();
    assert!(
        leftovers.is_empty(),
        "temporary download files left behind: {leftovers:?}"
    );
    svc.shutdown().await;
}

#[tokio::test]
async fn lux_fallback_parses_and_downloads_when_ytdlp_fails() {
    let temp = TempDir::new().unwrap();
    let mut config = base_config(&temp, 0, 30);
    config.lux_path = Some(fake_bin());
    let root = config.root_dir.clone();
    let svc = AppService::new(config).await.unwrap();
    svc.start_background().await.unwrap();

    let items = svc
        .enqueue_parses(&["https://example.com/video/lux-ok".to_string()])
        .await
        .unwrap();
    let ready = wait_parse_status(&svc, &items[0].id, "ready").await;
    let info = ready.info.expect("parsed info");
    assert_eq!(info.engine, "lux");
    assert_eq!(info.extractor, "lux:example.com");
    assert_eq!(info.title, "Lux Demo Video");
    assert_eq!(info.formats.len(), 2);
    assert_eq!(info.formats[0].selector, "80");
    let format_key = info.formats[0].key.clone();

    let started = svc
        .start_download(StartDownloadRequest {
            parse_id: items[0].id.clone(),
            format_key: Some(format_key),
            download_dir: "Downloads".to_string(),
            fragment_threads: Some(2),
            duplicate_token: None,
        })
        .await
        .unwrap();
    assert_eq!(started.engine, "lux");
    let task = wait_history(&svc, &started.id).await;
    assert_eq!(task.status, "done", "error: {:?}", task.error);
    assert_eq!(task.engine, "lux");
    let rel = task.file_rel.expect("file_rel");
    assert!(rel.ends_with(".mp4"), "unexpected file rel: {rel}");
    let content = std::fs::read_to_string(root.join(&rel)).unwrap();
    assert!(content.contains("deterministic fallback media"));
    let leftovers: Vec<_> = std::fs::read_dir(root.join("Downloads"))
        .unwrap()
        .flatten()
        .filter(|entry| {
            entry
                .file_name()
                .to_string_lossy()
                .starts_with(".meridian-tmp-")
        })
        .collect();
    assert!(
        leftovers.is_empty(),
        "temporary files left behind: {leftovers:?}"
    );
    svc.shutdown().await;
}

#[tokio::test]
async fn youget_fallback_parses_and_downloads_when_other_engines_fail() {
    let temp = TempDir::new().unwrap();
    let mut config = base_config(&temp, 0, 30);
    config.lux_path = None;
    config.you_get_path = Some(fake_bin());
    let svc = AppService::new(config).await.unwrap();
    svc.start_background().await.unwrap();

    let items = svc
        .enqueue_parses(&["https://example.com/video/youget-ok".to_string()])
        .await
        .unwrap();
    let ready = wait_parse_status(&svc, &items[0].id, "ready").await;
    let info = ready.info.expect("parsed info");
    assert_eq!(info.engine, "you-get");
    assert_eq!(info.extractor, "you-get:example.com");
    assert_eq!(info.title, "YouGet Demo Video");
    assert_eq!(info.formats[0].selector, "1080");
    let format_key = info.formats[0].key.clone();

    let started = svc
        .start_download(StartDownloadRequest {
            parse_id: items[0].id.clone(),
            format_key: Some(format_key),
            download_dir: "Downloads".to_string(),
            fragment_threads: Some(2),
            duplicate_token: None,
        })
        .await
        .unwrap();
    assert_eq!(started.engine, "you-get");
    let task = wait_history(&svc, &started.id).await;
    assert_eq!(task.status, "done", "error: {:?}", task.error);
    assert_eq!(task.engine, "you-get");
    assert!(task.file_rel.expect("file_rel").ends_with(".mp4"));
    svc.shutdown().await;
}

#[tokio::test]
async fn managed_ytdlp_plugins_are_detected_and_passed_to_parser() {
    let temp = TempDir::new().unwrap();
    let mut config = base_config(&temp, 0, 30);
    let plugin_dir = config.data_dir.join("yt-dlp-plugins");
    let plugin_file = plugin_dir
        .join("demo-pack")
        .join("yt_dlp_plugins")
        .join("extractor")
        .join("demo_site.py");
    std::fs::create_dir_all(plugin_file.parent().unwrap()).unwrap();
    std::fs::write(&plugin_file, "# fake plugin fixture\n").unwrap();
    let args_file = temp.path().join("ytdlp-args.txt");
    config.tool_env.insert(
        "FAKE_YTDLP_ARGS_FILE".to_string(),
        args_file.to_string_lossy().to_string(),
    );
    let svc = AppService::new(config).await.unwrap();
    svc.start_background().await.unwrap();

    let info = svc.detect_tools().await.unwrap();
    assert!(info.plugins.plugins.iter().any(|name| name == "demo-pack"));
    assert!(info.plugins.dir.ends_with("yt-dlp-plugins"));

    let items = svc
        .enqueue_parses(&["https://example.com/video/plugin-ok".to_string()])
        .await
        .unwrap();
    wait_parse_status(&svc, &items[0].id, "ready").await;
    let recorded = std::fs::read_to_string(&args_file).unwrap();
    let lines: Vec<&str> = recorded.lines().collect();
    assert!(lines.contains(&"--plugin-dirs"), "{recorded}");
    assert!(
        lines.iter().any(|line| line.ends_with("yt-dlp-plugins")),
        "{recorded}"
    );
    svc.shutdown().await;
}

#[tokio::test]
async fn cancel_download_terminates_spawned_grandchild_process() {
    let temp = TempDir::new().unwrap();
    let mut config = base_config(&temp, 0, 10_000);
    let marker = temp.path().join("grandchild-heartbeat.txt");
    let pidfile = temp.path().join("grandchild.pid");
    config.tool_env.insert(
        "FAKE_YTDLP_GRANDCHILD_MARKER".to_string(),
        marker.to_string_lossy().to_string(),
    );
    config.tool_env.insert(
        "FAKE_YTDLP_GRANDCHILD_PIDFILE".to_string(),
        pidfile.to_string_lossy().to_string(),
    );
    let svc = AppService::new(config).await.unwrap();
    svc.start_background().await.unwrap();
    let created = svc
        .enqueue_parses(&["https://example.com/v/spawn-child".to_string()])
        .await
        .unwrap();
    let id = created[0].id.clone();
    wait_parse_status(&svc, &id, "ready").await;
    let started = svc
        .start_download(StartDownloadRequest {
            parse_id: id,
            format_key: None,
            download_dir: "Downloads".to_string(),
            fragment_threads: Some(1),
            duplicate_token: None,
        })
        .await
        .unwrap();
    // Wait for a second observed write rather than assuming that a loaded
    // runner will schedule a background process within a fixed sleep.
    let heartbeat = || std::fs::metadata(&marker).map(|m| m.len()).unwrap_or(0);
    let mut first = None;
    let mut advanced = false;
    for _ in 0..200 {
        let bytes = heartbeat();
        if pidfile.exists() && bytes > 0 && bytes > *first.get_or_insert(bytes) {
            advanced = true;
            break;
        }
        sleep(Duration::from_millis(25)).await;
    }
    // Attempt cancellation even when the liveness check fails.
    svc.cancel_download(&started.id).await.unwrap();
    assert!(first.is_some(), "fake yt-dlp grandchild never started");
    assert!(
        advanced,
        "grandchild heartbeat should advance while download is active"
    );
    let history = wait_history(&svc, &started.id).await;
    assert_eq!(history.status, "canceled");
    sleep(Duration::from_millis(350)).await;
    let settled = std::fs::metadata(&marker).unwrap().len();
    sleep(Duration::from_millis(500)).await;
    let later = std::fs::metadata(&marker).unwrap().len();
    assert_eq!(
        settled, later,
        "a grandchild process survived cancellation and kept writing"
    );
    let leftovers: Vec<_> = std::fs::read_dir(temp.path().join("share").join("Downloads"))
        .unwrap()
        .flatten()
        .filter(|entry| {
            entry
                .file_name()
                .to_string_lossy()
                .starts_with(".meridian-tmp-")
        })
        .collect();
    assert!(
        leftovers.is_empty(),
        "canceled download left temporary output: {leftovers:?}"
    );
    svc.shutdown().await;
}

#[tokio::test]
async fn download_directories_allow_root_and_deep_paths_and_reject_invalid() {
    let temp = TempDir::new().unwrap();
    let config = base_config(&temp, 0, 30);
    let root = config.root_dir.clone();
    let svc = AppService::new(config).await.unwrap();
    svc.start_background().await.unwrap();

    // Saving the shared root itself is allowed and persists as an empty string.
    let saved = svc
        .update_settings(SettingsPatch {
            parser: Default::default(),
            expected_defaults: None,
            max_concurrent_downloads: None,
            default_download_dir: Some(String::new()),
            remote_roots: None,
        })
        .await
        .unwrap();
    assert_eq!(saved.default_download_dir, "");
    assert_eq!(svc.settings().await.unwrap().default_download_dir, "");

    // Deep directories (> 8 levels) are allowed too.
    let deep = (1..=12)
        .map(|i| format!("level{i}"))
        .collect::<Vec<_>>()
        .join("/");
    let saved = svc
        .update_settings(SettingsPatch {
            parser: Default::default(),
            expected_defaults: None,
            max_concurrent_downloads: None,
            default_download_dir: Some(deep.clone()),
            remote_roots: None,
        })
        .await
        .unwrap();
    assert_eq!(saved.default_download_dir, deep);

    // Security validation remains in place.
    for (bad, forbidden) in [
        ("../escape", true),
        ("..\\escape", true),
        ("/abs", true),
        ("C:\\Windows", true),
        ("bad:name", true),
        ("a\0b", false),
        ("CON", false),
        ("nested/CON.txt", false),
        ("trailing.", false),
    ] {
        let error = svc
            .update_settings(SettingsPatch {
                parser: Default::default(),
                expected_defaults: None,
                max_concurrent_downloads: None,
                default_download_dir: Some(bad.to_string()),
                remote_roots: None,
            })
            .await
            .unwrap_err();
        if forbidden {
            assert!(matches!(error, CoreError::Forbidden(_)), "{bad}: {error:?}");
        } else {
            assert!(
                matches!(error, CoreError::BadRequest(_)),
                "{bad}: {error:?}"
            );
        }
    }

    let created = svc
        .enqueue_parses(&["https://example.com/v/rootdir".to_string()])
        .await
        .unwrap();
    let id = created[0].id.clone();
    wait_parse_status(&svc, &id, "ready").await;
    for bad in ["../escape", "C:\\Windows", "a\0b", "CON"] {
        let error = svc
            .start_download(start_req(&id, bad, None))
            .await
            .unwrap_err();
        assert!(
            matches!(error, CoreError::Forbidden(_) | CoreError::BadRequest(_)),
            "{bad}: {error:?}"
        );
    }

    let job = svc.start_download(start_req(&id, "", None)).await.unwrap();
    assert_eq!(job.download_dir, "");
    let archived = wait_history(&svc, &job.id).await;
    assert_eq!(archived.status, "done", "error: {:?}", archived.error);
    assert_eq!(archived.download_dir, "");
    let rel = archived.file_rel.unwrap();
    assert!(
        !rel.contains('/'),
        "root download should land at the top level: {rel}"
    );
    assert!(root.join(&rel).is_file());

    let created = svc
        .enqueue_parses(&["https://example.com/v/deepdir".to_string()])
        .await
        .unwrap();
    let id = created[0].id.clone();
    wait_parse_status(&svc, &id, "ready").await;
    let job = svc
        .start_download(start_req(&id, &deep, None))
        .await
        .unwrap();
    assert_eq!(job.download_dir, deep);
    let archived = wait_history(&svc, &job.id).await;
    assert_eq!(archived.status, "done", "error: {:?}", archived.error);
    let rel = archived.file_rel.unwrap();
    assert!(
        rel.starts_with(&format!("{deep}/")),
        "unexpected path: {rel}"
    );
    assert!(root.join(&rel).is_file());
    svc.shutdown().await;
}

#[tokio::test]
async fn history_pages_support_offset_and_keep_newest_first_order() {
    let temp = TempDir::new().unwrap();
    let config = base_config(&temp, 0, 20);
    let svc = AppService::new(config).await.unwrap();
    for (id, archived_at) in [("p1", 100i64), ("p2", 200), ("p3", 300)] {
        sqlx::query(
            "INSERT INTO parse_items(id, url, status, queue_seq, created_at, finished_at, updated_at, archived_at) \
             VALUES(?, 'https://example.com/v/x', 'ready', 1, ?, ?, ?, ?)",
        )
        .bind(id)
        .bind(archived_at)
        .bind(archived_at)
        .bind(archived_at)
        .bind(archived_at)
        .execute(svc.pool())
        .await
        .unwrap();
    }
    for (id, archived_at) in [("h1", 100i64), ("h2", 200), ("h3", 300)] {
        sqlx::query(
            "INSERT INTO download_history(id, url, title, extractor, source_id, format_key, \
             format_label, format_selector, download_dir, status, output_stem, created_at, \
             finished_at, updated_at, archived_at) \
             VALUES(?, 'https://example.com/v/x', ?, 'demo', 'x', 'best-mp4', 'Best', 'best', \
             'Downloads', 'done', 'Title [x]', ?, ?, ?, ?)",
        )
        .bind(id)
        .bind(format!("Title {id}"))
        .bind(archived_at)
        .bind(archived_at)
        .bind(archived_at)
        .bind(archived_at)
        .execute(svc.pool())
        .await
        .unwrap();
    }

    let page = svc.parse_history_page(2, 0).await.unwrap();
    assert_eq!(page.total, 3);
    let ids: Vec<&str> = page.items.iter().map(|item| item.id.as_str()).collect();
    assert_eq!(ids, vec!["p3", "p2"]);
    let page = svc.parse_history_page(2, 2).await.unwrap();
    let ids: Vec<&str> = page.items.iter().map(|item| item.id.as_str()).collect();
    assert_eq!(ids, vec!["p1"]);
    assert_eq!(page.total, 3);
    let legacy = svc.parse_history(1).await.unwrap();
    assert_eq!(legacy.items[0].id, "p3");
    assert_eq!(legacy.total, 3);

    let page = svc.download_history_page(2, 0).await.unwrap();
    assert_eq!(page.total, 3);
    let ids: Vec<&str> = page.items.iter().map(|item| item.id.as_str()).collect();
    assert_eq!(ids, vec!["h3", "h2"]);
    let page = svc.download_history_page(2, 2).await.unwrap();
    let ids: Vec<&str> = page.items.iter().map(|item| item.id.as_str()).collect();
    assert_eq!(ids, vec!["h1"]);
    let legacy = svc.download_history(1).await.unwrap();
    assert_eq!(legacy.items[0].id, "h3");
    svc.shutdown().await;
}

#[tokio::test]
async fn library_items_report_linked_local_files_and_disk_state() {
    let temp = TempDir::new().unwrap();
    let config = base_config(&temp, 0, 20);
    let root = config.root_dir.clone();
    let svc = AppService::new(config).await.unwrap();
    let present_rel = "Downloads/Local clip [lib1].mp4";
    let present_path = root.join(present_rel);
    std::fs::create_dir_all(present_path.parent().unwrap()).unwrap();
    std::fs::write(&present_path, b"12345").unwrap();
    let now = now_ms();
    let video_id: i64 = sqlx::query_scalar(
        "INSERT INTO videos(extractor, source_id, title, uploader, duration_secs, webpage_url, \
         metadata_json, first_seen_at, last_parsed_at, parsed_count) \
         VALUES('demo', 'lib1', 'Local clip', 'Author', 5.0, 'https://example.com/v/lib1', '{}', ?, ?, 1) \
         RETURNING id",
    )
    .bind(now)
    .bind(now)
    .fetch_one(svc.pool())
    .await
    .unwrap();
    for (key, rel) in [
        ("k-present", present_rel),
        ("k-missing", "Downloads/missing.mp4"),
        ("k-escape", "../outside.mp4"),
    ] {
        sqlx::query(
            "INSERT INTO file_links(file_key, video_id, file_rel, created_at) VALUES(?, ?, ?, ?)",
        )
        .bind(key)
        .bind(video_id)
        .bind(rel)
        .bind(now)
        .execute(svc.pool())
        .await
        .unwrap();
    }
    let library = svc
        .list_library(Some("Local clip"), None, None, None, 20, 0)
        .await
        .unwrap();
    assert_eq!(library.total, 1);
    let item = &library.items[0];
    assert_eq!(item.local_files.len(), 3);
    let present = item
        .local_files
        .iter()
        .find(|file| file.file_rel == present_rel)
        .unwrap();
    assert_eq!(present.file_name, "Local clip [lib1].mp4");
    assert!(present.exists);
    assert_eq!(present.size, Some(5));
    let missing = item
        .local_files
        .iter()
        .find(|file| file.file_rel == "Downloads/missing.mp4")
        .unwrap();
    assert!(!missing.exists);
    assert_eq!(missing.size, None);
    let escaped = item
        .local_files
        .iter()
        .find(|file| file.file_rel == "../outside.mp4")
        .unwrap();
    assert!(
        !escaped.exists,
        "paths outside the shared root must not be probed"
    );
    assert_eq!(escaped.size, None);

    std::fs::remove_file(&present_path).unwrap();
    let library = svc
        .list_library(Some("Local clip"), None, None, None, 20, 0)
        .await
        .unwrap();
    let present = library.items[0]
        .local_files
        .iter()
        .find(|file| file.file_rel == present_rel)
        .unwrap();
    assert!(!present.exists);
    assert_eq!(present.size, None);
    svc.shutdown().await;
}

#[tokio::test]
async fn enrichment_keeps_tag_and_author_filters_across_listing_and_search() {
    let temp = TempDir::new().unwrap();
    let config = base_config(&temp, 0, 20);
    let root = config.root_dir.clone();
    std::fs::write(root.join("Clip [vidA].mp4"), b"media").unwrap();
    std::fs::write(root.join("Other [vidB].mkv"), b"media").unwrap();
    std::fs::write(root.join("plain.txt"), b"text").unwrap();
    let svc = AppService::new(config).await.unwrap();
    let now = now_ms();
    for (source_id, title, uploader) in [("vidA", "Clip A", "Alice"), ("vidB", "Clip B", "Bob")] {
        sqlx::query(
            "INSERT INTO videos(extractor, source_id, title, uploader, webpage_url, metadata_json, \
             first_seen_at, last_parsed_at, parsed_count) \
             VALUES('demo', ?, ?, ?, 'https://example.com/v/x', '{}', ?, ?, 1)",
        )
        .bind(source_id)
        .bind(title)
        .bind(uploader)
        .bind(now)
        .bind(now)
        .execute(svc.pool())
        .await
        .unwrap();
    }
    svc.add_file_tag("Clip [vidA].mp4", "Work").await.unwrap();
    svc.add_file_tag("Other [vidB].mkv", "Work").await.unwrap();
    svc.add_file_tag("plain.txt", "Other").await.unwrap();

    let work = svc.list_files("", None, Some("Work"), None).await.unwrap();
    assert_eq!(work.entries.len(), 2);
    let work_by_bob = svc
        .list_files("", None, Some("Work"), Some("Bob"))
        .await
        .unwrap();
    assert_eq!(work_by_bob.entries.len(), 1);
    assert_eq!(work_by_bob.entries[0].name, "Other [vidB].mkv");
    assert_eq!(
        work_by_bob.entries[0]
            .video
            .as_ref()
            .unwrap()
            .uploader
            .as_deref(),
        Some("Bob")
    );
    let alice = svc
        .list_files("", Some("name-asc"), None, Some("Alice"))
        .await
        .unwrap();
    assert_eq!(alice.entries.len(), 1);
    assert_eq!(alice.entries[0].name, "Clip [vidA].mp4");
    assert_eq!(alice.entries[0].tags[0].name, "Work");

    let search = svc.search_files("", "clip", 10).await.unwrap();
    assert_eq!(search.items.len(), 1);
    assert_eq!(search.items[0].name, "Clip [vidA].mp4");
    assert_eq!(
        search.items[0].video.as_ref().unwrap().uploader.as_deref(),
        Some("Alice")
    );
    assert_eq!(search.items[0].tags[0].name, "Work");
    let plain = svc.search_files("", "plain", 10).await.unwrap();
    assert_eq!(plain.items[0].tags[0].name, "Other");
    assert!(plain.items[0].video.is_none());
    svc.shutdown().await;
}

#[tokio::test]
async fn clipboard_history_shared_scope_and_settings_rules() {
    let temp = TempDir::new().unwrap();
    let config = base_config(&temp, 0, 30);
    let svc = AppService::new(config).await.unwrap();

    let defaults = svc.clipboard_settings().await.unwrap();
    assert!(defaults.sharing_enabled);
    assert!(!defaults.share_captures);
    assert!(defaults.auto_capture);
    assert_eq!(defaults.max_items, 200);
    assert_eq!(defaults.retention_days, 30);

    let local = ClientIdentity {
        device_id: None,
        name: "本机".to_string(),
        local: true,
    };
    let remote = ClientIdentity {
        device_id: Some("dev-iphone".to_string()),
        name: "iPhone".to_string(),
        local: false,
    };

    // Local captures are saved to history but remain local-only by default.
    let secret = svc
        .create_clipboard_item(
            AccessScope::Local,
            &local,
            ClipboardCreateRequest {
                text: "local secret text".to_string(),
                shared: false,
            },
        )
        .await
        .unwrap();
    assert_eq!(secret.kind, "text");
    assert!(!secret.shared);
    assert_eq!(secret.source_name, "本机");

    let link = svc
        .create_clipboard_item(
            AccessScope::Local,
            &local,
            ClipboardCreateRequest {
                text: "https://example.com/v/demo".to_string(),
                shared: true,
            },
        )
        .await
        .unwrap();
    assert_eq!(link.kind, "link");
    assert!(link.shared);

    // Explicit local sharing can promote an existing private record.
    let dup = svc
        .create_clipboard_item(
            AccessScope::Local,
            &local,
            ClipboardCreateRequest {
                text: "local secret text".to_string(),
                shared: true,
            },
        )
        .await
        .unwrap();
    assert_eq!(dup.id, secret.id);
    assert!(dup.shared);
    assert_eq!(
        svc.list_clipboard(AccessScope::Local, None, None)
            .await
            .unwrap()
            .total,
        2
    );
    assert_eq!(
        svc.list_clipboard(AccessScope::Local, Some("example.com"), None)
            .await
            .unwrap()
            .total,
        1
    );

    // An explicit opt-out must disable remote reads and writes.
    svc.update_clipboard_settings(
        AccessScope::Local,
        ClipboardSettingsPatch {
            sharing_enabled: Some(false),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let denied = svc
        .create_clipboard_item(
            AccessScope::Remote,
            &remote,
            ClipboardCreateRequest {
                text: "https://example.com/remote".to_string(),
                shared: false,
            },
        )
        .await
        .unwrap_err();
    assert!(matches!(denied, CoreError::Forbidden(_)));
    let remote_list = svc
        .list_clipboard(AccessScope::Remote, None, None)
        .await
        .unwrap();
    assert!(remote_list.items.is_empty());
    assert!(!remote_list.local_access);
    assert!(svc
        .update_clipboard_settings(
            AccessScope::Remote,
            ClipboardSettingsPatch {
                sharing_enabled: Some(true),
                ..Default::default()
            },
        )
        .await
        .is_err());

    let saved = svc
        .update_clipboard_settings(
            AccessScope::Local,
            ClipboardSettingsPatch {
                sharing_enabled: Some(true),
                max_items: Some(50),
                retention_days: Some(0),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert!(saved.settings.sharing_enabled);
    assert_eq!(saved.settings.max_items, 50);
    assert_eq!(saved.settings.retention_days, 0);

    // Remote writes are forced into the shared clipboard and attributed.
    let remote_item = svc
        .create_clipboard_item(
            AccessScope::Remote,
            &remote,
            ClipboardCreateRequest {
                text: "https://example.com/phone".to_string(),
                shared: false,
            },
        )
        .await
        .unwrap();
    assert!(remote_item.shared);
    assert_eq!(remote_item.source_name, "iPhone");
    assert_eq!(remote_item.source_device_id.as_deref(), Some("dev-iphone"));

    let local_list = svc
        .list_clipboard(AccessScope::Local, None, None)
        .await
        .unwrap();
    assert_eq!(local_list.total, 3);
    let remote_list = svc
        .list_clipboard(AccessScope::Remote, None, None)
        .await
        .unwrap();
    assert_eq!(remote_list.total, 3);
    assert!(remote_list.items.iter().all(|item| item.shared));

    // An unshared item stays invisible remotely.
    let private = svc
        .create_clipboard_item(
            AccessScope::Local,
            &local,
            ClipboardCreateRequest {
                text: "only on this PC".to_string(),
                shared: false,
            },
        )
        .await
        .unwrap();
    assert_eq!(
        svc.list_clipboard(AccessScope::Remote, None, None)
            .await
            .unwrap()
            .total,
        3
    );
    assert_eq!(
        svc.list_clipboard(AccessScope::Local, None, None)
            .await
            .unwrap()
            .total,
        4
    );

    // Pin ordering and local-only mutations.
    let pinned = svc
        .update_clipboard_item(
            AccessScope::Local,
            &private.id,
            ClipboardUpdateRequest {
                pinned: Some(true),
                shared: Some(false),
            },
        )
        .await
        .unwrap();
    assert!(pinned.pinned);
    let list = svc
        .list_clipboard(AccessScope::Local, None, None)
        .await
        .unwrap();
    assert_eq!(list.items[0].id, private.id);
    assert!(svc
        .update_clipboard_item(
            AccessScope::Remote,
            &private.id,
            ClipboardUpdateRequest {
                pinned: Some(false),
                shared: Some(true),
            },
        )
        .await
        .is_err());
    assert!(svc
        .delete_clipboard_item(AccessScope::Remote, &private.id)
        .await
        .is_err());
    svc.delete_clipboard_item(AccessScope::Local, &private.id)
        .await
        .unwrap();
    let cleared = svc.clear_clipboard(AccessScope::Local).await.unwrap();
    assert_eq!(cleared.removed, 3);
    assert_eq!(
        svc.list_clipboard(AccessScope::Local, None, None)
            .await
            .unwrap()
            .total,
        0
    );
    assert!(matches!(
        svc.clear_clipboard(AccessScope::Remote).await,
        Err(CoreError::Forbidden(_))
    ));
    assert!(svc
        .update_clipboard_settings(
            AccessScope::Local,
            ClipboardSettingsPatch {
                max_items: Some(5),
                ..Default::default()
            },
        )
        .await
        .is_err());

    // Oversized/normalized clipboard handling.
    let long = "x".repeat(65 * 1024);
    assert!(svc
        .create_clipboard_item(
            AccessScope::Local,
            &local,
            ClipboardCreateRequest {
                text: long,
                shared: false,
            },
        )
        .await
        .is_err());
    assert!(svc
        .capture_clipboard_local("normalized\r\nline")
        .await
        .unwrap()
        .is_some());
    let normalized = svc
        .list_clipboard(AccessScope::Local, None, None)
        .await
        .unwrap();
    assert_eq!(normalized.items[0].text, "normalized\nline");
    svc.shutdown().await;
}

#[tokio::test]
async fn file_management_crud_and_library_directory_scan_are_scoped_and_safe() {
    let temp = TempDir::new().unwrap();
    let config = base_config(&temp, 0, 20);
    let root = config.root_dir.clone();
    let svc = AppService::new(config).await.unwrap();

    let listing = svc
        .list_files_scoped(AccessScope::Local, "", None, None, None)
        .await
        .unwrap();
    assert!(listing.writable, "shared root should be writable");

    let folder = svc
        .create_folder_scoped(AccessScope::Local, "", "Media")
        .await
        .unwrap();
    assert_eq!(folder.path, "Media");
    assert!(root.join("Media").is_dir());
    assert!(matches!(
        svc.create_folder_scoped(AccessScope::Local, "", "Media")
            .await,
        Err(CoreError::Conflict(_))
    ));
    assert!(svc
        .create_folder_scoped(AccessScope::Local, "", "..")
        .await
        .is_err());
    assert!(svc
        .create_folder_scoped(AccessScope::Local, "", "a/b")
        .await
        .is_err());

    let uploaded = svc
        .upload_file_scoped(
            AccessScope::Local,
            "Media",
            "photo.png",
            false,
            vec![1, 2, 3],
        )
        .await
        .unwrap();
    assert_eq!(uploaded.path, "Media/photo.png");
    assert_eq!(uploaded.size, 3);
    assert!(root.join("Media/photo.png").is_file());
    assert!(matches!(
        svc.upload_file_scoped(
            AccessScope::Local,
            "Media",
            "photo.png",
            false,
            b"x".to_vec()
        )
        .await,
        Err(CoreError::Conflict(_))
    ));
    let replaced = svc
        .upload_file_scoped(
            AccessScope::Local,
            "Media",
            "photo.png",
            true,
            b"updated image".to_vec(),
        )
        .await
        .unwrap();
    assert_eq!(replaced.size, 13);

    svc.write_text_file_scoped(
        AccessScope::Local,
        FileTextWriteRequest {
            path: "Media/notes.md".to_string(),
            content: "# Notes".to_string(),
            overwrite: false,
            expected_version: None,
        },
    )
    .await
    .unwrap();
    let read = svc
        .read_text_file_scoped(AccessScope::Local, "Media/notes.md")
        .await
        .unwrap();
    assert_eq!(read.path, "Media/notes.md");
    assert_eq!(read.content, "# Notes");
    assert!(matches!(
        svc.write_text_file_scoped(
            AccessScope::Local,
            FileTextWriteRequest {
                path: "Media/notes.md".to_string(),
                content: "should not overwrite".to_string(),
                overwrite: false,
                expected_version: None,
            },
        )
        .await,
        Err(CoreError::Conflict(_))
    ));
    svc.write_text_file_scoped(
        AccessScope::Local,
        FileTextWriteRequest {
            path: "Media/notes.md".to_string(),
            content: "# Updated".to_string(),
            overwrite: true,
            expected_version: Some(read.version),
        },
    )
    .await
    .unwrap();
    assert_eq!(
        svc.read_text_file_scoped(AccessScope::Local, "Media/notes.md")
            .await
            .unwrap()
            .content,
        "# Updated"
    );
    assert!(svc
        .write_text_file_scoped(
            AccessScope::Local,
            FileTextWriteRequest {
                path: "Media/raw.bin".to_string(),
                content: "not allowed".to_string(),
                overwrite: false,
                expected_version: None,
            },
        )
        .await
        .is_err());
    std::fs::write(root.join("Media/bad.txt"), [0xff, 0xfe]).unwrap();
    assert!(matches!(
        svc.read_text_file_scoped(AccessScope::Local, "Media/bad.txt")
            .await,
        Err(CoreError::BadRequest(_))
    ));

    let renamed = svc
        .rename_entry_scoped(AccessScope::Local, "Media/notes.md", "readme.md")
        .await
        .unwrap();
    assert_eq!(renamed.path, "Media/readme.md");
    assert!(root.join("Media/readme.md").is_file());
    assert!(!root.join("Media/notes.md").exists());
    assert!(svc
        .rename_entry_scoped(AccessScope::Local, "Media/readme.md", "photo.png")
        .await
        .is_err());

    // Directory scan shows files saved directly in shared roots; linked or
    // `[source-id]` archive files are not duplicated.
    let scan = svc.scan_library().await.unwrap();
    assert!(scan.files >= 2);
    assert!(scan.media_files >= 1);
    let library = svc
        .list_library(Some("photo"), None, None, Some("image"), 20, 0)
        .await
        .unwrap();
    let file_item = library
        .items
        .iter()
        .find(|item| item.origin == "file" && item.file_rel.as_deref() == Some("Media/photo.png"))
        .expect("scanned image should appear in library");
    assert!(file_item.id < 0);
    assert_eq!(file_item.category, "image");
    assert_eq!(file_item.extractor, "本地文件");
    assert_eq!(file_item.local_files.len(), 1);
    assert_eq!(file_item.local_files[0].file_rel, "Media/photo.png");
    let detail = svc.get_library_item(file_item.id).await.unwrap();
    assert_eq!(detail.origin, "file");
    assert_eq!(detail.file_rel.as_deref(), Some("Media/photo.png"));
    let scanned_only = svc
        .list_library(None, None, Some("本地文件"), None, 50, 0)
        .await
        .unwrap();
    assert!(!scanned_only.items.is_empty());
    assert!(scanned_only.items.iter().all(|item| item.origin == "file"));

    // Arbitrary local paths outside managed shared roots remain read-only.
    let outside = temp.path().join("outside");
    std::fs::create_dir_all(&outside).unwrap();
    let outside_file = outside.join("secret.txt");
    std::fs::write(&outside_file, b"secret").unwrap();
    let outside_abs = outside.to_string_lossy().to_string();
    let outside_listing = svc
        .list_files_scoped(AccessScope::Local, &outside_abs, None, None, None)
        .await
        .unwrap();
    assert!(!outside_listing.writable);
    assert!(matches!(
        svc.create_folder_scoped(AccessScope::Local, &outside_abs, "new")
            .await,
        Err(CoreError::Forbidden(_))
    ));
    assert!(matches!(
        svc.delete_entry_scoped(AccessScope::Local, &outside_file.to_string_lossy())
            .await,
        Err(CoreError::Forbidden(_))
    ));
    assert!(outside_file.is_file());

    // Absolute paths that resolve inside a managed root are writable for local
    // callers.
    let inside_abs = root.join("Media").to_string_lossy().to_string();
    let abs_path = format!("{inside_abs}/abs.txt");
    let abs_written = svc
        .write_text_file_scoped(
            AccessScope::Local,
            FileTextWriteRequest {
                path: abs_path.clone(),
                content: "absolute inside root".to_string(),
                overwrite: false,
                expected_version: None,
            },
        )
        .await
        .unwrap();
    // Canonicalization expands macOS /var aliases and Windows 8.3 temp
    // names. The API uses forward slashes without Win32 verbatim prefixes.
    let expected = std::fs::canonicalize(&abs_path)
        .unwrap()
        .to_string_lossy()
        .replace('\\', "/");
    #[cfg(windows)]
    let expected = expected
        .replacen("//?/UNC/", "//", 1)
        .replacen("//?/", "", 1);
    assert_eq!(abs_written.path, expected);
    assert!(root.join("Media/abs.txt").is_file());

    // Shared roots themselves cannot be renamed/deleted; remote absolute paths
    // cannot be mutated.
    assert!(matches!(
        svc.delete_entry_scoped(AccessScope::Local, "").await,
        Err(CoreError::Forbidden(_))
    ));
    assert!(matches!(
        svc.rename_entry_scoped(AccessScope::Local, "", "renamed-root")
            .await,
        Err(CoreError::Forbidden(_))
    ));
    assert!(matches!(
        svc.delete_entry_scoped(AccessScope::Remote, &outside_file.to_string_lossy())
            .await,
        Err(CoreError::Forbidden(_))
    ));
    assert!(matches!(
        svc.rename_entry_scoped(AccessScope::Remote, "", "x").await,
        Err(CoreError::Forbidden(_))
    ));
    svc.create_folder_scoped(AccessScope::Remote, "", "RemoteFolder")
        .await
        .unwrap();
    assert!(root.join("RemoteFolder").is_dir());

    let deleted = svc
        .delete_entry_scoped(AccessScope::Local, "Media/photo.png")
        .await
        .unwrap();
    assert!(deleted.removed);
    assert!(!root.join("Media/photo.png").exists());
    svc.delete_entry_scoped(AccessScope::Local, "Media")
        .await
        .unwrap();
    assert!(!root.join("Media").exists());

    // File changes mark the scanned library index stale; the next listing
    // refreshes it and removes the deleted files.
    let refreshed = svc
        .list_library(None, None, None, None, 100, 0)
        .await
        .unwrap();
    assert!(refreshed
        .items
        .iter()
        .all(|item| !item.title.contains("photo.png") && !item.title.contains("readme.md")));
    svc.shutdown().await;
}

#[tokio::test]
async fn remote_roots_use_table_and_migrate_legacy_settings_json() {
    let temp = TempDir::new().unwrap();
    let config = base_config(&temp, 0, 20);
    let extra = temp.path().join("extra-root");
    std::fs::create_dir_all(&extra).unwrap();
    let svc = AppService::new(config.clone()).await.unwrap();

    let saved = svc
        .update_settings(SettingsPatch {
            remote_roots: Some(vec![SharedRootInput {
                id: Some("extra1".to_string()),
                name: Some("Extra Root".to_string()),
                path: extra.to_string_lossy().to_string(),
            }]),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(saved.remote_roots.len(), 1);
    assert_eq!(saved.remote_roots[0].id, "extra1");
    let table_rows: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM remote_roots WHERE id = 'extra1'")
            .fetch_one(svc.pool())
            .await
            .unwrap();
    assert_eq!(table_rows, 1);
    let legacy_setting: Option<String> =
        sqlx::query_scalar("SELECT value FROM settings WHERE key = 'remote_roots'")
            .fetch_optional(svc.pool())
            .await
            .unwrap();
    assert!(
        legacy_setting.is_none(),
        "remote roots must not be stored as a JSON setting value"
    );

    // Simulate an upgraded database that still contains the old JSON blob.
    sqlx::query("DELETE FROM remote_roots")
        .execute(svc.pool())
        .await
        .unwrap();
    let legacy_json = serde_json::json!([
        {
            "id": "legacy1",
            "name": "Legacy Root",
            "path": extra.to_string_lossy()
        }
    ]);
    sqlx::query(
        "INSERT INTO settings(key, value, updated_at) VALUES('remote_roots', ?, 1) \
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    )
    .bind(legacy_json.to_string())
    .execute(svc.pool())
    .await
    .unwrap();
    svc.shutdown().await;

    let reopened = AppService::new(config).await.unwrap();
    let roots = reopened.settings().await.unwrap().remote_roots;
    assert_eq!(roots.len(), 1);
    assert_eq!(roots[0].id, "legacy1");
    assert_eq!(roots[0].name, "Legacy Root");
    let migrated: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM remote_roots WHERE id = 'legacy1'")
            .fetch_one(reopened.pool())
            .await
            .unwrap();
    assert_eq!(migrated, 1);
    let legacy_left: Option<String> =
        sqlx::query_scalar("SELECT value FROM settings WHERE key = 'remote_roots'")
            .fetch_optional(reopened.pool())
            .await
            .unwrap();
    assert!(legacy_left.is_none());
    reopened.shutdown().await;
}

async fn recovery_job(svc: &AppService, name: &str) -> DownloadTask {
    let p = svc
        .enqueue_parses(&[format!("https://example.com/v/{name}")])
        .await
        .unwrap();
    wait_parse_status(svc, &p[0].id, "ready").await;
    svc.start_download(start_req(&p[0].id, "Downloads", None))
        .await
        .unwrap()
}
async fn wait_for_download(svc: &AppService, id: &str, expected: &str) -> DownloadTask {
    for _ in 0..400 {
        if let Some(j) = svc
            .list_downloads()
            .await
            .unwrap()
            .items
            .into_iter()
            .find(|j| {
                j.id == id
                    && j.status == expected
                    && (expected != "downloading" || j.downloaded_bytes > 0)
            })
        {
            return j;
        }
        sleep(Duration::from_millis(25)).await;
    }
    panic!(
        "missing {expected} for {id}: {:?}",
        svc.list_downloads().await.unwrap()
    );
}

#[tokio::test]
async fn checkpoints_survive_shutdown_and_manual_pause_is_not_auto_resumed() {
    let temp = TempDir::new().unwrap();
    let mut cfg = base_config(&temp, 0, 4000);
    cfg.initial_max_downloads = 1;
    let svc = AppService::new(cfg.clone()).await.unwrap();
    svc.start_background().await.unwrap();
    let a = recovery_job(&svc, "checkpointA").await;
    let b = recovery_job(&svc, "checkpointB").await;
    svc.control_download(&b.id, "pause").await.unwrap();
    wait_for_download(&svc, &a.id, "downloading").await;
    svc.control_download(&a.id, "pause").await.unwrap();
    let paused = wait_for_download(&svc, &a.id, "paused").await;
    assert!(paused.downloaded_bytes > 0);
    let internal = format!(
        ".meridian-downloads/{}/.meridian-tmp-{}.mp4.part",
        a.id, a.id
    );
    assert!(cfg.root_dir.join(&internal).is_file());
    assert!(svc.resolve_file_for_read(&internal).await.is_err());
    assert!(svc
        .list_files(".meridian-downloads", None, None, None)
        .await
        .is_err());
    let stats = svc.transfer_storage(Some(0)).await.unwrap();
    assert_eq!(stats.removed_bytes, 0);
    assert!(stats.active_bytes >= paused.downloaded_bytes);
    svc.shutdown().await;
    cfg.tool_env
        .insert("FAKE_YTDLP_DOWNLOAD_DELAY_MS".into(), "300".into());
    let next = AppService::new(cfg.clone()).await.unwrap();
    next.start_background().await.unwrap();
    assert_eq!(
        wait_for_download(&next, &a.id, "paused")
            .await
            .downloaded_bytes,
        paused.downloaded_bytes
    );
    assert_eq!(
        wait_for_download(&next, &b.id, "paused")
            .await
            .downloaded_bytes,
        0
    );
    next.control_download(&b.id, "remove").await.unwrap();
    next.control_download(&a.id, "resume").await.unwrap();
    assert_eq!(wait_history(&next, &a.id).await.status, "done");
    next.shutdown().await;
    assert!(!cfg.root_dir.join(internal).exists());
    assert_eq!(next.download_history(10).await.unwrap().items.len(), 1);
}

#[tokio::test]
async fn download_retry_plan_persists_and_does_not_occupy_a_slot() {
    let temp = TempDir::new().unwrap();
    let mut cfg = base_config(&temp, 0, 40);
    cfg.initial_max_downloads = 1;
    cfg.tool_env.insert(
        "FAKE_DOWNLOAD_MARKER".into(),
        temp.path().join("retry").to_string_lossy().into(),
    );
    let svc = AppService::new(cfg.clone()).await.unwrap();
    svc.start_background().await.unwrap();
    let policy = DownloadPolicy {
        retry_delays: [60; 5],
        ..Default::default()
    };
    svc.save_download_policy(policy.clone()).await.unwrap();
    let a = recovery_job(&svc, "retry-download-once").await;
    let wait = wait_for_download(&svc, &a.id, "retry_wait").await;
    assert_eq!(wait.retry_count, 1);
    let b = recovery_job(&svc, "goodB").await;
    assert_eq!(wait_history(&svc, &b.id).await.status, "done");
    svc.shutdown().await;
    let next = AppService::new(cfg).await.unwrap();
    next.start_background().await.unwrap();
    assert_eq!(policy, next.download_policy().await.unwrap());
    assert_eq!(
        wait_for_download(&next, &a.id, "retry_wait").await.retry_at,
        wait.retry_at
    );
    next.control_download(&a.id, "resume").await.unwrap();
    assert_eq!(wait_history(&next, &a.id).await.status, "done");
    assert!(next
        .save_download_policy(DownloadPolicy {
            max_retries: 21,
            ..Default::default()
        })
        .await
        .is_err());
    next.shutdown().await;
}

#[tokio::test]
async fn disabled_restore_and_manual_cancel_keep_the_original_root_isolated() {
    let temp = TempDir::new().unwrap();
    let cfg = base_config(&temp, 0, 5000);
    let svc = AppService::new(cfg.clone()).await.unwrap();
    svc.start_background().await.unwrap();
    svc.save_download_policy(DownloadPolicy {
        restore_on_launch: false,
        ..Default::default()
    })
    .await
    .unwrap();
    let job = recovery_job(&svc, "checkpointC").await;
    wait_for_download(&svc, &job.id, "downloading").await;
    svc.shutdown().await;
    let stage = cfg.root_dir.join(".meridian-downloads").join(&job.id);
    assert!(stage.is_dir());
    let mut other = cfg.clone();
    other.root_dir = temp.path().join("different");
    let switched = AppService::new(other).await.unwrap();
    switched.start_background().await.unwrap();
    assert!(switched.list_downloads().await.unwrap().items.is_empty());
    assert!(switched.control_download(&job.id, "resume").await.is_err());
    assert!(switched.cancel_download(&job.id).await.is_err());
    switched.shutdown().await;
    let next = AppService::new(cfg).await.unwrap();
    next.start_background().await.unwrap();
    assert!(
        wait_for_download(&next, &job.id, "interrupted")
            .await
            .downloaded_bytes
            > 0
    );
    next.cancel_download(&job.id).await.unwrap();
    assert_eq!(wait_history(&next, &job.id).await.status, "canceled");
    assert!(!stage.exists());
    next.shutdown().await;
}

#[tokio::test]
async fn changed_identity_blocks_resume_and_restart_discards_only_owned_files() {
    let temp = TempDir::new().unwrap();
    let mut cfg = base_config(&temp, 0, 3000);
    let svc = AppService::new(cfg.clone()).await.unwrap();
    svc.start_background().await.unwrap();
    let job = recovery_job(&svc, "checkpointD").await;
    wait_for_download(&svc, &job.id, "downloading").await;
    svc.shutdown().await;
    let cache = cfg.root_dir.join(".meridian-downloads");
    let stage = cache.join(&job.id);
    std::fs::write(stage.join(".identity"), "incompatible").unwrap();
    let foreign = cache.join(format!("dl_{}", uuid::Uuid::new_v4().simple()));
    std::fs::create_dir_all(&foreign).unwrap();
    std::fs::write(foreign.join(".owner"), "other").unwrap();
    cfg.tool_env
        .insert("FAKE_YTDLP_DOWNLOAD_DELAY_MS".into(), "100".into());
    let next = AppService::new(cfg).await.unwrap();
    next.start_background().await.unwrap();
    wait_for_download(&next, &job.id, "restart_required").await;
    assert!(next.control_download(&job.id, "resume").await.is_err());
    let orphan = cache.join(format!("dl_{}", uuid::Uuid::new_v4().simple()));
    std::fs::create_dir_all(&orphan).unwrap();
    std::fs::copy(stage.join(".owner"), orphan.join(".owner")).unwrap();
    let stats = next.transfer_storage(Some(0)).await.unwrap();
    assert!(stats.removed_bytes > 0);
    assert!(!orphan.exists());
    assert!(stage.exists() && foreign.exists());
    let fresh = next.control_download(&job.id, "restart").await.unwrap();
    assert_eq!(fresh.downloaded_bytes, 0);
    assert_eq!(wait_history(&next, &job.id).await.status, "done");
    next.shutdown().await;
}

async fn duplicate_fixture(svc: &AppService, source: &str) -> DuplicateFileRequest {
    let parse = svc
        .enqueue_parses(&[format!("https://example.com/v/{source}")])
        .await
        .unwrap();
    let id = parse[0].id.clone();
    wait_parse_status(svc, &id, "ready").await;
    let report = svc
        .check_duplicates(CheckDuplicatesRequest {
            parse_id: id.clone(),
            format_key: None,
            download_dir: "Downloads".into(),
        })
        .await
        .unwrap();
    assert!(!report.items.is_empty());
    DuplicateFileRequest {
        parse_id: Some(id),
        history_id: None,
        format_key: None,
        download_dir: "Downloads".into(),
        fragment_threads: Some(2),
        duplicate_token: report.token,
        path: format!("Downloads/Old [{source}].mp4"),
    }
}

#[tokio::test]
async fn refresh_duplicate_repairs_missing_metadata_without_downloading_or_changing_the_file() {
    let temp = TempDir::new().unwrap();
    let cfg = base_config(&temp, 0, 50);
    // Match by title, without a bracketed source ID or a pre-existing link.
    let rel = "Downloads/Demo clip lost.mp4";
    let path = cfg.root_dir.join(rel);
    std::fs::write(&path, b"original").unwrap();
    let modified = std::fs::metadata(&path).unwrap().modified().unwrap();
    let svc = AppService::new(cfg).await.unwrap();
    svc.start_background().await.unwrap();
    let mut req = duplicate_fixture(&svc, "lost").await;
    req.path = rel.into();
    svc.add_file_tag(rel, "keep").await.unwrap();
    sqlx::query("DELETE FROM videos WHERE source_id='lost'")
        .execute(svc.pool())
        .await
        .unwrap();
    let id = svc.refresh_duplicate(req.clone()).await.unwrap();
    assert_eq!(svc.refresh_duplicate(req.clone()).await.unwrap(), id);
    assert_eq!(std::fs::read(&path).unwrap(), b"original");
    assert_eq!(
        std::fs::metadata(&path).unwrap().modified().unwrap(),
        modified
    );
    let listing = svc.list_files("Downloads", None, None, None).await.unwrap();
    let video = listing.entries[0].video.as_ref().unwrap();
    assert_eq!(video.video_id, id);
    assert_eq!(video.uploader.as_deref(), Some("Meridian Demo"));
    assert_eq!(listing.entries[0].tags[0].name, "keep");
    assert!(svc.list_downloads().await.unwrap().items.is_empty());
    assert_eq!(svc.download_history(10).await.unwrap().total, 0);
    assert_eq!(
        svc.list_parse_items().await.unwrap().items[0].video_id,
        Some(id)
    );
    svc.shutdown().await;
}

#[tokio::test]
async fn replacement_persists_through_pause_restart_and_only_removes_selected_duplicate() {
    let temp = TempDir::new().unwrap();
    let mut cfg = base_config(&temp, 0, 5000);
    let old = cfg.root_dir.join("Downloads/Old [checkpointSwap].mp4");
    let other = cfg.root_dir.join("Downloads/Second [checkpointSwap].webm");
    std::fs::write(&old, b"keep until done").unwrap();
    std::fs::write(&other, b"other").unwrap();
    let svc = AppService::new(cfg.clone()).await.unwrap();
    svc.start_background().await.unwrap();
    let req = duplicate_fixture(&svc, "checkpointSwap").await;
    svc.refresh_duplicate(req.clone()).await.unwrap();
    svc.add_file_tag(&req.path, "favorite").await.unwrap();
    let job = svc.replace_duplicate(req.clone()).await.unwrap();
    wait_for_download(&svc, &job.id, "downloading").await;
    svc.control_download(&job.id, "pause").await.unwrap();
    wait_for_download(&svc, &job.id, "paused").await;
    svc.shutdown().await;
    assert_eq!(std::fs::read(&old).unwrap(), b"keep until done");
    cfg.tool_env
        .insert("FAKE_YTDLP_DOWNLOAD_DELAY_MS".into(), "50".into());
    let next = AppService::new(cfg.clone()).await.unwrap();
    next.start_background().await.unwrap();
    let paused = wait_for_download(&next, &job.id, "paused").await;
    assert_eq!(paused.replace_path, Some(req.path.clone()));
    next.control_download(&job.id, "resume").await.unwrap();
    let archived = wait_history(&next, &job.id).await;
    assert_eq!(archived.status, "done", "{:?}", archived.error);
    next.shutdown().await;
    let finished = wait_history(&next, &job.id).await;
    let final_rel = finished.file_rel.unwrap();
    assert_eq!(final_rel, req.path);
    assert_eq!(
        finished.file_name.as_deref(),
        Some("Old [checkpointSwap].mp4")
    );
    assert_ne!(std::fs::read(&old).unwrap(), b"keep until done");
    assert!(!cfg
        .root_dir
        .join("Downloads/Old [checkpointSwap] (2).mp4")
        .exists());
    assert_eq!(std::fs::read(other).unwrap(), b"other");
    assert_eq!(
        next.get_file_tags(&final_rel).await.unwrap().tags[0].name,
        "favorite"
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM file_links WHERE file_rel=?")
            .bind(&req.path)
            .fetch_one(next.pool())
            .await
            .unwrap(),
        1
    );
    assert_eq!(
        wait_history(&next, &job.id)
            .await
            .replacement_note
            .as_deref(),
        Some("已替换旧文件")
    );
}

#[tokio::test]
async fn duplicate_actions_require_a_fresh_report_and_recheck_identity_before_delete() {
    let temp = TempDir::new().unwrap();
    let cfg = base_config(&temp, 0, 700);
    let old = cfg.root_dir.join("Downloads/Old [update].mp4");
    std::fs::write(&old, b"v1").unwrap();
    let svc = AppService::new(cfg.clone()).await.unwrap();
    svc.start_background().await.unwrap();
    let mut req = duplicate_fixture(&svc, "update").await;
    let mut bad = req.clone();
    bad.path = "Downloads/../other.mp4".into();
    assert!(svc.refresh_duplicate(bad.clone()).await.is_err());
    assert!(svc.replace_duplicate(bad).await.is_err());
    std::fs::rename(&old, old.with_extension("bak")).unwrap();
    std::fs::write(&old, b"v2").unwrap();
    assert!(matches!(
        svc.refresh_duplicate(req.clone()).await,
        Err(CoreError::Duplicate(_))
    ));
    match svc.replace_duplicate(req.clone()).await.unwrap_err() {
        CoreError::Duplicate(r) => req.duplicate_token = r.token,
        e => panic!("{e}"),
    }
    let job = svc.replace_duplicate(req).await.unwrap();
    std::fs::write(&old, b"changed while in queue").unwrap();
    assert_eq!(wait_history(&svc, &job.id).await.status, "done");
    svc.shutdown().await;
    assert_eq!(std::fs::read(&old).unwrap(), b"changed while in queue");
    let done = wait_history(&svc, &job.id).await;
    assert!(cfg.root_dir.join(done.file_rel.unwrap()).exists());
    assert!(done.replacement_note.unwrap().contains("无法删除"));
}

#[tokio::test]
async fn failed_and_cancelled_replacements_leave_the_old_file_and_history_retry_is_explicit() {
    let temp = TempDir::new().unwrap();
    let cfg = base_config(&temp, 0, 400);
    let old = cfg.root_dir.join("Downloads/Old [fail-download].mp4");
    std::fs::write(&old, b"safe").unwrap();
    let svc = AppService::new(cfg).await.unwrap();
    svc.start_background().await.unwrap();
    let mut req = duplicate_fixture(&svc, "fail-download").await;
    let failed = svc.replace_duplicate(req.clone()).await.unwrap();
    assert_eq!(wait_history(&svc, &failed.id).await.status, "error");
    assert_eq!(std::fs::read(&old).unwrap(), b"safe");
    let report = svc
        .retry_download(
            &failed.id,
            RetryDownloadRequest {
                download_dir: None,
                fragment_threads: None,
                duplicate_token: None,
            },
        )
        .await
        .unwrap_err();
    let CoreError::Duplicate(report) = report else {
        panic!("expected duplicate")
    };
    req.duplicate_token = report.token;
    req.history_id = Some(failed.id);
    req.parse_id = None;
    svc.refresh_duplicate(req.clone()).await.unwrap();
    let retry = svc.replace_duplicate(req).await.unwrap();
    svc.cancel_download(&retry.id).await.unwrap();
    assert_eq!(wait_history(&svc, &retry.id).await.status, "canceled");
    assert_eq!(std::fs::read(&old).unwrap(), b"safe");
    svc.shutdown().await;
}

#[tokio::test]
async fn replacement_keeps_the_custom_stem_but_uses_the_new_container() {
    let temp = TempDir::new().unwrap();
    let cfg = base_config(&temp, 0, 40);
    let old = cfg.root_dir.join("Downloads/演示 [format].webm");
    std::fs::write(&old, b"old").unwrap();
    let svc = AppService::new(cfg.clone()).await.unwrap();
    svc.start_background().await.unwrap();
    let mut req = duplicate_fixture(&svc, "format").await;
    req.path = "Downloads/演示 [format].webm".into();
    let job = svc.replace_duplicate(req).await.unwrap();
    wait_history(&svc, &job.id).await;
    svc.shutdown().await;
    let finished = wait_history(&svc, &job.id).await;
    assert_eq!(
        finished.file_rel.as_deref(),
        Some("Downloads/演示 [format].mp4")
    );
    assert!(cfg.root_dir.join("Downloads/演示 [format].mp4").exists());
    assert!(!old.exists());
}

#[tokio::test]
async fn clipboard_network_default_preserves_private_captures_and_explicit_opt_out() {
    let temp = TempDir::new().unwrap();
    let cfg = base_config(&temp, 0, 5);
    let svc = AppService::new(cfg.clone()).await.unwrap();
    let defaults = svc.clipboard_settings().await.unwrap();
    assert!(defaults.sharing_enabled);
    assert!(!defaults.share_captures);
    assert!(
        !svc.capture_clipboard_local("private")
            .await
            .unwrap()
            .unwrap()
            .shared
    );
    svc.update_clipboard_settings(
        AccessScope::Local,
        ClipboardSettingsPatch {
            share_captures: Some(true),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert!(
        svc.capture_clipboard_local("shared")
            .await
            .unwrap()
            .unwrap()
            .shared
    );
    assert_eq!(
        svc.list_clipboard(AccessScope::Remote, None, None)
            .await
            .unwrap()
            .total,
        1
    );
    let closed = svc
        .update_clipboard_settings(
            AccessScope::Local,
            ClipboardSettingsPatch {
                sharing_enabled: Some(false),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert!(!closed.settings.share_captures);
    svc.shutdown().await;
    let next = AppService::new(cfg).await.unwrap();
    assert!(!next.clipboard_settings().await.unwrap().sharing_enabled);
    assert_eq!(
        next.list_clipboard(AccessScope::Remote, None, None)
            .await
            .unwrap()
            .total,
        0
    );
    next.update_clipboard_settings(
        AccessScope::Local,
        ClipboardSettingsPatch {
            sharing_enabled: Some(true),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert!(
        !next
            .capture_clipboard_local("new private")
            .await
            .unwrap()
            .unwrap()
            .shared
    );
    let visible = next
        .list_clipboard(AccessScope::Remote, None, None)
        .await
        .unwrap();
    assert_eq!(visible.total, 1);
    assert_eq!(visible.items[0].text, "shared");
    next.shutdown().await;
}

#[tokio::test]
async fn mac_capture_is_opt_in_and_skips_meridian_credentials() {
    let temp = TempDir::new().unwrap();
    let mut config = base_config(&temp, 0, 0);
    config.capture_by_default = false;
    let service = AppService::new(config).await.unwrap();
    assert!(!service.clipboard_auto_capture_enabled().await);
    service
        .update_clipboard_settings(
            AccessScope::Local,
            ClipboardSettingsPatch {
                auto_capture: Some(true),
                share_captures: Some(true),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    for s in [
        "https://example.invalid/#meridian-pair=code",
        "http://example.invalid/s/mf1.code",
        "mg1.peer.grant",
        "http://example.invalid/?token=abc",
        &"a".repeat(64),
    ] {
        assert!(service.capture_clipboard_local(s).await.unwrap().is_none());
    }
    assert!(
        service
            .capture_clipboard_local("hello")
            .await
            .unwrap()
            .unwrap()
            .shared
    );
    service.shutdown().await;
}
