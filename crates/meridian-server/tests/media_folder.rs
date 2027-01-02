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

async fn send(router: &Router, uri: &str, token: Option<&str>) -> (axum::http::StatusCode, Value) {
    let mut request = Request::builder().method("GET").uri(uri);
    if let Some(token) = token {
        request = request.header("authorization", format!("Bearer {token}"));
    }
    let response = router
        .clone()
        .oneshot(request.body(Body::empty()).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    let body = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    (status, body)
}

fn entry_names(page: &Value) -> Vec<&str> {
    page["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["name"].as_str().unwrap())
        .collect()
}

#[tokio::test]
async fn folder_filters_media_kind_and_defaults_to_nonempty_videos() {
    let tmp = TempDir::new().unwrap();
    let svc = service(&tmp).await;
    let root = svc.root().to_path_buf();
    let mixed = root.join("mixed");
    fs::create_dir(&mixed).unwrap();
    fs::write(mixed.join("第2集.mp4"), b"video").unwrap();
    fs::write(mixed.join("第10集.MKV"), b"video").unwrap();
    fs::write(mixed.join("空视频.mp4"), b"").unwrap();
    fs::write(mixed.join("歌曲2.mp3"), b"audio").unwrap();
    fs::write(mixed.join("歌曲10.FLAC"), b"audio").unwrap();
    fs::write(mixed.join("空音频.wav"), b"").unwrap();
    fs::write(mixed.join("封面.jpg"), b"image").unwrap();
    fs::write(mixed.join("说明.txt"), b"text").unwrap();
    let nested = mixed.join("子目录");
    fs::create_dir(&nested).unwrap();
    fs::write(nested.join("嵌套.mp4"), b"video").unwrap();
    fs::write(nested.join("嵌套.mp3"), b"audio").unwrap();
    let app = router(&svc, Some("secret"), AccessScope::Remote);

    let default_uri = format!("/api/media/folder?{}", query(&[("path", "mixed")]));
    let (status, default_page) = send(&app, &default_uri, Some("secret")).await;
    assert_eq!(status, 200);
    assert_eq!(default_page["matched"], 2);
    assert_eq!(default_page["total"], 9);
    assert_eq!(default_page["filtered"], true);
    assert_eq!(default_page["sort"], "name-asc");
    assert_eq!(entry_names(&default_page), ["第2集.mp4", "第10集.MKV"]);
    assert!(default_page.get("previewIndex").is_none());
    assert!(default_page.get("previewPaths").is_none());

    let video_uri = format!(
        "/api/media/folder?{}",
        query(&[("path", "mixed"), ("kind", "video")])
    );
    let (status, video_page) = send(&app, &video_uri, Some("secret")).await;
    assert_eq!(status, 200);
    assert_eq!(video_page["matched"], default_page["matched"]);
    assert_eq!(video_page["entries"], default_page["entries"]);

    let audio_uri = format!(
        "/api/media/folder?{}",
        query(&[("path", "mixed"), ("kind", "audio")])
    );
    let (status, audio_page) = send(&app, &audio_uri, Some("secret")).await;
    assert_eq!(status, 200);
    assert_eq!(audio_page["matched"], 2);
    assert_eq!(audio_page["total"], 9);
    assert_eq!(entry_names(&audio_page), ["歌曲2.mp3", "歌曲10.FLAC"]);
    assert!(audio_page["entries"]
        .as_array()
        .unwrap()
        .iter()
        .all(|entry| {
            entry["kind"] == "audio"
                && entry["isDir"] == false
                && entry["size"].as_u64().unwrap() > 0
        }));
    svc.shutdown().await;
}

#[tokio::test]
async fn folder_audio_pagination_uses_filtered_order_for_anchor_and_offset() {
    let tmp = TempDir::new().unwrap();
    let svc = service(&tmp).await;
    let dir = svc.root().join("audio");
    fs::create_dir(&dir).unwrap();
    for track in 1..=65 {
        fs::write(dir.join(format!("曲目{track}.mp3")), b"audio").unwrap();
    }
    for frame in 1..=5 {
        fs::write(dir.join(format!("画面{frame}.mp4")), b"video").unwrap();
    }
    fs::write(dir.join("空曲目.mp3"), b"").unwrap();
    fs::write(dir.join("封面.jpg"), b"image").unwrap();
    fs::create_dir(dir.join("子目录")).unwrap();
    let app = router(&svc, Some("secret"), AccessScope::Remote);

    let anchor = format!(
        "/api/media/folder?{}",
        query(&[
            ("path", "audio"),
            ("kind", "audio"),
            ("around", "audio/曲目61.mp3"),
            ("limit", "60"),
        ])
    );
    let (status, page) = send(&app, &anchor, Some("secret")).await;
    assert_eq!(status, 200);
    assert_eq!(page["matched"], 65);
    assert_eq!(page["total"], 73);
    assert_eq!(page["previewIndex"], 60);
    assert_eq!(
        entry_names(&page),
        [
            "曲目61.mp3",
            "曲目62.mp3",
            "曲目63.mp3",
            "曲目64.mp3",
            "曲目65.mp3"
        ]
    );

    let missing_anchor = format!(
        "/api/media/folder?{}",
        query(&[
            ("path", "audio"),
            ("kind", "audio"),
            ("around", "audio/空曲目.mp3"),
            ("offset", "60"),
            ("limit", "2"),
        ])
    );
    let (status, page) = send(&app, &missing_anchor, Some("secret")).await;
    assert_eq!(status, 200);
    assert!(page.get("previewIndex").is_none());
    assert_eq!(entry_names(&page), ["曲目61.mp3", "曲目62.mp3"]);

    let wrong_kind_anchor = format!(
        "/api/media/folder?{}",
        query(&[
            ("path", "audio"),
            ("kind", "audio"),
            ("around", "audio/画面1.mp4"),
            ("offset", "60"),
            ("limit", "2"),
        ])
    );
    let (status, page) = send(&app, &wrong_kind_anchor, Some("secret")).await;
    assert_eq!(status, 200);
    assert!(page.get("previewIndex").is_none());
    assert_eq!(entry_names(&page), ["曲目61.mp3", "曲目62.mp3"]);
    svc.shutdown().await;
}

#[tokio::test]
async fn folder_rejects_unknown_kinds_before_reading_a_directory() {
    let tmp = TempDir::new().unwrap();
    let svc = service(&tmp).await;
    let app = router(&svc, Some("secret"), AccessScope::Remote);
    assert_eq!(send(&app, "/api/media/folder?path=", None).await.0, 401);
    for kind in ["image", "movie", ""] {
        let uri = format!(
            "/api/media/folder?{}",
            query(&[("path", ""), ("kind", kind)])
        );
        let (status, body) = send(&app, &uri, Some("secret")).await;
        assert_eq!(status, 400, "{kind:?}");
        assert_eq!(body["code"], "bad_request");
    }
    svc.shutdown().await;
}

#[tokio::test]
async fn folder_audio_filter_honors_remote_shared_roots_and_confinement() {
    let tmp = TempDir::new().unwrap();
    let svc = service(&tmp).await;
    let extra = tmp.path().join("extra");
    let outside = tmp.path().join("outside");
    fs::create_dir(&extra).unwrap();
    fs::create_dir(&outside).unwrap();
    fs::write(extra.join("extra.mp4"), b"video").unwrap();
    fs::write(extra.join("extra.flac"), b"audio").unwrap();
    fs::write(extra.join("empty.mp4"), b"").unwrap();
    fs::write(extra.join("cover.jpg"), b"image").unwrap();
    let nested = extra.join("nested");
    fs::create_dir(&nested).unwrap();
    fs::write(nested.join("nested.mp3"), b"audio").unwrap();
    fs::write(outside.join("secret.mp3"), b"audio").unwrap();
    fs::write(outside.join("secret.mp4"), b"video").unwrap();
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

    let audio_uri = format!(
        "/api/media/folder?{}",
        query(&[("path", &format!("@root/{root_id}")), ("kind", "audio"),])
    );
    let (status, page) = send(&app, &audio_uri, Some("secret")).await;
    assert_eq!(status, 200);
    assert_eq!(page["matched"], 1);
    assert_eq!(entry_names(&page), ["extra.flac"]);

    let outside_uri = format!(
        "/api/media/folder?{}",
        query(&[("path", &outside.to_string_lossy())])
    );
    assert_eq!(send(&app, &outside_uri, Some("secret")).await.0, 403);
    let traversal_uri = format!(
        "/api/media/folder?{}",
        query(&[("path", "../outside"), ("kind", "audio")])
    );
    assert_eq!(send(&app, &traversal_uri, Some("secret")).await.0, 403);
    svc.shutdown().await;
}
