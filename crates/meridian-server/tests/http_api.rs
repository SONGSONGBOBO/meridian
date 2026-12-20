use meridian_core::{AppService, CoreConfig};
use meridian_core::models::{AccessScope, SettingsPatch, SharedRootInput};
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

fn fake_bin() -> PathBuf {
    if let Ok(value) = std::env::var("MERIDIAN_FAKE_YTDLP") {
        return PathBuf::from(value);
    }
    let name = if cfg!(windows) {
        "meridian-fake-ytdlp.exe"
    } else {
        "meridian-fake-ytdlp"
    };
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../target/debug")
        .join(name);
    path.canonicalize().unwrap_or(path)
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
        client: Client::builder().timeout(Duration::from_secs(10)).build().unwrap(),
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
            if let Some(item) = response["items"].as_array().unwrap().iter().find(|i| i["id"] == id) {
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
                .with_auth(self.client.get(format!("{}/api/history/downloads", self.base)))
                .send()
                .await
                .unwrap()
                .json::<Value>()
                .await
                .unwrap();
            if let Some(item) = history["items"].as_array().unwrap().iter().find(|i| i["id"] == job_id) {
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
    let health = client.get(format!("{}/api/health", server.base)).send().await.unwrap();
    assert_eq!(health.status(), StatusCode::OK);
    assert_eq!(health.json::<Value>().await.unwrap()["status"], "ok");

    for path in [
        "/api/system",
        "/api/system/dirs",
        "/api/files",
        "/api/downloads",
        "/api/overview",
    ] {
        let response = client.get(format!("{}{}", server.base, path)).send().await.unwrap();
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
        .get(url_with(&server.base, "/api/files", &[("token", "s3cret-token")]))
        .send()
        .await
        .unwrap();
    assert_eq!(denied_api_query.status(), StatusCode::UNAUTHORIZED);
    let denied_write_query = client
        .patch(url_with(&server.base, "/api/settings", &[("token", "s3cret-token")]))
        .json(&json!({ "maxConcurrentDownloads": 2 }))
        .send()
        .await
        .unwrap();
    assert_eq!(denied_write_query.status(), StatusCode::UNAUTHORIZED);
    std::fs::write(server.root.join("query-token.txt"), "query token works for media").unwrap();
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
    assert_eq!(malformed_json.json::<Value>().await.unwrap()["code"], "bad_request");

    // Embedded SPA + SPA fallback + JSON 404 for unknown API routes.
    let index = client.get(format!("{}/", server.base)).send().await.unwrap();
    assert_eq!(index.status(), StatusCode::OK);
    assert!(index.headers()["content-security-policy"].to_str().unwrap().contains("default-src 'self'"));
    assert!(index.headers()["content-security-policy"].to_str().unwrap().contains("frame-ancestors 'none'"));
    assert!(index.text().await.unwrap().contains("Meridian"));
    let spa_route = client.get(format!("{}/downloads", server.base)).send().await.unwrap();
    assert_eq!(spa_route.status(), StatusCode::OK);
    let missing_asset = client.get(format!("{}/assets/nope.js", server.base)).send().await.unwrap();
    assert_eq!(missing_asset.status(), StatusCode::NOT_FOUND);
    let missing_api = client.get(format!("{}/api/nope", server.base)).send().await.unwrap();
    assert_eq!(missing_api.status(), StatusCode::NOT_FOUND);
    assert_eq!(missing_api.json::<Value>().await.unwrap()["code"], "not_found");

    // CORS: exact dev origin allowed, other origins not blessed.
    let allowed = client
        .request(reqwest::Method::OPTIONS, format!("{}/api/system", server.base))
        .header("Origin", "http://localhost:1420")
        .header("Access-Control-Request-Method", "GET")
        .header("Access-Control-Request-Headers", "authorization")
        .send()
        .await
        .unwrap();
    assert!(allowed.status().is_success());
    assert_eq!(
        allowed.headers().get("access-control-allow-origin").and_then(|v| v.to_str().ok()),
        Some("http://localhost:1420")
    );
    let denied = client
        .request(reqwest::Method::OPTIONS, format!("{}/api/system", server.base))
        .header("Origin", "https://evil.example")
        .header("Access-Control-Request-Method", "GET")
        .send()
        .await
        .unwrap();
    assert!(denied.headers().get("access-control-allow-origin").is_none());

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
    assert!(rejected.is_err(), "non-loopback server without a token must not start");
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
        .get(url_with(&server.base, "/api/files", &[("path", ""), ("sort", "name-asc")]))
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
        .get(url_with(&server.base, "/api/files/raw", &[("path", "hello.txt")]))
        .send()
        .await
        .unwrap();
    assert_eq!(raw.status(), StatusCode::OK);
    assert_eq!(raw.headers()[CONTENT_TYPE], "text/plain; charset=utf-8");
    assert!(raw.headers()[CONTENT_DISPOSITION].to_str().unwrap().starts_with("inline;"));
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
    let disposition = chinese.headers()[CONTENT_DISPOSITION].to_str().unwrap().to_string();
    assert!(disposition.starts_with("attachment;"));
    assert!(disposition.contains("filename*=UTF-8''"));
    assert!(disposition.contains("%E4%BD%A0%E5%A5%BD"));
    assert_eq!(chinese.text().await.unwrap(), "你好，世界");

    // Range requests (video seeking).
    let partial = server
        .client
        .get(url_with(&server.base, "/api/files/raw", &[("path", "video.mp4")]))
        .header(RANGE, "bytes=10-29")
        .send()
        .await
        .unwrap();
    assert_eq!(partial.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(partial.headers()[CONTENT_TYPE], "video/mp4");
    assert_eq!(partial.headers()[CONTENT_RANGE], "bytes 10-29/1024");
    assert_eq!(partial.headers()["accept-ranges"], "bytes");
    assert_eq!(partial.bytes().await.unwrap().as_ref(), &video_bytes[10..30]);

    let suffix = server
        .client
        .get(url_with(&server.base, "/api/files/raw", &[("path", "video.mp4")]))
        .header(RANGE, "bytes=-16")
        .send()
        .await
        .unwrap();
    assert_eq!(suffix.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(suffix.headers()[CONTENT_RANGE], "bytes 1008-1023/1024");
    assert_eq!(suffix.bytes().await.unwrap().as_ref(), &video_bytes[1008..1024]);

    let invalid = server
        .client
        .get(url_with(&server.base, "/api/files/raw", &[("path", "video.mp4")]))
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
        .get(url_with(&server.base, "/api/files", &[("path", "@locations")]))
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
        .get(url_with(&server.base, "/api/files/raw", &[("path", "../secret.txt")]))
        .send()
        .await
        .unwrap();
    assert_eq!(raw_traversal.status(), StatusCode::FORBIDDEN);
    let missing = server
        .client
        .get(url_with(&server.base, "/api/files/raw", &[("path", "missing.txt")]))
        .send()
        .await
        .unwrap();
    assert_eq!(missing.status(), StatusCode::NOT_FOUND);
    let dir_raw = server
        .client
        .get(url_with(&server.base, "/api/files/raw", &[("path", "Docs")]))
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
    assert_eq!(added.json::<Value>().await.unwrap()["tags"][0]["name"], "旅行");
    let duplicate = server
        .client
        .post(format!("{}/api/files/tags/add", server.base))
        .json(&json!({"path": "hello.txt", "name": "旅行"}))
        .send()
        .await
        .unwrap();
    assert_eq!(duplicate.json::<Value>().await.unwrap()["tags"].as_array().unwrap().len(), 1);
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
        .get(url_with(&server.base, "/api/files", &[("path", ""), ("tag", "旅行")]))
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
    assert!(removed.json::<Value>().await.unwrap()["tags"].as_array().unwrap().is_empty());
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
        .get(url_with(&server.base, "/api/files/search", &[("path", ""), ("q", "NOTES")]))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(search["items"][0]["path"], "Docs/notes.md");
    let empty_search = server
        .client
        .get(url_with(&server.base, "/api/files/search", &[("path", ""), ("q", "  ")]))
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
    assert_eq!(bad_url.json::<Value>().await.unwrap()["code"], "bad_request");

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
    assert_eq!(enqueued[0]["status"], "queued");
    let ready = server.wait_parse(&parse_id, "ready").await;
    assert_eq!(ready["info"]["sourceId"], "alpha");
    assert_eq!(ready["info"]["suggestedStem"], "Meridian Demo - Demo clip alpha [alpha]");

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
    assert_eq!(blocked_body["details"]["items"][0]["fileName"], "Old Cut [alpha].mp4");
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
    assert_eq!(archived["fileName"], "Meridian Demo - Demo clip alpha [alpha].mp4");
    assert_eq!(archived["fileRel"], "Downloads/Meridian Demo - Demo clip alpha [alpha].mp4");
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
        .get(url_with(&server.base, "/api/files/raw", &[("path", file_rel)]))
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
        .get(url_with(&server.base, "/api/files", &[("path", "Downloads"), ("tag", "收藏")]))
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
        .get(url_with(&server.base, "/api/library", &[("q", "alpha"), ("limit", "10")]))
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
    let events = server
        .client
        .get(format!("{}/api/events", server.base))
        .send()
        .await
        .unwrap();
    assert_eq!(events.status(), StatusCode::OK);
    assert!(events.headers()[CONTENT_TYPE].to_str().unwrap().starts_with("text/event-stream"));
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
    assert_eq!(parse_history_after["items"][0]["downloadStatus"], Value::Null);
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
    server.wait_parse(fail2[0]["id"].as_str().unwrap(), "error").await;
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
        assert_eq!(response.json::<Value>().await.unwrap()["code"], code, "{bad}");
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
            assert!(archived["fileRel"].as_str().unwrap().starts_with("Downloads/"));
        } else {
            // Downloading to "" saves directly in the shared root.
            assert!(!archived["fileRel"].as_str().unwrap().contains('/'));
            assert!(server.root.join(archived["fileRel"].as_str().unwrap()).is_file());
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
    assert_eq!(local["fileName"], "Meridian Demo - Demo clip hist-two [hist-two].mp4");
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
        .get(url_with(&server.base, "/api/files", &[("path", "@locations")]))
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
