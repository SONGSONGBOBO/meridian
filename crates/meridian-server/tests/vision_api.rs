#![cfg(feature = "vision")]

use axum::{
    body::{to_bytes, Body},
    http::{Request, StatusCode},
    response::Response,
    Router,
};
use meridian_core::{
    models::{AccessScope, ServerMeta},
    AppService, CoreConfig,
};
use meridian_server::http::build_router;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::fs;
use std::io::{Cursor, Read};
use std::path::{Path, PathBuf};
use tempfile::TempDir;
use tower::ServiceExt;

struct Harness {
    tmp: TempDir,
    service: AppService,
    router: Router,
    workspace: String,
}

async fn harness(scope: AccessScope) -> Harness {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("share");
    let data = tmp.path().join("data");
    let mut config = CoreConfig::new(&root, &data);
    config.discover_tools = false;
    let service = AppService::new(config).await.unwrap();
    let workspace = service.workspace_id().to_string();
    let router = build_router(
        service.clone(),
        Some("host".to_string()),
        None,
        Some(scope),
        ServerMeta {
            host: "127.0.0.1".to_string(),
            port: 0,
            lan_urls: Vec::new(),
            token_required: true,
        },
        Vec::new(),
    );
    Harness {
        tmp,
        service,
        router,
        workspace,
    }
}

async fn close(harness: Harness) {
    harness.service.shutdown().await;
}

async fn raw_call(
    router: &Router,
    method: &str,
    path: &str,
    body: Body,
    content_type: Option<&str>,
    workspace: Option<&str>,
    token: Option<&str>,
) -> Response {
    let mut builder = Request::builder().method(method).uri(path);
    if let Some(content_type) = content_type {
        builder = builder.header("content-type", content_type);
    }
    if let Some(workspace) = workspace {
        builder = builder.header("x-meridian-workspace", workspace);
    }
    if let Some(token) = token {
        builder = builder.header("authorization", format!("Bearer {token}"));
    }
    router
        .clone()
        .oneshot(builder.body(body).unwrap())
        .await
        .unwrap()
}

async fn json_call(
    router: &Router,
    method: &str,
    path: &str,
    body: Option<Value>,
    workspace: Option<&str>,
    token: Option<&str>,
) -> (StatusCode, Value) {
    let (body, content_type) = match body {
        Some(body) => (Body::from(body.to_string()), Some("application/json")),
        None => (Body::empty(), None),
    };
    let response = raw_call(router, method, path, body, content_type, workspace, token).await;
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 32 * 1024 * 1024)
        .await
        .unwrap();
    let value = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap()
    };
    (status, value)
}

async fn response_json(response: Response) -> (StatusCode, Value) {
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 32 * 1024 * 1024)
        .await
        .unwrap();
    let value = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap()
    };
    (status, value)
}

fn crc32(bytes: &[u8]) -> u32 {
    let mut crc = 0xffff_ffffu32;
    for &byte in bytes {
        crc ^= u32::from(byte);
        for _ in 0..8 {
            let mask = (crc & 1).wrapping_neg();
            crc = (crc >> 1) ^ (0xedb8_8320 & mask);
        }
    }
    !crc
}

fn png_chunk(kind: &[u8; 4], data: &[u8]) -> Vec<u8> {
    let mut chunk = Vec::new();
    chunk.extend_from_slice(&(data.len() as u32).to_be_bytes());
    chunk.extend_from_slice(kind);
    chunk.extend_from_slice(data);
    let mut crc_input = kind.to_vec();
    crc_input.extend_from_slice(data);
    chunk.extend_from_slice(&crc32(&crc_input).to_be_bytes());
    chunk
}

fn png_file(width: u32, height: u32, seed: u8) -> Vec<u8> {
    let mut bytes = b"\x89PNG\r\n\x1a\n".to_vec();
    let mut ihdr = Vec::new();
    ihdr.extend_from_slice(&width.to_be_bytes());
    ihdr.extend_from_slice(&height.to_be_bytes());
    ihdr.extend_from_slice(&[8, 2, 0, 0, 0]);
    bytes.extend_from_slice(&png_chunk(b"IHDR", &ihdr));
    bytes.extend_from_slice(&png_chunk(b"IDAT", &[0x78, 0x9c, seed]));
    bytes.extend_from_slice(&png_chunk(b"IEND", &[]));
    bytes
}

fn jpeg_file(width: u16, height: u16) -> Vec<u8> {
    let mut bytes = vec![0xff, 0xd8];
    bytes.extend_from_slice(&[0xff, 0xc0, 0x00, 0x0b, 8]);
    bytes.extend_from_slice(&height.to_be_bytes());
    bytes.extend_from_slice(&width.to_be_bytes());
    bytes.extend_from_slice(&[1, 1, 0x11, 0]);
    bytes.extend_from_slice(&[0xff, 0xda, 0x00, 0x08, 1, 1, 0, 0, 0x3f, 0]);
    bytes.extend_from_slice(&[0x12, 0x34, 0xff, 0x00, 0x56, 0xff, 0xd9]);
    bytes
}

async fn create_project(harness: &Harness, name: &str, classes: Value) -> Value {
    let (status, project) = json_call(
        &harness.router,
        "POST",
        "/api/vision/projects",
        Some(json!({"name": name, "classes": classes})),
        Some(&harness.workspace),
        Some("host"),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{project}");
    project
}

async fn upload_image(
    harness: &Harness,
    project_id: &str,
    revision: u64,
    name: &str,
    group: Option<&str>,
    bytes: Vec<u8>,
) -> (StatusCode, Value) {
    let group_query = group
        .map(|group| format!("&group={group}"))
        .unwrap_or_default();
    let response = raw_call(
        &harness.router,
        "POST",
        &format!(
            "/api/vision/projects/{project_id}/images?revision={revision}&name={name}{group_query}"
        ),
        Body::from(bytes),
        Some("application/octet-stream"),
        Some(&harness.workspace),
        Some("host"),
    )
    .await;
    response_json(response).await
}

async fn save_image(
    harness: &Harness,
    project_id: &str,
    image_id: &str,
    revision: u64,
    boxes: Value,
    reviewed: bool,
) -> (StatusCode, Value) {
    json_call(
        &harness.router,
        "PUT",
        &format!("/api/vision/projects/{project_id}/images/{image_id}"),
        Some(json!({"revision": revision, "boxes": boxes, "reviewed": reviewed})),
        Some(&harness.workspace),
        Some("host"),
    )
    .await
}

fn project_directory(data_dir: &Path, project_id: &str) -> PathBuf {
    let roots = fs::read_dir(data_dir.join("vision-v1"))
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .collect::<Vec<_>>();
    assert_eq!(roots.len(), 1);
    roots[0].join(project_id)
}

fn zip_entries(bytes: Vec<u8>) -> BTreeMap<String, Vec<u8>> {
    let mut archive = zip::ZipArchive::new(Cursor::new(bytes)).unwrap();
    let mut entries = BTreeMap::new();
    for index in 0..archive.len() {
        let mut file = archive.by_index(index).unwrap();
        let mut data = Vec::new();
        file.read_to_end(&mut data).unwrap();
        entries.insert(file.name().to_string(), data);
    }
    entries
}

fn contains_temp_file(root: &Path) -> bool {
    let Ok(entries) = fs::read_dir(root) else {
        return false;
    };
    for entry in entries {
        let entry = entry.unwrap();
        if entry.file_name().to_string_lossy().ends_with(".tmp") {
            return true;
        }
        if entry.file_type().unwrap().is_dir() && contains_temp_file(&entry.path()) {
            return true;
        }
    }
    false
}

#[tokio::test]
async fn project_and_image_crud_enforces_revisions_duplicates_and_bounds() {
    let h = harness(AccessScope::Local).await;
    let created = create_project(&h, "Demo", json!(["player", "enemy"])).await;
    let project_id = created["id"].as_str().unwrap().to_string();
    assert_eq!(project_id.len(), 32);
    assert!(project_id
        .bytes()
        .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)));
    assert_eq!(created["revision"], 1);
    assert_eq!(created["classes"], json!(["player", "enemy"]));

    let (status, listing) = json_call(
        &h.router,
        "GET",
        "/api/vision/projects",
        None,
        None,
        Some("host"),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(listing["projects"][0]["count"], 0);
    assert!(listing["pythonConfigured"].is_boolean());
    assert!(listing["jevConfigured"].is_boolean());

    let project_path = format!("/api/vision/projects/{project_id}");
    let (status, jobs) = json_call(
        &h.router,
        "GET",
        &format!("{project_path}/train"),
        None,
        None,
        Some("host"),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(jobs, json!({"jobs": []}));
    let missing_job = "f".repeat(32);
    let (status, _) = json_call(
        &h.router,
        "POST",
        &format!("{project_path}/train/{missing_job}/cancel"),
        None,
        Some(&h.workspace),
        Some("host"),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = json_call(
        &h.router,
        "GET",
        &format!("{project_path}/train/{missing_job}/model"),
        None,
        None,
        Some("host"),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    let (status, _) = json_call(
        &h.router,
        "PUT",
        &project_path,
        Some(json!({"revision": 1, "name": "Demo", "classes": ["enemy", "player"]})),
        Some(&h.workspace),
        Some("host"),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    let (status, conflict) = json_call(
        &h.router,
        "PUT",
        &project_path,
        Some(json!({"revision": 99, "name": "Demo", "classes": ["player", "enemy", "scene"]})),
        Some(&h.workspace),
        Some("host"),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(conflict["code"], "revision_conflict");

    let (status, updated) = json_call(
        &h.router,
        "PUT",
        &project_path,
        Some(json!({"revision": 1, "name": "Demo 2", "classes": ["player", "enemy", "scene"]})),
        Some(&h.workspace),
        Some("host"),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(updated["revision"], 2);

    let png = png_file(64, 48, 1);
    let response = raw_call(
        &h.router,
        "POST",
        &format!("{project_path}/images?revision=2&name=shot.png"),
        Body::from(png.clone()),
        Some("image/png"),
        None,
        Some("host"),
    )
    .await;
    let (status, body) = response_json(response).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["code"], "workspace_changed");

    let (status, uploaded) = upload_image(&h, &project_id, 2, "shot.png", None, png.clone()).await;
    assert_eq!(status, StatusCode::OK, "{uploaded}");
    assert_eq!(uploaded["revision"], 3);
    let image_id = uploaded["image"]["id"].as_str().unwrap().to_string();
    assert_eq!(uploaded["image"]["group"], image_id);
    assert_eq!(uploaded["image"]["width"], 64);
    assert_eq!(uploaded["image"]["height"], 48);
    assert_eq!(uploaded["image"]["reviewed"], false);
    assert_eq!(uploaded["image"]["boxes"], json!([]));

    let (status, duplicate) =
        upload_image(&h, &project_id, 3, "again.png", Some("other"), png.clone()).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(duplicate["code"], "duplicate_image");

    let response = raw_call(
        &h.router,
        "GET",
        &format!("{project_path}/images/{image_id}"),
        Body::empty(),
        None,
        None,
        Some("host"),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()["content-type"], "image/png");
    assert_eq!(
        to_bytes(response.into_body(), 1024 * 1024).await.unwrap(),
        png
    );

    let (status, saved) = save_image(
        &h,
        &project_id,
        &image_id,
        3,
        json!([{"classId": 2, "x": 0.5, "y": 0.5, "w": 0.2, "h": 0.2}]),
        true,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{saved}");
    assert_eq!(saved["revision"], 4);
    assert_eq!(saved["image"]["reviewed"], true);

    let (status, _) = save_image(
        &h,
        &project_id,
        &image_id,
        4,
        json!([{"classId": 0, "x": 0.95, "y": 0.5, "w": 0.2, "h": 0.2}]),
        true,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    let (status, unreviewed) = save_image(&h, &project_id, &image_id, 4, json!([]), false).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(unreviewed["revision"], 5);

    let (status, _) = json_call(
        &h.router,
        "DELETE",
        &format!("{project_path}/images/{image_id}?revision=4"),
        None,
        Some(&h.workspace),
        Some("host"),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    let (status, deleted_image) = json_call(
        &h.router,
        "DELETE",
        &format!("{project_path}/images/{image_id}?revision=5"),
        None,
        Some(&h.workspace),
        Some("host"),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(deleted_image["revision"], 6);

    let (status, _) = json_call(
        &h.router,
        "DELETE",
        &format!("{project_path}?revision=5"),
        None,
        Some(&h.workspace),
        Some("host"),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    let (status, _) = json_call(
        &h.router,
        "DELETE",
        &format!("{project_path}?revision=6"),
        None,
        Some(&h.workspace),
        Some("host"),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _) = json_call(&h.router, "GET", &project_path, None, None, Some("host")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    close(h).await;
}

#[tokio::test]
async fn local_access_and_workspace_precondition_are_enforced() {
    let remote = harness(AccessScope::Remote).await;
    let (status, body) = json_call(
        &remote.router,
        "GET",
        "/api/vision/projects",
        None,
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(body["code"], "forbidden");
    let (status, _) = json_call(
        &remote.router,
        "GET",
        "/api/vision/projects",
        None,
        None,
        Some("host"),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _) = json_call(
        &remote.router,
        "POST",
        "/api/vision/projects",
        Some(json!({"name": "Remote", "classes": ["player"]})),
        Some(&remote.workspace),
        Some("host"),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    close(remote).await;

    let local = harness(AccessScope::Local).await;
    let (status, _) = json_call(
        &local.router,
        "GET",
        "/api/vision/projects",
        None,
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, _) = json_call(
        &local.router,
        "GET",
        "/api/vision/projects",
        None,
        None,
        Some("host"),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, body) = json_call(
        &local.router,
        "POST",
        "/api/vision/projects",
        Some(json!({"name": "Local", "classes": ["player"]})),
        None,
        Some("host"),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["code"], "workspace_changed");
    let (status, _) = json_call(
        &local.router,
        "POST",
        "/api/vision/projects",
        Some(json!({"name": "Local", "classes": ["player"]})),
        Some("wrong"),
        Some("host"),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    let (status, body) = json_call(
        &local.router,
        "POST",
        "/api/vision/jev",
        Some(json!({"facts": [], "candidates": [], "consent": true})),
        None,
        Some("host"),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["code"], "workspace_changed");
    let created = create_project(&local, "Local", json!(["player"])).await;
    assert_eq!(created["revision"], 1);
    close(local).await;
}

#[tokio::test]
async fn dataset_export_splits_reviewed_groups_and_omits_fake_validation() {
    let h = harness(AccessScope::Local).await;
    let project = create_project(&h, "Dataset", json!(["player", "enemy"])).await;
    let project_id = project["id"].as_str().unwrap().to_string();

    let mut revision = 1u64;
    let mut ids = Vec::new();
    for (index, group) in ["alpha", "beta", "gamma"].iter().enumerate() {
        let (status, uploaded) = upload_image(
            &h,
            &project_id,
            revision,
            &format!("{group}.png"),
            Some(group),
            png_file(64, 48, index as u8 + 1),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{uploaded}");
        revision = uploaded["revision"].as_u64().unwrap();
        ids.push(uploaded["image"]["id"].as_str().unwrap().to_string());
    }

    let (status, reviewed) = save_image(
        &h,
        &project_id,
        &ids[0],
        revision,
        json!([{"classId": 0, "x": 0.5, "y": 0.5, "w": 0.2, "h": 0.2}]),
        true,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{reviewed}");
    revision = reviewed["revision"].as_u64().unwrap();
    let (status, reviewed) = save_image(&h, &project_id, &ids[1], revision, json!([]), true).await;
    assert_eq!(status, StatusCode::OK, "{reviewed}");

    let response = raw_call(
        &h.router,
        "GET",
        &format!("/api/vision/projects/{project_id}/dataset"),
        Body::empty(),
        None,
        None,
        Some("host"),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()["content-type"], "application/zip");
    let bytes = to_bytes(response.into_body(), 32 * 1024 * 1024)
        .await
        .unwrap()
        .to_vec();
    let entries = zip_entries(bytes);
    let yaml = String::from_utf8(entries["data.yaml"].clone()).unwrap();
    assert!(yaml.contains("train: images/train"));
    assert!(yaml.contains("val: images/val"));
    assert!(yaml.contains("nc: 2"));
    assert!(yaml.contains("\"player\""));
    assert!(entries.contains_key(&format!("images/train/{}.png", ids[0])));
    assert!(entries.contains_key(&format!("labels/train/{}.txt", ids[0])));
    assert!(entries.contains_key(&format!("images/val/{}.png", ids[1])));
    assert!(entries.contains_key(&format!("labels/val/{}.txt", ids[1])));
    assert_eq!(
        String::from_utf8(entries[&format!("labels/train/{}.txt", ids[0])].clone()).unwrap(),
        "0 0.5 0.5 0.2 0.2\n"
    );
    assert!(entries[&format!("labels/val/{}.txt", ids[1])].is_empty());
    assert!(!entries.keys().any(|name| name.contains(&ids[2])));

    let single = create_project(&h, "Single", json!(["player"])).await;
    let single_id = single["id"].as_str().unwrap().to_string();
    let (_, uploaded) = upload_image(
        &h,
        &single_id,
        1,
        "only.png",
        Some("only"),
        png_file(64, 48, 9),
    )
    .await;
    let image_id = uploaded["image"]["id"].as_str().unwrap().to_string();
    let (status, _) = save_image(&h, &single_id, &image_id, 2, json!([]), true).await;
    assert_eq!(status, StatusCode::OK);
    let response = raw_call(
        &h.router,
        "GET",
        &format!("/api/vision/projects/{single_id}/dataset"),
        Body::empty(),
        None,
        None,
        Some("host"),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    let bytes = to_bytes(response.into_body(), 32 * 1024 * 1024)
        .await
        .unwrap()
        .to_vec();
    let entries = zip_entries(bytes);
    let yaml = String::from_utf8(entries["data.yaml"].clone()).unwrap();
    assert!(!yaml.contains("val:"));
    assert!(entries.contains_key(&format!("images/train/{image_id}.png")));
    assert!(entries.contains_key(&format!("labels/train/{image_id}.txt")));
    assert!(!entries.keys().any(|name| name.contains("/val/")));
    close(h).await;
}

#[tokio::test]
async fn invalid_images_paths_and_oversized_bodies_are_rejected() {
    let h = harness(AccessScope::Local).await;
    let project = create_project(&h, "Validation", json!(["player"])).await;
    let project_id = project["id"].as_str().unwrap().to_string();

    let forged_png = png_file(64, 48, 1)[..33].to_vec();
    let (status, body) = upload_image(&h, &project_id, 1, "bad.png", None, forged_png).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["code"], "bad_request");

    let forged_jpeg = vec![
        0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 8, 0, 24, 0, 32, 1, 1, 0x11, 0,
    ];
    let (status, _) = upload_image(&h, &project_id, 1, "bad.jpg", None, forged_jpeg).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    let oversized = vec![0u8; 9 * 1024 * 1024];
    let (status, body) = upload_image(&h, &project_id, 1, "large.png", None, oversized).await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(body["code"], "payload_too_large");

    let jpeg = jpeg_file(32, 24);
    let (status, uploaded) =
        upload_image(&h, &project_id, 1, "shot.jpg", Some("take-1"), jpeg.clone()).await;
    assert_eq!(status, StatusCode::OK, "{uploaded}");
    assert_eq!(uploaded["image"]["width"], 32);
    assert_eq!(uploaded["image"]["height"], 24);
    assert_eq!(uploaded["image"]["group"], "take-1");
    let image_id = uploaded["image"]["id"].as_str().unwrap();
    let response = raw_call(
        &h.router,
        "GET",
        &format!("/api/vision/projects/{project_id}/images/{image_id}"),
        Body::empty(),
        None,
        None,
        Some("host"),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()["content-type"], "image/jpeg");
    assert_eq!(
        to_bytes(response.into_body(), 1024 * 1024).await.unwrap(),
        jpeg
    );

    for invalid in ["not-an-id", &"A".repeat(32)] {
        let (status, _) = json_call(
            &h.router,
            "GET",
            &format!("/api/vision/projects/{invalid}"),
            None,
            None,
            Some("host"),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
    }
    assert!(!h.service.root().join("vision-v1").exists());
    close(h).await;
}

#[tokio::test]
async fn concurrent_revision_writes_commit_once_and_leave_no_temp_files() {
    let h = harness(AccessScope::Local).await;
    let project = create_project(&h, "Initial", json!(["player"])).await;
    let project_id = project["id"].as_str().unwrap().to_string();
    let path = format!("/api/vision/projects/{project_id}");
    let first = json_call(
        &h.router,
        "PUT",
        &path,
        Some(json!({"revision": 1, "name": "First", "classes": ["player"]})),
        Some(&h.workspace),
        Some("host"),
    );
    let second = json_call(
        &h.router,
        "PUT",
        &path,
        Some(json!({"revision": 1, "name": "Second", "classes": ["player"]})),
        Some(&h.workspace),
        Some("host"),
    );
    let ((status_a, _), (status_b, _)) = tokio::join!(first, second);
    let statuses = [status_a, status_b];
    assert_eq!(
        statuses
            .iter()
            .filter(|status| **status == StatusCode::OK)
            .count(),
        1
    );
    assert_eq!(
        statuses
            .iter()
            .filter(|status| **status == StatusCode::CONFLICT)
            .count(),
        1
    );
    let (status, project) = json_call(&h.router, "GET", &path, None, None, Some("host")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(project["revision"], 2);
    assert!(matches!(project["name"].as_str(), Some("First" | "Second")));
    let dir = project_directory(h.service.data_dir(), &project_id);
    assert!(!contains_temp_file(&dir));
    close(h).await;
}

#[tokio::test]
async fn cached_inference_and_image_fetch_do_not_reread_project_metadata() {
    let h = harness(AccessScope::Local).await;
    let project = create_project(&h, "Cache", json!(["player"])).await;
    let project_id = project["id"].as_str().unwrap().to_string();
    let (status, uploaded) = upload_image(
        &h,
        &project_id,
        1,
        "frame.png",
        Some("take"),
        png_file(64, 48, 3),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let image_id = uploaded["image"]["id"].as_str().unwrap().to_string();

    let (status, _) = json_call(
        &h.router,
        "GET",
        &format!("/api/vision/projects/{project_id}"),
        None,
        None,
        Some("host"),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let dir = project_directory(h.service.data_dir(), &project_id);
    fs::write(dir.join("project.json"), b"{broken").unwrap();

    let response = raw_call(
        &h.router,
        "GET",
        &format!("/api/vision/projects/{project_id}/images/{image_id}"),
        Body::empty(),
        None,
        None,
        Some("host"),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);

    let missing_image = "f".repeat(32);
    let (status, body) = json_call(
        &h.router,
        "POST",
        &format!("/api/vision/projects/{project_id}/infer"),
        Some(json!({
            "imageId": missing_image,
            "ocr": true,
            "confidence": 0.5
        })),
        Some(&h.workspace),
        Some("host"),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body}");
    assert_eq!(body["code"], "not_found");
    close(h).await;
}

#[tokio::test]
async fn projects_are_scoped_by_shared_root() {
    let tmp = tempfile::tempdir().unwrap();
    let data = tmp.path().join("data");
    let root_a = tmp.path().join("share-a");
    let root_b = tmp.path().join("share-b");

    let mut config_a = CoreConfig::new(&root_a, &data);
    config_a.discover_tools = false;
    let service_a = AppService::new(config_a).await.unwrap();
    let workspace_a = service_a.workspace_id().to_string();
    let router_a = build_router(
        service_a.clone(),
        Some("host".to_string()),
        None,
        Some(AccessScope::Local),
        ServerMeta {
            host: "127.0.0.1".to_string(),
            port: 0,
            lan_urls: Vec::new(),
            token_required: true,
        },
        Vec::new(),
    );
    let (status, project) = json_call(
        &router_a,
        "POST",
        "/api/vision/projects",
        Some(json!({"name": "Scoped", "classes": ["player"]})),
        Some(&workspace_a),
        Some("host"),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let project_id = project["id"].as_str().unwrap().to_string();
    drop(router_a);
    service_a.shutdown().await;
    drop(service_a);

    let mut config_b = CoreConfig::new(&root_b, &data);
    config_b.discover_tools = false;
    let service_b = AppService::new(config_b).await.unwrap();
    let router_b = build_router(
        service_b.clone(),
        Some("host".to_string()),
        None,
        Some(AccessScope::Local),
        ServerMeta {
            host: "127.0.0.1".to_string(),
            port: 0,
            lan_urls: Vec::new(),
            token_required: true,
        },
        Vec::new(),
    );
    let (status, listing) = json_call(
        &router_b,
        "GET",
        "/api/vision/projects",
        None,
        None,
        Some("host"),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(listing["projects"], json!([]));
    let (status, _) = json_call(
        &router_b,
        "GET",
        &format!("/api/vision/projects/{project_id}"),
        None,
        None,
        Some("host"),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    drop(router_b);
    service_b.shutdown().await;
}

#[tokio::test]
async fn reparse_project_directory_is_rejected() {
    let h = harness(AccessScope::Local).await;
    let project = create_project(&h, "Reparse", json!(["player"])).await;
    let project_id = project["id"].as_str().unwrap().to_string();
    let dir = project_directory(h.service.data_dir(), &project_id);
    let vision_root = dir.parent().unwrap();
    let link_id = "b".repeat(32);
    let outside = h.tmp.path().join("outside-project");
    fs::create_dir_all(&outside).unwrap();
    fs::write(
        outside.join("project.json"),
        serde_json::to_vec(&json!({
            "id": link_id,
            "name": "Outside",
            "revision": 1,
            "classes": ["player"],
            "images": []
        }))
        .unwrap(),
    )
    .unwrap();
    let link = vision_root.join(&link_id);
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&outside, &link).unwrap();
    }
    #[cfg(windows)]
    {
        if std::os::windows::fs::symlink_dir(&outside, &link).is_err() {
            close(h).await;
            return;
        }
    }
    let (status, body) = json_call(
        &h.router,
        "GET",
        &format!("/api/vision/projects/{link_id}"),
        None,
        None,
        Some("host"),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    assert_eq!(body["code"], "forbidden");
    close(h).await;
}
