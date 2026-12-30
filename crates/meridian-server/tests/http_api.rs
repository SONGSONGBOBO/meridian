use meridian_core::models::{AccessScope, SettingsPatch, SharedRootInput};
use meridian_core::{AppService, CoreConfig};
use meridian_server::{spawn_server, ServerOptions};
use reqwest::header::{
    ACCEPT_ENCODING, AUTHORIZATION, CONTENT_DISPOSITION, CONTENT_ENCODING, CONTENT_RANGE,
    CONTENT_TYPE, RANGE,
};
use reqwest::{Client, StatusCode};
use serde_json::{json, Value};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::Duration;
use tempfile::TempDir;
use tokio::time::sleep;

struct TestServer {
    _temp: TempDir,
    root: PathBuf,
    base: String,
    token: Option<String>,
    client: Client,
    service: AppService,
}

fn workspace_headers(id: &str) -> reqwest::header::HeaderMap {
    let mut headers = reqwest::header::HeaderMap::new();
    headers.insert("x-meridian-workspace", id.parse().unwrap());
    headers
}

fn fake_bin() -> PathBuf {
    if let Ok(value) = std::env::var("MERIDIAN_FAKE_YTDLP") {
        return PathBuf::from(value);
    }
    let name = format!("meridian-fake-ytdlp{}", std::env::consts::EXE_SUFFIX);
    // Cargo places integration tests in <profile>/deps or in
    // <profile>/build/<crate>/<hash>/out. The helper belongs to a sibling
    // crate, so CARGO_BIN_EXE_* isn't exported here. Respect custom target dirs.
    let exe = std::env::current_exe().expect("locate HTTP test executable");
    let profile = exe
        .ancestors()
        .skip(1)
        .find(|dir| {
            matches!(
                dir.file_name().and_then(|s| s.to_str()),
                Some("deps" | "build")
            )
        })
        .and_then(Path::parent)
        .expect("locate Cargo test profile");
    let bin = profile.join(name);
    assert!(
        bin.is_file(),
        "missing {}. Build meridian-core --bin meridian-fake-ytdlp or set MERIDIAN_FAKE_YTDLP",
        bin.display()
    );
    bin
}

async fn start_server(token: Option<&str>, download_delay_ms: u64) -> TestServer {
    start_server_with_access(token, download_delay_ms, None).await
}

async fn start_server_with_access(
    token: Option<&str>,
    download_delay_ms: u64,
    access_mode: Option<AccessScope>,
) -> TestServer {
    let temp = TempDir::new().unwrap();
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
    let service = AppService::new(config).await.unwrap();
    service.start_background().await.unwrap();
    let handle = spawn_server(
        service.clone(),
        ServerOptions {
            host: "127.0.0.1".to_string(),
            port: 0,
            token: token.map(str::to_string),
            share_devices: None,
            access_mode,
            cors_origins: vec!["http://localhost:1420".to_string()],
        },
    )
    .await
    .unwrap();
    TestServer {
        _temp: temp,
        root,
        base: handle.base_url.clone(),
        token: token.map(str::to_string),
        client: Client::builder()
            .default_headers(workspace_headers(service.workspace_id()))
            .timeout(Duration::from_secs(10))
            .build()
            .unwrap(),
        service,
    }
}

fn url_with(base: &str, path: &str, params: &[(&str, &str)]) -> String {
    let mut url = reqwest::Url::parse(&format!("{base}{path}")).unwrap();
    if !params.is_empty() {
        let mut pairs = url.query_pairs_mut();
        for (key, value) in params {
            pairs.append_pair(key, value);
        }
    }
    url.to_string()
}

impl TestServer {
    fn with_auth(&self, builder: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
        match &self.token {
            Some(token) => builder.bearer_auth(token),
            None => builder,
        }
    }

    async fn wait_parse(&self, id: &str, status: &str) -> Value {
        for _ in 0..400 {
            let response = self
                .with_auth(self.client.get(format!("{}/api/parse-items", self.base)))
                .send()
                .await
                .unwrap()
                .json::<Value>()
                .await
                .unwrap();
            if let Some(item) = response["items"]
                .as_array()
                .unwrap()
                .iter()
                .find(|i| i["id"] == id)
            {
                if item["status"] == status {
                    return item.clone();
                }
            }
            sleep(Duration::from_millis(25)).await;
        }
        panic!("parse item {id} never reached {status}");
    }

    async fn wait_history(&self, job_id: &str) -> Value {
        for _ in 0..400 {
            let history = self
                .with_auth(
                    self.client
                        .get(format!("{}/api/history/downloads", self.base)),
                )
                .send()
                .await
                .unwrap()
                .json::<Value>()
                .await
                .unwrap();
            if let Some(item) = history["items"]
                .as_array()
                .unwrap()
                .iter()
                .find(|i| i["id"] == job_id)
            {
                return item.clone();
            }
            sleep(Duration::from_millis(25)).await;
        }
        panic!("download {job_id} never appeared in history");
    }
}

#[tokio::test]
async fn token_auth_cors_and_embedded_spa_work() {
    let server = start_server(Some("s3cret-token"), 20).await;
    let client = &server.client;

    // Health is the only unauthenticated API endpoint.
    let health = client
        .get(format!("{}/api/health", server.base))
        .send()
        .await
        .unwrap();
    assert_eq!(health.status(), StatusCode::OK);
    assert_eq!(health.json::<Value>().await.unwrap()["status"], "ok");

    for path in [
        "/api/system",
        "/api/system/dirs",
        "/api/files",
        "/api/downloads",
        "/api/overview",
    ] {
        let response = client
            .get(format!("{}{}", server.base, path))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED, "{path}");
        let body = response.json::<Value>().await.unwrap();
        assert_eq!(body["code"], "unauthorized");
    }
    let wrong = client
        .get(format!("{}/api/system", server.base))
        .bearer_auth("wrong")
        .send()
        .await
        .unwrap();
    assert_eq!(wrong.status(), StatusCode::UNAUTHORIZED);

    let ok_header = client
        .get(format!("{}/api/system", server.base))
        .header(AUTHORIZATION, "Bearer s3cret-token")
        .send()
        .await
        .unwrap();
    assert_eq!(ok_header.status(), StatusCode::OK);
    let system: Value = ok_header.json().await.unwrap();
    assert_eq!(system["server"]["tokenRequired"], true);
    assert_eq!(system["tools"]["ytDlp"]["name"], "yt-dlp");
    assert!(system["tools"]["ytDlp"]["available"].as_bool().unwrap());

    let ok_header_token = client
        .get(format!("{}/api/system", server.base))
        .header("x-meridian-token", "s3cret-token")
        .send()
        .await
        .unwrap();
    assert_eq!(ok_header_token.status(), StatusCode::OK);

    // Query tokens are limited to read-only media/event GETs, never JSON APIs
    // or mutations (those URLs leak through logs and browser history).
    let denied_api_query = client
        .get(url_with(
            &server.base,
            "/api/files",
            &[("token", "s3cret-token")],
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(denied_api_query.status(), StatusCode::UNAUTHORIZED);
    let denied_write_query = client
        .patch(url_with(
            &server.base,
            "/api/settings",
            &[("token", "s3cret-token")],
        ))
        .json(&json!({ "maxConcurrentDownloads": 2 }))
        .send()
        .await
        .unwrap();
    assert_eq!(denied_write_query.status(), StatusCode::UNAUTHORIZED);
    std::fs::write(
        server.root.join("query-token.txt"),
        "query token works for media",
    )
    .unwrap();
    let ok_media_query = client
        .get(url_with(
            &server.base,
            "/api/files/raw",
            &[("path", "query-token.txt"), ("token", "s3cret-token")],
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(ok_media_query.status(), StatusCode::OK);

    // Extractor rejections use the same JSON error envelope as domain errors.
    let missing_q = client
        .get(format!("{}/api/files/search?path=", server.base))
        .bearer_auth("s3cret-token")
        .send()
        .await
        .unwrap();
    assert_eq!(missing_q.status(), StatusCode::BAD_REQUEST);
    assert!(missing_q.headers()[CONTENT_TYPE]
        .to_str()
        .unwrap()
        .starts_with("application/json"));
    let missing_q_body: Value = missing_q.json().await.unwrap();
    assert_eq!(missing_q_body["code"], "bad_request");
    assert!(missing_q_body["message"].as_str().unwrap().contains("q"));
    assert!(missing_q_body["details"].is_null());
    let malformed_json = client
        .post(format!("{}/api/parse-items", server.base))
        .bearer_auth("s3cret-token")
        .header(CONTENT_TYPE, "application/json")
        .body("{not json")
        .send()
        .await
        .unwrap();
    assert_eq!(malformed_json.status(), StatusCode::BAD_REQUEST);
    assert!(malformed_json.headers()[CONTENT_TYPE]
        .to_str()
        .unwrap()
        .starts_with("application/json"));
    assert_eq!(
        malformed_json.json::<Value>().await.unwrap()["code"],
        "bad_request"
    );

    // Embedded SPA + SPA fallback + JSON 404 for unknown API routes.
    let index = client
        .get(format!("{}/", server.base))
        .send()
        .await
        .unwrap();
    assert_eq!(index.status(), StatusCode::OK);
    assert!(index.headers()["content-security-policy"]
        .to_str()
        .unwrap()
        .contains("default-src 'self'"));
    assert!(index.headers()["content-security-policy"]
        .to_str()
        .unwrap()
        .contains("frame-ancestors 'none'"));
    assert!(index.text().await.unwrap().contains("Meridian"));
    let spa_route = client
        .get(format!("{}/downloads", server.base))
        .send()
        .await
        .unwrap();
    assert_eq!(spa_route.status(), StatusCode::OK);
    let missing_asset = client
        .get(format!("{}/assets/nope.js", server.base))
        .send()
        .await
        .unwrap();
    assert_eq!(missing_asset.status(), StatusCode::NOT_FOUND);
    let missing_api = client
        .get(format!("{}/api/nope", server.base))
        .send()
        .await
        .unwrap();
    assert_eq!(missing_api.status(), StatusCode::NOT_FOUND);
    assert_eq!(
        missing_api.json::<Value>().await.unwrap()["code"],
        "not_found"
    );

    // CORS: exact dev origin allowed, other origins not blessed.
    let allowed = client
        .request(
            reqwest::Method::OPTIONS,
            format!("{}/api/system", server.base),
        )
        .header("Origin", "http://localhost:1420")
        .header("Access-Control-Request-Method", "GET")
        .header("Access-Control-Request-Headers", "authorization")
        .send()
        .await
        .unwrap();
    assert!(allowed.status().is_success());
    assert_eq!(
        allowed
            .headers()
            .get("access-control-allow-origin")
            .and_then(|v| v.to_str().ok()),
        Some("http://localhost:1420")
    );
    let denied = client
        .request(
            reqwest::Method::OPTIONS,
            format!("{}/api/system", server.base),
        )
        .header("Origin", "https://evil.example")
        .header("Access-Control-Request-Method", "GET")
        .send()
        .await
        .unwrap();
    assert!(denied
        .headers()
        .get("access-control-allow-origin")
        .is_none());

    // Opening the listener beyond loopback without a token is refused before bind.
    let rejected = spawn_server(
        server.service.clone(),
        ServerOptions {
            host: "0.0.0.0".to_string(),
            port: 0,
            token: None,
            share_devices: None,
            access_mode: None,
            cors_origins: Vec::new(),
        },
    )
    .await;
    assert!(
        rejected.is_err(),
        "non-loopback server without a token must not start"
    );
}

#[tokio::test]
async fn file_browsing_range_downloads_tags_and_traversal_are_safe() {
    let server = start_server(None, 20).await;
    let root = &server.root;
    std::fs::write(root.join("hello.txt"), "hello world").unwrap();
    std::fs::write(root.join("你好 世界.txt"), "你好，世界").unwrap();
    std::fs::write(root.join("a10.txt"), "ten").unwrap();
    std::fs::write(root.join("a2.txt"), "two").unwrap();
    let video_bytes: Vec<u8> = (0..1024u32).map(|i| (i % 251) as u8).collect();
    std::fs::write(root.join("video.mp4"), &video_bytes).unwrap();
    std::fs::create_dir_all(root.join("Docs").join("Nested")).unwrap();
    std::fs::write(root.join("Docs").join("notes.md"), "# Notes").unwrap();

    let listing: Value = server
        .client
        .get(url_with(
            &server.base,
            "/api/files",
            &[("path", ""), ("sort", "name-asc")],
        ))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let names: Vec<&str> = listing["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["name"].as_str().unwrap())
        .collect();
    assert_eq!(names[0], "Docs");
    assert_eq!(names[1], "Downloads");
    let a2 = names.iter().position(|n| *n == "a2.txt").unwrap();
    let a10 = names.iter().position(|n| *n == "a10.txt").unwrap();
    assert!(a2 < a10, "natural order expected: {names:?}");
    assert_eq!(listing["rootName"], "share");

    // Full text file: inlined as safe plain text.
    let raw = server
        .client
        .get(url_with(
            &server.base,
            "/api/files/raw",
            &[("path", "hello.txt")],
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(raw.status(), StatusCode::OK);
    assert_eq!(raw.headers()[CONTENT_TYPE], "text/plain; charset=utf-8");
    assert!(raw.headers()[CONTENT_DISPOSITION]
        .to_str()
        .unwrap()
        .starts_with("inline;"));
    assert_eq!(raw.text().await.unwrap(), "hello world");

    // Chinese filename: UTF-8 content-disposition and attachment download.
    let chinese = server
        .client
        .get(url_with(
            &server.base,
            "/api/files/raw",
            &[("path", "你好 世界.txt"), ("download", "1")],
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(chinese.status(), StatusCode::OK);
    let disposition = chinese.headers()[CONTENT_DISPOSITION]
        .to_str()
        .unwrap()
        .to_string();
    assert!(disposition.starts_with("attachment;"));
    assert!(disposition.contains("filename*=UTF-8''"));
    assert!(disposition.contains("%E4%BD%A0%E5%A5%BD"));
    assert_eq!(chinese.text().await.unwrap(), "你好，世界");

    // Range requests (video seeking).
    let partial = server
        .client
        .get(url_with(
            &server.base,
            "/api/files/raw",
            &[("path", "video.mp4")],
        ))
        .header(RANGE, "bytes=10-29")
        .send()
        .await
        .unwrap();
    assert_eq!(partial.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(partial.headers()[CONTENT_TYPE], "video/mp4");
    assert_eq!(partial.headers()[CONTENT_RANGE], "bytes 10-29/1024");
    assert_eq!(partial.headers()["accept-ranges"], "bytes");
    assert_eq!(
        partial.bytes().await.unwrap().as_ref(),
        &video_bytes[10..30]
    );

    let suffix = server
        .client
        .get(url_with(
            &server.base,
            "/api/files/raw",
            &[("path", "video.mp4")],
        ))
        .header(RANGE, "bytes=-16")
        .send()
        .await
        .unwrap();
    assert_eq!(suffix.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(suffix.headers()[CONTENT_RANGE], "bytes 1008-1023/1024");
    assert_eq!(
        suffix.bytes().await.unwrap().as_ref(),
        &video_bytes[1008..1024]
    );

    let invalid = server
        .client
        .get(url_with(
            &server.base,
            "/api/files/raw",
            &[("path", "video.mp4")],
        ))
        .header(RANGE, "bytes=5000-")
        .send()
        .await
        .unwrap();
    assert_eq!(invalid.status(), StatusCode::RANGE_NOT_SATISFIABLE);
    assert_eq!(invalid.headers()[CONTENT_RANGE], "bytes */1024");

    // Relative traversal attempts are always rejected.
    for params in [
        vec![("path", "../")],
        vec![("path", "..\\")],
        vec![("path", "Docs/../../secret.txt")],
    ] {
        let response = server
            .client
            .get(url_with(&server.base, "/api/files", &params))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::FORBIDDEN, "{params:?}");
        assert_eq!(response.json::<Value>().await.unwrap()["code"], "forbidden");
    }
    // Loopback (local) callers can additionally browse absolute OS paths
    // outside the primary shared root.
    let outside_dir = server._temp.path().join("outside-local");
    std::fs::create_dir_all(&outside_dir).unwrap();
    std::fs::write(outside_dir.join("local.txt"), "local access").unwrap();
    let outside_dir_text = outside_dir.to_string_lossy().to_string();
    let outside_listing: Value = server
        .client
        .get(url_with(
            &server.base,
            "/api/files",
            &[("path", outside_dir_text.as_str())],
        ))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(outside_listing["entries"]
        .as_array()
        .unwrap()
        .iter()
        .any(|entry| entry["name"] == "local.txt"));
    let outside_file = outside_dir.join("local.txt").to_string_lossy().to_string();
    let raw_abs = server
        .client
        .get(url_with(
            &server.base,
            "/api/files/raw",
            &[("path", outside_file.as_str())],
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(raw_abs.status(), StatusCode::OK);
    assert_eq!(raw_abs.text().await.unwrap(), "local access");
    let locations: Value = server
        .client
        .get(url_with(
            &server.base,
            "/api/files",
            &[("path", "@locations")],
        ))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(locations["path"], "@locations");
    let location_paths: Vec<&str> = locations["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["path"].as_str().unwrap())
        .collect();
    assert!(location_paths.contains(&""));
    assert!(location_paths
        .iter()
        .any(|path| *path == "/" || path.ends_with(":/")));
    let secret_path = server._temp.path().join("secret.txt");
    std::fs::write(&secret_path, "top secret").unwrap();
    let raw_traversal = server
        .client
        .get(url_with(
            &server.base,
            "/api/files/raw",
            &[("path", "../secret.txt")],
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(raw_traversal.status(), StatusCode::FORBIDDEN);
    let missing = server
        .client
        .get(url_with(
            &server.base,
            "/api/files/raw",
            &[("path", "missing.txt")],
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(missing.status(), StatusCode::NOT_FOUND);
    let dir_raw = server
        .client
        .get(url_with(
            &server.base,
            "/api/files/raw",
            &[("path", "Docs")],
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(dir_raw.status(), StatusCode::BAD_REQUEST);

    // Tags, facets, filters and cleanup of orphaned dictionary entries.
    let added = server
        .client
        .post(format!("{}/api/files/tags/add", server.base))
        .json(&json!({"path": "hello.txt", "name": " # 旅行 "}))
        .send()
        .await
        .unwrap();
    assert_eq!(added.status(), StatusCode::OK);
    assert_eq!(
        added.json::<Value>().await.unwrap()["tags"][0]["name"],
        "旅行"
    );
    let duplicate = server
        .client
        .post(format!("{}/api/files/tags/add", server.base))
        .json(&json!({"path": "hello.txt", "name": "旅行"}))
        .send()
        .await
        .unwrap();
    assert_eq!(
        duplicate.json::<Value>().await.unwrap()["tags"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let bad_dir_tag = server
        .client
        .post(format!("{}/api/files/tags/add", server.base))
        .json(&json!({"path": "Docs", "name": "x"}))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_dir_tag.status(), StatusCode::BAD_REQUEST);
    let traversal_tag = server
        .client
        .post(format!("{}/api/files/tags/add", server.base))
        .json(&json!({"path": "../secret.txt", "name": "x"}))
        .send()
        .await
        .unwrap();
    assert_eq!(traversal_tag.status(), StatusCode::FORBIDDEN);

    let filtered: Value = server
        .client
        .get(url_with(
            &server.base,
            "/api/files",
            &[("path", ""), ("tag", "旅行")],
        ))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(filtered["entries"].as_array().unwrap().len(), 1);
    assert_eq!(filtered["entries"][0]["name"], "hello.txt");
    let facets: Value = server
        .client
        .get(format!("{}/api/files/facets", server.base))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(facets["tags"][0]["name"], "旅行");
    assert_eq!(facets["tags"][0]["count"], 1);

    let removed = server
        .client
        .post(format!("{}/api/files/tags/remove", server.base))
        .json(&json!({"path": "hello.txt", "name": "旅行"}))
        .send()
        .await
        .unwrap();
    assert!(removed.json::<Value>().await.unwrap()["tags"]
        .as_array()
        .unwrap()
        .is_empty());
    let facets: Value = server
        .client
        .get(format!("{}/api/files/facets", server.base))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(facets["tags"].as_array().unwrap().is_empty());

    // Recursive name search.
    let search: Value = server
        .client
        .get(url_with(
            &server.base,
            "/api/files/search",
            &[("path", ""), ("q", "NOTES")],
        ))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(search["items"][0]["path"], "Docs/notes.md");
    let empty_search = server
        .client
        .get(url_with(
            &server.base,
            "/api/files/search",
            &[("path", ""), ("q", "  ")],
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(empty_search.status(), StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn parse_download_duplicate_confirm_history_and_links_over_http() {
    let server = start_server(None, 70).await;
    std::fs::write(
        server.root.join("Downloads").join("Old Cut [alpha].mp4"),
        b"existing content",
    )
    .unwrap();

    // Validation errors return the uniform JSON error envelope.
    let bad_url = server
        .client
        .post(format!("{}/api/parse-items", server.base))
        .json(&json!({"urls": ["file:///etc/passwd"]}))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_url.status(), StatusCode::BAD_REQUEST);
    assert_eq!(
        bad_url.json::<Value>().await.unwrap()["code"],
        "bad_request"
    );

    let enqueued: Value = server
        .client
        .post(format!("{}/api/parse-items", server.base))
        .json(&json!({"urls": ["https://example.com/v/alpha"]}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let parse_id = enqueued[0]["id"].as_str().unwrap().to_string();
    // The queue is notified before the response snapshot is read. The worker
    // may already have claimed or finished this same item.
    assert_eq!(enqueued[0]["url"], "https://example.com/v/alpha");
    assert!(enqueued[0]["queueSeq"].as_i64().unwrap() > 0);
    assert!(matches!(
        enqueued[0]["status"].as_str(),
        Some("queued" | "parsing" | "ready")
    ));
    let ready = server.wait_parse(&parse_id, "ready").await;
    assert_eq!(ready["info"]["sourceId"], "alpha");
    assert_eq!(
        ready["info"]["suggestedStem"],
        "Meridian Demo - Demo clip alpha [alpha]"
    );

    // Duplicate check preview.
    let report: Value = server
        .client
        .post(format!("{}/api/downloads/check", server.base))
        .json(&json!({"parseId": parse_id, "formatKey": "best-mp4", "downloadDir": "Downloads"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(report["items"].as_array().unwrap().len(), 1);
    assert_eq!(report["items"][0]["confidence"], "high");
    assert_eq!(report["items"][0]["reasonCode"], "filename_source_id");
    let token = report["token"].as_str().unwrap().to_string();
    assert_eq!(token.len(), 64);

    // Without confirmation the server refuses to enqueue anything.
    let blocked = server
        .client
        .post(format!("{}/api/downloads/start", server.base))
        .json(&json!({"parseId": parse_id, "formatKey": "best-mp4", "downloadDir": "Downloads"}))
        .send()
        .await
        .unwrap();
    assert_eq!(blocked.status(), StatusCode::CONFLICT);
    let blocked_body: Value = blocked.json().await.unwrap();
    assert_eq!(blocked_body["code"], "duplicate_detected");
    assert_eq!(
        blocked_body["details"]["items"][0]["fileName"],
        "Old Cut [alpha].mp4"
    );
    let downloads: Value = server
        .client
        .get(format!("{}/api/downloads", server.base))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(downloads["items"].as_array().unwrap().is_empty());
    let parse_list: Value = server
        .client
        .get(format!("{}/api/parse-items", server.base))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(parse_list["items"][0]["status"], "ready");

    // Confirm with the report token → job starts and both histories update.
    let started: Value = server
        .client
        .post(format!("{}/api/downloads/start", server.base))
        .json(&json!({
            "parseId": parse_id, "formatKey": "best-mp4", "downloadDir": "Downloads",
            "fragmentThreads": 3, "duplicateToken": token
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let job_id = started["id"].as_str().unwrap().to_string();
    assert_eq!(started["status"], "queued");
    assert_eq!(started["fragmentThreads"], 3);

    let parse_history: Value = server
        .client
        .get(format!("{}/api/history/parse", server.base))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(parse_history["total"], 1);
    assert_eq!(parse_history["items"][0]["downloadJobId"], job_id);

    let archived = server.wait_history(&job_id).await;
    assert_eq!(archived["status"], "done", "{archived}");
    assert_eq!(
        archived["fileName"],
        "Meridian Demo - Demo clip alpha [alpha].mp4"
    );
    assert_eq!(
        archived["fileRel"],
        "Downloads/Meridian Demo - Demo clip alpha [alpha].mp4"
    );
    assert!(archived["fileSize"].as_u64().unwrap() > 0);

    let parse_history: Value = server
        .client
        .get(format!("{}/api/history/parse", server.base))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(parse_history["items"][0]["downloadStatus"], "done");

    // Downloaded file is served by raw endpoint and linked to its author metadata.
    let file_rel = archived["fileRel"].as_str().unwrap();
    let served = server
        .client
        .get(url_with(
            &server.base,
            "/api/files/raw",
            &[("path", file_rel)],
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(served.status(), StatusCode::OK);
    assert_eq!(served.headers()[CONTENT_TYPE], "video/mp4");
    assert!(!served.bytes().await.unwrap().is_empty());
    let by_author: Value = server
        .client
        .get(url_with(
            &server.base,
            "/api/files",
            &[("path", "Downloads"), ("author", "Meridian Demo")],
        ))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    // Both the pre-existing `[alpha]` file and the newly downloaded file resolve
    // their author metadata from the `[source-id]` token.
    assert_eq!(by_author["entries"].as_array().unwrap().len(), 2);
    assert!(by_author["entries"]
        .as_array()
        .unwrap()
        .iter()
        .all(|e| e["video"]["uploader"] == "Meridian Demo"));

    let tagged = server
        .client
        .post(format!("{}/api/files/tags/add", server.base))
        .json(&json!({"path": file_rel, "name": "收藏"}))
        .send()
        .await
        .unwrap();
    assert_eq!(tagged.status(), StatusCode::OK);
    let by_tag: Value = server
        .client
        .get(url_with(
            &server.base,
            "/api/files",
            &[("path", "Downloads"), ("tag", "收藏")],
        ))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(by_tag["entries"].as_array().unwrap().len(), 1);

    // Overview, library and SSE endpoint sanity.
    let overview: Value = server
        .client
        .get(format!("{}/api/overview", server.base))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(overview["counts"]["videos"], 1);
    assert_eq!(overview["counts"]["activeDownloads"], 0);
    assert_eq!(overview["completedDownloads"], 1);
    assert_eq!(overview["recentDownloads"][0]["status"], "done");
    let library: Value = server
        .client
        .get(url_with(
            &server.base,
            "/api/library",
            &[("q", "alpha"), ("limit", "10")],
        ))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(library["total"], 1);
    assert_eq!(library["items"][0]["uploader"], "Meridian Demo");
    let local_files = library["items"][0]["localFiles"].as_array().unwrap();
    assert_eq!(local_files.len(), 1);
    assert_eq!(local_files[0]["fileRel"], file_rel);
    assert_eq!(
        local_files[0]["fileName"],
        "Meridian Demo - Demo clip alpha [alpha].mp4"
    );
    assert_eq!(local_files[0]["exists"], true);
    assert!(local_files[0]["size"].as_u64().unwrap() > 0);
    let library_id = library["items"][0]["id"].as_i64().unwrap();
    let library_detail: Value = server
        .client
        .get(format!("{}/api/library/{library_id}", server.base))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(library_detail["id"], library_id);
    assert_eq!(library_detail["uploader"], "Meridian Demo");
    assert_eq!(library_detail["localFiles"][0]["fileRel"], file_rel);
    let missing_detail = server
        .client
        .get(format!("{}/api/library/999999", server.base))
        .send()
        .await
        .unwrap();
    assert_eq!(missing_detail.status(), StatusCode::NOT_FOUND);
    let invalid_detail = server
        .client
        .get(format!("{}/api/library/not-a-number", server.base))
        .send()
        .await
        .unwrap();
    assert_eq!(invalid_detail.status(), StatusCode::BAD_REQUEST);
    let events = server
        .client
        .get(format!("{}/api/events", server.base))
        .send()
        .await
        .unwrap();
    assert_eq!(events.status(), StatusCode::OK);
    assert!(events.headers()[CONTENT_TYPE]
        .to_str()
        .unwrap()
        .starts_with("text/event-stream"));
    drop(events);

    // Clearing history deletes only records; file, archive and links survive.
    let cleared = server
        .client
        .delete(format!("{}/api/history/downloads", server.base))
        .send()
        .await
        .unwrap();
    assert_eq!(cleared.json::<Value>().await.unwrap()["removed"], 1);
    let history_after: Value = server
        .client
        .get(format!("{}/api/history/downloads", server.base))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(history_after["total"], 0);
    assert!(server.root.join(file_rel).is_file());
    let parse_history_after: Value = server
        .client
        .get(format!("{}/api/history/parse", server.base))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(parse_history_after["total"], 1);
    assert_eq!(
        parse_history_after["items"][0]["downloadStatus"],
        Value::Null
    );
    let by_author_after: Value = server
        .client
        .get(url_with(
            &server.base,
            "/api/files",
            &[("path", "Downloads"), ("author", "Meridian Demo")],
        ))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(by_author_after["entries"].as_array().unwrap().len(), 2);

    let removed_parse = server
        .client
        .delete(format!("{}/api/history/parse/{parse_id}", server.base))
        .send()
        .await
        .unwrap();
    assert_eq!(removed_parse.status(), StatusCode::NO_CONTENT);
    let parse_history_empty: Value = server
        .client
        .get(format!("{}/api/history/parse", server.base))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(parse_history_empty["total"], 0);
    let library_after: Value = server
        .client
        .get(format!("{}/api/library", server.base))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(library_after["total"], 1);
}

#[tokio::test]
async fn parse_errors_can_be_retried_removed_and_cleared_over_http() {
    let server = start_server(None, 20).await;
    let enqueued: Value = server
        .client
        .post(format!("{}/api/parse-items", server.base))
        .json(&json!({"url": "https://example.com/v/parse-fail"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let id = enqueued[0]["id"].as_str().unwrap().to_string();
    let failed = server.wait_parse(&id, "error").await;
    assert!(failed["error"].as_str().unwrap().contains("ERROR:"));
    let retried: Value = server
        .client
        .post(format!("{}/api/parse-items/{id}/retry", server.base))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(retried["status"], "queued");
    server.wait_parse(&id, "error").await;

    let removed = server
        .client
        .delete(format!("{}/api/parse-items/{id}", server.base))
        .send()
        .await
        .unwrap();
    assert_eq!(removed.status(), StatusCode::NO_CONTENT);
    let gone = server
        .client
        .delete(format!("{}/api/parse-items/{id}", server.base))
        .send()
        .await
        .unwrap();
    assert_eq!(gone.status(), StatusCode::NOT_FOUND);

    let fail2: Value = server
        .client
        .post(format!("{}/api/parse-items", server.base))
        .json(&json!({"urls": ["https://example.com/v/parse-fail"]}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    server
        .wait_parse(fail2[0]["id"].as_str().unwrap(), "error")
        .await;
    let cleared: Value = server
        .client
        .post(format!("{}/api/parse-items/clear-finished", server.base))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(cleared["removed"], 1);
    let list: Value = server
        .client
        .get(format!("{}/api/parse-items", server.base))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(list["items"].as_array().unwrap().is_empty());

    // Settings validation and partial update.
    let bad = server
        .client
        .patch(format!("{}/api/settings", server.base))
        .json(&json!({"maxConcurrentDownloads": 99}))
        .send()
        .await
        .unwrap();
    assert_eq!(bad.status(), StatusCode::BAD_REQUEST);
    let updated: Value = server
        .client
        .patch(format!("{}/api/settings", server.base))
        .json(&json!({"maxConcurrentDownloads": 5, "defaultDownloadDir": "Media\\Inbox"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(updated["maxConcurrentDownloads"], 5);
    assert_eq!(updated["defaultDownloadDir"], "Media/Inbox");

    // Root ("") and deep download directories are valid; traversal / reserved
    // names remain rejected.
    let root_dir: Value = server
        .client
        .patch(format!("{}/api/settings", server.base))
        .json(&json!({"defaultDownloadDir": ""}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(root_dir["defaultDownloadDir"], "");
    let settings_after: Value = server
        .client
        .get(format!("{}/api/settings", server.base))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(settings_after["defaultDownloadDir"], "");
    let deep = "l1/l2/l3/l4/l5/l6/l7/l8/l9/l10";
    let deep_saved: Value = server
        .client
        .patch(format!("{}/api/settings", server.base))
        .json(&json!({"defaultDownloadDir": deep}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(deep_saved["defaultDownloadDir"], deep);
    for (bad, status, code) in [
        ("../escape", StatusCode::FORBIDDEN, "forbidden"),
        ("C:\\Windows", StatusCode::FORBIDDEN, "forbidden"),
        ("CON", StatusCode::BAD_REQUEST, "bad_request"),
    ] {
        let response = server
            .client
            .patch(format!("{}/api/settings", server.base))
            .json(&json!({"defaultDownloadDir": bad}))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), status, "{bad}");
        assert_eq!(
            response.json::<Value>().await.unwrap()["code"],
            code,
            "{bad}"
        );
    }
}

#[tokio::test]
async fn dirs_endpoint_lists_only_directories_with_root_boundaries() {
    let server = start_server(None, 20).await;
    let root = &server.root;
    std::fs::create_dir_all(root.join("Docs").join("Nested")).unwrap();
    std::fs::create_dir_all(root.join("Alpha")).unwrap();
    std::fs::create_dir_all(root.join("zeta")).unwrap();
    std::fs::write(root.join("file.txt"), "x").unwrap();

    let listing: Value = server
        .client
        .get(url_with(&server.base, "/api/system/dirs", &[("path", "")]))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(listing["path"], "");
    assert_eq!(listing["parent"], Value::Null);
    assert_eq!(listing["rootName"], "share");
    assert_eq!(listing["breadcrumbs"][0]["path"], "");
    let names: Vec<&str> = listing["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["name"].as_str().unwrap())
        .collect();
    assert_eq!(names, vec!["Alpha", "Docs", "Downloads", "zeta"]);
    assert_eq!(listing["total"], 4);
    assert!(listing["entries"]
        .as_array()
        .unwrap()
        .iter()
        .all(|entry| entry["path"].as_str().unwrap() != "file.txt"));

    let nested: Value = server
        .client
        .get(url_with(
            &server.base,
            "/api/system/dirs",
            &[("path", "Docs")],
        ))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(nested["parent"], "");
    assert_eq!(nested["entries"][0]["name"], "Nested");
    assert_eq!(nested["entries"][0]["path"], "Docs/Nested");
    assert_eq!(nested["breadcrumbs"].as_array().unwrap().len(), 2);

    let deep: Value = server
        .client
        .get(url_with(
            &server.base,
            "/api/system/dirs",
            &[("path", "Docs/Nested")],
        ))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(deep["parent"], "Docs");
    assert_eq!(deep["total"], 0);
    assert_eq!(deep["breadcrumbs"][2]["path"], "Docs/Nested");

    for bad in ["../", "..\\", "Docs/../.."] {
        let response = server
            .client
            .get(url_with(&server.base, "/api/system/dirs", &[("path", bad)]))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::FORBIDDEN, "{bad}");
        assert_eq!(response.json::<Value>().await.unwrap()["code"], "forbidden");
    }
    let outside_dir = server._temp.path().join("dirs-outside");
    std::fs::create_dir_all(outside_dir.join("LocalChild")).unwrap();
    let outside_dirs: Value = server
        .client
        .get(url_with(
            &server.base,
            "/api/system/dirs",
            &[("path", outside_dir.to_string_lossy().as_ref())],
        ))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(outside_dirs["entries"][0]["name"], "LocalChild");
    let missing = server
        .client
        .get(url_with(
            &server.base,
            "/api/system/dirs",
            &[("path", "Missing")],
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(missing.status(), StatusCode::NOT_FOUND);
    let file = server
        .client
        .get(url_with(
            &server.base,
            "/api/system/dirs",
            &[("path", "file.txt")],
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(file.status(), StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn history_offset_pagination_and_library_local_files_over_http() {
    let server = start_server(None, 20).await;
    let mut jobs: Vec<(String, String)> = Vec::new();
    for (index, segment) in ["hist-one", "hist-two"].into_iter().enumerate() {
        let enqueued: Value = server
            .client
            .post(format!("{}/api/parse-items", server.base))
            .json(&json!({"url": format!("https://example.com/v/{segment}")}))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let parse_id = enqueued[0]["id"].as_str().unwrap().to_string();
        server.wait_parse(&parse_id, "ready").await;
        let dir = if index == 0 { "Downloads" } else { "" };
        let started: Value = server
            .client
            .post(format!("{}/api/downloads/start", server.base))
            .json(&json!({
                "parseId": parse_id,
                "formatKey": "best-mp4",
                "downloadDir": dir
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let job_id = started["id"].as_str().unwrap().to_string();
        let archived = server.wait_history(&job_id).await;
        assert_eq!(archived["status"], "done", "{archived}");
        if index == 0 {
            assert!(archived["fileRel"]
                .as_str()
                .unwrap()
                .starts_with("Downloads/"));
        } else {
            // Downloading to "" saves directly in the shared root.
            assert!(!archived["fileRel"].as_str().unwrap().contains('/'));
            assert!(server
                .root
                .join(archived["fileRel"].as_str().unwrap())
                .is_file());
        }
        jobs.push((parse_id, job_id));
        sleep(Duration::from_millis(8)).await;
    }

    let parse_page0: Value = server
        .client
        .get(format!(
            "{}/api/history/parse?limit=1&offset=0",
            server.base
        ))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(parse_page0["total"], 2);
    assert_eq!(parse_page0["items"].as_array().unwrap().len(), 1);
    assert_eq!(parse_page0["items"][0]["downloadJobId"], jobs[1].1);
    let parse_page1: Value = server
        .client
        .get(format!(
            "{}/api/history/parse?limit=1&offset=1",
            server.base
        ))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(parse_page1["total"], 2);
    assert_eq!(parse_page1["items"][0]["downloadJobId"], jobs[0].1);
    let parse_beyond: Value = server
        .client
        .get(format!(
            "{}/api/history/parse?limit=10&offset=5",
            server.base
        ))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(parse_beyond["total"], 2);
    assert!(parse_beyond["items"].as_array().unwrap().is_empty());

    let download_page0: Value = server
        .client
        .get(format!(
            "{}/api/history/downloads?limit=1&offset=0",
            server.base
        ))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(download_page0["total"], 2);
    assert_eq!(download_page0["items"][0]["id"], jobs[1].1);
    let download_page1: Value = server
        .client
        .get(format!(
            "{}/api/history/downloads?limit=1&offset=1",
            server.base
        ))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(download_page1["items"][0]["id"], jobs[0].1);
    let downloads_all: Value = server
        .client
        .get(format!("{}/api/history/downloads", server.base))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(downloads_all["total"], 2);
    assert_eq!(downloads_all["items"].as_array().unwrap().len(), 2);

    // Library links the downloaded file to its video archive with live disk state.
    let library: Value = server
        .client
        .get(url_with(&server.base, "/api/library", &[("limit", "50")]))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let item = library["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["sourceId"] == "hist-two")
        .expect("library item for hist-two");
    let local = &item["localFiles"][0];
    let file_rel = local["fileRel"].as_str().unwrap().to_string();
    assert_eq!(
        local["fileName"],
        "Meridian Demo - Demo clip hist-two [hist-two].mp4"
    );
    assert_eq!(local["exists"], true);
    assert!(local["size"].as_u64().unwrap() > 0);
    std::fs::remove_file(server.root.join(&file_rel)).unwrap();
    let library: Value = server
        .client
        .get(url_with(&server.base, "/api/library", &[("limit", "50")]))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let item = library["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["sourceId"] == "hist-two")
        .unwrap();
    assert_eq!(item["localFiles"][0]["exists"], false);
    assert_eq!(item["localFiles"][0]["size"], Value::Null);
    assert_eq!(item["localFiles"][0]["fileRel"], file_rel);
}

fn gunzip(bytes: &[u8]) -> String {
    let mut decoder = flate2::read::GzDecoder::new(bytes);
    let mut text = String::new();
    decoder.read_to_string(&mut text).unwrap();
    text
}

#[tokio::test]
async fn compression_serves_gzip_brotli_for_assets_and_json_only() {
    let server = start_server(Some("compress-token"), 20).await;
    let client = &server.client;
    std::fs::write(server.root.join("video.mp4"), vec![7u8; 1024]).unwrap();

    let json_gzip = client
        .get(format!("{}/api/system", server.base))
        .bearer_auth("compress-token")
        .header(ACCEPT_ENCODING, "gzip")
        .send()
        .await
        .unwrap();
    assert_eq!(json_gzip.status(), StatusCode::OK);
    assert_eq!(json_gzip.headers()[CONTENT_ENCODING], "gzip");
    let decoded: Value = serde_json::from_str(&gunzip(&json_gzip.bytes().await.unwrap())).unwrap();
    assert_eq!(decoded["server"]["tokenRequired"], true);

    let json_br = client
        .get(format!("{}/api/system", server.base))
        .bearer_auth("compress-token")
        .header(ACCEPT_ENCODING, "br")
        .send()
        .await
        .unwrap();
    assert_eq!(json_br.status(), StatusCode::OK);
    assert_eq!(json_br.headers()[CONTENT_ENCODING], "br");
    assert!(!json_br.bytes().await.unwrap().is_empty());

    let index_gzip = client
        .get(format!("{}/", server.base))
        .header(ACCEPT_ENCODING, "gzip")
        .send()
        .await
        .unwrap();
    assert_eq!(index_gzip.status(), StatusCode::OK);
    assert_eq!(index_gzip.headers()[CONTENT_ENCODING], "gzip");
    assert!(gunzip(&index_gzip.bytes().await.unwrap()).contains("Meridian"));

    // SSE streams stay uncompressed.
    let events = client
        .get(url_with(
            &server.base,
            "/api/events",
            &[("token", "compress-token")],
        ))
        .header(ACCEPT_ENCODING, "gzip, br")
        .send()
        .await
        .unwrap();
    assert_eq!(events.status(), StatusCode::OK);
    assert!(events.headers()[CONTENT_TYPE]
        .to_str()
        .unwrap()
        .starts_with("text/event-stream"));
    assert!(events.headers().get(CONTENT_ENCODING).is_none());
    drop(events);

    // Range responses and raw media streams stay uncompressed.
    let partial = client
        .get(url_with(
            &server.base,
            "/api/files/raw",
            &[("path", "video.mp4")],
        ))
        .bearer_auth("compress-token")
        .header(RANGE, "bytes=10-29")
        .header(ACCEPT_ENCODING, "gzip, br")
        .send()
        .await
        .unwrap();
    assert_eq!(partial.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(partial.headers()[CONTENT_RANGE], "bytes 10-29/1024");
    assert!(partial.headers().get(CONTENT_ENCODING).is_none());
    assert_eq!(partial.bytes().await.unwrap().len(), 20);

    let full_media = client
        .get(url_with(
            &server.base,
            "/api/files/raw",
            &[("path", "video.mp4")],
        ))
        .bearer_auth("compress-token")
        .header(ACCEPT_ENCODING, "gzip, br")
        .send()
        .await
        .unwrap();
    assert_eq!(full_media.status(), StatusCode::OK);
    assert!(full_media.headers().get(CONTENT_ENCODING).is_none());
    assert_eq!(full_media.bytes().await.unwrap().len(), 1024);
}

#[tokio::test]
async fn remote_scope_restricts_to_configured_roots_while_local_is_unrestricted() {
    let server = start_server_with_access(None, 20, Some(AccessScope::Remote)).await;
    std::fs::write(server.root.join("inside.txt"), "primary").unwrap();
    let extra = server._temp.path().join("extra-root");
    std::fs::create_dir_all(extra.join("sub")).unwrap();
    std::fs::write(extra.join("sub").join("shared.txt"), "extra").unwrap();
    let outside = server._temp.path().join("not-shared");
    std::fs::create_dir_all(&outside).unwrap();
    std::fs::write(outside.join("secret.txt"), "secret").unwrap();

    let sys: Value = server
        .client
        .get(format!("{}/api/system", server.base))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(sys["localAccess"], false);

    // Remote clients cannot configure the remote roots list.
    let denied = server
        .client
        .patch(format!("{}/api/settings", server.base))
        .json(&json!({"remoteRoots":[{"path": extra.to_string_lossy()}]}))
        .send()
        .await
        .unwrap();
    assert_eq!(denied.status(), StatusCode::FORBIDDEN);
    assert_eq!(denied.json::<Value>().await.unwrap()["code"], "forbidden");

    // Configure an extra remote root through the core API (as the desktop/local
    // settings page would), then immediately verify remote access changes.
    let saved = server
        .service
        .update_settings(SettingsPatch {
            parser: Default::default(),
            expected_defaults: None,
            max_concurrent_downloads: None,
            default_download_dir: None,
            remote_roots: Some(vec![SharedRootInput {
                id: None,
                name: Some("Extras".to_string()),
                path: extra.to_string_lossy().to_string(),
            }]),
        })
        .await
        .unwrap();
    assert_eq!(saved.remote_roots.len(), 1);
    let root_id = saved.remote_roots[0].id.clone();
    let extra_path = format!("@root/{root_id}");

    // Primary shared root remains readable.
    let primary = server
        .client
        .get(url_with(
            &server.base,
            "/api/files/raw",
            &[("path", "inside.txt")],
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(primary.status(), StatusCode::OK);

    // Absolute local OS paths are rejected for remote callers.
    let abs_file = outside.join("secret.txt").to_string_lossy().to_string();
    let remote_abs = server
        .client
        .get(url_with(
            &server.base,
            "/api/files/raw",
            &[("path", abs_file.as_str())],
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(remote_abs.status(), StatusCode::FORBIDDEN);
    let remote_abs_list = server
        .client
        .get(url_with(
            &server.base,
            "/api/files",
            &[("path", outside.to_string_lossy().as_ref())],
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(remote_abs_list.status(), StatusCode::FORBIDDEN);

    // The configured extra root is now browsable, but traversal remains blocked.
    let extra_file_path = format!("{extra_path}/sub/shared.txt");
    let extra_raw = server
        .client
        .get(url_with(
            &server.base,
            "/api/files/raw",
            &[("path", extra_file_path.as_str())],
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(extra_raw.status(), StatusCode::OK);
    assert_eq!(extra_raw.text().await.unwrap(), "extra");
    let escape_path = format!("{extra_path}/../not-shared/secret.txt");
    let escape = server
        .client
        .get(url_with(
            &server.base,
            "/api/files/raw",
            &[("path", escape_path.as_str())],
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(escape.status(), StatusCode::FORBIDDEN);

    // Virtual locations list only configured roots for remote peers, never drives.
    let locations: Value = server
        .client
        .get(url_with(
            &server.base,
            "/api/files",
            &[("path", "@locations")],
        ))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let paths: Vec<&str> = locations["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["path"].as_str().unwrap())
        .collect();
    assert!(paths.contains(&""));
    assert!(paths.contains(&extra_path.as_str()));
    assert!(paths
        .iter()
        .all(|path| path.is_empty() || path.starts_with("@root/")));
}

#[tokio::test]
async fn clipboard_api_requires_header_token_and_enforces_remote_scope() {
    let local_server = start_server(Some("clip-secret"), 20).await;
    let unauth = local_server
        .client
        .get(format!("{}/api/clipboard", local_server.base))
        .send()
        .await
        .unwrap();
    assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);
    // Clipboard APIs must never accept query-string tokens.
    let query_token = local_server
        .client
        .get(format!(
            "{}/api/clipboard?token=clip-secret",
            local_server.base
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(query_token.status(), StatusCode::UNAUTHORIZED);

    let created: Value = local_server
        .client
        .post(format!("{}/api/clipboard", local_server.base))
        .bearer_auth("clip-secret")
        .json(&json!({"text": "https://example.com/v/clip", "shared": false}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(created["kind"], "link");
    assert_eq!(created["shared"], false);
    assert_eq!(created["sourceName"], "本机");
    let id = created["id"].as_str().unwrap().to_string();

    let pinned: Value = local_server
        .client
        .patch(format!("{}/api/clipboard/{id}", local_server.base))
        .bearer_auth("clip-secret")
        .json(&json!({"pinned": true, "shared": true}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(pinned["pinned"], true);
    assert_eq!(pinned["shared"], true);

    let settings: Value = local_server
        .client
        .patch(format!("{}/api/clipboard/settings", local_server.base))
        .bearer_auth("clip-secret")
        .json(&json!({"sharingEnabled": true, "maxItems": 50, "retentionDays": 7}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(settings["settings"]["sharingEnabled"], true);
    assert_eq!(settings["settings"]["maxItems"], 50);
    assert_eq!(settings["localAccess"], true);

    let listing: Value = local_server
        .client
        .get(format!("{}/api/clipboard", local_server.base))
        .bearer_auth("clip-secret")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(listing["total"], 1);
    assert_eq!(listing["localAccess"], true);
    assert_eq!(listing["items"][0]["id"], id);

    let deleted = local_server
        .client
        .delete(format!("{}/api/clipboard/{id}", local_server.base))
        .bearer_auth("clip-secret")
        .send()
        .await
        .unwrap();
    assert_eq!(deleted.status(), StatusCode::NO_CONTENT);
    let cleared: Value = local_server
        .client
        .delete(format!("{}/api/clipboard", local_server.base))
        .bearer_auth("clip-secret")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(cleared["removed"], 0);

    // Sharing starts enabled, but the host can deny access on every page.
    let remote_server =
        start_server_with_access(Some("clip-secret"), 20, Some(AccessScope::Remote)).await;
    let remote_empty: Value = remote_server
        .client
        .get(format!("{}/api/clipboard", remote_server.base))
        .bearer_auth("clip-secret")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(remote_empty["localAccess"], false);
    assert_eq!(remote_empty["items"].as_array().unwrap().len(), 0);
    assert_eq!(remote_empty["settings"]["sharingEnabled"], true);
    remote_server
        .service
        .update_clipboard_settings(
            AccessScope::Local,
            meridian_core::models::ClipboardSettingsPatch {
                sharing_enabled: Some(false),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let remote_denied = remote_server
        .client
        .post(format!("{}/api/clipboard", remote_server.base))
        .bearer_auth("clip-secret")
        .json(&json!({"text": "remote denied"}))
        .send()
        .await
        .unwrap();
    assert_eq!(remote_denied.status(), StatusCode::FORBIDDEN);

    let host = remote_server.service.clone();
    host.update_clipboard_settings(
        AccessScope::Local,
        meridian_core::models::ClipboardSettingsPatch {
            sharing_enabled: Some(true),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let local_identity = meridian_core::models::ClientIdentity {
        device_id: None,
        name: "本机".to_string(),
        local: true,
    };
    host.create_clipboard_item(
        AccessScope::Local,
        &local_identity,
        meridian_core::models::ClipboardCreateRequest {
            text: "private local".to_string(),
            shared: false,
        },
    )
    .await
    .unwrap();
    host.create_clipboard_item(
        AccessScope::Local,
        &local_identity,
        meridian_core::models::ClipboardCreateRequest {
            text: "shared local".to_string(),
            shared: true,
        },
    )
    .await
    .unwrap();

    let remote_created: Value = remote_server
        .client
        .post(format!("{}/api/clipboard", remote_server.base))
        .bearer_auth("clip-secret")
        .json(&json!({"text": "https://example.com/from-phone", "shared": false}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(remote_created["shared"], true);
    assert_eq!(remote_created["sourceName"], "固定令牌设备");
    let remote_id = remote_created["id"].as_str().unwrap().to_string();

    let remote_list: Value = remote_server
        .client
        .get(format!("{}/api/clipboard", remote_server.base))
        .bearer_auth("clip-secret")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(remote_list["total"], 2);
    assert!(remote_list["items"]
        .as_array()
        .unwrap()
        .iter()
        .all(|item| item["shared"] == true));
    let remote_patch = remote_server
        .client
        .patch(format!("{}/api/clipboard/{remote_id}", remote_server.base))
        .bearer_auth("clip-secret")
        .json(&json!({"pinned": true}))
        .send()
        .await
        .unwrap();
    assert_eq!(remote_patch.status(), StatusCode::FORBIDDEN);
    let remote_settings_patch = remote_server
        .client
        .patch(format!("{}/api/clipboard/settings", remote_server.base))
        .bearer_auth("clip-secret")
        .json(&json!({"sharingEnabled": false}))
        .send()
        .await
        .unwrap();
    assert_eq!(remote_settings_patch.status(), StatusCode::FORBIDDEN);
    let remote_delete = remote_server
        .client
        .delete(format!("{}/api/clipboard/{remote_id}", remote_server.base))
        .bearer_auth("clip-secret")
        .send()
        .await
        .unwrap();
    assert_eq!(remote_delete.status(), StatusCode::FORBIDDEN);
    let remote_clear = remote_server
        .client
        .delete(format!("{}/api/clipboard", remote_server.base))
        .bearer_auth("clip-secret")
        .send()
        .await
        .unwrap();
    assert_eq!(remote_clear.status(), StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn file_crud_library_scan_and_write_security_over_http() {
    let server = start_server(None, 20).await;

    let mkdir = server
        .client
        .post(format!("{}/api/files/mkdir", server.base))
        .json(&json!({"path": "", "name": "Docs"}))
        .send()
        .await
        .unwrap();
    assert_eq!(mkdir.status(), StatusCode::OK);
    assert!(server.root.join("Docs").is_dir());
    let duplicate_folder = server
        .client
        .post(format!("{}/api/files/mkdir", server.base))
        .json(&json!({"path": "", "name": "Docs"}))
        .send()
        .await
        .unwrap();
    assert_eq!(duplicate_folder.status(), StatusCode::CONFLICT);

    let uploaded = server
        .client
        .post(url_with(
            &server.base,
            "/api/files/upload",
            &[("path", "Docs"), ("name", "note.txt")],
        ))
        .body(b"hello upload".to_vec())
        .send()
        .await
        .unwrap();
    assert_eq!(uploaded.status(), StatusCode::OK);
    let uploaded_json: Value = uploaded.json().await.unwrap();
    assert_eq!(uploaded_json["path"], "Docs/note.txt");
    assert_eq!(uploaded_json["size"], 12);
    assert_eq!(
        std::fs::read_to_string(server.root.join("Docs/note.txt")).unwrap(),
        "hello upload"
    );
    let duplicate_upload = server
        .client
        .post(url_with(
            &server.base,
            "/api/files/upload",
            &[("path", "Docs"), ("name", "note.txt")],
        ))
        .body(b"no overwrite".to_vec())
        .send()
        .await
        .unwrap();
    assert_eq!(duplicate_upload.status(), StatusCode::CONFLICT);
    let overwrite_upload = server
        .client
        .post(url_with(
            &server.base,
            "/api/files/upload",
            &[("path", "Docs"), ("name", "note.txt"), ("overwrite", "1")],
        ))
        .body(b"hello overwrite".to_vec())
        .send()
        .await
        .unwrap();
    assert_eq!(overwrite_upload.status(), StatusCode::OK);
    assert_eq!(
        std::fs::read_to_string(server.root.join("Docs/note.txt")).unwrap(),
        "hello overwrite"
    );

    let read_text: Value = server
        .client
        .get(url_with(
            &server.base,
            "/api/files/text",
            &[("path", "Docs/note.txt")],
        ))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(read_text["content"], "hello overwrite");

    let created_text = server
        .client
        .post(format!("{}/api/files/text", server.base))
        .json(&json!({"path": "Docs/plan.md", "content": "# Plan", "overwrite": false}))
        .send()
        .await
        .unwrap();
    assert_eq!(created_text.status(), StatusCode::OK);
    let duplicate_text = server
        .client
        .post(format!("{}/api/files/text", server.base))
        .json(&json!({"path": "Docs/plan.md", "content": "nope", "overwrite": false}))
        .send()
        .await
        .unwrap();
    assert_eq!(duplicate_text.status(), StatusCode::CONFLICT);
    let plan: Value = server
        .client
        .get(url_with(
            &server.base,
            "/api/files/text",
            &[("path", "Docs/plan.md")],
        ))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let updated_text = server
        .client
        .post(format!("{}/api/files/text", server.base))
        .json(&json!({"path": "Docs/plan.md", "content": "# Plan v2", "overwrite": true, "expectedVersion": plan["version"]}))
        .send()
        .await
        .unwrap();
    assert_eq!(updated_text.status(), StatusCode::OK);
    assert_eq!(
        std::fs::read_to_string(server.root.join("Docs/plan.md")).unwrap(),
        "# Plan v2"
    );

    let renamed: Value = server
        .client
        .post(format!("{}/api/files/rename", server.base))
        .json(&json!({"path": "Docs/note.txt", "newName": "renamed.txt"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(renamed["path"], "Docs/renamed.txt");
    assert!(server.root.join("Docs/renamed.txt").is_file());
    assert!(!server.root.join("Docs/note.txt").exists());

    // Add media files, then trigger a directory scan and verify the library
    // surfaces unlinked files as file-backed items with stable detail lookups.
    std::fs::write(server.root.join("Docs/photo.jpg"), [1u8, 2, 3]).unwrap();
    std::fs::write(server.root.join("Docs/clip.mp4"), [4u8, 5, 6]).unwrap();
    let scan: Value = server
        .client
        .post(format!("{}/api/library/scan", server.base))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(scan["files"].as_u64().unwrap() >= 3);
    assert!(scan["mediaFiles"].as_u64().unwrap() >= 2);
    let scanned_library: Value = server
        .client
        .get(url_with(
            &server.base,
            "/api/library",
            &[("q", "photo"), ("category", "image"), ("limit", "20")],
        ))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(scanned_library["total"], 1);
    let file_item = &scanned_library["items"][0];
    assert_eq!(file_item["origin"], "file");
    assert_eq!(file_item["extractor"], "本地文件");
    assert_eq!(file_item["category"], "image");
    assert_eq!(file_item["fileRel"], "Docs/photo.jpg");
    let file_item_id = file_item["id"].as_i64().unwrap();
    assert!(file_item_id < 0);
    let file_detail: Value = server
        .client
        .get(format!("{}/api/library/{file_item_id}", server.base))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(file_detail["origin"], "file");
    assert_eq!(file_detail["fileRel"], "Docs/photo.jpg");
    let local_only: Value = server
        .client
        .get(url_with(
            &server.base,
            "/api/library",
            &[("extractor", "本地文件"), ("limit", "50")],
        ))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(local_only["items"]
        .as_array()
        .unwrap()
        .iter()
        .all(|item| item["origin"] == "file"));
    assert!(local_only["extractors"]
        .as_array()
        .unwrap()
        .iter()
        .any(|facet| facet["name"] == "本地文件"));

    let deleted: Value = server
        .client
        .delete(url_with(
            &server.base,
            "/api/files",
            &[("path", "Docs/renamed.txt")],
        ))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(deleted["removed"], true);
    assert!(!server.root.join("Docs/renamed.txt").exists());
    let missing_raw = server
        .client
        .get(url_with(
            &server.base,
            "/api/files/raw",
            &[("path", "Docs/renamed.txt")],
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(missing_raw.status(), StatusCode::NOT_FOUND);
    let delete_root = server
        .client
        .delete(url_with(&server.base, "/api/files", &[("path", "")]))
        .send()
        .await
        .unwrap();
    assert_eq!(delete_root.status(), StatusCode::FORBIDDEN);
    let deleted_folder = server
        .client
        .delete(url_with(&server.base, "/api/files", &[("path", "Docs")]))
        .send()
        .await
        .unwrap();
    assert_eq!(deleted_folder.status(), StatusCode::OK);
    assert!(!server.root.join("Docs").exists());

    // Mutations live inside the auth layer: no header and query tokens fail.
    let protected = start_server(Some("files-secret"), 20).await;
    let unauth_mkdir = protected
        .client
        .post(format!("{}/api/files/mkdir", protected.base))
        .json(&json!({"path": "", "name": "Nope"}))
        .send()
        .await
        .unwrap();
    assert_eq!(unauth_mkdir.status(), StatusCode::UNAUTHORIZED);
    let query_token_upload = protected
        .client
        .post(url_with(
            &protected.base,
            "/api/files/upload",
            &[("path", ""), ("name", "x.txt"), ("token", "files-secret")],
        ))
        .body(b"nope".to_vec())
        .send()
        .await
        .unwrap();
    assert_eq!(query_token_upload.status(), StatusCode::UNAUTHORIZED);
    let authed_mkdir = protected
        .client
        .post(format!("{}/api/files/mkdir", protected.base))
        .bearer_auth("files-secret")
        .json(&json!({"path": "", "name": "Allowed"}))
        .send()
        .await
        .unwrap();
    assert_eq!(authed_mkdir.status(), StatusCode::OK);

    // Remote callers can mutate inside shared roots but never escape or delete
    // a root itself.
    let remote =
        start_server_with_access(Some("files-secret"), 20, Some(AccessScope::Remote)).await;
    let remote_mkdir = remote
        .client
        .post(format!("{}/api/files/mkdir", remote.base))
        .bearer_auth("files-secret")
        .json(&json!({"path": "", "name": "RemoteDocs"}))
        .send()
        .await
        .unwrap();
    assert_eq!(remote_mkdir.status(), StatusCode::OK);
    let remote_outside = remote
        .client
        .post(format!("{}/api/files/mkdir", remote.base))
        .bearer_auth("files-secret")
        .json(&json!({
            "path": remote.root.to_string_lossy(),
            "name": "Escape"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(remote_outside.status(), StatusCode::FORBIDDEN);
    let remote_delete_root = remote
        .client
        .delete(url_with(&remote.base, "/api/files", &[("path", "")]))
        .bearer_auth("files-secret")
        .send()
        .await
        .unwrap();
    assert_eq!(remote_delete_root.status(), StatusCode::FORBIDDEN);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_uploads_publish_exactly_one_complete_file() {
    let server = start_server(None, 20).await;
    for round in 0..100 {
        let name = format!("collision-{round}.dat");
        let url = url_with(&server.base, "/api/files/upload", &[("name", &name)]);
        let send = |value: u8| server.client.post(&url).body(vec![value; 64 * 1024]).send();
        let responses = tokio::join!(send(1), send(2), send(3), send(4));
        let mut success = None;
        for (i, r) in [responses.0, responses.1, responses.2, responses.3]
            .into_iter()
            .enumerate()
        {
            match r.unwrap().status() {
                StatusCode::OK => assert!(
                    success.replace(i as u8 + 1).is_none(),
                    "multiple publishers in round {round}"
                ),
                StatusCode::CONFLICT => {}
                status => panic!("unexpected upload status {status}"),
            }
        }
        assert_eq!(
            std::fs::read(server.root.join(name)).unwrap(),
            vec![success.unwrap(); 64 * 1024]
        );
    }
    assert!(
        !std::fs::read_dir(&server.root).unwrap().flatten().any(|f| f
            .file_name()
            .to_string_lossy()
            .starts_with(".meridian-upload-"))
    );
}

#[tokio::test]
async fn text_versions_json_expansion_and_multibyte_names_round_trip() {
    let server = start_server(None, 20).await;
    let path = format!("{}.txt", "字".repeat(90));
    let url = url_with(&server.base, "/api/files/text", &[("path", &path)]);
    let save = |body: Value| {
        server
            .client
            .post(format!("{}/api/files/text", server.base))
            .json(&body)
            .send()
    };
    let content = "\"".repeat(2 * 1024 * 1024);
    assert_eq!(
        save(json!({"path":path,"content":content}))
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    let read: Value = server
        .client
        .get(&url)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(read["content"], content);
    let version = &read["version"];
    assert!(version.is_string());
    for (body, expected) in [
        (
            json!({"path":path,"content":"","overwrite":true}),
            StatusCode::CONFLICT,
        ),
        (
            json!({"path":path,"content":"first","overwrite":true,"expectedVersion":version}),
            StatusCode::OK,
        ),
        (
            json!({"path":path,"content":"stale","overwrite":true,"expectedVersion":version}),
            StatusCode::CONFLICT,
        ),
    ] {
        assert_eq!(save(body).await.unwrap().status(), expected);
    }
    assert_eq!(
        std::fs::read_to_string(server.root.join(&path)).unwrap(),
        "first"
    );
    let rename = server
        .client
        .post(format!("{}/api/files/rename", server.base))
        .json(&json!({"path":path,"newName":"ok.txt"}))
        .send()
        .await
        .unwrap();
    assert_eq!(rename.status(), StatusCode::OK);
}

#[tokio::test]
async fn file_pagination_matches_full_sort_and_preview_sequence() {
    let server = start_server(None, 20).await;
    for i in 0..230 {
        std::fs::write(server.root.join(format!("file-{i}.txt")), "a").unwrap();
    }
    let get = |query: &str| {
        server
            .client
            .get(format!("{}/api/files{query}", server.base))
            .send()
    };
    let full: Value = get("").await.unwrap().json().await.unwrap();
    let mut joined = Vec::new();
    for offset in [0, 100, 200] {
        let body: Value = get(&format!("?offset={offset}&limit=100&navigation=true"))
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(body["matched"], full["total"]);
        assert_eq!(body["previewPaths"].as_array().unwrap().len(), 230);
        joined.extend_from_slice(body["entries"].as_array().unwrap());
    }
    assert_eq!(joined, *full["entries"].as_array().unwrap());
    for i in [0, 99, 100, 229] {
        let page: Value = get(&format!(
            "?offset={i}&limit=1&navigation=true&around=file-{i}.txt"
        ))
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
        assert_eq!(page["previewIndex"], i);
        assert_eq!(page["previewTotal"], 230);
        assert_eq!(page["previewPaths"].as_array().unwrap().len(), 33);
        for (slot, index) in [(15, (i + 229) % 230), (16, i), (17, (i + 1) % 230)] {
            assert_eq!(page["previewPaths"][slot], format!("file-{index}.txt"));
        }
    }
    let search = || get("/search?q=unique");
    assert_eq!(
        search().await.unwrap().json::<Value>().await.unwrap()["total"],
        0
    );
    server
        .service
        .upload_file_scoped(AccessScope::Local, "", "unique.txt", false, vec![42])
        .await
        .unwrap();
    assert_eq!(
        search().await.unwrap().json::<Value>().await.unwrap()["total"],
        1
    );
    let fresh: Value = get("?limit=1").await.unwrap().json().await.unwrap();
    assert_eq!(fresh["total"], 232);
    std::fs::write(server.root.join("file-0.txt"), "updated").unwrap();
    let updated: Value = get("?refresh=true&limit=2")
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(updated["entries"][1]["size"], 7);
}

#[tokio::test]
async fn device_permissions_are_enforced_live_and_survive_reopen() {
    use meridian_core::platform::share::{DevicePermissions, ShareDeviceStore};
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("root");
    let data = temp.path().join("state");
    let mut config = CoreConfig::new(&root, &data);
    config.discover_tools = false;
    let service = AppService::new(config).await.unwrap();
    let store = ShareDeviceStore::open(&data);
    let device = store.create(Some("guest")).unwrap();
    let mut opts = ServerOptions::embedded("");
    opts.port = 0;
    opts.token = None;
    opts.share_devices = Some(store.clone());
    opts.access_mode = Some(AccessScope::Remote);
    let client = Client::builder()
        .default_headers(workspace_headers(service.workspace_id()))
        .build()
        .unwrap();
    let handle = spawn_server(service, opts).await.unwrap();
    let url = |p: &str| format!("{}/api/{p}", handle.base_url);
    let post = |p: &str| client.post(url(p)).bearer_auth(&device.token);
    let get = |p: &str| client.get(url(p)).bearer_auth(&device.token);
    let remove = || {
        client
            .delete(url("files?path=t.txt"))
            .bearer_auth(&device.token)
            .send()
    };
    let sys: Value = get("system").send().await.unwrap().json().await.unwrap();
    assert_eq!(sys["permissions"]["write"], false);
    assert_eq!(
        post("files/uploads")
            .json(&json!({}))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(sys["dataDir"], "");
    assert_eq!(get("files").send().await.unwrap().status(), StatusCode::OK);
    assert_eq!(
        post("files/upload?name=t.txt")
            .body("a")
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        get("clipboard").send().await.unwrap().status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        get("parse-items/unknown/attempts")
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    let mut permissions = DevicePermissions {
        write: true,
        ..Default::default()
    };
    store.set_permissions(&device.id, permissions).unwrap();
    assert_eq!(
        post("files/upload?name=t.txt")
            .body("a")
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    assert_eq!(remove().await.unwrap().status(), StatusCode::FORBIDDEN);
    permissions.downloads = true;
    store.set_permissions(&device.id, permissions).unwrap();
    let body =
        json!({"parseId":"unknown","downloadDir":"","path":"t.txt","duplicateToken":"missing"});
    assert_eq!(
        post("downloads/duplicates/refresh")
            .json(&body)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::CONFLICT
    );
    assert_eq!(
        post("downloads/duplicates/replace")
            .json(&body)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    permissions.delete = true;
    permissions.clipboard = true;
    store.set_permissions(&device.id, permissions).unwrap();
    assert_eq!(remove().await.unwrap().status(), StatusCode::OK);
    assert_eq!(
        get("clipboard").send().await.unwrap().status(),
        StatusCode::OK
    );
    assert_eq!(
        post("tools/install").send().await.unwrap().status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        ShareDeviceStore::open(&data).list()[0].permissions,
        permissions
    );
    handle.shutdown().await;
}

#[tokio::test]
async fn stale_file_confirmations_do_not_target_rebound_workspace() {
    let a = start_server(None, 20).await;
    let b = start_server(None, 20).await;
    for s in [&a, &b] {
        std::fs::write(s.root.join("same.txt"), "keep").unwrap();
    }
    let url = format!("{}/api/files?path=same.txt", b.base);
    for client in [&a.client, &Client::new()] {
        let rejected = client.delete(&url).send().await.unwrap();
        assert_eq!(rejected.status(), StatusCode::CONFLICT);
        assert_eq!(
            rejected.json::<Value>().await.unwrap()["code"],
            "workspace_changed"
        );
        assert_eq!(
            std::fs::read_to_string(b.root.join("same.txt")).unwrap(),
            "keep"
        );
    }
    let old: Value = a
        .client
        .get(format!("{}/api/files/text?path=same.txt", a.base))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let write=a.client.post(format!("{}/api/files/text",b.base)).json(&json!({"path":"same.txt","content":"wrong","expectedVersion":old["version"],"overwrite":true})).send().await.unwrap();
    assert_eq!(write.status(), StatusCode::CONFLICT);
    assert_eq!(
        std::fs::read_to_string(b.root.join("same.txt")).unwrap(),
        "keep"
    );
    assert_eq!(
        b.client.delete(&url).send().await.unwrap().status(),
        StatusCode::OK
    );
}

#[tokio::test]
async fn parse_settings_live_limits_diagnostics_and_permissions_over_http() {
    let server = start_server(None, 20).await;
    let local = &server.client;
    let url = |path: &str| format!("{}/api/{path}", server.base);
    let current: Value = local
        .get(url("system"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(current["parseConcurrency"], 3);
    assert_eq!(current["parseSiteConcurrency"], 2);
    assert_eq!(current["tools"]["phantomJs"]["available"], false);
    let patch = json!({"parseConcurrency":8,"parseSiteConcurrency":4,"parseTimeoutSecs":60,
        "parseSocketTimeoutSecs":20,"parseRetries":1,"parseRetryDelaysSecs":[1,3,5],"parseHistoryLimit":40});
    let updated = local
        .patch(url("settings"))
        .json(&patch)
        .send()
        .await
        .unwrap();
    assert_eq!(updated.status(), StatusCode::OK);
    for endpoint in ["settings", "system"] {
        let settings: Value = local
            .get(url(endpoint))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        for (key, want) in patch.as_object().unwrap() {
            assert_eq!(&settings[key], want);
        }
    }
    for invalid in [
        json!({"parseConcurrency":9}),
        json!({"parseConcurrency":0}),
        json!({"parseSiteConcurrency":5}),
        json!({"parseSiteConcurrency":0}),
        json!({"parseRetries":4}),
        json!({"parseSocketTimeoutSecs":9}),
        json!({"parseTimeoutSecs":301}),
        json!({"parseRetryDelaysSecs":[0,1,2]}),
        json!({"parseRetryDelaysSecs":[1,2]}),
        json!({"parseHistoryLimit":201}),
        json!({"parseSiteConcurrency":2,"parseConcurrency":99}),
    ] {
        let result = local
            .patch(url("settings"))
            .json(&invalid)
            .send()
            .await
            .unwrap();
        assert_eq!(result.status(), StatusCode::BAD_REQUEST, "{invalid}");
    }
    let remote = start_server_with_access(None, 20, Some(AccessScope::Remote)).await;
    let forbidden = remote
        .client
        .patch(format!("{}/api/settings", remote.base))
        .json(&patch)
        .send()
        .await
        .unwrap();
    assert_eq!(forbidden.status(), StatusCode::FORBIDDEN);
    assert_eq!(
        server
            .service
            .settings()
            .await
            .unwrap()
            .parser
            .parse_site_concurrency,
        4
    );
    let enqueued: Value = local
        .post(url("parse-items"))
        .json(&json!({"url":"https://example.invalid/network-always"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let id = enqueued[0]["id"].as_str().unwrap();
    let item = server.wait_parse(id, "error").await;
    assert_eq!(item["attempt"], 2);
    assert_eq!(item["errorKind"], "network_timeout");
    assert_eq!(item["parseEngine"], "yt-dlp");
    let history: Value = local
        .get(url(&format!("parse-items/{id}/attempts")))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(history.as_array().unwrap().len(), 2);
    assert_eq!(history[0]["attempt"], 2);
    assert_eq!(history[1]["errorKind"], "network_timeout");
    let counts: Value = local
        .get(url("parse-items"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(counts["counts"]["retryWait"], 0);
    assert_eq!(counts["counts"]["failed"], 1);
}

#[tokio::test]
async fn background_library_scans_return_a_snapshot_and_share_one_worker() {
    let server = start_server(None, 0).await;
    let root = &server.root;
    std::fs::write(root.join("old.txt"), "old").unwrap();
    let listing = format!("{}/api/library?background=true&overview=true", server.base);
    let before_scan: Value = server
        .client
        .get(&listing)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(before_scan["total"], 0);
    assert_eq!(before_scan["scan"]["running"], false);
    assert_eq!(before_scan["scan"]["runId"], 0);
    server.service.scan_library().await.unwrap();
    for i in 0..235 {
        std::fs::write(root.join(format!("new-{i}.jpg")), "new").unwrap();
    }
    let scan_url = format!("{}/api/library/scan", server.base);
    let background = format!("{scan_url}?background=true");
    let untouched: Value = server
        .client
        .get(&listing)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(untouched["total"], 1);
    assert_eq!(untouched["scan"]["running"], false);
    let bad = Client::new().post(&background).send().await.unwrap();
    assert_eq!(bad.status(), StatusCode::CONFLICT);
    // A writer delays the first batch. Neither starting the scan nor reading
    // the current WAL snapshot should have to wait for it.
    let lock = server
        .service
        .pool()
        .begin_with("BEGIN IMMEDIATE")
        .await
        .unwrap();
    let first = server
        .client
        .post(&background)
        .timeout(Duration::from_secs(2))
        .send()
        .await
        .unwrap();
    assert_eq!(first.status(), StatusCode::ACCEPTED);
    let progress: Value = first.json().await.unwrap();
    assert_eq!(progress["running"], true);
    let second: Value = server
        .client
        .post(&background)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(progress["runId"], second["runId"]);
    let snapshot: Value = server
        .client
        .get(&listing)
        .timeout(Duration::from_secs(2))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(snapshot["total"], 1);
    assert_eq!(snapshot["scan"]["running"], true);
    assert_eq!(snapshot["scan"]["runId"], progress["runId"]);
    let live: Value = server
        .client
        .get(&scan_url)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(live["running"], true);
    assert_eq!(live["indexed"], 0);
    lock.rollback().await.unwrap();
    let result = server.service.ensure_library_scanned().await.unwrap();
    assert_eq!(result.files, 236);
    let done: Value = server
        .client
        .get(&scan_url)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(done["runId"], progress["runId"]);
    assert_eq!(done["running"], false);
    assert_eq!(done["indexed"], 236);
    assert_eq!(done["totalFiles"], 236);
    assert_eq!(done["mediaFiles"], 235);
    assert!(done["contentRevision"].as_u64().unwrap() > progress["revision"].as_u64().unwrap());
    let after: Value = server
        .client
        .get(&listing)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(after["total"], 236);
    assert_eq!(after["scan"], done);
    server.service.shutdown().await;
}

#[tokio::test]
async fn library_reads_are_snapshot_only_and_remote_cannot_control_media_sources() {
    let server = start_server_with_access(Some("read-secret"), 0, Some(AccessScope::Remote)).await;
    std::fs::write(server.root.join("snapshot.mp4"), b"video").unwrap();
    std::fs::write(server.root.join("snapshot.jpg"), b"image").unwrap();

    for path in ["/api/library", "/api/library?background=true&overview=true"] {
        let response = server
            .with_auth(server.client.get(format!("{}{path}", server.base)))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let body: Value = response.json().await.unwrap();
        assert_eq!(body["total"], 0);
        assert_eq!(body["scan"]["running"], false);
        assert_eq!(body["scan"]["runId"], 0);
    }
    let missing = server
        .with_auth(server.client.get(format!("{}/api/library/-1", server.base)))
        .send()
        .await
        .unwrap();
    assert_eq!(missing.status(), StatusCode::NOT_FOUND);
    let indexed: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM library_files")
        .fetch_one(server.service.pool())
        .await
        .unwrap();
    assert_eq!(indexed, 0);
    assert!(!server.service.library_scan_progress().running);

    for (method, path, body) in [
        ("GET", "/api/media/sources", None),
        ("PUT", "/api/media/sources", Some(json!({"paths": []}))),
        ("POST", "/api/media/index", Some(json!({"action": "scan"}))),
    ] {
        let mut request = server.with_auth(
            server
                .client
                .request(method.parse().unwrap(), format!("{}{path}", server.base)),
        );
        if let Some(body) = body {
            request = request.json(&body);
        }
        let response = request.send().await.unwrap();
        assert_eq!(response.status(), StatusCode::FORBIDDEN, "{method} {path}");
    }

    server.service.scan_library().await.unwrap();
    let snapshot: Value = server
        .with_auth(server.client.get(format!("{}/api/library", server.base)))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(snapshot["total"], 2);
    assert_eq!(snapshot["scan"]["running"], false);
    server.service.shutdown().await;
}

#[tokio::test]
async fn clipboard_pages_use_filtered_totals_and_preserve_visibility() {
    let server = start_server_with_access(Some("clip-page"), 30, Some(AccessScope::Remote)).await;
    let host = &server.service;
    let client = meridian_core::models::ClientIdentity {
        device_id: None,
        name: "host".into(),
        local: true,
    };
    for i in 0..25 {
        let item = host
            .create_clipboard_item(
                AccessScope::Local,
                &client,
                meridian_core::models::ClipboardCreateRequest {
                    text: format!("{} {i}", if i % 2 == 0 { "match" } else { "other" }),
                    shared: i != 24,
                },
            )
            .await
            .unwrap();
        if i == 0 {
            host.update_clipboard_item(
                AccessScope::Local,
                &item.id,
                meridian_core::models::ClipboardUpdateRequest {
                    pinned: Some(true),
                    shared: None,
                },
            )
            .await
            .unwrap();
        }
    }
    let page = |offset: u32| {
        server
            .client
            .get(format!(
                "{}/api/clipboard?q=MaTcH&limit=5&offset={offset}",
                server.base
            ))
            .bearer_auth("clip-page")
    };
    let mut seen = std::collections::HashSet::new();
    for (offset, expected) in [(0, 5), (5, 5), (10, 2), (15, 0)] {
        let data: Value = page(offset)
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(data["total"], 12);
        assert_eq!(data["limit"], 5);
        assert_eq!(data["offset"], offset);
        let rows = data["items"].as_array().unwrap();
        assert_eq!(rows.len(), expected);
        if offset == 0 {
            assert_eq!(rows[0]["text"], "match 0");
        }
        for row in rows {
            assert_eq!(row["shared"], true);
            assert_ne!(row["text"], "match 24");
            assert!(seen.insert(row["id"].as_str().unwrap().to_owned()));
        }
    }
    assert_eq!(seen.len(), 12);
    let local = host
        .list_clipboard_page(AccessScope::Local, Some("match"), Some(5), 10)
        .await
        .unwrap();
    assert_eq!((local.total, local.items.len()), (13, 3));
    host.update_clipboard_settings(
        AccessScope::Local,
        meridian_core::models::ClipboardSettingsPatch {
            sharing_enabled: Some(false),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let closed: Value = page(5).send().await.unwrap().json().await.unwrap();
    assert_eq!(closed["total"], 0);
    assert!(closed["items"].as_array().unwrap().is_empty());
    assert_eq!(closed["settings"]["sharingEnabled"], false);
    assert_eq!(
        server
            .client
            .post(format!("{}/api/clipboard", server.base))
            .bearer_auth("clip-page")
            .json(&json!({"text":"disabled"}))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    host.shutdown().await;
}

#[tokio::test]
async fn chunk_http_checks_workspace_size_hash_and_no_clobber() {
    let server = start_server_with_access(Some("token"), 20, Some(AccessScope::Remote)).await;
    let base = format!("{}/api/files/uploads", server.base);
    let sha = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
    let start = |name: &str, size: u64| {
        server
            .with_auth(server.client.post(&base))
            .json(&json!({"path":"","name":name,"size":size,"sha256":sha}))
    };
    assert_eq!(start("../bad", 3).send().await.unwrap().status(), 400);
    assert_eq!(
        start("big.mov", 32 * 1024 * 1024 * 1024 + 1)
            .send()
            .await
            .unwrap()
            .status(),
        400
    );
    assert_eq!(start("empty", 0).send().await.unwrap().status(), 400);
    assert_eq!(
        start("file", 3)
            .header("x-meridian-workspace", "gone")
            .send()
            .await
            .unwrap()
            .status(),
        409
    );
    let get_id = |value: Value| value["id"].as_str().unwrap().to_owned();
    let id = get_id(start("file", 3).send().await.unwrap().json().await.unwrap());
    let put = |id: &str, offset: u64, data: &str| {
        server
            .with_auth(server.client.put(format!("{base}/{id}?offset={offset}")))
            .body(data.to_owned())
            .send()
    };
    let finish = |id: &str| {
        server
            .with_auth(server.client.post(format!("{base}/{id}/complete")))
            .send()
    };
    assert_eq!(put(&id, 1, "ab").await.unwrap().status(), 409);
    assert_eq!(put(&id, 0, "ab").await.unwrap().status(), 400);
    assert_eq!(put(&id, 0, "abcd").await.unwrap().status(), 400);
    assert_eq!(put(&id, 0, "bad").await.unwrap().status(), 200);
    assert_eq!(finish(&id).await.unwrap().status(), 400);
    assert!(!server.root.join("file").exists());
    let id = get_id(start("file", 3).send().await.unwrap().json().await.unwrap());
    assert_eq!(put(&id, 0, "abc").await.unwrap().status(), 200);
    let target = server.root.join("file");
    std::fs::write(&target, "existing").unwrap();
    assert_eq!(finish(&id).await.unwrap().status(), 409);
    assert_eq!(std::fs::read(&target).unwrap(), b"existing");
    assert_eq!(
        server
            .with_auth(server.client.delete(format!("{base}/{id}")))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    assert_eq!(finish(&id).await.unwrap().status(), 404);
    let id = get_id(
        start("ok.txt", 3)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap(),
    );
    assert_eq!(put(&id, 0, "abc").await.unwrap().status(), 200);
    assert_eq!(finish(&id).await.unwrap().status(), 200);
    assert_eq!(std::fs::read(server.root.join("ok.txt")).unwrap(), b"abc");
}
