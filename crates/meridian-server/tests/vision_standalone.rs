#![cfg(feature = "vision-standalone")]

use meridian_server::standalone;
use reqwest::{
    header::{ACCESS_CONTROL_ALLOW_ORIGIN, CONTENT_TYPE, ORIGIN},
    Client, Method, StatusCode,
};
use serde_json::{json, Value};
use std::ffi::{OsStr, OsString};
use std::process::Command;
use std::sync::Mutex;
use std::time::Duration;

static ENV_LOCK: Mutex<()> = Mutex::new(());

#[tokio::test]
async fn standalone_deployment_exports_only_model_and_validates_warmup() {
    use sha2::{Digest, Sha256};
    use std::fs;
    use std::io::Cursor;
    let data = tempfile::tempdir().unwrap();
    let host = standalone::spawn(data.path().to_path_buf(), 0, None, vec![])
        .await
        .unwrap();
    let client = http_client(Duration::from_secs(10));
    let system: Value = client
        .get(format!("{}/api/system", host.base_url))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let workspace = system["workspaceId"].as_str().unwrap();
    let base = format!("{}/api/vision/projects", host.base_url);
    let projects: Value = client
        .get(&base)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    for name in ["onnx", "ocr", "python", "burn", "burnPretrained"] {
        assert!(projects["backends"][name].is_boolean());
    }
    assert_eq!(projects["binaryFrames"], true);
    let project: Value = client
        .post(&base)
        .header("X-Meridian-Workspace", workspace)
        .json(&json!({"name":"test","classes":["target"]}))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let id = project["id"].as_str().unwrap();
    let frame_url = format!("{base}/{id}/infer/frame");
    let frame_request = |options: Value| {
        client
            .post(&frame_url)
            .query(&[("options", options.to_string())])
    };
    let valid = json!({"modelId":"00000000000000000000000000000000","ocr":false,"confidence":0.3,"backend":"onnx"});
    let jpeg = vec![255u8, 216, 255, 219];
    let missing_header = frame_request(valid.clone())
        .header(CONTENT_TYPE, "image/jpeg")
        .body(jpeg.clone())
        .send()
        .await
        .unwrap();
    assert_eq!(missing_header.status(), StatusCode::CONFLICT);
    let missing_model = frame_request(valid.clone())
        .header(CONTENT_TYPE, "image/jpeg")
        .header("X-Meridian-Workspace", workspace)
        .body(jpeg.clone())
        .send()
        .await
        .unwrap();
    assert_eq!(missing_model.status(), StatusCode::NOT_FOUND);
    for (options, mime, bytes, expected) in [
        (
            valid.clone(),
            "image/jpeg",
            vec![0u8; 8 * 1024 * 1024 + 1],
            StatusCode::PAYLOAD_TOO_LARGE,
        ),
        (
            valid.clone(),
            "image/jpeg",
            vec![0u8; 10],
            StatusCode::BAD_REQUEST,
        ),
        (
            valid,
            "application/json",
            jpeg.clone(),
            StatusCode::BAD_REQUEST,
        ),
        (
            json!({"ocr":true,"frame":"abc","confidence":0.4}),
            "image/jpeg",
            jpeg.clone(),
            StatusCode::BAD_REQUEST,
        ),
        (
            json!({"ocr":true,"imageId":id,"confidence":0.4}),
            "image/jpeg",
            jpeg.clone(),
            StatusCode::BAD_REQUEST,
        ),
        (
            json!({"ocr":true,"confidence":0.5,"roi":{"x":3,"y":0.5,"w":0.2,"h":0.3}}),
            "image/jpeg",
            jpeg,
            StatusCode::BAD_REQUEST,
        ),
    ] {
        let invalid = frame_request(options)
            .header(CONTENT_TYPE, mime)
            .header("X-Meridian-Workspace", workspace)
            .body(bytes)
            .send()
            .await
            .unwrap();
        assert_eq!(invalid.status(), expected);
    }
    let warmup_url = format!("{base}/{id}/warmup");
    let rejected = client
        .post(&warmup_url)
        .json(&json!({"ocr":true}))
        .send()
        .await
        .unwrap();
    assert_eq!(rejected.status(), StatusCode::CONFLICT);
    for invalid in [
        json!({"ocr":false}),
        json!({"ocr":true,"frame":"abcd"}),
        json!({"ocr":true,"path":"a.onnx"}),
    ] {
        let rejected = client
            .post(&warmup_url)
            .header("X-Meridian-Workspace", workspace)
            .json(&invalid)
            .send()
            .await
            .unwrap();
        assert_eq!(rejected.status(), StatusCode::BAD_REQUEST);
    }
    let namespace = fs::read_dir(data.path().join("vision-v1"))
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    let job_id = "e".repeat(32);
    let run = namespace.join(id).join("runs").join(&job_id);
    fs::create_dir_all(&run).unwrap();
    let job = json!({"id":job_id,"projectId":id,"classes":["target"],"status":"succeeded","revision":1,
        "epoch":1,"epochs":1,"trainCount":1,"valCount":1,"createdAt":2,"message":"private training detail","metrics":{}});
    fs::write(run.join("job.json"), job.to_string()).unwrap();
    fs::write(run.join("input.json"), "private snapshot").unwrap();
    fs::write(run.join("best.pt"), b"source").unwrap();
    fs::write(run.join("best.onnx"), b"graph").unwrap();
    let manifest = json!({"schema":1,"format":"yolo-detect-v1","imgsz":320,"opset":17,"classes":["target"],
        "sha256":format!("{:x}",Sha256::digest(b"graph")),
        "sourceSha256":format!("{:x}",Sha256::digest(b"source"))});
    fs::write(run.join("best.onnx.json"), manifest.to_string()).unwrap();
    let model_url = format!("{base}/{id}/train/{job_id}/model");
    let download = client
        .get(format!("{model_url}?format=runtime"))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    assert_eq!(download.headers()[CONTENT_TYPE], "application/zip");
    let bytes = download.bytes().await.unwrap();
    let mut zip = zip::ZipArchive::new(Cursor::new(bytes)).unwrap();
    assert_eq!(zip.len(), 5);
    for file in zip.file_names() {
        assert!(file.starts_with("vision-v1/"));
        assert!(!file.contains(id));
        assert!(
            file.ends_with("/images/")
                || file.ends_with("/project.json")
                || file.ends_with("/job.json")
                || file.ends_with("/best.onnx")
                || file.ends_with("/best.onnx.json")
        );
    }
    let target = tempfile::tempdir().unwrap();
    zip.extract(target.path()).unwrap();
    let target_host = standalone::spawn(target.path().to_owned(), 0, None, vec![])
        .await
        .unwrap();
    let target_url = format!("{}/api/vision/projects", target_host.base_url);
    let projects: Value = client
        .get(&target_url)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let imported = &projects["projects"][0];
    assert_eq!(imported["count"], 0);
    let imported_id = imported["id"].as_str().unwrap();
    let history: Value = client
        .get(format!("{target_url}/{imported_id}/train"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(history["jobs"][0]["hasOnnx"], true);
    assert_eq!(history["jobs"][0]["hasModel"], false);
    fs::write(run.join("best.pt"), "modified source").unwrap();
    let invalid = client
        .get(format!("{model_url}?format=onnx"))
        .send()
        .await
        .unwrap();
    assert_eq!(invalid.status(), StatusCode::CONFLICT);
    target_host.shutdown().await;
    host.shutdown().await;
}

fn http_client(timeout: Duration) -> Client {
    Client::builder()
        .no_proxy()
        .timeout(timeout)
        .build()
        .unwrap()
}

fn port_from_base_url(base_url: &str) -> u16 {
    base_url
        .strip_prefix("http://127.0.0.1:")
        .unwrap()
        .parse()
        .unwrap()
}

#[tokio::test]
async fn standalone_http_is_loopback_authenticated_and_isolated() {
    let tmp = tempfile::tempdir().unwrap();
    let data_dir = tmp.path().join("vision-data");
    let base = standalone::spawn(
        data_dir.clone(),
        0,
        Some("test-token".to_string()),
        vec!["http://localhost:1420".to_string()],
    )
    .await
    .unwrap();
    assert!(base.base_url.starts_with("http://127.0.0.1:"));
    let port = port_from_base_url(&base.base_url);
    assert!(data_dir.join("vision-v1").is_dir());
    assert!(!data_dir.join("meridian.sqlite").exists());
    let base_url = base.base_url.clone();
    let client = http_client(Duration::from_secs(5));

    for path in ["/", "/vision"] {
        let response = client
            .get(format!("{base_url}{path}"))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK, "{path}");
        assert!(response
            .headers()
            .get(CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .is_some_and(|value| value.starts_with("text/html")));
    }

    let health = client
        .get(format!("{base_url}/api/health"))
        .send()
        .await
        .unwrap();
    assert_eq!(health.status(), StatusCode::OK);
    let health_json: Value = health.json().await.unwrap();
    assert_eq!(health_json["status"], "ok");

    let unauthorized = client
        .get(format!("{base_url}/api/system"))
        .send()
        .await
        .unwrap();
    assert_eq!(unauthorized.status(), StatusCode::UNAUTHORIZED);
    let wrong_token = client
        .get(format!("{base_url}/api/system"))
        .bearer_auth("wrong")
        .send()
        .await
        .unwrap();
    assert_eq!(wrong_token.status(), StatusCode::UNAUTHORIZED);
    let query_token = client
        .get(format!("{base_url}/api/system?token=test-token"))
        .send()
        .await
        .unwrap();
    assert_eq!(query_token.status(), StatusCode::UNAUTHORIZED);

    let system_response = client
        .get(format!("{base_url}/api/system"))
        .bearer_auth("test-token")
        .send()
        .await
        .unwrap();
    assert_eq!(system_response.status(), StatusCode::OK);
    let system: Value = system_response.json().await.unwrap();
    let workspace_id = system["workspaceId"].as_str().unwrap().to_string();
    assert!(!workspace_id.is_empty());
    assert_eq!(system["visionEnabled"], true);
    assert_eq!(system["visionStandalone"], true);
    assert_eq!(system["localAccess"], true);
    assert_eq!(system["platform"], std::env::consts::OS);
    assert!(system["version"].is_string());
    assert_eq!(system["server"]["host"], "127.0.0.1");
    assert_eq!(system["server"]["port"], port);
    assert_eq!(system["server"]["lanUrls"], json!([]));
    assert_eq!(system["server"]["tokenRequired"], true);
    assert!(system.get("dataDir").is_none());
    assert!(system.get("shareRoot").is_none());
    assert!(!system.to_string().contains("test-token"));

    let projects = client
        .get(format!("{base_url}/api/vision/projects"))
        .bearer_auth("test-token")
        .send()
        .await
        .unwrap();
    assert_eq!(projects.status(), StatusCode::OK);
    let projects: Value = projects.json().await.unwrap();
    assert_eq!(projects["projects"], json!([]));
    assert!(projects["pythonConfigured"].is_boolean());
    assert!(projects["jevConfigured"].is_boolean());

    let create_url = format!("{base_url}/api/vision/projects");
    let create_body = json!({"name": "Standalone", "classes": ["player"]});
    let without_workspace = client
        .post(create_url.as_str())
        .bearer_auth("test-token")
        .json(&create_body)
        .send()
        .await
        .unwrap();
    assert_eq!(without_workspace.status(), StatusCode::CONFLICT);
    let conflict: Value = without_workspace.json().await.unwrap();
    assert_eq!(conflict["code"], "workspace_changed");
    let with_wrong_workspace = client
        .post(create_url.as_str())
        .bearer_auth("test-token")
        .header("x-meridian-workspace", "wrong")
        .json(&create_body)
        .send()
        .await
        .unwrap();
    assert_eq!(with_wrong_workspace.status(), StatusCode::CONFLICT);
    let created = client
        .post(create_url.as_str())
        .bearer_auth("test-token")
        .header("x-meridian-workspace", &workspace_id)
        .json(&create_body)
        .send()
        .await
        .unwrap();
    assert_eq!(created.status(), StatusCode::OK);
    let project: Value = created.json().await.unwrap();
    let project_id = project["id"].as_str().unwrap();
    assert_eq!(project_id.len(), 32);
    let project_response = client
        .get(format!("{base_url}/api/vision/projects/{project_id}"))
        .bearer_auth("test-token")
        .send()
        .await
        .unwrap();
    assert_eq!(project_response.status(), StatusCode::OK);

    for path in [
        "/api/files",
        "/api/settings",
        "/api/share-groups",
        "/api/vision/not-a-route",
    ] {
        let response = client
            .get(format!("{base_url}{path}"))
            .bearer_auth("test-token")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::NOT_FOUND, "{path}");
        let body: Value = response.json().await.unwrap();
        assert_eq!(body["code"], "not_found", "{path}");
    }
    let unsupported_method = client
        .post(format!("{base_url}/api/files"))
        .bearer_auth("test-token")
        .send()
        .await
        .unwrap();
    assert_eq!(unsupported_method.status(), StatusCode::METHOD_NOT_ALLOWED);

    let allowed_origin = "http://localhost:1420";
    let allowed = client
        .get(format!("{base_url}/api/system"))
        .bearer_auth("test-token")
        .header(ORIGIN, allowed_origin)
        .send()
        .await
        .unwrap();
    assert_eq!(
        allowed
            .headers()
            .get(ACCESS_CONTROL_ALLOW_ORIGIN)
            .and_then(|value| value.to_str().ok()),
        Some(allowed_origin)
    );
    let denied = client
        .get(format!("{base_url}/api/system"))
        .bearer_auth("test-token")
        .header(ORIGIN, "https://not-allowed.example")
        .send()
        .await
        .unwrap();
    assert!(denied.headers().get(ACCESS_CONTROL_ALLOW_ORIGIN).is_none());

    let preflight = client
        .request(Method::OPTIONS, create_url.as_str())
        .header(ORIGIN, allowed_origin)
        .header("access-control-request-method", "POST")
        .header(
            "access-control-request-headers",
            "authorization, content-type, x-meridian-workspace",
        )
        .send()
        .await
        .unwrap();
    assert!(preflight.status() == StatusCode::OK || preflight.status() == StatusCode::NO_CONTENT);
    assert_eq!(
        preflight
            .headers()
            .get(ACCESS_CONTROL_ALLOW_ORIGIN)
            .and_then(|value| value.to_str().ok()),
        Some(allowed_origin)
    );

    assert!(!data_dir.join("meridian.sqlite").exists());
    base.shutdown().await;
    let after_shutdown = http_client(Duration::from_millis(500))
        .get(format!("{base_url}/api/health"))
        .send()
        .await;
    assert!(after_shutdown.is_err());
}

#[tokio::test]
async fn standalone_without_token_allows_loopback_and_reports_no_token() {
    let tmp = tempfile::tempdir().unwrap();
    let server = standalone::spawn(tmp.path().join("data"), 0, None, Vec::new())
        .await
        .unwrap();
    let response = http_client(Duration::from_secs(5))
        .get(format!("{}/api/system", server.base_url))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let system: Value = response.json().await.unwrap();
    assert_eq!(system["localAccess"], true);
    assert_eq!(system["server"]["tokenRequired"], false);
    server.shutdown().await;
}

#[test]
fn default_data_dir_uses_explicit_override_and_ignores_integrated_paths() {
    let _lock = ENV_LOCK.lock().unwrap_or_else(|error| error.into_inner());
    let keys = [
        "MERIDIAN_VISION_DATA_DIR",
        "MERIDIAN_DATA_DIR",
        "MERIDIAN_ROOT",
    ];
    let saved: Vec<(_, Option<OsString>)> = keys
        .iter()
        .map(|key| (*key, std::env::var_os(key)))
        .collect();

    let tmp = tempfile::tempdir().unwrap();
    let normal_data = tmp.path().join("normal-data");
    let normal_root = tmp.path().join("normal-root");
    let expected_default = tmp.path().join("explicit-vision-data");
    std::env::set_var("MERIDIAN_DATA_DIR", &normal_data);
    std::env::set_var("MERIDIAN_ROOT", &normal_root);
    std::env::remove_var("MERIDIAN_VISION_DATA_DIR");
    let fallback = standalone::default_data_dir();
    assert_ne!(fallback, normal_data);
    assert_eq!(
        fallback.file_name(),
        Some(OsStr::new("com.meridian.vision"))
    );

    std::env::set_var("MERIDIAN_VISION_DATA_DIR", &expected_default);
    assert_eq!(standalone::default_data_dir(), expected_default);

    for (key, value) in saved {
        match value {
            Some(value) => std::env::set_var(key, value),
            None => std::env::remove_var(key),
        }
    }
}

#[test]
fn standalone_cli_rejects_non_loopback_host() {
    let exe = env!("CARGO_BIN_EXE_meridian-server");
    let tmp = tempfile::tempdir().unwrap();
    let data_dir = tmp.path().join("should-not-start");
    let output = Command::new(exe)
        .arg("--host")
        .arg("0.0.0.0")
        .arg("--port")
        .arg("0")
        .arg("--data-dir")
        .arg(&data_dir)
        .arg("--token")
        .arg("secret")
        .output()
        .unwrap();
    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("回环") || stderr.contains("127.0.0.1"));
    assert!(!data_dir.join("vision-v1").exists());
}
