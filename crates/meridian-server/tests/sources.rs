#![cfg(any(feature = "library", feature = "videos"))]

use axum::{
    body::Body,
    http::{header::CONTENT_TYPE, Request, StatusCode},
    Router,
};
use http_body_util::BodyExt;
use meridian_core::{
    models::{AccessScope, ServerMeta},
    AppService, CoreConfig,
};
use meridian_server::http::build_router;
use serde_json::{json, Value};
use std::{fs, time::Duration};
use tempfile::TempDir;
use tower::ServiceExt;

async fn service(tmp: &TempDir) -> AppService {
    service_with_paths(tmp, "share", "data").await
}

async fn service_with_paths(tmp: &TempDir, share: &str, data: &str) -> AppService {
    let mut config = CoreConfig::new(tmp.path().join(share), tmp.path().join(data));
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

async fn send(
    router: &Router,
    method: &str,
    uri: &str,
    token: Option<&str>,
    workspace: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut builder = Request::builder().method(method).uri(uri);
    if let Some(token) = token {
        builder = builder.header("authorization", format!("Bearer {token}"));
    }
    if let Some(workspace) = workspace {
        builder = builder.header("x-meridian-workspace", workspace);
    }
    let body = match body {
        Some(body) => {
            builder = builder.header(CONTENT_TYPE, "application/json");
            Body::from(body.to_string())
        }
        None => Body::empty(),
    };
    let response = router
        .clone()
        .oneshot(builder.body(body).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    let body = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    (status, body)
}

async fn wait_for_scan(router: &Router, token: Option<&str>) -> Value {
    for _ in 0..200 {
        let (status, status_body) =
            send(router, "GET", "/api/media/sources", token, None, None).await;
        assert_eq!(status, StatusCode::OK);
        if !status_body["scan"]["running"].as_bool().unwrap()
            && !status_body["scan"]["lastResult"].is_null()
        {
            return status_body;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("media scan did not finish in time");
}

#[tokio::test]
async fn sources_are_empty_by_default_read_only_and_local_only() {
    let tmp = TempDir::new().unwrap();
    let service = service(&tmp).await;
    fs::create_dir_all(service.root().join("videos")).unwrap();
    fs::write(service.root().join("videos/demo.mp4"), b"video").unwrap();

    let local = router(&service, Some("secret"), AccessScope::Local);
    let workspace = service.workspace_id().to_string();
    let (status, initial) = send(
        &local,
        "GET",
        "/api/media/sources",
        Some("secret"),
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(initial["configured"], false);
    assert_eq!(
        initial["config"],
        json!({
            "paths": [],
            "mode": "manual",
            "mediaOnly": true,
            "recursive": true,
            "categories": []
        })
    );
    assert_eq!(initial["dirty"], false);
    assert_eq!(initial["watching"], false);
    assert_eq!(initial["paused"], false);
    assert_eq!(initial["playbackPaused"], false);
    assert_eq!(initial["indexedFiles"], 0);
    assert_eq!(initial["reclaimableBytes"], 0);
    assert_eq!(initial["scan"]["running"], false);
    assert!(initial["scan"]["lastResult"].is_null());
    tokio::time::sleep(Duration::from_millis(60)).await;
    let (_, again) = send(
        &local,
        "GET",
        "/api/media/sources",
        Some("secret"),
        None,
        None,
    )
    .await;
    assert_eq!(again["indexedFiles"], 0);
    assert!(again["scan"]["lastResult"].is_null());

    let body = json!({
        "paths": [],
        "mode": "manual",
        "mediaOnly": true,
        "recursive": true,
        "categories": []
    });
    for workspace_header in [None, Some("stale-workspace")] {
        let (status, error) = send(
            &local,
            "PUT",
            "/api/media/sources",
            Some("secret"),
            workspace_header,
            Some(body.clone()),
        )
        .await;
        assert_eq!(status, StatusCode::CONFLICT);
        assert_eq!(error["code"], "workspace_changed");
    }
    let (status, error) = send(
        &local,
        "POST",
        "/api/media/index",
        Some("secret"),
        Some("stale-workspace"),
        Some(json!({"action": "compact"})),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(error["code"], "workspace_changed");

    let remote = router(&service, Some("secret"), AccessScope::Remote);
    for (method, path, body, token) in [
        ("GET", "/api/media/sources", None, None),
        ("GET", "/api/media/sources", None, Some("secret")),
        (
            "PUT",
            "/api/media/sources",
            Some(json!({"paths": []})),
            Some("secret"),
        ),
        (
            "POST",
            "/api/media/index",
            Some(json!({"action": "compact"})),
            Some("secret"),
        ),
    ] {
        let (status, _) = send(&remote, method, path, token, Some(&workspace), body).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{method} {path}");
    }
    drop(local);
    drop(remote);
    service.shutdown().await;
}

#[tokio::test]
async fn source_config_validates_persistence_isolation_and_revocation() {
    let tmp = TempDir::new().unwrap();
    let service = service(&tmp).await;
    fs::create_dir_all(service.root().join("videos")).unwrap();
    fs::create_dir_all(service.root().join("other")).unwrap();
    fs::write(service.root().join("video.mp4"), b"video").unwrap();
    let local = router(&service, None, AccessScope::Local);
    let workspace = service.workspace_id().to_string();

    let (status, saved) = send(
        &local,
        "PUT",
        "/api/media/sources",
        None,
        Some(&workspace),
        Some(json!({"paths": ["videos/"], "categories": ["VIDEO", "video", "audio"]})),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(saved["configured"], true);
    assert_eq!(saved["config"]["paths"], json!(["videos"]));
    assert_eq!(saved["config"]["mode"], "manual");
    assert_eq!(saved["config"]["mediaOnly"], true);
    assert_eq!(saved["config"]["recursive"], true);
    assert_eq!(saved["config"]["categories"], json!(["video", "audio"]));
    assert_eq!(saved["dirty"], true);
    assert_eq!(saved["scan"]["running"], false);
    assert!(saved["scan"]["lastResult"].is_null());
    tokio::time::sleep(Duration::from_millis(60)).await;
    let (_, unchanged) = send(&local, "GET", "/api/media/sources", None, None, None).await;
    assert!(unchanged["scan"]["lastResult"].is_null());
    assert_eq!(unchanged["indexedFiles"], 0);

    let too_many = (0..33)
        .map(|index| format!("dir-{index}"))
        .collect::<Vec<_>>();
    let absolute = service.root().join("videos").to_string_lossy().to_string();
    for invalid in [
        json!({"paths": [absolute]}),
        json!({"paths": ["../outside"]}),
        json!({"paths": ["@locations"]}),
        json!({"paths": ["nested/.meridian-uploads"]}),
        json!({"paths": ["video.mp4"]}),
        json!({"paths": ["missing"]}),
        json!({"paths": ["videos", "videos"]}),
        json!({"paths": ["", "videos"]}),
        json!({"paths": ["videos"], "categories": ["document"]}),
        json!({"paths": ["videos"], "mode": "automatic"}),
        json!({"paths": too_many}),
    ] {
        let (status, _) = send(
            &local,
            "PUT",
            "/api/media/sources",
            None,
            Some(&workspace),
            Some(invalid.clone()),
        )
        .await;
        assert!(
            matches!(status, StatusCode::BAD_REQUEST | StatusCode::FORBIDDEN),
            "{invalid}: {status}"
        );
    }
    let (_, retained) = send(&local, "GET", "/api/media/sources", None, None, None).await;
    assert_eq!(retained["config"]["paths"], json!(["videos"]));

    let (status, settings) = send(&local, "GET", "/api/settings", None, None, None).await;
    assert_eq!(status, StatusCode::OK);
    assert!(!settings.to_string().contains("media_source_config"));
    assert!(settings.get("paths").is_none());

    let second = service_with_paths(&tmp, "share-2", "data").await;
    fs::create_dir_all(second.root().join("media")).unwrap();
    let second_saved = second
        .save_media_sources(meridian_core::models::MediaSourceConfig {
            paths: vec!["media".into()],
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(second_saved.configured);
    assert_eq!(second_saved.config.paths, vec!["media"]);
    let first_still = service.media_source_status().await.unwrap();
    assert_eq!(first_still.config.paths, vec!["videos"]);
    second.shutdown().await;

    let extra = tmp.path().join("extra");
    fs::create_dir_all(extra.join("child")).unwrap();
    let (status, _) = send(
        &local,
        "PATCH",
        "/api/settings",
        None,
        Some(&workspace),
        Some(json!({
            "remoteRoots": [{
                "id": "extra",
                "name": "Extra",
                "path": extra.to_string_lossy().to_string()
            }]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = send(
        &local,
        "PUT",
        "/api/media/sources",
        None,
        Some(&workspace),
        Some(json!({"paths": ["@root/extra/child"]})),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = send(
        &local,
        "PATCH",
        "/api/settings",
        None,
        Some(&workspace),
        Some(json!({"remoteRoots": []})),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = send(
        &local,
        "POST",
        "/api/media/index",
        None,
        Some(&workspace),
        Some(json!({"action": "scan"})),
    )
    .await;
    assert!(matches!(
        status,
        StatusCode::BAD_REQUEST | StatusCode::NOT_FOUND | StatusCode::CONFLICT
    ));

    let (status, disabled) = send(
        &local,
        "PUT",
        "/api/media/sources",
        None,
        Some(&workspace),
        Some(json!({"paths": []})),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(disabled["configured"], true);
    assert_eq!(disabled["config"]["paths"], json!([]));
    assert_eq!(disabled["dirty"], false);
    let (status, _) = send(
        &local,
        "POST",
        "/api/media/index",
        None,
        Some(&workspace),
        Some(json!({"action": "scan"})),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);

    let (status, missing_paths) = send(
        &local,
        "PUT",
        "/api/media/sources",
        None,
        Some(&workspace),
        Some(json!({"mode": "watch"})),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(missing_paths["configured"], true);
    assert_eq!(missing_paths["config"]["paths"], json!([]));
    assert_eq!(missing_paths["watching"], false);
    assert_eq!(missing_paths["dirty"], false);
    let (status, _) = send(
        &local,
        "POST",
        "/api/media/index",
        None,
        Some(&workspace),
        Some(json!({"action": "scan"})),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    drop(local);
    service.shutdown().await;
}

#[tokio::test]
async fn index_actions_enforce_categories_playback_clear_compact_and_snapshot_restore() {
    let tmp = TempDir::new().unwrap();
    let mut config = CoreConfig::new(tmp.path().join("share"), tmp.path().join("data"));
    config.discover_tools = false;
    let service = AppService::new(config.clone()).await.unwrap();
    let root = service.root().to_path_buf();
    fs::create_dir_all(root.join("nested")).unwrap();
    fs::write(root.join("video.mp4"), b"video").unwrap();
    fs::write(root.join("nested/extra.mp4"), b"video").unwrap();
    fs::write(root.join("audio.mp3"), b"audio").unwrap();
    fs::write(root.join("photo.jpg"), b"image").unwrap();
    fs::write(root.join("note.txt"), b"text").unwrap();
    let local = router(&service, None, AccessScope::Local);
    let workspace = service.workspace_id().to_string();

    let (status, _) = send(
        &local,
        "PUT",
        "/api/media/sources",
        None,
        Some(&workspace),
        Some(json!({
            "paths": [""],
            "mode": "manual",
            "mediaOnly": true,
            "recursive": true,
            "categories": ["video"]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = send(
        &local,
        "POST",
        "/api/media/index",
        None,
        Some(&workspace),
        Some(json!({"action": "scan"})),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let scanned = wait_for_scan(&local, None).await;
    assert_eq!(scanned["dirty"], false);
    assert_eq!(scanned["indexedFiles"], 2);
    assert_eq!(scanned["scan"]["lastResult"]["files"], 2);

    drop(local);
    service.shutdown().await;
    service.pool().close().await;
    let restored = AppService::new(config).await.unwrap();
    let restored_status = restored.media_source_status().await.unwrap();
    assert!(restored_status.configured);
    assert_eq!(restored_status.config.categories, vec!["video"]);
    assert_eq!(restored_status.indexed_files, 2);
    assert!(!restored_status.dirty);
    assert!(!restored_status.scan.running);
    let mut last_run_id = restored_status.scan.run_id;
    let mut last_revision = restored_status.scan.revision;
    assert_eq!(restored_status.scan.last_result.unwrap().files, 2);
    drop(restored);

    let service = service_with_paths(&tmp, "share", "data").await;
    let local = router(&service, None, AccessScope::Local);
    let workspace = service.workspace_id().to_string();
    for (categories, media_only, expected) in
        [(json!(["video", "audio"]), true, 3), (json!([]), false, 5)]
    {
        let (status, configured) = send(
            &local,
            "PUT",
            "/api/media/sources",
            None,
            Some(&workspace),
            Some(json!({
                "paths": [""],
                "mode": "manual",
                "mediaOnly": media_only,
                "recursive": true,
                "categories": categories
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            configured["scan"]["runId"].as_u64(),
            Some(last_run_id),
            "config save must not fabricate a scan run"
        );
        assert!(configured["scan"]["revision"].as_u64().unwrap() > last_revision);
        let (status, _) = send(
            &local,
            "POST",
            "/api/media/index",
            None,
            Some(&workspace),
            Some(json!({"action": "scan"})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let result = wait_for_scan(&local, None).await;
        assert_eq!(result["indexedFiles"], expected);
        let next_run_id = result["scan"]["runId"].as_u64().unwrap();
        assert!(next_run_id > last_run_id);
        last_run_id = next_run_id;
        last_revision = result["scan"]["revision"].as_u64().unwrap();
    }

    let (status, _) = send(
        &local,
        "POST",
        "/api/media/index",
        None,
        Some(&workspace),
        Some(json!({"action": "pause"})),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, paused) = send(&local, "GET", "/api/media/sources", None, None, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(paused["paused"], true);
    let (status, _) = send(
        &local,
        "POST",
        "/api/media/index",
        None,
        Some(&workspace),
        Some(json!({"action": "scan"})),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    let (status, _) = send(
        &local,
        "POST",
        "/api/media/index",
        None,
        Some(&workspace),
        Some(json!({"action": "resume"})),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let (status, bad_session) = send(
        &local,
        "POST",
        "/api/media/index",
        None,
        Some(&workspace),
        Some(json!({"action": "playing"})),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(bad_session["code"], "bad_request");
    let (status, playing) = send(
        &local,
        "POST",
        "/api/media/index",
        None,
        Some(&workspace),
        Some(json!({"action": "playing", "session": "page-1"})),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(playing["paused"], true);
    assert_eq!(playing["playbackPaused"], true);
    for action in ["clear", "compact"] {
        let (status, _) = send(
            &local,
            "POST",
            "/api/media/index",
            None,
            Some(&workspace),
            Some(json!({"action": action})),
        )
        .await;
        assert_eq!(status, StatusCode::CONFLICT, "{action}");
    }
    let (status, stopped) = send(
        &local,
        "POST",
        "/api/media/index",
        None,
        Some(&workspace),
        Some(json!({"action": "stopped", "session": "page-1"})),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(stopped["paused"], false);
    assert_eq!(stopped["playbackPaused"], false);

    sqlx::query(
        "INSERT INTO videos(extractor, source_id, title, webpage_url, metadata_json, first_seen_at, last_parsed_at) \
         VALUES('test', 'kept-metadata', 'Kept', 'https://example.invalid', '{}', 1, 1)",
    )
    .execute(service.pool())
    .await
    .unwrap();
    let (status, clear_before) = send(&local, "GET", "/api/media/sources", None, None, None).await;
    assert_eq!(status, StatusCode::OK);
    let before_bytes = clear_before["reclaimableBytes"].as_u64().unwrap();
    assert_eq!(clear_before["scan"]["runId"].as_u64(), Some(last_run_id));
    let before_clear_revision = clear_before["scan"]["revision"].as_u64().unwrap();
    let (status, cleared) = send(
        &local,
        "POST",
        "/api/media/index",
        None,
        Some(&workspace),
        Some(json!({"action": "clear"})),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(cleared["indexedFiles"], 0);
    assert_eq!(cleared["paused"], true);
    assert_eq!(cleared["watching"], false);
    assert_eq!(cleared["config"]["paths"], json!([""]));
    assert_eq!(cleared["scan"]["lastResult"], Value::Null);
    assert_eq!(cleared["scan"]["runId"].as_u64(), Some(last_run_id));
    assert!(cleared["scan"]["revision"].as_u64().unwrap() > before_clear_revision);
    last_revision = cleared["scan"]["revision"].as_u64().unwrap();
    assert!(root.join("video.mp4").exists());
    assert!(root.join("nested/extra.mp4").exists());
    let kept: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM videos WHERE source_id = 'kept-metadata'")
            .fetch_one(service.pool())
            .await
            .unwrap();
    assert_eq!(kept, 1);
    let (status, _) = send(
        &local,
        "POST",
        "/api/media/index",
        None,
        Some(&workspace),
        Some(json!({"action": "scan"})),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    let (status, compacted) = send(
        &local,
        "POST",
        "/api/media/index",
        None,
        Some(&workspace),
        Some(json!({"action": "compact"})),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(compacted["indexedFiles"], 0);
    assert!(compacted["reclaimableBytes"].as_u64().unwrap() <= before_bytes);
    assert_eq!(compacted["scan"]["lastResult"], Value::Null);
    assert_eq!(compacted["paused"], true);

    let (status, saved_after_clear) = send(
        &local,
        "PUT",
        "/api/media/sources",
        None,
        Some(&workspace),
        Some(json!({
            "paths": [""],
            "mode": "manual",
            "mediaOnly": false,
            "recursive": true,
            "categories": []
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(saved_after_clear["paused"], false);
    assert_eq!(saved_after_clear["dirty"], true);
    assert_eq!(
        saved_after_clear["scan"]["runId"].as_u64(),
        Some(last_run_id)
    );
    assert_eq!(
        saved_after_clear["scan"]["revision"].as_u64(),
        Some(last_revision)
    );
    let (status, _) = send(
        &local,
        "POST",
        "/api/media/index",
        None,
        Some(&workspace),
        Some(json!({"action": "scan"})),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let rescanned = wait_for_scan(&local, None).await;
    assert_eq!(rescanned["indexedFiles"], 5);
    assert_eq!(rescanned["paused"], false);

    for index in 0..64 {
        let (status, _) = send(
            &local,
            "POST",
            "/api/media/index",
            None,
            Some(&workspace),
            Some(json!({"action": "playing", "session": format!("page-{index}")})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
    }
    let (status, _) = send(
        &local,
        "POST",
        "/api/media/index",
        None,
        Some(&workspace),
        Some(json!({"action": "playing", "session": "overflow"})),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    drop(local);
    service.shutdown().await;
}
