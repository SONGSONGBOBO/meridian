use meridian_core::{models::*, AppService, CoreConfig, CoreError};
use std::{fs, path::PathBuf, time::Duration};
use tempfile::TempDir;
use tokio::time::{sleep, timeout};

fn config(temp: &TempDir, delay_ms: u64) -> CoreConfig {
    let mut cfg = CoreConfig::new(temp.path().join("root"), temp.path().join("data"));
    cfg.discover_tools = false;
    cfg.yt_dlp_path = Some(PathBuf::from(env!("CARGO_BIN_EXE_meridian-fake-ytdlp")));
    cfg.tool_env
        .insert("FAKE_YTDLP_PARSE_DELAY_MS".into(), delay_ms.to_string());
    cfg.tool_env.insert(
        "FAKE_NETWORK_MARKER".into(),
        temp.path().join("network-once").to_string_lossy().into(),
    );
    cfg
}

async fn start(cfg: CoreConfig) -> AppService {
    let svc = AppService::new(cfg).await.unwrap();
    svc.start_background().await.unwrap();
    svc
}
fn patch(parser: ParseSettingsPatch) -> SettingsPatch {
    SettingsPatch {
        parser,
        ..Default::default()
    }
}
async fn limits(svc: &AppService, total: usize, site: usize) {
    svc.update_settings(patch(ParseSettingsPatch {
        parse_concurrency: Some(total),
        parse_site_concurrency: Some(site),
        ..Default::default()
    }))
    .await
    .unwrap();
}
async fn wait(svc: &AppService, id: &str, status: &str) -> ParseItem {
    timeout(Duration::from_secs(12), async {
        loop {
            if let Some(row) = svc
                .list_parse_items()
                .await
                .unwrap()
                .items
                .into_iter()
                .find(|i| i.id == id && i.status == status)
            {
                break row;
            }
            sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("waiting for {id} -> {status}"))
}

#[tokio::test]
async fn limits_change_live_and_blocked_domains_do_not_block_unrelated_sites() {
    let temp = TempDir::new().unwrap();
    let svc = start(config(&temp, 900)).await;
    let defaults = svc.system_info().await.unwrap().parser;
    assert_eq!(
        (defaults.parse_concurrency, defaults.parse_site_concurrency),
        (3, 2)
    );
    limits(&svc, 1, 1).await;
    let rows = svc
        .enqueue_parses(&[
            "https://www.site.co.uk/a".into(),
            "https://cn.site.co.uk/b".into(),
            "https://another.co.uk/c".into(),
            "https://x.example.org/d".into(),
        ])
        .await
        .unwrap();
    let a = wait(&svc, &rows[0].id, "parsing").await;
    assert_eq!(a.site, "site.co.uk");
    assert_eq!(a.site, rows[1].site);
    assert_eq!(svc.list_parse_items().await.unwrap().counts.parsing, 1);
    limits(&svc, 3, 1).await;
    let d = wait(&svc, &rows[3].id, "parsing").await;
    let mid = svc.list_parse_items().await.unwrap();
    assert_eq!(mid.counts.parsing, 3);
    assert_eq!(
        mid.items
            .iter()
            .find(|i| i.id == rows[1].id)
            .unwrap()
            .status,
        "queued"
    );
    assert!(d.started_at.unwrap() >= a.started_at.unwrap());
    limits(&svc, 1, 1).await;
    let b = wait(&svc, &rows[1].id, "ready").await;
    for i in [0, 2, 3] {
        let item = wait(&svc, &rows[i].id, "ready").await;
        assert_eq!(item.attempt, 1);
        assert!(b.started_at >= item.finished_at);
        assert_eq!(svc.parse_attempts(&item.id).await.unwrap().len(), 1);
    }
    svc.shutdown().await;
}

#[tokio::test]
async fn retries_release_capacity_keep_attempts_and_share_one_deadline() {
    let temp = TempDir::new().unwrap();
    let mut cfg = config(&temp, 60);
    let path = temp.path().join("args");
    cfg.tool_env.insert(
        "FAKE_YTDLP_ARGS_FILE".into(),
        path.to_string_lossy().to_string(),
    );
    let svc = start(cfg.clone()).await;
    svc.update_settings(patch(ParseSettingsPatch {
        parse_concurrency: Some(1),
        parse_socket_timeout_secs: Some(18),
        parse_timeout_secs: Some(45),
        parse_retry_delays_secs: Some([1, 2, 3]),
        ..Default::default()
    }))
    .await
    .unwrap();
    let items = svc
        .enqueue_parses(&[
            "https://a.example.org/network-once".into(),
            "https://b.example.org/other".into(),
        ])
        .await
        .unwrap();
    let failed = wait(&svc, &items[0].id, "retry_wait").await;
    assert_eq!(failed.error_kind.as_deref(), Some("network_timeout"));
    let other = wait(&svc, &items[1].id, "ready").await;
    assert!(other.started_at < failed.retry_at);
    let done = wait(&svc, &items[0].id, "ready").await;
    assert_eq!(done.deadline_at, failed.deadline_at);
    assert_eq!(done.attempt, 2);
    assert!(done.started_at >= failed.retry_at);
    let history = svc.parse_attempts(&done.id).await.unwrap();
    assert_eq!(history.len(), 2);
    assert_eq!(history[0].status, "ready");
    assert_eq!(history[1].error_kind.as_deref(), Some("network_timeout"));
    assert!(fs::read_to_string(path)
        .unwrap()
        .contains("--socket-timeout\n18\n"));
    svc.shutdown().await;
    let fresh = start(cfg).await;
    let settings = fresh.settings().await.unwrap().parser;
    assert_eq!(
        (
            settings.parse_concurrency,
            settings.parse_socket_timeout_secs,
            settings.parse_timeout_secs
        ),
        (1, 18, 45)
    );
    assert_eq!(fresh.parse_attempts(&done.id).await.unwrap().len(), 2);
    fresh.shutdown().await;
}

#[tokio::test]
async fn manual_retry_cancel_and_recovery_do_not_resurrect_stale_attempts() {
    let temp = TempDir::new().unwrap();
    let cfg = config(&temp, 25);
    let svc = start(cfg.clone()).await;
    let rows = svc
        .enqueue_parses(&["https://site.test/network-always".into()])
        .await
        .unwrap();
    let first = wait(&svc, &rows[0].id, "retry_wait").await;
    let reused = svc
        .enqueue_parses(std::slice::from_ref(&first.url))
        .await
        .unwrap();
    assert_eq!(reused[0].queue_seq, first.queue_seq);
    svc.retry_parse(&first.id).await.unwrap();
    let second = wait(&svc, &first.id, "retry_wait").await;
    assert!(second.queue_seq > first.queue_seq);
    assert_eq!(second.attempt, 1);
    assert_eq!(svc.parse_attempts(&first.id).await.unwrap().len(), 2);
    svc.shutdown().await;
    let fresh = start(cfg).await;
    let delayed = wait(&fresh, &first.id, "retry_wait").await;
    assert_eq!(delayed.retry_at, second.retry_at);
    assert_eq!(delayed.deadline_at, second.deadline_at);
    assert_eq!(
        fresh.cancel_parse(&first.id).await.unwrap().status,
        "canceled"
    );
    sleep(Duration::from_millis(2100)).await;
    assert_eq!(fresh.parse_attempts(&first.id).await.unwrap().len(), 2);
    fresh.remove_parse(&first.id).await.unwrap();
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM parse_attempts")
        .fetch_one(fresh.pool())
        .await
        .unwrap();
    assert_eq!(count, 0);
    fresh.shutdown().await;
}

#[tokio::test]
async fn rate_limit_pauses_only_one_site_and_permanent_errors_never_auto_retry() {
    let temp = TempDir::new().unwrap();
    let mut cfg = config(&temp, 35);
    cfg.lux_path = cfg.yt_dlp_path.clone();
    let svc = start(cfg).await;
    limits(&svc, 2, 1).await;
    let rows = svc
        .enqueue_parses(&[
            "https://www.example.org/rate-limited".into(),
            "https://api.example.org/wait".into(),
            "https://other.org/missing-dependency".into(),
            "https://another.org/ok".into(),
        ])
        .await
        .unwrap();
    let denied = wait(&svc, &rows[0].id, "retry_wait").await;
    assert_eq!(denied.error_kind.as_deref(), Some("rate_limited"));
    assert!(denied.retry_at.unwrap() - denied.finished_at.unwrap() >= 30_000);
    let missing = wait(&svc, &rows[2].id, "error").await;
    assert_eq!(missing.error_kind.as_deref(), Some("missing_dependency"));
    assert_eq!(svc.parse_attempts(&missing.id).await.unwrap().len(), 1);
    wait(&svc, &rows[3].id, "ready").await;
    let blocked = wait(&svc, &rows[1].id, "queued").await;
    assert_eq!(blocked.site_paused_until, denied.retry_at);
    svc.shutdown().await;
}

#[tokio::test]
async fn fallback_engines_share_remaining_time_and_are_audited_separately() {
    let temp = TempDir::new().unwrap();
    let mut cfg = config(&temp, 600);
    cfg.parse_timeout_secs = 2;
    cfg.lux_path = cfg.yt_dlp_path.clone();
    let svc = start(cfg).await;
    let rows = svc
        .enqueue_parses(&["https://example.org/slow-lux-ok".into()])
        .await
        .unwrap();
    let item = wait(&svc, &rows[0].id, "error").await;
    assert_eq!(item.error_kind.as_deref(), Some("process_timeout"));
    let records = svc.parse_attempts(&item.id).await.unwrap();
    assert_eq!(records.len(), 2);
    assert_eq!(records[0].engine, "lux");
    assert_eq!(records[1].engine, "yt-dlp");
    assert_eq!(records[1].error_kind.as_deref(), Some("unsupported_url"));
    svc.shutdown().await;
}

#[tokio::test]
async fn retry_cap_and_diagnostic_retention_apply_without_restarting() {
    let temp = TempDir::new().unwrap();
    let svc = start(config(&temp, 10)).await;
    svc.update_settings(patch(ParseSettingsPatch {
        parse_retries: Some(1),
        parse_retry_delays_secs: Some([1, 2, 3]),
        ..Default::default()
    }))
    .await
    .unwrap();
    let rows = svc
        .enqueue_parses(&["https://example.org/network-always".into()])
        .await
        .unwrap();
    let item = wait(&svc, &rows[0].id, "error").await;
    assert_eq!(item.attempt, 2);
    assert_eq!(svc.parse_attempts(&item.id).await.unwrap().len(), 2);
    svc.update_settings(patch(ParseSettingsPatch {
        parse_history_limit: Some(1),
        parse_retries: Some(0),
        ..Default::default()
    }))
    .await
    .unwrap();
    assert_eq!(svc.parse_attempts(&item.id).await.unwrap().len(), 1);
    svc.retry_parse(&item.id).await.unwrap();
    let failed = wait(&svc, &item.id, "error").await;
    assert_eq!(failed.attempt, 1);
    assert_eq!(
        svc.parse_attempts(&item.id).await.unwrap()[0].queue_seq,
        failed.queue_seq
    );
    assert!(matches!(
        svc.update_settings(patch(ParseSettingsPatch {
            parse_concurrency: Some(9),
            ..Default::default()
        }))
        .await,
        Err(CoreError::BadRequest(_))
    ));
    svc.shutdown().await;
}

#[tokio::test]
async fn turning_retries_off_during_backoff_does_not_launch_an_extra_process() {
    let temp = TempDir::new().unwrap();
    let svc = start(config(&temp, 15)).await;
    let items = svc
        .enqueue_parses(&["https://site.test/network-always".into()])
        .await
        .unwrap();
    let id = &items[0].id;
    wait(&svc, id, "retry_wait").await;
    svc.update_settings(patch(ParseSettingsPatch {
        parse_retries: Some(0),
        ..Default::default()
    }))
    .await
    .unwrap();
    let failed = wait(&svc, id, "error").await;
    assert_eq!(failed.attempt, 1);
    assert_eq!(failed.error_kind.as_deref(), Some("network_timeout"));
    assert!(failed.retry_at.is_none());
    svc.shutdown().await;
}

#[tokio::test]
async fn upgrading_keeps_the_previous_failure_without_fabricating_older_attempts() {
    let temp = TempDir::new().unwrap();
    let cfg = config(&temp, 30);
    fs::create_dir_all(&cfg.data_dir).unwrap();
    let db = rusqlite::Connection::open(cfg.db_path()).unwrap();
    db.execute_batch("CREATE TABLE parse_items(id TEXT PRIMARY KEY,url TEXT NOT NULL,status TEXT NOT NULL,error TEXT,video_id INTEGER,info_json TEXT,queue_seq INTEGER NOT NULL,created_at INTEGER NOT NULL,started_at INTEGER,finished_at INTEGER,updated_at INTEGER NOT NULL,archived_at INTEGER,download_job_id TEXT);
        INSERT INTO parse_items(id,url,status,error,queue_seq,created_at,started_at,finished_at,updated_at)
        VALUES('old','https://test.invalid/ok','error','previous failure',7,10,15,30,30);").unwrap();
    drop(db);
    let svc = start(cfg.clone()).await;
    svc.retry_parse("old").await.unwrap();
    wait(&svc, "old", "ready").await;
    svc.shutdown().await;
    let fresh = start(cfg).await;
    let history = fresh.parse_attempts("old").await.unwrap();
    assert_eq!(history.len(), 2);
    assert_eq!(history[1].engine, "legacy");
    assert_eq!(history[1].error.as_deref(), Some("previous failure"));
    assert_eq!(history[0].status, "ready");
    fresh.shutdown().await;
}
