#![cfg(feature = "videos")]

use axum::{body::Body, http::Request, Router};
use http_body_util::BodyExt;
use meridian_core::{
    models::{AccessScope, ServerMeta, SettingsPatch, SharedRootInput},
    AppService, CoreConfig,
};
use meridian_server::http::build_router;
use serde_json::Value;
use std::fs;
use tempfile::TempDir;
use tower::ServiceExt;

async fn service(tmp: &TempDir) -> AppService {
    let mut config = CoreConfig::new(tmp.path().join("share"), tmp.path().join("data"));
    config.discover_tools = false;
    AppService::new(config).await.unwrap()
}

fn router(service: &AppService, token: Option<&str>, scope: AccessScope) -> Router {
    build_router(
        service.clone(),
        token.map(str::to_string),
        None,
        Some(scope),
        ServerMeta {
            host: "127.0.0.1".into(),
            port: 0,
            lan_urls: vec![],
            token_required: token.is_some(),
        },
        vec![],
    )
}

fn query(pairs: &[(&str, &str)]) -> String {
    let mut serializer = url::form_urlencoded::Serializer::new(String::new());
    for (key, value) in pairs {
        serializer.append_pair(key, value);
    }
    serializer.finish()
}

async fn send(
    router: &Router,
    method: &str,
    uri: &str,
    token: Option<&str>,
    body: Option<&Value>,
    workspace: Option<&str>,
) -> (axum::http::StatusCode, Value) {
    let mut request = Request::builder().method(method).uri(uri);
    if let Some(token) = token {
        request = request.header("authorization", format!("Bearer {token}"));
    }
    if let Some(workspace) = workspace {
        request = request.header("x-meridian-workspace", workspace);
    }
    let body = match body {
        Some(body) => {
            request = request.header("content-type", "application/json");
            Body::from(body.to_string())
        }
        None => Body::empty(),
    };
    let response = router
        .clone()
        .oneshot(request.body(body).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    let body = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    (status, body)
}

#[tokio::test]
async fn video_listing_reads_snapshots_and_only_returns_playable_videos() {
    let tmp = TempDir::new().unwrap();
    let svc = service(&tmp).await;
    let root = svc.root().to_path_buf();
    fs::write(root.join("alpha.mp4"), b"alpha").unwrap();
    fs::write(root.join("beta.MKV"), b"beta").unwrap();
    fs::write(root.join("empty.mp4"), b"").unwrap();
    fs::write(root.join("cover.jpg"), b"cover").unwrap();
    fs::write(root.join("sound.mp3"), b"sound").unwrap();
    let app = router(&svc, Some("secret"), AccessScope::Remote);
    let uri = "/api/media/videos?q=&limit=24&offset=0";
    assert_eq!(send(&app, "GET", uri, None, None, None).await.0, 401);
    assert_eq!(
        send(&app, "GET", "/api/media/folder?path=", None, None, None)
            .await
            .0,
        401
    );

    let (status, before) = send(&app, "GET", uri, Some("secret"), None, None).await;
    assert_eq!(status, 200);
    assert_eq!(before["total"], 0);
    assert_eq!(before["scan"]["running"], false);
    assert_eq!(before["scan"]["runId"], 0);
    let indexed: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM library_files")
        .fetch_one(svc.pool())
        .await
        .unwrap();
    assert_eq!(indexed, 0);

    svc.scan_library().await.unwrap();
    let (status, page) = send(&app, "GET", uri, Some("secret"), None, None).await;
    assert_eq!(status, 200);
    assert_eq!(page["total"], 2);
    assert_eq!(page["totalIsExact"], true);
    assert_eq!(page["limit"], 24);
    let items = page["items"].as_array().unwrap();
    assert_eq!(items.len(), 2);
    for item in items {
        assert_eq!(item["category"], "video");
        let file = &item["localFiles"][0];
        assert_eq!(file["exists"], true);
        assert!(file["size"].as_u64().unwrap() > 0);
    }

    fs::remove_file(root.join("alpha.mp4")).unwrap();
    let (status, page) = send(&app, "GET", uri, Some("secret"), None, None).await;
    assert_eq!(status, 200);
    assert_eq!(page["total"], 1);
    assert_eq!(page["totalIsExact"], true);
    assert_eq!(page["items"][0]["origin"], "file");
    assert_eq!(page["items"][0]["localFiles"][0]["fileName"], "beta.MKV");

    let filtered = format!("/api/media/videos?{}", query(&[("q", "beta")]));
    let (status, page) = send(&app, "GET", &filtered, Some("secret"), None, None).await;
    assert_eq!(status, 200);
    assert_eq!(page["total"], 1);
    assert_eq!(page["items"][0]["title"], "beta.MKV");
    let missing = format!("/api/media/videos?{}", query(&[("q", "alpha")]));
    let (status, page) = send(&app, "GET", &missing, Some("secret"), None, None).await;
    assert_eq!(status, 200);
    assert_eq!(page["total"], 0);
    assert_eq!(page["items"].as_array().unwrap().len(), 0);
    svc.shutdown().await;
}

#[tokio::test]
async fn snapshot_survives_restart_without_a_read_triggered_scan() {
    let tmp = TempDir::new().unwrap();
    let first = service(&tmp).await;
    let root = first.root().to_path_buf();
    fs::write(root.join("alpha.mp4"), b"alpha").unwrap();
    fs::write(root.join("beta.mp4"), b"beta").unwrap();
    first.scan_library().await.unwrap();
    first.shutdown().await;
    drop(first);

    let second = service(&tmp).await;
    for index in ["idx_videos_video_order", "idx_library_files_category_time"] {
        sqlx::query(&format!("DROP INDEX IF EXISTS {index}"))
            .execute(second.pool())
            .await
            .unwrap();
    }
    let legacy_indexes: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name IN
         ('idx_videos_order','idx_library_files_time')",
    )
    .fetch_one(second.pool())
    .await
    .unwrap();
    assert_eq!(legacy_indexes, 2);
    fs::write(root.join("late.mp4"), b"late").unwrap();
    let app = router(&second, Some("secret"), AccessScope::Remote);
    let uri = "/api/media/videos?q=&limit=24&offset=0";
    let (status, page) = send(&app, "GET", uri, Some("secret"), None, None).await;
    assert_eq!(status, 200);
    assert_eq!(page["total"], 2);
    assert_eq!(page["scan"]["running"], false);
    assert_eq!(page["scan"]["runId"], 0);
    assert_eq!(page["scan"]["indexed"], 2);
    let indexed: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM library_files WHERE path IN ('alpha.mp4','beta.mp4')",
    )
    .fetch_one(second.pool())
    .await
    .unwrap();
    assert_eq!(indexed, 2);
    let late: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM library_files WHERE path='late.mp4'")
        .fetch_one(second.pool())
        .await
        .unwrap();
    assert_eq!(late, 0);

    second.scan_library().await.unwrap();
    let (_, page) = send(&app, "GET", uri, Some("secret"), None, None).await;
    assert_eq!(page["total"], 3);
    second.shutdown().await;
}

#[tokio::test]
async fn remote_clients_cannot_view_sources_or_control_the_index() {
    let tmp = TempDir::new().unwrap();
    let svc = service(&tmp).await;
    fs::write(svc.root().join("alpha.mp4"), b"alpha").unwrap();
    let app = router(&svc, Some("secret"), AccessScope::Remote);
    let workspace = svc.workspace_id().to_string();

    let (status, page) = send(&app, "GET", "/api/media/videos", Some("secret"), None, None).await;
    assert_eq!(status, 200);
    assert_eq!(page["total"], 0);
    assert_eq!(page["scan"]["running"], false);
    assert_eq!(
        send(
            &app,
            "GET",
            "/api/media/sources",
            Some("secret"),
            None,
            Some(&workspace),
        )
        .await
        .0,
        403
    );
    assert_eq!(
        send(
            &app,
            "PUT",
            "/api/media/sources",
            Some("secret"),
            Some(&serde_json::json!({"paths": []})),
            Some(&workspace),
        )
        .await
        .0,
        403
    );
    assert_eq!(
        send(
            &app,
            "POST",
            "/api/media/index",
            Some("secret"),
            Some(&serde_json::json!({"action": "scan"})),
            Some(&workspace),
        )
        .await
        .0,
        403
    );
    let indexed: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM library_files")
        .fetch_one(svc.pool())
        .await
        .unwrap();
    assert_eq!(indexed, 0);
    assert!(!svc.library_scan_progress().running);
    svc.shutdown().await;
}

#[tokio::test]
async fn video_folder_anchor_returns_the_page_with_the_61st_video() {
    let tmp = TempDir::new().unwrap();
    let svc = service(&tmp).await;
    let dir = svc.root().join("旅途 2026");
    fs::create_dir(&dir).unwrap();
    for episode in 1..=61 {
        fs::write(
            dir.join(format!("第{episode}集.mp4")),
            format!("episode-{episode}"),
        )
        .unwrap();
    }
    fs::write(dir.join("第3集.jpg"), b"image").unwrap();
    fs::write(dir.join("空.mp4"), b"").unwrap();
    fs::create_dir(dir.join("子目录")).unwrap();
    fs::write(dir.join("子目录").join("备注.txt"), b"text").unwrap();
    let app = router(&svc, Some("secret"), AccessScope::Remote);

    let anchor = format!(
        "/api/media/folder?{}",
        query(&[
            ("path", "旅途 2026"),
            ("around", "旅途 2026/第61集.mp4"),
            ("limit", "60"),
        ])
    );
    let (status, page) = send(&app, "GET", &anchor, Some("secret"), None, None).await;
    assert_eq!(status, 200);
    assert_eq!(page["matched"], 61);
    assert_eq!(page["total"], 64);
    assert_eq!(page["filtered"], true);
    assert_eq!(page["sort"], "name-asc");
    assert_eq!(page["previewIndex"], 60);
    assert!(page.get("previewPaths").is_none());
    let entries = page["entries"].as_array().unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0]["name"], "第61集.mp4");
    assert_eq!(entries[0]["path"], "旅途 2026/第61集.mp4");
    assert_eq!(entries[0]["isDir"].as_bool(), Some(false));
    assert_eq!(entries[0]["kind"], "video");
    assert!(entries[0]["size"].as_u64().unwrap() > 0);

    let first_page = format!(
        "/api/media/folder?{}",
        query(&[("path", "旅途 2026"), ("limit", "60"), ("offset", "0")])
    );
    let (status, page) = send(&app, "GET", &first_page, Some("secret"), None, None).await;
    assert_eq!(status, 200);
    let entries = page["entries"].as_array().unwrap();
    assert_eq!(entries.len(), 60);
    assert_eq!(entries[0]["name"], "第1集.mp4");
    assert_eq!(entries[59]["name"], "第60集.mp4");
    assert!(entries.iter().all(|entry| {
        !entry["isDir"].as_bool().unwrap()
            && entry["kind"] == "video"
            && entry["size"].as_u64().unwrap() > 0
    }));
    assert!(page.get("previewIndex").is_none());
    assert!(page.get("previewPaths").is_none());

    let tail = format!(
        "/api/media/folder?{}",
        query(&[("path", "旅途 2026"), ("limit", "60"), ("offset", "60")])
    );
    let (status, page) = send(&app, "GET", &tail, Some("secret"), None, None).await;
    assert_eq!(status, 200);
    let entries = page["entries"].as_array().unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0]["name"], "第61集.mp4");

    let missing_anchor = format!(
        "/api/media/folder?{}",
        query(&[
            ("path", "旅途 2026"),
            ("around", "旅途 2026/空.mp4"),
            ("limit", "2"),
            ("offset", "1"),
        ])
    );
    let (status, page) = send(&app, "GET", &missing_anchor, Some("secret"), None, None).await;
    assert_eq!(status, 200);
    assert!(page.get("previewIndex").is_none());
    let entries = page["entries"].as_array().unwrap();
    assert_eq!(entries.len(), 2);
    assert_eq!(entries[0]["name"], "第2集.mp4");
    assert_eq!(entries[1]["name"], "第3集.mp4");

    let inexact_anchor = format!(
        "/api/media/folder?{}",
        query(&[
            ("path", "旅途 2026"),
            ("around", "第61集.mp4"),
            ("limit", "2"),
        ])
    );
    let (status, page) = send(&app, "GET", &inexact_anchor, Some("secret"), None, None).await;
    assert_eq!(status, 200);
    assert!(page.get("previewIndex").is_none());
    assert_eq!(page["entries"][0]["name"], "第1集.mp4");

    let files_uri = format!(
        "/api/files?{}",
        query(&[("path", "旅途 2026"), ("limit", "200")])
    );
    let (status, files) = send(&app, "GET", &files_uri, Some("secret"), None, None).await;
    assert_eq!(status, 200);
    assert_eq!(files["matched"], 64);
    let names: Vec<_> = files["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["name"].as_str().unwrap())
        .collect();
    for expected in ["第3集.jpg", "空.mp4", "子目录"] {
        assert!(names.contains(&expected), "{expected}");
    }
    svc.shutdown().await;
}

#[tokio::test]
async fn video_folder_enforces_limit_bounds_and_remote_read_scope() {
    let tmp = TempDir::new().unwrap();
    let svc = service(&tmp).await;
    let many = svc.root().join("many");
    fs::create_dir(&many).unwrap();
    for index in 1..=205 {
        fs::write(many.join(format!("v{index:03}.mp4")), b"video").unwrap();
    }
    fs::write(many.join("v050.jpg"), b"image").unwrap();
    fs::write(many.join("v051.mp4"), b"").unwrap();
    let extra = tmp.path().join("extra");
    let outside = tmp.path().join("outside");
    fs::create_dir(&extra).unwrap();
    fs::create_dir(&outside).unwrap();
    fs::write(extra.join("extra.mp4"), b"extra").unwrap();
    fs::write(outside.join("secret.mp4"), b"secret").unwrap();
    let saved = svc
        .update_settings(SettingsPatch {
            parser: Default::default(),
            expected_defaults: None,
            max_concurrent_downloads: None,
            default_download_dir: None,
            remote_roots: Some(vec![SharedRootInput {
                id: Some("extra".into()),
                name: Some("Extra".into()),
                path: extra.to_string_lossy().into_owned(),
            }]),
        })
        .await
        .unwrap();
    let root_id = saved.remote_roots[0].id.clone();
    let app = router(&svc, Some("secret"), AccessScope::Remote);

    let default_uri = format!("/api/media/folder?{}", query(&[("path", "many")]));
    let (status, page) = send(&app, "GET", &default_uri, Some("secret"), None, None).await;
    assert_eq!(status, 200);
    assert_eq!(page["matched"], 204);
    assert_eq!(page["entries"].as_array().unwrap().len(), 60);
    assert_eq!(page["entries"][0]["name"], "v001.mp4");
    let large_uri = format!(
        "/api/media/folder?{}",
        query(&[("path", "many"), ("limit", "999")])
    );
    let (status, page) = send(&app, "GET", &large_uri, Some("secret"), None, None).await;
    assert_eq!(status, 200);
    assert_eq!(page["entries"].as_array().unwrap().len(), 200);
    assert_eq!(page["entries"][199]["name"], "v201.mp4");

    let shared_uri = format!(
        "/api/media/folder?{}",
        query(&[("path", &format!("@root/{root_id}"))])
    );
    let (status, page) = send(&app, "GET", &shared_uri, Some("secret"), None, None).await;
    assert_eq!(status, 200);
    assert_eq!(page["matched"], 1);
    assert_eq!(page["entries"][0]["name"], "extra.mp4");

    let outside_uri = format!(
        "/api/media/folder?{}",
        query(&[("path", &outside.to_string_lossy())])
    );
    assert_eq!(
        send(&app, "GET", &outside_uri, Some("secret"), None, None)
            .await
            .0,
        403
    );
    let traversal_uri = format!(
        "/api/media/folder?{}",
        query(&[("path", "../outside"), ("around", "../outside/secret.mp4"),])
    );
    assert_eq!(
        send(&app, "GET", &traversal_uri, Some("secret"), None, None)
            .await
            .0,
        403
    );
    svc.shutdown().await;
}
