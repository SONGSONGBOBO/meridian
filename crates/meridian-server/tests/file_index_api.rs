use axum::body::Body;
use axum::http::{Request, StatusCode};
use axum::Router;
use http_body_util::BodyExt;
use meridian_core::models::{
    AccessScope, CoverCacheStats, FileIndexCommand, FileIndexStatus, SearchResponse, ServerMeta,
    SettingsPatch, SharedRootInput,
};
use meridian_core::{AppService, CoreConfig};
use meridian_server::http::build_router;
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;
use tempfile::TempDir;
use tower::ServiceExt;

async fn new_service(temp: &TempDir) -> AppService {
    let mut config = CoreConfig::new(temp.path().join("share"), temp.path().join("data"));
    config.discover_tools = false;
    AppService::new(config).await.unwrap()
}

fn router(service: &AppService, scope: AccessScope) -> Router {
    build_router(
        service.clone(),
        None,
        None,
        Some(scope),
        ServerMeta {
            host: "127.0.0.1".into(),
            port: 0,
            lan_urls: vec![],
            token_required: false,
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
    body: Option<&Value>,
    workspace: Option<&str>,
) -> (StatusCode, Value) {
    let mut request = Request::builder().method(method).uri(uri);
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
    let value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    (status, value)
}

async fn send_raw(router: &Router, uri: &str) -> (StatusCode, Vec<u8>) {
    let response = router
        .clone()
        .oneshot(Request::builder().uri(uri).body(Body::empty()).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    (status, bytes.to_vec())
}

async fn search(router: &Router, pairs: &[(&str, &str)]) -> (StatusCode, Value) {
    let uri = format!("/api/files/search?{}", query(pairs));
    send(router, "GET", &uri, None, None).await
}

async fn search_ok(router: &Router, pairs: &[(&str, &str)]) -> Value {
    let (status, value) = search(router, pairs).await;
    assert_eq!(status, StatusCode::OK, "{value}");
    value
}

async fn build_index_with_kinds(
    router: &Router,
    workspace: &str,
    path: &str,
    kinds: &[&str],
) -> FileIndexStatus {
    let command = json!({
        "action": "build",
        "path": path,
        "kinds": kinds,
        "persistent": false,
        "watch": false,
        "confirmVolume": false,
    });
    let (status, body) = send(
        router,
        "POST",
        "/api/search/index",
        Some(&command),
        Some(workspace),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    for _ in 0..600 {
        let (status, body) = send(router, "GET", "/api/search/index", None, None).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let index: FileIndexStatus = serde_json::from_value(body).unwrap();
        if !index.running {
            assert!(
                index.error.is_none(),
                "index build failed: {:?}",
                index.error
            );
            assert!(
                index.ready,
                "index build did not publish an index: {index:?}"
            );
            return index;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("timed out waiting for index build");
}

async fn build_index(router: &Router, workspace: &str, path: &str) -> FileIndexStatus {
    build_index_with_kinds(router, workspace, path, &[]).await
}

async fn clear_index(router: &Router, workspace: &str) {
    let (status, body) = send(
        router,
        "POST",
        "/api/search/index",
        Some(&json!({"action": "clear"})),
        Some(workspace),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let index: FileIndexStatus = serde_json::from_value(body).unwrap();
    assert!(!index.ready);
}

fn make_deep_file(root: &Path, depth: usize, name: &str) -> String {
    let mut dir: PathBuf = root.to_path_buf();
    let mut relative = Vec::new();
    for level in 1..=depth {
        let part = format!("d{level}");
        relative.push(part.clone());
        dir.push(part);
    }
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join(name), b"deep").unwrap();
    relative.push(name.to_string());
    relative.join("/")
}

fn json_contains_path(value: &Value, path: &Path) -> bool {
    let raw = path.to_string_lossy().to_string();
    let mut variants = vec![raw.clone(), raw.replace('\\', "/")];
    if let Some(stripped) = raw.strip_prefix(r"\\?\UNC\") {
        variants.push(format!(r"\\{stripped}"));
        variants.push(stripped.replace('\\', "/"));
    } else if let Some(stripped) = raw.strip_prefix(r"\\?\") {
        variants.push(stripped.to_string());
        variants.push(stripped.replace('\\', "/"));
    }
    variants.retain(|candidate| candidate.len() >= 4);
    fn walk(value: &Value, variants: &[String]) -> bool {
        match value {
            Value::String(text) => variants.iter().any(|needle| text.contains(needle)),
            Value::Array(items) => items.iter().any(|item| walk(item, variants)),
            Value::Object(map) => map.values().any(|item| walk(item, variants)),
            _ => false,
        }
    }
    walk(value, &variants)
}

#[tokio::test]
async fn search_index_endpoints_are_local_only_and_workspace_protected() {
    let temp = TempDir::new().unwrap();
    let service = new_service(&temp).await;
    let workspace = service.workspace_id().to_string();
    let local = router(&service, AccessScope::Local);

    let command: FileIndexCommand =
        serde_json::from_value(json!({"action": "build", "confirmVolume": true})).unwrap();
    assert_eq!(command.action, "build");
    assert!(command.confirm_volume);
    assert!(!command.persistent);
    assert!(!command.watch);
    assert_eq!(command.path, "");
    assert!(command.kinds.is_empty());
    let with_kinds: FileIndexCommand =
        serde_json::from_value(json!({"action": "build", "kinds": ["video", "document"]})).unwrap();
    assert_eq!(with_kinds.kinds, vec!["video", "document"]);

    let sample = FileIndexStatus {
        ready: true,
        path: "Docs".into(),
        kinds: vec!["video".into()],
        persistent: true,
        running: false,
        paused: true,
        playback_paused: true,
        visited: 7,
        files: 3,
        directories: 2,
        memory_bytes: 11,
        disk_bytes: 13,
        built_at: Some(17),
        dirty: true,
        watching: true,
        watch_supported: true,
        skipped: 1,
        error: Some("sample".into()),
        everything_compiled: false,
        everything_available: false,
    };
    let sample_json = serde_json::to_value(&sample).unwrap();
    assert_eq!(sample_json["playbackPaused"], true);
    assert_eq!(sample_json["kinds"], json!(["video"]));
    assert_eq!(sample_json["memoryBytes"], 11);
    assert_eq!(sample_json["diskBytes"], 13);
    assert_eq!(sample_json["builtAt"], 17);
    assert_eq!(sample_json["watchSupported"], true);
    assert_eq!(sample_json["everythingCompiled"], false);
    assert_eq!(sample_json["everythingAvailable"], false);
    let round_trip: FileIndexStatus = serde_json::from_value(sample_json).unwrap();
    assert_eq!(round_trip.path, "Docs");
    assert_eq!(round_trip.kinds, vec!["video"]);

    let (status, body) = send(&local, "GET", "/api/search/index", None, None).await;
    assert_eq!(status, StatusCode::OK);
    let index: FileIndexStatus = serde_json::from_value(body.clone()).unwrap();
    assert!(!index.ready);
    assert!(!index.running);
    assert_eq!(index.path, "");
    assert!(index.kinds.is_empty());
    assert_eq!(index.files, 0);
    assert_eq!(index.directories, 0);
    assert_eq!(index.memory_bytes, 0);
    assert_eq!(index.disk_bytes, 0);
    assert!(index.built_at.is_none());
    assert!(index.error.is_none());
    assert!(body.get("playbackPaused").is_some());
    assert!(body["kinds"].is_array());
    assert!(body.get("everythingCompiled").is_some());
    assert!(body.get("everythingAvailable").is_some());
    if !cfg!(all(feature = "everything", windows)) {
        assert_eq!(body["everythingCompiled"], false);
        assert_eq!(body["everythingAvailable"], false);
    }

    let pause = json!({"action": "pause"});
    let (status, _) = send(&local, "POST", "/api/search/index", Some(&pause), None).await;
    assert_eq!(status, StatusCode::CONFLICT);
    let (status, _) = send(
        &local,
        "POST",
        "/api/search/index",
        Some(&pause),
        Some("stale-workspace"),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    let (status, body) = send(
        &local,
        "POST",
        "/api/search/index",
        Some(&pause),
        Some(&workspace),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["paused"], true);
    let (status, body) = send(
        &local,
        "POST",
        "/api/search/index",
        Some(&json!({"action": "resume"})),
        Some(&workspace),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["paused"], false);
    let (status, _) = send(
        &local,
        "POST",
        "/api/search/index",
        Some(&json!({"action": "unknown"})),
        Some(&workspace),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    let remote = router(&service, AccessScope::Remote);
    let protected = [
        service.root().to_path_buf(),
        temp.path().join("data"),
        temp.path().to_path_buf(),
    ];
    let (status, body) = send(&remote, "GET", "/api/search/index", None, None).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    for path in &protected {
        assert!(!json_contains_path(&body, path), "{body}");
    }
    let (status, body) = send(
        &remote,
        "POST",
        "/api/search/index",
        Some(&json!({"action": "clear"})),
        Some(&workspace),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    for path in &protected {
        assert!(!json_contains_path(&body, path), "{body}");
    }
    service.shutdown().await;
}

#[tokio::test]
async fn directory_search_preserves_default_contract_filters_kind_and_truncates_depth_limit() {
    let temp = TempDir::new().unwrap();
    let service = new_service(&temp).await;
    let root = service.root().to_path_buf();
    fs::create_dir_all(root.join("docs")).unwrap();
    fs::create_dir_all(root.join("videos")).unwrap();
    fs::create_dir_all(root.join("pics")).unwrap();
    fs::write(root.join("docs/notes.md"), b"notes").unwrap();
    fs::write(root.join("docs/report.txt"), b"report").unwrap();
    fs::write(root.join("videos/clip.mp4"), b"video").unwrap();
    fs::write(root.join("videos/empty.mp4"), b"").unwrap();
    fs::write(root.join("videos/song.mp3"), b"audio").unwrap();
    fs::write(root.join("pics/photo.jpg"), b"image").unwrap();
    fs::write(root.join("global_hit.txt"), b"global").unwrap();
    fs::write(root.join("limit_a.txt"), b"a").unwrap();
    fs::write(root.join("limit_b.txt"), b"b").unwrap();
    let directory = router(&service, AccessScope::Local);

    let default = search_ok(&directory, &[("path", ""), ("q", "NOTES")]).await;
    let parsed: SearchResponse = serde_json::from_value(default.clone()).unwrap();
    assert_eq!(parsed.engine, "directory");
    assert_eq!(parsed.path, "");
    assert_eq!(parsed.total, 1);
    assert_eq!(parsed.items[0].path, "docs/notes.md");
    assert!(!parsed.truncated);
    assert!(parsed.notice.is_none());

    let empty = search(&directory, &[("path", ""), ("q", "  ")]).await;
    assert_eq!(empty.0, StatusCode::BAD_REQUEST);
    assert_eq!(empty.1["code"], "bad_request");
    assert!(empty.1["message"].as_str().unwrap().contains("请输入"));
    let missing = send(&directory, "GET", "/api/files/search?path=", None, None).await;
    assert_eq!(missing.0, StatusCode::BAD_REQUEST);
    assert_eq!(missing.1["code"], "bad_request");
    assert!(missing.1["message"].as_str().unwrap().contains('q'));

    for (q, kind, expected) in [
        ("clip", "video", vec!["videos/clip.mp4"]),
        ("empty", "video", vec![]),
        ("photo", "video", vec![]),
        ("photo", "image", vec!["pics/photo.jpg"]),
        ("song", "audio", vec!["videos/song.mp3"]),
        ("videos", "folder", vec!["videos"]),
        ("empty", "file", vec!["videos/empty.mp4"]),
        ("notes", "folder", vec![]),
    ] {
        let result = search_ok(&directory, &[("path", ""), ("q", q), ("kind", kind)]).await;
        assert_eq!(result["engine"], "directory", "{q}/{kind}: {result}");
        let paths: Vec<&str> = result["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| item["path"].as_str().unwrap())
            .collect();
        assert_eq!(paths, expected, "{q}/{kind}: {result}");
    }

    let explicit_empty_video = search_ok(
        &directory,
        &[
            ("path", ""),
            ("q", "empty"),
            ("kind", "video"),
            ("engine", "directory"),
        ],
    )
    .await;
    assert_eq!(explicit_empty_video["items"].as_array().unwrap().len(), 0);

    let global_directory = search_ok(
        &directory,
        &[
            ("global", "true"),
            ("engine", "directory"),
            ("q", "global_hit"),
        ],
    )
    .await;
    assert_eq!(global_directory["engine"], "directory");
    assert_eq!(global_directory["path"], "");
    assert_eq!(global_directory["items"][0]["path"], "global_hit.txt");
    let global_directory_video = search_ok(
        &directory,
        &[
            ("global", "true"),
            ("engine", "directory"),
            ("q", "empty"),
            ("kind", "video"),
        ],
    )
    .await;
    assert_eq!(global_directory_video["items"].as_array().unwrap().len(), 0);
    let global_auto = search_ok(&directory, &[("global", "true"), ("q", "global_hit")]).await;
    assert_eq!(global_auto["engine"], "directory");
    assert_eq!(global_auto["path"], "");
    assert_eq!(global_auto["items"][0]["path"], "global_hit.txt");
    let global_auto_video = search_ok(
        &directory,
        &[("global", "true"), ("q", "empty"), ("kind", "video")],
    )
    .await;
    assert_eq!(global_auto_video["engine"], "directory");
    assert_eq!(global_auto_video["items"].as_array().unwrap().len(), 0);
    let global_empty = search(&directory, &[("global", "true"), ("q", "")]).await;
    assert_eq!(global_empty.0, StatusCode::BAD_REQUEST);

    let clamped = search_ok(&directory, &[("path", ""), ("q", "limit_"), ("limit", "0")]).await;
    assert_eq!(clamped["total"], 1);
    assert_eq!(clamped["truncated"], true);
    assert_eq!(clamped["items"].as_array().unwrap().len(), 1);

    let deep_path = make_deep_file(&root, 11, "deep_target.txt");
    let deep = search_ok(&directory, &[("path", ""), ("q", "deep_target")]).await;
    assert_eq!(deep["engine"], "directory");
    assert_eq!(deep["items"].as_array().unwrap().len(), 0);
    assert_eq!(deep["truncated"], true);
    let explicit_deep = search_ok(
        &directory,
        &[("path", ""), ("q", "deep_target"), ("engine", "directory")],
    )
    .await;
    assert_eq!(explicit_deep["engine"], "directory");
    assert_eq!(explicit_deep["items"].as_array().unwrap().len(), 0);
    assert_eq!(explicit_deep["truncated"], true);
    let shallow_with_deep_tree = search_ok(&directory, &[("path", ""), ("q", "NOTES")]).await;
    assert_eq!(shallow_with_deep_tree["items"][0]["path"], "docs/notes.md");
    assert_eq!(shallow_with_deep_tree["truncated"], true);

    let bad_engine = search(&directory, &[("q", "notes"), ("engine", "bogus")]).await;
    assert_eq!(bad_engine.0, StatusCode::BAD_REQUEST);
    let bad_kind = search(&directory, &[("q", "notes"), ("kind", "text")]).await;
    assert_eq!(bad_kind.0, StatusCode::BAD_REQUEST);
    assert!(root.join(deep_path).is_file());
    service.shutdown().await;
}

#[tokio::test]
async fn index_search_finds_deep_files_and_scopes_kind_and_empty_video_browse() {
    let temp = TempDir::new().unwrap();
    let service = new_service(&temp).await;
    let workspace = service.workspace_id().to_string();
    let root = service.root().to_path_buf();
    fs::create_dir_all(root.join("videos")).unwrap();
    fs::create_dir_all(root.join("pics")).unwrap();
    fs::create_dir_all(root.join("docs")).unwrap();
    fs::write(root.join("videos/clip_a.mp4"), b"video").unwrap();
    fs::write(root.join("videos/clip_b.mp4"), b"video").unwrap();
    fs::write(root.join("videos/empty.mp4"), b"").unwrap();
    fs::write(root.join("videos/song.mp3"), b"audio").unwrap();
    fs::write(root.join("pics/photo.jpg"), b"image").unwrap();
    fs::write(root.join("docs/report.txt"), b"report").unwrap();
    fs::write(root.join("global_hit.txt"), b"global").unwrap();
    let deep_path = make_deep_file(&root, 11, "deep_target.txt");
    fs::create_dir_all(root.join(".git")).unwrap();
    fs::write(root.join(".git/config"), b"config").unwrap();
    fs::create_dir_all(root.join("node_modules/pkg")).unwrap();
    fs::write(root.join("node_modules/pkg/index.js"), b"index").unwrap();
    fs::create_dir_all(root.join(".meridian-uploads")).unwrap();
    fs::write(root.join(".meridian-uploads/secret.txt"), b"secret").unwrap();

    let local = router(&service, AccessScope::Local);
    let index = build_index(&local, &workspace, "").await;
    assert_eq!(index.path, "");
    assert!(index.files >= 8, "{index:?}");
    assert!(index.directories >= 4, "{index:?}");
    assert!(index.memory_bytes > 0);
    assert_eq!(index.disk_bytes, 0);
    assert!(index.built_at.is_some());
    assert!(!index.persistent);

    let deep = search_ok(&local, &[("q", "deep_target"), ("engine", "index")]).await;
    assert_eq!(deep["engine"], "index");
    assert_eq!(deep["items"].as_array().unwrap().len(), 1);
    assert_eq!(deep["items"][0]["path"], deep_path);
    assert_eq!(deep["truncated"], false);
    let deep_auto = search_ok(&local, &[("q", "deep_target")]).await;
    assert_eq!(deep_auto["engine"], "index");
    assert_eq!(deep_auto["items"][0]["path"], deep_path);

    let scoped_miss = search_ok(
        &local,
        &[("path", "docs"), ("q", "deep_target"), ("engine", "index")],
    )
    .await;
    assert_eq!(scoped_miss["engine"], "index");
    assert_eq!(scoped_miss["items"].as_array().unwrap().len(), 0);
    let scoped_hit = search_ok(
        &local,
        &[("path", "docs"), ("q", "report"), ("engine", "index")],
    )
    .await;
    assert_eq!(scoped_hit["engine"], "index");
    assert_eq!(scoped_hit["items"][0]["path"], "docs/report.txt");
    let scoped_auto = search_ok(&local, &[("path", "docs"), ("q", "report")]).await;
    assert_eq!(scoped_auto["engine"], "index");
    assert_eq!(scoped_auto["items"][0]["path"], "docs/report.txt");

    for (q, kind, expected) in [
        (
            "clip",
            "video",
            vec!["videos/clip_a.mp4", "videos/clip_b.mp4"],
        ),
        ("empty", "video", vec![]),
        ("empty", "file", vec!["videos/empty.mp4"]),
        ("song", "video", vec![]),
        ("song", "audio", vec!["videos/song.mp3"]),
        ("photo", "image", vec!["pics/photo.jpg"]),
        ("videos", "folder", vec!["videos"]),
        ("notes", "folder", vec![]),
    ] {
        let result = search_ok(&local, &[("q", q), ("kind", kind), ("engine", "index")]).await;
        assert_eq!(result["engine"], "index", "{q}/{kind}: {result}");
        let paths: Vec<&str> = result["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| item["path"].as_str().unwrap())
            .collect();
        assert_eq!(paths, expected, "{q}/{kind}: {result}");
    }

    let video_first = search_ok(
        &local,
        &[
            ("global", "true"),
            ("engine", "index"),
            ("kind", "video"),
            ("q", ""),
            ("limit", "1"),
        ],
    )
    .await;
    assert_eq!(video_first["engine"], "index");
    assert_eq!(video_first["path"], "");
    assert_eq!(video_first["items"].as_array().unwrap().len(), 1);
    assert_eq!(video_first["items"][0]["kind"], "video");
    assert!(video_first["items"][0]["size"].as_u64().unwrap() > 0);
    assert_eq!(video_first["truncated"], true);
    let video_all = search_ok(
        &local,
        &[
            ("global", "true"),
            ("engine", "index"),
            ("kind", "video"),
            ("q", ""),
        ],
    )
    .await;
    let video_paths: Vec<&str> = video_all["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["path"].as_str().unwrap())
        .collect();
    assert_eq!(video_paths, vec!["videos/clip_a.mp4", "videos/clip_b.mp4"]);
    assert_eq!(video_all["truncated"], false);
    let auto_empty_video =
        search(&local, &[("global", "true"), ("kind", "video"), ("q", "")]).await;
    assert_eq!(auto_empty_video.0, StatusCode::BAD_REQUEST);
    let scoped_empty_video =
        search(&local, &[("engine", "index"), ("kind", "video"), ("q", "")]).await;
    assert_eq!(scoped_empty_video.0, StatusCode::BAD_REQUEST);
    let global_with_path = search_ok(
        &local,
        &[
            ("global", "true"),
            ("engine", "index"),
            ("path", "docs"),
            ("q", "deep_target"),
        ],
    )
    .await;
    assert_eq!(global_with_path["items"][0]["path"], deep_path);
    let global_auto = search_ok(&local, &[("global", "true"), ("q", "deep_target")]).await;
    assert_eq!(global_auto["engine"], "index");

    for (q, absent) in [
        ("config", ".git"),
        ("index.js", "node_modules"),
        ("secret", ".meridian-uploads"),
    ] {
        let result = search_ok(&local, &[("global", "true"), ("q", q), ("engine", "index")]).await;
        assert_eq!(
            result["items"].as_array().unwrap().len(),
            0,
            "{q}: {result}"
        );
        assert!(!result.to_string().contains(absent));
    }

    clear_index(&local, &workspace).await;
    let no_index = search_ok(&local, &[("q", "deep_target"), ("engine", "index")]).await;
    assert_eq!(no_index["engine"], "none");
    assert_eq!(no_index["items"].as_array().unwrap().len(), 0);
    assert!(no_index["notice"].as_str().is_some());
    let post_clear_auto = search_ok(&local, &[("global", "true"), ("q", "global_hit")]).await;
    assert_eq!(post_clear_auto["engine"], "directory");
    assert_eq!(post_clear_auto["items"][0]["path"], "global_hit.txt");
    let post_clear_deep = search_ok(&local, &[("q", "deep_target")]).await;
    assert_eq!(post_clear_deep["engine"], "directory");
    assert_eq!(post_clear_deep["items"].as_array().unwrap().len(), 0);
    assert_eq!(post_clear_deep["truncated"], true);
    assert!(root.join(&deep_path).is_file());
    assert!(root.join("docs/report.txt").is_file());

    let scoped_index = build_index(&local, &workspace, "docs").await;
    assert_eq!(scoped_index.path, "docs");
    let covered = search_ok(&local, &[("path", "docs"), ("q", "report")]).await;
    assert_eq!(covered["engine"], "index");
    let outside = search_ok(&local, &[("path", ""), ("q", "report")]).await;
    assert_eq!(outside["engine"], "directory");
    assert_eq!(outside["items"][0]["path"], "docs/report.txt");
    let explicit_outside = search_ok(
        &local,
        &[("path", ""), ("q", "report"), ("engine", "index")],
    )
    .await;
    assert_eq!(explicit_outside["engine"], "none");
    assert!(explicit_outside["notice"].as_str().is_some());
    let global_scoped_index = search_ok(
        &local,
        &[("global", "true"), ("engine", "index"), ("q", "report")],
    )
    .await;
    assert_eq!(global_scoped_index["engine"], "index");
    assert_eq!(global_scoped_index["items"][0]["path"], "docs/report.txt");
    clear_index(&local, &workspace).await;
    service.shutdown().await;
}

#[tokio::test]
async fn index_revalidates_extra_roots_and_excludes_data_dir_candidates() {
    let temp = TempDir::new().unwrap();
    let base = temp.path().join("base");
    let share = base.join("share");
    let data = base.join("data");
    let extra = base.join("extra");
    let outside = base.join("outside");
    fs::create_dir_all(&share).unwrap();
    fs::create_dir_all(&data).unwrap();
    fs::create_dir_all(&extra).unwrap();
    fs::create_dir_all(&outside).unwrap();
    fs::write(share.join("public_hit.txt"), b"public").unwrap();
    fs::write(extra.join("extra_hit.txt"), b"extra").unwrap();
    fs::write(data.join("secret_marker.txt"), b"secret").unwrap();
    fs::write(outside.join("outside_hit.txt"), b"outside").unwrap();
    let mut config = CoreConfig::new(&share, &data);
    config.discover_tools = false;
    let service = AppService::new(config).await.unwrap();
    let workspace = service.workspace_id().to_string();
    service
        .update_settings(SettingsPatch {
            remote_roots: Some(vec![SharedRootInput {
                id: Some("extra".into()),
                name: Some("Extra".into()),
                path: extra.to_string_lossy().into_owned(),
            }]),
            ..Default::default()
        })
        .await
        .unwrap();
    let local = router(&service, AccessScope::Local);

    let extra_index = build_index(&local, &workspace, "@root/extra").await;
    assert_eq!(extra_index.path, "@root/extra");
    let extra_results = search_ok(
        &local,
        &[
            ("path", "@root/extra"),
            ("q", "extra_hit"),
            ("engine", "index"),
        ],
    )
    .await;
    assert_eq!(extra_results["engine"], "index");
    assert_eq!(
        extra_results["items"][0]["path"],
        "@root/extra/extra_hit.txt"
    );
    assert!(!json_contains_path(&extra_results, &extra));
    let extra_auto = search_ok(&local, &[("path", "@root/extra"), ("q", "extra_hit")]).await;
    assert_eq!(extra_auto["engine"], "index");
    assert_eq!(extra_auto["items"][0]["path"], "@root/extra/extra_hit.txt");

    service
        .update_settings(SettingsPatch {
            remote_roots: Some(vec![]),
            ..Default::default()
        })
        .await
        .unwrap();
    let revoked = search_ok(
        &local,
        &[("global", "true"), ("engine", "index"), ("q", "extra_hit")],
    )
    .await;
    assert_eq!(revoked["engine"], "none");
    assert_eq!(revoked["items"].as_array().unwrap().len(), 0);
    assert!(revoked["notice"].as_str().is_some());
    assert!(!json_contains_path(&revoked, &extra));
    assert!(!revoked.to_string().contains("@root/extra"));
    let revoked_path = search(
        &local,
        &[
            ("path", "@root/extra"),
            ("engine", "index"),
            ("q", "extra_hit"),
        ],
    )
    .await;
    assert_eq!(revoked_path.0, StatusCode::NOT_FOUND);
    assert!(!json_contains_path(&revoked_path.1, &extra));
    let revoked_auto = search_ok(&local, &[("global", "true"), ("q", "extra_hit")]).await;
    assert_eq!(revoked_auto["engine"], "directory");
    assert_eq!(revoked_auto["items"].as_array().unwrap().len(), 0);
    assert!(!json_contains_path(&revoked_auto, &extra));

    let base_index = build_index(&local, &workspace, &base.to_string_lossy()).await;
    assert!(!base_index.path.is_empty());
    let secret = search_ok(
        &local,
        &[
            ("global", "true"),
            ("engine", "index"),
            ("q", "secret_marker"),
        ],
    )
    .await;
    assert_eq!(secret["engine"], "index");
    assert_eq!(secret["items"].as_array().unwrap().len(), 0);
    assert!(!json_contains_path(&secret, &data));

    let public = search_ok(
        &local,
        &[("global", "true"), ("engine", "index"), ("q", "public_hit")],
    )
    .await;
    assert_eq!(public["items"][0]["path"], "public_hit.txt");
    let (status, bytes) = send_raw(
        &local,
        &format!("/api/files/raw?{}", query(&[("path", "public_hit.txt")])),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(bytes, b"public");

    let outside_result = search_ok(
        &local,
        &[
            ("global", "true"),
            ("engine", "index"),
            ("q", "outside_hit"),
        ],
    )
    .await;
    let outside_path = outside_result["items"][0]["path"].as_str().unwrap();
    let (status, bytes) = send_raw(
        &local,
        &format!("/api/files/raw?{}", query(&[("path", outside_path)])),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(bytes, b"outside");
    clear_index(&local, &workspace).await;
    assert!(share.join("public_hit.txt").is_file());
    service.shutdown().await;
}

#[tokio::test]
async fn remote_search_never_uses_private_index_or_leaks_local_paths() {
    let temp = TempDir::new().unwrap();
    let base = temp.path().join("base");
    let share = base.join("share");
    let data = base.join("data");
    let outside = base.join("outside");
    fs::create_dir_all(&share).unwrap();
    fs::create_dir_all(&data).unwrap();
    fs::create_dir_all(&outside).unwrap();
    fs::write(share.join("public_hit.txt"), b"public").unwrap();
    fs::write(data.join("secret_marker.txt"), b"secret").unwrap();
    fs::write(outside.join("outside_hit.txt"), b"outside").unwrap();
    let mut config = CoreConfig::new(&share, &data);
    config.discover_tools = false;
    let service = AppService::new(config).await.unwrap();
    let workspace = service.workspace_id().to_string();
    let local = router(&service, AccessScope::Local);
    build_index(&local, &workspace, &base.to_string_lossy()).await;
    let local_outside = search_ok(
        &local,
        &[
            ("global", "true"),
            ("engine", "index"),
            ("q", "outside_hit"),
        ],
    )
    .await;
    assert_eq!(local_outside["items"].as_array().unwrap().len(), 1);

    let remote = router(&service, AccessScope::Remote);
    let protected = [base.clone(), share.clone(), data.clone(), outside.clone()];
    let remote_auto = search_ok(&remote, &[("q", "outside_hit")]).await;
    assert_eq!(remote_auto["engine"], "directory");
    assert_eq!(remote_auto["path"], "");
    assert_eq!(remote_auto["items"].as_array().unwrap().len(), 0);
    assert_eq!(remote_auto["truncated"], false);
    for path in &protected {
        assert!(!json_contains_path(&remote_auto, path), "{remote_auto}");
    }
    let remote_secret = search_ok(&remote, &[("q", "secret_marker")]).await;
    assert_eq!(remote_secret["engine"], "directory");
    assert_eq!(remote_secret["items"].as_array().unwrap().len(), 0);
    assert!(!json_contains_path(&remote_secret, &data));
    let remote_public = search_ok(&remote, &[("q", "public_hit")]).await;
    assert_eq!(remote_public["engine"], "directory");
    assert_eq!(remote_public["items"][0]["path"], "public_hit.txt");

    for uri in [
        "/api/files/search?engine=index&q=outside_hit",
        "/api/files/search?engine=everything&q=outside_hit",
        "/api/files/search?global=true&q=outside_hit",
        "/api/files/search?global=true&engine=directory&q=outside_hit",
        "/api/search/index",
    ] {
        let (status, body) = send(&remote, "GET", uri, None, None).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{uri}: {body}");
        for path in &protected {
            assert!(!json_contains_path(&body, path), "{uri}: {body}");
        }
    }
    let remote_abs = send(
        &remote,
        "GET",
        &format!(
            "/api/files/search?{}",
            query(&[
                ("path", outside.to_string_lossy().as_ref()),
                ("q", "outside_hit"),
            ])
        ),
        None,
        None,
    )
    .await;
    assert_eq!(remote_abs.0, StatusCode::FORBIDDEN);
    for path in &protected {
        assert!(!json_contains_path(&remote_abs.1, path), "{}", remote_abs.1);
    }
    let (status, body) = send(
        &remote,
        "POST",
        "/api/search/index",
        Some(&json!({"action": "clear"})),
        Some(&workspace),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    for path in &protected {
        assert!(!json_contains_path(&body, path), "{body}");
    }
    let still_active = search_ok(
        &local,
        &[
            ("global", "true"),
            ("engine", "index"),
            ("q", "outside_hit"),
        ],
    )
    .await;
    assert_eq!(still_active["items"].as_array().unwrap().len(), 1);
    clear_index(&local, &workspace).await;
    service.shutdown().await;
}

#[tokio::test]
async fn index_build_kinds_filters_contents_and_rejects_unknown() {
    let temp = TempDir::new().unwrap();
    let service = new_service(&temp).await;
    let workspace = service.workspace_id().to_string();
    let root = service.root().to_path_buf();
    fs::create_dir_all(root.join("videos")).unwrap();
    fs::create_dir_all(root.join("docs")).unwrap();
    fs::create_dir_all(root.join("pics")).unwrap();
    fs::write(root.join("videos/clip.mp4"), b"video").unwrap();
    fs::write(root.join("docs/report.pdf"), b"pdf").unwrap();
    fs::write(root.join("pics/photo.jpg"), b"image").unwrap();
    let local = router(&service, AccessScope::Local);

    let unknown = json!({
        "action": "build",
        "path": "",
        "kinds": ["bogus"],
        "persistent": false,
        "watch": false,
        "confirmVolume": false,
    });
    let (status, body) = send(
        &local,
        "POST",
        "/api/search/index",
        Some(&unknown),
        Some(&workspace),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(body["code"], "bad_request");

    let index = build_index_with_kinds(&local, &workspace, "", &["video", "document"]).await;
    assert_eq!(index.kinds, vec!["video", "document"]);
    assert_eq!(index.files, 2, "{index:?}");
    assert_eq!(index.path, "");

    let clip = search_ok(&local, &[("q", "clip"), ("engine", "index")]).await;
    assert_eq!(clip["items"][0]["path"], "videos/clip.mp4");
    let report = search_ok(
        &local,
        &[("global", "true"), ("q", "report"), ("engine", "index")],
    )
    .await;
    assert_eq!(report["items"][0]["path"], "docs/report.pdf");
    let photo = search_ok(
        &local,
        &[("global", "true"), ("q", "photo"), ("engine", "index")],
    )
    .await;
    assert_eq!(photo["items"].as_array().unwrap().len(), 0);
    assert!(
        photo["notice"]
            .as_str()
            .is_some_and(|notice| notice.contains("当前索引仅收录视频、文档")),
        "{photo}"
    );
    let folder = search_ok(
        &local,
        &[("q", "videos"), ("kind", "folder"), ("engine", "index")],
    )
    .await;
    let folder_paths: Vec<&str> = folder["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["path"].as_str().unwrap())
        .collect();
    assert!(folder_paths.contains(&"videos"), "{folder}");
    clear_index(&local, &workspace).await;
    service.shutdown().await;
}

#[tokio::test]
async fn cover_cache_stats_counts_first_level_matching_files_only() {
    let temp = TempDir::new().unwrap();
    let service = new_service(&temp).await;
    let workspace = service.workspace_id().to_string();
    let data_dir = temp.path().join("data");
    let cache_dir = data_dir.join("thumb-cache");
    let local = router(&service, AccessScope::Local);
    let remote = router(&service, AccessScope::Remote);

    let (status, body) = send(&local, "GET", "/api/search/index/cover-cache", None, None).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let empty: CoverCacheStats = serde_json::from_value(body.clone()).unwrap();
    assert_eq!(empty, CoverCacheStats { bytes: 0, files: 0 });
    assert_eq!(body["bytes"], 0);
    assert_eq!(body["files"], 0);
    assert!(!cache_dir.exists());

    fs::create_dir_all(cache_dir.join("nested")).unwrap();
    fs::create_dir_all(cache_dir.join("file-dir.jpg")).unwrap();
    fs::write(cache_dir.join("file-a.jpg"), b"12345").unwrap();
    fs::write(cache_dir.join("media-b.img"), b"1234567").unwrap();
    fs::write(cache_dir.join("other.jpg"), vec![0u8; 100]).unwrap();
    fs::write(cache_dir.join("file-c.png"), vec![0u8; 50]).unwrap();
    fs::write(cache_dir.join("nested/file-nested.jpg"), vec![0u8; 20]).unwrap();

    let (status, body) = send(&local, "GET", "/api/search/index/cover-cache", None, None).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let stats: CoverCacheStats = serde_json::from_value(body.clone()).unwrap();
    assert_eq!(
        stats,
        CoverCacheStats {
            bytes: 12,
            files: 2
        }
    );
    assert_eq!(body["bytes"], 12);
    assert_eq!(body["files"], 2);

    clear_index(&local, &workspace).await;
    let (status, body) = send(&local, "GET", "/api/search/index/cover-cache", None, None).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["bytes"], 12);
    assert_eq!(body["files"], 2);

    let (status, body) = send(&remote, "GET", "/api/search/index/cover-cache", None, None).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert!(!json_contains_path(&body, &cache_dir));
    assert!(!json_contains_path(&body, &data_dir));

    let outside = temp.path().join("outside-cache");
    fs::create_dir_all(&outside).unwrap();
    fs::write(outside.join("file-outside.jpg"), vec![0u8; 10]).unwrap();
    let moved = temp.path().join("thumb-cache-real");
    fs::rename(&cache_dir, &moved).unwrap();
    #[cfg(windows)]
    let linked = std::os::windows::fs::symlink_dir(&outside, &cache_dir).is_ok();
    #[cfg(unix)]
    let linked = std::os::unix::fs::symlink(&outside, &cache_dir).is_ok();
    #[cfg(not(any(windows, unix)))]
    let linked = false;
    if linked {
        let (status, body) = send(&local, "GET", "/api/search/index/cover-cache", None, None).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["bytes"], 0);
        assert_eq!(body["files"], 0);
        #[cfg(windows)]
        let _ = std::fs::remove_dir(&cache_dir);
        #[cfg(unix)]
        let _ = std::fs::remove_file(&cache_dir);
    }
    service.shutdown().await;
}
